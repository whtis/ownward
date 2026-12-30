// 控制面的纯逻辑（搬自 旧 web/settings.js 的 schemaFields / categoryFields / shownValue / groupKeyOf / settingChanged / renderFooter）。
// 写操作永远是「草稿 patches → 服务端 validate → 人审 diff → approve → apply 事务」，这里只算界面要的东西，不碰网络。
import type { OperationPhase, SettingSchemaNode, SettingsPatch, SettingsSchema, SettingsSnapshot, SettingsValidation, SettingsOperation } from "./types.ts";

export interface Field { pointer: string; type: SettingSchemaNode["type"]; tier: SettingSchemaNode["tier"]; default: unknown; metadata?: SettingSchemaNode["metadata"] }
export type Draft = Map<string, SettingsPatch>;

export const TERMINAL: ReadonlySet<OperationPhase> = new Set(["committed", "restored", "manual-repair"]);
export const isTerminal = (op: Pick<SettingsOperation, "phase"> | null | undefined) => !!op && TERMINAL.has(op.phase);

/** JSON Pointer 分段（RFC 6901 的 ~1 / ~0 转义） */
export const pointerParts = (p: string) => p.slice(1).split("/").map((x) => x.replaceAll("~1", "/").replaceAll("~0", "~"));
const escSeg = (k: string) => k.replaceAll("~", "~0").replaceAll("/", "~1");
export const valueAt = (root: unknown, p: string): unknown => pointerParts(p).reduce<any>((v, k) => (v == null ? undefined : v[k]), root);

/** schema 树 → 叶子字段（对象节点只是容器） */
export function flattenSchema(schema: SettingsSchema | null | undefined): Field[] {
  const out: Field[] = [];
  const walk = (nodes: Record<string, SettingSchemaNode> | undefined, prefix: string) => {
    for (const [k, n] of Object.entries(nodes || {})) {
      const pointer = `${prefix}/${escSeg(k)}`;
      if (n.type === "object" && n.children) walk(n.children, pointer);
      else out.push({ pointer, type: n.type, tier: n.tier, default: n.default, metadata: n.metadata });
    }
  };
  walk(schema?.nodes, "");
  return out;
}

/** 某些顶层根下、界面可编辑的字段（metadata.editable 由服务端定；internal 的 verticals 只放开 /verticals/<id>/enabled） */
export function fieldsUnder(fields: Field[], roots: readonly string[]): Field[] {
  return fields.filter((f) => f.metadata?.editable && roots.includes(pointerParts(f.pointer)[0]!));
}

/** 分组：>2 段用前两段当组（飞书 / GitHub 各自成组），否则用第一段 */
export const groupKeyOf = (pointer: string) => { const p = pointerParts(pointer); return p.length > 2 ? p.slice(0, 2).join("/") : p[0]!; };
export function groupFields(fields: Field[]): [string, Field[]][] {
  const m = new Map<string, Field[]>();
  for (const f of fields) { const k = groupKeyOf(f.pointer); if (!m.has(k)) m.set(k, []); m.get(k)!.push(f); }
  return [...m.entries()];
}

