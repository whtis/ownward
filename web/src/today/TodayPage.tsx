// 「今日」页 = 个人每日总览 + 会话看板 + 角色定时排期（DESIGN.md §7）。
// 默认「总览」只留非工作类的个人行动项（记忆候选 / 消息回复 / 论证拍板）、待审草稿、助理观察，以及右栏 日程 / 今天的结果；
// 工作台待处理件数与角色定时任务状态收成顶部单行直达条，不再和「会话看板」或「定时排期」页签重复铺两遍。
// 由 app.tsx import() 懒加载（单独一个 chunk）；Projects 等导出仍供大管家今日简报复用。
import { useEffect, useState } from "preact/hooks";
import { getJSON, postResult } from "../api.ts";
import { dayKey } from "../calendar/model.ts";
import { useCalendar, useNow } from "../calendar/store.ts";
import { safeUrl } from "../conversation/md.ts";
import { lang, locale, t } from "../i18n.ts";
import { noteRoute } from "../notes/path.ts";
import { navigate, route, TODAY_BOARD, TODAY_CALENDAR } from "../router.ts";
import { lazyPage } from "../lazy.tsx";
import { daemonState, inboxRev } from "../state.ts";
import { pendingDecisions } from "../state/decisions.ts";
import { visibleWorkItems } from "../state/labs.ts";
import { toast } from "../state/toast.ts";
import { setGroupMode, setSidebarGroupOpen, workError, workItems } from "../state/work.ts";
import { ageText, currentTimeZone, durationText, formatTime } from "../time.ts";
import type { ActionView, ReportDraftSummaryView } from "../types.ts";
import { Card, SectionHead } from "./bits.tsx";
import { ConfirmButton } from "./ConfirmButton.tsx";
import {
  activeShiftRows, doneToday, isGoalsAction, needsSummary, nextMeetingIn, type NeedsSummary, personalNeeds, PROJECTS_SHOW, projectParts, projectRows,
  scheduleRows, tzCity, type ProjectRow, type WorkItemX,
} from "./model.ts";
import { alertDelayed, NeedsYou } from "./NeedsYou.tsx";
import { openReportDraft, ReportDraftDialog } from "./ReportDraftDialog.tsx";
import { currentBoard, SessionBoard } from "./SessionBoard.tsx";
import { loadToday, meetings, setActionState, today } from "./store.ts";

const hm = (iso: string) => formatTime(iso, "time");
const nowHm = () => formatTime(Date.now(), "time");
const dot = " · ";

/** 「11 月 4 日 周三」（中文按画板的空格排法）/ 英文交给 Intl */
export function headDate(): string {
  const f = new Intl.DateTimeFormat(locale, { month: "long", day: "numeric", weekday: "short", timeZone: currentTimeZone() });
  if (lang !== "zh") return f.format(new Date());
  const p: Record<string, string> = {};
  for (const x of f.formatToParts(new Date())) if (x.type !== "literal") p[x.type] = x.value;
  return `${(p.month || "").replace("月", "")} 月 ${p.day || ""} 日 ${p.weekday || ""}`;
}

const Calendar = lazyPage(() => import("../calendar/CalendarPage.tsx").then((m) => m.CalendarPage));

function Head({ calendar }: { calendar: boolean }) {
  const board = route.value.todayView === "board", overview = !calendar && !board;
  const m = meetings.value, next = !overview || m.loading ? null : nextMeetingIn(m.items, Date.now());
  const city = tzCity(daemonState.value?.timezone, lang === "zh");
  const bits = [city, next ? (next.ms < 60_000 ? t("下一场会马上开始") : t("距下一场会 {0}", durationText(next.ms, t))) : ""].filter(Boolean);
  return (
    <header class="nx-td-head">
      <div class="nx-td-head-main">
        <h1 id="nx-td-title" class="nx-td-date">{headDate()}</h1>
        {bits.length > 0 && <span class="nx-td-sub" data-upcoming={next ? "true" : undefined}>{bits.join(dot)}</span>}
      </div>
      <div class="nx-td-head-acts">
        <div class="nx-segctl nx-td-view" role="group" aria-label={t("今日")}>
          <button type="button" data-view="todos" data-on={overview ? "true" : undefined} aria-pressed={overview} onClick={() => navigate({ todayView: null })}>{t("总览")}</button>
          <button type="button" data-view="board" data-on={board ? "true" : undefined} aria-pressed={board} onClick={() => navigate(TODAY_BOARD)}>{t("会话看板")}</button>
          <button type="button" data-view="calendar" data-on={calendar ? "true" : undefined} aria-pressed={calendar} onClick={() => navigate(TODAY_CALENDAR)}>{t("定时排期")}</button>
        </div>
        {overview && <><QuickNote />
          <button type="button" class="nx-btn sm ghost" onClick={() => loadToday()}>{t("刷新")}</button></>}
      </div>
    </header>
  );
}

