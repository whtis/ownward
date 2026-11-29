// 编码流水线的推进器（纯逻辑在 pipeline.ts）。daemon 每 10 秒扫一遍在跑的流水线：
//   一段的命令到终态 → 读结果块（自测看 verify 记录）→ 引擎重放路线脚本（pipeline-engine.ts planNext）→ 开下一段 / 交付 / 停下等人。
// 每一步先落盘再动手：开一段之前先把 run（含 mutationId）写进任务，崩溃重启后按 mutationId 查得回来，不会重发。
// 交付（推分支、开 PR、合 integration）由 Kernel 自己做，不经模型；目标是受保护分支的一律不做，停下等人。
// Kernel 段（verify / ship / ci / stage，见 runGate）也在这里跑：长命令（verify 20 分钟、预发布 30 分钟）在后台跑，
// sweep 每 10 秒来看一眼，不堵别的流水线；CI 每次 sweep 查一次 PR 的检查，不在这里等。
import { spawn } from "child_process";
import { mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { DATA, cfg, log, run as runCmd, type RunResult } from "./util.ts";
import { loadTasks, updateTask, type WorkTask } from "./dispatch.ts";
import { judgeCommandDetail, realCommandDeps, type CommandDeps } from "./command-report.ts";
import { wrapDecisions } from "./kernel/approval/notice-envelope.ts";
import { noticeTime, recordNotice, type NoticeSource } from "./kernel/approval/notices.ts";
import { takeTurnNotices, type TurnNotices } from "./kernel/sessions/turn-notices.ts";
import { planNext, stageLabel } from "./pipeline-engine.ts";
import { AGENT_STAGES, CHAT_NOTICE, PIPELINE_DEFAULTS, acceptanceOf, chatsInSession, currentRun, gateCommand, isGate, needsPlanReview, parseStageResult, pipelineConfig, promptContext, releaseProgress, reopenForFollowUp, sinceFollowUp, stagePrompt, stageSummary, testVerdict, type AgentStage, type FollowUp, type GateStage, type PipelineConf, type PipelineState, type StageConf, type StageRun } from "./pipeline.ts";
import type { CheckRollup } from "./github-pr.ts";

const START_ATTEMPTS = 5;
/** failed = 试着合 integration 但没合成（合并失败 / 冲突 / 推不上 / 出错）：和「设定上就不合」分开，前者停下等人 */
export interface ShipResult { ok: boolean; note: string; prUrl?: string; base?: string; integrated?: boolean; nothing?: boolean; headSha?: string; failed?: boolean }
/** verify / 预发布命令跑完：退出码（null = 没跑起来）和输出 */
export interface ExecResult { code: number | null; output: string }
export interface PipelineIO {
  deps: CommandDeps;
  /** 清上下文、换模型、发这一段的指令（同一个会话）。sc = 这一段用的模型 / 深度 */
  start(t: WorkTask, stage: AgentStage, sc: StageConf, text: string, mutationId: string): Promise<void>;
  /** 评审段配了 codex：一次性只读的 codex exec 审改动，返回它最后一条回复。出错抛（调用方这一轮换回 Claude） */
  review(t: WorkTask, sc: StageConf, text: string): Promise<string>;
  /** 老路线的交付（这一轮没跑过 verify 就到了交付）：一口气推分支 / 开 PR / 合 integration */
  ship(t: WorkTask, conf: PipelineConf, p: PipelineState): Promise<ShipResult>;
  /** ship 段：推分支 + 开 PR（不合） */
  push(t: WorkTask, conf: PipelineConf, p: PipelineState): Promise<ShipResult>;
  /** stage 段开头：把任务分支合进 integration（p.prUrl / p.base 是 ship 段开的 PR） */
  integrate(t: WorkTask, conf: PipelineConf, p: PipelineState): Promise<ShipResult>;
  /** ci 段：查一次 PR 的检查（不等），带上 PR 现在的 head 提交。查不到抛错（这一次当还在跑） */
  checks(t: WorkTask, prUrl: string): Promise<CheckRollup & { headSha?: string }>;
  /** verify / stage 段：在任务 worktree 里跑一条 shell 命令（清掉会让 Ownward 自己的测试碰真实数据的环境变量）。
   *  独立进程组起，超时杀整个组；起来了同步回调 onSpawn(进程组 id)，runner 记进这一段，daemon 重启后先杀掉再重跑 */
  exec(t: WorkTask, command: string, timeoutMs: number, onSpawn?: (pgid: number) => void): Promise<ExecResult>;
  /** 杀掉一个进程组（daemon 重启前起的闸命令可能还活着）。尽力而为，不抛 */
  killGroup(pgid: number): void;
  /** 任务起点（startHead）的仓库根有没有 verify.sh：verify 没登记命令时认它。模型自己新建的不算（不能让改动自己决定跑什么） */
  hasVerifySh(t: WorkTask): Promise<boolean>;
  /** 待上线 / 停下等人：开 Action + 通知（只一次，靠 Action id 幂等） */
  announce(t: WorkTask, p: PipelineState): void;
  save(t: WorkTask, p: PipelineState): void;
  now(): number;
  /** 用户的决定（V3 P1.3）存在哪个数据根，默认 DATA；测试给临时根 */
  noticesRoot?: string;
}

const title = (t: WorkTask) => (t.title || t.task.split("\n")[0]).slice(0, 72);

/** 推进一个任务的流水线一步。返回是否有变化（测试用） */
export async function advancePipeline(t: WorkTask, conf: PipelineConf, io: PipelineIO): Promise<boolean> {
  const p = t.pipeline;
  if (!p || p.status !== "running") return false;
  const cur = currentRun(p);
  if (!cur) return false;
  const now = io.now(), iso = new Date(now).toISOString();
  const persist = () => io.save(t, p);

  // 老路线的交付段（这一轮没有 verify 记录）：Kernel 一口气推分支 / 开 PR / 合 integration，直接到待上线
  if (cur.stage === "ship" && !cur.endedAt && legacyShip(p)) {
    const r = await io.ship(t, conf, p).catch((e) => ({ ok: false, note: `交付出错：${String(e?.message ?? e).slice(0, 300)}` }) as ShipResult);
    Object.assign(cur, { endedAt: new Date(io.now()).toISOString(), outcome: r.ok ? "done" : "failed", summary: r.note });
    if (!r.ok) { Object.assign(p, { status: "waiting", note: r.note }); persist(); io.announce(t, p); return true; }
    Object.assign(p, { prUrl: r.prUrl, base: r.base, integrated: r.integrated, ...(r.headSha ? { headSha: r.headSha } : {}), reached: [] });
    p.runs.push({ stage: "release", n: 1, startedAt: iso, endedAt: iso, outcome: "done", summary: r.note });
    Object.assign(p, { status: "done", note: r.nothing ? "没有改动，不用上线" : `已到待上线：${r.note}` });
    persist(); io.announce(t, p); return true;
  }
  if (!cur.endedAt && isGate(cur.stage)) return runGate(t, p, cur, conf, io, persist);
  if (cur.endedAt || !AGENT_STAGES.includes(cur.stage as AgentStage)) return false;

  // 评审段配了 codex：还没发出去时定下由谁审（已经发给 Claude 的不改）
  if (cur.stage === "review" && !cur.provider && cur.sent !== true && conf.stages.review.provider === "codex") cur.provider = "codex";
  if (cur.provider === "codex") return externalReview(t, p, cur, conf, io, persist);

  // 这一段还没发出去（刚开、或上次发送失败）：发
  if (!cur.mutationId || cur.sent !== true) {
    const mutationId = cur.mutationId ?? `pipeline:${t.id}:${p.runs.length}`;
    cur.mutationId = mutationId; persist();
    // 用户的决定（重来 / 补的话 / 拒绝理由…）拼在这一段指令最前面，消费绑这一段的 mutationId：
    // 发送被拒就退回，结果未知就留着——下一次按同一个 mutationId 重发时原样再带（不多不少）。
    // 不走 promptContext 的 note：note 驱动「修改段要处理什么」（评审 / 自测 / 没认出），重来时还会原样抄进新一段
    const notes = takeTurnNotices(io.noticesRoot ?? DATA, { taskIds: [t.id] }, "", { mutationId });
    try {
      const prompt = stagePrompt(cur.stage as AgentStage, promptContext(p, t, cur.note));
      const text = notes ? wrapDecisions(notes.notices.map((n) => n.text), prompt) : prompt;
      await io.start(t, cur.stage as AgentStage, stageConfOf(cur, conf, p), text, mutationId);
      cur.sent = true; cur.startedAt = new Date(io.now()).toISOString(); persist(); return true;
    } catch (e: any) {
      if (e?.outcomeUnknown === true) { cur.sent = true; persist(); return true; }   // 可能已经发出去了：按 mutationId 等结果，不重发
      notes?.release(String(e?.code || "PIPELINE_START_FAILED"));
      const attempts = (cur.attempts ?? 0) + 1; cur.attempts = attempts;
      const give = attempts >= START_ATTEMPTS;
      if (give) Object.assign(p, { status: "waiting", note: `「${stageLabel(cur.stage)}」发不出去：${String(e?.message ?? e).slice(0, 200)}` });
      persist(); if (give) io.announce(t, p); return true;
    }
  }

  // 等这一段的命令到终态
  const d = await judgeCommandDetail(io.deps, t, cur.mutationId, now - (Date.parse(cur.startedAt) || now));
  if (!d) return false;
  const verdict = cur.stage === "test" ? testVerdict(d.window.flatMap((m) => (m.verify ? [m.verify] : []))) : undefined;
  const parsed = parseStageResult(d.finalText);
  // 自测的 verdict 只认 Kernel 从退出码认出来的：模型自己在结果块里写的 verdict 不算（路线脚本读的是 data.verdict）
  Object.assign(cur, { outcome: d.outcome, data: verdict ? { ...(parsed ?? {}), verdict } : cur.stage === "test" && parsed ? { ...parsed, verdict: undefined } : parsed });
  return settle(t, p, cur, conf, io, d.finalText || d.report);
}

/** 这一段用的模型 / 深度：评审本该 codex 审、这一轮换回 Claude 时用 Claude 的缺省，不能把 codex 的模型名发给 Claude 会话 */
export function stageConfOf(cur: StageRun, conf: PipelineConf, p?: PipelineState): StageConf {
  const sc = conf.stages[cur.stage as AgentStage];
  const base = cur.stage === "review" && cur.provider === "claude" && sc.provider === "codex" ? { ...PIPELINE_DEFAULTS.stages.review } : sc;
  // 路线覆盖「实现」：do（调研思考）用 routes.do，simple 用 routes.simple；code 路线的实现按阶段配置
  const route = cur.stage === "implement" && (p?.route === "do" || p?.route === "simple") ? conf.routes[p.route] : undefined;
  const merged: StageConf = route ? { ...base, ...route } : base;
  // 思考深度随复杂度：只管 code 路线的方案 / 方案评审 / 实现 / 修改 / 评审，且那一段自己没写 effort
  if (!merged.effort && p?.route === "code" && p.complexity && ["plan", "planReview", "implement", "fix", "review"].includes(cur.stage) && merged.provider !== "codex") return { ...merged, effort: conf.complexityEffort[p.complexity] };
  return merged;
}

/** 一段有了结果（outcome / data 已填）之后：收尾这一段、问引擎下一步（重放路线脚本） */
async function settle(t: WorkTask, p: PipelineState, cur: StageRun, conf: PipelineConf, io: PipelineIO, text: string): Promise<boolean> {
  const iso = new Date(io.now()).toISOString(), persist = () => io.save(t, p);
  Object.assign(cur, { endedAt: iso, summary: stageSummary(text, cur.stage === "triage" || (cur.stage === "implement" && p.route === "do") ? 6000 : 1500) });
  // 看门狗打断的（卡住了）：重跑这一段一次；同一段第二次还卡就停下等人
  if (cur.outcome === "interrupted" && cur.watchdogRetry) {
    const again = p.runs.filter((r) => r.stage === cur.stage && r.watchdogRetry).length;
    if (again >= 2) { Object.assign(p, { status: "waiting", note: `「${stageLabel(cur.stage)}」两次都卡住了，停下等你` }); persist(); io.announce(t, p); return true; }
    const model = stageConfOf(cur, conf, p).model;
    p.runs.push({ stage: cur.stage, n: p.runs.filter((r) => r.stage === cur.stage).length + 1, startedAt: iso, note: cur.note ? `${cur.note}；上一次卡住了，看门狗让这一段重来` : "上一次卡住了，看门狗让这一段重来", ...(model ? { model } : {}), ...(cur.followUp ? { followUp: cur.followUp } : {}) });
    persist(); return true;
  }
  if (cur.stage === "triage" && cur.data?.route) p.route = cur.data.route;
  if (cur.stage === "triage" && ["low", "medium", "high"].includes(cur.data?.complexity)) p.complexity = cur.data.complexity;
  // 要不要审方案在方案段收尾时定下、记进这一段的结果：重放只读记下的值，事后改 planReviewMinFiles / skip 不会让在跑的线对不上记录
  if (cur.stage === "plan" && cur.outcome === "done" && cur.data && typeof cur.data === "object") cur.data.reviewPlan = !cur.note?.startsWith("方案评审") && needsPlanReview(cur.data, conf);
  // 跳不跳过方案 / 评审也在这时定下记进结果（同一个道理：设置页改了 skip，在跑的线重放只读记下的值，不会对不上记录）
  if (cur.stage === "triage" && cur.outcome === "done" && cur.data && typeof cur.data === "object") cur.data.skipPlan = conf.skip.includes("plan");
  if (cur.stage === "test" && cur.outcome === "done" && cur.data && typeof cur.data === "object") cur.data.skipReview = conf.skip.includes("review");
  const next = await planNext(p.runs, conf);
  if (next.kind === "stop" || next.kind === "done") { Object.assign(p, { status: next.status, note: next.note }); persist(); if (next.status !== "answered") io.announce(t, p); return true; }
  if (next.kind === "ship") {
    // 这一轮跑过 verify：闸都过了，收尾进待上线。没跑过（老路线 / 老脚本）：开一段老的交付，推分支 / PR / 合 integration 一口气做
    if (!legacyShip(p)) return finish(t, p, io, iso);
    p.runs.push({ stage: "ship", n: p.runs.filter((r) => r.stage === "ship").length + 1, startedAt: iso }); persist(); return true;
  }
  const model = isGate(next.stage) ? undefined : stageConfOf({ stage: next.stage } as StageRun, conf, p).model, note = next.opts.note;
  p.runs.push({ stage: next.stage, n: p.runs.filter((r) => r.stage === next.stage).length + 1, startedAt: iso, ...(model ? { model } : {}), ...(note ? { note } : {}) });
  persist(); return true;
}

// ---- Kernel 段：verify / 推分支开 PR / CI / 合 integration + 预发布 ----
/** 这一轮（最近一次追加起）没有 verify 记录就到了交付：老路线（V3 闸之前的记录、或没写 verify 的路线脚本） */
const legacyShip = (p: PipelineState) => !sinceFollowUp(p).some((r) => r.stage === "verify");
export const VERIFY_TIMEOUT_MS = 20 * 60_000, STAGE_TIMEOUT_MS = 30 * 60_000, CI_WAIT_MS = 60 * 60_000;
/** 推完分支 GitHub 要几秒到几十秒才建出 check suite：这段时间里「没有任何检查」不能当成仓库没配 CI，宽限这么久还没有才认 */
export const CI_NONE_GRACE_MS = 5 * 60_000;
const TAIL_LINES = 60;
const tailOf = (text: string) => { const lines = text.replace(/\s+$/, "").split("\n"); return lines.slice(-TAIL_LINES).join("\n").slice(-8000); };
// 命令在 daemon 内存里跑，sweep 来看有没有结果；daemon 重启丢了在跑的命令：先杀掉记下的进程组，再重新起一次
// （verify 重跑无害；预发布已合进去的不再合，只重跑命令）
const gateJobs = new Map<string, { done: boolean; command: string; pgid?: number; result?: ExecResult }>();
/** 同一个项目同一时间只跑一个预发布命令（两个任务同时部署同一个预发布环境会互相踩）：项目 → 占着的那一段的 mutationId */
const stageLocks = new Map<string, string>();
/** 一段 Kernel 段推进一步。返回是否有变化 */
async function runGate(t: WorkTask, p: PipelineState, cur: StageRun, conf: PipelineConf, io: PipelineIO, persist: () => void): Promise<boolean> {
  const now = io.now(), stage = cur.stage as GateStage;
  const end = (data: Record<string, unknown>, summary: string) => { Object.assign(cur, { outcome: "done", data }); return settle(t, p, cur, conf, io, summary); };
  const halt = (summary: string, note = summary) => {
    Object.assign(cur, { endedAt: new Date(now).toISOString(), outcome: "failed", summary });
    Object.assign(p, { status: "waiting", note }); persist(); io.announce(t, p); return true;
  };
  if (!cur.mutationId) { cur.mutationId = `pipeline:${t.id}:${p.runs.length}`; cur.sent = true; cur.startedAt = new Date(now).toISOString(); persist(); }
  const since = now - (Date.parse(cur.startedAt) || now);
  switch (stage) {
    case "ship": {
      const r = await io.push(t, conf, p).catch((e) => ({ ok: false, note: `推分支 / 开 PR 出错：${String(e?.message ?? e).slice(0, 300)}` }) as ShipResult);
      if (!r.ok) return halt(r.note);
      // 每次推分支都是一次新的交付：上一轮合进去过（追加之后重新入线）也要重新合
      // headSha 跟着这次推的走：没拿到就清空，别拿上一轮的提交号去比 CI 的 headRefOid
      Object.assign(p, { prUrl: r.prUrl, base: r.base, integrated: false, headSha: r.headSha });
      return end({ ...(r.prUrl ? { prUrl: r.prUrl } : {}), ...(r.base ? { base: r.base } : {}), ...(r.nothing ? { nothing: true } : {}) }, r.note);
    }
    case "ci": {
      if (!p.prUrl) return end({ state: "none" }, "没有 PR（远端不是 GitHub），不等 CI");
      const read = await io.checks(t, p.prUrl).catch((e) => { log(`pipeline [${t.id}] 查 CI 没成：${String(e?.message ?? e).slice(0, 200)}`); return null; });
      let state = read?.state ?? "pending";
      // PR 的 head 还没指到这次推的提交：读到的是上一次的结果，当还在跑
      if (read && p.headSha && read.headSha !== p.headSha) state = "pending";
      // 刚推完 GitHub 还没建出检查：宽限一会儿再认「没有检查」
      if (state === "none" && since < CI_NONE_GRACE_MS) state = "pending";
      if (read && state !== "pending") {
        const summary = state === "pass" ? "CI 全过" : state === "none" ? "这个 PR 没有检查（仓库没配 CI）" : `CI 没过：${read.failed.join("、")}`;
        return end({ state, url: p.prUrl, ...(state === "fail" ? { failed: read.failed } : {}) }, summary);
      }
      if (since < CI_WAIT_MS) return false;
      return halt(`CI 等了 ${CI_WAIT_MS / 60_000} 分钟还没出结果`, `CI 等了 ${CI_WAIT_MS / 60_000} 分钟还没出结果（${p.prUrl}），去 PR 上看看；从这一段重来会接着等`);
    }
    case "verify": case "stage": {
      const mid = cur.mutationId!, ms = stage === "verify" ? VERIFY_TIMEOUT_MS : STAGE_TIMEOUT_MS, lockKey = t.project ?? "";
      const job = gateJobs.get(mid);
      if (!job) {
        // 记录里有进程组、内存里没有这个 job：daemon 重启前起的命令。还在超时窗口里就先杀掉整组（窗口外的进程组号可能已经被别的进程复用了，不碰）
        if (cur.pgid) { if (since < ms + 10 * 60_000) io.killGroup(cur.pgid); delete cur.pgid; persist(); }
        if (stage === "stage") { const holder = stageLocks.get(lockKey); if (holder && holder !== mid) return false; }   // 同项目别的任务在跑预发布：等下一轮
        if (stage === "stage" && !p.integrated) {
          // 先合 integration。合过了（重来 / daemon 重启）不再合。设定上不合（不自动合 / 目标不是 integration / 受保护）→ 不跑预发布；
          // 试了没合成（冲突、合并失败、推不上、出错）→ 停下等人，不能当「不适用」放过去
          const m = await io.integrate(t, conf, p).catch((e) => ({ ok: true, integrated: false, failed: true, note: `合 integration 出错：${String(e?.message ?? e).slice(0, 300)}` }) as ShipResult);
          Object.assign(p, { integrated: !!m.integrated, ...(m.base ? { base: m.base } : {}) });
          cur.summary = m.note; persist();
          if (m.failed) return halt(m.note, `${m.note}，停下等你；处理好之后从这一段重来`);
          if (!m.integrated) return end({ skipped: true, reason: "没合进 integration，不跑预发布" }, `${m.note}；没合进 integration，不跑预发布`);
        }
        const g = gateCommand(conf, stage, t, stage === "verify" && (await io.hasVerifySh(t).catch(() => false)));
        if (!g) {
          const reason = stage === "verify" ? "项目没有登记 verify 命令" : "项目没有登记预发布命令";
          return end({ skipped: true, reason }, [cur.summary, reason].filter(Boolean).join("；"));
        }
        if ("error" in g) return halt(g.error, `${stage === "verify" ? "verify" : "预发布"}没法跑：${g.error}`);
        const j: { done: boolean; command: string; pgid?: number; result?: ExecResult } = { done: false, command: g.command };
        gateJobs.set(mid, j);
        if (stage === "stage") stageLocks.set(lockKey, mid);
        const finish = (r: ExecResult) => { j.result = r; j.done = true; if (stageLocks.get(lockKey) === mid) stageLocks.delete(lockKey); };
        io.exec(t, g.command, ms, (pgid) => { j.pgid = pgid; }).then(finish, (e) => finish({ code: null, output: String(e?.message ?? e).slice(0, 2000) }));
        if (j.pgid) cur.pgid = j.pgid;
        persist(); return true;
      }
      if (!job.done) { if (job.pgid && cur.pgid !== job.pgid) { cur.pgid = job.pgid; persist(); return true; } return false; }
      gateJobs.delete(mid);
      delete cur.pgid;
      const command = job.command, r = job.result ?? { code: null, output: "" };
      const passed = r.code === 0;
      const tail = tailOf(r.output) + (r.code === 124 ? `\n（超过 ${ms / 60_000} 分钟没跑完，整组进程已停掉）` : "");
      const what = stage === "verify" ? "verify" : "预发布";
      const line = passed ? `${what}通过（${command}）` : `${what}没过（${command}${r.code === null ? " 没跑起来" : ` 退出码 ${r.code}`}）`;
      return end({ passed, command, exitCode: r.code, tail }, [stage === "stage" ? cur.summary : "", line].filter(Boolean).join("；"));
    }
  }
}
/** 闸都过了（或没东西可推）：收尾进待上线 */
function finish(t: WorkTask, p: PipelineState, io: PipelineIO, iso: string): boolean {
  const lap = sinceFollowUp(p), last = (s: string) => [...lap].reverse().find((r) => r.stage === s && r.outcome === "done");
  const ship = last("ship"), stage = last("stage");
  const note = [ship?.summary, stage?.summary].filter(Boolean).join("；");
  p.runs.push({ stage: "release", n: p.runs.filter((r) => r.stage === "release").length + 1, startedAt: iso, endedAt: iso, outcome: "done", summary: note });
  Object.assign(p, { status: "done", note: ship?.data?.nothing ? "没有改动，不用上线" : `已到待上线：${note}`, reached: [] });
  io.save(t, p); io.announce(t, p); return true;
}

// ---- codex 评审 ----
// 进程在 daemon 内存里跑，sweep 每 10 秒来看一眼有没有结果。daemon 重启丢了在审的进程：重新起一次。
// codex 审不了（没装、没登录、额度、超时、输出里没有结果块）：这一轮换回任务会话里的 Claude 审，不卡住流水线。
const reviews = new Map<string, { done: boolean; text?: string; error?: string }>();
const reviewNotes = new Map<string, TurnNotices>();
const looseJson = (text: string): any => { const a = text.indexOf("{"), b = text.lastIndexOf("}"); if (a < 0 || b <= a) return null; try { const v = JSON.parse(text.slice(a, b + 1)); return v && typeof v === "object" ? v : null; } catch { return null; } };
async function externalReview(t: WorkTask, p: PipelineState, cur: StageRun, conf: PipelineConf, io: PipelineIO, persist: () => void): Promise<boolean> {
  const sc = conf.stages.review;
  const mid = cur.mutationId ?? `pipeline:${t.id}:${p.runs.length}`;
  const job = reviews.get(mid);
  if (!job) {
    const j: { done: boolean; text?: string; error?: string } = { done: false };
    reviews.set(mid, j);
    Object.assign(cur, { mutationId: mid, sent: true, startedAt: new Date(io.now()).toISOString(), model: sc.model ? `codex · ${sc.model}` : "codex" });
    persist();
    // Codex 评审不经会话：用户的决定在这里取、绑 mutationId；审不成换回 Claude 时退回，让那一轮带上
    const notes = takeTurnNotices(io.noticesRoot ?? DATA, { taskIds: [t.id] }, "", { mutationId: mid });
    const prompt = stagePrompt("review", promptContext(p, t, cur.note)), text = notes ? wrapDecisions(notes.notices.map((n) => n.text), prompt) : prompt;
    if (notes) reviewNotes.set(mid, notes);
    io.review(t, sc, text).then((x) => { j.text = x; j.done = true; }, (e) => { j.error = String(e?.message ?? e).slice(0, 300); j.done = true; });
    return true;
  }
  if (!job.done) return false;
  reviews.delete(mid);
  const notes = reviewNotes.get(mid); reviewNotes.delete(mid);
  // 只认评审结论的样子：回复里顺带引了一段别的 JSON（配置、接口返回）不能当结论，否则会停在「认不出的结论」而不是换 Claude
  const raw = job.error === undefined ? parseStageResult(job.text ?? "") ?? looseJson(job.text ?? "") : null;
  const data = raw && (raw.verdict === "pass" || raw.verdict === "changes") ? raw : null;
  if (!data) {
    const why = job.error ?? "回复里没有结果块";
    log(`pipeline [${t.id}] codex 评审没成：${why}，这一轮换 Claude 审`);
    notes?.release("CODEX_REVIEW_FAILED");
    Object.assign(cur, { provider: "claude", sent: false, mutationId: `${mid}:claude`, model: PIPELINE_DEFAULTS.stages.review.model, note: `${cur.note ? `${cur.note}；` : ""}Codex 审不了（${why.slice(0, 160)}），这一轮换 Claude 审` });
    persist(); return true;
  }
  Object.assign(cur, { outcome: "done", data });
  return settle(t, p, cur, conf, io, job.text ?? "");
}

let sweeping = false;
export async function sweepPipelines(io?: PipelineIO): Promise<number> {
  if (sweeping) return 0;
  const tasks = loadTasks().filter((t) => t.pipeline?.status === "running");
  if (!tasks.length) return 0;
  sweeping = true;
  let n = 0;
  try {
    const conf = pipelineConfig(cfg.pipeline?.coding), real = io ?? await realIO();
    // 一轮里一个任务最多推两步：段结束 → 发下一段，不让一个任务把整轮占满
    for (const t of tasks) for (let i = 0; i < 2; i++) { const fresh = loadTasks().find((x) => x.id === t.id); if (!fresh || !(await advancePipeline(fresh, conf, real).catch((e) => { log(`pipeline [${t.id}]: ${e}`); return false; }))) break; n++; }
  } finally { sweeping = false; }
  return n;
}

/** 停下的流水线从当前这一段重来（人点「继续」）。交付段失败就重新交付 */
export function retryPipeline(taskId: string, opts: { reason?: string; source?: NoticeSource } = {}): { ok: boolean; msg: string } {
  const t = loadTasks().find((x) => x.id === taskId), p = t?.pipeline;
  if (!t || !p) return { ok: false, msg: "这个任务没有流水线" };
  if (p.status !== "waiting" && p.status !== "stopped") return { ok: false, msg: "流水线没有停着，不用继续" };
  const cur = currentRun(p);
  if (!cur || cur.stage === "release") return { ok: false, msg: "已经走完了" };
  const conf = pipelineConfig(cfg.pipeline?.coding), stage = cur.stage, iso = new Date().toISOString();
  const model = isGate(stage) ? undefined : stageConfOf({ stage } as StageRun, conf, p).model;
  p.runs.push({ stage, n: p.runs.filter((r) => r.stage === stage).length + 1, startedAt: iso, ...(model ? { model } : {}), ...(cur.note ? { note: cur.note } : {}) });
  Object.assign(p, { status: "running", note: undefined });
  updateTask(taskId, { pipeline: p });
  // 人的决定要进记录，并在下一段开头告诉 agent（这一段是 Kernel 段的话由 Kernel 自己做，留给之后第一段 agent 的指令）
  const reason = String(opts.reason ?? "").trim().slice(0, 500);
  recordNotice({ taskId, kind: "retry", source: opts.source ?? "web", text: `用户在 ${noticeTime(Date.now())} 让「${stageLabel(stage)}」这一段从头重来${reason ? `：${reason}` : ""}` });
  return { ok: true, msg: `从「${stageLabel(stage)}」重来` };
}

// ---- 追加的话 / 上线 ----
export class PipelineFollowUpError extends Error { readonly code = "PIPELINE_RELEASED"; constructor(msg: string) { super(msg); } }
/** 流水线任务收到新话：已上线抛 PipelineFollowUpError；其余按 reopenForFollowUp 处理并落盘。不是流水线任务返回 null（调用方照常发） */
export function pipelineFollowUp(taskId: string, text: string): FollowUp | null {
  const t = loadTasks().find((x) => x.id === taskId), p = t?.pipeline;
  if (!t || !p) return null;
  const r = reopenForFollowUp(p, text, pipelineConfig(cfg.pipeline?.coding));
  if (r.kind === "rejected") throw new PipelineFollowUpError(r.reason);
  updateTask(taskId, { pipeline: p });
  if (r.kind === "reopened") { void import("./actions.ts").then((m) => m.resolveActionExact(`pipeline:${taskId}`, "reopened")).catch(() => {}); log(`pipeline [${taskId}] 追加，从「${stageLabel(r.stage)}」重新走`); }
  return r;
}
/** 答完的流水线任务、人在任务页接着问：不重新入线，调用方照常发进当前会话。进对话模式的第一句记一条说明（随这一轮带给 agent）。
 *  返回 false = 不是这种情况（调用方走 pipelineFollowUp） */
export function enterPipelineChat(taskId: string, reopen = false): boolean {
  const t = loadTasks().find((x) => x.id === taskId), p = t?.pipeline;
  if (!t || !p || !chatsInSession(p, reopen)) return false;
  if (!p.chatSince) {
    p.chatSince = new Date().toISOString();
    updateTask(taskId, { pipeline: p });
    recordNotice({ taskId, kind: "note", source: "web", text: CHAT_NOTICE });
  }
  return true;
}
export const followUpMessage = (r: FollowUp) => r.kind === "noted" ? "流水线正在跑：这句记下了，后面每一段都会带上" : r.kind === "reopened" ? `作为对这个改动的修改，从「${stageLabel(r.stage)}」重新走流水线` : r.reason;

/** 人在卡片上点「已上线」（没有 PR / 检测不出来时） */
export function markReleased(taskId: string, by: "user" | "git" = "user", source: NoticeSource = "web"): { ok: boolean; msg: string } {
  const t = loadTasks().find((x) => x.id === taskId), p = t?.pipeline;
  if (!t || !p) return { ok: false, msg: "这个任务没有流水线" };
  if (p.released) return { ok: true, msg: "已经是上线状态" };
  if (p.status !== "done") return { ok: false, msg: "流水线还没走到待上线" };
  Object.assign(p, { released: true, releasedAt: new Date().toISOString(), releasedBy: by });
  updateTask(taskId, { pipeline: p });
  void import("./actions.ts").then((m) => m.resolveActionExact(`pipeline:${taskId}`, "released")).catch(() => {});
  if (by === "user") recordNotice({ taskId, kind: "released", source, text: `用户在 ${noticeTime(Date.now())} 把这件事标记为已上线：这个任务不再接新需求，后续改动会另开任务` });
  return { ok: true, msg: "已标记上线：这个任务不再接新需求" };
}

/** 提交进没进某个分支：先看祖先关系，再看补丁等价（rebase / cherry-pick / 单提交 squash 也认）。多提交 squash 认不出，留给人点 */
export async function contains(run: Run, repo: string, sha: string, base: string | undefined, branch: string): Promise<boolean> {
  if ((await run(["git", "-C", repo, "merge-base", "--is-ancestor", sha, `origin/${branch}`], repo)).code === 0) return true;
  if (!base) return false;
  const c = await run(["git", "-C", repo, "cherry", `origin/${branch}`, sha, base], repo);
  const lines = c.stdout.split("\n").filter(Boolean);
  return c.code === 0 && lines.length > 0 && lines.every((l) => l.startsWith("-"));
}
/** 待上线的流水线任务：提交依次进了 releasedWhen 的分支就算上线（2026-11-03 用户定：main → release）。daemon 5 分钟一次 */
export async function checkRelease(t: WorkTask, conf: PipelineConf, run: Run): Promise<PipelineState | null> {
  const p = t.pipeline;
  if (!p || p.status !== "done" || p.released || !p.headSha || !conf.releasedWhen.length) return null;
  const repo = t.projectDir;
  await run(["git", "-C", repo, "fetch", "--quiet", "origin", ...conf.releasedWhen], repo);
  const reached: string[] = [];
  for (const b of conf.releasedWhen) { if (!(await contains(run, repo, p.headSha, t.startHead, b))) break; reached.push(b); }
  const changed = reached.join(",") !== (p.reached ?? []).join(",");
  p.reached = reached;
  if (releaseProgress(p, conf).released) Object.assign(p, { released: true, releasedAt: new Date().toISOString(), releasedBy: "git" as const });
  return changed || p.released ? p : null;
}
let releaseSweeping = false;
export async function sweepReleases(run: Run = (args, cwd) => runCmd(args, { cwd, timeoutMs: 60_000 })): Promise<number> {
  if (releaseSweeping) return 0;
  const conf = pipelineConfig(cfg.pipeline?.coding), since = Date.now() - 30 * 86_400_000;
  const due = loadTasks().filter((t) => t.pipeline?.status === "done" && !t.pipeline.released && t.pipeline.headSha && (Date.parse(t.startedAt) || 0) > since);
  if (!due.length) return 0;
  releaseSweeping = true; let n = 0;
  try {
    for (const t of due) {
      const p = await checkRelease(t, conf, run).catch((e) => { log(`pipeline release [${t.id}]: ${e}`); return null; });
      if (!p) continue;
      updateTask(t.id, { pipeline: p }); n++;
      if (p.released) {
        log(`pipeline [${t.id}] 已上线（${conf.releasedWhen.join(" → ")}）`);
        void import("./actions.ts").then((m) => m.resolveActionExact(`pipeline:${t.id}`, "released")).catch(() => {});
        void import("./notify.ts").then((m) => m.notify(`🚀 已上线：${title(t)}`, { source: "dispatch", level: "fyi", key: `pipeline:${t.id}:released` })).catch(() => {});
      }
    }
  } finally { releaseSweeping = false; }
  return n;
}

// ---- 真实 IO ----
const CODEX_REVIEW_TIMEOUT_MS = 20 * 60_000;
/** 每段清过上下文：方案 / 实现 / 评审 / 修改带上角色的核心记忆（项目现状、陷阱、相关决策；其余给路径按需读） */
async function roleMemory(t: WorkTask): Promise<string> {
  if (!t.roleId) return "";
  try {
    const { getRole } = await import("./roles.ts"), role = getRole(t.roleId);
    return role ? (await import("./role-auto.ts")).roleTaskContext(role, t.task) : "";
  } catch (e) { log(`pipeline [${t.id}] 角色记忆装不上：${e}`); return ""; }
}
async function realIO(): Promise<PipelineIO> {
  return {
    deps: await realCommandDeps(),
    now: () => Date.now(),
    save: (t, p) => {
      updateTask(t.id, { pipeline: p });
      // 流水线到终态 = 这件事结束了（task-end-notice.ts）：done / stopped 由 announce 播「待上线 / 停下」，这里只落「结束已播报」，
      // 之后 reap 再看到这个任务（追问轮、daemon 重启打断）不会再冒「编码任务结束」；answered 没人播，这里播一次
      if (p.status === "answered" || p.status === "done" || p.status === "stopped") {
        t.pipeline = p;
        void (async () => {
          const { announceTaskEnd, taskEndLabel } = await import("./task-end-notice.ts"), { notify } = await import("./notify.ts");
          await announceTaskEnd(t, async (ok) => { if (p.status === "answered") await notify(taskEndLabel(t, ok), { source: "dispatch", level: "fyi", key: `task-end:${t.id}` }); }, updateTask, { log });
        })().catch((e) => log(`pipeline end notice [${t.id}]: ${e}`));
      }
    },
    async start(t, stage, s, text, mutationId) {
      const { createSessionService } = await import("./session-service.ts");
      const svc = createSessionService(t.id, [t.cwd, ...(t.extraDirs ?? [])]) as any;
      await svc.newSession(t.id);
      if (s.model || s.effort) try { await svc.reconfigure(t.id, { ...(s.model ? { model: s.model } : {}), ...(s.effort ? { effort: s.effort } : {}) }); } catch (e: any) { if (e?.code !== "SESSION_RECONFIGURE_NOOP") throw e; }
      const prefix = stage !== "triage" && stage !== "test" ? await roleMemory(t) : "";
      await svc.send(t.id, { text: prefix + text, images: [], clientMutationId: mutationId, solo: true });
    },
    async review(t, s, text) {
      // 一次性只读：--sandbox read-only 只能读不能写，--ephemeral 不落会话文件（否则会被会话收割当成真人会话）
      const dir = mkdtempSync(join(tmpdir(), "ownward-review-")), out = join(dir, "last.txt");
      try {
        const effort = (s.effort ?? "").replace(/[^a-z]/gi, "");
        const r = await runCmd([
          cfg.llm?.codexBin || "codex", "exec", "--sandbox", "read-only", "--skip-git-repo-check", "--ephemeral", "-C", t.cwd,
          ...(effort ? ["-c", `model_reasoning_effort="${effort}"`] : []), ...(s.model ? ["-m", s.model] : []),
          "-o", out, "-",
        ], { cwd: t.cwd, input: (await roleMemory(t)) + text, timeoutMs: CODEX_REVIEW_TIMEOUT_MS, env: { DISABLE_OMC: "1" } });
        if (r.code !== 0) throw new Error(r.code === 124 ? `超过 ${CODEX_REVIEW_TIMEOUT_MS / 60_000} 分钟没审完` : `codex exec 退出码 ${r.code}：${(r.stderr || r.stdout).trim().slice(-300)}`);
        let last = ""; try { last = readFileSync(out, "utf8"); } catch { /* 没写出来就用 stdout */ }
        return last.trim() ? last : r.stdout;
      } finally { try { rmSync(dir, { recursive: true, force: true }); } catch { /* 临时目录清不掉不影响结果 */ } }
    },
    async ship(t, conf, p) {
      const r = await shipTask(t, conf, p, (args, cwd) => runCmd(args, { cwd, timeoutMs: 180_000 }));
      // 开了 PR 就订阅它：评审意见、CI 结果直接回到这个任务（pr-watch-runner.ts）
      if (r.prUrl) { const { subscribe } = await import("./pr-watch-runner.ts"), { prThreadKey } = await import("./pr-watch.ts"); subscribe(t.id, prThreadKey(r.prUrl)); }
      return r;
    },
    async push(t, conf, p) {
      const r = await pushTask(t, conf, p, (args, cwd) => runCmd(args, { cwd, timeoutMs: 180_000 }));
      if (r.prUrl) { const { subscribe } = await import("./pr-watch-runner.ts"), { prThreadKey } = await import("./pr-watch.ts"); subscribe(t.id, prThreadKey(r.prUrl)); }
      return r;
    },
    integrate: (t, conf, p) => integrateTask(t, conf, p, (args, cwd) => runCmd(args, { cwd, timeoutMs: 180_000 })),
    async checks(t, prUrl) {
      const r = await runCmd(["gh", "pr", "view", prUrl, "--json", "statusCheckRollup,headRefOid"], { cwd: t.cwd, timeoutMs: 30_000 });
      if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim().slice(0, 200) || `gh 退出码 ${r.code}`);
      const { checkRollup } = await import("./github-pr.ts"), d = JSON.parse(r.stdout);
      return { ...checkRollup(d?.statusCheckRollup), ...(typeof d?.headRefOid === "string" ? { headSha: d.headRefOid } : {}) };
    },
    exec: gateExec,
    killGroup(pgid) { try { process.kill(-pgid, "SIGKILL"); } catch { /* 已经没了 */ } },
    hasVerifySh: (t) => verifyShAtStart(t, (args, cwd) => runCmd(args, { cwd, timeoutMs: 10_000 })),
    announce(t, p) {
      void (async () => {
        const { openAction } = await import("./actions.ts"), { notify } = await import("./notify.ts"), { taskLink } = await import("./util.ts");
        const { PIPELINE_DONE, PIPELINE_HALT, optionsOf } = await import("./choice-options.ts");
        const done = p.status === "done";
        if (done && p.note?.startsWith("没有改动")) return;
        // 带选项的决策卡：桥进这件事的请求坞（kernel/approval/signoff.ts），坞里点键 = choice-handlers.ts 里 markReleased / retryPipeline 同一条路
        const why = done ? "上线要你确认：标记后这个任务不再接新需求" : "停下等你：从这一段重来，还是先放着";
        openAction({ id: `pipeline:${t.id}`, kind: "decide", source: "dispatch", title: `${done ? "待上线" : "流水线停下"}：${title(t)}`, reason: p.note ? `${p.note} · ${why}` : why, ref: { task_id: t.id, ...(p.prUrl ? { url: p.prUrl } : {}) }, options: optionsOf(done ? PIPELINE_DONE : PIPELINE_HALT) } as any, { revive: true });
        await notify(`${done ? "✅ 待上线" : "⏸ 流水线停下"}：${title(t)}\n${p.note ?? ""}`, { source: "dispatch", level: "act", key: `pipeline:${t.id}:${p.status}:${p.runs.length}`, link: taskLink(t.id) } as any);
      })().catch((e) => log(`pipeline announce [${t.id}]: ${e}`));
    },
  };
}

