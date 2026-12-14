// V4 自适应单侧栏外壳：
// - 会话现场（TIS.ME 主对话 / 具体事项会话）：左侧始终保持 248px 统一宽栏（品牌 + 5 个清晰一级入口 + 原地二级折叠事项分组与视角轻切换 + 底部引擎与设置），切换事项与翻找历史全程稳定双栏不横跳；
// - 自带目录页（今日 / 角色与记忆 / 笔记库 / 来源 / 设置）：左侧自动收窄为 56px 图标轨（可点 » 临时浮出宽栏），绝不双宽栏或左右复读列表；
// - 手机（≤ 640）：底栏三项 + 右下 48px 新建浮钮 + 右上「⋯」菜单。
import { pendingDecisions } from "./state/decisions.ts";
import { effect } from "@preact/signals";
import type { ComponentChildren, JSX } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { postResult } from "./api.ts";
import { backPlace, closeCalendarDetail, closeRoleHistory, goBack, navigate, preferredLibTab, route, TODAY_CALENDAR, whence, type Tab } from "./router.ts";
import { daemonState, live, loadError } from "./state.ts";
import { assistantName, DEFAULT_ASSISTANT_NAME, setAssistantName } from "./state/assistant-name.ts";
import { visibleWorkItems } from "./state/labs.ts";
import { t } from "./i18n.ts";
import { closePeek, listOpen, mattersOpen, peekItem, setMattersOpen, setSidebarScope, sidebarArchiveOpen, sidebarScope, toggleGroupMode, toggleList, togglePeek, workItems } from "./state/work.ts";
import type { SidebarMattersProps } from "./work/SidebarMatters.tsx";
import { isRep, needsYouCount, type WorkItemX } from "./work/needs-you.ts";
import { toast, toastNow } from "./state/toast.ts";
import { localFileModal, textDialog } from "./work/text-state.ts";
import { MoreMenu } from "./MoreMenu.tsx";
import { closePicker, openPicker, pickerOpen } from "./new/picker-state.ts";
import { paneKind } from "./new/route-kinds.ts";
import { LazyPage, preloadPage } from "./pages.tsx";
import { bindPaletteHotkey, paletteHooks, paletteOpen } from "./palette/hotkey.ts";
import { NotifyHost } from "./notify/NotifyHost.tsx";
import { startNotify } from "./notify/notify.ts";
import { lazyPage } from "./lazy.tsx";
import { afterFirstScreen, firstScreenDone } from "./first-screen.ts";
import { adjacentTabs } from "./route.ts";
import { bindA11y } from "./a11y.ts";
import { bindViewport, isPhone } from "./viewport.ts";
import { bindShortcuts, shortcutsOpen } from "./shortcuts.ts";
import { closeDrawer, panelOpen } from "./state/drawer.ts";
import { effectivePaneWidth, railCollapsed, setRailCollapsed, toggleRailCollapsed } from "./state/panes.ts";
import { hideSidePane, registerSidePaneBeforeOpen, sidePaneCount, sidePaneOpen, toggleSidePane } from "./side-pane/signals.ts";
import type { SidePaneHostProps } from "./side-pane/SidePane.tsx";
import type { SplitHandleProps } from "./layout/SplitHandle.tsx";
import { desktopBridge, isRemoteDesktopClient, modKey, openDesktopConnectionSettings } from "./desktop-bridge.ts";
import { pinnedViews, refreshPinnedViews, viewIconPath } from "./state/pinned-views.ts";

const ActiveEnginePill = lazyPage<{ slim?: boolean }>(() => import("./ActiveEnginePill.tsx").then((m) => m.ActiveEnginePill), { quiet: true });
const QuotaBars = lazyPage(() => import("./work/meters.tsx").then((m) => m.QuotaBars), { quiet: true });
const UpdatePill = lazyPage<{ slim?: boolean }>(() => import("./UpdatePill.tsx").then((m) => m.UpdatePill), { quiet: true });
const ImportProgress = lazyPage(() => import("./onboarding/ImportProgress.tsx").then((m) => m.ImportProgress), { quiet: true });
const TextDialog = lazyPage(() => import("./work/TextDialog.tsx").then((m) => m.TextDialog), { quiet: true });
const RailSplitHandle = lazyPage<SplitHandleProps>(() => import("./layout/SplitHandle.tsx").then((m) => m.SplitHandle), { quiet: true });
const SidePaneHost = lazyPage<SidePaneHostProps>(() => import("./side-pane/SidePane.tsx").then((m) => m.SidePaneHost), { quiet: true });

