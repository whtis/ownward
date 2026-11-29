// Kernel 自己开的决策卡：点了哪个选项就真的去做那件事（action-choice.ts 的 registerChoiceHandler 注册表；第一次作答时懒加载本文件）。
// 每个处理器都和网页上对应按钮走同一条函数，不另写一份逻辑：
//   pipeline:<taskId>   待上线「标记已上线」= markReleased（/api/pipeline/released）；停下「从这一段重来」= retryPipeline（/api/pipeline/retry）；「先放着」只关卡
//   evolve:<taskId>     「上线」= dispatch.ts applyEvolve（/api/evolve/apply 经 verticals 网关调的同一个函数）；「不上线」关卡 + 记 notice。
//                       四道人工门之一（AGENTS.md 红线 4）：只认人的入口（web / lark / mobile），api / vertical 一律拒绝
//   task-fail:<taskId>  「重试」= retryPipeline（只有流水线任务的卡带这个选项）；「知道了」关卡 + 标看过（/api/work/items/seen 同一函数）
//   watchdog:<taskId>   「中断本轮」= 会话 interrupt（/api/dev/interrupt 同一条）；「再等等」只关卡（看门狗按 escalatedAt 一小时内不再找人）
//   wake:<对象>          结论送达兜底（wake-guard.ts）：「重新送一次」= 兜底巡检同一条重送路径 + 当场再判，没送到如实说卡在哪、卡留着；
//                       「知道了」只关卡（告警已落盘，同一个对象不再开卡）
// 副作用前都核实：卡仍开着（chooseActionOption 已拦）、任务还在。依赖都可注入（测试不真跑）。
import type { Action } from "./actions.ts";
import { registerChoiceHandler, type ChoiceCtx, type ChoiceResult } from "./action-choice.ts";
import { BREAKER_PAUSED, EVOLVE_READY, PIPELINE_DONE, PIPELINE_HALT, TASK_FAIL, TASK_STUCK, WAKE_HEALTH, WAKE_STUCK } from "./choice-options.ts";
import type { NoticeSource } from "./kernel/approval/notices.ts";
import { breakerActionIncidentId, HUMAN_VIA, LEGACY_BREAKER_ACTION, recoverBackgroundAI } from "./breaker-actions.ts";

type TaskLite = { id: string; kind?: string; status?: string; pipeline?: { status?: string } | null; applied?: boolean; verify?: string };
export interface ChoiceDeps {
  task(id: string): TaskLite | undefined;
  markReleased(taskId: string, by: "user", source: NoticeSource): { ok: boolean; msg: string };
  retryPipeline(taskId: string, opts: { source: NoticeSource }): { ok: boolean; msg: string };
  applyEvolve(taskId: string): Promise<string>;
  interrupt(taskId: string): Promise<void>;
  markSeen(taskId: string): Promise<{ marked: string[] }>;
  /** 结论送达兜底的卡再送一次（wake-guard.ts resendWake）：ok = 这次送到了 */
  resendWake(actionId: string): Promise<{ ok: boolean; msg: string }>;
  /** 重启 daemon（restart.ts requestRestart，和设置页「重启」同一条）：清掉内存里卡住的巡检标记 */
  restartDaemon(): Promise<string>;
  recordNotice(input: { taskId: string; kind: "note"; source: NoticeSource; text: string }): void;
  log(msg: string): void;
  /** 「11-04 17:02」：notice 里的时刻（notices.ts noticeTime） */
  clock(): string;
  resetBreaker: typeof recoverBackgroundAI;
}

export { HUMAN_VIA };
const taskOf = (a: Action) => a.ref?.task_id || a.id.slice(a.id.indexOf(":") + 1);
const ok = (msg: string): ChoiceResult => ({ ok: true, msg });
const fail = (msg: string, status = 409): ChoiceResult => ({ ok: false, msg, status });
const wrap = (r: { ok: boolean; msg: string }): ChoiceResult => (r.ok ? ok(r.msg) : fail(r.msg));

export interface BuiltinHandler { name: string; match: (a: Action) => boolean; handle: (a: Action, option: string, ctx: ChoiceCtx) => Promise<ChoiceResult>; ownsNotice?: (a: Action, option: string) => boolean }

