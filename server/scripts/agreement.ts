/**
 * 人机一致率（最终评估）。读取标注任务、机器判断和人工标注，输出 data/eval/AGREEMENT.md。
 *
 *   npm run agreement -- [--primary 张三]
 *
 * 三个层面：
 *   1. 自动评测 vs 人工：关键词 + 引用文档的自动判分是否可信（决定上面的方案对比能不能信）
 *   2. Jev 段落判断 vs 人工：κ、P/R/F1、AUROC、校准（ECE），以及按 κ 最优的阈值
 *   3. Jev 支持判断 vs 人工：三分类 κ、混淆矩阵，以及“是否支持”二分类 κ
 * 另外：每个方案的“人工正确率”与自动正确率对照；有两人以上标注时给出人与人的一致率作为上限。
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Machine, Task } from "./annotate.ts";
import { ANNO_DIR, arg, EVAL_DIR, mdTable, readJsonl } from "./common.ts";
import { agreement, auroc, cohenKappa, confusion, ece, kappaLevel, prf } from "./metrics.ts";

type Labels = Record<string, string>;

function loadLabels(): Record<string, Labels> {
  const out: Record<string, Labels> = {};
  for (const f of readdirSync(ANNO_DIR).filter((f) => /^labels-.+\.jsonl$/.test(f))) {
    const name = f.slice(7, -6);
    const labels: Labels = {};
    for (const l of readJsonl<{ tid: string; label: string }>(join(ANNO_DIR, f))) labels[l.tid] = l.label; // 后标的覆盖先标的
    out[name] = labels;
  }
  return out;
}

const f3 = (x: number | null | undefined) => (x === null || x === undefined || Number.isNaN(x) ? "-" : x.toFixed(3));
const p1 = (x: number) => `${(x * 100).toFixed(1)}%`;

function main() {
  const tasksFile = join(ANNO_DIR, "tasks.json");
  if (!existsSync(tasksFile)) throw new Error("没有标注任务，请先运行 npm run annotate -- prepare");
  const { tasks } = JSON.parse(readFileSync(tasksFile, "utf8")) as { tasks: Task[] };
  const machine = JSON.parse(readFileSync(join(ANNO_DIR, "machine.json"), "utf8")) as Record<string, Machine>;
  const all = loadLabels();
  const names = Object.keys(all);
  if (!names.length) throw new Error("还没有人工标注，请先运行 npm run annotate -- serve --annotator 名字");
  const primary = arg("primary") ?? names.sort((a, b) => Object.keys(all[b]).length - Object.keys(all[a]).length)[0];
  const human = all[primary];
  const tau = Number(arg("tau") ?? process.env.TAU_PASSAGE ?? 0.5);
  const tauSupport = Number(arg("tau-support") ?? process.env.TAU_SUPPORT ?? 0.5);

  const L: string[] = [];
  const json: Record<string, unknown> = { primary, annotators: names };
  L.push("# 人机一致率评估", "");
  L.push(`生成时间：${new Date().toISOString()}`, "");
  L.push(`标注人：${names.map((n) => `${n}（${Object.keys(all[n]).length} 条）`).join("、")}。主标注人：${primary}，以下“人工”均指主标注人。`, "");
  // 标注来源说明，例如用大模型代替人工标注时，在报告开头写清楚
  const source = arg("source");
  if (source) L.push(`> **标注来源：${source}**`, "");
  L.push("κ（Cohen's kappa）扣除了随机一致的部分：≥0.8 几乎完全一致，0.6~0.8 高度一致，0.4~0.6 中等，低于 0.4 不宜直接替代人工。", "");

  /* ---------- 1. 最终回答：自动评测 vs 人工 ---------- */
  const A = tasks.filter((t) => t.kind === "answer" && human[t.tid]);
  if (A.length) {
    const humanOk = (t: Task, lenient: boolean) => {
      const l = human[t.tid];
      return l === "correct" || l === "refuse_ok" || (lenient && l === "partial");
    };
    const auto = A.map((t) => (machine[t.tid].autoCorrect ? "对" : "错"));
    const strict = A.map((t) => (humanOk(t, false) ? "对" : "错"));
    const lenient = A.map((t) => (humanOk(t, true) ? "对" : "错"));
    const kS = cohenKappa(auto, strict, ["对", "错"]);
    const kL = cohenKappa(auto, lenient, ["对", "错"]);
    const cm = confusion(auto, lenient, ["对", "错"]);
    L.push("## 1. 自动评测 vs 人工（最终回答）", "");
    L.push(`样本 ${A.length} 条（同一题相同输出只标一次）。自动评测规则：作答 + 引用了期望文档 + 包含全部期望关键词；不可答题拒答即为对。`, "");
    L.push(mdTable(["口径", "一致率", "κ", "等级"], [
      ["严格（部分正确算错）", p1(agreement(auto, strict)), f3(kS), kappaLevel(kS)],
      ["宽松（部分正确算对）", p1(agreement(auto, lenient)), f3(kL), kappaLevel(kL)],
    ]), "");
    L.push("混淆矩阵（宽松口径，行 = 自动评测，列 = 人工）：", "");
    L.push(mdTable(["", "人工：对", "人工：错"], [["自动：对", cm[0][0], cm[0][1]], ["自动：错", cm[1][0], cm[1][1]]]), "");
    const dist: Record<string, number> = {};
    A.forEach((t) => (dist[human[t.tid]] = (dist[human[t.tid]] ?? 0) + 1));
    L.push(`人工标签分布：${Object.entries(dist).map(([k, v]) => `${k} ${v}`).join("，")}`, "");

    const dis = A.filter((t, i) => auto[i] !== lenient[i]).slice(0, 20);
    if (dis.length) {
      L.push("自动评测与人工不一致的样本（用于修正评测规则）：", "");
      L.push(mdTable(["任务", "题", "问题", "系统输出", "自动", "人工"], dis.map((t) => [
        t.tid, t.qid, t.question,
        t.refused ? "（拒答）" : (t.sentences ?? []).map((s) => s.text).join("").slice(0, 60),
        machine[t.tid].autoCorrect ? "对" : "错", human[t.tid],
      ])), "");
    }

    // 每个方案：人工正确率 vs 自动正确率（只统计被标注到的输出）
    const variants = [...new Set(A.flatMap((t) => machine[t.tid].produced ?? []))].sort();
    L.push("### 各方案的人工正确率", "");
    L.push("只统计被抽中标注的输出。若人工与自动的差距在各方案间方向一致，方案排序结论就可信。", "");
    const vrows = variants.map((v) => {
      const ts = A.filter((t) => machine[t.tid].produced?.includes(v));
      const autoAcc = ts.filter((t) => machine[t.tid].autoCorrect).length / (ts.length || 1);
      const hS = ts.filter((t) => humanOk(t, false)).length / (ts.length || 1);
      const hL = ts.filter((t) => humanOk(t, true)).length / (ts.length || 1);
      const wrong = ts.filter((t) => human[t.tid] === "wrong").length;
      return [v, ts.length, p1(autoAcc), p1(hS), p1(hL), wrong];
    });
    L.push(mdTable(["方案", "标注样本", "自动正确率", "人工正确率（严格）", "人工正确率（宽松）", "人工判为“错误/编造”"], vrows), "");
    json.answer = { n: A.length, kappaStrict: kS, kappaLenient: kL, agreementLenient: agreement(auto, lenient), confusion: cm };
  }

  /* ---------- 2. 段落判断 ---------- */
  const P = tasks.filter((t) => t.kind === "passage" && human[t.tid]);
  if (P.length) {
    const scores = P.map((t) => machine[t.tid].p ?? 0);
    const gold = P.map((t) => human[t.tid] === "yes");
    const pred = scores.map((s) => s >= tau);
    const k = cohenKappa(pred.map(String), gold.map(String), ["true", "false"]);
    const m = prf(pred, gold);
    const au = auroc(scores, gold);
    const cal = ece(scores, gold);
    const sweep = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9].map((t) => {
      const pr = scores.map((s) => s >= t);
      return { t, k: cohenKappa(pr.map(String), gold.map(String), ["true", "false"]), ...prf(pr, gold) };
    });
    const best = [...sweep].sort((a, b) => b.k - a.k)[0];
    L.push("## 2. Jev 段落判断 vs 人工", "");
    L.push(`样本 ${P.length} 条，按 Jev 概率分层抽样。正例 = 人工判断“包含回答所需信息”（${gold.filter(Boolean).length} 条）。`, "");
    L.push(mdTable(["阈值 τ", "一致率", "κ", "等级", "精确率", "召回率", "F1", "AUROC", "ECE"], [
      [tau, p1(agreement(pred, gold)), f3(k), kappaLevel(k), f3(m.precision), f3(m.recall), f3(m.f1), f3(au), f3(cal.ece)],
    ]), "");
    L.push("召回率低意味着有用的段落被门控挡掉（导致误拒）；精确率低意味着无关段落被放给生成模型。", "");
    L.push("阈值扫描：", "");
    L.push(mdTable(["τ", "κ", "精确率", "召回率", "F1"], sweep.map((s) => [s.t, f3(s.k), f3(s.precision), f3(s.recall), f3(s.f1)])), "");
    L.push(`按 κ 最优的阈值：τ = ${best.t}（κ = ${f3(best.k)}）。注意这个阈值是在标注样本上选的，换到线上前需要在新样本上复核。`, "");
    L.push("校准（概率分桶后，平均预测概率 vs 人工正例比例；两列越接近越好）：", "");
    L.push(mdTable(["概率区间", "样本数", "平均预测概率", "人工正例比例"], cal.table.map((b) => [b.range, b.n, b.n ? f3(b.meanP) : "-", b.n ? f3(b.posRate) : "-"])), "");
    json.passage = { n: P.length, tau, kappa: k, ...m, auroc: au, ece: cal.ece, bestTau: best.t, bestKappa: best.k };
  }

  /* ---------- 3. 支持判断 ---------- */
  const S = tasks.filter((t) => t.kind === "support" && human[t.tid]);
  if (S.length) {
    const labels = ["supports", "contradicts", "says_nothing"];
    const mach = S.map((t) => {
      const m = machine[t.tid];
      return m.label === "supports" && (m.probs?.supports ?? 0) < tauSupport ? "says_nothing" : (m.label ?? "says_nothing");
    });
    const hum = S.map((t) => human[t.tid]);
    const k3 = cohenKappa(mach, hum, labels);
    const mb = mach.map((x) => (x === "supports" ? "支持" : "不支持"));
    const hb = hum.map((x) => (x === "supports" ? "支持" : "不支持"));
    const k2 = cohenKappa(mb, hb, ["支持", "不支持"]);
    const cm = confusion(mach, hum, labels);
    const catch_ = prf(mb.map((x) => x === "不支持"), hb.map((x) => x === "不支持"));
    L.push("## 3. Jev 支持判断 vs 人工", "");
    L.push(`样本 ${S.length} 条（生成式方案的回答句，经规则校验后、Jev 判断前）。`, "");
    L.push(mdTable(["口径", "一致率", "κ", "等级"], [
      ["三分类（支持 / 矛盾 / 未提及）", p1(agreement(mach, hum)), f3(k3), kappaLevel(k3)],
      ["二分类（支持 / 不支持）", p1(agreement(mb, hb)), f3(k2), kappaLevel(k2)],
    ]), "");
    L.push(`拦截“不被支持的句子”：精确率 ${f3(catch_.precision)}，召回率 ${f3(catch_.recall)}（人工判为不支持 ${catch_.tp + catch_.fn} 条，Jev 拦下 ${catch_.tp} 条，误删 ${catch_.fp} 条）。`, "");
    L.push("混淆矩阵（行 = Jev，列 = 人工）：", "");
    L.push(mdTable(["", ...labels.map((l) => `人工：${l}`)], labels.map((l, i) => [`Jev：${l}`, ...cm[i]])), "");
    json.support = { n: S.length, kappa3: k3, kappa2: k2, confusion: cm, catch: catch_ };
  }

  /* ---------- 4. 人与人 ---------- */
  if (names.length >= 2) {
    L.push("## 4. 人与人一致率（上限参考）", "");
    L.push("机器与人的 κ 接近人与人的 κ，说明机器判断已经达到人工标注本身的稳定程度。", "");
    const rows: (string | number)[][] = [];
    for (let i = 0; i < names.length; i++) {
      for (let j = i + 1; j < names.length; j++) {
        for (const kind of ["answer", "passage", "support"] as const) {
          const ts = tasks.filter((t) => t.kind === kind && all[names[i]][t.tid] && all[names[j]][t.tid]);
          if (!ts.length) continue;
          const a = ts.map((t) => all[names[i]][t.tid]);
          const b = ts.map((t) => all[names[j]][t.tid]);
          const k = cohenKappa(a, b);
          rows.push([`${names[i]} × ${names[j]}`, kind, ts.length, p1(agreement(a, b)), f3(k), kappaLevel(k)]);
        }
      }
    }
    L.push(mdTable(["标注人", "任务", "共同样本", "一致率", "κ", "等级"], rows), "");
  }

  const coverage = (["answer", "passage", "support"] as const).map((k) => {
    const total = tasks.filter((t) => t.kind === k).length;
    const done = tasks.filter((t) => t.kind === k && human[t.tid]).length;
    return `${k} ${done}/${total}`;
  });
  L.push("---", "", `标注进度（主标注人）：${coverage.join("，")}`);
  writeFileSync(join(EVAL_DIR, "AGREEMENT.md"), L.join("\n"));
  writeFileSync(join(EVAL_DIR, "agreement.json"), JSON.stringify(json, null, 2));
  console.log(L.join("\n"));
  console.log("\n已写入 data/eval/AGREEMENT.md");
}

main();