const WorkPage = lazyPage<{ desktopSidebar: boolean }>(() => import("./work/WorkPage.tsx").then((m) => m.WorkPage));
const SidebarMatters = lazyPage<SidebarMattersProps>(() => import("./work/SidebarMatters.tsx").then((m) => m.SidebarMatters), { inline: true });
effect(() => { if (pickerOpen.value) WorkPage.preload(); if (route.value.tab === "work" && !isPhone()) SidebarMatters.preload(); });
const RolesPage = lazyPage(() => import("./role-workspace/RolesPage.tsx").then((m) => m.RolesPage));
const LibraryPage = lazyPage(() => import("./library/LibraryPage.tsx").then((m) => m.LibraryPage));

const PRELOAD: Partial<Record<Tab, () => void>> = {
  work: () => WorkPage.preload(), today: () => preloadPage("today"), plugins: () => preloadPage("plugins"), settings: () => preloadPage("settings"),
  roles: () => RolesPage.preload(), notes: () => LibraryPage.preload(),
};
function prefetchNeighbors(tab: Tab) {
  const idle = (fn: () => void) => { const ric = (globalThis as { requestIdleCallback?: (f: () => void, o?: { timeout: number }) => void }).requestIdleCallback; if (ric) ric(fn, { timeout: 2_000 }); else setTimeout(fn, 200); };
  afterFirstScreen(() => idle(() => { for (const n of adjacentTabs(tab)) PRELOAD[n]?.(); preloadPage("palette"); NewPicker.preload(); }));
}

const NewPicker = lazyPage(() => import("./new/NewPicker.tsx").then((m) => m.NewPicker), { quiet: true, dialog: closePicker });
const ShortcutsDialog = lazyPage(() => import("./ShortcutsDialog.tsx").then((m) => m.ShortcutsDialog), { quiet: true, dialog: () => { shortcutsOpen.value = false; } });

const NavIc = ({ children }: { children: ComponentChildren }) => <svg class="nx-nav-ic" viewBox="0 0 20 20" aria-hidden="true">{children}</svg>;
const CHAT_IC = <path d="M4 4.5h12v8.8H8.4L4 16.5z" />;
const ICON: Record<Tab | "chat", JSX.Element> = {
  work: CHAT_IC,
  today: <><rect x="3.2" y="4.2" width="13.6" height="12.6" rx="2.2" /><path d="M3.2 8.2h13.6M7 2.8v2.6M13 2.8v2.6" /></>,
  roles: <><circle cx="8" cy="6.4" r="2.6" /><path d="M2.8 16v-1.2a5.2 4.1 0 0 1 10.4 0V16m.2-11.8a2.5 2.5 0 0 1 0 4.8m1.8 2a3.8 3.8 0 0 1 2 3.3V16" /></>,
  notes: <><path d="M4.2 4.5a2 2 0 0 1 2-1.7h4.2v13.4H6.2a2 2 0 0 0-2 1.6z" /><path d="M15.8 4.5a2 2 0 0 0-2-1.7h-3.4v13.4h3.4a2 2 0 0 1 2 1.6z" /></>,
  plugins: <><rect x="3.2" y="3.2" width="5.8" height="5.8" rx="1.4" /><rect x="11" y="3.2" width="5.8" height="5.8" rx="1.4" /><rect x="3.2" y="11" width="5.8" height="5.8" rx="1.4" /><path d="M13.9 11.2v5.4M11.2 13.9h5.4" /></>,
  settings: <><circle cx="10" cy="10" r="2.5" /><path d="M10 2.8v2.3M10 14.9v2.3M2.8 10h2.3M14.9 10h2.3M5 5l1.6 1.6M13.4 13.4 15 15M5 15l1.6-1.6M13.4 6.6 15 5" /></>,
  chat: CHAT_IC,
};

