// 批注只跟随当前标签页的一件事。旧轮次、PR 的批注同样对照本任务最新补丁，不能自动改投别的会话。
import { signal, type Signal } from "@preact/signals";
import { createContext, type ComponentChildren } from "preact";
import { useContext, useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { mutationId } from "../api.ts";
import { quoteLine, type DiffFile, type DiffHunk } from "../conversation/diff.ts";
import { hasUnansweredSessionAsk } from "../conversation/split.ts";
import { t } from "../i18n.ts";
import { toast } from "../state/toast.ts";
import type { DevMessages } from "../types.ts";
import { sendToSession } from "./actions.ts";
import { insertIntoComposer } from "./Composer.tsx";
import { dockBusy } from "./Dock.tsx";
import { anchorOf, locate, patchVersion, reviewText, type Anchor, type Note, type Span } from "./review-notes.ts";

type Jump = { file: DiffFile; span?: Span };
const Selection = createContext<{
  jump: Jump | null; files: DiffFile[] | null; locked: boolean; picking: boolean; add: (span: Span) => void;
}>(null!);

export function useReviewFile(file: DiffFile | null, setOpen: (open: boolean) => void) {
  const { jump } = useContext(Selection);
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!jump || jump.file !== file) return;
    setOpen(true);
    if (!jump.span) ref.current?.scrollIntoView({ block: "center" });
  }, [jump, file]);
  return ref;
}

export function DiffBlock({ file, hunk }: { file: DiffFile; hunk: DiffHunk }) {
  const { jump, files, locked, picking, add } = useContext(Selection);
  const reviewable = files?.some((f) => f.path === file.path && f.hunks.length);
  const [range, setRange] = useState<{ hunk: DiffHunk; first: number; last: number } | null>(null);
  const [extend, setExtend] = useState(false);
  const selected = range?.hunk === hunk ? range : null;
  const start = selected ? Math.min(selected.first, selected.last) : -1;
  const end = selected ? Math.max(selected.first, selected.last) : -1;
  const ref = useRef<HTMLDivElement>(null);
  const head = /^@@ -(\d+(?:,\d+)?) \+(\d+(?:,\d+)?) @@/.exec(hunk.header);
  useLayoutEffect(() => {
    if (jump?.span?.hunk !== hunk) return;
    const { start, end } = jump.span;
    setRange({ hunk, first: start, last: end });
    setExtend(false);
    const line = ref.current?.querySelectorAll("button")[start];
    line?.focus({ preventScroll: true });
    line?.scrollIntoView({ block: "center" });
  }, [jump, hunk]);
  return <div class="nx-diff">
    <div class="nx-diff-h mono"><span class="nx-diff-file">{file.path}</span><span class="nx-dim">{head ? `@@ ${head[1]} → ${head[2]}` : hunk.header}</span></div>
    <div class="nx-diff-lines mono" ref={ref}>
      {hunk.lines.map((l, i) => (
        <button type="button" key={i} class="nx-dl" data-t={l.t} data-on={i >= start && i <= end ? "true" : undefined} aria-pressed={i >= start && i <= end}
          title={t("点击选行，按住 Shift 再点可选连续多行")} onClick={(e) => {
            const multi = selected && (extend || e.shiftKey);
            setRange(!multi && i === start && i === end ? null : { hunk, first: multi ? selected.first : i, last: i });
            setExtend(false);
          }}>
          <span class="nx-dl-no">{l.newNo ?? l.oldNo ?? ""}</span><span class="nx-dl-t">{l.t}{l.text}</span>
        </button>
      ))}
    </div>
    <div class="nx-diff-foot">
      {selected && <button type="button" class="nx-btn sm ghost" aria-pressed={extend} data-act="range-end" onClick={() => setExtend(!extend)}>{t(extend ? "点选结束行" : "选多行")}</button>}
      <button type="button" class="nx-btn sm" data-act="add-note" disabled={!selected || locked || !reviewable} onClick={() => add({ file, hunk, start, end })}>
        {picking ? t("改到这里") : start !== end ? t("批注 {0} 行", end - start + 1) : t("添加批注")}
      </button>
      <button type="button" class="nx-btn sm ghost" data-act="quote-line" onClick={() => insertIntoComposer(quoteLine(file.path, hunk.lines[start] || null, hunk))}>{t("评论这一行")}</button>
      {!reviewable && <span class="nx-dim">{t("批注需要本任务中的补丁，未跟踪文件暂不可批注。")}</span>}
    </div>
  </div>;
}

