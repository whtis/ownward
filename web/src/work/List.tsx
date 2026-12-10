// 全部工作库（DESIGN §6）：搜索、筛选、历史与状态／项目分组。
import { useEffect } from "preact/hooks";
import { t } from "../i18n.ts";
import { route } from "../router.ts";
import { groupMode, listFilter, recent, setFilter, setGroupMode, refreshRecent, workError, workItems, workStale } from "../state/work.ts";
import { roomsLabEnabled, visibleWorkItems } from "../state/labs.ts";
import { pendingDecisions } from "../state/decisions.ts";
import { ExtraSections } from "../observe/AllList.tsx";
import { Entries } from "../MoreMenu.tsx";
import { dismissed, dismissProject, loadListAux } from "./task-actions.ts";
import { filterOptions, groupItems, mergeAll, needsYouCount, visibleForList, type WorkItemX } from "./list-model.ts";
import { GroupBlock } from "./ListRows.tsx";
import { afterFirstScreen } from "../first-screen.ts";
import { refreshAllExtras } from "../observe/store.ts";

export function List() {
  const data = workItems.value, f = listFilter.value, sel = route.value.item, mode = groupMode.value === "project" ? "project" : "status";
  const roomsOn = roomsLabEnabled();
  const effectiveFilter = !roomsOn && f.source === "room" ? { ...f, source: "" as const } : f;
  const board = visibleWorkItems(data?.items as WorkItemX[] | undefined);
  // 含更早的：看板只收最近 3 天，打开「含更早」（或有搜索词）就把没上看板的会话也并进来，同一套分组
  const searching = !!effectiveFilter.query.trim();
  const history = effectiveFilter.mode === "all" || searching;
  const merged = (history ? mergeAll(board, recent.value) : board) as WorkItemX[];
  const items = visibleForList(merged, mode);
  // 隐藏的项目（按项目分组时可隐藏；组内最新动静不比隐藏时刻新就不显示，有新活动自动回来）
  const latest = new Map<string, number>();
  for (const it of items) { const p = it.who?.project; if (p && it.kind !== "ask") latest.set(p, Math.max(latest.get(p) || 0, it.lastAt || 0)); }
  const hiddenProjects = mode === "project" ? [...latest.keys()].filter((p) => dismissed.value[p] && (latest.get(p) || 0) <= dismissed.value[p]) : [];
  const shown = hiddenProjects.length ? items.filter((it) => !hiddenProjects.includes(it.who?.project || "")) : items;
  const groups = groupItems(shown, [], { ...effectiveFilter, mode: "inbox" }, mode);
  const visibleGroups = groups.some((g) => g.count > 0) ? groups.filter((g) => g.count > 0) : groups;
  const n = needsYouCount(board, pendingDecisions.value);
  const projects = filterOptions(merged, "project"), roles = filterOptions(merged, "role");
  useEffect(() => { afterFirstScreen(() => { void loadListAux(); void refreshAllExtras(); }); }, []);
  useEffect(() => { if (history) void refreshRecent(); }, [history]);
  useEffect(() => { if (!roomsOn && listFilter.value.source === "room") setFilter({ source: "" }); }, [roomsOn]);
  return (
    <section class="nx-list" aria-label={t("工作列表")}>
      <div class="nx-list-top">
        {/* 手机页头（桌面不画）：24/700 标题 + 暖色计数 */}
        <div class="nx-list-title"><h1>{t("工作")}</h1>{n > 0 && <span class="nx-rail-badge" aria-label={t("{0} 件需要你", n)}>{n}</span>}</div>
        <label class="nx-search-box">
          <svg class="nx-ic" viewBox="0 0 20 20" aria-hidden="true"><circle cx="9" cy="9" r="5.5" /><path d="m13.2 13.2 3.6 3.6" /></svg>
          <input class="nx-search" type="search" value={f.query} placeholder={t("搜一件事、角色、项目")} aria-label={t("搜索")}
            onInput={(e) => setFilter({ query: (e.target as HTMLInputElement).value })} />
          <span class="nx-search-key mono" aria-hidden="true" title={t("⌘K：全局搜索与命令")}>⌘K</span>
        </label>
        <div class="nx-list-filters">
          <div class="nx-segctl" role="group" aria-label={t("分组方式")} title={t("分组方式（⌘G）")}>
            {(["status", "project"] as const).map((m) => <button key={m} type="button" data-on={mode === m ? "true" : undefined} onClick={() => setGroupMode(m)}>{t(m === "status" ? "状态" : "项目")}</button>)}
          </div>
          <span class="nx-spacer" />
          <label class="nx-hist" title={t("看板只收最近 3 天；打开后连更早的会话一起列出（搜索时自动包含）")}>
            <input type="checkbox" checked={f.mode === "all"} onChange={(e) => setFilter({ mode: (e.target as HTMLInputElement).checked ? "all" : "inbox" })} />{t("含更早")}
          </label>
        </div>
        {/* 筛选：下拉选项目 / 角色，不用靠折叠别的组来找；选中后芯片可一键清掉 */}
        <div class="nx-list-filters nx-filter-row">
          <select class="nx-select" aria-label={t("按来源筛选")} value={effectiveFilter.source || ""} onChange={(e) => setFilter({ source: (e.target as HTMLSelectElement).value as "" | "human" | "auto" | "room" })}>
            <option value="">{t("全部来源")}</option>
            <option value="human">{t("人工交办")}</option>
            <option value="auto">{t("自动运行")}</option>
            {roomsOn && <option value="room">{t("协作室")}</option>}
          </select>
          <select class="nx-select" aria-label={t("只看某个项目")} value={f.project || ""} onChange={(e) => setFilter({ project: (e.target as HTMLSelectElement).value })}>
            <option value="">{t("全部项目")}</option>
            {projects.map((o) => <option key={o.name} value={o.name}>{o.name} · {o.count}</option>)}
          </select>
          <select class="nx-select" aria-label={t("只看某个角色")} value={f.role} onChange={(e) => setFilter({ role: (e.target as HTMLSelectElement).value })}>
            <option value="">{t("全部角色")}</option>
            {roles.map((o) => <option key={o.name} value={o.name}>{o.name} · {o.count}</option>)}
          </select>
          {(effectiveFilter.project || effectiveFilter.role || effectiveFilter.source) && <button type="button" class="nx-fam nx-role-filter" title={t("清除筛选")} onClick={() => setFilter({ project: "", role: "", source: "" })}>{t("清除筛选")} ✕</button>}
        </div>
      </div>
      {/* 看板过期提示：live region 常驻（内容进出才会被读出来），没过期时是空的 */}
      <div role="status" aria-live="polite">{data && workStale.value && <div class="nx-stale nx-list-stale">{t("列表可能过期，正在重试：{0}", workStale.value)}</div>}</div>
      <div class="nx-list-scroll">
        {!data ? <div class="nx-state" data-state={workError.value ? "error" : "loading"}>{workError.value ? t("看板暂时载入不了：{0}", workError.value) : t("正在载入…")}</div>
          : <>
            <ExtraSections items={board} where="top" />
            {visibleGroups.map((g) => <GroupBlock key={g.key} g={g} all={items} sel={sel} searching={searching} />)}
            <ExtraSections items={board} where="bottom" />
            {hiddenProjects.length > 0 && (
              <div class="nx-hidden-projects nx-dim">
                <span>{t("已隐藏 {0} 个项目：", hiddenProjects.length)}</span>
                {hiddenProjects.map((p) => <span key={p} class="nx-pane-acts"><span class="mono">{p}</span><Entries entries={[{ key: "restore", label: "恢复", run: () => dismissProject(p, true) }]} /></span>)}
              </div>
            )}
          </>}
      </div>
    </section>
  );
}
