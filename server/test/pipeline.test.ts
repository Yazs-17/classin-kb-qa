import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { LlmConfig } from "../src/llm.ts";
import { ask, loadPipelineConfig, REFUSAL_TEXT } from "../src/pipeline.ts";
import { KnowledgeIndex } from "../src/retrieve.ts";
import type { Judge } from "../src/judge.ts";
import { parseFeatures } from "../src/pipeline.ts";

const KB = join(resolve(fileURLToPath(import.meta.url), "../../.."), "data/kb");
const cfg = loadPipelineConfig({});

// 用本地假模型服务模拟 OpenAI 兼容接口，验证“模型说了什么”之后的校验与降级逻辑
let reply: (userPrompt: string) => { status: number; body: unknown };
let server: Server;
let llm: LlmConfig;

before(async () => {
  server = createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const prompt = JSON.parse(raw).messages[1].content as string;
    const r = reply(prompt);
    res.writeHead(r.status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(r.body));
  });
  await new Promise<void>((ok) => server.listen(0, ok));
  const port = (server.address() as AddressInfo).port;
  llm = { baseUrl: `http://127.0.0.1:${port}`, apiKey: "test", chatModel: "fake", embedModel: null, timeoutMs: 3000 };
});
after(() => server.close());

const chat = (obj: unknown) => ({ status: 200, body: { choices: [{ message: { content: JSON.stringify(obj) } }] } });

async function newIndex(withLlm: boolean) {
  const idx = new KnowledgeIndex(KB, "/tmp/kbqa-test-cache.json", withLlm ? llm : null);
  await idx.build();
  return idx;
}

test("检索门控：无关问题不调用模型，直接返回固定拒答话术", async () => {
  let called = false;
  reply = () => ((called = true), chat({ status: "answered", sentences: [] }));
  const r = await ask(await newIndex(true), llm, cfg, "今天北京天气怎么样");
  assert.equal(r.status, "refused");
  assert.equal(r.refusalReason, "retrieval_gate");
  assert.equal(r.refusal, REFUSAL_TEXT);
  assert.equal(called, false);
});

test("模型编造的句子被删除，有依据的句子保留并带原文位置", async () => {
  reply = (prompt) => {
    const id = prompt.match(/\[(S\d+)\] 来源：退款政策 > 个人版与专业版/)![1];
    return chat({
      status: "answered",
      sentences: [
        { text: "超过 7 天的订单按剩余天数比例退款，并扣除 10% 的手续费。", citations: [{ id, quote: "超过 7 天或累计上课时长超过 2 小时的订单，按剩余天数比例退款，并扣除 10% 的手续费" }] },
        { text: "VIP 用户可以免手续费。", citations: [{ id, quote: "VIP 用户可以免手续费" }] },
      ],
    });
  };
  const idx = await newIndex(true);
  const r = await ask(idx, llm, cfg, "退款要扣手续费吗");
  assert.equal(r.status, "partial");
  assert.equal(r.sentences.length, 1);
  const c = r.citations[0];
  assert.equal(idx.getDoc(c.docId)!.text.slice(c.start, c.end), c.quote);
});

test("模型判断资料不足时拒答", async () => {
  reply = () => chat({ status: "insufficient", sentences: [] });
  const r = await ask(await newIndex(true), llm, cfg, "回放能在线剪辑吗？");
  assert.equal(r.status, "refused");
  assert.equal(r.refusalReason, "model_insufficient");
});

test("模型服务异常时降级为抽取模式，回答仍然带出处", async () => {
  reply = () => ({ status: 500, body: { error: "boom" } });
  const r = await ask(await newIndex(true), llm, cfg, "专业版的回放能保存多长时间？");
  assert.equal(r.mode, "extractive");
  assert.ok(r.trace.some((s) => s.name === "generate.fallback"));
  assert.notEqual(r.status, "refused");
  assert.ok(r.citations.length > 0);
});

test("Jev 生成后校验：规则拦不住的语义反转句被删除，标记为部分回答", async () => {
  reply = (prompt) => {
    const id = prompt.match(/\[(S\d+)\] 来源：退款政策 > 个人版与专业版/)![1];
    return chat({
      status: "answered",
      sentences: [
        { text: "超过 7 天的订单按剩余天数比例退款，并扣除 10% 的手续费。", citations: [{ id, quote: "超过 7 天或累计上课时长超过 2 小时的订单，按剩余天数比例退款，并扣除 10% 的手续费" }] },
        { text: "购买 7 天内可以申请全额退款，不受累计上课时长限制。", citations: [{ id, quote: "自购买之日起 7 天内，如果累计上课时长不超过 2 小时，可以申请全额退款" }] },
      ],
    });
  };
  const judge: Judge = {
    name: "fake",
    async systemOne(state, questions) {
      const s = JSON.stringify(state);
      const answers: Record<string, any> = {};
      for (const [k, q] of Object.entries(questions)) {
        answers[k] = q.type === "noul"
          ? { p: 0.9 }
          : s.includes("不受累计上课时长限制")
            ? { choice: "contradicts", probs: { supports: 0.05, contradicts: 0.9, says_nothing: 0.05 }, confidence: 0.9 }
            : { choice: "supports", probs: { supports: 0.9, contradicts: 0.05, says_nothing: 0.05 }, confidence: 0.9 };
      }
      return { answers, ms: 5 };
    },
  };
  const idx = await newIndex(true);
  const plain = await ask(idx, llm, cfg, "退款要扣手续费吗");
  assert.equal(plain.sentences.length, 2, "规则校验放过了语义反转句");
  const r = await ask(idx, llm, { ...cfg, features: parseFeatures("gen:llm,support") }, "退款要扣手续费吗", { judge });
  assert.equal(r.status, "partial");
  assert.equal(r.sentences.length, 1);
  assert.match(r.sentences[0].text, /10%/);
  assert.equal(r.citations.length, 1);
  assert.deepEqual(r.sentences[0].citationNs, [1]);
});
