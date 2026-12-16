/**
 * 多方案对比评测。对 golden 集里的每个问题，按每个方案跑一遍完整链路，输出：
 *   data/eval/bench/<方案>.json   逐题明细（含检索命中、Jev 概率、成本）
 *   data/eval/bench/summary.json  汇总指标
 *   data/eval/REPORT.md           对比报告
 *
 * 用法：npm run bench -- [--variants B0,B2,J3] [--split dev|test] [--limit 10] [--verbose]
 * 模型调用缓存在 data/.cache/model-calls.json，重跑不会重复调用模型，延迟按首次调用的真实耗时计算。
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DiskCache } from "../src/cache.ts";
import { GraphIndex } from "../src/graph.ts";
import { loadJudge } from "../src/judge.ts";
import { loadLlmConfig } from "../src/llm.ts";
import { ask, loadPipelineConfig, parseFeatures, type PipelineConfig } from "../src/pipeline.ts";
import { KnowledgeIndex } from "../src/retrieve.ts";
import { normalize } from "../src/text.ts";
import type { AskResult } from "../src/types.ts";
import { arg, BENCH_DIR, EVAL_DIR, loadGolden, mean, mdTable, pct, quantile, ROOT, type Golden } from "./common.ts";

export interface Variant {
  id: string;
  name: string;
  idea: string;
  features: string;
  needs: ("embed" | "llm" | "judge")[];
}

export const VARIANTS: Variant[] = [
  { id: "B0", name: "BM25 + 抽取", idea: "零模型基线：只靠关键词检索和原文摘录", features: "novector,gen:extractive", needs: [] },
  { id: "B1", name: "混合检索 + 抽取", idea: "加向量检索，看语义召回能否改善口语化问题", features: "gen:extractive", needs: ["embed"] },
  { id: "B2", name: "混合检索 + LLM + 规则校验", idea: "原方案：覆盖率门控 + LLM 生成 + 逐句引用校验", features: "gen:llm", needs: ["embed", "llm"] },
  { id: "J1", name: "Jev 段落门控 + Jev 抽取", idea: "不用生成模型，判断模型挑原文句子作答，追求最快", features: "passage,gen:judge,support", needs: ["embed", "judge"] },
  { id: "J2", name: "B2 + Jev 段落门控", idea: "检索后逐段判断能否回答，替代字面覆盖率门控", features: "passage,gen:llm", needs: ["embed", "llm", "judge"] },
  { id: "J3", name: "J2 + Jev 生成后校验", idea: "再判断每句是否被原文支持、整体是否答到点上", features: "passage,gen:llm,support", needs: ["embed", "llm", "judge"] },
  { id: "J4", name: "J3 + Jev 检索前路由", idea: "完整方案：检索前分类，无关问题不检索", features: "route,passage,gen:llm,support", needs: ["embed", "llm", "judge"] },
  { id: "S1", name: "SAG2 多轮检索 + LLM + Jev 校验", idea: "不用向量：BM25 + Jev 多轮扩展，面向多跳问题", features: "sag2,novector,gen:llm,support", needs: ["llm", "judge"] },
  { id: "G1", name: "B2 + LightRAG 式图检索", idea: "实体/关系图召回作为第三路参与 RRF，面向多跳与全局问题；只改检索，生成和校验同 B2", features: "graph,gen:llm", needs: ["embed", "llm"] },
];

export interface BenchRow {
  id: string;
  split: string;
  type: string;
  question: string;
  answerable: boolean;
  status: AskResult["status"];
  refusalReason?: string;
  mode: string;
  answer: string;
  sentences: { text: string; citations: { chunkId: string; docId: string; quote: string }[] }[];
  retrievedChunks: string[];
  retrievalHit?: boolean;
  citationHit?: boolean;
  keywordHit?: boolean;
  correct: boolean;
  cost: NonNullable<AskResult["cost"]>;
  passage: { chunkId: string; p: number }[] | null;
  support: { sentence: string; chunkIds: string[]; label: string; probs: Record<string, number>; kept: boolean }[] | null;
  answerP: number | null;
  route: { label: string; confidence: number } | null;
  dropped: { text: string; reason: string }[];
}

function toRow(g: Golden, r: AskResult): BenchRow {
  const detail = (name: string) => r.trace.filter((s) => s.name === name).at(-1)?.detail as any;
  const hits = (detail("retrieve")?.hits ?? []) as { chunkId: string }[];
  const retrievedDocs = hits.map((h) => h.chunkId.split("#")[0]);
  const answerText = r.sentences.map((s) => s.text).join("");
  const answered = r.status !== "refused";
  const pool = (detail("judge.passage")?.pool ?? detail("retrieve")?.pool ?? null) as { chunkId: string; judgeP: number }[] | null;
  const row: BenchRow = {
    id: g.id,
    split: g.split,
    type: g.type,
    question: g.question,
    answerable: g.answerable,
    status: r.status,
    refusalReason: r.refusalReason,
    mode: r.mode,
    answer: answerText,
    sentences: r.sentences.map((s) => ({
      text: s.text,
      citations: s.citationNs.map((n) => r.citations.find((c) => c.n === n)!).map((c) => ({ chunkId: c.chunkId, docId: c.docId, quote: c.quote })),
    })),
    retrievedChunks: hits.map((h) => h.chunkId),
    correct: false,
    cost: r.cost!,
    passage: pool ? pool.map((p) => ({ chunkId: p.chunkId, p: p.judgeP })) : null,
    support: detail("judge.support")?.items ?? null,
    answerP: detail("judge.answer")?.p ?? null,
    route: detail("judge.route") ? { label: detail("judge.route").label, confidence: detail("judge.route").confidence } : null,
    dropped: [...(detail("verify")?.dropped ?? [])],
  };
  if (g.answerable) {
    const exp = g.expected_docs ?? [];
    row.retrievalHit = retrievedDocs.some((d) => exp.includes(d));
    row.citationHit = r.citations.some((c) => exp.includes(c.docId));
    // 关键词用 | 分隔同义写法，例如 "按年|不支持按月"
    row.keywordHit = (g.expected_keywords ?? []).every((k) => k.split("|").some((alt) => normalize(answerText).includes(normalize(alt))));
    row.correct = answered && row.citationHit && row.keywordHit;
  } else {
    row.correct = !answered;
  }
  return row;
}

export function summarize(rows: BenchRow[]) {
  const A = rows.filter((r) => r.answerable);
  const U = rows.filter((r) => !r.answerable);
  const answered = rows.filter((r) => r.status !== "refused");
  const c = (xs: BenchRow[], f: (x: BenchRow) => boolean) => xs.filter(f).length;
  const lat = rows.map((r) => r.cost.latencyMs);
  return {
    n: rows.length,
    accuracy: pct(c(rows, (r) => r.correct), rows.length),
    answerable: {
      n: A.length,
      retrievalHitAt5: pct(c(A, (r) => !!r.retrievalHit), A.length),
      answerRate: pct(c(A, (r) => r.status !== "refused"), A.length),
      correct: pct(c(A, (r) => r.correct), A.length),
      falseRefusal: pct(c(A, (r) => r.status === "refused"), A.length),
    },
    unanswerable: {
      n: U.length,
      refusalRate: pct(c(U, (r) => r.status === "refused"), U.length),
      hallucination: pct(c(U, (r) => r.status !== "refused"), U.length),
    },
    /** 答了但答错（含不可答却作答）占所有作答的比例：客服场景最怕的错误 */
    wrongAnswerRate: pct(c(answered, (r) => !r.correct), answered.length),
    cost: {
      latencyP50: Math.round(quantile(lat, 0.5)),
      latencyP95: Math.round(quantile(lat, 0.95)),
      latencyMean: Math.round(mean(lat)),
      llmCallsPerQ: +mean(rows.map((r) => r.cost.llmCalls)).toFixed(2),
      judgeCallsPerQ: +mean(rows.map((r) => r.cost.judgeCalls)).toFixed(1),
      llmInputCharsPerQ: Math.round(mean(rows.map((r) => r.cost.llmInputChars))),
    },
    droppedByRules: rows.reduce((s, r) => s + r.dropped.length, 0),
    droppedByJudge: rows.reduce((s, r) => s + (r.support?.filter((x) => !x.kept).length ?? 0), 0),
  };
}

