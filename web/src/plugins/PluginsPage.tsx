// 「插件」一级中心页（?tab=plugins & ?tab=plugins&item=<viewId>）：
// 左侧 220px 目录导航（管理：已安装 / 自定义功能；工作区视图：资产总览 / 消息与外部会话 / 插件面板）+ 右侧清爽列表与侧滑检查器抽屉。
import { useEffect, useRef, useState } from "preact/hooks";
import { safeUrl } from "../conversation/md.ts";
import { isLoopbackUrl, isRemoteSession } from "../desktop-bridge.ts";
import { t } from "../i18n.ts";
import { navigate, route } from "../router.ts";
import { rawGet, rawPost } from "../settings/net.ts";
import { SOURCE_NAMES, sourceHealth } from "../settings/run-model.ts";
import { SourcesPage } from "../sources/SourcesPage.tsx";
import { daemonState } from "../state.ts";
import { applyPinnedViews, viewIconPath, type PinnedViewItem } from "../state/pinned-views.ts";
import { CHAT_MIN_W, effectivePaneWidth, fitsRightColumn, PLUGIN_INSP_FIT_W, pluginsNavCollapsed, setPluginsNavCollapsed, SHELL_PAD_W, SHELL_SLIM_W } from "../state/panes.ts";
import { SplitHandle } from "../layout/SplitHandle.tsx";
import { SidebarToggle } from "../layout/SidebarToggle.tsx";
import { toast } from "../state/toast.ts";
import { isPhone } from "../viewport.ts";
import { ageText } from "../time.ts";
import { DeclarativeView, type CustomViewSpec, type RemoteAppStatus } from "./DeclarativeView.tsx";
import { PluginInspector, type InspectorTarget } from "./PluginInspector.tsx";
import { ViewEditorDialog } from "./ViewEditorDialog.tsx";
import {
  ChannelGlyph,
  ChevronRightIcon,
  ExternalIcon,
  InstalledNavIcon,
  LocalPluginGlyph,
  PinIcon,
  PlusIcon,
  RefreshIcon,
  RemoteAppGlyph,
  SearchIcon,
  ViewsNavIcon,
} from "./icons.tsx";
import type { ChannelInspectorItem, LocalPluginEntry } from "./types.ts";

interface PluginListPayload {
  ok: boolean;
  pluginsRoot: string;
  plugins: LocalPluginEntry[];
}

interface ViewsPayload {
  ok: boolean;
  views: CustomViewSpec[];
  pinned: PinnedViewItem[];
}

type CategoryFilter = "all" | "channels" | "remote" | "local";
type InspectorKey = { kind: "channel" | "app" | "plugin"; id: string } | null;

const CHANNEL_DESCS: Record<string, string> = {
  lark: "飞书私聊与群聊消息接入、审批回调卡片与主动通知投递",
  github: "仓库 PR 评审、Issue 与 CI 状态变更订阅分流",
};

function displayHost(rawUrl: string): string {
  try {
    return new URL(rawUrl).host;
  } catch {
    return rawUrl;
  }
}