const LABEL: Record<Tab, string> = {
  work: "主对话", today: "今日", roles: "角色与记忆", notes: "资料库", plugins: "插件", settings: "系统设置",
};
const SHORT_LABEL: Record<Tab, string> = {
  work: "对话", today: "今日", roles: "角色", notes: "资料库", plugins: "插件", settings: "设置",
};
const PRIMARY_TABS: readonly Tab[] = ["work", "today", "roles", "notes", "plugins"];
const WIDE_NAV_TABS = PRIMARY_TABS.slice(1);
const KEY_HINT: Record<Tab, string> = { work: "1", today: "2", roles: "3", notes: "4", plugins: "5", settings: "6" };

const needsYou = () => needsYouCount(visibleWorkItems(workItems.value?.items as WorkItemX[] | undefined), pendingDecisions.value);
const deskActiveCount = () =>
  workItems.value?.deskActiveCount
  ?? visibleWorkItems(workItems.value?.items as WorkItemX[] | undefined).filter((it) => it.kind !== "pr" && (!it.automated || it.column === "needs-you") && isRep(it) && (!it.collaboration || it.collaboration.rootTaskId === it.id)).length;

function goTab(tab: Tab, after?: () => void) {
  after?.();
  if (tab === "work") {
    if (route.value.tab === "work" && route.value.item === "assistant") {
      whence.value = null;
      history.replaceState(null, "", location.pathname + "?tab=work&item=assistant");
    } else {
      navigate({ tab: "work", item: "assistant", drawer: null, turn: null }, { fresh: true });
    }
    dispatchEvent(new CustomEvent("nx-assistant-home"));
  }
  else if (tab === "today") navigate({ tab: "today", todayView: null });
  else if (tab === "roles") navigate({ tab: "roles", item: null });
  else if (tab === "notes") {
    (globalThis as { __owBareLib?: boolean }).__owBareLib = true;
    navigate({ tab, libraryTab: preferredLibTab(), shareId: null, path: null });
  }
  else if (tab === "plugins") navigate({ tab: "plugins", item: null });
  else navigate({ tab });
}

function NewShortcut() {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "n" && e.key !== "N") return;
      if (e.metaKey || e.ctrlKey || e.altKey || e.isComposing || pickerOpen.value) return;
      const el = e.target as HTMLElement | null;
      if (el?.closest?.("input,textarea,select,[contenteditable],dialog,[role='dialog']")) return;
      e.preventDefault(); openPicker();
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, []);
  return null;
}

function BrandBar({ onClose, onCollapse }: { onClose?: () => void; onCollapse?: () => void }) {
  const staging = daemonState.value?.staging === true;
  const remote = isRemoteDesktopClient();
  const desk = remote ? desktopBridge() : null;
  const remoteLabel = remote ? (desk?.serverLabel || t("远程")) : "";
  return (
    <div class="nx-sb-brand">
      <div class="nx-sb-brand-id">
        <img class="nx-sb-shiba" src="/icon.svg" alt="" width="22" height="22" aria-hidden="true" />
        <span class="nx-sb-name">Ownward</span>
        {staging ? <em class="nx-staging">{t("预发布")}</em> : !remote ? <span class="nx-sb-ver">v4</span> : null}
        {remote && (
          <button
            type="button"
            class="nx-sb-remote"
            data-act="open-connection-settings"
            title={t("远程主机：{0}（点击切换）", desk?.serverOrigin || remoteLabel)}
            onClick={openDesktopConnectionSettings}
          >
            <span class="nx-sb-remote-dot" aria-hidden="true" />
            <span>{remoteLabel}</span>
          </button>
        )}
      </div>
      <div class="nx-sb-brand-acts">
        <button type="button" class="nx-sb-icbtn" title={t("搜索与命令（{0}）", modKey("K"))} aria-label={t("搜索")} onClick={() => { onClose?.(); paletteOpen.value = true; }}>
          <NavIc><circle cx="8.8" cy="8.8" r="5.2" /><path d="m13 13 3.8 3.8" /></NavIc>
        </button>
        <button type="button" class="nx-sb-icbtn nx-new-btn" title={t("新建（N）")} aria-label={t("新建")} aria-keyshortcuts="N" aria-haspopup="dialog" onClick={() => { onClose?.(); openPicker(); }}>
          <NavIc><path d="M10 4.2v11.6M4.2 10h11.6" /></NavIc>
        </button>
        {onCollapse && (
          <button type="button" class="nx-sb-icbtn" data-act="collapse-rail" title={t("收起侧栏（{0}）", modKey("1"))} aria-label={t("收起侧栏")} onClick={onCollapse}>
            <NavIc><rect x="3" y="4" width="14" height="12" rx="2" /><path d="M8 4v12" /></NavIc>
          </button>
        )}
        {onClose && (
          <button type="button" class="nx-sb-icbtn" title={t("收起导航")} aria-label={t("收起导航")} onClick={onClose}>
            <NavIc><path d="m12.5 5-5 5 5 5" /></NavIc>
          </button>
        )}
      </div>
    </div>
  );
}