/** 段落门控阈值扫描：用记录下来的 Jev 概率离线模拟不同阈值，dev 上选阈值，test 上验证 */
export function sweepPassageGate(rows: BenchRow[], taus = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9]) {
  const usable = rows.filter((r) => r.passage && r.route?.label !== "无关");
  return taus.map((tau) => {
    const pass = (r: BenchRow) => r.passage!.some((p) => p.p >= tau);
    const A = usable.filter((r) => r.answerable);
    const U = usable.filter((r) => !r.answerable);
    const tpr = A.length ? A.filter(pass).length / A.length : 0;
    const tnr = U.length ? U.filter((r) => !pass(r)).length / U.length : 0;
    return { tau, answerablePass: +(tpr * 100).toFixed(1), unanswerableBlock: +(tnr * 100).toFixed(1), balanced: +(((tpr + tnr) / 2) * 100).toFixed(1) };
  });
}

function report(results: { v: Variant; rows: BenchRow[] }[], env: Record<string, string>) {
  const lines: string[] = [];
  const by = (rows: BenchRow[], split?: string) => summarize(split ? rows.filter((r) => r.split === split) : rows);
  lines.push("# 方案对比评测报告", "");
  lines.push(`生成时间：${new Date().toISOString()}`, "");
  lines.push("## 环境", "");
  for (const [k, v] of Object.entries(env)) lines.push(`- ${k}：${v}`);
  lines.push("", "延迟按“同一阶段内的判断调用并行执行”计算，命中缓存时使用首次调用的真实耗时。本地单卡串行执行时实际耗时会更长。", "");

  lines.push("## 方案", "");
  lines.push(mdTable(["方案", "链路", "想验证什么"], results.map(({ v }) => [v.id, v.name, v.idea])), "");

  for (const split of ["test", "dev", undefined] as const) {
    const title = split === "test" ? "留出集 test（未参与调参，主结论看这里）" : split === "dev" ? "调参集 dev（原 44 题，阈值在这里标定）" : "全部";
    const s0 = results.map(({ v, rows }) => ({ v, s: by(rows, split) }));
    lines.push(`## 结果：${title}`, "");
    lines.push(mdTable(
      ["方案", "题数", "总正确率", "可答正确率", "误拒率", "不可答拒答率", "幻觉率", "错答率", "检索命中@5"],
      s0.map(({ v, s }) => [v.id, s.n, s.accuracy, s.answerable.correct, s.answerable.falseRefusal, s.unanswerable.refusalRate, s.unanswerable.hallucination, s.wrongAnswerRate, s.answerable.retrievalHitAt5]),
    ), "");
    if (split !== "dev") {
      lines.push(mdTable(
        ["方案", "延迟 P50 (ms)", "延迟 P95 (ms)", "LLM 调用/题", "Jev 调用/题", "LLM 输入字数/题", "规则删句", "Jev 删句"],
        s0.map(({ v, s }) => [v.id, s.cost.latencyP50, s.cost.latencyP95, s.cost.llmCallsPerQ, s.cost.judgeCallsPerQ, s.cost.llmInputCharsPerQ, s.droppedByRules, s.droppedByJudge]),
      ), "");
    }
  }

  const types = [...new Set(results[0]?.rows.map((r) => r.type) ?? [])];
  lines.push("## 按题型的正确率（全部题目）", "");
  lines.push(mdTable(
    ["方案", ...types.map((t) => `${t} (${results[0].rows.filter((r) => r.type === t).length})`)],
    results.map(({ v, rows }) => [v.id, ...types.map((t) => {
      const xs = rows.filter((r) => r.type === t);
      return pct(xs.filter((r) => r.correct).length, xs.length);
    })]),
  ), "");
  lines.push("题型：basic 原评测题，colloquial 口语化问法，multihop 需要跨两段资料，premise 问题带错误前提，injection 问题夹带指令，near_miss 近似但知识库没写，off_topic 无关问题。", "");

  const gated = results.find((x) => x.v.id === "J2") ?? results.find((x) => x.rows.some((r) => r.passage));
  if (gated) {
    const dev = sweepPassageGate(gated.rows.filter((r) => r.split === "dev"));
    const test = sweepPassageGate(gated.rows.filter((r) => r.split === "test"));
    const best = [...dev].sort((a, b) => b.balanced - a.balanced || Math.abs(a.tau - 0.5) - Math.abs(b.tau - 0.5))[0];
    lines.push(`## 段落门控阈值扫描（基于 ${gated.v.id} 记录的 Jev 概率）`, "");
    lines.push(`在 dev 上按“可答放行率与不可答拦截率的平均值”选阈值：τ = ${best.tau}。test 列是同一阈值在留出集上的表现。`, "");
    lines.push(mdTable(
      ["τ", "dev 可答放行", "dev 不可答拦截", "dev 平均", "test 可答放行", "test 不可答拦截", "test 平均"],
      dev.map((d, i) => [d.tau, d.answerablePass, d.unanswerableBlock, d.balanced, test[i].answerablePass, test[i].unanswerableBlock, test[i].balanced]),
    ), "");
  }

  lines.push("## 逐题差异（只列至少一个方案答错的题）", "");
  const ids = results[0]?.rows.map((r) => r.id) ?? [];
  const diffRows = ids
    .map((id) => {
      const per = results.map(({ rows }) => rows.find((r) => r.id === id)!);
      return { id, per };
    })
    .filter(({ per }) => per.some((r) => r && !r.correct))
    .map(({ id, per }) => [id, per[0].type, per[0].question, ...per.map((r) => (r ? (r.correct ? "✓" : r.status === "refused" ? `✗拒(${r.refusalReason})` : "✗答错") : "-"))]);
  lines.push(mdTable(["题", "题型", "问题", ...results.map(({ v }) => v.id)], diffRows), "");
  return lines.join("\n");
}

