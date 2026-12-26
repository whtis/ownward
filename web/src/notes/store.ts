// 笔记 tab 的状态与动作：旧 web/notes.js 的 Notes 对象 + openNoteFile / saveNote / ntSettle 搬成 signal。
// 三条底线（同旧 web，SELF.md vault-notes 一段）：
//  ① 保存带读取时的 mtime 基线；磁盘在别处被改过（收割追加 / Obsidian / 另一台设备）服务端回 409，这里停下来让人选，绝不静默覆盖；
//  ② 没存上的修改留本机草稿（localStorage，与旧 web 同一个键，两个前端接得上）；
//  ③ 路径只走服务端给的绝对路径，地址里放 vault 相对路径（route.ts 的 path），服务端再按 VAULT_ROOT + "/" 校验。
import { batch, signal } from "@preact/signals";
import { getJSON, postJSON, postResult, type ApiError } from "../api.ts";
import { t } from "../i18n.ts";
import { resetLibraryTabOrderForTests, setLibraryTabOrder, type LibraryTabKey } from "../library/tab-order.ts";
import { navigate, route } from "../router.ts";
import { daemonState } from "../state.ts";
import { toast } from "../state/toast.ts";
import { absFromRel, expandVaultList, fileOf, noteRelPath, ntStore, relFromAbs, type VaultFile } from "./model.ts";
import type { NoteHits, VaultList, VaultBacklinks, VaultFileResponse, VaultNew, VaultPrefs, VaultSave, VaultSearch } from "./types.ts";

export const AUTOSAVE_MS = 1200;
export type Mode = "view" | "edit";
export type Conflict = { kind: "disk" | "gone" | "draft"; mtime?: number } | null;
export type SaveStamp = { at: number; auto: boolean } | null;

const ls = (() => { try { return localStorage; } catch { return null; } })();
const lsGet = (k: string) => { try { return ls?.getItem(k) ?? null; } catch { return null; } };
const lsSet = (k: string, v: string) => { try { ls?.setItem(k, v); } catch { /* 存不住就只管本次 */ } };

export const files = signal<VaultFile[]>([]);
export const listError = signal("");
export const listLoaded = signal(false);
export const prefs = signal<{ recent: { path: string; at: string }[]; pinned: string[] }>({ recent: [], pinned: [] });
export const sel = signal<string | null>(null);
export const mtime = signal<number | null>(null);
export const text = signal("");
export const saved = signal("");
export const mode = signal<Mode>(lsGet("ownward-notes-mode") === "edit" ? "edit" : "view");
export const saving = signal(false);
export const conflict = signal<Conflict>(null);
export const readonlyMeta = signal<{ code?: string; reason: string; readmePath?: string } | null>(null);
/** 当只读文档存在本地未保存草稿时保留内容供复制/显式丢弃（绝不静默删草稿，P1-11） */
export const readonlyDraft = signal<string | null>(null);
export const saveError = signal("");
export const lastSaved = signal<SaveStamp>(null);
export const backlinks = signal<(VaultBacklinks & { path: string }) | null>(null);
export const query = signal("");
export const search = signal<(VaultSearch & { q: string }) | null>(null);
export const opening = signal<string | null>(null);
/** 窄屏只显示一栏：list = 目录树，detail = 编辑器 */
export const mobileView = signal<"list" | "detail">("list");

export const dirty = () => !!sel.value && text.value !== saved.value;
export const vaultRoot = () => String(daemonState.value?.vaultRoot || "");
let byPath = new Map<string, VaultFile>();
export const noteFile = (path: string) => fileOf(byPath, vaultRoot(), path);

const drafts = ntStore<{ text: string; base: number | null }>(ls, "ownward-notes-drafts-v1", 30);
export const positions = ntStore<{ view?: number; edit?: number; caret?: number }>(ls, "ownward-notes-pos-v1", 200);