/** verify / 预发布命令跑之前清掉的环境变量（verify.sh 第一屏那一组 + DATA_ROOT） */
export const GATE_ENV_UNSET = ["OWNWARD_DATA_ROOT", "OWNWARD_SOURCE_ROOT", "OWNWARD_CONFIG_ROOT", "OWNWARD_BUILD_IDENTITY", "OWNWARD_RELEASE_ROOT", "OWNWARD_RUNNER_BUILD_IDENTITY"];
const GATE_OUTPUT_CAP = 512 * 1024;
/** 任务起点（startHead）的仓库根有没有 verify.sh。没有起点就不认：说不清它是不是这次改动自己加的 */
export async function verifyShAtStart(t: Pick<WorkTask, "cwd" | "startHead">, run: (args: string[], cwd: string) => Promise<RunResult>): Promise<boolean> {
  if (!t.startHead) return false;
  return (await run(["git", "-C", t.cwd, "cat-file", "-e", `${t.startHead}:verify.sh`], t.cwd)).code === 0;
}
/**
 * 闸命令：bash -c 在独立进程组里跑（detached = setsid），超时先 TERM 再 KILL 整个组——只杀最外层 bash，
 * 它起的测试 / 部署子进程会变成孤儿接着跑。环境：和 verify.sh 第一屏同一个道理，daemon 导出着生产的 OWNWARD_* 根，
 * 带进去 Ownward 自己的测试会读写真实数据、验成生产，全部去掉。输出只留最后 512KB（tail 只要最后 60 行）。
 * 主进程（bash）退出后最多再等 exitGraceMs 收输出就返回：预发布命令起了继承 stdout 的后台服务时，管道永远不关，
 * 不能等它关、更不能当超时把整组（连服务一起）杀掉
 */
