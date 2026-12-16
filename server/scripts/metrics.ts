/** 一致性与分类指标：Cohen's κ、AUROC、ECE、混淆矩阵 */

export function confusion<L extends string>(a: L[], b: L[], labels: L[]): number[][] {
  const m = labels.map(() => labels.map(() => 0));
  a.forEach((x, i) => {
    const r = labels.indexOf(x);
    const c = labels.indexOf(b[i]);
    if (r >= 0 && c >= 0) m[r][c]++;
  });
  return m;
}

export function agreement<L>(a: L[], b: L[]): number {
  if (!a.length) return 0;
  return a.filter((x, i) => x === b[i]).length / a.length;
}

/** Cohen's κ：扣除随机一致后的一致程度。>0.8 几乎完全一致，0.6~0.8 高度一致，0.4~0.6 中等 */
export function cohenKappa<L extends string>(a: L[], b: L[], labels?: L[]): number {
  const ls = labels ?? ([...new Set([...a, ...b])] as L[]);
  const n = a.length;
  if (!n) return 0;
  const po = agreement(a, b);
  let pe = 0;
  for (const l of ls) pe += (a.filter((x) => x === l).length / n) * (b.filter((x) => x === l).length / n);
  return pe === 1 ? 1 : (po - pe) / (1 - pe);
}

export function kappaLevel(k: number): string {
  if (k >= 0.8) return "几乎完全一致";
  if (k >= 0.6) return "高度一致";
  if (k >= 0.4) return "中等一致";
  if (k >= 0.2) return "一般";
  return "较差";
}

/** AUROC：随机取一个正例和一个负例，正例得分更高的概率 */
export function auroc(scores: number[], labels: boolean[]): number | null {
  const pos = scores.filter((_, i) => labels[i]);
  const neg = scores.filter((_, i) => !labels[i]);
  if (!pos.length || !neg.length) return null;
  let s = 0;
  for (const p of pos) for (const q of neg) s += p > q ? 1 : p === q ? 0.5 : 0;
  return s / (pos.length * neg.length);
}

/** 期望校准误差：按概率分桶，比较“平均预测概率”和“实际正例比例” */
export function ece(scores: number[], labels: boolean[], bins = 5): { ece: number; table: { range: string; n: number; meanP: number; posRate: number }[] } {
  const table: { range: string; n: number; meanP: number; posRate: number }[] = [];
  let e = 0;
  for (let b = 0; b < bins; b++) {
    const lo = b / bins;
    const hi = (b + 1) / bins;
    const idx = scores.map((s, i) => [s, i] as const).filter(([s]) => (b === bins - 1 ? s >= lo && s <= hi : s >= lo && s < hi)).map(([, i]) => i);
    if (!idx.length) {
      table.push({ range: `${lo.toFixed(1)}-${hi.toFixed(1)}`, n: 0, meanP: 0, posRate: 0 });
      continue;
    }
    const meanP = idx.reduce((s, i) => s + scores[i], 0) / idx.length;
    const posRate = idx.filter((i) => labels[i]).length / idx.length;
    e += (idx.length / scores.length) * Math.abs(meanP - posRate);
    table.push({ range: `${lo.toFixed(1)}-${hi.toFixed(1)}`, n: idx.length, meanP, posRate });
  }
  return { ece: e, table };
}

export function prf(pred: boolean[], gold: boolean[]) {
  let tp = 0, fp = 0, fn = 0, tn = 0;
  pred.forEach((p, i) => {
    if (p && gold[i]) tp++;
    else if (p && !gold[i]) fp++;
    else if (!p && gold[i]) fn++;
    else tn++;
  });
  const precision = tp + fp ? tp / (tp + fp) : 0;
  const recall = tp + fn ? tp / (tp + fn) : 0;
  const f1 = precision + recall ? (2 * precision * recall) / (precision + recall) : 0;
  return { tp, fp, fn, tn, precision, recall, f1 };
}
