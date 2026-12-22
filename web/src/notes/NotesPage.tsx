// 笔记 tab（左轨「笔记」）：左边目录（收藏 / 最近打开 / 最近更新 / 全部 + 名字过滤与全文搜索），
// 右边一篇笔记（居中白底纸页阅读 / 编辑，自动保存，冲突横幅，大纲，反向链接）。状态与动作在 store.ts，纯函数在 model.ts。
// 深链：?tab=notes&path=<vault 相对路径>（route.ts 的 path）。窄屏（<760px）目录与编辑器只显示一个。
import type { JSX, RefObject } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { modKey } from "../desktop-bridge.ts";
import { t } from "../i18n.ts";
import { SplitHandle } from "../layout/SplitHandle.tsx";
import { effectivePaneWidth } from "../state/panes.ts";
import { ListSkeleton } from "../skeleton.tsx";
import { route } from "../router.ts";
import { daemonState } from "../state.ts";
import { formatTime } from "../time.ts";
import { relAge } from "../work/list-model.ts";
import { toast } from "../state/toast.ts";
import { buildTree, nameMatches, ntListEnter, ntListIndent, ntMark, ntOutline, ntRelOf, ntRender, ntToggleTask, whereOf, type TextEdit, type TreeNode, type VaultFile } from "./model.ts";
import {
  backlinks, conflict, copyReadonlyDraft, createNote, dirty, discardReadonlyDraft, files, keepDraft, lastSaved, listError, listLoaded, loadList, loadPrefs, mobileView, mode, noteFile, openFromRoute, openNote,
  opening, pendingReveal, positions, prefs, query, quickNote, readonlyDraft, readonlyMeta, readonlyReasonText, saveError, saveNote, saving, search, sel, setMode, setQuery, setText, settle, text, togglePin,
} from "./store.ts";

/* ---------- 统一 1.5px 线性 SVG 图标（DESIGN §4，零 Unicode 符号代图标） ---------- */
const Ic = ({ d, size = 15, fill, cls = "nt-ic" }: { d: JSX.Element; size?: number; fill?: boolean; cls?: string }) => (
  <svg class={cls} data-fill={fill ? "true" : undefined} viewBox="0 0 20 20" width={size} height={size} aria-hidden="true">{d}</svg>
);
const IC_SEARCH = <><circle cx="8.8" cy="8.8" r="5.2" /><path d="m13 13 3.8 3.8" /></>;
const IC_REFRESH = <><path d="M15.6 10a5.6 5.6 0 1 1-1.5-3.8" /><path d="M15.6 4.4v3h-3" /></>;
const IC_STAR = <path d="M10 3.4l2.1 4.3 4.7.7-3.4 3.3.8 4.7L10 14.2l-4.2 2.2.8-4.7-3.4-3.3 4.7-.7z" />;
const IC_OUTLINE = <path d="M4 5.5h12M4 10h9M4 14.5h11" />;
const IC_CHEV = <path d="m7.5 5.5 5 4.5-5 4.5" />;
const IC_FOLDER = <path d="M3.2 6.2a1.4 1.4 0 0 1 1.4-1.4h3.2l1.6 1.6h6a1.4 1.4 0 0 1 1.4 1.4v6.6a1.4 1.4 0 0 1-1.4 1.4H4.6a1.4 1.4 0 0 1-1.4-1.4z" />;
const IC_FILE = <><path d="M5.5 3.2h6.2l3.3 3.3v10.3H5.5z" /><path d="M11.5 3.2v3.5H15" /></>;

/** 与工作台一致的相对时间格式（DESIGN §10：一天内相对，再往后 MM-DD HH:mm） */
function noteAge(v: string | number | undefined): string {
  if (!v) return "";
  return relAge(v, Date.now(), t) || formatTime(v, "short");
}

/* ---------- 文件夹 / 分组的展开态（localStorage，与旧 web 同一个键；分组 key 带 § 前缀，不会和目录名撞） ---------- */
const OPEN_KEY = "ownward-notes-open";
function readOpen(): Map<string, boolean> {
  try { const v = JSON.parse(localStorage.getItem(OPEN_KEY) || "[]"); return new Map(Array.isArray(v) ? v : []); } catch { return new Map(); }
}
const openState = readOpen();
function useOpen(key: string, dflt: boolean): [boolean, (v: boolean) => void] {
  const [open, set] = useState(openState.has(key) ? !!openState.get(key) : dflt);
  return [open, (v: boolean) => {
    if (v === open) return;
    set(v); openState.set(key, v);
    try { localStorage.setItem(OPEN_KEY, JSON.stringify([...openState])); } catch { /* 存不住就只管本次 */ }
  }];
}

