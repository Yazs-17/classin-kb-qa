import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { BM25 } from "./bm25.ts";
import { loadKnowledgeBase } from "./ingest.ts";
import { cosine, embed, type LlmConfig } from "./llm.ts";
import { queryCoverage, tokenize, tokenizeQuery } from "./text.ts";
import type { Category, Chunk, Doc, RetrievedChunk } from "./types.ts";

export interface SearchOptions {
  k?: number;
  category?: Category | null;
}

/** 检索时给 chunk 拼上文档标题和小标题，让“退款多久到账”这类问题能匹配到“申请流程”小节 */
function indexText(c: Chunk): string {
  return `${c.docTitle} ${c.headings.join(" ")} ${c.text}`;
}

export class KnowledgeIndex {
  docs: Doc[] = [];
  chunks: Chunk[] = [];
  private bm25 = new BM25([]);
  private tokenSets: Set<string>[] = [];
  private vectors: number[][] | null = null;
  private kbDir: string;
  private cacheFile: string;
  private llm: LlmConfig | null;

  constructor(kbDir: string, cacheFile: string, llm: LlmConfig | null) {
    this.kbDir = kbDir;
    this.cacheFile = cacheFile;
    this.llm = llm;
  }

  async build(): Promise<{ docs: number; chunks: number; vector: boolean }> {
    const { docs, chunks } = loadKnowledgeBase(this.kbDir);
    this.docs = docs;
    this.chunks = chunks;
    this.bm25 = new BM25(chunks.map(indexText));
    this.tokenSets = chunks.map((c) => new Set(tokenize(indexText(c))));
    this.vectors = null;
    if (this.llm?.embedModel) {
      try {
        this.vectors = await this.embedChunks(chunks);
      } catch (e) {
        // 向量化失败时退化为纯关键词检索，不影响可用性
        console.warn("[index] embedding 失败，退化为 BM25：", (e as Error).message);
      }
    }
    return { docs: docs.length, chunks: chunks.length, vector: this.vectors !== null };
  }

  private async embedChunks(chunks: Chunk[]): Promise<number[][]> {
    const cfg = this.llm!;
    const key = (c: Chunk) => createHash("sha1").update(`${cfg.embedModel}\n${indexText(c)}`).digest("hex");
    const cache: Record<string, number[]> = existsSync(this.cacheFile)
      ? JSON.parse(readFileSync(this.cacheFile, "utf8"))
      : {};
    const missing = chunks.filter((c) => !cache[key(c)]);
    if (missing.length) {
      const vecs = await embed(cfg, missing.map(indexText));
      missing.forEach((c, i) => (cache[key(c)] = vecs[i]));
      mkdirSync(dirname(this.cacheFile), { recursive: true });
      writeFileSync(this.cacheFile, JSON.stringify(cache));
    }
    return chunks.map((c) => cache[key(c)]);
  }

  get vectorEnabled(): boolean {
    return this.vectors !== null;
  }

  idf(tok: string): number {
    return this.bm25.idf(tok);
  }

  getDoc(id: string): Doc | undefined {
    return this.docs.find((d) => d.id === id);
  }

  /** 混合检索：BM25 + 向量（可选），用 RRF 融合排序；同时计算关键词覆盖率供拒答门控使用 */
  async search(query: string, opts: SearchOptions = {}): Promise<RetrievedChunk[]> {
    const k = opts.k ?? 5;
    const qt = tokenizeQuery(query);
    const candidates = this.chunks
      .map((chunk, i) => ({ chunk, i }))
      .filter(({ chunk }) => !opts.category || chunk.category === opts.category);
    if (!candidates.length || !qt.length) return [];

    let qVec: number[] | null = null;
    if (this.vectors && this.llm) {
      try {
        [qVec] = await embed(this.llm, [query]);
      } catch (e) {
        console.warn("[search] 查询向量化失败，本次只用 BM25：", (e as Error).message);
      }
    }

    const scored = candidates.map(({ chunk, i }) => {
      return {
        chunk,
        bm25: this.bm25.score(i, qt),
        vector: qVec ? cosine(qVec, this.vectors![i]) : null,
        coverage: queryCoverage(query, this.tokenSets[i], indexText(chunk)),
        fused: 0,
      };
    });

    const rrf = (key: "bm25" | "vector") => {
      const ranked = [...scored].filter((s) => (s[key] ?? 0) > 0).sort((a, b) => (b[key] ?? 0) - (a[key] ?? 0));
      ranked.forEach((s, rank) => (s.fused += 1 / (60 + rank + 1)));
    };
    rrf("bm25");
    if (qVec) rrf("vector");

    return scored
      .filter((s) => s.fused > 0)
      .sort((a, b) => b.fused - a.fused)
      .slice(0, k);
  }
}
