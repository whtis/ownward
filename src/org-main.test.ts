// Ownward 主会话（org-main.ts）：全局只建一条、建失败回滚；工具的 id 只认服务端查表；派发限额与去重；
// 「这一轮是哪句 user」的解法（userMsgIdOf，包 B 的 consult_role 同一规则）；指令信封与未读结论。
// 依赖整份注入（useOrgMainDepsForTest），不碰真实 tasks.json / Runner / vault。
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { WorkTask } from "./dispatch.ts";
import type { AssistantMsg, RoleBrief } from "./assistant.ts";
import { agentToolNamesFor, loadAgentTools } from "./agent-tool-registry.ts";
import { appendLedger, readLedger, type ToolCaller } from "./agent-mcp.ts";
import { dispatchTaskTool, ensureOrgMain, followTaskTool, listRolesTool, listTasksTool, orgDraftDefault, orgMainOutgoing, orgMainToolTimeoutMs, proposeRoleTool, useOrgMainDepsForTest, userMsgIdOf, type OrgMainDeps } from "./org-main.ts";
import { roleProposal } from "./role-proposals.ts";
import { cfg } from "./util.ts";

const roots: string[] = [];
const tmp = () => { const r = mkdtempSync(join(tmpdir(), "ownward-org-main-")); roots.push(r); return r; };
afterAll(() => { useOrgMainDepsForTest(null); for (const r of roots) rmSync(r, { recursive: true, force: true }); });
let restoreDefaults: (() => void) | null = null;
afterEach(() => { useOrgMainDepsForTest(null); restoreDefaults?.(); restoreDefaults = null; });

const roles: RoleBrief[] = [
  { id: "owner-internal", name: "ownward Owner", type: "project", primaryProject: "internal", dir: "/w/internal" },
  { id: "owner-voice-bot", name: "voice-bot Owner", type: "project", primaryProject: "voice-bot", dir: "/w/voice-bot" },
];
const NOW = new Date().toISOString();
const task = (id: string, extra: Partial<WorkTask> = {}): WorkTask => ({ id, project: "p", projectDir: "/w", cwd: "/w", task: `任务 ${id}`, mode: "claude-bg", engine: true, startedAt: NOW, status: "exited", ...extra });
const ORG = task("org-1", { kind: "org-main", cwd: "/vault", projectDir: "/vault" });
const user = (id: string, text: string, extra: Partial<AssistantMsg> = {}): AssistantMsg => ({ id, role: "user", text, ts: NOW, ...extra });
const turn = (mutationId: string, terminal = false, createdAt = NOW) => ({ commandId: `c-${mutationId}`, runId: "r", taskId: ORG.id, sessionId: "s-org", providerId: "claude", kind: "resume-run" as const, inputHash: "h", clientMutationId: mutationId, cursor: 0, terminal, createdAt });

/** 一套内存里的世界：任务表、会话、派发记录、发出去的话 */
function world(over: Partial<OrgMainDeps> & { list?: WorkTask[]; users?: AssistantMsg[]; current?: string } = {}) {
  const root = tmp();
  const list: WorkTask[] = over.list ?? [ORG];
  const users = over.users ?? [];
  const dispatched: { dir?: string; prompt: string; role: string; images?: unknown[] }[] = [], sent: { taskId: string; input: any }[] = [], patches: { id: string; patch: Partial<WorkTask> }[] = [];
  let seq = 0;
  const deps: Partial<OrgMainDeps> = {
    root, tasks: () => list, addTask: (t) => { list.push(t); }, removeTask: (id) => { const i = list.findIndex((t) => t.id === id); if (i >= 0) list.splice(i, 1); },
    updateTask: (id, patch) => { patches.push({ id, patch }); const t = list.find((x) => x.id === id); if (t) Object.assign(t, patch); },
    vaultRoot: () => "/vault", sessionOf: (id) => (id === ORG.id || list.some((t) => t.id === id && t.kind === "org-main") ? { id: "s-org", nativeRef: null } : null),
    roles: async () => roles,
    consultable: async (id) => !id.startsWith("domain-"),
    commands: () => (over.current ? [turn(`assistant:${over.current}`)] : []),
    userMsg: async (id) => users.find((u) => u.id === id),
    images: async (m) => (m?.images ?? []).map(() => ({ media_type: "image/png", data: "AA==" })),
    dispatch: async (input) => { dispatched.push(input); const t = task(`t-${++seq}`, { roleId: input.role, status: "running" }); list.push(t); return t; },
    send: async (taskId, input) => { sent.push({ taskId, input }); return { queued: false }; },
    archived: () => false, snapshot: async () => ({ turn: "running" }),
    detectedClis: () => null,
    ...over,
  };
  useOrgMainDepsForTest(deps);
  return { root, list, dispatched, sent, patches };
}
const caller = (live = true): ToolCaller => ({ mainTask: ORG, sessionLive: live, kind: "org-main" });

