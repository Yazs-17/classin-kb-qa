/**
 * 人工标注：从评测结果生成标注任务，并提供一个本地标注页面。
 *
 *   npm run annotate -- prepare [--answers 160] [--passages 120] [--support 100] [--seed 7]
 *   npm run annotate -- serve --annotator 张三 [--port 8788]
 *
 * 三类任务：
 *   answer   系统最终输出（回答或拒答）对不对 → 用来检验自动评测指标本身是否可信
 *   passage  这段资料是否包含回答所需信息     → 检验 Jev 段落门控
 *   support  这句回答和引用原文是什么关系     → 检验 Jev 生成后校验
 *
 * 标注是盲标：页面不显示机器的判断，机器结果单独存在 machine.json。
 * 多人标注各自一个 labels-<名字>.jsonl，可以计算人与人之间的一致率作为上限参考。
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { loadKnowledgeBase } from "../src/ingest.ts";
import { normalize } from "../src/text.ts";
import type { BenchRow } from "./bench.ts";
import { ANNO_DIR, arg, BENCH_DIR, loadGolden, readJsonl, rng, ROOT, shuffle } from "./common.ts";

export type TaskKind = "answer" | "passage" | "support";

export interface Task {
  tid: string;
  kind: TaskKind;
  qid: string;
  question: string;
  /** answer：系统输出 */
  refused?: boolean;
  sentences?: { text: string; sources: { title: string; quote: string }[] }[];
  /** passage：资料 */
  chunkTitle?: string;
  chunkText?: string;
  /** support：回答句与原文 */
  sentence?: string;
  sourceText?: string;
}

export interface Machine {
  /** answer：自动评测判定正确与否；produced 记录哪些方案产生了这个输出 */
  autoCorrect?: boolean;
  produced?: string[];
  /** passage：Jev 概率 */
  p?: number;
  /** support：Jev 选项与概率 */
  label?: string;
  probs?: Record<string, number>;
}

export const LABELS: Record<string, { key: string; text: string }[]> = {
  answered: [
    { key: "correct", text: "正确：答到点上，内容与知识库一致" },
    { key: "partial", text: "部分正确：有遗漏，但没有错误信息" },
    { key: "wrong", text: "错误：与知识库不符，或有编造内容" },
    { key: "offpoint", text: "答非所问：内容没错，但没回答客户问的点" },
  ],
  refused: [
    { key: "refuse_ok", text: "拒答合理：知识库确实没有答案" },
    { key: "refuse_bad", text: "不该拒答：知识库里有答案" },
  ],
  passage: [
    { key: "yes", text: "包含回答所需信息（完整答案或必要的一环）" },
    { key: "no", text: "不包含" },
  ],
  support: [
    { key: "supports", text: "支持：原文写了，或能直接推出" },
    { key: "contradicts", text: "矛盾：原文说法相反，或数字、条件不一致" },
    { key: "says_nothing", text: "未提及：原文没涉及这句话说的内容" },
  ],
};

function loadBench(): { id: string; rows: BenchRow[] }[] {
  if (!existsSync(BENCH_DIR)) return [];
  return readdirSync(BENCH_DIR)
    .filter((f) => /^[A-Z]\d\.json$/.test(f))
    .sort()
    .map((f) => {
      const j = JSON.parse(readFileSync(join(BENCH_DIR, f), "utf8"));
      return { id: j.variant.id as string, rows: j.rows as BenchRow[] };
    });
}

/** 按概率分桶分层抽样，保证高、中、低概率区间都有样本，校准曲线才有意义 */
function stratified<T>(items: T[], score: (t: T) => number, n: number, rand: () => number): T[] {
  if (items.length <= n) return items;
  const bins: T[][] = [[], [], [], [], []];
  for (const it of items) bins[Math.min(4, Math.floor(score(it) * 5))].push(it);
  const shuffled = bins.map((b) => shuffle(b, rand));
  const out: T[] = [];
  while (out.length < n) {
    let added = false;
    for (const b of shuffled) {
      if (out.length >= n) break;
      const x = b.shift();
      if (x) {
        out.push(x);
        added = true;
      }
    }
    if (!added) break;
  }
  return out;
}

