// 右侧事项栏的内容（按需加载的 chunk；面板默认关着，这一块不该占首屏预算）。
// Workspace 保留栏壳：标题 / 关闭 / overlay 与焦点管理；这里只管分段、搜索、行、行内菜单、归档与分页。
// 归档身份与运行状态在动作入口再核一次（渲染时的 disabled 挡不住重试和异步晚到）。
import { useEffect, useRef, useState } from "preact/hooks";
import { topLayer } from "../a11y.ts";
import { t } from "../i18n.ts";
import { pendingDecisions } from "../state/decisions.ts";
import { refreshWork } from "../state/work.ts";
import type { WorkItem } from "../types.ts";
import { SessionRow } from "./SessionRow.tsx";
import { archiveBlocked, type ArchiveBlock } from "./model.ts";
import { dropRecent } from "./recents.ts";
import { archiveMatter, archivedError, loadArchivedIndex, reloadRoleViews, roleSessions, type SessionListState } from "./store.ts";
import type { RoleSession, WorkspaceSession } from "./types.ts";

export interface MattersPanelProps {
  roleKey: string; archivedTab: boolean; query: string; butler: boolean;
  rows: WorkspaceSession[]; listState: SessionListState | null;
  mainTaskId: string; mainIds: readonly string[]; identityReady: boolean;
  canCreate: boolean; currentIds: readonly string[];
  initialScroll: number;
  onTab: (archived: boolean) => void; onQuery: (query: string) => void;
  onOpen: (id: string) => void; onNew: () => void; onScrollTop: (top: number) => void;
}

export function MattersPanel(props: MattersPanelProps) {
  const { roleKey, archivedTab, query, rows, listState, mainTaskId, identityReady } = props;
  const [busy, setBusy] = useState(""), [error, setError] = useState<{ id: string; restore: boolean; msg: string } | null>(null);
  const archiving = useRef(new Set<string>());
  const scroll = useRef<HTMLDivElement>(null);
  // 面板不按角色 / 筛选 remount（只换 props）：晚回的归档结果不能写进另一个角色 / 另一栏的错误、行、计数
  const alive = useRef(true), scopeRef = useRef({ roleKey, archivedTab });
  scopeRef.current = { roleKey, archivedTab };
  useEffect(() => () => { alive.current = false; }, []);
  const hasPendingFor = (id: string) => pendingDecisions.value.some((d) => d.state === "pending" && (d.taskId === id || d.sessionId === id));
  // 关掉再打开沿用这一栏上次的滚动位置（Workspace 按角色记）
  useEffect(() => { if (scroll.current) scroll.current.scrollTop = props.initialScroll || 0; }, []);
  useEffect(() => { setError(null); setBusy(""); }, [roleKey, archivedTab]);

  async function doArchive(id: string, restore: boolean) {
    if (archiving.current.has(id)) return;
    const scope = { key: roleKey, archived: archivedTab };
    const entry = rows.find(({ item: e }) => e.id === id)?.item;
    const row = listState?.items.find((r) => r.id === id);
    // 逐任务的身份：列表里有这一行（kind 已知）才算确认；只有看板卡时，必须已经知道主会话才能排除它是主会话
    const taskKnown = identityReady && (!!row || !!mainTaskId || props.mainIds.length > 0);
    const refuse = (msg: string) => setError({ id, restore, msg });
    if (!entry) return refuse(t("这个会话现在不在这栏里，刷新后再试"));
    if (!restore) {
      if (!taskKnown) return refuse(t("还没确认这个会话的身份，先别归档"));
      if (id === mainTaskId || props.mainIds.includes(id)) return refuse(t("角色聊天不能归档"));
      const why = archiveBlocked(row, entry, hasPendingFor(id));
      if (why) return refuse(why === "pending" ? t("有请求等你处理，先处理再归档") : why === "running" ? t("这一轮还在跑，结束后再归档") : t("角色聊天不能归档"));
    }
    archiving.current.add(id);
    setBusy(id); setError(null);
    const r = await archiveMatter(id, restore);
    archiving.current.delete(id);
    const same = alive.current && scopeRef.current.roleKey === scope.key && scopeRef.current.archivedTab === scope.archived;
    if (!r.ok) {
      if (same) { setBusy(""); refuse(r.msg); }
      return;
    }
    // 成功：mutation 已经落库——刷新当前界面 truth（当前筛选 / 最近候选 / 摘要 / 全局列表），但不写别的角色 / 筛选的错误与行
    if (!restore && roleKey.startsWith("role:")) dropRecent(roleKey.slice(5), id);
    const st = roleSessions.state.value;
    if (st.key === scope.key && st.archived === scope.archived && st.items.some((row) => row.id === id)) {
      roleSessions.state.value = { ...st, items: st.items.filter((row) => row.id !== id), total: Math.max(0, st.total - 1),
        ...(st.independentTotal !== undefined ? { independentTotal: Math.max(0, st.independentTotal - 1) } : {}) };
    }
    reloadRoleViews();
    void refreshWork();
    if (same) setBusy("");
  }

  return (
    <>
      {!props.butler && <div class="nx-rw-tabs" role="tablist" aria-label={t("会话范围")}>
        <button type="button" role="tab" aria-selected={!archivedTab} data-on={!archivedTab ? "true" : undefined} onClick={() => props.onTab(false)}>{t("未归档")}</button>
        <button type="button" role="tab" aria-selected={archivedTab} data-on={archivedTab ? "true" : undefined} onClick={() => props.onTab(true)}>{t("已归档")}</button>
      </div>}
      {!props.butler && <div class="nx-rw-aside-tools">
        <label class="nx-rw-search"><input type="search" value={query} placeholder={t(archivedTab ? "搜索已归档会话" : "搜索会话")} aria-label={t("搜索这个角色的会话")} onInput={(e) => props.onQuery(e.currentTarget.value)} /></label>
        <button type="button" class="nx-btn sm" aria-label={t("新建会话")} title={props.canCreate ? t("为这个角色新建会话") : t("这个角色已归档或暂时不能派发任务")} disabled={!props.canCreate} onClick={props.onNew}>＋ {t("新建")}</button>
      </div>}
      {error && <div class="nx-rw-notice" role="alert">{t(error.restore ? "恢复失败：{0}" : "归档失败：{0}", error.msg)}<button type="button" class="nx-link" disabled={busy === error.id} onClick={() => void doArchive(error.id, error.restore)}>{t("重试")}</button></div>}
      {archivedError.value && <div class="nx-rw-notice" role="status">{t("归档状态没拉到：{0}", archivedError.value)}<button type="button" class="nx-link" onClick={() => void loadArchivedIndex(true)}>{t("重试")}</button></div>}
      {listState && listState.error && <div class="nx-rw-notice" role="status">{listState.loaded ? t("列表可能过期：{0}", listState.error) : t("会话列表没拉到：{0}", listState.error)}<button type="button" class="nx-link" onClick={() => void roleSessions.load(roleKey, query, false, archivedTab)}>{t("重试")}</button></div>}
      <div class="nx-rw-session-scroll" ref={scroll} data-nav-list onScroll={() => props.onScrollTop(scroll.current?.scrollTop || 0)}>
        {listState && listState.loading && !listState.loaded && <div class="nx-rw-loading" role="status">{t("正在载入…")}</div>}
        {listState && listState.loading && listState.loaded && <div class="nx-rw-loading" role="status">{t("正在更新…")}</div>}
        {rows.map(({ item: entry, row }) => (
          <MatterRow key={entry.id} entry={entry} row={row} current={props.currentIds.includes(entry.id)}
            archived={archivedTab} busy={busy === entry.id}
            blocked={archivedTab ? "" : archiveBlocked(row, entry, hasPendingFor(entry.id), identityReady && (!!row || !!mainTaskId || props.mainIds.length > 0))}
            error={error?.id === entry.id ? error.msg : ""}
            onOpen={() => props.onOpen(entry.id)} onAction={() => void doArchive(entry.id, archivedTab)} />
        ))}
        {!rows.length && listState && listState.loaded && !listState.loading && !listState.error && <div class="nx-state">{t(props.butler ? "大管家没有单独的会话，直接交代事情就行" : query ? "没有匹配的会话" : archivedTab ? "还没有已归档的会话" : "还没有会话")}</div>}
        {listState && listState.nextCursor && <button type="button" class="nx-btn ghost nx-rw-load-more" disabled={listState.loading || listState.loadingMore} onClick={() => void roleSessions.load(roleKey, query, true, archivedTab)}>{t(listState.loadingMore ? "正在载入…" : "更早的会话")}</button>}
      </div>
    </>
  );
}

