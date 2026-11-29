import { useEffect, useRef, useState } from "preact/hooks";
import { t, locale } from "../i18n.ts";
import { closeCalendarDetail, navigate, route } from "../router.ts";
import { currentTimeZone, formatTime } from "../time.ts";
import { CalendarDetail, CalendarEntry, IssueRow, roleName } from "./bits.tsx";
import { addDays, dayKey, moveDate, rangeFor, scheduleText } from "./model.ts";
import { useCalendar, useNow } from "./store.ts";

export function CalendarPage() {
  const detail = useRef<HTMLDivElement>(null), section = useRef<HTMLElement>(null);
  const opener = useRef<HTMLElement | null>(null), previousItem = useRef<string | null>(null);
  const r = route.value, now = useNow(), today = dayKey(now, (currentTimeZone() || Intl.DateTimeFormat().resolvedOptions().timeZone)), day = r.date || today, view = r.calendarView || "week";
  const range = rangeFor(day, view), { data, error, loading, reload, timezone } = useCalendar(range.from, range.days);
  const [role, setRole] = useState(""), [scope, setScope] = useState("");
  const matches = (x: { roleId: string; scope: string }) => (!role || x.roleId === role) && (!scope || x.scope === scope);
  const entries = (data?.entries || []).filter(matches), issues = (data?.issues || []).filter(matches);
  const roleOptions = new Map((data?.roles || []).map((r) => [r.id, r.name]));
  for (const r of [...(data?.entries || []), ...(data?.issues || []), ...(data?.rules || [])]) if (!roleOptions.has(r.roleId)) roleOptions.set(r.roleId, `${r.roleId} · ${t("历史身份")}`);
  const selected = entries.find((e) => e.id === r.item), issue = issues.find((e) => e.id === r.item);
  const grouped = new Map<string, typeof entries>();
  for (const e of entries) { const date = dayKey(e.scheduledFor, timezone); const rows = grouped.get(date); if (rows) rows.push(e); else grouped.set(date, [e]); }
  useEffect(() => {
    if (selected || issue) detail.current?.querySelector<HTMLElement>(".nx-cal-detail")?.focus({ preventScroll: false });
    if (!r.item && previousItem.current) {
      const target = opener.current?.isConnected ? opener.current : section.current?.querySelector<HTMLElement>(".nx-cal-date[aria-pressed='true']");
      target?.focus({ preventScroll: true });
      opener.current = null;
    }
    previousItem.current = r.item;
  }, [r.item, !!selected, !!issue]);
  useEffect(() => {
    const grid = detail.current?.querySelector<HTMLElement>(".nx-cal-grid.week"), cell = grid?.querySelector<HTMLElement>('[data-selected="true"]');
    if (grid && cell && grid.scrollWidth > grid.clientWidth) grid.scrollLeft += cell.getBoundingClientRect().left - grid.getBoundingClientRect().left;
  }, [day, view, !!data]);
  const dates = Array.from({ length: range.days }, (_, i) => addDays(range.from, i));
  const forDay = (grouped.get(day) || []);
  const goDay = (date: string) => navigate({ date, item: null });
  const choose = (id: string, trigger: HTMLButtonElement, date = day) => {
    opener.current = trigger;
    navigate({ date: date === day ? r.date ?? null : date, item: id });
  };
  const dateLabel = (date: string, options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(locale, { ...options, timeZone: "UTC" }).format(new Date(`${date}T12:00:00Z`));
  return <section ref={section} class="nx-calendar" aria-label={t("日历")}>
    <div class="nx-cal-bar">
      <header class="nx-cal-head"><p>{t("查看角色每天的计划与实际执行")} · {timezone}</p><button class="nx-btn sm" type="button" disabled={loading} onClick={() => void reload()}>{t(loading ? "正在检查…" : "立即检查")}</button></header>
      <div class="nx-cal-toolbar">
        <div class="nx-cal-move"><button class="nx-btn sm" aria-label={t("上一周期")} onClick={() => goDay(moveDate(day, view, -1))}>‹</button><button class="nx-btn sm" onClick={() => goDay(today)}>{t("今天")}</button><button class="nx-btn sm" aria-label={t("下一周期")} onClick={() => goDay(moveDate(day, view, 1))}>›</button><strong>{view === "month" ? dateLabel(day, { year: "numeric", month: "long" }) : `${dateLabel(range.from, { month: "short", day: "numeric" })} – ${dateLabel(addDays(range.from, 6), { month: "short", day: "numeric", year: "numeric" })}`}</strong></div>
        <div class="nx-cal-filters"><label><span class="nx-sr-only">{t("按角色筛选")}</span><select class="nx-select" value={role} onChange={(e) => { setRole(e.currentTarget.value); navigate({ item: null }); }}><option value="">{t("所有角色")}</option>{[...roleOptions].map(([id, name]) => <option key={id} value={id}>{name}</option>)}</select></label><label><span class="nx-sr-only">{t("按范围筛选")}</span><select class="nx-select" value={scope} onChange={(e) => { setScope(e.currentTarget.value); navigate({ item: null }); }}><option value="">{t("所有范围")}</option><option value="work">{t("工作")}</option><option value="private">{t("私人")}</option></select></label><div class="nx-cal-toggle">{(["week", "month"] as const).map((v) => <button key={v} type="button" aria-pressed={view === v} onClick={() => navigate({ calendarView: v === "month" ? v : null, item: null })}>{t(v === "week" ? "周" : "月")}</button>)}</div></div>
      </div>
      {error && <div class="nx-cal-error" role="alert">{t("定时任务检查失败：{0}", error)} <button class="nx-link" onClick={() => void reload()}>{t("重试")}</button></div>}
      {data && <p class="nx-cal-check" role="status">{t("检查于 {0} · 仅核对计划与执行记录", formatTime(data.checkedAt))}</p>}
    </div>
    {!data ? <p class="nx-state">{t(loading ? "正在载入角色安排…" : "暂时无法读取角色安排")}</p> : <>
      {issues.length > 0 && <section class="nx-cal-alerts" aria-label={t("需要关注的定时任务")}><h2>{t("需要关注")} <span>{issues.length}</span></h2>{issues.map((i) => <IssueRow key={i.id} issue={i} onClick={(event) => choose(i.id, event.currentTarget)} />)}</section>}
      {!data.rules.length && <p class="nx-state">{t("暂无角色定时任务")} <button class="nx-link" onClick={() => navigate({ tab: "settings", item: "automation" })}>{t("新建职责")}</button></p>}
      <div class="nx-cal-body" ref={detail} data-detail={selected || issue ? "true" : undefined}>
        <div class="nx-cal-primary">
          {view === "week" && <p class="nx-cal-swipe">{t("左右滑动查看本周其他日期")}</p>}
          <div class={`nx-cal-grid ${view}`} aria-label={t(view === "week" ? "本周角色安排" : "本月角色安排")}>
            {dates.map((date) => { const rows = (grouped.get(date) || []); return <section class="nx-cal-day" key={date} data-today={date === today ? "true" : undefined} data-selected={date === day ? "true" : undefined} data-other={view === "month" && date.slice(0, 7) !== day.slice(0, 7) ? "true" : undefined}>
              <button class="nx-cal-date" aria-pressed={date === day} onClick={() => goDay(date)}><span>{dateLabel(date, { weekday: "short" })}</span><strong>{dateLabel(date, { month: "numeric", day: "numeric" })}</strong><small>{t("{0} 项", rows.length)}</small></button>
              {rows.slice(0, view === "month" ? 2 : 6).map((e) => <CalendarEntry key={e.id} entry={e} data={data} onClick={(event) => choose(e.id, event.currentTarget, date)} />)}
              {rows.length > (view === "month" ? 2 : 6) && <button class="nx-link nx-cal-more" onClick={() => goDay(date)}>{t("查看当天全部 {0} 项", rows.length)}</button>}
            </section>; })}
          </div>
          <section class="nx-cal-day-list"><h2>{dateLabel(day, { month: "long", day: "numeric", weekday: "long" })} <span>{t("{0} 项", forDay.length)}</span></h2>{forDay.length ? forDay.map((e) => <CalendarEntry key={e.id} entry={e} data={data} onClick={(event) => choose(e.id, event.currentTarget)} />) : <p class="nx-dim">{t("这一天没有已记录或待执行的角色任务")}</p>}</section>
          {data.rules.some((r) => !r.enabled && matches(r)) && <details class="nx-cal-disabled"><summary>{t("已停用的定时任务")}</summary>{data.rules.filter((r) => !r.enabled && matches(r)).map((r) => <p key={r.id}><strong>{r.name}</strong> · {roleName(data, r.roleId)} · {scheduleText(r.schedule, t)} <button class="nx-link" onClick={() => navigate({ tab: "settings", item: "automation", field: `/roleAutomations/${r.id}` })}>{t("编辑")}</button></p>)}</details>}
        </div>
        <CalendarDetail entry={selected} issue={issue} data={data} onClose={closeCalendarDetail} onReload={() => void reload()} />
      </div>
    </>}
  </section>;
}
