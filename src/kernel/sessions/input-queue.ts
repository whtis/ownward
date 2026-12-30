import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "fs";
import { fsyncSync } from "../../fs-durable.ts";
import { dirname, join } from "path";
import { withRunnerFileLock } from "../../runner/durable-journal.ts";
import { splitMessageQuote } from "../../message-quote.ts";
import type { DevImage } from "./types.ts";

// 忙时输入队列：agent 在跑时用户发来的消息先存这里，本轮结束合并发出。
// btw=true 表示 /btw 补充——不打断当前轮，仅作为下一轮的前置背景。
// id 是这条排队消息的稳定身份。客户端手里的队列是轮询快照，撤回只能按 id 认人：
// 按下标撤会在快照过期时删掉另一条，而且神不知鬼不觉（SELF.md 规则 11）。
// solo 独占一帧，id 原样进 bridge。合并帧只在 bridge 里保留每条原始输入和 id 的联合散列供重试。
export interface QueuedItem { id: string; taskId?: string; text: string; images: DevImage[]; btw: boolean; btwPrefix?: string; clientMutationId?: string; solo?: boolean; }
// 回传客户端的精简视图（不含 base64 图片体，只给张数）
export interface QueuedView { id: string; text: string; btw: boolean; images: number; }

let queuedSeq = 0;
/** 队列项 id：进程内唯一即可（legacy 队列只活在内存；Runner 队列落盘但 id 只需在存活期唯一） */
export function newQueuedId(): string { return `q${Date.now().toString(36)}-${(queuedSeq++).toString(36)}`; }

/** 忙时消息进队列的统一处理：识别 /btw 前缀（去前缀 + 打标记），并发一个稳定 id */
export function parseQueued(text: string, images: DevImage[] = [], clientMutationId?: string, solo?: boolean): QueuedItem {
  const prefix = /^\/btw\s+/i.exec(text)?.[0] ?? "";
  return { id: newQueuedId(), text: text.slice(prefix.length), images, btw: !!prefix,
    ...(prefix && clientMutationId ? { btwPrefix: prefix } : {}), ...(clientMutationId ? { clientMutationId } : {}), ...(solo ? { solo: true } : {}) };
}

/** 重试按用户原文和附件比对。旧队列没有存 /btw 的大小写和空白，按标准写法恢复。 */
export function serializedQueuedInput(item: QueuedItem): string {
  const prefix = item.btw ? item.btwPrefix ?? "/btw " : "";
  return JSON.stringify({ text: prefix + item.text, images: item.images });
}

/** 从队列头切出「这一轮要发的一段」。
 *  斜杠命令必须独占一帧——CC 只在整条消息就是命令时才解释它，混进合并文本里就退化成普通文字。
 *  切法：队首是命令就只发它；否则发到下一条命令之前为止。剩下的留在队列里，下一轮继续发。 */
export function sliceQueue(items: QueuedItem[], legacyTaskId?: string): { batch: QueuedItem[]; rest: QueuedItem[] } {
  const isCmd = (i: QueuedItem) => i.solo === true || (!i.btw && /^\/\S/.test(i.text.trim()));
  if (!items.length) return { batch: [], rest: [] };
  if (isCmd(items[0])) return { batch: [items[0]], rest: items.slice(1) };
  // 一个原生会话可绑定多个任务。回执与快照属于单个任务，不跨任务合并或重排。
  const taskId = items[0].taskId ?? legacyTaskId;
  const n = items.findIndex((item) => isCmd(item) || (item.taskId ?? legacyTaskId) !== taskId);
  return n < 0 ? { batch: items, rest: [] } : { batch: items.slice(0, n), rest: items.slice(n) };
}

/** 合并队列为一条 user 帧：/btw 内容作为「补充背景」前置，普通消息顺序拼接 */
export function mergeQueued(items: QueuedItem[]): { text: string; images: DevImage[] } {
  const btw = items.filter((i) => i.btw).map((i) => i.text.trim()).filter(Boolean);
  const normal = items.filter((i) => !i.btw).map((i) => i.text.trim()).filter(Boolean);
  const images = items.flatMap((i) => i.images);
  let text = normal.join("\n\n");
  if (btw.length) {
    const bg = "（用户补充背景，供参考）\n" + btw.map((t) => "- " + t).join("\n");
    text = text ? `${bg}\n\n${text}` : bg;
  }
  return { text, images };
}

export const QUEUE_VIEW = (items: readonly QueuedItem[]): QueuedView[] =>
  items.map((i) => ({ id: i.id, text: splitMessageQuote(i.text)?.rest ?? i.text, btw: i.btw, images: i.images.length }));