function Section({ k, title, count, children }: { k: string; title: string; count?: number | string; children: JSX.Element | JSX.Element[] | (JSX.Element | null)[] | null }) {
  const [open, setOpen] = useOpen(`§${k}`, true);
  return (
    <details class="nt-sec" open={open} onToggle={(e) => setOpen((e.currentTarget as HTMLDetailsElement).open)}>
      <summary>
        <Ic d={IC_CHEV} size={12} cls="nt-chev" />
        <span class="nt-sec-lbl">{title}</span>
        {count !== undefined && <span class="nt-sec-cnt mono">{count}</span>}
      </summary>
      {open && <div class="nt-sec-body">{children}</div>}
    </details>
  );
}

function Row({ f, where, age, reveal, compact = false }: { f: VaultFile; where?: string; age?: string; reveal?: string; compact?: boolean }) {
  const on = sel.value === f.path;
  const hasMeta = !compact && (!!where || !!age);
  return (
    <button
      type="button"
      class="nt-row"
      data-on={on ? "true" : undefined}
      data-compact={compact ? "true" : undefined}
      aria-current={on ? "true" : undefined}
      title={ntRelOf(f)}
      onClick={() => void openNote(f.path, { reveal })}
    >
      {compact ? (
        <>
          <Ic d={IC_FILE} size={13} cls="nt-file-ic" />
          <span class="nt-name">{f.name}</span>
        </>
      ) : (
        <span class="nt-row-body">
          <span class="nt-row-l1">
            <span class="nt-name">{f.name}</span>
            {age && <span class="nt-age mono">{age}</span>}
          </span>
          {hasMeta && where && <span class="nt-where mono">{where}</span>}
        </span>
      )}
    </button>
  );
}

function Dir({ name, node, depth, base }: { name: string; node: TreeNode; depth: number; base: string }) {
  const full = base ? `${base}/${name}` : name;
  const [open, setOpen] = useOpen(full, depth < 1);
  return (
    <details class="nt-dir" open={open} onToggle={(e) => setOpen((e.currentTarget as HTMLDetailsElement).open)}>
      <summary>
        <Ic d={IC_CHEV} size={12} cls="nt-chev" />
        <Ic d={IC_FOLDER} size={14} cls="nt-dir-ic" />
        <span class="nt-dir-name">{name}</span>
      </summary>
      {open && <TreeBody node={node} depth={depth + 1} base={full} />}
    </details>
  );
}
function TreeBody({ node, depth, base }: { node: TreeNode; depth: number; base: string }) {
  const dirs = Object.keys(node.dirs).sort();
  return (
    <div class="nt-tree-lvl">
      {dirs.map((d) => <Dir key={d} name={d} node={node.dirs[d]} depth={depth} base={base} />)}
      {node.files.slice(0, 200).map((f) => <Row key={f.path} f={f} compact />)}
      {node.files.length > 200 && <div class="nt-more">{t("还有 {0} 篇没列出，用上面的搜索找", node.files.length - 200)}</div>}
    </div>
  );
}

function Snip({ path, html, reveal }: { path: string; html: string; reveal?: string }) {
  // html 是 ntMark 的产物：先切词再 esc，只多 <mark>
  return <button type="button" class="nt-snip" onClick={() => void openNote(path, { reveal })} dangerouslySetInnerHTML={{ __html: html }} />;
}

function SearchResults() {
  const q = query.value, terms = q.toLowerCase().split(/\s+/).filter(Boolean);
  const named = nameMatches(files.value, q);
  const seen = new Set(named.map((f) => f.path));
  const s = search.value;
  let full: JSX.Element | JSX.Element[];
  if (q.length < 2) full = <div class="nt-empty">{t("输入两个字以上搜正文")}</div>;
  else if (s?.q !== q) full = <div class="nt-empty">{t("正在搜正文…")}</div>;
  else if (!s.ok) full = <div class="nx-state" data-state="error">{t("全文搜索失败：{0}", s.msg || t("未知错误"))}</div>;
  else {
    const hits = s.hits.filter((h) => !seen.has(h.path));
    full = [
      ...(hits.length ? hits.map((h) => (
        <div class="nt-hit" key={h.path}>
          <Row f={h} where={whereOf(h)} reveal={terms[0] || ""} />
          {h.matches.map((m) => <Snip key={m.line} path={h.path} reveal={terms[0] || ""} html={ntMark(m.text, terms)} />)}
        </div>
      )) : [<div class="nt-empty" key="none">{named.length ? t("正文里也没有别的命中") : t("正文里也没有命中")}</div>]),
      ...(s.truncated ? [<div class="nt-more" key="tr">{t("共 {0} 篇命中，只列前 {1} 篇，换个更具体的词", s.total, s.hits.length)}</div>] : []),
      ...(s.skipped ? [<div class="nt-more" key="sk">{t("{0} 篇超过 4MB 没有搜", s.skipped)}</div>] : []),
    ];
  }
  return <>
    <Section k="q-name" title={t("名称")} count={named.length}>
      {named.length ? [...named.slice(0, 30).map((f) => <Row key={f.path} f={f} where={whereOf(f)} />),
        ...(named.length > 30 ? [<div class="nt-more" key="more">{t("还有 {0} 篇同名命中", named.length - 30)}</div>] : [])]
        : <div class="nt-empty">{t("没有名字匹配的笔记")}</div>}
    </Section>
    <Section k="q-text" title={t("正文")} count={s?.q === q && s.ok ? s.total : undefined}>{full}</Section>
  </>;
}

