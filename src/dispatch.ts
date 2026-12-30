// 编码调度台：派任务给 claude/codex，terminal 可见模式或 bg 后台模式。
// 任务注册表 data/tasks.json；bg 任务默认 worktree 隔离，由 daemon 看护退出。
import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "fs";
import { isWithin } from "./path-within.ts";
import { roleWorkspaceRoot } from "./role-workspace.ts";
import { writeFileAtomic } from "./fs-durable.ts";
import { basename, join } from "path";
import { DATA, ROOT, cfg, dashboardPort, ensureDir, expandHome, fmt, log, run } from "./util.ts";
import { readRunJournalStrictIndexed, reduceRuns } from "./runs/repository.ts";
import { RunnerCommandJournal } from "./runner/journals.ts";
import { SessionRunnerBridgeStore } from "./kernel/sessions/bridge-store.ts";
import { openAction } from "./actions.ts";
import { roleEngineOf, type RoleEngineFields } from "./role-engine.ts";
import { remoteWorktreeBase, worktreeAddArgs } from "./worktree-base.ts";
import { quotePowerShellLiteral } from "./spawn-command.ts";

export interface WorkTask {
  id: string;
  project: string;        // 项目名（repo 目录名）
  projectDir: string;     // 原始项目目录
  cwd: string;            // 实际执行目录（worktree 或原目录）
  branch?: string;
  task: string;           // 任务描述（原文）
  title?: string;         // 轻量模型生成的精炼标题（列表展示用，异步补齐）
  extraDirs?: string[];   // 附加项目：agent 也能读写（跨仓库任务）
  mode: "terminal" | "claude-bg" | "codex-bg" | "codebuddy-bg" | "agy-bg" | "pi-bg";
  engine?: boolean;       // claude-bg 走会话引擎（可追问/审批/中断），false 为旧式单发
  model?: string;
  effort?: string;
  kind?: "evolve" | "routine" | "adopted" | "forked" | "role-main" | "org-main";  // evolve=自演进（verify+审批上线）；routine=文档写入任务；adopted=接管外部会话（非运行，无退出码）；forked=从另一个会话分叉；role-main=角色主会话（role-main.ts）；org-main=主助手会话（org-main.ts）
  orgCardKey?: string;    // 显式选引擎的主助手事卡会话，按卡和引擎组合复用
  orgRetired?: boolean;
  forkOf?: string;        // 分叉来源任务 id（kind=forked）
  verify?: "running" | "pass" | "fail";
  applied?: boolean;      // 演进任务已合并上线
  deployState?: "pending" | "applied" | "failed";
  deployTransactionId?: string;
  deployAttemptId?: string;
  deployExpectedBuild?: string;
  deployExpectedHead?: string;
  deployDiagnostic?: string;
  ccSessionId?: string;   // terminal 任务确定性链接到的底层 CC 会话 id（据首条 user 消息认领，冻结后不变）
  ccLinkedBy?: "hook" | "match";  // 链接来源：hook=claude 自己报的事实（不再由启发式推翻）；match=文本匹配推断
  ccEndedBy?: string;     // SessionEnd 钩子报告的退出原因（terminal 任务据此立刻收尾，不等 15min 沉寂）
  terminalLaunchId?: string; // launch→adopt 一次性握手 id（非凭证；凭证只存在 0600 文件）
  pid?: number;
  logFile?: string;
  startHead?: string;     // 派发时冻结的不可变 git 基线（rev-parse HEAD），飞行记录据此出 diff
  gitIdentity?: { name: string; email: string }; // 派发时冻结的 commit author 身份，收割只归属精确匹配的提交
  startedAt: string;
  endedAt?: string;
  exitCode?: number;
  status: "running" | "exited" | "done";
  harvested?: boolean;
  /** 「任务结束」播过的那一次（task-end-notice.ts）：流水线每段 / 接力每轮收尾都会 reap 一次，同一结果只播一次，重启也不重发 */
  endNotice?: { at: string; ok: boolean; exitCode?: number };
  harvestedAt?: string;   // 上次收割时刻：日志比它新就说明追问轮又干了活，sweepHarvest 据此重收
  harvestSlug?: string;   // 根目录任务第一次收割定下的归属（领域角色的虚拟项目，或留在原处）：多轮重收不再改判
  harvestScope?: string;  // 同上，归属的 scope
  harvestFinal?: boolean; // true=归到了领域角色，定死；false=暂时留在原处（第一轮常常只是待命开场，后面重收还会再判一次）
  flightState?: "pending" | "written" | "failed";  // 飞行记录状态（客户端只在 written 时给按钮）
  flightPath?: string;    // 已写飞行记录的绝对路径
  flightAttempts?: number; // 写失败重试计数（durable 重试上限用）
  commandId?: string;      // Runner 接受边界生成的稳定命令身份
  runId?: string;
  uncertain?: boolean;     // submit 响应丢失：保持 running，由 durable journal/recovery 收敛
  launchState?: "pending" | "accepted";
  launchAcceptedAt?: string;
  // ---- 角色绑定（role-auto.ts）：派发那一刻定死，之后角色怎么改都不回头改这条任务 ----
  roleId?: string;        // 接这个任务的角色；首条消息前面带着它的记忆
  roleName?: string;      // 绑定当时的角色名（列表展示用，角色后来改名也不影响历史）
  roleProject?: string;   // 收割写日志的项目 slug：项目 Owner 的主项目——记忆写在哪、角色下次就从哪读
  roleScope?: string;     // 角色或「只做这次」的收割归属
  roleSkillScope?: Record<string, unknown>; // 历史兼容字段
  roleSkillVersionId?: string; // 首轮提交时选中的不可变版本
  roleNote?: string;      // 自动匹配没成功的原因（任务照常派，但要让人看见）
  subscriptions?: string[];   // Thread 订阅（pr-watch-runner.ts）：github:<owner>/<repo>#<n>，PR 上的动静直接进这个任务
  subscribedAt?: Record<string, string>;
  threadSeen?: Record<string, import("./pr-watch.ts").PrSeen>;
  threadInbox?: { at: string; key: string; kind: string; text: string }[];   // 普通任务：别人的评论 / CI，人下次说话时带上
  watchdog?: import("./watchdog.ts").WdRecord;
  verticalId?: string;   // 外接扩展开的任务：只有它自己能查结论（verticals.ts verticalTaskOwner）   // 看门狗：上次推一把 / 找人的时刻
  lastCompactAt?: string;  // session-compact.ts：上次自动压缩的时刻和当时的上下文大小（防止反复压）
  lastCompactCtx?: number;
  modelInput?: boolean;   // 收到过模型写的话（不可撤销）：t.task 和收割条目不算人的决策证据（红线 4）
  automation?: { occurrenceId: string; ruleId: string; scope: import("./paths.ts").Scope; sessionId?: string; commandId?: string; runId?: string };
  workflowAttemptId?: string; // 流程首次派发前写入，重启按此标识找回，不重复执行
  comparisonId?: string; // 同题双方案，只有选中的任务可交付
  dispatchQueueId?: string; // 看板队列稳定身份，在 Runner 提交前写入，供重启对账
  shiftRunId?: string;    // 本次 Shift 派发的唯一标识，供进程退出后找回首轮任务
  shiftJobId?: string;    // V4 Shift 定时任务归属 id（侧栏归入自动例行，失败/待批时冒泡需要你）
  mainRequestId?: string; // 由主会话开的任务：台账里的请求 id，崩溃后靠它查回来
  mainMemoryHash?: string; // 主会话上次带给模型的记忆指纹，变了就重新带
  mainDirty?: number;     // 主会话目录里未提交的文件数
  mainDirtyAt?: string;
  /** 历史字段，2026-11-07 起不再写：以前给没有 git 仓库的角色建的主会话（cwd = vault 角色目录）。
   *  留着让老 tasks.json 读得出来；巡检（role-main.ts retireNoRepoMains）见到就连会话一起收掉，收掉之前不在那个目录跑 git */
  mainNoRepo?: boolean;
  /** 非代码工作区即使落在源码 checkout/data 下，也不能继承外层仓库。 */
  workspaceKind?: "scratch";
  /** 由协作服务在创建时冻结，客户端及扩展不能提供此字段。 */
  delegation?: { parentTaskId: string; rootTaskId: string; depth: number; purpose: "work" | "review" | "research" };
  /** 站内协作室绑定：归属的 Room id 及席位（spec / dev / qa / guest）。 */
  roomId?: string;
  roomSeat?: "spec" | "dev" | "qa" | "guest";
}