const GROUP_NAMES: Record<string, string> = {
  lark: "飞书", github: "GitHub", vault: "知识库", quietHours: "静默时段", providers: "Provider",
  dispatch: "任务派发", defaults: "派发默认值", architecture: "架构权限", heartbeat: "心跳", triage: "事件分流", timezone: "时区",
  notify: "通知", dashboard: "Dashboard", llm: "后台 AI", engine: "会话引擎", verticals: "扩展",
  approval: "审批策略", precheck: "Codex 预审", assistant: "主助手",
  watchdog: "卡住巡检", roles: "角色",
  autoApprove: "自动放行", prerelease: "预发布", connectors: "连接器",
  "claude-code": "Claude Code", codex: "Codex", codebuddy: "CodeBuddy", agy: "Antigravity", pi: "pi", activeEngine: "当前活跃引擎",
  share: "外部分享", gitHygiene: "Git 清理提醒", labs: "实验室", memory: "记忆提取", dailyExtract: "每日记忆提取", autoTriage: "记忆分级自动处理", autoStatus: "自动项目现状",
};
/** 按整段 key 的分组名：同一个末段在不同父节点下意思不同 */
const GROUP_KEY_NAMES: Record<string, string> = {
  "assistant/lark": "飞书私聊转给主助手",
  "engine/compactByProvider": "按引擎覆盖上限（0 沿用默认）",
};
const LEAF_LABELS: Record<string, string> = {
  roleMatchModel: "角色匹配模型", enabled: "启用", pollMin: "轮询间隔（分钟）", intervalMin: "间隔（分钟）",
  groupPolicy: "群消息策略", maxBatch: "单次上限", time: "时间", port: "端口", listen: "监听范围", root: "目录", dir: "默认项目目录",
  provider: "默认引擎", permission: "默认权限", name: "称呼", model: "默认模型", effort: "默认思考深度", identity: "身份", start: "开始", end: "结束",
  allowFullAccess: "允许完整访问", allowedRoots: "授权目录", timezone: "时区", engine: "引擎",
  autoRole: "自动匹配项目 Owner",
  highRisk: "高危命令档位", mobileQuickAllow: "手机胶囊一键放行", oneAtATime: "一次只问一件", timeoutSec: "超时（秒）",
};
/** 按完整 pointer 的人话名（W8-B3）：末段相同但意思不同（model / enabled / command）、或末段本身是键名（claudeBin）的都在这里写全。
 *  优先级：这张表 > LEAF_LABELS（按末段）> GROUP_NAMES > 键名本身。新增 config.default.json 字段时顺手补一条，
 *  control-model.test.ts 会把 schema 快照里没有人话名的键列出来 */