describe("ensureOrgMain", () => {
  test("并发两句首发只建一条：串行、addTask 一次、会话一次；已存在的只重发授权", async () => {
    // 这条验证旧 Claude 会话的串行行为，不继承开发机选的默认引擎。
    const defaults = cfg.dispatch.defaults, prevActive = cfg.activeEngine;
    cfg.activeEngine = { provider: "", model: "", effort: "" };
    cfg.dispatch.defaults = { ...defaults, provider: "claude", model: "", effort: "" };
    restoreDefaults = () => { cfg.dispatch.defaults = defaults; cfg.activeEngine = prevActive; };
    let created = 0; const granted: string[] = [];
    const w = world({
      list: [], sessionOf: (id) => (created && id ? { id: "s-org", nativeRef: null } : null),
      createSession: async () => { await Bun.sleep(20); created++; return { id: "s-org" }; },
      grant: async (sid) => { granted.push(sid); },
    });
    const [a, b] = await Promise.all([ensureOrgMain(), ensureOrgMain()]);
    expect(a.id).toBe(b.id);
    expect(w.list.filter((t) => t.kind === "org-main")).toHaveLength(1);
    expect(created).toBe(1);
    expect(granted).toEqual(["s-org", "s-org"]);
    expect(a).toMatchObject({ kind: "org-main", cwd: "/vault", projectDir: "/vault", mode: "claude-bg", engine: true, modelInput: true, harvested: true, status: "exited" });
    expect(a.model).toBeTruthy();
    expect(a.title).toContain("主会话");
  });
  test("连续新草稿共享新默认；切回自动模式后重新解析", async () => {
    const defaults = cfg.dispatch.defaults, active = cfg.activeEngine;
    restoreDefaults = () => { cfg.dispatch.defaults = defaults; cfg.activeEngine = active; };
    const shared = { ...ORG, model: "sonnet", effort: "low" };
    world({ list: [shared], grant: async () => {}, createSession: async ({ taskId }) => ({ id: taskId }) });
    cfg.dispatch.defaults = { provider: "claude", model: "sonnet", effort: "low" };
    cfg.activeEngine = { provider: "claude", model: "opus", effort: "high" };
    const first = orgDraftDefault();
    expect(first.engine).toEqual(cfg.activeEngine);
    const b = await ensureOrgMain(user("new-1", "第一张", first));
    expect((await ensureOrgMain(user("new-2", "第二张", orgDraftDefault()))).id).toBe(b.id);
    expect((await ensureOrgMain()).id).toBe(shared.id);
    cfg.activeEngine = { provider: "", model: "", effort: "" };
    expect(orgDraftDefault()).toEqual({});
    cfg.dispatch.defaults.model = "haiku";
    expect(orgDraftDefault().engine).toEqual({ provider: "claude", model: "haiku", effort: "low" });
    expect(shared.model).toBe("sonnet");
  });
  test("卡内选择只传给本卡 Runner；其他卡与全局主会话各自复用原绑定", async () => {
    const sessions: Parameters<OrgMainDeps["createSession"]>[0][] = [];
    const global = structuredClone(cfg.activeEngine);
    world({ grant: async () => {}, createSession: async (input) => { sessions.push(input); return { id: input.taskId }; } });
    const engine = { provider: "claude", model: "sonnet", effort: "low" } as const;
    const local = await ensureOrgMain(user("card1", "新卡", { engine }));
    const follow = await ensureOrgMain(user("follow1", "追问", { threadId: "card1", engine }));
    const other = await ensureOrgMain(user("card2", "另一张卡", { engine }));
    expect(follow.id).toBe(local.id);
    expect(other.id).not.toBe(local.id);
    expect(await ensureOrgMain()).toBe(ORG);
    expect(sessions).toHaveLength(2);
    for (const session of sessions) expect(session).toMatchObject({ providerId: "claude", model: "sonnet", effort: "low" });
    expect(cfg.activeEngine).toEqual(global);
  });
  test("建会话失败：回滚任务、错误抛给调用方（降级到老路径）；下次再建", async () => {
    let fail = true;
    const w = world({ list: [], sessionOf: () => null, createSession: async () => { if (fail) throw new Error("Runner 不在"); return { id: "s-org" }; }, grant: async () => {} });
    await expect(ensureOrgMain()).rejects.toThrow("Runner 不在");
    expect(w.list).toHaveLength(0);
    fail = false;
    await ensureOrgMain();
    expect(w.list).toHaveLength(1);
  });
  test("工具超时 = consultTimeoutSec × 1000 + 30 秒；没配用 300 秒", () => {
    expect(orgMainToolTimeoutMs({ assistant: { consultTimeoutSec: 60 } })).toBe(90_000);
    expect(orgMainToolTimeoutMs({})).toBe(330_000);
    expect(orgMainToolTimeoutMs({ assistant: { consultTimeoutSec: "x" } })).toBe(330_000);
  });
  test("pi 暂不接入主助手 MCP 桥：卡内显式选 pi 明确拒绝，全局 activeEngine=pi 时主助手自动避让", async () => {
    const defaults = cfg.dispatch.defaults, active = cfg.activeEngine;
    restoreDefaults = () => { cfg.dispatch.defaults = defaults; cfg.activeEngine = active; };
    const sessions: Parameters<OrgMainDeps["createSession"]>[0][] = [];
    world({ list: [], sessionOf: () => null, grant: async () => {}, createSession: async (input) => { sessions.push(input); return { id: input.taskId }; } });
    await expect(ensureOrgMain(user("pi-explicit", "用 pi 跑主助手", { engine: { provider: "pi", model: "demo/model-alpha" } })))
      .rejects.toThrow("pi 暂不支持 Ownward 主会话 MCP 编排工具");
    cfg.activeEngine = { provider: "pi", model: "demo/model-alpha", effort: "high" };
    cfg.dispatch.defaults = { ...defaults, provider: "claude", model: "sonnet", effort: "" };
    const fallback = await ensureOrgMain();
    expect(fallback.mode).toBe("claude-bg");
    expect(sessions[0]?.providerId).toBe("claude");
  });
});

