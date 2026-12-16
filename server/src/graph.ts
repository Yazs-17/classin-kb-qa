/**
 * LightRAG 式图检索（参考 LightRAG: Simple and Fast Retrieval-Augmented Generation）。
 *
 * 建索引：LLM 逐个 chunk 抽取实体与关系，同名实体合并，每个实体 / 关系都记录来源 chunk id。
 *        实体和关系再各自向量化（未配置向量模型时退化为字面匹配）。
 * 查询：  LLM 从问题里抽两层关键词
 *          - low_level（具体实体、功能、数值）→ 匹配实体 → 实体的 chunk + 一跳关系的 chunk（局部检索）
 *          - high_level（主题、概念）       → 匹配关系 → 关系的 chunk + 两端实体的 chunk（全局检索）
 *        得到一条 chunk 排名，再与 BM25、向量的排名做 RRF 融合。
 *
 * 和 LightRAG 原版的区别：图只当索引，不当证据。原版会把实体描述、关系描述和原文一起交给生成模型；
 * 这里只把召回到的原文 chunk 交给生成模型，回答仍然逐句引用原文并经过校验。
 * 这样 LLM 抽错一条关系最多影响召回，不会把错误内容带进回答，“回答可溯源到原文”的约束不变。
 */
import { cached, DiskCache } from "./cache.ts";
import { chatJson, cosine, embed, type LlmConfig } from "./llm.ts";
import { normalize, tokenize } from "./text.ts";
import type { Chunk, RetrievedChunk } from "./types.ts";

export interface GEntity {
  name: string;
  type: string;
  desc: string[];
  chunks: string[];
}

export interface GRelation {
  src: string;
  tgt: string;
  desc: string[];
  keywords: string;
  chunks: string[];
}

export interface GraphStats {
  chunks: number;
  failed: number;
  entities: number;
  relations: number;
  llmCalls: number;
  llmMs: number;
  llmInputChars: number;
  embedded: boolean;
}

export interface GraphQueryResult {
  /** 按图检索得分排序的 chunk id */
  ranked: { chunkId: string; score: number }[];
  keywords: { high: string[]; low: string[] };
  entities: { name: string; sim: number }[];
  relations: { pair: string; sim: number }[];
  ms: number;
  inputChars: number;
}

const EXTRACT_PROMPT = `你负责从客服知识库片段中抽取实体和关系，用于构建知识图谱。

实体：产品版本、功能、政策、操作入口、数值限制等。名称尽量简短、规范，同一事物始终用同一个名称，例如“个人版”“专业版”“机构版”“分组讨论”“云端回放”“退款”。
关系：两个实体之间原文明确写出的联系。desc 用一句话复述原文（保留数字和条件），keywords 写 2~4 个概括主题的词。
片段中的“个人版和专业版”这类并列说法，要分别与每个版本建立关系。
只抽原文写明的内容，不要推测。

只输出 JSON：{"entities":[{"name":"","type":"","desc":""}],"relations":[{"src":"","tgt":"","desc":"","keywords":""}]}`;

const KEYWORD_PROMPT = `你负责为知识库检索提取关键词。
high_level：问题涉及的主题或概念，例如“退款政策”“版本差异”“回放保存”。
low_level：问题里的具体实体、功能、数值，例如“专业版”“20GB”“分组讨论”“单点登录”。
只输出 JSON：{"high_level":[],"low_level":[]}`;