function ButlerNavRow({ onNavigate }: { onNavigate?: () => void }) {
  const r = route.value;
  const on = r.tab === "work" && (r.item === "assistant" || !r.item);
  const name = assistantName();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);

  async function save() {
    const next = draft.replace(/\s+/g, " ").trim().slice(0, 40);
    if (!next || next === name) { setEditing(false); return; }
    setBusy(true);
    const res = await postResult<{ assistantName?: string; msg?: string }>("/api/assistant/name", { name: next });
    setBusy(false);
    if (!res.ok) { toast(t(res.msg || "改名失败"), "bad"); return; }
    const finalName = res.assistantName || next;
    setAssistantName(finalName);
    if (daemonState.value) daemonState.value = { ...daemonState.value, assistantName: finalName };
    setEditing(false);
    toast(t("已改名为「{0}」", finalName));
  }

  if (editing) {
    return (
      <form class="nx-sb-butler-form" onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <input
          type="text"
          class="nx-sb-brand-in"
          maxLength={40}
          value={draft}
          disabled={busy}
          placeholder={t("输入管家称呼")}
          aria-label={t("管家称呼")}
          autoFocus
          onInput={(e) => setDraft((e.currentTarget as HTMLInputElement).value)}
          onBlur={() => { if (!busy) void save(); }}
          onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); setEditing(false); } }}
        />
      </form>
    );
  }

  const deskTitle = t("{0} 主对话", name);
  const butlerTitle = `${deskTitle} (${KEY_HINT.work})`;
  const pendingCount = needsYou();
  const activeCount = deskActiveCount();
  return (
    <div class="nx-nav-butler nx-desk-entry-wrap">
      <button
        type="button"
        class="nx-desk-entry"
        data-nav-key="work"
        data-on={on ? "true" : undefined}
        aria-current={on ? "page" : undefined}
        title={butlerTitle}
        aria-keyshortcuts={KEY_HINT.work}
        onClick={() => {
          sidebarArchiveOpen.value = false;
          if (sidebarScope.value === "observe") setSidebarScope("all");
          goTab("work", onNavigate);
        }}
      >
        <span class="nx-desk-entry-av">
          <img src="/achai.png" alt="" width="24" height="24" aria-hidden="true" />
          {pendingCount > 0 && <span class="nx-desk-entry-av-dot mono" aria-label={t("{0} 件待处理", pendingCount)}>{pendingCount > 99 ? "99+" : pendingCount}</span>}
        </span>
        <span class="nx-desk-entry-t">{deskTitle}</span>
        {activeCount > 0 && <span class="nx-desk-entry-cnt mono">{t("{0} 事卡", activeCount)}</span>}
      </button>
      <button
        type="button"
        class="nx-nav-edit"
        title={t("自定义管家称呼")}
        aria-label={t("改名")}
        onClick={(e) => { e.stopPropagation(); setDraft(name); setEditing(true); }}
      >
        <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M11.3 2.7a1.4 1.4 0 0 1 2 2L5.6 12.4 2.5 13.5l1.1-3.1z" /></svg>
      </button>
    </div>
  );
}

