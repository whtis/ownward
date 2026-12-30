// 插件与用户自定义功能视图（Custom Views）注册表与持久化：
// - 支持三种标准视图类型：
//   1. `declarative`：纯 JSON 声明式数据看板（可绑定内部只读 API 如 `/api/portfolio`、`/api/insights` 或任意只读 MCP 工具，
//      支持顶部时间窗等分段控件、KPI 指标卡、趋势柱图、横向分布条、键值卡、可筛选/可排序/可展开明细表与站内跳转）；
//   2. `iframe`：嵌入本地标准插件自带 Web 面板（如 Content Studio `http://127.0.0.1:4521` 或 `/api/plugins/<id>/...`）；
//   3. `sources`：内置「消息与外部会话」（原一级「来源」Tab 合并入插件中心，同样支持按需固定回左侧栏）。
// - 「资产总览（portfolio）」与「运行洞察（insights）」均为标准 `declarative` 种子视图，支持编辑定义、启停与一键固定到左侧导航栏。

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "fs";
import { join } from "path";
import { DATA } from "../util.ts";

export type CustomViewIcon = "chart" | "wallet" | "send" | "globe" | "layers" | "terminal" | "sparkles" | "table";
export type CustomViewKind = "declarative" | "iframe" | "sources";
export type CustomViewOrigin = "seed" | "plugin" | "user";

export type ViewValueFormat =
  | "usd"
  | "hkd"
  | "cny"
  | "signedUsd"
  | "money"
  | "signedMoney"
  | "percent"
  | "number"
  | "integer"
  | "decimal"
  | "tokens"
  | "durationMs"
  | "sizeKb"
  | "relativeTime"
  | "statusBadge"
  | "routeLink"
  | "badges"
  | "text";

export interface ViewStatusStyle {
  label: string;
  tone?: "ok" | "warn" | "bad" | "idle";
}

export interface ViewDataSource {
  type: "http" | "mcp";
  /** type === "http" 时必填，限定站内 `/api/...` 只读路径 */
  path?: string;
  /** type === "mcp" 时必填：远程连接器 appId（如 ibkr / longbridge）或 `"local"`（本地插件注册的 agent 工具） */
  appId?: string;
  toolName?: string;
  args?: Record<string, unknown>;
}

export interface ViewControlOption {
  value: string;
  label: string;
}

export interface ViewControlSpec {
  id: string;
  param: string;
  label?: string;
  type: "segmented";
  defaultValue: string;
  options: ViewControlOption[];
}

export interface ViewActionLinkSpec {
  label: string;
  /** 仅允许站内 SPA 路由 `?tab=...` */
  route: string;
}

export interface ViewMetricSpec {
  id: string;
  label: string;
  path: string;
  subPath?: string;
  tonePath?: string;
  format?: ViewValueFormat;
}

export interface ViewFilterSpec {
  key: string;
  label: string;
  field?: string;
  equals?: string | number | boolean;
  gt?: number;
}

export interface ViewColumnSpec {
  key: string;
  label: string;
  path: string;
  subPath?: string;
  align?: "left" | "right";
  format?: ViewValueFormat;
  currencyPath?: string;
  routePath?: string;
  sortable?: boolean;
  statusMap?: Record<string, ViewStatusStyle>;
}

export interface ViewTrendSeriesSpec {
  key: string;
  label: string;
  path: string;
  tone?: "chart-1" | "chart-2";
}

export interface ViewKvItemSpec {
  label: string;
  path: string;
  subPath?: string;
  format?: ViewValueFormat;
  tonePath?: string;
}

export interface ViewSectionSpec {
  id: string;
  title: string;
  description?: string;
  type: "account-cards" | "table" | "json" | "bar-list" | "trend-bars" | "kv-cards";
  rowsPath: string;
  span?: "full" | "half";
  collapsible?: boolean;
  defaultCollapsed?: boolean;
  subRowsPath?: string;
  subColumns?: ViewColumnSpec[];
  emptyText?: string;
  filters?: ViewFilterSpec[];
  columns?: ViewColumnSpec[];
  maxRows?: number;
  defaultSortKey?: string;
  defaultSortDir?: "asc" | "desc";
  // bar-list 专用配置
  labelPath?: string;
  subLabelPath?: string;
  valuePath?: string;
  valueFormat?: ViewValueFormat;
  secondaryPath?: string;
  secondaryFormat?: ViewValueFormat;
  maxItems?: number;
  // trend-bars 专用配置
  xPath?: string;
  series?: ViewTrendSeriesSpec[];
  tooltipSubPath?: string;
  // kv-cards 专用配置
  items?: ViewKvItemSpec[];
}

export interface CustomViewSpec {
  id: string;
  name: string;
  shortName: string;
  description: string;
  icon: CustomViewIcon;
  kind: CustomViewKind;
  origin: CustomViewOrigin;
  pluginId?: string;
  localOnly?: boolean;
  enabled: boolean;
  pinned: boolean;
  iframeUrl?: string;
  connectors?: string[];
  controls?: ViewControlSpec[];
  actions?: ViewActionLinkSpec[];
  dataSource?: ViewDataSource;
  metrics?: ViewMetricSpec[];
  sections?: ViewSectionSpec[];
}

export interface PinnedViewSummary {
  id: string;
  name: string;
  shortName: string;
  icon: CustomViewIcon;
}

interface StoredViewOverride {
  enabled?: boolean;
  pinned?: boolean;
  spec?: CustomViewSpec;
}

interface StoredViewsFile {
  overrides: Record<string, StoredViewOverride>;
  userViews: CustomViewSpec[];
}