const TASKS_LOCK_STALE_MS=30_000;

// 上次成功读到的任务表：读到截断/坏 JSON 时不返回空数组（否则后续写入会把整表覆盖丢光），
// 而是回退到内存里最后一份好的。多轮飞行记录刷新放大了并发读写，这道防线很关键（codex review）。
let lastGoodTasks: WorkTask[] = [];

export function loadTasksAt(dataRoot = DATA): WorkTask[] {
  try {
    const t = JSON.parse(readFileSync(join(dataRoot, "tasks.json"), "utf8")) as WorkTask[];
    if (Array.isArray(t)) {
      if (dataRoot === DATA) lastGoodTasks = t;
      return t;
    }
  } catch { /* 文件不存在/半截写入：回退最后一份好的，绝不返回空表覆盖 */ }
  return dataRoot === DATA ? lastGoodTasks : [];
}

export function loadTasks(): WorkTask[] {
  return loadTasksAt(DATA);
}

function pidAlive(pid:number):boolean{try{process.kill(pid,0);return true;}catch(error:any){return error?.code==="EPERM";}}
function acquireTasksLock(dataRoot=DATA):()=>void{ensureDir(dataRoot);const lock=join(dataRoot,".tasks.write.lock"),recovery=`${lock}.recovery`,token=crypto.randomUUID(),owner=join(lock,"owner.json");for(let i=0;i<250;i++){if(existsSync(recovery)){if(!existsSync(lock))try{unlinkSync(recovery);}catch{}Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,2);continue;}try{mkdirSync(lock);writeFileSync(owner,JSON.stringify({pid:process.pid,createdAt:Date.now(),token}),{flag:"wx",mode:0o600});return()=>{try{const current=JSON.parse(readFileSync(owner,"utf8"));if(current.pid!==process.pid||current.token!==token)return;rmSync(lock,{recursive:true,force:true});}catch{}};}catch{let stale=false,staleToken="";try{const current=JSON.parse(readFileSync(owner,"utf8"));staleToken=typeof current.token==="string"?current.token:"";stale=Number.isInteger(current.pid)&&!pidAlive(current.pid);}catch{try{stale=Date.now()-statSync(lock).mtimeMs>TASKS_LOCK_STALE_MS;}catch{}}if(stale){const abandoned=`${lock}.stale.${process.pid}.${crypto.randomUUID()}`;if(process.platform==="win32"){try{if(staleToken){const recheck=JSON.parse(readFileSync(owner,"utf8"));if(recheck.token!==staleToken)continue;}try{renameSync(lock,abandoned);rmSync(abandoned,{recursive:true,force:true});}catch{rmSync(lock,{recursive:true,force:true});}continue;}catch{}}else{try{linkSync(owner,recovery);const expected=statSync(recovery),current=statSync(owner);if(expected.dev!==current.dev||expected.ino!==current.ino){unlinkSync(recovery);continue;}renameSync(lock,abandoned);const claimed=statSync(join(abandoned,"owner.json"));if(claimed.dev!==expected.dev||claimed.ino!==expected.ino)throw new Error("TASKS_LOCK_IDENTITY_CHANGED");rmSync(abandoned,{recursive:true,force:true});unlinkSync(recovery);continue;}catch(error:any){if(existsSync(abandoned))try{if(!existsSync(lock))renameSync(abandoned,lock);}catch{}try{unlinkSync(recovery);}catch{}if(error?.message==="TASKS_LOCK_IDENTITY_CHANGED")continue;}}}Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,2);}}throw new Error("TASKS_WRITE_BUSY");}
export function mutateTasksAt(dataRoot:string,mutator:(tasks:WorkTask[])=>WorkTask[]):WorkTask[]{const file=join(dataRoot,"tasks.json"),release=acquireTasksLock(dataRoot);try{let current:WorkTask[]=[];if(existsSync(file)){try{const parsed=JSON.parse(readFileSync(file,"utf8"));if(!Array.isArray(parsed))throw new Error("not array");current=parsed;}catch(error){throw Object.assign(new Error(`tasks registry corrupt: ${error instanceof Error?error.message:String(error)}`),{code:"TASKS_REGISTRY_CORRUPT"});}}const tasks=mutator(structuredClone(current));if(dataRoot===DATA)lastGoodTasks=tasks;
  // 原子 + durable 写：tmp+rename 防半截 JSON；fsync 内容与目录防崩溃后整表回退——
  // tasks.json 是任务注册表唯一真相，回退会引起重复派发/状态倒退
  writeFileAtomic(file, JSON.stringify(tasks, null, 2));
  return tasks;}finally{release();}}
export function mutateTasks(mutator:(tasks:WorkTask[])=>WorkTask[]):WorkTask[]{return mutateTasksAt(DATA,mutator);}
export function addTask(task:WorkTask):void{mutateTasks(tasks=>{if(tasks.some(item=>item.id===task.id))throw new Error(`任务已存在: ${task.id}`);tasks.push(task);return tasks;});}
export function removeTask(id:string):void{mutateTasks(tasks=>tasks.filter(task=>task.id!==id));}

export function updateTask(id: string, patch: Partial<WorkTask>): WorkTask | null {
  // read-modify-write 尽量收窄窗口：每次都重读最新，只改目标任务再整表落盘
  let result:WorkTask|null=null;mutateTasks(tasks=>{const t=tasks.find(x=>x.id===id);if(t){Object.assign(t,patch);result=t;}return tasks;});return result;
}

export async function durableLaunchReceipt(dataRoot: string, taskId: string, commandId?: string): Promise<{commandId: string; runId: string} | null> {
  const { SessionRepository } = await import("./sessions/repository.ts");
  const { SessionRunnerBridgeStore } = await import("./kernel/sessions/bridge-store.ts");
  const { durableRunnerReceipt, isTurnCommand } = await import("./kernel/sessions/runner-consumer.ts");
  const session = new SessionRepository(dataRoot).getByTaskId(taskId);
  if (!session) return null;
  const launch = new SessionRunnerBridgeStore(dataRoot).list(session.id).findLast((entry) =>
    entry.taskId === taskId && entry.providerId === session.providerId && entry.clientMutationId === `dispatch:${taskId}`
    && isTurnCommand(entry.kind) && (commandId === undefined || entry.commandId === commandId));
  const receipt = launch && durableRunnerReceipt(dataRoot, launch);
  return receipt ? { commandId: receipt.commandId, runId: receipt.runId } : null;
}
export function runnerTaskPatch(run:ReturnType<typeof reduceRuns>[number]):Partial<WorkTask>|null{if(run.status==="unknown_outcome")return{status:"exited",endedAt:run.endedAt??new Date().toISOString(),uncertain:true,commandId:run.commandId,runId:run.runId};if(["completed","failed","interrupted"].includes(run.status))return{status:"exited",exitCode:run.status==="completed"?0:run.status==="interrupted"?130:(run.terminal?.providerExitCode??1),uncertain:false,endedAt:run.endedAt??new Date().toISOString(),commandId:run.commandId,runId:run.runId};return null;}
export function commitTaskPatchesAt(dataRoot:string,patches:Map<string,Partial<WorkTask>>,guards:Map<string,{commandId:string;runId:string}>=new Map()):Set<string>{const applied=new Set<string>();if(!patches.size)return applied;mutateTasksAt(dataRoot,latest=>{for(const task of latest){const patch=patches.get(task.id);if(!patch)continue;const guard=guards.get(task.id);if(guard&&(task.commandId||task.runId)&&(task.commandId!==guard.commandId||task.runId!==guard.runId))continue;Object.assign(task,patch);applied.add(task.id);}return latest;});return applied;}

