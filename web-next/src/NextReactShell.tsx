// /next 标准 React 19 完整 V4 工作台宿主：
// - 直接运行 100% 完整功能的 V4 App（可拖拽 248px 宽侧栏、分组/多选、协作室、⌘K、右侧过程与改动停靠栏、日历、资料库、全量设置）；
// - 在桌面侧栏（WideSidebar / SlimRail）与手机端/原生 App 壳顶部无缝嵌入 React 19 版本徽标与「切回旧版 / 切回旧原生版」一键入口。
import { Component, Fragment, type MouseEvent as ReactMouseEvent, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { V4App, lang, navigateToPath, route } from "./v4-bridge.js";
import { buildLegacyExitHref, detectShellPlatform } from "./i18n.ts";

function rewriteInternalHrefForNext(href: string): string | null {
  if (href.startsWith("/?")) return `/next${href.slice(1)}`;
  if (href === "/library" || href.startsWith("/library?")) return `/next${href}`;
  if (href === "/notes" || href.startsWith("/notes?")) return `/next/library${href.slice(6)}`;
  return null;
}

class NextShellErrorBoundary extends Component<
  { isEn: boolean; isNativeMobile: boolean; onExit: () => void; children?: ReactNode },
  { error: string | null }
> {
  override state = { error: null as string | null };

  static getDerivedStateFromError(err: unknown) {
    return { error: String((err as Error)?.message || err || "Unknown render error") };
  }

  override render() {
    if (!this.state.error) return this.props.children ?? null;
    const tr = (zh: string, en: string) => (this.props.isEn ? en : zh);
    return (
      <div className="wn-crash-fallback" role="alert">
        <b>{tr("新版界面渲染出现异常", "Unified Workbench Render Error")}</b>
        <p>{this.state.error}</p>
        <div className="wn-crash-actions">
          <button type="button" className="wn-exit-pill" onClick={() => window.location.reload()}>
            {tr("重新载入", "Reload")}
          </button>
          <button type="button" className="wn-exit-pill" data-testid="exit-next-btn" onClick={this.props.onExit}>
            {this.props.isNativeMobile ? tr("切回旧原生版", "Legacy Native") : tr("切回旧版 (/)", "Legacy (/)")}
          </button>
        </div>
      </div>
    );
  }
}

async function blobToBase64(blob: Blob): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const res = String(reader.result || "");
      const comma = res.indexOf(",");
      resolve(comma >= 0 ? res.slice(comma + 1) : res);
    };
    reader.onerror = () => reject(reader.error || new Error("FileReader failed"));
    reader.readAsDataURL(blob);
  });
}