export function PluginsPage() {
  const curItem = route.value.item;
  const searchRef = useRef<HTMLInputElement>(null);
  const plgRef = useRef<HTMLElement>(null);
  const [winW, setWinW] = useState(() => (typeof window !== "undefined" && window.innerWidth) || 1440);
  const [navSnap, setNavSnap] = useState(false);

  const [q, setQ] = useState("");
  const [cat, setCat] = useState<CategoryFilter>("all");
  const [onlyActive, setOnlyActive] = useState(false);
  const [inspKey, setInspKey] = useState<InspectorKey>(null);

  const [apps, setApps] = useState<RemoteAppStatus[]>([]);
  const [appBusy, setAppBusy] = useState("");
  const [manualAppId, setManualAppId] = useState("");
  const [manualCallbackUrl, setManualCallbackUrl] = useState("");
  const [addingApp, setAddingApp] = useState(false);
  const [newAppId, setNewAppId] = useState("");
  const [newAppName, setNewAppName] = useState("");
  const [newAppUrl, setNewAppUrl] = useState("");

  const [pluginData, setPluginData] = useState<PluginListPayload | null>(null);
  const [pluginBusy, setPluginBusy] = useState("");
  const [linkingPlugin, setLinkingPlugin] = useState(false);
  const [linkDir, setLinkDir] = useState("");

  const [views, setViews] = useState<CustomViewSpec[]>([]);
  const [viewBusy, setViewBusy] = useState("");
  const [editingView, setEditingView] = useState<CustomViewSpec | null | "new">(null);

  const loadApps = async () => {
    const r = await rawGet<{ ok: boolean; apps?: RemoteAppStatus[] }>("/api/plugins/apps");
    if (r.ok && Array.isArray(r.body?.apps)) setApps(r.body.apps);
  };

  const loadPlugins = async (refresh = false) => {
    setPluginBusy(refresh ? "refresh" : "load");
    const r = await rawGet<PluginListPayload>(refresh ? "/api/plugins?refresh=1" : "/api/plugins");
    setPluginBusy("");
    if (r.ok && r.body) {
      setPluginData({
        ok: true,
        pluginsRoot: r.body.pluginsRoot || "~/.ownward/plugins",
        plugins: Array.isArray(r.body.plugins) ? r.body.plugins : [],
      });
    }
  };

  const loadViews = async () => {
    const r = await rawGet<ViewsPayload>("/api/plugins/views");
    if (r.ok && r.body) {
      setViews(Array.isArray(r.body.views) ? r.body.views.filter(v => !v.localOnly || !isRemoteSession()) : []);
      if (Array.isArray(r.body.pinned)) applyPinnedViews(r.body.pinned);
    }
  };

  const refreshAll = async () => {
    await Promise.all([loadApps(), loadPlugins(true)]);
    await loadViews();
  };

  useEffect(() => {
    void loadApps();
    void loadPlugins(false);
    void loadViews();
    const syncWin = () => setWinW(window.innerWidth || 1440);
    addEventListener("resize", syncWin);
    return () => removeEventListener("resize", syncWin);
  }, []);

  // 按 `/` 快捷聚焦搜索框
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "/" || e.metaKey || e.ctrlKey || e.altKey || e.isComposing) return;
      const el = e.target as HTMLElement | null;
      if (el?.closest?.("input,textarea,select,[contenteditable],dialog,[role='dialog']")) return;
      if (searchRef.current) {
        e.preventDefault();
        searchRef.current.focus();
      }
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, []);

  const connectApp = async (app: RemoteAppStatus) => {
    setAppBusy(`conn:${app.id}`);
    const r = await rawPost<{ ok: boolean; authorizationUrl?: string; msg?: string }>("/api/plugins/oauth/start", { appId: app.id });
    setAppBusy("");
    const authHref = safeUrl(r.body?.authorizationUrl);
    if (!r.ok || !authHref) {
      toast(r.message || r.body?.msg || t("发起授权失败"), "bad");
      return;
    }
    window.open(authHref, "_blank", "noopener,noreferrer");
    setManualAppId(app.id);
    toast(t("已在浏览器打开授权页，批准后自动同步"));
    const timer = setInterval(async () => {
      const check = await rawGet<{ ok: boolean; apps?: RemoteAppStatus[] }>("/api/plugins/apps");
      if (check.ok && Array.isArray(check.body?.apps)) {
        setApps(check.body.apps);
        if (check.body.apps.find((x) => x.id === app.id)?.status === "connected") {
          clearInterval(timer);
          setManualAppId("");
          toast(t("账户授权已完成"));
        }
      }
    }, 2500);
    setTimeout(() => clearInterval(timer), 90_000);
  };

  const completeManualOAuth = async () => {
    if (!manualCallbackUrl.trim()) return;
    setAppBusy("manual");
    const r = await rawPost<{ ok: boolean; apps?: RemoteAppStatus[]; msg?: string }>("/api/plugins/oauth/complete", {
      callbackUrl: manualCallbackUrl.trim(),
    });
    setAppBusy("");
    if (!r.ok) {
      toast(r.message || r.body?.msg || t("回调完成失败"), "bad");
      return;
    }
    if (Array.isArray(r.body?.apps)) setApps(r.body.apps);
    setManualCallbackUrl("");
    setManualAppId("");
    toast(t("授权绑定成功"));
  };

  const disconnectApp = async (app: RemoteAppStatus) => {
    setAppBusy(`disc:${app.id}`);
    const r = await rawPost<{ ok: boolean; apps?: RemoteAppStatus[] }>("/api/plugins/oauth/disconnect", { appId: app.id });
    setAppBusy("");
    if (!r.ok) { toast(r.message || t("断开连接失败"), "bad"); return; }
    if (Array.isArray(r.body?.apps)) setApps(r.body.apps);
    toast(t("已断开 {0}", app.name));
  };

  const saveCustomApp = async () => {
    setAppBusy("add");
    const r = await rawPost<{ ok: boolean; apps?: RemoteAppStatus[]; msg?: string }>("/api/plugins/custom-apps", {
      id: newAppId.trim(),
      name: newAppName.trim(),
      mcpUrl: newAppUrl.trim(),
      readOnly: true,
    });
    setAppBusy("");
    if (!r.ok) { toast(r.message || r.body?.msg || t("添加应用失败"), "bad"); return; }
    if (Array.isArray(r.body?.apps)) setApps(r.body.apps);
    setAddingApp(false);
    setNewAppId("");
    setNewAppName("");
    setNewAppUrl("");
    toast(t("已添加远程 MCP 应用"));
  };

  const removeApp = async (app: RemoteAppStatus) => {
    setAppBusy(`rm:${app.id}`);
    const r = await rawPost<{ ok: boolean; apps?: RemoteAppStatus[] }>("/api/plugins/custom-apps/remove", { appId: app.id });
    setAppBusy("");
    if (r.ok && Array.isArray(r.body?.apps)) {
      setApps(r.body.apps);
      if (inspKey?.kind === "app" && inspKey.id === app.id) setInspKey(null);
      toast(t("已移除 {0}", app.name));
    }
  };

  const toggleLocalPlugin = async (p: LocalPluginEntry) => {
    const nextEnabled = p.state === "disabled" || !p.enabled;
    setPluginBusy(`toggle:${p.id}`);
    const r = await rawPost<PluginListPayload>(`/api/plugins/${encodeURIComponent(p.id)}/toggle`, { enabled: nextEnabled });
    setPluginBusy("");
    if (!r.ok) { toast(r.message || t("插件操作失败"), "bad"); return; }
    if (r.body) {
      setPluginData({
        ok: true,
        pluginsRoot: r.body.pluginsRoot || pluginData?.pluginsRoot || "~/.ownward/plugins",
        plugins: Array.isArray(r.body.plugins) ? r.body.plugins : [],
      });
    }
    void loadViews();
    const updated = r.body?.plugins?.find(x => x.id === p.id);
    if (updated?.state === "error") { toast(updated.error || t("插件操作失败"), "bad"); return; }
    toast(nextEnabled ? t("已启用插件 {0}", p.name) : t("已停用插件 {0}", p.name));
  };

  const submitLinkPlugin = async () => {
    if (!linkDir.trim()) return;
    setPluginBusy("link");
    const r = await rawPost<PluginListPayload & { msg?: string; linked?: { id: string } }>("/api/plugins/link", {
      targetDir: linkDir.trim(),
      replace: false,
    });
    setPluginBusy("");
    if (!r.ok) {
      toast(r.message || r.body?.msg || t("接入插件失败"), "bad");
      return;
    }
    if (r.body) {
      setPluginData({
        ok: true,
        pluginsRoot: r.body.pluginsRoot || "~/.ownward/plugins",
        plugins: Array.isArray(r.body.plugins) ? r.body.plugins : [],
      });
    }
    setLinkingPlugin(false);
    setLinkDir("");
    void loadViews();
    const linked = r.body?.plugins?.find(x => x.id === r.body?.linked?.id);
    if (linked?.state === "error") { toast(linked.error || t("接入插件失败"), "bad"); return; }
    toast(t("本地插件已接入"));
  };

  const unlinkLocalPlugin = async (p: LocalPluginEntry) => {
    setPluginBusy(`unlink:${p.id}`);
    const r = await rawPost<PluginListPayload & { msg?: string }>("/api/plugins/unlink", { id: p.id });
    setPluginBusy("");
    if (!r.ok) {
      toast(r.message || r.body?.msg || t("解除接入失败"), "bad");
      return;
    }
    if (r.body) {
      setPluginData({
        ok: true,
        pluginsRoot: r.body.pluginsRoot || pluginData?.pluginsRoot || "~/.ownward/plugins",
        plugins: Array.isArray(r.body.plugins) ? r.body.plugins : [],
      });
    }
    setInspKey(null);
    void loadViews();
    toast(t("已移除插件 {0}", p.name));
  };

  const togglePinView = async (v: CustomViewSpec) => {
    setViewBusy(`pin:${v.id}`);
    const r = await rawPost<ViewsPayload & { msg?: string }>("/api/plugins/views/pin", {
      id: v.id,
      pinned: !v.pinned,
    });
    setViewBusy("");
    if (!r.ok || !r.body?.ok) {
      toast(r.message || r.body?.msg || t("更新固定状态失败"), "bad");
      return;
    }
    setViews(r.body.views || []);
    if (Array.isArray(r.body.pinned)) applyPinnedViews(r.body.pinned);
    toast(!v.pinned ? t("已固定「{0}」到左侧导航栏", v.name) : t("已从左侧导航栏移除「{0}」", v.name));
  };

  const toggleEnableView = async (v: CustomViewSpec) => {
    setViewBusy(`en:${v.id}`);
    const r = await rawPost<ViewsPayload & { msg?: string }>("/api/plugins/views/toggle", {
      id: v.id,
      enabled: !v.enabled,
    });
    setViewBusy("");
    if (!r.ok || !r.body?.ok) {
      toast(r.message || r.body?.msg || t("切换视图状态失败"), "bad");
      return;
    }
    setViews(r.body.views || []);
    if (Array.isArray(r.body.pinned)) applyPinnedViews(r.body.pinned);
  };

  const removeOrResetView = async (v: CustomViewSpec) => {
    setViewBusy(`rm:${v.id}`);
    const r = await rawPost<{ ok: boolean; reset?: boolean; views?: CustomViewSpec[]; pinned?: PinnedViewItem[] }>("/api/plugins/views/remove", {
      id: v.id,
    });
    setViewBusy("");
    if (!r.ok) { toast(r.message || t("操作失败"), "bad"); return; }
    if (Array.isArray(r.body?.views)) setViews(r.body.views);
    if (Array.isArray(r.body?.pinned)) applyPinnedViews(r.body.pinned);
    toast(r.body?.reset ? t("已恢复「{0}」默认定义", v.name) : t("已删除视图「{0}」", v.name));
    if (!r.body?.reset && curItem === v.id) navigate({ tab: "plugins", item: "views" });
  };

  const enabledViews = views.filter((v) => v.enabled);
  const activeMode: "installed" | "views" | "custom" = !curItem || curItem === "installed"
    ? "installed"
    : curItem === "views"
      ? "views"
      : "custom";
  const activeView = activeMode === "custom" ? views.find((v) => v.id === curItem) : undefined;

  const st = daemonState.value as any;
  const keyword = q.trim().toLowerCase();
  const matchKw = (...parts: (string | undefined)[]) =>
    !keyword || parts.some((x) => (x || "").toLowerCase().includes(keyword));

  const allChannels: ChannelInspectorItem[] = SOURCE_NAMES.map(([key, name]) => {
    const enabled = !!st?.sources?.[key];
    const health = st ? sourceHealth(key, st) : { tone: "hollow" as const, text: "读取中" };
    const credSummary = key === "lark" ? t("使用 lark-cli 凭据") : t("使用 gh CLI 凭据");
    return {
      key,
      name,
      description: CHANNEL_DESCS[key] || "",
      enabled,
      healthTone: health.tone,
      healthText: health.text,
      healthAt: health.at,
      credSummary,
    };
  });

  const allPlugins = pluginData?.plugins || [];

  const filteredChannels = allChannels.filter((c) =>
    matchKw(c.key, c.name, c.description, c.credSummary) && (!onlyActive || c.enabled),
  );
  const filteredApps = apps.filter((a) =>
    matchKw(a.id, a.name, a.description, a.mcpUrl) && (!onlyActive || a.status === "connected"),
  );
  const filteredPlugins = allPlugins.filter((p) =>
    matchKw(p.id, p.name, p.description, p.tools.join(" "), p.roles.join(" "), p.larkPrefixes.join(" "))
    && (!onlyActive || (p.enabled && p.state === "ready")),
  );

  const showChannels = (cat === "all" || cat === "channels") && (filteredChannels.length > 0 || (!keyword && !onlyActive && cat === "channels"));
  const showApps = (cat === "all" || cat === "remote") && (filteredApps.length > 0 || addingApp || (!keyword && !onlyActive));
  const showPlugins = (cat === "all" || cat === "local") && (filteredPlugins.length > 0 || linkingPlugin || (!keyword && !onlyActive));

  const totalInstalled = allChannels.length + apps.length + allPlugins.length;
  const activeCount =
    allChannels.filter((c) => c.enabled).length +
    apps.filter((a) => a.status === "connected").length +
    allPlugins.filter((p) => p.enabled && p.state === "ready").length;
  const errorCount = allPlugins.filter((p) => p.state === "error").length;
  const pendingConnectCount = apps.filter((a) => a.status !== "connected").length;
  const totalFiltered =
    (cat === "all" || cat === "channels" ? filteredChannels.length : 0) +
    (cat === "all" || cat === "remote" ? filteredApps.length : 0) +
    (cat === "all" || cat === "local" ? filteredPlugins.length : 0);

  // 解析检查器抽屉的实时目标对象
  const inspectorTarget: InspectorTarget | null = (() => {
    if (!inspKey) return null;
    if (inspKey.kind === "channel") {
      const item = allChannels.find((c) => c.key === inspKey.id);
      return item ? { kind: "channel", item } : null;
    }
    if (inspKey.kind === "app") {
      const app = apps.find((a) => a.id === inspKey.id);
      return app ? { kind: "app", app } : null;
    }
    const plugin = allPlugins.find((p) => p.id === inspKey.id);
    return plugin ? { kind: "plugin", plugin } : null;
  })();

  const openInspector = (kind: "channel" | "app" | "plugin", id: string) => {
    setInspKey({ kind, id });
  };

  const rowKeyOpen = (e: KeyboardEvent, kind: "channel" | "app" | "plugin", id: string) => {
    if (e.currentTarget !== e.target) return;
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      openInspector(kind, id);
    }
  };

  const go = (item: string | null) => {
    setInspKey(null);
    navigate({ tab: "plugins", item });
  };

  const isEmbeddedStage = activeMode === "custom" && (activeView?.kind === "sources" || activeView?.kind === "iframe");
  const phone = isPhone();
  const navHidden = pluginsNavCollapsed.value && winW > 760;
  const plgAvailW = Math.max(0, winW - (phone ? 0 : SHELL_SLIM_W + SHELL_PAD_W));
  const navW = effectivePaneWidth("pluginsNav", plgAvailW);
  const stageAvailW = Math.max(0, plgAvailW - (navHidden || winW <= 760 ? 0 : navW));
  const inspDocked = !phone && winW > 760 && fitsRightColumn(stageAvailW, PLUGIN_INSP_FIT_W, CHAT_MIN_W);
  const inspOverlay = Boolean(inspectorTarget) && !inspDocked;
  const inspW = effectivePaneWidth("pluginInspector", stageAvailW, inspOverlay);
  const navToggle = (
    <SidebarToggle
      expanded={!navHidden}
      controls="nx-plg-nav"
      action={navHidden ? "expand-plugins-nav" : "collapse-plugins-nav"}
      label={navHidden ? t("展开插件目录") : t("收起插件目录")}
      onClick={() => setPluginsNavCollapsed(!navHidden)}
    />
  );
  const expandNavBtn = navHidden ? navToggle : null;

  return (
    <main
      ref={plgRef}
      class="nx-plg"
      style={`--nx-plg-nav-w:${navW}px;--nx-plg-insp-w:${inspW}px`}
      data-nav-collapsed={pluginsNavCollapsed.value ? "true" : undefined}
      data-nav-snap={navSnap ? "true" : undefined}
      data-insp-open={inspectorTarget ? "true" : undefined}
      data-insp-mode={inspectorTarget ? (inspDocked ? "column" : "overlay") : undefined}
      aria-labelledby="nx-plg-title"
    >
      {/* 左侧目录导航（与设置页 .nx-set-nav 同构，支持拖拽调宽与手动收起，窄屏自动折叠为顶部横条） */}
      <nav id="nx-plg-nav" class="nx-plg-nav" role="tablist" aria-label={t("插件分区")}>
        <div class="nx-plg-nav-brand">
          <div class="nx-plg-nav-brand-l">
            <span class="nx-plg-nav-title">{t("插件")}</span>
            <span class="nx-plg-nav-total mono">{activeCount}/{totalInstalled}</span>
          </div>
          {!navHidden && navToggle}
        </div>

        <div class="nx-plg-nav-group">
          <div class="nx-plg-nav-gh">{t("扩展管理")}</div>
          <button
            type="button"
            role="tab"
            class="nx-plg-nav-item"
            aria-selected={activeMode === "installed"}
            data-on={activeMode === "installed" ? "true" : undefined}
            onClick={() => go(null)}
          >
            <InstalledNavIcon />
            <span class="nx-plg-nav-lbl">{t("已安装")}</span>
            <span class="nx-plg-nav-cnt mono">{totalInstalled}</span>
          </button>
          <button
            type="button"
            role="tab"
            class="nx-plg-nav-item"
            aria-selected={activeMode === "views"}
            data-on={activeMode === "views" ? "true" : undefined}
            onClick={() => go("views")}
          >
            <ViewsNavIcon />
            <span class="nx-plg-nav-lbl">{t("自定义功能")}</span>
            <span class="nx-plg-nav-cnt mono">{views.length}</span>
          </button>
        </div>

        {enabledViews.length > 0 && (
          <div class="nx-plg-nav-group">
            <div class="nx-plg-nav-gh">{t("工作区视图")}</div>
            {enabledViews.map((v) => (
              <button
                key={v.id}
                type="button"
                role="tab"
                class="nx-plg-nav-item"
                aria-selected={curItem === v.id}
                data-on={curItem === v.id ? "true" : undefined}
                data-view-tab={v.id}
                onClick={() => go(v.id)}
              >
                <svg class="nx-nav-ic" viewBox="0 0 20 20" aria-hidden="true">
                  <path d={viewIconPath(v.icon)} />
                </svg>
                <span class="nx-plg-nav-lbl">{t(v.name)}</span>
                {v.pinned && <span class="nx-plg-nav-pin" title={t("已固定在左侧导航栏")} aria-label={t("已固定")} />}
              </button>
            ))}
          </div>
        )}
      </nav>

      {!navHidden && (
        <SplitHandle
          pane="pluginsNav"
          side="left"
          label={t("调整插件目录宽度")}
          value={navW}
          cssVar="--nx-plg-nav-w"
          targetRef={plgRef}
          containerWidth={plgAvailW}
          className="nx-split-hide-760"
          onSnapCollapse={() => { setNavSnap(false); setPluginsNavCollapsed(true); }}
          onPreview={(_, snap) => setNavSnap(snap)}
        />
      )}

      {/* 右侧内容舞台 */}
      <div class="nx-plg-stage" data-mode={activeMode} data-embedded={isEmbeddedStage ? "true" : undefined}>
        {activeMode === "installed" && (
          <div class="nx-plg-scroll">
            <div class="nx-plg-sheet">
              <header class="nx-plg-page-head">
                <div class="nx-plg-page-title">
                  <div class="nx-plg-page-title-row">
                    {expandNavBtn}
                    <h1 id="nx-plg-title">{t("已安装")}</h1>
                  </div>
                  <p class="nx-plg-summary">
                    <span>{t("{0} 项运行中", activeCount)}</span>
                    {pendingConnectCount > 0 && (
                      <>
                        <span class="nx-plg-sep">·</span>
                        <span>{t("{0} 项待连接", pendingConnectCount)}</span>
                      </>
                    )}
                    {errorCount > 0 && (
                      <>
                        <span class="nx-plg-sep">·</span>
                        <span class="nx-plg-err-txt">{t("{0} 项异常", errorCount)}</span>
                      </>
                    )}
                  </p>
                </div>
                <div class="nx-plg-page-acts">
                  <button
                    type="button"
                    class="nx-btn sm"
                    disabled={!!pluginBusy}
                    onClick={() => void refreshAll()}
                  >
                    <RefreshIcon spin={pluginBusy === "refresh"} />
                    <span>{pluginBusy === "refresh" ? t("刷新中…") : t("刷新")}</span>
                  </button>
                  <button type="button" class="nx-btn sm nx-plg-cta" onClick={() => setEditingView("new")}>
                    <PlusIcon />
                    <span>{t("新建自定义功能")}</span>
                  </button>
                </div>
              </header>

              {/* 统一检索与分类筛选条 */}
              <div class="nx-plg-toolbar">
                <label class="nx-plg-search-box">
                  <SearchIcon />
                  <input
                    ref={searchRef}
                    type="search"
                    class="nx-plg-search"
                    value={q}
                    placeholder={t("搜索插件、连接器、MCP 工具或角色")}
                    aria-label={t("搜索插件")}
                    onInput={(e) => setQ((e.currentTarget as HTMLInputElement).value)}
                    onKeyDown={(e) => {
                      if (e.key === "Escape" && q) {
                        e.stopPropagation();
                        setQ("");
                      }
                    }}
                  />
                  {q ? (
                    <button
                      type="button"
                      class="nx-plg-search-clear"
                      aria-label={t("清空搜索")}
                      onClick={() => { setQ(""); searchRef.current?.focus(); }}
                    >
                      ✕
                    </button>
                  ) : (
                    <kbd class="nx-plg-search-kbd">/</kbd>
                  )}
                </label>

                <div class="nx-plg-filter-acts">
                  <div class="nx-segctl" role="group" aria-label={t("按类型筛选")}>
                    <button type="button" data-on={cat === "all" ? "true" : undefined} onClick={() => setCat("all")}>{t("全部")}</button>
                    <button type="button" data-on={cat === "channels" ? "true" : undefined} onClick={() => setCat("channels")}>{t("渠道")}</button>
                    <button type="button" data-on={cat === "remote" ? "true" : undefined} onClick={() => setCat("remote")}>{t("远程 MCP")}</button>
                    <button type="button" data-on={cat === "local" ? "true" : undefined} onClick={() => setCat("local")}>{t("本地插件")}</button>
                  </div>
                  <button
                    type="button"
                    class="nx-btn sm nx-plg-active-filter"
                    data-on={onlyActive ? "true" : undefined}
                    aria-pressed={onlyActive}
                    onClick={() => setOnlyActive((v) => !v)}
                  >
                    <span class="nx-plg-filter-dot" aria-hidden="true" />
                    <span>{t("仅运行中")}</span>
                  </button>
                </div>
              </div>

              {manualAppId && (!inspKey || inspKey.kind !== "app" || inspKey.id !== manualAppId) && (
                <div class="nx-plg-callback-box">
                  <span class="nx-plg-callback-hint">{t("若浏览器完成授权后未自动跳回本机，可粘贴地址栏中的回调链接完成绑定：")}</span>
                  <div class="nx-plg-callback-row">
                    <input
                      type="url"
                      class="nx-plg-input nx-plg-grow"
                      placeholder="http://localhost:4517/api/plugins/oauth/callback?code=...&state=..."
                      value={manualCallbackUrl}
                      onInput={(e) => setManualCallbackUrl((e.currentTarget as HTMLInputElement).value)}
                    />
                    <button type="button" class="nx-btn sm primary" disabled={appBusy === "manual" || !manualCallbackUrl.trim()} onClick={() => void completeManualOAuth()}>
                      {t("完成绑定")}
                    </button>
                    <button type="button" class="nx-btn sm ghost" onClick={() => { setManualAppId(""); setManualCallbackUrl(""); }}>
                      {t("收起")}
                    </button>
                  </div>
                </div>
              )}

              {(keyword || onlyActive) && totalFiltered === 0 && (
                <div class="nx-plg-empty-box">
                  <p>{t("没有匹配的扩展或连接器")}</p>
                  <button type="button" class="nx-btn sm" onClick={() => { setQ(""); setCat("all"); setOnlyActive(false); }}>
                    {t("清除筛选")}
                  </button>
                </div>
              )}

              {/* 1. 渠道与事件源 */}
              {showChannels && (
                <section class="nx-plg-section">
                  <div class="nx-plg-sec-h">
                    <div class="nx-plg-sec-title">
                      <h2>{t("渠道与事件源")}</h2>
                      <span class="nx-plg-sec-cnt">{filteredChannels.length}</span>
                      <span class="nx-plg-sec-sub">{t("监听飞书消息与代码仓库事件，自动分流生成待办或触发角色协作")}</span>
                    </div>
                    <button type="button" class="nx-btn sm ghost" onClick={() => go("sources")}>
                      <span>{t("打开消息与外部会话")}</span>
                    </button>
                  </div>

                  <div class="nx-plg-panel">
                    {filteredChannels.map((ch) => {
                      const statusTone = !ch.enabled ? "idle" : ch.healthTone === "ok" ? "ok" : ch.healthTone === "bad" ? "bad" : "warn";
                      const statusLabel = ch.enabled ? t("已启用") : t("未启用");
                      const selected = inspKey?.kind === "channel" && inspKey.id === ch.key;
                      return (
                        <article
                          key={ch.key}
                          class="nx-plg-row"
                          data-channel={ch.key}
                          data-selected={selected ? "true" : undefined}
                          tabIndex={0}
                          onClick={() => openInspector("channel", ch.key)}
                          onKeyDown={(e) => rowKeyOpen(e as unknown as KeyboardEvent, "channel", ch.key)}
                        >
                          <span class="nx-plg-icon" data-source={ch.key} data-off={!ch.enabled ? "true" : undefined}>
                            <ChannelGlyph id={ch.key} />
                          </span>

                          <div class="nx-plg-row-main">
                            <div class="nx-plg-row-top">
                              <b class="nx-plg-name">{t(ch.name)}</b>
                              <span class="nx-plg-status" data-tone={statusTone}>
                                <i />
                                {statusLabel}
                              </span>
                            </div>
                            <p class="nx-plg-desc">{t(ch.description)}</p>
                            <div class="nx-plg-specs">
                              <span>{ch.credSummary}</span>
                              {ch.enabled && ch.healthText && (
                                <>
                                  <span class="nx-plg-sep">·</span>
                                  <span>
                                    {ch.healthAt ? `${t("最近心跳")} ${ageText(ch.healthAt, Date.now(), t)}` : t(ch.healthText)}
                                  </span>
                                </>
                              )}
                            </div>
                          </div>

                          <div class="nx-plg-row-acts" onClick={(e) => e.stopPropagation()}>
                            {ch.key === "lark" && (
                              <button type="button" class="nx-btn sm ghost" onClick={() => go("sources")}>
                                {t("消息流")}
                              </button>
                            )}
                            <button type="button" class="nx-btn sm" onClick={() => navigate({ tab: "settings", item: "connectors" })}>
                              {t("参数设置")}
                            </button>
                            <span class="nx-plg-chev" aria-hidden="true"><ChevronRightIcon /></span>
                          </div>
                        </article>
                      );
                    })}
                  </div>
                </section>
              )}

              {/* 2. 远程应用连接器 · MCP OAuth */}
              {showApps && (
                <section class="nx-plg-section">
                  <div class="nx-plg-sec-h">
                    <div class="nx-plg-sec-title">
                      <h2>{t("远程应用连接器")}</h2>
                      <span class="nx-plg-sec-cnt">{filteredApps.length}</span>
                      <span class="nx-plg-sec-sub">{t("一次 OAuth 2.1 授权全引擎共享，网关层强制只读")}</span>
                    </div>
                    <div class="nx-plg-sec-acts">
                      <button type="button" class="nx-btn sm ghost" onClick={() => setAddingApp((v) => !v)}>
                        {addingApp ? t("收起") : t("＋ 添加远程 MCP")}
                      </button>
                    </div>
                  </div>

                  {addingApp && (
                    <div class="nx-plg-inline-form">
                      <input
                        type="text"
                        class="nx-plg-input"
                        value={newAppId}
                        placeholder={t("应用 ID（如 stripe）")}
                        onInput={(e) => setNewAppId((e.currentTarget as HTMLInputElement).value)}
                      />
                      <input
                        type="text"
                        class="nx-plg-input"
                        value={newAppName}
                        placeholder={t("显示名称（如 Stripe）")}
                        onInput={(e) => setNewAppName((e.currentTarget as HTMLInputElement).value)}
                      />
                      <input
                        type="url"
                        class="nx-plg-input nx-plg-grow"
                        value={newAppUrl}
                        placeholder="https://mcp.example.com"
                        onInput={(e) => setNewAppUrl((e.currentTarget as HTMLInputElement).value)}
                      />
                      <button
                        type="button"
                        class="nx-btn sm primary"
                        disabled={!!appBusy || !newAppId.trim() || !newAppName.trim() || !newAppUrl.trim()}
                        onClick={() => void saveCustomApp()}
                      >
                        {t("保存应用")}
                      </button>
                    </div>
                  )}

                  {filteredApps.length > 0 && (
                    <div class="nx-plg-panel">
                      {filteredApps.map((app) => {
                        const ok = app.status === "connected";
                        const tone = ok ? "ok" : app.status === "expired" || app.status === "attention" ? "warn" : "idle";
                        const selected = inspKey?.kind === "app" && inspKey.id === app.id;
                        return (
                          <article
                            key={app.id}
                            class="nx-plg-row"
                            data-app-id={app.id}
                            data-selected={selected ? "true" : undefined}
                            tabIndex={0}
                            onClick={() => openInspector("app", app.id)}
                            onKeyDown={(e) => rowKeyOpen(e as unknown as KeyboardEvent, "app", app.id)}
                          >
                            <span class="nx-plg-icon" data-kind="remote" data-connected={ok ? "true" : undefined}>
                              <RemoteAppGlyph id={app.id} category={app.category} />
                            </span>

                            <div class="nx-plg-row-main">
                              <div class="nx-plg-row-top">
                                <b class="nx-plg-name">{t(app.name)}</b>
                                <span class="nx-plg-status" data-tone={tone}>
                                  <i />
                                  {ok ? t("已连接") : app.status === "expired" ? t("授权已过期") : t("未连接")}
                                </span>
                              </div>
                              <p class="nx-plg-desc">{t(app.description)}</p>
                              {app.lastError && <p class="nx-plg-row-err">{app.lastError}</p>}
                              <div class="nx-plg-specs">
                                {app.readOnly && (
                                  <>
                                    <span>{t("只读安全墙")}</span>
                                    <span class="nx-plg-sep">·</span>
                                  </>
                                )}
                                <span class="mono">{displayHost(app.mcpUrl)}</span>
                              </div>
                            </div>

                            <div class="nx-plg-row-acts" onClick={(e) => e.stopPropagation()}>
                              <button
                                type="button"
                                class={`nx-btn sm ${ok ? "ghost" : "nx-plg-connect"}`}
                                disabled={!!appBusy}
                                onClick={() => void connectApp(app)}
                              >
                                {appBusy === `conn:${app.id}` ? t("连接中…") : ok ? t("重新授权") : t("连接账户")}
                              </button>
                              {ok && (
                                <button type="button" class="nx-btn sm ghost" disabled={!!appBusy} onClick={() => void disconnectApp(app)}>
                                  {t("断开")}
                                </button>
                              )}
                              {!app.builtin && app.category === "custom" && (
                                <button type="button" class="nx-btn sm ghost" disabled={!!appBusy} onClick={() => void removeApp(app)}>
                                  {t("移除")}
                                </button>
                              )}
                              <span class="nx-plg-chev" aria-hidden="true"><ChevronRightIcon /></span>
                            </div>
                          </article>
                        );
                      })}
                    </div>
                  )}
                </section>
              )}

              {/* 3. 本地标准插件 */}
              {showPlugins && (
                <section class="nx-plg-section">
                  <div class="nx-plg-sec-h">
                    <div class="nx-plg-sec-title">
                      <h2>{t("本地标准插件")}</h2>
                      <span class="nx-plg-sec-cnt">{filteredPlugins.length}</span>
                      <span class="nx-plg-sec-sub">{t("兼容 ownward.plugin.json / Claude Code / Codex / .mcp.json")}</span>
                    </div>
                    <div class="nx-plg-sec-acts">
                      <button type="button" class="nx-btn sm ghost" onClick={() => setLinkingPlugin((v) => !v)}>
                        {linkingPlugin ? t("收起") : t("＋ 接入本地目录")}
                      </button>
                    </div>
                  </div>

                  {linkingPlugin && (
                    <div class="nx-plg-inline-form">
                      <input
                        type="text"
                        class="nx-plg-input nx-plg-grow"
                        placeholder="~/workspace/my-plugin"
                        value={linkDir}
                        onInput={(e) => setLinkDir((e.currentTarget as HTMLInputElement).value)}
                      />
                      <button type="button" class="nx-btn sm primary" disabled={pluginBusy === "link" || !linkDir.trim()} onClick={() => void submitLinkPlugin()}>
                        {t("软链接入插件库")}
                      </button>
                    </div>
                  )}

                  {filteredPlugins.length > 0 ? (
                    <div class="nx-plg-panel">
                      {filteredPlugins.map((p) => {
                        const isOn = p.enabled && p.state !== "disabled";
                        const tone = p.state === "ready" ? "ok" : p.state === "error" ? "bad" : "idle";
                        const panel = p.panelTitle && p.state === "ready" && !isRemoteSession()
                          ? views.find(v => v.localOnly && v.pluginId === p.id && v.id === p.id) : undefined;
                        const selected = inspKey?.kind === "plugin" && inspKey.id === p.id;
                        const specs: string[] = [];
                        if (p.tools.length > 0) specs.push(t("{0} 个 MCP 工具", p.tools.length));
                        if (p.hasSkill) specs.push("SKILL.md");
                        if (p.roles.length > 0) specs.push(t("{0} 个绑定角色", p.roles.length));
                        if ((p.monitorsCount || 0) > 0) specs.push(t("{0} 项实时监控", p.monitorsCount!));
                        if (p.larkPrefixes.length > 0) specs.push(t("{0} 个飞书触发词", p.larkPrefixes.length));

                        return (
                          <article
                            key={p.id}
                            class="nx-plg-row"
                            data-plugin-id={p.id}
                            data-off={!isOn ? "true" : undefined}
                            data-selected={selected ? "true" : undefined}
                            tabIndex={0}
                            onClick={() => openInspector("plugin", p.id)}
                            onKeyDown={(e) => rowKeyOpen(e as unknown as KeyboardEvent, "plugin", p.id)}
                          >
                            <span class="nx-plg-icon" data-kind="local" data-off={!isOn ? "true" : undefined}>
                              <LocalPluginGlyph id={p.id} hasWeb={!!p.webUrl} hasMonitor={(p.monitorsCount || 0) > 0} />
                            </span>

                            <div class="nx-plg-row-main">
                              <div class="nx-plg-row-top">
                                <b class="nx-plg-name">{p.name}</b>
                                <span class="nx-plg-ver mono">v{p.version}</span>
                                <span class="nx-plg-status" data-tone={tone}>
                                  <i />
                                  {p.state === "ready" ? t("运行中") : p.state === "error" ? t("异常") : t("已停用")}
                                </span>
                              </div>
                              <p class="nx-plg-desc">{p.description}</p>
                              {p.error && <p class="nx-plg-row-err">{p.error}</p>}
                              {specs.length > 0 && (
                                <div class="nx-plg-specs">
                                  {specs.map((s, idx) => (
                                    <span key={s} class="nx-plg-spec-item">
                                      {idx > 0 && <span class="nx-plg-sep">·</span>}
                                      <span>{s}</span>
                                    </span>
                                  ))}
                                </div>
                              )}
                            </div>

                            <div class="nx-plg-row-acts" onClick={(e) => e.stopPropagation()}>
                              {panel && (
                                <button class="nx-btn sm ghost" type="button" onClick={() => go(panel.id)}>{t(p.panelTitle!)}</button>
                              )}
                              {safeUrl(p.webUrl) && (
                                <a class="nx-btn sm ghost" href={safeUrl(p.webUrl)} target="_blank" rel="noopener noreferrer">
                                  <span>{t("打开面板")}</span>
                                  <ExternalIcon />
                                </a>
                              )}
                              <button
                                type="button"
                                role="switch"
                                class="nx-plg-switch"
                                aria-checked={isOn}
                                aria-label={isOn ? t("停用 {0}", p.name) : t("启用 {0}", p.name)}
                                title={isOn ? t("停用") : t("启用")}
                                disabled={!!pluginBusy}
                                onClick={() => void toggleLocalPlugin(p)}
                              >
                                <span class="nx-plg-switch-thumb" />
                              </button>
                              <span class="nx-plg-chev" aria-hidden="true"><ChevronRightIcon /></span>
                            </div>
                          </article>
                        );
                      })}
                    </div>
                  ) : pluginData && !keyword && !onlyActive ? (
                    <div class="nx-plg-empty-box">
                      <p>{t("目录 {0} 下暂未发现本地插件", pluginData.pluginsRoot)}</p>
                    </div>
                  ) : null}
                </section>
              )}
            </div>
          </div>
        )}

        {activeMode === "views" && (
          <div class="nx-plg-scroll">
            <div class="nx-plg-sheet">
              <header class="nx-plg-page-head">
                <div class="nx-plg-page-title">
                  <div class="nx-plg-page-title-row">
                    {expandNavBtn}
                    <h1 id="nx-plg-title">{t("自定义功能")}</h1>
                  </div>
                  <p class="nx-plg-summary">{t("用声明式数据看板或本地 Web 页面组合连接器能力，常用视图可固定到左侧主导航栏")}</p>
                </div>
                <div class="nx-plg-page-acts">
                  <button type="button" class="nx-btn sm nx-plg-cta" onClick={() => setEditingView("new")}>
                    <PlusIcon />
                    <span>{t("新建自定义功能")}</span>
                  </button>
                </div>
              </header>

              <div class="nx-plg-panel">
                {views.map((v) => {
                  const kindLabel = v.kind === "declarative"
                    ? t("声明式数据看板")
                    : v.kind === "iframe"
                      ? t("嵌入 Web 页面")
                      : t("内置视图");
                  const originLabel = v.origin === "user" ? t("自定义") : v.origin === "plugin" ? t("插件提供") : v.kind === "sources" ? "" : t("内置");
                  const sourceText = v.dataSource?.path
                    || (v.dataSource?.toolName ? `${v.dataSource.appId}:${v.dataSource.toolName}` : "")
                    || v.iframeUrl
                    || "";
                  return (
                    <article key={v.id} class="nx-plg-row nx-plg-view-row" data-view-id={v.id} data-off={!v.enabled ? "true" : undefined}>
                      <span class="nx-plg-icon" data-kind="view" data-off={!v.enabled ? "true" : undefined}>
                        <svg viewBox="0 0 20 20" aria-hidden="true"><path d={viewIconPath(v.icon)} /></svg>
                      </span>

                      <div class="nx-plg-row-main">
                        <div class="nx-plg-row-top">
                          <b class="nx-plg-name">{t(v.name)}</b>
                          {v.pinned && (
                            <span class="nx-plg-status" data-tone="ok">
                              <i />
                              {t("已固定侧栏")}
                            </span>
                          )}
                          {!v.enabled && (
                            <span class="nx-plg-status" data-tone="idle">
                              <i />
                              {t("已停用")}
                            </span>
                          )}
                        </div>
                        <p class="nx-plg-desc">{t(v.description)}</p>
                        <div class="nx-plg-specs">
                          <span>{kindLabel}</span>
                          {originLabel && (
                            <>
                              <span class="nx-plg-sep">·</span>
                              <span>{originLabel}</span>
                            </>
                          )}
                          {sourceText && (
                            <>
                              <span class="nx-plg-sep">·</span>
                              <span class="mono">{sourceText}</span>
                            </>
                          )}
                        </div>
                      </div>

                      <div class="nx-plg-row-acts">
                        {v.enabled && (
                          <button type="button" class="nx-btn sm" onClick={() => go(v.id)}>
                            {t("打开")}
                          </button>
                        )}
                        <button
                          type="button"
                          class={`nx-btn sm ghost nx-plg-pin-btn${v.pinned ? " is-pinned" : ""}`}
                          disabled={!!viewBusy || !v.enabled}
                          onClick={() => void togglePinView(v)}
                        >
                          <PinIcon />
                          <span>{v.pinned ? t("取消固定") : t("固定到左侧栏")}</span>
                        </button>
                        {!v.localOnly && <details class="more nx-plg-more">
                          <summary aria-label={t("更多操作")}>⋯</summary>
                          <div class="menu">
                            {v.kind !== "sources" && (
                              <button type="button" onClick={() => setEditingView(v)}>
                                {t("编辑定义")}
                              </button>
                            )}
                            <button type="button" disabled={!!viewBusy} onClick={() => void toggleEnableView(v)}>
                              {v.enabled ? t("停用") : t("启用")}
                            </button>
                            <button type="button" disabled={!!viewBusy} onClick={() => void removeOrResetView(v)}>
                              {v.origin === "user" ? t("删除") : t("重置默认")}
                            </button>
                          </div>
                        </details>}
                      </div>
                    </article>
                  );
                })}
              </div>
            </div>
          </div>
        )}

        {activeMode === "custom" && (
          !activeView ? (
            <div class="nx-state" data-state="empty">{t("未找到该自定义功能视图")}</div>
          ) : (
            <div class="nx-plg-view-shell">
              <header class="nx-plg-view-head">
                <div class="nx-plg-view-head-l">
                  {expandNavBtn}
                  <svg class="nx-nav-ic" viewBox="0 0 20 20" aria-hidden="true">
                    <path d={viewIconPath(activeView.icon)} />
                  </svg>
                  <h1 id="nx-plg-title">{t(activeView.name)}</h1>
                </div>
                <div class="nx-plg-view-head-r">
                  {activeView.kind === "iframe" && !activeView.localOnly && safeUrl(activeView.iframeUrl) && (
                    <a class="nx-btn sm ghost" href={safeUrl(activeView.iframeUrl)} target="_blank" rel="noopener noreferrer">
                      <span>{t("新窗口打开")}</span>
                      <ExternalIcon />
                    </a>
                  )}
                  {activeView.kind !== "sources" && !activeView.localOnly && (
                    <button type="button" class="nx-btn sm ghost" onClick={() => setEditingView(activeView)}>
                      {t("编辑定义")}
                    </button>
                  )}
                  <button
                    type="button"
                    class={`nx-btn sm ${activeView.pinned ? "primary" : ""}`}
                    disabled={viewBusy === `pin:${activeView.id}`}
                    onClick={() => void togglePinView(activeView)}
                  >
                    <PinIcon />
                    <span>{activeView.pinned ? t("已固定在侧栏") : t("固定到左侧栏")}</span>
                  </button>
                </div>
              </header>

              {activeView.kind === "sources" ? (
                <div class="nx-plg-embedded-body">
                  <SourcesPage embedded />
                </div>
              ) : activeView.kind === "iframe" ? (
                <div class="nx-plg-iframe-wrap">
                  {isRemoteSession() && !activeView.iframeUrl?.startsWith("/api/plugins/") && isLoopbackUrl(activeView.iframeUrl) ? (
                    <div class="nx-state" data-remote-loopback-iframe="true">
                      {t("该嵌入视图指向宿主机本机地址（{0}），在远程客户端上无法直接访问。", activeView.iframeUrl || "")}
                    </div>
                  ) : (
                    <iframe
                      class="nx-plg-iframe"
                      title={activeView.name}
                      src={activeView.iframeUrl?.startsWith("/api/plugins/") ? activeView.iframeUrl : (safeUrl(activeView.iframeUrl) || "about:blank")}
                    />
                  )}
                </div>
              ) : (
                <div class="nx-plg-scroll">
                  <div class="nx-plg-sheet wide">
                    <DeclarativeView spec={activeView} apps={apps} onReloadApps={loadApps} />
                  </div>
                </div>
              )}
            </div>
          )
        )}
      </div>

      {inspectorTarget && !phone && (
        <SplitHandle
          pane="pluginInspector"
          side="right"
          label={t("调整插件详情面板宽度")}
          value={inspW}
          cssVar="--nx-plg-insp-w"
          targetRef={plgRef}
          containerWidth={stageAvailW}
          overlay={inspOverlay}
        />
      )}

      {inspectorTarget && (
        <PluginInspector
          target={inspectorTarget}
          overlay={inspOverlay}
          appBusy={appBusy}
          pluginBusy={pluginBusy}
          manualAppId={manualAppId}
          manualCallbackUrl={manualCallbackUrl}
          onChangeManualUrl={setManualCallbackUrl}
          onCompleteManualOAuth={() => void completeManualOAuth()}
          onClearManual={() => { setManualAppId(""); setManualCallbackUrl(""); }}
          onClose={() => setInspKey(null)}
          onOpenSettings={() => navigate({ tab: "settings", item: "connectors" })}
          onOpenSources={() => go("sources")}
          onConnectApp={(app) => void connectApp(app)}
          onDisconnectApp={(app) => void disconnectApp(app)}
          onRemoveApp={(app) => void removeApp(app)}
          onTogglePlugin={(p) => void toggleLocalPlugin(p)}
          onUnlinkPlugin={(p) => void unlinkLocalPlugin(p)}
        />
      )}

      {editingView && (
        <ViewEditorDialog
          initial={editingView === "new" ? null : editingView}
          onClose={() => setEditingView(null)}
          onSaved={(nextViews, savedId) => {
            setViews(nextViews);
            setEditingView(null);
            go(savedId);
          }}
        />
      )}
    </main>
  );
}
