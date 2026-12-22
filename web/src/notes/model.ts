// 笔记的纯函数：旧 web/notes.js「纯函数」段逐条移植成 TS（不碰 DOM、不读全局状态）。
// 预期表与旧 web 共用 test/web-notes-cases.ts（规则 12）：阅读视图的待办序号 / 标题序号必须与 ntToggleTask / ntOutline 一一对应，
// 两端各一份实现、同一张表，口径漂了两边一起红。
import { esc, mdHtml } from "./md.ts";
import { safeUrl } from "../conversation/md.ts";

export type VaultFile = { path: string; name: string; dir: string; mtime: number };
export type NoteRef = { path: string; dir: string };

const NT_FENCE = /^```/;
export const NT_TASK = /^(\s*(?:[-*+]|\d+[.)])\s+)\[( |x|X)\](?=\s|$)/;
const NT_LIST = /^(\s*)([-*+]|\d+[.)])(\s+)(\[[ xX]\]\s+)?/;
const NT_IMG_EXT = /\.(png|jpe?g|gif|webp|avif|bmp)$/i;

export const ntRelOf = (f: { name: string; dir: string }) => (f.dir ? `${f.dir}/${f.name}` : f.name);

/** 按 \r\n / \n / 单独 \r 切行，换行符另存：改完一行再拼回去，原来的换行一个不变 */
export function ntLines(text: string) {
  const parts = String(text ?? "").split(/(\r\n|\r|\n)/);
  const lines: string[] = [], seps: string[] = [];
  for (let i = 0; i < parts.length; i++) (i % 2 ? seps : lines).push(parts[i]);
  return { lines, seps, join: () => lines.map((l, i) => l + (seps[i] ?? "")).join("") };
}

/** 开头的 YAML frontmatter（只认第一行就是 ---）。props=null 表示没有 */
export function ntFrontmatter(text: string): { props: [string, string][] | null; bodyStart: number } {
  const { lines } = ntLines(text);
  if (lines[0]?.trim() !== "---") return { props: null, bodyStart: 0 };
  const end = lines.findIndex((l, i) => i > 0 && /^(---|\.\.\.)\s*$/.test(l));
  if (end < 0) return { props: null, bodyStart: 0 };
  const props: [string, string][] = [];
  for (const l of lines.slice(1, end)) {
    const kv = l.match(/^([^\s:#-][^:]*):\s*(.*?)\s*$/);
    if (kv) props.push([kv[1].trim(), kv[2].replace(/^(["'])(.*)\1$/, "$2")]);
    else if (/^\s*-\s+/.test(l) && props.length) {
      const last = props[props.length - 1];
      last[1] = (last[1] ? `${last[1]}, ` : "") + l.replace(/^\s*-\s+/, "").trim();
    }
  }
  return { props, bodyStart: end + 1 };
}

function ntScan(text: string, start: number, fn: (l: string, i: number) => void) {
  const doc = ntLines(text);
  let fence = false;
  for (let i = start; i < doc.lines.length; i++) {
    if (NT_FENCE.test(doc.lines[i])) { fence = !fence; continue; }
    if (!fence) fn(doc.lines[i], i);
  }
  return doc;
}

export type Heading = { level: number; text: string; line: number };
/** 大纲：正文里的 # 标题（围栏里的不算）。顺序与阅读视图的 data-h 一一对应，line 是全文行号 */
export function ntOutline(text: string): Heading[] {
  const out: Heading[] = [];
  ntScan(text, ntFrontmatter(text).bodyStart, (l, i) => {
    const m = l.match(/^(#{1,6})\s+(.*)$/);
    if (m) out.push({ level: m[1].length, text: m[2].replace(/\s+#+\s*$/, "").trim(), line: i });
  });
  return out;
}

/** 翻转第 n 条待办。计数口径与 ntRender 的 data-task 相同：frontmatter 之后、围栏之外、行首是列表标记 */
export function ntToggleTask(text: string, n: number): string {
  let k = 0, hit = -1;
  const doc = ntScan(text, ntFrontmatter(text).bodyStart, (l, i) => {
    if (hit < 0 && NT_TASK.test(l) && k++ === n) hit = i;
  });
  if (hit < 0) return text;
  doc.lines[hit] = doc.lines[hit].replace(NT_TASK, (_, pre: string, c: string) => `${pre}[${c === " " ? "x" : " "}]`);
  return doc.join();
}

export function ntLinkParts(inner: string) {
  const bar = inner.indexOf("|");
  const left = bar < 0 ? inner : inner.slice(0, bar);
  const hash = left.indexOf("#");
  return {
    target: (hash < 0 ? left : left.slice(0, hash)).trim().replace(/\.md$/i, ""),
    heading: hash < 0 ? "" : left.slice(hash + 1).trim(),
    alias: bar < 0 ? "" : inner.slice(bar + 1).trim(),
  };
}

/** 双链解析（Obsidian 口径）：写文件名按文件名找、写路径按路径后缀找，不分大小写；重名先挑同目录的，再挑路径最短的 */
export function ntResolveLink(files: VaultFile[], target: string, fromDir: string): string | null {
  const t = String(target || "").toLowerCase();
  if (!t) return null;
  const hits = files.filter((f) => { const r = ntRelOf(f).toLowerCase(); return r === t || r.endsWith(`/${t}`); });
  if (!hits.length) return null;
  const near = hits.find((f) => f.dir === fromDir);
  return (near || hits.reduce((a, b) => (ntRelOf(b).length < ntRelOf(a).length ? b : a))).path;
}

/** 相对链接拼到所在目录上 → vault 相对路径（去 .md）；越出 vault 回 null */
export function ntJoinRel(dir: string, href: string): string | null {
  let h = href;
  try { h = decodeURIComponent(href); } catch { /* 保留原样 */ }
  const out: string[] = [];
  for (const seg of [...(h.startsWith("/") ? [] : String(dir || "").split("/")), ...h.split("/")]) {
    if (!seg || seg === ".") continue;
    if (seg === "..") { if (!out.length) return null; out.pop(); } else out.push(seg);
  }
  return out.join("/").replace(/\.md$/i, "");
}

/** 图片：只放行两种 URL——daemon 自己的 /api/vault/asset（服务端按 vault 索引解析、realpath 防越界）和外链 http(s)；
 *  data: / file: / javascript: 一律不渲染成 <img>，退回成文字。加载失败由页面在捕获阶段的 error 监听处理（不写内联 onerror） */
function ntImgHtml(ref: string, size: string | undefined, from: NoteRef, alt: string) {
  const external = /^https?:\/\//i.test(ref);
  if (!external && /^[a-z][a-z0-9+.-]*:/i.test(ref)) return esc(alt || ref);
  const src = external ? safeUrl(ref) : `/api/vault/asset?ref=${encodeURIComponent(ref)}&from=${encodeURIComponent(from.path)}`;
  if (!src) return esc(alt || ref);
  const w = /^\d+/.exec(size || "")?.[0];
  return `<button type="button" class="nt-img" data-image-viewer="${esc(src)}" aria-label="查看图片"><img src="${esc(src)}" alt="${esc(alt || ref)}" loading="lazy"${
    w ? ` width="${w}"` : ""}${external ? ' referrerpolicy="no-referrer"' : ""}></button>`;
}

function ntLinkHtml(path: string | null, label: string, heading: string, missingTarget: string) {
  if (!path) return `<a href="#" class="nt-link" data-missing="true" data-target="${esc(missingTarget)}" title="还没有这篇笔记，点一下新建">${esc(label)}</a>`;
  return `<a href="#" class="nt-link" data-note="${esc(path)}"${heading ? ` data-heading="${esc(heading)}"` : ""}>${esc(label)}</a>`;
}

function ntInline(s: string, from: NoteRef, files: VaultFile[], tok: (html: string) => string) {
  return s
    .replace(/!\[\[([^[\]\n]+?)\]\]/g, (_m, inner: string) => {
      const [ref, size] = inner.split("|");
      if (NT_IMG_EXT.test(ref.trim())) return tok(ntImgHtml(ref.trim(), size, from, ""));
      const p = ntLinkParts(inner);
      return tok(ntLinkHtml(ntResolveLink(files, p.target, from.dir), p.alias || p.target, p.heading, p.target));
    })
    .replace(/!\[([^\]\n]*)\]\(<?([^)\s>]+)>?(?:\s+"[^"]*")?\)/g, (_m, alt: string, href: string) => tok(ntImgHtml(href, "", from, alt)))
    .replace(/\[\[([^[\]\n]+?)\]\]/g, (_m, inner: string) => {
      const p = ntLinkParts(inner);
      const label = p.alias || inner.split("|")[0].trim();
      if (!p.target) return tok(ntLinkHtml(from.path, label, p.heading, ""));
      return tok(ntLinkHtml(ntResolveLink(files, p.target, from.dir), label, p.heading, p.target));
    })
    .replace(/\[([^\]\n]+)\]\((?![a-z][a-z0-9+.-]*:)([^)\s]+?\.md)(?:#([^)\s]*))?\)/gi, (_m, label: string, href: string, hash: string | undefined) => {
      const rel = ntJoinRel(from.dir, href);
      const exact = rel === null ? null : files.find((f) => ntRelOf(f).toLowerCase() === rel.toLowerCase());
      const path = exact?.path || (rel === null ? null : ntResolveLink(files, rel.split("/").pop() || "", from.dir));
      let heading = hash || "";
      try { heading = decodeURIComponent(heading); } catch { /* 保留原样 */ }
      return tok(ntLinkHtml(path, label, heading, rel || href));
    });
}

/** 阅读视图 HTML：双链 / 图片 / 本地链接先换成私用区占位符再交给 mdHtml（它先 esc 全文），渲染完再换回；
 *  围栏代码块与行内代码里的 [[...]] 原样保留。标题带 data-h（大纲定位），待办变成可勾的复选框（data-task 与 ntToggleTask 同一计数） */
export function ntRender(text: string, from: NoteRef, files: VaultFile[]): string {
  const src = String(text ?? "").replace(/\r\n?/g, "\n");
  const { props, bodyStart } = ntFrontmatter(src);
  const tokens: string[] = [];
  const tok = (html: string) => `${tokens.push(html) - 1}`;
  let fence = false;
  const body = src.split("\n").slice(bodyStart).map((l) => {
    if (NT_FENCE.test(l)) { fence = !fence; return l; }
    if (fence) return l;
    return l.replace(/^#{5,6}(\s)/, "####$1")
      .split(/(`[^`\n]+`)/).map((seg, i) => (i % 2 ? seg : ntInline(seg, from, files, tok))).join("");
  }).join("\n");
  let h = 0, t = 0;
  const html = mdHtml(body)
    .replace(/<div class="md-h(\d)">/g, (_m, lv: string) => `<div class="md-h${lv}" data-h="${h++}">`)
    .replace(/<li>\[( |x|X)\](?=\s|<\/li>)/g, (_m, c: string) => `<li class="nt-task"><input type="checkbox" data-task="${t++}"${c === " " ? "" : " checked"} aria-label="待办">`)
    .replace(/(\d+)/g, (_m, n: string) => tokens[+n] ?? "");
  const fm = props?.length
    ? `<details class="nt-props"><summary>属性 · ${props.length}</summary><dl>${props.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v) || "—"}</dd>`).join("")}</dl></details>`
    : "";
  return fm + html;
}

export type TextEdit = { from: number; to: number; text: string; caret?: number } | { noop: true };
/** 回车续写列表：「- 」「1. 」「- [ ] 」接着往下写；空的列表项再回车就结束列表 */
export function ntListEnter(value: string, caret: number): TextEdit | null {
  const lineStart = value.lastIndexOf("\n", caret - 1) + 1;
  const before = value.slice(lineStart, caret);
  const m = before.match(NT_LIST);
  if (!m) return null;
  const lineEnd = value.indexOf("\n", caret) < 0 ? value.length : value.indexOf("\n", caret);
  if (before.length === m[0].length && !value.slice(caret, lineEnd).trim()) return { from: lineStart, to: caret, text: "" };
  const num = /^\d+/.exec(m[2]);
  const marker = num ? `${+num[0] + 1}${m[2].slice(num[0].length)}` : m[2];
  return { from: caret, to: caret, text: `\n${m[1]}${marker}${m[3]}${m[4] ? "[ ] " : ""}` };
}

/** 列表行上按 Tab / Shift+Tab 缩进两格；不是列表行回 null（Tab 照常移焦点） */
export function ntListIndent(value: string, caret: number, outdent: boolean): TextEdit | null {
  const lineStart = value.lastIndexOf("\n", caret - 1) + 1;
  const lineEnd = value.indexOf("\n", caret) < 0 ? value.length : value.indexOf("\n", caret);
  const line = value.slice(lineStart, lineEnd);
  if (!NT_LIST.test(line)) return null;
  if (!outdent) return { from: lineStart, to: lineStart, text: "  ", caret: caret + 2 };
  const n = /^( {1,2}|\t)/.exec(line)?.[0].length || 0;
  return n ? { from: lineStart, to: lineStart + n, text: "", caret: Math.max(lineStart, caret - n) } : { noop: true };
}

/** 高亮搜索词：先按词切开再各自 esc，<mark> 不会切进实体里 */
export function ntMark(text: string, terms: string[]): string {
  const words = terms.filter(Boolean).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  if (!words.length) return esc(text);
  return String(text).split(new RegExp(`(${words.join("|")})`, "gi"))
    .map((part, i) => (i % 2 ? `<mark>${esc(part)}</mark>` : esc(part))).join("");
}

type StoreLike = { getItem(k: string): string | null; setItem(k: string, v: string): void };
/** localStorage 里的小仓库：按 key 存对象，超过 cap 淘汰最久没碰的；存储损坏按空处理，写不进去 set 回 false（调用方如实提示） */
export function ntStore<T extends object>(storage: StoreLike | null, name: string, cap: number) {
  let items: Record<string, T & { at: number }> = {};
  try {
    const raw = JSON.parse(storage?.getItem(name) || "null");
    if (raw?.v === 1 && raw.items && typeof raw.items === "object") items = raw.items;
  } catch { items = {}; }
  const persist = () => { try { if (!storage) return false; storage.setItem(name, JSON.stringify({ v: 1, items })); return true; } catch { return false; } };
  return {
    get: (key: string): (T & { at: number }) | null => items[key] || null,
    set(key: string, value: T): boolean {
      items[key] = { ...value, at: Date.now() };
      const keys = Object.keys(items);
      if (keys.length > cap) keys.sort((a, b) => items[a].at - items[b].at).slice(0, keys.length - cap).forEach((k) => delete items[k]);
      return persist();
    },
    del(key: string) { if (key in items) { delete items[key]; persist(); } },
    clear() { items = {}; persist(); },
  };
}

/* ---- 新前端自己加的几个小纯函数（地址 ↔ 路径、树、搜索） ---- */

import { absFromRel, noteRelPath, noteRoute, relFromAbs } from "./path.ts";
export { absFromRel, noteRelPath, noteRoute, relFromAbs };
/** 路径 → 文件信息：列表里有就用列表的；没有（还没刷到、超过 2000 篇）按路径推 */
export function fileOf(byPath: Map<string, VaultFile>, root: string, path: string): VaultFile {
  const f = byPath.get(path);
  if (f) return f;
  const fromRoot = root ? relFromAbs(root, path) : "";
  const rel = fromRoot || path.replace(/\\/g, "/").split("/").pop() || path;
  const slash = rel.lastIndexOf("/");
  return { path, name: rel.slice(slash + 1).replace(/\.md$/, ""), dir: slash < 0 ? "" : rel.slice(0, slash), mtime: 0 };
}
/** GET /api/vault/list 的紧凑形状（W8-B2，服务端 compactVaultList）：files = [dirs 下标, 名字（不含 .md）, mtime 秒] */
export type VaultListCompact = { root: string; dirs: string[]; files: [number, string, number][] };
/** 紧凑形状 → VaultFile[]：path 按服务端 root 的原生分隔符拼回绝对路径（与服务端 scanVault 的 join 一致），
 *  打开 / 反链 / 收藏照旧拿它当参数 */
export function expandVaultList(r: VaultListCompact | null | undefined): VaultFile[] {
  if (!r || !Array.isArray(r.files) || !Array.isArray(r.dirs)) return [];
  const rawRoot = String(r.root || "");
  const useBackslash = rawRoot.includes("\\") && !rawRoot.includes("/");
  const base = rawRoot === "/" ? "" : rawRoot.replace(/[\\/]+$/, "");
  const sep = useBackslash ? "\\" : "/";
  return r.files.map(([d, name, sec]) => {
    const dir = r.dirs[d] ?? "";
    const nativeDir = useBackslash ? dir.replace(/\//g, "\\") : dir;
    return { path: `${base}${sep}${nativeDir ? `${nativeDir}${sep}` : ""}${name}.md`, name, dir, mtime: sec * 1000 };
  });
}
/** 行尾的位置提示：只留目录最后两级 */
export const whereOf = (f: VaultFile) => f.dir.split("/").slice(-2).join("/");

export type TreeNode = { dirs: Record<string, TreeNode>; files: VaultFile[] };
export function buildTree(files: VaultFile[]): TreeNode {
  const root: TreeNode = { dirs: {}, files: [] };
  for (const f of files) {
    let node = root;
    for (const p of (f.dir ? f.dir.split("/") : [])) node = node.dirs[p] ??= { dirs: {}, files: [] };
    node.files.push(f);
  }
  return root;
}
/** 名字过滤：空白分词，全部命中路径才算 */
export function nameMatches(files: VaultFile[], q: string): VaultFile[] {
  const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
  return files.filter((f) => { const r = ntRelOf(f).toLowerCase(); return terms.every((t) => r.includes(t)); });
}
