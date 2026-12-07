// 只读 MCP 工具 ownward_insights：供主助手与声明式自定义视图查询 Ownward 本地运行洞察。
import { registerAgentTool } from "../agent-tool-registry.ts";
import { computeInsights, INSIGHTS_SWEEP_MAX_AGE_MS, parseInsightsDays, sweepInsights } from "./index.ts";
import { STATS_SWEEP_MAX_AGE_MS, sweepUsage } from "../usage-stats.ts";

registerAgentTool({
  name: "ownward_insights",
  description: "只读查询 Ownward 本地运行洞察：角色健康度与休眠识别、人机交互摩擦度（单轮收口率/审批卡点/上下文压缩热点）、总管编排工具分布、Shift 定时任务健康度、Worktree 可清理状态与引擎可靠性（已脱敏，不含正文）。",
  inputSchema: {
    type: "object",
    properties: {
      days: {
        type: "integer",
        description: "统计时间窗天数（1–90，常用 7 / 14 / 30，默认 7）",
      },
      refresh: {
        type: "boolean",
        description: "是否强制触发增量补扫与 Worktree 后台刷新（默认 false）",
      },
    },
  },
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  kinds: ["org-main"],
  async handler(_caller, args) {
    const days = parseInsightsDays(args.days !== undefined ? String(args.days) : undefined);
    const refresh = args.refresh === true;
    await sweepUsage({ maxAgeMs: refresh ? 0 : STATS_SWEEP_MAX_AGE_MS });
    const sweepReport = await sweepInsights({ maxAgeMs: refresh ? 0 : INSIGHTS_SWEEP_MAX_AGE_MS });
    return await computeInsights({ days, refresh, sweepReport });
  },
});
