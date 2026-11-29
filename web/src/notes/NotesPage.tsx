// 笔记 tab（左轨「笔记」）：旧 web/notes.js 的整页移植——左边目录（收藏 / 最近打开 / 最近更新 / 全部 + 名字过滤与全文搜索），
// 右边一篇笔记（阅读 / 编辑，自动保存，冲突横幅，大纲，反向链接）。状态与动作在 store.ts，纯函数在 model.ts（共享预期表）。
// 深链：?tab=notes&path=<vault 相对路径>（route.ts 的 path）。窄屏（<760px）目录与编辑器只显示一个。
import type { JSX } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { t } from "../i18n.ts";
import { ListSkeleton } from "../skeleton.tsx";
import { route } from "../router.ts";
import { daemonState } from "../state.ts";
import { ageText } from "../time.ts";
import { toast } from "../state/toast.ts";
import { buildTree, nameMatches, ntListEnter, ntListIndent, ntMark, ntOutline, ntRelOf, ntRender, ntToggleTask, whereOf, type TextEdit, type TreeNode, type VaultFile } from "./model.ts";
import {
  backlinks, conflict, createNote, dirty, files, keepDraft, listError, listLoaded, loadList, loadPrefs, mobileView, mode, noteFile, openFromRoute, openNote,
  opening, pendingReveal, positions, prefs, query, quickNote, saveError, saveNote, saving, search, sel, setMode, setQuery, setText, settle, text, togglePin,
} from "./store.ts";
// 样式由 app.tsx 静态带进 main.css（懒加载 chunk 里 import 的 CSS 浏览器不会加载，见 app.tsx 那段注释）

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
      <summary>{title}{count !== undefined && <span class="nt-count">{count}</span>}</summary>
      {open && <div class="nt-sec-body">{children}</div>}
    </details>
  );
}

function Row({ f, hint, reveal }: { f: VaultFile; hint?: string; reveal?: string }) {
  const on = sel.value === f.path;
  return (
    <button type="button" class="nt-row" data-on={on ? "true" : undefined} aria-current={on ? "true" : undefined} title={ntRelOf(f)}
      onClick={() => void openNote(f.path, { reveal })}>
      <span class="nt-name">{f.name}</span>{hint && <span class="nt-hint">{hint}</span>}
    </button>
  );
}

function Dir({ name, node, depth, base }: { name: string; node: TreeNode; depth: number; base: string }) {
  const full = base ? `${base}/${name}` : name;
  const [open, setOpen] = useOpen(full, depth < 1);   // 用户动过的优先；默认顶层开
  return (
    <details class="nt-dir" open={open} onToggle={(e) => setOpen((e.currentTarget as HTMLDetailsElement).open)}>
      <summary>{name}</summary>
      {open && <TreeBody node={node} depth={depth + 1} base={full} />}
    </details>
  );
}
function TreeBody({ node, depth, base }: { node: TreeNode; depth: number; base: string }) {
  const dirs = Object.keys(node.dirs).sort();
  return (
    <div class="nt-tree-lvl">
      {dirs.map((d) => <Dir key={d} name={d} node={node.dirs[d]} depth={depth} base={base} />)}
      {node.files.slice(0, 200).map((f) => <Row key={f.path} f={f} />)}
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
          <Row f={h} hint={whereOf(h)} reveal={terms[0] || ""} />
          {h.matches.map((m) => <Snip key={m.line} path={h.path} reveal={terms[0] || ""} html={ntMark(m.text, terms)} />)}
        </div>
      )) : [<div class="nt-empty" key="none">{named.length ? t("正文里也没有别的命中") : t("正文里也没有命中")}</div>]),
      ...(s.truncated ? [<div class="nt-more" key="tr">{t("共 {0} 篇命中，只列前 {1} 篇，换个更具体的词", s.total, s.hits.length)}</div>] : []),
      ...(s.skipped ? [<div class="nt-more" key="sk">{t("{0} 篇超过 4MB 没有搜", s.skipped)}</div>] : []),
    ];
  }
  return <>
    <Section k="q-name" title={t("名称")} count={named.length}>
      {named.length ? [...named.slice(0, 30).map((f) => <Row key={f.path} f={f} hint={whereOf(f)} />),
        ...(named.length > 30 ? [<div class="nt-more" key="more">{t("还有 {0} 篇同名命中", named.length - 30)}</div>] : [])]
        : <div class="nt-empty">{t("没有名字匹配的笔记")}</div>}
    </Section>
    <Section k="q-text" title={t("正文")} count={s?.q === q && s.ok ? s.total : undefined}>{full}</Section>
  </>;
}