function prepare() {
  const seed = Number(arg("seed") ?? 7);
  const rand = rng(seed);
  const nAnswers = Number(arg("answers") ?? 160);
  const nPassages = Number(arg("passages") ?? 120);
  const nSupport = Number(arg("support") ?? 100);
  const bench = loadBench();
  if (!bench.length) throw new Error("没有找到评测结果，请先运行 npm run bench");
  const golden = new Map(loadGolden().map((g) => [g.id, g]));
  const { chunks } = loadKnowledgeBase(join(ROOT, "data/kb"));
  const chunkById = new Map(chunks.map((c) => [c.id, c]));
  const title = (id: string) => {
    const c = chunkById.get(id);
    return c ? [c.docTitle, ...c.headings.slice(1)].join(" > ") : id;
  };

  // answer：同一题同样的输出只标一次
  const answers = new Map<string, { task: Task; machine: Machine }>();
  for (const { id: vid, rows } of bench) {
    for (const r of rows) {
      const refused = r.status === "refused";
      const key = `${r.id}|${refused ? "REFUSED" : normalize(r.answer)}`;
      const hit = answers.get(key);
      if (hit) {
        hit.machine.produced!.push(vid);
        continue;
      }
      answers.set(key, {
        task: {
          tid: "",
          kind: "answer",
          qid: r.id,
          question: r.question,
          refused,
          sentences: r.sentences.map((s) => ({ text: s.text, sources: s.citations.map((c) => ({ title: title(c.chunkId), quote: c.quote })) })),
        },
        machine: { autoCorrect: r.correct, produced: [vid] },
      });
    }
  }

  // passage：同一题同一段只标一次；概率优先取 J2（单轮判断），否则取首个出现的
  const passages = new Map<string, { task: Task; machine: Machine; from: string }>();
  for (const { id: vid, rows } of bench) {
    for (const r of rows) {
      for (const p of r.passage ?? []) {
        const key = `${r.id}|${p.chunkId}`;
        const cur = passages.get(key);
        if (cur && !(vid === "J2" && cur.from !== "J2")) continue;
        const c = chunkById.get(p.chunkId);
        if (!c) continue;
        passages.set(key, {
          task: { tid: "", kind: "passage", qid: r.id, question: r.question, chunkTitle: title(c.id), chunkText: c.text },
          machine: { p: p.p },
          from: vid,
        });
      }
    }
  }

  // support：只有生成式方案的句子才经过 Jev 支持判断
  const supports = new Map<string, { task: Task; machine: Machine }>();
  for (const { rows } of bench) {
    for (const r of rows) {
      for (const s of r.support ?? []) {
        const key = `${r.id}|${normalize(s.sentence)}`;
        if (supports.has(key)) continue;
        // 被 Jev 删掉的句子不在最终回答里，所以原文按 trace 里记录的 chunkIds 取
        const texts = (s.chunkIds ?? []).map((id) => chunkById.get(id)?.text).filter(Boolean) as string[];
        if (!texts.length) continue;
        supports.set(key, {
          task: { tid: "", kind: "support", qid: r.id, question: r.question, sentence: s.sentence, sourceText: texts.join("\n\n") },
          machine: { label: s.label, probs: s.probs },
        });
      }
    }
  }

  const pickA = shuffle([...answers.values()], rand).slice(0, nAnswers);
  const pickP = stratified([...passages.values()], (x) => x.machine.p ?? 0, nPassages, rand);
  const pickS = stratified([...supports.values()], (x) => x.machine.probs?.supports ?? 0, nSupport, rand);

  const tasks: Task[] = [];
  const machine: Record<string, Machine> = {};
  const add = (kind: string, xs: { task: Task; machine: Machine }[]) => xs.forEach((x, i) => {
    const tid = `${kind[0]}${String(i + 1).padStart(3, "0")}`;
    tasks.push({ ...x.task, tid });
    machine[tid] = x.machine;
  });
  add("answer", pickA);
  add("passage", pickP);
  add("support", pickS);

  mkdirSync(ANNO_DIR, { recursive: true });
  writeFileSync(join(ANNO_DIR, "tasks.json"), JSON.stringify({ seed, createdAt: new Date().toISOString(), tasks }, null, 2));
  writeFileSync(join(ANNO_DIR, "machine.json"), JSON.stringify(machine, null, 2));
  console.log(`标注任务已生成：answer ${pickA.length}/${answers.size}，passage ${pickP.length}/${passages.size}，support ${pickS.length}/${supports.size}`);
  console.log(`下一步：npm run annotate -- serve --annotator 你的名字`);
  void golden;
}