describe("userMsgIdOf（包 B consult_role 同一规则）", () => {
  test("取没终结的回合命令里最新的一条，assistant:<id> 解出 id", () => {
    expect(userMsgIdOf([turn("assistant:u1", true, "2026-11-06T01:00:00Z"), turn("assistant:u2", false, "2026-11-06T01:01:00Z")])).toBe("u2");
    expect(userMsgIdOf([turn("assistant:u1", false, "2026-11-06T01:00:00Z"), turn("assistant:u2", false, "2026-11-06T01:01:00Z")])).toBe("u2");
  });
  test("万一有两条没终结的（绕过忙时队列）：先认已经有事件的那条，不把卡挂到还没开跑的下一句（评审 L3）", () => {
    const running = { ...turn("assistant:u1", false, "2026-11-06T01:00:00Z"), cursor: 7 }, next = { ...turn("assistant:u2", false, "2026-11-06T01:01:00Z"), cursor: 0 };
    expect(userMsgIdOf([running, next])).toBe("u1");
    // 都还没事件：照旧取最新
    expect(userMsgIdOf([{ ...running, cursor: 0 }, next])).toBe("u2");
  });
  test("同一句话引出的补充轮 assistant:<id>:<后缀> 也归那句", () => {
    expect(userMsgIdOf([turn("assistant:mhx1-ab3:append-1")])).toBe("mhx1-ab3");
  });
  test("没有在跑的、最新一条不是用户的话、不是回合命令：null", () => {
    expect(userMsgIdOf([])).toBeNull();
    expect(userMsgIdOf([turn("assistant:u1", true)])).toBeNull();
    expect(userMsgIdOf([turn("assistant:u1", false, "2026-11-06T01:00:00Z"), turn("dispatch:t9", false, "2026-11-06T01:01:00Z")])).toBeNull();
    expect(userMsgIdOf([{ ...turn("assistant:u1"), kind: "interrupt" as const }])).toBeNull();
    expect(userMsgIdOf([turn("main:mreq-1")])).toBeNull();
  });
});

describe("角色提案追溯原始请求", () => {
  test.each(["original", "missing", "cycle", "dispatched"])("multiple clarification turns: %s", async (scenario) => {
    const original = user("u0", "原始指令及附件", { images: [{ file: "u0-0.png", mediaType: "image/png" }] });
    const answer = user("u1", "只读整理，先不更新资料", { answers: { askId: "q1", picks: [{ id: "choice", labels: ["继续找人"] }] } });
    const choice = user("u2", "第二轮问题的选项", { answers: { askId: "q2", picks: [{ id: "role", labels: ["都不合适，建新角色"] }] } });
    const w = world({ users: [original, answer, choice], current: choice.id });
    mkdirSync(join(w.root, "assistant"));
    const card = (id: string, replyTo: string) => ({ id, role: "assistant", ts: NOW, text: id, replyTo, askUser: { id, questions: [] } });
    const parent = scenario === "cycle" ? choice.id : scenario === "missing" ? "missing" : original.id;
    writeFileSync(join(w.root, "assistant", "thread.jsonl"), [card("q1", parent), card("q2", answer.id)].map((row) => JSON.stringify(row)).join("\n") + "\n");
    if (scenario === "dispatched") appendLedger({ ev: "requested", id: "request-u1", kind: "start", mainTaskId: ORG.id, roleId: roles[0].id, userMsgId: answer.id, text: answer.text, at: NOW }, w.root);
    const proposal = proposeRoleTool(caller(), { kind: "domain", name: "素材整理", description: "归档交付素材", dispatch: true });
    if (scenario === "original") {
      expect(await proposal).toMatchObject({ proposal_id: original.id, status: "pending" });
      expect(roleProposal(original.id, w.root)?.id).toBe(original.id);
      const frozen = JSON.parse(readFileSync(join(w.root, "assistant", "role-proposals", `${original.id}.json`), "utf8"));
      expect(frozen.request.text).toContain(original.text);
      expect(frozen.request.text).toContain(answer.text);
      expect(frozen.request.text).toContain(choice.text);
      expect(frozen.request.text.indexOf(answer.text)).toBeLessThan(frozen.request.text.indexOf(choice.text));
      expect(frozen.request.modelInput).toBe(true);
      expect(frozen.request.images).toEqual(original.images);
    } else {
      await expect(proposal).rejects.toThrow(scenario === "dispatched" ? "已经尝试派发" : "没有可关联的原始用户消息");
      expect(roleProposal(original.id, w.root)).toBeUndefined();
    }
    expect(roleProposal(answer.id, w.root)).toBeUndefined();
    expect(w.dispatched).toHaveLength(0);
  });
});