export function QuickNote() {
  const [open, setOpen] = useState(false), [text, setText] = useState(""), [busy, setBusy] = useState(false);
  const submit = async () => {
    if (!text.trim()) return;
    setBusy(true);
    const r = await postResult("/api/vault/append-today", { text });
    setBusy(false);
    toast(r.ok ? (r as { msg?: string }).msg || t("已记下") : r.msg, r.ok ? "info" : "bad");
    if (r.ok) { setText(""); setOpen(false); }
  };
  if (!open) return <button type="button" class="nx-btn sm" title={t("记一条到今天的 Ownward 流水（与分流 / 通知同一份日志；不进日报）")} onClick={() => setOpen(true)}>{t("随手记")}</button>;
  return (
    <form class="nx-td-note" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
      <input class="nx-search" autoFocus value={text} placeholder={t("随手记一条，进今天的 Ownward 流水（不进日报）")} onInput={(e) => setText((e.currentTarget as HTMLInputElement).value)} onKeyDown={(e) => { if (e.key === "Escape") setOpen(false); }} />
      <button type="submit" class="nx-btn sm primary" disabled={busy || !text.trim()}>{t("记下")}</button>
      <button type="button" class="nx-btn sm ghost" onClick={() => setOpen(false)}>{t("取消")}</button>
    </form>
  );
}

/* ---------------- 待你审的草稿 ---------------- */

type GoalPreview = { ok: boolean; msg?: string; week: string; version: string; text: string };

function DraftGoals({ a }: { a: ActionView }) {
  const [draft, setDraft] = useState<GoalPreview | null>(null);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  useEffect(() => {
    let alive = true;
    setError("");
    void getJSON<GoalPreview>("/api/today/goals").then((r) => {
      if (!alive) return;
      if (!r?.ok || a.id !== "memory:goals:" + r.week) { setError(r?.msg || t("周次已变动，请刷新核对")); return; }
      setDraft(r);
      setText(r.text);
    }, () => { if (alive) setError(t("读取失败，请打开笔记核对")); });
    return () => { alive = false; };
  }, [a.id, reload]);
  const valid = !!text.replace(/[\s*-]/g, "") && text.length <= 32_000;
  const confirm = async () => {
    if (!draft || busy || !valid) return;
    setError("");
    setBusy(true);
    const r = await postResult<{ msg?: string }>("/api/memory/goals/confirm", { week: draft.week, version: draft.version, text });
    if (r.ok) {
      toast(r.msg || t("已确认本周目标"));
      await loadToday({ quiet: true });
    } else setError(r.msg || t("操作失败"));
    setBusy(false);
  };
  return (
    <Card glyph="doc" dataKind="goals" title={a.title} why={draft ? draft.week + dot + t("每行一个目标，确认后存为 goals.md 待办，历史目标保留") : a.reason}
      acts={<>
        {draft && <button type="button" class="nx-btn sm primary" disabled={busy || !valid} onClick={confirm}>{t(text === draft.text ? "确认本周目标" : "保存并确认")}</button>}
        {a.ref?.note && <button type="button" class="nx-btn sm" onClick={() => navigate(noteRoute(String(daemonState.value?.vaultRoot || ""), a.ref.note!))}>{t("打开笔记")}</button>}
        {error && <ConfirmButton label={t("重新读取")} ask={t("重新读取会放弃本页修改，继续？")} onConfirm={() => { setDraft(null); setReload(reload + 1); }} />}
        <ConfirmButton disabled={busy} cls="nx-btn sm ghost" label={t("本周不提醒")} ask={t("仅关闭本周提醒，不会保存修改。继续？")} onConfirm={() => setActionState(a.id, "dismissed")} />
      </>}>
      {draft && <textarea class="nx-td-edit" aria-label={t("本周目标")} rows={Math.min(9, Math.max(3, text.split("\n").length + 1))} disabled={busy} value={text} onInput={(e) => { setText(e.currentTarget.value); setError(""); }} />}
      {error && <div class="nx-td-err" role="alert">{error}</div>}
    </Card>
  );
}

