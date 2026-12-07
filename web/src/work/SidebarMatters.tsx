// V4 左侧 248px 宽栏事项列表（按需加载 chunk，不进首屏 main.js）：
// - 头部右侧紧凑视角切换（状态 | 项目，记住 localStorage，接 ⌘G）；
// - 状态视角：需要你（暖色置顶展开）→ 活跃人工事项（展开）→ 已完成·更早（默认折叠，点开按需拉取合并 /api/dev/recent）→ 自动例行（默认折叠）；
// - 项目视角：原地二级折叠组（按最近活跃排序），点击事项右侧直切会话，左栏全程 248px 不横跳。
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { ObserveSidebar } from "../observe/ObserveSidebar.tsx";
import { asThreads } from "../assistant/model.ts";
import { assistant } from "../assistant/store.ts";
import { t } from "../i18n.ts";
import { paneKind } from "../new/route-kinds.ts";
import { isArchivedNow } from "../role-workspace/store.ts";
import { navigate, route, WORK_SIDEBAR } from "../router.ts";
import { firstPendingFor } from "../state/decisions.ts";
import { roomsLabEnabled, visibleWorkItems } from "../state/labs.ts";
import { selectedItem } from "../state/selected.ts";
import {
  closePeek,
  groupMode,
  isSidebarGroupOpen,
  markSeen,
  peekItem,
  recent,
  recentLoaded,
  recentLoading,
  refreshRecent,
  setGroupMode,
  setSidebarGroupOpen,
  sidebarPeek,
  toggleSidebarGroup,
  workError,
  workItems,
  workStale,
} from "../state/work.ts";
import { formatTime } from "../time.ts";
import { pendingSentence } from "./decision-model.ts";
import { bucketOf, familyCount, headlineOf, NO_PROJECT, projectOf, relAge, type WorkItemX } from "./list-model.ts";
import { Peek } from "./Peek.tsx";
import {
  buildSidebarGroups,
  groupContainingItem,
  hasActiveSubtask,
  isAssistantMatter,
  mergeSidebarPool,
  SIDEBAR_PAGE_SIZE,
  sliceVisibleGroupItems,
  type SidebarMatterGroup,
} from "./sidebar-matters-model.ts";

function AchaiMark({ tone, checkable }: { tone: string; checkable: boolean }) {
  return (
    <svg
      class="nx-sb-achai"
      viewBox="0 0 18 18"
      data-tone={tone}
      data-checkable={checkable ? "true" : undefined}
      aria-hidden="true"
    >
      <path
        class="nx-sb-achai-contour"
        d="M3.1 6.7 2.1 1.9C3.2 1.6 4.8 2.8 5.8 4.3h6.4c1-1.5 2.6-2.7 3.7-2.4l-1 4.8c.8 1.2 1.1 2.6.7 4.1-.6 2.9-3.1 4.7-6.6 4.7s-6-1.8-6.6-4.7c-.4-1.5-.1-2.9.7-4.1Z"
      />
      <circle cx="6.2" cy="8.9" r="1.05" />
      <circle cx="11.8" cy="8.9" r="1.05" />
      <ellipse cx="9" cy="11.25" rx="1.25" ry="0.9" />
    </svg>
  );
}

function shortAge(lastAt: number | undefined): string {
  if (!lastAt) return "";
  return relAge(lastAt, Date.now(), t) || formatTime(lastAt, "short").slice(0, 5);
}