function Side() {
  // hooks 先于所有提前 return（树只在列表变了才重建）
  const tree = useMemo(() => buildTree(files.value), [files.value]);
  if (query.value) return <SearchResults />;
  if (listError.value && !files.value.length) {
    return <div class="nx-state" data-state="error">{t("加载失败：{0}", listError.value)}<div><button type="button" class="nx-btn sm" onClick={() => void loadList()}>{t("重试")}</button></div></div>;
  }
  // 首屏骨架与列表行同高（DESIGN §11.3），不写「正在载入」一行字
  if (!listLoaded.value) return <ListSkeleton rows={14} label={t("正在载入笔记…")} />;
  const pinned = prefs.value.pinned.map(noteFile);
  const recent = prefs.value.recent.slice(0, 8);
  const updated = files.value.slice(0, 8);
  const all = files.value.length >= 2000 ? t("最近 2000 篇") : files.value.length;
  // 真空态（§11.2）：一行字放在列表区正中，不套「全部笔记 0」的分区壳
  if (!files.value.length && !pinned.length && !recent.length) return <div class="nx-state nt-side-empty">{t("vault 还是空的，daemon 落日志或收割后会出现文件")}</div>;
  return <>
    {pinned.length > 0 && <Section k="pinned" title={t("收藏")} count={pinned.length}>{pinned.map((f) => <Row key={f.path} f={f} hint={whereOf(f)} />)}</Section>}
    {recent.length > 0 && <Section k="recent" title={t("最近打开")}>{recent.map((r) => { const f = noteFile(r.path); return <Row key={r.path} f={f} hint={[ageText(r.at, Date.now(), t), whereOf(f)].filter(Boolean).join(" · ")} />; })}</Section>}
    {updated.length > 0 && <Section k="updated" title={t("最近更新")}>{updated.map((f) => <Row key={f.path} f={f} hint={[ageText(f.mtime, Date.now(), t), whereOf(f)].filter(Boolean).join(" · ")} />)}</Section>}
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
  const [txt, st] = conflict.value ? [t("有冲突，没保存"), "warning"]
    : saving.value ? [t("保存中…"), ""]
    : saveError.value ? [t("保存失败，点这里重试"), "error"]
    : dirty() ? [t("编辑中…"), ""]
    : [t("已保存"), "ok"];
  return <button type="button" class="nt-status" data-state={st || undefined} title={saveError.value ? t("{0}（修改已留在本机草稿）", saveError.value) : ""}
    onClick={() => { if (saveError.value) void saveNote(); }}>{txt}</button>;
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
      <div class="nt-bl-head">{t("链接到这里")}{b.ok && <span class="nt-count">{b.hits.length}</span>}</div>
      {!b.ok ? <div class="nx-state" data-state="error">{t("反向链接加载失败：{0}", b.msg || t("未知错误"))}</div>
        : b.hits.length ? b.hits.map((h) => (
          <div class="nt-hit" key={h.path}><Row f={h} hint={whereOf(h)} />{h.matches.map((m) => <Snip key={m.line} path={h.path} html={ntMark(m.text, [name])} />)}</div>
        )) : <div class="nt-empty">{t("还没有笔记用 [[{0}]] 链到这篇", name)}</div>}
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
  const reading = mode.value === "view";
  const html = useMemo(() => (reading ? ntRender(body, f, files.value) : ""), [reading, body, path, files.value]);
  const heads = useMemo(() => (outline ? ntOutline(body) : []), [outline, body]);
  const pinned = prefs.value.pinned.includes(path);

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

  // 打开后定位：从搜索点进来的滚到命中处，从 [[x#标题]] 点进来的滚到标题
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

  // 图片加载失败：error 不冒泡，在捕获阶段接（不写内联 onerror）。外链多半是过期的签名地址，只报域名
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
    const next = ntToggleTask(text.value, Number(box.dataset.task));
    if (next === text.value) { toast(t("没对上这条待办，切到编辑模式改吧"), "bad"); box.checked = !box.checked; return; }
    setText(next);
  };
  const applyEdit = (ta: HTMLTextAreaElement, edit: Exclude<TextEdit, { noop: true }>) => {
    ta.setSelectionRange(edit.from, edit.to);
    // execCommand 走浏览器自己的编辑栈，⌘Z 撤销还能用；不支持时退回 setRangeText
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
        <button type="button" class="nx-btn sm ghost nt-back" onClick={() => { savePos(); if (dirty()) void saveNote(); mobileView.value = "list"; }}>‹ {t("笔记")}</button>
        <span class="nt-path mono" title={path}>{ntRelOf(f)}.md</span>
        <span class="nx-spacer" />
        <StatusPill />
        <button type="button" class="nx-btn sm ghost" data-on={pinned ? "true" : undefined} title={pinned ? t("取消收藏") : t("收藏")} aria-pressed={pinned} onClick={() => void togglePin()}>{pinned ? "★" : "☆"}</button>
        <span class="nt-outline-wrap">
          <button type="button" class="nx-btn sm ghost" aria-expanded={outline} aria-haspopup="true" onClick={(e) => { e.stopPropagation(); setOutline(!outline); }}>{t("大纲")}</button>
          {outline && (
            <div class="nt-outline" role="menu">
              {heads.length ? heads.map((h, i) => <button key={i} type="button" role="menuitem" class="nt-ol-item" style={`padding-left:${8 + (h.level - 1) * 12}px`} onClick={() => { setOutline(false); goHeading(i); }}>{h.text || t("（空标题）")}</button>)
                : <div class="nt-empty">{t("这篇没有标题")}</div>}
            </div>
          )}
        </span>
        <div class="nx-segctl" role="group" aria-label={t("视图")}>
          <button type="button" data-on={reading ? "true" : undefined} aria-pressed={reading} title={t("阅读（⌘E 切换）")} onClick={() => { savePos(); setMode("view"); }}>{t("阅读")}</button>
          <button type="button" data-on={!reading ? "true" : undefined} aria-pressed={!reading} title={t("编辑（⌘E 切换）")} onClick={() => { savePos(); setMode("edit"); }}>{t("编辑")}</button>
        </div>
        <button type="button" class="nx-btn sm primary" disabled={!dirty() || !!conflict.value || saving.value} title={t("停手 1 秒多会自动保存")} onClick={() => void saveNote()}>{t("保存 ⌘S")}</button>
      </div>
      <ConflictBanner />
      {missing && (
        <div class="nt-banner" role="alertdialog" data-kind="new">
          <span class="nt-banner-msg">{t("还没有「{0}」这篇笔记，现在新建？", missing)}</span>
          <span class="nt-banner-actions">
            <button type="button" class="nx-btn sm primary" onClick={async () => {
              const target = missing, slash = target.lastIndexOf("/");
              setMissing(null);
              await createNote(target.slice(slash + 1), slash < 0 ? f.dir || "notes" : target.slice(0, slash));
            }}>{t("新建")}</button>
            <button type="button" class="nx-btn sm ghost" onClick={() => setMissing(null)}>{t("取消")}</button>
          </span>
        </div>
      )}
      {reading ? (
        <div class="nt-view" ref={viewRef} onScroll={onScroll} onClick={onViewClick} onChange={onViewChange}>
          {/* html 由 ntRender 产出：先 esc 全文再组装，链接只放行 http(s) 与 daemon 自己的笔记 / 图片地址 */}
          <article class="nt-doc" dangerouslySetInnerHTML={{ __html: html }} />
          <Backlinks />
        </div>
      ) : (
        <textarea ref={taRef} class="nt-text mono" value={body} spellcheck={false} aria-label={t("笔记内容")} placeholder={t("# 选一个文件，或新建")}
          onInput={(e) => setText((e.target as HTMLTextAreaElement).value)} onKeyDown={onKey} onScroll={onScroll} />
      )}
      {img && (
        <div class="nx-overlay nt-lightbox" role="dialog" aria-modal="true" aria-label={t("查看图片")} onClick={() => setImg(null)}>
          <img src={img} alt="" referrerpolicy="no-referrer" />
        </div>
      )}
    </>
  );
}

