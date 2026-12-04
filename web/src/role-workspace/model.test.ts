import { expect, test } from "bun:test";
import type { RoleView, WorkItem } from "../types.ts";
import { ASSISTANT, UNASSIGNED, archiveBlocked, attentionFor, cleanPreviewText, defaultSession, identityConfirmed, mergePages, newWorkItem, ownerOf, rememberedItem, roleAvatarColor, sessionPreview, workspaceRoles, workspaceSessions } from "./model.ts";
import { quickEntries, recentOrder, seedIdsFor } from "./recent-model.ts";
import type { RoleSession } from "./types.ts";
const row = (id: string, roleId?: string, lastAt = 1): RoleSession => ({ id, roleId, roleName: "same name", project: "same directory", title: id, askTitle: "", providerId: "codex", status: "running", uncertain: false, runnerState: { pending: [], turn: "running" }, startedAt: "", lastAt, msgs: 0, last: "", archived: false });
const card = (id: string, roleId?: string): WorkItem => ({ id, kind: "task", title: id, who: { roleId, roleName: "same name" }, column: "running", reason: "", pending: 0, nodes: [], conclusion: "", lastAt: 1, links: { sessionId: id }, seen: false, fresh: false, acts: [] });

test("one role has three independent simultaneous tasks; another same-named role stays separate", () => {
  const list = workspaceSessions("role:r", [row("a", "r"), row("b", "r"), row("c", "r"), row("other", "r2")], [], null);
  expect(list.map(({ item }) => item.id)).toEqual(["a", "b", "c"]);
  expect(list.every(({ item }) => item.column === "running")).toBe(true);
  expect(new Set(list.map(({ item }) => item.links?.sessionId)).size).toBe(3);
});
test("task IDs dedupe page overlap; live card wins status while an unindexed selected task remains visible", () => {
  expect(mergePages([row("a", "r")], [row("a", "r", 3), row("b", "r")]).map((r) => r.id)).toEqual(["a", "b"]);
  const a = { ...card("a", "r"), column: "needs-you" as const, pending: 1 };
  const sessions = workspaceSessions("role:r", [row("a", "r"), row("b", "r")], [a], card("new", "r"));
  expect(sessions).toHaveLength(3);
  expect(sessions.find(({ item }) => item.id === "a")?.item.pending).toBe(1);
  expect(defaultSession(sessions)).toBe("a");
});
test("deep links, per-role remembered task, Butler and optional main session are distinct", () => {
  expect(ownerOf("deep", card("deep", "r"))).toBe("role:r");
  expect(ownerOf("deep", null)).toBeNull();
  expect(ownerOf("deep", card("deep"))).toBe(UNASSIGNED);
  expect(ownerOf("assistant", null)).toBe(ASSISTANT);
  expect(ownerOf("assistant-today", null)).toBe(ASSISTANT);
  expect(ownerOf("role:+new", null)).toBeNull();
  expect(ownerOf("role:new", null)).toBeNull();
  expect(ownerOf("new:role:r", null)).toBe("role:r");
  expect(ownerOf("role-chat:r", null)).toBe("role:r");
  expect(ownerOf("role-main-task", card("role-main-task", "r"))).toBe("role:r");
  expect(newWorkItem("role:r")).toBe("new:role:r");
  const sessions = workspaceSessions("role:r", [row("a", "r"), row("b", "r"), row("c", "r")], [], null);
  expect(rememberedItem("role:r", { "role:r": "c", "role:r2": "a" }, sessions)).toBe("c");
  expect(rememberedItem("role:r", { "role:r": "gone" }, sessions)).toBe("a");
});
test("archived metadata and deleted historical roles retain exact identities; unassigned is never guessed by name", () => {
  const metadata: RoleView[] = [{ id: "r", name: "same name", status: "archived" }];
  const roles = workspaceRoles(metadata, [{ roleId: "old", roleName: "same name", total: 123, running: 2, pending: 1, lastAt: 9, last: "older" }, { roleId: "", roleName: "", total: 4, running: 0, pending: 0, lastAt: 1, last: "" }], "大管家");
  expect(roles.map((r) => r.key)).toEqual([ASSISTANT, "role:old", "role:r", UNASSIGNED]);
  expect(roles.find((r) => r.key === "role:old")?.historical).toBe(true);
  expect(workspaceSessions(UNASSIGNED, [row("unassigned"), row("assigned", "r")], [], null).map(({ item }) => item.id)).toEqual(["unassigned"]);
});


test("role avatar badge uses only authoritative human intervention, never unread or legacy pending counts", () => {
  const summary = { roleId: "r", roleName: "Role", total: 200, running: 10, pending: 7, lastAt: 1, last: "done" };
  expect(attentionFor({ key: "role:r", name: "Role", summary })).toBeNull();
  const attention = { count: 2, taskId: "outside-page-150", requestedAt: "2026-11-14T08:00:00Z" };
  expect(attentionFor({ key: "role:r", name: "Role", summary: { ...summary, attention } })).toEqual(attention);
  expect(attentionFor({ key: "role:r", name: "Role", summary: { ...summary, attention: { ...attention, count: 0 } } })).toBeNull();
});

