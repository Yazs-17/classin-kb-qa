import { tokenize } from "./text.ts";

/** 最小 BM25 实现。文档量在万级以内时，内存索引足够；更大规模换成 ES / OpenSearch。 */
export class BM25 {
  private docs: Map<string, number>[] = [];
  private lens: number[] = [];
  private df = new Map<string, number>();
  private avgLen = 0;
  private k1: number;
  private b: number;

  constructor(texts: string[], k1 = 1.2, b = 0.75) {
    this.k1 = k1;
    this.b = b;
    for (const t of texts) {
      const tf = new Map<string, number>();
      const toks = tokenize(t);
      for (const tok of toks) tf.set(tok, (tf.get(tok) ?? 0) + 1);
      for (const tok of tf.keys()) this.df.set(tok, (this.df.get(tok) ?? 0) + 1);
      this.docs.push(tf);
      this.lens.push(toks.length);
    }
    this.avgLen = this.lens.reduce((a, b) => a + b, 0) / Math.max(1, this.lens.length);
  }

  get size(): number {
    return this.docs.length;
  }

  idf(tok: string): number {
    const n = this.docs.length;
    const df = this.df.get(tok) ?? 0;
    return Math.log(1 + (n - df + 0.5) / (df + 0.5));
  }

  has(i: number, tok: string): boolean {
    return this.docs[i].has(tok);
  }

  score(i: number, queryTokens: string[]): number {
    const tf = this.docs[i];
    const len = this.lens[i];
    let s = 0;
    for (const q of queryTokens) {
      const f = tf.get(q);
      if (!f) continue;
      s += (this.idf(q) * f * (this.k1 + 1)) / (f + this.k1 * (1 - this.b + (this.b * len) / this.avgLen));
    }
    return s;
  }
}
