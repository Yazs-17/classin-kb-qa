/**
 * 判断模型（Jev）在 RAG 链路里的四个用法。每个函数只返回概率，取舍由 pipeline 按阈值决定。
 *
 *   检索前   routeQuery       问题分到 售前 / 售后 / 操作 / 无关
 *   检索后   judgePassages    每段资料是否包含回答所需的信息
 *   生成     judgeSentences   不调用生成模型，由判断模型从原文里挑句子（Jev 抽取）
 *   生成后   judgeSupport     每句回答和它引用的原文是 支持 / 矛盾 / 未提及
 *            judgeAnswer      整个回答是否回应了客户真正问的点
 */
import { choice, noul, type Judge } from "./judge.ts";
import { splitSentences } from "./text.ts";
import type { Category, Chunk, DraftAnswer, RetrievedChunk } from "./types.ts";

export type RouteLabel = Category | "无关";

const ROUTE_Q = choice("这条客户消息属于哪一类？", {
  售前: "购买之前的问题：版本区别、价格、试用、购买方式、对公转账、发票",
  售后: "购买之后的问题：退款、账号、手机号、密码、账号冻结、子账号与角色",
  操作: "产品使用问题：创建课程与排课、进教室、录制与回放、设备与网络、课件、上台、答题器、分组讨论",
  无关: "与在线教室产品无关的消息，例如天气、闲聊、其他公司或其他产品的事情",
});

const PASSAGE_Q = noul(
  "这段资料包含回答客户问题所需的信息：要么直接给出答案，要么给出回答所必需的一部分事实。" +
  "如果资料只是出现了相同的词或相关功能，但没有说到客户问的那件事，则不成立。",
);

const PASSAGE_HOP_Q = noul(
  "结合【已找到的资料】，这段资料补充了回答客户问题所需的信息（直接答案，或推理链条中缺少的一环）。" +
  "如果它没有提供新的必要信息，则不成立。",
);

const SENTENCE_Q = noul("这句话直接回答了客户的问题，或给出了回答所需的关键事实。只是相关但没有回答客户问的点，则不成立。");

export const SUPPORT_LABELS = ["supports", "contradicts", "says_nothing"] as const;
export type SupportLabel = (typeof SUPPORT_LABELS)[number];

const SUPPORT_Q = choice("【原文】和【回答句】是什么关系？", {
  supports: "原文明确写了回答句的内容，或者可以从原文直接推出回答句",
  contradicts: "原文的说法与回答句相反，或者数字、范围、适用条件与回答句不一致",
  says_nothing: "原文没有涉及回答句所说的内容",
});

const ANSWER_Q = noul(
  "这个回答回应了客户真正问的点。如果回答说的是相关但不同的事情，或者回避了客户问的点，则不成立。",
);

export function chunkLabel(c: Chunk): string {
  return [c.docTitle, ...c.headings.slice(1)].join(" > ");
}

export async function routeQuery(judge: Judge, query: string) {
  const r = await judge.systemOne({ 客户消息: query }, { route: ROUTE_Q });
  const a = r.answers.route;
  return { label: a.choice as RouteLabel, probs: a.probs ?? {}, confidence: a.confidence ?? 0, ms: r.ms, calls: 1 };
}

/** 每段一次调用、并行发出。避免把多段资料塞进同一个 state：无关内容会干扰判断 */
export async function judgePassages(
  judge: Judge,
  query: string,
  chunks: Chunk[],
  found: Chunk[] = [],
): Promise<{ probs: number[]; ms: number; calls: number }> {
  const res = await Promise.all(chunks.map((c) => {
    const state: Record<string, string> = { 客户问题: query };
    if (found.length) state["已找到的资料"] = found.map((f) => `来源：${chunkLabel(f)}\n${f.text}`).join("\n\n");
    state["资料"] = `来源：${chunkLabel(c)}\n${c.text}`;
    return judge.systemOne(state, { useful: found.length ? PASSAGE_HOP_Q : PASSAGE_Q });
  }));
  return {
    probs: res.map((r) => r.answers.useful.p ?? 0),
    ms: Math.max(0, ...res.map((r) => r.ms)),
    calls: res.length,
  };
}

/** Jev 抽取：对候选原文句子逐句打分，挑最能回答问题的 1~2 句。回答一定是原文。 */
export async function judgeSentences(
  judge: Judge,
  query: string,
  retrieved: RetrievedChunk[],
  tau: number,
): Promise<{ draft: DraftAnswer; scored: { chunkId: string; text: string; p: number }[]; ms: number; calls: number }> {
  const cands = retrieved.flatMap((r, rank) =>
    splitSentences(r.chunk.text)
      .filter((s) => s.text.length >= 6)
      .map((s) => ({ chunk: r.chunk, text: s.text, rank, pos: s.start })),
  );
  const res = await Promise.all(cands.map((c) =>
    judge.systemOne({ 客户问题: query, 句子所在小节: chunkLabel(c.chunk), 句子: c.text }, { answers: SENTENCE_Q }),
  ));
  const scored = cands.map((c, i) => ({ ...c, p: res[i].answers.answers.p ?? 0 }));
  const ms = Math.max(0, ...res.map((r) => r.ms));
  const best = Math.max(0, ...scored.map((s) => s.p));
  const out = { scored: scored.map((s) => ({ chunkId: s.chunk.id, text: s.text, p: s.p })), ms, calls: res.length };
  if (best < tau) return { draft: { status: "insufficient", sentences: [] }, ...out };
  const picked = scored
    .filter((s) => s.p >= tau && s.p >= best - 0.15)
    .sort((a, b) => b.p - a.p)
    .slice(0, 2)
    .sort((a, b) => a.rank - b.rank || a.pos - b.pos);
  return {
    draft: {
      status: "answered",
      sentences: picked.map((s) => ({ text: s.text, citations: [{ chunkId: s.chunk.id, quote: s.text }] })),
    },
    ...out,
  };
}

export async function judgeSupport(
  judge: Judge,
  items: { sentence: string; sources: string[] }[],
): Promise<{ results: { label: SupportLabel; probs: Record<string, number> }[]; ms: number; calls: number }> {
  const res = await Promise.all(items.map((it) =>
    judge.systemOne({ 原文: it.sources.join("\n\n"), 回答句: it.sentence }, { rel: SUPPORT_Q }),
  ));
  return {
    results: res.map((r) => ({ label: r.answers.rel.choice as SupportLabel, probs: r.answers.rel.probs ?? {} })),
    ms: Math.max(0, ...res.map((r) => r.ms)),
    calls: res.length,
  };
}

export async function judgeAnswer(judge: Judge, query: string, answer: string) {
  const r = await judge.systemOne({ 客户问题: query, 回答: answer }, { ok: ANSWER_Q });
  return { p: r.answers.ok.p ?? 0, ms: r.ms, calls: 1 };
}