const VIEW_ID_RE = /^[a-z0-9][a-z0-9-]{1,39}$/;
const PARAM_RE = /^[a-zA-Z][a-zA-Z0-9_-]{0,31}$/;
const INTERNAL_ROUTE_RE = /^\?tab=(?:work|today|roles|notes|plugins|settings)(?:&[a-zA-Z0-9_=%.:-]{1,120})*$/;
const RESERVED_VIEW_IDS = new Set(["installed", "views", "new"]);
const VALID_ICONS = new Set<CustomViewIcon>(["chart", "wallet", "send", "globe", "layers", "terminal", "sparkles", "table"]);
const VALID_SECTION_TYPES = new Set<ViewSectionSpec["type"]>(["account-cards", "table", "json", "bar-list", "trend-bars", "kv-cards"]);
const VALID_FORMATS = new Set<ViewValueFormat>([
  "usd", "hkd", "cny", "signedUsd", "money", "signedMoney", "percent", "number",
  "integer", "decimal", "tokens", "durationMs", "sizeKb", "relativeTime", "statusBadge", "routeLink", "badges", "text",
]);

export const PORTFOLIO_SEED_VIEW: CustomViewSpec = {
  id: "portfolio",
  name: "资产总览",
  shortName: "资产",
  description: "聚合 IBKR 盈透证券与长桥证券双账户只读净值、多币种现金及跨券商股票/期权合并持仓。",
  icon: "wallet",
  kind: "declarative",
  origin: "seed",
  enabled: true,
  pinned: false,
  connectors: ["ibkr", "longbridge"],
  dataSource: {
    type: "http",
    path: "/api/portfolio",
  },
  metrics: [
    { id: "net-worth", label: "总净资产 (USD)", path: "totals.netWorthUsd", format: "usd" },
    { id: "market-val", label: "持仓总市值", path: "totals.marketValueUsd", format: "usd" },
    { id: "cash", label: "现金合计", path: "totals.cashUsd", format: "usd" },
    { id: "upnl", label: "未实现盈亏", path: "totals.unrealizedPnlUsd", format: "signedUsd" },
  ],
  sections: [
    {
      id: "accounts",
      title: "券商账户净值与现金构成",
      type: "account-cards",
      rowsPath: "accounts",
      emptyText: "尚未连接券商账户，请在上方点击「连接账户」完成只读 OAuth 授权。",
    },
    {
      id: "holdings",
      title: "跨券商合并持仓",
      type: "table",
      rowsPath: "groups",
      subRowsPath: "legs",
      emptyText: "当前已连接账户暂无股票或期权持仓",
      filters: [
        { key: "all", label: "全部" },
        { key: "us", label: "美股", field: "market", equals: "US" },
        { key: "hk", label: "港股", field: "market", equals: "HK" },
        { key: "options", label: "含期权", field: "hasOptions", equals: true },
      ],
      columns: [
        { key: "underlying", label: "标的", path: "underlying", subPath: "name", align: "left", format: "text" },
        { key: "brokers", label: "账户分布", path: "brokers", align: "left", format: "badges" },
        { key: "equityQty", label: "正股数量", path: "equityQuantity", align: "right", format: "number" },
        { key: "optQty", label: "期权合约(张)", path: "optionContracts", align: "right", format: "number" },
        { key: "mv", label: "合并市值 (USD)", path: "marketValueUsd", align: "right", format: "usd" },
        { key: "weight", label: "仓位占比", path: "weightPct", align: "right", format: "percent" },
        { key: "pnl", label: "未实现盈亏", path: "unrealizedPnlUsd", align: "right", format: "signedUsd" },
      ],
    },
  ],
};

