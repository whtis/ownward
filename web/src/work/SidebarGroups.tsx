import { useEffect, useLayoutEffect, useState } from "preact/hooks";
import { afterFirstScreen } from "../first-screen.ts";
import { t } from "../i18n.ts";
import { pendingDecisions } from "../state/decisions.ts";
import { roomsLabEnabled } from "../state/labs.ts";
import { workError, workItems, workStale } from "../state/work.ts";
import type { WorkItem } from "../types.ts";
import { GroupBlock } from "./ListRows.tsx";
import { sidebarGroups } from "./sidebar-groups-model.ts";
import { isArchivedNow } from "../role-workspace/store.ts";
import { loadListAux, pinned } from "./task-actions.ts";
import { pendingRequestedAtMap, sidebarPendingProjection } from "./triage-model.ts";

export function SidebarGroups({ item, selected, onItem, savedGroups }: {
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
  const visibleItem = (it: WorkItem) => {
    const room = it.room || it.id.startsWith("room:");
    return (!room || roomsEnabled) && !isArchivedNow(room ? it.id : it.links?.sessionId || it.id, it.lastAt);
  };
  const reqAt = pendingRequestedAtMap(pendingDecisions.value);
  const project = sidebarPendingProjection(pendingDecisions.value);
  const list = sidebarGroups(
    (board?.items || []).filter(visibleItem).map(project),
    item && visibleItem(item) ? project(item) : null,
    pinned.value,
    reqAt,
    { isArchived: isArchivedNow, roomsEnabled },
  );
  return <>
    <div role="status" aria-live="polite">
      {workStale.value && <div class="nx-rw-notice">{t("列表可能过期，正在重试：{0}", workStale.value)}</div>}
      {!board && <div class="nx-rw-loading">{workError.value ? t("看板暂时载入不了：{0}", workError.value) : t("正在载入…")}</div>}
    </div>
    {(board || item) && list.map((g) => {
      const open = groups[g.key] ?? (g.key !== "done" && g.key !== "pr");
      return <GroupBlock key={g.key} g={g} sel={selected} onOpen={onItem} disclosure={{ open, toggle: () => onToggle(g.key, open) }} />;
    })}
  </>;
}
