import { afterEach, expect, test } from "bun:test";
import { linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { agentToolsFile } from "../agent-tools.ts";
import type { WorkTask } from "../dispatch.ts";
import { AgyRunnerProvider } from "../providers/agy/adapter.ts";
import { ClaudeCodeRunnerProvider } from "../providers/claude-code/adapter.ts";
import { CodexRunnerProvider } from "../providers/codex/adapter.ts";
import { workflowFiles, workflowWritablePath } from "./tools.ts";

const roots: string[] = [];
afterEach(() => { for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ownward-workflow-files-")));
  roots.push(root);
  const projectDir = join(root, "repo"), cwd = join(root, "tree");
  mkdirSync(projectDir);
  for (const args of [["init", "-q"], ["commit", "-qm", "base", "--allow-empty"], ["worktree", "add", "--detach", cwd]]) {
    const p = Bun.spawnSync(["git", "-C", projectDir, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
      "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgSign=false", ...args]);
    expect(p.exitCode, p.stderr.toString()).toBe(0);
  }
  mkdirSync(join(cwd, "src"));
  writeFileSync(join(cwd, "src/app.ts"), "abc 重复 重复");
  return { root, task: { id: "w1", cwd, projectDir, roomSeat: "dev", roomId: "r", workflowAttemptId: "a" } as WorkTask };
}

test("工作树文本工具只允许研发按唯一原文修改或新建，搜索不读敏感文件与链接", () => {
  const { task: t } = fixture();
  const path = "src/app.ts";
  writeFileSync(join(t.cwd, "src/secret.ts"), "abc");
  symlinkSync(t.projectDir, join(t.cwd, "src/escape"), process.platform === "win32" ? "junction" : "dir");
  symlinkSync(join(t.cwd, path), join(t.cwd, "src/link.ts"));
  const outside = join(t.projectDir, "data.ts");
  writeFileSync(outside, "abc");
  linkSync(outside, join(t.cwd, "src/hard.ts"));
  expect(workflowFiles(t, { action: "search", query: "abc" })).toMatchObject({ matches: [{ path, line: 1 }] });
  expect(workflowFiles(t, { action: "list" })).toMatchObject({ files: ["src/"] });
  for (const path of ["/tmp/x.ts", "../src/app.ts", "src/./app.ts", "src/../app.ts", "src/escape/data.ts",
    "src/link.ts", "src/hard.ts", "src/secret.ts", "src/config.ts", ".git/hooks/hook.ts", "src/node_modules/a.ts",
    "src/verify.sh", "src/scripts/a.ts", "src/a.ts\0.ts", "scripts/release.ts", "src/install.ts"]) {
    for (const action of ["read", "replace", "create"]) {
      expect(() => workflowFiles(t, { action, path, oldText: "abc", text: "bad" })).toThrow();
    }
  }
  expect(readFileSync(outside, "utf8")).toBe("abc");
  for (const roomSeat of ["spec", "guest", "qa"] as const) {
    const task = { ...t, roomSeat };
    expect(workflowFiles(task, { action: "read", path })).toMatchObject({ text: "abc 重复 重复" });
    expect(() => workflowFiles(task, { action: "create", path: "src/new.ts", text: "x" })).toThrow();
    expect(() => workflowFiles(task, { action: "replace", path, oldText: "abc", text: "x" })).toThrow();
  }
  for (const oldText of ["", "重复", "missing"]) {
    expect(() => workflowFiles(t, { action: "replace", path, oldText, text: "x" })).toThrow();
  }
  expect(() => workflowFiles(t, { action: "create", path, text: "x" })).toThrow();
  workflowFiles(t, { action: "replace", path, oldText: "abc", text: "$&" });
  expect(readFileSync(join(t.cwd, path), "utf8")).toBe("$& 重复 重复");
  workflowFiles(t, { action: "create", path: "src/new.ts", text: "x" });
  expect(readFileSync(join(t.cwd, "src/new.ts"), "utf8")).toBe("x");
  expect(() => workflowFiles({ ...t, cwd: t.projectDir }, { action: "list" })).toThrow();
  expect(workflowWritablePath("web/src/App.tsx")).toBe(true);
  expect(workflowWritablePath("src/AGENTS.md")).toBe(false);
  expect(workflowWritablePath("src/a.config.ts")).toBe(false);
});

test("无角色节点只授予 workflow_files，控制入口与 MCP 均拒绝降级、串轮和过期调用", async () => {
  const { root, task } = fixture();
  const script = `
    import assert from "node:assert/strict";
    import { readFileSync, writeFileSync } from "node:fs";
    import { join } from "node:path";
    import { cfg, DATA } from "./src/util.ts";
    import { addTask, updateTask } from "./src/dispatch.ts";
    import { agentToolsFile } from "./src/agent-tools.ts";
    import { grantAgentTools, handleAgentMcp } from "./src/agent-mcp.ts";
    import { agentToolNamesFor, registerAgentTool } from "./src/agent-tool-registry.ts";
    import { createNewSessionService } from "./src/session-service.ts";
    import { routeSessionGateway } from "./src/gateway/routes.ts";
    import { SessionRepository } from "./src/sessions/repository.ts";
    import { SessionRunnerBridgeStore } from "./src/kernel/sessions/bridge-store.ts";
    import { inputForRunner } from "./src/kernel/sessions/runner-consumer.ts";
    const t = ${JSON.stringify(task)};
    const { id, cwd, workflowAttemptId, roomId } = t;
    cfg.labs = { rooms: false };
    assert.throws(() => grantAgentTools(id, DATA, true, { kind: "workflow", workflowAttemptId }));
    cfg.labs.rooms = true;
    assert.throws(() => registerAgentTool({ name:"plugin_entry", kinds:["workflow"] }));
    assert.deepEqual(agentToolNamesFor("workflow"), ["workflow_files"]);
    const svc = createNewSessionService([cwd]);
    await svc.create({ taskId:id, providerId:"claude", cwd, workflowAttemptId, control:"ownward" }, { roots:[cwd], access:"workspace" });
    assert.throws(() => grantAgentTools(id, DATA, false, { kind: "workflow", workflowAttemptId }));
    grantAgentTools(id, DATA, true, { kind: "workflow", workflowAttemptId });
    assert.throws(() => grantAgentTools(id, DATA, false, { kind: "room-member" }));
    assert.throws(() => grantAgentTools(id, DATA, true, { kind: "task" }));
    const clientMutationId = "dispatch:" + id;
    for (const op of [() => svc.send(id, { text: "append", clientMutationId, workflowAttemptId }),
      () => svc.handoff(id, {providerId:"agy"}), () => svc.fork(id, {taskId:"fork"}, {roots:[cwd],access:"workspace"}),
      () => svc.addDirectory(id,cwd), () => svc.setAccess(id,"full-access"), () => svc.newSession(id),
      () => svc.reconfigure(id,{model:"x"}), () => svc.acquireControl(id,"observing")]) {
      await assert.rejects(op, { code:"SESSION_WORKFLOW_LOCKED" });
    }
    const bridge = new SessionRunnerBridgeStore(DATA);
    const {command:c} = bridge.reserve({taskId:id,sessionId:id,providerId:"claude",kind:"start-run",clientMutationId,serializedInput:"{}"});
    addTask({ ...t, engine:true, mode:"claude-bg", project:"repo", task:"test", status:"running", startedAt:new Date().toISOString(), commandId:c.commandId, runId:c.runId });
    const file = agentToolsFile(DATA,id), grant = JSON.parse(readFileSync(file,"utf8"));
    const state = (status, commandId=c.commandId) => writeFileSync(join(DATA,"workflows.json"), JSON.stringify({version:1,templates:[],
      items:[{roomId,status,attempts:[{id:workflowAttemptId,status:"running",op:"dev",taskId:id,commandId}]}]}));
    state("running");
    const rpc = async name => (await handleAgentMcp(new Request("http://localhost/mcp/agent", {
      method:"POST", headers:{authorization:"Bearer "+grant.token},
      body: JSON.stringify({id:1,method:name?"tools/call":"tools/list",params:{name,arguments:{action:"read",path:"src/app.ts"}}})
    }))).json();
    assert.deepEqual((await rpc()).result.tools.map(t=>t.name), ["workflow_files"]);
    for (const name of ["delegate_task","room_post","room_handoff","request_delivery","publish_share","dispatch_task"]) {
      assert.equal((await rpc(name)).error.code,-32602);
    }
    assert.match((await rpc("workflow_files")).result.content[0].text, /abc/);
    state("running","stale");
    assert.ok((await rpc("workflow_files")).result.isError);
    state("running");
    updateTask(id,{roleId:"owner"});
    for (const [op,body] of [["send",{text:"/new"}],["send",{text:"append",clientMutationId,workflowAttemptId}],
      ["fork",{}],["handoff",{providerId:"agy"}],["set-access",{full:true}],["control",{action:"release"}],
      ["reconfigure",{model:"changed"}],["add-dir",{dir:cwd}]]) {
      const u = new URL("http://localhost/api/dev/"+op);
      const r = await routeSessionGateway(new Request(u,{method:"POST",body:JSON.stringify({id,...body})}),u);
      assert.ok(r?.status >= 400, op);
    }
    assert.deepEqual(JSON.parse(readFileSync(file,"utf8")),grant);
    const repo = new SessionRepository(DATA);
    assert.equal(inputForRunner(DATA, repo.getByTaskId(id), {text:"test"}).workflowAttemptId, workflowAttemptId);
    const native = {taskId:id,cwd,providerId:"claude",nativeRef:"fixture"};
    repo.bind(native);
    assert.throws(()=>repo.bind({...native,taskId:"other"}));
    assert.throws(()=>repo.bind({...native,source:"adopted"}));
    assert.equal(repo.getByTaskId(id).workflowAttemptId,workflowAttemptId);
    updateTask(id,{commandId:"wrong"});
    assert.ok((await rpc("workflow_files")).result.isError);
    updateTask(id,{commandId:c.commandId});
    state("cancelled");
    assert.ok((await rpc("workflow_files")).result.isError);
    state("running");
    bridge.advance(c.commandId,1,true);
    assert.ok((await rpc("workflow_files")).result.isError);
    writeFileSync(file, JSON.stringify({...grant,kind:"task"}));
    assert.equal((await rpc()).error.code, -32001);
    svc.dispose();
  `;
  const cwd = join(import.meta.dir, "../..");
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("OWNWARD_")));
  const p = Bun.spawn([process.execPath, "-e", script], { cwd, stdout: "pipe", stderr: "pipe",
    env: { ...env, HOME: root, OWNWARD_DATA_ROOT: root, OWNWARD_CONFIG_ROOT: root, OWNWARD_SOURCE_ROOT: cwd } });
  const stderr = await new Response(p.stderr).text();
  expect(await p.exited, stderr).toBe(0);
});

