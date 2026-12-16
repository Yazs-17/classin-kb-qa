export type Category = "售前" | "售后" | "操作";

export interface Citation {
  n: number;
  chunkId: string;
  docId: string;
  docTitle: string;
  headings: string[];
  quote: string;
  start: number;
  end: number;
}

export interface Related {
  docId: string;
  docTitle: string;
  headings: string[];
  start: number;
  end: number;
  preview: string;
}

export interface AskResult {
  status: "answered" | "partial" | "refused";
  refusal?: string;
  refusalReason?: string;
  sentences: { text: string; citationNs: number[] }[];
  citations: Citation[];
  related: Related[];
  mode: "llm" | "extractive" | "judge";
  trace: { name: string; ms: number; detail: Record<string, unknown> }[];
  traceId: string;
}

export interface DocMeta {
  id: string;
  title: string;
  category: Category;
  updatedAt: string;
}

export interface Doc extends DocMeta {
  text: string;
}

export interface Health {
  mode: "llm" | "extractive";
  model: string | null;
  vector: boolean;
  docs: number;
  chunks: number;
}

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data as { error?: string }).error ?? `请求失败（${res.status}）`);
  return data as T;
}

export const api = {
  health: () => req<Health>("/api/health"),
  docs: () => req<DocMeta[]>("/api/docs"),
  doc: (id: string) => req<Doc>(`/api/docs/${encodeURIComponent(id)}`),
  ask: (question: string, category: Category | null) =>
    req<AskResult>("/api/ask", { method: "POST", body: JSON.stringify({ question, category }) }),
  feedback: (body: { traceId: string; question: string; rating: "up" | "down"; reason?: string }) =>
    req<{ ok: true }>("/api/feedback", { method: "POST", body: JSON.stringify(body) }),
  gap: (body: { traceId?: string; question: string; comment?: string }) =>
    req<{ ok: true }>("/api/gaps", { method: "POST", body: JSON.stringify(body) }),
};