describe("工具：id 只认服务端查表", () => {
  test("登记在 org-main 名下，角色主会话看不到；org-main 也看不到角色主会话的三个", async () => {
    await loadAgentTools();
    const names = agentToolNamesFor("org-main");
    for (const n of ["list_roles", "list_tasks", "dispatch_task", "follow_task"]) expect(names).toContain(n);
    expect(names).not.toContain("start_task");
    expect(agentToolNamesFor("role-main")).not.toContain("dispatch_task");
  });
  test("dispatch_task：编出来的角色不派，报错让它先 list_roles", async () => {
    const w = world();
    await expect(dispatchTaskTool(caller(), { role: "owner-made-up", instruction: "x" })).rejects.toThrow("list_roles");
    expect(w.dispatched).toHaveLength(0);
  });
  test("follow_task：不存在 / 主会话 / 已归档的任务都不追加", async () => {
    const w = world({ list: [ORG, task("rm", { kind: "role-main" }), task("arch")], archived: (t) => t.id === "arch" });
    for (const id of ["nope", "rm", "org-1", "arch"]) await expect(followTaskTool(caller(), { task_id: id, message: "x" })).rejects.toThrow("list_tasks");
    expect(w.sent).toHaveLength(0);
  });
  test("list_tasks：编出来的角色报错；排除主会话、routine；只要引擎任务并透出 last_turn_at/ended_at/shift_job_id", async () => {
    world({
      list: [
        ORG,
        task("a", { roleId: "owner-internal" }),
        task("sh1", {
          roleId: "owner-internal",
          status: "running",
          shiftJobId: "work-daily-curator",
          launchAcceptedAt: "2026-12-08T02:35:39.530Z",
        }),
        task("sh2", {
          roleId: "owner-internal",
          status: "exited",
          shiftJobId: "work-daily-curator",
          launchAcceptedAt: "2026-12-08T02:35:39.530Z",
          endedAt: "2026-12-08T02:42:48.369Z",
        }),
        task("b", { kind: "routine" }),
        task("c", { kind: "role-main", roleId: "owner-internal" }),
        task("d", { engine: false }),
      ],
      snapshot: async (t) => (t.id === "sh1" ? { turn: "running", pending: [] } : { turn: "idle", pending: [] }),
    });
    await expect(listTasksTool(caller(), "nope")).rejects.toThrow("list_roles");
    const r: any = await listTasksTool(caller());
    expect(r.tasks.map((t: any) => t.task_id)).toEqual(["sh2", "sh1", "a"]);
    expect(r.tasks.find((t: any) => t.task_id === "sh1")).toMatchObject({
      status: "进行中",
      last_turn_at: "2026-12-08T02:35:39.530Z",
      shift_job_id: "work-daily-curator",
    });
    expect(r.tasks.find((t: any) => t.task_id === "sh2")).toMatchObject({
      status: "空闲",
      last_turn_at: "2026-12-08T02:35:39.530Z",
      ended_at: "2026-12-08T02:42:48.369Z",
      shift_job_id: "work-daily-curator",
    });
    const byRole: any = await listTasksTool(caller(), "owner-voice-bot");
    expect(byRole.tasks).toEqual([]);
  });
  test("list_roles：只带当前在办任务并省略空字段（历史任务归 list_tasks），避免角色列表过长触发溢写", async () => {
    world({
      list: [
        ORG,
        task("a", { roleId: "owner-internal", status: "running", title: "修排序" }),
        task("old-done", { roleId: "owner-internal", status: "exited", title: "已完成旧任务" }),
      ],
      snapshot: async () => null,
    });
    const r: any = await listRolesTool(caller());
    expect(r.roles.map((x: any) => x.id)).toEqual(["owner-internal", "owner-voice-bot"]);
    expect(r.roles[0].tasks).toEqual([{ id: "a", title: "修排序", status: "进行中" }]);
    expect(r.roles[1].tasks).toBeUndefined();
  });
  test("list_roles：consultable = 有 git 仓库（能 consult_role），origin 原样带上；判不出来按 false", async () => {
    const domain: RoleBrief = { id: "domain-erp", name: "ERP 领域", origin: "domain", dir: "/Users/dev/workspace" };
    world({ roles: async () => [...roles, domain, { id: "broken", name: "坏的" }], consultable: async (id) => { if (id === "broken") throw new Error("git 超时"); return !id.startsWith("domain-"); } });
    const r: any = await listRolesTool(caller());
    expect(r.roles.map((x: any) => [x.id, x.consultable])).toEqual([["owner-internal", true], ["owner-voice-bot", true], ["domain-erp", false], ["broken", false]]);
    expect(r.roles[2].origin).toBe("domain");
  });
  test("不是 org-main 调的：拒绝", async () => {
    world();
    await expect(listRolesTool({ ...caller(), kind: "role-main" })).rejects.toThrow("Ownward 主会话");
  });
});