export function NextReactShell() {
  const shell = useMemo(() => detectShellPlatform(), []);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [isPhoneView, setIsPhoneView] = useState<boolean>(() =>
    typeof window !== "undefined" ? window.innerWidth <= 640 : false,
  );
  const [brandAnchors, setBrandAnchors] = useState<Element[]>([]);
  const [footAnchors, setFootAnchors] = useState<Element[]>([]);
  const [slimAnchor, setSlimAnchor] = useState<Element | null>(null);
  const [lightboxSrc, setLightboxSrc] = useState<string | null>(null);

  const isEn = lang === "en";
  const tr = (zh: string, en: string) => (isEn ? en : zh);
  const isNativeMobileShell = shell === "ios" || shell === "android";
  const showTopMobileBar = isNativeMobileShell || isPhoneView;

  useEffect(() => {
    const sync = () => setIsPhoneView(window.innerWidth <= 640);
    window.addEventListener("resize", sync);
    return () => window.removeEventListener("resize", sync);
  }, []);

  // 监听 V4 侧边栏（含常驻宽栏、浮出宽栏与窄轨），挂载零布局偏移的 React 19 标识与切回按钮，并把站内 /?... 链接归一化到 /next 下
  useEffect(() => {
    const root = hostRef.current;
    if (!root) return;
    const sameEls = (prev: Element[], next: Element[]) =>
      prev.length === next.length && prev.every((el, idx) => el === next[idx]);
    const syncAnchors = () => {
      const nextBrands = [...root.querySelectorAll(".nx-sidebar .nx-sb-brand-id")];
      const nextFoots = [...root.querySelectorAll(".nx-sidebar .nx-sb-foot")];
      const nextSlim = root.querySelector(".nx-slim-rail .nx-slim-top");
      setBrandAnchors((prev) => (sameEls(prev, nextBrands) ? prev : nextBrands));
      setFootAnchors((prev) => (sameEls(prev, nextFoots) ? prev : nextFoots));
      setSlimAnchor((prev) => (prev === nextSlim ? prev : nextSlim));

      for (const a of root.querySelectorAll<HTMLAnchorElement>("a[href]")) {
        if (a.dataset.act === "open-next-workbench") continue;
        const raw = a.getAttribute("href") || "";
        const nextHref = rewriteInternalHrefForNext(raw);
        if (nextHref && raw !== nextHref) {
          a.setAttribute("href", nextHref);
        }
      }
    };
    syncAnchors();
    const obs = new MutationObserver(syncAnchors);
    obs.observe(root, { childList: true, subtree: true });
    return () => obs.disconnect();
  }, []);

  // 为 iOS / Android WebView 注册原生导出与 blob:/data: 下载桥（ShareSheet PNG、ApprovalsSection JSON 等）
  useEffect(() => {
    if (!isNativeMobileShell) return;
    const w = window as unknown as {
      __ownwardSaveExport?: (name: string, mime: string, body: string, isBase64: boolean) => Promise<boolean>;
      webkit?: { messageHandlers?: { ownwardDownload?: { postMessage: (v: unknown) => void } } };
      OwnwardAndroidBridge?: { saveExport?: (name: string, mime: string, body: string, isBase64: boolean) => boolean };
    };
    const sendNativeExport = async (name: string, mime: string, body: string, isBase64: boolean): Promise<boolean> => {
      try {
        if (w.webkit?.messageHandlers?.ownwardDownload) {
          w.webkit.messageHandlers.ownwardDownload.postMessage({ name, mime, body, isBase64 });
          return true;
        }
        if (w.OwnwardAndroidBridge?.saveExport) {
          return w.OwnwardAndroidBridge.saveExport(name, mime, body, isBase64) !== false;
        }
      } catch {
        return false;
      }
      return false;
    };
    w.__ownwardSaveExport = sendNativeExport;

    const onDocClick = (e: MouseEvent) => {
      const a = (e.target as HTMLElement | null)?.closest?.("a[download]") as HTMLAnchorElement | null;
      if (!a) return;
      const href = a.getAttribute("href") || "";
      const filename = a.getAttribute("download") || "ownward-export";
      if (href.startsWith("blob:")) {
        e.preventDefault();
        void fetch(href)
          .then((r) => r.blob())
          .then(async (b) => {
            const b64 = await blobToBase64(b);
            await sendNativeExport(filename, b.type || "application/octet-stream", b64, true);
          })
          .catch(() => {});
      } else if (href.startsWith("data:")) {
        e.preventDefault();
        const comma = href.indexOf(",");
        if (comma > 0) {
          const header = href.slice(5, comma);
          const isB64 = header.includes(";base64");
          const mime = header.split(";")[0] || "application/octet-stream";
          const rawBody = isB64 ? href.slice(comma + 1) : decodeURIComponent(href.slice(comma + 1));
          void sendNativeExport(filename, mime, rawBody, isB64);
        }
      }
    };
    document.addEventListener("click", onDocClick, true);
    return () => {
      delete w.__ownwardSaveExport;
      document.removeEventListener("click", onDocClick, true);
    };
  }, [isNativeMobileShell]);

  useEffect(() => {
    if (!lightboxSrc) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setLightboxSrc(null);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [lightboxSrc]);

  // 使用 React 合成冒泡阶段处理未绑定自身 onClick 的站内链接与同源受保护附图（避免在子组件 onClick 之前重复触发路由）
  const handleHostClick = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const a = (e.target as HTMLElement | null)?.closest?.("a[href]") as HTMLAnchorElement | null;
    if (!a || a.hasAttribute("download")) return;
    const raw = a.getAttribute("href") || "";
    if (a.classList.contains("nx-img") && (raw.startsWith("/api/") || raw.startsWith(window.location.origin + "/api/"))) {
      e.preventDefault();
      setLightboxSrc(raw);
      return;
    }
    if (a.target === "_blank") return;
    if (raw.startsWith("?tab=") || raw.startsWith("/next?") || raw.startsWith("/next/library")) {
      if (navigateToPath(raw)) e.preventDefault();
    } else {
      const mapped = rewriteInternalHrefForNext(raw);
      if (mapped && navigateToPath(mapped)) e.preventDefault();
    }
  };

  const handleExitToLegacy = () => {
    const cur = route.value;
    const href = buildLegacyExitHref(
      shell,
      cur.tab,
      cur.item,
      window.location.pathname,
      window.location.search,
    );
    window.location.assign(href);
  };

  return (
    <div
      ref={hostRef}
      className={`wn-react-host ${showTopMobileBar ? "has-mobile-bar" : ""}`}
      data-shell={shell}
      onClick={handleHostClick}
    >
      {showTopMobileBar && (
        <div className="wn-mobile-switchbar">
          <div className="wn-mobile-switch-id">
            <span className="wn-react-tag" data-testid="next-edition-badge">
              {tr("新版统一工作台 · React 19", "Unified Next · React 19")}
            </span>
          </div>
          <button
            type="button"
            className="wn-exit-pill"
            data-testid="exit-next-btn"
            onClick={handleExitToLegacy}
          >
            {isNativeMobileShell
              ? tr("切回旧原生版", "Legacy Native")
              : tr("切回旧版 (/)", "Legacy (/)")}
          </button>
        </div>
      )}

      <div className="wn-v4-stage">
        <NextShellErrorBoundary isEn={isEn} isNativeMobile={isNativeMobileShell} onExit={handleExitToLegacy}>
          <V4App />
        </NextShellErrorBoundary>
      </div>

      {lightboxSrc && (
        <div
          className="nx-overlay nt-lightbox wn-img-lightbox"
          role="dialog"
          aria-modal="true"
          aria-label={tr("查看原图", "View Image")}
          onClick={() => setLightboxSrc(null)}
        >
          <img src={lightboxSrc} alt="" referrerPolicy="no-referrer" onClick={(e) => e.stopPropagation()} />
        </div>
      )}

      {!showTopMobileBar &&
        brandAnchors.map((anchor, idx) =>
          createPortal(
            <Fragment key={`brand-${idx}`}>
              <span className="wn-react-tag" data-testid="next-edition-badge" title="Powered by React 19 (/next)">
                React 19
              </span>
            </Fragment>,
            anchor,
          ),
        )}

      {!showTopMobileBar &&
        footAnchors.map((anchor, idx) =>
          createPortal(
            <div key={`foot-${idx}`} className="wn-sb-switch-row">
              <span className="wn-sb-switch-label">{tr("新版 /next · React 19", "Next · React 19")}</span>
              <button
                type="button"
                className="wn-exit-pill"
                data-testid="exit-next-btn"
                onClick={handleExitToLegacy}
                title={tr("回到当前同一页的旧版工作台 (/)", "Switch back to legacy workbench (/) on this page")}
              >
                {tr("切回旧版", "Legacy (/)")}
              </button>
            </div>,
            anchor,
          ),
        )}

      {!showTopMobileBar &&
        footAnchors.length === 0 &&
        slimAnchor &&
        createPortal(
          <button
            type="button"
            className="wn-slim-exit-btn"
            data-testid="exit-next-btn"
            onClick={handleExitToLegacy}
            title={tr("切回旧版工作台 (/) · 当前为 /next React 19", "Switch back to legacy workbench (/)")}
          >
            <span className="wn-sr-only" data-testid="next-edition-badge">React 19</span>
            {tr("旧版", "Old")}
          </button>,
          slimAnchor,
        )}
    </div>
  );
}