export const GATE_EXIT_GRACE_MS = 10_000;
export function gateExec(t: Pick<WorkTask, "cwd">, command: string, timeoutMs: number, onSpawn?: (pgid: number) => void, exitGraceMs = GATE_EXIT_GRACE_MS): Promise<ExecResult> {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const k of GATE_ENV_UNSET) delete env[k];
  return new Promise((resolve) => {
    let out = "", timedOut = false, settled = false;
    const keep = (b: Buffer | string) => { out += String(b); if (out.length > GATE_OUTPUT_CAP) out = out.slice(-GATE_OUTPUT_CAP); };
    const done = (r: ExecResult) => {
      if (settled) return;
      settled = true; clearTimeout(timer); clearTimeout(hard); clearTimeout(grace);
      child.stdout?.destroy(); child.stderr?.destroy();   // 后台进程还握着管道：不再读，放掉
      resolve(r);
    };
    let hard: ReturnType<typeof setTimeout> | undefined, grace: ReturnType<typeof setTimeout> | undefined;
    let child: ReturnType<typeof spawn>;
    try { child = spawn("bash", ["-c", command], { cwd: t.cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] }); }
    catch (e: any) { resolve({ code: null, output: String(e?.message ?? e) }); return; }
    const kill = (sig: NodeJS.Signals) => { try { if (child.pid) process.kill(-child.pid, sig); } catch { /* 组已经没了 */ } };
    const timer = setTimeout(() => { timedOut = true; kill("SIGTERM"); hard = setTimeout(() => { kill("SIGKILL"); done({ code: 124, output: out }); }, 5_000); }, timeoutMs);
    if (child.pid) onSpawn?.(child.pid);
    child.stdout?.on("data", keep); child.stderr?.on("data", keep);
    child.on("error", (e) => done({ code: null, output: `${out}\n${String(e?.message ?? e)}` }));
    // 被信号杀掉（不是超时）的 code 是 null：按 shell 的习惯记 128+，别写成「没跑起来」
    const codeOf = (code: number | null, signal: NodeJS.Signals | null) => timedOut ? 124 : code ?? (signal ? 128 + (({ SIGTERM: 15, SIGKILL: 9, SIGINT: 2 } as Record<string, number>)[signal] ?? 0) : null);
    child.on("exit", (code, signal) => { if (!timedOut) grace = setTimeout(() => done({ code: codeOf(code, signal), output: out }), exitGraceMs); });
    child.on("close", (code, signal) => { if (timedOut) kill("SIGKILL"); done({ code: codeOf(code, signal), output: out }); });
  });
}

