import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadAssistantImages, type AssistantMsg } from "./assistant.ts";
import type { WorkTask } from "./dispatch.ts";
import { SessionRunnerBridgeStore } from "./kernel/sessions/bridge-store.ts";
import { parseQueued, SessionInputQueueStore } from "./kernel/sessions/input-queue.ts";
import { RunnerSessionConsumer } from "./kernel/sessions/runner-consumer.ts";
import { KernelSessionService } from "./kernel/sessions/service.ts";
import { ALL_SCOPES, type Scope } from "./paths.ts";
import type { ProjectIdentity } from "./project-identity.ts";
import { readLedger } from "./agent-mcp.ts";
import { confirmRoleProposal, inspectRoleProposalLaunch, registerRoleProposal, sweepRoleProposals, type RoleProposalDeps } from "./role-proposals.ts";
import { useVaultForTest, type Role } from "./roles.ts";
import { cfg } from "./util.ts";
import { readRunJournalStrict } from "./runs/repository.ts";
import { RunnerCommandJournal, RunnerEventJournal } from "./runner/journals.ts";
import { SessionRepository } from "./sessions/repository.ts";
import { isolatedEnv, prepareRoot } from "../test/daemon-fixture.ts";

const roots: string[] = [];
const fresh = () => { const root = mkdtempSync(join(tmpdir(), "ownward-role-proposal-")); roots.push(root); return root; };
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const at = "2026-11-25T00:00:00.000Z";
function role(extra: Partial<Role> = {}): Role {
  return { id: "domain-created", name: "设备运维", description: "排查设备故障", scope: "work", status: "active", type: "project", origin: "domain", primaryProject: "domain-created", projects: ["domain-created"], dirs: [], history: [], parentRoleId: "", instructions: "", icon: "", color: "", createdAt: at, updatedAt: at, ...extra };
}
function task(root: string, extra: Partial<WorkTask> = {}): WorkTask {
  return { id: "task-proposal", project: "workspace", projectDir: root, cwd: root, task: "原始要求", mode: "claude-bg", status: "running", startedAt: at, ...extra };
}
function fixture(args: Record<string, unknown> = {}, clarifications: AssistantMsg[] = []) {
  const root = fresh(), user: AssistantMsg = { id: "user-proposal", role: "user", text: "原始要求\n\n" + "保留完整材料。".repeat(700), ts: at };
  const payload = Buffer.from("original attachment");
  mkdirSync(join(root, "assistant", "images"), { recursive: true });
  writeFileSync(join(root, "assistant", "images", "user-proposal-0.png"), payload);
  user.images = [{ file: "user-proposal-0.png", mediaType: "image/png" }];
  const roles: Role[] = [], tasks: WorkTask[] = [], calls: Parameters<RoleProposalDeps["dispatch"]>[0][] = [];
  let creates = 0, scopes: Scope[] = ["work", "private"];
  let project: ProjectIdentity = { root: join(root, "project"), scope: "work", slug: "project", aliases: [], label: "Project" };
  const d: RoleProposalDeps = {
    root, scopes: () => scopes, project: () => project, domainDir: () => join(root, "workspace"), roles: () => roles,
    resolveRole: (id) => { const found = roles.find((r) => r.id === id); return found ? { ok: true, role: found } : { ok: false, code: "not_found", msg: "missing" }; },
    owner: () => { creates++; const r = role({ id: "owner-project", dirs: [project.root], origin: "auto", primaryProject: project.slug }); roles.push(r); return { ok: true, role: r, created: true }; },
    domain: (input) => { creates++; const r = role({ id: `domain-${input.slug}`, primaryProject: `domain-${input.slug}`, name: input.name, description: input.description ?? "", scope: input.scope }); roles.push(r); return { ok: true, role: r, created: true }; },
    user: (id) => id === user.id ? user : undefined, images: (u) => loadAssistantImages(u, root), tasks: () => tasks,
    launch: (id) => inspectRoleProposalLaunch(root, id),
    dispatch: async (input) => { calls.push(input); const t = task(root, { mainRequestId: input.mainRequestId, task: input.prompt, ...(input.role !== "none" ? { roleId: input.role } : {}) }); tasks.push(t); return t; },
  };
  const proposal = registerRoleProposal(user, "org-main", { kind: "domain", name: "设备运维", description: "排查设备故障", dispatch: true, ...args }, root, d.project, scopes, [user, ...clarifications]);
  const stored = () => JSON.parse(readFileSync(join(root, "assistant", "role-proposals", `${user.id}.json`), "utf8"));
  const confirm = (body: Record<string, unknown> = {}) => confirmRoleProposal({ id: user.id, action: "create-and-dispatch", scope: "work", ...body }, d);
  return { root, d, user, proposal, roles, tasks, calls, stored, confirm, creates: () => creates, scopes: (s: Scope[]) => { scopes = s; }, project: (p: Partial<ProjectIdentity>) => { project = { ...project, ...p }; }, image: { media_type: "image/png", data: payload.toString("base64") } };
}

