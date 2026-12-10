import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

test("真实MCP边界：token绑定角色事项；空闲/只读轮不派工，释放输入权后失效", async () => {
  const root = mkdtempSync(join(tmpdir(), "ownward-collaboration-boundary-"));
  try {
    const repository = join(root, "repository"), data = join(repository, "data"), home = join(root, "home");
    mkdirSync(data, { recursive: true }); mkdirSync(home);
    writeFileSync(join(repository, ".gitignore"), "data/\n"); writeFileSync(join(repository, "CLAUDE.md"), "HOST_REPOSITORY_INSTRUCTIONS_MUST_NOT_LEAK\n");
    for (const args of [["init", "-q"], ["add", ".gitignore", "CLAUDE.md"], ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "core.hooksPath=/dev/null", "commit", "-qm", "fixture"]]) expect(Bun.spawnSync(["git", "-C", repository, ...args]).exitCode).toBe(0);
    const script = `
      const { DATA } = await import("./util.ts"), { join } = await import("path"), { readFileSync, writeFileSync, mkdirSync } = await import("fs");
      mkdirSync(join(DATA, "bin")); for (const bin of ["claude", "codex", "codebuddy"]) writeFileSync(join(DATA, "bin", bin), "#!/bin/sh\\nexit 1\\n", { mode: 0o755 }); process.env.PATH = join(DATA, "bin") + ":/usr/bin:/bin";
      const R = await import("./roles.ts"), D = await import("./dispatch.ts"), RM = await import("./agent-mcp.ts");
      R.useVaultForTest(join(DATA, "vault"), [""]);
      for (const id of ["owner-a", "owner-b"]) { const r = R.createRole({ id, name: id, scope: "" }); if (!r.ok) throw new Error(r.msg); }
      D.addTask({ id: "task-a", roleId: "owner-a", roleScope: "", roleName: "owner-a", mode: "claude-bg", engine: true, project: "a", projectDir: DATA, cwd: DATA, task: "检查", status: "running", startedAt: new Date().toISOString() });
      const { createNewSessionService } = await import("./session-service.ts");
      const session = await createNewSessionService([DATA]).create({ taskId: "task-a", providerId: "claude", cwd: DATA, control: "ownward" }, { roots: [DATA], access: "workspace" });
      await (await import("./agent-tool-registry.ts")).loadAgentTools(); RM.grantAgentTools(session.id, DATA, false, { kind: "task" });
      const { agentToolsFile } = await import("./agent-tools.ts"), token = JSON.parse(readFileSync(agentToolsFile(DATA, session.id), "utf8")).token;
      async function rpc(method, params, headers = {}) { const r = await RM.handleAgentMcp(new Request("http://localhost/mcp/agent", { method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json", ...headers }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })); return { status: r.status, body: await r.json().catch(() => null) }; }
      const listing = await rpc("tools/list"), args = { name: "delegate_task", arguments: { role: "owner-b", instruction: "只读核查", request_key: "review" } };
      const idle = await rpc("tools/call", args);
      const { SessionRunnerBridgeStore } = await import("./kernel/sessions/bridge-store.ts"), bridge = new SessionRunnerBridgeStore(DATA);
      const readonly = bridge.reserve({ taskId: "task-a", sessionId: session.id, providerId: "claude", kind: "send-input", serializedInput: "readonly", clientMutationId: "consult:readonly" }).command;
      const consult = await rpc("tools/call", args); bridge.advance(readonly.commandId, 0, true);
      const control = bridge.reserve({ taskId: "task-a", sessionId: session.id, providerId: "claude", kind: "set-options", serializedInput: "{}" }).command;
      const controlOnly = await rpc("tools/call", args); bridge.advance(control.commandId, 0, true);
      const { RunnerServer } = await import("./runner/server.ts");
      const provider = { id: "claude", async *execute(c) { const base = { commandId: c.commandId, runId: c.runId, sessionId: c.sessionId, providerId: "claude" }; for (const [i, type] of ["started", "message-completed", "completed"].entries()) yield { ...base, eventId: c.commandId + ":" + i, at: new Date().toISOString(), type, ...(type === "message-completed" ? { payload: JSON.stringify({ text: "已核查，仅离线证据，未上线" }) } : {}) }; } };
      const runner = new RunnerServer(DATA, () => provider); runner.start();
      const live = bridge.reserve({ taskId: "task-a", sessionId: session.id, providerId: "claude", kind: "send-input", serializedInput: "human", clientMutationId: "human:request" }).command;
      const delegated = await rpc("tools/call", args), result = JSON.parse(delegated.body.result.content[0].text);
      const { SessionRepository } = await import("./sessions/repository.ts"), child = D.loadTasks().find(t => t.id === result.task_id), childSession = new SessionRepository(DATA).getByTaskId(result.task_id);
      for (let i = 0; i < 100; i++) { await RM.sweepRequests(await (await import("./command-report.ts")).realCommandDeps()); if (RM.readLedger()[0]?.outcome) break; await Bun.sleep(10); }
      const report = await rpc("tools/call", { name: "read_delegations", arguments: {} }), childGrant = JSON.parse(readFileSync(agentToolsFile(DATA, childSession.id), "utf8"));
      const { handleWorkbench } = await import("./workbench.ts"), { SessionInputQueueStore } = await import("./kernel/sessions/input-queue.ts");
      D.updateTask("task-a", { threadInbox: [{ key: "old-pr", at: "2026-11-18T01:00:00Z", text: "PR first event" }] });
      async function sendRetry() { const u = new URL("http://localhost/api/dev/send"), r = await handleWorkbench(new Request(u, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: "task-a", text: "继续处理", clientMutationId: "retry-pr-inbox" }) }), u); return { status: r.status, body: await r.json() }; }
      const initialSend = await sendRetry();
      D.updateTask("task-a", { threadInbox: [{ key: "new-pr", at: "2026-11-18T02:00:00Z", text: "PR later event" }] });
      const retriedSend = await sendRetry(), queued = new SessionInputQueueStore(DATA).list(session.id), remainingInbox = D.loadTasks().find(t => t.id === "task-a").threadInbox;
      await runner.stop(); bridge.advance(live.commandId, 0, true);
      const withOrigin = await rpc("tools/list", {}, { origin: "http://localhost" });
      new SessionRepository(DATA).setControl(session.id, "observing");
      const released = await rpc("tools/list");
      const git = await (await import("./flight-record.ts")).gitSnapshot(child), snapshots = (await import("./turn-snapshots.ts")).readTurnSnapshots(DATA, child.id);
      console.log(JSON.stringify({ names: listing.body.result.tools.map(t => t.name), idle, consult, controlOnly, withOrigin: withOrigin.status, released: released.status, tasks: D.loadTasks().length, child: { parent: child.delegation.parentTaskId, scope: child.roleScope, modelInput: child.modelInput, cwd: child.cwd, projectDir: child.projectDir, access: childSession.access, tools: childGrant.tools, branch: child.branch ?? null, startHead: child.startHead ?? null, workspaceKind: child.workspaceKind }, git, snapshots, report, initialSend, retriedSend, queued, remainingInbox }));
    `;
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("OWNWARD_")));
    const proc = Bun.spawn([process.execPath, "-e", script], { cwd: import.meta.dir, env: { ...env, HOME: home, OWNWARD_DATA_ROOT: data, OWNWARD_CONFIG_ROOT: data, OWNWARD_SOURCE_ROOT: join(import.meta.dir, "..") }, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    expect(await proc.exited, stderr).toBe(0);
    const out = JSON.parse(stdout.trim().split("\n").at(-1)!);
    expect(out.names.sort()).toEqual(["app_mcp_call", "app_mcp_tools", "delegate_task", "git_hygiene_scan", "list_collaborators", "list_shares", "portfolio_overview", "publish_share", "read_delegations", "request_delivery", "shift_create", "shift_history", "shift_list", "shift_remove", "shift_run", "shift_update"]);
    expect(out.idle.body.result).toMatchObject({ isError: true }); expect(JSON.stringify(out.idle)).toContain("进行中的一轮");
    expect(out.consult.body.result).toMatchObject({ isError: true }); expect(JSON.stringify(out.consult)).toContain("只读问题");
    expect(out.controlOnly.body.result).toMatchObject({ isError: true }); expect(out.withOrigin).toBe(403); expect(out.released).toBe(401);
    expect(out.tasks).toBe(2);
    expect(out.child).toMatchObject({ parent: "task-a", scope: "", modelInput: true, access: "full-access" });
    expect(out.child.cwd).not.toBe(out.child.projectDir); expect(out.child.tools).toContain("delegate_task");
    expect(out.child.cwd.startsWith(repository)).toBe(false); expect(out.child).toMatchObject({ branch: null, startHead: null, workspaceKind: "scratch" });
    expect(out.git).toMatchObject({ status: "not-a-repo", commits: "" }); expect(out.snapshots.some((s: any) => s.error === "NOT_GIT")).toBe(true);
    expect(out.initialSend.status).toBe(200); expect(out.retriedSend.status).toBe(200); expect(out.queued).toHaveLength(1);
    expect(out.queued[0].text).toContain("PR first event"); expect(out.queued[0].text).not.toContain("PR later event");
    expect(out.remainingInbox).toEqual([{ key: "new-pr", at: "2026-11-18T02:00:00Z", text: "PR later event" }]);
    expect(JSON.stringify(out.report)).toContain("未上线");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("真实guard在串行锁后复核原command：停止、释放输入权、换新轮都不会替旧请求开工", async () => {
  const root = mkdtempSync(join(tmpdir(), "ownward-delegation-cancel-"));
  try {
    const script = `
      const { DATA } = await import("./util.ts"), D = await import("./dispatch.ts"), RM = await import("./agent-mcp.ts"), { delegateTask } = await import("./delegation.ts");
      const { createNewSessionService } = await import("./session-service.ts"), { SessionRepository } = await import("./sessions/repository.ts"), { SessionRunnerBridgeStore } = await import("./kernel/sessions/bridge-store.ts");
      const parent = { id: "root", roleId: "owner-a", roleScope: "work", mode: "claude-bg", engine: true, project: "a", projectDir: DATA, cwd: DATA, task: "检查", status: "running", startedAt: new Date().toISOString() };
      D.addTask(parent); const service = createNewSessionService([DATA]), session = await service.create({ taskId: "root", providerId: "claude", cwd: DATA, control: "ownward" }, { roots: [DATA], access: "workspace" }), repo = new SessionRepository(DATA), bridge = new SessionRunnerBridgeStore(DATA);
      const results = []; let starts = 0;
      for (const mode of ["stop", "release", "new-turn"]) {
        repo.setControl(session.id, "ownward");
        const command = bridge.reserve({ taskId: "root", sessionId: session.id, providerId: "claude", kind: "send-input", serializedInput: mode, clientMutationId: mode }).command;
        let entered, release; const started = new Promise(r => entered = r), gate = new Promise(r => release = r);
        const caller = { mainTask: parent, kind: "task", sessionLive: true, commandId: command.commandId, runId: command.runId };
        const deps = { root: DATA, tasks: D.loadTasks, roles: () => ["owner-a", "owner-b"].map(id => ({ id, name: id, scope: "work", status: "active", dirs: [] })), guard: RM.guard, directory: () => DATA,
          start: async (role, dir, text, mainRequestId, delegation) => { starts++; entered(); await gate; const task = { ...parent, id: "child-" + starts, roleId: role.id, mainRequestId, delegation, status: "exited", exitCode: 0 }; D.addTask(task); return task; } };
        const first = delegateTask(caller, { role: "owner-b", instruction: "已进入执行", request_key: mode + "-first" }, deps);
        await started;
        const second = delegateTask(caller, { role: "owner-b", instruction: "还在等待锁", request_key: mode + "-queued" }, deps);
        if (mode === "release") repo.setControl(session.id, "observing"); else bridge.advance(command.commandId, 0, true);
        let replacement;
        if (mode === "new-turn") replacement = bridge.reserve({ taskId: "root", sessionId: session.id, providerId: "claude", kind: "send-input", serializedInput: "replacement", clientMutationId: "replacement" }).command;
        release(); const settled = await Promise.allSettled([first, second]);
        results.push({ mode, first: settled[0].status, second: settled[1].status, reason: settled[1].status === "rejected" ? String(settled[1].reason) : "" });
        bridge.advance(command.commandId, 0, true); if (replacement) bridge.advance(replacement.commandId, 0, true);
      }
      console.log(JSON.stringify({ starts, results }));
    `;
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("OWNWARD_")));
    const proc = Bun.spawn([process.execPath, "-e", script], { cwd: import.meta.dir, env: { ...env, HOME: root, OWNWARD_DATA_ROOT: root, OWNWARD_CONFIG_ROOT: root, OWNWARD_SOURCE_ROOT: join(import.meta.dir, "..") }, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    expect(await proc.exited, stderr).toBe(0);
    const out = JSON.parse(stdout.trim().split("\n").at(-1)!);
    expect(out.starts).toBe(3);
    for (const result of out.results) expect(result).toMatchObject({ first: "fulfilled", second: "rejected", reason: expect.stringContaining("原派工轮次") });
  } finally { rmSync(root, { recursive: true, force: true }); }
});