/** 单会话排队上限：正常人排不到这个数，到了多半是客户端在打转，宁可报错也不无声吃掉 */
export const QUEUE_MAX_ITEMS = 100;

interface PendingBatch { commandId: string; ownerPid: number; items: QueuedItem[]; }
interface QueueFile { schemaVersion: 1; queues: { sessionId: string; items: QueuedItem[]; pendingBatch?: PendingBatch }[] }
const pathFor = (root: string) => join(root, "session-input-queue.json");

/**
 * Runner 会话的忙时输入队列（落盘）。
 *
 * 为什么不像 legacy 那样只放内存：legacy 的 Provider 是 daemon 的子进程，daemon 一死那轮也死了，
 * 队列跟着没了正好。Runner 不是——turn 跑在 runner 进程里，daemon 重启它照样在跑，
 * 内存队列这时会把用户排着的话悄悄丢掉，而且丢的正是「轮次很长」这种最需要排队的场景。
 */
export class SessionInputQueueStore {
  constructor(readonly dataRoot: string) {}
  private read(): QueueFile {
    const file = pathFor(this.dataRoot);
    if (!existsSync(file)) return { schemaVersion: 1, queues: [] };
    const raw = JSON.parse(readFileSync(file, "utf8"));
    if (raw?.schemaVersion !== 1 || !Array.isArray(raw.queues)) throw new Error("session input queue 文件非法");
    for (const q of raw.queues) {
      if (!q || typeof q.sessionId !== "string" || !q.sessionId || !Array.isArray(q.items)) throw new Error("session input queue 条目非法");
      if (q.pendingBatch !== undefined && (!q.pendingBatch || typeof q.pendingBatch.commandId !== "string" || !q.pendingBatch.commandId || !Number.isSafeInteger(q.pendingBatch.ownerPid) || q.pendingBatch.ownerPid <= 0 || !Array.isArray(q.pendingBatch.items) || !q.pendingBatch.items.length)) throw new Error("session input queue 批次非法");
      for (const i of [...q.items, ...(q.pendingBatch?.items ?? [])]) if (!i || typeof i.id !== "string" || !i.id || typeof i.text !== "string" || typeof i.btw !== "boolean"
        || (i.taskId !== undefined && (typeof i.taskId !== "string" || !i.taskId))
        || (i.btwPrefix !== undefined && (!i.btw || typeof i.btwPrefix !== "string" || !/^\/btw\s+$/i.test(i.btwPrefix)))
        || (i.clientMutationId !== undefined && (typeof i.clientMutationId !== "string" || !i.clientMutationId))
        || (i.solo !== undefined && typeof i.solo !== "boolean")
        || !Array.isArray(i.images) || i.images.some((im: any) => !im || typeof im.media_type !== "string" || typeof im.data !== "string")) throw new Error("session input queue 消息非法");
    }
    return raw;
  }
  private write(value: QueueFile): void {
    value.queues = value.queues.filter((q) => q.items.length || q.pendingBatch);
    const file = pathFor(this.dataRoot);
    // 全空就把文件删掉：绝大多数会话从不排队，empty() 一个 existsSync 就能在热路径上短路掉整次读盘
    if (!value.queues.length) { if (existsSync(file)) unlinkSync(file); return; }
    mkdirSync(this.dataRoot, { recursive: true });
    const tmp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
    // 0600：排队消息里带 base64 图片和用户原话，和 runner command journal 的输入同级敏感
    writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    const fd = openSync(tmp, "r"); try { fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(tmp, file);
    const dfd = openSync(dirname(file), "r"); try { fsyncSync(dfd); } finally { closeSync(dfd); }
  }
  private mutate<T>(apply: () => T): T {
    return withRunnerFileLock(`${pathFor(this.dataRoot)}.lock`, apply);
  }
  /** 热路径快速判空：整个 daemon 绝大多数时候一条都没排 */
  empty(): boolean { return !existsSync(pathFor(this.dataRoot)); }
  /** 只投影尚未提交的独占输入身份。列表无需为每个会话重复读盘或复制图片。 */
  queuedSoloIds(): { sessionId: string; taskId: string; clientMutationId: string }[] {
    if (this.empty()) return [];
    return this.read().queues.flatMap(q => q.items.flatMap(i => i.solo && i.taskId && i.clientMutationId
      ? [{ sessionId: q.sessionId, taskId: i.taskId, clientMutationId: i.clientMutationId }] : []));
  }
  list(sessionId: string): QueuedItem[] {
    if (this.empty()) return [];
    return structuredClone(this.read().queues.find((q) => q.sessionId === sessionId)?.items ?? []);
  }
  view(sessionId: string): QueuedView[] { return QUEUE_VIEW(this.list(sessionId)); }
  pendingBatch(sessionId: string): PendingBatch | undefined {
    return this.empty() ? undefined : this.read().queues.find((q) => q.sessionId === sessionId)?.pendingBatch;
  }
  sessions(): string[] { return this.empty() ? [] : this.read().queues.map((q) => q.sessionId); }
  push(sessionId: string, item: QueuedItem, legacyTaskId = sessionId): void {
    return this.mutate(() => {
      const store = this.read(), queue = store.queues.find((q) => q.sessionId === sessionId) ?? (store.queues.push({ sessionId, items: [] }), store.queues.at(-1)!);
      // 客户端重试同一条消息不该排两遍（bridge 那边对已下发的 turn 也是按 clientMutationId 去重）
      if (item.clientMutationId) {
        const prior = [...queue.items, ...(queue.pendingBatch?.items ?? [])].find((i) =>
          i.clientMutationId === item.clientMutationId && (i.taskId ?? legacyTaskId) === (item.taskId ?? legacyTaskId));
        if (prior) {
          if (serializedQueuedInput(prior) !== serializedQueuedInput(item)) {
            throw Object.assign(new Error("请求号已用于内容不同的排队消息，请刷新后重试"), { code: "SESSION_MUTATION_CONFLICT" });
          }
          return;
        }
      }
      if (queue.items.length + (queue.pendingBatch?.items.length ?? 0) >= QUEUE_MAX_ITEMS) throw Object.assign(new Error(`排队消息已达上限 ${QUEUE_MAX_ITEMS} 条`), { code: "SESSION_QUEUE_FULL" });
      queue.items.push(item); this.write(store);
    });
  }
  /** Claim one batch before IPC; only proof of rejection lets us restore it. */
  beginBatch(sessionId: string, commandId: string, taskIds?: readonly string[]): QueuedItem[] {
    return this.mutate(() => {
      const store = this.read(), queue = store.queues.find((q) => q.sessionId === sessionId);
      if (!queue?.items.length || queue.pendingBatch) return [];
      // 旧队列沿用原先的第一个任务；已记录归属的输入若遇到解绑，留在原位供用户撤回。
      const taskId = queue.items[0].taskId;
      if (taskId && taskIds && !taskIds.includes(taskId)) throw new Error("排队消息所属任务已不在当前会话");
      const { batch, rest } = sliceQueue(queue.items, taskIds?.[0] ?? sessionId);
      queue.items = rest;
      queue.pendingBatch = { commandId, ownerPid: process.pid, items: batch };
      this.write(store);
      return batch;
    });
  }
  settleBatch(sessionId: string, commandId: string, restore: boolean): void {
    return this.mutate(() => {
      const store = this.read(), queue = store.queues.find((q) => q.sessionId === sessionId);
      if (queue?.pendingBatch?.commandId !== commandId) return;
      if (restore) queue.items = [...queue.pendingBatch.items, ...queue.items];
      delete queue.pendingBatch;
      this.write(store);
    });
  }
  /** 取出「这一轮要发的一段」并从存储里摘掉（发送失败由调用方 unshift 放回队首） */
  take(sessionId: string): QueuedItem[] {
    return this.mutate(() => {
      const store = this.read(), queue = store.queues.find((q) => q.sessionId === sessionId);
      if (!queue?.items.length) return [];
      const { batch, rest } = sliceQueue(queue.items);
      queue.items = rest; this.write(store); return batch;
    });
  }
  /** 发送失败时原样放回队首：顺序是用户说话的顺序，不能因为一次失败被打乱 */
  unshift(sessionId: string, items: QueuedItem[]): void {
    return this.mutate(() => {
      if (!items.length) return;
      const store = this.read(), queue = store.queues.find((q) => q.sessionId === sessionId) ?? (store.queues.push({ sessionId, items: [] }), store.queues.at(-1)!);
      queue.items = [...items, ...queue.items]; this.write(store);
    });
  }
  /** 撤回一条：找不到如实回 false，绝不静默当成撤成功（SELF.md 规则 9） */
  remove(sessionId: string, queueId: string): boolean {
    return this.mutate(() => {
      const store = this.read(), queue = store.queues.find((q) => q.sessionId === sessionId);
      const at = queue?.items.findIndex((i) => i.id === queueId) ?? -1;
      if (!queue || at < 0) return false;
      queue.items.splice(at, 1); this.write(store); return true;
    });
  }
  clear(sessionId: string): void {
    return this.mutate(() => {
      const store = this.read(); const queue = store.queues.find((q) => q.sessionId === sessionId);
      if (!queue?.items.length) return;
      queue.items = []; this.write(store);
    });
  }
}
