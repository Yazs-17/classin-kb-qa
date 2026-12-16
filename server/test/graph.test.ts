import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { fuseGraph, GraphIndex } from "../src/graph.ts";
import type { LlmConfig } from "../src/llm.ts";
import { KnowledgeIndex } from "../src/retrieve.ts";

const KB = join(resolve(fileURLToPath(import.meta.url), "../../.."), "data/kb");
let server: Server;
let llm: LlmConfig;
let extractCalls = 0;

// 假模型：抽取时按片段内容返回固定的实体关系，查询时返回固定关键词
before(async () => {
  server = createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const { messages } = JSON.parse(raw);
    const sys = String(messages[0].content);
    const user = String(messages[1].content);
    let out: unknown;
    if (sys.includes("抽取实体和关系")) {
      extractCalls++;
      if (user.includes("云端存储空间 20GB")) {
        out = {
          entities: [{ name: "个人版", type: "版本", desc: "单个教室最多 6 人上台，云端存储空间 20GB" }],
          relations: [{ src: "个人版", tgt: "云端存储空间", desc: "个人版云端存储空间 20GB", keywords: "版本对比" }],
        };
      } else if (user.includes("分组讨论只有专业版和机构版支持")) {
        out = {
          entities: [{ name: "分组讨论", type: "功能", desc: "最多 20 个小组，只有专业版和机构版支持" }],
          relations: [{ src: "分组讨论", tgt: "个人版", desc: "个人版不支持分组讨论", keywords: "版本权限" }],
        };
      } else {
        out = { entities: [], relations: [] };
      }
    } else {
      out = { high_level: ["版本权限"], low_level: ["20GB", "分组讨论"] };
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(out) } }] }));
  });
  await new Promise<void>((ok) => server.listen(0, ok));
  const port = (server.address() as AddressInfo).port;
  llm = { baseUrl: `http://127.0.0.1:${port}`, apiKey: "x", chatModel: "fake", embedModel: null, timeoutMs: 3000 };
});
after(() => server.close());

test("图检索：同名实体跨 chunk 合并，多跳问题的两段资料都能召回并进入融合结果", async () => {
  const idx = new KnowledgeIndex(KB, "/tmp/kbqa-graph-cache.json", null);
  await idx.build();
  const g = new GraphIndex(llm);
  const stats = await g.build(idx.chunks);
  assert.equal(stats.llmCalls, idx.chunks.length);
  assert.equal(extractCalls, idx.chunks.length);
  assert.equal(stats.embedded, false);

  const person = g.entities.get("个人版")!;
  assert.equal(person.chunks.length, 2, "个人版出现在版本对比和分组讨论两段资料里，应合并为一个实体");

  const q = "云端存储 20GB 的版本能用分组讨论吗？";
  const r = await g.query(q);
  assert.deepEqual(r.keywords.low, ["20GB", "分组讨论"]);
  const top = r.ranked.slice(0, 2).map((x) => x.chunkId.split("#")[0]).sort();
  assert.deepEqual(top, ["howto-interaction", "presale-plans"]);

  const fused = fuseGraph(await idx.scoreAll(q), r.ranked, 5);
  const docs = fused.map((h) => h.chunk.docId);
  assert.ok(docs.includes("presale-plans") && docs.includes("howto-interaction"));
});