export interface WorkOptions {
  workflow?: { id: string; base: string; resumeDir?: string; resumeBranch?: string };
  comparison?: { id: string; base: string }; // 只经服务端内部参数传入
  delegation?: WorkTask["delegation"];
  /** 内部协作任务：非 Git 来源也使用任务级 cwd，避免同角色并发互覆临时产物。 */
  isolateNonGit?: boolean;
  /** 角色提案「只做这次」的人工确认归属，独立于角色绑定。 */
  confirmedScope?: import("./paths.ts").Scope;
  /** Set by first-party task entry points before any extension stamping or Runner submission. */
  ordinary?: boolean;
  /** 第三方原文不得隐式创建 PR 订阅。 */
  externalRequest?: boolean;
  bg?: boolean;
  codex?: boolean;   // 旧调用方布尔开关；新调用方用 provider 字段，provider 优先
  provider?: "claude" | "codex" | "codebuddy" | "agy" | "pi";
  worktree?: boolean;   // 显式覆盖默认（terminal 默认原地，bg 默认 worktree）
  branch?: string;
  kind?: "evolve";
  model?: string;       // Provider 模型名；Codex 支持的模型与默认值见 session-options.ts
  effort?: string;      // Claude/CodeBuddy 五档；Codex 按所选模型校验（见 session-options.ts）
  permission?: "safe" | "bypass";  // bypass / 留空=默认全放行（受 architecture.allowFullAccess 保护），safe=显式开启审批
  extraDirs?: string[];  // 附加项目目录（跨仓库任务，引擎任务生效）
  images?: { media_type: string; data: string }[];  // 首轮附图（base64）；仅 bg 引擎任务支持
  /** 谁来接：auto=按目录匹配/自动建项目 Owner；none=不带角色；其余是角色 id。
   *  缺省 = 不带（routine/evolve 这类内部调用方不吃角色记忆）；人派的入口（/api/work、own work）缺省传 auto */
  role?: string;
  /** 拿去匹配领域角色的文字：缺省就是任务正文。/api/work 带附件时正文后面拼了一串上传路径，
   *  拿它匹配会和预览对不上（预览只有人写的那段），所以由调用方传人写的原文 */
  roleText?: string;
  /** 主会话开的任务：请求 id 先落在任务上再启动，这条任务的指令是模型写的 */
  mainRequestId?: string;
  /** 主会话派的任务，指令是不是模型写的（原文照转 = 人的原话，不打 modelInput）；缺省 true */
  modelInput?: boolean;
  /** QA 只读验收：按 Dev 的精确 commit SHA 创建 detached worktree，避免基于旧 master 开分支。 */
  checkoutRef?: string;
  /** 站内协作室绑定：归属的 Room id 及席位，自动授予 room-member MCP 工具集。 */
  roomId?: string;
  roomSeat?: "spec" | "dev" | "qa" | "guest";
  /** 由 Shift 定时调度器触发的任务 ID：在落盘与首轮提交前即写入，彻底消除递归建 Shift 竞态窗口。 */
  shiftJobId?: string;
  shiftRunId?: string;
  dispatchQueueId?: string;
}

