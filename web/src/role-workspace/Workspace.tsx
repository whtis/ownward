// 工作区（DESIGN §7）：轨 | 按状态分组的工作列表 | 当前聊天 | 可关闭的角色事项。
// 右侧栏默认关、单独记开合（ownward-role-matters-open），换角色只跟着换内容、不自动打开；开合不进地址，所以不动当前任务、草稿和输入框。
// 宽屏且实际聊天空间够（≥480）时右栏占一列，否则是右侧浮层；窄屏同一时刻只留一个遮罩（左侧浮层打开时右栏暂时让位）。
import type { ComponentChildren } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { effect } from "@preact/signals";
import { modKey } from "../desktop-bridge.ts";
import { t } from "../i18n.ts";
import { afterFirstScreen } from "../first-screen.ts";
import { ObserveSidebar } from "../observe/ObserveSidebar.tsx";
import { loadListAux } from "../work/task-actions.ts";
import { isPhone } from "../viewport.ts";
import { navigate, route, WORK_SIDEBAR } from "../router.ts";
import { paletteOpen } from "../palette/hotkey.ts";
import { roles, loadRoles } from "../roles/store.ts";
import { roleUsable } from "../roles/model.ts";
import { assistantName } from "../state/assistant-name.ts";
import { closeDrawer, drawerOverlayMode, panelTab } from "../state/drawer.ts";
import { hideSidePane } from "../side-pane/signals.ts";
import { pendingDecisions } from "../state/decisions.ts";
import { CHAT_MIN_W, DRAWER_FIT_W, MATTERS_FIT_W, effectivePaneWidth, fitsRightColumn, shellRailFootprint } from "../state/panes.ts";
import { SplitHandle } from "../layout/SplitHandle.tsx";
import { closePeek, listOpen, mattersOpen, setMattersOpen, sidebarCollapsed, syncMattersPreference, toggleList, workItems } from "../state/work.ts";
import { topLayer } from "../a11y.ts";
import type { WorkItem } from "../types.ts";
import { paneKind } from "../new/route-kinds.ts";
import { keyboardPick } from "../new/picker-open.ts";
import type { SidebarGroups as MobileGroups } from "../work/SidebarGroups.tsx";
import { bucketOf, composeTarget, headlineOf } from "../work/list-model.ts";
import { RoleRow } from "./RoleRow.tsx";
import { WorkspaceChromeContext, type WorkspaceChrome } from "./chrome-context.ts";
import { ASSISTANT, UNASSIGNED, identityConfirmed, newWorkItem, ownerOf, roleId, workspaceRoles, workspaceSessions } from "./model.ts";
import { lazyPage } from "../lazy.tsx";
import type { RoleChat as RoleChatPane } from "./RoleChat.tsx";
import { archivedReady, isArchivedNow, loadArchivedIndex, loadRoleEntry, roleRecents, roleSessions, roleSummaries, type SessionListState } from "./store.ts";
import type { MattersPanelProps } from "./MattersPanel.tsx";
import type { RoleSessionsResponse } from "./types.ts";

// 桌面有自己的 SidebarMatters，只有窄屏才需要按状态分组的手机列表。
const SidebarGroups = lazyPage<Parameters<typeof MobileGroups>[0]>(
  () => import("../work/SidebarGroups.tsx").then(m => m.SidebarGroups), { inline: true });
const RoleChat = lazyPage<Parameters<typeof RoleChatPane>[0]>(() => import("./RoleChat.tsx").then((module) => module.RoleChat));
const wideSidebar = () => typeof matchMedia === "function" && matchMedia("(min-width: 1100px)").matches;
/** 最近记录只在「人打开一件事 / 归档」时写一次：跟着快捷切换那块按需加载，不占首屏。 */
const recents = () => import("./recents.ts");
/** 右栏内容（分段 / 搜索 / 行菜单 / 归档）默认关着：按需加载，栏壳（标题 / 关闭 / overlay）留在这里。 */
const MattersPanel = lazyPage<MattersPanelProps>(() => import("./MattersPanel.tsx").then((m) => m.MattersPanel), { quiet: true });
/** 旧版非 V4 壳的兜底轨宽（用于无外框单测）。 */
const RAIL_W = 70;

