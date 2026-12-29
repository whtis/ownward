// 低调非打扰更新胶囊（参考 Codex 桌面客户端）：
// - 桌面壳（OwnwardDesktop）：仅在后台下载并校验就绪（ready）、或关闭自动下载时的 available 态于侧栏底部露面；
//   点击打开轻量 Popover（展示更新摘要 + 运行中任务护栏 +「退出时安装」/「重启并更新」），点 × 按构建号静音。
// - 纯浏览器访问：检测 SSE daemonState.build 变化（服务端刚升级）时提供极简「刷新加载新版界面」胶囊。
// - 严守 web/DESIGN.md：不使用 --attention 琥珀暖色、不使用危险红、不脉冲、无渐变。
import { signal } from "@preact/signals";
import { useEffect, useRef, useState } from "preact/hooks";
import { safeUrl } from "./safe-url.ts";
import { desktopBridge } from "./desktop-bridge.ts";
import { t } from "./i18n.ts";
import { daemonState } from "./state.ts";
import { toast } from "./state/toast.ts";
import { workItems } from "./state/work.ts";

export interface DesktopUpdateRelease {
  versionName: string;
  build: number;
  notes?: string;
  downloadUrl: string;
  releaseUrl?: string;
  updateUrl?: string;
  updateSha256?: string;
  updateSizeBytes?: number;
  forceUpdate?: boolean;
  minRequiredBuild?: number;
}

export interface DesktopUpdateState {
  isDesktop: boolean;
  mode?: "local" | "remote";
  isRemote?: boolean;
  serverOrigin?: string;
  serverLabel?: string;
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
  available?: DesktopUpdateRelease | null;
}

const RELEASES_URL = "https://github.com/whtis/ownward/releases";
const mdHtmlFn = signal<((src: string) => string) | null>(null);
let mdHtmlLoading: Promise<void> | undefined;
let mdHtmlFailed = false;

function loadMdHtml() {
  if (mdHtmlFn.value || mdHtmlLoading || mdHtmlFailed) return;
  mdHtmlLoading = import("./conversation/md.ts")
    .then((m) => { mdHtmlFn.value = m.mdHtml; })
    .catch(() => { mdHtmlFailed = true; })
    .finally(() => { mdHtmlLoading = undefined; });
}