describe("human-confirmed role proposals", () => {
  test("duplicate confirmations preserve the full original text and images and create one task/ledger request", async () => {
    const f = fixture();
    const body = { name: "设备支持", description: "核对设备策略", prompt: "forged replacement", images: [] };
    const results = await Promise.all([f.confirm(body), f.confirm(body)]);
    expect(results.every((r) => r.ok)).toBe(true);
    expect(f.creates()).toBe(1);
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]).toMatchObject({ prompt: f.user.text, images: [f.image], permission: "safe", modelInput: false, isolateNonGit: true });
    expect(f.calls[0].role).toBe(f.roles[0].id);
    expect(f.stored()).toMatchObject({ status: "dispatched", taskId: "task-proposal", confirmed: { name: body.name, description: body.description } });
    expect(readLedger(f.root)).toMatchObject([{ userMsgId: f.user.id, text: f.user.text, taskId: "task-proposal", roleId: f.roles[0].id }]);
    expect((await f.confirm({ ...body, name: "different" })).ok).toBe(false);
    expect(f.stored().status).toBe("dispatched");
    expect(f.calls).toHaveLength(1);
  });

  test("confirmation and retry preserve later restrictions and attachments from the frozen clarification chain", async () => {
    const clarification: AssistantMsg = { id: "clarification", role: "user", text: "只读整理，先不更新资料", ts: at,
      answers: { askId: "q1", picks: [{ id: "scope", labels: ["只读整理"] }] }, images: [{ file: "clarification-turn-0.png", mediaType: "image/png" }] };
    const choice: AssistantMsg = { id: "choice", role: "user", text: "都不合适，建新角色", ts: at,
      answers: { askId: "q2", picks: [{ id: "role", labels: ["都不合适，建新角色"] }] } };
    const f = fixture({}, [clarification, choice]);
    writeFileSync(join(f.root, "assistant", "images", "clarification-turn-0.png"), "later attachment");
    const frozen = f.stored().request.text, dispatch = f.d.dispatch;
    f.d.dispatch = async () => { throw new Error("not submitted"); };
    expect(await f.confirm()).toMatchObject({ ok: false, proposal: { status: "retry" } });
    clarification.text = "changed after proposal";
    f.d.dispatch = dispatch;
    expect((await f.confirm({ action: "retry", prompt: "ignore the restriction" })).ok).toBe(true);
    expect(f.calls[0]).toMatchObject({ prompt: frozen, modelInput: true, permission: "safe" });
    expect(f.calls[0].prompt).toContain("只读整理，先不更新资料");
    expect(f.calls[0].prompt).not.toContain(clarification.text);
    expect(f.calls[0].images).toEqual([f.image, { media_type: "image/png", data: Buffer.from("later attachment").toString("base64") }]);
    expect(readLedger(f.root)).toMatchObject([{ userMsgId: f.user.id, text: frozen }]);
  });

  test.each(["work", "private"] as const)("once preserves explicit %s scope, safe permissions and no role", async (scope) => {
    const f = fixture();
    const result = await f.confirm({ action: "once", scope, name: "", description: "" });
    expect(result.ok).toBe(true);
    expect(f.creates()).toBe(0);
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]).toMatchObject({ role: "none", confirmedScope: scope, permission: "safe", modelInput: false, isolateNonGit: true, prompt: f.user.text, images: [f.image] });
    expect((await f.confirm({ action: "once", scope })).ok).toBe(true);
    expect(f.calls).toHaveLength(1);
  });

  test("requires explicit scope when split, and refuses missing attachments before role creation", async () => {
    const f = fixture();
    expect((await f.confirm({ scope: undefined })).ok).toBe(false);
    rmSync(join(f.root, "assistant", "images", "user-proposal-0.png"));
    expect((await f.confirm()).ok).toBe(false);
    expect(f.creates()).toBe(0);
    expect(f.calls).toHaveLength(0);
  });

  test("domain name conflict after durable preparing stays a conflict through repeated retries", async () => {
    const f = fixture(), conflicting = role({ id: "existing-domain" });
    const images = f.d.images;
    f.d.images = (u) => {
      // Simulate another role appearing after preflight but before the creation step.
      expect(f.stored()).toMatchObject({ status: "preparing", confirmed: { name: "设备运维" } });
      f.roles.push(conflicting);
      f.d.images = images;
      return images(u);
    };
    for (const body of [{}, { action: "retry" }, { action: "retry" }]) {
      const result = await f.confirm(body);
      expect(result).toMatchObject({ ok: false, proposal: { status: "retry", roleId: conflicting.id } });
      expect(f.stored()).toMatchObject({ conflictRoleId: conflicting.id });
      expect(f.stored().roleId).toBeUndefined();
      expect(f.stored().attempt).toBeUndefined();
    }
    expect(f.creates()).toBe(0);
    expect(f.calls).toHaveLength(0);
    f.roles.splice(0);
    expect((await f.confirm({ action: "retry" })).ok).toBe(true);
    expect(f.creates()).toBe(1);
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0].role).not.toBe(conflicting.id);
  });

  test("unknown launch blocks duplicate dispatch, then recovers an accepted receipt and ledger", async () => {
    const f = fixture(); let dispatches = 0;
    f.d.dispatch = async (input) => { dispatches++; f.tasks.push(task(f.root, { mainRequestId: input.mainRequestId, roleId: input.role })); throw new Error("connection lost"); };
    f.d.launch = async () => ({ kind: "unknown", taskId: "task-proposal" });
    expect(await f.confirm()).toMatchObject({ ok: false, proposal: { status: "unknown", taskId: "task-proposal" } });
    expect(await f.confirm({ action: "retry" })).toMatchObject({ ok: false, proposal: { status: "unknown" } });
    expect(dispatches).toBe(1);
    f.d.launch = async () => ({ kind: "accepted", task: f.tasks[0] });
    expect(await f.confirm({ action: "retry" })).toMatchObject({ ok: true, proposal: { status: "dispatched" } });
    expect(dispatches).toBe(1);
    expect(readLedger(f.root)).toMatchObject([{ taskId: "task-proposal", text: f.user.text }]);
  });

  test("definite pre-submit failure only retries dispatch using the already-created role", async () => {
    const f = fixture(), dispatch = f.d.dispatch; let tries = 0;
    f.d.dispatch = async (input) => { if (++tries === 1) throw new Error("Runner unavailable"); return dispatch(input); };
    expect(await f.confirm()).toMatchObject({ ok: false, proposal: { status: "retry" } });
    const firstAttempt = f.stored().attempt;
    expect((await f.confirm()).ok).toBe(false);
    expect(tries).toBe(1);
    for (const id of ["busy-a", "busy-b", "busy-c"]) f.tasks.push(task(f.root, { id, roleId: f.roles[0].id }));
    expect((await f.confirm({ action: "retry" })).ok).toBe(true);
    expect(f.creates()).toBe(1);
    expect(tries).toBe(2);
    expect(f.stored().attempt).not.toBe(firstAttempt);
  });

  test("scope and project identity drift prevent execution of a frozen confirmation", async () => {
    const f = fixture();
    f.d.dispatch = async () => { throw new Error("not submitted"); };
    expect(await f.confirm()).toMatchObject({ proposal: { status: "retry" } });
    f.scopes(["private"]);
    expect(await f.confirm({ action: "retry" })).toMatchObject({ ok: false, msg: "角色归属已改变，建议不能继续执行" });
    const owner = fixture({ kind: "owner", project_dir: "/fixture/project" });
    owner.project({ scope: "private" });
    expect((await owner.confirm()).ok).toBe(false);
    expect(owner.creates()).toBe(0);
    expect(owner.calls).toHaveLength(0);
  });

  test("changed domain directory or role scope cannot redirect a retry", async () => {
    for (const change of ["directory", "role-scope"] as const) {
      const f = fixture(); let dispatches = 0;
      f.d.dispatch = async () => { dispatches++; throw new Error("not submitted"); };
      expect(await f.confirm()).toMatchObject({ proposal: { status: "retry" } });
      if (change === "directory") f.d.domainDir = () => join(f.root, "other");
      else f.roles[0].scope = "private";
      expect((await f.confirm({ action: "retry" })).ok).toBe(false);
      expect(dispatches).toBe(1);
    }
  });

  test("create-only and dismiss never dispatch", async () => {
    const f = fixture({ dispatch: false });
    expect((await f.confirm({ action: "once" })).ok).toBe(false);
    expect(await f.confirm({ action: "create" })).toMatchObject({ proposal: { status: "created" } });
    expect((await f.confirm({ action: "create" })).ok).toBe(true);
    expect(f.creates()).toBe(1);
    expect(f.calls).toHaveLength(0);
    const dismissed = fixture();
    expect(await dismissed.confirm({ action: "dismiss" })).toMatchObject({ proposal: { status: "dismissed" } });
    expect((await dismissed.confirm()).ok).toBe(false);
    expect(dismissed.creates()).toBe(0);
  });
});

