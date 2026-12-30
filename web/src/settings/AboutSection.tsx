// 设置页「关于与更新」（docs/app-guidelines.md §2–§3）：
// - 桌面壳（OwnwardDesktop）内通过 webkit.messageHandlers.ownwardDesktop 联动原生检查更新与 DMG 下载校验；
// - 普通浏览器内通过 GET /api/app/macos?remote=1 拉取公开更新源并对比当前版本；
// - 检查更新行副标题只写更新状态，不重复当前版本号（页脚已出现一次）；外链保留源码与项目主页。
import { useEffect, useState } from "preact/hooks";
import { mdHtml, safeUrl } from "../conversation/md.ts";
import {
  desktopBridge,
  openDesktopConnectionSettings,
  type DesktopServerProfile,
} from "../desktop-bridge.ts";
import { t } from "../i18n.ts";
import { daemonState } from "../state.ts";
import { Panel } from "./bits.tsx";
import { rawGet } from "./net.ts";

export interface MacosReleaseInfo {
  versionName: string;
  build: number;
  notes?: string;
  downloadUrl: string;
  releaseUrl?: string;
  sha256?: string;
  updateUrl?: string;
  updateSha256?: string;
  updateSizeBytes?: number;
  forceUpdate?: boolean;
  minRequiredBuild?: number;
}

export interface DesktopUpdateBridgeState {
  isDesktop: boolean;
  platform?: "macos" | "windows";
  mode?: "local" | "remote";
  isRemote?: boolean;
  serverOrigin?: string;
  serverLabel?: string;
  activeProfileId?: string;
  canConnectRemote?: boolean;
  profiles?: DesktopServerProfile[];
  localNotificationsEnabled?: boolean;
  version?: string;
  build?: number;
  installKind?: "bundled" | "source";
  phase?: "idle" | "checking" | "upToDate" | "available" | "downloading" | "ready" | "installing" | "failed";
  progress?: number;
  error?: string;
  downloadedPath?: string;
  autoSwapReady?: boolean;
  canAutoSwap?: boolean;
  autoDownload?: boolean;
  installOnQuit?: boolean;
  dismissedBuild?: number;
  mandatory?: boolean;
  checkedAt?: string;
  available?: MacosReleaseInfo | null;
}

const RELEASES_URL = "https://github.com/whtis/ownward/releases";

export function compareSemver(lhs: string, rhs: string): number {
  const parts = (s: string) => (s.split("-")[0] || "").split(".").map((x) => parseInt(x, 10) || 0);
  const a = parts(lhs), b = parts(rhs);
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const av = a[i] ?? 0, bv = b[i] ?? 0;
    if (av !== bv) return av < bv ? -1 : 1;
  }
  const aPre = lhs.includes("-"), bPre = rhs.includes("-");
  if (aPre !== bPre) return aPre ? -1 : 1;
  return 0;
}

export function isValidMacosDownloadUrl(raw: string | undefined): boolean {
  if (!raw) return false;
  try {
    const u = new URL(raw);
    return u.protocol === "https:" && u.hostname === "github.com" && u.pathname.startsWith("/whtis/ownward/releases/download/");
  } catch {
    return false;
  }
}

export function hasMacosUpdate(local: { version?: string; build?: number }, remote: MacosReleaseInfo): boolean {
  const localBuild = Number(local.build || 0);
  const remoteBuild = Number(remote.build || 0);
  if (localBuild > 0 && remoteBuild > 0) return remoteBuild > localBuild;
  if (local.version && local.version !== "unknown" && local.version !== "dev") {
    return compareSemver(remote.versionName, local.version) > 0;
  }
  return false;
}