function WideNavRow({ tab, onNavigate }: { tab: Tab; onNavigate?: () => void }) {
  if (tab === "work") return <ButlerNavRow onNavigate={onNavigate} />;
  const r = route.value;
  const on = r.tab === tab && !(tab === "plugins" && r.item && pinnedViews.value.some((v) => v.id === r.item));
  // 宽栏下方已直接常驻展开「需要你」工作区；「今日」不再错挂工作待办计数
  return (
    <button type="button" class="nx-nav-item" data-nav-key={tab} data-on={on ? "true" : undefined} aria-current={on ? "page" : undefined} title={`${t(LABEL[tab])} (${KEY_HINT[tab]})`} aria-keyshortcuts={KEY_HINT[tab]} onClick={() => goTab(tab, onNavigate)}>
      <span class="nx-nav-l"><NavIc>{ICON[tab]}</NavIc><span class="nx-nav-label">{t(LABEL[tab])}</span></span>
    </button>
  );
}

function LiveDot({ slim = false }: { slim?: boolean }) {
  const s = live.value;
  const err = loadError.value;
  const queue = Number(daemonState.value?.queue || 0);
  let tone = "ok", text = t("已连接"), title = text;
  if (!s.ok) {
    tone = "bad";
    text = s.retries ? t("{0}s 后重连", Math.round(s.retryInMs / 1000)) : t("连接中");
    title = err?.kind === "auth" ? t("没有访问权限：{0}", err.message) : text;
  } else if (queue > 0) {
    if (queue > 20) tone = "warn";
    title = t("已连接 · {0} 件待分流", queue);
  }
  return (
    <div class="nx-live" title={title} role="status" aria-live="polite">
      <span class="nx-live-dot" data-tone={tone} />
      {!slim && (!s.ok ? <span class="nx-live-text">{text}</span> : null)}
    </div>
  );
}

function WideSidebar({ floating = false, onClose, onCollapse, scrollTopRef }: { scrollTopRef?: SidebarMattersProps["scrollTopRef"]; floating?: boolean; onClose?: () => void; onCollapse?: () => void }) {
  return (
    <nav class={floating ? "nx-rail nx-sidebar nx-sidebar-float" : "nx-rail nx-sidebar"} aria-label={t("主导航")} data-overlay={floating ? "true" : undefined}>
      <BrandBar onClose={onClose} onCollapse={onCollapse} />
      <div class="nx-nav nx-nav-top-vert">
        {WIDE_NAV_TABS.map((item) => <WideNavRow key={item} tab={item} onNavigate={onClose} />)}
        {pinnedViews.value.map((v) => {
          const on = route.value.tab === "plugins" && route.value.item === v.id;
          return <button key={v.id} type="button" class="nx-nav-item" data-nav-key={`pin:${v.id}`} data-on={on ? "true" : undefined} aria-current={on ? "page" : undefined} title={t(v.name)} onClick={() => { onClose?.(); navigate({ tab: "plugins", item: v.id }); }}><span class="nx-nav-l"><NavIc><path d={viewIconPath(v.icon)} /></NavIc><span class="nx-nav-label">{t(v.name)}</span></span></button>;
        })}
      </div>
      <ButlerNavRow onNavigate={onClose} />
      <ImportProgress />
      <div class="nx-sb-matters-wrap" data-work-sidebar data-nav-list>
        <SidebarMatters onNavigate={onClose} scrollTopRef={scrollTopRef} />
      </div>
      <div class="nx-sb-foot">
        <UpdatePill />
        <div class="nx-sb-btm">
          <WideNavRow tab="settings" onNavigate={onClose} />
          <div class="nx-sb-meta">
            <ActiveEnginePill />
            <QuotaBars />
            <LiveDot />
          </div>
        </div>
      </div>
    </nav>
  );
}

