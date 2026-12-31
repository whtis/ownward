import { useEffect, useRef, useState } from "preact/hooks";
import { getJSON } from "../api.ts";
import { t, locale } from "../i18n.ts";
import { SplitHandle } from "../layout/SplitHandle.tsx";
import { closeCalendarDetail, navigate, route } from "../router.ts";
import { effectivePaneWidth } from "../state/panes.ts";
import { currentTimeZone, formatTime } from "../time.ts";
import { CalendarDetail, CalendarEntry, DisabledSchedules, IssueRow } from "./bits.tsx";
import { addDays, dayKey, moveDate, rangeFor } from "./model.ts";
import { ShiftForm, ShiftList, type RoleOpt, type ShiftView } from "./ShiftEditor.tsx";
import { useCalendar, useNow } from "./store.ts";

function parseShiftFormItem(item: string | null): { mode: "new"; roleId: string } | { mode: "edit"; id: string } | null {
  if (!item) return null;
  if (item === "shift:new") return { mode: "new", roleId: "" };
  if (item.startsWith("shift:new:")) return { mode: "new", roleId: item.slice("shift:new:".length) };
  if (item.startsWith("shift:edit:")) {
    const id = item.slice("shift:edit:".length);
    return id ? { mode: "edit", id } : null;
  }
  return null;
}

