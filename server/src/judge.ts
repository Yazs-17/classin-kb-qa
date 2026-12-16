/**
 * 判断模型（decision model）接口，形状与 TypeSafe Jev 的 System One API 一致：
 * 传入一段 state 和若干带类型的问题，返回每个问题的概率，不生成文字。
 *
 * 两种后端：
 * - TypeSafeJudge：真实的 Jev（https://api.typesafe.ai/v1/systemone），配置 TYPESAFE_API_KEY 即启用。
 * - LogprobJudge：本地替身。用任意支持 logprobs 的 OpenAI 兼容模型（例如 Ollama 上的 qwen3:8b），
 *   把选项编成 A/B/C 字母，只生成 1 个 token，用选项字母的对数概率归一化得到概率。
 *   思路同社区项目 openjev。它的概率没有经过 Jev 那样的校准训练，阈值需要在评测集上重新标定。
 *
 * 业务策略（阈值、丢弃还是保留）全部在调用方代码里，判断模型只负责给出概率。
 */
import { cached, DiskCache } from "./cache.ts";
import { post } from "./llm.ts";

export type JudgeQuestion =
  | { type: "noul"; instructions: string }
  | { type: "choice"; instructions: string; criteria: Record<string, string> };

export interface JudgeAnswer {
  /** noul：陈述为真的概率 */
  p?: number;
  /** choice：选中的选项、各选项概率、置信度 */
  choice?: string;
  probs?: Record<string, number>;
  confidence?: number;
}

export type JudgeState = string | Record<string, unknown>;

export interface JudgeCall {
  answers: Record<string, JudgeAnswer>;
  /** 本次调用耗时；命中缓存时为当时的真实耗时 */
  ms: number;
}

export interface Judge {
  name: string;
  systemOne(state: JudgeState, questions: Record<string, JudgeQuestion>): Promise<JudgeCall>;
}

export function noul(instructions: string): JudgeQuestion {
  return { type: "noul", instructions };
}

export function choice(instructions: string, criteria: Record<string, string>): JudgeQuestion {
  return { type: "choice", instructions, criteria };
}

export function renderState(state: JudgeState): string {
  if (typeof state === "string") return state;
  return Object.entries(state)
    .map(([k, v]) => `【${k}】\n${typeof v === "string" ? v : JSON.stringify(v, null, 1)}`)
    .join("\n\n");
}

/* ---------------- 真实 Jev ---------------- */

export interface TypeSafeConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
  timeoutMs: number;
  cache?: DiskCache | null;
}

export class TypeSafeJudge implements Judge {
  name: string;
  private cfg: TypeSafeConfig;
  constructor(cfg: TypeSafeConfig) {
    this.cfg = cfg;
    this.name = `typesafe:${cfg.model}`;
  }

  async systemOne(state: JudgeState, questions: Record<string, JudgeQuestion>): Promise<JudgeCall> {
    const body = { state, model: this.cfg.model, questions };
    const r = await cached(this.cfg.cache, DiskCache.key("jev", this.cfg.model, body), async () => {
      const data = await post(this.cfg, "/systemone", body);
      const answers: Record<string, JudgeAnswer> = {};
      for (const [id, a] of Object.entries<any>(data.answers ?? {})) {
        answers[id] = typeof a.noul === "number"
          ? { p: a.noul }
          : { choice: a.choice, probs: a.probabilities, confidence: a.confidence };
      }
      return answers;
    });
    return { answers: r.value, ms: r.ms };
  }
}

/* ---------------- 本地 logprob 替身 ---------------- */

export interface LogprobConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs: number;
  cache?: DiskCache | null;
  /**
   * 位置偏差校正：小模型倾向于选第一个选项。开启后每个问题按正序和倒序各问一次，概率取平均。
   * 调用次数翻倍，两次并行发出。默认开启。
   */
  debias?: boolean;
}

const LETTERS = "ABCDEFGHIJ";
const SYSTEM = "你是一个判断模型。阅读材料后回答问题，只输出一个选项字母，不要输出任何其他内容。";

/** 从 top_logprobs 里取出各选项字母的对数概率并做 softmax 归一化 */
export function lettersToProbs(top: { token: string; logprob: number }[], n: number): number[] {
  const lp = new Array(n).fill(-Infinity);
  for (const t of top) {
    const i = LETTERS.indexOf(t.token.trim().toUpperCase());
    if (i >= 0 && i < n && t.logprob > lp[i]) lp[i] = t.logprob;
  }
  const finite = lp.filter(Number.isFinite);
  if (!finite.length) return new Array(n).fill(1 / n);
  const floor = Math.min(...finite) - 10; // 不在 top_logprobs 里的选项视为概率极低
  const xs = lp.map((v) => (Number.isFinite(v) ? v : floor));
  const m = Math.max(...xs);
  const ex = xs.map((v) => Math.exp(v - m));
  const s = ex.reduce((a, b) => a + b, 0);
  return ex.map((v) => v / s);
}

