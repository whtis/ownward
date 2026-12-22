// Vault 笔记浏览、搜索、反链、图片资产与写入路由（挂载于 workbench.ts）。
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "fs";
import { dirname, join, normalize, relative, sep } from "path";
import { isStrictlyWithin, isWithin } from "../path-within.ts";
import { VAULT_ROOT } from "../paths.ts";
import { isManagedStatusFile } from "../project-status-doc.ts";
import { resolveSafeVaultPath } from "../vault-path-guard.ts";
import { DATA, expandHome, log } from "../util.ts";
import {
  VAULT_LIST_CAP, applyNotePref, applyNoteTabs, buildLinkIndex, compactVaultList, findBacklinks, intMtimeMs,
  notePrefsView, parseLibraryTabOrder, readNotePrefs, resolveVaultAsset, saveVaultNote, scanVault, searchVault, writeNotePrefs,
  type LinkIndex, type VaultIndex,
} from "../vault-notes.ts";
import { json, jsonMaybeGzip } from "../workbench.ts";

// vault 文件索引缓存：递归遍历 + 每文件 statSync 会阻塞事件循环，30s TTL 足够；
// 工作台自己写过 vault（保存/新建）立刻作废，不然刚存的笔记在「最近更新」里要等半分钟
let vaultCache: { at: number; index: VaultIndex } | null = null;
let linkCache: { at: number; index: LinkIndex } | null = null;
let vaultCapLogged = false;
function vaultIndex(): VaultIndex {
  if (vaultCache && Date.now() - vaultCache.at < 30_000) return vaultCache.index;
  const index = scanVault(VAULT_ROOT);
  if (index.files.length > VAULT_LIST_CAP && !vaultCapLogged) {
    vaultCapLogged = true;
    log(`[notes] vault 共 ${index.files.length} 篇，笔记列表只回最近修改的 ${VAULT_LIST_CAP} 篇（其余可全文搜索）`);
  }
  vaultCache = { at: Date.now(), index };
  return index;
}
function vaultLinks(): LinkIndex {
  if (linkCache && Date.now() - linkCache.at < 30_000) return linkCache.index;
  linkCache = { at: Date.now(), index: buildLinkIndex(vaultIndex().files) };
  return linkCache.index;
}
function invalidateVault() { vaultCache = null; linkCache = null; }
const NOTE_PREFS_FILE = join(DATA, "notes-prefs.json");
/** 客户端传来的 vault 内 md 绝对路径 → 规范化的物理安全路径；越界、软链或不是 md 回 null */
function vaultNotePath(raw: unknown, rejectSymlink = false): string | null {
  const safe = resolveSafeVaultPath(VAULT_ROOT, expandHome(String(raw || "")), { rejectSymlink, mustBeMarkdown: true });
  return safe.ok ? safe.physical : null;
}
const vaultRelOf = (full: string) => {
  let root = VAULT_ROOT;
  try { root = (realpathSync.native ?? realpathSync)(VAULT_ROOT); } catch { /* 沿用原根 */ }
  return relative(root, full).split(sep).join("/").replace(/\.md$/i, "");
};