describe("dispatch_task：派发、去重、台账、红线 4", () => {
  test("主助手开子任务时使用本轮用户选的完整元组", async () => {
    const engine = { provider: "claude", model: "sonnet", effort: "low" } as const;
    const w = world({ users: [user("u1", "派活", { engine })], current: "u1" });
    await dispatchTaskTool(caller(), { role: "owner-internal", instruction: "派活", engine: "codex", model: "ignored-model" });
    expect(w.dispatched[0]).toMatchObject(engine);
  });
  test("派出去：台账 requested(userMsgId) → task(dispatch:<id>)；模型写的指令打 modelInput；附图转过去", async () => {
    const w = world({ users: [user("u1", "修一下排序", { images: [{ file: "u1-0.png", mediaType: "image/png" }] })], current: "u1" });
    const r: any = await dispatchTaskTool(caller(), { role: "owner-internal", instruction: "把派发弹窗最近目录按时间倒序" });
    expect(r).toMatchObject({ task_id: "t-1", role: "owner-internal" });
    expect(r.note).toContain("不要轮询");
    expect(w.dispatched[0]).toMatchObject({ dir: "/w/internal", role: "owner-internal", prompt: "把派发弹窗最近目录按时间倒序" });
    expect(w.dispatched[0].images).toHaveLength(1);
    const [q] = readLedger(w.root);
    expect(q).toMatchObject({ mainTaskId: "org-1", roleId: "owner-internal", kind: "start", userMsgId: "u1", taskId: "t-1", mutationId: "dispatch:t-1" });
    expect(w.patches.find((p) => p.id === "t-1")?.patch).toMatchObject({ modelInput: true, mainRequestId: q.id });
  });
  test("verbatim：用这一轮那句的全文（不受 16000 字限），不算模型改写；这一轮不是用户发起的就报错", async () => {
    const long = "需求。".repeat(8000);
    const w = world({ users: [user("u1", long)], current: "u1" });
    await dispatchTaskTool(caller(), { role: "owner-internal", verbatim: true });
    expect(w.dispatched[0].prompt).toBe(long);
    expect(w.patches.find((p) => p.id === "t-1")?.patch.modelInput).toBeUndefined();
    world({ current: undefined });
    await expect(dispatchTaskTool(caller(), { role: "owner-internal", verbatim: true })).rejects.toThrow("verbatim");
  });
  test("卡上作答的那句照转（verbatim）：正文是模型写的题和选项，任务照样打 modelInput（红线 4）", async () => {
    const w = world({ users: [user("u1", "我的选择：\n1. 忽略粒度 → 二级问题项", { answers: { askId: "ask-1", picks: [{ id: "q1", labels: ["二级问题项"] }] } } as any)], current: "u1" });
    await dispatchTaskTool(caller(), { role: "owner-internal", verbatim: true });
    expect(w.patches.find((p) => p.id === "t-1")?.patch.modelInput).toBe(true);
  });
  test("instruction 为空 / 太长：报错，不派", async () => {
    const w = world();
    await expect(dispatchTaskTool(caller(), { role: "owner-internal", instruction: "  " })).rejects.toThrow("不能为空");
    await expect(dispatchTaskTool(caller(), { role: "owner-internal", instruction: "x".repeat(16_001) })).rejects.toThrow("太长");
    expect(w.dispatched).toHaveLength(0);
  });
  test("10 分钟内同角色同指令：返回原任务不再派；换个角色照派", async () => {
    const w = world();
    const a: any = await dispatchTaskTool(caller(), { role: "owner-internal", instruction: "修排序" });
    const b: any = await dispatchTaskTool(caller(), { role: "owner-internal", instruction: "修排序" });
    expect(b).toMatchObject({ task_id: a.task_id, deduped: true });
    await dispatchTaskTool(caller(), { role: "owner-voice-bot", instruction: "修排序" });
    expect(w.dispatched).toHaveLength(2);
  });
  test("同角色已有三个在办仍能派第四个，也没有每日配额", async () => {
    const w = world({ list: [ORG, ...["a", "b", "c"].map((id) => task(id, { roleId: "owner-internal", status: "running" }))] });
    for (let i = 0; i < 40; i++) appendLedger({ ev: "requested", id: `old-${i}`, roleId: "x", mainTaskId: "other", kind: "start", text: `t${i}`, at: new Date().toISOString() }, w.root);
    await dispatchTaskTool(caller(), { role: "owner-internal", instruction: "再来一个" });
    expect(w.dispatched).toHaveLength(1);
  });
  test("这一轮已经被停掉（sessionLive=false）：不派", async () => {
    const w = world();
    await expect(dispatchTaskTool(caller(false), { role: "owner-internal", instruction: "x" })).rejects.toThrow("没有进行中的一轮");
    expect(w.dispatched).toHaveLength(0);
  });
  test("派发失败：工具报错带原因；台账记 failed 且已读（它当场就知道了，不在下一句再说）；失败的不算去重", async () => {
    let boom = true;
    const w = world({ dispatch: async (input) => { if (boom) throw new Error("目录不在 allowedRoots"); const t = task("t-ok", { roleId: input.role }); return t; } });
    await expect(dispatchTaskTool(caller(), { role: "owner-internal", instruction: "x" })).rejects.toThrow("allowedRoots");
    expect(readLedger(w.root)[0]).toMatchObject({ outcome: "failed", read: true });
    boom = false;
    expect(await dispatchTaskTool(caller(), { role: "owner-internal", instruction: "x" })).toMatchObject({ task_id: "t-ok" });
  });
  test("用户附带文件附件时，dispatch_task 透传 uploadScope，follow_task 授权目录并附路径", async () => {
    const addedDirs: { taskId: string; dir: string }[] = [];
    const sentMsgs: { taskId: string; text: string }[] = [];
    const uploadScope = "sent-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    const uploadDir = "/data/uploads/" + uploadScope;
    const fakeUploads = { scope: uploadScope, dir: uploadDir, files: [{ name: "spec.pdf", path: `${uploadDir}/spec.pdf`, bytes: 2048 }] };
    const w = world({
      list: [ORG, task("t1", { roleId: "owner-internal" })],
      users: [user("u1", "按这份文档改", { uploadScope, uploads: [{ name: "spec.pdf", bytes: 2048 }] })],
      current: "u1",
      uploads: async (m) => (m?.uploadScope === uploadScope ? fakeUploads : null),
      addDirectory: async (taskId, dir) => { addedDirs.push({ taskId, dir }); },
      send: async (taskId, input) => { sentMsgs.push({ taskId, text: input.text }); return { queued: false }; },
    });
    await dispatchTaskTool(caller(), { role: "owner-internal", instruction: "按文档修改" });
    expect((w.dispatched[0] as any).uploadScope).toBe(uploadScope);
    await followTaskTool(caller(), { task_id: "t1", message: "补充附件" });
    expect(addedDirs).toEqual([{ taskId: "t1", dir: uploadDir }]);
    expect(sentMsgs[0]?.text).toContain("[附件]");
    expect(sentMsgs[0]?.text).toContain(`${uploadDir}/spec.pdf`);
  });
});

