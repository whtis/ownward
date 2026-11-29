// Kernel 自己开的决策卡的选项文案（叶子模块：开卡的地方和 choice-handlers.ts 都从这里取，免得两边各写一份对不上）。
// DESIGN.md §10：按钮写动作；2–4 个（与扩展开卡的限制同一条，kernel/extensions/action-scope.ts）。
export const PIPELINE_DONE = { release: "标记已上线", later: "先放着" } as const;
export const PIPELINE_HALT = { retry: "从这一段重来", later: "先放着" } as const;
export const EVOLVE_READY = { apply: "上线", skip: "不上线" } as const;
export const TASK_FAIL = { retry: "重试", ack: "知道了" } as const;
export const TASK_STUCK = { interrupt: "中断本轮", wait: "再等等" } as const;
/** 结论送达兜底（wake-guard.ts）：对方已终态、结论没送到的告警卡 */
export const WAKE_STUCK = { resend: "重新送一次", ack: "知道了" } as const;
/** 兜底一直要靠重送：常规巡检多半卡住了（wake-guard.ts healthCard） */
export const WAKE_HEALTH = { restart: "重启 daemon", ack: "知道了" } as const;

/** 上游熔断（heartbeat-breaker.ts）：账号级错误已停止后台 AI。恢复 = 人工清 breaker.json 重新放行；
 *  先放着 = 还没修好上游，只关卡（设置页有常驻恢复入口兜底，不会失去恢复能力）。 */
export const BREAKER_PAUSED = { resume: "恢复后台 AI", later: "先放着" } as const;

export const optionsOf = (o: Record<string, string>): string[] => Object.values(o);
