import { useEffect, useLayoutEffect, useState } from "preact/hooks";
import { afterFirstScreen } from "../first-screen.ts";
import { t } from "../i18n.ts";
import { pendingDecisions } from "../state/decisions.ts";
import { roomsLabEnabled } from "../state/labs.ts";
import { closePeek, listOpen, workError, workItems, workStale } from "../state/work.ts";
import type { WorkItem } from "../types.ts";
import { navigate, WORK_SIDEBAR } from "../router.ts";
import { plainUnreadIdsOf } from "./sidebar-matters-model.ts";
import { useSessionBatch } from "./useSessionBatch.tsx";
import { GroupBlock } from "./ListRows.tsx";
import { sidebarGroups } from "./sidebar-groups-model.ts";
import { isArchivedNow, isRoomArchivedNow } from "../role-workspace/store.ts";
import { loadListAux, pinned } from "./task-actions.ts";
import { pendingRequestedAtMap, sidebarPendingProjection } from "./triage-model.ts";

export function SidebarGroups({ item, selected, onItem, savedGroups, active = true }: {
  active?: boolean;
  savedGroups?: { current: Record<string, boolean> };
  item: WorkItem | null; selected: string | null;
  onItem: (it: WorkItem) => void;
}) {
  const [groups, setGroups] = useState<Record<string, boolean>>(() => savedGroups?.current ?? {});
  useLayoutEffect(() => { if (savedGroups) savedGroups.current = groups; }, [savedGroups, groups]);
  const onToggle = (key: string, open: boolean) => setGroups((prev) => ({ ...prev, [key]: !open }));
  useEffect(() => { afterFirstScreen(() => void loadListAux()); }, []);
  const board = workItems.value;
  // 归档只隐藏入口；当前会话由 WorkPage 保留，不能因 selected 的兜底行又回到未归档列表。
  const roomsEnabled = roomsLabEnabled();
  const isArchived = (id: string, lastAt: number) =>
    id.startsWith("room:") ? isRoomArchivedNow(id) : isArchivedNow(id, lastAt);
  const visibleItem = (it: WorkItem) => {
    const room = it.room || it.id.startsWith("room:");
    return (!room || roomsEnabled) && !isArchived(it.room ? "room:" + it.room.id : it.links?.sessionId || it.id, it.lastAt);
  };
  const reqAt = pendingRequestedAtMap(pendingDecisions.value);
  const project = sidebarPendingProjection(pendingDecisions.value);
  const pool = (board?.items || []).filter(visibleItem).map(project);
  const list = sidebarGroups(
    pool,
    item && visibleItem(item) ? project(item) : null,
    pinned.value,
    reqAt,
    { isArchived, roomsEnabled },
  );
  const [picked, setPicked] = useState<Set<string> | null>(null);
  useLayoutEffect(() => { setPicked(null); }, [selected, active]);
  // 排除置顶快照、被裁掉的旧会话和 PR，提交时再按最新看板取摘要。
  const listed = new Set(list.flatMap(g => [
    ...g.items, ...Object.values(g.childrenByRoot || {}).flat(),
  ]).map(it => it.id));
  const selectable = new Set(pool.filter(it => listed.has(it.id) && it.kind !== "pr" && !it.id.startsWith("cc:")).map(it => it.id));
  const chosen = picked ? pool.filter(it => selectable.has(it.id) && picked.has(it.id)) : [];
  const { busy, actions } = useSessionBatch({
    pool, chosen, plainUnreadIds: picked ? plainUnreadIdsOf(pool) : [], picking: !!picked,
    finishPicking: () => setPicked(current => current === picked ? null : current),
    openMatter: id => {
      listOpen.value = false;
      navigate({ tab: "work", item: id, drawer: null, turn: null }, { via: WORK_SIDEBAR });
    },
  });
  function activate(it: WorkItem) {
    if (!picked) return onItem(it);
    if (busy || !selectable.has(it.id)) return;
    const next = new Set(picked);
    if (next.has(it.id)) next.delete(it.id);
    else next.add(it.id);
    setPicked(next);
  }
  return <>
    {(selectable.size > 0 || picked) && <div class="nx-mobile-pick" data-picking={!!picked}>
      <div>
        <span aria-live="polite">{picked && t("已选 {0} 个会话", chosen.length)}</span>
        <button type="button" class="nx-btn ghost" data-act="consult-select" aria-pressed={!!picked}
          disabled={busy} onClick={() => { closePeek(); setPicked(picked ? null : new Set()); }}>
          {t(picked ? "取消" : "多选")}
        </button>
      </div>
      {actions}
    </div>}
    <div role="status" aria-live="polite">
      {workStale.value && <div class="nx-rw-notice">{t("列表可能过期，正在重试：{0}", workStale.value)}</div>}
      {!board && <div class="nx-rw-loading">{workError.value ? t("看板暂时载入不了：{0}", workError.value) : t("正在载入…")}</div>}
    </div>
    {(board || item) && list.map((g) => {
      const open = groups[g.key] ?? (g.key !== "done" && g.key !== "pr");
      return <GroupBlock key={g.key} g={g} sel={selected} onOpen={activate} picking={picked ? { ids: picked, selectable, busy } : undefined} disclosure={{ open, toggle: () => onToggle(g.key, open) }} />;
    })}
  </>;
}