type Run = (args: string[], cwd: string) => Promise<RunResult>;
const protectedOf = async (given?: readonly string[]) => given ?? (await import("./kernel/sessions/approval-sweep.ts")).policyConfig(cfg.dispatch?.autoApprove).protectedBranches;
/** 老路线的交付：推分支开 PR（pushTask）→ 合 integration（integrateTask），一口气做完。纯靠 run 注入，测试用假的 */
export async function shipTask(t: WorkTask, conf: PipelineConf, p: PipelineState, run: Run, protectedBranches?: readonly string[]): Promise<ShipResult> {
  const prot = await protectedOf(protectedBranches);
  const r = await pushTask(t, conf, p, run, prot);
  if (!r.ok || r.nothing) return r;
  const m = await integrateTask(t, conf, { ...p, prUrl: r.prUrl, base: r.base }, run, prot);
  return { ...r, integrated: !!m.integrated, ...(m.base ? { base: m.base } : {}), note: `${r.note}；${m.note}` };
}
/** 推分支 + 开 PR（不合）：提交残留改动 → 推任务分支 → 有 GitHub 就开 PR（目标 integration，没有就默认分支；这个分支开着的 PR 接着用）。
 *  任务分支 / integration 配成受保护分支的不推。纯靠 run 注入，测试用假的 */
