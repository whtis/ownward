// 角色页（W4）的纯逻辑：列表分组、候选筛选 / 批量口径、来源解析、表单校验与提交体、图标 / 主色白名单。
// 搬自旧 web/roles.js（pcFiltered / dismissProjCandBatch 的「只算当前筛选下勾着的」/ saveRole 的校验与清空规则 / roleColor / roleIcon），
// 行为对齐旧页，单测在 page-model.test.ts。不碰 DOM。
import type { DevRecentItem } from "../types.ts";
import { roleGroup, type RoleGroupKey } from "./model.ts";
import type { ProjectCandidate, RoleFull } from "./types.ts";

/* ---- 图标 / 主色：icon 是后端白名单枚举（roles.ts ROLE_ICONS），这里只做「枚举值 → 内置 svg 路径」查表 ---- */
export const ROLE_ICON_PATHS: Record<string, string> = {
  star: `<path d="M10 3.4l2.1 4.3 4.7.7-3.4 3.3.8 4.7L10 14.2l-4.2 2.2.8-4.7-3.4-3.3 4.7-.7z"/>`,
  code: `<path d="M7.6 6.6L4.1 10l3.5 3.4"/><path d="M12.4 6.6L15.9 10l-3.5 3.4"/><path d="M11.2 4.9l-2.4 10.2"/>`,
  design: `<path d="M10 3.5a6.5 6.5 0 1 0 0 13h1a1.6 1.6 0 0 0 0-3.2h-.8a1.15 1.15 0 0 1 0-2.3h2.9a3.2 3.2 0 0 0 3.2-3.2C16.3 5.4 13.6 3.5 10 3.5Z"/><circle cx="6.6" cy="8.2" r=".85"/><circle cx="9" cy="6.1" r=".85"/><circle cx="12.2" cy="6.4" r=".85"/>`,
  product: `<path d="M10 3.3l6 2.9v7.6l-6 2.9-6-2.9V6.2z"/><path d="M4 6.2l6 2.9 6-2.9"/><path d="M10 9.1v7.6"/>`,
  research: `<circle cx="9" cy="9" r="4.6"/><path d="M12.5 12.5l3.7 3.7"/>`,
  ops: `<circle cx="10" cy="10" r="2.6"/><path d="M10 2.8v2.2M10 15v2.2M2.8 10h2.2M15 10h2.2M5 5l1.6 1.6M13.4 13.4L15 15M15 5l-1.6 1.6M6.6 13.4L5 15"/>`,
  write: `<path d="M13.4 3.9l2.7 2.7L7.5 15.2l-3.5.8.8-3.5z"/><path d="M11.9 5.4l2.7 2.7"/>`,
  growth: `<path d="M3.6 14.4l4.1-4.6 2.9 2.5 5.8-6.2"/><path d="M12.6 6.1h3.8v3.8"/>`,
  finance: `<path d="M10 3.4v13.2"/><path d="M13.4 6.2H8.6a2.1 2.1 0 0 0 0 4.2h2.8a2.1 2.1 0 0 1 0 4.2H6.6"/>`,
  life: `<path d="M10 16.3S4.2 12.6 4.2 8.9a3.2 3.2 0 0 1 5.8-1.8 3.2 3.2 0 0 1 5.8 1.8c0 3.7-5.8 7.4-5.8 7.4z"/>`,
};
export const ROLE_ICON_LABEL: Record<string, string> = {
  star: "通用", code: "研发", design: "设计", product: "产品", research: "研究", ops: "运维", write: "写作", growth: "增长", finance: "财务", life: "生活",
};
export const ROLE_COLORS = ["#5b8def", "#4fb391", "#c07ae0", "#e0925b", "#e06b7a", "#4fb0c0", "#9a8ce0", "#7f8a99"];
const HEX = /^#[0-9a-fA-F]{6}$/;
/** 颜色直接进 style：手改坏的 role.json 不能带任意 CSS 进来——不合法就退默认 */
export const safeColor = (c: unknown) => (HEX.test(String(c || "")) ? String(c) : "#5b8def");
/** 普通对象查表时 constructor / toString 这类原型上的键也「查得到」：只认自有键 */
export const safeIcon = (name: unknown) => (typeof name === "string" && Object.hasOwn(ROLE_ICON_PATHS, name) ? name : "star");