test("a Git-backed vault and repositories inside it cannot become project roles", () => {
  const root = fresh(), vault = join(root, "vault"), nested = join(vault, "nested"), alias = join(root, "vault-link"), repo = join(root, "project");
  for (const dir of [vault, nested, repo]) {
    mkdirSync(dir, { recursive: true });
    expect(Bun.spawnSync(["git", "init", "-q", dir]).exitCode).toBe(0);
  }
  symlinkSync(vault, alias, process.platform === "win32" ? "junction" : "dir");
  const allowedRoots = cfg.architecture.allowedRoots;
  try {
    cfg.architecture.allowedRoots = [root];
    // Keep the injected vault's scopes consistent with the real project resolver in both split and flat configs.
    useVaultForTest(alias, ALL_SCOPES);
    const proposal = (project_dir: string) => registerRoleProposal({ id: "vault-proposal", role: "user", text: "建项目角色", ts: at },
      "org-main", { kind: "owner", name: "项目支持", description: "负责项目交付", dispatch: false, project_dir }, root);
    for (const dir of [alias, vault, nested]) expect(() => proposal(dir)).toThrow("已授权 Git 仓库");
    expect(proposal(repo)).toMatchObject({ kind: "owner", status: "pending" });
  } finally {
    useVaultForTest(null);
    cfg.architecture.allowedRoots = allowedRoots;
  }
});

