// 每个设置项住在哪：pointer 前缀 → [分节, 块]，最长前缀优先（/assistant/model → 模型，/assistant → 主助手）。
// 各分节按块取字段（ControlFields place=[节, 块]，或 Blocks 整节按 BLOCKS 画），设置页搜索、⌘K 设置项索引也按这张表把字段归回分节——只写这一处。
// 2026-11-09 重排前按配置根归节（SETTING_ROOTS），选模型散在 4 节、高风险项和日常项同一屏；改成按 pointer 前缀以后「一个设置只住一处」：
// 所有「用哪个模型 / 引擎 / 深度」都归「模型」节，功能节里只放一行只读的「用的模型：… · 在『模型』里改」（BLOCKS 的 models）。
// sections.test.ts 守住：schema 里每个可编辑字段都归得到一个已登记的块、表里没有过期前缀、常用组第一屏没有高风险项。
// 这张表不进 main.js（sections.ts 才进）：只有设置页与 ⌘K 打开后才载。
import type { SettingsSection } from "./sections.ts";

export const PLACEMENT: Readonly<Record<string, readonly [SettingsSection, string]>> = {
  // 常用 · 通用
  "/assistant/name": ["general", "basic"], "/timezone": ["general", "basic"],
  "/lang": ["general", "lang"],
  // 常用 · 通知：第一块放渠道开关、接收人、工作台外部地址
  "/notify": ["notify", "more"],
  "/notify/macos": ["notify", "channels"], "/notify/lark": ["notify", "channels"], "/notify/larkUserId": ["notify", "channels"], "/notify/workbenchUrl": ["notify", "channels"],
  "/quietHours": ["notify", "quiet"],
  // 常用 · 审批：ApprovalsSection 自己画控件；预审引擎是「用哪个引擎」，归模型
  "/approval": ["approvals", "policy"],
  "/dispatch/defaults/permission": ["approvals", "policy"],
  // 常用 · 模型：按功能分块
  "/activeEngine": ["models", "active"],
  "/providers/claude-code/defaultModel": ["models", "providerDefaults"], "/providers/claude-code/defaultEffort": ["models", "providerDefaults"],
  "/providers/codex/fork": ["models", "providerDefaults"], "/providers/codex/serviceTier": ["models", "providerDefaults"],
  "/providers/codebuddy/defaultModel": ["models", "providerDefaults"], "/providers/codebuddy/defaultEffort": ["models", "providerDefaults"],
  "/providers/codex/defaultModel": ["models", "providerDefaults"], "/providers/codex/defaultEffort": ["models", "providerDefaults"],
  "/providers/agy/defaultModel": ["models", "providerDefaults"], "/providers/agy/defaultEffort": ["models", "providerDefaults"],
  "/providers/pi/defaultModel": ["models", "providerDefaults"], "/providers/pi/defaultEffort": ["models", "providerDefaults"],
  "/dispatch/defaults/provider": ["models", "dispatch"], "/dispatch/defaults/model": ["models", "dispatch"], "/dispatch/defaults/effort": ["models", "dispatch"],
  "/assistant/provider": ["models", "assistant"], "/assistant/model": ["models", "assistant"],
  "/llm": ["models", "llm"],
  "/approval/precheck/engine": ["models", "precheck"],
  // 工作怎么做
  "/assistant": ["assistant", "main"], "/roles": ["assistant", "roles"],
  "/dispatch": ["dispatch", "more"],
  "/dispatch/defaults": ["dispatch", "defaults"], "/dispatch/autoRole": ["dispatch", "defaults"], "/dispatch/watchSec": ["dispatch", "defaults"],
  "/dispatch/worktreeRetentionDays": ["dispatch", "worktrees"],
  "/dispatch/autoApprove": ["dispatch", "autoApprove"], "/watchdog": ["dispatch", "watchdog"], "/engine": ["dispatch", "compact"],
  "/gitHygiene": ["dispatch", "gitHygiene"],
  "/heartbeat": ["assistant", "rhythm"],
  "/triage": ["assistant", "triage"],
  "/labs": ["labs", "experiments"],
  // 接到外面
  "/connectors": ["connectors", "main"],
  "/connectors/lark/bots": ["connectors", "bots"],
  "/vault": ["vault", "main"],
  "/share": ["vault", "share"],
  "/memory": ["vault", "memory"],
  // 系统（少碰）：按字段标明风险
  "/providers": ["system", "providers"],
  "/llm/agyBin": ["system", "bins"], "/llm/codebuddyBin": ["system", "bins"], "/llm/piBin": ["system", "bins"],
  "/llm/claudeBin": ["system", "bins"], "/llm/codexBin": ["system", "bins"],
  "/architecture": ["system", "architecture"],
  "/dashboard": ["system", "dashboard"],
};

/** 这个 pointer 归哪：按段比前缀（/assistant 不吃 /assistantX），最长的赢；没登记回 null */
export function placeOf(pointer: string): readonly [SettingsSection, string] | null {
  let best: string | null = null;
  for (const k of Object.keys(PLACEMENT)) if ((pointer === k || pointer.startsWith(`${k}/`)) && (!best || k.length > best.length)) best = k;
  return best ? PLACEMENT[best]! : null;
}

