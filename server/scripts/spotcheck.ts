/**
 * 人工抽检：模型（Claude）已经给全部输出打了标注，这个脚本从中抽一小批，让你逐条复核。
 * 只需要点“同意 / 不同意 / 拿不准”，不用从头标注。
 *
 *   npm run spotcheck                             抽 30 条，打开 http://127.0.0.1:8789 开始抽检
 *   npm run spotcheck -- --n 50                   加到 50 条（已抽的保留，只补新的）
 *   npm run spotcheck -- --kind answer,support,passage --reviewer 张三
 *   npm run spotcheck -- --resample               丢掉旧样本，重新抽
 *   npm run spotcheck -- report                   汇总抽检结果，写 data/eval/SPOTCHECK.md
 *
 * 样本存在 data/eval/annotation/spotcheck-sample.json，抽检记录存在 spotcheck-<抽检人>.jsonl
 * （同一条后点的覆盖先点的，关掉页面也不会丢）。选取规则见 sampling.ts。
 */
import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { loadKnowledgeBase } from "../src/ingest.ts";
import type { Machine, Task } from "./annotate.ts";
import { ANNO_DIR, arg, EVAL_DIR, mdTable, readJsonl, ROOT } from "./common.ts";
import { type Kind, pickSample } from "./sampling.ts";

const SAMPLE_FILE = join(ANNO_DIR, "spotcheck-sample.json");

