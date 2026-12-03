// 「编码任务结束」只播一次（W8 A6；评审 M1 / M2 返修）。
//
// reapExited 每看到一次新的 Runner run 收尾就把任务交出来一次：流水线每一段、接力会话每一轮、追问轮都是新 run。
// 以前每次都 notify 一条「✅ 编码任务结束」——notify-policy 的冷却只压横幅 / 飞书，feed 照样留档：
// 2026-11-03 预发布 p2-sandbox 四个 multiply 任务出了 11 条同文、间隔一分钟。
// 现在任务记录上落 endNotice（播过的那一次结果），daemon 重启也不重发；接力后继轮次结束不算新结束。
// 口径（协调方定）：
//   · 结果 = 退出码是不是 0；130 / 143（人按的停，task-outcome.ts）不算结束——不播、不翻转，daemon 另发一条 fyi。
//   · 只有结果翻了（成功过后又失败 / 失败过后成功了）才是新消息、再播一次：吞掉成功之后的失败就是假成功（SELF.md 规则 9）。
// 落标记和发送各自兜错：写 tasks.json 可能抛 TASKS_WRITE_BUSY，发送可能失败——都只记日志，不让调用方（reap 循环）中断。
import type { WorkTask } from "./dispatch.ts";
import { isInterruptExit } from "./task-outcome.ts";

export type EndNotice = NonNullable<WorkTask["endNotice"]>;

/** 这件事「结束了」的结果：true 成功 / false 没成 / null 还没结束（被人为中断） */
export function endOutcome(t: Pick<WorkTask, "exitCode">): boolean | null {
  if (isInterruptExit(t.exitCode)) return null;
  return t.exitCode === 0;
}

/** 这一次要不要播：结束了，且没播过或结果和上次播的不一样 */
export function endNoticeDue(t: Pick<WorkTask, "exitCode" | "endNotice">): boolean {
  const ok = endOutcome(t);
  return ok !== null && (!t.endNotice || t.endNotice.ok !== ok);
}

/** feed / 横幅上那一句 */
export function taskEndLabel(t: Pick<WorkTask, "kind" | "project" | "task" | "exitCode" | "branch">, ok: boolean): string {
  return `${ok ? "✅" : "❌"} ${t.kind === "evolve" ? "演进" : "编码"}任务结束 [${t.project}] ${t.task.slice(0, 50)}\n退出码 ${t.exitCode}${t.branch ? `，分支 ${t.branch}` : ""}`;
}

/** 收尾播报：先落盘标记再发（daemon 在两步之间死了宁可少一条，不重复刷屏）。两步各自兜错只记日志。返回这次算不算播了 */
export async function announceTaskEnd(t: WorkTask, send: (ok: boolean) => Promise<unknown>, mark: (id: string, patch: Pick<WorkTask, "endNotice">) => unknown,
  opts: { now?: Date; log?: (msg: string) => void } = {}): Promise<boolean> {
  const ok = endOutcome(t);
  if (ok === null || !endNoticeDue(t)) return false;
  const log = opts.log ?? (() => {});
  const endNotice: EndNotice = { at: (opts.now ?? new Date()).toISOString(), ok, ...(typeof t.exitCode === "number" ? { exitCode: t.exitCode } : {}) };
  try { mark(t.id, { endNotice }); } catch (e) { log(`task-end [${t.id}] 结束标记没落盘（可能重复播一次）：${e instanceof Error ? e.message : e}`); }
  t.endNotice = endNotice;
  try { await send(ok); } catch (e) { log(`task-end [${t.id}] 播报失败：${e instanceof Error ? e.message : e}`); }
  return true;
}
