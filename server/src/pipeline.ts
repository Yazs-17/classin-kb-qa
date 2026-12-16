import { randomUUID } from "node:crypto";
import { extractiveGenerate, llmGenerate } from "./generate.ts";
import type { LlmConfig } from "./llm.ts";
import type { KnowledgeIndex } from "./retrieve.ts";
import type { AskResult, Category, DraftAnswer, RetrievedChunk, TraceStep } from "./types.ts";
import { verifyDraft } from "./verify.ts";

export const REFUSAL_TEXT =
  "知识库中没有找到能回答这个问题的依据，我不知道。请不要凭经验答复客户，可以转交二线，或点击“提交知识缺口”。";

export interface PipelineConfig {
  topK: number;
  /** 门控 1：关键词覆盖率下限（IDF 加权） */
  minCoverage: number;
  /** 门控 1：开启向量检索时，余弦相似度达到该值也放行 */
  minVector: number;
  /** 离线抽取模式下，句子与问题的最低匹配分 */
  extractiveMinScore: number;
}

export function loadPipelineConfig(env = process.env): PipelineConfig {
  return {
    topK: Number(env.TOP_K ?? 5),
    minCoverage: Number(env.MIN_COVERAGE ?? 0.42),
    minVector: Number(env.MIN_VECTOR ?? 0.55),
    extractiveMinScore: Number(env.EXTRACTIVE_MIN_SCORE ?? 0.6),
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

export async function ask(
  index: KnowledgeIndex,
  llm: LlmConfig | null,
  cfg: PipelineConfig,
  query: string,
  opts: { category?: Category | null } = {},
): Promise<AskResult> {
  const trace: TraceStep[] = [];
  const traceId = randomUUID();
  let mode: AskResult["mode"] = llm ? "llm" : "extractive";
  const refuse = (reason: NonNullable<AskResult["refusalReason"]>, related: RetrievedChunk[]): AskResult => ({
    status: "refused",
    refusal: REFUSAL_TEXT,
    refusalReason: reason,
    sentences: [],
    citations: [],
    related: related.filter((r) => r.coverage > 0).slice(0, 3).map(preview),
    mode,
    trace,
    traceId,
  });

  // 1. 检索
  let t = Date.now();
  const retrieved = await index.search(query, { k: cfg.topK, category: opts.category ?? null });
  trace.push({
    name: "retrieve",
    ms: Date.now() - t,
    detail: {
      vector: index.vectorEnabled,
      category: opts.category ?? "全部",
      hits: retrieved.map((r) => ({
        chunkId: r.chunk.id,
        title: [r.chunk.docTitle, ...r.chunk.headings.slice(1)].join(" > "),
        bm25: +r.bm25.toFixed(3),
        vector: r.vector === null ? null : +r.vector.toFixed(3),
        coverage: +r.coverage.toFixed(3),
      })),
    },
  });

  // 2. 门控 1：检索结果和问题明显不相关时，直接拒答，不调用模型
  const maxCoverage = Math.max(0, ...retrieved.map((r) => r.coverage));
  const maxVector = Math.max(-1, ...retrieved.map((r) => r.vector ?? -1));
  const pass = maxCoverage >= cfg.minCoverage || (index.vectorEnabled && maxVector >= cfg.minVector);
  trace.push({
    name: "gate.retrieval",
    ms: 0,
    detail: { pass, maxCoverage: +maxCoverage.toFixed(3), minCoverage: cfg.minCoverage, maxVector: +maxVector.toFixed(3), minVector: cfg.minVector },
  });
  if (!pass) return refuse("retrieval_gate", retrieved);

  // 3. 生成（模型调用失败时降级为抽取模式，保证客服随时可用）
  t = Date.now();
  let draft: DraftAnswer;
  if (llm) {
    try {
      const out = await llmGenerate(llm, query, retrieved);
      draft = out.draft;
      trace.push({ name: "generate.llm", ms: Date.now() - t, detail: { model: llm.chatModel, raw: out.raw, usage: out.usage } });
    } catch (e) {
      mode = "extractive";
      draft = extractiveGenerate(query, retrieved, cfg.extractiveMinScore);
      trace.push({ name: "generate.fallback", ms: Date.now() - t, detail: { error: (e as Error).message } });
    }
  } else {
    draft = extractiveGenerate(query, retrieved, cfg.extractiveMinScore);
    trace.push({ name: "generate.extractive", ms: Date.now() - t, detail: { sentences: draft.sentences.length } });
  }

  // 4. 门控 2：模型自己判断资料不足
  if (draft.status === "insufficient" || !draft.sentences.length) {
    trace.push({ name: "gate.model", ms: 0, detail: { pass: false } });
    return refuse("model_insufficient", retrieved);
  }

  // 5. 门控 3：逐句校验引用，删掉没有依据的句子
  t = Date.now();
  const v = verifyDraft(draft, retrieved, query);
  trace.push({ name: "verify", ms: Date.now() - t, detail: { kept: v.sentences.length, dropped: v.dropped } });
  if (!v.sentences.length) return refuse("verification_failed", retrieved);

  return {
    status: v.dropped.length ? "partial" : "answered",
    sentences: v.sentences,
    citations: v.citations,
    related: [],
    mode,
    trace,
    traceId,
  };
}
