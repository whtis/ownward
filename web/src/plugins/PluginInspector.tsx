// 插件详情侧滑抽屉（Linear / Raycast / Cursor MCP 检查器范式）：
// 把工具列表、绑定角色、触发词、允许命令、安装目录、OAuth 令牌状态与手动回调等技术细节收进抽屉，保持主列表清爽可扫。
import { useEffect, useState } from "preact/hooks";
import { safeUrl } from "../conversation/md.ts";
import { t } from "../i18n.ts";
import { toast } from "../state/toast.ts";
import { ageText, formatTime } from "../time.ts";
import type { RemoteAppStatus } from "./DeclarativeView.tsx";
import { ChannelGlyph, CopyIcon, ExternalIcon, LocalPluginGlyph, RemoteAppGlyph, ShieldIcon } from "./icons.tsx";
import type { ChannelInspectorItem, LocalPluginEntry } from "./types.ts";

export type InspectorTarget =
  | { kind: "channel"; item: ChannelInspectorItem }
  | { kind: "app"; app: RemoteAppStatus }
  | { kind: "plugin"; plugin: LocalPluginEntry };

export function PluginInspector({
  target,
  overlay = false,
  appBusy,
  pluginBusy,
  manualAppId,
  manualCallbackUrl,
  onChangeManualUrl,
  onCompleteManualOAuth,
  onClearManual,
  onClose,
  onOpenSettings,
  onOpenSources,
  onConnectApp,
  onDisconnectApp,
  onRemoveApp,
  onTogglePlugin,
  onUnlinkPlugin,
}: {
  target: InspectorTarget;
  overlay?: boolean;
  appBusy: string;
  pluginBusy: string;
  manualAppId: string;
  manualCallbackUrl: string;
  onChangeManualUrl: (v: string) => void;
  onCompleteManualOAuth: () => void;
  onClearManual: () => void;
  onClose: () => void;
  onOpenSettings: () => void;
  onOpenSources: () => void;
  onConnectApp: (app: RemoteAppStatus) => void;
  onDisconnectApp: (app: RemoteAppStatus) => void;
  onRemoveApp: (app: RemoteAppStatus) => void;
  onTogglePlugin: (p: LocalPluginEntry) => void;
  onUnlinkPlugin: (p: LocalPluginEntry) => void;
}) {
  const [confirmUnlink, setConfirmUnlink] = useState(false);
  const [showAllTools, setShowAllTools] = useState(false);

  useEffect(() => {
    setConfirmUnlink(false);
    setShowAllTools(false);
  }, [target.kind, target.kind === "plugin" ? target.plugin.id : target.kind === "app" ? target.app.id : target.item.key]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [onClose]);

  const copyText = async (text: string, label?: string) => {
    try {
      await navigator.clipboard?.writeText(text);
      toast(label ? t("已复制 {0}", label) : t("已复制到剪贴板"));
    } catch {
      toast(t("复制失败"), "bad");
    }
  };

  return (
    <>
      {overlay && <button type="button" class="nx-plg-insp-backdrop" aria-label={t("关闭详情")} onClick={onClose} />}
      <div
        class="nx-plg-insp"
        data-overlay={overlay ? "true" : undefined}
        role={overlay ? "dialog" : "complementary"}
        aria-modal={overlay ? "true" : undefined}
        aria-labelledby="nx-plg-insp-title"
      >
        {target.kind === "channel" && (() => {
          const { item } = target;
          const statusTone = !item.enabled ? "idle" : item.healthTone === "ok" ? "ok" : item.healthTone === "bad" ? "bad" : "warn";
          return (
            <>
              <header class="nx-plg-insp-head">
                <div class="nx-plg-insp-id">
                  <span class="nx-plg-icon lg" data-source={item.key}><ChannelGlyph id={item.key} /></span>
                  <div class="nx-plg-insp-title">
                    <h2 id="nx-plg-insp-title">{t(item.name)}</h2>
                    <div class="nx-plg-insp-sub">
                      <span class="nx-plg-status" data-tone={statusTone}>
                        <i />
                        {item.enabled ? t("已启用") : t("未启用")}
                      </span>
                      <span class="nx-plg-sep">·</span>
                      <span>{t("内置事件源")}</span>
                    </div>
                  </div>
                </div>
                <button type="button" class="nx-icon-btn" aria-label={t("关闭")} onClick={onClose}>✕</button>
              </header>

              <div class="nx-plg-insp-body">
                <p class="nx-plg-insp-desc">{t(item.description)}</p>

                <div class="nx-plg-insp-acts">
                  <button type="button" class="nx-btn sm primary" onClick={onOpenSettings}>
                    {t("前往参数设置")}
                  </button>
                  {item.key === "lark" && (
                    <button type="button" class="nx-btn sm" onClick={onOpenSources}>
                      {t("打开消息与外部会话")}
                    </button>
                  )}
                </div>

                <section class="nx-plg-insp-sec">
                  <h3>{t("运行与凭据")}</h3>
                  <dl class="nx-plg-kv-list">
                    <div>
                      <dt>{t("状态")}</dt>
                      <dd>{item.enabled ? t(item.healthText || "运行中") : t("未启用")}</dd>
                    </div>
                    {item.healthAt && (
                      <div>
                        <dt>{t("最近心跳")}</dt>
                        <dd>{ageText(item.healthAt, Date.now(), t) || formatTime(item.healthAt)}</dd>
                      </div>
                    )}
                    <div>
                      <dt>{t("凭据方式")}</dt>
                      <dd>{item.credSummary}</dd>
                    </div>
                  </dl>
                </section>
              </div>
            </>
          );
        })()}

        {target.kind === "app" && (() => {
          const { app } = target;
          const ok = app.status === "connected";
          const tone = ok ? "ok" : app.status === "expired" || app.status === "attention" ? "warn" : "idle";
          return (
            <>
              <header class="nx-plg-insp-head">
                <div class="nx-plg-insp-id">
                  <span class="nx-plg-icon lg" data-kind="remote" data-connected={ok ? "true" : undefined}>
                    <RemoteAppGlyph id={app.id} category={app.category} />
                  </span>
                  <div class="nx-plg-insp-title">
                    <h2 id="nx-plg-insp-title">{t(app.name)}</h2>
                    <div class="nx-plg-insp-sub">
                      <span class="nx-plg-status" data-tone={tone}>
                        <i />
                        {ok ? t("已连接") : app.status === "expired" ? t("授权已过期") : t("未连接")}
                      </span>
                      <span class="nx-plg-sep">·</span>
                      <span>MCP OAuth 2.1</span>
                    </div>
                  </div>
                </div>
                <button type="button" class="nx-icon-btn" aria-label={t("关闭")} onClick={onClose}>✕</button>
              </header>

              <div class="nx-plg-insp-body">
                <p class="nx-plg-insp-desc">{t(app.description)}</p>

                {app.lastError && (
                  <div class="nx-plg-alert" data-tone="bad">{app.lastError}</div>
                )}

                <div class="nx-plg-insp-acts">
                  <button
                    type="button"
                    class={`nx-btn sm ${ok ? "" : "primary"}`}
                    disabled={!!appBusy}
                    onClick={() => onConnectApp(app)}
                  >
                    {appBusy === `conn:${app.id}` ? t("连接中…") : ok ? t("重新授权") : t("连接账户")}
                  </button>
                  {safeUrl(app.manageUrl) && (
                    <a class="nx-btn sm" href={safeUrl(app.manageUrl)} target="_blank" rel="noopener noreferrer">
                      <span>{t("官方控制台")}</span>
                      <ExternalIcon />
                    </a>
                  )}
                </div>

                {manualAppId === app.id && (
                  <section class="nx-plg-insp-sec">
                    <h3>{t("手动完成回调")}</h3>
                    <p class="nx-dim">{t("若浏览器完成授权后未自动跳回本机，可粘贴地址栏中的回调链接完成绑定：")}</p>
                    <div class="nx-plg-callback-row">
                      <input
                        type="url"
                        class="nx-plg-input"
                        placeholder="http://localhost:4517/api/plugins/oauth/callback?code=...&state=..."
                        value={manualCallbackUrl}
                        onInput={(e) => onChangeManualUrl((e.currentTarget as HTMLInputElement).value)}
                      />
                      <button type="button" class="nx-btn sm primary" disabled={appBusy === "manual" || !manualCallbackUrl.trim()} onClick={onCompleteManualOAuth}>
                        {t("完成绑定")}
                      </button>
                      <button type="button" class="nx-btn sm ghost" onClick={onClearManual}>
                        {t("收起")}
                      </button>
                    </div>
                  </section>
                )}

                <section class="nx-plg-insp-sec">
                  <h3>{t("连接与安全")}</h3>
                  <dl class="nx-plg-kv-list">
                    <div>
                      <dt>{t("访问边界")}</dt>
                      <dd class="nx-plg-shield-dd">
                        <ShieldIcon />
                        <span>{app.readOnly ? t("网关层强制只读保护") : t("标准读写")}</span>
                      </dd>
                    </div>
                    <div>
                      <dt>{t("共享范围")}</dt>
                      <dd>{t("Claude / Codex / Antigravity 与主助手全引擎共享")}</dd>
                    </div>
                    {app.connectedAt && (
                      <div>
                        <dt>{t("授权时间")}</dt>
                        <dd class="mono">{formatTime(app.connectedAt)}</dd>
                      </div>
                    )}
                    {app.expiresAt && (
                      <div>
                        <dt>{t("令牌到期")}</dt>
                        <dd class="mono">{formatTime(app.expiresAt)}</dd>
                      </div>
                    )}
                    <div>
                      <dt>{t("自动续期")}</dt>
                      <dd>{app.hasRefreshToken ? t("已保存 Refresh Token") : t("未持有 Refresh Token")}</dd>
                    </div>
                  </dl>
                </section>

                <section class="nx-plg-insp-sec">
                  <h3>{t("MCP 端点")}</h3>
                  <div class="nx-plg-codebox">
                    <code class="mono">{app.mcpUrl}</code>
                    <button type="button" class="nx-btn sm" onClick={() => void copyText(app.mcpUrl, "URL")}>
                      <CopyIcon />
                      <span>{t("复制")}</span>
                    </button>
                  </div>
                </section>

                {(ok || (!app.builtin && app.category === "custom")) && (
                  <section class="nx-plg-insp-foot">
                    {ok && (
                      <button type="button" class="nx-btn sm danger" disabled={!!appBusy} onClick={() => onDisconnectApp(app)}>
                        {t("断开账户连接")}
                      </button>
                    )}
                    {!app.builtin && app.category === "custom" && (
                      <button type="button" class="nx-btn sm danger" disabled={!!appBusy} onClick={() => onRemoveApp(app)}>
                        {t("移除自定义应用")}
                      </button>
                    )}
                  </section>
                )}
              </div>
            </>
          );
        })()}

        {target.kind === "plugin" && (() => {
          const { plugin: p } = target;
          const isOn = p.enabled && p.state !== "disabled";
          const tone = p.state === "ready" ? "ok" : p.state === "error" ? "bad" : "idle";
          const TOOL_PREVIEW = 8;
          const visibleTools = showAllTools ? p.tools : p.tools.slice(0, TOOL_PREVIEW);
          const dirParts = p.displayDir ? p.displayDir.split(" → ") : [];
          return (
            <>
              <header class="nx-plg-insp-head">
                <div class="nx-plg-insp-id">
                  <span class="nx-plg-icon lg" data-kind="local">
                    <LocalPluginGlyph id={p.id} hasWeb={!!p.webUrl} hasMonitor={(p.monitorsCount || 0) > 0} />
                  </span>
                  <div class="nx-plg-insp-title">
                    <h2 id="nx-plg-insp-title">{p.name}</h2>
                    <div class="nx-plg-insp-sub">
                      <span class="nx-plg-status" data-tone={tone}>
                        <i />
                        {p.state === "ready" ? t("运行中") : p.state === "error" ? t("异常") : t("已停用")}
                      </span>
                      <span class="nx-plg-sep">·</span>
                      <span class="mono">v{p.version}</span>
                      {p.manifestFormat && (
                        <>
                          <span class="nx-plg-sep">·</span>
                          <span class="mono">{p.manifestFormat}</span>
                        </>
                      )}
                    </div>
                  </div>
                </div>
                <button type="button" class="nx-icon-btn" aria-label={t("关闭")} onClick={onClose}>✕</button>
              </header>

              <div class="nx-plg-insp-body">
                <p class="nx-plg-insp-desc">{p.description}</p>

                {p.error && (
                  <div class="nx-plg-alert" data-tone="bad">{p.error}</div>
                )}

                <div class="nx-plg-insp-acts">
                  <button
                    type="button"
                    class={`nx-btn sm ${isOn ? "" : "primary"}`}
                    disabled={!!pluginBusy}
                    onClick={() => onTogglePlugin(p)}
                  >
                    {isOn ? t("停用插件") : t("启用插件")}
                  </button>
                  {safeUrl(p.webUrl) && (
                    <a class="nx-btn sm" href={safeUrl(p.webUrl)} target="_blank" rel="noopener noreferrer">
                      <span>{t("打开面板")}</span>
                      <ExternalIcon />
                    </a>
                  )}
                </div>

                {p.tools.length > 0 && (
                  <section class="nx-plg-insp-sec">
                    <div class="nx-plg-insp-sec-h">
                      <h3>{t("MCP 工具")}</h3>
                      <span class="mono nx-dim">{p.tools.length}</span>
                    </div>
                    <div class="nx-plg-token-list">
                      {visibleTools.map((tool) => (
                        <button
                          key={tool}
                          type="button"
                          class="nx-plg-token mono"
                          title={t("点击复制工具名")}
                          onClick={() => void copyText(tool, tool)}
                        >
                          {tool}
                        </button>
                      ))}
                    </div>
                    {p.tools.length > TOOL_PREVIEW && (
                      <button
                        type="button"
                        class="nx-plg-expand-btn"
                        onClick={() => setShowAllTools((v) => !v)}
                      >
                        {showAllTools ? t("收起工具列表") : t("展开全部 {0} 个工具", p.tools.length)}
                      </button>
                    )}
                  </section>
                )}

                {p.roles.length > 0 && (
                  <section class="nx-plg-insp-sec">
                    <div class="nx-plg-insp-sec-h">
                      <h3>{t("绑定角色")}</h3>
                      <span class="mono nx-dim">{p.roles.length}</span>
                    </div>
                    <div class="nx-plg-token-list">
                      {p.roles.map((r) => (
                        <span key={r} class="nx-plg-token static mono">{r}</span>
                      ))}
                    </div>
                  </section>
                )}

                <section class="nx-plg-insp-sec">
                  <h3>{t("能力与配置")}</h3>
                  <dl class="nx-plg-kv-list">
                    <div>
                      <dt>{t("角色技能")}</dt>
                      <dd>{p.hasSkill ? t("已注入 SKILL.md") : t("无")}</dd>
                    </div>
                    {p.allowedCommands.length > 0 && (
                      <div>
                        <dt>{t("允许命令")}</dt>
                        <dd class="mono">{p.allowedCommands.join(", ")}</dd>
                      </div>
                    )}
                    {p.larkPrefixes.length > 0 && (
                      <div>
                        <dt>{t("飞书触发词")}</dt>
                        <dd>{p.larkPrefixes.join(" · ")}</dd>
                      </div>
                    )}
                    {(p.monitorsCount || 0) > 0 && (
                      <div>
                        <dt>{t("实时监控")}</dt>
                        <dd>{t("{0} 项实时监控", p.monitorsCount!)}</dd>
                      </div>
                    )}
                    {p.shiftsCount > 0 && (
                      <div>
                        <dt>{t("定时排班")}</dt>
                        <dd>{t("{0} 项排班", p.shiftsCount)}</dd>
                      </div>
                    )}
                  </dl>
                </section>

                {p.displayDir && (
                  <section class="nx-plg-insp-sec">
                    <div class="nx-plg-insp-sec-h">
                      <h3>{t("安装目录")}</h3>
                      {p.isSymlink && <span class="nx-tag">{t("软链接")}</span>}
                    </div>
                    <div class="nx-plg-codebox">
                      <code class="mono">
                        {dirParts.length === 2 ? (
                          <>
                            <span>{dirParts[0]}</span>
                            <span class="nx-plg-code-target">→ {dirParts[1]}</span>
                          </>
                        ) : p.displayDir}
                      </code>
                      <button type="button" class="nx-btn sm" onClick={() => void copyText(p.displayDir!, t("目录路径"))}>
                        <CopyIcon />
                        <span>{t("复制")}</span>
                      </button>
                    </div>
                  </section>
                )}

                {p.isSymlink && (
                  <section class="nx-plg-insp-foot">
                    {!confirmUnlink ? (
                      <button type="button" class="nx-btn sm danger" disabled={!!pluginBusy} onClick={() => setConfirmUnlink(true)}>
                        {t("移除软链接")}
                      </button>
                    ) : (
                      <div class="nx-plg-confirm-inline">
                        <span class="nx-dim">{t("仅移除插件目录软链，不删除原代码目录")}</span>
                        <div class="nx-plg-confirm-btns">
                          <button type="button" class="nx-btn sm ghost" onClick={() => setConfirmUnlink(false)}>{t("取消")}</button>
                          <button type="button" class="nx-btn sm danger" disabled={!!pluginBusy} onClick={() => onUnlinkPlugin(p)}>
                            {t("确认解除")}
                          </button>
                        </div>
                      </div>
                    )}
                  </section>
                )}
              </div>
            </>
          );
        })()}
      </div>
    </>
  );
}