export async function startWork(projectDir: string, task: string, opts: WorkOptions): Promise<WorkTask> {
  if(opts.permission==="bypass"&&cfg.architecture?.allowFullAccess!==true)throw Object.assign(new Error("未启用全权限任务；请在 config.json 设置 architecture.allowFullAccess=true 后重启 Ownward"),{code:"SESSION_ACCESS_NOT_GRANTED"});
  const requestedDir = expandHome(projectDir);
  // 点名拆出来的角色、目录是工作区根：换成它的仓库（见 dispatchDirForRole）。auto / none / 不带角色不用加载角色层
  const dir = opts.role && opts.role !== "auto" && opts.role !== "none" ? (await import("./role-auto.ts")).dispatchDirForRole(opts.role, requestedDir) : requestedDir;
  if (!existsSync(dir)) throw new Error(`项目目录不存在: ${dir}`);
  let project = basename(dir);
  const id = `${fmt(new Date(), "date").replaceAll("-", "")}-${Math.random().toString(36).slice(2, 6)}`;
  if (!opts.bg && opts.images?.length) throw new Error("terminal 模式不支持图片，请勾选「后台运行」");
  if (!opts.bg && opts.extraDirs?.length) throw new Error("terminal 模式不支持附加目录，请勾选「后台运行」");

  // 角色在建 worktree 之前定：点名的角色不可用要直接失败，不能先白建一个 worktree 再报错
  const bound = await bindDispatchRole(opts.role, dir, (opts.extraDirs ?? []).map((d) => expandHome(d)), opts.roleText ?? task);
  if (opts.dispatchQueueId && (dir !== requestedDir || (bound.role?.id ?? "none") !== opts.role
    || bound.role?.scope !== opts.confirmedScope || (bound.scope !== undefined && bound.scope !== opts.confirmedScope))) {
    throw new Error("工作范围已变更，请重新加入");
  }
  // V4 动态引擎路由器：explicit > activeEngine > role.json（退市型号优雅降级）> dispatch.defaults > autoCli > fallback
  const [{ providerDefaultsFromConfig, resolveEngineSpec }, { probeInstalledClis }] = await Promise.all([
    import("./engine-router.ts"),
    import("./config/cli-probe.ts"),
  ]);
  const detectedClis = probeInstalledClis();
  const resolved = resolveEngineSpec({
    explicit: { provider: opts.provider, codex: opts.codex, model: opts.model, effort: opts.effort },
    activeEngine: cfg.activeEngine,
    role: bound.role,
    dispatchDefaults: cfg.dispatch?.defaults,
    providerDefaults: providerDefaultsFromConfig(cfg),
    detectedClis,
    fillDefaultCodexModel: true,
    codexFallbackModel: cfg.llm?.codexModel,
  });
  const provider = resolved.providerId;
  if (opts.externalRequest && (provider !== "codex" || !opts.bg || opts.permission !== "safe" ||
      opts.confirmedScope !== "work" || bound.role || opts.extraDirs?.length)) {
    throw new Error("外部工作请求只能使用独立工作区和安全权限");
  }
  if (opts.dispatchQueueId && provider === "pi") {
    throw new Error("pi 无法限制工作区权限，请更换引擎后重新加入");
  }
  if (opts.comparison && (provider !== opts.provider || provider === "pi" || !opts.bg || !opts.worktree || opts.checkoutRef
    || opts.permission !== "safe" || bound.role || opts.extraDirs?.length || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(opts.comparison.base))) {
    throw new Error("双方案需要指定引擎、安全权限和独立工作树");
  }
  const wf = opts.workflow;
  if (wf && (!opts.roomId || !opts.roomSeat || !opts.bg || !opts.worktree || opts.permission !== "safe"
    || !opts.model || opts.model !== resolved.model || provider !== opts.provider || !["claude","codex","agy"].includes(provider)
    || dir !== requestedDir || (bound.role?.id ?? "none") !== opts.role
    || (bound.role && (bound.role.scope !== opts.confirmedScope || (bound.scope !== undefined && bound.scope !== opts.confirmedScope)))
    || opts.extraDirs?.length || opts.comparison || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(wf.base)
    || (opts.roomSeat === "dev" ? !!opts.checkoutRef : opts.checkoutRef !== wf.base || !!wf.resumeDir))) {
    throw new Error("工作流派发身份、权限或模型不一致");
  }
  const model = resolved.model;
  const effort = resolved.effort;
  const mode: WorkTask["mode"] = opts.bg ? (`${provider}-bg` as WorkTask["mode"]) : "terminal";

  // worktree：bg 默认开（保护主 checkout），terminal 默认原地。
  // 必须是 git 仓库且有 HEAD 才能建 worktree；非 git 目录（如 ~/workspace 领域根、普通文件夹）退回原地运行，避免报错
  const managedScratch = !!opts.isolateNonGit && isWithin(roleWorkspaceRoot(), realpathSync(dir));
  const isGit = !managedScratch && (await run(["git", "-C", dir, "rev-parse", "--is-inside-work-tree"], { timeoutMs: 10_000 })).code === 0;
  if (managedScratch) project = bound.project || bound.role?.id || project;
  if (opts.worktree === true && !isGit) throw new Error(`目录并非 git 仓库，无法创建 worktree: ${dir}`);
  const useWorktree = opts.worktree !== undefined ? (opts.worktree && isGit) : (!!opts.bg && isGit);
  let cwd = dir;
  let branch: string | undefined;
  let baseNote = "";
  if (wf?.resumeDir) {
    cwd = realpathSync(wf.resumeDir);
    branch = wf.resumeBranch;
    const current = await run(["git", "-C", cwd, "branch", "--show-current"]);
    if (!branch?.startsWith("ownward/") || current.code || current.stdout.trim() !== branch || cwd === dir
      || !isWithin(realpathSync(expandHome(cfg.dispatch.worktreeRoot)), cwd)) throw new Error("研发工作树已变化");
  } else if (useWorktree) {
    const wtRoot = expandHome(cfg.dispatch.worktreeRoot);
    ensureDir(wtRoot);
    cwd = join(wtRoot, `${project}-${id}`);
    if (opts.checkoutRef) {
      const r = await run(["git", ...(process.platform === "win32" ? ["-c", "core.longpaths=true"] : []), "-C", dir, "worktree", "add", "--detach", cwd, opts.checkoutRef], { timeoutMs: 60_000 });
      if (r.code !== 0) throw new Error(`只读验收 worktree 检出失败: ${r.stderr.slice(0, 300)}`);
    } else {
      branch = opts.branch || `ownward/${id}`;
      // 从多领域仓库拆出来的角色从 origin 默认分支开（为什么只有它们见 worktree-base.ts）
      const base = bound.role && (await import("./role-auto.ts")).isRepoDomainRole(bound.role, dir) ? await remoteWorktreeBase(dir) : null;
      baseNote = base?.note ?? "";
      const r = await run(worktreeAddArgs(dir, cwd, branch, wf?.base ?? opts.comparison?.base ?? base?.ref ?? null), { timeoutMs: 60_000 });
      if (r.code !== 0) throw new Error(`worktree 创建失败: ${r.stderr.slice(0, 300)}`);
    }
  } else if (bound.role && (await import("./role-auto.ts")).isRepoDomainRole(bound.role, dir)) {
    baseNote = "这次没开 worktree，用的是主检出的当前分支，代码可能不是最新";
  }
  if (!isGit && opts.bg && opts.isolateNonGit) {
    cwd = join(roleWorkspaceRoot(), "roles", bound.role?.id || "unassigned", "tasks", id);
    ensureDir(cwd);
  }

  // 附加项目：展开 ~ 并去掉不存在的/与主项目重复的
  const extraDirs = [...new Set([...(opts.extraDirs ?? []), ...(!isGit && cwd !== dir ? [dir] : [])])]
    .map((d) => expandHome(d))
    .filter((d) => d !== cwd && (d !== dir || !isGit && cwd !== dir) && existsSync(d));

  // 冻结不可变 git 基线：派发时的 HEAD。worktree 刚从主 checkout 拉出，HEAD 即分叉点；
  // 原地任务则是当前 HEAD——在 master 上原地干活也能靠它出 diff（不再退化成 merge-base=HEAD 丢提交）。
  let startHead: string | undefined;
  let gitIdentity: WorkTask["gitIdentity"];
  if (isGit) try {
    const [rp, name, email] = await Promise.all([
      run(["git", "-C", cwd, "rev-parse", "HEAD"], { timeoutMs: 15_000 }),
      run(["git", "-C", cwd, "config", "--get", "user.name"], { timeoutMs: 10_000 }),
      run(["git", "-C", cwd, "config", "--get", "user.email"], { timeoutMs: 10_000 }),
    ]);
    if (rp.code === 0 && rp.stdout.trim()) startHead = rp.stdout.trim();
    if (name.code === 0 && email.code === 0 && name.stdout.trim() && email.stdout.trim()) {
      gitIdentity = { name: name.stdout.trim(), email: email.stdout.trim() };
    }
  } catch { /* 非 git 仓库/空仓库：无基线，飞行记录按 git 状态标注 */ }

  if (wf && (startHead !== wf.base || cwd === dir || (opts.roomSeat === "dev" && !branch))) {
    throw new Error("流程工作树检出与指定提交不符");
  }
  if (opts.comparison && (startHead !== opts.comparison.base || cwd === dir || !branch)) {
    throw new Error("工作树基线不一致，未启动引擎");
  }
  const prKeys = wf || opts.externalRequest ? [] : (await import("./pr-watch.ts")).prKeysInText(task);
  const t: WorkTask = {
    id, project, projectDir: dir, cwd, branch, task, mode, kind: opts.kind,
    model, effort, startHead, gitIdentity,
    // 原文里带 PR 链接：派发就订阅上，PR 上的动静直接回到这个任务
    ...(prKeys.length ? { subscriptions: prKeys, subscribedAt: Object.fromEntries(prKeys.map((k) => [k, new Date().toISOString()])) } : {}),
    extraDirs: extraDirs.length ? extraDirs : undefined,
    startedAt: new Date().toISOString(), status: "running",
    ...(!isGit && opts.isolateNonGit ? { workspaceKind: "scratch" as const } : {}),
    ...(bound.role ? {
      roleId: bound.role.id, roleName: bound.role.name, roleScope: bound.role.scope,
      ...(bound.project ? { roleProject: bound.project, ...(bound.scope !== undefined ? { roleScope: bound.scope } : {}) } : {}),
    } : {}),
    ...(opts.confirmedScope !== undefined ? { roleScope: opts.confirmedScope } : {}),
    ...(bound.note || baseNote || resolved.degradedNote || opts.mainRequestId ? { roleNote: [opts.mainRequestId ? (opts.modelInput === false ? "这个任务由主会话开出，指令是用户原话照转" : "这个任务由主会话开出，指令是模型写的") : "", bound.note, resolved.degradedNote ?? "", baseNote].filter(Boolean).join("；") } : {}),
    ...(opts.mainRequestId ? { mainRequestId: opts.mainRequestId, ...(opts.modelInput === false ? {} : { modelInput: true }) } : {}),
    ...(opts.delegation ? { delegation: opts.delegation } : {}),
    ...(opts.roomId ? { roomId: opts.roomId, ...(opts.roomSeat ? { roomSeat: opts.roomSeat } : {}) } : {}),
    ...(wf ? { workflowAttemptId: wf.id, modelInput: true, title: task.split("。", 1)[0].slice(0, 80) } : {}),
    ...(opts.comparison ? { comparisonId: opts.comparison.id } : {}),
    ...(opts.dispatchQueueId ? { dispatchQueueId: opts.dispatchQueueId } : {}),
    ...(opts.shiftJobId ? { shiftJobId: opts.shiftJobId, ...(opts.shiftRunId ? { shiftRunId: opts.shiftRunId } : {}) } : {}),
  };
  if (baseNote) {
    log(`work [${id}] ${project}: ${baseNote}`);
    void import("./notify.ts").then((m) => m.notify(`⚠️ 任务 [${project}] 的代码可能不是最新\n${baseNote}`, {
      source: "dispatch",
      level: "fyi",
      key: `worktree-base:${id}`,
      taskId: id,
      ...(opts.roomId ? { roomId: opts.roomId } : {}),
      route: opts.roomId ? `/?tab=work&item=${encodeURIComponent(`room:${opts.roomId}`)}` : `/?tab=work&item=${encodeURIComponent(id)}`,
    })).catch(() => {});
  }

  if (mode === "terminal") {
    addTask(t);
    try { await launchTerminal(cwd, task, id, undefined as any, bound.context ? writeRoleContextFile(id, bound.context) : undefined, { ...(bound.role ?? {}), engine: provider }); }
    catch (error) { removeTask(id); throw error; }
  } else {
    t.engine = true;
    t.launchState = "pending";
    addTask(t);
    const { createNewSessionService } = await import("./session-service.ts");
    const providerId = provider;
    const roots = [cwd, ...extraDirs];
    const access = opts.permission === "bypass" || (opts.permission === undefined && cfg.architecture?.allowFullAccess === true) ? "full-access" : "workspace";
    const sessions = createNewSessionService(roots);
    try {
      const session = await sessions.create({ taskId: id, providerId, cwd, control: "ownward", extraDirs, model, effort, ...(wf ? { workflowAttemptId: wf.id } : {}) }, { roots, access });
      if ((providerId === "claude" || providerId === "agy" || providerId === "codex") && (t.roleId || wf) && !t.kind && !t.verticalId) {
        const { loadAgentTools } = await import("./agent-tool-registry.ts"), { grantAgentTools } = await import("./agent-mcp.ts");
        await loadAgentTools();
        grantAgentTools(session.id, DATA, !!wf, { kind: wf ? "workflow" : t.roomId ? "room-member" : "task", workflowAttemptId: wf?.id });
      }
      const workspaceNote = !isGit && cwd !== dir ? `本事项的隔离工作区是 ${cwd}；原资料/脚本目录是 ${dir}。临时中间文件留在隔离工作区，最终对外阅读的非项目类产物默认生成自包含 HTML 并通过 publish_share 发布获取分享链接（默认凭码访问，返回 #code= 带码直达链接可一步免输打开；修改本任务已有分享时默认传原 share_id 原地更新复用原链接与访问码，仅明确要求另出一版时新建；回复时附带直达链接并注明版本或可见性，凭码一并附访问码与有效期），读取原资料使用准确路径。\n\n` : "";
      const accepted = await sessions.send(session.id, { text: (wf ? "" : bound.context) + workspaceNote + task, images: opts.images ?? [], clientMutationId: `dispatch:${id}` }, wf?.id);
      if (!accepted.commandId || !accepted.runId || accepted.queued) throw Object.assign(new Error("后台首轮尚无 Runner 回执"), { code: "RUNNER_LAUNCH_UNCONFIRMED", outcomeUnknown: true });
      Object.assign(t, { launchState: "accepted", launchAcceptedAt: new Date().toISOString(), commandId: accepted.commandId, runId: accepted.runId });
    } catch (error: any) {
      let durable: Awaited<ReturnType<typeof durableLaunchReceipt>> = null;
      try { durable = await durableLaunchReceipt(DATA, id, error?.commandId); } catch { /* Original outcome still applies. */ }
      const commandId = durable?.commandId ?? error?.commandId, runId = durable?.runId ?? error?.runId;
      const identity = { ...(commandId ? { commandId } : {}), ...(runId ? { runId } : {}) };
      if (durable) {
        const accepted = { ...identity, launchState: "accepted" as const, launchAcceptedAt: new Date().toISOString() };
        Object.assign(t, accepted);
        updateTask(id, accepted);
      } else {
        if (error?.outcomeUnknown === true) {
          updateTask(id, { ...identity, uncertain: true });
        } else {
          updateTask(id, { ...identity, status: "exited", endedAt: new Date().toISOString(), exitCode: 1, uncertain: false });
        }
        throw error;
      }
    }
  }

  // 任务在 Runner submit 前已 durable 登记；这里不能再用旧快照整对象回写，
  // 否则极快的 terminal event 可能刚投影出的 endedAt/exitCode 会被覆盖。
  log(`work dispatched: [${t.id}] ${project} (${mode}${branch ? ", " + branch : ""})${t.roleId ? ` · 角色 ${t.roleId}${bound.created ? "（新建）" : ""}` : ""}`);
  if (!wf && !opts.externalRequest) titleFor(id, task).catch(() => {});   // 异步补精炼标题，不阻塞派发
  return t;
}