/* ---------- 列表 / 偏好 ---------- */
export async function loadList() {
  try {
    const r = await getJSON<VaultList>("/api/vault/list");
    batch(() => { files.value = expandVaultList(r); listError.value = ""; });
  } catch (e) { listError.value = (e as ApiError).message || String(e); }   // 失败保留上次列表
  byPath = new Map(files.value.map((f) => [f.path, f]));
  listLoaded.value = true;
}
const setPrefs = (r: VaultPrefs | { ok: true; recent?: VaultPrefs["recent"]; pinned?: string[]; tabs?: LibraryTabKey[] }) => {
  prefs.value = { recent: r.recent || [], pinned: r.pinned || [] };
  if (Array.isArray(r.tabs)) setLibraryTabOrder(r.tabs);
};
export async function loadPrefs() {
  const r = await getJSON<VaultPrefs>("/api/vault/prefs").catch(() => null);
  if (r?.ok) setPrefs(r);
}
export async function saveLibraryTabs(tabs: readonly LibraryTabKey[]) {
  const next = setLibraryTabOrder(tabs);
  const r = await postResult<VaultPrefs>("/api/vault/prefs", { op: "tabs", tabs: next });
  if (!r.ok) {
    toast(r.msg || t("页签顺序没存上"), "bad");
    return false;
  }
  setPrefs(r);
  return true;
}
export async function togglePin() {
  const path = sel.value;
  if (!path) return;
  const op = prefs.value.pinned.includes(path) ? "unpin" : "pin";
  const r = await postResult<VaultPrefs>("/api/vault/prefs", { op, path });
  if (!r.ok) { toast(r.msg || t("收藏没存上"), "bad"); return; }
  setPrefs(r);
  toast(t(op === "pin" ? "已收藏" : "已取消收藏"));
}

/* ---------- 搜索 ---------- */
export function setQuery(value: string) {
  const q = value.trim();
  if (q !== query.value) batch(() => { query.value = q; search.value = null; });
}

// 由正文结果区持有搜索生命周期，换词或切走笔记时同时取消防抖和在途请求。
export function scheduleSearch(q: string) {
  if (q.length < 2) return;
  const ctrl = new AbortController();
  const timer = setTimeout(() => void fullText(q, ctrl.signal), 220);
  return () => { clearTimeout(timer); ctrl.abort(); };
}
async function fullText(q: string, signal: AbortSignal) {
  let r: VaultSearch;
  try { r = await getJSON<VaultSearch>(`/api/vault/search?q=${encodeURIComponent(q)}`, { signal }); }
  catch (e) { r = { ok: false, msg: (e as ApiError).message, hits: [], total: 0, skipped: 0, truncated: false }; }
  if (signal.aborted || query.value !== q) return;
  search.value = { ...r, hits: Array.isArray(r.hits) ? r.hits : [], q };
}

/* ---------- 草稿 ---------- */
let draftWarned = false;
/** 没存上的修改留一份在本机。edited=true 表示刚在本页改过：改回原样就删草稿；关页面时只写不删；
 *  P1-J：绑定 expectedPath 且绝不对只读笔记执行 drafts.del，防止跨笔记延迟定时器误删另一篇的只读草稿。 */
export function keepDraft(edited = false, expectedPath?: string) {
  const path = sel.value;
  if (!path) return;
  if (expectedPath && path !== expectedPath) return;
  if (readonlyMeta.value) return;
  if (!dirty()) { if (edited) drafts.del(path); return; }
  if (!drafts.set(path, { text: text.value, base: mtime.value }) && !draftWarned) {
    draftWarned = true;
    toast(t("浏览器存储满了，本机草稿没留住——这篇请尽快保存"), "bad");
  }
}

/* ---------- 打开 ---------- */
export type OpenOpts = { quiet?: boolean; replace?: boolean; reveal?: string; heading?: string };
/** 打开后的定位请求（搜索命中 / [[x#标题]]）：页面渲染完读走 */
export const pendingReveal = signal<{ path: string; reveal?: string; heading?: string } | null>(null);
let openSeq = 0, saveSeq = 0;