function DraftReport({ d }: { d: ReportDraftSummaryView }) {
  const [busy, setBusy] = useState(false);
  const docUrl = safeUrl(d.docUrl);
  const statusText = d.status === "writing"
    ? t("正在写入飞书，完成后自动收口")
    : d.lastError
      ? t("写入未完成，待处理")
      : t("草稿待审");
  const todayKey = dayKey(Date.now(), currentTimeZone() || Intl.DateTimeFormat().resolvedOptions().timeZone);
  const stale = Date.parse(todayKey) - Date.parse(d.date) > 86_400_000;
  const why = [stale && d.status === "pending" ? t("{0} 的旧草稿，请先核对日期和原文", d.date) : "", statusText, d.diffSummary, d.roleName, ageText(d.updatedAt, Date.now(), t)].filter(Boolean).join(dot);

  const approve = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const r = await postResult<{ taskId?: string; msg?: string }>(
        `/api/report-drafts/${encodeURIComponent(d.jobId)}/${encodeURIComponent(d.date)}/approve`,
        {},
      );
      toast(r.ok ? (r.msg || t("已开始写入飞书，完成后自动收口")) : (r.msg || t("派发失败")), r.ok ? "info" : "bad");
      if (r.ok) await loadToday({ quiet: true });
    } finally {
      setBusy(false);
    }
  };

  const skip = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const r = await postResult<{ msg?: string }>(
        `/api/report-drafts/${encodeURIComponent(d.jobId)}/${encodeURIComponent(d.date)}/skip`,
        {},
      );
      toast(r.ok ? (r.msg || t("已跳过本次草稿")) : (r.msg || t("操作失败")), r.ok ? "info" : "bad");
      if (r.ok) await loadToday({ quiet: true });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card
      glyph="doc"
      tone={d.status === "pending" ? "attention" : "quiet"}
      dataKind="report-draft"
      title={d.title}
      why={why}
      acts={
        <>
          {d.status === "writing" ? (
            <button type="button" class="nx-btn sm" disabled={busy} onClick={() => void openReportDraft(d.jobId, d.date)}>
              {t("预览 / 编辑")}
            </button>
          ) : (
            <>
              {!stale && <button type="button" class="nx-btn sm primary" disabled={busy} onClick={() => void approve()}>
                {busy ? t("写入中…") : d.lastError ? t("重试写入飞书") : t("写入飞书")}
              </button>}
              <button type="button" class={stale ? "nx-btn sm primary" : "nx-btn sm"} disabled={busy} onClick={() => void openReportDraft(d.jobId, d.date)}>
                {t("预览 / 编辑")}
              </button>
            </>
          )}
          {d.writeTaskId && (d.status === "writing" || !!d.lastError) && (
            <button type="button" class="nx-btn sm ghost" onClick={() => navigate({ tab: "work", item: d.writeTaskId! })}>
              {t("查看写入任务")}
            </button>
          )}
          {docUrl && <a class="nx-btn sm ghost" href={safeUrl(d.docUrl)} target="_blank" rel="noopener">{t("打开原文档")}</a>}
          {d.sourceTaskId && (
            <button type="button" class="nx-btn sm ghost" onClick={() => navigate({ tab: "work", item: d.sourceTaskId! })}>
              {t("查看生成记录")}
            </button>
          )}
          <span class="nx-spacer" />
          <ConfirmButton cls="nx-btn sm ghost" disabled={busy || d.status === "writing"} label={t("跳过")} ask={t("已手动填过或本期不写了？")} onConfirm={skip} />
        </>
      }
    >
      {d.lastError && <div class="nx-td-err">{d.lastError}</div>}
      {d.preview && <div class="nx-td-stage-preview">{d.preview}</div>}
    </Card>
  );
}