/** 内置模板只是「预填表单」，落盘后与手工建的角色完全一样；type 缺省 lead（项目专家的主项目只有人知道） */
export const ROLE_TEMPLATES = [
  { id: "dev", name: "研发", icon: "code", color: "#5b8def", description: "负责工程实现与技术取舍",
    instructions: "负责：架构取舍、实现方案、代码质量、上线风险。\n不负责：需求优先级、视觉细节、商务判断。\n回答先给结论和做法，再说风险，不确定就直说不确定。" },
  { id: "design", name: "设计", icon: "design", color: "#c07ae0", description: "负责界面与体验的一致性",
    instructions: "负责：信息层级、交互流程、视觉一致性、可用性。\n不负责：技术实现细节、排期。\n给方案时说清取舍理由，别只给形容词。" },
  { id: "product", name: "产品", icon: "product", color: "#4fb391", description: "负责做什么、先做什么",
    instructions: "负责：需求价值判断、优先级、范围边界、验收标准。\n不负责：具体实现方案、视觉细节。\n先问「解决谁的什么问题」，再谈方案。" },
] as const;

export const TARGET_LABEL: Record<string, string> = { principles: "原则", decisions: "决策", backlog: "待办" };
export const PROJ_TARGET_LABEL: Record<string, string> = {
  decisions: "项目决策",
  operations: "部署与排障",
  pitfalls: "已知陷阱",
  README: "项目现状（旧）",
};
export const CAND_KIND_LABEL: Record<string, string> = {
  decision: "决策",
  operations: "排障",
  pitfall: "陷阱",
  note: "备忘",
};
export const CAND_SOURCE_TYPE_LABEL: Record<string, string> = {
  daily_extract: "每日提取",
  collaboration: "协作来源",
  chat: "对话",
  manual: "手动",
  onboarding: "引导导入",
};
/** 晋升实际落盘位置（前端确认弹层直接展示真实文件与章节，不模糊成 {target}.md） */
export function projectTargetDest(slug: string, target: string): string {
  if (target === "pitfalls") return `${slug}/README.md（## 已知陷阱）`;
  if (target === "README") return `${slug}/README.md（## 现状）`;
  return `${slug}/${target}.md`;
}
export const ROLE_DOCS = [
  { key: "principles", file: "principles.md", title: "原则" }, { key: "decisions", file: "decisions.md", title: "决策" }, { key: "backlog", file: "backlog.md", title: "待办" },
] as const;
export const PROJ_DOCS = [
  { key: "README", file: "README.md", title: "项目说明" },
  { key: "status", file: "status.md", title: "自动现状" },
  { key: "decisions", file: "decisions.md", title: "项目决策" },
  { key: "operations", file: "operations.md", title: "部署与排障" },
] as const;
export const scopeLabel = (s?: string) => (s === "work" ? "工作" : s === "private" ? "私人" : "");
/** 旧 role.json 没有 type = lead */
export const roleTypeOf = (r: Pick<RoleFull, "type"> | null | undefined): "lead" | "project" => (r?.type === "project" ? "project" : "lead");

/* ---- 运行时引擎（批 2 的 engine / model / effort）：三者都可选，缺省 = 不分引擎、不带参数 ---- */
/** 一条角色实际会用的引擎串：有配就列出，没配就是默认 claude —— 只用于展示，不参与决策；
 *  若未写 engine 但 model 已自带 provider 前缀（如 codex/gpt-6.1-sol），不再硬拼 claude 前缀 */
export function roleEngineText(r: Pick<RoleFull, "engine" | "model" | "effort"> | null | undefined): string {
  const model = r?.model?.trim() || "";
  const engine = r?.engine?.trim() || (model.includes("/") ? "" : "claude");
  return [engine, model, r?.effort?.trim() || ""].filter(Boolean).join(" · ");
}
/** 三个字段一个都没写 = 走默认；面板上标「默认引擎」，别让人以为已经配过 */
export const roleEngineIsDefault = (r: Pick<RoleFull, "engine" | "model" | "effort"> | null | undefined): boolean =>
  !r?.engine && !r?.model && !r?.effort;

/** 识别自动生成项目 Owner 的样板描述，用于在列表视觉降噪（不丢字，仅降一级对比度） */
export const isAutoRoleDesc = (desc?: string): boolean =>
  /的项目负责人：派到这个仓库的任务默认由它接/.test(String(desc || ""));

