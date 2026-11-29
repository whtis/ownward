// 角色的纯逻辑：能不能派、属于哪一组（项目 Owner / 领域 / 跨项目）、叫什么、什么颜色。
// 分组口径同旧派发框 fillWorkRoles；「能派」同旧新建会话 nsRoleUsable（在岗、没冲突、登记过目录或主项目）。
import type { RoleView } from "../types.ts";
import { roleColor } from "../work/list-model.ts";

export type RoleGroupKey = "owner" | "domain" | "cross";
export const ROLE_GROUPS: { key: RoleGroupKey; label: string }[] = [
  { key: "owner", label: "项目 Owner" }, { key: "domain", label: "领域角色" }, { key: "cross", label: "跨项目角色" },
];
export function roleGroup(r: Pick<RoleView, "type" | "origin">): RoleGroupKey {
  return r.origin === "domain" ? "domain" : r.type === "project" ? "owner" : "cross";
}
/** 一句话说清它是哪种角色（旧 workRoleKind） */
export function roleKind(r: Pick<RoleView, "type" | "origin">): string {
  return r.origin === "domain" ? "领域角色" : r.type === "project" ? (r.origin === "auto" ? "项目 Owner" : "项目专家") : r.origin === "auto" ? "跨项目角色" : "职能负责人";
}
export const roleUsable = (r: RoleView) => !!r && r.status !== "archived" && !r.conflict && (!!(r.dirs || []).length || !!r.primaryProject);
/** 头像色：按名字算，与列表头像同一个算法（W1a roleColor）——同一个角色在列表和选择器里一个颜色。
 *  角色自配色（role.color）还没接：新建角色默认都是同一个蓝，用它反而一屏全蓝；列表那边接自配色时这里一起改 */
export const roleHue = (r: Pick<RoleView, "name" | "primaryProject">) => roleColor(r.name, r.primaryProject);
/** 名字下面那一行：主项目（没有就前三个项目）· 描述 */
export const roleSub = (r: RoleView) => [r.primaryProject || (r.projects || []).slice(0, 3).join("、"), r.description].filter(Boolean).join(" · ");