export const INSIGHTS_SEED_VIEW: CustomViewSpec = {
  id: "insights",
  name: "运行洞察",
  shortName: "洞察",
  description: "Ownward 本地运行台账多维统计：角色活跃与休眠、单轮收口与审批卡点、总管编排分布、Shift 与 Worktree 健康度。",
  icon: "chart",
  kind: "declarative",
  origin: "seed",
  enabled: true,
  pinned: false,
  controls: [
    {
      id: "window",
      param: "days",
      label: "统计窗口",
      type: "segmented",
      defaultValue: "7",
      options: [
        { value: "7", label: "7 天" },
        { value: "14", label: "14 天" },
        { value: "30", label: "30 天" },
      ],
    },
  ],
  actions: [
    { label: "系统状态与用量", route: "?tab=settings&item=status" },
    { label: "定时排期", route: "?tab=today&todayView=calendar" },
  ],
  dataSource: {
    type: "http",
    path: "/api/insights",
  },
  metrics: [
    { id: "active-roles", label: "活跃角色", path: "totals.activeRoles", subPath: "totals.activeRolesSub", format: "integer" },
    { id: "total-tasks", label: "窗口任务数", path: "totals.totalTasks", subPath: "totals.totalTasksSub", format: "integer" },
    { id: "single-turn", label: "单轮收口率", path: "totals.singleTurnRatePct", subPath: "totals.singleTurnSub", format: "percent" },
    { id: "approval-auto", label: "审批自动放行", path: "totals.approvalAutoRatePct", subPath: "totals.approvalSub", format: "percent" },
    { id: "orchestrator", label: "主助手编排动作", path: "totals.orchestratorCalls", subPath: "totals.orchestratorSub", format: "integer" },
    { id: "compactions", label: "上下文压缩", path: "totals.compactionsCount", subPath: "totals.compactionsSub", format: "integer" },
    { id: "shift-rate", label: "Shift 成功率", path: "totals.shiftSuccessRatePct", subPath: "totals.shiftSub", format: "percent" },
    { id: "worktree-kb", label: "Worktree 可回收", path: "totals.worktreeReclaimableKb", subPath: "totals.worktreeSub", format: "sizeKb" },
  ],
  sections: [
    {
      id: "daily-activity",
      title: "每日任务收口趋势",
      description: "按本地自然日统计新建任务的单轮直出与多轮追问分布",
      type: "trend-bars",
      span: "full",
      rowsPath: "dailyActivity",
      xPath: "day",
      valueFormat: "integer",
      tooltipSubPath: "tooltipSub",
      emptyText: "该时间窗内暂无任务活动",
      series: [
        { key: "singleTurn", label: "单轮收口", path: "singleTurn", tone: "chart-1" },
        { key: "multiTurn", label: "多轮追问", path: "multiTurn", tone: "chart-2" },
      ],
    },
    {
      id: "role-health",
      title: "角色健康度与活跃分布",
      description: "识别高频核心角色与窗口内零任务的休眠角色",
      type: "table",
      span: "full",
      rowsPath: "roleHealth.roles",
      emptyText: "暂无在岗角色记录",
      maxRows: 12,
      filters: [
        { key: "all", label: "全部" },
        { key: "active", label: "活跃", field: "status", equals: "active" },
        { key: "low", label: "低活跃", field: "status", equals: "low" },
        { key: "dormant", label: "休眠", field: "status", equals: "dormant" },
      ],
      columns: [
        { key: "roleName", label: "角色", path: "roleName", subPath: "roleKindLabel", align: "left", format: "routeLink", routePath: "route", sortable: true },
        {
          key: "status",
          label: "状态",
          path: "status",
          align: "left",
          format: "statusBadge",
          statusMap: {
            active: { label: "活跃", tone: "ok" },
            low: { label: "低活跃", tone: "warn" },
            dormant: { label: "休眠", tone: "idle" },
          },
        },
        { key: "tasks", label: "任务", path: "tasks", align: "right", format: "integer", sortable: true },
        { key: "turns", label: "轮次", path: "turns", align: "right", format: "integer", sortable: true },
        { key: "avgTurns", label: "均轮次", path: "avgTurnsPerTask", align: "right", format: "decimal", sortable: true },
        { key: "singleRate", label: "单轮率", path: "singleTurnRatePct", align: "right", format: "percent", sortable: true },
        { key: "avgDur", label: "均轮耗时", path: "avgDurationMs", align: "right", format: "durationMs", sortable: true },
        { key: "compacts", label: "压缩", path: "compactions", align: "right", format: "integer", sortable: true },
        { key: "lastActiveAt", label: "最近活跃", path: "lastActiveAt", align: "right", format: "relativeTime", sortable: true },
      ],
    },
    {
      id: "orchestrator-actions",
      title: "主助手与编排动作分布",
      description: "主助手派发、续推、协作、问询卡与只读查询占比",
      type: "bar-list",
      span: "half",
      rowsPath: "orchestration.actions",
      labelPath: "label",
      valuePath: "value",
      valueFormat: "integer",
      secondaryPath: "sharePct",
      secondaryFormat: "percent",
      maxItems: 8,
      emptyText: "该时间窗内暂无编排动作记录",
    },
    {
      id: "approval-via",
      title: "审批放行与处理渠道",
      description: "策略 / 规则自动放行与人工各端处理分布",
      type: "bar-list",
      span: "half",
      rowsPath: "orchestration.approvalVia",
      labelPath: "label",
      valuePath: "value",
      valueFormat: "integer",
      secondaryPath: "sharePct",
      secondaryFormat: "percent",
      maxItems: 8,
      emptyText: "该时间窗内暂无审批决策记录",
    },
    {
      id: "approval-hotspots",
      title: "人机审批卡点与等待延迟",
      description: "按脱敏后的工具与命令模式聚合，定位高频打断与最长等待项",
      type: "table",
      span: "full",
      rowsPath: "friction.approvalHotspots",
      emptyText: "该时间窗内暂无审批卡点记录",
      maxRows: 10,
      filters: [
        { key: "all", label: "全部" },
        { key: "human", label: "需人工", field: "humanCount", gt: 0 },
        { key: "risky", label: "高危", field: "risky", equals: true },
      ],
      columns: [
        { key: "label", label: "卡点模式", path: "label", subPath: "kindLabel", align: "left", format: "text", sortable: true },
        { key: "total", label: "总次数", path: "total", align: "right", format: "integer", sortable: true },
        { key: "autoRate", label: "自动放行", path: "autoRatePct", align: "right", format: "percent", sortable: true },
        { key: "human", label: "人工处理", path: "humanCount", align: "right", format: "integer", sortable: true },
        { key: "deny", label: "拒绝", path: "denyCount", align: "right", format: "integer", sortable: true },
        { key: "p50", label: "等待 P50", path: "waitP50Ms", align: "right", format: "durationMs", sortable: true },
        { key: "p90", label: "等待 P90", path: "waitP90Ms", align: "right", format: "durationMs", sortable: true },
      ],
    },
    {
      id: "context-hotspots",
      title: "多轮追问与上下文膨胀热点",
      description: "识别反复人工纠偏、触发 /compact 或上下文峰值偏高的任务（点击直达原会话）",
      type: "table",
      span: "full",
      rowsPath: "friction.contextHotspots",
      emptyText: "该时间窗内暂无高追问或上下文膨胀任务",
      maxRows: 10,
      filters: [
        { key: "all", label: "全部" },
        { key: "compact", label: "含压缩", field: "hasCompact", equals: true },
        { key: "follow", label: "高追问 (≥2)", field: "highFollowUp", equals: true },
      ],
      columns: [
        { key: "headline", label: "任务", path: "headline", subPath: "roleName", align: "left", format: "routeLink", routePath: "route", sortable: true },
        { key: "provider", label: "引擎", path: "provider", align: "left", format: "text", sortable: true },
        { key: "followUps", label: "人工追问", path: "userFollowUps", align: "right", format: "integer", sortable: true },
        { key: "turns", label: "总轮次", path: "turns", align: "right", format: "integer", sortable: true },
        { key: "compacts", label: "压缩", path: "compactions", align: "right", format: "integer", sortable: true },
        { key: "peak", label: "峰值上下文", path: "peakContextTokens", align: "right", format: "tokens", sortable: true },
        { key: "peakPct", label: "窗口占用", path: "peakUsagePct", align: "right", format: "percent", sortable: true },
        { key: "lastAt", label: "最近活跃", path: "lastAt", align: "right", format: "relativeTime", sortable: true },
      ],
    },
    {
      id: "engine-reliability",
      title: "引擎活跃占比与可靠性",
      description: "各执行引擎的轮次占比、平均单轮耗时与运行成功率（费用明细见设置 → 系统状态）",
      type: "table",
      span: "half",
      rowsPath: "delivery.engines",
      emptyText: "该时间窗内暂无引擎执行记录",
      columns: [
        { key: "label", label: "引擎", path: "label", align: "left", format: "text", sortable: true },
        { key: "turns", label: "轮次", path: "turns", align: "right", format: "integer", sortable: true },
        { key: "share", label: "占比", path: "turnSharePct", align: "right", format: "percent", sortable: true },
        { key: "avgDur", label: "均耗时", path: "avgDurationMs", align: "right", format: "durationMs", sortable: true },
        { key: "rate", label: "成功率", path: "successRatePct", align: "right", format: "percent", sortable: true },
        { key: "fail", label: "失败", path: "failedRuns", align: "right", format: "integer", sortable: true },
      ],
    },
    {
      id: "mcp-tools",
      title: "Agent MCP 工具调用明细",
      description: "实时记录 /mcp/agent 工具调用频次、错误数与响应延迟（不含参数正文）",
      type: "table",
      span: "half",
      rowsPath: "orchestration.mcpTools",
      emptyText: "尚未采集到新的 MCP 工具调用（自本次升级后自动开始记录）",
      maxRows: 8,
      columns: [
        { key: "tool", label: "工具", path: "tool", subPath: "callerKind", align: "left", format: "text", sortable: true },
        { key: "calls", label: "调用", path: "calls", align: "right", format: "integer", sortable: true },
        { key: "errors", label: "出错", path: "errors", align: "right", format: "integer", sortable: true },
        { key: "avgDur", label: "均延迟", path: "avgDurationMs", align: "right", format: "durationMs", sortable: true },
      ],
    },
    {
      id: "shift-health",
      title: "Shift 定时任务健康度",
      description: "增量持久化的定时运行历史，突破最近 30 条滚动窗口限制",
      type: "table",
      span: "full",
      rowsPath: "delivery.shifts.jobs",
      emptyText: "当前尚未配置 Shift 定时任务",
      maxRows: 10,
      filters: [
        { key: "all", label: "全部" },
        { key: "enabled", label: "启用中", field: "enabled", equals: true },
        { key: "errors", label: "有失败", field: "hasErrors", equals: true },
      ],
      columns: [
        { key: "name", label: "定时任务", path: "name", subPath: "roleName", align: "left", format: "text", sortable: true },
        { key: "sched", label: "排期", path: "scheduleText", align: "left", format: "text" },
        {
          key: "status",
          label: "状态",
          path: "status",
          align: "left",
          format: "statusBadge",
          statusMap: {
            healthy: { label: "正常", tone: "ok" },
            degraded: { label: "偶发失败", tone: "warn" },
            failing: { label: "连续异常", tone: "bad" },
            paused: { label: "已暂停", tone: "idle" },
            idle: { label: "待触发", tone: "idle" },
          },
        },
        { key: "runs", label: "运行", path: "runs", align: "right", format: "integer", sortable: true },
        { key: "rate", label: "成功率", path: "successRatePct", align: "right", format: "percent", sortable: true },
        { key: "consec", label: "连败", path: "consecutiveErrors", align: "right", format: "integer", sortable: true },
        { key: "lastRunAt", label: "最近运行", path: "lastRunAt", align: "right", format: "relativeTime", sortable: true },
      ],
    },
    {
      id: "worktree-health",
      title: "Worktree 体量与可清理状态",
      description: "后台异步快照（15 分钟缓存，仅展示目录名与所属项目名，不暴露本机绝对路径）",
      type: "table",
      span: "full",
      rowsPath: "delivery.worktrees.entries",
      emptyText: "当前无隔离 Worktree 目录或正在后台首次扫描",
      maxRows: 10,
      filters: [
        { key: "all", label: "全部" },
        { key: "clean", label: "可清理", field: "state", equals: "clean" },
        { key: "unmerged", label: "未合并", field: "state", equals: "unmerged" },
        { key: "dirty", label: "未提交", field: "state", equals: "dirty" },
        { key: "busy", label: "运行中", field: "state", equals: "busy" },
      ],
      columns: [
        { key: "name", label: "目录", path: "name", subPath: "projectName", align: "left", format: "text", sortable: true },
        { key: "branch", label: "分支", path: "branch", align: "left", format: "text" },
        {
          key: "state",
          label: "状态",
          path: "state",
          align: "left",
          format: "statusBadge",
          statusMap: {
            clean: { label: "可清理", tone: "ok" },
            unmerged: { label: "未合并", tone: "warn" },
            dirty: { label: "未提交", tone: "bad" },
            busy: { label: "运行中", tone: "ok" },
            orphan: { label: "孤立目录", tone: "warn" },
          },
        },
        { key: "sizeKb", label: "占用空间", path: "sizeKb", align: "right", format: "sizeKb", sortable: true },
        { key: "dirty", label: "脏文件", path: "dirty", align: "right", format: "integer", sortable: true },
        { key: "unmerged", label: "未合提交", path: "unmergedCommits", align: "right", format: "integer", sortable: true },
        { key: "lastActiveAt", label: "最近活跃", path: "lastActiveAt", align: "right", format: "relativeTime", sortable: true },
      ],
    },
  ],
};

