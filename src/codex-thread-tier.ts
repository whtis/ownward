// 只读 Codex 自己落下的线程设置。分叉历史带着父线程的 settings，不能取最后一条同名事件就算数。
// 这里不读服务端响应，也不能从线程偏好推断模型是否真的走了加速通道。
import { open, stat } from "fs/promises";
import { constants } from "fs";
import { isAbsolute, join } from "path";
import { codexServiceTier, type CodexServiceTier } from "./codex-catalog.ts";

type Snapshot = {
  path: string;
  foundAt: number;
  identity: string;
  size: number;
  mtime: number;
  offset: number;
  partial?: boolean;
  skipRemainder?: boolean;
  tier?: CodexServiceTier;
};
const cache = new Map<string, { checkedAt: number; snapshot?: Snapshot }>();
const FIRST_READ_BYTES = 8 * 1024 * 1024;
const inflight = new Map<string, Promise<CodexServiceTier | undefined>>();
const MAX_LINE = 128 * 1024;
const BLOCK = 256 * 1024;
const marker = Buffer.from('"thread_settings_applied"');

async function latestPath(home: string, thread: string) {
  const root = join(home, "sessions");
  let latest = -1, path = "";
  for await (const name of new Bun.Glob(`**/*-${thread}.jsonl`).scan({ cwd: root, onlyFiles: true, followSymlinks: false })) {
    const file = join(root, name);
    const found = await stat(file).catch(() => undefined);
    if (found?.isFile() && found.mtimeMs > latest) { latest = found.mtimeMs; path = file; }
  }
  return path;
}

async function readSnapshot(old: Snapshot | undefined, home: string, thread: string, verify: boolean): Promise<Snapshot | undefined> {
  const now = Date.now();
  const reuse = !verify && old && now - old.foundAt < 30_000;
  const path = reuse ? old.path : await latestPath(home, thread);
  if (!path) return;
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = await file.stat();
    if (!info.isFile()) return;
    const identity = `${info.dev}:${info.ino}:${info.birthtimeMs}`;
    const prior = old?.path === path && old.identity === identity ? old : undefined;
    const foundAt = reuse ? old.foundAt : now;
    if (prior && !prior.partial && prior.size === info.size && prior.mtime === info.mtimeMs) return { ...prior, foundAt };
    // rollout 是只追加的 JSONL。替换、截断或等长重写都重新检查，正在追加的半行下次再读。
    const append = prior && (info.size > prior.size || (prior.partial && info.size === prior.size && info.mtimeMs === prior.mtime)) ? prior : undefined;
    const snapshot: Snapshot = { path, foundAt, identity, size: info.size, mtime: info.mtimeMs, offset: append?.offset ?? 0, tier: append?.tier };
    const buf = Buffer.allocUnsafe(BLOCK);
    let pending = Buffer.alloc(0), skip = append?.skipRemainder ?? false;
    // 巨型旧会话每次轮询只扫描一段，扫描未完成前不展示早期设置。用户明确要求继承时才读完核验。
    const limit = verify ? info.size : Math.min(info.size, snapshot.offset + FIRST_READ_BYTES);
    if (limit < info.size) snapshot.partial = true;
    for (let pos = snapshot.offset; pos < limit;) {
      const { bytesRead } = await file.read(buf, 0, Math.min(BLOCK, limit - pos), pos);
      if (!bytesRead) return;
      const block = buf.subarray(0, bytesRead);
      let start = 0;
      for (;;) {
        const end = block.indexOf(10, start);
        if (end < 0) break;
        if (!skip && pending.length + end - start <= MAX_LINE) {
          const row = pending.length ? Buffer.concat([pending, block.subarray(start, end)]) : block.subarray(start, end);
          if (row.includes(marker)) {
            try {
              const event = JSON.parse(row.toString("utf8"));
              if (event?.type === "event_msg" && event.payload?.type === "thread_settings_applied" && event.payload.thread_id === thread) {
                snapshot.tier = codexServiceTier(event.payload.thread_settings?.service_tier);
              }
            } catch { /* 别让坏行中断会话读取 */ }
          }
        }
        start = end + 1;
        snapshot.offset = pos + start;
        pending = Buffer.alloc(0);
        skip = false;
      }
      if (!skip && start < bytesRead) {
        if (pending.length + bytesRead - start > MAX_LINE) skip = true;
        else pending = Buffer.concat([pending, block.subarray(start)]);
      }
      pos += bytesRead;
    }
    // 超长图片行跨过整个窗口，下一段从中间继续时必须跳过该行尾，防止正文伪造事件。
    if (skip) { snapshot.offset = limit; snapshot.skipRemainder = true; }
    return snapshot;
  } finally { await file.close(); }
}

/** 批量状态只取五秒内的内存缓存。未找到文件也短暂缓存，旧会话不反复遍历目录。 */
export async function readCodexThreadTier(home: string, thread: string, mode: "peek" | "read" | "verify" = "read"): Promise<CodexServiceTier | undefined> {
  if (!isAbsolute(home) || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(thread)) return;
  const key = `${home}\0${thread}`;
  const prior = cache.get(key);
  if (mode === "peek") {
    if (prior?.snapshot && !prior.snapshot.partial && Date.now() - prior.checkedAt < 5_000) return prior.snapshot.tier;
    return;
  }
  if (mode !== "verify" && prior && !prior.snapshot && Date.now() - prior.checkedAt < 1_500) return;
  const active = inflight.get(key);
  if (active) {
    if (mode !== "verify") return active;
    await active;
  }
  const task = readSnapshot(cache.get(key)?.snapshot, home, thread, mode === "verify").catch(() => undefined).then((snapshot) => {
    cache.delete(key);
    if (cache.size >= 256) cache.delete(cache.keys().next().value!);
    cache.set(key, { checkedAt: Date.now(), snapshot });
    return snapshot?.partial ? undefined : snapshot?.tier;
  }).finally(() => { if (inflight.get(key) === task) inflight.delete(key); });
  inflight.set(key, task);
  return task;
}