type Sent = Note & { checked?: string };
type Batch = { text: string; cmid: string };
type Book = { drafts: Note[]; sent: Sent[]; pending?: Batch };
type Store = { book: Signal<Book>; busy: Signal<boolean>; save: (next: Book) => void };

// 发送途中切走又回来仍共享同一笔请求。平时由 sessionStorage 保存，避免页面刷新后丢失重试键。
const active = new Map<string, Store>();
function bookFor(key: string): Store {
  const existing = active.get(key);
  if (existing) return existing;
  const book = signal<Book>({ drafts: [], sent: [] });
  try {
    const saved = JSON.parse(sessionStorage.getItem(key) || "null");
    if (Array.isArray(saved?.drafts) && Array.isArray(saved?.sent)) book.value = saved;
  } catch { /* 存储不可用时在写入时提示 */ }
  const store: Store = { book, busy: signal(false), save(next) {
    book.value = next;
    try {
      if (next.drafts.length || next.sent.length) sessionStorage.setItem(key, JSON.stringify(next));
      else sessionStorage.removeItem(key);
      active.delete(key);
    } catch {
      active.set(key, store);
      toast(t("批注仅暂存在内存里，刷新页面会丢失"), "bad");
    }
  } };
  return store;
}

function blocked(dev: DevMessages, sessionId: string) {
  if (dev.breaker) return t("后台 AI 暂时不可用");
  if ((dev.control ?? "ownward") !== "ownward") return t("输入权不在 Ownward，请先接管输入");
  if (dockBusy(sessionId) || dev.pending?.length || ((dev.backend || dev.providerId) === "agy" && dev.turn !== "running" && hasUnansweredSessionAsk(dev.messages))) {
    return t("请先处理待答复或待批准事项");
  }
  return "";
}

function Excerpt({ anchor }: { anchor: Anchor }) {
  return <>
    <div class="mono">{anchor.path} {anchor.range} · {t("补丁 {0}", anchor.version)}</div>
    <pre class="mono">{anchor.lines.join("\n")}</pre>
  </>;
}

