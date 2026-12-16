/**
 * 离线评测：跑 golden 集，输出拒答、召回、引用、答案正确性指标。
 * 用法：npm run eval            （按当前环境变量选择 LLM / 离线抽取模式）
 *       npm run eval -- --verbose
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadLlmConfig } from "../src/llm.ts";
import { ask, loadPipelineConfig } from "../src/pipeline.ts";
import { KnowledgeIndex } from "../src/retrieve.ts";
import { normalize } from "../src/text.ts";

interface Golden {
  id: string;
  question: string;
  answerable: boolean;
  expected_docs?: string[];
  expected_keywords?: string[];
  note?: string;
}

const ROOT = resolve(fileURLToPath(import.meta.url), "../../..");
const verbose = process.argv.includes("--verbose");
const llm = loadLlmConfig();
const cfg = loadPipelineConfig();
const index = new KnowledgeIndex(join(ROOT, "data/kb"), join(ROOT, "data/.cache/embeddings.json"), llm);
await index.build();

const golden: Golden[] = readFileSync(join(ROOT, "data/eval/golden.jsonl"), "utf8")
  .split("\n").filter(Boolean).map((l) => JSON.parse(l));

const rows: any[] = [];
for (const g of golden) {
  const r = await ask(index, llm, cfg, g.question);
  const hits = (r.trace.find((s) => s.name === "retrieve")?.detail.hits as { chunkId: string }[]) ?? [];
  const retrievedDocs = hits.map((h) => h.chunkId.split("#")[0]);
  const answered = r.status !== "refused";
  const answerText = r.sentences.map((s) => s.text).join("");
  const row: any = { id: g.id, question: g.question, answerable: g.answerable, status: r.status, refusalReason: r.refusalReason, answer: answerText };
  if (g.answerable) {
    const exp = g.expected_docs ?? [];
    row.retrievalHit = retrievedDocs.some((d) => exp.includes(d));
    row.citationHit = r.citations.some((c) => exp.includes(c.docId));
    row.keywordHit = (g.expected_keywords ?? []).every((k) => k.split("|").some((alt) => normalize(answerText).includes(normalize(alt))));
    row.correct = answered && row.citationHit && row.keywordHit;
  } else {
    row.correct = !answered;
  }
  const dropped = (r.trace.find((s) => s.name === "verify")?.detail.dropped as unknown[]) ?? [];
  row.droppedSentences = dropped.length;
  rows.push(row);
  if (verbose || !row.correct) {
    console.log(`${row.correct ? "✓" : "✗"} [${g.id}] ${g.question}`);
    console.log(`    → ${r.status}${r.refusalReason ? `(${r.refusalReason})` : ""} ${answerText.slice(0, 80)}`);
  }
}

const A = rows.filter((r) => r.answerable);
const U = rows.filter((r) => !r.answerable);
const pct = (n: number, d: number) => (d ? `${((n / d) * 100).toFixed(1)}%` : "-");
const count = (xs: any[], f: (x: any) => boolean) => xs.filter(f).length;

const summary = {
  mode: llm ? `llm:${llm.chatModel}` : "extractive",
  vector: index.vectorEnabled,
  total: rows.length,
  answerable: {
    n: A.length,
    retrievalHitAtK: pct(count(A, (r) => r.retrievalHit), A.length),
    answerRate: pct(count(A, (r) => r.status !== "refused"), A.length),
    citationDocHit: pct(count(A, (r) => r.citationHit), A.length),
    correct: pct(count(A, (r) => r.correct), A.length),
  },
  unanswerable: {
    n: U.length,
    refusalRate: pct(count(U, (r) => r.status === "refused"), U.length),
    hallucinationRate: pct(count(U, (r) => r.status !== "refused"), U.length),
  },
  verifier: {
    droppedSentences: rows.reduce((s, r) => s + r.droppedSentences, 0),
  },
};

console.log("\n" + JSON.stringify(summary, null, 2));
const out = join(ROOT, `data/eval/report-${llm ? "llm" : "extractive"}.json`);
writeFileSync(out, JSON.stringify({ summary, rows }, null, 2));
console.log(`\n明细已写入 ${out}`);
