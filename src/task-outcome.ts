// 编码 / 演进任务一个 run 收尾后的失败单口径（daemon reap 循环调用；移植自 3e1a137，按 V3 的 reapOne 重做）。
// 单拎出来是为了能测：daemon.ts 顶层直接起定时器，没法在测试里 import。
//   · 130 = Ctrl-C / Runner 的 interrupted，143 = SIGTERM：人自己按的停，不是故障——只留 fyi，不开 task-fail，
//     也不算「结束播报」的失败翻转（task-end-notice.ts 的 endOutcome 对它返回 null）。
//     以前开出来的 task-fail 会在几小时后被心跳拿去机械催办。
//   · 0：结案这个任务挂着的 task-fail（接力 / 追问前一轮失败、后一轮跑通很常见）。
//   · 其余非零：开 decide 等人决定重派还是排查。
import { openAction, resolveActionExact } from "./actions.ts";

/** 人主动打断的退出码 */
export const INTERRUPT_EXIT_CODES: ReadonlySet<number> = new Set([130, 143]);

export function isInterruptExit(code: number | undefined | null): boolean {
  return typeof code === "number" && INTERRUPT_EXIT_CODES.has(code);
}

export type TaskExitKind = "succeeded" | "interrupted" | "failed";

/** 这个 run 的退出算哪一类（没有退出码 = 进程失踪，按失败算） */
export function taskExitKind(code: number | undefined | null): TaskExitKind {
  if (code === 0) return "succeeded";
  return isInterruptExit(code) ? "interrupted" : "failed";
}

interface ExitedTask { id: string; project: string; exitCode?: number }

export interface TaskOutcomeDeps {
  openAction: (a: Parameters<typeof openAction>[0]) => unknown;
  resolveAction: (id: string, resolution: string) => unknown;
}

const realDeps: TaskOutcomeDeps = { openAction, resolveAction: resolveActionExact };

/** 按退出码开 / 结 task-fail:<id>。options = 失败卡带的拍板选项（流水线任务才有「重试」）。
 *  结案用精确 id：actions.resolveAction 是前缀匹配，task-fail:t1 会连带收掉 task-fail:t10。 */
export function applyTaskOutcome(t: ExitedTask, deps: TaskOutcomeDeps = realDeps, opts: { options?: string[] } = {}): "resolved" | "interrupted" | "opened" {
  const kind = taskExitKind(t.exitCode);
  if (kind === "succeeded") { deps.resolveAction(`task-fail:${t.id}`, "task_succeeded"); return "resolved"; }
  if (kind === "interrupted") return "interrupted";
  deps.openAction({
    id: `task-fail:${t.id}`, kind: "decide", source: "dispatch",
    title: `任务失败 [${t.project}]`,
    reason: `退出码 ${t.exitCode}，需要决定重派还是排查`,
    ref: { task_id: t.id },
    ...(opts.options?.length ? { options: opts.options } : {}),
  });
  return "opened";
}

/** 中断那一条 fyi 的文案 */
export function taskInterruptLabel(t: { kind?: string; project: string; task: string; exitCode?: number; branch?: string }): string {
  return `⏹ ${t.kind === "evolve" ? "演进" : "编码"}任务已中断 [${t.project}] ${t.task.slice(0, 50)}\n退出码 ${t.exitCode}${t.exitCode === 143 ? "（SIGTERM）" : ""}${t.branch ? `，分支 ${t.branch}` : ""}`;
}