type Props = {
  sessionId: string; itemId: string; dev: DevMessages; files: DiffFile[] | null;
  refresh: () => Promise<DiffFile[]>; showTask: () => void; children: ComponentChildren;
};
export function ReviewPanel({ sessionId, itemId, dev, files, refresh, showTask, children }: Props) {
  const key = "nx:review:v1:" + JSON.stringify([sessionId, itemId]);
  const [store] = useState(() => bookFor(key));
  const { book, busy, save } = store;
  const { drafts, sent, pending } = book.value;
  const [edit, setEdit] = useState<Note | null>(null);
  const [pick, setPick] = useState<Note | null>(null);
  const [jump, setJump] = useState<Jump | null>(null);
  const [preview, setPreview] = useState("");
  const [error, setError] = useState("");
  const [expanded, setExpanded] = useState(true);
  const panel = useRef<HTMLElement>(null), input = useRef<HTMLTextAreaElement>(null);
  const current = useRef(dev);
  current.current = dev;
  const block = blocked(dev, sessionId);
  const locked = !!(busy.value || preview || pending || edit);
  const back = useRef<HTMLElement | null>(null);
  const closeEdit = () => {
    setEdit(null);
    if (back.current?.isConnected) back.current.closest(".nx-diff")?.querySelector<HTMLButtonElement>(".nx-dl[data-on]")?.focus();
    back.current = null;
  };
  const saveEdit = () => {
    const comment = input.current?.value.trim();
    if (!edit || !comment) { input.current?.focus(); return; }
    const updated = { ...edit, comment };
    save({ drafts: drafts.some((n) => n.id === edit.id) ? drafts.map((n) => n.id === edit.id ? updated : n) : [...drafts, updated], sent });
    setExpanded(true);
    closeEdit();
  };
  const add = (span: Span) => {
    if (locked) return;
    back.current = document.activeElement as HTMLElement;
    setEdit({ id: pick?.id ?? mutationId(), comment: pick?.comment || "", anchor: anchorOf(span) });
    setError("");
    setPick(null);
  };
  useLayoutEffect(() => {
    if (edit) input.current?.focus();
    if (preview) panel.current?.querySelector<HTMLElement>(".nx-note-preview")?.focus();
    if (edit || preview || error) panel.current?.scrollIntoView({ block: "nearest" });
  }, [edit, preview, error]);

  // 必须确认正在预览的原文。预览后再次漂移时回到新预览，决不静默换掉收件内容。
  const run = async (action: "refresh" | "preview" | "send" | Sent) => {
    if (busy.peek() || edit || (pick && action !== "refresh") || (action === "send" && (!preview || block))) return;
    busy.value = true;
    setError("");
    try {
      let batch = pending;
      if (!batch || action === "refresh") {
        const latest = await refresh();
        if (!panel.current || action === "refresh") return;
        if (typeof action === "object") {
          const version = versionOf(action);
          if (version !== versionOf(action, latest)) {
            setError(t("改动已更新，请重新复验。"));
            return;
          }
          if (!locate(action.anchor, latest).span && !confirm(t("无法定位原片段，确认已手动复核这条批注？"))) return;
          save({ drafts, sent: sent.map((s) => s.id === action.id ? { ...s, checked: version } : s) });
          return;
        }
        const text = reviewText(sessionId, drafts, latest, t);
        if (!text) {
          showTask();
          setPreview("");
          setExpanded(true);
          setError(t("无法在本任务唯一定位，请复核并重新选行。"));
          return;
        }
        if (action === "preview" || text !== preview) {
          setPreview(text);
          if (action === "send") setError(t("改动已更新，请重新核对预览。"));
          return;
        }
        // 保存实际发出的新版行号，后面的复验以这一版为起点。
        const resolved = drafts.map((n) => ({ ...n, anchor: anchorOf(locate(n.anchor, latest).span!) }));
        batch = { text, cmid: mutationId() };
        if (blocked(current.current, sessionId)) return;
        save({ drafts: resolved, sent, pending: batch });
      } else if (action === "preview") { setPreview(batch.text); return; }
      if (action !== "send" || preview !== batch.text) return;
      active.set(key, store);
      const outcome = await sendToSession(sessionId, batch.text, [], batch.cmid);
      if (!outcome.ok) { setError(outcome.msg || t("没发出去")); return; }
      save({ drafts: [], sent: [...sent, ...book.peek().drafts] });
      setPreview("");
      setExpanded(true);
    } catch (e) { setError((e as Error).message); }
    finally { busy.value = false; }
  };

  const versionOf = (n: Sent, source = files) => {
    const file = source?.find((f) => f.path === n.anchor.path);
    return file ? patchVersion(file) : "-";
  };
  const verified = sent.filter((n) => files && n.checked === versionOf(n));
  const row = (n: Sent, delivered: boolean) => {
    const match = files && locate(n.anchor, files);
    const file = files?.find((f) => f.path === n.anchor.path);
    const version = versionOf(n);
    const checked = delivered && !!files && n.checked === version;
    const reason = !match ? t("尚未核对本任务改动")
      : match.state === "missing" ? t("原片段已变化或不在改动内，请复核")
      : match.state === "ambiguous" ? t("位置不确定，请复核")
      : match.state === "moved" ? t("已重定位至 {0}", anchorOf(match.span).range) : "";
    return <div key={n.id} class="nx-note" data-kind={delivered ? "sent" : "draft"} data-match={match?.state}>
      <div>{n.comment}</div>
      <details><summary class="mono">{n.anchor.path} {n.anchor.range}</summary><Excerpt anchor={n.anchor} /></details>
      {reason && <div class="nx-dim">{reason}</div>}
      <div class="nx-pane-acts">
        {file && <button type="button" class="nx-btn sm ghost" data-act="note-jump" onClick={() => {
          showTask(); setJump({ file, span: match?.span });
        }}>{t(match?.span ? "定位" : "查看文件")}</button>}
        {delivered ? <button type="button" class="nx-btn sm" data-act="note-check" aria-pressed={checked} disabled={!files || locked || !!pick} onClick={() => {
          if (!checked) void run(n);
          else save({ drafts, sent: sent.map((s) => s.id === n.id ? { ...s, checked: undefined } : s) });
        }}>{t(checked ? "已复验" : "标记已复验")}</button> : <>
          <button type="button" class="nx-btn sm ghost" disabled={locked || !!pick} data-act="note-edit" onClick={() => setEdit(n)}>{t("编辑")}</button>
          <button type="button" class="nx-btn sm ghost" disabled={locked || !!pick} data-act="note-pick" onClick={() => {
            showTask(); setPick(n); if (file) setJump({ file, span: match?.span });
          }}>{t("重新选行")}</button>
          <button type="button" class="nx-btn sm ghost" disabled={locked || !!pick} data-act="note-delete" onClick={() => { setError(""); save({ drafts: drafts.filter((d) => d.id !== n.id), sent }); }}>{t("移除")}</button>
        </>}
      </div>
    </div>;
  };

  return <Selection.Provider value={{ jump, files, locked, picking: !!pick, add }}>
    <div class="nx-review-wrap" onKeyDown={(e) => {
      if (e.isComposing || e.keyCode === 229 || busy.value) return;
      if (e.key === "Escape" && (edit || preview || pick)) {
        e.stopPropagation(); e.preventDefault();
        closeEdit(); setPreview(""); setPick(null); setError("");
      }
      if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !e.repeat) {
        e.stopPropagation(); e.preventDefault();
        if (edit) saveEdit();
        else if (drafts.length) void run(preview ? "send" : "preview");
      }
    }}>
      {(drafts.length || sent.length || edit) ? <section ref={panel} class="nx-review" aria-label={t("改动批注")}>
        {edit ? <>
          <Excerpt anchor={edit.anchor} />
          <div class="nx-dim">{t("暂存的批注和复验记录只保留在当前标签页。")}</div>
          <textarea ref={input} rows={3} aria-label={t("批注意见")} placeholder={t("希望这里怎么改？")} defaultValue={edit.comment} />
          <div class="nx-pane-acts">
            <button class="nx-btn sm primary" type="button" data-act="note-save" onClick={saveEdit}>{t("暂存批注")}</button>
            <button class="nx-btn sm ghost" type="button" onClick={closeEdit}>{t("取消")}</button>
          </div>
        </> : preview ? <>
          <pre class="mono nx-note-preview" tabIndex={-1}>{preview}</pre>
          {block && <div class="nx-dim">{block}</div>}
          <div class="nx-pane-acts">
            <button type="button" class="nx-btn sm primary" data-act="note-send" disabled={busy.value || !!block} onClick={() => void run("send")}>
              {t(pending ? "重试原批次" : dev.turn === "running" ? "整批排队" : "一次退改")}
            </button>
            <button type="button" class="nx-btn sm ghost" disabled={busy.value} onClick={() => { setPreview(""); setError(""); }}>{t("返回")}</button>
          </div>
        </> : <>
          <div class="nx-pane-acts">
            <button type="button" class="nx-btn sm ghost" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{t("批注 {0} · 复验 {1}/{2}", drafts.length,
              verified.length, sent.length)}</button>
            <button type="button" class="nx-btn sm ghost" data-act="note-refresh" disabled={busy.value} onClick={() => void run("refresh")}>{t("刷新改动")}</button>
            {!!drafts.length && <button type="button" class="nx-btn sm" data-act="note-preview" disabled={busy.value || !!pick} onClick={() => void run("preview")}>{t("预览退改")}</button>}
          </div>
          {!!verified.length && <button type="button" class="nx-btn sm ghost" disabled={locked || !!pick} onClick={() => {
            if (confirm(t("清除 {0} 条已复验批注？", verified.length))) save({ drafts, sent: sent.filter((n) => !verified.includes(n)) });
          }}>{t("清除已复验")}</button>}
          {pending && !busy.value && <div>{t("送达未确认，重试将复用原文和发送编号。")}
            <button type="button" class="nx-btn sm ghost" onClick={() => {
              if (confirm(t("请先核对会话，放弃重试后再发送可能重复。确定返回编辑？"))) save({ drafts, sent });
            }}>{t("放弃重试")}</button>
          </div>}
          {pick && <div>{t("请在本任务中选行，再点「改到这里」。")} <button type="button" class="nx-btn sm ghost" onClick={() => setPick(null)}>{t("取消")}</button></div>}
          {expanded && <div class="nx-note-list">{drafts.map((n) => row(n, false))}{sent.map((n) => row(n, true))}</div>}
        </>}
        {busy.value && <div role="status">{t("处理中…")}</div>}
        {error && <div role="alert">{error}</div>}
      </section> : null}
      {children}
    </div>
  </Selection.Provider>;
}