export function SidebarMatters({ onNavigate }: { onNavigate?: () => void }) {
  const r = route.value;
  const mode = groupMode.value;
  const roomsOn = roomsLabEnabled();
  const board = visibleWorkItems(workItems.value?.items as WorkItemX[] | undefined);
  useEffect(() => {
    if (r.tab === "work" && r.item?.startsWith("cc:")) setGroupMode("observe");
  }, [r.tab, r.item]);
  const currentId = r.tab === "work" && r.item && (!paneKind(r.item) || r.item.startsWith("as:") || (roomsOn && r.item.startsWith("room:"))) ? r.item : null;
  const rawSelected = currentId ? (selectedItem.value as WorkItemX | null) : null;
  const selected = rawSelected && !roomsOn && rawSelected.room ? null : rawSelected;

  const [limits, setLimits] = useState<Record<string, number>>({});
  const [subOpen, setSubOpen] = useState<Record<string, boolean>>({});
  const scrollRef = useRef<HTMLDivElement>(null);
  const autoOpenedRef = useRef<string>("");

  const doneOpen = isSidebarGroupOpen("done", false);
  const autoOpen = isSidebarGroupOpen("auto", false);
  const missingOnBoard = !!currentId && !currentId.startsWith("as:") && !!workItems.value && !board.some((it) => it.id === currentId);
  const includeHistory = mode !== "observe" && (mode === "project" || doneOpen || autoOpen || recentLoaded.value || missingOnBoard);

  useEffect(() => {
    if (includeHistory && !recentLoaded.value) void refreshRecent();
  }, [includeHistory]);

  const olderAsks: WorkItemX[] = includeHistory && assistant.value
    ? asThreads(assistant.value)
      .filter((g) => !!g.user && !g.items.some((m) => m.dispatch))
      .map((g) => ({
        id: `as:${g.key}`,
        kind: "ask" as const,
        fromAssistant: true as const,
        title: g.user!.text.replace(/\s+/g, " ").trim().slice(0, 90),
        who: { roleName: "Ownward", project: "" },
        column: "done" as const,
        reason: "",
        pending: 0,
        nodes: [],
        conclusion: "",
        lastAt: Date.parse(g.lastTs) || 0,
        startedAt: g.user!.ts,
        links: { sessionId: "" },
        seen: true,
        fresh: false,
        acts: ["seen" as const],
      }))
    : [];

  const pool = mergeSidebarPool(board, recent.value, includeHistory, selected, isArchivedNow, olderAsks);
  const groups = mode === "observe" ? [] : buildSidebarGroups(pool, mode, currentId);

  // 从 ⌘K / 今日页 / 深链打开位于默认折叠组内的事项时，自动展开对应二级组并保证激活行可见
  const hitGroup = groupContainingItem(groups, currentId);
  useLayoutEffect(() => {
    if (!currentId || !hitGroup) return;
    const token = `${mode}:${currentId}:${hitGroup.key}`;
    if (autoOpenedRef.current === token) return;
    autoOpenedRef.current = token;
    if (hitGroup.collapsible && !isSidebarGroupOpen(hitGroup.key, hitGroup.defaultOpen)) {
      setSidebarGroupOpen(hitGroup.key, true);
    }
  }, [currentId, mode, hitGroup?.key]);

  useEffect(() => {
    if (!currentId) return;
    const box = scrollRef.current;
    const row = box?.querySelector<HTMLElement>(`.nx-sb-matter[data-id="${CSS.escape ? CSS.escape(currentId) : currentId.replace(/"/g, '\\"')}"]`);
    if (!box || !row) return;
    const br = box.getBoundingClientRect();
    const rr = row.getBoundingClientRect();
    if (br.height > 0 && (rr.top < br.top + 8 || rr.bottom > br.bottom - 8)) {
      row.scrollIntoView?.({ block: "nearest" });
    }
  }, [currentId, mode, hitGroup?.key]);

  const showMore = (key: string) => {
    setLimits((prev) => ({ ...prev, [key]: (prev[key] || SIDEBAR_PAGE_SIZE) + SIDEBAR_PAGE_SIZE }));
  };

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el || el.scrollHeight - el.scrollTop - el.clientHeight > 48) return;
    for (const g of groups) {
      if (!g.collapsible) continue;
      const open = isSidebarGroupOpen(g.key, g.defaultOpen);
      if (!open) continue;
      const curLimit = limits[g.key] || SIDEBAR_PAGE_SIZE;
      if (g.items.length > curLimit) {
        showMore(g.key);
        break;
      }
    }
  };

  const openMatter = (id: string) => {
    onNavigate?.();
    closePeek();
    navigate({ tab: "work", item: id, drawer: null, turn: null }, { via: WORK_SIDEBAR });
  };

  const isSubOpen = (parentId: string, children: WorkItemX[]) => {
    if (children.some((c) => c.id === currentId)) return true;
    if (Object.prototype.hasOwnProperty.call(subOpen, parentId)) return !!subOpen[parentId];
    return hasActiveSubtask(children, currentId);
  };

  const renderMatter = (it: WorkItemX, group?: SidebarMatterGroup, child = false) => {
    const b = bucketOf(it);
    const active = r.tab === "work" && r.item === it.id;
    const failed = it.failed === true && !it.seen;
    const warn = b === "needs-you" && !failed;
    const dotTone = failed ? "danger" : warn ? "warn" : b === "running" ? "accent" : b === "review" ? "ok" : "muted";
    const dec = b === "needs-you" && it.pending > 0 ? firstPendingFor(it.links?.sessionId || it.id) : null;
    const warnText = dec ? pendingSentence(dec, t).slice(0, 12) : it.reason ? t(it.reason).slice(0, 10) : t("等你");
    const meta = failed
      ? (it.reason ? t(it.reason).slice(0, 10) : t("失败"))
      : warn
        ? warnText
        : b === "running"
          ? t("进行中")
          : b === "review"
            ? t("有结果")
            : shortAge(it.lastAt);
    const fam = child ? 0 : familyCount(it);
    const title = headlineOf(it);
    const projHint = it.kind === "ask" ? projectOf(it) : it.who?.project;
    const roleHint = child && it.who?.roleName && it.who.roleName !== projHint ? it.who.roleName : "";
    const rowTitle = [roleHint, title, projHint].filter(Boolean).join(" · ");
    const peek = !child && peekItem.value === it.id && sidebarPeek.value && b === "needs-you";
    const canMarkSeen = b === "review" && !failed && !it.seen && it.acts.includes("seen");
    const fromAssistant = !child && isAssistantMatter(it);
    const children = !child && group?.childrenByRoot?.[it.id] || [];
    const subExpanded = children.length > 0 && isSubOpen(it.id, children);
    const subActive = children.length > 0 && hasActiveSubtask(children, null);
    return (
      <div key={it.id} class="nx-sb-rowwrap" data-peek={peek ? "true" : undefined} data-has-children={children.length > 0 ? "true" : undefined}>
        <div
          role="button"
          tabIndex={0}
          class="nx-sb-matter"
          data-nav-row
          data-id={it.id}
          data-bucket={b}
          data-child={child ? "true" : undefined}
          data-automated={it.automated ? "true" : undefined}
          data-from-assistant={fromAssistant ? "true" : undefined}
          data-on={active ? "true" : undefined}
          aria-current={active ? "true" : undefined}
          title={rowTitle || title}
          onClick={() => openMatter(it.id)}
          onKeyDown={(e) => {
            if (e.target !== e.currentTarget) return;
            if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openMatter(it.id); }
          }}
        >
          <span class="nx-sb-matter-l">
            <span class="nx-sb-dot-slot">
              {fromAssistant ? (
                <AchaiMark tone={dotTone} checkable={canMarkSeen} />
              ) : (
                <span class="nx-sb-dot" data-tone={dotTone} data-checkable={canMarkSeen ? "true" : undefined} aria-hidden="true" />
              )}
              {canMarkSeen && (
                <button
                  type="button"
                  class="nx-sb-check-btn"
                  data-act="sb-seen"
                  title={t("标为已完成：收进已完成·更早")}
                  aria-label={t("标为已完成")}
                  onClick={(e) => { e.stopPropagation(); void markSeen([it.id]); }}
                >
                  <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.2 8.4 6.5 11.7 12.8 4.8" /></svg>
                </button>
              )}
            </span>
            <span class="nx-sb-matter-t">{title}</span>
            {fam > 1 && <span class="nx-sb-fam">×{fam}</span>}
            {children.length > 0 && (
              <button
                type="button"
                class="nx-sb-sub-toggle"
                data-act="sb-sub-toggle"
                data-active={subActive ? "true" : undefined}
                aria-expanded={subExpanded}
                aria-label={t("{0} 个子任务", children.length)}
                title={t("{0} 个子任务，点击展开或收起", children.length)}
                onClick={(e) => {
                  e.stopPropagation();
                  setSubOpen((prev) => ({ ...prev, [it.id]: !subExpanded }));
                }}
              >
                <svg viewBox="0 0 12 12" aria-hidden="true"><path d="M3.2 2v4.5a2 2 0 0 0 2 2h3.6M6.8 6.5l2 2-2 2" /></svg>
                <span>{children.length}</span>
              </button>
            )}
          </span>
          {meta && (
            <span class="nx-sb-matter-m" data-warn={warn ? "true" : undefined} data-bad={failed ? "true" : undefined} data-ok={b === "review" && !failed ? "true" : undefined}>
              {meta}
            </span>
          )}
        </div>
        {peek && <Peek it={it} onOpen={() => openMatter(it.id)} />}
        {subExpanded && (
          <div class="nx-sb-children" role="group" aria-label={t("子任务")}>
            {children.map((c) => renderMatter(c, undefined, true))}
          </div>
        )}
      </div>
    );
  };

  const renderGroup = (g: SidebarMatterGroup) => {
    const open = g.collapsible ? isSidebarGroupOpen(g.key, g.defaultOpen) : true;
    const { shown, remaining } = sliceVisibleGroupItems(g, open, limits[g.key] || SIDEBAR_PAGE_SIZE, currentId);
    const label = g.kind === "project" ? (g.label === NO_PROJECT ? t(NO_PROJECT) : g.label) : t(g.label);
    const groupPool = g.kind === "active"
      ? [...g.items, ...Object.values(g.childrenByRoot || {}).flat()]
      : [];
    const unseenIds = g.kind === "active"
      ? groupPool.filter((it) => bucketOf(it) === "review" && !it.failed && !it.seen && it.acts.includes("seen")).map((it) => it.id)
      : [];
    const hasReadAll = unseenIds.length >= 2;

    return (
      <section key={g.key} class="nx-sb-group" data-group={g.key} data-open={open ? "true" : undefined}>
        <div class="nx-sb-grp-row" data-has-act={hasReadAll ? "true" : undefined}>
          <button
            type="button"
            class="nx-sb-grp-hd"
            data-group-toggle={g.key}
            data-tone={g.kind === "needs-you" ? "warn" : undefined}
            aria-expanded={open}
            onClick={() => toggleSidebarGroup(g.key, g.defaultOpen)}
          >
            <span class="nx-sb-grp-title">
              <span class="nx-sb-chev" data-open={open ? "true" : undefined} aria-hidden="true">
                <svg viewBox="0 0 12 12"><path d="M4.25 2.5 7.75 6l-3.5 3.5" /></svg>
              </span>
              {g.color && <span class="nx-sb-proj-sq" style={`--c:${g.color}`} aria-hidden="true" />}
              <span class="nx-sb-grp-label">{label}</span>
            </span>
            <span class="nx-sb-grp-meta">
              {!open && g.attentionCount > 0 && <span class="nx-sb-dot" data-tone="warn" aria-hidden="true" />}
              {!open && g.attentionCount === 0 && g.runningCount > 0 && <span class="nx-sb-dot" data-tone="accent" aria-hidden="true" />}
              <span class="nx-sb-grp-count" data-tone={g.attentionCount > 0 ? "warn" : undefined}>{g.items.length}</span>
            </span>
          </button>
          {hasReadAll && (
            <button
              type="button"
              class="nx-sb-readall"
              data-act="sb-read-all"
              title={t("一键将 {0} 件「有结果」收进已完成·更早", unseenIds.length)}
              onClick={() => void markSeen(unseenIds)}
            >
              {t("全部已读")}
            </button>
          )}
        </div>
        {shown.length > 0 && (
          <div class="nx-sb-matters-sub" data-nested="true">
            {shown.map((it) => renderMatter(it, g))}
            {open && (g.kind === "done" || g.kind === "auto") && recentLoading.value && (
              <div class="nx-sb-hint">{t("正在合并更早记录…")}</div>
            )}
            {open && remaining > 0 && (
              <button type="button" class="nx-sb-more" data-more={g.key} onClick={() => showMore(g.key)}>
                {t("展开更多（还有 {0} 条）", remaining)}
              </button>
            )}
          </div>
        )}
      </section>
    );
  };

  const empty = !workItems.value
    ? (workError.value ? t("看板暂时载入不了：{0}", workError.value) : t("正在载入…"))
    : t("暂无事项");

  return (
    <>
      <div class="nx-sb-sec-hd">
        <span>{t("事项")}</span>
        <div class="nx-sb-views" role="group" aria-label={t("分组方式")} title={t("切换分组视角（⌘G）")}>
          {(["status", "project", "observe"] as const).map((m) => (
            <button
              key={m}
              type="button"
              class="nx-sb-view-btn"
              data-view={m}
              data-on={mode === m ? "true" : undefined}
              aria-pressed={mode === m}
              onClick={() => setGroupMode(m)}
            >
              {t(m === "status" ? "状态" : m === "project" ? "项目" : "旁观")}
            </button>
          ))}
        </div>
      </div>
      {mode !== "observe" && workStale.value && <div class="nx-sb-stale" role="status">{t("列表可能过期")}</div>}
      <div class="nx-sb-matters" ref={scrollRef} onScroll={onScroll}>
        {mode === "observe" ? <ObserveSidebar selected={r.item} onOpen={openMatter} visible /> : groups.length === 0 ? (
          <div class="nx-sb-empty">
            <span>{empty}</span>
            {workItems.value && !recentLoaded.value && (
              <>
                {" · "}
                <button type="button" class="nx-link" data-act="load-earlier" onClick={() => void refreshRecent(true)}>
                  {t("查更早历史")}
                </button>
              </>
            )}
          </div>
        ) : (
          groups.map(renderGroup)
        )}
      </div>
    </>
  );
}