function Side() {
  const tree = useMemo(() => buildTree(files.value), [files.value]);
  if (query.value) return <SearchResults />;
  if (listError.value && !files.value.length) {
    return <div class="nx-state" data-state="error">{t("加载失败：{0}", listError.value)}<div><button type="button" class="nx-btn sm" onClick={() => void loadList()}>{t("重试")}</button></div></div>;
  }
  if (!listLoaded.value) return <ListSkeleton rows={14} label={t("正在载入笔记…")} />;
  const pinned = prefs.value.pinned.map(noteFile);
  const recent = prefs.value.recent.slice(0, 8);
  const updated = files.value.slice(0, 8);
  const all = files.value.length >= 2000 ? t("最近 2000 篇") : files.value.length;
  if (!files.value.length && !pinned.length && !recent.length) return <div class="nx-state nt-side-empty">{t("vault 还是空的，daemon 落日志或收割后会出现文件")}</div>;
  return <>
    {pinned.length > 0 && <Section k="pinned" title={t("收藏")} count={pinned.length}>{pinned.map((f) => <Row key={f.path} f={f} where={whereOf(f)} />)}</Section>}
    {recent.length > 0 && <Section k="recent" title={t("最近打开")}>{recent.map((r) => { const f = noteFile(r.path); return <Row key={r.path} f={f} age={noteAge(r.at)} where={whereOf(f)} />; })}</Section>}
    {updated.length > 0 && <Section k="updated" title={t("最近更新")}>{updated.map((f) => <Row key={f.path} f={f} age={noteAge(f.mtime)} where={whereOf(f)} />)}</Section>}
    <Section k="all" title={t("全部笔记")} count={all}>
      {files.value.length ? <TreeBody node={tree} depth={0} base="" /> : <div class="nt-empty">{t("vault 还是空的，daemon 落日志或收割后会出现文件")}</div>}
    </Section>
  </>;
}

/** 左栏顶上的两个小表单：新建一篇（落在 vault/notes/ 下）、随手记一条（进今天的 Ownward 流水，不进日报） */
function SideForm({ kind, onDone }: { kind: "new" | "quick"; onDone: () => void }) {
  const [v, setV] = useState(""), [busy, setBusy] = useState(false);
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => { ref.current?.focus(); }, []);
  const submit = async () => {
    const x = v.trim();
    if (!x || busy) return;
    setBusy(true);
    const ok = kind === "new" ? await createNote(x) : await quickNote(x);
    setBusy(false);
    if (ok) onDone();
  };
  return (
    <form class="nt-form" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
      <div class="nx-dim">{kind === "new" ? t("笔记名（落在 vault/notes/ 下）") : t("随手记一条，进今天的 Ownward 流水（不进日报）")}</div>
      <input ref={ref} class="nx-search" value={v} aria-label={kind === "new" ? t("笔记名") : t("随手记")} spellcheck={false}
        onInput={(e) => setV((e.target as HTMLInputElement).value)} onKeyDown={(e) => { if (e.key === "Escape") onDone(); }} />
      <div class="nt-form-acts">
        <button type="button" class="nx-btn sm ghost" onClick={onDone}>{t("取消")}</button>
        <button type="submit" class="nx-btn sm primary" disabled={busy || !v.trim()}>{t(kind === "new" ? "新建" : "记下")}</button>
      </div>
    </form>
  );
}

function StatusPill() {
  if (!sel.value) return null;
  const stamp = lastSaved.value;
  const savedAt = stamp ? formatTime(stamp.at, "time") : "";
  const savedLabel = stamp && savedAt
    ? t(stamp.auto ? "已自动保存 {0}" : "已保存 {0}", savedAt)
    : t("已保存");
  const [txt, st] = conflict.value ? [t("有冲突，没保存"), "warning"]
    : saving.value ? [t("保存中…"), "busy"]
    : saveError.value ? [t("保存失败"), "error"]
    : dirty() ? [t("未保存"), "dirty"]
    : [savedLabel, "ok"];
  const tip = saveError.value ? t("{0}（修改已留在本机草稿）", saveError.value)
    : conflict.value ? ""
    : t("停手 1 秒多会自动保存");
  return (
    <button
      type="button"
      class="nt-status"
      data-state={st}
      data-fresh={st === "ok" && stamp ? "true" : undefined}
      title={tip}
      onClick={() => { if (saveError.value) void saveNote(); }}
    >
      {txt}
    </button>
  );
}