describe("follow_task", () => {
  test("追加：solo + main:<请求 id>，先打 modelInput 再发；台账 continue 带 userMsgId", async () => {
    const order: string[] = [];
    const w = world({ list: [ORG, task("t1", { roleId: "owner-internal" })], users: [user("u1", "刚才那个加个测试")], current: "u1",
      updateTask: (id) => { order.push(`mark:${id}`); }, send: async (taskId) => { order.push(`send:${taskId}`); return { queued: true }; } });
    const r: any = await followTaskTool(caller(), { task_id: "t1", message: "给排序加单测" });
    expect(r).toMatchObject({ task_id: "t1", queued: true });
    expect(order).toEqual(["mark:t1", "send:t1"]);
    const [q] = readLedger(w.root);
    expect(q).toMatchObject({ kind: "continue", taskId: "t1", userMsgId: "u1", mutationId: `main:${q.id}` });
    // 同一句话 10 分钟内不再发
    expect(await followTaskTool(caller(), { task_id: "t1", message: "给排序加单测" })).toMatchObject({ deduped: true });
  });
  test("发送明确失败：报错，台账 failed；结果未知：不报错、不重发", async () => {
    const w = world({ list: [ORG, task("t1")], send: async () => { throw new Error("SESSION_CONTROL_REQUIRED"); } });
    await expect(followTaskTool(caller(), { task_id: "t1", message: "x" })).rejects.toThrow("没发出去");
    expect(readLedger(w.root)[0].outcome).toBe("failed");
    world({ list: [ORG, task("t1")], send: async () => { throw Object.assign(new Error("超时"), { outcomeUnknown: true }); } });
    expect(await followTaskTool(caller(), { task_id: "t1", message: "y" })).toMatchObject({ note: expect.stringContaining("不要重发") });
  });
});