export function AboutSection() {
  const bridge = desktopBridge();
  const [nativeState, setNativeState] = useState<DesktopUpdateBridgeState | null>(
    bridge
      ? {
          isDesktop: true,
          mode: bridge.mode,
          isRemote: bridge.isRemote,
          serverOrigin: bridge.serverOrigin,
          serverLabel: bridge.serverLabel,
          activeProfileId: bridge.activeProfileId,
          canConnectRemote: bridge.canConnectRemote,
          profiles: bridge.profiles,
          localNotificationsEnabled: bridge.localNotificationsEnabled,
          version: bridge.version,
          build: bridge.build,
          phase: "idle",
        }
      : null,
  );
  const [switchingId, setSwitchingId] = useState("");
  const [webPhase, setWebPhase] = useState<"idle" | "checking" | "upToDate" | "available" | "failed">("idle");
  const [webRelease, setWebRelease] = useState<MacosReleaseInfo | null>(null);
  const [webErr, setWebErr] = useState("");

  useEffect(() => {
    const b = desktopBridge();
    if (!b) return;
    const onState = (e: Event) => {
      const detail = (e as CustomEvent<DesktopUpdateBridgeState>).detail;
      if (detail && typeof detail === "object") {
        setNativeState(detail);
        setSwitchingId("");
      }
    };
    window.addEventListener("ownward:desktop-update", onState);
    b.post?.("getState");
    return () => window.removeEventListener("ownward:desktop-update", onState);
  }, []);

  const st = daemonState.value as { version?: string; build?: string; platform?: string } | null;
  const isDesktop = !!bridge;
  const isWindowsClient = (nativeState?.platform || bridge?.platform) === "windows"
    || (!isDesktop && (st?.platform === "win32" || (typeof navigator !== "undefined" && /\bWindows\b/i.test(navigator.userAgent || ""))));
  const isRemote = !!(nativeState?.isRemote ?? bridge?.isRemote ?? (nativeState?.mode === "remote" || bridge?.mode === "remote"));
  const serverLabel = nativeState?.serverLabel || bridge?.serverLabel || "";
  const serverOrigin = nativeState?.serverOrigin || bridge?.serverOrigin || "";
  const canConnectRemote = nativeState?.canConnectRemote ?? bridge?.canConnectRemote ?? true;
  const profiles: DesktopServerProfile[] = Array.isArray(nativeState?.profiles)
    ? nativeState.profiles
    : (Array.isArray(bridge?.profiles) ? bridge.profiles : []);
  const phase = isDesktop ? (nativeState?.phase || "idle") : webPhase;
  const available = isDesktop ? (nativeState?.available || null) : webRelease;
  const errorText = isDesktop ? (nativeState?.error || "") : webErr;
  const isSource = isDesktop ? nativeState?.installKind === "source" : (st?.build === "dev" || !st?.build);

  const checkUpdate = async () => {
    if (isDesktop) {
      setNativeState((prev) => ({ ...(prev || { isDesktop: true }), phase: "checking", error: "" }));
      bridge?.post?.("checkUpdate");
      return;
    }
    setWebPhase("checking");
    setWebErr("");
    const feedRoute = isWindowsClient ? "/api/app/windows?remote=1" : "/api/app/macos?remote=1";
    const r = await rawGet<MacosReleaseInfo & { ok?: boolean; msg?: string }>(feedRoute);
    if (!r.ok || !r.body?.ok || !r.body.versionName) {
      setWebPhase("failed");
      setWebErr(r.body?.msg || r.message || t("检查更新失败"));
      return;
    }
    const remote: MacosReleaseInfo = {
      versionName: r.body.versionName,
      build: Number(r.body.build || 0),
      notes: r.body.notes,
      downloadUrl: r.body.downloadUrl,
      releaseUrl: r.body.releaseUrl,
      sha256: r.body.sha256,
      forceUpdate: r.body.forceUpdate,
    };
    if (hasMacosUpdate({ version: st?.version }, remote)) {
      setWebRelease(remote);
      setWebPhase("available");
    } else {
      setWebRelease(null);
      setWebPhase("upToDate");
    }
  };

  const installUpdate = () => {
    if (isDesktop) {
      if (phase === "ready" && nativeState?.autoSwapReady) {
        bridge?.post?.("restartAndInstall");
      } else {
        bridge?.post?.("installUpdate");
      }
      return;
    }
    if (available && isValidMacosDownloadUrl(available.downloadUrl)) {
      window.open(available.downloadUrl, "_blank", "noopener,noreferrer");
    } else {
      window.open(available?.releaseUrl || RELEASES_URL, "_blank", "noopener,noreferrer");
    }
  };

  const togglePref = (key: "autoDownload" | "installOnQuit", next: boolean) => {
    setNativeState((prev) => ({ ...(prev || { isDesktop: true }), [key]: next }));
    bridge?.post?.("setPreferences", { [key]: next });
  };

  const autoSwapReady = phase === "ready" && nativeState?.autoSwapReady === true;

  const subtitle = (() => {
    if (phase === "checking") return t("检查中…");
    if (phase === "downloading") {
      const pct = typeof nativeState?.progress === "number" ? Math.round(nativeState.progress * 100) : null;
      return pct !== null ? t("正在后台下载更新（{0}%）…", pct) : t("正在后台下载更新…");
    }
    if (phase === "installing") {
      return t("正在替换应用并重启…");
    }
    if (phase === "ready") {
      return autoSwapReady
        ? (isWindowsClient
            ? t("v{0} 已在后台校验就绪，可点「重启并更新」或从系统托盘退出时自动安装", available?.versionName || "")
            : t("v{0} 已在后台校验就绪，可重启更新或退出时自动安装", available?.versionName || ""))
        : (isWindowsClient
            ? t("安装包已通过校验并打开，请按安装向导完成更新后重启")
            : t("安装包已通过校验并打开，请拖入「应用程序」替换后重启"));
    }
    if (phase === "available" && available) {
      return available.build > 0
        ? t("可更新至 v{0}（构建 {1}）", available.versionName, available.build)
        : t("可更新至 v{0}", available.versionName);
    }
    if (phase === "upToDate") return t("已是最新版本");
    if (phase === "failed") return t("更新未完成");
    if (isWindowsClient) {
      return isRemote ? t("检查本机 Windows 桌面客户端更新（不影响远端主机服务）") : t("检查最新 Windows 桌面版本");
    }
    return isRemote ? t("检查本机 macOS 桌面客户端更新（不影响远端主机服务）") : t("检查最新 macOS 桌面版本");
  })();

  const toggleLocalNotify = (enabled: boolean) => {
    setNativeState((prev) => ({ ...(prev || { isDesktop: true }), localNotificationsEnabled: enabled }));
    bridge?.post?.("setLocalNotifications", { enabled });
  };

  const busy = phase === "checking" || phase === "downloading" || phase === "installing";
  const primaryLabel = isDesktop
    ? (autoSwapReady ? t("重启并更新") : t("立即更新"))
    : t("下载安装包");

  return (
    <Panel title="关于与更新" id="nx-set-about">
      <div class="nx-set-about-list">
        {isDesktop && (
          <div class="nx-set-about-row" data-about-connection="true">
            <div class="nx-set-about-main">
              <div class="nx-set-about-title">
                <b>{t("连接模式")}</b>
                <span class="nx-tag">{isRemote ? t("远程客户端") : t("本机模式")}</span>
              </div>
              <span class="nx-dim">
                {isRemote
                  ? t("已连接远程主机 {0}（{1}）", serverLabel || serverOrigin, serverOrigin)
                  : t("连接本机运行的 Ownward 服务")}
              </span>
            </div>
            <div class="nx-set-about-acts">
              {canConnectRemote && (
                <button
                  type="button"
                  class="nx-btn sm"
                  data-act="add-device"
                  onClick={() => bridge?.post?.("openConnectionSettings", { mode: "add" })}
                >
                  {t("添加设备")}
                </button>
              )}
              <button type="button" class="nx-btn sm" data-act="open-connection-settings" onClick={openDesktopConnectionSettings}>
                {t("连接与服务器…")}
              </button>
            </div>
          </div>
        )}
        {isDesktop && profiles.length > 0 && (
          <div class="nx-set-devices" data-about-devices="true">
            <div class="nx-set-device-row" data-device-id="local" data-active={!isRemote ? "true" : undefined}>
              <span class="nx-set-device-dot" data-on={!isRemote ? "true" : undefined} aria-hidden="true" />
              <div class="nx-set-device-main">
                <div class="nx-set-device-title">
                  <b>{t("本机模式")}</b>
                  {!isRemote && <span class="nx-tag">{t("当前连接")}</span>}
                </div>
                <span class="nx-dim mono">127.0.0.1</span>
              </div>
              <div class="nx-set-about-acts">
                {isRemote && (
                  <button
                    type="button"
                    class="nx-btn sm"
                    data-act="switch-device-local"
                    disabled={!!switchingId}
                    onClick={() => {
                      setSwitchingId("local");
                      bridge?.post?.("switchToLocal");
                    }}
                  >
                    {switchingId === "local" ? t("切换中…") : t("切换")}
                  </button>
                )}
              </div>
            </div>
            {profiles.map((p) => {
              const active = isRemote && (p.active === true || p.id === (nativeState?.activeProfileId || bridge?.activeProfileId));
              return (
                <div class="nx-set-device-row" key={p.id} data-device-id={p.id} data-active={active ? "true" : undefined}>
                  <span class="nx-set-device-dot" data-on={active ? "true" : undefined} aria-hidden="true" />
                  <div class="nx-set-device-main">
                    <div class="nx-set-device-title">
                      <b>{p.displayLabel || p.hostDisplay || p.url}</b>
                      {active && <span class="nx-tag">{t("当前连接")}</span>}
                    </div>
                    <span class="nx-dim mono">{p.hostDisplay || p.url}</span>
                  </div>
                  <div class="nx-set-about-acts">
                    {!active && (
                      <button
                        type="button"
                        class="nx-btn sm"
                        data-act="switch-device"
                        data-profile-id={p.id}
                        disabled={!canConnectRemote || !!switchingId}
                        onClick={() => {
                          setSwitchingId(p.id);
                          bridge?.post?.("switchToProfile", { profileId: p.id });
                        }}
                      >
                        {switchingId === p.id ? t("切换中…") : t("切换")}
                      </button>
                    )}
                    <button
                      type="button"
                      class="nx-btn sm ghost"
                      data-act="edit-device"
                      data-profile-id={p.id}
                      disabled={!!switchingId}
                      onClick={() => bridge?.post?.("openConnectionSettings", { mode: "edit", profileId: p.id })}
                    >
                      {t("编辑")}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
        {isDesktop && isRemote && (
          <div class="nx-set-about-prefs" data-remote-notify-pref="true">
            <label class="nx-set-check">
              <input
                type="checkbox"
                data-pref="localNotificationsEnabled"
                checked={nativeState?.localNotificationsEnabled !== false}
                onChange={(e) => toggleLocalNotify((e.currentTarget as HTMLInputElement).checked)}
              />
              <span>{isWindowsClient ? t("在此 Windows 设备上接收系统通知") : t("在此 Mac 上接收系统通知")}</span>
            </label>
          </div>
        )}
        <div class="nx-set-about-row" data-about-update="true">
          <div class="nx-set-about-main">
            <div class="nx-set-about-title">
              <b>{t("检查更新")}</b>
              {available && (phase === "available" || phase === "ready") && (
                <span class="nx-tag" data-tone="accent">{autoSwapReady ? t("已就绪") : t("有新版本")}</span>
              )}
            </div>
            <span class="nx-dim" data-update-status={phase}>{subtitle}</span>
            {phase === "downloading" && typeof nativeState?.progress === "number" && (
              <div class="nx-upd-bar" style={{ marginTop: "6px", maxWidth: "240px" }}>
                <i style={{ width: `${Math.round(nativeState.progress * 100)}%` }} />
              </div>
            )}
          </div>
          <div class="nx-set-about-acts">
            {available && (phase === "available" || phase === "ready") && (
              <button type="button" class="nx-btn sm primary" data-act="install-update" disabled={busy} onClick={installUpdate}>
                {primaryLabel}
              </button>
            )}
            <button type="button" class="nx-btn sm" data-act="check-update" disabled={busy} onClick={() => void checkUpdate()}>
              {busy ? t("检查中…") : t("检查更新")}
            </button>
          </div>
        </div>

        {isDesktop && !isSource && (
          <div class="nx-set-about-prefs" data-update-prefs="true">
            <label class="nx-set-check">
              <input
                type="checkbox"
                data-pref="autoDownload"
                checked={nativeState?.autoDownload !== false}
                onChange={(e) => togglePref("autoDownload", (e.currentTarget as HTMLInputElement).checked)}
              />
              <span>{t("自动检查并在后台静默下载新版本")}</span>
            </label>
            <label class="nx-set-check">
              <input
                type="checkbox"
                data-pref="installOnQuit"
                checked={nativeState?.installOnQuit !== false}
                onChange={(e) => togglePref("installOnQuit", (e.currentTarget as HTMLInputElement).checked)}
              />
              <span>{t("退出应用时自动安装已就绪的更新")}</span>
            </label>
          </div>
        )}

        {errorText && <div class="nx-set-issue" role="alert">{errorText}</div>}

        {available && (phase === "available" || phase === "downloading" || phase === "ready") && (
          <div class="nx-set-about-notes">
            {available.notes?.trim() && (
              <div class="nx-set-about-notes-md nx-md" dangerouslySetInnerHTML={{ __html: mdHtml(available.notes.trim()) }} />
            )}
            {isSource && (
              <p class="nx-dim">
                {isWindowsClient
                  ? t("当前为源码安装，建议使用 git pull 升级；也可前往发行页下载 Windows 桌面安装包。")
                  : t("当前为源码安装，建议使用 git pull 或 own stage 升级；也可下载桌面 DMG。")}
              </p>
            )}
            <div class="nx-set-acts">
              <a class="nx-use-link" href={safeUrl(available.releaseUrl || RELEASES_URL) || RELEASES_URL} target="_blank" rel="noopener noreferrer">
                {t("查看发行说明 ↗")}
              </a>
            </div>
          </div>
        )}

        <a class="nx-set-about-link" href="https://github.com/whtis/ownward" target="_blank" rel="noopener noreferrer">
          <span class="nx-set-about-main">
            <b>{t("源代码")}</b>
            <span class="nx-dim" translate={false}>github.com/whtis/ownward · Apache-2.0</span>
          </span>
          <span class="nx-dim" aria-hidden="true">↗</span>
        </a>

        <a class="nx-set-about-link" href="https://whtis.github.io/ownward/" target="_blank" rel="noopener noreferrer">
          <span class="nx-set-about-main">
            <b>{t("项目主页")}</b>
            <span class="nx-dim" translate={false}>whtis.github.io/ownward</span>
          </span>
          <span class="nx-dim" aria-hidden="true">↗</span>
        </a>
      </div>
    </Panel>
  );
}
