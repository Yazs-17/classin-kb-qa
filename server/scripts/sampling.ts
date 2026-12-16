/**
 * 抽检样本的选取。纯函数，不读写文件，便于测试。
 *
 * 目标：用有限的人力，优先核对最可能出错的模型标注。
 * 每个任务类型内按四类依次取样，各占一定比例，不足时用下一类补满：
 *   1. 两个 Claude 标注实例有分歧           （约 20%）
 *   2. 自动评测 / Jev 判断与模型标注不一致   （约 30%）
 *   3. 模型标注为“有问题”的输出              （约 30%）
 *   4. 其余随机抽查，防止模型把错的标成对的    （补满）
 * 同一条可以同时属于多类，`why` 记录它命中的所有原因，页面上会显示。
 *
 * 抽样偏向高风险样本，所以抽检里的“同意比例”不能外推到全部标注。
 */
import type { Machine, Task } from "./annotate.ts";
import { rng, shuffle } from "./common.ts";

export type Kind = Task["kind"];

export interface PickInput {
	tasks: Task[];
	machine: Record<string, Machine>;
	/** 主标注：tid → label */
	base: Record<string, string>;
	/** 第二个标注实例：tid → label（可选） */
	other?: Record<string, string>;
	kinds: Kind[];
	n: number;
	seed: number;
	/** 已经抽过的 tid，不再重复 */
	exclude?: Set<string>;
}

export interface Picked {
	tid: string;
	kind: Kind;
	why: string[];
}

export const WHY = {
	split: "两个 Claude 标注实例有分歧",
	mismatchAnswer: "自动评测与模型标注不一致",
	mismatchJev: "Jev 判断与模型标注不一致",
	risky: "模型标注为有问题",
	random: "随机抽查（模型标注为没问题）",
} as const;

const KIND_WEIGHT: Record<Kind, number> = { answer: 6, support: 3, passage: 2 };
const ANSWER_OK = new Set(["correct", "refuse_ok", "partial"]);
const ANSWER_RISKY = new Set(["wrong", "offpoint", "partial", "refuse_bad"]);

function tags(t: Task, input: PickInput): string[] {
	const label = input.base[t.tid];
	const m = input.machine[t.tid] ?? {};
	const out: string[] = [];
	const other = input.other?.[t.tid];
	if (other && other !== label) out.push(WHY.split);
	if (t.kind === "answer") {
		if (Boolean(m.autoCorrect) !== ANSWER_OK.has(label)) out.push(WHY.mismatchAnswer);
		if (ANSWER_RISKY.has(label)) out.push(WHY.risky);
	} else if (t.kind === "passage") {
		if ((m.p ?? 0) >= 0.5 !== (label === "yes")) out.push(WHY.mismatchJev);
		if (label === "yes") out.push(WHY.risky);
	} else {
		if ((m.label ?? "says_nothing") !== label) out.push(WHY.mismatchJev);
		if (label !== "supports") out.push(WHY.risky);
	}
	return out;
}

/** 按权重把 n 条名额分给各类型；某类型候选不够时，把名额让给还有余量的类型 */
export function allocate(kinds: Kind[], available: Record<Kind, number>, n: number): Record<Kind, number> {
	const total = kinds.reduce((s, k) => s + KIND_WEIGHT[k], 0) || 1;
	const share = { answer: 0, support: 0, passage: 0 } as Record<Kind, number>;
	for (const k of kinds) share[k] = Math.min(available[k], Math.round((n * KIND_WEIGHT[k]) / total));
	let sum = kinds.reduce((s, k) => s + share[k], 0);
	while (sum < n) {
		let moved = false;
		for (const k of kinds) {
			if (sum < n && share[k] < available[k]) {
				share[k]++;
				sum++;
				moved = true;
			}
		}
		if (!moved) break;
	}
	while (sum > n) {
		const k = [...kinds].sort((a, b) => share[b] - share[a])[0];
		share[k]--;
		sum--;
	}
	return share;
}

export function pickSample(input: PickInput): Picked[] {
	const rand = rng(input.seed);
	const exclude = input.exclude ?? new Set<string>();
	const byKind = new Map<Kind, { t: Task; why: string[] }[]>();
	for (const k of input.kinds) {
		byKind.set(
			k,
			input.tasks
				.filter((t) => t.kind === k && input.base[t.tid] && !exclude.has(t.tid))
				.map((t) => ({ t, why: tags(t, input) })),
		);
	}
	const available = { answer: 0, support: 0, passage: 0 } as Record<Kind, number>;
	for (const k of input.kinds) available[k] = byKind.get(k)!.length;
	const share = allocate(input.kinds, available, input.n);

	const out: Picked[] = [];
	for (const k of input.kinds) {
		const pool = byKind.get(k)!;
		const want = share[k];
		if (!want) continue;
		const has = (tag: string) => shuffle(pool.filter((x) => x.why.includes(tag)), rand);
		const lists = [
			{ list: has(WHY.split), quota: Math.round(want * 0.2) },
			{ list: has(k === "answer" ? WHY.mismatchAnswer : WHY.mismatchJev), quota: Math.round(want * 0.3) },
			{ list: has(WHY.risky), quota: Math.round(want * 0.3) },
		];
		const rest = shuffle(pool.filter((x) => x.why.length === 0), rand);
		const taken = new Map<string, { t: Task; why: string[] }>();
		const take = (list: { t: Task; why: string[] }[], quota: number) => {
			for (const x of list) {
				if (quota <= 0 || taken.size >= want) break;
				if (taken.has(x.t.tid)) continue;
				taken.set(x.t.tid, x);
				quota--;
			}
		};
		for (const l of lists) take(l.list, l.quota);
		take(rest, want - taken.size);
		// 随机类不够时，用前三类剩下的补满
		for (const l of lists) take(l.list, want - taken.size);
		for (const x of taken.values()) out.push({ tid: x.t.tid, kind: k, why: x.why.length ? x.why : [WHY.random] });
	}
	return shuffle(out, rand);
}