/** 打开一篇。上一篇有没存的先存（存不上留在本机草稿）；本机有这篇没存上的草稿就接上——磁盘之后被改过就进冲突，不直接存 */
export async function openNote(path: string, opts: OpenOpts = {}): Promise<boolean> {
  if (!path) return false;
  const mine = ++openSeq;
  // 人又点回正在编辑的那一篇，之前发出的其他打开请求也要作废。
  if (path === sel.value && dirty()) {
    opening.value = null;
    syncRoute(path, opts.replace);
    pendingReveal.value = { path, reveal: opts.reveal, heading: opts.heading };
    return true;
  }
  opening.value = path;
  if (sel.value && sel.value !== path && dirty()) {
    keepDraft();
    const ok = await saveNote();
    if (mine !== openSeq) return false;
    if (!ok) toast(t("上一篇还没存进 vault，修改留在本机草稿里，回去会自动接上"));
  }
  const base = mtime.value;
  let r: VaultFileResponse;
  try { r = await getJSON<VaultFileResponse>(`/api/vault/file?path=${encodeURIComponent(path)}`); }
  catch (e) {
    const err = e as ApiError;
    let msg = err.message;
    try { msg = (JSON.parse(err.body || "{}") as { msg?: string }).msg || msg; } catch { /* 纯文本 */ }
    r = { ok: false, msg };
  }
  // 加载期间仍能输入或手动保存。让在途保存先更新旧篇基线，再把最后一次输入同步落入旧篇的本机草稿。
  while (r.ok && mine === openSeq && inflight) await inflight;
  if (mine !== openSeq) return false;
  opening.value = null;
  if (!r.ok) {
    if (!opts.quiet) toast(r.msg === "不存在" ? t("这篇笔记不存在（可能被移走或删除了）") : t("打不开：{0}", r.msg || t("读取失败")), "bad");
    return false;
  }
  if (path === sel.value && mtime.value !== base) return true; // 同篇加载期间已保存，不能用较早的读结果回滚
  clearTimeout(draftTimer);
  clearTimeout(saveTimer);
  keepDraft(true);
  ++saveSeq; // 之前的冲突回读结果即使在重新打开同篇后才返回，也不能再写入编辑器。
  const draft = drafts.get(path);
  let resumed = false;
  batch(() => {
    sel.value = path; mtime.value = r.mtime; saved.value = r.text; text.value = r.text;
    conflict.value = null; saveError.value = ""; lastSaved.value = null; backlinks.value = null;
    if (r.readonly) {
      readonlyMeta.value = { code: r.readonlyCode, reason: r.readonlyReason || "", readmePath: r.readmePath };
      mode.value = "view";
      // 绝不静默清空本地未保存草稿（P1-11）：若本地仍有未落盘改动，挂在 readonlyDraft 供复制或显式丢弃
      readonlyDraft.value = draft && typeof draft.text === "string" && draft.text !== r.text ? draft.text : null;
    } else {
      readonlyMeta.value = null;
      readonlyDraft.value = null;
      if (draft && typeof draft.text === "string" && draft.text !== r.text) {
        text.value = draft.text;
        if (draft.base === r.mtime) resumed = true;   // 磁盘没动过：直接接着存
        else {
          // 基线留在草稿当初的版本：之后再存也带旧基线，不会被误当成「磁盘没动过」静默覆盖
          mtime.value = typeof draft.base === "number" ? draft.base : null;
          conflict.value = { kind: "draft", mtime: r.mtime };
        }
      } else if (draft) drafts.del(path);
    }
    mobileView.value = "detail";
    pendingReveal.value = opts.reveal || opts.heading ? { path, reveal: opts.reveal, heading: opts.heading } : null;
  });
  syncRoute(path, opts.replace);
  if (resumed) { toast(t("接上了上次没存完的修改")); scheduleSave(0); }
  void loadBacklinks(path);
  void postResult<VaultPrefs>("/api/vault/prefs", { op: "open", path }).then((res) => { if (res.ok) setPrefs(res); });
  return true;
}
/** 地址跟着打开的那篇走（深链 ?tab=notes&path=）。地址已经是它就不动，免得 popstate → 打开 → 再 push 一条 */
function syncRoute(path: string, replace?: boolean) {
  const rel = relFromAbs(vaultRoot(), path);
  if (rel && route.value.tab === "notes" && !route.value.libraryTab && (route.value.path !== rel || route.value.item !== null)) {
    navigate({ path: rel, item: null }, { replace: !!replace });
  }
}
/** 地址里的路径 → 打开（刷新 / 后退 / 别处深链进来；兼容旧 ?tab=notes&item=<绝对路径> 并规范化回 path） */
export function openFromRoute(raw: string) {
  const root = vaultRoot();
  const rel = noteRelPath(root, raw);
  const abs = rel ? absFromRel(root, rel) : "";
  if (!abs) { toast(t("地址里的笔记路径不对：{0}", raw), "bad"); return; }
  if (abs !== sel.value) void openNote(abs, { replace: true });
  else {
    if (opening.value && opening.value !== abs) { ++openSeq; opening.value = null; }
    mobileView.value = "detail";
    syncRoute(abs, true);
  }
}

async function loadBacklinks(path: string) {
  let r: VaultBacklinks;
  try { r = await getJSON<VaultBacklinks>(`/api/vault/backlinks?path=${encodeURIComponent(path)}`); }
  catch (e) { r = { ok: false, msg: (e as ApiError).message, hits: [], skipped: 0 }; }
  if (sel.value !== path) return;
  backlinks.value = { ...r, hits: Array.isArray(r.hits) ? r.hits : [], path };
}

