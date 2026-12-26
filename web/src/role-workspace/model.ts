import type { RoleView, WorkItem } from "../types.ts";
import { recentAsItem, roleColor } from "../work/list-model.ts";
import type { RoleSession, RoleSummary, WorkspaceRole, WorkspaceSession } from "./types.ts";

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;

/** 角色头像主色：优先用 role.json 自配合法色值，缺省按名字哈希稳定配色 */
export function roleAvatarColor(role: Pick<WorkspaceRole, "name" | "role">): string {
  const c = role.role?.color;
  return typeof c === "string" && HEX_COLOR.test(c) ? c : roleColor(role.name, role.role?.primaryProject);
}

/** 列表摘要纯文本清洗：去掉 Markdown 标题/粗体/反引号/链接源码及截断残留，防止 ### / ** / ` 外泄到目录与时间线 */
export function cleanPreviewText(raw: string | undefined): string {
  if (!raw) return "";
  return raw
    .replace(/```[a-zA-Z0-9_-]*/g, " ")
    .replace(/!\[([^\]]*)\]\([^)]*\)?/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)?/g, "$1")
    .replace(/(^|\s)#{1,6}\s+/g, "$1")
    .replace(/(^|\s)>\s+/g, "$1")
    .replace(/\*\*|__|~~|`/g, "")
    .replace(/(^|\s)[-*]\s+(?=\S)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

/** 会话副标题规范化：清洗 Markdown、滤掉空占位「—」、消除状态前缀与结论正文复读 */
export function sessionPreview(statusText: string, rawSummary: string | undefined): { status: string; summary: string } {
  const cleanStatus = cleanPreviewText(statusText);
  const status = cleanStatus === "—" || cleanStatus === "-" ? "" : cleanStatus;
  const summary = cleanPreviewText(rawSummary);
  if (!status || !summary) return { status, summary };
  const core = status.replace(/[…\.]+$/u, "").trim();
  if (core.length >= 4 && summary.startsWith(core)) return { status: "", summary };
  const sumCore = summary.replace(/[…\.]+$/u, "").trim();
  if (sumCore.length >= 4 && status.startsWith(sumCore)) return { status, summary: "" };
  return { status, summary };
}

export const ASSISTANT = "builtin:assistant";
export const UNASSIGNED = "builtin:unassigned";
export const roleKey = (id: string) => `role:${id}`;
export const roleId = (key: string) => key.startsWith("role:") ? key.slice(5) : "";
/** Ownership comes only from roleId. Role names and working directories are not identifiers. */
export function ownerOf(itemId: string | null, item: WorkItem | null): string | null {
  if (!itemId) return null;
  if (itemId === "assistant" || itemId === "assistant-today" || itemId === "new:assistant" || itemId.startsWith("new:consult:") || itemId.startsWith("as:")) return ASSISTANT;
  if (itemId.startsWith("new:role:")) return roleKey(itemId.slice(9));
  if (itemId.startsWith("role-chat:")) return roleKey(itemId.slice("role-chat:".length));
  if (itemId.startsWith("role:") && itemId !== "role:new" && itemId !== "role:+new") return roleKey(itemId.slice(5));
  if (!item || item.id !== itemId) return null;
  return item.who?.roleId ? roleKey(item.who.roleId) : UNASSIGNED;
}
export function workspaceRoles(metadata: RoleView[], summaries: RoleSummary[], assistantName: string): WorkspaceRole[] {
  const byId = new Map(summaries.map((s) => [s.roleId, s]));
  const found = new Set(metadata.map((r) => r.id));
  const real: WorkspaceRole[] = metadata.map((r) => ({ key: roleKey(r.id), name: r.name || r.id, role: r, summary: byId.get(r.id) }));
  for (const s of summaries) if (s.roleId && !found.has(s.roleId)) real.push({ key: roleKey(s.roleId), name: s.roleName || s.roleId, summary: s, historical: true });
  real.sort((a, b) => (b.summary?.lastAt || 0) - (a.summary?.lastAt || 0) || a.name.localeCompare(b.name));
  return [{ key: ASSISTANT, name: assistantName }, ...real, { key: UNASSIGNED, name: "未分配角色", summary: byId.get("") }];
}
export function mergePages(before: RoleSession[], after: RoleSession[]): RoleSession[] {
  const rows = new Map(before.map((r) => [r.id, r]));
  for (const r of after) rows.set(r.id, r);
  return [...rows.values()];
}
/** Keep task identity while using the live board projection for status and title. Threads are not separate work sessions.
 *  includeLive=false（已归档那一栏）：不把看板上的在办事项和当前选中项并进来——归档栏只列归档记录。 */
export function workspaceSessions(key: string, rows: RoleSession[], board: WorkItem[], selected: WorkItem | null, query = "", includeLive = true): WorkspaceSession[] {
  if (key === ASSISTANT) return [];
  const items = new Map<string, WorkspaceSession>();
  for (const row of rows) if ((row.roleId ? roleKey(row.roleId) : UNASSIGNED) === key) items.set(row.id, { item: recentAsItem(row), row });
  if (!includeLive) return [...items.values()].sort((a, b) => b.item.lastAt - a.item.lastAt || a.item.id.localeCompare(b.item.id));
  const candidates = selected ? [...board, selected] : board;
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  for (const item of candidates) {
    if (item.kind !== "task" || ownerOf(item.id, item) !== key) continue;
    if (words.length && !words.every((w) => `${item.title} ${item.id} ${item.conclusion}`.toLowerCase().includes(w))) continue;
    items.set(item.id, { ...items.get(item.id), item });
  }
  return [...items.values()].sort((a, b) => b.item.lastAt - a.item.lastAt || a.item.id.localeCompare(b.item.id));
}
export function defaultSession(items: WorkspaceSession[]): string | null {
  return items.find(({ item }) => item.column === "needs-you" && !item.seen)?.item.id || items[0]?.item.id || null;
}
export function rememberedItem(key: string, memory: Record<string, string>, items: WorkspaceSession[]): string | null {
  const id = memory[key];
  if (id && items.some(({ item }) => item.id === id || item.links?.sessionId === id.split("#")[0])) return id;
  return defaultSession(items);
}
export function newWorkItem(key: string): string {
  return key === ASSISTANT ? "new:assistant" : key === UNASSIGNED ? "new:dir" : `new:role:${roleId(key)}`;
}

/** The badge means human intervention, never unread work or a guessed local status. */
export function attentionFor(role: WorkspaceRole): RoleSummary["attention"] | null {
  const attention = role.summary?.attention;
  return attention && Number.isInteger(attention.count) && attention.count > 0 && attention.taskId ? attention : null;
}

/* ---------------- 归档能不能做（快捷切换的排序在 recent-model.ts，跟着按需 chunk 走） ---------------- */

/** 归档能不能做：只看当前真实运行状态与待处理（看板 / runner 投影 / pending Decision），
 *  不看持久化的 task.status——那会把所有空闲会话都当成在跑。主会话（role-main）永远不给归档。
 *  identityReady=false（角色 / 主会话信息还没到）时也不给：不能把 idle 的角色主会话当独立事项归档。 */
export type ArchiveBlock = "" | "main" | "running" | "pending" | "identity";
export function archiveBlocked(
  row: Pick<RoleSession, "kind" | "runnerState"> | undefined,
  entry: Pick<WorkItem, "column" | "pending"> | null,
  hasPendingDecision = false,
  identityReady = true,
): ArchiveBlock {
  if (!identityReady) return "identity";
  if (row?.kind === "role-main") return "main";
  if (hasPendingDecision || (entry?.pending || 0) > 0 || (row?.runnerState?.pending?.length || 0) > 0) return "pending";
  if (entry?.column === "running" || row?.runnerState?.turn === "running") return "running";
  return "";
}

/** 归档前「这件事的身份确认了吗」：角色身份已加载（metadata / 未归档摘要），并且
 *  ① 主会话已确认（有 mainTaskId 或 role-main 行），或 ② 这个角色的未归档列表已经成功拉过一次（确认没有主会话）。
 *  两者都没有才是「信息还没到」——不能因为一个合法角色没有主会话就永远禁止归档。 */
export function identityConfirmed(input: { roleKnown: boolean; mainKnown: boolean; listKnown: boolean; unassigned?: boolean }): boolean {
  if (input.unassigned) return true;
  return input.roleKnown && (input.mainKnown || input.listKnown);
}