export function Drafts() {
  const d = today.value;
  const draftParam = route.value.draft;
  useEffect(() => {
    if (!draftParam) return;
    const idx = draftParam.lastIndexOf(":");
    if (idx <= 0) return;
    void openReportDraft(draftParam.slice(0, idx), draftParam.slice(idx + 1));
  }, [draftParam]);

  if (d.loading) return <ReportDraftDialog />;
  const reports = d.reportDrafts;
  // 一份滚动笔记只对应最新一周。最新卡已被推迟/关闭也不退回上一周。
  const goals = d.actions.filter(isGoalsAction).sort((a, b) => b.id.localeCompare(a.id)).slice(0, 1).filter((a) => a.state === "open");
  if (!reports.length && !goals.length) return <ReportDraftDialog />;
  return (
    <>
      <section class="nx-td-sec" id="nx-td-drafts" aria-labelledby="nx-td-drafts-t">
        <SectionHead id="nx-td-drafts-t" label={t("待你审的草稿")} count={reports.length + goals.length} attention={reports.some((r) => r.status === "pending")} />
        {reports.map((r) => <DraftReport key={r.id} d={r} />)}
        {goals.map((a) => <DraftGoals key={a.id} a={a} />)}
      </section>
      <ReportDraftDialog />
    </>
  );
}

/* ---------------- 右栏 ---------------- */

export function Schedule() {
  const d = today.value, m = meetings.value;
  const rows = d.loading ? [] : scheduleRows(m.items, hm, safeUrl, nowHm());
  const nextIdx = rows.findIndex((r) => !r.ended);
  return (
    <section class="nx-td-sec" id="nx-td-schedule" aria-labelledby="nx-td-sch-t">
      <SectionHead id="nx-td-sch-t" label={t("日程")} count={rows.length || ""} />
      <div class="nx-td-evs">
        {rows.map((r, i) => (
          <div class="nx-td-ev" data-ended={r.ended ? "true" : undefined} data-next={i === nextIdx ? "true" : undefined} key={`${r.key}-${r.title}`}>
            <span class="nx-td-ev-t">{r.when}</span>
            <div class="nx-td-ev-body">
              <div class="nx-td-ev-ti">{r.title}</div>
              <div class="nx-td-ev-me">
                {r.ended ? t("已结束") : r.end ? `${r.when}–${r.end}` : r.when}
                {r.platform && <>{dot}{t(r.platform)}</>}
                {!r.ended && r.joinUrl && <>{dot}<a href={r.joinUrl} target="_blank" rel="noopener">{t("入会")}</a></>}
                {r.docUrl && <>{dot}<a href={r.docUrl} target="_blank" rel="noopener">{t("材料")}</a></>}
              </div>
            </div>
          </div>
        ))}
        {d.loading ? <div class="nx-td-ev-note">{t("正在载入…")}</div> : m.loading ? <div class="nx-td-ev-note">{t("正在读取今日日历…")}</div> : m.error ? <div class="nx-td-ev-note" title={m.error}>{t("日历暂时不可用")}</div> : null}
        {!d.loading && !m.loading && !rows.length && !m.error && <div class="nx-td-ev-note">{t("今天没有安排")}</div>}
      </div>
    </section>
  );
}

/** 项目跨角色：切侧栏到「项目」视角并展开该项目二级组。 */
function openProject(r: ProjectRow) { setGroupMode("project"); setSidebarGroupOpen(`project:${r.name}`, true); navigate({ tab: "work", item: null }); }

