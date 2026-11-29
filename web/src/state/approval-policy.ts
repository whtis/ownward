// 审批策略四开关（config.approval → /api/state.approval）的前端副本。单独一个模块、只依赖 signals：
// 纯逻辑模块（work/list-model.ts 的 capsuleFor）要读它，又不能连带加载 state.ts（那边一加载就碰 document / navigator）。
// state.ts 的 setState 每次拿到 /api/state 或 SSE state 就写一次；老 daemon 没这个字段 = null，各处按默认读。
import { signal } from "@preact/signals";

export type ApprovalPolicyState = {
  /** session = 高危只许记到本任务；always-ask = 高危每次都问、连本任务也不能记 */
  highRisk: "session" | "always-ask";
  /** Codex 预审：请求到人之前先判一次风险 */
  precheck: { enabled: boolean; engine: string; timeoutSec: number };
  /** 手机胶囊「允许一次」：false 时胶囊只给「看」 */
  mobileQuickAllow: boolean;
  /** 同一件事同时只显示一个待处理请求 */
  oneAtATime: boolean;
};

export const approvalPolicy = signal<ApprovalPolicyState | null>(null);