const POINTER_LABELS: Record<string, string> = {
  // 脱离组头也看得懂（2026-11-09 重排）：⌘K、搜索结果、审阅 diff 里只剩这一行字，「启用」「开始」「间隔（分钟）」单拿出来不知道是谁的。
  // control-model.test.ts 守住可编辑字段的标签两两不重复
  "/quietHours/start": "静默开始",
  "/quietHours/end": "静默结束",
  "/heartbeat/enabled": "启用心跳",
  "/heartbeat/intervalMin": "心跳间隔（分钟）",
  "/triage/intervalMin": "分流间隔（分钟）",
  "/triage/maxBatch": "每次分流上限",
  "/watchdog/enabled": "启用卡住巡检",
  "/dispatch/autoApprove/enabled": "启用自动放行",
  "/activeEngine/provider": "当前活跃引擎",
  "/activeEngine/model": "当前活跃模型",
  "/activeEngine/effort": "当前活跃思考深度",
  "/dispatch/defaults/dir": "派发默认项目目录",
  "/dispatch/defaults/provider": "派发默认引擎",
  "/dispatch/defaults/model": "派发默认模型",
  "/dispatch/defaults/effort": "派发默认思考深度",
  "/dispatch/defaults/permission": "派发默认权限",
  "/approval/precheck/enabled": "启用审批预审",
  "/approval/precheck/timeoutSec": "审批预审超时（秒）",
  "/assistant/lark/enabled": "飞书私聊转给主助手",
  "/assistant/lark/workflowDraftRoleId": "需求草稿的项目 Owner ID（留空关闭）",
  "/assistant/lark/workIntakeBotId": "接收同事工作私聊的主助手机器人 ID（留空关闭）",
  "/assistant/lark/workflowDraftBotId": "需求草稿的主助手机器人 ID（留空关闭）",
  "/providers/claude-code/enabled": "启用 Claude Code",
  "/providers/codex/enabled": "启用 Codex",
  "/providers/agy/enabled": "启用 Antigravity",
  "/providers/pi/enabled": "启用 pi",
  "/connectors/lark/enabled": "启用飞书",
  "/connectors/lark/inboxSync": "飞书夜间私聊与群消息收割",
  "/connectors/lark/bots": "飞书机器人绑定清单",
  "/connectors/github/enabled": "启用 GitHub",
  "/connectors/github/repositories": "GitHub 通知仓库范围",
  "/connectors/github/pollMin": "GitHub 轮询间隔（分钟）",
  "/dashboard/port": "工作台端口",
  "/dashboard/listen": "工作台监听范围",
  "/architecture/allowedRoots": "完整访问授权目录",
  "/assistant/name": "主助手的名字",
  "/assistant/mode": "主助手工作方式",
  "/assistant/provider": "主助手引擎",
  "/assistant/model": "主助手模型",
  "/lang": "实例默认语言",
  "/assistant/consultTimeoutSec": "主助手工具等待时间（秒）",
  "/notify/macos": "桌面系统通知",
  "/notify/lark": "飞书通知",
  "/notify/larkUserId": "飞书接收人 ID",
  "/notify/larkSkipSources": "不发飞书的来源",
  "/notify/suppressWhenActive": "正在用电脑时不弹",
  "/notify/activeWindowSec": "「正在用」判定窗口（秒）",
  "/notify/cooldownMin": "同类通知冷却（分钟）",
  "/notify/workbenchUrl": "工作台外部地址",
  "/notify/appLinks": "通知带 App 深链",
  "/vault/root": "知识库目录",
  "/vault/workRemoteMatch": "工作仓库远程地址匹配",
  "/vault/workRemoteExclude": "不算工作的仓库",
  "/vault/autoSync": "自动 git 同步",
  "/vault/projectRoutes": "项目口径（哪类工作归哪个项目）",
  "/memory/dailyExtract/enabled": "启用每日记忆提取",
  "/memory/dailyExtract/time": "每日记忆提取时间（HH:MM）",
  "/memory/autoTriage/enabled": "默认自动处理客观事实、承诺与低价值候选",
  "/memory/autoTriage/undoRetentionDays": "自动处理撤销保留天数",
  "/memory/autoStatus/enabled": "启用项目自动现状（status.md）",
  "/memory/autoStatus/staleDays": "自动现状过时标记天数",
  "/memory/autoStatus/expireDays": "自动现状退出常驻注入天数",
  "/share/root": "外部分享 HTML 目录",
  "/share/defaultVisibility": "分享链接默认访问方式（凭码 / 免登 / 私密）",
  "/share/defaultExpireDays": "分享链接默认有效天数（0 永久）",
  "/gitHygiene/enabled": "启用 Git 清理提醒",
  "/gitHygiene/frequency": "Git 清理提醒频率",
  "/gitHygiene/weekday": "Git 清理提醒星期（每周触发）",
  "/gitHygiene/schedule": "Git 清理提醒时间（HH:MM）",
  "/gitHygiene/includeRoots": "Git 清理额外扫描根目录",
  "/gitHygiene/excludePatterns": "Git 清理排除路径关键词",
  "/gitHygiene/ignoreRepos": "Git 清理忽略仓库清单",
  "/gitHygiene/activeGraceMinutes": "正在开发仓库宽限时间（分钟）",
  "/gitHygiene/staleBranchDays": "陈旧未合分支阈值（天）",
  "/gitHygiene/staleStashDays": "陈旧 Stash 阈值（天）",
  "/gitHygiene/cooldownDays": "同类 Git 提醒冷却期（天）",
  "/gitHygiene/postToAssistant": "Git 清理提醒同步发到助手会话",
  "/llm/engine": "后台 AI 引擎",
  "/llm/fallbackEngine": "后台 AI 备用引擎",
  "/llm/agyBin": "后台 Antigravity 程序路径（自定义引擎命令优先）",
  "/llm/codebuddyBin": "CodeBuddy 后台命令路径",
  "/llm/piBin": "pi 探测命令路径",
  "/llm/claudeBin": "Claude 命令路径",
  "/llm/claudeModel": "后台 Claude 模型",
  "/llm/codexBin": "Codex 命令路径",
  "/llm/codexModel": "后台 Codex 模型",
  "/llm/agyModel": "后台 Antigravity 模型",
  "/llm/codebuddyModel": "后台 CodeBuddy 模型",
  "/watchdog/stuckMinutes": "无动作多久算卡住（分钟）",
  "/watchdog/toolMinutes": "单条命令多久算卡住（分钟）",
  "/watchdog/maxTurnMinutes": "单轮连续运行多久提醒（分钟，0 关闭）",
  "/roles/memoryMode": "角色记忆模式",
  "/dispatch/worktreeRoot": "Worktree 根目录",
  "/dispatch/worktreeRetentionDays": "Worktree 保留天数",
  "/dispatch/watchSec": "任务巡检间隔（秒）",
  "/dispatch/autoApprove/protectedBranches": "受保护分支",
  "/approval/precheck/engine": "审批预审引擎",
  "/engine/autoCompact": "自动压缩上下文",
  "/engine/compactAtTokens": "默认压缩上限（token，0 关闭）",
  "/engine/compactWindowPercent": "窗口比例上限（%，0 忽略）",
  "/engine/compactByProvider/claude": "Claude Code 压缩上限（0 沿用默认）",
  "/engine/compactByProvider/agy": "Antigravity 压缩上限（0 沿用默认）",
  "/engine/compactByProvider/codex": "Codex 压缩上限（0 沿用默认）",
  "/engine/compactByProvider/codebuddy": "CodeBuddy 压缩上限（0 沿用默认）",
  "/providers/claude-code/command": "Claude Code 启动命令",
  "/providers/claude-code/defaultModel": "Claude Code 默认模型",
  "/providers/claude-code/defaultEffort": "Claude Code 默认思考深度",
  "/providers/codex/command": "Codex 启动命令",
  "/providers/codex/fork": "Codex 会话分叉",
  "/providers/codex/serviceTier": "Codex 加速（Fast）",
  "/providers/codebuddy/enabled": "启用 CodeBuddy",
  "/providers/codebuddy/command": "CodeBuddy 启动命令",
  "/providers/codebuddy/defaultModel": "CodeBuddy 默认模型",
  "/providers/codebuddy/defaultEffort": "CodeBuddy 默认思考深度",
  "/providers/codex/defaultModel": "Codex 默认模型",
  "/providers/codex/defaultEffort": "Codex 默认思考深度",
  "/providers/agy/mcpServers": "Antigravity 本地 MCP 服务",
  "/providers/agy/idleTtlMs": "Antigravity 空闲回收时间",
  "/providers/agy/command": "Antigravity 启动命令",
  "/providers/agy/defaultModel": "Antigravity 默认模型",
  "/providers/agy/defaultEffort": "Antigravity 默认思考深度",
  "/providers/pi/command": "pi 启动命令",
  "/providers/pi/defaultModel": "pi 默认模型",
  "/providers/pi/defaultEffort": "pi 默认思考深度",
  "/connectors/lark/eventKeys": "订阅的事件",
  "/labs/draftModelPage": "草稿模型对比",
  "/labs/sharedInfoPages": "共享只读详情页",
  "/labs/rooms": "启用协作室（实验室）",
};
export const groupLabel = (key: string) => { const seg = key.split("/").pop()!; return GROUP_KEY_NAMES[key] || GROUP_NAMES[seg] || seg; };
/** 扩展开关的 pointer 里带扩展 id（/verticals/<id>/enabled），表里写不全：按 id 现拼「启用扩展 <id>」，多装几个扩展也不重名 */
const verticalOf = (pointer: string) => { const p = pointerParts(pointer); return p.length === 3 && p[0] === "verticals" && p[2] === "enabled" ? p[1]! : null; };
export const leafLabel = (pointer: string) => {
  const seg = pointerParts(pointer).pop()!, v = verticalOf(pointer);
  return POINTER_LABELS[pointer] || (v !== null ? `启用扩展 ${v}` : "") || LEAF_LABELS[seg] || GROUP_NAMES[seg] || seg;
};
/** 界面上显示的标签（已翻译）：leafLabel 过一遍 t；扩展开关走带占位的词条，英文界面也译得到 */
export function fieldLabel(pointer: string, tr: (k: string, ...a: Array<string | number>) => string): string {
  const v = verticalOf(pointer);
  return v !== null && !POINTER_LABELS[pointer] ? tr("启用扩展 {0}", v) : tr(leafLabel(pointer));
}
/** 这个字段有没有人话名（没有就退回键名，界面上照样能用，但要补表） */
export const hasLabel = (pointer: string) => leafLabel(pointer) !== pointerParts(pointer).pop();

