// V4 自适应单侧栏外壳：
// - 会话现场（TIS.ME 主对话 / 具体事项会话）：左侧 248px 统一宽栏（品牌 + 5 个清晰一级入口 + 需要你(仅>0出现) + 手头事项(仅人工交办) + 底部引擎与设置），彻底移除内部重复工作栏；
// - 自带目录页（今日 / 角色与记忆 / 笔记库 / 来源 / 设置 / 事项库）：左侧自动收窄为 56px 图标轨（可点 » 临时浮出宽栏），绝不双宽栏或左右复读列表；
// - 手机（≤ 640）：底栏三项 + 右下 48px 新建浮钮 + 右上「⋯」菜单。
import { pendingDecisions } from "./state/decisions.ts";
import { effect } from "@preact/signals";
import type { JSX } from "preact";
import { useEffect, useState } from "preact/hooks";
import { postResult } from "./api.ts";
import { backPlace, closeCalendarDetail, closeRoleHistory, goBack, navigate, route, TODAY_CALENDAR, WORK_SIDEBAR, type Tab } from "./router.ts";
import { daemonState, live, loadError } from "./state.ts";
import { assistantName, DEFAULT_ASSISTANT_NAME, setAssistantName } from "./state/assistant-name.ts";
import { t } from "./i18n.ts";
import { closePeek, listOpen, mattersOpen, peekItem, setMattersOpen, toggleGroupMode, toggleList, togglePeek, v4ShellActive, workItems } from "./state/work.ts";
import { bucketOf, headlineOf, needsYouCount, relAge, type WorkItemX } from "./work/list-model.ts";
import { QuotaBars, startUsage } from "./work/meters.tsx";
import { ActiveEnginePill } from "./ActiveEnginePill.tsx";
import { toast, toastNow } from "./state/toast.ts";
import { TextDialog } from "./work/TextDialog.tsx";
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

const WorkPage = lazyPage(() => import("./work/WorkPage.tsx").then((m) => m.WorkPage));
effect(() => { if (pickerOpen.value) WorkPage.preload(); });
const SourcesPage = lazyPage(() => import("./sources/SourcesPage.tsx").then((m) => m.SourcesPage));
const RolesPage = lazyPage(() => import("./role-workspace/RolesPage.tsx").then((m) => m.RolesPage));
const NotesPage = lazyPage(() => import("./notes/NotesPage.tsx").then((m) => m.NotesPage));

const PRELOAD: Partial<Record<Tab, () => void>> = {
  work: () => WorkPage.preload(), today: () => preloadPage("today"), settings: () => preloadPage("settings"),
  roles: () => RolesPage.preload(), sources: () => SourcesPage.preload(), notes: () => NotesPage.preload(),
};
function prefetchNeighbors(tab: Tab) {
  const idle = (fn: () => void) => { const ric = (globalThis as { requestIdleCallback?: (f: () => void, o?: { timeout: number }) => void }).requestIdleCallback; if (ric) ric(fn, { timeout: 2_000 }); else setTimeout(fn, 200); };
  afterFirstScreen(() => idle(() => { for (const n of adjacentTabs(tab)) PRELOAD[n]?.(); preloadPage("palette"); NewPicker.preload(); }));
}

const NewPicker = lazyPage(() => import("./new/NewPicker.tsx").then((m) => m.NewPicker), { quiet: true, dialog: closePicker });
const ShortcutsDialog = lazyPage(() => import("./ShortcutsDialog.tsx").then((m) => m.ShortcutsDialog), { quiet: true, dialog: () => { shortcutsOpen.value = false; } });

