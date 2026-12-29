import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { archivedSessions, archiveSession, isArchived } from "./archived-sessions.ts";
import {
  extractThreadTaskLinks,
  reconcileArchivedThreads,
  restoreTaskAndLinkedThreads,
  syncArchiveSessions,
  syncArchiveThread,
} from "./archive-sync.ts";
import { assistantState, readArchivedThreads, setThreadArchived } from "./assistant.ts";
import { listPinned, pinSession } from "./pinned-sessions.ts";
import { getRoom, saveRoom } from "./rooms/store.ts";
import { cfg } from "./util.ts";

const roots: string[] = [];
const prevRoomsLab = cfg.labs?.rooms;

function freshRoot(prefix = "ownward-archive-sync-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  mkdirSync(join(dir, "assistant"), { recursive: true });
  mkdirSync(join(dir, "tasks"), { recursive: true });
  return dir;
}

function writeJson(root: string, rel: string, value: unknown) {
  writeFileSync(join(root, rel), JSON.stringify(value, null, 2));
}

function writeThread(root: string, msgs: Record<string, unknown>[]) {
  writeFileSync(join(root, "assistant", "thread.jsonl"), msgs.map((m) => JSON.stringify(m)).join("\n") + "\n");
}

afterEach(() => {
  if (cfg.labs) cfg.labs.rooms = prevRoomsLab;
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe("archive-sync：主对话事卡与侧边栏会话双向归档同步", () => {
  test("单任务事卡：主卡片归档/恢复同步联动侧边栏任务与置顶", async () => {
    const root = freshRoot();
    writeJson(root, "tasks.json", [
      { id: "t1", project: "internal", cwd: root, task: "实现拖拽", mode: "agy-bg", engine: true, startedAt: "2026-12-10T08:00:00.000Z", endedAt: "2026-12-10T08:30:00.000Z", status: "exited", exitCode: 0 },
    ]);
    writeThread(root, [
      { id: "u1", role: "user", text: "帮我实现可拖拽布局", ts: "2026-12-10T08:00:00.000Z" },
      { id: "a1", role: "assistant", replyTo: "u1", text: "已交给 Owner", ts: "2026-12-10T08:00:05.000Z", dispatch: { taskId: "t1", mode: "new" } },
      { id: "r1", role: "assistant", replyTo: "u1", reportFor: "a1", text: "已完成并上线", ts: "2026-12-10T08:30:00.000Z", report: { taskId: "t1", outcome: "done" } },
    ]);
    pinSession({ kind: "task", ref: "t1", project: "internal", title: "实现拖拽" }, root);

    const arch = await syncArchiveThread("u1", true, { root });
    expect(arch).toMatchObject({ ok: true, status: 200, threadId: "u1", archived: true, syncedTaskIds: ["t1"] });
    expect(readArchivedThreads(root).u1).toBeTruthy();
    expect(isArchived("t1", Date.parse("2026-12-10T08:30:00.000Z"), root)).toBeTrue();
    expect(listPinned(root)).toEqual([]);

    const rest = await syncArchiveThread("u1", false, { root });
    expect(rest).toMatchObject({ ok: true, status: 200, threadId: "u1", archived: false, syncedTaskIds: ["t1"] });
    expect(readArchivedThreads(root).u1).toBeUndefined();
    expect(isArchived("t1", Date.parse("2026-12-10T08:30:00.000Z"), root)).toBeFalse();
  });

  test("单任务事卡：侧边栏归档/恢复同步联动主对话事卡", async () => {
    const root = freshRoot();
    writeJson(root, "tasks.json", [
      { id: "t1", project: "internal", cwd: root, task: "核查接口", mode: "agy-bg", engine: true, startedAt: "2026-12-10T08:00:00.000Z", endedAt: "2026-12-10T08:10:00.000Z", status: "exited", exitCode: 0 },
    ]);
    writeThread(root, [
      { id: "u1", role: "user", text: "核查接口", ts: "2026-12-10T08:00:00.000Z" },
      { id: "a1", role: "assistant", replyTo: "u1", text: "已派发", ts: "2026-12-10T08:00:05.000Z", dispatch: { taskId: "t1", mode: "new" } },
      { id: "r1", role: "assistant", replyTo: "u1", reportFor: "a1", text: "核查完成", ts: "2026-12-10T08:10:00.000Z", report: { taskId: "t1", outcome: "done" } },
    ]);

    const arch = await syncArchiveSessions(["t1"], false, root);
    expect(arch).toMatchObject({ ok: true, ids: ["t1"], syncedThreadIds: ["u1"] });
    expect(readArchivedThreads(root).u1).toBeTruthy();
    expect(isArchived("t1", Date.parse("2026-12-10T08:10:00.000Z"), root)).toBeTrue();

    const limited = await syncArchiveSessions(["t1"], true, root, { threadIds: [] });
    expect(limited.syncedThreadIds).toEqual([]);
    expect(readArchivedThreads(root).u1).toBeTruthy();
    const again = await syncArchiveSessions(["t1"], false, root, { skipActive: true });
    expect(again.syncedThreadIds).toEqual([]);
    await syncArchiveSessions(again.ids, true, root, { threadIds: again.syncedThreadIds });
    expect(readArchivedThreads(root).u1).toBeTruthy();
    const rest = await syncArchiveSessions(["t1"], true, root, { threadIds: arch.syncedThreadIds });
    expect(rest).toMatchObject({ ok: true, ids: ["t1"], syncedThreadIds: ["u1"] });
    expect(readArchivedThreads(root).u1).toBeUndefined();
    expect(isArchived("t1", Date.parse("2026-12-10T08:10:00.000Z"), root)).toBeFalse();
  });

  test("经选角色卡（ask + resolves）派发的单任务事卡：历史 ask 已 resolves 时侧栏归档能正确联动主卡", async () => {
    const root = freshRoot();
    writeJson(root, "tasks.json", [
      { id: "t-ask", project: "workspace", cwd: root, task: "选角色后派发", mode: "claude-bg", engine: true, startedAt: "2026-11-05T07:22:03.000Z", endedAt: "2026-11-05T07:24:55.000Z", status: "exited", exitCode: 0 },
    ]);
    writeThread(root, [
      { id: "u-ask", role: "user", text: "派给谁", ts: "2026-11-04T08:49:50.000Z" },
      { id: "a-ask", role: "assistant", replyTo: "u-ask", text: "选一个", ts: "2026-11-04T08:49:55.000Z", ask: { instruction: "选角色后派发", options: [{ roleId: "dev", name: "研发" }] } },
      { id: "a-res", role: "assistant", replyTo: "u-ask", resolves: "a-ask", text: "交给研发了", ts: "2026-11-05T07:22:03.000Z", dispatch: { taskId: "t-ask", mode: "new" } },
      { id: "r-ask", role: "assistant", replyTo: "u-ask", reportFor: "a-res", text: "完成", ts: "2026-11-05T07:24:55.000Z", report: { taskId: "t-ask", outcome: "done" } },
    ]);
    const arch = await syncArchiveSessions(["t-ask"], false, root);
    expect(arch).toMatchObject({ ok: true, ids: ["t-ask"], syncedThreadIds: ["u-ask"] });
    expect(readArchivedThreads(root)["u-ask"]).toBeTruthy();
  });

  test("多任务主卡片边界：单条侧栏归档不误归档主卡；全部归档才同步主卡；恢复单条只恢复主卡与该条；主卡撤销精确回滚", async () => {
    const root = freshRoot();
    writeJson(root, "tasks.json", [
      { id: "t1", project: "internal", cwd: root, task: "阶段一", mode: "agy-bg", engine: true, startedAt: "2026-12-09T08:00:00.000Z", endedAt: "2026-12-09T09:00:00.000Z", status: "exited", exitCode: 0 },
      { id: "t2", project: "internal", cwd: root, task: "阶段二", mode: "agy-bg", engine: true, startedAt: "2026-12-09T10:00:00.000Z", endedAt: "2026-12-09T11:00:00.000Z", status: "exited", exitCode: 0 },
    ]);
    writeThread(root, [
      { id: "u-multi", role: "user", text: "重构侧栏并补协作室归档", ts: "2026-12-09T08:00:00.000Z" },
      { id: "a1", role: "assistant", replyTo: "u-multi", text: "派阶段一", ts: "2026-12-09T08:00:05.000Z", dispatch: { taskId: "t1", mode: "new" } },
      { id: "r1", role: "assistant", replyTo: "u-multi", reportFor: "a1", text: "阶段一完成", ts: "2026-12-09T09:00:00.000Z", report: { taskId: "t1", outcome: "done" } },
      { id: "u-turn2", role: "user", threadId: "u-multi", text: "继续阶段二", ts: "2026-12-09T10:00:00.000Z" },
      { id: "a2", role: "assistant", replyTo: "u-turn2", threadId: "u-multi", text: "派阶段二", ts: "2026-12-09T10:00:05.000Z", dispatch: { taskId: "t2", mode: "new" } },
      { id: "r2", role: "assistant", replyTo: "u-turn2", threadId: "u-multi", reportFor: "a2", text: "阶段二完成", ts: "2026-12-09T11:00:00.000Z", report: { taskId: "t2", outcome: "done" } },
    ]);

    const links = extractThreadTaskLinks(assistantState(200, root).messages);
    expect(links.tasksByThread.get("u-multi")).toEqual(["t1", "t2"]);

    // 1) 仅归档 t1：t2 仍活跃，主卡片 u-multi 不应被归档
    const arch1 = await syncArchiveSessions(["t1"], false, root);
    expect(arch1.syncedThreadIds).toEqual([]);
    expect(readArchivedThreads(root)["u-multi"]).toBeUndefined();
    expect(assistantState(200, root).archivedThreads?.["u-multi"]).toBeUndefined();

    // 2) 再归档 t2：全部关联任务均已归档，主卡片同步归档
    const arch2 = await syncArchiveSessions(["t2"], false, root);
    expect(arch2.syncedThreadIds).toEqual(["u-multi"]);
    expect(readArchivedThreads(root)["u-multi"]).toBeTruthy();

    // 3) 在侧边栏仅恢复 t2：主卡片 u-multi 同步恢复，t1 保持已归档
    const rest2 = await syncArchiveSessions(["t2"], true, root);
    expect(rest2.syncedThreadIds).toEqual(["u-multi"]);
    expect(readArchivedThreads(root)["u-multi"]).toBeUndefined();
    expect(isArchived("t1", Date.parse("2026-12-09T09:00:00.000Z"), root)).toBeTrue();
    expect(isArchived("t2", Date.parse("2026-12-09T11:00:00.000Z"), root)).toBeFalse();

    // 4) 从主卡片归档：t1 原已归档且时间戳保留，syncedTaskIds 仅记新归档的 t2
    const t1OldArchAt = archivedSessions(root).t1;
    const archCard = await syncArchiveThread("u-multi", true, { root });
    expect(archCard).toMatchObject({ ok: true, syncedTaskIds: ["t2"] });
    expect(archivedSessions(root).t1).toBe(t1OldArchAt);

    // 5) 撤销主卡片归档（携带 taskIds: ["t2"]）：仅恢复 u-multi 与 t2，不误恢复早就归档的 t1
    const undo = await syncArchiveThread("u-multi", false, { root, taskIds: archCard.syncedTaskIds, roomIds: archCard.syncedRoomIds });
    expect(undo).toMatchObject({ ok: true, syncedTaskIds: ["t2"] });
    expect(readArchivedThreads(root)["u-multi"]).toBeUndefined();
    expect(isArchived("t1", Date.parse("2026-12-09T09:00:00.000Z"), root)).toBeTrue();
    expect(isArchived("t2", Date.parse("2026-12-09T11:00:00.000Z"), root)).toBeFalse();

    // 6) 再次归档主卡后，显式点击「恢复到工作中」（不传 taskIds）：连同 t1 与 t2 一起恢复
    await syncArchiveThread("u-multi", true, { root });
    const fullRestore = await syncArchiveThread("u-multi", false, { root });
    expect(fullRestore.syncedTaskIds.sort()).toEqual(["t1", "t2"]);
    expect(isArchived("t1", Date.parse("2026-12-09T09:00:00.000Z"), root)).toBeFalse();
    expect(isArchived("t2", Date.parse("2026-12-09T11:00:00.000Z"), root)).toBeFalse();
  });

  test("多选复核活跃与历史归档，部分成功时只撤销本次归档的任务和关联子集", async () => {
    const root = freshRoot();
    const base = { project: "internal", cwd: root, task: "测试", mode: "agy-bg", engine: true, startedAt: "2026-12-10T08:00:00.000Z" };
    writeJson(root, "tasks.json", [
      ...["done", "prior", "child"].map((id) => ({ ...base, id, status: "exited", exitCode: 0 })),
      { ...base, id: "still-running", status: "running" },
      { ...base, id: "role-chat", kind: "role-main", status: "exited" },
    ]);
    writeThread(root, [
      { id: "other", role: "user", text: "已归档的对话", ts: "2026-12-10T07:00:00.000Z" },
      { id: "parent", role: "user", text: "两件事", ts: "2026-12-10T08:00:00.000Z" },
      ...["prior", "child"].map((taskId) => ({
        id: "dispatch-" + taskId, role: "assistant", replyTo: "parent", text: "已交接", ts: "2026-12-10T08:01:00.000Z",
        dispatch: { taskId, mode: "new" },
      })),
    ]);
    archiveSession("prior", Date.now(), root);
    setThreadArchived("other", true, root);
    const result = await syncArchiveSessions(["prior", "done", "still-running", "as:parent", "as:other", "role-chat"], false, root, { skipActive: true });
    expect(result.ids).toEqual(["done", "as:parent"]);
    expect(result.syncedTaskIds).toEqual(["child"]);
    expect(archivedSessions(root)["still-running"]).toBeUndefined();
    expect(await syncArchiveSessions(["still-running"], false, root, { skipActive: true })).toMatchObject({
      ok: false, status: 409, ids: [],
    });
    await syncArchiveSessions(result.ids, true, root, { taskIds: result.syncedTaskIds, roomIds: result.syncedRoomIds });
    expect(Object.keys(archivedSessions(root))).toEqual(["prior"]);
    expect(Object.keys(readArchivedThreads(root))).toEqual(["other"]);
  });

  test("活跃任务拦截主卡归档（409），但已中断/失败（含 legacy 残留 running）的会话允许正常归档并双侧同步", async () => {
    const root = freshRoot();
    writeJson(root, "tasks.json", [
      { id: "t-running", project: "internal", cwd: root, task: "还在跑", mode: "agy-bg", engine: true, startedAt: "2026-12-10T09:00:00.000Z", status: "running" },
      { id: "t-legacy-130", project: "cockpit", cwd: root, task: "重构支持多用户自定义", mode: "claude-bg", engine: true, startedAt: "2026-08-03T10:06:59.368Z", endedAt: "2026-08-04T03:01:23.537Z", status: "exited", exitCode: 130 },
    ]);
    writeJson(root, "tasks/t-legacy-130.session.json", {
      turn: "running",
      messages: [{ role: "user", text: "重构" }, { role: "assistant", text: "继续迁移" }],
      lastActivityAt: Date.parse("2026-08-04T03:01:12.258Z"),
    });
    writeThread(root, [
      { id: "u-run", role: "user", text: "跑个长任务", ts: "2026-12-10T09:00:00.000Z" },
      { id: "a-run", role: "assistant", replyTo: "u-run", text: "已派发", ts: "2026-12-10T09:00:05.000Z", dispatch: { taskId: "t-running", mode: "new" } },
      { id: "u-130", role: "user", text: "重构支持多用户自定义", ts: "2026-08-03T10:06:59.000Z" },
      { id: "a-130", role: "assistant", replyTo: "u-130", text: "已派发", ts: "2026-08-03T10:07:00.000Z", dispatch: { taskId: "t-legacy-130", mode: "new" } },
      { id: "r-130", role: "assistant", replyTo: "u-130", reportFor: "a-130", text: "被中断", ts: "2026-08-04T03:01:24.000Z", report: { taskId: "t-legacy-130", outcome: "interrupted" } },
    ]);

    const blocked = await syncArchiveThread("u-run", true, { root });
    expect(blocked).toMatchObject({ ok: false, status: 409, errorCode: "LINKED_SESSION_ACTIVE" });
    expect(readArchivedThreads(root)["u-run"]).toBeUndefined();
    expect(archivedSessions(root)["t-running"]).toBeUndefined();

    const ok130 = await syncArchiveThread("u-130", true, { root });
    expect(ok130).toMatchObject({ ok: true, status: 200, syncedTaskIds: ["t-legacy-130"] });
    expect(readArchivedThreads(root)["u-130"]).toBeTruthy();
    expect(isArchived("t-legacy-130", Date.parse("2026-08-04T03:01:23.537Z"), root)).toBeTrue();
  });

  test("读侧对账收敛历史单侧归档差异、保护归档后新主对话追问、并在直接续聊时同步复活主卡", async () => {
    const root = freshRoot();
    writeJson(root, "tasks.json", [
      { id: "t-hist", project: "internal", cwd: root, task: "历史单侧归档", mode: "agy-bg", engine: true, startedAt: "2026-12-10T08:00:00.000Z", endedAt: "2026-12-10T08:30:00.000Z", status: "exited", exitCode: 0 },
      { id: "t-newer", project: "internal", cwd: root, task: "旧任务已归档但主卡有新话", mode: "agy-bg", engine: true, startedAt: "2026-12-10T08:00:00.000Z", endedAt: "2026-12-10T08:30:00.000Z", status: "exited", exitCode: 0 },
      { id: "t-resurrect", project: "internal", cwd: root, task: "直接续聊复活", mode: "agy-bg", engine: true, startedAt: "2026-12-10T08:00:00.000Z", endedAt: "2026-12-10T10:00:00.000Z", status: "exited", exitCode: 0 },
    ]);
    writeThread(root, [
      { id: "u-hist", role: "user", text: "历史单侧归档", ts: "2026-12-10T08:00:00.000Z" },
      { id: "a-hist", role: "assistant", replyTo: "u-hist", text: "已派发", ts: "2026-12-10T08:00:05.000Z", dispatch: { taskId: "t-hist", mode: "new" } },
      { id: "r-hist", role: "assistant", replyTo: "u-hist", reportFor: "a-hist", text: "完成", ts: "2026-12-10T08:30:00.000Z", report: { taskId: "t-hist", outcome: "done" } },

      { id: "u-newer", role: "user", text: "先查一下", ts: "2026-12-10T08:00:00.000Z" },
      { id: "a-newer", role: "assistant", replyTo: "u-newer", text: "已派发", ts: "2026-12-10T08:00:05.000Z", dispatch: { taskId: "t-newer", mode: "new" } },
      { id: "u-newer-2", role: "user", threadId: "u-newer", text: "任务归档后我又在主卡问了一句", ts: "2026-12-10T11:00:00.000Z" },
      { id: "a-newer-2", role: "assistant", replyTo: "u-newer-2", threadId: "u-newer", text: "直接回复你", ts: "2026-12-10T11:01:00.000Z" },

      { id: "u-res", role: "user", text: "直接续聊复活", ts: "2026-12-10T08:00:00.000Z" },
      { id: "a-res", role: "assistant", replyTo: "u-res", text: "已派发", ts: "2026-12-10T08:00:05.000Z", dispatch: { taskId: "t-resurrect", mode: "new" } },
      { id: "r-res", role: "assistant", replyTo: "u-res", reportFor: "a-res", text: "第一轮完成", ts: "2026-12-10T08:30:00.000Z", report: { taskId: "t-resurrect", outcome: "done" } },
    ]);

    const tArchAt = Date.parse("2026-12-10T09:00:00.000Z");
    archiveSession("t-hist", tArchAt, root);
    archiveSession("t-newer", tArchAt, root);
    // t-resurrect 在 09:00 归档，但 endedAt 是 10:00（模拟续聊后新活动）
    archiveSession("t-resurrect", tArchAt, root);
    setThreadArchived("u-res", true, root);
    // 强行将 u-res 的 archivedAt 写成 09:00 以模拟在 10:00 续聊前归档
    writeJson(root, "assistant/archived.json", { "u-res": "2026-12-10T09:00:00.000Z" });

    const reconciled = reconcileArchivedThreads({
      messages: assistantState(200, root).messages,
      rawArchived: readArchivedThreads(root),
      root,
    });
    expect(reconciled["u-hist"]).toBe("2026-12-10T09:00:00.000Z"); // 历史单侧归档自动收敛
    expect(reconciled["u-newer"]).toBeUndefined();                 // 归档后主卡有新消息，保持活跃
    expect(reconciled["u-res"]).toBeUndefined();                   // 关联任务有更新活动，自动复活

    // 显式调用 restoreTaskAndLinkedThreads（模拟 /api/dev/send）：连带清掉磁盘上的主卡归档记录
    const restored = await restoreTaskAndLinkedThreads("t-resurrect", root);
    expect(restored).toEqual({ restoredTask: true, syncedThreadIds: ["u-res"] });
    expect(readArchivedThreads(root)["u-res"]).toBeUndefined();
    expect(archivedSessions(root)["t-resurrect"]).toBeUndefined();

    // 若外层已先同步 restoreSession(taskId)，传入 alreadyRestoredTask: true 仍会连带恢复已归档主卡
    writeJson(root, "assistant/archived.json", { "u-res": "2026-12-10T09:00:00.000Z" });
    const restoredAsync = await restoreTaskAndLinkedThreads("t-resurrect", root, { alreadyRestoredTask: true });
    expect(restoredAsync).toEqual({ restoredTask: true, syncedThreadIds: ["u-res"] });
    expect(readArchivedThreads(root)["u-res"]).toBeUndefined();
  });

  test("升级为协作室的主卡片：协作室与主卡片归档/恢复双向同步，运行中协作室拒绝归档主卡", async () => {
    const root = freshRoot();
    if (!cfg.labs) (cfg as any).labs = {};
    cfg.labs!.rooms = true;
    writeJson(root, "tasks.json", [
      { id: "t-room-src", project: "internal", cwd: root, task: "联调任务", mode: "agy-bg", engine: true, startedAt: "2026-12-10T08:00:00.000Z", endedAt: "2026-12-10T08:20:00.000Z", status: "exited", exitCode: 0 },
    ]);
    writeThread(root, [
      { id: "u-room", role: "user", text: "做个双端联调", ts: "2026-12-10T08:00:00.000Z" },
      { id: "a-room", role: "assistant", replyTo: "u-room", text: "已派发", ts: "2026-12-10T08:00:05.000Z", dispatch: { taskId: "t-room-src", mode: "new" } },
      { id: "r-room", role: "assistant", replyTo: "u-room", reportFor: "a-room", text: "已完成", ts: "2026-12-10T08:20:00.000Z", report: { taskId: "t-room-src", outcome: "done" } },
    ]);
    saveRoom({
      id: "rm-20261210-sync01",
      title: "双端联调协作室",
      goal: "联调",
      scope: "private",
      project: "internal",
      repoDir: root,
      stage: "dev",
      status: "running",
      deliveryPolicy: "gated",
      autoShipAfterQa: false,
      sourceTaskId: "t-room-src",
      participants: [{ seat: "dev", roleId: "owner-internal", roleName: "Owner", mode: "rw", taskId: "t-room-src", status: "running" }],
      activeSeat: "dev",
      budget: { autoHops: 0, maxAutoHops: 6, rejectLoops: 0, maxRejectLoops: 2 },
      channels: [{ kind: "ownward-web" }],
      createdAt: "2026-12-10T08:05:00.000Z",
      updatedAt: "2026-12-10T08:15:00.000Z",
      createdBy: "human",
    }, root);

    // 协作室在跑时，拒绝归档主卡片
    const blocked = await syncArchiveThread("u-room", true, { root });
    expect(blocked).toMatchObject({ ok: false, status: 409, errorCode: "LINKED_SESSION_ACTIVE" });

    // 协作室收口为 waiting_human 后：侧栏归档协作室同步归档主卡片，恢复协作室同步恢复主卡片
    saveRoom({ ...getRoom("rm-20261210-sync01", root)!, status: "waiting_human", activeSeat: null }, root);
    const archRoom = await syncArchiveSessions(["room:rm-20261210-sync01"], false, root);
    expect(archRoom).toMatchObject({ ok: true, ids: ["room:rm-20261210-sync01"], syncedThreadIds: ["u-room"] });
    expect(getRoom("rm-20261210-sync01", root)?.archived).toBeTrue();
    expect(readArchivedThreads(root)["u-room"]).toBeTruthy();

    const restRoom = await syncArchiveSessions(["room:rm-20261210-sync01"], true, root);
    expect(restRoom).toMatchObject({ ok: true, ids: ["room:rm-20261210-sync01"], syncedThreadIds: ["u-room"] });
    expect(getRoom("rm-20261210-sync01", root)?.archived).toBeUndefined();
    expect(readArchivedThreads(root)["u-room"]).toBeUndefined();

    // 从主卡片归档：同步归档协作室与源任务
    const archCard = await syncArchiveThread("u-room", true, { root });
    expect(archCard).toMatchObject({ ok: true, syncedTaskIds: ["t-room-src"], syncedRoomIds: ["rm-20261210-sync01"] });
    expect(getRoom("rm-20261210-sync01", root)?.archived).toBeTrue();

    // 从主卡片恢复：同步恢复协作室与源任务
    const restCard = await syncArchiveThread("u-room", false, { root });
    expect(restCard).toMatchObject({ ok: true, syncedTaskIds: ["t-room-src"], syncedRoomIds: ["rm-20261210-sync01"] });
    expect(getRoom("rm-20261210-sync01", root)?.archived).toBeUndefined();
  });
});
