// fix2 工作区：旧 web 有、新前端补上的任务动作（terminal 收尾 / 接管、沙箱开关、追加目录、置顶、退订、隐藏项目、飞行记录、在编辑器打开）。
// 每个动作都把服务端那句话照实说出来：做成了 toast 服务端 msg，没做成摆服务端 msg 与状态码（规则 9：不吞成「成功」，也不静默 no-op）。
// 形状是 src/contract/fix2-work.ts 的手抄子集，test/contract/web-mirror.ts 对拍。
import { signal } from "@preact/signals";
import { getJSON, postResult } from "../api.ts";
import { t } from "../i18n.ts";
import { navigate } from "../router.ts";
import { tasks } from "../state.ts";
import { refreshPending } from "../state/decisions.ts";
import { pinned } from "../state/pinned.ts";
import { refreshSession } from "../state/session.ts";
import { toast } from "../state/toast.ts";
import { refreshWork } from "../state/work.ts";
import type { ApprovalMode, WorkItem } from "../types.ts";

import type { DevThreadsView, PinnedKind, PinnedView, TaskFacts } from "./task-types.ts";
export type { DevThreadsView, PinnedKind, PinnedView, TaskFacts };
export { pinned };
export type Outcome = { ok: boolean; msg: string; status: number };

export function taskFacts(id: string): TaskFacts | null {
  const x = id ? tasks.value.find((r) => r.id === id) : undefined;
  return x && typeof x.mode === "string" ? (x as unknown as TaskFacts) : null;
}

async function say(path: string, body: unknown, okText: string): Promise<Outcome & { raw: Record<string, unknown> }> {
  const r = await postResult<{ msg?: string }>(path, body);
  const msg = t(r.msg || (r.ok ? okText : "没办成"));
  toast(r.ok ? msg : r.status ? `${msg}（${r.status}）` : msg, r.ok ? "info" : "bad");
  return { ok: r.ok, msg, status: r.ok ? 200 : r.status, raw: r as unknown as Record<string, unknown> };
}

/** 结束 terminal 任务并收割（不杀 Terminal 里的进程）。服务端只认 terminal 任务 */
export async function finishTerminal(id: string): Promise<Outcome> {
  const r = await say("/api/task/done", { id }, "已结束并收割");
  void refreshWork();
  return r;
}

/** terminal 任务接管到引擎：成功跳到新会话（Terminal 里还开着会 409，照实说） */
export async function adoptTerminal(id: string): Promise<Outcome> {
  const r = await say("/api/task/adopt-terminal", { id }, "已接管");
  const nid = (r.raw.task as { id?: string } | undefined)?.id;
  if (r.ok && nid) { await refreshWork(); navigate({ item: nid, view: "chat", turn: null }); }
  return r;
}

/** Codex 沙箱开关：full=true 解除沙箱。测试模式没有 Runner 会 409/503，原样摆出 */
export async function setAccess(id: string, full: boolean): Promise<Outcome> {
  const r = await say("/api/dev/set-access", { id, full }, full ? "已解除沙箱" : "已恢复沙箱");
  refreshSession();
  return r;
}

/** 切当前会话的审批档位（all-access / ask / never）：走 POST /api/dev/approval-mode，不跳转离开会话 */
export async function setApprovalMode(id: string, mode: ApprovalMode): Promise<Outcome> {
  const fallback = mode === "all-access" ? "已切到全部放行" : mode === "never" ? "已切到全部问我" : "已切到策略自动";
  const r = await say("/api/dev/approval-mode", { id, mode }, fallback);
  refreshSession();
  void refreshPending();
  void refreshWork();
  return r;
}

export async function addDir(id: string, dir: string): Promise<Outcome> {
  const r = await say("/api/dev/add-dir", { id, dir }, "已加入可写目录");
  refreshSession();
  return r;
}

export async function unsubscribeThread(id: string, key: string): Promise<Outcome> {
  const r = await say("/api/tasks/unsubscribe", { id, key }, "已退订");
  refreshSession();
  return r;
}

export const openFlight = (id: string) => say("/api/flight/open", { id }, "已打开飞行记录");
export const openRepo = (id: string) => say("/api/dev/repo/open", { id }, "已在 VSCode 打开");