export const SOURCES_SEED_VIEW: CustomViewSpec = {
  id: "sources",
  name: "消息与外部会话",
  shortName: "来源",
  description: "查看飞书消息流、追踪或接管本机 Claude / Codex / AGY 外部终端会话，以及检索系统通知流。",
  icon: "send",
  kind: "sources",
  origin: "seed",
  enabled: true,
  pinned: false,
};

const SEED_VIEWS: readonly CustomViewSpec[] = [PORTFOLIO_SEED_VIEW, INSIGHTS_SEED_VIEW, SOURCES_SEED_VIEW];

function viewsFilePath(dataRoot = DATA): string {
  return join(dataRoot, "plugins", "custom-views.json");
}

function readStoredViews(dataRoot = DATA): StoredViewsFile {
  const f = viewsFilePath(dataRoot);
  if (!existsSync(f)) return { overrides: {}, userViews: [] };
  try {
    const raw = JSON.parse(readFileSync(f, "utf8"));
    const overrides = raw?.overrides && typeof raw.overrides === "object" && !Array.isArray(raw.overrides)
      ? raw.overrides as Record<string, StoredViewOverride>
      : {};
    const userViews = Array.isArray(raw?.userViews) ? raw.userViews as CustomViewSpec[] : [];
    return { overrides, userViews };
  } catch {
    return { overrides: {}, userViews: [] };
  }
}

