import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { extname, join, normalize as normPath, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { DiskCache } from "./cache.ts";
import { GraphIndex } from "./graph.ts";
import { loadJudge } from "./judge.ts";
import { loadLlmConfig } from "./llm.ts";
import { ask, loadPipelineConfig } from "./pipeline.ts";
import { KnowledgeIndex } from "./retrieve.ts";
import type { Category } from "./types.ts";

const ROOT = resolve(fileURLToPath(import.meta.url), "../../..");
const DATA = join(ROOT, "data");
const LOGS = join(DATA, "logs");
const WEB_DIST = join(ROOT, "web/dist");
const PORT = Number(process.env.PORT ?? 8787);
const CATEGORIES: Category[] = ["售前", "售后", "操作"];

const llm = loadLlmConfig();
const pipelineCfg = loadPipelineConfig();
const judge = loadJudge();
// 图检索需要 LLM 抽取实体关系，只在 PIPELINE_FEATURES 包含 graph 时构建；抽取结果缓存在磁盘，重启不重复调用
const graph = pipelineCfg.features.graph && llm ? new GraphIndex(llm, new DiskCache(join(DATA, ".cache/model-calls.json"))) : null;
const index = new KnowledgeIndex(join(DATA, "kb"), join(DATA, ".cache/embeddings.json"), llm);

mkdirSync(LOGS, { recursive: true });
const log = (file: string, rec: unknown) =>
  appendFileSync(join(LOGS, file), JSON.stringify({ at: new Date().toISOString(), ...(rec as object) }) + "\n");

function readJsonl(file: string): unknown[] {
  const p = join(LOGS, file);
  if (!existsSync(p)) return [];
  return readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage, limit = 16 * 1024): Promise<any> {
  let size = 0;
  const parts: Buffer[] = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, "请求体过大");
    parts.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(parts).toString("utf8") || "{}");
  } catch {
    throw new HttpError(400, "请求体不是合法 JSON");
  }
}

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function str(v: unknown, field: string, max: number, required = true): string {
  if (v === undefined || v === null || v === "") {
    if (required) throw new HttpError(400, `${field} 不能为空`);
    return "";
  }
  if (typeof v !== "string") throw new HttpError(400, `${field} 必须是字符串`);
  const s = v.trim();
  if (required && !s) throw new HttpError(400, `${field} 不能为空`);
  if (s.length > max) throw new HttpError(400, `${field} 不能超过 ${max} 字`);
  return s;
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css",
  ".svg": "image/svg+xml", ".json": "application/json", ".ico": "image/x-icon",
};

function serveStatic(req: IncomingMessage, res: ServerResponse) {
  if (!existsSync(WEB_DIST)) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("前端未构建：请先运行 npm run build，或用 npm run dev 启动开发模式");
    return;
  }
  const url = decodeURIComponent((req.url ?? "/").split("?")[0]);
  let file = normPath(join(WEB_DIST, url));
  if (file !== WEB_DIST && !file.startsWith(WEB_DIST + sep)) return send(res, 403, { error: "forbidden" });
  if (!existsSync(file) || statSync(file).isDirectory()) file = join(WEB_DIST, "index.html");
  res.writeHead(200, { "Content-Type": MIME[extname(file)] ?? "application/octet-stream" });
  res.end(readFileSync(file));
}

async function handle(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? "/", "http://localhost");
  const path = url.pathname;
  const method = req.method ?? "GET";

  if (!path.startsWith("/api/")) return serveStatic(req, res);

  if (method === "GET" && path === "/api/health") {
    return send(res, 200, {
      mode: llm ? "llm" : "extractive",
      model: llm?.chatModel ?? null,
      judge: judge?.name ?? null,
      features: pipelineCfg.features,
      vector: index.vectorEnabled,
      docs: index.docs.length,
      chunks: index.chunks.length,
    });
  }

  if (method === "GET" && path === "/api/docs") {
    return send(res, 200, index.docs.map(({ id, title, category, updatedAt }) => ({ id, title, category, updatedAt })));
  }

  if (method === "GET" && path.startsWith("/api/docs/")) {
    const doc = index.getDoc(decodeURIComponent(path.slice("/api/docs/".length)));
    return doc ? send(res, 200, doc) : send(res, 404, { error: "文档不存在" });
  }

  if (method === "POST" && path === "/api/ask") {
    const body = await readBody(req);
    const question = str(body.question, "question", 300);
    const category = body.category ? str(body.category, "category", 10) : null;
    if (category && !CATEGORIES.includes(category as Category)) throw new HttpError(400, "category 非法");
    const result = await ask(index, llm, pipelineCfg, question, { category: category as Category | null, judge, graph });
    log("traces.jsonl", { traceId: result.traceId, question, category, status: result.status, mode: result.mode, refusalReason: result.refusalReason, trace: result.trace });
    return send(res, 200, result);
  }

  if (method === "POST" && path === "/api/feedback") {
    const body = await readBody(req);
    const rating = str(body.rating, "rating", 10);
    if (rating !== "up" && rating !== "down") throw new HttpError(400, "rating 只能是 up 或 down");
    log("feedback.jsonl", {
      traceId: str(body.traceId, "traceId", 64),
      question: str(body.question, "question", 300),
      rating,
      reason: str(body.reason, "reason", 30, false),
      comment: str(body.comment, "comment", 500, false),
    });
    return send(res, 200, { ok: true });
  }

  if (method === "POST" && path === "/api/gaps") {
    const body = await readBody(req);
    log("gaps.jsonl", {
      traceId: str(body.traceId, "traceId", 64, false),
      question: str(body.question, "question", 300),
      comment: str(body.comment, "comment", 500, false),
    });
    return send(res, 200, { ok: true });
  }

  if (method === "GET" && path === "/api/gaps") {
    return send(res, 200, readJsonl("gaps.jsonl").reverse());
  }

  if (method === "POST" && path === "/api/reindex") {
    return send(res, 200, await index.build());
  }

  send(res, 404, { error: "not found" });
}

const server = createServer((req, res) => {
  handle(req, res).catch((e) => {
    if (e instanceof HttpError) return send(res, e.status, { error: e.message });
    console.error(e);
    send(res, 500, { error: "服务器内部错误" });
  });
});

const stats = await index.build();
if (graph) {
  const gs = await graph.build(index.chunks);
  console.log(`图索引：实体 ${gs.entities}，关系 ${gs.relations}，抽取失败 ${gs.failed}`);
}
server.listen(PORT, () => {
  console.log(`知识库问答服务已启动：http://localhost:${PORT}`);
  console.log(`模式：${llm ? `LLM（${llm.chatModel}）` : "离线抽取（未配置 LLM_API_KEY）"}；向量检索：${stats.vector ? "开启" : "关闭"}；判断模型：${judge?.name ?? "未配置"}；文档 ${stats.docs} 篇，chunk ${stats.chunks} 个`);
});