/** github:<owner>/<repo>#<n> → PR 地址；别的 key 原样显示 */
export function threadLink(key: string): { label: string; url: string } {
  const m = /^github:([\w.-]+\/[\w.-]+)#(\d+)$/.exec(key);
  return m ? { label: `${m[1]}#${m[2]}`, url: `https://github.com/${m[1]}/pull/${m[2]}` } : { label: key, url: "" };
}

/* ---- 置顶（顶部独立置顶区 + SSE 跨端同步） ---- */
/** cc 的 ref 服务端只认最后一段（canonicalRef），这里同口径比 */
const canon = (kind: string, ref: string) => (kind === "cc" ? ref.split("/").filter(Boolean).pop() || ref : ref);
export const pinKey = (kind: string, ref: string) => `${kind}:${canon(kind, ref)}`;
export function isPinned(kind: PinnedKind, ref: string, list = pinned.value): boolean {
  const k = pinKey(kind, ref);
  return !!ref && list.some((p) => pinKey(p.kind, p.ref) === k);
}

/** 提取一条事项/协作室/旁观会话的置顶引用（PR 与主助手未派发事卡不参与会话置顶） */
export function pinRefOfItem(
  it: Pick<WorkItem, "id" | "kind" | "title" | "who" | "links" | "room">,
): { kind: PinnedKind; ref: string; project?: string; title?: string } | null {
  if (it.id.startsWith("cc:")) {
    const ref = it.id.slice(3);
    return ref ? { kind: "cc", ref, project: it.who?.project, title: it.title } : null;
  }
  if (it.room || it.id.startsWith("room:")) {
    const ref = it.room?.id || it.id.slice(5);
    return ref ? { kind: "room", ref, project: it.who?.project, title: it.title } : null;
  }
  if (it.kind === "pr" || it.kind === "ask") return null;
  const ref = it.links?.sessionId || (it.kind === "task" ? it.id : "");
  return ref ? { kind: "task", ref, project: it.who?.project, title: it.title } : null;
}

export function isItemPinned(
  it: Pick<WorkItem, "id" | "kind" | "title" | "who" | "links" | "room">,
  list = pinned.value,
): boolean {
  const ref = pinRefOfItem(it);
  return ref ? isPinned(ref.kind, ref.ref, list) : false;
}

let auxAt = 0, auxP: Promise<void> | null = null;
/** 置顶 + 隐藏项目两份小列表；5 秒内不重拉，拉不到留着上一份 */
export function loadListAux(force = false): Promise<void> {
  if (auxP) return auxP;
  if (!force && Date.now() - auxAt < 5_000) return Promise.resolve();
  auxP = Promise.all([
    getJSON<{ pinned?: PinnedView[] }>("/api/sessions/pinned").then((r) => { if (Array.isArray(r?.pinned)) pinned.value = r.pinned; }, () => { /* 留着上一份 */ }),
    getJSON<{ dismissed?: Record<string, number> }>("/api/projects/dismissed").then((r) => { if (r?.dismissed && typeof r.dismissed === "object") dismissed.value = r.dismissed; }, () => { /* 同上 */ }),
  ]).then(() => { auxAt = Date.now(); }).finally(() => { auxP = null; });
  return auxP;
}

export async function togglePin(p: { kind: PinnedKind; ref: string; project?: string; title?: string; cwd?: string }): Promise<Outcome> {
  // 空 ref 服务端会回 ok 却什么也不记（pinSession 直接 return）：这里先拦住，不让假成功出现
  if (!p.ref) { toast(t("这一行没有会话号，置顶不了"), "bad"); return { ok: false, msg: "", status: 0 }; }
  const pin = !isPinned(p.kind, p.ref);
  const r = await say("/api/sessions/pin", { ...p, pin }, pin ? "已置顶" : "已取消置顶");
  await loadListAux(true);
  return r;
}

/* ---- 隐藏项目（会话保留，有新活动自动回来） ---- */
export const dismissed = signal<Record<string, number>>({});
export async function dismissProject(project: string, restore = false): Promise<Outcome> {
  if (!project) { toast(t("没有项目名，隐藏不了"), "bad"); return { ok: false, msg: "", status: 0 }; }
  const r = await say("/api/projects/dismiss", { project, ...(restore ? { restore: true } : {}) }, restore ? "已恢复项目" : "已隐藏项目");
  await loadListAux(true);
  return r;
}