/** vault 相对路径（笔记 tab 的 ?path= 收的就是这个）：<scope>/roles/<id>/<file>、<scope>/projects/<slug>/<file> */
export const roleDocPath = (r: Pick<RoleFull, "id" | "scope">, file: string) => `${r.scope ? `${r.scope}/` : ""}roles/${r.id}/${file}`;
export const projectDocPath = (r: Pick<RoleFull, "scope" | "primaryProject">, file: string) => r.primaryProject ? `${r.scope ? `${r.scope}/` : ""}projects/${r.primaryProject}/${file}` : "";

/* ---- 列表分组：顶层按 roleGroup（项目 Owner / 领域 / 跨项目，同 W2 选择器的口径），组内在岗在前、归档沉底，同组按后端顺序 ---- */
export type RoleSection = { key: RoleGroupKey; label: string; hint: string; roles: RoleFull[] };
const SECTION_META: Record<RoleGroupKey, { label: string; hint: string }> = {
  owner: { label: "项目 Owner", hint: "一个仓库一个，派任务时自动生成" },
  domain: { label: "领域角色", hint: "没有仓库的那类活，任务按描述匹配" },
  cross: { label: "跨项目角色", hint: "管几个项目之间的原则与决策" },
};
export function roleSections(list: RoleFull[], query = ""): RoleSection[] {
  const q = query.trim().toLowerCase();
  const hit = (r: RoleFull) => !q || [r.name, r.id, r.description, r.primaryProject, ...(r.projects || [])].some((x) => String(x || "").toLowerCase().includes(q));
  const order: RoleGroupKey[] = ["owner", "domain", "cross"];
  const archivedLast = (a: RoleFull, b: RoleFull) => (a.status === "archived" ? 1 : 0) - (b.status === "archived" ? 1 : 0);
  return order.map((key) => ({ key, ...SECTION_META[key], roles: list.filter((r) => roleGroup(r) === key && hit(r)).sort(archivedLast) })).filter((s) => s.roles.length);
}
/** 列表顶上的「项目候选待审」汇总：多的在前 */
export function pendingSummary(list: RoleFull[]): { total: number; roles: RoleFull[] } {
  const roles = list.filter((r) => (r.pendingCandidates || 0) > 0).sort((a, b) => (b.pendingCandidates || 0) - (a.pendingCandidates || 0));
  return { total: roles.reduce((n, r) => n + (r.pendingCandidates || 0), 0), roles };
}
/** 名字下面那一行：领域 / 主项目 / 名下几个专家 / 几个项目 */
export function roleMeta(r: RoleFull): string {
  if (r.origin === "domain") return "按领域分工";
  if (roleTypeOf(r) === "project") return r.primaryProject ? `主项目 ${r.primaryProject}` : "主项目未设置";
  if (r.childCount) return `${r.childCount} 个项目专家`;
  const n = (r.projects || []).length;
  return n ? `${n} 个项目` : "未关联项目";
}

/* ---- 项目候选：按来源日期筛（回填会一次塞进几十条几个月前的日报决策，得能单独拎出来批量处理） ---- */
export const PC_RECENT_DAYS = 7;
export type PcFilter = "all" | "recent" | "old";
export function pcFiltered<T extends Pick<ProjectCandidate, "sourceDate">>(list: T[], filter: PcFilter, now = Date.now()): T[] {
  if (filter === "all") return list;
  const cut = now - PC_RECENT_DAYS * 86_400_000;
  return list.filter((c) => {
    const ts = Date.parse(`${c.sourceDate || ""}T00:00:00`);
    const old = Number.isFinite(ts) && ts < cut;
    return filter === "old" ? old : !old;
  });
}
/** 批量动作只算「当前筛选下勾着的」——换了筛选看不见的勾选不算，免得丢掉屏幕上没看到的 */
export function batchIds<T extends Pick<ProjectCandidate, "id" | "sourceDate">>(list: T[], filter: PcFilter, sel: ReadonlySet<string>, now = Date.now()): string[] {
  return pcFiltered(list, filter, now).filter((c) => sel.has(c.id)).map((c) => c.id);
}
/** 候选从哪来：日报（digest:YYYY-MM-DD）/ 对话 id / 不知道 */
export type CandSource = { kind: "digest"; date: string } | { kind: "chat"; id: string } | { kind: "unknown" };
export function candidateSource(sourceChat: string | undefined): CandSource {
  const s = String(sourceChat || "-");
  const d = /^digest:(\d{4}-\d{2}-\d{2})$/.exec(s)?.[1];
  if (d) return { kind: "digest", date: d };
  if (s !== "-" && /^[\w.:-]+$/.test(s)) return { kind: "chat", id: s };
  return { kind: "unknown" };
}

