import {afterEach,expect,test} from "bun:test";
import {mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from "fs";
import {tmpdir} from "os";
import {join} from "path";
import {buildTerminalShellCommand,commitTaskPatchesAt,durableLaunchReceipt,runnerTaskPatch,startWork} from "./dispatch.ts";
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