test("the sweep recovers confirmed work after the pending confirmation window", async () => {
  const f = fixture();
  const file = join(f.root, "assistant", "role-proposals", `${f.user.id}.json`);
  const row = { ...f.stored(), at };
  const now = Date.parse(at) + 8 * 86400_000;
  writeFileSync(file, JSON.stringify(row));
  expect(await sweepRoleProposals(f.root, now)).toEqual([]);
  writeFileSync(file, JSON.stringify({ ...row, status: "preparing", confirmed: { action: "create", name: row.name, description: row.description, scope: "work" } }));
  expect(await sweepRoleProposals(f.root, now)).toMatchObject([{ proposal: { id: f.user.id, status: "retry" } }]);
  expect(f.stored().status).toBe("retry");
});

test("once reaches the real dispatcher with no role, isolated cwd, workspace access and frozen scope", async () => {
  const root = fresh(), dirs = prepareRoot(root);
  const script = `
    import { appendFileSync, mkdirSync } from "fs";
    import { join } from "path";
    import { RunnerServer } from "./src/runner/server.ts";
    import { RunnerCommandJournal } from "./src/runner/journals.ts";
    import { SessionRepository } from "./src/sessions/repository.ts";
    const { cfg, DATA } = await import(${JSON.stringify(join(import.meta.dir, "util.ts"))});
    cfg.vault.workRemoteMatch = "fixture-company";
    cfg.architecture.allowFullAccess = true;
    cfg.dispatch.defaults = { ...cfg.dispatch.defaults, provider: "claude", permission: "bypass" };
    const runner = new RunnerServer(DATA, () => ({ async *execute(command) {
      const { commandId, runId, sessionId, providerId } = command;
      yield { commandId, runId, sessionId, providerId, eventId: commandId + ":completed", type: "completed", at: new Date().toISOString() };
    } }));
    const { registerRoleProposal, confirmRoleProposal } = await import(${JSON.stringify(join(import.meta.dir, "role-proposals.ts"))});
    const { listRoles } = await import(${JSON.stringify(join(import.meta.dir, "roles.ts"))});
    const { loadTasks } = await import(${JSON.stringify(join(import.meta.dir, "dispatch.ts"))});
    const user = { id: "once-integration", role: "user", text: "Keep the original request", ts: new Date().toISOString() };
    mkdirSync(join(DATA, "assistant"), { recursive: true });
    appendFileSync(join(DATA, "assistant", "thread.jsonl"), JSON.stringify(user) + "\\n");
    registerRoleProposal(user, "org-main", { kind: "domain", name: "Device support", description: "Device diagnostics", dispatch: true });
    runner.start();
    try {
      const result = await confirmRoleProposal({ id: user.id, action: "once", scope: "work" });
      const tasks = loadTasks();
      const session = new SessionRepository(DATA).getByTaskId(tasks[0]?.id);
      const journal = new RunnerCommandJournal(DATA);
      const primary = journal.readStrict().find((entry) => entry.kind === "start-run");
      const input = primary ? JSON.parse(journal.readInput(primary)) : null;
      console.log(JSON.stringify({ result, tasks, roles: listRoles(), access: session?.access, input }));
    } finally { runner.stop(); }
    process.exit(0);
  `;
  const proc = Bun.spawn([process.execPath, "-e", script], { cwd: join(import.meta.dir, ".."), env: isolatedEnv(dirs), stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  expect(code, stderr.slice(-1500)).toBe(0);
  const out = JSON.parse(stdout.split("\n").find((line) => line.startsWith('{"result":'))!);
  expect(out.result).toMatchObject({ ok: true, proposal: { status: "dispatched", scope: "work" } });
  expect(out.roles).toHaveLength(0);
  expect(out.tasks).toHaveLength(1);
  expect(out.tasks[0]).toMatchObject({ roleScope: "work", task: "Keep the original request", launchState: "accepted" });
  expect(out.tasks[0].modelInput).not.toBe(true);
  expect(out.tasks[0].roleId).toBeUndefined();
  expect(out.tasks[0].cwd).not.toBe(out.tasks[0].projectDir);
  expect(out.access).toBe("workspace");
  expect(out.input.options).toMatchObject({ access: "standard" });
  expect(out.input.text).toEndWith("Keep the original request");
});

describe("role proposal durable launch evidence", () => {
  function receiptFixture() {
    const root = fresh(), t = task(root, { mainRequestId: "proposal-attempt" });
    writeFileSync(join(root, "tasks.json"), JSON.stringify([t]));
    const session = new SessionRepository(root).reserve({ taskId: t.id, providerId: "claude", cwd: root });
    return { root, t, session };
  }

  test.each(["RUNNER_DRAINING", "RUNNER_PROVIDER_UNAVAILABLE", "RUNNER_BREAKER_PAUSED"])("%s does not turn the Kernel reservation into an accepted Runner receipt", async (code) => {
    const { root, t } = receiptFixture();
    const client: any = { request: async () => { throw Object.assign(new Error(code), { code }); }, close() {} };
    const service = new KernelSessionService(root, { roots: [root] }, new RunnerSessionConsumer(root, () => client));
    await expect(service.send(t.id, { text: t.task, clientMutationId: `dispatch:${t.id}` })).rejects.toMatchObject({ code, outcomeUnknown: false });
    expect(readRunJournalStrict(root).some((r) => r.type === "command-accepted")).toBe(false);
    expect(new SessionRunnerBridgeStore(root).list()).toMatchObject([{ clientMutationId: `dispatch:${t.id}`, terminal: true, errorCode: code }]);
    expect(new RunnerCommandJournal(root).readStrict()).toHaveLength(0);
    expect(await inspectRoleProposalLaunch(root, t.mainRequestId!)).toEqual({ kind: "not-submitted" });
  });

  test("uncertain IPC outcome retains its bridge and cannot be resubmitted", async () => {
    const { root, t } = receiptFixture();
    const client: any = { request: async () => { throw Object.assign(new Error("connection reset"), { code: "RUNNER_REQUEST_OUTCOME_UNKNOWN" }); }, close() {} };
    const service = new KernelSessionService(root, { roots: [root] }, new RunnerSessionConsumer(root, () => client));
    await expect(service.send(t.id, { text: t.task, clientMutationId: `dispatch:${t.id}` })).rejects.toMatchObject({ outcomeUnknown: true });
    expect(await inspectRoleProposalLaunch(root, t.mainRequestId!)).toEqual({ kind: "unknown", taskId: t.id });
  });

  test("a Runner journal entry without dispatch evidence stays unknown; matching started event proves acceptance", async () => {
    const { root, t, session } = receiptFixture();
    const bridge = new SessionRunnerBridgeStore(root).reserve({ taskId: t.id, sessionId: session.id, providerId: "claude", kind: "start-run", serializedInput: "{}", clientMutationId: `dispatch:${t.id}` }).command;
    const identity = { commandId: bridge.commandId, runId: bridge.runId, sessionId: session.id, providerId: "claude" };
    new RunnerCommandJournal(root).accept({ ...identity, kind: "start-run", input: "{}" });
    expect(await inspectRoleProposalLaunch(root, t.mainRequestId!)).toEqual({ kind: "unknown", taskId: t.id });
    new RunnerEventJournal(root).append({ ...identity, eventId: "runner-started", type: "started", at });
    expect(await inspectRoleProposalLaunch(root, t.mainRequestId!)).toEqual({ kind: "accepted", task: t });
  });

  test("a successful IPC acknowledgement with its matching bridge is accepted before events arrive", async () => {
    const { root, t, session } = receiptFixture();
    const bridge = new SessionRunnerBridgeStore(root).reserve({ taskId: t.id, sessionId: session.id, providerId: "claude", kind: "start-run", serializedInput: "{}", clientMutationId: `dispatch:${t.id}` }).command;
    const { markTaskRunAccepted } = await import("./kernel/task-status.ts");
    markTaskRunAccepted(root, t.id, bridge);
    expect(await inspectRoleProposalLaunch(root, t.mainRequestId!)).toMatchObject({ kind: "accepted", task: { id: t.id, launchState: "accepted" } });
    new SessionRunnerBridgeStore(root).markError(bridge.commandId, "RUNNER_UNAVAILABLE");
    expect(await inspectRoleProposalLaunch(root, t.mainRequestId!)).toEqual({ kind: "unknown", taskId: t.id });
  });

  test("durably queued input is unknown, missing registry is negative, malformed registry throws", async () => {
    const { root, t, session } = receiptFixture();
    new SessionInputQueueStore(root).push(session.id, parseQueued(t.task, [], `dispatch:${t.id}`, true));
    expect(await inspectRoleProposalLaunch(root, t.mainRequestId!)).toEqual({ kind: "unknown", taskId: t.id });
    expect(await inspectRoleProposalLaunch(fresh(), "missing-attempt")).toEqual({ kind: "not-submitted" });
    writeFileSync(join(root, "tasks.json"), "{");
    await expect(inspectRoleProposalLaunch(root, t.mainRequestId!)).rejects.toThrow();
  });
});