/** 冲突横幅：自动保存已暂停，三条路由人选——「重载」丢掉本页修改，先在横幅里再确认一次（不用 confirm()） */
function ConflictBanner() {
  const c = conflict.value;
  const [askDiscard, setAskDiscard] = useState(false);
  useEffect(() => setAskDiscard(false), [c, sel.value]);
  if (!c) return null;
  const msg = c.kind === "gone" ? t("这篇笔记在磁盘上已经不在了（被删除或移走）。你的修改还留在本机。")
    : c.kind === "draft" ? t("本机留着一份上次没存上的修改，但这篇笔记之后在别处被改过。")
    : t("磁盘上被改过：这篇笔记在别处被改过（收割追加、Obsidian 或另一台设备），自动保存已暂停，没有覆盖。");
  return (
    <div class="nt-banner" role="alert" data-kind={c.kind}>
      <span class="nt-banner-msg">{msg}</span>
      {askDiscard ? (
        <span class="nt-banner-actions">
          <span>{t("丢弃你在这篇里的修改？")}</span>
          <button type="button" class="nx-btn sm danger" onClick={() => void settle("disk")}>{t("确认丢弃")}</button>
          <button type="button" class="nx-btn sm ghost" onClick={() => setAskDiscard(false)}>{t("取消")}</button>
        </span>
      ) : (
        <span class="nt-banner-actions">
          <button type="button" class="nx-btn sm primary" onClick={() => void settle("mine")}>{c.kind === "gone" ? t("按我的重新创建") : t("用我的覆盖")}</button>
          <button type="button" class="nx-btn sm ghost" onClick={() => void settle("copy")}>{t("复制我的版本")}</button>
          <button type="button" class="nx-btn sm ghost" onClick={() => setAskDiscard(true)}>{c.kind === "gone" ? t("丢弃我的修改") : t("重载磁盘上的版本")}</button>
        </span>
      )}
    </div>
  );
}

function Backlinks() {
  const b = backlinks.value;
  if (!b || b.path !== sel.value) return null;
  const name = noteFile(sel.value!).name;
  return (
    <section class="nt-backlinks" aria-label={t("链接到这里")}>
      <div class="nt-bl-head">
        <span class="nt-bl-bar" aria-hidden="true" />
        <span>{t("链接到这里")}</span>
        {b.ok && <span class="nt-sec-cnt mono">{b.hits.length}</span>}
      </div>
      {!b.ok ? <div class="nx-state" data-state="error">{t("反向链接加载失败：{0}", b.msg || t("未知错误"))}</div>
        : b.hits.length ? (
          <div class="nt-bl-list">
            {b.hits.map((h) => (
              <div class="nt-hit" key={h.path}>
                <Row f={h} where={whereOf(h)} />
                {h.matches.map((m) => <Snip key={m.line} path={h.path} html={ntMark(m.text, [name])} />)}
              </div>
            ))}
          </div>
        ) : <div class="nt-empty">{t("还没有笔记用 [[{0}]] 链到这篇", name)}</div>}
      {b.ok && b.skipped > 0 && <div class="nt-more">{t("{0} 篇超过 4MB 没有扫", b.skipped)}</div>}
    </section>
  );
}

const flash = (el: Element | null | undefined) => {
  if (!el) return;
  el.classList.add("nt-flash");
  setTimeout(() => el.classList.remove("nt-flash"), 1600);
};