const key = (name: string) => normalize(name).replace(/[「」“”"'《》()（）]/g, "");

function chunkContext(c: Chunk): string {
  return `来源：${[c.docTitle, ...c.headings.slice(1)].join(" > ")}\n${c.text}`;
}

function parseJson(s: string): any {
  return JSON.parse(s.replace(/^```(?:json)?\s*|\s*```$/g, ""));
}

/** 无向量模型时的字面相似度：关键词的字二元组有多少出现在文本里 */
function lexicalSim(query: string, text: string): number {
  const q = new Set(tokenize(query));
  if (!q.size) return 0;
  const t = new Set(tokenize(text));
  let hit = 0;
  for (const x of q) if (t.has(x)) hit++;
  return hit / q.size;
}

export class GraphIndex {
  entities = new Map<string, GEntity>();
  relations = new Map<string, GRelation>();
  stats: GraphStats = { chunks: 0, failed: 0, entities: 0, relations: 0, llmCalls: 0, llmMs: 0, llmInputChars: 0, embedded: false };
  private entVec = new Map<string, number[]>();
  private relVec = new Map<string, number[]>();
  private llm: LlmConfig;
  private cache: DiskCache | null;

  constructor(llm: LlmConfig, cache?: DiskCache | null) {
    this.cache = cache ?? llm.cache ?? null;
    this.llm = { ...llm, cache: this.cache };
  }

  private addEntity(name: string, type: string, desc: string, chunkId: string) {
    const k = key(name);
    if (!k || k.length < 1) return null;
    let e = this.entities.get(k);
    if (!e) {
      e = { name: name.trim(), type: type || "", desc: [], chunks: [] };
      this.entities.set(k, e);
    }
    if (desc && !e.desc.includes(desc) && e.desc.length < 6) e.desc.push(desc);
    if (!e.chunks.includes(chunkId)) e.chunks.push(chunkId);
    return k;
  }

  async build(chunks: Chunk[]): Promise<GraphStats> {
    this.entities.clear();
    this.relations.clear();
    const stats: GraphStats = { chunks: chunks.length, failed: 0, entities: 0, relations: 0, llmCalls: 0, llmMs: 0, llmInputChars: 0, embedded: false };
    for (const c of chunks) {
      const user = chunkContext(c);
      let out: any;
      try {
        const r = await chatJson(this.llm, [{ role: "system", content: EXTRACT_PROMPT }, { role: "user", content: user }]);
        stats.llmCalls++;
        stats.llmMs += r.ms;
        stats.llmInputChars += EXTRACT_PROMPT.length + user.length;
        out = parseJson(r.content);
      } catch {
        stats.failed++;
        continue;
      }
      for (const e of Array.isArray(out?.entities) ? out.entities : []) {
        if (typeof e?.name === "string") this.addEntity(e.name, String(e.type ?? ""), String(e.desc ?? ""), c.id);
      }
      for (const r of Array.isArray(out?.relations) ? out.relations : []) {
        if (typeof r?.src !== "string" || typeof r?.tgt !== "string") continue;
        const a = this.addEntity(r.src, "", "", c.id);
        const b = this.addEntity(r.tgt, "", "", c.id);
        if (!a || !b || a === b) continue;
        const rk = [a, b].sort().join("|");
        let rel = this.relations.get(rk);
        if (!rel) {
          rel = { src: this.entities.get(a)!.name, tgt: this.entities.get(b)!.name, desc: [], keywords: "", chunks: [] };
          this.relations.set(rk, rel);
        }
        const d = String(r.desc ?? "");
        if (d && !rel.desc.includes(d) && rel.desc.length < 6) rel.desc.push(d);
        const kw = String(r.keywords ?? "");
        if (kw && !rel.keywords.includes(kw)) rel.keywords = rel.keywords ? `${rel.keywords}，${kw}` : kw;
        if (!rel.chunks.includes(c.id)) rel.chunks.push(c.id);
      }
    }
    stats.entities = this.entities.size;
    stats.relations = this.relations.size;

    this.entVec.clear();
    this.relVec.clear();
    if (this.llm.embedModel) {
      try {
        const ents = [...this.entities.entries()].map(([k, e]) => [k, this.entityText(e)] as const);
        const rels = [...this.relations.entries()].map(([k, r]) => [k, this.relationText(r)] as const);
        const vecs = await this.embedCached([...ents, ...rels].map(([, t]) => t));
        ents.forEach(([k], i) => this.entVec.set(k, vecs[i]));
        rels.forEach(([k], i) => this.relVec.set(k, vecs[ents.length + i]));
        stats.embedded = true;
      } catch (e) {
        console.warn("[graph] 实体向量化失败，退化为字面匹配：", (e as Error).message);
      }
    }
    this.stats = stats;
    return stats;
  }

  private entityText(e: GEntity) {
    return `${e.name}：${e.desc.join("；")}`;
  }

  private relationText(r: GRelation) {
    return `${r.keywords}\t${r.src}\t${r.tgt}\t${r.desc.join("；")}`;
  }

  private async embedCached(texts: string[]): Promise<number[][]> {
    const k = (t: string) => DiskCache.key("graph-embed", this.llm.embedModel, t);
    const out: (number[] | undefined)[] = texts.map((t) => this.cache?.get<number[]>(k(t))?.v);
    const missing = texts.map((t, i) => (out[i] ? -1 : i)).filter((i) => i >= 0);
    if (missing.length) {
      const t0 = Date.now();
      const vecs = await embed(this.llm, missing.map((i) => texts[i]));
      const ms = (Date.now() - t0) / missing.length;
      missing.forEach((i, j) => {
        out[i] = vecs[j];
        this.cache?.set(k(texts[i]), vecs[j], ms);
      });
    }
    return out as number[][];
  }

  get ready(): boolean {
    return this.entities.size > 0;
  }

  async query(question: string, topN = 8): Promise<GraphQueryResult> {
    let ms = 0;
    let inputChars = 0;
    let high: string[] = [];
    let low: string[] = [];
    try {
      const r = await chatJson(this.llm, [{ role: "system", content: KEYWORD_PROMPT }, { role: "user", content: question }]);
      ms += r.ms;
      inputChars += KEYWORD_PROMPT.length + question.length;
      const j = parseJson(r.content);
      high = (Array.isArray(j.high_level) ? j.high_level : []).map(String).filter(Boolean);
      low = (Array.isArray(j.low_level) ? j.low_level : []).map(String).filter(Boolean);
    } catch {
      // 关键词抽取失败时用原问题兜底
    }
    if (!low.length) low = [question];
    if (!high.length) high = [question];

    let simEnt: (k: string) => number;
    let simRel: (k: string) => number;
    if (this.entVec.size) {
      const t0 = Date.now();
      const r = await cached(this.cache, DiskCache.key("graph-qembed", this.llm.embedModel, low, high), () =>
        embed(this.llm, [low.join("，"), high.join("，")]));
      ms += r.cached ? r.ms : Date.now() - t0;
      const [lv, hv] = r.value;
      simEnt = (k) => cosine(lv, this.entVec.get(k)!);
      simRel = (k) => cosine(hv, this.relVec.get(k)!);
    } else {
      const lq = low.join(" ");
      const hq = high.join(" ");
      simEnt = (k) => lexicalSim(lq, this.entityText(this.entities.get(k)!));
      simRel = (k) => lexicalSim(hq, this.relationText(this.relations.get(k)!));
    }

    const topE = [...this.entities.keys()].map((k) => ({ k, s: simEnt(k) })).sort((a, b) => b.s - a.s).slice(0, topN).filter((x) => x.s > 0);
    const topR = [...this.relations.keys()].map((k) => ({ k, s: simRel(k) })).sort((a, b) => b.s - a.s).slice(0, topN).filter((x) => x.s > 0);

    const score = new Map<string, number>();
    const add = (ids: string[], w: number) => ids.forEach((id) => score.set(id, (score.get(id) ?? 0) + w));
    // 局部检索：实体自身的 chunk，以及一跳关系的 chunk（多跳问题的“桥”通常在这里）
    for (const { k, s } of topE) {
      add(this.entities.get(k)!.chunks, s);
      for (const [rk, rel] of this.relations) {
        if (rk.split("|").includes(k)) add(rel.chunks, s * 0.5);
      }
    }
    // 全局检索：关系的 chunk，以及两端实体的 chunk
    for (const { k, s } of topR) {
      const rel = this.relations.get(k)!;
      add(rel.chunks, s);
      for (const ek of k.split("|")) add(this.entities.get(ek)?.chunks ?? [], s * 0.3);
    }

    return {
      ranked: [...score.entries()].map(([chunkId, s]) => ({ chunkId, score: s })).sort((a, b) => b.score - a.score),
      keywords: { high, low },
      entities: topE.map((x) => ({ name: this.entities.get(x.k)!.name, sim: +x.s.toFixed(3) })),
      relations: topR.map((x) => {
        const r = this.relations.get(x.k)!;
        return { pair: `${r.src} — ${r.tgt}`, sim: +x.s.toFixed(3) };
      }),
      ms,
      inputChars,
    };
  }
}

/** 把图检索的排名作为第三路，与 BM25 / 向量的 RRF 分数相加 */
export function fuseGraph(all: RetrievedChunk[], ranked: { chunkId: string }[], k: number): RetrievedChunk[] {
  const rank = new Map(ranked.map((r, i) => [r.chunkId, i]));
  return all
    .map((r) => ({ ...r, fused: r.fused + (rank.has(r.chunk.id) ? 1 / (60 + rank.get(r.chunk.id)! + 1) : 0) }))
    .filter((r) => r.fused > 0)
    .sort((a, b) => b.fused - a.fused)
    .slice(0, k);
}
