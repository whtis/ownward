// 笔记 tab 用到的接口形状（src/workbench.ts 笔记路由 + src/vault-notes.ts）。手抄子集，规则同 web/src/types.ts 开头的说明。
import type { VaultFile, VaultListCompact } from "./model.ts";

export type { VaultFile, VaultListCompact };
/** GET /api/vault/list：紧凑形状（mtime 倒序，最多 2000 篇），expandVaultList 展开成 VaultFile[] */
export type VaultList = VaultListCompact;
/** GET /api/vault/file?path=：成功带 text + mtime（保存时的冲突基线）；托管 status.md 带 readonly；越界 403 / 不存在 404 */
export type VaultFileResponse = { ok: true; text: string; mtime: number; readonly?: boolean; readonlyCode?: string; readonlyReason?: string; readmePath?: string } | { ok: false; msg: string };
export interface LineHit { line: number; text: string }
export interface NoteHits extends VaultFile { matches: LineHit[] }
/** GET /api/vault/search?q= */
export interface VaultSearch { ok: boolean; msg?: string; q?: string; hits: NoteHits[]; total: number; skipped: number; truncated: boolean }
/** GET /api/vault/backlinks?path= */
export interface VaultBacklinks { ok: boolean; msg?: string; hits: NoteHits[]; skipped: number }
/** GET / POST /api/vault/prefs：绝对路径（已不存在的篇目不回）与资料库页签顺序 */
export interface VaultPrefs { ok: boolean; msg?: string; recent: { path: string; at: string }[]; pinned: string[]; tabs?: ("notes" | "shares" | "files")[] }
/** POST /api/vault/save：成功 { ok, msg, mtime }；409 VAULT_CONFLICT 带磁盘现在的 mtime，VAULT_GONE 不带，403 VAULT_READONLY 禁止覆写托管 status.md */
export type VaultSave = { ok: true; msg?: string; mtime: number } | { ok: false; msg: string; code?: "VAULT_CONFLICT" | "VAULT_GONE" | "VAULT_READONLY"; readonlyCode?: string; mtime?: number; readmePath?: string };
/** POST /api/vault/new { name, dir? } → 绝对路径 */
export interface VaultNew { ok: boolean; msg: string; path?: string }