function Editor() {
  const path = sel.value!, f = noteFile(path), body = text.value;
  const viewRef = useRef<HTMLDivElement>(null), taRef = useRef<HTMLTextAreaElement>(null);
  const [outline, setOutline] = useState(false);
  const [missing, setMissing] = useState<string | null>(null);
  const [img, setImg] = useState<string | null>(null);
  const [askDropDraft, setAskDropDraft] = useState(false);
  const ro = readonlyMeta.value;
  const roDraft = readonlyDraft.value;
  useEffect(() => { setAskDropDraft(false); }, [path, roDraft]);
  const reading = ro ? true : mode.value === "view";
  const html = useMemo(() => (reading ? ntRender(body, f, files.value) : ""), [reading, body, path, files.value]);
  const heads = useMemo(() => (outline ? ntOutline(body) : []), [outline, body]);
  const pinned = prefs.value.pinned.includes(path);
  const canSave = !ro && dirty() && !conflict.value && !saving.value;
  const rel = ntRelOf(f);
  const slash = rel.lastIndexOf("/");
  const relDir = slash >= 0 ? rel.slice(0, slash + 1) : "";
  const relName = `${slash >= 0 ? rel.slice(slash + 1) : rel}.md`;

  // 位置记忆：打开 / 换模式时回到上次的滚动位置；滚动时 400ms 防抖记下
  useEffect(() => {
    const pos = positions.get(path);
    requestAnimationFrame(() => {
      if (sel.value !== path) return;
      if (reading && viewRef.current) viewRef.current.scrollTop = pos?.view || 0;
      if (!reading && taRef.current) {
        if (Number.isInteger(pos?.caret)) taRef.current.setSelectionRange(pos!.caret!, pos!.caret!);
        taRef.current.scrollTop = pos?.edit || 0;
      }
    });
  }, [path, reading]);
  const posTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const savePos = () => {
    const pos = { ...(positions.get(path) || {}) } as { view?: number; edit?: number; caret?: number };
    if (reading && viewRef.current) pos.view = Math.round(viewRef.current.scrollTop);
    if (!reading && taRef.current) { pos.edit = Math.round(taRef.current.scrollTop); pos.caret = taRef.current.selectionStart; }
    const { at: _at, ...clean } = pos as typeof pos & { at?: number };
    positions.set(path, clean);
  };
  const onScroll = () => { clearTimeout(posTimer.current); posTimer.current = setTimeout(savePos, 400); };
  useEffect(() => () => { clearTimeout(posTimer.current); savePos(); }, [path, reading]);

  const goHeading = (i: number) => {
    const h = ntOutline(text.value)[i];
    if (!h) return;
    if (mode.value === "view") { const el = viewRef.current?.querySelector(`[data-h="${i}"]`); el?.scrollIntoView({ block: "start" }); flash(el); return; }
    const ta = taRef.current;
    if (!ta) return;
    const lines = text.value.split(/(\r\n|\r|\n)/);
    let off = 0;
    for (let k = 0; k < h.line * 2 && k < lines.length; k++) off += lines[k].length;
    ta.focus({ preventScroll: true }); ta.setSelectionRange(off, off);
    ta.scrollTop = Math.max(0, (h.line / Math.max(1, text.value.split("\n").length)) * ta.scrollHeight - ta.clientHeight / 3);
  };
  const reveal = (term: string) => {
    const q = term.toLowerCase();
    if (!q) return;
    if (mode.value === "view") {
      const el = [...(viewRef.current?.querySelectorAll(".nt-doc :is(.md-p, .md-h1, .md-h2, .md-h3, .md-h4, li, td, th, blockquote, pre, dd)") || [])].find((x) => (x.textContent || "").toLowerCase().includes(q));
      el?.scrollIntoView({ block: "center" }); flash(el);
    } else {
      const i = text.value.toLowerCase().indexOf(q), ta = taRef.current;
      if (i < 0 || !ta) return;
      ta.focus({ preventScroll: true }); ta.setSelectionRange(i, i + q.length);
    }
  };
  useEffect(() => {
    const p = pendingReveal.value;
    if (!p || p.path !== path) return;
    pendingReveal.value = null;
    requestAnimationFrame(() => {
      if (p.heading) { const i = ntOutline(text.value).findIndex((h) => h.text.toLowerCase() === p.heading!.trim().toLowerCase()); if (i >= 0) goHeading(i); }
      else if (p.reveal) reveal(p.reveal);
    });
  }, [pendingReveal.value, path]);

  useEffect(() => {
    const box = viewRef.current;
    if (!box) return;
    const onErr = (e: Event) => {
      const im = e.target as HTMLImageElement;
      if (im?.tagName !== "IMG") return;
      const btn = im.closest(".nt-img") as HTMLButtonElement | null;
      if (!btn) return;
      const src = im.getAttribute("src") || "";
      let host = "";
      try { host = src.startsWith("/") ? "" : new URL(src).host; } catch { /* 留空 */ }
      btn.classList.add("is-error"); btn.removeAttribute("data-image-viewer"); btn.disabled = true; btn.title = src;
      btn.textContent = host ? t("外链图片加载失败（{0}）", host) : t("图片没找到：{0}", im.alt);
    };
    box.addEventListener("error", onErr, true);
    return () => box.removeEventListener("error", onErr, true);
  }, [reading]);

  const onViewClick = (e: MouseEvent) => {
    const el = e.target as HTMLElement;
    const a = el.closest?.("a.nt-link") as HTMLAnchorElement | null;
    if (a) {
      e.preventDefault();
      if (a.dataset.missing) { if (a.dataset.target) setMissing(a.dataset.target); return; }
      const to = a.dataset.note || "", heading = a.dataset.heading || "";
      if (to === path) { if (heading) pendingReveal.value = { path, heading }; return; }
      void openNote(to, { heading });
      return;
    }
    const im = el.closest?.(".nt-img[data-image-viewer]") as HTMLElement | null;
    if (im) setImg(im.dataset.imageViewer || null);
  };
  const onViewChange = (e: Event) => {
    const box = (e.target as HTMLElement).closest?.("input[data-task]") as HTMLInputElement | null;
    if (!box) return;
    if (readonlyMeta.value) { box.checked = !box.checked; toast(t("这篇自动现状文档为只读，请编辑项目说明 README.md"), "bad"); return; }
    const next = ntToggleTask(text.value, Number(box.dataset.task));
    if (next === text.value) { toast(t("没对上这条待办，切到编辑模式改吧"), "bad"); box.checked = !box.checked; return; }
    setText(next);
  };
  const applyEdit = (ta: HTMLTextAreaElement, edit: Exclude<TextEdit, { noop: true }>) => {
    ta.setSelectionRange(edit.from, edit.to);
    let done = false;
    try { done = edit.text ? document.execCommand("insertText", false, edit.text) : edit.from === edit.to || document.execCommand("delete"); } catch { done = false; }
    if (!done) ta.setRangeText(edit.text, edit.from, edit.to, "end");
    if (edit.caret !== undefined) ta.setSelectionRange(edit.caret, edit.caret);
    setText(ta.value);
  };
  const onKey = (e: KeyboardEvent) => {
    const ta = e.currentTarget as HTMLTextAreaElement;
    if (e.isComposing || e.keyCode === 229 || e.metaKey || e.ctrlKey || e.altKey || ta.selectionStart !== ta.selectionEnd) return;
    const edit = e.key === "Enter" && !e.shiftKey ? ntListEnter(ta.value, ta.selectionStart) : e.key === "Tab" ? ntListIndent(ta.value, ta.selectionStart, e.shiftKey) : null;
    if (!edit) return;
    e.preventDefault();
    if (!("noop" in edit)) applyEdit(ta, edit);
  };
  useEffect(() => {
    if (!outline) return;
    const close = (e: MouseEvent) => { if (!(e.target as HTMLElement)?.closest?.(".nt-outline-wrap")) setOutline(false); };
    document.addEventListener("click", close);
    return () => document.removeEventListener("click", close);
  }, [outline]);

  return (
    <>
      <div class="nt-bar">
        <button type="button" class="nx-btn sm ghost nt-back" onClick={() => { savePos(); if (dirty()) void saveNote({ auto: true }); mobileView.value = "list"; }}>‹ {t("笔记")}</button>
        <span class="nt-path mono" title={path}>
          {relDir && <span class="nt-path-dir">{relDir}</span>}
          <span class="nt-path-name">{relName}</span>
        </span>
        <span class="nx-spacer" />
        <button type="button" class="nx-icon-btn nt-pin-btn" data-on={pinned ? "true" : undefined} title={pinned ? t("取消收藏") : t("收藏")} aria-label={pinned ? t("取消收藏") : t("收藏")} aria-pressed={pinned} onClick={() => void togglePin()}>
          <Ic d={IC_STAR} size={15} fill={pinned} />
        </button>
        <span class="nt-outline-wrap">
          <button type="button" class="nx-btn sm ghost nt-outline-btn" data-on={outline ? "true" : undefined} aria-expanded={outline} aria-haspopup="true" onClick={(e) => { e.stopPropagation(); setOutline(!outline); }}>
            <Ic d={IC_OUTLINE} size={14} />
            <span>{t("大纲")}</span>
          </button>
          {outline && (
            <div class="nt-outline" role="menu">
              {heads.length ? heads.map((h, i) => <button key={i} type="button" role="menuitem" class="nt-ol-item" style={`padding-left:${8 + (h.level - 1) * 12}px`} onClick={() => { setOutline(false); goHeading(i); }}>{h.text || t("（空标题）")}</button>)
                : <div class="nt-empty">{t("这篇没有标题")}</div>}
            </div>
          )}
        </span>
        {ro ? (
          <span class="nx-tag">{t("自动维护 · 只读")}</span>
        ) : (
          <>
            <div class="nx-segctl nt-mode-seg" role="group" aria-label={t("视图")}>
              <button type="button" data-on={reading ? "true" : undefined} aria-pressed={reading} title={t("阅读（{0} 切换）", modKey("E"))} onClick={() => { savePos(); setMode("view"); }}>{t("阅读")}</button>
              <button type="button" data-on={!reading ? "true" : undefined} aria-pressed={!reading} title={t("编辑（{0} 切换）", modKey("E"))} onClick={() => { savePos(); setMode("edit"); }}>{t("编辑")}</button>
            </div>
            <span class="nt-save-slot">
              <StatusPill />
              {canSave && (
                <button type="button" class="nx-btn sm nt-save-btn nt-save-ready" title={t("停手 1 秒多会自动保存")} onClick={() => void saveNote()}>{t("立即保存 {0}", modKey("S"))}</button>
              )}
            </span>
          </>
        )}
      </div>
      {ro && (
        <div class="nt-banner" role="status" data-kind="readonly">
          <span class="nt-banner-msg">{readonlyReasonText(ro)}</span>
          {ro.readmePath && (
            <span class="nt-banner-actions">
              <button type="button" class="nx-btn sm" onClick={() => void openNote(ro.readmePath!)}>{t("编辑项目说明 README.md")}</button>
            </span>
          )}
        </div>
      )}
      {ro && roDraft !== null && (
        <div class="nt-banner" role="alert" data-kind="readonly-draft">
          <span class="nt-banner-msg">{t("检测到未保存的本地草稿（文档已转为只读，草稿已保留未丢失）：")}</span>
          <span class="nt-banner-actions">
            <button type="button" class="nx-btn sm" data-act="copy-ro-draft" onClick={() => void copyReadonlyDraft()}>{t("复制未保存草稿")}</button>
            {!askDropDraft ? (
              <button type="button" class="nx-btn sm danger" data-act="ask-discard-ro-draft" onClick={() => setAskDropDraft(true)}>{t("丢弃草稿")}</button>
            ) : (
              <>
                <button type="button" class="nx-btn sm danger" data-act="confirm-discard-ro-draft" onClick={() => { setAskDropDraft(false); discardReadonlyDraft(); }}>{t("确认丢弃草稿")}</button>
                <button type="button" class="nx-btn sm ghost" onClick={() => setAskDropDraft(false)}>{t("取消")}</button>
              </>
            )}
          </span>
        </div>
      )}
      <ConflictBanner />
      {missing && (
        <div class="nt-banner" role="alertdialog" data-kind="new">
          <span class="nt-banner-msg">{t("还没有「{0}」这篇笔记，现在新建？", missing)}</span>
          <span class="nt-banner-actions">
            <button type="button" class="nx-btn sm primary" onClick={async () => {
              const target = missing, slashIdx = target.lastIndexOf("/");
              setMissing(null);
              await createNote(target.slice(slashIdx + 1), slashIdx < 0 ? f.dir || "notes" : target.slice(0, slashIdx));
            }}>{t("新建")}</button>
            <button type="button" class="nx-btn sm ghost" onClick={() => setMissing(null)}>{t("取消")}</button>
          </span>
        </div>
      )}
      {reading ? (
        <div class="nt-view" ref={viewRef} onScroll={onScroll} onClick={onViewClick} onChange={onViewChange}>
          <div class="nt-paper">
            {/* html 由 ntRender 产出：先 esc 全文再组装，链接只放行 http(s) 与 daemon 自己的笔记 / 图片地址 */}
            <article class="nt-doc" dangerouslySetInnerHTML={{ __html: html }} />
            <Backlinks />
          </div>
        </div>
      ) : (
        <div class="nt-edit-wrap">
          <textarea ref={taRef} class="nt-text mono" value={body} spellcheck={false} aria-label={t("笔记内容")} placeholder={t("# 选一个文件，或新建")}
            onInput={(e) => setText((e.target as HTMLTextAreaElement).value)} onKeyDown={onKey} onScroll={onScroll} />
        </div>
      )}
      {img && (
        <div class="nx-overlay nt-lightbox" role="dialog" aria-modal="true" aria-label={t("查看图片")} onClick={() => setImg(null)}>
          <img src={img} alt="" referrerpolicy="no-referrer" />
        </div>
      )}
    </>
  );
}