export function setMode(m: Mode) {
  if (m === "edit" && readonlyMeta.value) return;
  if (m === mode.value) return;
  mode.value = m;
  lsSet("ownward-notes-mode", m);
}

/* ---------- 编辑 / 自动保存 / 冲突 ---------- */
let saveTimer: ReturnType<typeof setTimeout> | undefined, draftTimer: ReturnType<typeof setTimeout> | undefined;
export function setText(next: string) {
  const origPath = sel.value;
  if (!origPath || readonlyMeta.value || next === text.value) return;
  batch(() => { text.value = next; saveError.value = ""; });
  clearTimeout(draftTimer);
  draftTimer = setTimeout(() => keepDraft(true, origPath), 300);
  scheduleSave();
}
export function scheduleSave(ms = AUTOSAVE_MS) {
  clearTimeout(saveTimer);
  // 冲突没解开之前不排自动保存：自动保存就是那个会静默覆盖的东西
  if (!conflict.value) saveTimer = setTimeout(() => void saveNote({ auto: true }), ms);
}
export function cancelTimers() { clearTimeout(saveTimer); clearTimeout(draftTimer); }

let inflight: Promise<unknown> | null = null;
/** 存盘。串行：上一次没回来就等它。成功（或本来就不用存）回 true。
 *  opts.force：冲突里选了「按我的重新创建」（磁盘上已经没有这篇），不带基线直接写——只有这一条路不带 baseMtime */
export async function saveNote(opts: { force?: boolean; rebased?: boolean; auto?: boolean } = {}): Promise<boolean> {
  clearTimeout(saveTimer);
  const path = sel.value;
  while (inflight) await inflight;
  if (sel.value !== path) return false;
  if (!path || !dirty()) return true;
  if (readonlyMeta.value) {
    keepDraft();
    readonlyDraft.value = text.value;
    return false;
  }
  if (conflict.value && !opts.force) return false;
  if (!opts.force && typeof mtime.value !== "number") {   // 没有版本基线就不写，宁可停下来让人选
    conflict.value = { kind: "disk" };
    keepDraft();
    return false;
  }
  const content = text.value;
  const mine = ++saveSeq;
  const body: { path: string; content: string; baseMtime?: number } = { path, content };
  if (!opts.force) body.baseMtime = mtime.value as number;
  saving.value = true;
  const p = postSave(body);
  inflight = p;
  const res = await p;
  inflight = null;
  saving.value = false;
  if (mine !== saveSeq || sel.value !== path) return res.ok;
  if (res.ok) {
    batch(() => {
      mtime.value = (res as { mtime: number }).mtime;
      saved.value = content;
      conflict.value = null;
      saveError.value = "";
      lastSaved.value = { at: Date.now(), auto: !!opts.auto };
    });
    if (dirty()) { keepDraft(); scheduleSave(); } else drafts.del(path);
    return true;
  }
  keepDraft();
  const code = res.code;
  const diskMtime = res.mtime;
  if (code === "VAULT_CONFLICT" && !opts.rebased) {
    // 只动了修改时间、内容还是我们读到的那版（vault 同步、git checkout 常见）：换个基线再存一次，不打扰人
    const disk = await getJSON<VaultFileResponse>(`/api/vault/file?path=${encodeURIComponent(path)}`).catch(() => null);
    if (mine !== saveSeq || sel.value !== path) return false;
    if (disk?.ok && disk.text === saved.value) {
      mtime.value = disk.mtime;
      return saveNote({ rebased: true, auto: opts.auto });
    }
  }
  if (code === "VAULT_READONLY") {
    // 保留本地最新未保存草稿不丢失（P1-J）：若保存请求飞行期间又继续输入，保留当前最新 text.value
    const latestDraft = text.value;
    drafts.set(path, { text: latestDraft, base: mtime.value });
    batch(() => {
      readonlyMeta.value = { code: res.readonlyCode || "MANAGED_PROJECT_STATUS", reason: res.msg || "", readmePath: res.readmePath };
      readonlyDraft.value = latestDraft;
      mode.value = "view";
      saveError.value = "";
    });
  } else if (code === "VAULT_CONFLICT" || code === "VAULT_GONE") {
    conflict.value = { kind: code === "VAULT_GONE" ? "gone" : "disk", mtime: diskMtime };
  } else {
    // 断网 / daemon 重启中：修改在本机草稿里，过一会儿自己再试（不是冲突，再试不会覆盖别人的改动——带的还是原基线）
    saveError.value = res.msg || t("保存失败");
    saveTimer = setTimeout(() => void saveNote({ auto: true }), 10_000);
  }
  return false;
}
/** 保存要整份失败信封（409 带磁盘现在的 mtime，postResult 只留 msg / code），所以单独走一遍 */
async function postSave(body: { path: string; content: string; baseMtime?: number }): Promise<VaultSave> {
  try { return await postJSON<VaultSave>("/api/vault/save", body); }
  catch (e) {
    const err = e as ApiError;
    try { const j = JSON.parse(err.body || "") as VaultSave; if (j && j.ok === false) return { ...j, msg: j.msg || err.message }; } catch { /* 纯文本错误 */ }
    return { ok: false, msg: err.message || String(e) };
  }
}

