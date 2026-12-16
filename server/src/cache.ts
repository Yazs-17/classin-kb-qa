import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * 模型调用的磁盘缓存。评测时多个方案会发出完全相同的请求（同一问题、同一批资料），
 * 缓存后重跑评测不再消耗模型调用，结果也可复现。
 * 每条记录保存当时的真实耗时 ms，命中缓存时用它还原延迟，延迟指标不会因为缓存而失真。
 */
export class DiskCache {
  private data: Record<string, { v: unknown; ms: number }> = {};
  private dirty = false;
  private file: string;

  constructor(file: string) {
    this.file = file;
    if (existsSync(file)) this.data = JSON.parse(readFileSync(file, "utf8"));
  }

  static key(...parts: unknown[]): string {
    return createHash("sha1").update(JSON.stringify(parts)).digest("hex");
  }

  get<T>(key: string): { v: T; ms: number } | undefined {
    return this.data[key] as { v: T; ms: number } | undefined;
  }

  set(key: string, v: unknown, ms: number) {
    this.data[key] = { v, ms };
    this.dirty = true;
  }

  flush() {
    if (!this.dirty) return;
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(this.file, JSON.stringify(this.data));
    this.dirty = false;
  }
}

/** 执行一次模型调用：先查缓存，未命中时真实调用并记录耗时 */
export async function cached<T>(
  cache: DiskCache | null | undefined,
  key: string,
  fn: () => Promise<T>,
): Promise<{ value: T; ms: number; cached: boolean }> {
  const hit = cache?.get<T>(key);
  if (hit) return { value: hit.v, ms: hit.ms, cached: true };
  const t = Date.now();
  const value = await fn();
  const ms = Date.now() - t;
  cache?.set(key, value, ms);
  return { value, ms, cached: false };
}