/** 界面上显示的值：草稿优先（移除覆盖时回到下一层，部署层下面可能还有本机配置），否则生效值 */
export function shownValue(f: Pick<Field, "pointer" | "default">, draft: Draft, snap: SettingsSnapshot | null | undefined): unknown {
  const p = draft.get(f.pointer);
  if (p?.op === "set") return p.value;
  const value = valueAt(p?.op === "remove" ? snap?.inherited : snap?.effective, f.pointer);
  // null 可表示服务端无法无损展示的旧结构，不能当成缺失后再用空列表覆盖。
  return value === undefined ? f.default : value;
}

/** 稳定序列化：对象键排序后比，{a,b} 与 {b,a} 视为同值 */
export function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.entries(v as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([k, c]) => `${JSON.stringify(k)}:${stable(c)}`).join(",")}}`;
  return JSON.stringify(v);
}

/** 改一个字段：和生效值相同就撤掉这条草稿（改回去不该还挂着「1 项待应用」），否则记一条 set。返回新 Map（signal 要换引用） */
export function withValue(draft: Draft, pointer: string, value: unknown, snap: SettingsSnapshot | null | undefined): Draft {
  const next = new Map(draft);
  if (stable(valueAt(snap?.effective || {}, pointer)) === stable(value)) next.delete(pointer);
  else next.set(pointer, { op: "set", path: pointer, value });
  return next;
}
/** 「沿用默认值」：删掉本机覆盖 */
export function withRemove(draft: Draft, pointer: string): Draft { const next = new Map(draft); next.set(pointer, { op: "remove", path: pointer }); return next; }
export function withoutPointer(draft: Draft, pointer: string): Draft { const next = new Map(draft); next.delete(pointer); return next; }
export const patchesOf = (draft: Draft): SettingsPatch[] => [...draft.values()];

/** 标量输入框只接收数值或文字。布尔、数组和对象由专用控件直接写入草稿。 */
export function parseInput(type: "number" | "string", raw: string): { ok: true; value: number | string } | { ok: false; error: string } {
  if (type === "string") return { ok: true, value: raw };
  const n = Number(raw);
  return raw.trim() !== "" && Number.isFinite(n) ? { ok: true, value: n } : { ok: false, error: "请输入数字" };
}

/** 默认值为空的数组也由路径决定要用哪种编辑器 */
const SPECIAL_LISTS = new Set(["/connectors/lark/eventKeys", "/connectors/lark/bots", "/connectors/github/repositories", "/providers/agy/mcpServers", "/vault/projectRoutes"]);
const allStrings = (v: unknown) => Array.isArray(v) && v.every((x) => typeof x === "string");
/** argv（/providers/<id>/command 这类）：有序、允许重复（`-c a=1 -c b=2`），芯片的拆分会改坏它，改用参数列表 */
const isArgv = (pointer: string) => /\/command$/.test(pointer);
/** 这个数组字段用芯片编辑器吗：当前值与默认值都是纯字符串数组，且不是对象数组 / argv */
export function isChipField(f: Pick<Field, "pointer" | "type" | "default">, value: unknown): boolean {
  return f.type === "array" && !SPECIAL_LISTS.has(f.pointer) && !isArgv(f.pointer) && allStrings(value ?? []) && allStrings(f.default ?? []);
}
/** 芯片输入：只按换行拆（粘贴多行 = 多项），去首尾空白、丢空串。不按逗号拆：glob（`**\/*.{pem,key}`）、带逗号的命令本身就是一项 */
export const splitChips = (raw: string) => raw.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
/** 追加：原样接在后面，不去重（重复项是否合法交给服务端校验，界面不替人静默丢东西） */
export function addChips(list: readonly string[], items: readonly string[]): string[] {
  return [...list, ...items];
}