export function Workspace({ item, children, width, onResize, onResizeKey, desktopSidebar: v4Desktop }: {
  desktopSidebar: boolean;
  item: WorkItem | null; children: ComponentChildren; width: number;
  onResize: (event: PointerEvent) => void; onResizeKey: (event: KeyboardEvent) => void;
}) {
  const r = route.value, board = workItems.value;
  const observing = !!r.item?.startsWith("cc:");
  const [sidebarTab, setSidebarTab] = useState<"matters" | "observe">(observing ? "observe" : "matters");
  const [selectedRole, setRole] = useState(() => ownerOf(r.item, item) || ASSISTANT);
  const [sessionQuery, setSessionQuery] = useState("");
  const [archivedTab, setArchivedTab] = useState(false);
  const [wide, setWide] = useState(wideSidebar);
  const [viewportW, setViewportW] = useState(() => (typeof window !== "undefined" && window.innerWidth) || 1440);
  const previous = useRef(r.item);
  const sidebarScroll = useRef<HTMLDivElement>(null);
  const lastSidebarTop = useRef(0);
  const mobileGroups = useRef<Record<string, boolean>>({});
  const returnFocus = useRef<HTMLElement | null>(null);
  const entryRequest = useRef<AbortController | null>(null);
  const [entryStatus, setEntryStatus] = useState<{ key: string; error: string } | null>(null);
  const [entryHistory, setEntryHistory] = useState<{ id: string; data: RoleSessionsResponse } | null>(null);
  const scrollPositions = useRef<Record<string, number>>({});
  const layoutRef = useRef<HTMLDivElement>(null);
  const mattersToggle = useRef<HTMLButtonElement>(null), mattersSheet = useRef<HTMLDivElement>(null);
  const state = roleSessions.state.value, owner = ownerOf(r.item, item);
  const listState = state.key === selectedRole && state.query === sessionQuery && state.archived === archivedTab ? state : null;
  // 看板上的卡不认归档：归档只从列表隐藏，看板仍会有这张卡——按服务端同一判据剔掉，未归档栏才真的少一行。
  // 归档表还没拿到过（冷启动 / 读取失败）时不拿看板卡往未归档栏里补：未知不能当未归档（宁可用已确认的列表 truth）。
  // 当前选中项同理：中间聊天照常画（Item 自己读会话），但归档 truth 未确认时不把它并进未归档列表 / 数字里。
  const liveBoard = archivedReady.value ? (board?.items || []).filter((it) => !isArchivedNow(it.id, it.lastAt)) : [];
  const currentLive = archivedReady.value && item && !isArchivedNow(item.id, item.lastAt) ? item : null;
  const rows = workspaceSessions(selectedRole, listState ? state.items : [], liveBoard, currentLive, sessionQuery, !archivedTab);
  const allRoles = workspaceRoles(roles.value || [], roleSummaries.summaries.value, assistantName());
  if (!allRoles.some((role) => role.key === selectedRole)) allRoles.splice(allRoles.length - 1, 0, { key: selectedRole, name: item?.who?.roleName || roleId(selectedRole), historical: true });
  const selected = allRoles.find((role) => role.key === selectedRole)!;
  const mainTaskId = selected.role?.mainTaskId || selected.summary?.mainTaskId || rows.find(({ row }) => row?.kind === "role-main")?.item.id || "";
  const mainIdList = rows.filter(({ row }) => row?.kind === "role-main").map(({ item: entry }) => entry.id);
  // 「事项 · N」永远是未归档数：归档栏的结果不能把归档总数当成未归档数字。摘要 / 独立计数来自未归档、无搜索的全量视图。
  const fullState = roleSummaries.state.value, fullReady = fullState.key === selectedRole && fullState.loaded;
  // 身份确认：角色身份在（metadata / 未归档摘要），且主会话已确认（mainTaskId / role-main 行）或这个角色的未归档列表成功拉过一次。
  // 合法角色本来就没有主会话时不能永远当「信息没到」；已知主会话仍然绝不归档（下面按 id 再拦一次）。
  const identityReady = identityConfirmed({
    roleKnown: !!selected.role || !!selected.summary,
    mainKnown: !!mainTaskId || mainIdList.length > 0,
    listKnown: fullReady || (!archivedTab && !!listState?.loaded),
    unassigned: selectedRole === UNASSIGNED,
  });
  const independentRows = rows.filter(({ item: entry, row }) => entry.id !== mainTaskId && row?.kind !== "role-main");
  const countOf = (s: SessionListState | null, fallbackRows: number) =>
    s && s.loaded ? Math.max(fallbackRows, s.independentTotal ?? Math.max(0, s.total - (mainTaskId ? 1 : 0))) : fallbackRows;
  const unarchivedRows = archivedTab ? 0 : independentRows.length;
  const independentCount = selectedRole === ASSISTANT ? 0
    : Math.max(countOf(fullReady ? fullState : null, 0), countOf(archivedTab ? null : listState, unarchivedRows));
  // 拉失败又不吭声地摆 0 就是假报正常：面板关着时入口也把数字换成「—」并挂上错误说明。
  const countUnknown = archivedTab ? fullState.key === selectedRole && !!fullState.error && !fullState.loaded : !!listState && !!listState.error && !listState.loaded;
  const countText = countUnknown ? "—" : String(independentCount);
  // 归档栏头写自己的筛选数量，别拿未归档数冒充
  const filteredCount = listState && listState.loaded ? listState.independentTotal ?? listState.total : null;
  const summaryError = fullState.key === selectedRole ? fullState.error : "";
  const listError = listState?.error || summaryError;
  const listKnown = !!listState?.loaded || !!fullReady;
  const canCreate = selectedRole === ASSISTANT || selectedRole === UNASSIGNED || !!selected.role && roleUsable(selected.role);
  const phone = isPhone();
  const sidebarVisible = v4Desktop ? false : wide ? !sidebarCollapsed.value : listOpen.value || phone && !r.item;
  const shellRailW = v4Desktop ? shellRailFootprint(true, false) : RAIL_W;
  const innerLeftW = sidebarVisible && wide ? width : 0;
  const availableW = Math.max(0, viewportW - shellRailW - innerLeftW);
  const canDockRight = !phone && (v4Desktop || wide);
  const mattersColumn = canDockRight && fitsRightColumn(availableW, MATTERS_FIT_W, CHAT_MIN_W);
  const drawerDocked = canDockRight && fitsRightColumn(availableW, DRAWER_FIT_W, CHAT_MIN_W);
  // 窄屏同一时刻只留一个遮罩：左侧浮层打开时，右栏先让位（开合偏好不动，左栏关掉就回来）。
  const phoneList = phone && !r.item;
  const hasMatters = selectedRole !== ASSISTANT && !!(owner || r.item === "new:dir");
  // 键盘新建时，会抢走输入焦点的会话浮层只在这次草稿里让位。保留宽屏占列和开合偏好。
  const picked = keyboardPick.value === r;
  const [hiddenFor, setHiddenFor] = useState<typeof r | null>(null);
  const mattersVisible = hasMatters && mattersOpen.value && (mattersColumn || (!listOpen.value && !picked && hiddenFor !== r));
  const mattersOverlay = mattersVisible && !mattersColumn;
  const mattersW = effectivePaneWidth("matters", availableW, mattersOverlay);

  useLayoutEffect(() => {
    drawerOverlayMode.value = true;
    return () => { drawerOverlayMode.value = false; listOpen.value = false; closePeek(); entryRequest.current?.abort(); };
  }, []);
  useEffect(() => {
    const sidebar = matchMedia("(min-width: 1100px)");
    const syncSidebar = () => { setWide(sidebar.matches); listOpen.value = false; };
    sidebar.addEventListener?.("change", syncSidebar);
    return () => sidebar.removeEventListener?.("change", syncSidebar);
  }, []);
  // 右栏占列还是浮层按实际空间算：窗口改宽 / 左栏拖宽都要跟着重判，但不碰任务、草稿和开合偏好。
  useEffect(() => {
    const sync = () => setViewportW(window.innerWidth || 0);
    addEventListener("resize", sync);
    return () => removeEventListener("resize", sync);
  }, []);
  useEffect(() => { void loadRoles(); void loadArchivedIndex(); afterFirstScreen(() => void loadListAux()); }, []);
  // 刷新 / 从别的 tab 回来：沿用上次的开合（默认关）。放在挂载后，别覆盖本次会话里刚点的选择。
  useLayoutEffect(() => { syncMattersPreference(); }, []);
  useLayoutEffect(() => {
    if (!picked || keyboardPick.peek() !== r) return;
    keyboardPick.value = null;
    listOpen.value = false;
    if (!mattersColumn) setHiddenFor(r);
    // 正文与草稿已在本次提交中就绪。只交接一次，后续刷新不再抢焦点。
    const body = layoutRef.current?.querySelector<HTMLTextAreaElement>(".nx-draft textarea.nx-input, #nx-w-task");
    if (!body || body.disabled || document.activeElement !== document.body) return;
    body.focus();
    body.setSelectionRange(body.value.length, body.value.length);
  }, [picked, r, mattersColumn]);
  // Explicit URLs and deep links own role selection.
  useLayoutEffect(() => {
    if (previous.current !== r.item || r.tab !== "work") {
      entryRequest.current?.abort();
      setEntryStatus(null);
      const leaving = previous.current;
      if (leaving?.startsWith("role-chat:")) setEntryHistory((entry) => entry?.id === leaving ? null : entry);
      if (r.item) setSidebarTab(observing ? "observe" : "matters");
    }
    previous.current = r.item;
    const key = ownerOf(r.item, item);
    if (key) {
      if (key !== selectedRole) { setSessionQuery(""); setArchivedTab(false); }
      setRole(key);
    }
  }, [r.tab, r.item, item?.who?.roleId, item?.id]);
  useLayoutEffect(() => {
    if (route.value.tab === "work" && !route.value.item && !isPhone()) {
      navigate({ item: "assistant" }, { replace: true, fresh: true });
    }
  }, [r.tab, r.item, viewportW]);
  useLayoutEffect(() => {
    if (!phoneList) return;
    if (returnFocus.current?.isConnected) returnFocus.current.focus();
    else if (returnFocus.current) document.getElementById(`nx-rw-tab-${sidebarTab}`)?.focus();
    returnFocus.current = null;
  }, [phoneList, sidebarTab]);
  useLayoutEffect(() => {
    if (sidebarVisible && sidebarScroll.current) sidebarScroll.current.scrollTop = lastSidebarTop.current;
  }, [sidebarVisible]);
  const currentBucket = item ? bucketOf(item) : null;
  useEffect(() => {
    if (!sidebarVisible || sidebarTab !== "matters" || !r.item || r.item === "assistant" || r.item.startsWith("as:")) return;
    // 只滚左栏，不能把主区阅读位置一起带走。
    const box = sidebarScroll.current;
    const current = box?.querySelector<HTMLElement>('.nx-row[aria-current="true"]');
    if (!box || !current) return;
    const outer = box.getBoundingClientRect(), row = current.getBoundingClientRect();
    if (outer.height > 0 && (row.top < outer.top + 32 || row.bottom > outer.bottom)) {
      box.scrollTop += row.top - outer.top - 32;
    }
  }, [r.item, currentBucket, sidebarVisible, sidebarTab]);
  // 右栏列表按「当前角色 + 归档筛选」拉；未归档无搜索时 roleSessions 已同步 roleSummaries，仅在筛选/归档且摘要未就绪时补拉。
  // 快捷切换候选（roleRecents）按需在打开快捷菜单时由 QuickMenu 拉取，避免每次切角色多发一路请求。
  useEffect(() => { void roleSessions.load(selectedRole, sessionQuery, false, archivedTab); return () => roleSessions.cancel(); }, [selectedRole, sessionQuery, archivedTab]);
  useEffect(() => {
    if (!sessionQuery.trim() && !archivedTab) { roleSummaries.cancel(); return; }
    const cur = roleSummaries.state.value;
    if (cur.key === selectedRole && cur.loaded) return;
    void roleSummaries.load(selectedRole);
    return () => roleSummaries.cancel();
  }, [selectedRole, sessionQuery, archivedTab]);
  // 人主动打开一件事（左栏 / 右栏 / 快捷切换 / 深链）才升最近：路由换了事项记一次；后台刷新只改行状态，不动顺序。
  // 主会话身份（mainTaskId / role-main 行）用 ref 读：它们异步到位时不能再补记一次。
  const identity = useRef({ mainTaskId, mainIds: mainIdList });
  identity.current = { mainTaskId, mainIds: mainIdList };
  useEffect(() => {
    if (r.tab !== "work" || !r.item) return;
    const taskId = r.item;                       // 跨 await 用捕获的 id（r.item 是可变的 string|null）
    const key = ownerOf(taskId, item);
    if (!key?.startsWith("role:")) return;
    if (item?.kind !== "task" || item.id !== taskId) return;
    if (taskId === identity.current.mainTaskId || identity.current.mainIds.includes(taskId)) return;
    void recents().then((m) => m.visitRecent(roleId(key), taskId), () => {});
  }, [r.tab, r.item, item?.who?.roleId]);
  useEffect(() => {
    let ready = false, timer: ReturnType<typeof setTimeout> | undefined;
    // 候选与归档 truth 也一起刷（同角色新建任务 / 别处归档都要反映出来）；顺序仍由 MRU 决定，不重排。
    const invalidate = () => { clearTimeout(timer); timer = setTimeout(() => { if (!document.hidden) { void roleSessions.load(selectedRole, sessionQuery, false, archivedTab); if (sessionQuery.trim() || archivedTab) void roleSummaries.load(selectedRole); const rec = roleRecents.state.value; if (selectedRole !== ASSISTANT && rec.key === selectedRole && rec.loaded) void roleRecents.load(selectedRole); void loadArchivedIndex(); } }, 300); };
    const dispose = effect(() => { void workItems.value; void pendingDecisions.value; if (ready) invalidate(); ready = true; });
    const interval = setInterval(invalidate, 30_000), visible = () => { if (!document.hidden) invalidate(); };
    document.addEventListener("visibilitychange", visible);
    return () => { dispose(); clearTimeout(timer); clearInterval(interval); document.removeEventListener("visibilitychange", visible); };
  }, [selectedRole, sessionQuery, archivedTab]);
  // 窄屏右侧 sheet 是顶层弹层：Escape 只关它自己，先于全局返回（document capture，早于 shortcuts 的冒泡监听）。
  // 更上层的对话框（有 aria-modal / data-overlay 且排在 DOM 后面）先处理；输入框里的 Escape 同样先落到这里。
  useEffect(() => {
    if (!mattersOverlay) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.altKey || e.ctrlKey || e.metaKey || e.isComposing) return;
      const top = topLayer(document);
      if (top && top !== mattersSheet.current) return;
      // 行内「⋯」菜单开着：Esc 先关它（它自己的 capture 监听会处理），不连事项栏一起关
      if (mattersSheet.current?.querySelector(".nx-rw-row-acts")) return;
      e.preventDefault(); e.stopPropagation();
      closeMatters();
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [mattersOverlay]);

  function selectRole(key: string) {
    // 换角色才清搜索；同一角色里点事项 / 角标保留过滤条件，列表不跳。
    if (key !== selectedRole) { setSessionQuery(""); setArchivedTab(false); }
    setRole(key); listOpen.value = false;
  }
  function open(id: string, key = selectedRole, sidebar = false) {
    if (route.value.tab !== "work") return;
    entryRequest.current?.abort();
    setEntryStatus(null);
    closePeek();
    selectRole(key);
    navigate({ item: id, turn: null, drawer: null }, sidebar ? { via: WORK_SIDEBAR } : {});
  }
  function openFromSidebar(id: string, key?: string) {
    const active = document.activeElement;
    const focus = active?.closest(".nx-rowwrap")?.querySelector<HTMLElement>(".nx-row") || active?.closest<HTMLElement>("button, .nx-row");
    if (phoneList) returnFocus.current = focus?.closest("[data-work-sidebar]") ? focus : null;
    open(id, key, true);
  }
  async function chooseRole(key: string) {
    if (route.value.tab !== "work") return;
    entryRequest.current?.abort();
    const request = new AbortController();
    entryRequest.current = request;
    const origin = route.value.item;
    const stillHere = () => !request.signal.aborted && route.value.tab === "work" && route.value.item === origin;
    setEntryStatus({ key, error: "" });
    try {
      const id = roleId(key);
      const data = await loadRoleEntry(id, request.signal);
      if (!stillHere()) return;
      const active = data.roles.find((role) => role.roleId === id)?.activeTaskId;
      if (!active) setEntryHistory({ id: `role-chat:${id}`, data });
      open(active || `role-chat:${id}`, key);
    } catch (error) {
      if (stillHere()) setEntryStatus({ key, error: (error as Error).message });
    }
  }
  /** 点事项 / 角标只换中间聊天：不碰右栏开合（不为了露出选中行擅自把栏打开或关掉）。 */
  function openMatter(id: string, key = selectedRole) { open(id, key); }
  function openMatters() { if (panelTab.value !== null) closeDrawer(); hideSidePane(); setHiddenFor(null); setMattersOpen(true); if (!mattersColumn) listOpen.value = false; }
  // 关闭后等这一帧的卸载走完再把焦点还给入口；a11y 的入场/移除定时器都不会把它抢走。
  function closeMatters() { setMattersOpen(false); setTimeout(() => mattersToggle.current?.focus(), 0); }
  function toggleMattersPanel() { if (mattersVisible) closeMatters(); else openMatters(); }
  const entryNotice = entryStatus && (entryStatus.error
    ? <div class="nx-rw-notice" role="alert">{t("会话列表没拉到：{0}", entryStatus.error)} <button type="button" class="nx-link" onClick={() => void chooseRole(entryStatus.key)}>{t("重试")}</button></div>
    : <div class="nx-rw-loading" role="status">{t("正在载入…")}</div>);
  const isRolesManage = r.item === "roles" || r.item === "role:+new" || r.item === "role:new";
  const toolbarMinimal = r.item === "assistant" || r.item === "new:assistant" || !!r.item?.startsWith("new:consult:") || isRolesManage;
  const toolbarLabel = observing ? t("旁观") : r.item === "roles" ? t("角色") : isRolesManage ? t("新建角色") : selected.name;
  const unifiedSessionHeader = !!item && !!r.item && !paneKind(r.item) && composeTarget(item).kind === "session";
  const sidebarButton = !v4Desktop ? (
    <button type="button" class="nx-btn ghost nx-rw-sidebar-toggle" title={t("工作列表（{0}）", modKey("1"))} aria-label={t(sidebarVisible ? "收起工作侧栏" : "展开工作侧栏")} aria-expanded={sidebarVisible} aria-controls="nx-role-sidebar" onClick={toggleList}>
      <svg class="nx-ic" viewBox="0 0 20 20" aria-hidden="true"><rect x="3" y="3" width="14" height="14" rx="2"/><path d="M8 3v14"/></svg>
    </button>
  ) : null;
  const mattersControl = hasMatters ? (
    <>
      <button type="button" ref={mattersToggle} class="nx-btn sm ghost nx-rw-matters-toggle" data-on={mattersVisible ? "true" : undefined} data-error={listError ? "true" : undefined} aria-expanded={mattersVisible} aria-controls={mattersVisible ? "nx-role-matters" : undefined} title={listError ? t(listKnown ? "列表可能过期：{0}" : "会话列表没拉到：{0}", listError) : t("会话（{0}）", countText)} onClick={toggleMattersPanel}>
        <svg class="nx-ic" viewBox="0 0 20 20" aria-hidden="true"><path d="M7 5.5h9M7 10h9M7 14.5h9"/><path d="M3.8 5.5h.01M3.8 10h.01M3.8 14.5h.01"/></svg>
        <span class="nx-rw-matters-lbl">{t("会话")}</span>
        <span class="nx-rw-matters-sep" aria-hidden="true">·</span>
        <span class="nx-rw-matters-count" aria-label={countUnknown ? t("数量未知") : t("{0} 件", independentCount)}>{countText}</span>
      </button>
      {listError && <button type="button" class="nx-rw-matters-alert" data-state={listKnown ? "stale" : "failed"} title={listError} aria-label={t(listKnown ? "列表可能过期：{0}" : "会话列表没拉到：{0}", listError)} onClick={() => { void roleSessions.load(selectedRole, sessionQuery, false, archivedTab); if (sessionQuery.trim() || archivedTab) void roleSummaries.load(selectedRole); }}><span aria-hidden="true">!</span>{t(listKnown ? "可能过期" : "加载失败")} · {t("重试")}</button>}
    </>
  ) : null;
  const roleCrumb = selectedRole !== ASSISTANT && selectedRole !== UNASSIGNED && owner === selectedRole
    ? { label: selected.name, historical: selected.role?.status === "archived" || selected.historical, onOpen: () => open(`role-chat:${roleId(selectedRole)}`, selectedRole) }
    : null;
  const chrome: WorkspaceChrome | null = unifiedSessionHeader ? { sidebarButton, roleCrumb, mattersControl, drawerDocked, stageWidth: availableW } : null;
  return (
    <div ref={layoutRef} class="nx-role-layout" style={`--nx-matters-w:${mattersW}px`} data-sidebar-collapsed={!sidebarVisible ? "true" : undefined} data-matters-open={mattersVisible ? "true" : undefined} data-matters-mode={mattersColumn ? "column" : "overlay"}>
      {!v4Desktop && <aside class="nx-list nx-role-list" id="nx-role-sidebar" aria-label={t("工作列表")} data-work-sidebar>
        <div class="nx-rw-sidebar-head">
          <strong>{t("工作")}</strong>
          <button type="button" class="nx-icon-btn" data-act="open-search" aria-label={t("搜索全部工作")} title={t("搜索与命令（{0}）", modKey("K"))} onClick={() => { listOpen.value = false; paletteOpen.value = true; }}><svg class="nx-ic" viewBox="0 0 20 20" aria-hidden="true"><circle cx="8.5" cy="8.5" r="5.5" /><path d="m13 13 4 4" /></svg></button>
          <button type="button" class="nx-icon-btn nx-rw-sidebar-toggle nx-rw-sidebar-close" aria-label={t("收起工作侧栏")} aria-expanded={sidebarVisible} aria-controls="nx-role-sidebar" onClick={toggleList}>×</button>
        </div>
        <div class="nx-rw-assistant">
          <RoleRow role={allRoles[0]!} selected={owner === ASSISTANT} onClick={() => openFromSidebar("assistant", ASSISTANT)} onAttention={(id) => openFromSidebar(id, ASSISTANT)} />
        </div>
        <div class="nx-panel-tabs nx-rw-sidebar-tabs" role="tablist" aria-label={t("工作列表")} onKeyDown={(event) => {
          const next = event.key === "Home" ? "matters" : event.key === "End" ? "observe"
            : event.key === "ArrowLeft" || event.key === "ArrowRight" ? (sidebarTab === "matters" ? "observe" : "matters") : null;
          if (!next) return;
          event.preventDefault();
          closePeek(); setSidebarTab(next);
          event.currentTarget.querySelector<HTMLButtonElement>(`#nx-rw-tab-${next}`)?.focus();
        }}>
          {(["matters", "observe"] as const).map((tab) => <button key={tab} type="button" class="nx-ptab" role="tab" id={`nx-rw-tab-${tab}`} aria-controls={`nx-rw-pane-${tab}`} aria-selected={sidebarTab === tab} tabIndex={sidebarTab === tab ? 0 : -1} onClick={() => { closePeek(); setSidebarTab(tab); }}>{t(tab === "matters" ? "会话" : "旁观")}</button>)}
        </div>
        <div class="nx-list-scroll nx-rw-work-scroll" role="tabpanel" id="nx-rw-pane-matters" aria-labelledby="nx-rw-tab-matters" hidden={sidebarTab !== "matters"} ref={sidebarScroll} onScroll={(e) => { lastSidebarTop.current = e.currentTarget.scrollTop; }}>
          <SidebarGroups item={item} selected={r.item} onItem={(it) => openFromSidebar(it.id, ownerOf(it.id, it) || UNASSIGNED)}
            active={sidebarVisible && sidebarTab === "matters"} savedGroups={mobileGroups} />
        </div>
        <div class="nx-list-scroll" role="tabpanel" id="nx-rw-pane-observe" aria-labelledby="nx-rw-tab-observe" hidden={sidebarTab !== "observe"}>
          <ObserveSidebar selected={r.item} visible={sidebarVisible && sidebarTab === "observe"} onOpen={(id) => openFromSidebar(id, ASSISTANT)} />
        </div>
      </aside>}
      {!v4Desktop && <div class="nx-list-resize" role="separator" aria-label={t("调整列表宽度")} aria-orientation="vertical" aria-valuenow={width} aria-valuemin={240} aria-valuemax={400} tabIndex={0} onPointerDown={onResize} onKeyDown={onResizeKey} />}
      <div class="nx-rw-center">
        {!unifiedSessionHeader && (
          <div class="nx-rw-toolbar" data-minimal={toolbarMinimal ? "true" : undefined}>
            {sidebarButton}
            {r.item?.startsWith("as:")
              ? <span>{selected.name}{item ? ` › ${headlineOf(item)}` : ""}</span>
              : <span>{roleCrumb && !isRolesManage && !observing && !r.item?.startsWith("role-chat:")
                ? <button type="button" class="nx-link nx-rw-crumb-home" data-act="crumb-role" onClick={roleCrumb.onOpen}>{roleCrumb.label}</button>
                : toolbarLabel}{!isRolesManage && item && owner === selectedRole && item.id !== mainTaskId && item.kind === "task" ? ` › ${headlineOf(item)}` : ""}{!observing && !isRolesManage && (selected.role?.status === "archived" || selected.historical) ? ` · ${t("历史角色")}` : ""}</span>}
            {r.item?.startsWith("as:") && <button type="button" class="nx-btn sm ghost" data-act="new-conversation" onClick={() => navigate({ item: "assistant", turn: null, drawer: null })}>{t("新建会话")}</button>}
            {mattersControl}
          </div>
        )}
        {entryNotice}
        <WorkspaceChromeContext.Provider value={chrome}>
          {r.item?.startsWith("role-chat:")
            ? <RoleChat key={r.item} itemId={r.item} initial={entryHistory?.id === r.item ? entryHistory.data : undefined} />
            : children}
        </WorkspaceChromeContext.Provider>
      </div>
      {mattersVisible && !phone && (
        <SplitHandle
          pane="matters"
          side="right"
          label={t("调整会话栏宽度")}
          value={mattersW}
          cssVar="--nx-matters-w"
          targetRef={layoutRef}
          containerWidth={() => layoutRef.current?.getBoundingClientRect().width || availableW}
          overlay={mattersOverlay}
        />
      )}
      {mattersVisible && <div ref={mattersSheet} class="nx-rw-aside" id="nx-role-matters" role={mattersOverlay ? "dialog" : "complementary"} aria-modal={mattersOverlay ? "true" : undefined} data-overlay={mattersOverlay ? "true" : undefined} aria-label={t("{0}的会话", selected.name)}>
        <div class="nx-rw-aside-head"><div class="nx-rw-aside-title"><strong>{selected.name}</strong><span class="nx-rw-count" title={t(archivedTab ? "已归档会话数" : "未归档会话数")}>{t(archivedTab ? "已归档" : "会话")} · {filteredCount === null ? "—" : filteredCount}</span></div><button type="button" class="nx-icon-btn nx-rw-aside-close" aria-label={t("关闭会话栏")} title={t("关闭会话栏")} onClick={closeMatters}>×</button></div>
        <MattersPanel roleKey={selectedRole} archivedTab={archivedTab} query={sessionQuery} butler={selectedRole === ASSISTANT}
          rows={independentRows} listState={listState} mainTaskId={mainTaskId} mainIds={mainIdList} identityReady={identityReady}
          canCreate={canCreate} currentIds={[r.item || "", item?.links?.sessionId || ""].filter(Boolean)} initialScroll={scrollPositions.current[selectedRole] || 0}
          onTab={(v) => { setArchivedTab(v); }} onQuery={setSessionQuery} onOpen={(id) => openMatter(id)}
          onNew={() => openMatter(newWorkItem(selectedRole))} onScrollTop={(top) => { scrollPositions.current[selectedRole] = top; }} />
      </div>}
      {mattersOverlay && <button type="button" class="nx-rw-matters-backdrop" aria-label={t("关闭会话栏")} onClick={closeMatters} />}
    </div>
  );
}