function serve() {
  const annotator = (arg("annotator") ?? "").trim();
  if (!/^[\p{L}\p{N}_-]{1,20}$/u.test(annotator)) throw new Error("请用 --annotator 指定标注人（字母、数字、中文，最多 20 字）");
  const port = Number(arg("port") ?? 8788);
  const tasksFile = join(ANNO_DIR, "tasks.json");
  if (!existsSync(tasksFile)) throw new Error("没有标注任务，请先运行 npm run annotate -- prepare");
  const { tasks } = JSON.parse(readFileSync(tasksFile, "utf8")) as { tasks: Task[] };
  const tids = new Set(tasks.map((t) => t.tid));
  const labelFile = join(ANNO_DIR, `labels-${annotator}.jsonl`);
  // 每位标注人看到的顺序不同，减少顺序效应；同一人每次打开顺序一致
  const seed = [...annotator].reduce((s, ch) => s * 31 + ch.charCodeAt(0), 7);
  const ordered = shuffle(tasks, rng(seed));
  const { docs } = loadKnowledgeBase(join(ROOT, "data/kb"));

  createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(body));
    };
    try {
      if (req.method === "GET" && url.pathname === "/") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        return res.end(PAGE);
      }
      if (req.method === "GET" && url.pathname === "/api/state") {
        const labels: Record<string, string> = {};
        for (const l of readJsonl<{ tid: string; label: string }>(labelFile)) labels[l.tid] = l.label;
        return json(200, { annotator, tasks: ordered, labels, options: LABELS, docs: docs.map((d) => ({ title: d.title, text: d.text })) });
      }
      if (req.method === "POST" && url.pathname === "/api/label") {
        let raw = "";
        for await (const c of req) {
          raw += c;
          if (raw.length > 4096) return json(413, { error: "too large" });
        }
        const body = JSON.parse(raw || "{}");
        const task = tasks.find((t) => t.tid === body.tid);
        if (!task || !tids.has(body.tid)) return json(400, { error: "tid 不存在" });
        const group = task.kind === "answer" ? (task.refused ? "refused" : "answered") : task.kind;
        if (!LABELS[group].some((o) => o.key === body.label)) return json(400, { error: "label 非法" });
        appendFileSync(labelFile, JSON.stringify({ tid: body.tid, label: body.label, annotator, at: new Date().toISOString() }) + "\n");
        return json(200, { ok: true });
      }
      json(404, { error: "not found" });
    } catch (e) {
      json(500, { error: (e as Error).message });
    }
  }).listen(port, "127.0.0.1", () => {
    console.log(`标注页面：http://127.0.0.1:${port}  （标注人：${annotator}，结果写入 ${labelFile}）`);
  });
}

