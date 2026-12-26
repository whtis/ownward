// ＋ 新建的「联系人」：主助手 / 角色（三组）/ 随便问 / 指定目录。分组、排序、搜索是纯逻辑（contacts.test.ts）。
// 角色按最近派过活的排前面（看板 / 会话列表里同名角色的最近时间），其余按名字——同旧 web/newsession.js nsSortedRoles。
import type { RoleView } from "../types.ts";
import { ROLE_GROUPS, roleGroup, roleSub, roleUsable, type RoleGroupKey } from "../roles/model.ts";
import { assistantName } from "../state/assistant-name.ts";

export type Contact =
  | { key: "assistant"; name: string; sub: string }
  | { key: "dir"; name: string; sub: string }
  | { key: `role:${string}`; name: string; sub: string; role: RoleView };
export type ContactGroup = { key: "assistant" | RoleGroupKey | "other"; label: string; items: Contact[] };

export function sortRoles(roles: RoleView[], recent: { roleName?: string; lastAt?: number }[]): RoleView[] {
  const last = new Map<string, number>();
  for (const s of recent) if (s.roleName && !((last.get(s.roleName) || 0) > (s.lastAt || 0))) last.set(s.roleName, s.lastAt || 0);
  return roles.filter(roleUsable).sort((a, b) => (last.get(b.name) || 0) - (last.get(a.name) || 0) || String(a.name).localeCompare(String(b.name), "zh"));
}

/** 搜索：名字 / 项目 / 描述，大小写不敏感，空格分词都要命中 */
export function contactMatches(q: string, ...hay: unknown[]): boolean {
  const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const s = hay.map((x) => String(x ?? "")).join(" ").toLowerCase();
  return words.every((w) => s.includes(w));
}

export function contactGroups(roles: RoleView[] | null, recent: { roleName?: string; lastAt?: number }[], q: string): ContactGroup[] {
  const out: ContactGroup[] = [];
  if (contactMatches(q, assistantName(), "Ownward", "主助手", "assistant"))
    out.push({ key: "assistant", label: "主助手", items: [{ key: "assistant", name: assistantName(), sub: "说一句，它判断交给哪个角色；拿不准才问你" }] });
  const sorted = sortRoles(roles || [], recent).filter((r) => contactMatches(q, r.name, r.primaryProject, r.description, ...(r.projects || []), ...(r.dirs || [])));
  for (const g of ROLE_GROUPS) {
    const items = sorted.filter((r) => roleGroup(r) === g.key).map((r): Contact => ({ key: `role:${r.id}`, name: r.name || r.id, sub: roleSub(r), role: r }));
    if (items.length) out.push({ key: g.key, label: g.label, items });
  }
  const other: Contact[] = [];
  if (contactMatches(q, "指定目录派任务", "派发", "目录", "dir")) other.push({ key: "dir", name: "指定目录派任务", sub: "选目录、引擎、模型，自己派一个任务" });
  if (other.length) out.push({ key: "other", label: "其他", items: other });
  return out;
}

/** 选中一个联系人后中间栏的地址：草稿态是 new:<对象>（刷新 / 后退都回得来），草稿按这个 id 存 */
export const draftItemId = (key: Contact["key"]) => key === "assistant" ? "assistant" : `new:${key}`;
