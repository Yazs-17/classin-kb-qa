/**
 * OpenAI 兼容接口（OpenAI / DeepSeek / 火山方舟 / 通义 / 本地 Ollama 等都支持）。
 * 不配置 LLM_API_KEY 时整个系统走离线抽取模式，仍然满足“带出处、查不到就说不知道”。
 */
import { cached, DiskCache } from "./cache.ts";

export interface LlmConfig {
	baseUrl: string;
	apiKey: string;
	chatModel: string;
	embedModel: string | null;
	timeoutMs: number;
	/** 透传给接口的 reasoning_effort，例如本地 qwen3 设为 none 以关闭思考、降低延迟 */
	reasoningEffort?: string | null;
	/** 评测时使用的调用缓存 */
	cache?: DiskCache | null;
}

export function loadLlmConfig(env = process.env): LlmConfig | null {
	const apiKey = env.LLM_API_KEY?.trim();
	if (!apiKey) return null;
	return {
		baseUrl: (env.LLM_BASE_URL ?? "https://api.openai.com/v1").replace(/\/+$/, ""),
		apiKey,
		chatModel: env.LLM_MODEL ?? "gpt-4o-mini",
		embedModel: env.EMBED_MODEL?.trim() || null,
		timeoutMs: Number(env.LLM_TIMEOUT_MS ?? 20000),
		reasoningEffort: env.LLM_REASONING_EFFORT?.trim() || null,
	};
}

export async function post(
	cfg: { baseUrl: string; apiKey: string; timeoutMs: number },
	path: string,
	body: unknown,
): Promise<any> {
	const ctrl = new AbortController();
	const timer = setTimeout(() => ctrl.abort(), cfg.timeoutMs);
	try {
		const res = await fetch(`${cfg.baseUrl}${path}`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Authorization: `Bearer ${cfg.apiKey}` },
			body: JSON.stringify(body),
			signal: ctrl.signal,
		});
		if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
		return await res.json();
	} finally {
		clearTimeout(timer);
	}
}

export async function chatJson(
	cfg: LlmConfig,
	messages: { role: "system" | "user"; content: string }[],
): Promise<{ content: string; usage?: unknown; ms: number; cached: boolean }> {
	const body: Record<string, unknown> = {
		model: cfg.chatModel,
		messages,
		temperature: 0,
		response_format: { type: "json_object" },
	};
	if (cfg.reasoningEffort) body.reasoning_effort = cfg.reasoningEffort;
	const r = await cached(cfg.cache, DiskCache.key("chat", cfg.baseUrl, body), async () => {
		const data = await post(cfg, "/chat/completions", body);
		return { content: (data.choices?.[0]?.message?.content ?? "") as string, usage: data.usage as unknown };
	});
	return { ...r.value, ms: r.ms, cached: r.cached };
}

export async function embed(cfg: LlmConfig, inputs: string[]): Promise<number[][]> {
	if (!cfg.embedModel) throw new Error("EMBED_MODEL 未配置");
	const out: number[][] = [];
	for (let i = 0; i < inputs.length; i += 64) {
		const data = await post(cfg, "/embeddings", { model: cfg.embedModel, input: inputs.slice(i, i + 64) });
		for (const d of data.data) out.push(d.embedding);
	}
	return out;
}

export function cosine(a: number[], b: number[]): number {
	let dot = 0, na = 0, nb = 0;
	for (let i = 0; i < a.length; i++) {
		dot += a[i] * b[i];
		na += a[i] * a[i];
		nb += b[i] * b[i];
	}
	return dot / (Math.sqrt(na) * Math.sqrt(nb) || 1);
}