export function readonlyReasonText(meta: { code?: string; reason: string } | null): string {
  if (!meta) return "";
  if (meta.code === "MANAGED_PROJECT_STATUS") {
    return t("status.md 由系统基于主干提交与收割记录自动维护，请只读查看；长期定位、架构与已知陷阱请编辑 README.md");
  }
  return meta.reason || t("这篇自动维护的现状文档为只读；请编辑项目说明 README.md");
}

export async function copyReadonlyDraft(): Promise<void> {
  const body = readonlyDraft.value;
  if (body === null) return;
  try { await navigator.clipboard.writeText(body); toast(t("已复制未保存草稿")); }
  catch { toast(t("复制失败：浏览器不让写剪贴板"), "bad"); }
}

export function discardReadonlyDraft(): void {
  const path = sel.value;
  if (path) drafts.del(path);
  batch(() => {
    readonlyDraft.value = null;
    text.value = saved.value;
    saveError.value = "";
  });
  toast(t("已丢弃本地未保存草稿"));
}

/** 冲突的三条路：mine = 用我的覆盖（基线挪到磁盘现在的版本再存，之后又被改照样拦）；disk = 重载磁盘上的版本（丢弃我的修改，调用方先确认过）；copy = 复制我的版本 */
export async function settle(choice: "mine" | "disk" | "copy"): Promise<void> {
  const path = sel.value, c = conflict.value;
  if (!path || !c) return;
  if (choice === "copy") {
    try { await navigator.clipboard.writeText(text.value); toast(t("已复制你的版本")); }
    catch { toast(t("复制失败：浏览器不让写剪贴板"), "bad"); }
    return;
  }
  if (choice === "mine") {
    if (typeof c.mtime === "number") mtime.value = c.mtime;
    conflict.value = null;
    await saveNote({ force: c.kind === "gone" });
    return;
  }
  drafts.del(path);
  batch(() => { conflict.value = null; saveError.value = ""; text.value = saved.value; });
  if (c.kind !== "gone") { await openNote(path, { replace: true }); return; }
  batch(() => { sel.value = null; mtime.value = null; text.value = ""; saved.value = ""; lastSaved.value = null; backlinks.value = null; });
  if (route.value.tab === "notes" && !route.value.libraryTab) navigate({ path: null }, { replace: true });
  void loadList();
}

/* ---------- 新建 / 随手记 ---------- */
export async function createNote(name: string, dir?: string): Promise<boolean> {
  const r = await postResult<VaultNew>("/api/vault/new", dir ? { name, dir } : { name });
  toast(r.msg || (r.ok ? t("已创建") : t("没建成")), r.ok ? "info" : "bad");
  if (!r.ok || !r.path) return false;
  await loadList();
  if (await openNote(r.path)) setMode("edit");
  return true;
}
/** 随手记：写今天的 Ownward 流水（vault 的 ownward/<日期>.md），跟当前在看哪篇无关 */
export async function quickNote(body: string): Promise<boolean> {
  const r = await postResult<{ msg?: string }>("/api/vault/append-today", { text: body });
  toast(r.msg || (r.ok ? t("已记下") : t("没记上")), r.ok ? "info" : "bad");
  return r.ok;
}

/** 测试用：回到初始态 */
export function resetNotes() {
  ++openSeq;
  ++saveSeq;
  cancelTimers();
  drafts.clear();
  batch(() => {
    files.value = []; listError.value = ""; listLoaded.value = false; prefs.value = { recent: [], pinned: [] };
    sel.value = null; mtime.value = null; text.value = ""; saved.value = ""; saving.value = false; conflict.value = null; readonlyMeta.value = null; readonlyDraft.value = null; saveError.value = ""; lastSaved.value = null;
    backlinks.value = null; query.value = ""; search.value = null; opening.value = null; mobileView.value = "list"; pendingReveal.value = null;
  });
  byPath = new Map();
  resetLibraryTabOrderForTests();
}
export type { NoteHits };