export function Projects() {
  const [open, setOpen] = useState(false);
  const { rows, total } = projectRows(visibleWorkItems(workItems.value?.items as WorkItemX[] | undefined), today.value.stewards);
  if (!rows.length) return null;
  const shown = open ? rows : rows.slice(0, PROJECTS_SHOW), rest = rows.length - PROJECTS_SHOW;
  return (
    <section class="nx-td-sec" id="nx-td-projects" aria-labelledby="nx-td-proj-t">
      <SectionHead id="nx-td-proj-t" label={t("项目")} count={t("{0} / {1} 有动静", rows.length, Math.max(total, rows.length))} />
      <div class="nx-td-evs">
        {shown.map((r) => (
          <button type="button" class="nx-td-ev nx-td-ev-btn" key={r.name} onClick={() => openProject(r)}>
            <div class="nx-td-ev-body">
              <div class="nx-td-ev-ti">{r.name}</div>
              <div class="nx-td-ev-me">{projectParts(r).map(([k, n], i) => <span key={k}>{i > 0 && dot}{t(k, n)}</span>)}</div>
            </div>
            {r.changes > 0 && <span class="nx-td-ev-r nx-td-mono">{t("{0} 未提交", r.changes)}</span>}
          </button>
        ))}
        {rest > 0 && <button type="button" class="nx-link nx-td-more" onClick={() => setOpen(!open)}>{open ? t("收起") : t("还有 {0} 个 ›", rest)}</button>}
      </div>
    </section>
  );
}

const ROUTINE_SHOW = 5;

export function RoutineReports() {
  const [open, setOpen] = useState(false);
  const rows = activeShiftRows(
    today.value.shifts,
    Date.now(),
    (ms) => formatTime(ms, "date"),
    (ms) => formatTime(ms, "time"),
  );
  if (!rows.length) return null;
  const shown = open ? rows : rows.slice(0, ROUTINE_SHOW), rest = rows.length - ROUTINE_SHOW;
  const openRow = (r: ReturnType<typeof activeShiftRows>[number]) => {
    if (r.taskId) navigate({ tab: "work", item: r.taskId });
    else navigate({ ...TODAY_CALENDAR, calendarView: "list", item: `shift:edit:${r.id}` });
  };
  return (
    <section class="nx-td-sec" id="nx-td-routines" aria-labelledby="nx-td-routines-t">
      <SectionHead id="nx-td-routines-t" label={t("定时任务")} count={t("{0} 条启用规则", rows.length)}>
        <span class="nx-spacer" />
        <button type="button" class="nx-link nx-td-h2-act" onClick={() => navigate(TODAY_CALENDAR)}>{t("管理 ›")}</button>
      </SectionHead>
      <div class="nx-td-evs">
        {shown.map((r) => {
          const sched = r.scheduleArgs.length ? t(r.scheduleLabel, ...r.scheduleArgs) : t(r.scheduleLabel);
          const meta = [
            r.roleName,
            sched,
            r.summary || (r.nextLabel ? t("下次 {0}", r.nextLabel) : ""),
          ].filter(Boolean).join(dot);
          if (r.latestDraft) {
            const ld = r.latestDraft;
            return (
              <div class="nx-td-ev nx-td-ev-shift" data-shift-status={r.status} key={r.id}>
                <button type="button" class="nx-td-ev-shift-main" onClick={() => openRow(r)}>
                  <span class="nx-td-ev-t">{r.status === "running" ? t("运行中") : r.whenLabel === "待跑" ? t("待跑") : r.whenLabel}</span>
                  <div class="nx-td-ev-body">
                    <div class="nx-td-ev-ti">
                      <span>{r.name}</span>
                      <span class="nx-td-shift-st" data-status={r.status}>{t(r.statusLabel)}</span>
                    </div>
                    <div class="nx-td-ev-me" data-err={r.status === "error" ? "true" : undefined}>{meta}</div>
                  </div>
                </button>
                <button type="button" class="nx-btn sm ghost nx-td-ev-draft" onClick={() => void openReportDraft(ld.jobId, ld.date)}>{t("看草稿")}</button>
              </div>
            );
          }
          return (
            <button type="button" class="nx-td-ev nx-td-ev-btn" data-shift-status={r.status} key={r.id} onClick={() => openRow(r)}>
              <span class="nx-td-ev-t">{r.status === "running" ? t("运行中") : r.whenLabel === "待跑" ? t("待跑") : r.whenLabel}</span>
              <div class="nx-td-ev-body">
                <div class="nx-td-ev-ti">
                  <span>{r.name}</span>
                  <span class="nx-td-shift-st" data-status={r.status}>{t(r.statusLabel)}</span>
                </div>
                <div class="nx-td-ev-me" data-err={r.status === "error" ? "true" : undefined}>{meta}</div>
              </div>
              <span class="nx-td-ev-r" aria-hidden="true">›</span>
            </button>
          );
        })}
        {rest > 0 && <button type="button" class="nx-link nx-td-more" onClick={() => setOpen(!open)}>{open ? t("收起") : t("还有 {0} 个 ›", rest)}</button>}
      </div>
    </section>
  );
}