function SlimRail({ onExpand, expandTitle }: { onExpand: () => void; expandTitle?: string }) {
  const r = route.value, badge = needsYou(), custom = assistantName() !== DEFAULT_ASSISTANT_NAME;
  const activePinned = r.tab === "plugins" && !!r.item && pinnedViews.value.some((v) => v.id === r.item);
  const slimBtn = (tab: Tab) => {
    const on = r.tab === tab && !(tab === "plugins" && activePinned);
    const lbl = tab === "work" && custom ? assistantName() : t(SHORT_LABEL[tab]);
    const fullTitle = tab === "work" && custom ? `${assistantName()} · ${t("主对话")} (${KEY_HINT[tab]})` : `${t(LABEL[tab])} (${KEY_HINT[tab]})`;
    const tabBadge = tab === "work" ? badge : 0;
    return (
      <button key={tab} type="button" class="nx-slim-item" data-nav-key={tab} data-on={on ? "true" : undefined} aria-current={on ? "page" : undefined} title={fullTitle} aria-keyshortcuts={KEY_HINT[tab]} onClick={() => goTab(tab)}>
        <NavIc>{ICON[tab]}</NavIc>
        <span>{lbl.slice(0, 8)}</span>
        {tabBadge > 0 && <span class="nx-slim-badge" aria-label={t("{0} 件需要你", tabBadge)}>{tabBadge}</span>}
      </button>
    );
  };
  return (
    <nav class="nx-rail nx-slim-rail" aria-label={t("主导航")}>
      <div class="nx-slim-top">
        <button type="button" class="nx-slim-expand" data-act="expand-rail" title={expandTitle || t("展开完整导航")} aria-label={expandTitle || t("展开完整导航")} onClick={onExpand}>
          <img class="nx-slim-shiba" src="/icon.svg" alt="" width="20" height="20" aria-hidden="true" />
          <svg class="nx-slim-exp-ic" viewBox="0 0 16 16" aria-hidden="true"><path d="m6 3.5 4.5 4.5L6 12.5" /></svg>
        </button>
      </div>
      <div class="nx-slim-nav">
        {PRIMARY_TABS.map(slimBtn)}
        {pinnedViews.value.map((v) => {
          const on = r.tab === "plugins" && r.item === v.id;
          return (
            <button key={`pin:${v.id}`} type="button" class="nx-slim-item" data-nav-key={`pin:${v.id}`} data-on={on ? "true" : undefined} aria-current={on ? "page" : undefined} title={t(v.name)} onClick={() => navigate({ tab: "plugins", item: v.id })}>
              <NavIc><path d={viewIconPath(v.icon)} /></NavIc>
              <span>{t(v.shortName || v.name).slice(0, 6)}</span>
            </button>
          );
        })}
      </div>
      <button type="button" class="nx-slim-item nx-new-btn" title={t("新建（N）")} aria-label={t("新建")} aria-keyshortcuts="N" aria-haspopup="dialog" onClick={openPicker}>
        <NavIc><path d="M10 4v12M4 10h12" /></NavIc><span>{t("新建")}</span>
      </button>
      <ActiveEnginePill slim />
      <UpdatePill slim />
      {slimBtn("settings")}
      <QuotaBars />
      <LiveDot slim />
    </nav>
  );
}

function MobileBar() {
  const r = route.value;
  const n = needsYou();
  const onChat = r.tab === "work" && paneKind(r.item) === "assistant";
  const onWork = r.tab === "work" && !onChat;
  const item = (key: Tab | "chat", on: boolean, label: string, go: () => void, badge = 0) => (
    <button type="button" class="nx-bar-item" data-nav-key={key} data-on={on ? "true" : undefined} aria-current={on ? "page" : undefined} onClick={go}>
      <NavIc>{ICON[key]}</NavIc><span>{t(label)}</span>
      {badge > 0 && <span class="nx-rail-badge" aria-label={t("{0} 件需要你", badge)}>{badge}</span>}
    </button>
  );
  return (
    <nav class="nx-bar" aria-label={t("主导航")}>
      {item("work", onWork, "工作", () => navigate({ tab: "work", item: null }), n)}
      {item("today", r.tab === "today", "今日", () => goTab("today"))}
      {item("chat", onChat, "对话", () => navigate({ tab: "work", item: "assistant", drawer: null, turn: null }))}
    </nav>
  );
}