describe("orgMainOutgoing：指令信封与未读结论", () => {
  const instr = () => "# Ownward 主会话\n规则……";
  test("首轮带指令信封；commit 记指纹后同样的指令不再带；在忙不带", async () => {
    const w = world({ list: [{ ...ORG }] });
    const t = w.list[0];
    const first = await orgMainOutgoing(t, "你好", { nativeRef: null, busy: false }, w.root, instr);
    expect(first.text).toContain("# Ownward 主会话");
    expect(first.text.endsWith("你好")).toBe(true);
    first.commit();
    expect(t.mainMemoryHash).toBeTruthy();
    expect((await orgMainOutgoing(t, "再说一句", { nativeRef: "n1", busy: false }, w.root, instr)).text).toBe("再说一句");
    expect((await orgMainOutgoing(t, "改了指令", { nativeRef: "n1", busy: false }, w.root, () => "新指令")).text).toContain("新指令");
    expect((await orgMainOutgoing({ ...t, mainMemoryHash: undefined }, "忙", { nativeRef: null, busy: true }, w.root, instr)).text).toBe("忙");
  });
  test("有未读结论就带上，commit 后标已读", async () => {
    const w = world({ list: [{ ...ORG }] });
    const t = w.list[0];
    (await orgMainOutgoing(t, "x", { nativeRef: null, busy: false }, w.root, instr)).commit();
    appendLedger({ ev: "requested", id: "q1", roleId: "owner-internal", mainTaskId: ORG.id, kind: "start", text: "修排序", at: NOW, taskId: "t1", mutationId: "dispatch:t1" }, w.root);
    appendLedger({ ev: "reported", id: "q1", outcome: "done", report: "改好了，PR #12", title: "修排序", at: NOW }, w.root);
    const out = await orgMainOutgoing(t, "下一句", { nativeRef: "n1", busy: false }, w.root, instr);
    expect(out.text).toContain("改好了，PR #12");
    expect(out.text).not.toContain("# Ownward 主会话");
    out.commit();
    expect(readLedger(w.root)[0].read).toBe(true);
    expect((await orgMainOutgoing(t, "再下一句", { nativeRef: "n1", busy: false }, w.root, instr)).text).toBe("再下一句");
  });

  test("跨引擎续卡携带有界的本卡中间要求和纠正，回切补齐，连续同一会话沿用原生历史", async () => {
    const w = world({ list: [{ ...ORG }] }), main = w.list[0];
    const engine = { provider: "claude", model: "haiku", effort: "low" } as const;
    const current = user("u-next", "照刚才的改", { threadId: "u-root" });
    const rows = [
      user("u-root", "整理方案"), user("u-spec", "需要日文摘要", { threadId: "u-root" }),
      { id: "a-spec", role: "assistant", text: "已记录日文要求", replyTo: "u-spec", ts: NOW },
      user("u-correct", "纠正：摘要要用英文", { threadId: "u-root", engine }),
      { id: "a-correct", role: "assistant", text: "已调整语言", replyTo: "u-correct", ts: NOW },
      user("u-other", "其他卡的私有背景"), current,
      user("u-future", "发送之后才排入的纠正", { threadId: "u-root" }),
    ];
    mkdirSync(join(w.root, "assistant"), { recursive: true });
    writeFileSync(join(w.root, "assistant", "thread.jsonl"), rows.map(row => JSON.stringify(row)).join("\n"));
    appendLedger({ ev: "requested", id: "r-other", mainTaskId: main.id, kind: "start", roleId: "", text: "另一个委托", userMsgId: "u-other", at: NOW }, w.root);
    appendLedger({ ev: "reported", id: "r-other", outcome: "done", report: "其他卡的未读回报", at: NOW }, w.root);
    for (const nativeRef of [null, "existing-A"]) {
      const out = await orgMainOutgoing(main, current.text, { nativeRef, busy: false }, w.root, instr, current);
      for (const detail of ["需要日文摘要", "已记录日文要求", "纠正：摘要要用英文", "已调整语言"]) expect(out.text).toContain(detail);
      expect(out.text).not.toContain("其他卡的");
      expect(out.text).not.toContain("发送之后才排入");
      out.commit();
      expect(readLedger(w.root).find(r => r.id === "r-other")?.read).not.toBe(true);
    }
    const blank = await orgMainOutgoing(main, "新开卡", { nativeRef: null, busy: false }, w.root, instr, user("new-card", "新开卡", { engine }));
    expect(blank.text).not.toContain("其他卡的");
    expect(blank.text).not.toContain("需要日文摘要");
    const continuous = await orgMainOutgoing(main, current.text, { nativeRef: "existing-B", busy: false }, w.root, instr, { ...current, engine });
    expect(continuous.text).not.toContain("该卡最近的对话");
    expect(continuous.text).not.toContain("需要日文摘要");
    expect(continuous.text).toContain("已调整语言");
  });

  test("点卡片「接着说」（user.threadId）：即使主会话正忙排队，也带上该卡首问、最近回复与关联任务；底部裸发则带【当前对话卡片】索引", async () => {
    const w = world({ list: [{ ...ORG }] });
    const t = w.list[0];
    (await orgMainOutgoing(t, "首句", { nativeRef: null, busy: false }, w.root, instr)).commit();
    mkdirSync(join(w.root, "assistant"), { recursive: true });
    const rows: AssistantMsg[] = [
      { id: "u-fold", role: "user", text: "手头事项是如何筛选出来的，放侧边栏做二级分类更丝滑？", ts: "2026-11-30T03:45:00Z" },
      { id: "a-fold", role: "assistant", text: "改成轻量二级折叠分组 + 视角小切换，对味说一声就派。", ts: "2026-11-30T03:53:00Z", replyTo: "u-fold" },
      { id: "u-icon", role: "user", text: "绘制新版图标", ts: "2026-11-30T04:00:00Z" },
      { id: "a-icon", role: "assistant", text: "已派给 ownward Owner", ts: "2026-11-30T04:01:00Z", replyTo: "u-icon", dispatch: { taskId: "20261130-7bq1", roleName: "ownward Owner", mode: "new" } },
    ];
    writeFileSync(join(w.root, "assistant", "thread.jsonl"), rows.map((x) => JSON.stringify(x)).join("\n") + "\n");

    const contUser: AssistantMsg = { id: "u-cont", role: "user", text: "可以开始改", ts: "2026-11-30T06:39:00Z", threadId: "u-fold" };
    const explicitBusy = await orgMainOutgoing(t, contUser.text, { nativeRef: "n1", busy: true }, w.root, instr, contUser);
    expect(explicitBusy.text).toContain("【当前消息在续事项卡片 thread_id=u-fold】");
    expect(explicitBusy.text).toContain("手头事项是如何筛选出来的");
    expect(explicitBusy.text).toContain("轻量二级折叠分组");
    expect(explicitBusy.text.endsWith("\n\n可以开始改")).toBe(true);

    const bareUser: AssistantMsg = { id: "u-bare", role: "user", text: "修", ts: "2026-11-30T06:40:00Z" };
    const bareIdle = await orgMainOutgoing(t, bareUser.text, { nativeRef: "n1", busy: false }, w.root, instr, bareUser);
    expect(bareIdle.text).toContain("【当前对话卡片");
    expect(bareIdle.text).toContain("thread_id=u-fold");
    expect(bareIdle.text).toContain("thread_id=u-icon | 任务:20261130-7bq1");
    expect(bareIdle.text.endsWith("修")).toBe(true);
  });

  test("续聊卡片与 follow_task / 同 thread 续派自动注入已发布 HTML 分享摘要", async () => {
    const shareDir = mkdtempSync(join(tmpdir(), "ownward-org-share-"));
    const { cfg } = await import("./util.ts");
    const { publishShare } = await import("./share.ts");
    const prevShare = cfg.share;
    cfg.share = { root: shareDir, defaultVisibility: "passcode", defaultExpireDays: 30 };
    try {
      const pub = publishShare(
        {
          title: "Q4 竞品对比",
          html: "<h1>V1</h1>",
          visibility: "passcode",
          source: { taskId: "20261208-sh01", threadId: "u-share-card", roleId: "dev", roleName: "研发" },
        },
        { root: shareDir, baseUrl: "https://own.example.com" },
      );

      const sent: { id: string; text: string }[] = [];
      const dispatched: { prompt: string; role: string }[] = [];
      const w = world({
        list: [
          { ...ORG },
          { id: "20261208-sh01", project: "p", projectDir: "/p", cwd: "/p", task: "出竞品报告", mode: "claude-bg", status: "exited", startedAt: new Date().toISOString(), roleId: "dev", roleName: "研发", engine: true },
        ],
        roles: async () => [{ id: "dev", name: "研发", type: "project" as const, dir: "/p", description: "写代码", projects: ["p"], primaryProject: "p", scope: "work" as const, activeTasks: [] }],
        send: async (id, input) => { sent.push({ id, text: input.text }); return { queued: false }; },
        dispatch: async (o) => { dispatched.push({ prompt: o.prompt, role: o.role }); return { id: "20261208-sh02", project: "p", projectDir: "/p", cwd: "/p", task: o.prompt, mode: "claude-bg", status: "running", startedAt: new Date().toISOString(), roleId: o.role, engine: true }; },
      });
      const t = w.list[0]!;
      (await orgMainOutgoing(t, "首句", { nativeRef: null, busy: false }, w.root, instr)).commit();
      mkdirSync(join(w.root, "assistant"), { recursive: true });
      const rows: AssistantMsg[] = [
        { id: "u-share-card", role: "user", text: "出一份 Q4 竞品对比 HTML", ts: "2026-12-08T09:00:00Z" },
        { id: "a-share-card", role: "assistant", text: "已派给研发", ts: "2026-12-08T09:01:00Z", replyTo: "u-share-card", dispatch: { taskId: "20261208-sh01", roleName: "研发", mode: "new" } },
      ];
      writeFileSync(join(w.root, "assistant", "thread.jsonl"), rows.map((x) => JSON.stringify(x)).join("\n") + "\n");

      // 1. 主会话续聊该卡片时，自动透出已发布 share_id 与原地更新提示
      const contMsg: AssistantMsg = { id: "u-share-2", role: "user", text: "把表格高亮改一下", ts: "2026-12-08T09:10:00Z", threadId: "u-share-card" };
      const out = await orgMainOutgoing(t, contMsg.text, { nativeRef: "n1", busy: false }, w.root, instr, contMsg);
      expect(out.text).toContain("已发布 HTML 分享");
      expect(out.text).toContain(`share_id=${pub.entry.token}`);
      expect(out.text).toContain("v1");

      // 2. follow_task 追加给原任务时自动注入 <ownward-share-context> 信封
      await followTaskTool({ mainTask: t, sessionLive: true, kind: "org-main" }, { task_id: "20261208-sh01", message: "把表格高亮改深一点" });
      expect(sent).toHaveLength(1);
      expect(sent[0]!.text).toContain("<ownward-share-context>");
      expect(sent[0]!.text).toContain(`share_id=${pub.entry.token}`);
      expect(sent[0]!.text).toContain("把表格高亮改深一点");

      // 3. 同 thread 续派给同角色时也注入 <ownward-share-context> 信封
      await dispatchTaskTool({ mainTask: t, sessionLive: true, kind: "org-main" }, { role: "dev", instruction: "继续美化竞品对比页", thread_id: "u-share-card" });
      expect(dispatched).toHaveLength(1);
      expect(dispatched[0]!.prompt).toContain("<ownward-share-context>");
      expect(dispatched[0]!.prompt).toContain(`share_id=${pub.entry.token}`);
    } finally {
      cfg.share = prevShare;
      rmSync(shareDir, { recursive: true, force: true });
    }
  });
});