/** 每类任务可选的标签，和标注规范（data/eval/annotation/GUIDE.md）一致 */
const OPTIONS: Record<string, { key: string; text: string }[]> = {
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

const groupOf = (t: Task) => (t.kind === "answer" ? (t.refused ? "refused" : "answered") : t.kind);

interface Sample {
  seed: number;
  createdAt: string;
  base: string;
  other: string;
  kinds: Kind[];
  items: { tid: string; why: string[] }[];
}

interface Verdict {
  tid: string;
  verdict: "agree" | "disagree" | "unsure";
  modelLabel: string;
  humanLabel: string | null;
  note: string;
  reviewer: string;
  at: string;
}

interface LabelRec {
  tid: string;
  label: string;
  note?: string;
}

function loadLabels(name: string): Record<string, LabelRec> {
  const out: Record<string, LabelRec> = {};
  for (const l of readJsonl<LabelRec>(join(ANNO_DIR, `labels-${name}.jsonl`))) out[l.tid] = l;
  return out;
}

function loadTasks() {
  const tasksFile = join(ANNO_DIR, "tasks.json");
  if (!existsSync(tasksFile)) throw new Error("没有标注任务，请先运行 npm run annotate -- prepare");
  const { tasks } = JSON.parse(readFileSync(tasksFile, "utf8")) as { tasks: Task[] };
  const machine = JSON.parse(readFileSync(join(ANNO_DIR, "machine.json"), "utf8")) as Record<string, Machine>;
  return { tasks, machine };
}

function ensureSample(): Sample {
  const baseName = arg("base") ?? "claude-A";
  const otherName = arg("other") ?? "claude-B";
  const n = Number(arg("n") ?? 30);
  const kinds = (arg("kind") ?? "answer,support").split(",").map((s) => s.trim()) as Kind[];
  for (const k of kinds) if (!["answer", "passage", "support"].includes(k)) throw new Error(`未知的任务类型：${k}`);
  if (!Number.isInteger(n) || n < 1 || n > 500) throw new Error("--n 需要是 1~500 的整数");
  const seed = Number(arg("seed") ?? 11);

  const { tasks, machine } = loadTasks();
  const base = loadLabels(baseName);
  if (!Object.keys(base).length) throw new Error(`找不到标注文件 labels-${baseName}.jsonl，可以用 --base 指定`);
  const input = {
    tasks,
    machine,
    base: Object.fromEntries(Object.entries(base).map(([k, v]) => [k, v.label])),
    other: Object.fromEntries(Object.entries(loadLabels(otherName)).map(([k, v]) => [k, v.label])),
    kinds,
    seed,
  };

  let sample: Sample | null = null;
  if (existsSync(SAMPLE_FILE) && !process.argv.includes("--resample")) sample = JSON.parse(readFileSync(SAMPLE_FILE, "utf8"));
  if (!sample) {
    sample = { seed, createdAt: new Date().toISOString(), base: baseName, other: otherName, kinds, items: pickSample({ ...input, n }) };
  } else if (n > sample.items.length) {
    const have = new Set(sample.items.map((x) => x.tid));
    sample.items.push(...pickSample({ ...input, n: n - sample.items.length, exclude: have, kinds: sample.kinds }));
  }
  writeFileSync(SAMPLE_FILE, JSON.stringify(sample, null, 2));
  return sample;
}

function loadVerdicts(reviewer: string): Record<string, Verdict> {
  const out: Record<string, Verdict> = {};
  for (const v of readJsonl<Verdict>(join(ANNO_DIR, `spotcheck-${reviewer}.jsonl`))) out[v.tid] = v; // 后点的覆盖先点的
  return out;
}

function serve() {
  const reviewer = (arg("reviewer") ?? "me").trim();
  if (!/^[\p{L}\p{N}_-]{1,20}$/u.test(reviewer)) throw new Error("--reviewer 只能用字母、数字、中文、下划线和短横线，最多 20 字");
  const port = Number(arg("port") ?? 8789);
  const sample = ensureSample();
  const { tasks } = loadTasks();
  const byTid = new Map(tasks.map((t) => [t.tid, t]));
  const base = loadLabels(sample.base);
  const other = loadLabels(sample.other);
  const items = sample.items
    .filter((x) => byTid.has(x.tid) && base[x.tid])
    .map((x) => ({
      ...byTid.get(x.tid)!,
      why: x.why,
      modelLabel: base[x.tid].label,
      modelNote: base[x.tid].note ?? "",
      otherLabel: other[x.tid]?.label ?? null,
    }));
  const verdictFile = join(ANNO_DIR, `spotcheck-${reviewer}.jsonl`);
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
        return json(200, { reviewer, tasks: items, verdicts: loadVerdicts(reviewer), options: OPTIONS, docs: docs.map((d) => ({ title: d.title, text: d.text })) });
      }
      if (req.method === "POST" && url.pathname === "/api/verdict") {
        let raw = "";
        for await (const c of req) {
          raw += c;
          if (raw.length > 8192) return json(413, { error: "请求体过大" });
        }
        const body = JSON.parse(raw || "{}");
        const item = items.find((x) => x.tid === body.tid);
        if (!item) return json(400, { error: "tid 不在抽检样本里" });
        if (!["agree", "disagree", "unsure"].includes(body.verdict)) return json(400, { error: "verdict 非法" });
        const valid = OPTIONS[groupOf(item)].map((o) => o.key);
        let humanLabel: string | null = null;
        if (body.verdict === "agree") humanLabel = item.modelLabel;
        if (body.verdict === "disagree") {
          if (!valid.includes(body.humanLabel) || body.humanLabel === item.modelLabel) return json(400, { error: "不同意时需要选一个与模型不同的标签" });
          humanLabel = body.humanLabel;
        }
        const rec: Verdict = {
          tid: item.tid,
          verdict: body.verdict,
          modelLabel: item.modelLabel,
          humanLabel,
          note: String(body.note ?? "").slice(0, 500),
          reviewer,
          at: new Date().toISOString(),
        };
        appendFileSync(verdictFile, JSON.stringify(rec) + "\n");
        return json(200, rec);
      }
      json(404, { error: "not found" });
    } catch (e) {
      json(500, { error: (e as Error).message });
    }
  }).listen(port, "127.0.0.1", () => {
    console.log(`抽检页面：http://127.0.0.1:${port}  （抽检人：${reviewer}，共 ${items.length} 条）`);
    console.log(`记录写入 ${verdictFile}，做完后运行 npm run spotcheck -- report 汇总`);
  });
}