const DONE_SHOW = 5;

export function DoneToday() {
  const [open, setOpen] = useState(false);
  const humanItems = visibleWorkItems(workItems.value?.items as WorkItemX[] | undefined).filter((it) => !it.automated);
  const rows = doneToday(humanItems, Date.now(), (ms) => formatTime(ms, "date"));
  const shown = open ? rows : rows.slice(0, DONE_SHOW), rest = rows.length - DONE_SHOW;
  return (
    <section class="nx-td-sec" id="nx-td-done" aria-labelledby="nx-td-done-t">
      <SectionHead id="nx-td-done-t" label={t("今天的结果")} count={rows.length || ""}><span class="nx-td-h2-note">{t("会话看板")}</span></SectionHead>
      <div class="nx-td-evs">
        {shown.map((r) => (
          <button type="button" class="nx-td-ev nx-td-ev-btn" data-ended="true" key={r.id} onClick={() => navigate({ tab: "work", item: r.id })}>
            <span class="nx-td-ev-t">{formatTime(r.at, "time")}</span>
            <div class="nx-td-ev-body">
              <div class="nx-td-ev-ti">{r.title}</div>
              <div class="nx-td-ev-me">{[r.project, t(r.note)].filter(Boolean).join(dot)}</div>
            </div>
          </button>
        ))}
        {rest > 0 && <button type="button" class="nx-link nx-td-more" onClick={() => setOpen(!open)}>{open ? t("收起") : t("还有 {0} 个 ›", rest)}</button>}
        {!rows.length && <div class="nx-td-ev-note">{workItems.value ? t("今天还没有结果") : workError.value || t("正在载入…")}</div>}
      </div>
    </section>
  );
}

const EMPTY_NEEDS: NeedsSummary = { cards: [], older: [], prs: [], work: 0, actions: 0, vets: 0 };

/** 两个今日入口共用一次数据生命周期，审批与周期职责仍由原组件处理。 */
export function useTodayData() {
  const d = today.value;
  useEffect(() => { void loadToday(); const id = setInterval(() => void loadToday({ quiet: true }), 60_000); return () => clearInterval(id); }, []);
  // 行动项 / 货架变了服务端推 inbox（broadcastInbox）：跟着刷，不等 60s
  const rev = inboxRev.value;
  useEffect(() => { if (rev) void loadToday({ quiet: true }); }, [rev]);
  const summary = d.loading ? EMPTY_NEEDS : needsSummary(visibleWorkItems(workItems.value?.items as WorkItemX[] | undefined).filter((it) => !alertDelayed(it)), pendingDecisions.value, d.actions, Date.now());

  return { data: d, summary };
}

