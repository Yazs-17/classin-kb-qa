import assert from "node:assert/strict";
import { test } from "node:test";
import { chunkDoc, parseDoc } from "../src/ingest.ts";
import { parseDraft } from "../src/generate.ts";
import { queryCoverage, tokenize } from "../src/text.ts";
import type { RetrievedChunk } from "../src/types.ts";
import { locateQuote, verifyDraft } from "../src/verify.ts";

const RAW = `---
title: 退款政策
category: 售后
updated_at: 2026-11-10
---
# 退款政策

> 备注：演示数据

## 个人版

个人版自购买之日起 7 天内可以申请全额退款。

超过 7 天的订单按剩余天数比例退款，并扣除 10% 的手续费。

## 机构版

机构版的退款按采购合同约定执行。
`;

const doc = parseDoc("refund", RAW);
const chunks = chunkDoc(doc);
const retrieved: RetrievedChunk[] = chunks.map((chunk) => ({ chunk, bm25: 1, vector: null, coverage: 1, fused: 1 }));

test("frontmatter 解析与按标题切块，偏移能回到原文", () => {
  assert.equal(doc.title, "退款政策");
  assert.equal(doc.category, "售后");
  assert.equal(chunks.length, 2, "不同小节不合并，引用块不入库");
  for (const c of chunks) assert.equal(doc.text.slice(c.start, c.end), c.text);
  assert.deepEqual(chunks[1].headings, ["退款政策", "机构版"]);
});

test("引用定位：忽略空白和全半角差异，能映射回原文位置", () => {
  const c = chunks[0];
  const loc = locateQuote(c.text, c.start, "扣除10%的手续费", 4);
  assert.ok(loc && loc !== "too_short");
  assert.equal(doc.text.slice(loc.start, loc.end), "扣除 10% 的手续费");
  assert.equal(locateQuote(c.text, c.start, "扣除 20% 的手续费", 4), null);
  assert.equal(locateQuote(c.text, c.start, "退款", 4), "too_short");
});

test("校验：伪造引用、编造数字、无引用的句子都会被删掉", () => {
  const v = verifyDraft(
    {
      status: "answered",
      sentences: [
        { text: "购买 7 天内可以申请全额退款。", citations: [{ chunkId: chunks[0].id, quote: "个人版自购买之日起 7 天内可以申请全额退款" }] },
        { text: "超过 7 天扣除 15% 手续费。", citations: [{ chunkId: chunks[0].id, quote: "并扣除 10% 的手续费" }] },
        { text: "机构版可以随时退款。", citations: [{ chunkId: chunks[1].id, quote: "机构版可以随时退款" }] },
        { text: "退款会在 3 天内到账。", citations: [] },
        { text: "按合同执行。", citations: [{ chunkId: "other#0", quote: "机构版的退款按采购合同约定执行" }] },
      ],
    },
    retrieved,
    "退款政策",
  );
  assert.equal(v.sentences.length, 1);
  assert.deepEqual(v.dropped.map((d) => d.reason), ["number_unsupported", "quote_not_found", "no_citation", "chunk_not_retrieved"]);
  assert.equal(v.citations[0].quote, "个人版自购买之日起 7 天内可以申请全额退款");
});

test("校验：用户问题里出现的数字允许在回答中复述", () => {
  const v = verifyDraft(
    {
      status: "answered",
      sentences: [{ text: "您购买 5 天，在 7 天内可以申请全额退款。", citations: [{ chunkId: chunks[0].id, quote: "个人版自购买之日起 7 天内可以申请全额退款" }] }],
    },
    retrieved,
    "买了5天能退吗",
  );
  assert.equal(v.sentences.length, 1);
});

test("模型输出解析：编号映射回 chunk，结构非法直接抛错", () => {
  const d = parseDraft('{"status":"answered","sentences":[{"text":"x","citations":[{"id":"S2","quote":"y"}]}]}', retrieved);
  assert.equal(d.sentences[0].citations[0].chunkId, chunks[1].id);
  assert.throws(() => parseDraft("不是 JSON", retrieved));
  assert.throws(() => parseDraft('{"status":"maybe","sentences":[]}', retrieved));
});

test("覆盖率：知识库里没有的概念会拉低覆盖率", () => {
  const text = "个人版的云端回放保存 90 天";
  const set = new Set(tokenize(text));
  assert.ok(queryCoverage("个人版回放保存多久", set, text) > 0.9);
  assert.ok(queryCoverage("回放能自动生成文字稿吗", set, text) < 0.4);
});