export function CalendarPage() {
  const detail = useRef<HTMLDivElement>(null), section = useRef<HTMLElement>(null);
  const opener = useRef<HTMLElement | null>(null), previousItem = useRef<string | null>(null);
  const r = route.value, now = useNow(), today = dayKey(now, (currentTimeZone() || Intl.DateTimeFormat().resolvedOptions().timeZone)), day = r.date || today, view = r.calendarView || "week";
  const gridView = view === "month" ? "month" : "week";
  const range = rangeFor(day, gridView), { data, error, loading, reload, timezone } = useCalendar(range.from, range.days);
  const [role, setRole] = useState(""), [scope, setScope] = useState("");
  const [shifts, setShifts] = useState<ShiftView[]>([]);
  const [shiftsLoading, setShiftsLoading] = useState(false);
  const [shiftsLoaded, setShiftsLoaded] = useState(false);
  const [roles, setRoles] = useState<RoleOpt[]>([]);
  const [rolesLoaded, setRolesLoaded] = useState(false);
  const [editTarget, setEditTarget] = useState<ShiftView | null>(null);
  const [editLoading, setEditLoading] = useState(false);
  const [editErr, setEditErr] = useState("");

  const formIntent = parseShiftFormItem(r.item);
  const formOpen = formIntent !== null;
  const editingId = formIntent?.mode === "edit" ? formIntent.id : null;
  const createRoleId = formIntent?.mode === "new" ? formIntent.roleId : "";

  async function reloadShifts() {
    setShiftsLoading(true);
    try {
      const res = await getJSON<{ ok?: boolean; shifts?: ShiftView[] }>("/api/shifts");
      setShifts(Array.isArray(res?.shifts) ? res.shifts : []);
      setShiftsLoaded(true);
    } catch {
      setShifts([]);
    } finally {
      setShiftsLoading(false);
    }
  }

  useEffect(() => {
    if (view !== "list" && !formOpen) return;
    if (!rolesLoaded) {
      setRolesLoaded(true);
      getJSON<{ roles?: RoleOpt[] } | RoleOpt[]>("/api/roles")
        .then((res) => {
          const list = Array.isArray(res) ? res : Array.isArray(res?.roles) ? res.roles : [];
          setRoles(list.filter((x) => x.status !== "archived"));
        })
        .catch(() => setRoles([]));
    }
    if (view === "list" && !shiftsLoaded) {
      void reloadShifts();
    }
  }, [view, formOpen, rolesLoaded, shiftsLoaded]);

  useEffect(() => {
    if (!editingId) {
      setEditTarget(null);
      setEditLoading(false);
      setEditErr("");
      return;
    }
    const cached = shifts.find((s) => s.id === editingId) || null;
    setEditTarget(cached);
    setEditErr("");
    setEditLoading(true);
    let alive = true;
    getJSON<{ ok?: boolean; shift?: ShiftView; msg?: string }>(`/api/shifts/${encodeURIComponent(editingId)}`)
      .then((res) => {
        if (!alive) return;
        if (res?.shift) setEditTarget(res.shift);
        else if (!cached) setEditErr(res?.msg || t("找不到该定时任务"));
      })
      .catch((err) => {
        if (!alive) return;
        if (!cached) setEditErr(String((err as Error)?.message || t("读取定时任务失败")));
      })
      .finally(() => {
        if (alive) setEditLoading(false);
      });
    return () => { alive = false; };
  }, [editingId]);

  const matches = (x: { roleId: string; scope: string }) => (!role || x.roleId === role) && (!scope || x.scope === scope);
  const entries = (data?.entries || []).filter(matches), issues = (data?.issues || []).filter(matches);
  const roleOptions = new Map((data?.roles || []).map((x) => [x.id, x.name]));
  for (const x of roles) if (!roleOptions.has(x.id)) roleOptions.set(x.id, x.name || x.id);
  for (const x of [...(data?.entries || []), ...(data?.issues || []), ...(data?.rules || [])]) {
    if (!roleOptions.has(x.roleId)) roleOptions.set(x.roleId, x.roleId === "none" ? t("通用 Worker") : `${x.roleId} · ${t("历史身份")}`);
  }
  const selected = formOpen ? undefined : entries.find((e) => e.id === r.item);
  const issue = formOpen ? undefined : issues.find((e) => e.id === r.item);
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
  const openCreate = (presetRole?: string) => {
    const rid = presetRole !== undefined ? presetRole : (role && role !== "none" ? role : "");
    navigate({ item: rid ? `shift:new:${rid}` : "shift:new" });
  };
  const openEdit = (id: string, snap?: ShiftView) => {
    if (snap) setEditTarget(snap);
    navigate({ item: `shift:edit:${id}` });
  };
  const closeForm = () => {
    if (!closeCalendarDetail()) navigate({ item: null }, { replace: true });
  };
  const refreshAll = async () => {
    await Promise.all([reload(), ...(view === "list" || shiftsLoaded ? [reloadShifts()] : [])]);
  };
  const onSaved = async () => {
    navigate({ item: null }, { replace: true });
    await refreshAll();
  };
  const dateLabel = (date: string, options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(locale, { ...options, timeZone: "UTC" }).format(new Date(`${date}T12:00:00Z`));
  return <section ref={section} class="nx-calendar" aria-label={t("日历")}>
    <div class="nx-cal-bar">
      <header class="nx-cal-head"><p>{t("统一管理 Shift 定时任务与角色每日排期")} · {timezone}</p><div class="nx-cal-head-acts"><button class={`nx-btn sm ${formOpen ? "ghost" : "primary"}`} type="button" onClick={() => (formIntent?.mode === "new" ? closeForm() : openCreate())}>{formIntent?.mode === "new" ? t("收起表单") : t("新建 Shift")}</button><button class="nx-btn sm" type="button" disabled={loading || shiftsLoading} onClick={() => void refreshAll()}>{t(loading || shiftsLoading ? "正在检查…" : "立即检查")}</button></div></header>
      <div class="nx-cal-toolbar">
        {view === "list" ? (
          <div class="nx-cal-move"><strong>{t("共 {0} 项定时任务", shiftsLoaded ? shifts.length : (data?.rules.length ?? 0))}</strong></div>
        ) : (
          <div class="nx-cal-move"><button class="nx-btn sm" aria-label={t("上一周期")} onClick={() => goDay(moveDate(day, gridView, -1))}>‹</button><button class="nx-btn sm" onClick={() => goDay(today)}>{t("今天")}</button><button class="nx-btn sm" aria-label={t("下一周期")} onClick={() => goDay(moveDate(day, gridView, 1))}>›</button><strong>{gridView === "month" ? dateLabel(day, { year: "numeric", month: "long" }) : `${dateLabel(range.from, { month: "short", day: "numeric" })} – ${dateLabel(addDays(range.from, 6), { month: "short", day: "numeric", year: "numeric" })}`}</strong></div>
        )}
        <div class="nx-cal-filters"><label><span class="nx-sr-only">{t("按角色筛选")}</span><select class="nx-select" value={role} onChange={(e) => { setRole(e.currentTarget.value); navigate({ item: null }); }}><option value="">{t("所有角色")}</option>{[...roleOptions].map(([id, name]) => <option key={id} value={id}>{name}</option>)}</select></label><label><span class="nx-sr-only">{t("按范围筛选")}</span><select class="nx-select" value={scope} onChange={(e) => { setScope(e.currentTarget.value); navigate({ item: null }); }}><option value="">{t("所有范围")}</option><option value="work">{t("工作")}</option><option value="private">{t("私人")}</option></select></label><div class="nx-cal-toggle">{(["week", "month", "list"] as const).map((v) => <button key={v} type="button" aria-pressed={view === v} onClick={() => navigate({ calendarView: v === "week" ? null : v, item: null })}>{t(v === "week" ? "周" : v === "month" ? "月" : "列表")}</button>)}</div></div>
      </div>
      {error && <div class="nx-cal-error" role="alert">{t("定时任务检查失败：{0}", error)} <button class="nx-link" onClick={() => void refreshAll()}>{t("重试")}</button></div>}
      {data && <p class="nx-cal-check" role="status">{t("检查于 {0} · 仅核对计划与执行记录", formatTime(data.checkedAt))}</p>}
    </div>
    {formOpen && (
      <ShiftForm
        editingId={editingId}
        initialShift={editingId ? editTarget : null}
        initialRoleId={createRoleId}
        roles={roles}
        loadingShift={editLoading}
        loadError={editErr}
        onClose={closeForm}
        onSaved={onSaved}
      />
    )}
    {view === "list" ? (
      <ShiftList
        shifts={shifts}
        roles={roles}
        loading={shiftsLoading}
        roleFilter={role}
        scopeFilter={scope}
        onEdit={(s) => openEdit(s.id, s)}
        onCreate={() => openCreate()}
        onReload={refreshAll}
      />
    ) : !data ? <p class="nx-state">{t(loading ? "正在载入角色安排…" : "暂时无法读取角色安排")}</p> : <>
      {issues.length > 0 && <section class="nx-cal-alerts" aria-label={t("需要关注的定时任务")}><h2>{t("需要关注")} <span>{issues.length}</span></h2>{issues.map((i) => <IssueRow key={i.id} issue={i} onClick={(event) => choose(i.id, event.currentTarget)} />)}</section>}
      {!data.rules.length && !formOpen && <p class="nx-state">{t("暂无角色定时任务")} <button class="nx-link" type="button" onClick={() => openCreate()}>{t("新建 Shift")}</button></p>}
      <div class="nx-cal-body" ref={detail} style={selected || issue ? `--nx-cal-detail-w:${effectivePaneWidth("calDetail")}px` : undefined} data-detail={selected || issue ? "true" : undefined}>
        <div class="nx-cal-primary">
          {gridView === "week" && <p class="nx-cal-swipe">{t("左右滑动查看本周其他日期")}</p>}
          <div class={`nx-cal-grid ${gridView}`} aria-label={t(gridView === "week" ? "本周角色安排" : "本月角色安排")}>
            {dates.map((date) => { const rows = (grouped.get(date) || []); return <section class="nx-cal-day" key={date} data-today={date === today ? "true" : undefined} data-selected={date === day ? "true" : undefined} data-other={gridView === "month" && date.slice(0, 7) !== day.slice(0, 7) ? "true" : undefined}>
              <button class="nx-cal-date" aria-pressed={date === day} onClick={() => goDay(date)}><span>{dateLabel(date, { weekday: "short" })}</span><strong>{dateLabel(date, { month: "numeric", day: "numeric" })}</strong><small>{t("{0} 项", rows.length)}</small></button>
              {rows.slice(0, gridView === "month" ? 2 : 6).map((e) => <CalendarEntry key={e.id} entry={e} data={data} onClick={(event) => choose(e.id, event.currentTarget, date)} />)}
              {rows.length > (gridView === "month" ? 2 : 6) && <button class="nx-link nx-cal-more" onClick={() => goDay(date)}>{t("查看当天全部 {0} 项", rows.length)}</button>}
            </section>; })}
          </div>
          <section class="nx-cal-day-list"><h2>{dateLabel(day, { month: "long", day: "numeric", weekday: "long" })} <span>{t("{0} 项", forDay.length)}</span></h2>{forDay.length ? forDay.map((e) => <CalendarEntry key={e.id} entry={e} data={data} onClick={(event) => choose(e.id, event.currentTarget)} />) : <p class="nx-dim">{t("这一天没有已记录或待执行的角色任务")}</p>}</section>
          <DisabledSchedules rules={data.rules.filter((r) => !r.enabled && matches(r))} data={data} timezone={timezone} onReload={refreshAll} onEdit={(id) => openEdit(id)} />
        </div>
        {(selected || issue) && (
          <SplitHandle
            pane="calDetail"
            side="right"
            offsetPx={10}
            label={t("调整日程详情宽度")}
            value={effectivePaneWidth("calDetail")}
            cssVar="--nx-cal-detail-w"
            targetRef={detail}
            className="nx-split-hide-1200"
          />
        )}
        <CalendarDetail key={selected ? `entry:${selected.id}` : issue ? `issue:${issue.id}` : "empty"} entry={selected} issue={issue} data={data} onClose={closeCalendarDetail} onReload={() => void refreshAll()} onEdit={(id) => openEdit(id)} />
      </div>
    </>}
  </section>;
}
