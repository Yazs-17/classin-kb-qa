import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { agreement, auroc, cohenKappa, ece } from "../scripts/metrics.ts";
import { lettersToProbs, LogprobJudge, renderState, type Judge, type JudgeQuestion, type JudgeState } from "../src/judge.ts";
import type { LlmConfig } from "../src/llm.ts";
import { ask, loadPipelineConfig, parseFeatures } from "../src/pipeline.ts";
import { KnowledgeIndex } from "../src/retrieve.ts";

const KB = join(resolve(fileURLToPath(import.meta.url), "../../.."), "data/kb");

/** 假判断模型：按 state 和问题内容返回预设概率 */
function fakeJudge(fn: (state: string, q: JudgeQuestion) => { p?: number; choice?: string }): Judge & { calls: number } {
  const j = {
    name: "fake",
    calls: 0,
    async systemOne(state: JudgeState, questions: Record<string, JudgeQuestion>) {
      j.calls++;
      const text = renderState(state);
      const answers = Object.fromEntries(Object.entries(questions).map(([id, q]) => {
        const r = fn(text, q);
        if (q.type === "noul") return [id, { p: r.p ?? 0 }];
        const probs = Object.fromEntries(Object.keys(q.criteria).map((k) => [k, k === r.choice ? 0.9 : 0.05]));
        return [id, { choice: r.choice, probs, confidence: 0.9 }];
      }));
      return { answers, ms: 10 };
    },
  };
  return j;
}

test("logprob 归一化：只在选项字母之间做 softmax，缺失选项视为极低概率", () => {
  const p = lettersToProbs([{ token: "A", logprob: Math.log(0.6) }, { token: "B", logprob: Math.log(0.2) }, { token: "C", logprob: -1 }], 2);
  assert.ok(Math.abs(p[0] - 0.75) < 1e-9);
  assert.ok(Math.abs(p[1] - 0.25) < 1e-9);
  const q = lettersToProbs([{ token: " A", logprob: -0.01 }], 3);
  assert.ok(q[0] > 0.99 && q[1] < 0.01);
  assert.deepEqual(lettersToProbs([], 2), [0.5, 0.5]);
});

test("一致性指标：κ、AUROC、ECE 的边界情况", () => {
  assert.equal(cohenKappa(["a", "b", "a", "b"], ["a", "b", "a", "b"]), 1);
  assert.equal(agreement(["a", "b"], ["a", "a"]), 0.5);
  // 一致率 50%、随机一致也是 50% → κ = 0
  assert.equal(cohenKappa(["a", "a", "b", "b"], ["a", "b", "a", "b"]), 0);
  assert.equal(auroc([0.9, 0.8, 0.1], [true, true, false]), 1);
  assert.equal(auroc([0.1, 0.9], [true, false]), 0);
  assert.equal(auroc([0.5], [true]), null);
  assert.ok(ece([0.9, 0.9, 0.1, 0.1], [true, true, false, false]).ece < 0.11);
});

let server: Server;
let base = "";
before(async () => {
  // 模拟支持 logprobs 的 OpenAI 兼容接口：材料里有“7 个工作日”就选“是/支持”对应的字母。
  // 判断模型会按正序、倒序各问一次，所以这里按选项文字找字母，而不是固定回答 A
  server = createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const content = String(JSON.parse(raw).messages[1].content);
    const yes = content.includes("7 个工作日");
    const letterOf = (re: RegExp) => content.match(re)?.[1] ?? "A";
    const pos = letterOf(/([A-J])\. (?:是，该陈述成立|支持)/);
    const neg = letterOf(/([A-J])\. (?:否，该陈述不成立|矛盾)/);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ choices: [{ logprobs: { content: [{ top_logprobs: [
      { token: yes ? pos : neg, logprob: -0.1 },
      { token: yes ? neg : pos, logprob: -2.5 },
    ] }] } }] }));
  });
  await new Promise<void>((ok) => server.listen(0, ok));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());

test("本地判断模型：noul 返回“是”的概率，choice 返回选项与置信度", async () => {
  const j = new LogprobJudge({ baseUrl: base, apiKey: "x", model: "fake", timeoutMs: 3000 });
  const r = await j.systemOne({ 资料: "款项在 7 个工作日内原路退回" }, {
    a: { type: "noul", instructions: "资料说明了到账时间" },
    b: { type: "choice", instructions: "关系", criteria: { supports: "支持", contradicts: "矛盾" } },
  });
  assert.ok(r.answers.a.p! > 0.9);
  assert.equal(r.answers.b.choice, "supports");
  assert.ok(r.answers.b.confidence! > 0.9);
});

test("段落门控：Jev 判定所有段落都不能回答时拒答，不调用生成模型", async () => {
  const idx = new KnowledgeIndex(KB, "/tmp/kbqa-judge-cache.json", null);
  await idx.build();
  const judge = fakeJudge(() => ({ p: 0.05 }));
  const cfg = { ...loadPipelineConfig({}), features: parseFeatures("passage,gen:llm") };
  const llm: LlmConfig = { baseUrl: "http://127.0.0.1:9", apiKey: "x", chatModel: "never-called", embedModel: null, timeoutMs: 500 };
  const r = await ask(idx, llm, cfg, "回放能在线剪辑吗？", { judge });
  assert.equal(r.status, "refused");
  assert.equal(r.refusalReason, "passage_gate");
  assert.equal(r.cost!.llmCalls, 0);
  assert.ok(r.cost!.judgeCalls >= 1);
});

test("检索前路由：判为无关的问题不检索，直接拒答", async () => {
  const idx = new KnowledgeIndex(KB, "/tmp/kbqa-judge-cache.json", null);
  await idx.build();
  const judge = fakeJudge((_, q) => (q.type === "choice" ? { choice: "无关" } : { p: 1 }));
  const cfg = { ...loadPipelineConfig({}), features: parseFeatures("route,passage") };
  const r = await ask(idx, null, cfg, "帮我写一首诗", { judge });
  assert.equal(r.refusalReason, "out_of_scope");
  assert.equal(judge.calls, 1);
});

test("Jev 抽取：只挑判断为能回答的原文句子，回答带出处", async () => {
  const idx = new KnowledgeIndex(KB, "/tmp/kbqa-judge-cache.json", null);
  await idx.build();
  const judge = fakeJudge((state) => ({ p: /【句子】\n[^\n]*7 个工作日内原路退回/.test(state) || state.includes("【资料】") ? 0.9 : 0.1 }));
  const cfg = { ...loadPipelineConfig({}), features: parseFeatures("passage,gen:judge") };
  const r = await ask(idx, null, cfg, "退款审核通过后多久到账", { judge });
  assert.equal(r.mode, "judge");
  assert.equal(r.sentences.length, 1);
  assert.match(r.sentences[0].text, /7 个工作日/);
  const c = r.citations[0];
  assert.equal(idx.getDoc(c.docId)!.text.slice(c.start, c.end), c.quote);
});
