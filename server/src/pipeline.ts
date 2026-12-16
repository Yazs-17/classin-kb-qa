import { randomUUID } from "node:crypto";
import { extractiveGenerate, llmGenerate } from "./generate.ts";
import { fuseGraph, type GraphIndex } from "./graph.ts";
import type { Judge } from "./judge.ts";
import { judgeAnswer, judgePassages, judgeSentences, judgeSupport, routeQuery, type RouteLabel } from "./judgeStages.ts";
import type { LlmConfig } from "./llm.ts";
import type { KnowledgeIndex } from "./retrieve.ts";
import { sag2Search } from "./sag2.ts";
import type {
  AnswerSentence, AskResult, Category, Citation, DraftAnswer, DroppedReason, RefusalReason, RetrievedChunk, TraceStep,
} from "./types.ts";
import { verifyDraft } from "./verify.ts";

export const REFUSAL_TEXT =
  "知识库中没有找到能回答这个问题的依据，我不知道。请不要凭经验答复客户，可以转交二线，或点击“提交知识缺口”。";

/**
 * 方案开关。默认值就是原来的链路（检索 → 覆盖率门控 → 生成 → 规则校验），
 * 打开判断模型相关开关后，在检索前、检索后、生成后插入 Jev 判断。
 */
export interface PipelineFeatures {
  /** 索引开启向量时是否使用（关掉即纯 BM25） */
  vector: boolean;
  /** 检索前：Jev 把问题分到 售前/售后/操作/无关 */
  route: boolean;
  /** 检索后：Jev 逐段判断能否回答，替代覆盖率门控 */
  passageJudge: boolean;
  /** SAG2 式多轮检索（BM25 + Jev，不用向量），隐含逐段判断 */
  sag2: boolean;
  /** auto：配置了 LLM 就用 LLM，否则抽取；judge：由 Jev 从原文挑句子 */
  generator: "auto" | "extractive" | "llm" | "judge";
  /** 生成后：Jev 判断每句是否被引用原文支持、整体是否答到点上 */
  supportJudge: boolean;
  /** LightRAG 式图检索：实体 / 关系召回的 chunk 作为第三路排名参与 RRF 融合 */
  graph: boolean;
}

export const DEFAULT_FEATURES: PipelineFeatures = {
  vector: true,
  route: false,
  passageJudge: false,
  sag2: false,
  generator: "auto",
  supportJudge: false,
  graph: false,
};

export interface PipelineConfig {
  topK: number;
  /** 门控 1：关键词覆盖率下限（IDF 加权） */
  minCoverage: number;
  /** 门控 1：开启向量检索时，余弦相似度达到该值也放行 */
  minVector: number;
  /** 离线抽取模式下，句子与问题的最低匹配分 */
  extractiveMinScore: number;
  /** 开启逐段判断时，先召回多少段交给 Jev */
  poolK: number;
  tauPassage: number;
  tauExtract: number;
  tauSupport: number;
  tauAnswer: number;
  /** 路由判为“无关”的概率达到该值才直接拒答 */
  tauRouteOut: number;
  /** 路由置信度达到该值才按类别过滤检索 */
  tauRouteCat: number;
  sag2Rounds: number;
  sag2Terms: number;
  features: PipelineFeatures;
}

export function parseFeatures(spec: string | undefined, base = DEFAULT_FEATURES): PipelineFeatures {
  const f = { ...base };
  for (const raw of (spec ?? "").split(",").map((s) => s.trim()).filter(Boolean)) {
    if (raw === "route") f.route = true;
    else if (raw === "passage") f.passageJudge = true;
    else if (raw === "support") f.supportJudge = true;
    else if (raw === "sag2") f.sag2 = true;
    else if (raw === "novector") f.vector = false;
    else if (raw === "graph") f.graph = true;
    else if (raw.startsWith("gen:")) f.generator = raw.slice(4) as PipelineFeatures["generator"];
    else throw new Error(`未知的方案开关：${raw}`);
  }
  return f;
}