function writeStoredViews(store: StoredViewsFile, dataRoot = DATA): void {
  const dir = join(dataRoot, "plugins");
  mkdirSync(dir, { recursive: true });
  const f = viewsFilePath(dataRoot);
  const tmp = `${f}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(store, null, 2) + "\n");
  renameSync(tmp, f);
}

function sanitizeIframeUrl(raw: unknown): string {
  const s = typeof raw === "string" ? raw.trim() : "";
  if (!s) throw new Error("缺少页面地址 iframeUrl");
  if (s.startsWith("/api/plugins/")) return s;
  let parsed: URL;
  try {
    parsed = new URL(s);
  } catch {
    throw new Error("页面地址必须是合法的 http(s) URL 或 /api/plugins/... 路径");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("页面地址仅允许 http 或 https 协议");
  }
  return parsed.toString();
}

function sanitizeDataSource(raw: unknown): ViewDataSource {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("声明式视图缺少 dataSource 配置");
  }
  const r = raw as Record<string, unknown>;
  if (r.type === "mcp") {
    const appId = typeof r.appId === "string" ? r.appId.trim() : "";
    const toolName = typeof r.toolName === "string" ? r.toolName.trim() : "";
    if (!appId || !toolName) throw new Error("MCP 数据源需填写 appId 与 toolName");
    const args = r.args && typeof r.args === "object" && !Array.isArray(r.args) ? r.args as Record<string, unknown> : undefined;
    return { type: "mcp", appId, toolName, ...(args ? { args } : {}) };
  }
  const path = typeof r.path === "string" ? r.path.trim() : "";
  if (!path.startsWith("/api/") || path.includes("..")) {
    throw new Error("HTTP 数据源路径必须以 /api/ 开头");
  }
  return { type: "http", path };
}

function sanitizeFormat(raw: unknown): ViewValueFormat | undefined {
  return typeof raw === "string" && VALID_FORMATS.has(raw as ViewValueFormat) ? (raw as ViewValueFormat) : undefined;
}

function sanitizeStatusMap(raw: unknown): Record<string, ViewStatusStyle> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, ViewStatusStyle> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!k || !v || typeof v !== "object" || Array.isArray(v)) continue;
    const rec = v as Record<string, unknown>;
    const label = typeof rec.label === "string" ? rec.label.trim().slice(0, 24) : "";
    if (!label) continue;
    const tone = rec.tone === "ok" || rec.tone === "warn" || rec.tone === "bad" || rec.tone === "idle" ? rec.tone : undefined;
    out[k.slice(0, 40)] = tone ? { label, tone } : { label };
  }
  return Object.keys(out).length ? out : undefined;
}

function sanitizeColumns(raw: unknown): ViewColumnSpec[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const cols: ViewColumnSpec[] = raw
    .filter((c): c is Record<string, unknown> => !!c && typeof c === "object" && typeof c.path === "string")
    .slice(0, 16)
    .map((c, cIdx) => {
      const format = sanitizeFormat(c.format);
      const statusMap = sanitizeStatusMap(c.statusMap);
      return {
        key: typeof c.key === "string" && c.key.trim() ? c.key.trim() : `col-${cIdx + 1}`,
        label: String(c.label || c.path || "").trim().slice(0, 40),
        path: String(c.path || "").trim(),
        ...(typeof c.subPath === "string" && c.subPath.trim() ? { subPath: c.subPath.trim() } : {}),
        ...(c.align === "right" ? { align: "right" as const } : { align: "left" as const }),
        ...(format ? { format } : {}),
        ...(typeof c.currencyPath === "string" && c.currencyPath.trim() ? { currencyPath: c.currencyPath.trim() } : {}),
        ...(typeof c.routePath === "string" && c.routePath.trim() ? { routePath: c.routePath.trim() } : {}),
        ...(c.sortable === true ? { sortable: true } : {}),
        ...(statusMap ? { statusMap } : {}),
      };
    });
  return cols.length ? cols : undefined;
}

function sanitizeControls(raw: unknown): ViewControlSpec[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: ViewControlSpec[] = [];
  for (let i = 0; i < Math.min(raw.length, 4); i++) {
    const c = raw[i];
    if (!c || typeof c !== "object" || Array.isArray(c)) continue;
    const rec = c as Record<string, unknown>;
    const param = typeof rec.param === "string" ? rec.param.trim() : "";
    if (!PARAM_RE.test(param)) continue;
    const options = Array.isArray(rec.options)
      ? rec.options
          .filter((o): o is Record<string, unknown> => !!o && typeof o === "object" && typeof o.value === "string" && typeof o.label === "string")
          .slice(0, 8)
          .map((o) => ({ value: String(o.value).trim().slice(0, 32), label: String(o.label).trim().slice(0, 24) }))
          .filter((o) => !!o.value && !!o.label)
      : [];
    if (options.length < 2) continue;
    const defRaw = typeof rec.defaultValue === "string" ? rec.defaultValue.trim() : "";
    const defaultValue = options.some((o) => o.value === defRaw) ? defRaw : options[0]!.value;
    out.push({
      id: typeof rec.id === "string" && rec.id.trim() ? rec.id.trim().slice(0, 32) : `ctl-${i + 1}`,
      param,
      ...(typeof rec.label === "string" && rec.label.trim() ? { label: rec.label.trim().slice(0, 32) } : {}),
      type: "segmented",
      defaultValue,
      options,
    });
  }
  return out.length ? out : undefined;
}

function sanitizeActions(raw: unknown): ViewActionLinkSpec[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: ViewActionLinkSpec[] = [];
  for (const item of raw.slice(0, 4)) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const label = typeof rec.label === "string" ? rec.label.trim().slice(0, 32) : "";
    const route = typeof rec.route === "string" ? rec.route.trim() : "";
    if (!label || !INTERNAL_ROUTE_RE.test(route)) continue;
    out.push({ label, route });
  }
  return out.length ? out : undefined;
}

export function validateCustomViewInput(raw: Record<string, unknown>, origin: CustomViewOrigin = "user", pluginId?: string): CustomViewSpec {
  const id = String(raw.id || "").trim().toLowerCase();
  if (!VIEW_ID_RE.test(id)) {
    throw new Error("视图 ID 仅允许小写字母、数字与连字符（2–40 字符）");
  }
  if (RESERVED_VIEW_IDS.has(id)) {
    throw new Error(`视图 ID "${id}" 为系统保留名`);
  }
  const name = String(raw.name || "").trim().slice(0, 60);
  if (!name) throw new Error("缺少视图名称 name");
  const shortName = (typeof raw.shortName === "string" && raw.shortName.trim() ? raw.shortName.trim() : name).slice(0, 6);
  const description = typeof raw.description === "string" ? raw.description.trim().slice(0, 240) : "";
  const iconRaw = String(raw.icon || "layers") as CustomViewIcon;
  const icon: CustomViewIcon = VALID_ICONS.has(iconRaw) ? iconRaw : "layers";
  const kind: CustomViewKind = raw.kind === "iframe" ? "iframe" : raw.kind === "sources" ? "sources" : "declarative";
  const enabled = raw.enabled !== false;
  const pinned = raw.pinned === true;

  if (kind === "sources") {
    return { id, name, shortName, description, icon, kind, origin, ...(pluginId ? { pluginId } : {}), enabled, pinned };
  }
  if (kind === "iframe") {
    const iframeUrl = sanitizeIframeUrl(raw.iframeUrl);
    return { id, name, shortName, description, icon, kind, origin, ...(pluginId ? { pluginId } : {}), enabled, pinned, iframeUrl };
  }

  const dataSource = sanitizeDataSource(raw.dataSource);
  const connectors = Array.isArray(raw.connectors)
    ? [...new Set(raw.connectors.filter((x): x is string => typeof x === "string" && !!x.trim()).map((x) => x.trim().toLowerCase()))]
    : undefined;
  const controls = sanitizeControls(raw.controls);
  const actions = sanitizeActions(raw.actions);

  const metrics: ViewMetricSpec[] = Array.isArray(raw.metrics)
    ? raw.metrics
        .filter((m): m is Record<string, unknown> => !!m && typeof m === "object")
        .slice(0, 12)
        .map((m, idx) => {
          const format = sanitizeFormat(m.format);
          return {
            id: typeof m.id === "string" && m.id.trim() ? m.id.trim() : `m-${idx + 1}`,
            label: String(m.label || m.path || `指标 ${idx + 1}`).trim().slice(0, 40),
            path: String(m.path || "").trim(),
            ...(typeof m.subPath === "string" && m.subPath.trim() ? { subPath: m.subPath.trim() } : {}),
            ...(typeof m.tonePath === "string" && m.tonePath.trim() ? { tonePath: m.tonePath.trim() } : {}),
            ...(format ? { format } : {}),
          };
        })
        .filter((m) => !!m.path)
    : [];

  const sections: ViewSectionSpec[] = Array.isArray(raw.sections)
    ? raw.sections
        .filter((s): s is Record<string, unknown> => !!s && typeof s === "object")
        .slice(0, 16)
        .map((s, idx) => {
          const type: ViewSectionSpec["type"] = VALID_SECTION_TYPES.has(s.type as ViewSectionSpec["type"])
            ? (s.type as ViewSectionSpec["type"])
            : "table";
          const columns = sanitizeColumns(s.columns);
          const subColumns = sanitizeColumns(s.subColumns);
          const filters: ViewFilterSpec[] | undefined = Array.isArray(s.filters)
            ? s.filters
                .filter((f): f is Record<string, unknown> => !!f && typeof f === "object" && typeof f.label === "string")
                .slice(0, 10)
                .map((f, fIdx) => ({
                  key: typeof f.key === "string" && f.key.trim() ? f.key.trim() : `f-${fIdx + 1}`,
                  label: String(f.label).trim().slice(0, 24),
                  ...(typeof f.field === "string" && f.field.trim() ? { field: f.field.trim() } : {}),
                  ...(f.equals !== undefined ? { equals: f.equals as string | number | boolean } : {}),
                  ...(typeof f.gt === "number" ? { gt: f.gt } : {}),
                }))
            : undefined;
          const series: ViewTrendSeriesSpec[] | undefined = Array.isArray(s.series)
            ? s.series
                .filter((sr): sr is Record<string, unknown> => !!sr && typeof sr === "object" && typeof sr.path === "string")
                .slice(0, 2)
                .map((sr, sIdx) => ({
                  key: typeof sr.key === "string" && sr.key.trim() ? sr.key.trim() : `s-${sIdx + 1}`,
                  label: String(sr.label || sr.path || `系列 ${sIdx + 1}`).trim().slice(0, 32),
                  path: String(sr.path).trim(),
                  tone: sr.tone === "chart-2" ? "chart-2" : "chart-1",
                }))
            : undefined;
          const items: ViewKvItemSpec[] | undefined = Array.isArray(s.items)
            ? s.items
                .filter((it): it is Record<string, unknown> => !!it && typeof it === "object" && typeof it.path === "string")
                .slice(0, 12)
                .map((it, iIdx) => {
                  const format = sanitizeFormat(it.format);
                  return {
                    label: String(it.label || it.path || `项 ${iIdx + 1}`).trim().slice(0, 40),
                    path: String(it.path).trim(),
                    ...(typeof it.subPath === "string" && it.subPath.trim() ? { subPath: it.subPath.trim() } : {}),
                    ...(typeof it.tonePath === "string" && it.tonePath.trim() ? { tonePath: it.tonePath.trim() } : {}),
                    ...(format ? { format } : {}),
                  };
                })
            : undefined;
          const valueFormat = sanitizeFormat(s.valueFormat);
          const secondaryFormat = sanitizeFormat(s.secondaryFormat);
          const maxRows = typeof s.maxRows === "number" && Number.isFinite(s.maxRows) && s.maxRows >= 1 ? Math.min(200, Math.floor(s.maxRows)) : undefined;
          const maxItems = typeof s.maxItems === "number" && Number.isFinite(s.maxItems) && s.maxItems >= 1 ? Math.min(30, Math.floor(s.maxItems)) : undefined;
          return {
            id: typeof s.id === "string" && s.id.trim() ? s.id.trim() : `sec-${idx + 1}`,
            title: String(s.title || `区块 ${idx + 1}`).trim().slice(0, 60),
            ...(typeof s.description === "string" && s.description.trim() ? { description: s.description.trim().slice(0, 140) } : {}),
            type,
            rowsPath: typeof s.rowsPath === "string" ? s.rowsPath.trim() : "",
            ...(s.span === "half" ? { span: "half" as const } : s.span === "full" ? { span: "full" as const } : {}),
            ...(s.collapsible === true ? { collapsible: true } : {}),
            ...(s.defaultCollapsed === true ? { defaultCollapsed: true } : {}),
            ...(typeof s.subRowsPath === "string" && s.subRowsPath.trim() ? { subRowsPath: s.subRowsPath.trim() } : {}),
            ...(subColumns?.length ? { subColumns } : {}),
            ...(typeof s.emptyText === "string" && s.emptyText.trim() ? { emptyText: s.emptyText.trim().slice(0, 140) } : {}),
            ...(filters?.length ? { filters } : {}),
            ...(columns?.length ? { columns } : {}),
            ...(maxRows !== undefined ? { maxRows } : {}),
            ...(typeof s.defaultSortKey === "string" && s.defaultSortKey.trim() ? { defaultSortKey: s.defaultSortKey.trim() } : {}),
            ...(s.defaultSortDir === "asc" || s.defaultSortDir === "desc" ? { defaultSortDir: s.defaultSortDir } : {}),
            ...(typeof s.labelPath === "string" && s.labelPath.trim() ? { labelPath: s.labelPath.trim() } : {}),
            ...(typeof s.subLabelPath === "string" && s.subLabelPath.trim() ? { subLabelPath: s.subLabelPath.trim() } : {}),
            ...(typeof s.valuePath === "string" && s.valuePath.trim() ? { valuePath: s.valuePath.trim() } : {}),
            ...(valueFormat ? { valueFormat } : {}),
            ...(typeof s.secondaryPath === "string" && s.secondaryPath.trim() ? { secondaryPath: s.secondaryPath.trim() } : {}),
            ...(secondaryFormat ? { secondaryFormat } : {}),
            ...(maxItems !== undefined ? { maxItems } : {}),
            ...(typeof s.xPath === "string" && s.xPath.trim() ? { xPath: s.xPath.trim() } : {}),
            ...(series?.length ? { series } : {}),
            ...(typeof s.tooltipSubPath === "string" && s.tooltipSubPath.trim() ? { tooltipSubPath: s.tooltipSubPath.trim() } : {}),
            ...(items?.length ? { items } : {}),
          };
        })
    : [];

  return {
    id,
    name,
    shortName,
    description,
    icon,
    kind: "declarative",
    origin,
    ...(pluginId ? { pluginId } : {}),
    enabled,
    pinned,
    ...(connectors?.length ? { connectors } : {}),
    ...(controls?.length ? { controls } : {}),
    ...(actions?.length ? { actions } : {}),
    dataSource,
    ...(metrics.length ? { metrics } : {}),
    ...(sections.length ? { sections } : {}),
  };
}

export function listCustomViews(
  pluginContributed: readonly CustomViewSpec[] = [],
  dataRoot = DATA,
): { views: CustomViewSpec[]; pinned: PinnedViewSummary[] } {
  const store = readStoredViews(dataRoot);
  const byId = new Map<string, CustomViewSpec>();

  for (const seed of SEED_VIEWS) {
    const ov = store.overrides[seed.id];
    const base = ov?.spec ? { ...ov.spec, id: seed.id, origin: "seed" as const } : structuredClone(seed);
    if (typeof ov?.enabled === "boolean") base.enabled = ov.enabled;
    if (typeof ov?.pinned === "boolean") base.pinned = ov.pinned;
    byId.set(seed.id, base);
  }

  for (const pv of pluginContributed) {
    if (byId.has(pv.id)) continue;
    const ov = store.overrides[pv.id];
    const merged: CustomViewSpec = {
      ...(!pv.localOnly && ov?.spec ? { ...ov.spec, id: pv.id, origin: "plugin" as const, pluginId: pv.pluginId } : pv),
      enabled: !pv.localOnly && typeof ov?.enabled === "boolean" ? ov.enabled : pv.enabled,
      pinned: typeof ov?.pinned === "boolean" ? ov.pinned : pv.pinned,
    };
    byId.set(pv.id, merged);
  }

  for (const uv of store.userViews) {
    if (!uv || typeof uv.id !== "string" || byId.has(uv.id)) continue;
    const ov = store.overrides[uv.id];
    byId.set(uv.id, {
      ...uv,
      origin: "user",
      enabled: typeof ov?.enabled === "boolean" ? ov.enabled : uv.enabled !== false,
      pinned: typeof ov?.pinned === "boolean" ? ov.pinned : uv.pinned === true,
    });
  }

  const views = [...byId.values()];
  const pinned: PinnedViewSummary[] = views
    .filter((v) => v.enabled && v.pinned)
    .map((v) => ({ id: v.id, name: v.name, shortName: v.shortName, icon: v.icon }));
  return { views, pinned };
}

export function upsertCustomView(
  raw: Record<string, unknown>,
  pluginContributed: readonly CustomViewSpec[] = [],
  dataRoot = DATA,
): { views: CustomViewSpec[]; pinned: PinnedViewSummary[]; saved: CustomViewSpec } {
  const store = readStoredViews(dataRoot);
  const id = String(raw.id || "").trim().toLowerCase();
  const seed = SEED_VIEWS.find((s) => s.id === id);
  const pluginView = pluginContributed.find((p) => p.id === id);

  if (pluginView?.localOnly) throw new Error("本机面板由插件提供，不能覆盖定义");
  if (seed || pluginView) {
    const prevOv = store.overrides[id] || {};
    const baseOrigin: CustomViewOrigin = seed ? "seed" : "plugin";
    const validated = validateCustomViewInput(
      { ...(seed || pluginView), ...prevOv.spec, ...raw, id },
      baseOrigin,
      pluginView?.pluginId,
    );
    store.overrides[id] = {
      enabled: validated.enabled,
      pinned: validated.pinned,
      spec: validated,
    };
    writeStoredViews(store, dataRoot);
    const next = listCustomViews(pluginContributed, dataRoot);
    return { ...next, saved: next.views.find((v) => v.id === id) || validated };
  }

  const idx = store.userViews.findIndex((u) => u.id === id);
  const existing = idx >= 0 ? store.userViews[idx] : undefined;
  const validated = validateCustomViewInput({ ...existing, ...raw, id }, "user");
  if (idx >= 0) store.userViews[idx] = validated;
  else store.userViews.push(validated);
  if (store.overrides[id]) {
    store.overrides[id] = { enabled: validated.enabled, pinned: validated.pinned };
  }
  writeStoredViews(store, dataRoot);
  const next = listCustomViews(pluginContributed, dataRoot);
  return { ...next, saved: next.views.find((v) => v.id === id) || validated };
}

export function setCustomViewPinned(
  id: string,
  pinned: boolean,
  pluginContributed: readonly CustomViewSpec[] = [],
  dataRoot = DATA,
): { views: CustomViewSpec[]; pinned: PinnedViewSummary[] } {
  const cleanId = id.trim().toLowerCase();
  const current = listCustomViews(pluginContributed, dataRoot).views.find((v) => v.id === cleanId);
  if (!current) throw new Error(`未找到自定义视图: ${cleanId}`);
  const store = readStoredViews(dataRoot);
  store.overrides[cleanId] = { ...(store.overrides[cleanId] || {}), pinned };
  const userIdx = store.userViews.findIndex((u) => u.id === cleanId);
  if (userIdx >= 0) store.userViews[userIdx] = { ...store.userViews[userIdx]!, pinned };
  writeStoredViews(store, dataRoot);
  return listCustomViews(pluginContributed, dataRoot);
}

export function setCustomViewEnabled(
  id: string,
  enabled: boolean,
  pluginContributed: readonly CustomViewSpec[] = [],
  dataRoot = DATA,
): { views: CustomViewSpec[]; pinned: PinnedViewSummary[] } {
  const cleanId = id.trim().toLowerCase();
  const current = listCustomViews(pluginContributed, dataRoot).views.find((v) => v.id === cleanId);
  if (!current) throw new Error(`未找到自定义视图: ${cleanId}`);
  if (current.localOnly) throw new Error("请从已安装列表启停本机插件");
  const store = readStoredViews(dataRoot);
  store.overrides[cleanId] = { ...(store.overrides[cleanId] || {}), enabled };
  const userIdx = store.userViews.findIndex((u) => u.id === cleanId);
  if (userIdx >= 0) store.userViews[userIdx] = { ...store.userViews[userIdx]!, enabled };
  writeStoredViews(store, dataRoot);
  return listCustomViews(pluginContributed, dataRoot);
}

export function removeOrResetCustomView(
  id: string,
  pluginContributed: readonly CustomViewSpec[] = [],
  dataRoot = DATA,
): { ok: boolean; reset: boolean; views: CustomViewSpec[]; pinned: PinnedViewSummary[] } {
  const cleanId = id.trim().toLowerCase();
  const store = readStoredViews(dataRoot);
  const isBuiltin = SEED_VIEWS.some((s) => s.id === cleanId) || pluginContributed.some((p) => p.id === cleanId);
  if (isBuiltin) {
    delete store.overrides[cleanId];
    writeStoredViews(store, dataRoot);
    return { ok: true, reset: true, ...listCustomViews(pluginContributed, dataRoot) };
  }
  const before = store.userViews.length;
  store.userViews = store.userViews.filter((u) => u.id !== cleanId);
  delete store.overrides[cleanId];
  if (store.userViews.length === before) {
    return { ok: false, reset: false, ...listCustomViews(pluginContributed, dataRoot) };
  }
  writeStoredViews(store, dataRoot);
  return { ok: true, reset: false, ...listCustomViews(pluginContributed, dataRoot) };
}