export function builtinChoiceHandlers(d: ChoiceDeps): BuiltinHandler[] {
  const missing = (id: string) => fail(`任务 ${id} 已经不在了`, 404);
  return [
    {
      name: "breaker",
      match: (a) => a.source === "system" && (a.id === LEGACY_BREAKER_ACTION || breakerActionIncidentId(a.id) !== undefined),
      ownsNotice: () => true,
      async handle(a, option, ctx) {
        if (option !== BREAKER_PAUSED.resume && option !== BREAKER_PAUSED.later) return fail(`不认识的选项「${option}」`, 400);
        if (option === BREAKER_PAUSED.later) return ok("先留着，设置页的「恢复后台 AI」随时可以点");
        const incidentId = breakerActionIncidentId(a.id);
        return d.resetBreaker(ctx.via, incidentId ? { incidentId } : { legacyActionUpdatedAt: a.updatedAt });
      },
    },
    {
      name: "pipeline",
      match: (a) => a.id.startsWith("pipeline:") && a.source === "dispatch",
      // markReleased / retryPipeline 自己记 notice（released / retry），别再记一条 choice
      ownsNotice: (_a, o) => o === PIPELINE_DONE.release || o === PIPELINE_HALT.retry,
      async handle(a, option, ctx) {
        const id = taskOf(a);
        if (!d.task(id)) return missing(id);
        if (option === PIPELINE_DONE.release) {
          const r = d.markReleased(id, "user", ctx.via);
          // markReleased 会异步把卡按 released 关掉；先按人选的关，Decision 收敛成 answered 而不是 expired
          if (r.ok) ctx.settle();
          d.log(`choice [${a.id}] 标记已上线：${r.ok ? "ok" : "没成"} ${r.msg}`);
          return wrap(r);
        }
        if (option === PIPELINE_HALT.retry) {
          const r = d.retryPipeline(id, { source: ctx.via });
          d.log(`choice [${a.id}] 从这一段重来：${r.ok ? "ok" : "没成"} ${r.msg}`);
          return wrap(r);
        }
        if (option === PIPELINE_DONE.later || option === PIPELINE_HALT.later) { d.log(`choice [${a.id}] 先放着`); return ok("先放着了：这件事还在工作页，想好了再处理"); }
        return fail(`不认识的选项「${option}」`, 400);
      },
    },
    {
      name: "evolve",
      match: (a) => a.id.startsWith("evolve:") && a.source === "evolve",
      ownsNotice: (_a, o) => o === EVOLVE_READY.skip,
      async handle(a, option, ctx) {
        // 人工门（红线 4）：上线 / 不上线都只能由人拍板——策略、规则、脚本（api）、扩展（vertical）都顶不掉
        if (!HUMAN_VIA.has(ctx.via)) { d.log(`choice [${a.id}] 拒绝：来源 ${ctx.via} 不是人的入口`); return fail("演进上线只能由人在网页、飞书或手机上拍板", 403); }
        const id = taskOf(a), t = d.task(id);
        if (!t) return missing(id);
        if (t.kind !== "evolve") return fail("这不是演进任务", 400);
        if (option === EVOLVE_READY.apply) {
          if (t.applied) return fail("已经上线过了");
          try {
            const msg = await d.applyEvolve(id);
            d.log(`choice [${a.id}] 上线（via ${ctx.via}）：${msg}`);
            return ok(msg);
          } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            d.log(`choice [${a.id}] 上线没成：${msg}`);
            return fail(`没能上线：${msg}`);
          }
        }
        if (option === EVOLVE_READY.skip) {
          d.recordNotice({ taskId: id, kind: "note", source: ctx.via, text: `用户在 ${d.clock()} 决定这次演进不上线` });
          d.log(`choice [${a.id}] 不上线（via ${ctx.via}）`);
          return ok("这次不上线，记下了");
        }
        return fail(`不认识的选项「${option}」`, 400);
      },
    },
    {
      name: "task-fail",
      match: (a) => a.id.startsWith("task-fail:") && a.source === "dispatch",
      ownsNotice: (_a, o) => o === TASK_FAIL.retry,
      async handle(a, option, ctx) {
        const id = taskOf(a), t = d.task(id);
        if (!t) return missing(id);
        if (option === TASK_FAIL.retry) {
          if (!t.pipeline) return fail("这个任务没有流水线，没法原样重试；打开任务看看怎么接着做", 400);
          const r = d.retryPipeline(id, { source: ctx.via });
          d.log(`choice [${a.id}] 重试：${r.ok ? "ok" : "没成"} ${r.msg}`);
          return wrap(r);
        }
        if (option === TASK_FAIL.ack) {
          // 标看过只是让看板不再亮；标不上不影响「知道了」本身
          let marked = 0;
          try { marked = (await d.markSeen(id)).marked.length; } catch (e) { d.log(`choice [${a.id}] 标看过没成：${e instanceof Error ? e.message : e}`); }
          d.log(`choice [${a.id}] 知道了（标看过 ${marked} 张）`);
          return ok("知道了：这张卡收起来了");
        }
        return fail(`不认识的选项「${option}」`, 400);
      },
    },
    {
      name: "watchdog",
      match: (a) => a.id.startsWith("watchdog:") && a.source === "dispatch",
      async handle(a, option) {
        const id = taskOf(a), t = d.task(id);
        if (!t) return missing(id);
        if (option === TASK_STUCK.interrupt) {
          // 主会话（org-main / role-main）状态一直是 exited，按「这一轮在跑」由会话自己判；中断一个没在跑的回合是空操作
          if (t.status !== "running" && t.kind !== "org-main" && t.kind !== "role-main") return fail("这个任务已经不在跑了，不用中断");
          try { await d.interrupt(id); } catch (e) { const msg = e instanceof Error ? e.message : String(e); d.log(`choice [${a.id}] 中断没成：${msg}`); return fail(`没能中断：${msg}`, 502); }
          d.log(`choice [${a.id}] 中断本轮`);
          return ok("已请求中断");
        }
        if (option === TASK_STUCK.wait) { d.log(`choice [${a.id}] 再等等`); return ok("再等等：看门狗过一小时再来看它"); }
        return fail(`不认识的选项「${option}」`, 400);
      },
    },
    {
      name: "wake",
      match: (a) => a.id.startsWith("wake:") && a.source === "dispatch",
      // 这是送结论这条管道自己的事，不是给任务 agent 的决定：不记 notice（否则任务下一轮首条消息会多一段「用户选了重新送一次」）
      ownsNotice: () => true,
      async handle(a, option) {
        if (a.id.startsWith("wake:health:")) {
          if (option === WAKE_HEALTH.restart) {
            try { const msg = await d.restartDaemon(); d.log(`choice [${a.id}] 重启 daemon：${msg}`); return ok(`已请求重启 daemon：${msg}`); }
            catch (e) { const msg = e instanceof Error ? e.message : String(e); d.log(`choice [${a.id}] 重启没成：${msg}`); return fail(`没能重启：${msg}`, 502); }
          }
          if (option === WAKE_HEALTH.ack) { d.log(`choice [${a.id}] 知道了`); return ok("知道了：24 小时内同一类不会再提醒"); }
          return fail(`不认识的选项「${option}」`, 400);
        }
        if (option === WAKE_STUCK.resend) {
          let r: { ok: boolean; msg: string };
          try { r = await d.resendWake(a.id); } catch (e) { r = { ok: false, msg: `没送成：${e instanceof Error ? e.message : e}` }; }
          d.log(`choice [${a.id}] 重新送一次：${r.ok ? "送到了" : "没到"} ${r.msg}`);
          return wrap(r);
        }
        if (option === WAKE_STUCK.ack) { d.log(`choice [${a.id}] 知道了`); return ok("知道了：这张卡收起来了，同一件事不会再开卡"); }
        return fail(`不认识的选项「${option}」`, 400);
      },
    },
  ];
}

