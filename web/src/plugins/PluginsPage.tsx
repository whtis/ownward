// 「插件」一级中心页（?tab=plugins & ?tab=plugins&item=<viewId>）：
// 1. 「已安装」：统一管理飞书 / GitHub / Gmail 事件源、IBKR / 长桥 / 自定义远程 MCP OAuth 连接器、以及 ~/.ownward/plugins 本地标准插件；
// 2. 「自定义功能」：管理与新建声明式数据看板或插件 Web 面板（支持一键「固定到左侧栏」），「资产总览」与「消息与外部会话」均作为标准视图承载于此。
import { useEffect, useState } from "preact/hooks";
import { safeUrl } from "../conversation/md.ts";
import { t } from "../i18n.ts";
import { navigate, route } from "../router.ts";
import { rawGet, rawPost } from "../settings/net.ts";
import { SOURCE_NAMES, sourceHealth } from "../settings/run-model.ts";
import { SourcesPage } from "../sources/SourcesPage.tsx";
import { daemonState } from "../state.ts";
import { applyPinnedViews, viewIconPath, type PinnedViewItem } from "../state/pinned-views.ts";
import { toast } from "../state/toast.ts";
import { DeclarativeView, type CustomViewSpec, type RemoteAppStatus } from "./DeclarativeView.tsx";
import { ViewEditorDialog } from "./ViewEditorDialog.tsx";

interface LocalPluginEntry {
  id: string;
  name: string;
  version: string;
  description: string;
  displayDir?: string;
  isSymlink?: boolean;
  manifestFormat?: string;
  enabled: boolean;
  state: "ready" | "disabled" | "error";
  error?: string;
  tools: string[];
  larkPrefixes: string[];
  roles: string[];
  allowedCommands: string[];
  hasSkill: boolean;
  shiftsCount: number;
  monitorsCount?: number;
  webUrl?: string;
}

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

const CHANNEL_DESCS: Record<string, string> = {
  lark: "飞书私聊/群聊消息接入、审批回调卡片与主动通知投递。",
  github: "仓库 PR 评审、Issue 与 CI 状态变更订阅分流。",
  gmail: "邮件收件箱摘要提取与重要来信行动项分流。",
};

