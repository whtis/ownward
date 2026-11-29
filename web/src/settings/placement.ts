// 每个设置项住在哪：pointer 前缀 → [分节, 块]，最长前缀优先（/assistant/model → 模型，/assistant → 主助手）。
// 各分节按块取字段（ControlFields place=[节, 块]，或 Blocks 整节按 BLOCKS 画），设置页搜索、⌘K 设置项索引也按这张表把字段归回分节——只写这一处。
// 2026-11-09 重排前按配置根归节（SETTING_ROOTS），选模型散在 4 节、高风险项和日常项同一屏；改成按 pointer 前缀以后「一个设置只住一处」：
// 所有「用哪个模型 / 引擎 / 深度」都归「模型」节，功能节里只放一行只读的「用的模型：… · 在『模型』里改」（BLOCKS 的 models）。
// sections.test.ts 守住：schema 里每个可编辑字段都归得到一个已登记的块、表里没有过期前缀、常用组第一屏没有高风险项。
// 这张表不进 main.js（sections.ts 才进）：只有设置页与 ⌘K 打开后才载。
import type { SettingsSection } from "./sections.ts";

export const PLACEMENT: Readonly<Record<string, readonly [SettingsSection, string]>> = {
  // 常用 · 通用
  "/owner": ["general", "basic"], "/assistant/name": ["general", "basic"], "/timezone": ["general", "basic"],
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
  "/dispatch/defaults/provider": ["models", "dispatch"], "/dispatch/defaults/model": ["models", "dispatch"], "/dispatch/defaults/effort": ["models", "dispatch"],
  "/assistant/model": ["models", "assistant"],
  "/chat": ["models", "chat"],
  "/pipeline/coding/stages": ["models", "pipeline"],
  "/llm": ["models", "llm"],
  "/approval/precheck/engine": ["models", "precheck"],
  // 工作怎么做
  "/assistant": ["assistant", "main"], "/roles": ["assistant", "roles"],
  "/dispatch": ["dispatch", "more"],
  "/dispatch/defaults": ["dispatch", "defaults"], "/dispatch/autoRole": ["dispatch", "defaults"], "/dispatch/watchSec": ["dispatch", "defaults"],
  "/dispatch/worktreeRetentionDays": ["dispatch", "worktrees"],
  "/dispatch/autoApprove": ["dispatch", "autoApprove"], "/watchdog": ["dispatch", "watchdog"], "/engine": ["dispatch", "compact"],
  "/pipeline": ["pipeline", "more"],
  "/pipeline/coding/enabled": ["pipeline", "checks"], "/pipeline/coding/roles": ["pipeline", "checks"], "/pipeline/coding/skip": ["pipeline", "checks"],
  "/pipeline/coding/projects": ["pipeline", "projects"],
  "/heartbeat": ["automation", "rhythm"], "/digest": ["automation", "rhythm"],
  "/triage": ["automation", "triage"],
  // 接到外面
  "/connectors": ["connectors", "main"],
  "/vault": ["vault", "main"],
  // 系统（少碰）：整节高风险
  "/providers": ["system", "providers"],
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
    basic: { title: "称呼与时区", desc: "主助手怎么叫你、怎么称呼自己，时间按哪个时区算" },
    lang: { title: "语言", custom: true },
    skin: { title: "皮肤", desc: "每台设备自己选；刷新也不闪原生色", custom: true },
  },
  notify: {
    channels: { title: "通知渠道", desc: "发到哪：macOS 通知、飞书（接收人）、通知里的工作台链接" },
    quiet: { title: "静默时段", desc: "这段时间里不打扰你（需要你拍板的事除外）" },
    more: { title: "打扰程度", desc: "哪些来源不发飞书、正在用电脑时要不要弹、冷却时间", adv: true },
  },
  approvals: { policy: { title: "策略", custom: true } },
  models: {
    active: { title: "当前活跃引擎", desc: "全局动态活跃档位（覆盖静态 role.json 偏好，一键切主力引擎/模型）" },
    dispatch: { title: "派发默认", desc: "派发表单默认用哪个引擎、模型、深度；模型与深度的选项跟着默认引擎变" },
    assistant: { title: "主助手", desc: "主会话用的模型" },
    chat: { title: "候选模型表", desc: "各引擎可选模型清单与默认深度", adv: true },
    pipeline: { title: "编码流水线", desc: "流水线各段用的模型；评审段可以换引擎", adv: true },
    llm: { title: "后台 AI", desc: "分流、摘要、角色匹配这些后台活用的引擎与模型", adv: true },
    precheck: { title: "审批预审", desc: "请求到你之前先判一次风险用的引擎", adv: true },
  },
  assistant: {
    main: { title: "主助手", desc: "飞书私聊与工作台里的主助手工作方式", models: ["/assistant/model"] },
    roles: { title: "角色", desc: "角色记忆怎么存" },
  },
  dispatch: {
    defaults: { title: "派发默认值", desc: "派发表单的默认目录与权限、自动匹配项目 Owner、多久巡检一次任务", models: ["/dispatch/defaults/provider", "/dispatch/defaults/model", "/dispatch/defaults/effort"], names: ["引擎", "模型", "深度"] },
    worktrees: { title: "Worktree", desc: "编码任务的隔离目录；删目录不删分支" },
    watchdog: { title: "卡住巡检", desc: "会话多久没动静算卡住：先推一把，还卡再找你", adv: true },
    compact: { title: "上下文压缩", desc: "会话上下文快满时自动压缩", adv: true },
    autoApprove: { title: "自动放行", desc: "任务在自己工作区里的读改测、提交、开 PR 由策略自动放行；推 / 合进受保护分支仍要问你", adv: true },
    more: { title: "Worktree 根目录与其它", adv: true },
  },
  pipeline: {
    checks: { title: "做哪些检查", desc: "编码任务走不走流水线、哪些角色走、跳过哪几段。勾上「跳过评审」= 代码不经评审就交付",
      models: ["/pipeline/coding/stages/triage/model", "/pipeline/coding/stages/plan/model", "/pipeline/coding/stages/planReview/model", "/pipeline/coding/stages/implement/model", "/pipeline/coding/stages/test/model", "/pipeline/coding/stages/review/model", "/pipeline/coding/stages/fix/model"],
      names: ["分流", "计划", "方案评审", "实现", "测试", "评审", "修复"] },
    projects: { title: "各项目的 verify / 预发布命令", desc: "按项目名配；命令在任务 worktree 里跑" },
    more: { title: "分支与轮数", adv: true },
  },
  automation: {
    rhythm: { title: "心跳与日报", desc: "多久看一次各来源、每天几点出日报" },
    triage: { title: "事件分流", desc: "新事件多久分一次、一次最多分几条", adv: true },
  },
  connectors: {
    creds: { title: "凭据与状态", custom: true },
    main: { title: "连接器配置", desc: "开关与轮询参数；保存后实时生效" },
  },
  vault: { main: { title: "知识库", desc: "Obsidian vault 在哪、哪些仓库算工作、要不要自动 git 同步" } },
  system: {
    providers: { title: "Provider", desc: "哪几家引擎能用（登录在各家 CLI 里完成）、启动命令" },
    bins: { title: "后台 AI 命令路径", desc: "后台 AI 调用的 CLI 在哪" },
    architecture: { title: "架构权限", desc: "允许完整访问与授权目录", adv: true },
    dashboard: { title: "工作台网络", desc: "端口与监听范围；开到局域网前想清楚", adv: true },
  },
};