function report() {
  const files = existsSync(ANNO_DIR) ? readdirSync(ANNO_DIR).filter((f) => /^spotcheck-.+\.jsonl$/.test(f)) : [];
  if (!files.length) {
    console.log("还没有抽检记录。先运行 npm run spotcheck 抽检几条。");
    return;
  }
  const sample: Sample | null = existsSync(SAMPLE_FILE) ? JSON.parse(readFileSync(SAMPLE_FILE, "utf8")) : null;
  const { tasks } = loadTasks();
  const byTid = new Map(tasks.map((t) => [t.tid, t]));
  const L: string[] = ["# 人工抽检结果", ""];
  L.push(`生成时间：${new Date().toISOString()}`, "");
  L.push(
    "> 抽检的对象是 Claude 给出的标注。抽样偏向高风险样本（两个标注实例有分歧、自动评测与标注不一致、标注为有问题的输出），" +
      "所以这里的“同意”比例只说明抽中的这些条目，不能外推为全部标注的准确率。拿不准的条目不计入同意率。",
    "",
  );

  const summary: (string | number)[][] = [];
  const detail: string[] = [];
  for (const f of files) {
    const reviewer = f.slice("spotcheck-".length, -".jsonl".length);
    const v = loadVerdicts(reviewer);
    const list = Object.values(v);
    const count = (x: Verdict["verdict"]) => list.filter((y) => y.verdict === x).length;
    const agree = count("agree");
    const dis = count("disagree");
    summary.push([reviewer, sample?.items.length ?? "-", list.length, agree, dis, count("unsure"), agree + dis ? `${((agree / (agree + dis)) * 100).toFixed(1)}%` : "-"]);

    const byKind: (string | number)[][] = [];
    for (const k of ["answer", "support", "passage"] as const) {
      const xs = list.filter((y) => byTid.get(y.tid)?.kind === k);
      if (!xs.length) continue;
      const a = xs.filter((y) => y.verdict === "agree").length;
      const d = xs.filter((y) => y.verdict === "disagree").length;
      byKind.push([k, xs.length, a, d, xs.length - a - d]);
    }
    detail.push(`### 抽检人：${reviewer}`, "", mdTable(["类型", "已复核", "同意", "不同意", "拿不准"], byKind), "");

    for (const [title, kind] of [["不同意的条目", "disagree"], ["拿不准的条目", "unsure"]] as const) {
      const xs = list.filter((y) => y.verdict === kind);
      if (!xs.length) continue;
      detail.push(`**${title}**`, "");
      detail.push(
        mdTable(
          ["任务", "类型", "问题", "模型标注", "人工标注", "备注"],
          xs.map((y) => {
            const t = byTid.get(y.tid);
            return [y.tid, t?.kind ?? "-", (t?.question ?? "").slice(0, 40), y.modelLabel, y.humanLabel ?? "-", y.note.replace(/\|/g, "/").replace(/\s+/g, " ")];
          }),
        ),
        "",
      );
    }
  }
  L.push("## 汇总", "", mdTable(["抽检人", "抽样数", "已复核", "同意", "不同意", "拿不准", "同意率（同意 / (同意 + 不同意)）"], summary), "");
  L.push(...detail);
  writeFileSync(join(EVAL_DIR, "SPOTCHECK.md"), L.join("\n"));
  console.log(L.join("\n"));
  console.log("\n已写入 data/eval/SPOTCHECK.md");
}