/** 派发时定角色并备好它的记忆（role-auto.ts）。choice 缺省/none = 不带角色。
 *  点名的角色不可用 → 抛（用户要的就是它）；auto 没匹配上 → 不带角色照常派，原因进 note */
async function bindDispatchRole(choice: string | undefined, dir: string, extraDirs: string[], task: string) {
  const empty = { role: null as import("./roles.ts").Role | null, created: false, note: "", project: "", scope: undefined as import("./paths.ts").Scope | undefined, context: "" };
  if (!choice || choice === "none") return empty;
  const RA = await import("./role-auto.ts");
  const picked = await RA.pickRoleForDispatch(choice, dir, extraDirs, task);
  if (!picked.role) return { ...empty, note: picked.note };
  try {
    return { ...picked, context: RA.roleTaskContext(picked.role, task) };
  } catch (e) {
    // 选定之后、组装之前角色变得不可用（被归档/起了冲突）：点名的照样失败，自动的降级成不带角色
    if (choice !== "auto") throw Object.assign(new Error(`角色记忆读不出来：${e instanceof Error ? e.message : e}`), { code: "ROLE_UNAVAILABLE" });
    log(`work: 角色 ${picked.role.id} 的记忆组装失败，按不带角色派发：${e}`);
    return { ...empty, note: `角色 ${picked.role.id} 的记忆读不出来：${String(e instanceof Error ? e.message : e).slice(0, 120)}` };
  }
}

/** terminal 任务的角色记忆落成文件：几 KB 的记忆直接塞进 AppleScript 字符串，转义出一点错
 *  整条命令就起不来，所以命令按引擎读这份文件（具体投递方式见 buildTerminalShellCommand 的分派）。
 *  顺手清掉一周前的旧文件 */
function writeRoleContextFile(taskId: string, context: string): string {
  const dir = join(DATA, "role-context");
  ensureDir(dir);
  const cutoff = Date.now() - 7 * 86400_000;
  try { for (const f of readdirSync(dir)) { const p = join(dir, f); try { if (statSync(p).mtimeMs < cutoff) unlinkSync(p); } catch { /* 并发清理 */ } } } catch { /* 清不掉不影响本次 */ }
  const file = join(dir, `${taskId}.md`);
  writeFileSync(file, context, { mode: 0o600 });
  return file;
}

/** 给最近还没有标题的任务补生成（现有任务/生成失败的重试）；每轮限量控成本 */
export async function sweepTaskTitles(): Promise<void> {
  const pending = loadTasks()
    .filter((t) => !t.title)
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
    .slice(0, 3);
  for (const t of pending) {
    try { await titleFor(t.id, t.task); } catch { /* 下轮再试 */ }
  }
}