test("quick switch follows visits (MRU), never lastAt churn, and skips role-main / the main session", () => {
  const rows = [row("a", "r", 10), row("b", "r", 30), row("c", "r", 20), { ...row("main", "r", 99), kind: "role-main" as const }, row("x", "r", 40)];
  // 第一次没有访问记录：按 lastAt 给候选（主会话不占位）
  expect(recentOrder([], rows, "main")).toEqual(["x", "b", "c", "a"]);
  // 有访问记录就只按人打开过的顺序；后台把 lastAt 全改大也不重排
  expect(recentOrder(["c", "a"], rows, "main")).toEqual(["c", "a"]);
  expect(recentOrder(["c", "a"], rows.map((r) => ({ ...r, lastAt: 999 })), "main")).toEqual(["c", "a"]);
  // 已归档（不在未归档候选里）不进最近；主会话永远不占位；最多 5 个
  expect(recentOrder(["gone", "b"], rows, "main")).toEqual(["b"]);
  expect(recentOrder(["a", "b", "c", "x", "main", "gone"], rows, "main")).toEqual(["a", "b", "c", "x"]);
  expect(recentOrder([], Array.from({ length: 8 }, (_, i) => row(`t${i}`, "r", i)), "")).toHaveLength(5);
});

test("first seed drops the main session before taking the five most recent matters", () => {
  const rows = [
    { ...row("main", "r", 99), kind: "role-main" as const },   // 主会话最新
    ...Array.from({ length: 6 }, (_, i) => row(`t${i}`, "r", i)),
  ];
  expect(seedIdsFor([], rows, "main")).toEqual(["t5", "t4", "t3", "t2", "t1"]);
  expect(seedIdsFor([], rows, "main")).toHaveLength(5);
  expect(seedIdsFor([], rows, "main")).not.toContain("main");
  // 已访问过的排前面，但主会话不占配额
  expect(seedIdsFor(["main", "t0"], rows, "main")).toEqual(["t0", "t5", "t4", "t3", "t2"]);
});

test("quick entries use the live board status/title and mark the current matter", () => {
  const rows = [row("a", "r", 10), row("b", "r", 20)];
  const board = [{ ...card("b", "r"), column: "needs-you" as const, pending: 1, title: "看板上的标题" }];
  const entries = quickEntries(rows, board, card("a", "r"), "", ["a", "b"]);
  expect(entries.map((e) => e.item.id)).toEqual(["a", "b"]);
  expect(entries[0]!.current).toBe(true);
  expect(entries[1]!.item.title).toBe("看板上的标题");
  expect(entries[1]!.item.pending).toBe(1);
});

test("archiving is blocked by real running work or a pending request, never by the persisted task status", () => {
  const done = { ...card("a", "r"), column: "done" as const };
  const idle: RoleSession = { ...row("a", "r"), status: "running", runnerState: { pending: [], turn: "" } };   // 持久化 status=running，但这一轮没在跑：可以归档
  expect(archiveBlocked(idle, done)).toBe("");
  expect(archiveBlocked({ ...idle, runnerState: { pending: [], turn: "running" } }, done)).toBe("running");
  expect(archiveBlocked(idle, { ...done, column: "running" })).toBe("running");
  expect(archiveBlocked(idle, done, true)).toBe("pending");
  expect(archiveBlocked({ ...idle, runnerState: { pending: [{ toolName: "Bash" }], turn: "idle" } }, done)).toBe("pending");
  expect(archiveBlocked({ ...idle, kind: "role-main" }, done)).toBe("main");
  // 身份没确认（角色 / 主会话信息还没到）时不给归档
  expect(archiveBlocked(idle, done, false, false)).toBe("identity");
});

test("identity is confirmed by a loaded role plus either a known main session or a loaded unarchived list", () => {
  expect(identityConfirmed({ roleKnown: true, mainKnown: false, listKnown: true })).toBe(true);    // 合法角色没有主会话
  expect(identityConfirmed({ roleKnown: true, mainKnown: true, listKnown: false })).toBe(true);
  expect(identityConfirmed({ roleKnown: true, mainKnown: false, listKnown: false })).toBe(false);  // 冷启动：都还没到
  expect(identityConfirmed({ roleKnown: false, mainKnown: true, listKnown: true })).toBe(false);   // 角色身份本身没到
  expect(identityConfirmed({ roleKnown: false, mainKnown: false, listKnown: false, unassigned: true })).toBe(true);
});

test("cleanPreviewText strips leaked markdown syntax and truncated links; sessionPreview drops empty dashes and duplicates", () => {
  expect(cleanPreviewText("### 一句话结论 **还没按这个口径做** (`foo`)")).toBe("一句话结论 还没按这个口径做 (foo)");
  expect(cleanPreviewText("v2 候选版已在 [daily-sync-v2](/workspace/a.md) 与 [draft](/workspace/x...")).toBe("v2 候选版已在 daily-sync-v2 与 draft");
  expect(cleanPreviewText("已完成 **2026-12-04** (北京时间 `...")).toBe("已完成 2026-12-04 (北京时间 ...");
  expect(sessionPreview("—", "已完成本轮 **scheduled** 研究")).toEqual({ status: "", summary: "已完成本轮 scheduled 研究" });
  expect(sessionPreview("已完成 2026-12-04...", "已完成 2026-12-04 (北京时间 09:00)")).toEqual({ status: "", summary: "已完成 2026-12-04 (北京时间 09:00)" });
  expect(sessionPreview("失败：退出码 1", "")).toEqual({ status: "失败：退出码 1", summary: "" });
});

test("roleAvatarColor prefers valid hex role.color and falls back safely", () => {
  expect(roleAvatarColor({ name: "AI", role: { id: "ai", name: "AI", color: "#4fb391" } })).toBe("#4fb391");
  expect(roleAvatarColor({ name: "AI", role: { id: "ai", name: "AI", color: "javascript:bad" } })).toMatch(/^#[0-9a-fA-F]{6}$/);
});