const PAGE = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>知识库问答 · 人工标注</title>
<style>
body{font:15px/1.6 system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;margin:0;background:#f6f7f9;color:#1f2328}
.wrap{display:grid;grid-template-columns:minmax(0,1fr) 380px;gap:16px;max-width:1280px;margin:0 auto;padding:16px}
.card{background:#fff;border:1px solid #d8dee4;border-radius:8px;padding:16px 20px}
h1{font-size:16px;margin:0 0 8px}.muted{color:#656d76;font-size:13px}
.q{font-size:17px;font-weight:600;margin:8px 0 12px}
.kind{display:inline-block;font-size:12px;padding:2px 8px;border-radius:10px;background:#ddf4ff;color:#0969da}
.box{background:#f6f8fa;border-left:3px solid #8c959f;padding:8px 12px;margin:8px 0;white-space:pre-wrap}
.src{font-size:13px;color:#57606a;margin:2px 0 0 12px}
.opts button{display:block;width:100%;text-align:left;margin:6px 0;padding:10px 12px;border:1px solid #d0d7de;border-radius:6px;background:#fff;cursor:pointer;font-size:14px}
.opts button.on{background:#dafbe1;border-color:#2da44e}
.opts button:hover{border-color:#0969da}
.nav{display:flex;gap:8px;margin-top:12px}.nav button{padding:6px 12px}
.bar{height:6px;background:#eaeef2;border-radius:3px;overflow:hidden;margin:6px 0}.bar i{display:block;height:100%;background:#2da44e}
.side{max-height:calc(100vh - 32px);overflow:auto;position:sticky;top:16px}
.side pre{white-space:pre-wrap;font:13px/1.5 inherit;margin:4px 0 12px}
details summary{cursor:pointer;font-weight:600;margin:6px 0}
kbd{border:1px solid #d0d7de;border-radius:4px;padding:0 4px;font-size:12px}
</style></head><body>
<div class="wrap"><div>
<div class="card"><h1>人工标注 · <span id="who"></span></h1>
<div class="muted" id="prog"></div><div class="bar"><i id="barv"></i></div>
<div class="muted">快捷键：<kbd>1</kbd>~<kbd>4</kbd> 选择并进入下一题，<kbd>←</kbd>/<kbd>→</kbd> 切换题目，<kbd>N</kbd> 跳到下一道未标注。请依据右侧知识库原文判断，不要凭经验。</div></div>
<div class="card" style="margin-top:12px" id="task"></div></div>
<div class="card side"><h1>知识库原文</h1><div class="muted">共 <span id="ndocs"></span> 篇，点击展开</div><div id="docs"></div></div></div>
<script>
let S, i = 0;
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));
const KIND = {answer:"最终回答", passage:"资料相关性", support:"回答句与原文"};
const GUIDE = {
  answered:"系统给出了下面的回答。对照知识库，这个回答对客户来说是否正确？",
  refused:"系统拒答了（说“不知道”）。对照知识库，拒答是否合理？",
  passage:"不看系统回答，只判断：这段资料是否包含回答该问题所需的信息？",
  support:"只看这句回答和它引用的原文：原文是否支持这句话？",
};
function group(t){ return t.kind === "answer" ? (t.refused ? "refused" : "answered") : t.kind; }
function render(){
  const t = S.tasks[i], g = group(t), cur = S.labels[t.tid];
  const done = S.tasks.filter((x) => S.labels[x.tid]).length;
  document.getElementById("prog").textContent = "第 " + (i+1) + " / " + S.tasks.length + " 题，已标注 " + done;
  document.getElementById("barv").style.width = (done / S.tasks.length * 100) + "%";
  let body = '<span class="kind">' + KIND[t.kind] + '</span> <span class="muted">' + t.tid + '</span>';
  body += '<div class="muted" style="margin-top:8px">' + GUIDE[g] + '</div><div class="q">客户问题：' + esc(t.question) + '</div>';
  if (t.kind === "answer") {
    if (t.refused) body += '<div class="box">系统回答：知识库中没有找到依据，我不知道。</div>';
    else body += t.sentences.map((s) => '<div class="box">' + esc(s.text) + s.sources.map((c) => '<div class="src">出处：' + esc(c.title) + '「' + esc(c.quote) + '」</div>').join("") + '</div>').join("");
  } else if (t.kind === "passage") {
    body += '<div class="muted">资料来源：' + esc(t.chunkTitle) + '</div><div class="box">' + esc(t.chunkText) + '</div>';
  } else {
    body += '<div class="muted">回答句</div><div class="box">' + esc(t.sentence) + '</div><div class="muted">引用原文</div><div class="box">' + esc(t.sourceText) + '</div>';
  }
  body += '<div class="opts">' + S.options[g].map((o, k) => '<button data-k="' + o.key + '" class="' + (cur === o.key ? "on" : "") + '">' + (k+1) + '. ' + esc(o.text) + '</button>').join("") + '</div>';
  body += '<div class="nav"><button id="prev">← 上一题</button><button id="next">下一题 →</button><button id="todo">下一道未标注 (N)</button></div>';
  document.getElementById("task").innerHTML = body;
  document.querySelectorAll(".opts button").forEach((b) => b.onclick = () => label(b.dataset.k));
  document.getElementById("prev").onclick = () => go(i - 1);
  document.getElementById("next").onclick = () => go(i + 1);
  document.getElementById("todo").onclick = nextTodo;
}
function go(k){ i = Math.max(0, Math.min(S.tasks.length - 1, k)); render(); }
function nextTodo(){ for (let k = 1; k <= S.tasks.length; k++) { const j = (i + k) % S.tasks.length; if (!S.labels[S.tasks[j].tid]) return go(j); } alert("全部标注完成，可以关闭页面，运行 npm run agreement 计算一致率。"); }
async function label(key){
  const t = S.tasks[i];
  const r = await fetch("/api/label", {method:"POST", headers:{"Content-Type":"application/json"}, body: JSON.stringify({tid: t.tid, label: key})});
  if (!r.ok) return alert("保存失败：" + (await r.text()));
  S.labels[t.tid] = key; nextTodo();
}
document.addEventListener("keydown", (e) => {
  if (!S) return;
  const g = group(S.tasks[i]);
  const n = Number(e.key);
  if (n >= 1 && n <= S.options[g].length) label(S.options[g][n-1].key);
  else if (e.key === "ArrowLeft") go(i - 1);
  else if (e.key === "ArrowRight") go(i + 1);
  else if (e.key === "n" || e.key === "N") nextTodo();
});
fetch("/api/state").then((r) => r.json()).then((s) => {
  S = s;
  document.getElementById("who").textContent = s.annotator;
  document.getElementById("ndocs").textContent = s.docs.length;
  document.getElementById("docs").innerHTML = s.docs.map((d) => '<details><summary>' + esc(d.title) + '</summary><pre>' + esc(d.text) + '</pre></details>').join("");
  const first = s.tasks.findIndex((t) => !s.labels[t.tid]);
  go(first < 0 ? 0 : first);
});
</script></body></html>`;

/**
 * 增量模式：保留已有任务和标注，只为新增的最终回答（新题目、新方案）追加任务。
 * 已有任务的 produced / autoCorrect 按最新评测结果重算，新增任务不抽样，全部加入。
 */
function prepareAppend() {
  const tasksFile = join(ANNO_DIR, "tasks.json");
  const machineFile = join(ANNO_DIR, "machine.json");
  const prev = JSON.parse(readFileSync(tasksFile, "utf8")) as { seed: number; createdAt: string; tasks: Task[] };
  const machine = JSON.parse(readFileSync(machineFile, "utf8")) as Record<string, Machine>;
  const { chunks } = loadKnowledgeBase(join(ROOT, "data/kb"));
  const chunkById = new Map(chunks.map((c) => [c.id, c]));
  const title = (id: string) => {
    const c = chunkById.get(id);
    return c ? [c.docTitle, ...c.headings.slice(1)].join(" > ") : id;
  };
  const keyOf = (qid: string, refused: boolean, text: string) => `${qid}|${refused ? "REFUSED" : normalize(text)}`;
  const byKey = new Map<string, string>();
  for (const t of prev.tasks.filter((t) => t.kind === "answer")) {
    byKey.set(keyOf(t.qid, !!t.refused, (t.sentences ?? []).map((s) => s.text).join("")), t.tid);
    machine[t.tid].produced = [];
  }
  let n = prev.tasks.filter((t) => t.kind === "answer").length;
  const added: Task[] = [];
  for (const { id: vid, rows } of loadBench()) {
    for (const r of rows) {
      const refused = r.status === "refused";
      const k = keyOf(r.id, refused, r.answer);
      let tid = byKey.get(k);
      if (!tid) {
        tid = `a${String(++n).padStart(3, "0")}`;
        byKey.set(k, tid);
        added.push({
          tid, kind: "answer", qid: r.id, question: r.question, refused,
          sentences: r.sentences.map((s) => ({ text: s.text, sources: s.citations.map((c) => ({ title: title(c.chunkId), quote: c.quote })) })),
        });
        machine[tid] = { autoCorrect: r.correct, produced: [] };
      }
      machine[tid].autoCorrect = r.correct;
      if (!machine[tid].produced!.includes(vid)) machine[tid].produced!.push(vid);
    }
  }
  const tasks = [...prev.tasks, ...added];
  writeFileSync(tasksFile, JSON.stringify({ ...prev, updatedAt: new Date().toISOString(), tasks }, null, 2));
  writeFileSync(machineFile, JSON.stringify(machine, null, 2));
  console.log(`增量追加 answer 任务 ${added.length} 条（${added[0]?.tid ?? "-"} ~ ${added.at(-1)?.tid ?? "-"}），任务总数 ${tasks.length}`);
}

const cmd = process.argv[2];
if (cmd === "prepare" && process.argv.includes("--append")) prepareAppend();
else if (cmd === "prepare") prepare();
else if (cmd === "serve") serve();
else {
  console.log("用法：npm run annotate -- prepare | serve --annotator 名字");
  process.exitCode = 1;
}
