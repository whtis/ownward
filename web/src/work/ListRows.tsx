// 工作库和工作侧栏共用的事项行、状态字形和分组头。
import { Fragment, type JSX } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { t } from "../i18n.ts";
import { expandedFamilies, groupOpen, markSeen, peekItem, sidebarPeek, toggleFamily, toggleGroup, togglePeek } from "../state/work.ts";
import { formatTime } from "../time.ts";
import type { WorkItem } from "../types.ts";
import { firstPendingFor } from "../state/decisions.ts";
import { pendingSentence } from "./decision-model.ts";
import { PinIcon, PinMark, pinEntry } from "./gaps.tsx";
import { MoreMenu } from "../MoreMenu.tsx";
import { isPinned, pinRefOfItem } from "./task-actions.ts";
import { bucketOf, diffstatOf, familyCount, glyphOf, headlineOf, relAge, roleColor, rowStatus, rowsOf, unseenDone, type Bucket, type Glyph, type Group, type WorkItemX } from "./list-model.ts";
import { openItem, Peek } from "./Peek.tsx";
import { assistantName } from "../state/assistant-name.ts";

/** 状态字形（DESIGN §5）的 SVG；在跑的点不是 SVG，是 8px 实心圆（唯一允许脉冲的东西） */
const GLYPH: Record<Exclude<Glyph, "dot">, JSX.Element> = {
  half: <><circle cx="10" cy="10" r="6.5" /><path d="M10 3.5a6.5 6.5 0 0 1 0 13z" fill="currentColor" stroke="none" /></>,
  diamond: <path d="M10 3 17 10l-7 7-7-7z" />,
  fork: <><circle cx="5" cy="5" r="2" /><circle cx="5" cy="15" r="2" /><circle cx="15" cy="7" r="2" /><path d="M5 7v6M15 9c0 3-10 2-10 6" /></>,
  open: <circle cx="10" cy="10" r="6.5" />,
  check: <path d="m4 10.5 4 4 8-9" />,
  x: <path d="M5 5l10 10M15 5 5 15" />,
};
export function StatusGlyph({ it }: { it: WorkItem }) {
  const g = glyphOf(it);
  return <span class="nx-glyph" data-glyph={g.glyph} data-tone={g.tone} aria-hidden="true">{g.glyph === "dot" ? <i /> : <svg viewBox="0 0 20 20">{GLYPH[g.glyph]}</svg>}</span>;
}
/** 相对时间（DESIGN §10）：一天内相对，再往后 MM-DD HH:mm（时区按 daemon） */
export function ageOf(lastAt: number | undefined): string {
  return lastAt ? relAge(lastAt, Date.now(), t) || formatTime(lastAt, "short") : "";
}
function isoTime(ms: number | undefined): string | undefined {
  if (!ms || !Number.isFinite(ms)) return undefined;
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

const Sep = () => <i class="nx-sep" aria-hidden="true">·</i>;

type Picking = { ids: ReadonlySet<string>; selectable: ReadonlySet<string>; busy: boolean };
type RowProps = {
  picking?: Picking;
  it: WorkItemX;
  on: boolean;
  sub?: boolean;
  inPinnedGroup?: boolean;
  noProject?: boolean;
  searching?: boolean;
  onOpen?: (it: WorkItem) => void;
  subtasksCount?: number;
  subExpanded?: boolean;
  onToggleSub?: () => void;
};

function Row({ picking, it, on, sub, inPinnedGroup, noProject, searching, onOpen = openItem, peek, compact, subtasksCount = 0, subExpanded = false, onToggleSub }: RowProps & { peek: boolean; compact: boolean }) {
  const b = bucketOf(it);
  // 需要你那一行按第一条 pending Decision 的类别说（「需要你批准 Bash: git push …」「等你回答：…」）
  const d = b === "needs-you" && it.pending > 0 ? firstPendingFor(it.links?.sessionId || it.id, it.id) : null;
  const st = rowStatus(it, d ? pendingSentence(d, t) : "");
  const pinRef = pinRefOfItem(it);
  const pinnedRow = !!pinRef && isPinned(pinRef.kind, pinRef.ref);
  const n = sub || compact || searching ? 0 : familyCount(it);
  const fam = n ? it.family!.key : "";
  const expanded = !!fam && expandedFamilies.value.includes(fam);
  const delegatedOnlyContainer = !sub && subtasksCount > 0 && it.pending === 0 && Boolean(it.collaboration?.ownColumn && it.collaboration.ownColumn !== "needs-you");
  const peekable = !picking && b === "needs-you" && !delegatedOnlyContainer;
  // 待看里的普通结论：行首圆圈本身就是勾选框——悬停变勾、点了标看过（不再在右边另放一个「看过」按钮）
  const canSee = b === "review" && !it.failed && !it.seen && it.acts.includes("seen");
  const ds = compact ? null : diffstatOf(it);
  const isRoom = Boolean(it.room) || it.id.startsWith("room:");
  const project = it.kind === "ask" ? assistantName() : it.who?.project || "";
  const role = it.who?.roleName && it.who.roleName !== project ? it.who.roleName : "";
  const timeText = it.lastAt ? ageOf(it.lastAt) : "";
  const timeFull = it.lastAt ? formatTime(it.lastAt) : "";
  const timeIso = isoTime(it.lastAt);
  const me: JSX.Element[] = [];
  if (!noProject && project) me.push(<span key="p" class="nx-row-proj">{project}</span>);
  if (role) me.push(<span key="r" class="nx-row-role" title={role}>{role}</span>);
  if (!compact && timeText) me.push(<time key="t" class="mono" title={timeFull || undefined} dateTime={timeIso}>{timeText}</time>);
  me.push(peekable
    ? <button key="s" type="button" class="nx-row-st" data-tone={st.tone} aria-expanded={peek} title={t("原地看（Space）")} onClick={(e) => { e.stopPropagation(); togglePeek(it.id, compact); }}>{t(st.text)}</button>
    : <span key="s" class="nx-row-st" data-tone={st.tone}>{t(st.text)}</span>);
  return (
    <div class="nx-row" role="button" aria-pressed={picking?.ids.has(it.id)}
      aria-disabled={picking && (picking.busy || !picking.selectable.has(it.id)) || undefined} tabIndex={0} data-id={it.id} data-on={on ? "true" : undefined} aria-current={on ? "true" : undefined} data-bucket={b} data-col={it.column} data-kind={it.kind} data-room={isRoom ? "true" : undefined} data-sub={sub ? "true" : undefined}
      onClick={() => onOpen(it)} onKeyDown={(e) => { if ((e.key === "Enter" || (picking && e.key === " ")) && e.target === e.currentTarget) { e.preventDefault(); e.stopPropagation(); onOpen(it); } }}>
      {picking ? <span class="nx-sb-pick-check" aria-hidden="true">{picking.ids.has(it.id) ? "✓" : ""}</span> : canSee
        ? <button type="button" class="nx-glyph-btn" data-act="seen" title={t("标为已读，有新进展时再提醒")} aria-label={t("看过了：挪到已完成，有新动静会重新冒出来")} onClick={(e) => { e.stopPropagation(); void markSeen([it.id]); }}>
            <StatusGlyph it={it} />
            <span class="nx-glyph nx-glyph-check" data-glyph="check" data-tone="accent" aria-hidden="true"><svg viewBox="0 0 20 20"><circle cx="10" cy="10" r="6.5" /><path d="m7.2 10.2 2 2 3.8-4.4" /></svg></span>
          </button>
        : <StatusGlyph it={it} />}
      <span class="nx-row-body">
        <span class="nx-row-l1">
          {!inPinnedGroup && pinnedRow && <PinMark />}
          <span class="nx-row-title" title={it.title}>{headlineOf(it)}</span>
          {it.automated && b === "needs-you" && <span class="nx-fam">{t("自动")}</span>}
          {isRoom && <span class="nx-fam">{t("协作室")}</span>}
          {n > 0 && <button type="button" class="nx-fam" aria-expanded={expanded} title={t("同一件事派了 {0} 次，点开看各次", n)} onClick={(e) => { e.stopPropagation(); toggleFamily(fam); }}>×{n}</button>}
          {!sub && subtasksCount > 0 && onToggleSub ? (
            <button type="button" class="nx-fam nx-sub-toggle" data-act="sub-toggle" aria-expanded={subExpanded} aria-label={t("{0} 个子任务", subtasksCount)} title={t("{0} 个子任务，点击展开或收起", subtasksCount)} onClick={(e) => { e.stopPropagation(); onToggleSub(); }}>↳ {subtasksCount}</button>
          ) : !sub && it.collaboration && it.collaboration.rootTaskId === it.id && it.collaboration.total > 1 ? (
            <span class="nx-fam" title={t("{0} 个子任务", it.collaboration.total - 1)}>↳{it.collaboration.total - 1}</span>
          ) : null}
          {compact && timeText && <time class="nx-row-time" title={timeFull || undefined} dateTime={timeIso}>{timeText}</time>}
        </span>
        <span class="nx-row-me">{me.map((el, i) => <Fragment key={i}>{i > 0 && <Sep />}{el}</Fragment>)}</span>
      </span>
      {ds && <span class="nx-ds" aria-label={t("改动 +{0} −{1}", ds.add, ds.del)}><span class="p">+{ds.add}</span> <span class="m">−{ds.del}</span></span>}
      {/* PR 行（「不再提醒」）与失败行（「忽略」）：同一 seen 机制，不进「全部标为看过」 */}
      {!picking && it.kind === "pr" && !it.seen && it.acts.includes("seen") && <button type="button" class="nx-btn sm ghost nx-row-act" onClick={(e) => { e.stopPropagation(); void markSeen([it.id]); }}>{t("不再提醒")}</button>}
      {!picking && !d && it.failed && !it.seen && it.acts.includes("seen") && <button type="button" class="nx-btn sm ghost nx-row-act" title={t("不用再管：挪到已完成，再出错会重新冒出来")} onClick={(e) => { e.stopPropagation(); void markSeen([it.id]); }}>{t("忽略")}</button>}
      {!picking && pinRef && <MoreMenu entries={[pinEntry(pinRef)]} />}
    </div>
  );
}

/** 行 + 它下面原地展开的 peek（只有需要你的行能 peek）。peek 收起时焦点在它的键上，会掉到 body：还给这一行（点了别处的不抢） */
function RowWrap(p: RowProps) {
  const compact = !!p.onOpen;
  const peek = !p.picking && peekItem.value === p.it.id && sidebarPeek.value === compact && bucketOf(p.it) === "needs-you";
  const wrap = useRef<HTMLDivElement>(null), was = useRef(false);
  useEffect(() => {
    if (was.current && !peek && (!document.activeElement || document.activeElement === document.body)) wrap.current?.querySelector<HTMLElement>(".nx-row")?.focus();
    was.current = peek;
  }, [peek]);
  return <div ref={wrap} class="nx-rowwrap" data-peek={peek ? "true" : undefined}><Row {...p} peek={peek} compact={compact} />{peek && <Peek it={p.it} onOpen={p.onOpen} />}</div>;
}

const EMPTY: Record<Bucket, string> = { "needs-you": "没有需要你的事", running: "现在没有在跑的", review: "没有待看的结论", pr: "", done: "最近 3 天没有收口的" };

function hasActiveChildren(children: readonly WorkItemX[], sel: string | null): boolean {
  return children.some((c) => {
    if (sel && c.id === sel) return true;
    const b = bucketOf(c);
    return b === "needs-you" || b === "running" || b === "review";
  });
}

export function GroupBlock({ picking, g, all, sel, disclosure, onOpen, searching = false }: {
  picking?: Picking;
  g: Group; all?: WorkItemX[]; sel: string | null; searching?: boolean;
  disclosure?: { open: boolean; toggle: () => void }; onOpen?: RowProps["onOpen"];
}) {
  const [subOpen, setSubOpen] = useState<Record<string, boolean>>({});
  const open = disclosure?.open ?? groupOpen(g.key);
  const toMark = !onOpen && g.bucket === "review" ? unseenDone(g) : [];
  const rows = all ? (open ? rowsOf(g, all, searching ? [] : expandedFamilies.value) : [])
    : g.items.filter((it) => open || it.id === sel || Boolean(g.childrenByRoot?.[it.id]?.some((c) => c.id === sel))).map((it) => ({ it, sub: false }));
  const isSubOpen = (parentId: string, children: WorkItemX[]) => {
    if (searching || children.some((c) => c.id === sel)) return true;
    if (Object.prototype.hasOwnProperty.call(subOpen, parentId)) return !!subOpen[parentId];
    return hasActiveChildren(children, sel);
  };
  return (
    <section class="nx-grp" data-key={g.key} data-bucket={g.bucket} data-project={g.project || undefined}>
      <header class="nx-grp-head">
        <button type="button" class="nx-grp-toggle" aria-expanded={open} onClick={disclosure?.toggle ?? (() => toggleGroup(g.key))}>
          {g.key === "pinned"
            ? <PinIcon class="nx-pin-grp-ic" />
            : g.project ? <span class="nx-grp-sq" aria-hidden="true" style={`--c:${roleColor(undefined, g.project)}`} /> : <span class="nx-grp-bar" aria-hidden="true" />}
          <span class="nx-grp-name">{t(g.label)}</span><span class="nx-grp-count mono">{g.count}</span>
          <span class="nx-spacer" />
          <span class="nx-grp-chev">{open ? t("收起") : t("展开 ›")}</span>
        </button>
        {toMark.length > 0 && <button type="button" class="nx-link" onClick={() => void markSeen(toMark)}>{t("全部标为看过")}</button>}
      </header>
      {(open || rows.length > 0) && (
        <div class="nx-grp-body">
          {rows.map(({ it, sub }) => {
            const children = !sub ? g.childrenByRoot?.[it.id] || [] : [];
            const subExpanded = children.length > 0 && isSubOpen(it.id, children);
            return (
              <Fragment key={it.id}>
                <RowWrap
                  picking={picking}
                  it={it}
                  on={it.id === sel}
                  sub={sub}
                  inPinnedGroup={g.key === "pinned"}
                  noProject={!!g.project}
                  onOpen={onOpen}
                  searching={searching}
                  subtasksCount={children.length}
                  subExpanded={subExpanded}
                  onToggleSub={children.length > 0 ? () => setSubOpen((prev) => ({ ...prev, [it.id]: !subExpanded })) : undefined}
                />
                {subExpanded && (
                  <div class="nx-row-children" role="group" aria-label={t("子任务")}>
                    {children.map((c) => <RowWrap picking={picking} key={c.id} it={c} on={c.id === sel} sub noProject={!!g.project} onOpen={onOpen} searching={searching} />)}
                  </div>
                )}
              </Fragment>
            );
          })}
          {!rows.length && g.bucket && <div class="nx-grp-empty">{t(EMPTY[g.bucket])}</div>}
          {open && g.hidden > 0 && <div class="nx-grp-empty">{t("还有 {0} 条更早的，搜索能找到", g.hidden)}</div>}
        </div>
      )}
    </section>
  );
}
