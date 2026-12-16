import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { Category, Chunk, Doc } from "./types.ts";

const CATEGORIES: Category[] = ["售前", "售后", "操作"];

export function parseDoc(id: string, raw: string): Doc {
  const m = raw.match(/^---\n([\s\S]*?)\n---\n/);
  const meta: Record<string, string> = {};
  if (m) {
    for (const line of m[1].split("\n")) {
      const i = line.indexOf(":");
      if (i > 0) meta[line.slice(0, i).trim()] = line.slice(i + 1).trim();
    }
  }
  const text = m ? raw.slice(m[0].length) : raw;
  const category = CATEGORIES.includes(meta.category as Category) ? (meta.category as Category) : "操作";
  return { id, title: meta.title ?? id, category, updatedAt: meta.updated_at ?? "", text };
}

/**
 * 按 Markdown 标题切节，节内按段落合并到 maxChars 左右。
 * 每个 chunk 记录在原文中的 start/end，回答里的引用可以精确定位回原文。
 * 不跨标题合并，保证一个 chunk 只讲一件事，引用出处更准。
 */
export function chunkDoc(doc: Doc, maxChars = 260): Chunk[] {
  const chunks: Chunk[] = [];
  const headings: string[] = [];
  let buf: { start: number; end: number } | null = null;

  const flush = () => {
    if (!buf) return;
    const text = doc.text.slice(buf.start, buf.end);
    chunks.push({
      id: `${doc.id}#${chunks.length}`,
      docId: doc.id,
      docTitle: doc.title,
      category: doc.category,
      headings: [...headings],
      text,
      start: buf.start,
      end: buf.end,
    });
    buf = null;
  };

  // 以空行分段，记录每段的偏移
  const re = /[^\n]+(?:\n[^\n]+)*/g;
  for (const m of doc.text.matchAll(re)) {
    const para = m[0];
    const start = m.index ?? 0;
    const end = start + para.length;
    const h = para.match(/^(#{1,6})\s+(.*)$/);
    if (h) {
      flush();
      const level = h[1].length;
      headings.length = Math.max(0, level - 1);
      headings[level - 1] = h[2].trim();
      continue;
    }
    if (para.startsWith(">")) continue; // 引用块是文档备注，不进入检索
    if (buf && end - buf.start > maxChars) flush();
    buf = buf ? { start: buf.start, end } : { start, end };
  }
  flush();
  return chunks;
}

export function loadKnowledgeBase(dir: string): { docs: Doc[]; chunks: Chunk[] } {
  const docs = readdirSync(dir)
    .filter((f) => f.endsWith(".md"))
    .sort()
    .map((f) => parseDoc(basename(f, ".md"), readFileSync(join(dir, f), "utf8")));
  return { docs, chunks: docs.flatMap((d) => chunkDoc(d)) };
}
