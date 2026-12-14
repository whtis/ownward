// 笔记路由路径转换（零依赖，避免 today / palette 等按需 chunk 拉进 markdown 渲染器）：
// 地址只认 vault 相对路径（?tab=notes&path=），服务端（ref.note / /api/vault/search）给的是绝对路径，这里统一剥成相对路径。
import type { Route } from "../route.ts";

function normNotePosix(p: string): string {
  const s = p.replace(/\\/g, "/");
  return /^[a-z]:(?=\/|$)/.test(s) ? s[0].toUpperCase() + s.slice(1) : s;
}

function isAbsNoteInput(p: string): boolean {
  return p.startsWith("/") || /^[A-Za-z]:[\\/]/.test(p) || p.startsWith("\\\\");
}

/** 绝对路径 → 地址里的 vault 相对路径（统一 `/` 分隔、带 .md）。不在 vault 里回空串 */
export function relFromAbs(root: string, abs: string): string {
  const base = normNotePosix(root).replace(/\/+$/, "");
  const normAbs = normNotePosix(abs);
  if (!base || !normAbs.startsWith(base + "/")) return "";
  return normAbs.slice(base.length + 1);
}

/** 地址里的相对路径 → 绝对路径（保持与服务端 root 一致的分隔符）；带 .. 段、不是 .md 的不认 */
export function absFromRel(root: string, rel: string): string {
  const useBackslash = root.includes("\\") && !root.includes("/");
  const base = root.replace(/[\\/]+$/, "");
  const r = rel.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!base || !r || r.split("/").includes("..") || !/\.md$/i.test(r)) return "";
  return useBackslash ? `${base}\\${r.replace(/\//g, "\\")}` : `${base}/${r}`;
}

/** 任意笔记路径（服务端绝对路径或 vault 相对路径）→ vault 相对路径；越界或非 .md 回空串 */
export function noteRelPath(root: string, raw: string): string {
  const s = String(raw || "").trim();
  if (!s) return "";
  const rel = isAbsNoteInput(s) ? relFromAbs(root, s) : s.replace(/\\/g, "/");
  if (!rel || rel.split("/").includes("..") || !/\.md$/i.test(rel)) return "";
  return rel;
}

/** 跳转到笔记 tab 的路由入参：能剥成 vault 相对路径就走规范的 path（并清掉旧 item）；
 *  vaultRoot 尚未就绪（或越界路径）时退回 item，由 NotesPage 拿到 vaultRoot 后再校验并规范化，不静默吞掉点击。 */
export function noteRoute(root: string, raw: string): Partial<Route> {
  const rel = noteRelPath(root, raw);
  return rel ? { tab: "notes", path: rel, item: null } : { tab: "notes", path: null, item: raw };
}