function formatSizeMB(bytes?: number): string {
  if (!bytes || bytes <= 0) return "";
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function UpdatePill({ slim = false }: { slim?: boolean }) {
  const bridge = desktopBridge();
  const [desk, setDesk] = useState<DesktopUpdateState | null>(null);
  const [open, setOpen] = useState(false);
  const [bootBuild, setBootBuild] = useState<string | null>(null);
  const [dismissedWebBuild, setDismissedWebBuild] = useState<string>("");
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const b = desktopBridge();
    if (!b) return;
    const onState = (e: Event) => {
      const detail = (e as CustomEvent<DesktopUpdateState>).detail;
      if (detail && typeof detail === "object") {
        setDesk(detail);
        if (detail.mandatory && (detail.phase === "ready" || detail.phase === "available")) {
          setOpen(true);
        }
      }
    };
    const onOpen = () => {
      setOpen(true);
    };
    window.addEventListener("ownward:desktop-update", onState);
    window.addEventListener("ownward:open-update-popover", onOpen);
    b.post?.("getState");
    return () => {
      window.removeEventListener("ownward:desktop-update", onState);
      window.removeEventListener("ownward:open-update-popover", onOpen);
    };
  }, []);

  const isRemote = !!(desk?.isRemote ?? bridge?.isRemote ?? (desk?.mode === "remote" || bridge?.mode === "remote"));

  // 纯浏览器模式或远程 macOS 客户端模式：记录首次非 dev 构建指纹，远端主机服务端升级后提示轻轻刷新
  const serverBuild = String((daemonState.value as { build?: string } | null)?.build || "");
  useEffect(() => {
    if (bridge && !isRemote) return;
    if (!bootBuild && serverBuild && serverBuild !== "dev" && serverBuild !== "unknown") {
      setBootBuild(serverBuild);
    }
  }, [bridge, isRemote, bootBuild, serverBuild]);

  useEffect(() => {
    if (!open) return;
    const mandatory = !!desk?.mandatory;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !mandatory) {
        e.preventDefault();
        setOpen(false);
      }
    };
    const onDown = (e: MouseEvent) => {
      if (mandatory) return;
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    addEventListener("keydown", onKey);
    document.addEventListener("mousedown", onDown);
    return () => {
      removeEventListener("keydown", onKey);
      document.removeEventListener("mousedown", onDown);
    };
  }, [open, desk?.mandatory]);

  const renderWebReloadPill = () => {
    const webChanged = !!bootBuild && !!serverBuild && serverBuild !== "dev" && serverBuild !== "unknown"
      && serverBuild !== bootBuild && dismissedWebBuild !== serverBuild;
    if (!webChanged) return null;
    const reloadLabel = isRemote ? t("远端已更新 · 刷新界面") : t("刷新加载新版界面");
    const reloadTitle = isRemote ? t("远端主机已升级，点击刷新加载新版界面") : t("服务端已更新，点击刷新加载新版界面");
    if (slim) {
      return (
        <div class="nx-upd-wrap" data-slim="true">
          <button
            type="button"
            class="nx-upd-slim"
            data-act="web-reload-update"
            title={reloadTitle}
            aria-label={reloadLabel}
            onClick={() => location.reload()}
          >
            <svg class="nx-upd-ic" viewBox="0 0 20 20" aria-hidden="true">
              <path d="M15.8 10a5.8 5.8 0 1 1-1.7-4.1M15.8 4.2v3.3h-3.3" />
            </svg>
          </button>
        </div>
      );
    }
    return (
      <div class="nx-upd-wrap">
        <div class="nx-upd-pill" data-kind="web-reload">
          <button type="button" class="nx-upd-main" data-act="web-reload-update" title={reloadTitle} aria-label={reloadLabel} onClick={() => location.reload()}>
            <svg class="nx-upd-ic" viewBox="0 0 20 20" aria-hidden="true">
              <path d="M15.8 10a5.8 5.8 0 1 1-1.7-4.1M15.8 4.2v3.3h-3.3" />
            </svg>
            {isRemote ? <>
              <span class="nx-upd-label">{t("远端已更新")}</span>
              <span class="nx-upd-refresh">{t("刷新界面")}</span>
            </> : <span class="nx-upd-label">{reloadLabel}</span>}
          </button>
          <button
            type="button"
            class="nx-upd-x"
            aria-label={t("稍后再说")}
            title={t("稍后再说")}
            onClick={() => setDismissedWebBuild(serverBuild)}
          >
            <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 4.5 11.5 11.5M11.5 4.5l-7 7" /></svg>
          </button>
        </div>
      </div>
    );
  };

  // 1) 纯浏览器模式：服务端 build 变动提示刷新
  if (!bridge) {
    return renderWebReloadPill();
  }

  // 2) 桌面壳模式：仅 bundled 安装展示客户端升级胶囊；远程客户端在无客户端更新时亦承接远端主机前端刷新提示
  if (!desk || desk.installKind === "source" || !desk.available) {
    return isRemote ? renderWebReloadPill() : null;
  }
  const rel = desk.available;
  const phase = desk.phase || "idle";
  const mandatory = !!desk.mandatory;
  const dismissed = !mandatory && rel.build > 0 && desk.dismissedBuild === rel.build;
  const showTrigger =
    phase === "ready"
    || phase === "installing"
    || (phase === "available" && (desk.autoDownload === false || !desk.canAutoSwap || !rel.updateUrl || mandatory));

  if ((!showTrigger || dismissed) && !open) {
    return isRemote ? renderWebReloadPill() : null;
  }

  const runningCount = (workItems.value?.items || []).filter((it) => it.column === "running").length;
  const isAutoSwapReady = phase === "ready" && desk.autoSwapReady !== false;
  const label = phase === "installing"
    ? t("正在重启更新…")
    : isAutoSwapReady
      ? t("重启更新 · v{0}", rel.versionName)
      : phase === "ready"
        ? t("安装更新 · v{0}", rel.versionName)
        : t("新版本 · v{0}", rel.versionName);

  const shortTitle = isAutoSwapReady
    ? t("Ownward v{0} 已就绪，点击重启更新", rel.versionName)
    : t("发现新版本 Ownward v{0}", rel.versionName);

  const onDismiss = () => {
    setOpen(false);
    bridge.post?.("dismissUpdate");
  };

  const onInstallOnQuit = () => {
    if (desk.installOnQuit === false) {
      bridge.post?.("setPreferences", { installOnQuit: true });
    }
    setOpen(false);
    toast(t("已安排在退出 Ownward 时自动安装 v{0}", rel.versionName));
  };

  const onPrimary = () => {
    if (phase === "available") {
      bridge.post?.("downloadUpdate");
      setOpen(false);
      toast(t("正在后台下载 Ownward v{0}…", rel.versionName));
      return;
    }
    bridge.post?.("restartAndInstall");
  };

  const sizeLabel = formatSizeMB(rel.updateSizeBytes);
  const notesPreview = (rel.notes || "").trim();
  const renderMd = open && notesPreview ? mdHtmlFn.value : null;
  if (open && notesPreview && !renderMd && !mdHtmlLoading && !mdHtmlFailed) {
    queueMicrotask(loadMdHtml);
  }

  return (
    <div class="nx-upd-wrap" ref={wrapRef} data-slim={slim ? "true" : undefined}>
      {showTrigger && !dismissed && (
        slim ? (
          <button
            type="button"
            class="nx-upd-slim"
            data-act="open-update-popover"
            data-phase={phase}
            title={shortTitle}
            aria-label={shortTitle}
            aria-expanded={open ? "true" : "false"}
            onClick={() => setOpen((v) => !v)}
          >
            <svg class="nx-upd-ic" viewBox="0 0 20 20" aria-hidden="true">
              <circle cx="10" cy="10" r="7" />
              <path d="M10 13.4V6.8M7.2 9.5 10 6.7l2.8 2.8" />
            </svg>
          </button>
        ) : (
          <div class="nx-upd-pill" data-phase={phase}>
            <button
              type="button"
              class="nx-upd-main"
              data-act="open-update-popover"
              aria-expanded={open ? "true" : "false"}
              disabled={phase === "installing"}
              onClick={() => setOpen((v) => !v)}
            >
              <svg class="nx-upd-ic" viewBox="0 0 20 20" aria-hidden="true">
                <circle cx="10" cy="10" r="7" />
                <path d="M10 13.4V6.8M7.2 9.5 10 6.7l2.8 2.8" />
              </svg>
              <span class="nx-upd-label">{label}</span>
            </button>
            {!mandatory && phase !== "installing" && (
              <button
                type="button"
                class="nx-upd-x"
                data-act="dismiss-update"
                aria-label={t("跳过此版本提醒")}
                title={t("跳过此版本提醒")}
                onClick={onDismiss}
              >
                <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 4.5 11.5 11.5M11.5 4.5l-7 7" /></svg>
              </button>
            )}
          </div>
        )
      )}

      {open && (
        <div class="nx-upd-pop" role="dialog" aria-label={t("软件更新")} data-slim={slim ? "true" : undefined}>
          <div class="nx-upd-pop-head">
            <b>{isAutoSwapReady ? t("Ownward v{0} 已就绪", rel.versionName) : t("发现新版本 v{0}", rel.versionName)}</b>
            <span class="nx-upd-pop-ver">
              v{desk.version || "—"} → v{rel.versionName}{rel.build > 0 ? ` (${rel.build})` : ""}{sizeLabel ? ` · ${sizeLabel}` : ""}
            </span>
          </div>

          {notesPreview && (
            renderMd
              ? <div class="nx-upd-pop-notes nx-md" dangerouslySetInnerHTML={{ __html: renderMd(notesPreview) }} />
              : <div class="nx-upd-pop-notes nx-md" style={{ whiteSpace: "pre-wrap" }}>{notesPreview}</div>
          )}

          <div class="nx-upd-pop-link">
            <a href={safeUrl(rel.releaseUrl || RELEASES_URL) || RELEASES_URL} target="_blank" rel="noopener noreferrer">
              {t("查看完整发行说明 ↗")}
            </a>
          </div>

          {isAutoSwapReady && !isRemote && runningCount > 0 && (
            <div class="nx-upd-pop-guard" data-running-guard="true">
              {t("当前有 {0} 个后台任务正在运行，建议选择「退出时安装」以避免升级中断。", runningCount)}
            </div>
          )}

          {phase === "downloading" && (
            <div class="nx-upd-pop-prog">
              <div class="nx-upd-bar">
                <i style={{ width: `${Math.round((desk.progress ?? 0) * 100)}%` }} />
              </div>
              <span>{typeof desk.progress === "number" ? t("正在下载（{0}%）…", Math.round(desk.progress * 100)) : t("正在下载…")}</span>
            </div>
          )}

          <div class="nx-upd-pop-acts">
            {isAutoSwapReady ? (
              <>
                {!mandatory && (
                  <button type="button" class="nx-btn sm" data-act="install-on-quit" onClick={onInstallOnQuit}>
                    {t("退出时安装")}
                  </button>
                )}
                <button type="button" class="nx-btn sm primary" data-act="restart-and-install" onClick={onPrimary}>
                  {t("重启并更新")}
                </button>
              </>
            ) : phase === "ready" ? (
              <>
                {!mandatory && (
                  <button type="button" class="nx-btn sm" onClick={() => setOpen(false)}>{t("稍后")}</button>
                )}
                <button type="button" class="nx-btn sm primary" data-act="restart-and-install" onClick={onPrimary}>
                  {t("打开安装包")}
                </button>
              </>
            ) : phase === "available" ? (
              <>
                {!mandatory && (
                  <button type="button" class="nx-btn sm" data-act="dismiss-update" onClick={onDismiss}>
                    {t("跳过此版本")}
                  </button>
                )}
                <button type="button" class="nx-btn sm primary" data-act="download-update" onClick={onPrimary}>
                  {t("后台下载")}
                </button>
              </>
            ) : (
              <button type="button" class="nx-btn sm" onClick={() => setOpen(false)}>{t("关闭")}</button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