export type FooterState = { canReview: boolean; tone: "ok" | "busy" | "bad" | "ask"; text: string };
/** 底部「审阅并应用」的状态：没有草稿 / 校验中 / 校验不过 / 外部改过 / 冻结 / 事务进行中都不许点 */
export function footerState(draftCount: number, v: (SettingsValidation & { state?: "validating"; stale?: boolean }) | null, op: SettingsOperation | null, frozen: boolean): FooterState {
  if (frozen) return { canReview: false, tone: "bad", text: "控制面已冻结 · 需要先完成人工恢复" };
  if (op && !isTerminal(op)) return { canReview: false, tone: "busy", text: `设置事务进行中（${op.phase}）` };
  if (!draftCount) return { canReview: false, tone: "ok", text: "配置已同步 · 没有修改" };
  if (!v || v.state === "validating") return { canReview: false, tone: "busy", text: `正在校验 ${draftCount} 项修改…` };
  if (v.stale) return { canReview: false, tone: "bad", text: "配置已被外部修改 · 草稿仍保留，请刷新后重新检查" };
  if (!v.valid) return { canReview: false, tone: "bad", text: `${v.issues?.length || 1} 项需要处理` };
  const n = v.normalizedPatches?.length ?? draftCount;
  if (!n) return { canReview: false, tone: "ok", text: "配置已同步 · 没有有效修改" };
  return { canReview: true, tone: "ask", text: `${n} 项待应用 · 审阅后保存` };
}