export function loadPipelineConfig(env: Record<string, string | undefined> = process.env): PipelineConfig {
  return {
    topK: Number(env.TOP_K ?? 5),
    minCoverage: Number(env.MIN_COVERAGE ?? 0.42),
    minVector: Number(env.MIN_VECTOR ?? 0.55),
    extractiveMinScore: Number(env.EXTRACTIVE_MIN_SCORE ?? 0.6),
    poolK: Number(env.POOL_K ?? 8),
    tauPassage: Number(env.TAU_PASSAGE ?? 0.5),
    tauExtract: Number(env.TAU_EXTRACT ?? 0.5),
    tauSupport: Number(env.TAU_SUPPORT ?? 0.5),
    tauAnswer: Number(env.TAU_ANSWER ?? 0.3),
    tauRouteOut: Number(env.TAU_ROUTE_OUT ?? 0.8),
    tauRouteCat: Number(env.TAU_ROUTE_CAT ?? 0.9),
    sag2Rounds: Number(env.SAG2_ROUNDS ?? 2),
    sag2Terms: Number(env.SAG2_TERMS ?? 6),
    features: parseFeatures(env.PIPELINE_FEATURES),
  };
}

function preview(r: RetrievedChunk) {
  return {
    docId: r.chunk.docId,
    docTitle: r.chunk.docTitle,
    headings: r.chunk.headings,
    start: r.chunk.start,
    end: r.chunk.end,
    preview: r.chunk.text.slice(0, 80),
  };
}

function hitInfo(r: RetrievedChunk) {
  return {
    chunkId: r.chunk.id,
    title: [r.chunk.docTitle, ...r.chunk.headings.slice(1)].join(" > "),
    bm25: +r.bm25.toFixed(3),
    vector: r.vector === null ? null : +r.vector.toFixed(3),
    coverage: +r.coverage.toFixed(3),
    judgeP: r.judgeP === undefined ? undefined : +r.judgeP.toFixed(3),
  };
}

/** 只保留部分句子时，重新给引用编号 */
function keepSentences(sentences: AnswerSentence[], citations: Citation[], keep: boolean[]) {
  const map = new Map<number, number>();
  const out: Citation[] = [];
  const kept = sentences.filter((_, i) => keep[i]).map((s) => ({
    text: s.text,
    citationNs: s.citationNs.map((n) => {
      if (!map.has(n)) {
        const c = citations.find((x) => x.n === n)!;
        out.push({ ...c, n: out.length + 1 });
        map.set(n, out.length);
      }
      return map.get(n)!;
    }),
  }));
  return { sentences: kept, citations: out };
}