/** 一块的样子。adv = 收进这一节底部的「高级」（<details>）；custom = 这一块的控件由分节组件自己画（Blocks 的 slots），不经 ControlFields，
 *  搜索不能就地改它们、只给定位链接；models = 这一块用到的模型字段（住在「模型」节），块头下面画一行只读跳转（ModelRef），names 是每项的短名 */
export interface BlockMeta { title: string; desc?: string; adv?: true; custom?: true; models?: readonly string[]; names?: readonly string[] }
/** 各节的块，按画的顺序。Blocks 组件照这张表画；只有分节组件整块手写的节（审批、运行状态、用量、Skills）不在这里或只登记 custom 块 */
export const BLOCKS: { readonly [S in SettingsSection]?: Readonly<Record<string, BlockMeta>> } = {
  general: {
    basic: { title: "称呼与时区", desc: "主助手的名字和工作台使用的时区" },
    lang: { title: "语言", custom: true },
    skin: { title: "皮肤", desc: "每台设备自己选；刷新也不闪原生色", custom: true },
  },
  notify: {
    channels: { title: "通知渠道", desc: "发到哪：桌面系统通知、飞书（接收人）、通知里的工作台链接" },
    quiet: { title: "静默时段", desc: "这段时间里不打扰你（需要你拍板的事除外）" },
    more: { title: "打扰程度", desc: "哪些来源不发飞书、正在用电脑时要不要弹、冷却时间", adv: true },
  },
  approvals: { policy: { title: "策略", custom: true } },
  models: {
    active: { title: "当前活跃引擎", desc: "全局默认引擎、模型与思考深度，与侧边栏底部选择器同步；留空自动跟随角色与派发兜底" },
    providerDefaults: { title: "各引擎默认模型", desc: "设置各引擎的模型和思考深度，也可以在 Codex 下调整 Fast 加速和会话分叉" },
    assistant: { title: "主助手", desc: "主会话专用引擎与模型；留空则自动跟随当前活跃引擎" },
    dispatch: { title: "派发兜底（未设活跃引擎时）", desc: "仅在「当前活跃引擎」留空且角色未单独指定引擎时生效", adv: true },
    llm: { title: "后台 AI", desc: "分流、摘要、角色匹配这些后台活用的引擎与模型；只显示当前引擎对应的默认模型项", adv: true },
    precheck: { title: "审批预审", desc: "审批预审目前固定使用 Codex", adv: true },
  },
  assistant: {
    main: { title: "主助手", desc: "飞书私聊与工作台里的主助手工作方式", models: ["/assistant/provider", "/assistant/model"], names: ["引擎", "模型"] },
    roles: { title: "角色", desc: "角色记忆怎么存" },
    rhythm: { title: "心跳", desc: "多久主动检查一次待跟进事项与承诺" },
    triage: { title: "事件分流", desc: "新事件多久分一次、一次最多分几条", adv: true },
  },
  dispatch: {
    defaults: { title: "派发默认值", desc: "派发表单的默认目录与权限、自动匹配项目 Owner、多久巡检一次任务", models: ["/dispatch/defaults/provider", "/dispatch/defaults/model", "/dispatch/defaults/effort"], names: ["引擎", "模型", "深度"] },
    worktrees: { title: "Worktree", desc: "编码任务的隔离目录；删目录不删分支" },
    watchdog: { title: "卡住巡检", desc: "会话多久没动静算卡住：先推一把，还卡再找你", adv: true },
    compact: { title: "上下文压缩", desc: "按窗口比例与绝对上限取较低值自动压缩（Claude / Antigravity / CodeBuddy 轮间发 /compact，主会话上限 100k；Codex 启动时下发原生自动压缩阈值）", adv: true },
    autoApprove: { title: "自动放行", desc: "任务在自己工作区里的读改测、提交、开 PR 由策略自动放行；推 / 合进受保护分支仍要问你", adv: true },
    gitHygiene: { title: "Git 清理提醒", desc: "定期扫描多项目仓库与 Worktree 的未提交改动、未推送提交与可清理分支（默认每周五 17:00）", adv: true },
    more: { title: "Worktree 根目录与其它", adv: true },
  },
  labs: {
    experiments: { title: "实验功能", desc: "实验性功能默认关闭；开启后恢复入口与流程，关闭后保留已有记录，可随时重新开启", custom: true },
  },
  connectors: {
    creds: { title: "凭据与状态", custom: true },
    bots: { title: "飞书机器人绑定", desc: "为主助手与各角色绑定独立飞书机器人（支持 lark-cli profile 或直接填写 App ID / App Secret）", custom: true },
    main: { title: "连接器配置", desc: "开关与轮询参数；保存后实时生效" },
  },
  vault: {
    main: { title: "知识库", desc: "Obsidian vault 在哪、哪些仓库算工作、要不要自动 git 同步" },
    share: { title: "外部分享（Share HTML）", desc: "非项目类产出的 HTML 分享目录、默认访问方式与链接有效期" },
    memory: { title: "每日记忆提取", desc: "每天定时从第一人称开发记录提取项目决策与候选记忆" },
  },
  system: {
    providers: { title: "Provider", desc: "哪几家引擎能用（登录在各家 CLI 里完成）、启动命令" },
    bins: { title: "后台 AI 命令路径", desc: "后台 AI 调用的 CLI 在哪" },
    architecture: { title: "架构权限", desc: "允许完整访问与授权目录", adv: true },
    dashboard: { title: "工作台网络", desc: "端口与监听范围；开到局域网前想清楚", adv: true },
  },
};