/** 冻结：任何一笔设置事务停在 manual-repair（要人修），控制面全部写操作禁用 */
export const isFrozen = (op: SettingsOperation | null | undefined) => op?.phase === "manual-repair";

/** 已知可枚举字段的下拉（schema 不带 enum，按 pointer 末段硬编码；同旧 SELECT_OPTIONS） */
export const SELECT_OPTIONS: Record<string, [string, string][]> = {
  listen: [["local", "仅本机 (127.0.0.1)"], ["all", "局域网可访问 (0.0.0.0)"]],
  engine: [["claude", "Claude Code"], ["codex", "Codex"], ["agy", "Antigravity"], ["codebuddy", "CodeBuddy"]],
  provider: [["", "跟随系统默认"], ["claude", "Claude Code"], ["codex", "Codex"], ["codebuddy", "CodeBuddy"], ["agy", "Antigravity"], ["pi", "pi"]],
  permission: [["", "全部放行（默认）"], ["bypass", "全部放行（bypass）"], ["safe", "需要审批（safe）"]],
  mode: [["session", "主会话"], ["simple", "一次性分派"]],
  memoryMode: [["core", "核心记忆"], ["full", "完整记忆"]],
  groupPolicy: [["unmuted", "私聊和未静音群"], ["p2p", "仅私聊"], ["all", "私聊和所有群"]],
  identity: [["user", "用户身份"], ["bot", "机器人身份"]],
  defaultVisibility: [["passcode", "凭码访问（/share/code/…）"], ["link", "持链免登（/share/link/…）"], ["private", "私密 · 仅本人（/share/private/…）"]],
  frequency: [["weekly", "每周一次"], ["weekdays", "仅工作日（周一至周五）"], ["daily", "每天"]],
  weekday: [["mon", "周一"], ["tue", "周二"], ["wed", "周三"], ["thu", "周四"], ["fri", "周五"], ["sat", "周六"], ["sun", "周日"]],
};
/** 只能从固定几项里多选的数组字段：一项一个勾选框（按完整 pointer） */
export const MULTI_OPTIONS: Record<string, [string, string][]> = {};
/** 勾一项 / 取消一项：保持选项表里的顺序，不认识的值原样留着（交给服务端校验，不替人静默丢） */
export function toggleMulti(pointer: string, list: readonly unknown[], value: string, on: boolean): unknown[] {
  const order = (MULTI_OPTIONS[pointer] || []).map(([v]) => v);
  const set = new Set(list.filter((x) => x !== value));
  if (on) set.add(value);
  return [...order.filter((v) => set.has(v)), ...[...set].filter((x) => !order.includes(x as string))];
}
export const TZ_LIST = ["Asia/Shanghai", "Asia/Hong_Kong", "Asia/Tokyo", "Asia/Singapore", "America/New_York", "America/Los_Angeles", "Europe/London", "UTC"];

const CONFIRMATION_LABELS: Record<string, string> = {
  "dashboard-origin-change": "修改工作台监听范围或端口（需重启服务生效）",
  "command-execution": "修改外部命令或启动参数，已确认程序和参数可信",
  "github-all-repositories": "将 GitHub 通知范围扩大到全部仓库",
  "high-risk-setting": "修改高风险设置，已核对变更范围",
  "full-access": "允许完整访问权限（放开工作区目录限制）",
};
export function confirmationLabel(code: string, tr: (k: string) => string): string {
  return CONFIRMATION_LABELS[code] ? tr(CONFIRMATION_LABELS[code]!) : code;
}

/** 审阅变更对比值：空串 / undefined / null 显式标出，避免出现裸「→ 新值」；布尔值与设置控件一致。 */
export function diffValue(v: unknown, tr: (k: string) => string): { text: string; empty?: boolean } {
  if (v === undefined || v === null || v === "") return { text: tr("（空）"), empty: true };
  if (typeof v === "boolean") return { text: v ? tr("已开启") : tr("已关闭") };
  if (typeof v === "string") return { text: v };
  if (Array.isArray(v) && v.length === 0) return { text: "[]", empty: true };
  return { text: JSON.stringify(v) };
}