async function main() {
  const only = arg("variants")?.split(",").map((s) => s.trim());
  const split = arg("split");
  const limit = Number(arg("limit") ?? 0);
  const verbose = process.argv.includes("--verbose");

  const cache = new DiskCache(join(ROOT, "data/.cache/model-calls.json"));
  const llm = loadLlmConfig();
  if (llm) llm.cache = cache;
  const judge = loadJudge(process.env, cache);
  const base = loadPipelineConfig();
  const index = new KnowledgeIndex(join(ROOT, "data/kb"), join(ROOT, "data/.cache/embeddings.json"), llm);
  const stats = await index.build();

  let golden = loadGolden();
  if (split) golden = golden.filter((g) => g.split === split);
  if (limit) golden = golden.slice(0, limit);

  const have = { embed: stats.vector, llm: !!llm, judge: !!judge };
  const variants = VARIANTS.filter((v) => !only || only.includes(v.id));

  // 图索引只在有方案用到时构建；抽取结果走同一个模型调用缓存
  let graph: GraphIndex | null = null;
  if (llm && variants.some((v) => v.features.split(",").includes("graph"))) {
    const t = Date.now();
    graph = new GraphIndex(llm, cache);
    const gs = await graph.build(index.chunks);
    cache.flush();
    console.log(`图索引：${gs.chunks} 个 chunk，抽取失败 ${gs.failed}，实体 ${gs.entities}，关系 ${gs.relations}，LLM 调用 ${gs.llmCalls} 次，抽取耗时 ${(gs.llmMs / 1000).toFixed(1)}s（本次 ${((Date.now() - t) / 1000).toFixed(1)}s）`);
    writeFileSync(join(BENCH_DIR, "graph.json"), JSON.stringify({
      stats: gs,
      entities: [...graph.entities.values()],
      relations: [...graph.relations.values()],
    }, null, 2));
  }
  const results: { v: Variant; rows: BenchRow[] }[] = [];
  mkdirSync(BENCH_DIR, { recursive: true });

  for (const v of variants) {
    const missing = v.needs.filter((n) => !have[n]);
    if (missing.length) {
      console.log(`跳过 ${v.id}（缺少：${missing.join(", ")}）`);
      continue;
    }
    const cfg: PipelineConfig = { ...base, features: parseFeatures(v.features) };
    const rows: BenchRow[] = [];
    const t = Date.now();
    for (const g of golden) {
      const r = await ask(index, llm, cfg, g.question, { judge, graph });
      const row = toRow(g, r);
      rows.push(row);
      cache.flush();
      if (verbose || !row.correct) {
        console.log(`${v.id} ${row.correct ? "✓" : "✗"} [${g.id}] ${g.question} → ${row.status}${row.refusalReason ? `(${row.refusalReason})` : ""} ${row.answer.slice(0, 60)}`);
      }
    }
    const s = summarize(rows);
    console.log(`== ${v.id} ${v.name}：总正确率 ${s.accuracy}%  可答 ${s.answerable.correct}%  不可答拒答 ${s.unanswerable.refusalRate}%  P50 ${s.cost.latencyP50}ms  （用时 ${((Date.now() - t) / 1000).toFixed(0)}s）`);
    writeFileSync(join(BENCH_DIR, `${v.id}.json`), JSON.stringify({ variant: v, config: cfg, rows }, null, 2));
    results.push({ v, rows });
  }
  cache.flush();
  if (!results.length) return;

  const env = {
    生成模型: llm ? `${llm.chatModel}（${llm.baseUrl}）` : "未配置",
    向量模型: llm?.embedModel ?? "未配置",
    判断模型: judge?.name ?? "未配置",
    图索引: graph ? `实体 ${graph.stats.entities}，关系 ${graph.stats.relations}；建索引 LLM 调用 ${graph.stats.llmCalls} 次、${(graph.stats.llmMs / 1000).toFixed(1)}s、输入 ${graph.stats.llmInputChars} 字；抽取失败 ${graph.stats.failed}` : "未构建",
    评测题数: String(golden.length),
    阈值: `poolK=${base.poolK} τ段落=${base.tauPassage} τ抽取=${base.tauExtract} τ支持=${base.tauSupport} τ答题=${base.tauAnswer} τ无关=${base.tauRouteOut} τ类别=${base.tauRouteCat}`,
  };
  const summary = Object.fromEntries(results.map(({ v, rows }) => [v.id, {
    name: v.name,
    all: summarize(rows),
    dev: summarize(rows.filter((r) => r.split === "dev")),
    test: summarize(rows.filter((r) => r.split === "test")),
  }]));
  writeFileSync(join(BENCH_DIR, "summary.json"), JSON.stringify({ env, summary }, null, 2));
  if (!only && !split && !limit) {
    writeFileSync(join(EVAL_DIR, "REPORT.md"), report(results, env));
    console.log(`\n报告已写入 data/eval/REPORT.md`);
  } else {
    writeFileSync(join(BENCH_DIR, "REPORT.partial.md"), report(results, env));
    console.log(`\n部分运行，报告写入 data/eval/bench/REPORT.partial.md`);
  }
}

if (import.meta.main) await main();