/** 真依赖：都懒加载，和对应 HTTP 路由调的是同一个函数 */
export function realChoiceDeps(): ChoiceDeps {
  return {
    task(id) { return dispatchMod!.loadTasks().find((t) => t.id === id) as TaskLite | undefined; },
    markReleased: (id, by, source) => pipelineMod!.markReleased(id, by, source),
    retryPipeline: (id, opts) => pipelineMod!.retryPipeline(id, opts),
    applyEvolve: async () => { throw new Error("V4 已移除自演进快照上线，请在源码分支直接提交"); },
    async interrupt(id) {
      const [{ createSessionService }, { cfg }] = await Promise.all([import("./session-service.ts"), import("./util.ts")]);
      await createSessionService(id, cfg.architecture?.allowedRoots ?? []).interrupt(id);
    },
    async markSeen(id) {
      const W = await import("./work-items.ts");
      const snap = await W.workItemsSnapshot({ fresh: true });
      const ids = snap.items.filter((x) => x.id === id || x.id.startsWith(`${id}#`) || x.links?.sessionId === id).map((x) => x.id);
      return ids.length ? W.markWorkItemsSeen(ids) : { marked: [] };
    },
    resendWake: async () => ({ ok: false, msg: "V4 已升级通知链路，无需手动重送" }),
    restartDaemon: async () => { throw new Error("请使用 launchctl kickstart 重启进程"); },
    recordNotice: (input) => { noticesMod!.recordNotice(input); },
    log: (msg) => utilMod!.log(msg),
    clock: () => noticesMod!.noticeTime(Date.now()),
    resetBreaker: recoverBackgroundAI,
  };
}
let dispatchMod: typeof import("./dispatch.ts") | null = null, pipelineMod: typeof import("./pipeline-runner.ts") | null = null;
let noticesMod: typeof import("./kernel/approval/notices.ts") | null = null, utilMod: typeof import("./util.ts") | null = null;

let installed = false;
/** action-choice.ts 第一次作答时调（幂等）。真依赖的模块在这里一次载入，处理器里同步可用 */
export async function installBuiltinChoiceHandlers(deps?: ChoiceDeps): Promise<void> {
  if (installed) return;
  if (!deps) {
    [dispatchMod, pipelineMod, noticesMod, utilMod] = await Promise.all([import("./dispatch.ts"), import("./pipeline-runner.ts"), import("./kernel/approval/notices.ts"), import("./util.ts")]);
  }
  if (installed) return;
  installed = true;
  for (const h of builtinChoiceHandlers(deps ?? realChoiceDeps())) registerChoiceHandler(h.match, h.handle, h.ownsNotice ? { ownsNotice: h.ownsNotice } : {});
}