test("三个 Provider 在工作流中均使用受限参数或拦截命令，仅启动 fake CLI", async () => {
  const { root, task: { cwd } } = fixture();
  mkdirSync(join(root, "agent-tools"));
  const opts = { dataRoot: root }, record = join(root, "claude-argv");
  const env = { ...process.env, HOME: root, NODE_ENV: "test", OWNWARD_CLAUDE_FAKE: "1", OWNWARD_AGY_FAKE: "1",
    OWNWARD_CODEX_FAKE: "1", FAKE_CLAUDE_SPAWN_RECORD: record };
  const fake = (p: string) => [process.execPath, join(import.meta.dir, "../providers", p)];
  const providers = {
    claude: new ClaudeCodeRunnerProvider(fake("claude-code/testing/fake-claude.ts"), env, opts),
    agy: new AgyRunnerProvider(fake("agy/testing/fake-agy.ts"), env, opts),
    codex: new CodexRunnerProvider(fake("codex/testing/fake-codex.ts"), env, opts),
  };
  for (const [id, provider] of Object.entries(providers)) {
    const grant = {
      noShell: true, kind: "workflow", workflowAttemptId: "a", tools: ["workflow_files"], url: "http://127.0.0.1:4517/mcp/agent", token: id + ".fixture",
    };
    const options = id === "codex" ? { access: "workspace-write", extraDirs: [], home: { kind: "default" } }
      : { access: "standard", extraDirs: [] };
    const text = id === "agy" ? "ASK_PERM_CMD" : id === "claude" ? "APPROVAL" : "test";
    const run = (sessionId: string, prompt: string) => provider.execute({
      schemaVersion: 1, commandId: "c-" + sessionId, runId: "r-" + sessionId,
      sessionId, providerId: id, kind: "start-run", acceptedAt: new Date().toISOString(),
    }, JSON.stringify({ text: prompt, cwd, images: [], options, workflowAttemptId:"a" }));
    const events = [];
    try {
      // 在 Runner 已接收指令之后，授权丢失、损坏、切换身份或降级都必须在真正启动时拒绝。
      for (const kind of ["missing","broken","stale","downgrade"]) {
        const sid = id + "-" + kind;
        if (kind !== "missing") writeFileSync(agentToolsFile(root, sid), kind === "broken" ? "{" : JSON.stringify({
          ...grant, token: sid + ".fixture", ...(kind === "stale" ? {workflowAttemptId:"b"} : {kind:"task", noShell:false}),
        }));
        const seen: string[] = [];
        try { for await (const ev of run(sid, "test")) seen.push(ev.type); }
        catch (e) { expect(String(e)).toContain("工作流工具授权无效"); seen.push("rejected"); }
        expect(["failed","rejected"]).toContain(seen.at(-1));
        expect(seen).not.toContain("message-completed");
      }
      writeFileSync(agentToolsFile(root, id), JSON.stringify(grant));
      for await (const e of run(id, text)) events.push(e);
    } finally { await provider.close(); }
    expect(events.at(-1)?.type, id + JSON.stringify(events.at(-1))).toBe("completed");
    const out = JSON.stringify(events);
    if (id === "claude") {
      const args = JSON.parse(readFileSync(record, "utf8"));
      expect(args[args.indexOf("--tools") + 1]).toBe("");
      expect(args).toContain("--strict-mcp-config");
      expect(args).toContain("mcp__ownward__workflow_files");
      expect(out).toContain("approval:deny");
      expect(out).not.toContain("approval-requested");
    } else if (id === "agy") {
      expect(out).toContain("denied-handled");
      expect(out).not.toContain("approval-requested");
    } else {
      expect(out).toContain("features.shell_tool=false");
      expect(out).toContain("--sandbox|read-only");
      expect(out).toContain("--ignore-user-config");
      expect(out).toContain("mcp_servers.ownward.url=");
    }
  }
});