function MobileMore() {
  const r = route.value;
  if (r.tab === "work" && r.item) return null;
  const entries = [
    ...(["roles", "notes", "plugins", "settings"] as const).map((tab) => ({ key: tab, label: LABEL[tab], run: () => goTab(tab) })),
    ...pinnedViews.value.map((v) => ({ key: `pin:${v.id}`, label: v.name, run: () => navigate({ tab: "plugins", item: v.id }) })),
  ];
  return <div class="nx-m-more"><MoreMenu entries={entries} label="更多页面" /></div>;
}

function Fab() {
  const r = route.value;
  // 手机文件列表右侧整列都是下载按钮，避免新建浮钮遮住原件操作。
  if (r.tab === "notes" && r.libraryTab === "files") return null;
  if (r.tab === "work" && r.item) return null;
  return (
    <button type="button" class="nx-fab" aria-label={t("新建")} aria-haspopup="dialog" onClick={openPicker}>
      <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 4v12M4 10h12" /></svg>
    </button>
  );
}

const W3_PAGES: Partial<Record<Tab, "today" | "plugins" | "settings">> = { today: "today", plugins: "plugins", settings: "settings" };

export function peekWorkRow(rowId: string | undefined, sidebar: boolean): boolean {
  const r = route.value;
  const id = rowId ?? r.item;
  if (r.tab !== "work" || !id) return false;
  const inSidebar = rowId ? sidebar : true;
  const visible = [...document.querySelectorAll<HTMLElement>('[data-work-sidebar] .nx-row[data-bucket="needs-you"], [data-work-sidebar] .nx-sb-matter[data-bucket="needs-you"]')]
    .some((row) => row.dataset.id === id && !row.closest("[hidden]") && row.getClientRects().length > 0);
  if (!visible) return false;
  togglePeek(id, inSidebar);
  return true;
}