/** 用轻量模型把任务原文压成一句短标题，语言跟界面设置走（不翻译已有标题）。失败就不设，客户端回退原文 */
export async function titleFor(id: string, task: string): Promise<void> {
  const raw = task.trim();
  if (raw.length < 18) { updateTask(id, { title: raw }); return; }  // 本来就短，不劳模型
  const { readUiLang } = await import("./ui-lang.ts");
  const { llmJson } = await import("./llm.ts");
  const en = readUiLang() === "en";
  const rules = en ? [
    "Condense the dev task below into one short English title:",
    "- At most 8 words, start with a verb, sentence case, no trailing period (e.g. \"Polish Lark doc layout\", \"Fix login crash\")",
    "- Write it in English even if the task is in another language",
    "- Drop URLs, paths, ids and other noise; keep only the intent; keep code identifiers and product names as-is",
    "- Output strict JSON: {\"title\": \"...\"}",
  ] : [
    "把下面的开发任务压成一句中文短标题，要求：",
    "- 12 字以内，动词开头，说清做什么（如「优化飞书文档排版」「修复登录闪退」）",
    "- 去掉 URL、路径、编号等噪音，只保留意图",
    "- 输出严格 JSON：{\"title\": \"...\"}",
  ];
  const res = await llmJson([...rules, "", raw.slice(0, 800)].join("\n"));
  const title = res?.title ? String(res.title).slice(0, en ? 80 : 24).trim() : "";
  if (title) updateTask(id, { title });
}

// 从 claude 会话里开出来的 Terminal.app 会带上这些 CLAUDE_CODE_* 环境变量，`do script` 的新窗口全部继承。
// 不清掉的话，terminal 任务的 `claude` 会把自己当成那个父会话的【子会话】，transcript 写进父会话的项目目录
// （不是本任务 cwd 对应的目录）——于是 ownward 按 cwd 永远找不到它，任务"在 Terminal 正常跑，但工作台看不到"。
// （防止独立子任务被外层父会话意外收编。见 SELF.md 已知陷阱）
const CLAUDE_CHILD_ENVS = [
  "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_CHILD_SESSION", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_EXECPATH",
  "ANTIGRAVITY_CONVERSATION_ID", "ANTIGRAVITY_TRAJECTORY_ID", "ANTIGRAVITY_LS_ADDRESS", "ANTIGRAVITY_CSRF_TOKEN", "ANTIGRAVITY_PROJECT_ID",
];

/** 会话上报钩子的局部 settings：只随 ownward 派发的 terminal 任务生效（`claude --settings <file>`），
 *  绝不写用户全局 ~/.claude/settings.json。幂等重写，改脚本路径后自动跟上。 */
function ccHookSettingsFile(): string {
  const f = join(DATA, "cc-hook-settings.json");
  const entry = [{ hooks: [{ type: "command", command: join(ROOT, "scripts", "cc-session-hook.sh"), timeout: 5 }] }];
  writeFileSync(f, JSON.stringify({ hooks: { SessionStart: entry, SessionEnd: entry } }, null, 2));
  return f;
}

/** 拉起可见 Terminal.app 窗口跑交互式会话；过程数据由该引擎的 transcript 记录，事后 harvest。
 *  注入 OWNWARD_TASK_ID + 会话钩子：会话一启动就把自己的 session_id 报回来，
 *  任务↔会话的链接不再依赖「同 cwd + 首条消息文本匹配」这类事后推断。
 *  角色记忆投递按引擎分派（见函数内）：同一份文件、两种投递方式，内容逐字相同。 */
export function buildTerminalShellCommand(cwd: string, task: string, taskId: string, launch: { launchId: string; tokenFile: string }, port: number, roleContextFile?: string, role?: RoleEngineFields | null): string {
  // 按角色的中性引擎字段分派「角色记忆的投递方式」：不拿任何一家 CLI 的专属参数名去判引擎，
  // 也不写死某家 CLI。role 为空（旧调用 / 无角色）时 roleEngineOf 回退到 claude，逐字不变。
  const providerId = roleEngineOf(role).providerId;
  // env -u 剥掉 CLAUDE_CODE_*，保证这是个干净的顶层会话（自己的 transcript 落在自己 cwd 的项目目录）
  const clean = CLAUDE_CHILD_ENVS.map((v) => `-u ${v}`).join(" ");
  const envAssign = `OWNWARD_TASK_ID=${shq(taskId)} OWNWARD_PORT=${shq(String(port))} OWNWARD_ADOPT_LAUNCH_ID=${shq(launch.launchId)} OWNWARD_ADOPT_TOKEN_FILE=${shq(launch.tokenFile)}`;
  const cli = providerId;   // 中性引擎族与 Kernel providerId 同名，直接当 CLI 命令名
  if (providerId === "codex" || providerId === "agy" || providerId === "pi") {
    // codex / agy / pi 没有 --append-system-prompt 通道，也不认 Claude Code 的 --settings 钩子：同一份角色记忆拼到 prompt 头。
    // agy 交互续聊用 -i (--prompt-interactive)；pi 用 `--` 隔离正文，避免正文前导 `-` 被当成参数。
    const NL2 = "$'\\n\\n'";   // shell ANSI-C quoting：两个换行
    const prompt = roleContextFile ? `"$(cat ${shq(roleContextFile)})"${NL2}${shq(task)}` : shq(task);
    const flag = providerId === "agy" ? "-i " : providerId === "pi" ? "-- " : "";
    return `cd ${shq(cwd)} && env ${clean} ${envAssign} ${cli} ${flag}${prompt}`;
  }
  let hookArgs = "";
  try { hookArgs = `--settings ${shq(ccHookSettingsFile())} `; } catch { /* 写不了就退回纯文本匹配认领 */ }
  const roleArg = roleContextFile ? `--append-system-prompt "$(cat ${shq(roleContextFile)})" ` : "";
  return `cd ${shq(cwd)} && env ${clean} ${envAssign} ${cli} ${hookArgs}${roleArg}${shq(task)}`;
}

export function buildWindowsTerminalPowerShellCommand(
  cwd: string,
  task: string,
  taskId: string,
  launch: { launchId: string; tokenFile: string } | undefined,
  port: number,
  roleContextFile?: string,
  role?: RoleEngineFields | null,
): string {
  const providerId = roleEngineOf(role).providerId;
  const clearStmts = CLAUDE_CHILD_ENVS.map((v) => `Remove-Item Env:${v} -ErrorAction SilentlyContinue`);
  const envStmts = [
    `$env:OWNWARD_TASK_ID=${quotePowerShellLiteral(taskId)}`,
    `$env:OWNWARD_PORT=${quotePowerShellLiteral(String(port))}`,
    ...(launch?.launchId ? [`$env:OWNWARD_ADOPT_LAUNCH_ID=${quotePowerShellLiteral(launch.launchId)}`] : []),
    ...(launch?.tokenFile ? [`$env:OWNWARD_ADOPT_TOKEN_FILE=${quotePowerShellLiteral(launch.tokenFile)}`] : []),
  ];
  const cdStmt = `Set-Location -LiteralPath ${quotePowerShellLiteral(cwd)}`;
  if (providerId === "codex" || providerId === "agy" || providerId === "pi") {
    const flag = providerId === "agy" ? "-i " : providerId === "pi" ? "-- " : "";
    const promptExpr = roleContextFile
      ? `((Get-Content -Raw -Encoding UTF8 -LiteralPath ${quotePowerShellLiteral(roleContextFile)}) + "\`n\`n" + ${quotePowerShellLiteral(task)})`
      : quotePowerShellLiteral(task);
    return [...clearStmts, ...envStmts, cdStmt, `& ${providerId} ${flag}${promptExpr}`].join("; ");
  }
  const roleExpr = roleContextFile
    ? `--append-system-prompt (Get-Content -Raw -Encoding UTF8 -LiteralPath ${quotePowerShellLiteral(roleContextFile)}) `
    : "";
  return [...clearStmts, ...envStmts, cdStmt, `& ${providerId} ${roleExpr}${quotePowerShellLiteral(task)}`].join("; ");
}