export async function pushTask(t: WorkTask, conf: PipelineConf, p: PipelineState, run: Run, protectedBranches?: readonly string[]): Promise<ShipResult> {
  const { isProtected } = await import("./approval-policy.ts");
  const prot = await protectedOf(protectedBranches);
  const git = (...a: string[]) => run(["git", "-C", t.cwd, ...a], t.cwd);
  const branch = t.branch;
  if (!branch) return { ok: false, note: "任务没有自己的分支，不交付" };
  if (isProtected(branch, prot)) return { ok: false, note: `任务分支 ${branch} 是受保护分支，不交付` };
  // integration 配成受保护分支：照样推分支开 PR、等 CI，只是不合（integrateTask 记设定上不合）
  if ((await git("status", "--porcelain")).stdout.trim()) {
    if ((await git("add", "-A")).code !== 0) return { ok: false, note: "git add 失败" };
    const c = await git("commit", "-m", `chore: ${title(t)}（流水线收尾提交）`);
    if (c.code !== 0) return { ok: false, note: `提交残留改动失败：${(c.stderr || c.stdout).slice(0, 300)}` };
  }
  const ahead = t.startHead ? Number((await git("rev-list", "--count", `${t.startHead}..HEAD`)).stdout.trim() || "0") : 1;
  if (!ahead) return { ok: true, nothing: true, note: "这次没有产生提交，不用推" };
  const push = await git("push", "-u", "origin", "HEAD");
  if (push.code !== 0) return { ok: false, note: `推分支失败：${(push.stderr || push.stdout).slice(0, 300)}` };
  const headSha = (await git("rev-parse", "HEAD")).stdout.trim() || undefined;
  const done = (r: Omit<ShipResult, "headSha">): ShipResult => ({ ...r, ...(headSha ? { headSha } : {}) });
  const url = (await git("remote", "get-url", "origin")).stdout.trim();
  if (!/github\.com[:/]/.test(url)) return done({ ok: true, integrated: false, note: `已推分支 ${branch}` });
  const hasIntegration = !!conf.integrationBranch && (await git("ls-remote", "--heads", "origin", conf.integrationBranch)).stdout.trim().length > 0;
  let base = hasIntegration ? conf.integrationBranch : ((await git("symbolic-ref", "--short", "refs/remotes/origin/HEAD")).stdout.trim().replace(/^origin\//, "") || "main");
  // 这个分支上还开着的 PR 就接着用；已经合过 / 关掉的（重新入线之后）另开一个
  const open = (await run(["gh", "pr", "view", branch, "--json", "url,state,baseRefName", "-q", "select(.state == \"OPEN\") | .url + \" \" + .baseRefName"], t.cwd)).stdout.trim();
  let prUrl = open.split(" ")[0] ?? "";
  if (prUrl) base = open.split(" ")[1] || base;
  else {
    const cr = await run(["gh", "pr", "create", "--base", base, "--head", branch, "--title", title(t), "--body", prBody(p)], t.cwd);
    if (cr.code !== 0) return { ok: false, note: `开 PR 失败：${(cr.stderr || cr.stdout).slice(0, 300)}` };
    prUrl = cr.stdout.trim().split("\n").pop() ?? "";
  }
  return done({ ok: true, prUrl, base, integrated: false, note: `已推分支并开 PR（目标 ${base}）` });
}
/** 合 integration：GitHub（p.prUrl 是 pushTask 开的 PR）用 gh pr merge；不是 GitHub 在临时 worktree 里合了再推，主检出不动。
 *  不自动合、PR 目标不是 integration、目标受保护：不合，说明要人点。合不成（冲突、推不上去）如实说，integrated=false */
export async function integrateTask(t: WorkTask, conf: PipelineConf, p: PipelineState, run: Run, protectedBranches?: readonly string[]): Promise<ShipResult> {
  const { isProtected } = await import("./approval-policy.ts");
  const prot = await protectedOf(protectedBranches);
  const git = (...a: string[]) => run(["git", "-C", t.cwd, ...a], t.cwd);
  const branch = t.branch ?? "", merge = !!conf.integrationBranch && conf.autoMergeIntegration;
  if (p.prUrl) {
    const base = p.base ?? "";
    if (!merge || base !== conf.integrationBranch || isProtected(base, prot)) return { ok: true, integrated: false, ...(base ? { base } : {}), note: !merge ? "没开自动合 integration，合进去要你点" : isProtected(base, prot) ? `PR 目标 ${base} 是受保护分支，合进去要你点` : `PR 目标是 ${base}，合进去要你点` };
    // 已经合过了（人在 GitHub 上点过、或上次合成了但没记下来）：当合进去了，不再合
    if ((await run(["gh", "pr", "view", p.prUrl, "--json", "state", "-q", ".state"], t.cwd)).stdout.trim() === "MERGED") return { ok: true, base, integrated: true, note: `PR 已经合进 ${base}` };
    const mr = await run(["gh", "pr", "merge", p.prUrl, `--${conf.mergeMethod}`], t.cwd);
    if (mr.code !== 0) return { ok: true, base, integrated: false, failed: true, note: `合 ${base} 没成功：${(mr.stderr || mr.stdout).slice(0, 200)}` };
    return { ok: true, base, integrated: true, note: `已合进 ${base}` };
  }
  if (!merge) return { ok: true, integrated: false, note: "没开自动合 integration" };
  if (isProtected(conf.integrationBranch, prot)) return { ok: true, integrated: false, note: `integration 分支 ${conf.integrationBranch} 配成了受保护分支，不自动合` };
  const hasIntegration = (await git("ls-remote", "--heads", "origin", conf.integrationBranch)).stdout.trim().length > 0;
  if (!hasIntegration) return { ok: true, integrated: false, note: `远端不是 GitHub，也没有 ${conf.integrationBranch} 分支` };
  // 不是 GitHub：在临时 worktree 里把任务分支合进 integration 再推，主检出不动
  await git("fetch", "origin", conf.integrationBranch);
  const tmp = join(mkdtempSync(join(tmpdir(), "ownward-integrate-")), "wt");
  if ((await git("worktree", "add", "--detach", tmp, `origin/${conf.integrationBranch}`)).code !== 0) return { ok: true, integrated: false, failed: true, note: `准备合 ${conf.integrationBranch} 失败` };
  try {
    const m = await run(["git", "-C", tmp, "merge", "--no-ff", "--no-edit", branch], tmp);
    if (m.code !== 0) { await run(["git", "-C", tmp, "merge", "--abort"], tmp); return { ok: true, integrated: false, failed: true, note: `合 ${conf.integrationBranch} 有冲突，要你处理` }; }
    const pr = await run(["git", "-C", tmp, "push", "origin", `HEAD:${conf.integrationBranch}`], tmp);
    if (pr.code !== 0) return { ok: true, integrated: false, failed: true, note: `推 ${conf.integrationBranch} 失败：${(pr.stderr || pr.stdout).slice(0, 200)}` };
    return { ok: true, base: conf.integrationBranch, integrated: true, note: `已合进 ${conf.integrationBranch}` };
  } finally { await git("worktree", "remove", "--force", tmp); }
}

function prBody(p: PipelineState): string {
  const last = (s: string) => [...p.runs].reverse().find((r) => r.stage === s && r.outcome === "done");
  const planData = last("plan")?.data, plan = planData?.plan, test = last("test"), review = last("review");
  const criteria = acceptanceOf(planData?.acceptance);
  return [
    "由 Ownward 编码流水线提交。",
    plan ? `## 方案\n${String(plan).slice(0, 3000)}` : "",
    criteria.length ? `## 验收标准\n${criteria.map((x) => `- ${x.id}：${x.check}`).join("\n")}` : "",
    test ? `## 自测\n${test.data?.verdict ? (test.data.verdict.passed ? "通过" : `没过：${test.data.verdict.failed.join("、")}`) : "没认出测试结果"}\n${(test.summary ?? "").slice(0, 1500)}` : "",
    review ? `## 评审（${review.n} 轮）\n${(review.summary ?? "").slice(0, 2000)}` : "",
  ].filter(Boolean).join("\n\n");
}

/** 派发时开流水线：判断段就是首条消息（模型用判断段的配置）。返回 null = 这个任务不走流水线 */
export function initialPipeline(conf: PipelineConf, opts: { requested?: "coding" | "none"; roleId?: string; bg?: boolean; provider?: string; worktree?: boolean; kind?: string }, taskId: string): { state: PipelineState; model?: string } | null {
  if (opts.requested === "none" || !opts.bg || opts.provider !== "claude" || !opts.worktree || opts.kind) return null;
  if (opts.requested !== "coding" && !(conf.enabled && opts.roleId && (conf.roles.includes(opts.roleId) || conf.roles.includes("*")))) return null;
  const model = conf.stages.triage.model, iso = new Date().toISOString();
  const run: StageRun = { stage: "triage", n: 1, mutationId: `dispatch:${taskId}`, startedAt: iso, ...(model ? { model } : {}) };
  run.sent = true;   // 首条消息由派发自己发
  return { state: { kind: "coding", status: "running", runs: [run] }, model };
}
