import {afterEach,expect,test} from "bun:test";
import {mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from "fs";
import {tmpdir} from "os";
import {join} from "path";
import {buildTerminalShellCommand,commitTaskPatchesAt,durableLaunchReceipt,reapExitedAt,runnerTaskPatch,startWork} from "./dispatch.ts";
import {markTaskRunAccepted} from "./kernel/task-status.ts";
import {isCompactMaintenanceTurn} from "./kernel/sessions/service.ts";
import {RunnerCommandJournal, RunnerEventJournal} from "./runner/journals.ts";
import {RunRepository} from "./runs/repository.ts";
import {SessionRunnerBridgeStore} from "./kernel/sessions/bridge-store.ts";
import {SessionRepository} from "./sessions/repository.ts";

const roots:string[]=[];
afterEach(()=>roots.splice(0).forEach(root=>rmSync(root,{recursive:true,force:true})));

test("first launch receipt rejects phantom accepts, partial accepts, and other session commands", async () => {
  const root = mkdtempSync(join(tmpdir(), "ownward-launch-")), cwd = join(root, "repo");
  roots.push(root); mkdirSync(cwd);
  const session = new SessionRepository(root).reserve({ taskId: "task", providerId: "claude", cwd });
  const bridge = new SessionRunnerBridgeStore(root), commands = new RunnerCommandJournal(root), events = new RunnerEventJournal(root);
  const launch = bridge.reserve({ taskId: "task", sessionId: session.id, providerId: "claude", kind: "start-run", serializedInput: "{}", clientMutationId: "dispatch:task" }).command;
  const { commandId, runId, sessionId } = launch;
  const identity = { commandId, runId, sessionId, providerId: "claude" };
  const at = "2026-08-17T00:00:00.000Z";
  new RunRepository(root).append({ ...identity, schemaVersion: 1, eventId: "phantom", type: "command-accepted", at, taskId: "task" });
  const other = { ...identity, commandId: "later-command", runId: "later-run" };
  commands.accept({ ...other, kind: "send-input", input: "{}" });
  events.append({ ...other, eventId: "later-dispatch", type: "dispatching", at });
  expect(await durableLaunchReceipt(root, "task")).toBeNull();
  commands.accept({ ...identity, kind: "start-run", input: "{}" });
  expect(await durableLaunchReceipt(root, "task")).toBeNull();
  events.append({ ...identity, eventId: "first-dispatch", type: "dispatching", at });
  expect(await durableLaunchReceipt(root, "task")).toEqual({ commandId, runId });
  expect(await durableLaunchReceipt(root, "task", other.commandId)).toBeNull();
  expect(await durableLaunchReceipt(root, "other")).toBeNull();
});
test("latest follow-up Run maps completed failed interrupted and unknown without stale ids",()=>{for(const [status,expected] of[["completed",{status:"exited",exitCode:0,uncertain:false}],["failed",{status:"exited",exitCode:7,uncertain:false}],["interrupted",{status:"exited",exitCode:130,uncertain:false}],["unknown_outcome",{status:"exited",uncertain:true,endedAt:"2026-08-17T00:00:00.000Z"}]] as const){expect(runnerTaskPatch({status,commandId:`new-${status}`,runId:`run-${status}`,endedAt:"2026-08-17T00:00:00.000Z",terminal:{providerExitCode:7}} as any)).toMatchObject({...expected,commandId:`new-${status}`,runId:`run-${status}`});}});
test("terminal patch CAS cannot overwrite a newer accepted Run",()=>{const root=mkdtempSync(join(tmpdir(),"ownward-patch-cas-"));roots.push(root);writeFileSync(join(root,"tasks.json"),JSON.stringify([{id:"task",project:"p",projectDir:"/tmp",cwd:"/tmp",task:"x",mode:"claude-bg",engine:true,startedAt:"now",status:"running",commandId:"run-B-command",runId:"run-B"}]));commitTaskPatchesAt(root,new Map([["task",{status:"exited",commandId:"run-A-command",runId:"run-A",exitCode:1}]]),new Map([["task",{commandId:"run-A-command",runId:"run-A"}]]));expect(JSON.parse(readFileSync(join(root,"tasks.json"),"utf8"))[0]).toMatchObject({status:"running",commandId:"run-B-command",runId:"run-B"});commitTaskPatchesAt(root,new Map([["task",{status:"exited",commandId:"run-B-command",runId:"run-B",exitCode:0}]]),new Map([["task",{commandId:"run-B-command",runId:"run-B"}]]));expect(JSON.parse(readFileSync(join(root,"tasks.json"),"utf8"))[0]).toMatchObject({status:"exited",commandId:"run-B-command",runId:"run-B",exitCode:0});});
test("dispatch core rejects terminal extra directories before creating worktrees or tasks",async()=>{const root=mkdtempSync(join(tmpdir(),"ownward-terminal-extra-")),cwd=join(root,"repo"),extra=join(root,"extra");roots.push(root);mkdirSync(cwd);mkdirSync(extra);await expect(startWork(cwd,"x",{bg:false,worktree:false,extraDirs:[extra]})).rejects.toThrow("terminal 模式不支持附加目录");});

// terminal 是交互式 claude：角色记忆走 --append-system-prompt 读文件，argv 里的任务原文保持是用户说的那句
// （「首条 user 消息 == 任务原文」的兜底认领靠它成立）
test("terminal role context rides --append-system-prompt from a file and leaves the task argv untouched",()=>{const launch={launchId:"launch",tokenFile:"/tmp/token"},withRole=buildTerminalShellCommand("/repo/x","修 bug","task-1",launch,4517,"/data/role-context/task-1.md");expect(withRole).toContain(`--append-system-prompt "$(cat '/data/role-context/task-1.md')" '修 bug'`);expect(buildTerminalShellCommand("/repo/x","修 bug","task-1",launch,4517)).not.toContain("--append-system-prompt");});
// 批 2 模型无关：同一份角色记忆文件，按引擎分派投递——Claude / CodeBuddy 走 --append-system-prompt，
// Codex 拼到 prompt 头（范式同 chat.ts codexPrompt）：投递方式不同、内容逐字相同。
test("terminal role context parity: codex rides the prompt head, no --append-system-prompt",()=>{
  const launch={launchId:"launch",tokenFile:"/tmp/token"},file="/data/role-context/task-1.md";
  const claude=buildTerminalShellCommand("/repo/x","修 bug","task-1",launch,4517,file);                 // 不传角色 = 缺省 claude
  const codex=buildTerminalShellCommand("/repo/x","修 bug","task-1",launch,4517,file,{engine:"codex"});
  const codebuddy=buildTerminalShellCommand("/repo/x","修 bug","task-1",launch,4517,file,{engine:"codebuddy"});
  // Claude 侧断言保留（原有行为逐字不变），CodeBuddy 走同样的 --append-system-prompt 拼法
  expect(claude).toContain(`--append-system-prompt "$(cat '${file}')" '修 bug'`);
  expect(codebuddy).toContain(`--append-system-prompt "$(cat '${file}')" '修 bug'`);
  expect(claude).toContain(" claude ");
  // Codex 侧：不用 --append-system-prompt；同一份角色记忆（同一个文件）拼到 prompt 头、同一句用户原话照旧
  expect(codex).not.toContain("--append-system-prompt");
  expect(codex).toContain(`"$(cat '${file}')"`);
  expect(codex).toContain("'修 bug'");
  expect(codex.indexOf("$(cat")).toBeLessThan(codex.indexOf("修 bug"));
  expect(codex).toContain(" codex ");
  const agy=buildTerminalShellCommand("/repo/x","修 bug","task-1",launch,4517,file,{engine:"agy"});
  expect(agy).not.toContain("--append-system-prompt");
  expect(agy).toContain(" agy -i ");
  expect(agy).toContain("-u ANTIGRAVITY_CONVERSATION_ID");
  expect(agy.indexOf("$(cat")).toBeLessThan(agy.indexOf("修 bug"));
});
test("dispatch core: an explicitly named but missing role fails before any worktree or task exists",async()=>{const root=mkdtempSync(join(tmpdir(),"ownward-role-missing-")),cwd=join(root,"repo");roots.push(root);mkdirSync(cwd);await expect(startWork(cwd,"x",{bg:true,worktree:true,role:"ghost-role"})).rejects.toThrow("角色不可用");});
test("dispatch core: 非 git 目录显式要求 worktree 报错，未指定时退回原地运行",async()=>{const root=mkdtempSync(join(tmpdir(),"ownward-non-git-")),cwd=join(root,"plain-dir");roots.push(root);mkdirSync(cwd);await expect(startWork(cwd,"x",{bg:true,worktree:true,role:"none"})).rejects.toThrow("目录并非 git 仓库");});

test("/compact 维护轮（自动 compact:* 与手动 /compact）不改写 endedAt / exitCode，也不触发 reapExited", () => {
  const root = mkdtempSync(join(tmpdir(), "ownward-reap-compact-"));
  roots.push(root);
  const runs = new RunRepository(root), bridge = new SessionRunnerBridgeStore(root), commands = new RunnerCommandJournal(root);
  const t1Ended = "2026-11-30T10:00:00.000Z";
  const t2Ended = "2026-11-30T11:00:00.000Z";
  const t3RealEnd = "2026-11-30T12:00:00.000Z";
  const t4FollowEnd = "2026-12-01T02:00:00.000Z";
  writeFileSync(join(root, "tasks.json"), JSON.stringify([
    { id: "t-exited", project: "p", projectDir: "/tmp", cwd: "/tmp", task: "x", mode: "agy-bg", engine: true, startedAt: "2026-11-30T09:00:00.000Z", endedAt: t1Ended, status: "exited", exitCode: 1, commandId: "cmd-1", runId: "run-1" },
    { id: "t-manual", project: "p", projectDir: "/tmp", cwd: "/tmp", task: "x", mode: "agy-bg", engine: true, startedAt: "2026-11-30T09:00:00.000Z", endedAt: t2Ended, status: "exited", exitCode: 0, commandId: "cmd-2", runId: "run-2" },
    { id: "t-race", project: "p", projectDir: "/tmp", cwd: "/tmp", task: "x", mode: "agy-bg", engine: true, startedAt: "2026-11-30T09:00:00.000Z", status: "running", commandId: "cmd-3", runId: "run-3" },
    { id: "t-follow", project: "p", projectDir: "/tmp", cwd: "/tmp", task: "x", mode: "agy-bg", engine: true, startedAt: "2026-11-30T09:00:00.000Z", endedAt: t1Ended, status: "exited", exitCode: 0, commandId: "cmd-4", runId: "run-4" },
  ]));
  const addRun = (taskId: string, commandId: string, runId: string, at: string, endType: "run-completed" | "run-failed" = "run-completed", exitCode?: number) => {
    const base = { schemaVersion: 1 as const, commandId, runId, taskId, sessionId: `s-${taskId}`, providerId: "agy" };
    runs.append({ ...base, eventId: `${commandId}:acc`, type: "command-accepted", at });
    runs.append({ ...base, eventId: `${commandId}:start`, type: "run-started", at });
    runs.append({ ...base, eventId: `${commandId}:end`, type: endType, at, ...(exitCode !== undefined ? { providerExitCode: exitCode } : {}) });
  };
  // 1) 已失败结束的任务跑了一轮自动 compact:*（completed）→ 不能刷新 endedAt，更不能把 exitCode=1 翻成 0 误播成功
  addRun("t-exited", "cmd-1", "run-1", t1Ended, "run-failed", 1);
  const autoCompact = bridge.reserve({ taskId: "t-exited", sessionId: "s-t-exited", providerId: "agy", kind: "resume-run", serializedInput: JSON.stringify({ text: "/compact", images: [] }), clientMutationId: "compact:t-exited:1" }).command;
  addRun("t-exited", autoCompact.commandId, autoCompact.runId, "2026-12-01T01:00:00.000Z");
  markTaskRunAccepted(root, "t-exited", autoCompact);

  // 2) 已结束的任务跑了一轮手动 /compact（无 compact: mutationId，靠 command input 识别）→ 同样跳过
  addRun("t-manual", "cmd-2", "run-2", t2Ended);
  commands.accept({ commandId: "cmd-2-compact", runId: "run-2-compact", sessionId: "s-t-manual", providerId: "agy", kind: "resume-run", input: JSON.stringify({ text: "/compact 保留关键结论", images: [] }) });
  addRun("t-manual", "cmd-2-compact", "run-2-compact", "2026-12-01T01:05:00.000Z");

  // 3) 业务轮刚完成尚未 reap 就来了一轮 /compact → 回退收割真正的业务轮 cmd-3，保留业务 endedAt
  addRun("t-race", "cmd-3", "run-3", t3RealEnd);
  const raceCompact = bridge.reserve({ taskId: "t-race", sessionId: "s-t-race", providerId: "agy", kind: "resume-run", serializedInput: JSON.stringify({ text: "/compact", images: [] }), clientMutationId: "compact:t-race:1" }).command;
  addRun("t-race", raceCompact.commandId, raceCompact.runId, "2026-12-01T01:10:00.000Z");

  // 4) /compact 之后又来了真实追问轮 → 正常收割新追问轮
  addRun("t-follow", "cmd-4", "run-4", t1Ended);
  const followCompact = bridge.reserve({ taskId: "t-follow", sessionId: "s-t-follow", providerId: "agy", kind: "resume-run", serializedInput: JSON.stringify({ text: "/compact", images: [] }), clientMutationId: "compact:t-follow:1" }).command;
  addRun("t-follow", followCompact.commandId, followCompact.runId, "2026-12-01T01:15:00.000Z");
  markTaskRunAccepted(root, "t-follow", { commandId: "cmd-4-next", runId: "run-4-next" });
  addRun("t-follow", "cmd-4-next", "run-4-next", t4FollowEnd);

  expect(isCompactMaintenanceTurn("/compact")).toBe(true);
  expect(isCompactMaintenanceTurn("/compact 保留结论")).toBe(true);
  expect(isCompactMaintenanceTurn("/compact", [{ media_type: "image/png", data: "x" }])).toBe(false);
  expect(isCompactMaintenanceTurn("普通追问", [], "compact:x:1")).toBe(true);
  expect(isCompactMaintenanceTurn("请解释 /compact 命令")).toBe(false);

  const reaped = reapExitedAt(root);
  expect(reaped.map((t) => t.id).sort()).toEqual(["t-follow", "t-race"]);
  const persisted = JSON.parse(readFileSync(join(root, "tasks.json"), "utf8")) as any[];
  const byId = new Map(persisted.map((t) => [t.id, t]));
  expect(byId.get("t-exited")).toMatchObject({ status: "exited", exitCode: 1, endedAt: t1Ended, commandId: "cmd-1", runId: "run-1" });
  expect(byId.get("t-manual")).toMatchObject({ status: "exited", exitCode: 0, endedAt: t2Ended, commandId: "cmd-2", runId: "run-2" });
  expect(byId.get("t-race")).toMatchObject({ status: "exited", exitCode: 0, endedAt: t3RealEnd, commandId: "cmd-3", runId: "run-3" });
  expect(byId.get("t-follow")).toMatchObject({ status: "exited", exitCode: 0, endedAt: t4FollowEnd, commandId: "cmd-4-next", runId: "run-4-next" });
});