export async function ask(
  index: KnowledgeIndex,
  llm: LlmConfig | null,
  cfg: PipelineConfig,
  query: string,
  opts: { category?: Category | null; judge?: Judge | null; graph?: GraphIndex | null } = {},
): Promise<AskResult> {
  const t0 = Date.now();
  const f = cfg.features;
  const judge = opts.judge ?? null;
  const trace: TraceStep[] = [];
  const traceId = randomUUID();
  const cost = { llmCalls: 0, llmInputChars: 0, judgeCalls: 0, modelMs: 0, latencyMs: 0 };
  let modelWall = 0;

  /** 包一层模型调用：累计“模型耗时”。命中缓存时 r.ms 是当时的真实耗时，所以延迟不会被缓存抹掉 */
  const model = async <T extends { ms: number }>(fn: () => Promise<T>): Promise<T> => {
    const t = Date.now();
    const r = await fn();
    modelWall += Date.now() - t;
    cost.modelMs += r.ms;
    return r;
  };
  const finish = (r: Omit<AskResult, "cost" | "trace" | "traceId">): AskResult => {
    cost.latencyMs = Math.max(0, Date.now() - t0 - modelWall) + cost.modelMs;
    return { ...r, trace, traceId, cost: { ...cost } };
  };

  let generator = f.generator === "auto" ? (llm ? "llm" : "extractive") : f.generator;
  if (generator === "llm" && !llm) generator = "extractive";
  if (generator === "judge" && !judge) generator = "extractive";
  let mode: AskResult["mode"] = generator === "llm" ? "llm" : generator === "judge" ? "judge" : "extractive";

  const refuse = (reason: RefusalReason, related: RetrievedChunk[]): AskResult => finish({
    status: "refused",
    refusal: REFUSAL_TEXT,
    refusalReason: reason,
    sentences: [],
    citations: [],
    related: related.filter((r) => r.coverage > 0 || (r.judgeP ?? 0) > 0.2).slice(0, 3).map(preview),
    mode,
  });

  // 0. 检索前路由（Jev）
  let routed: Category | null = null;
  if (f.route && judge) {
    const r = await model(() => routeQuery(judge, query));
    cost.judgeCalls += r.calls;
    trace.push({ name: "judge.route", ms: r.ms, detail: { label: r.label, probs: r.probs, confidence: +r.confidence.toFixed(3) } });
    if (r.label === "无关" && (r.probs["无关"] ?? 0) >= cfg.tauRouteOut) return refuse("out_of_scope", []);
    if (!opts.category && r.label !== "无关" && r.confidence >= cfg.tauRouteCat) routed = r.label as Exclude<RouteLabel, "无关">;
  }
  const category = opts.category ?? routed;

  // 1. 检索 + 门控
  let retrieved: RetrievedChunk[];
  if (judge && (f.passageJudge || f.sag2)) {
    const judgedSearch = async (cat: Category | null): Promise<RetrievedChunk[]> => {
      let t = Date.now();
      if (f.sag2) {
        const s = await model(() => sag2Search(index, judge, query, {
          pool: cfg.poolK, tau: cfg.tauPassage, rounds: cfg.sag2Rounds, terms: cfg.sag2Terms, category: cat,
        }));
        cost.judgeCalls += s.calls;
        const all = s.judged.map((j) => ({ ...j.r, judgeP: j.p }));
        trace.push({ name: "retrieve", ms: Date.now() - t, detail: { vector: false, category: cat ?? "全部", sag2: true, hits: all.slice(0, cfg.topK).map(hitInfo), pool: all.map(hitInfo), rounds: s.rounds } });
        return all;
      }
      const hits = await index.search(query, { k: cfg.poolK, category: cat, useVector: f.vector });
      trace.push({ name: "retrieve", ms: Date.now() - t, detail: { vector: f.vector && index.vectorEnabled, category: cat ?? "全部", hits: hits.slice(0, cfg.topK).map(hitInfo) } });
      t = Date.now();
      const jp = await model(() => judgePassages(judge, query, hits.map((h) => h.chunk)));
      cost.judgeCalls += jp.calls;
      const judged = hits.map((h, i) => ({ ...h, judgeP: jp.probs[i] }));
      trace.push({ name: "judge.passage", ms: jp.ms, detail: { pool: judged.map(hitInfo) } });
      return judged;
    };
    let judged = await judgedSearch(category);
    let kept = judged.filter((r) => (r.judgeP ?? 0) >= cfg.tauPassage);
    if (!kept.length && routed) {
      // 路由给的类别可能不对：放开类别再查一次
      trace.push({ name: "route.fallback", ms: 0, detail: { from: routed } });
      judged = await judgedSearch(opts.category ?? null);
      kept = judged.filter((r) => (r.judgeP ?? 0) >= cfg.tauPassage);
    }
    trace.push({ name: "gate.passage", ms: 0, detail: { pass: kept.length > 0, kept: kept.length, tau: cfg.tauPassage } });
    if (!kept.length) return refuse("passage_gate", judged);
    retrieved = kept.sort((a, b) => (b.judgeP ?? 0) - (a.judgeP ?? 0) || b.fused - a.fused).slice(0, cfg.topK);
  } else {
    const graph = f.graph && opts.graph?.ready ? opts.graph : null;
    let graphQuery: Awaited<ReturnType<GraphIndex["query"]>> | null = null;
    const search = async (cat: Category | null) => {
      const t = Date.now();
      let hits: RetrievedChunk[];
      if (graph) {
        // 图检索的关键词只抽一次，放开类别重查时复用
        if (!graphQuery) {
          graphQuery = await model(() => graph.query(query));
          cost.llmCalls += 1;
          cost.llmInputChars += graphQuery.inputChars;
          trace.push({
            name: "graph.query",
            ms: graphQuery.ms,
            detail: { keywords: graphQuery.keywords, entities: graphQuery.entities, relations: graphQuery.relations, ranked: graphQuery.ranked.slice(0, 10) },
          });
        }
        const all = await index.scoreAll(query, { category: cat, useVector: f.vector });
        hits = fuseGraph(all, graphQuery.ranked, cfg.topK);
      } else {
        hits = await index.search(query, { k: cfg.topK, category: cat, useVector: f.vector });
      }
      trace.push({ name: "retrieve", ms: Date.now() - t, detail: { vector: f.vector && index.vectorEnabled, graph: !!graph, category: cat ?? "全部", hits: hits.map(hitInfo) } });
      const maxCoverage = Math.max(0, ...hits.map((r) => r.coverage));
      const maxVector = Math.max(-1, ...hits.map((r) => r.vector ?? -1));
      const pass = maxCoverage >= cfg.minCoverage || (f.vector && index.vectorEnabled && maxVector >= cfg.minVector);
      trace.push({
        name: "gate.retrieval",
        ms: 0,
        detail: { pass, maxCoverage: +maxCoverage.toFixed(3), minCoverage: cfg.minCoverage, maxVector: +maxVector.toFixed(3), minVector: cfg.minVector },
      });
      return { hits, pass };
    };
    let s = await search(category);
    if (!s.pass && routed) s = await search(opts.category ?? null);
    // 门控 1：检索结果和问题明显不相关时，直接拒答，不调用模型
    if (!s.pass) return refuse("retrieval_gate", s.hits);
    retrieved = s.hits;
  }

  // 2. 生成（模型调用失败时降级为抽取模式，保证客服随时可用）
  let t = Date.now();
  let draft: DraftAnswer;
  if (generator === "llm") {
    try {
      const out = await model(() => llmGenerate(llm!, query, retrieved));
      cost.llmCalls += 1;
      cost.llmInputChars += out.inputChars;
      draft = out.draft;
      trace.push({ name: "generate.llm", ms: out.ms, detail: { model: llm!.chatModel, raw: out.raw, usage: out.usage, cached: out.cached } });
    } catch (e) {
      mode = "extractive";
      draft = extractiveGenerate(query, retrieved, cfg.extractiveMinScore);
      trace.push({ name: "generate.fallback", ms: Date.now() - t, detail: { error: (e as Error).message } });
    }
  } else if (generator === "judge") {
    const out = await model(() => judgeSentences(judge!, query, retrieved, cfg.tauExtract));
    cost.judgeCalls += out.calls;
    draft = out.draft;
    trace.push({ name: "generate.judge", ms: out.ms, detail: { scored: out.scored.map((s) => ({ ...s, p: +s.p.toFixed(3) })) } });
  } else {
    draft = extractiveGenerate(query, retrieved, cfg.extractiveMinScore);
    trace.push({ name: "generate.extractive", ms: Date.now() - t, detail: { sentences: draft.sentences.length } });
  }

  // 3. 门控 2：生成器自己判断资料不足
  if (draft.status === "insufficient" || !draft.sentences.length) {
    trace.push({ name: "gate.model", ms: 0, detail: { pass: false } });
    return refuse("model_insufficient", retrieved);
  }

  // 4. 门控 3：逐句校验引用，删掉没有依据的句子
  t = Date.now();
  const v = verifyDraft(draft, retrieved, query);
  trace.push({ name: "verify", ms: Date.now() - t, detail: { kept: v.sentences.length, dropped: v.dropped } });
  if (!v.sentences.length) return refuse("verification_failed", retrieved);

  let sentences = v.sentences;
  let citations = v.citations;
  const dropped: { text: string; reason: DroppedReason }[] = [...v.dropped];

  // 5. 生成后校验（Jev）：语义上是否被原文支持、是否答到点上
  if (f.supportJudge && judge) {
    if (mode === "llm") {
      const chunkText = new Map(retrieved.map((r) => [r.chunk.id, r.chunk.text]));
      const idsOf = sentences.map((s) => [...new Set(s.citationNs.map((n) => citations.find((c) => c.n === n)!.chunkId))]);
      const items = sentences.map((s, i) => ({ sentence: s.text, sources: idsOf[i].map((id) => chunkText.get(id)!) }));
      const sj = await model(() => judgeSupport(judge, items));
      cost.judgeCalls += sj.calls;
      const keep = sj.results.map((r) => r.label === "supports" && (r.probs.supports ?? 0) >= cfg.tauSupport);
      sj.results.forEach((r, i) => {
        if (!keep[i]) dropped.push({ text: sentences[i].text, reason: r.label === "contradicts" ? "judge_contradicts" : "judge_says_nothing" });
      });
      trace.push({
        name: "judge.support",
        ms: sj.ms,
        detail: { items: sj.results.map((r, i) => ({ sentence: sentences[i].text, chunkIds: idsOf[i], label: r.label, probs: r.probs, kept: keep[i] })) },
      });
      ({ sentences, citations } = keepSentences(sentences, citations, keep));
      if (!sentences.length) return refuse("verification_failed", retrieved);
    }
    const aj = await model(() => judgeAnswer(judge, query, sentences.map((s) => s.text).join("")));
    cost.judgeCalls += aj.calls;
    trace.push({ name: "judge.answer", ms: aj.ms, detail: { p: +aj.p.toFixed(3), tau: cfg.tauAnswer } });
    if (aj.p < cfg.tauAnswer) return refuse("answer_gate", retrieved);
  }

  return finish({
    status: dropped.length ? "partial" : "answered",
    sentences,
    citations,
    related: [],
    mode,
  });
}
