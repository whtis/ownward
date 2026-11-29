// 「指定目录派任务」表单的纯逻辑（搬自 旧 web/app.js bindTopbar 的派发段）：谁来接（自动 / 不用 / 指定）的提示与提交口径、
// 提交前的校验、/api/work 的请求体。组件（DispatchForm.tsx）只管画和收值。
import type { RolePreview, RoleView } from "../types.ts";
import { roleKind } from "../roles/model.ts";

export const PICK_MSG = "拿不准由哪个领域角色接，先在「角色」里选一个（或选「不用角色」）";
export const MATCHING_MSG = "正在按新的任务描述匹配角色，稍等一下再派";
export const DIR_MATCHING_MSG = "正在匹配这个目录的角色，稍等一下再派";
/** 描述留空的后台任务：开一个「待命会话」，具体要干啥进会话里再说（与旧 web 同一句，英文词典里已有） */
export const STANDBY_TASK = "你是常驻结对助手。本条只是开场，简短确认待命即可，等我下一条消息再开始干活。";

/** 当前要派的目录组合，与预览请求同口径（terminal 模式不带附加目录） */
export function dirsKey(dir: string, extra: string[], bg: boolean): string {
  const d = dir.trim();
  return JSON.stringify([d, bg ? extra.filter((x) => x !== d) : []]);
}

export type RoleCtx = { choice: string; preview: RolePreview | null; previewTask: string; previewDirs: string; dirs: string };
/** 提交时 role 键的最终值（旧 workRoleSubmit）：按描述匹配上的就点名发过去——预览给人看的是谁，派出去就是谁；
 *  目录改了预览还没跟上、描述改了还没重新匹配完、或拿不准，就先拦下 */
export function roleSubmit(c: RoleCtx, task: string): { role: string } | { block: string } {
  const choice = c.choice || "auto";
  if (choice !== "auto") return { role: choice };
  if (c.previewDirs !== c.dirs) return { block: DIR_MATCHING_MSG };
  if (c.preview?.auto?.by !== "task" || !task) return { role: choice };
  if (c.previewTask !== task) return { block: MATCHING_MSG };
  if (c.preview.auto.candidates?.length) return { block: PICK_MSG };
  return { role: c.preview.auto.roleId || "auto" };
}
/** 「自动」拿不准、要人手选的候选（人已经点了一个就不用再问） */
export const pickCandidates = (c: Pick<RoleCtx, "choice" | "preview">) => (c.choice === "auto" && c.preview?.auto?.candidates?.length ? c.preview.auto.candidates : []);

/** 角色那一行的提示（旧 renderWorkRoleHint 的文案部分） */
type Tr = (k: string, ...a: Array<string | number>) => string;
const fill: Tr = (k, ...a) => k.replace(/\{(\d+)\}/g, (m, i) => (a[Number(i)] !== undefined ? String(a[Number(i)]) : m));
/** tr = i18n.ts 的 t（带名字的句子要整句查词典，组件里再 t(hint.text) 查不到）；纯逻辑测试不传，比中文原句 */
export function roleHint(c: Pick<RoleCtx, "choice" | "preview">, roles: RoleView[], hasDir: boolean, tr: Tr = fill): { text: string; tone: "" | "new" | "warn" } {
  const p = c.preview;
  if (c.choice === "none") return { text: "不带角色记忆，agent 从零了解项目", tone: "" };
  if (c.choice !== "auto") {
    const r = roles.find((x) => x.id === c.choice);
    return { text: r ? tr("由「{0}」接手 · {1}", r.name || r.id, tr(roleKind(r))) : "这个角色读不到了，刷新一下", tone: r ? "" : "warn" };
  }
  if (!p) return { text: hasDir ? "正在匹配…" : "选好目录后自动匹配这个项目的 Owner", tone: "" };
  if (p.auto.roleId && p.auto.by === "task") return { text: p.auto.why ? tr("由「{0}」接手 · 按任务描述匹配（{1}）", p.auto.name || "", p.auto.why) : tr("由「{0}」接手 · 按任务描述匹配", p.auto.name || ""), tone: "" };
  if (p.auto.roleId) return { text: tr("由「{0}」接手", p.auto.name || ""), tone: "" };
  if (p.auto.willCreate) return { text: tr("将自动生成「{0}」接手——这个项目还没有 Owner", p.auto.name || ""), tone: "new" };
  if (p.auto.candidates?.length) return { text: p.auto.reason || "拿不准由哪个领域角色接，手选一个", tone: "warn" };
  return { text: p.auto.reason || "这次不带角色", tone: "" };
}

/** 角色下拉的分组（旧 fillWorkRoles）：在岗、没冲突的才列 */
export function roleOptions(roles: RoleView[]): { label: string; roles: RoleView[] }[] {
  const ok = roles.filter((r) => r.status !== "archived" && !r.conflict);
  return [
    { label: "项目 Owner", roles: ok.filter((r) => r.type === "project" && r.origin !== "domain") },
    { label: "领域角色", roles: ok.filter((r) => r.origin === "domain") },
    { label: "跨项目角色", roles: ok.filter((r) => r.type !== "project" && r.origin !== "domain") },
  ].filter((g) => g.roles.length);
}

export type DispatchFields = {
  dir: string; task: string; extraDirs: string[]; bg: boolean; provider: string; worktree: boolean;
  model: string; effort: string; permission: string; images: { media_type: string; data: string }[]; uploadScope?: string;
};
/** 提交前的校验（旧 #w-submit 那段的顺序与原话）；efforts = 所选引擎 + 模型支持的深度 */
export function validateDispatch(f: DispatchFields, efforts: string[]): string {
  const dir = f.dir.trim(), task = f.task.trim() || (f.bg ? STANDBY_TASK : "");
  if (!dir || !task) return dir ? "terminal 模式必须写任务描述" : "先选项目目录";
  if (f.images.length && !f.bg) return "terminal 模式不支持图片——勾选「后台运行」";
  if (f.extraDirs.length && !f.bg) return "terminal 模式不支持附加目录——勾选「后台运行」";
  if (f.effort && !efforts.includes(f.effort)) return "所选模型不支持这个思考深度，请重新选择";
  return "";
}
/** POST /api/work 的请求体（与旧 web 字段逐个对齐；空值不发，交给服务端默认） */
export function dispatchBody(f: DispatchFields, role: string) {
  const dir = f.dir.trim(), extra = [...new Set(f.extraDirs)].filter((d) => d !== dir);
  return {
    dir, task: f.task.trim() || (f.bg ? STANDBY_TASK : ""),
    bg: f.bg, provider: f.provider || undefined, worktree: f.worktree,
    model: f.model || undefined, effort: f.effort || undefined, permission: f.permission || undefined,
    extraDirs: extra.length ? extra : undefined,
    images: f.images.length ? f.images.map(({ media_type, data }) => ({ media_type, data })) : undefined,
    uploadScope: f.uploadScope || undefined,
    role,
  };
}