/** 顶部单行跨区直达条：汇总「工作」待处理 / 在跑，以及「定时排期」今日计划 / 异常，有内容才渲染，不重复铺卡片 */
function OverviewStrip({ workNeeds, inlineOpen, onToggleInline }: { workNeeds: number; inlineOpen: boolean; onToggleInline: () => void }) {
  const now = useNow(), tz = currentTimeZone() || Intl.DateTimeFormat().resolvedOptions().timeZone, day = dayKey(now, tz);
  const { data, error, reload } = useCalendar(day, 1);
  const formal = data?.entries.filter((e) => e.kind === "scheduled") || [];
  const ended = formal.filter((e) => e.occurrence?.state === "ended").length;
  const issues = data?.issues.length || 0;
  const totalRules = data?.rules.length || 0;
  const enabledRules = data?.rules.filter((r) => r.enabled).length || 0;
  const { counts, waiting } = currentBoard();
  const showWork = workNeeds > 0 || counts.active > 0;
  const showCal = !!error || (!!data && (formal.length > 0 || issues > 0 || totalRules > 0));
  if (!showWork && !showCal) return null;
  const workParts = [
    workNeeds && t("{0} 件需要你", workNeeds), waiting > workNeeds && t("{0} 项等你处理", waiting),
    counts.review && t("{0} 个新结果", counts.review), counts.running && t("{0} 件在跑", counts.running),
    counts.failed && t("{0} 项异常", counts.failed),
  ].filter(Boolean);
  if (!workParts.length && counts.pinned) workParts.push(t("置顶 {0}", counts.pinned));
  const calParts = data ? (
    formal.length > 0 || issues > 0
      ? [formal.length > 0 ? t("今日 {0} 项", formal.length) : "", ended > 0 ? t("已结束 {0} 项", ended) : "", issues > 0 ? t("{0} 项需关注", issues) : ""].filter(Boolean)
      : [enabledRules > 0 ? t("今日无排班 · {0} 项规则", totalRules) : t("{0} 项已暂停", totalRules)]
  ) : [];
  return (
    <nav class="nx-td-strip" aria-label={t("快捷入口")}>
      {showWork && (
        <button type="button" class="nx-td-pill" data-link="work" data-tone={waiting ? "attention" : counts.failed ? "bad" : "running"} onClick={() => navigate(TODAY_BOARD)}>
          <span class="nx-td-pill-dot" aria-hidden="true" />
          <span class="nx-td-pill-k">{t("会话看板")}</span>
          <span class="nx-td-pill-v">{workParts.join(dot)}</span>
          <span class="nx-td-pill-go" aria-hidden="true">→</span>
        </button>
      )}
      {workNeeds > 0 && (
        <button type="button" class="nx-btn sm ghost" data-act="inline-work-needs" aria-expanded={inlineOpen} onClick={onToggleInline}>
          {t(inlineOpen ? "收起工作待批" : "原地处理")}
        </button>
      )}
      {showCal && (error ? (
        <div class="nx-td-pill" data-link="calendar" data-tone="bad" role="alert">
          <span class="nx-td-pill-dot" aria-hidden="true" />
          <span class="nx-td-pill-k">{t("定时排期")}</span>
          <span class="nx-td-pill-v">{t("定时任务检查失败：{0}", error)}</span>
          <button type="button" class="nx-link" onClick={() => void reload()}>{t("重试")}</button>
        </div>
      ) : (
        <button type="button" class="nx-td-pill" data-link="calendar" data-tone={issues > 0 ? "attention" : undefined} onClick={() => navigate({ ...TODAY_CALENDAR, date: day })}>
          <span class="nx-td-pill-dot" aria-hidden="true" />
          <span class="nx-td-pill-k">{t("定时排期")}</span>
          <span class="nx-td-pill-v">{calParts.join(dot)}</span>
          <span class="nx-td-pill-go" aria-hidden="true">→</span>
        </button>
      ))}
    </nav>
  );
}

function Todos() {
  const { data: d, summary } = useTodayData();
  const [inlineWork, setInlineWork] = useState(false);
  const personal = personalNeeds(summary);
  const shownSummary = inlineWork ? summary : personal;
  return (
    <>
      <OverviewStrip workNeeds={summary.work - personal.work} inlineOpen={inlineWork} onToggleInline={() => setInlineWork((v) => !v)} />
      <div class="nx-td-layout">
        <div class="nx-td-col" aria-label={t("需要你处理")}>
          <NeedsYou summary={shownSummary} loading={d.loading} error={!!d.errors.actions} boardError={workError.value} />
          <Drafts />
        </div>
        <aside class="nx-td-col nx-td-side" aria-label={t("侧栏")}>
          <Schedule />
          <RoutineReports />
          <DoneToday />
        </aside>
      </div>
    </>
  );
}

export function TodayPage() {
  const calendar = route.value.todayView === "calendar";
  return <main class="nx-main nx-today" data-today-view={route.value.todayView || "todos"} aria-labelledby="nx-td-title">
    <div class="nx-td-wrap">
      <Head calendar={calendar} />
      {calendar ? <Calendar /> : route.value.todayView === "board" ? <SessionBoard /> : <Todos />}
    </div>
  </main>;
}