const PAGE = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>知识库问答 · 人工抽检</title>
<style>
body{font:15px/1.6 system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;margin:0;background:#f6f7f9;color:#1f2328}
.wrap{display:grid;grid-template-columns:minmax(0,1fr) 380px;gap:16px;max-width:1280px;margin:0 auto;padding:16px}
.card{background:#fff;border:1px solid #d8dee4;border-radius:8px;padding:16px 20px}
h1{font-size:16px;margin:0 0 8px}.muted{color:#656d76;font-size:13px}
.q{font-size:17px;font-weight:600;margin:8px 0 12px}
.chip{display:inline-block;font-size:12px;padding:2px 8px;border-radius:10px;background:#ddf4ff;color:#0969da;margin-right:6px}
.why{background:#fff8c5;color:#7d4e00}
.box{background:#f6f8fa;border-left:3px solid #8c959f;padding:8px 12px;margin:8px 0;white-space:pre-wrap}
.src{font-size:13px;color:#57606a;margin:2px 0 0 12px}
.model{border:1px solid #d0d7de;border-radius:6px;padding:10px 14px;margin:14px 0;background:#fbfbfc}
.model b{font-size:16px}
.act{display:flex;gap:8px;margin:12px 0}
.act button{flex:1;padding:10px 12px;border:1px solid #d0d7de;border-radius:6px;background:#fff;cursor:pointer;font-size:14px}
.act .ok:hover{border-color:#2da44e;background:#dafbe1}.act .no:hover{border-color:#cf222e;background:#ffebe9}
.act .on{outline:2px solid #0969da}
.opts button{display:block;width:100%;text-align:left;margin:6px 0;padding:9px 12px;border:1px solid #d0d7de;border-radius:6px;background:#fff;cursor:pointer;font-size:14px}
.opts button:hover{border-color:#cf222e}
textarea{width:100%;box-sizing:border-box;border:1px solid #d0d7de;border-radius:6px;padding:6px 8px;font:inherit;min-height:44px}
.nav{display:flex;gap:8px;margin-top:12px}.nav button{padding:6px 12px}
.bar{height:6px;background:#eaeef2;border-radius:3px;overflow:hidden;margin:6px 0}.bar i{display:block;height:100%;background:#2da44e}
.side{max-height:calc(100vh - 32px);overflow:auto;position:sticky;top:16px}
.side pre{white-space:pre-wrap;font:13px/1.5 inherit;margin:4px 0 12px}
details summary{cursor:pointer;font-weight:600;margin:6px 0}
kbd{border:1px solid #d0d7de;border-radius:4px;padding:0 4px;font-size:12px}
.done{color:#1a7f37;font-size:13px;margin-top:6px}
</style></head><body>
<div class="wrap"><div>
<div class="card"><h1>人工抽检 · <span id="who"></span></h1>
<div class="muted" id="prog"></div><div class="bar"><i id="barv"></i></div>
<div class="muted">下面每条都带着模型（Claude）的标注，请对照右侧知识库原文判断它对不对。快捷键：<kbd>Y</kbd> 同意，<kbd>N</kbd> 不同意（再按数字选正确的标签），<kbd>U</kbd> 拿不准，<kbd>←</kbd>/<kbd>→</kbd> 切换，<kbd>T</kbd> 跳到下一道未抽检。</div></div>
<div class="card" style="margin-top:12px" id="task"></div></div>
<div class="card side"><h1>知识库原文</h1><div class="muted">本条涉及的文档已自动展开</div><div id="docs"></div></div></div>
<script>
let S, i = 0, choosing = false;
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));
const NAME = {correct:"正确",partial:"部分正确",wrong:"错误",offpoint:"答非所问",refuse_ok:"拒答合理",refuse_bad:"不该拒答",yes:"包含所需信息",no:"不包含",supports:"支持",contradicts:"矛盾",says_nothing:"未提及"};
const KIND = {answer:"最终回答", passage:"资料相关性", support:"回答句与原文"};
const GUIDE = {answered:"系统给出了下面的回答，模型认为它：", refused:"系统拒答了（说“不知道”），模型认为：", passage:"这段资料是否包含回答该问题所需的信息，模型认为：", support:"原文是否支持这句回答，模型认为："};
function group(t){ return t.kind === "answer" ? (t.refused ? "refused" : "answered") : t.kind; }
function titles(t){
  const a = [];
  if (t.sentences) t.sentences.forEach((s) => s.sources.forEach((c) => a.push(c.title.split(" > ")[0])));
  if (t.chunkTitle) a.push(t.chunkTitle.split(" > ")[0]);
  return a;
}
function body(t){
  let h = "";
  if (t.kind === "answer") {
    if (t.refused) h += '<div class="box">系统回答：知识库中没有找到依据，我不知道。</div>';
    else h += t.sentences.map((s) => '<div class="box">' + esc(s.text) + s.sources.map((c) => '<div class="src">出处：' + esc(c.title) + '「' + esc(c.quote) + '」</div>').join("") + '</div>').join("");
  } else if (t.kind === "passage") {
    h += '<div class="muted">资料来源：' + esc(t.chunkTitle) + '</div><div class="box">' + esc(t.chunkText) + '</div>';
  } else {
    h += '<div class="muted">回答句</div><div class="box">' + esc(t.sentence) + '</div><div class="muted">引用原文</div><div class="box">' + esc(t.sourceText) + '</div>';
  }
  return h;
}
function render(){
  const t = S.tasks[i], g = group(t), v = S.verdicts[t.tid];
  const done = S.tasks.filter((x) => S.verdicts[x.tid]).length;
  document.getElementById("prog").textContent = "第 " + (i+1) + " / " + S.tasks.length + " 条，已抽检 " + done;
  document.getElementById("barv").style.width = (done / S.tasks.length * 100) + "%";
  let h = '<span class="chip">' + KIND[t.kind] + '</span>' + t.why.map((w) => '<span class="chip why">' + esc(w) + '</span>').join("") + ' <span class="muted">' + t.tid + '</span>';
  h += '<div class="q">客户问题：' + esc(t.question) + '</div>' + body(t);
  h += '<div class="model"><div class="muted">' + GUIDE[g] + '</div><b>' + esc(NAME[t.modelLabel] || t.modelLabel) + '</b>';
  if (t.modelNote) h += '<div class="muted">理由：' + esc(t.modelNote) + '</div>';
  if (t.otherLabel && t.otherLabel !== t.modelLabel) h += '<div class="muted">另一个标注实例判为：' + esc(NAME[t.otherLabel] || t.otherLabel) + '</div>';
  h += '</div>';
  h += '<div class="act"><button class="ok' + (v && v.verdict === "agree" ? " on" : "") + '" id="b-agree">✓ 同意 (Y)</button><button class="no' + (v && v.verdict === "disagree" ? " on" : "") + '" id="b-dis">✗ 不同意 (N)</button><button' + (v && v.verdict === "unsure" ? ' class="on"' : "") + ' id="b-uns">? 拿不准 (U)</button></div>';
  if (choosing) {
    const others = S.options[g].filter((o) => o.key !== t.modelLabel);
    h += '<div class="muted">你认为正确的标签是：</div><div class="opts">' + others.map((o, k) => '<button data-k="' + o.key + '">' + (k+1) + '. ' + esc(o.text) + '</button>').join("") + '</div>';
  }
  h += '<textarea id="note" placeholder="备注（可选）：不同意或拿不准时，写一句原因，之后复盘用">' + esc(v ? v.note : "") + '</textarea>';
  if (v) h += '<div class="done">已记录：' + (v.verdict === "agree" ? "同意" : v.verdict === "unsure" ? "拿不准" : "不同意，人工标为 " + esc(NAME[v.humanLabel] || v.humanLabel)) + '（可以改）</div>';
  h += '<div class="nav"><button id="prev">← 上一条</button><button id="next">下一条 →</button><button id="todo">下一道未抽检 (T)</button></div>';
  document.getElementById("task").innerHTML = h;
  document.getElementById("b-agree").onclick = () => submit("agree");
  document.getElementById("b-dis").onclick = () => { choosing = !choosing; render(); };
  document.getElementById("b-uns").onclick = () => submit("unsure");
  document.querySelectorAll(".opts button").forEach((b) => b.onclick = () => submit("disagree", b.dataset.k));
  document.getElementById("prev").onclick = () => go(i - 1);
  document.getElementById("next").onclick = () => go(i + 1);
  document.getElementById("todo").onclick = nextTodo;
  const want = titles(t);
  document.getElementById("docs").innerHTML = S.docs.map((d) => '<details' + (want.includes(d.title) ? ' open' : '') + '><summary>' + esc(d.title) + '</summary><pre>' + esc(d.text) + '</pre></details>').join("");
}
function go(k){ i = Math.max(0, Math.min(S.tasks.length - 1, k)); choosing = false; render(); }
function nextTodo(){
  for (let k = 1; k <= S.tasks.length; k++) { const j = (i + k) % S.tasks.length; if (!S.verdicts[S.tasks[j].tid]) return go(j); }
  alert("这批已经全部抽检完。关掉页面，运行 npm run spotcheck -- report 汇总。");
}
async function submit(verdict, humanLabel){
  const t = S.tasks[i];
  const r = await fetch("/api/verdict", {method:"POST", headers:{"Content-Type":"application/json"}, body: JSON.stringify({tid: t.tid, verdict, humanLabel, note: document.getElementById("note").value})});
  if (!r.ok) return alert("保存失败：" + (await r.text()));
  S.verdicts[t.tid] = await r.json();
  choosing = false;
  nextTodo();
}
document.addEventListener("keydown", (e) => {
  if (!S || e.target.tagName === "TEXTAREA" || e.ctrlKey || e.metaKey || e.altKey) return;
  const k = e.key.toLowerCase();
  const t = S.tasks[i];
  if (choosing && /^[1-9]$/.test(k)) {
    const others = S.options[group(t)].filter((o) => o.key !== t.modelLabel);
    if (others[Number(k) - 1]) submit("disagree", others[Number(k) - 1].key);
  }
  else if (k === "y") submit("agree");
  else if (k === "n") { choosing = !choosing; render(); }
  else if (k === "u") submit("unsure");
  else if (k === "t") nextTodo();
  else if (e.key === "ArrowLeft") go(i - 1);
  else if (e.key === "ArrowRight") go(i + 1);
});
fetch("/api/state").then((r) => r.json()).then((s) => {
  S = s;
  document.getElementById("who").textContent = s.reviewer;
  const first = s.tasks.findIndex((t) => !s.verdicts[t.tid]);
  go(first < 0 ? 0 : first);
});
</script></body></html>`;

if (process.argv[2] === "report") report();
else serve();
