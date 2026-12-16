/**
 * SAG2 式多轮检索（参考 Zleap AI 的 SAG2 论文：BM25 + 判断模型，不用向量）。
 *
 *   第 1 轮：BM25 召回候选 → 判断模型逐段打分 → 选出有用的段落
 *   第 2 轮：从选中的段落里提取高 IDF 词，拼到原问题后再检索 → 新段落结合“已找到的资料”再打分
 *
 * 适合“答案要跨两段资料才能拼出来”的问题，例如“最多 6 人上台的版本，回放能存多久”：
 * 第一轮找到“个人版最多 6 人上台”，第二轮用“个人版”去找回放保存期限。
 * 局限：第一轮如果因为字面对不上完全没找到线索，后面的轮次也救不回来。
 */
import type { Judge } from "./judge.ts";
import { judgePassages } from "./judgeStages.ts";
import { indexText, type KnowledgeIndex } from "./retrieve.ts";
import { tokenize, tokenizeQuery } from "./text.ts";
import type { Category, Chunk, RetrievedChunk } from "./types.ts";

export interface Sag2Options {
  pool: number;
  tau: number;
  rounds: number;
  terms: number;
  category?: Category | null;
}

export interface Sag2Result {
  judged: { r: RetrievedChunk; p: number; round: number }[];
  rounds: { round: number; query: string; hits: { chunkId: string; p: number }[] }[];
  ms: number;
  calls: number;
}

/** 从段落里挑出问题里没有的高 IDF 词，作为下一轮检索的线索 */
export function expansionTerms(index: KnowledgeIndex, query: string, chunks: Chunk[], n: number): string[] {
  const inQuery = new Set(tokenizeQuery(query));
  const score = new Map<string, number>();
  for (const c of chunks) {
    for (const t of tokenize(indexText(c))) {
      if (inQuery.has(t) || /^\d/.test(t)) continue;
      score.set(t, (score.get(t) ?? 0) + index.idf(t));
    }
  }
  return [...score.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(([t]) => t);
}

export async function sag2Search(index: KnowledgeIndex, judge: Judge, query: string, opts: Sag2Options): Promise<Sag2Result> {
  const judged = new Map<string, { r: RetrievedChunk; p: number; round: number }>();
  const rounds: Sag2Result["rounds"] = [];
  let q = query;
  let ms = 0;
  let calls = 0;
  for (let round = 1; round <= opts.rounds; round++) {
    const hits = await index.search(q, {
      k: opts.pool,
      category: opts.category ?? null,
      useVector: false,
      exclude: new Set(judged.keys()),
    });
    if (!hits.length) break;
    const found = [...judged.values()].filter((j) => j.p >= opts.tau).map((j) => j.r.chunk);
    const jp = await judgePassages(judge, query, hits.map((h) => h.chunk), round > 1 ? found : []);
    ms += jp.ms;
    calls += jp.calls;
    hits.forEach((h, i) => judged.set(h.chunk.id, { r: h, p: jp.probs[i], round }));
    rounds.push({ round, query: q, hits: hits.map((h, i) => ({ chunkId: h.chunk.id, p: +jp.probs[i].toFixed(3) })) });

    const fresh = hits.filter((_, i) => jp.probs[i] >= opts.tau).map((h) => h.chunk);
    if (!fresh.length) break;
    const terms = expansionTerms(index, query, fresh, opts.terms);
    if (!terms.length) break;
    q = `${query} ${terms.join(" ")}`;
  }
  return { judged: [...judged.values()].sort((a, b) => b.p - a.p), rounds, ms, calls };
}