async function launchTerminal(cwd: string, task: string, taskId: string, launch: { launchId: string; tokenFile: string } | undefined, roleContextFile?: string, role?: RoleEngineFields | null) {
  const port = dashboardPort();
  if (process.platform === "win32") {
    const psCmd = buildWindowsTerminalPowerShellCommand(cwd, task, taskId, launch, port, roleContextFile, role);
    if (Bun.which("wt") || Bun.which("wt.exe")) {
      const wt = await run(["wt.exe", "-d", cwd, "powershell.exe", "-NoExit", "-Command", psCmd], { timeoutMs: 15_000 });
      if (wt.code === 0) return;
    }
    const r = await run(["cmd.exe", "/c", "start", "", "powershell.exe", "-NoExit", "-Command", psCmd], { timeoutMs: 15_000 });
    if (r.code !== 0) throw new Error(`Windows 终端拉起失败: ${r.stderr.slice(0, 300)}`);
    return;
  }
  const safeLaunch = launch ?? { launchId: "", tokenFile: "" };
  const shellCmd = buildTerminalShellCommand(cwd, task, taskId, safeLaunch, port, roleContextFile, role);
  const r = await run([
    "osascript",
    "-e", `tell application "Terminal" to activate`,
    "-e", `tell application "Terminal" to do script ${JSON.stringify(shellCmd)}`,
  ], { timeoutMs: 15_000 });
  if (r.code !== 0) throw new Error(`Terminal 拉起失败: ${r.stderr.slice(0, 300)}`);
}

