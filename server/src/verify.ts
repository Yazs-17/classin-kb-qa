import { extractNumbers, normalize, normalizeLoose, normalizeWithMap, tokenize } from "./text.ts";
import type { AnswerSentence, Citation, DraftAnswer, DroppedReason, RetrievedChunk } from "./types.ts";

export interface VerifyOptions {
  minQuoteChars?: number;
  /** 句子与其引用原文的字二元组重合比例下限，低于则视为“引用和结论对不上” */
  minSupport?: number;
}

export interface VerifyResult {
  sentences: AnswerSentence[];
  citations: Citation[];
  dropped: { text: string; reason: DroppedReason }[];
}

/** 在 chunk 中定位引用原文，返回在 Doc.text 中的位置；找不到返回 null。支持用省略号连接的多段引用。 */
export function locateQuote(chunkText: string, chunkStart: number, quote: string, minChars: number):
  { start: number; end: number } | "too_short" | null {
  const parts = quote.split(/\.{3,}|…+/).map((p) => normalize(p)).filter(Boolean);
  if (!parts.length || parts.join("").length < minChars) return "too_short";
  const { norm, map } = normalizeWithMap(chunkText);
  let from = 0;
  let first = -1;
  let last = -1;
  for (const p of parts) {
    const idx = norm.indexOf(p, from);
    if (idx < 0) return null;
    if (first < 0) first = idx;
    last = idx + p.length - 1;
    from = idx + p.length;
  }
  return { start: chunkStart + map[first], end: chunkStart + map[last] + 1 };
}

function supportRatio(sentence: string, quotes: string[]): number {
  const sent = new Set(tokenize(normalizeLoose(sentence)));
  if (!sent.size) return 0;
  const src = new Set(quotes.flatMap((q) => tokenize(normalizeLoose(q))));
  let hit = 0;
  for (const t of sent) if (src.has(t)) hit++;
  return hit / sent.size;
}

/**
 * 逐句校验模型输出，任何一项不过就删掉这句话：
 * 1. 必须有引用；2. 引用的 chunk 必须在本次检索结果里；3. 引用原文必须逐字出现在 chunk 中；
 * 4. 句子里的数字必须出现在引用原文或用户问题里；5. 句子和引用原文要有足够重合。
 */
export function verifyDraft(
  draft: DraftAnswer,
  retrieved: RetrievedChunk[],
  query: string,
  opts: VerifyOptions = {},
): VerifyResult {
  const minQuoteChars = opts.minQuoteChars ?? 4;
  const minSupport = opts.minSupport ?? 0.3;
  const byId = new Map(retrieved.map((r) => [r.chunk.id, r.chunk]));
  const queryNums = new Set(extractNumbers(query));
  const citations: Citation[] = [];
  const sentences: AnswerSentence[] = [];
  const dropped: VerifyResult["dropped"] = [];

  for (const s of draft.sentences) {
    const text = s.text?.trim();
    if (!text) continue;
    if (!s.citations?.length) {
      dropped.push({ text, reason: "no_citation" });
      continue;
    }
    const valid: { chunkId: string; quote: string; start: number; end: number }[] = [];
    let firstFail: DroppedReason | null = null;
    for (const c of s.citations) {
      const chunk = byId.get(c.chunkId);
      if (!chunk) {
        firstFail ??= "chunk_not_retrieved";
        continue;
      }
      const loc = locateQuote(chunk.text, chunk.start, c.quote ?? "", minQuoteChars);
      if (loc === "too_short") {
        firstFail ??= "quote_too_short";
        continue;
      }
      if (!loc) {
        firstFail ??= "quote_not_found";
        continue;
      }
      valid.push({ chunkId: c.chunkId, quote: c.quote, ...loc });
    }
    if (!valid.length) {
      dropped.push({ text, reason: firstFail ?? "no_citation" });
      continue;
    }
    const quoteNums = new Set(valid.flatMap((v) => extractNumbers(v.quote)));
    if (extractNumbers(text).some((n) => !quoteNums.has(n) && !queryNums.has(n))) {
      dropped.push({ text, reason: "number_unsupported" });
      continue;
    }
    if (supportRatio(text, valid.map((v) => v.quote)) < minSupport) {
      dropped.push({ text, reason: "low_support" });
      continue;
    }

    const ns: number[] = [];
    for (const v of valid) {
      let cit = citations.find((c) => c.chunkId === v.chunkId && c.start === v.start && c.end === v.end);
      if (!cit) {
        const chunk = byId.get(v.chunkId)!;
        cit = {
          n: citations.length + 1,
          chunkId: v.chunkId,
          docId: chunk.docId,
          docTitle: chunk.docTitle,
          headings: chunk.headings,
          // 展示原文切片而不是模型复述的 quote，保证客服看到的就是知识库原话
          quote: chunk.text.slice(v.start - chunk.start, v.end - chunk.start),
          start: v.start,
          end: v.end,
        };
        citations.push(cit);
      }
      if (!ns.includes(cit.n)) ns.push(cit.n);
    }
    sentences.push({ text, citationNs: ns });
  }
  return { sentences, citations, dropped };
}
