/**
 * 中文文本工具：归一化、分词（字二元组 + 英文/数字词）、分句。
 * 不依赖分词库，保证零配置可运行；对客服知识库这种短文本足够用。
 */

const FULL_TO_HALF: Record<string, string> = {
  "，": ",", "。": ".", "！": "!", "？": "?", "：": ":", "；": ";",
  "（": "(", "）": ")", "「": "\"", "」": "\"", "“": "\"", "”": "\"", "‘": "'", "’": "'",
  "、": ",", "－": "-", "—": "-", "％": "%",
};

/** 引用校验用的归一化：去空白、统一全半角、英文小写。返回归一化串和到原文的下标映射。 */
export function normalizeWithMap(s: string): { norm: string; map: number[] } {
  let norm = "";
  const map: number[] = [];
  for (let i = 0; i < s.length; i++) {
    let ch = s[i];
    if (/\s/.test(ch)) continue;
    const code = ch.charCodeAt(0);
    if (code >= 0xff01 && code <= 0xff5e) ch = String.fromCharCode(code - 0xfee0);
    ch = FULL_TO_HALF[ch] ?? ch;
    norm += ch.toLowerCase();
    map.push(i);
  }
  return { norm, map };
}

export function normalize(s: string): string {
  return normalizeWithMap(s).norm;
}

/** 去掉标点后的归一化，用于判断两段文字是否“说的是同一件事” */
export function normalizeLoose(s: string): string {
  return normalize(s).replace(/[,.!?:;()"'\-%*#>\[\]【】《》<>|`~]/g, "");
}

const STOP_PHRASES = [
  "请问", "你好", "您好", "怎么办", "怎么样", "怎么", "如何", "怎样", "什么", "能不能", "可不可以",
  "可以", "能否", "是否", "有没有", "是不是", "多少", "多久", "多长时间", "多长", "多大", "哪里", "哪些",
  "哪个", "一下", "我们", "你们", "他们", "我的", "吗", "呢", "吧", "啊", "的", "了",
];

/** 检索用分词：中文按字二元组，英文和数字按整词。 */
export function tokenize(s: string): string[] {
  const text = s.toLowerCase();
  const tokens: string[] = [];
  const re = /[a-z0-9.%]+|[\u4e00-\u9fff]+/g;
  for (const m of text.matchAll(re)) {
    const seg = m[0];
    if (/^[a-z0-9.%]+$/.test(seg)) {
      const t = seg.replace(/\.+$/, "");
      if (t) tokens.push(t);
      continue;
    }
    if (seg.length === 1) {
      tokens.push(seg);
      continue;
    }
    for (let i = 0; i < seg.length - 1; i++) tokens.push(seg.slice(i, i + 2));
  }
  return tokens;
}

/** 查询分词：先去掉疑问词和虚词，避免“怎么”“可以”这类词把无关文档拉进来。 */
export function tokenizeQuery(q: string): string[] {
  let s = q.toLowerCase();
  for (const p of STOP_PHRASES) s = s.split(p).join(" ");
  return [...new Set(tokenize(s))];
}

/**
 * 查询覆盖率：问题里的有效字符有多少被文本“认出来”。
 * 一个汉字只要它所在的某个二元组出现在文本中就算覆盖；英文、数字按整词算。
 * 直接按二元组计数会被“版一”“年多”这类跨词组合拉低，按字计数更稳定。
 */
export function queryCoverage(query: string, textTokens: Set<string>, rawText: string): number {
  let s = query.toLowerCase();
  for (const p of STOP_PHRASES) s = s.split(p).join(" ");
  const lower = rawText.toLowerCase();
  let total = 0;
  let covered = 0;
  for (const m of s.matchAll(/[a-z0-9.%]+|[\u4e00-\u9fff]+/g)) {
    const seg = m[0];
    if (/^[a-z0-9.%]+$/.test(seg)) {
      const t = seg.replace(/\.+$/, "");
      if (!t) continue;
      total += 1;
      if (textTokens.has(t)) covered += 1;
      continue;
    }
    if (seg.length === 1) {
      total += 1;
      if (lower.includes(seg)) covered += 1;
      continue;
    }
    const hit = new Array(seg.length).fill(false);
    for (let i = 0; i < seg.length - 1; i++) {
      if (textTokens.has(seg.slice(i, i + 2))) hit[i] = hit[i + 1] = true;
    }
    total += seg.length;
    covered += hit.filter(Boolean).length;
  }
  return total ? covered / total : 0;
}

/** 提取数字（含小数、百分号），用于校验答案里的数字是否都出自原文 */
export function extractNumbers(s: string): string[] {
  return [...normalize(s).matchAll(/\d+(?:\.\d+)?%?/g)].map((m) => m[0]);
}

/** 按中文句末标点和换行分句，返回每句在原文中的位置 */
export function splitSentences(s: string, base = 0): { text: string; start: number; end: number }[] {
  const out: { text: string; start: number; end: number }[] = [];
  const re = /[^。！？!?\n]+[。！？!?]?/g;
  for (const m of s.matchAll(re)) {
    const raw = m[0];
    const lead = raw.length - raw.trimStart().length;
    const text = raw.trim();
    if (!text) continue;
    const start = base + (m.index ?? 0) + lead;
    out.push({ text, start, end: start + text.length });
  }
  return out;
}