function shq(s: string): string {
  return `'${s.replaceAll("'", `'\\''`)}'`;
}

/** 分叉会话：新开一个任务，带着原任务会话的完整上下文与配置继续；原任务照常可用。
 *  沿用原任务的 cwd（常是同一个 worktree）——两个 agent 会改同一棵树，界面上提示过；
 *  新任务不跑首轮，等用户在新会话里发第一句才真正分叉原生会话。 */
export async function forkTask(originTaskId: string, inheritCodexServiceTier?: "priority" | "default"): Promise<WorkTask> {
  const origin = loadTasks().find((x) => x.id === originTaskId);
  if (!origin) throw new Error("原任务不存在");
  if (origin.workflowAttemptId) throw new Error("流程节点不能分叉");
  if (!origin.engine || origin.mode === "terminal") throw new Error("只有后台引擎会话能分叉");
  const { SessionRepository } = await import("./sessions/repository.ts");
  const session = new SessionRepository(DATA).getByTaskId(originTaskId);
  if (!session) throw new Error("原任务没有会话记录");
  if (!existsSync(session.cwd)) throw new Error(`原工作目录不存在: ${session.cwd}`);
  const id = `${fmt(new Date(), "date").replaceAll("-", "")}-${Math.random().toString(36).slice(2, 6)}`;
  const inheritedModelInput = origin.modelInput || !!origin.shiftJobId || !!origin.automation || origin.kind === "routine";
  const t: WorkTask = {
    id, project: origin.project, projectDir: origin.projectDir, cwd: session.cwd, branch: origin.branch,
    task: `分叉：${(origin.title || origin.task).slice(0, 80)}`, mode: origin.mode, engine: true, kind: "forked", forkOf: origin.id,
    model: session.model, effort: session.effort, extraDirs: session.extraDirs?.length ? [...session.extraDirs] : undefined,
    startHead: origin.startHead, gitIdentity: origin.gitIdentity,
    ...(origin.roleId ? { roleId: origin.roleId } : {}),
    ...(origin.roleName ? { roleName: origin.roleName } : {}),
    ...(origin.roleProject ? { roleProject: origin.roleProject } : {}),
    ...(origin.roleScope !== undefined ? { roleScope: origin.roleScope } : {}),
    ...(inheritedModelInput ? { modelInput: true } : {}),
    startedAt: new Date().toISOString(), status: "exited", exitCode: 0, harvested: true,
  };
  addTask(t);
  const roots = [session.cwd, ...(session.extraDirs ?? []), ...(session.providerHome ? [session.providerHome] : [])];
  try { await (await import("./session-service.ts")).createNewSessionService(roots).fork(originTaskId, { taskId: id, inheritCodexServiceTier }, { roots, access: session.access ?? "workspace" }); }
  catch (error) { removeTask(id); throw error; }
  log(`session forked: [${originTaskId}] → [${id}] ${origin.project}`);
  return t;
}

/** 内部入口（助理观察「采纳」/ 行动卡「一键排查」/ 主助手分派）派后台任务：走与 /api/work 同一道 allowedRoots 闸，
 *  同样缺省由角色接（role 可点名，主助手就是点名派的）。dir 留空 = dispatch.defaults.dir，再退到第一个授权根；
 *  provider/model/permission 都跟随派发默认值（见 defaultDispatchPermission）。 */
/** 默认全放开：显式 safe 才走逐条审批；留空或 bypass 在 allowFullAccess 开启时默认 bypass。 */
export function defaultDispatchPermission(c: { dispatch?: { defaults?: { permission?: unknown } }; architecture?: { allowFullAccess?: unknown } } = cfg): "safe" | "bypass" | undefined {
  const permission = c.dispatch?.defaults?.permission;
  if (permission === "safe") return "safe";
  return c.architecture?.allowFullAccess === true ? "bypass" : undefined;
}
/** 接管（adopt）会话的权限档：和派发同口径——未显式指定 safe 且 allowFullAccess 开着就 full-access，否则 workspace。 */
export function adoptAccess(c: Parameters<typeof defaultDispatchPermission>[0] = cfg): "full-access" | "workspace" {
  return defaultDispatchPermission(c) === "bypass" ? "full-access" : "workspace";
}
export const DISPATCH_TASK_CAPABILITIES = Object.freeze(["tasks", "tasks:full-access"] as const);
export function dispatchEngine(engine?: { provider: NonNullable<WorkOptions["provider"]>; model?: string; effort?: string }) {
  return engine && { provider: engine.provider, model: engine.model ?? "", effort: engine.effort ?? "" };
}

export async function dispatchTask(input: { dir?: string; prompt: string; role?: string; provider?: WorkOptions["provider"]; model?: string; effort?: string; images?: { media_type: string; data: string }[]; uploadScope?: string; mainRequestId?: string; modelInput?: boolean; permission?: "safe"; isolateNonGit?: boolean; confirmedScope?: WorkOptions["confirmedScope"]; ordinary?: boolean; externalRequest?: boolean; dispatchQueueId?: string; shiftJobId?: string; shiftRunId?: string }): Promise<WorkTask> {
  const roots: string[] = Array.isArray(cfg.architecture?.allowedRoots) ? cfg.architecture.allowedRoots.filter((x: unknown): x is string => typeof x === "string" && !!x.trim()) : [];
  const d = cfg.dispatch?.defaults || {}, pick = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
  const dir = pick(input.dir) || pick(d.dir) || roots[0];
  if (!dir) throw Object.assign(new Error("没有可派发的目录：设置页填「派发默认值」目录，或在 config.json 配 architecture.allowedRoots"), { code: "DISPATCH_DIR_MISSING" });
  const explicitProvider = pick(input.provider);
  const provider = explicitProvider && ["claude", "codex", "codebuddy", "agy", "pi"].includes(explicitProvider) ? (explicitProvider as WorkOptions["provider"]) : undefined;
  const { scopedTasks } = await import("./dev-routes.ts");
  const permission = input.permission ?? defaultDispatchPermission();
  return await scopedTasks(roots, DISPATCH_TASK_CAPABILITIES, { isolateNonGit: input.isolateNonGit, confirmedScope: input.confirmedScope, ordinary: input.ordinary, externalRequest: input.externalRequest, dispatchQueueId: input.dispatchQueueId, shiftJobId: input.shiftJobId, shiftRunId: input.shiftRunId }).startWork({ dir, task: input.prompt, bg: true, ...(provider ? { provider } : {}), model: input.model, effort: input.effort, ...(permission ? { permission } : {}), ...(input.role ? { role: input.role } : {}), ...(input.images?.length ? { images: input.images } : {}), ...(input.uploadScope ? { uploadScope: input.uploadScope } : {}), ...(input.mainRequestId ? { mainRequestId: input.mainRequestId, modelInput: input.modelInput } : {}) }) as WorkTask;
}

function isCompactCommand(
  commandId: string,
  bridgeByCommand: ReadonlyMap<string, string | undefined>,
  getCommandJournal: () => RunnerCommandJournal | null,
): boolean {
  const mutationId = bridgeByCommand.get(commandId);
  if (mutationId?.startsWith("compact:")) return true;
  if (mutationId?.startsWith("dispatch:")) return false;
  try {
    const journal = getCommandJournal();
    const record = journal?.find(commandId);
    const raw = record ? journal!.readInput(record) : undefined;
    if (!raw) return false;
    const parsed = JSON.parse(raw);
    const text = typeof parsed?.text === "string" ? parsed.text.trim() : "";
    const images = Array.isArray(parsed?.images) ? parsed.images : [];
    return !images.length && /^\/compact(?:\s|$)/.test(text);
  } catch {
    return false;
  }
}

/** 检查 bg 任务日志里的退出标记，返回状态刚变化的任务。
 *  /compact 维护轮（自动 compact:* 或手动无图 /compact）不视为业务轮次：不刷新 endedAt / exitCode，不重跑 flight / harvest。 */
export function reapExitedAt(dataRoot = DATA): WorkTask[] {
  const tasks = loadTasksAt(dataRoot);
  const changed: WorkTask[] = [];
  const patches = new Map<string, Partial<WorkTask>>();
  const patchGuards = new Map<string, { commandId: string; runId: string }>();
  const runsByTask = new Map<string, ReturnType<typeof reduceRuns>[number][]>();
  try {
    for (const run of reduceRuns(readRunJournalStrictIndexed(dataRoot))) {
      const list = runsByTask.get(run.taskId);
      if (list) list.push(run);
      else runsByTask.set(run.taskId, [run]);
    }
    for (const list of runsByTask.values()) list.sort((a, b) => b.firstSequence - a.firstSequence);
  } catch (error) {
    // 损坏 journal 必须 fail closed：不猜退出码、不把任务误报完成。
    log(`reap: Runner run journal unavailable: ${error instanceof Error ? error.message : String(error)}`);
  }
  let bridgeByCommand: Map<string, string | undefined> | null = null;
  const loadBridge = () => {
    if (bridgeByCommand) return bridgeByCommand;
    bridgeByCommand = new Map();
    try {
      for (const c of new SessionRunnerBridgeStore(dataRoot).list()) bridgeByCommand.set(c.commandId, c.clientMutationId);
    } catch { /* 无 bridge 文件或单元测试只写 runs.jsonl 时忽略 */ }
    return bridgeByCommand;
  };
  let commandJournal: RunnerCommandJournal | null | undefined;
  const getCommandJournal = () => {
    if (commandJournal !== undefined) return commandJournal;
    commandJournal = existsSync(join(dataRoot, "runner", "commands.jsonl")) ? new RunnerCommandJournal(dataRoot) : null;
    return commandJournal;
  };
  const latestBusinessRun = (t: WorkTask): ReturnType<typeof reduceRuns>[number] | undefined => {
    const runs = runsByTask.get(t.id);
    if (!runs?.length) return undefined;
    const bridge = loadBridge();
    for (const run of runs) {
      // 已经与任务当前记录的业务 run 对齐且处于退出态时，无需再读盘判 compact
      if (t.status !== "running" && t.commandId === run.commandId && t.runId === run.runId) return run;
      if (isCompactCommand(run.commandId, bridge, getCommandJournal)) continue;
      return run;
    }
    return undefined;
  };
  for (const t of tasks) {
    if (t.mode === "terminal") continue;
    const runner = t.engine ? latestBusinessRun(t) : undefined;
    const newerRunner = !!(t.engine && runner && (t.commandId !== runner.commandId || t.runId !== runner.runId));
    if (t.status !== "running" && !newerRunner) continue;
    if (t.engine && runner?.status === "unknown_outcome") {
      // Unknown is evidence of uncertainty, never evidence that the business task ended.
      // Keep it out of daemon's terminal/flight/harvest pipeline until a later query
      // proves a real terminal or the owner explicitly settles it.
      if (!t.uncertain || t.commandId !== runner.commandId || t.runId !== runner.runId) { const patch = runnerTaskPatch(runner)!; Object.assign(t, patch); patches.set(t.id, patch); patchGuards.set(t.id, { commandId: runner.commandId, runId: runner.runId }); }
      openAction({ id: `runner-uncertain:${t.id}:${runner.commandId}`, kind: "decide", source: "runner", title: `任务结果待确认：${t.title || t.task.slice(0, 50)}`, reason: `Runner 无法证明 command ${runner.commandId} 的最终结果，请核查本轮并查看任务产出。`, ref: { task_id: t.id, note: `command:${runner.commandId}` } });
      continue;
    }
    if (t.engine && runner && ["completed", "failed", "interrupted"].includes(runner.status)) {
      const patch = runnerTaskPatch(runner)!; Object.assign(t, patch);
      patches.set(t.id, patch);
      patchGuards.set(t.id, { commandId: runner.commandId, runId: runner.runId });
      changed.push(t);
      continue;
    }
    if (!t.logFile) continue;
    if (!existsSync(t.logFile)) continue;
    const tail = readFileSync(t.logFile, "utf8").slice(-2000);
    const m = tail.match(/OWNWARD_EXIT:(\d+)/);
    if (m) {
      t.status = "exited";
      t.exitCode = parseInt(m[1], 10);
      t.endedAt = new Date().toISOString();
      patches.set(t.id, { status: t.status, exitCode: t.exitCode, endedAt: t.endedAt });
      changed.push(t);
    } else if (!t.engine && t.pid && !pidAlive(t.pid)) {
      // 仅旧式 nohup 任务：进程死了却没留退出标记（nohup 组被 daemon 重启连坐杀掉、或异常死亡）→
      // 别让任务永远挂 running（血泪：codex-bg 任务挂了 17 小时「运行中」）。
      // Runner 引擎任务不走 pid 推断；它们只由上面的 durable Run terminal 收敛。
      t.status = "exited";
      t.exitCode = 1;
      t.endedAt = new Date().toISOString();
      patches.set(t.id, { status: t.status, exitCode: t.exitCode, endedAt: t.endedAt });
      changed.push(t);
      log(`reap: [${t.id}] 进程 ${t.pid} 已消失且无退出标记，按异常退出收敛`);
    }
  }
  const applied = commitTaskPatchesAt(dataRoot, patches, patchGuards);
  return changed.filter((task) => applied.has(task.id));
}

export function reapExited(): WorkTask[] {
  return reapExitedAt(DATA);
}