const ICON: Record<Tab | "chat", JSX.Element> = {
  work: <path d="M4 4.5h12v8.8H8.4L4 16.5z" />,
  today: <><rect x="3.2" y="4.2" width="13.6" height="12.6" rx="2.2" /><path d="M3.2 8.2h13.6M7 2.8v2.6M13 2.8v2.6" /></>,
  roles: <><circle cx="8" cy="6.4" r="2.6" /><path d="M2.8 16v-1.2a5.2 4.1 0 0 1 10.4 0V16m.2-11.8a2.5 2.5 0 0 1 0 4.8m1.8 2a3.8 3.8 0 0 1 2 3.3V16" /></>,
  sources: <><path d="M3 9.4 17 3.2l-4.5 13.6-3-5.5z" /><path d="m9.5 11.3 3.3-3.3" /></>,
  notes: <><path d="M5 2.8h7l3.2 3.2v11.2H5z" /><path d="M11.8 2.8v3.4h3.4M7.6 10h4.8M7.6 13h4.8" /></>,
  settings: <><circle cx="10" cy="10" r="2.5" /><path d="M10 2.8v2.3M10 14.9v2.3M2.8 10h2.3M14.9 10h2.3M5 5l1.6 1.6M13.4 13.4 15 15M5 15l1.6-1.6M13.4 6.6 15 5" /></>,
  chat: <path d="M4 4.5h12v8.8H8.4L4 16.5z" />,
};

const LABEL: Record<Tab, string> = {
  work: "主对话", today: "今日", roles: "角色与记忆", notes: "笔记库", sources: "来源", settings: "系统设置",
};
const SHORT_LABEL: Record<Tab, string> = {
  work: "对话", today: "今日", roles: "角色", notes: "笔记", sources: "来源", settings: "设置",
};
const PRIMARY_TABS: readonly Tab[] = ["work", "today", "roles", "notes", "sources"];
const KEY_HINT: Record<Tab, string> = { work: "1", today: "2", roles: "3", sources: "4", notes: "5", settings: "6" };
const HAND_RANK: Record<string, number> = { running: 0, review: 1, done: 2 };

const needsYou = () => needsYouCount((workItems.value?.items || []) as WorkItemX[], pendingDecisions.value);