export async function routeVault(req: Request, url: URL): Promise<Response | null> {
  const p = url.pathname;
  if (!p.startsWith("/api/vault/")) return null;

  if (p === "/api/vault/list") return jsonMaybeGzip(req, compactVaultList(VAULT_ROOT, vaultIndex().files.slice(0, VAULT_LIST_CAP)));
  if (p === "/api/vault/file") {
    const raw = url.searchParams.get("path") || "";
    const safe = resolveSafeVaultPath(VAULT_ROOT, expandHome(raw), { rejectSymlink: false, mustBeMarkdown: true });
    if (!safe.ok) return json({ ok: false, msg: "越界" }, 403);
    const full = safe.physical;
    if (!existsSync(full)) return json({ ok: false, msg: "不存在" }, 404);
    const readonly = isManagedStatusFile(full);
    return json({
      ok: true,
      text: readFileSync(full, "utf8"),
      mtime: intMtimeMs(statSync(full).mtimeMs),
      ...(readonly ? {
        readonly: true,
        readonlyCode: "MANAGED_PROJECT_STATUS",
        readonlyReason: "status.md 由系统基于主干提交与收割记录自动维护，请只读查看；长期定位、架构与已知陷阱请编辑 README.md",
        readmePath: join(dirname(full), "README.md"),
      } : {}),
    });
  }
  if (p === "/api/vault/search") {
    const q = (url.searchParams.get("q") || "").trim().slice(0, 200);
    const limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit")) || 40));
    return json({ ok: true, q, ...searchVault(vaultIndex().files, q, limit) });
  }
  if (p === "/api/vault/backlinks") {
    const full = vaultNotePath(url.searchParams.get("path"));
    if (!full) return json({ ok: false, msg: "只允许 vault 内的 md" }, 400);
    const files = vaultIndex().files, links = vaultLinks();
    const rel = vaultRelOf(full), slash = rel.lastIndexOf("/");
    const target = files.find((f) => f.path === full) || { path: full, name: rel.slice(slash + 1), dir: slash < 0 ? "" : rel.slice(0, slash) };
    return json({ ok: true, hits: findBacklinks(links, files, target), skipped: links.skipped });
  }
  if (p === "/api/vault/asset") {
    const hit = resolveVaultAsset(VAULT_ROOT, vaultIndex().assets, url.searchParams.get("ref") || "", url.searchParams.get("from") || undefined);
    if (!hit) return new Response("not found", { status: 404 });
    return new Response(Bun.file(hit.path), {
      headers: { "Content-Type": hit.type, "Cache-Control": "private, max-age=300", "X-Content-Type-Options": "nosniff" },
    });
  }
  if (p === "/api/vault/prefs" && req.method === "GET") return json(notePrefsView(VAULT_ROOT, readNotePrefs(NOTE_PREFS_FILE)));
  if (p === "/api/vault/prefs" && req.method === "POST") {
    const body = await req.json().catch(() => ({})) as { op?: string; path?: string; tabs?: unknown };
    if (body.op === "tabs") {
      const tabs = parseLibraryTabOrder(body.tabs);
      if (!tabs) return json({ ok: false, msg: "页签顺序格式不正确" }, 400);
      const prefs = applyNoteTabs(readNotePrefs(NOTE_PREFS_FILE), tabs);
      writeNotePrefs(NOTE_PREFS_FILE, prefs);
      return json(notePrefsView(VAULT_ROOT, prefs));
    }
    const op = body.op === "open" || body.op === "pin" || body.op === "unpin" ? body.op : null;
    const full = vaultNotePath(body.path);
    if (!op || !full) return json({ ok: false, msg: "op 或路径非法" }, 400);
    const prefs = applyNotePref(readNotePrefs(NOTE_PREFS_FILE), op, vaultRelOf(full));
    writeNotePrefs(NOTE_PREFS_FILE, prefs);
    return json(notePrefsView(VAULT_ROOT, prefs));
  }
  if (req.method === "POST" && p === "/api/vault/save") {
    const body = await req.json() as { path: string; content?: string; baseMtime?: number };
    const safe = resolveSafeVaultPath(VAULT_ROOT, expandHome(String(body.path || "")), { rejectSymlink: true, mustBeMarkdown: true });
    if (!safe.ok) {
      // 软链指向托管 status.md 时优先报只读，其余越界/软链报 403 或 400
      const rawExpanded = expandHome(String(body.path || ""));
      if (isWithin(VAULT_ROOT, normalize(rawExpanded)) && isManagedStatusFile(rawExpanded)) {
        return json({ ok: false, code: "VAULT_READONLY", readonlyCode: "MANAGED_PROJECT_STATUS", msg: "status.md 由系统自动维护，禁止经笔记接口覆写；长期定位与已知陷阱请编辑 README.md" }, 403);
      }
      return json({ ok: false, code: safe.code === "forbidden" ? "VAULT_FORBIDDEN" : undefined, msg: safe.msg }, safe.code === "forbidden" ? 403 : 400);
    }
    const content = typeof body.content === "string" ? body.content : null;
    if (content === null) return json({ ok: false, msg: "内容为空" }, 400);
    const baseMtime = typeof body.baseMtime === "number" ? body.baseMtime : undefined;
    const res = saveVaultNote(safe.physical, content, baseMtime, VAULT_ROOT);
    if ("code" in res) {
      if (res.code === "VAULT_READONLY") {
        return json({
          ...res,
          readonlyCode: "MANAGED_PROJECT_STATUS",
          msg: "status.md 由系统自动维护，禁止经笔记接口覆写；长期定位与已知陷阱请编辑 README.md",
        }, 403);
      }
      if (res.code === "VAULT_FORBIDDEN") {
        return json(res, 403);
      }
      return json(res.code === "VAULT_GONE"
        ? { ...res, msg: "这篇笔记已被删除或移走" }
        : { ...res, msg: "这篇笔记在别处被改过，没有覆盖" }, 409);
    }
    invalidateVault();
    return json({ ok: true, msg: "已保存", mtime: res.mtime });
  }
  if (req.method === "POST" && p === "/api/vault/new") {
    const body = await req.json() as { name: string; dir?: string };
    const name = (body.name || "").replace(/[/\\:*?"<>|]/g, "").trim();
    if (!name) return json({ ok: false, msg: "文件名为空" }, 400);
    const targetSafe = resolveSafeVaultPath(VAULT_ROOT, join(VAULT_ROOT, body.dir || "notes", `${name}.md`), { rejectSymlink: true, mustBeMarkdown: true });
    if (!targetSafe.ok) return json({ ok: false, msg: targetSafe.msg }, targetSafe.code === "forbidden" ? 403 : 400);
    const full = targetSafe.physical;
    if (isManagedStatusFile(full)) {
      return json({ ok: false, code: "VAULT_READONLY", msg: "status.md 由系统自动维护，禁止经新建笔记覆写" }, 403);
    }
    mkdirSync(dirname(full), { recursive: true });
    // P0-06 ②：使用排他 wx 创建，消除并发覆盖窗口
    try {
      writeFileSync(full, `# ${name}\n\n`, { flag: "wx" });
    } catch (e: any) {
      if (e?.code !== "EEXIST") return json({ ok: false, msg: `创建失败：${String(e).slice(0, 80)}` }, 500);
    }
    invalidateVault();
    return json({ ok: true, msg: "已创建", path: full });
  }
  if (req.method === "POST" && p === "/api/vault/append-today") {
    const body = await req.json() as { text: string };
    if (!body.text?.trim()) return json({ ok: false, msg: "内容为空" }, 400);
    const { appendDaily } = await import("../obsidian.ts");
    try {
      appendDaily("手记", [{ source: "system", summary: body.text.trim() }]);
    } catch (e: any) {
      return json({ ok: false, msg: String(e?.message || e).slice(0, 120) }, 403);
    }
    return json({ ok: true, msg: "已记进今日流水" });
  }
  return null;
}