export function NotesPage() {
  const [form, setForm] = useState<"" | "new" | "quick">("");
  const [q, setQ] = useState(query.value);
  const r = route.value, root = String(daemonState.value?.vaultRoot || "");

  // 首屏：列表 + 收藏 / 最近；之后打开地址里的那篇，没有就回到上次那篇（静默：文件已不在不弹提示）
  const booted = useRef(false);
  useEffect(() => { void Promise.all([loadList(), loadPrefs()]); }, []);
  useEffect(() => {
    if (booted.current || !root || !listLoaded.value) return;
    booted.current = true;
    const target = r.path || r.item;
    if (target) openFromRoute(target);
    else if (!sel.value && !opening.value && prefs.value.recent[0]) void openNote(prefs.value.recent[0].path, { quiet: true, replace: true });
  }, [root, listLoaded.value]);
  // 后退 / 前进 / 别处深链：地址里的 path（或兼容旧 item）变了就跟着开
  useEffect(() => {
    if (!booted.current) return;
    const target = r.path || r.item;
    if (target) openFromRoute(target);
  }, [r.path, r.item]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const k = e.key.toLowerCase();
      if ((e.metaKey || e.ctrlKey) && k === "s") { e.preventDefault(); void saveNote(); }
      else if ((e.metaKey || e.ctrlKey) && k === "e" && sel.value) { e.preventDefault(); setMode(mode.value === "view" ? "edit" : "view"); }
    };
    // 关页面 / 切到后台：草稿立刻落本机，能存的顺手存掉（存不上下次打开会从草稿接上）
    const onHide = () => { keepDraft(); if (document.hidden && dirty()) void saveNote(); };
    addEventListener("keydown", onKey);
    addEventListener("pagehide", onHide);
    document.addEventListener("visibilitychange", onHide);
    return () => {
      removeEventListener("keydown", onKey); removeEventListener("pagehide", onHide); document.removeEventListener("visibilitychange", onHide);
      // 离开笔记 tab：没存的先存（同旧 web 的 hide）
      keepDraft(); if (dirty()) void saveNote();
    };
  }, []);

  return (
    <main class="nx-main nx-notes" data-mobile-view={sel.value ? mobileView.value : "list"} aria-label={t("笔记")}>
      <aside class="nt-side">
        <div class="nt-side-head">
          <h1>{t("笔记")}</h1>
          <span class="nx-spacer" />
          <button type="button" class="nx-btn sm ghost" title={t("记一条到今天的 Ownward 流水（不进日报）")} onClick={() => setForm(form === "quick" ? "" : "quick")}>{t("随手记")}</button>
          <button type="button" class="nx-btn sm ghost" onClick={() => setForm(form === "new" ? "" : "new")}>{t("新建")}</button>
          <button type="button" class="nx-icon-btn" title={t("刷新")} aria-label={t("刷新")} onClick={() => { void loadList(); void loadPrefs(); }}>↻</button>
        </div>
        {form && <SideForm key={form} kind={form} onDone={() => setForm("")} />}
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
        <div class="nt-tree"><Side /></div>
      </aside>
      <section class="nt-main">
        {sel.value ? <Editor key={sel.value} />
          : <div class="nx-state" data-state={opening.value ? "loading" : undefined}>{opening.value ? t("正在打开…") : t("选一篇笔记，或点「新建」")}</div>}
      </section>
    </main>
  );
}