export function PluginsPage() {
  const curItem = route.value.item;
  const [q, setQ] = useState("");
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
      setViews(Array.isArray(r.body.views) ? r.body.views : []);
      if (Array.isArray(r.body.pinned)) applyPinnedViews(r.body.pinned);
    }
  };

  useEffect(() => {
    void loadApps();
    void loadPlugins(false);
    void loadViews();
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
    toast(nextEnabled ? t("已启用插件 {0}", p.name) : t("已停用插件 {0}", p.name));
  };

  const submitLinkPlugin = async () => {
    if (!linkDir.trim()) return;
    setPluginBusy("link");
    const r = await rawPost<PluginListPayload & { msg?: string }>("/api/plugins/link", {
      targetDir: linkDir.trim(),
      replace: true,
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
    toast(t("本地插件已接入"));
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

  const channels = SOURCE_NAMES.filter(([k, name]) => matchKw(k, name, CHANNEL_DESCS[k]));
  const filteredApps = apps.filter((a) => matchKw(a.id, a.name, a.description, a.mcpUrl));
  const filteredPlugins = (pluginData?.plugins || []).filter((p) =>
    matchKw(p.id, p.name, p.description, p.tools.join(" "), p.roles.join(" ")),
  );

  return (
    <main class="nx-plg" aria-labelledby="nx-plg-title">
      <header class="nx-plg-head">
        <div class="nx-plg-head-l">
          <h1 id="nx-plg-title">{activeView ? t(activeView.name) : t("插件")}</h1>
          <nav class="nx-segctl nx-plg-tabs" role="tablist" aria-label={t("插件分区")}>
            <button
              type="button"
              role="tab"
              aria-selected={activeMode === "installed"}
              data-on={activeMode === "installed" ? "true" : undefined}
              onClick={() => navigate({ tab: "plugins", item: null })}
            >
              {t("已安装")}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeMode === "views"}
              data-on={activeMode === "views" ? "true" : undefined}
              onClick={() => navigate({ tab: "plugins", item: "views" })}
            >
              {t("自定义功能")}
            </button>
            {enabledViews.map((v) => (
              <button
                key={v.id}
                type="button"
                role="tab"
                aria-selected={curItem === v.id}
                data-on={curItem === v.id ? "true" : undefined}
                data-view-tab={v.id}
                onClick={() => navigate({ tab: "plugins", item: v.id })}
              >
                {t(v.name)}
              </button>
            ))}
          </nav>
        </div>

        <div class="nx-plg-head-r">
          {activeView ? (
            <>
              <button
                type="button"
                class={`nx-btn sm ${activeView.pinned ? "primary" : "ghost"}`}
                disabled={viewBusy === `pin:${activeView.id}`}
                onClick={() => void togglePinView(activeView)}
              >
                {activeView.pinned ? t("已固定在侧栏") : t("固定到左侧栏")}
              </button>
              {activeView.kind !== "sources" && (
                <button type="button" class="nx-btn sm ghost" onClick={() => setEditingView(activeView)}>
                  {t("编辑定义")}
                </button>
              )}
            </>
          ) : (
            <button type="button" class="nx-btn sm primary" onClick={() => setEditingView("new")}>
              {t("＋ 新建自定义功能")}
            </button>
          )}
        </div>
      </header>

      <div class="nx-plg-body" data-mode={activeMode}>
        {activeMode === "installed" && (
          <div class="nx-plg-installed">
            <div class="nx-plg-toolbar">
              <input
                type="search"
                class="nx-in nx-plg-search"
                value={q}
                placeholder={t("搜索已安装的连接器或插件（飞书、GitHub、IBKR、长桥、Ownup…）")}
                aria-label={t("搜索插件")}
                onInput={(e) => setQ((e.currentTarget as HTMLInputElement).value)}
              />
            </div>

            {/* 1. 渠道与事件源（飞书 / GitHub / Gmail） */}
            <section class="nx-plg-section">
              <div class="nx-plg-sec-h">
                <div>
                  <h2>{t("渠道与事件源")}</h2>
                  <p class="nx-dim">{t("监听外部消息、邮件与代码仓库通知，分流生成待办或触发角色协作")}</p>
                </div>
                <button type="button" class="nx-btn sm ghost" onClick={() => navigate({ tab: "plugins", item: "sources" })}>
                  {t("打开消息与外部会话")}
                </button>
              </div>
              <div class="nx-plg-grid">
                {channels.map(([key, name]) => {
                  const on = !!st?.sources?.[key];
                  const health = st ? sourceHealth(key, st) : { tone: "hollow" as const, text: "读取中" };
                  const cred = key === "gmail"
                    ? (st?.gmailConfigured ? t("已授权 OAuth") : t("未授权（运行 bun scripts/gmail-auth.ts）"))
                    : key === "lark"
                      ? t("使用 lark-cli 凭据")
                      : t("使用 gh CLI 凭据");
                  return (
                    <article key={key} class="nx-plg-item" data-channel={key}>
                      <div class="nx-plg-item-top">
                        <div class="nx-plg-item-title">
                          <span class="nx-plg-dot" data-tone={on ? (health.tone === "ok" ? "ok" : health.tone === "bad" ? "bad" : "warn") : "idle"} />
                          <b>{t(name)}</b>
                          <span class="nx-tag" data-tone={on ? "ok" : undefined}>{on ? t("已启用") : t("未启用")}</span>
                        </div>
                        <div class="nx-plg-item-acts">
                          {key === "lark" && (
                            <button type="button" class="nx-btn sm ghost" onClick={() => navigate({ tab: "plugins", item: "sources" })}>
                              {t("消息流")}
                            </button>
                          )}
                          <button type="button" class="nx-btn sm" onClick={() => navigate({ tab: "settings", item: "connectors" })}>
                            {t("参数设置")}
                          </button>
                        </div>
                      </div>
                      <p class="nx-dim">{t(CHANNEL_DESCS[key] || "")}</p>
                      <div class="nx-plg-meta">
                        <span class="nx-plg-chip">{cred}</span>
                        {on && health.text && <span class="nx-plg-chip">{t(health.text)}</span>}
                      </div>
                    </article>
                  );
                })}
              </div>
            </section>

            {/* 2. 远程应用连接器（IBKR / 长桥 / 自定义 MCP OAuth） */}
            <section class="nx-plg-section">
              <div class="nx-plg-sec-h">
                <div>
                  <h2>{t("远程应用连接器 · MCP OAuth")}</h2>
                  <p class="nx-dim">{t("一次浏览器 OAuth 2.1 授权，Claude / Codex / Antigravity 与主助手全引擎共享，网关层强制只读保护")}</p>
                </div>
                <div class="nx-plg-sec-acts">
                  <button type="button" class="nx-btn sm ghost" onClick={() => setAddingApp((v) => !v)}>
                    {addingApp ? t("收起") : t("＋ 添加远程 MCP")}
                  </button>
                </div>
              </div>

              {addingApp && (
                <div class="nx-plg-inline-form">
                  <input type="text" class="nx-in" value={newAppId} placeholder={t("应用 ID（如 stripe）")} onInput={(e) => setNewAppId((e.currentTarget as HTMLInputElement).value)} />
                  <input type="text" class="nx-in" value={newAppName} placeholder={t("显示名称（如 Stripe）")} onInput={(e) => setNewAppName((e.currentTarget as HTMLInputElement).value)} />
                  <input type="url" class="nx-in nx-plg-grow" value={newAppUrl} placeholder="https://mcp.example.com" onInput={(e) => setNewAppUrl((e.currentTarget as HTMLInputElement).value)} />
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

              {manualAppId && (
                <div class="nx-plg-callback-box">
                  <span class="nx-dim">{t("若浏览器完成授权后未自动跳回本机，可粘贴地址栏中的回调链接完成绑定：")}</span>
                  <div class="nx-plg-callback-row">
                    <input
                      type="url"
                      class="nx-in"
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

              <div class="nx-plg-grid">
                {filteredApps.map((app) => {
                  const ok = app.status === "connected";
                  return (
                    <article key={app.id} class="nx-plg-item" data-app-id={app.id}>
                      <div class="nx-plg-item-top">
                        <div class="nx-plg-item-title">
                          <span class="nx-plg-dot" data-tone={ok ? "ok" : app.status === "expired" || app.status === "attention" ? "warn" : "idle"} />
                          <b>{t(app.name)}</b>
                          <span class="nx-tag" data-tone={ok ? "ok" : app.status === "expired" ? "warn" : undefined}>
                            {ok ? t("已连接") : app.status === "expired" ? t("授权已过期") : t("未连接")}
                          </span>
                        </div>
                        <div class="nx-plg-item-acts">
                          <button
                            type="button"
                            class={`nx-btn sm ${ok ? "ghost" : "primary"}`}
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
                        </div>
                      </div>
                      <p class="nx-dim">{t(app.description)}</p>
                      {app.lastError && <p class="nx-dv-acc-err">{app.lastError}</p>}
                      <div class="nx-plg-meta">
                        {app.readOnly && <span class="nx-plg-chip">{t("只读安全墙")}</span>}
                        <span class="nx-plg-chip mono">{app.mcpUrl}</span>
                      </div>
                    </article>
                  );
                })}
              </div>
            </section>

            {/* 3. 本地标准插件（~/.ownward/plugins） */}
            <section class="nx-plg-section">
              <div class="nx-plg-sec-h">
                <div>
                  <h2>{t("本地标准插件")}</h2>
                  <p class="nx-dim">{t("兼容 ownward.plugin.json / Claude Code / Codex / .mcp.json 规范，支持按需拉起 Stdio 工具、角色技能与后台监控")}</p>
                </div>
                <div class="nx-plg-sec-acts">
                  <button type="button" class="nx-btn sm ghost" disabled={!!pluginBusy} onClick={() => void loadPlugins(true)}>
                    {pluginBusy === "refresh" ? t("刷新中…") : t("刷新")}
                  </button>
                  <button type="button" class="nx-btn sm ghost" onClick={() => setLinkingPlugin((v) => !v)}>
                    {linkingPlugin ? t("收起") : t("＋ 接入本地目录")}
                  </button>
                </div>
              </div>

              {linkingPlugin && (
                <div class="nx-plg-inline-form">
                  <input
                    type="text"
                    class="nx-in nx-plg-grow"
                    placeholder="~/workspace/my-plugin"
                    value={linkDir}
                    onInput={(e) => setLinkDir((e.currentTarget as HTMLInputElement).value)}
                  />
                  <button type="button" class="nx-btn sm primary" disabled={pluginBusy === "link" || !linkDir.trim()} onClick={() => void submitLinkPlugin()}>
                    {t("软链接入插件库")}
                  </button>
                </div>
              )}

              <div class="nx-plg-grid">
                {filteredPlugins.map((p) => (
                  <article key={p.id} class="nx-plg-item" data-plugin-id={p.id}>
                    <div class="nx-plg-item-top">
                      <div class="nx-plg-item-title">
                        <span class="nx-plg-dot" data-tone={p.state === "ready" ? "ok" : p.state === "error" ? "bad" : "idle"} />
                        <b>{p.name}</b>
                        <span class="mono nx-dim">v{p.version}</span>
                        <span class="nx-tag" data-tone={p.state === "ready" ? "ok" : p.state === "error" ? "bad" : undefined}>
                          {p.state === "ready" ? t("运行中") : p.state === "error" ? t("异常") : t("已停用")}
                        </span>
                      </div>
                      <div class="nx-plg-item-acts">
                        {safeUrl(p.webUrl) && (
                          <a class="nx-btn sm ghost" href={safeUrl(p.webUrl)} target="_blank" rel="noopener noreferrer">
                            {t("打开面板")}
                          </a>
                        )}
                        <button type="button" class="nx-btn sm" disabled={!!pluginBusy} onClick={() => void toggleLocalPlugin(p)}>
                          {p.state === "disabled" || !p.enabled ? t("启用") : t("停用")}
                        </button>
                      </div>
                    </div>
                    <p class="nx-dim">{p.description}</p>
                    {p.error && <p class="nx-dv-acc-err">{p.error}</p>}
                    <div class="nx-plg-meta">
                      {p.displayDir && <span class="nx-plg-chip mono">{p.displayDir}</span>}
                      {p.tools.length > 0 && <span class="nx-plg-chip">{t("{0} 个 MCP 工具", p.tools.length)}</span>}
                      {p.hasSkill && <span class="nx-plg-chip">{t("含 SKILL.md")}</span>}
                      {p.roles.length > 0 && <span class="nx-plg-chip">{t("角色：{0}", p.roles.join(", "))}</span>}
                      {(p.monitorsCount || 0) > 0 && <span class="nx-plg-chip">{t("{0} 项实时监控", p.monitorsCount!)}</span>}
                    </div>
                  </article>
                ))}
              </div>
            </section>
          </div>
        )}

        {activeMode === "views" && (
          <div class="nx-plg-views-dir">
            <div class="nx-plg-sec-h">
              <div>
                <h2>{t("自定义功能视图")}</h2>
                <p class="nx-dim">{t("用 JSON 声明式看板或本地 Web 页面组合连接器与插件能力；常用功能可一键固定到左侧导航栏（如「资产总览」）")}</p>
              </div>
            </div>
            <div class="nx-plg-grid">
              {views.map((v) => (
                <article key={v.id} class="nx-plg-item" data-view-id={v.id}>
                  <div class="nx-plg-item-top">
                    <div class="nx-plg-item-title">
                      <svg class="nx-nav-ic" viewBox="0 0 20 20" aria-hidden="true"><path d={viewIconPath(v.icon)} /></svg>
                      <b>{t(v.name)}</b>
                      {v.pinned && <span class="nx-tag" data-tone="ok">{t("已固定侧栏")}</span>}
                      {!v.enabled && <span class="nx-tag">{t("已停用")}</span>}
                    </div>
                    <div class="nx-plg-item-acts">
                      {v.enabled && (
                        <button type="button" class="nx-btn sm primary" onClick={() => navigate({ tab: "plugins", item: v.id })}>
                          {t("打开")}
                        </button>
                      )}
                      <button
                        type="button"
                        class="nx-btn sm ghost"
                        disabled={!!viewBusy || !v.enabled}
                        onClick={() => void togglePinView(v)}
                      >
                        {v.pinned ? t("取消固定") : t("固定到左侧栏")}
                      </button>
                      {v.kind !== "sources" && (
                        <button type="button" class="nx-btn sm ghost" onClick={() => setEditingView(v)}>
                          {t("编辑")}
                        </button>
                      )}
                      <button type="button" class="nx-btn sm ghost" disabled={!!viewBusy} onClick={() => void toggleEnableView(v)}>
                        {v.enabled ? t("停用") : t("启用")}
                      </button>
                      <button type="button" class="nx-btn sm ghost" disabled={!!viewBusy} onClick={() => void removeOrResetView(v)}>
                        {v.origin === "user" ? t("删除") : t("重置")}
                      </button>
                    </div>
                  </div>
                  <p class="nx-dim">{t(v.description)}</p>
                  <div class="nx-plg-meta">
                    <span class="nx-plg-chip">{v.kind === "declarative" ? t("声明式数据看板") : v.kind === "iframe" ? t("嵌入 Web 页面") : t("内置视图")}</span>
                    {v.dataSource?.path && <span class="nx-plg-chip mono">{v.dataSource.path}</span>}
                    {v.dataSource?.toolName && <span class="nx-plg-chip mono">{v.dataSource.appId}:{v.dataSource.toolName}</span>}
                    {v.iframeUrl && <span class="nx-plg-chip mono">{v.iframeUrl}</span>}
                  </div>
                </article>
              ))}
            </div>
          </div>
        )}

        {activeMode === "custom" && (
          !activeView ? (
            <div class="nx-state" data-state="empty">{t("未找到该自定义功能视图")}</div>
          ) : activeView.kind === "sources" ? (
            <SourcesPage embedded />
          ) : activeView.kind === "iframe" ? (
            <div class="nx-plg-iframe-wrap">
              <div class="nx-dv-bar">
                <span class="nx-dim">{activeView.description || activeView.iframeUrl}</span>
                {safeUrl(activeView.iframeUrl) && (
                  <a class="nx-btn sm ghost" href={safeUrl(activeView.iframeUrl)} target="_blank" rel="noopener noreferrer">
                    {t("新窗口打开")}
                  </a>
                )}
              </div>
              <iframe
                class="nx-plg-iframe"
                title={activeView.name}
                src={activeView.iframeUrl?.startsWith("/api/plugins/") ? activeView.iframeUrl : (safeUrl(activeView.iframeUrl) || "about:blank")}
              />
            </div>
          ) : (
            <DeclarativeView spec={activeView} apps={apps} onReloadApps={loadApps} />
          )
        )}
      </div>

      {editingView && (
        <ViewEditorDialog
          initial={editingView === "new" ? null : editingView}
          onClose={() => setEditingView(null)}
          onSaved={(nextViews, savedId) => {
            setViews(nextViews);
            setEditingView(null);
            navigate({ tab: "plugins", item: savedId });
          }}
        />
      )}
    </main>
  );
}