export class LogprobJudge implements Judge {
  name: string;
  private cfg: LogprobConfig;
  constructor(cfg: LogprobConfig) {
    this.cfg = cfg;
    this.name = `logprob:${cfg.model}`;
  }

  private async ask(stateText: string, q: JudgeQuestion): Promise<{ answer: JudgeAnswer; ms: number }> {
    const options = q.type === "noul"
      ? [["yes", "是，该陈述成立"], ["no", "否，该陈述不成立"]]
      : Object.entries(q.criteria);
    const orders = this.cfg.debias === false ? [options] : [options, [...options].reverse()];
    const runs = await Promise.all(orders.map((o) => this.askOrdered(stateText, q, o)));
    // 把每次的概率映射回选项名再取平均
    const probs = options.map(([k]) => runs.reduce((s, r, i) => s + r.probs[orders[i].findIndex(([x]) => x === k)], 0) / runs.length);
    const ms = Math.max(...runs.map((r) => r.ms));
    if (q.type === "noul") return { answer: { p: probs[0] }, ms };
    const map = Object.fromEntries(options.map(([k], i) => [k, probs[i]]));
    const best = options[probs.indexOf(Math.max(...probs))][0];
    return { answer: { choice: best, probs: map, confidence: Math.max(...probs) }, ms };
  }

  private async askOrdered(stateText: string, q: JudgeQuestion, options: string[][]): Promise<{ probs: number[]; ms: number }> {
    const lines = options.map(([, desc], i) => `${LETTERS[i]}. ${desc}`).join("\n");
    const question = q.type === "noul" ? `判断以下陈述是否成立：${q.instructions}` : q.instructions;
    const body = {
      model: this.cfg.model,
      messages: [
        { role: "system", content: SYSTEM },
        { role: "user", content: `${stateText}\n\n【问题】${question}\n${lines}\n\n只输出选项字母。` },
      ],
      max_tokens: 1,
      temperature: 0,
      logprobs: true,
      top_logprobs: 10,
      reasoning_effort: "none",
    };
    const r = await cached(this.cfg.cache, DiskCache.key("logprob-judge", this.cfg.baseUrl, body), async () => {
      const data = await post(this.cfg, "/chat/completions", body);
      const top = data.choices?.[0]?.logprobs?.content?.[0]?.top_logprobs ?? [];
      return lettersToProbs(top, options.length);
    });
    return { probs: r.value, ms: r.ms };
  }

  /** 同一次调用里的多个问题并行发出，耗时取最慢的一个，与 Jev 的并行作答一致 */
  async systemOne(state: JudgeState, questions: Record<string, JudgeQuestion>): Promise<JudgeCall> {
    const text = renderState(state);
    const entries = Object.entries(questions);
    const results = await Promise.all(entries.map(([, q]) => this.ask(text, q)));
    return {
      answers: Object.fromEntries(entries.map(([id], i) => [id, results[i].answer])),
      ms: Math.max(0, ...results.map((r) => r.ms)),
    };
  }
}

/**
 * 按环境变量创建判断模型：
 * - TYPESAFE_API_KEY → 真实 Jev
 * - JUDGE_MODEL（配合 JUDGE_BASE_URL，默认复用 LLM_BASE_URL）→ 本地 logprob 替身
 * - 都没有 → null，相关方案不可用
 */
export function loadJudge(env = process.env, cache?: DiskCache | null): Judge | null {
  const timeoutMs = Number(env.JUDGE_TIMEOUT_MS ?? 30000);
  if (env.TYPESAFE_API_KEY?.trim()) {
    return new TypeSafeJudge({
      apiKey: env.TYPESAFE_API_KEY.trim(),
      baseUrl: (env.TYPESAFE_BASE_URL ?? "https://api.typesafe.ai/v1").replace(/\/+$/, ""),
      model: env.TYPESAFE_MODEL ?? "jev-latest",
      timeoutMs,
      cache,
    });
  }
  if (env.JUDGE_MODEL?.trim()) {
    return new LogprobJudge({
      baseUrl: (env.JUDGE_BASE_URL ?? env.LLM_BASE_URL ?? "http://localhost:11434/v1").replace(/\/+$/, ""),
      apiKey: env.JUDGE_API_KEY ?? env.LLM_API_KEY ?? "local",
      model: env.JUDGE_MODEL.trim(),
      timeoutMs,
      cache,
      debias: env.JUDGE_DEBIAS !== "0",
    });
  }
  return null;
}
