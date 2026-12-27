// 设置页的分节（左侧导航 = 地址 ?tab=settings&item=<id>）。⌘K 面板、旧地址映射（legacy-route.ts，在 main.js 里）也从这里取，
// 所以单独成一个不带组件、不带字段表的小文件：字段归哪一节的大表在 placement.ts，只进设置页和 ⌘K 设置项索引的 chunk。
// 2026-11-09 按「我想改什么」重排（方案页 claude.ai/artifact/EFSDjyzDpdd5n9HB8FvoKD）：原来按配置根分组，选模型散在 4 节、
// 投资策略藏在「运行 → 高级」、日常项和高风险项混在一起；现在分五组，常改的在前，「系统」少碰，「状态」放运行状态与用量。
export const SETTINGS_GROUPS = [
  { id: "common", label: "常用" },
  { id: "work", label: "工作怎么做" },
  { id: "outside", label: "接到外面" },
  { id: "system", label: "系统（少碰）" },
  { id: "status", label: "状态" },
] as const;
export type SettingsGroup = (typeof SETTINGS_GROUPS)[number]["id"];

export const SETTINGS_SECTIONS = [
  { id: "general", group: "common", label: "通用", desc: "主助手名称、时区、语言与皮肤" },
  { id: "notify", group: "common", label: "通知", desc: "桌面系统 / 飞书通知与静默时段" },
  { id: "approvals", group: "common", label: "审批", desc: "默认档位、记住的规则与审计" },
  { id: "models", group: "common", label: "模型", desc: "默认模型、思考深度、Codex 加速与会话分叉" },
  { id: "assistant", group: "work", label: "主助手", desc: "工作方式、角色记忆、心跳与事件分流" },
  { id: "dispatch", group: "work", label: "派发", desc: "派发默认值、Worktree、卡住巡检与上下文压缩" },
  { id: "labs", group: "work", label: "实验室", desc: "按需开启实验性功能；默认关闭，可随时开关" },
  { id: "connectors", group: "outside", label: "连接器", desc: "飞书、GitHub 与 BOSS 直聘投递管理" },
  { id: "vault", group: "outside", label: "知识库", desc: "知识库目录、工作仓库识别与同步" },
  { id: "skills", group: "outside", label: "Skills", desc: "跨引擎符号链接同步与纳管" },
  { id: "system", group: "system", label: "引擎与安全", desc: "引擎开关、启动命令、目录权限与工作台网络" },
  { id: "status", group: "status", label: "系统状态", desc: "运行状态、用量统计与日志；这里的按钮会立即执行" },
] as const satisfies readonly { id: string; group: SettingsGroup; label: string; desc: string }[];
export type SettingsSection = (typeof SETTINGS_SECTIONS)[number]["id"];
export const DEFAULT_SECTION: SettingsSection = "general";

/** 重排前的节 id → 新节（书签、飞书卡片、cli 打印过的 ?tab=settings&item=run / usage 这类地址不能落空）；其余旧 id 与新 id 同名 */
// run / usage 均落到 status（系统状态）：运行状态与用量统计已合并至同一分节
export const OLD_SECTION_IDS: Readonly<Record<string, SettingsSection>> = { run: "status", usage: "status", engines: "models", ui: "general", worktrees: "dispatch" };

/** 地址里的 item → 分节：新 id 原样、旧 id 转新、认不得回默认节 */
export function sectionOf(item: string | null | undefined): SettingsSection {
  return (SETTINGS_SECTIONS.find((s) => s.id === item)?.id) ?? (item ? OLD_SECTION_IDS[item] : undefined) ?? DEFAULT_SECTION;
}