export function NotesPage({ embedded = false }: { embedded?: boolean } = {}) {
  const [form, setForm] = useState<"" | "new" | "quick">("");
  const [q, setQ] = useState(query.value);
  const r = route.value, root = String(daemonState.value?.vaultRoot || "");

  const booted = useRef(false);
  const wrapRef = useRef<HTMLElement>(null);
  const notesW = effectivePaneWidth("notes");
  useEffect(() => { void Promise.all([loadList(), loadPrefs()]); }, []);
  useEffect(() => {
    if (booted.current || !root || !listLoaded.value) return;
    if (r.libraryTab) return;
    booted.current = true;
    const target = r.path || r.item;
    if (target) openFromRoute(target);
    else if (!sel.value && !opening.value && prefs.value.recent[0]) void openNote(prefs.value.recent[0].path, { quiet: true, replace: true });
  }, [root, listLoaded.value, r.libraryTab]);
  useEffect(() => {
    if (!booted.current || r.libraryTab) return;
    const target = r.path || r.item;
    if (target) openFromRoute(target);
  }, [r.path, r.item, r.libraryTab]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const k = e.key.toLowerCase();
      if ((e.metaKey || e.ctrlKey) && k === "s") {
        e.preventDefault();
        if (!sel.value || readonlyMeta.value) return;
        if (conflict.value) { toast(t("有冲突，请先在上方横幅处理"), "bad"); return; }
        if (!dirty()) { if (!saving.value) toast(t("已是最新")); return; }
        void saveNote();
      }
      else if ((e.metaKey || e.ctrlKey) && k === "e" && sel.value && !readonlyMeta.value) { e.preventDefault(); setMode(mode.value === "view" ? "edit" : "view"); }
    };
    const onHide = () => { keepDraft(); if (document.hidden && dirty()) void saveNote({ auto: true }); };
    addEventListener("keydown", onKey);
    addEventListener("pagehide", onHide);
    document.addEventListener("visibilitychange", onHide);
    return () => {
      removeEventListener("keydown", onKey); removeEventListener("pagehide", onHide); document.removeEventListener("visibilitychange", onHide);
      keepDraft(); if (dirty()) void saveNote({ auto: true });
    };
  }, []);

  const body = (
    <>
      <aside class="nt-side">
        <div class="nt-side-head">
          {embedded ? <span class="nt-side-sub">{t("笔记目录")}</span> : <h1>{t("笔记")}</h1>}
          <div class="nt-side-acts">
            <button type="button" class="nx-btn sm ghost" data-on={form === "quick" ? "true" : undefined} title={t("记一条到今天的 Ownward 流水（不进日报）")} onClick={() => setForm(form === "quick" ? "" : "quick")}>{t("随手记")}</button>
            <button type="button" class="nx-btn sm" data-on={form === "new" ? "true" : undefined} onClick={() => setForm(form === "new" ? "" : "new")}>{t("新建")}</button>
            <button type="button" class="nx-icon-btn nt-refresh-btn" title={t("刷新")} aria-label={t("刷新")} onClick={() => { void loadList(); void loadPrefs(); }}>
              <Ic d={IC_REFRESH} size={15} />
            </button>
          </div>
        </div>
        {form && <SideForm key={form} kind={form} onDone={() => setForm("")} />}
        {!embedded && (
          <label class="nt-search-box">
            <Ic d={IC_SEARCH} size={14} cls="nt-search-ic" />
            <input class="nx-search nt-q" type="search" value={q} placeholder={t("搜索笔记名或正文")} aria-label={t("搜索笔记")} spellcheck={false} autocomplete="off" enterkeyhint="search"
              onInput={(e) => { const v = (e.target as HTMLInputElement).value; setQ(v); if (!(e as InputEvent).isComposing) setQuery(v); }}
              onCompositionEnd={(e) => setQuery((e.target as HTMLInputElement).value)}
              onKeyDown={(e) => {
                if (e.isComposing) return;
                if (e.key === "Escape" && q) { e.preventDefault(); setQ(""); setQuery(""); }
                else if (e.key === "Enter") {
                  e.preventDefault();
                  const first = nameMatches(files.value, query.value)[0] || search.value?.hits[0];
                  if (first) void openNote(first.path, { reveal: query.value.split(/\s+/)[0] || "" });
                }
              }} />
            {q && (
              <button type="button" class="nt-search-clear" aria-label={t("清空搜索")} onClick={() => { setQ(""); setQuery(""); }}>×</button>
            )}
          </label>
        )}
        <div class="nt-tree"><Side /></div>
      </aside>
      <SplitHandle
        pane="notes"
        side="left"
        label={t("调整笔记目录宽度")}
        value={notesW}
        cssVar="--nx-notes-side-w"
        targetRef={wrapRef}
        className="nx-split-hide-760"
      />
      <section class="nt-main">
        {sel.value ? <Editor key={sel.value} />
          : <div class="nx-state" data-state={opening.value ? "loading" : undefined}>{opening.value ? t("正在打开…") : t("选一篇笔记，或点「新建」")}</div>}
      </section>
    </>
  );

  if (embedded) {
    return (
      <div ref={wrapRef as RefObject<HTMLDivElement>} class="nx-notes lib-notes-pane" style={`--nx-notes-side-w:${notesW}px`} data-mobile-view={sel.value ? mobileView.value : "list"}>
        {body}
      </div>
    );
  }
  return (
    <main ref={wrapRef} class="nx-main nx-notes" style={`--nx-notes-side-w:${notesW}px`} data-mobile-view={sel.value ? mobileView.value : "list"} aria-label={t("笔记")}>
      {body}
    </main>
  );
}
