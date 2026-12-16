import assert from "node:assert/strict";
import { test } from "node:test";
import type { Machine, Task } from "../scripts/annotate.ts";
import { allocate, pickSample, WHY } from "../scripts/sampling.ts";

// 构造一批合成任务：100 条回答（含已知的分歧、问题样本）+ 30 条回答句
function fixture() {
  const tasks: Task[] = [];
  const machine: Record<string, Machine> = {};
  const base: Record<string, string> = {};
  const other: Record<string, string> = {};
  for (let i = 1; i <= 100; i++) {
    const tid = `a${String(i).padStart(3, "0")}`;
    tasks.push({ tid, kind: "answer", qid: `q${i}`, question: `问题 ${i}`, refused: false, sentences: [] });
    base[tid] = i <= 10 ? "wrong" : i <= 15 ? "partial" : "correct";
    machine[tid] = { autoCorrect: i > 20 }; // a011~a020 自动评测说错、标注说对，构成不一致
    if (i === 50 || i === 51 || i === 52) other[tid] = "wrong"; // 3 条实例间分歧
    else other[tid] = base[tid];
  }
  for (let i = 1; i <= 30; i++) {
    const tid = `s${String(i).padStart(3, "0")}`;
    tasks.push({ tid, kind: "support", qid: `q${i}`, question: `问题 ${i}`, sentence: "句", sourceText: "原文" });
    base[tid] = i <= 5 ? "says_nothing" : "supports";
    machine[tid] = { label: "supports" };
  }
  return { tasks, machine, base, other };
}

test("抽样可复现：相同种子得到相同样本，不同种子得到不同样本", () => {
  const f = fixture();
  const a = pickSample({ ...f, kinds: ["answer"], n: 20, seed: 1 }).map((x) => x.tid);
  const b = pickSample({ ...f, kinds: ["answer"], n: 20, seed: 1 }).map((x) => x.tid);
  const c = pickSample({ ...f, kinds: ["answer"], n: 20, seed: 2 }).map((x) => x.tid);
  assert.deepEqual(a, b);
  assert.notDeepEqual(a, c);
});

test("抽样数量正好是 n，没有重复，只含请求的类型", () => {
  const f = fixture();
  const s = pickSample({ ...f, kinds: ["answer", "support"], n: 30, seed: 3 });
  assert.equal(s.length, 30);
  assert.equal(new Set(s.map((x) => x.tid)).size, 30);
  assert.ok(s.every((x) => x.kind === "answer" || x.kind === "support"));
  assert.ok(s.some((x) => x.kind === "support"), "两种类型都应该抽到");
  const onlyAnswer = pickSample({ ...f, kinds: ["answer"], n: 10, seed: 3 });
  assert.ok(onlyAnswer.every((x) => x.kind === "answer"));
});

test("高风险条目优先：标注实例有分歧的 3 条一定被抽中，并带上原因", () => {
  const f = fixture();
  const s = pickSample({ ...f, kinds: ["answer"], n: 20, seed: 4 });
  const byTid = new Map(s.map((x) => [x.tid, x]));
  for (const tid of ["a050", "a051", "a052"]) {
    assert.ok(byTid.has(tid), `${tid} 应该被抽中`);
    assert.ok(byTid.get(tid)!.why.includes(WHY.split));
  }
  // 模型标为 wrong/partial 的有 15 条，抽 20 条时至少抽到一部分
  const risky = s.filter((x) => x.why.includes(WHY.risky)).length;
  assert.ok(risky >= 4, `高风险条目应占一定比例，实际 ${risky}`);
});

test("没有任何标签的条目被抽中时，原因是随机抽查", () => {
  const f = fixture();
  const s = pickSample({ ...f, kinds: ["answer"], n: 60, seed: 5 });
  const plain = s.find((x) => x.why.includes(WHY.random));
  assert.ok(plain);
  assert.deepEqual(plain.why, [WHY.random]);
});

test("exclude 的条目不会再被抽到（用于追加抽样）", () => {
  const f = fixture();
  const first = pickSample({ ...f, kinds: ["answer"], n: 10, seed: 6 });
  const have = new Set(first.map((x) => x.tid));
  const more = pickSample({ ...f, kinds: ["answer"], n: 10, seed: 6, exclude: have });
  assert.equal(more.length, 10);
  assert.ok(more.every((x) => !have.has(x.tid)));
});

test("候选不够时返回全部候选，不会报错或重复", () => {
  const f = fixture();
  const s = pickSample({ ...f, kinds: ["support"], n: 100, seed: 7 });
  assert.equal(s.length, 30);
  assert.equal(new Set(s.map((x) => x.tid)).size, 30);
});

test("没有主标注的任务不进入抽样", () => {
  const f = fixture();
  delete f.base.a001;
  const s = pickSample({ ...f, kinds: ["answer"], n: 100, seed: 8 });
  assert.equal(s.length, 99);
  assert.ok(!s.some((x) => x.tid === "a001"));
});

test("名额分配：某类型候选不足时，名额让给还有余量的类型", () => {
  const share = allocate(["answer", "support"], { answer: 100, support: 2, passage: 0 }, 30);
  assert.equal(share.support, 2);
  assert.equal(share.answer, 28);
});