function goTab(tab: Tab, after?: () => void) {
  after?.();
  if (tab === "work") navigate({ tab: "work", item: "assistant", drawer: null, turn: null });
  else if (tab === "today") navigate({ tab: "today", todayView: null });
  else if (tab === "roles") navigate({ tab: "roles", item: null });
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

function BrandBar({ onClose }: { onClose?: () => void }) {
  const staging = daemonState.value?.staging === true;
  return (
    <div class="nx-sb-brand">
      <div class="nx-sb-brand-id">
        <span class="nx-sb-mark" aria-hidden="true">o/</span>
        <span class="nx-sb-name">Ownward</span>
        {staging ? <em class="nx-staging">{t("预发布")}</em> : <span class="nx-sb-ver">v4</span>}
      </div>
      <div class="nx-sb-brand-acts">
        <button type="button" class="nx-sb-icbtn" title={t("搜索与命令（⌘K）")} aria-label={t("搜索")} onClick={() => { onClose?.(); paletteOpen.value = true; }}>
          <svg class="nx-nav-ic" viewBox="0 0 20 20" aria-hidden="true"><circle cx="8.8" cy="8.8" r="5.2" /><path d="m13 13 3.8 3.8" /></svg>
        </button>
        <button type="button" class="nx-sb-icbtn nx-new-btn" title={t("新建（N）")} aria-label={t("新建")} aria-keyshortcuts="N" aria-haspopup="dialog" onClick={() => { onClose?.(); openPicker(); }}>
          <svg class="nx-nav-ic" viewBox="0 0 20 20" aria-hidden="true"><path d="M10 4.2v11.6M4.2 10h11.6" /></svg>
        </button>
        {onClose && (
          <button type="button" class="nx-sb-icbtn" title={t("收起导航")} aria-label={t("收起导航")} onClick={onClose}>
            <svg class="nx-nav-ic" viewBox="0 0 20 20" aria-hidden="true"><path d="m12.5 5-5 5 5 5" /></svg>
          </button>
        )}
      </div>
    </div>
  );
}

function ButlerNavRow({ onNavigate }: { onNavigate?: () => void }) {
  const r = route.value;
  const on = r.tab === "work" && (paneKind(r.item) === "assistant" || !r.item);
  const name = assistantName();
  const custom = name && name !== DEFAULT_ASSISTANT_NAME;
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

  const mainLbl = t("主对话");
  const butlerTitle = custom ? `${name} · ${mainLbl} (${KEY_HINT.work})` : `${mainLbl} (${KEY_HINT.work})`;
  return (
    <div class="nx-nav-butler">
      <button
        type="button"
        class="nx-nav-item"
        data-nav-key="work"
        data-on={on ? "true" : undefined}
        aria-current={on ? "page" : undefined}
        title={butlerTitle}
        aria-keyshortcuts={KEY_HINT.work}
        onClick={() => goTab("work", onNavigate)}
      >
        <span class="nx-nav-l">
          <svg class="nx-nav-ic" viewBox="0 0 20 20" aria-hidden="true">{ICON.work}</svg>
          <span class="nx-nav-label">{custom ? name : mainLbl}</span>
        </span>
        {custom && <span class="nx-nav-sub">{mainLbl}</span>}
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
  const on = route.value.tab === tab;
  const badge = tab === "today" ? needsYou() : 0;
  return (
    <button
      type="button"
      class="nx-nav-item"
      data-nav-key={tab}
      data-on={on ? "true" : undefined}
      aria-current={on ? "page" : undefined}
      title={`${t(LABEL[tab])} (${KEY_HINT[tab]})`}
      aria-keyshortcuts={KEY_HINT[tab]}
      onClick={() => goTab(tab, onNavigate)}
    >
      <span class="nx-nav-l">
        <svg class="nx-nav-ic" viewBox="0 0 20 20" aria-hidden="true">{ICON[tab]}</svg>
        <span class="nx-nav-label">{t(LABEL[tab])}</span>
      </span>
      {badge > 0 && <span class="nx-rail-badge" aria-label={t("{0} 件需要你", badge)}>{badge}</span>}
    </button>
  );
}

/** V4 事项列表：零空桶 + 人机分流（需要你仅 > 0 时置顶出现；手头事项只收人工交办，例行自动运行归入今日与事项库） */
function SidebarMatters({ onNavigate }: { onNavigate?: () => void }) {
  const r = route.value;
  const raw = ((workItems.value?.items || []) as WorkItemX[])
    .filter((it) => it.kind !== "ask" && !headlineOf(it).startsWith("<ownward-"));

  const needsList = raw
    .filter((it) => bucketOf(it) === "needs-you")
    .sort((a, b) => (b.lastAt || 0) - (a.lastAt || 0));

  const handPool = raw
    .filter((it) => bucketOf(it) !== "needs-you" && !it.automated && (!it.family || it.family.latest !== false))
    .sort((a, b) => {
      const ra = HAND_RANK[bucketOf(a)] ?? 3;
      const rb = HAND_RANK[bucketOf(b)] ?? 3;
      if (ra !== rb) return ra - rb;
      return (b.lastAt || 0) - (a.lastAt || 0);
    });

  const handList = handPool.slice(0, 10);
  // 若当前正在阅读从「今日/事项库」点进来的自动任务或较早事项，保留在末尾高亮，不丢上下文
  const currentId = r.tab === "work" ? r.item : null;
  if (currentId && !needsList.some((x) => x.id === currentId) && !handList.some((x) => x.id === currentId)) {
    const activeExtra = raw.find((x) => x.id === currentId);
    if (activeExtra) handList.push(activeExtra);
  }

  const openMatter = (id: string) => {
    onNavigate?.();
    navigate({ tab: "work", item: id, drawer: null, turn: null }, { via: WORK_SIDEBAR });
  };

  const renderMatter = (it: WorkItemX, warn: boolean) => {
    const b = bucketOf(it);
    const active = r.tab === "work" && r.item === it.id;
    const dotTone = warn ? "warn" : b === "running" ? "accent" : b === "review" ? "ok" : "muted";
    const meta = warn ? (it.reason ? t(it.reason).slice(0, 10) : t("等你")) : b === "running" ? t("进行中") : b === "review" ? t("有结果") : relAge(it.lastAt, Date.now(), t);
    return (
      <button key={it.id} type="button" class="nx-sb-matter" data-id={it.id} data-bucket={b} data-on={active ? "true" : undefined} aria-current={active ? "true" : undefined} title={headlineOf(it)} onClick={() => openMatter(it.id)}>
        <span class="nx-sb-matter-l"><span class="nx-sb-dot" data-tone={dotTone} aria-hidden="true" /><span class="nx-sb-matter-t">{headlineOf(it)}</span></span>
        {meta && <span class="nx-sb-matter-m" data-warn={warn ? "true" : undefined}>{meta}</span>}
      </button>
    );
  };

  return (
    <div class="nx-sb-matters-wrap" data-work-sidebar>
      {needsList.length > 0 && (
        <div class="nx-sb-group">
          <div class="nx-sb-sec-hd" data-tone="warn"><span>{t("需要你")} · {needsList.length}</span></div>
          <div class="nx-sb-matters-sub">{needsList.map((it) => renderMatter(it, true))}</div>
        </div>
      )}
      <div class="nx-sb-sec-hd">
        <span>{t("手头事项")}</span>
        <div class="nx-sb-sec-acts">
          <button type="button" class="nx-sb-sec-link" data-act="work-library" title={t("打开事项库：搜索历史、筛选项目与例行记录")} onClick={() => { onNavigate?.(); navigate({ tab: "work", item: "work-library", drawer: null, turn: null }); }}>{t("事项库")}</button>
        </div>
      </div>
      <div class="nx-sb-matters">
        {!handList.length ? <div class="nx-sb-empty">{workItems.value ? t("暂无手头事项") : t("正在载入…")}</div> : handList.map((it) => renderMatter(it, false))}
      </div>
    </div>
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

function WideSidebar({ floating = false, onClose }: { floating?: boolean; onClose?: () => void }) {
  return (
    <nav class={floating ? "nx-rail nx-sidebar nx-sidebar-float" : "nx-rail nx-sidebar"} aria-label={t("主导航")} data-overlay={floating ? "true" : undefined}>
      <BrandBar onClose={onClose} />
      <div class="nx-nav">
        {PRIMARY_TABS.map((item) => <WideNavRow key={item} tab={item} onNavigate={onClose} />)}
      </div>
      <SidebarMatters onNavigate={onClose} />
      <div class="nx-sb-foot">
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

function SlimRail({ onExpand }: { onExpand: () => void }) {
  const r = route.value, badge = needsYou(), custom = assistantName() !== DEFAULT_ASSISTANT_NAME;
  const slimBtn = (tab: Tab) => {
    const on = r.tab === tab;
    const lbl = tab === "work" && custom ? assistantName() : t(SHORT_LABEL[tab]);
    const fullTitle = tab === "work" && custom ? `${assistantName()} · ${t("主对话")} (${KEY_HINT[tab]})` : `${t(LABEL[tab])} (${KEY_HINT[tab]})`;
    const tabBadge = tab === "today" ? badge : 0;
    return (
      <button key={tab} type="button" class="nx-slim-item" data-nav-key={tab} data-on={on ? "true" : undefined} aria-current={on ? "page" : undefined} title={fullTitle} aria-keyshortcuts={KEY_HINT[tab]} onClick={() => goTab(tab)}>
        <svg class="nx-nav-ic" viewBox="0 0 20 20" aria-hidden="true">{ICON[tab]}</svg>
        <span>{lbl.slice(0, 6)}</span>
        {tabBadge > 0 && <span class="nx-slim-badge" aria-label={t("{0} 件需要你", tabBadge)}>{tabBadge}</span>}
      </button>
    );
  };
  return (
    <nav class="nx-rail nx-slim-rail" aria-label={t("主导航")}>
      <div class="nx-slim-top">
        <button type="button" class="nx-slim-expand" title={t("展开完整导航")} aria-label={t("展开完整导航")} onClick={onExpand}>
          <span class="nx-slim-mark">o<span>/</span></span>
          <svg class="nx-slim-exp-ic" viewBox="0 0 16 16" aria-hidden="true"><path d="m6 3.5 4.5 4.5L6 12.5" /></svg>
        </button>
      </div>
      <div class="nx-slim-nav">{PRIMARY_TABS.map(slimBtn)}</div>
      <button type="button" class="nx-slim-item nx-new-btn" title={t("新建（N）")} aria-label={t("新建")} aria-keyshortcuts="N" aria-haspopup="dialog" onClick={openPicker}>
        <svg class="nx-nav-ic" viewBox="0 0 20 20" aria-hidden="true"><path d="M10 4v12M4 10h12" /></svg><span>{t("新建")}</span>
      </button>
      <ActiveEnginePill slim />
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
      <svg class="nx-nav-ic" viewBox="0 0 20 20" aria-hidden="true">{ICON[key]}</svg><span>{t(label)}</span>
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
  const entries = (["roles", "sources", "notes", "settings"] as const).map((tab) => ({ key: tab, label: LABEL[tab], run: () => goTab(tab) }));
  return <div class="nx-m-more"><MoreMenu entries={entries} label="更多页面" /></div>;
}

function Fab() {
  const r = route.value;
  if (r.tab === "work" && r.item) return null;
  return (
    <button type="button" class="nx-fab" aria-label={t("新建")} aria-haspopup="dialog" onClick={openPicker}>
      <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 4v12M4 10h12" /></svg>
    </button>
  );
}

const W3_PAGES: Partial<Record<Tab, "today" | "settings">> = { today: "today", settings: "settings" };

export function peekWorkRow(rowId: string | undefined, sidebar: boolean): boolean {
  const r = route.value;
  const id = rowId ?? r.item;
  if (r.tab !== "work" || !id) return false;
  const inSidebar = rowId ? sidebar : r.item !== "work-library";
  const scope = inSidebar ? "[data-work-sidebar]" : ".nx-work-library";
  const visible = [...document.querySelectorAll<HTMLElement>(`${scope} .nx-row[data-bucket="needs-you"], ${scope} .nx-sb-matter[data-bucket="needs-you"]`)]
    .some((row) => row.dataset.id === id && !row.closest("[hidden]") && row.getClientRects().length > 0);
  if (!visible) return false;
  togglePeek(id, inSidebar);
  return true;
}

export function App() {
  const [railDrawer, setRailDrawer] = useState(false);
  useEffect(() => {
    v4ShellActive.value = true;
    paletteHooks.openNew = openPicker; bindPaletteHotkey(); startNotify(); startUsage();
    bindA11y(); bindViewport();
    bindShortcuts({
      go: (tab) => goTab(tab), goCalendar: () => navigate(TODAY_CALENDAR), back: escBack, openNew: openPicker, openSearch: () => { paletteOpen.value = true; },
      peek: peekWorkRow,
      toggleGroup: () => { if (route.value.tab === "work" && route.value.item === "work-library") toggleGroupMode(); },
      toggleList: () => {
        if (isPhone() && route.value.tab === "work") { toggleList(); return; }
        if (!(route.value.tab === "work" && route.value.item !== "work-library")) setRailDrawer((v) => !v);
      },
    });
    return () => { v4ShellActive.value = false; };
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
  const wideMode = tab === "work" && route.value.item !== "work-library";

  return (
    <div class="nx-shell" data-rail={wideMode ? "wide" : "slim"}>
      <NewShortcut />
      {wideMode ? <WideSidebar /> : <SlimRail onExpand={() => setRailDrawer(true)} />}
      {!wideMode && railDrawer && (
        <>
          <button type="button" class="nx-rail-backdrop" aria-label={t("关闭导航")} onClick={() => setRailDrawer(false)} />
          <WideSidebar floating onClose={() => setRailDrawer(false)} />
        </>
      )}
      <div class="nx-stage">
        {tab === "work" ? <WorkPage /> : tab === "roles" ? <RolesPage /> : tab === "sources" ? <SourcesPage /> : tab === "notes" ? <NotesPage /> : W3_PAGES[tab] ? <LazyPage name={W3_PAGES[tab]!} /> : <main class="nx-main" />}
      </div>
      <MobileBar />
      <MobileMore />
      <Fab />
      {paletteOpen.value && <LazyPage name="palette" />}
      <NotifyHost />
      <ToastHost />
      <TextDialog />
      {pickerOpen.value && <NewPicker />}
      {shortcutsOpen.value && <ShortcutsDialog />}
    </div>
  );
}

export function escBack(): boolean {
  const r = route.value;
  if (r.tab === "today") return closeCalendarDetail();
  if (r.tab === "roles") return closeRoleHistory();
  if (r.tab !== "work") return false;
  const sheet = mattersOpen.value ? document.querySelector('.nx-role-layout[data-matters-mode="overlay"][data-matters-open="true"]') : null;
  if (sheet) { setMattersOpen(false); document.querySelector<HTMLElement>(".nx-rw-matters-toggle")?.focus(); return true; }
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