export function App() {
  const [railDrawer, setRailDrawer] = useState(false);
  const [railSnap, setRailSnap] = useState(false);
  const [winW, setWinW] = useState(() => (typeof window !== "undefined" && window.innerWidth) || 1440);
  const shellRef = useRef<HTMLDivElement>(null);
  const railScrollTop = useRef(0);
  const stageBodyRef = useRef<HTMLDivElement>(null);
  const railOpenRef = useRef(false);
  railOpenRef.current = railDrawer;
  useEffect(() => {
    registerSidePaneBeforeOpen(() => {
      if (mattersOpen.value) setMattersOpen(false);
      if (panelOpen.value) closeDrawer();
    });
    paletteHooks.openNew = openPicker; bindPaletteHotkey(); startNotify();
    bindA11y(); bindViewport();
    const syncWin = () => setWinW(window.innerWidth || 1440);
    addEventListener("resize", syncWin);
    afterFirstScreen(() => {
      void refreshPinnedViews();
      void import("./work/meters.tsx").then((m) => m.startUsage());
    });
    bindShortcuts({
      go: (tab) => goTab(tab), goCalendar: () => navigate(TODAY_CALENDAR), back: escBack, openNew: openPicker, openSearch: () => { paletteOpen.value = true; },
      peek: peekWorkRow,
      toggleGroup: () => { if (route.value.tab === "work" || railOpenRef.current) toggleGroupMode(); },
      toggleList: () => {
        if (isPhone() && route.value.tab === "work") { toggleList(); return; }
        if (route.value.tab === "work") { toggleRailCollapsed(); return; }
        SidebarMatters.preload(); setRailDrawer((v) => !v);
      },
      toggleSidePane: () => toggleSidePane(),
    });
    return () => { registerSidePaneBeforeOpen(null); removeEventListener("resize", syncWin); };
  }, []);
  useEffect(() => { setRailDrawer(false); }, [route.value.tab, route.value.item]);
  useEffect(() => {
    if (!railDrawer) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); setRailDrawer(false); } };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [railDrawer]);
  useEffect(() => { if (route.value.tab !== "work") firstScreenDone(); prefetchNeighbors(route.value.tab); }, [route.value.tab]);

  const tab = route.value.tab;
  const phone = isPhone();
  // 跨过手机断点时，不能把已卸载侧栏的遮罩留在新布局上。
  useEffect(() => {
    if (phone) setRailDrawer(false);
    else listOpen.value = false;
  }, [phone]);
  const wideTab = tab === "work";
  const wideMode = wideTab && !railCollapsed.value;
  const railW = effectivePaneWidth("rail", winW);

  return (
    <div ref={shellRef} class="nx-shell" style={`--nx-rail-w:${railW}px`} data-live={live.value.ok ? "connected" : "disconnected"}
      data-rail={wideMode ? "wide" : "slim"} data-rail-snap={railSnap ? "true" : undefined}>
      <NewShortcut />
      {!phone && (wideMode ? (
        <>
          <WideSidebar scrollTopRef={railScrollTop} onCollapse={() => setRailCollapsed(true)} />
          <RailSplitHandle
            pane="rail"
            side="left"
            label={t("调整导航栏宽度")}
            value={railW}
            cssVar="--nx-rail-w"
            targetRef={shellRef}
            containerWidth={winW}
            className="nx-split-shell"
            onSnapCollapse={() => { setRailSnap(false); setRailCollapsed(true); }}
            onPreview={(_, snap) => setRailSnap(snap)}
          />
        </>
      ) : (
        <SlimRail
          expandTitle={wideTab ? t("展开侧栏（{0}）", modKey("1")) : undefined}
          onExpand={() => {
            if (wideTab) { setRailCollapsed(false); return; }
            SidebarMatters.preload(); setRailDrawer(true);
          }}
        />
      ))}
      {!phone && !wideTab && railDrawer && (
        <>
          <button type="button" class="nx-rail-backdrop" aria-label={t("关闭导航")} onClick={() => setRailDrawer(false)} />
          <WideSidebar floating onClose={() => setRailDrawer(false)} />
        </>
      )}
      <div class="nx-stage">
        {tab === "work" && <ImportProgress />}
        <div ref={stageBodyRef} class="nx-stage-body">
          <div class="nx-stage-main">
            {tab === "work" ? <WorkPage desktopSidebar={!phone} /> : tab === "roles" ? <RolesPage /> : tab === "notes" ? <LibraryPage /> : W3_PAGES[tab] ? <LazyPage name={W3_PAGES[tab]!} /> : <main class="nx-main" />}
          </div>
          {sidePaneCount.value > 0 && <SidePaneHost stageRef={stageBodyRef} wideTab={wideTab} />}
        </div>
      </div>
      <MobileBar />
      <MobileMore />
      <Fab />
      {paletteOpen.value && <LazyPage name="palette" />}
      <NotifyHost />
      <ToastHost />
      {(textDialog.value || localFileModal.value) && <TextDialog />}
      {pickerOpen.value && <NewPicker />}
      {shortcutsOpen.value && <ShortcutsDialog />}
    </div>
  );
}

export function escBack(): boolean {
  if (sidePaneOpen.value) { hideSidePane(); return true; }
  const r = route.value;
  if (r.tab === "today") return closeCalendarDetail();
  if (r.tab === "roles") return closeRoleHistory();
  if (r.tab !== "work") return false;
  const sheet = mattersOpen.value ? document.querySelector('.nx-role-layout[data-matters-mode="overlay"][data-matters-open="true"]') : null;
  if (sheet) { setMattersOpen(false); setTimeout(() => document.querySelector<HTMLElement>(".nx-rw-matters-toggle")?.focus(), 0); return true; }
  if (peekItem.value) { closePeek(); return true; }
  if (listOpen.value) { listOpen.value = false; return true; }
  if (r.item && panelOpen.value) { closeDrawer(); return true; }
  if (r.vet) { navigate({ vet: null }); return true; }
  if (r.item === "assistant" && !backPlace() && !isPhone()) return false;
  if (r.item && (backPlace() || isPhone() || paneKind(r.item))) { goBack(); return true; }
  return false;
}

function ToastHost() {
  const v = toastNow.value;
  return (
    <div class="nx-toast" role="status" aria-live="polite" data-show={v ? "true" : undefined} data-tone={v?.tone} data-has-act={v?.action ? "true" : undefined}>
      <span>{v?.text || ""}</span>
      {v?.action && <button type="button" class="nx-toast-act" data-act="toast-action" onClick={() => { const run = v.action!.run; toastNow.value = null; run(); }}>{v.action.label}</button>}
    </div>
  );
}