/** 角色页「按时间线看 ›」应展开的项目组 slug：优先主项目，其次首个关联项目；无关联项目返回空串（回退到状态视角） */
export function roleTimelineProject(r: Pick<RoleFull, "primaryProject" | "projects"> | null | undefined): string {
  const primary = String(r?.primaryProject || "").trim();
  if (primary) return primary;
  for (const p of r?.projects || []) {
    const slug = String(p || "").trim();
    if (slug) return slug;
  }
  return "";
}

/* ---- 最近会话：这个角色接过的（/api/dev/recent，按 roleId，老会话没 roleId 的按名字）---- */
export function recentForRole(recent: DevRecentItem[], r: Pick<RoleFull, "id" | "name">, limit = 8): DevRecentItem[] {
  return recent.filter((s) => (s.roleId ? s.roleId === r.id : !!s.roleName && s.roleName === r.name)).sort((a, b) => b.lastAt - a.lastAt).slice(0, limit);
}

/* ---- 新建 / 编辑表单 ---- */
export const ROLE_ID_RE = /^[a-z0-9][a-z0-9-]{1,39}$/;
export interface RoleForm {
  id: string; scope: string; type: "lead" | "project"; primary: string; parent: string;
  name: string; description: string; icon: string; color: string; instructions: string; projects: string[];
  /** 空串 = 没配（落盘时整个键省略，旧 role.json 与不关心引擎的角色都不受影响） */
  engine: string; model: string; effort: string;
}
export function formFromRole(r: RoleFull | null, defaultScope = ""): RoleForm {
  return {
    id: "", scope: r ? r.scope || "" : defaultScope, type: roleTypeOf(r), primary: r?.primaryProject || "", parent: r?.parentRoleId || "",
    name: r?.name || "", description: r?.description || "", icon: safeIcon(r?.icon), color: safeColor(r?.color), instructions: r?.instructions || "", projects: [...(r?.projects || [])],
    engine: r?.engine || "", model: r?.model || "", effort: r?.effort || "",
  };
}
/** 校验 + 拼提交体（同旧 saveRole）：负责人的 primaryProject / parentRoleId 必须显式清空——改类型时留着旧值后端会拒；主项目并进关联项目 */
export function rolePayload(f: RoleForm, editing: boolean, scopesOn: boolean): { error: string; field?: keyof RoleForm } | { body: Record<string, unknown> } {
  const expert = f.type === "project";
  const name = f.name.trim();
  if (!name) return { error: "角色名不能为空", field: "name" };
  if (expert && !f.primary) return { error: "项目专家必须选一个主项目", field: "primary" };
  const projects = [...new Set([...f.projects, ...(expert && f.primary ? [f.primary] : [])])];
  const body: Record<string, unknown> = {
    name, description: f.description.trim(), icon: safeIcon(f.icon), color: safeColor(f.color), instructions: f.instructions.trim(), projects,
    type: f.type, primaryProject: expert ? f.primary : "", parentRoleId: expert ? f.parent : "",
  };
  // 引擎三件套：新建时空串一律省略（不往 role.json 写空字段）；编辑时必须显式发空串——
  // updateRole 是「patch 里没这个键就保留旧值」，不发等于清不掉（用户把引擎改回「默认」要能生效）
  const engine = f.engine.trim(), model = f.model.trim(), effort = f.effort.trim();
  if (editing) {
    body.engine = engine; body.model = model; body.effort = effort;
  } else {
    if (engine) body.engine = engine;
    if (model) body.model = model;
    if (effort) body.effort = effort;
  }
  if (!editing) {
    const id = f.id.trim();
    if (!ROLE_ID_RE.test(id)) return { error: "id 只能是小写字母/数字/连字符，2–40 位，且以字母数字开头", field: "id" };
    body.id = id;
    if (scopesOn) body.scope = f.scope;
  }
  return { body };
}
/** 可选上级：同 scope 的在岗负责人，排除自己与冲突的（列了也提交不上去的选项不该出现） */
export function parentOptions(list: RoleFull[], scope: string, editingId: string | null): RoleFull[] {
  return list.filter((r) => roleTypeOf(r) === "lead" && r.status !== "archived" && !r.conflict && (r.scope || "") === (scope || "") && r.id !== editingId);
}
