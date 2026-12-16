export type Category = "售前" | "售后" | "操作";

export interface Doc {
  id: string;
  title: string;
  category: Category;
  updatedAt: string;
  /** 原文全文（去掉 frontmatter），引用的 start/end 都基于这份文本 */
  text: string;
}

export interface Chunk {
  id: string;
  docId: string;
  docTitle: string;
  category: Category;
  /** 标题路径，例如 ["退款政策", "申请流程"] */
  headings: string[];
  text: string;
  /** 在 Doc.text 中的起止偏移 */
  start: number;
  end: number;
}

export interface RetrievedChunk {
  chunk: Chunk;
  bm25: number;
  vector: number | null;
  /** 查询关键词被该 chunk 覆盖的比例（按 IDF 加权，0~1） */
  coverage: number;
  fused: number;
}

/** 生成器的原始输出：每句话自带引用 */
export interface DraftSentence {
  text: string;
  citations: { chunkId: string; quote: string }[];
}

export interface DraftAnswer {
  status: "answered" | "insufficient";
  sentences: DraftSentence[];
}

export interface Citation {
  n: number;
  chunkId: string;
  docId: string;
  docTitle: string;
  headings: string[];
  quote: string;
  /** quote 在 Doc.text 中的位置，用于前端高亮 */
  start: number;
  end: number;
}

export interface AnswerSentence {
  text: string;
  citationNs: number[];
}

export type DroppedReason =
  | "no_citation"
  | "chunk_not_retrieved"
  | "quote_not_found"
  | "quote_too_short"
  | "number_unsupported"
  | "low_support";

export interface TraceStep {
  name: string;
  ms: number;
  detail: Record<string, unknown>;
}

export interface AskResult {
  status: "answered" | "partial" | "refused";
  /** 拒答时的固定话术，不由模型生成 */
  refusal?: string;
  refusalReason?: "retrieval_gate" | "model_insufficient" | "verification_failed" | "generation_error";
  sentences: AnswerSentence[];
  citations: Citation[];
  /** 拒答时给出的“可能相关但不足以回答”的原文，便于客服自己判断 */
  related: { docId: string; docTitle: string; headings: string[]; start: number; end: number; preview: string }[];
  mode: "llm" | "extractive";
  trace: TraceStep[];
  traceId: string;
}