/** 一行：点整行打开；右侧「⋯」是轻量菜单（归档 / 恢复），和行按钮平级，不嵌套 button。 */
function MatterRow({ entry, row, current, archived, blocked, busy, error, onOpen, onAction }: {
  entry: WorkItem; row?: RoleSession; current: boolean; archived: boolean; blocked: ArchiveBlock; busy: boolean; error: string;
  onOpen: () => void; onAction: () => void;
}) {
  const [menu, setMenu] = useState(false);
  const more = useRef<HTMLButtonElement>(null), pop = useRef<HTMLDivElement>(null);
  const why = blocked === "running" ? t("这一轮还在跑，结束后再归档")
    : blocked === "pending" ? t("有请求等你处理，先处理再归档")
    : blocked === "identity" ? t("还没确认这个会话的身份，先别归档")
    : blocked === "main" ? t("角色聊天不能归档") : "";
  // 轻量菜单：点外部关、Esc 只关这一层并回焦「⋯」（不关事项栏、不返回上一页）
  useEffect(() => {
    if (!menu) return;
    const onDown = (e: PointerEvent) => { if (!pop.current?.contains(e.target as Node) && !more.current?.contains(e.target as Node)) setMenu(false); };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.altKey || e.ctrlKey || e.metaKey || e.isComposing) return;
      const top = topLayer(document);
      if (top && !top.contains(pop.current)) return;   // 更上层的弹层（过程面板 / 对话框）先处理
      e.preventDefault(); e.stopPropagation();
      setMenu(false); more.current?.focus();
    };
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("keydown", onKey, true);
    return () => { document.removeEventListener("pointerdown", onDown, true); document.removeEventListener("keydown", onKey, true); };
  }, [menu]);
  useEffect(() => { if (menu) pop.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus(); }, [menu]);
  return (
    <div class="nx-rw-session-row" data-on={current ? "true" : undefined} data-menu={menu ? "true" : undefined}>
      <SessionRow entry={{ item: entry, row }} current={current} selected={current} onOpen={onOpen} />
      <button ref={more} type="button" class="nx-rw-row-more" aria-label={t("会话操作")} aria-haspopup="menu" aria-expanded={menu} title={t("归档或恢复")} onClick={() => setMenu(!menu)}>⋯</button>
      {menu && <div ref={pop} class="nx-rw-row-acts" role="menu" aria-label={t("会话操作")}>
        <button type="button" role="menuitem" disabled={busy || !!blocked} title={why || t(archived ? "恢复到未归档" : "从列表隐藏，对话保留")} onClick={onAction}>
          {t(busy ? "正在处理…" : archived ? "恢复会话" : "归档会话")}
        </button>
        {why && <span class="nx-rw-row-why">{why}</span>}
        {error && <span class="nx-rw-row-why" role="alert">{error}</span>}
      </div>}
    </div>
  );
}
