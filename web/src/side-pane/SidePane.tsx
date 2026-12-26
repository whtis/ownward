// 右侧多标签分栏（一期：本地文件 + Ownward /share/ 沙箱报告 + 本机回环服务；二期：原生桌面侧边浏览器扩展槽）。
// 按需懒加载 chunk：未打开任何标签时零 DOM、零首屏体积。宽屏停靠占位列 + 可拖拽分割条，窄屏/手机优雅降级为顶层浮层。
import { useEffect, useRef, useState } from "preact/hooks";
import { topLayer } from "../a11y.ts";
import { useShareNavigation } from "../share/use-share-navigation.ts";
import { safeUrl } from "../conversation/md.ts";
import { isRemoteSession, modKey } from "../desktop-bridge.ts";
import { t } from "../i18n.ts";
import { SplitHandle } from "../layout/SplitHandle.tsx";
import { CHAT_MIN_W, SIDE_PANE_FIT_W, effectivePaneWidth, fitsRightColumn, shellRailFootprint } from "../state/panes.ts";
import { toast } from "../state/toast.ts";
import { isPhone } from "../viewport.ts";
import { LocalFileView } from "../work/LocalFileView.tsx";
import { activateSideTab, closeAllSideTabs, closeSideTab, hideSidePane, showSidePane } from "./actions.ts";
import { getSideBrowserHost, type SideBrowserTabState } from "./host-bridge.ts";
import { sidePaneState, type SidePaneShareTab, type SidePaneTab, type SidePaneWebTab } from "./signals.ts";

async function copyUrlText(url: string): Promise<void> {
  const clean = String(url || "").trim();
  if (!clean) return;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(clean);
      toast(t("已复制链接"));
      return;
    }
  } catch { /* fallback */ }
  try {
    const ta = document.createElement("textarea");
    ta.value = clean;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    ta.style.pointerEvents = "none";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand?.("copy") === true;
    ta.remove();
    if (ok) { toast(t("已复制链接")); return; }
  } catch { /* ignore */ }
  toast(t("复制链接失败"), "bad");
}

function TabKindIcon({ tab }: { tab: SidePaneTab }) {
  if (tab.kind === "share") {
    return (
      <svg class="nx-sp-tab-ico" viewBox="0 0 16 16" aria-hidden="true">
        <rect x="2.2" y="2.8" width="11.6" height="10.4" rx="1.6" />
        <path d="M2.2 5.8h11.6M5.2 8.8h5.6M5.2 11h3.6" />
      </svg>
    );
  }
  if (tab.kind === "web") {
    return (
      <svg class="nx-sp-tab-ico" viewBox="0 0 16 16" aria-hidden="true">
        <circle cx="8" cy="8" r="5.5" />
        <path d="M2.8 8h10.4M8 2.5a8 8 0 0 1 0 11M8 2.5a8 8 0 0 0 0 11" />
      </svg>
    );
  }
  return (
    <svg class="nx-sp-tab-ico" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M4.5 2.4h4.7L12.5 5.7v7.9a.9.9 0 0 1-.9.9h-7.1a.9.9 0 0 1-.9-.9V3.3a.9.9 0 0 1 .9-.9Z" />
      <path d="M9.2 2.4v3.3h3.3" />
    </svg>
  );
}

function ShareTabView({ tab }: { tab: SidePaneShareTab }) {
  const shareFrame = useShareNavigation();
  const [reloadSeq, setReloadSeq] = useState(0);
  const extUrl = safeUrl(tab.url);
  return (
    <div class="nx-sp-frame-pane">
      <div class="nx-sp-pathbar" title={tab.url}>
        <span class="nx-sp-tag">{t("沙箱预览")}</span>
        <span class="nx-lf-meta-path mono">{tab.previewPath}</span>
      </div>
      <div class="nx-lf-bar">
        <div class="nx-lf-bar-l">
          <span class="nx-sp-bar-note">{t("沙箱隔离 · 本人免码")}</span>
        </div>
        <div class="nx-lf-bar-r">
          <button type="button" class="nx-btn sm ghost" data-act="sp-reload" onClick={() => setReloadSeq((n) => n + 1)}>
            {t("刷新")}
          </button>
          <button type="button" class="nx-btn sm ghost" data-act="sp-copy-url" onClick={() => void copyUrlText(tab.url)}>
            {t("复制链接")}
          </button>
          {extUrl && (
            <a class="nx-btn sm" data-act="sp-open-ext" href={safeUrl(tab.url)} target="_blank" rel="noopener noreferrer">
              {t("新标签打开")}
            </a>
          )}
        </div>
      </div>
      <div class="nx-sp-iframe-wrap">
        <iframe
          ref={shareFrame}
          key={`${tab.id}:${reloadSeq}`}
          class="nx-sp-iframe"
          sandbox="allow-scripts allow-popups allow-downloads allow-modals"
          referrerpolicy="no-referrer"
          src={tab.previewPath}
          title={tab.title}
        />
      </div>
    </div>
  );
}

function LoopbackWebTabView({ tab }: { tab: SidePaneWebTab }) {
  const [reloadSeq, setReloadSeq] = useState(0);
  const remote = isRemoteSession();
  const extUrl = safeUrl(tab.url);
  return (
    <div class="nx-sp-frame-pane">
      <div class="nx-sp-pathbar" title={tab.url}>
        <span class="nx-sp-tag">{t("本机服务")}</span>
        <span class="nx-lf-meta-path mono">{tab.url}</span>
      </div>
      <div class="nx-lf-bar">
        <div class="nx-lf-bar-l">
          <span class="nx-sp-bar-note">{t("本机回环预览")}</span>
        </div>
        <div class="nx-lf-bar-r">
          {!remote && (
            <button type="button" class="nx-btn sm ghost" data-act="sp-reload" onClick={() => setReloadSeq((n) => n + 1)}>
              {t("刷新")}
            </button>
          )}
          <button type="button" class="nx-btn sm ghost" data-act="sp-copy-url" onClick={() => void copyUrlText(tab.url)}>
            {t("复制链接")}
          </button>
          {extUrl && (
            <a class="nx-btn sm" data-act="sp-open-ext" href={safeUrl(tab.url)} target="_blank" rel="noopener noreferrer">
              {t("新标签打开")}
            </a>
          )}
        </div>
      </div>
      <div class="nx-sp-iframe-wrap">
        {remote ? (
          <div class="nx-lf-state" data-remote-loopback="true">
            <div class="nx-lf-state-title">{t("远程会话无法直接嵌入本机地址")}</div>
            <div class="nx-lf-state-msg">
              {t("该链接指向宿主机本机地址（{0}），在远程客户端上无法直接嵌入预览。", tab.url)}
            </div>
            <div class="nx-lf-state-acts">
              <button type="button" class="nx-btn sm" onClick={() => void copyUrlText(tab.url)}>{t("复制链接")}</button>
              {extUrl && (
                <a class="nx-btn sm ghost" href={safeUrl(tab.url)} target="_blank" rel="noopener noreferrer">{t("新标签打开")}</a>
              )}
            </div>
          </div>
        ) : (
          <>
            <iframe
              key={`${tab.id}:${reloadSeq}`}
              class="nx-sp-iframe"
              referrerpolicy="no-referrer"
              src={extUrl || "about:blank"}
              title={tab.title}
            />
            <div class="nx-sp-foot-note">
              {t("若目标服务禁止内嵌显示空白，可点击上方「新标签打开」。")}
            </div>
          </>
        )}
      </div>
    </div>
  );
}

/** 二期开源扩展槽：桌面宿主声明 sideBrowser 能力后，把槽位几何矩形和顶层遮挡态同步给原生 WebView。 */
function NativeWebSlot({ tab, paneEl }: { tab: SidePaneWebTab; paneEl: HTMLElement | null }) {
  const host = getSideBrowserHost();
  const slotRef = useRef<HTMLDivElement>(null);
  const [nav, setNav] = useState<SideBrowserTabState>({ tabId: tab.id, url: tab.url, title: tab.title, loading: true });

  useEffect(() => {
    if (!host) return;
    const slot = slotRef.current;
    if (!slot) return;

    const readRect = () => {
      const r = slot.getBoundingClientRect();
      return { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height), dpr: window.devicePixelRatio || 1 };
    };
    const syncOcclusion = () => {
      const top = topLayer(document);
      const occluded = Boolean(document.querySelector("dialog[open]"))
        || Boolean(top && top !== paneEl && !paneEl?.contains(top));
      host.setVisible(tab.id, !occluded);
    };

    host.mount(tab.id, tab.url, readRect());
    syncOcclusion();

    const unsub = host.subscribe((st) => {
      if (st.tabId === tab.id) setNav((prev) => ({ ...prev, ...st }));
    });
    const onResize = () => host.resize(tab.id, readRect());
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(onResize) : null;
    ro?.observe(slot);
    window.addEventListener("resize", onResize);
    const mo = new MutationObserver(syncOcclusion);
    mo.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["open", "aria-modal", "data-overlay"] });

    return () => {
      unsub();
      ro?.disconnect();
      mo.disconnect();
      window.removeEventListener("resize", onResize);
      host.unmount(tab.id);
    };
  }, [host, tab.id, tab.url, paneEl]);

  const activeUrl = nav.url || tab.url;
  const safeExt = safeUrl(activeUrl);

  if (!host) {
    return (
      <div class="nx-lf-state" data-native-unavailable="true">
        <div class="nx-lf-state-title">{t("当前运行环境未启用原生侧边浏览器")}</div>
        <div class="nx-lf-state-msg">{t("外部网页可直接在系统默认浏览器中打开。")}</div>
        <div class="nx-lf-state-path mono">{activeUrl}</div>
        <div class="nx-lf-state-acts">
          {safeExt && (
            <a class="nx-btn sm primary" href={safeUrl(activeUrl)} target="_blank" rel="noopener noreferrer">{t("新标签打开")}</a>
          )}
          <button type="button" class="nx-btn sm ghost" onClick={() => void copyUrlText(activeUrl)}>{t("复制链接")}</button>
        </div>
      </div>
    );
  }

  return (
    <div class="nx-sp-frame-pane">
      <div class="nx-lf-bar">
        <div class="nx-lf-bar-l">
          <button type="button" class="nx-btn sm ghost" data-act="sp-back" disabled={!nav.canGoBack} aria-label={t("后退")} onClick={() => host.goBack(tab.id)}>‹</button>
          <button type="button" class="nx-btn sm ghost" data-act="sp-forward" disabled={!nav.canGoForward} aria-label={t("前进")} onClick={() => host.goForward(tab.id)}>›</button>
          <button type="button" class="nx-btn sm ghost" data-act="sp-reload" onClick={() => host.reload(tab.id)}>{t("刷新")}</button>
          <span class="nx-lf-meta-path mono" title={activeUrl}>{activeUrl}</span>
        </div>
        <div class="nx-lf-bar-r">
          {host.openExternal ? (
            <button type="button" class="nx-btn sm" data-act="sp-open-ext" onClick={() => host.openExternal?.(activeUrl)}>{t("新标签打开")}</button>
          ) : safeExt ? (
            <a class="nx-btn sm" data-act="sp-open-ext" href={safeUrl(activeUrl)} target="_blank" rel="noopener noreferrer">{t("新标签打开")}</a>
          ) : null}
        </div>
      </div>
      {nav.error ? (
        <div class="nx-lf-state" data-tone="bad">
          <div class="nx-lf-state-title">{t("网页加载失败")}</div>
          <div class="nx-lf-state-msg">{nav.error}</div>
          <div class="nx-lf-state-acts">
            <button type="button" class="nx-btn sm" onClick={() => host.reload(tab.id)}>{t("重试")}</button>
          </div>
        </div>
      ) : (
        <div ref={slotRef} class="nx-sp-native-slot" data-native-tab={tab.id} aria-label={nav.title || tab.title} />
      )}
    </div>
  );
}

export interface SidePaneHostProps {
  stageRef: { current: HTMLElement | null };
  wideTab: boolean;
}

export function SidePaneHost({ stageRef, wideTab }: SidePaneHostProps) {
  const s = sidePaneState.value;
  const tab = s.tabs.find((x) => x.id === s.activeId) ?? s.tabs[s.tabs.length - 1] ?? null;
  const paneRef = useRef<HTMLDivElement>(null);
  const tabStripRef = useRef<HTMLDivElement>(null);
  const [stageW, setStageW] = useState(() => {
    const measured = stageRef.current?.getBoundingClientRect().width;
    if (measured && measured > 0) return measured;
    const winW = typeof window !== "undefined" ? window.innerWidth : 1440;
    return Math.max(0, winW - shellRailFootprint(wideTab, isPhone()));
  });

  useEffect(() => {
    const measure = () => {
      const measured = stageRef.current?.getBoundingClientRect().width;
      if (measured && measured > 0) {
        setStageW(measured);
        return;
      }
      const winW = typeof window !== "undefined" ? window.innerWidth : 1440;
      setStageW(Math.max(0, winW - shellRailFootprint(wideTab, isPhone())));
    };
    measure();
    const ro = typeof ResizeObserver !== "undefined" && stageRef.current ? new ResizeObserver(measure) : null;
    if (stageRef.current) ro?.observe(stageRef.current);
    window.addEventListener("resize", measure);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [stageRef, wideTab]);

  const phone = isPhone();
  const visible = s.open && s.tabs.length > 0 && tab !== null;
  const docked = !phone && fitsRightColumn(stageW, SIDE_PANE_FIT_W, CHAT_MIN_W);
  const overlay = visible && !docked;
  const paneW = effectivePaneWidth("sidePane", stageW, overlay);

  // 将当前宽度同步到父舞台 CSS 变量（SplitHandle 拖拽时会直接更新同一变量）
  useEffect(() => {
    const host = stageRef.current;
    if (!host) return;
    if (visible) host.style.setProperty("--nx-side-pane-w", `${paneW}px`);
    else host.style.removeProperty("--nx-side-pane-w");
  }, [stageRef, visible, paneW]);

  // 切换标签时确保激活标签滚入可见范围
  useEffect(() => {
    if (!visible || !tab || !tabStripRef.current) return;
    const activeBtn = tabStripRef.current.querySelector<HTMLElement>('.nx-sp-tab[data-active="true"]');
    activeBtn?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [visible, tab?.id]);

  // 窄屏 / 手机浮层模式：Escape 优先关闭自己（让位于更上层的对话框 / ⌘K）
  useEffect(() => {
    if (!overlay) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.altKey || e.ctrlKey || e.metaKey || e.isComposing) return;
      if (document.querySelector("dialog[open]")) return;
      const top = topLayer(document);
      if (top && top !== paneRef.current) return;
      e.preventDefault();
      e.stopPropagation();
      hideSidePane();
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [overlay]);

  if (!s.tabs.length) return null;

  // 已收起但仍保留标签页：桌面端右侧留一条 34px 极简停靠条，零遮挡任意页面顶栏，一键展开或清空
  if (!visible) {
    if (phone) return null;
    return (
      <div class="nx-sp-collapsed" role="region" aria-label={t("已收起的右侧标签页")}>
        <button
          type="button"
          class="nx-sp-collapsed-btn"
          data-act="sp-expand"
          title={t("展开右侧分栏（{0} 个标签，{1}）", s.tabs.length, modKey("\\"))}
          aria-label={t("展开右侧分栏（{0} 个标签）", s.tabs.length)}
          onClick={showSidePane}
        >
          <svg class="nx-ic" viewBox="0 0 20 20" aria-hidden="true">
            <rect x="3" y="4" width="14" height="12" rx="2" />
            <path d="M12.5 4v12" />
          </svg>
          <span class="nx-sp-collapsed-cnt mono">{s.tabs.length}</span>
        </button>
        <button
          type="button"
          class="nx-icon-btn nx-sp-collapsed-clear"
          data-act="sp-close-all"
          title={t("关闭全部标签页")}
          aria-label={t("关闭全部标签页")}
          onClick={closeAllSideTabs}
        >
          ×
        </button>
      </div>
    );
  }

  const onTabListKeyDown = (e: KeyboardEvent) => {
    const idx = s.tabs.findIndex((x) => x.id === tab!.id);
    if (idx < 0) return;
    let nextIdx: number | null = null;
    if (e.key === "ArrowLeft") nextIdx = (idx - 1 + s.tabs.length) % s.tabs.length;
    else if (e.key === "ArrowRight") nextIdx = (idx + 1) % s.tabs.length;
    else if (e.key === "Home") nextIdx = 0;
    else if (e.key === "End") nextIdx = s.tabs.length - 1;
    if (nextIdx === null) return;
    e.preventDefault();
    const next = s.tabs[nextIdx]!;
    activateSideTab(next.id);
    setTimeout(() => {
      tabStripRef.current?.querySelector<HTMLElement>(`[data-side-tab="${CSS.escape(next.id)}"]`)?.focus();
    }, 0);
  };

  return (
    <>
      {overlay && (
        <button
          type="button"
          class="nx-sp-backdrop"
          aria-label={t("收起右侧分栏")}
          onClick={hideSidePane}
        />
      )}
      {!phone && (
        <SplitHandle
          pane="sidePane"
          side="right"
          label={t("调整右侧标签分栏宽度")}
          value={paneW}
          cssVar="--nx-side-pane-w"
          targetRef={stageRef}
          containerWidth={() => stageRef.current?.getBoundingClientRect().width || stageW}
          overlay={overlay}
        />
      )}
      <div
        ref={paneRef}
        class="nx-sp"
        id="nx-side-pane"
        role={overlay ? "dialog" : "complementary"}
        aria-modal={overlay ? "true" : undefined}
        data-overlay={overlay ? "true" : undefined}
        data-mode={overlay ? "overlay" : "column"}
        aria-label={t("右侧标签分栏")}
      >
        <div class="nx-sp-head">
          <div
            ref={tabStripRef}
            class="nx-sp-tabs"
            role="tablist"
            aria-label={t("已打开的标签页")}
            onKeyDown={onTabListKeyDown}
          >
            {s.tabs.map((item) => {
              const isAct = item.id === tab!.id;
              const lineTag = item.kind === "file" && item.lineStart
                ? (item.lineEnd && item.lineEnd > item.lineStart ? `L${item.lineStart}-${item.lineEnd}` : `L${item.lineStart}`)
                : "";
              const tip = item.kind === "file"
                ? (lineTag ? `${item.path}#${lineTag}` : item.path)
                : item.url;
              return (
                <div
                  key={item.id}
                  class="nx-sp-tab"
                  data-active={isAct ? "true" : undefined}
                  data-kind={item.kind}
                  onAuxClick={(e) => {
                    if (e.button === 1) {
                      e.preventDefault();
                      closeSideTab(item.id);
                    }
                  }}
                >
                  <button
                    type="button"
                    class="nx-sp-tab-btn"
                    role="tab"
                    data-side-tab={item.id}
                    aria-selected={isAct}
                    tabIndex={isAct ? 0 : -1}
                    title={tip}
                    onClick={() => activateSideTab(item.id)}
                  >
                    <TabKindIcon tab={item} />
                    <span class="nx-sp-tab-title">{item.title}</span>
                    {lineTag && <span class="nx-sp-tab-line mono">{lineTag}</span>}
                  </button>
                  <button
                    type="button"
                    class="nx-sp-tab-x"
                    data-act="sp-close-tab"
                    aria-label={t("关闭 {0}", item.title)}
                    title={t("关闭标签页")}
                    onClick={(e) => {
                      e.stopPropagation();
                      closeSideTab(item.id);
                    }}
                  >
                    ×
                  </button>
                </div>
              );
            })}
          </div>
          <div class="nx-sp-head-acts">
            <button
              type="button"
              class="nx-icon-btn"
              data-act="sp-hide"
              title={t("收起分栏（保留标签，{0}）", modKey("\\"))}
              aria-label={t("收起右侧分栏")}
              onClick={hideSidePane}
            >
              <svg class="nx-ic" viewBox="0 0 20 20" aria-hidden="true">
                <rect x="3" y="4" width="14" height="12" rx="2" />
                <path d="M12.5 4v12M8 10h2.6m0 0-1.1-1.1M10.6 10l-1.1 1.1" />
              </svg>
            </button>
            <button
              type="button"
              class="nx-icon-btn"
              data-act="sp-close-all"
              title={t("关闭全部标签页")}
              aria-label={t("关闭全部标签页")}
              onClick={closeAllSideTabs}
            >
              ×
            </button>
          </div>
        </div>

        <div class="nx-sp-body" role="tabpanel">
          {tab!.kind === "file" ? (
            <LocalFileView
              key={tab!.id}
              path={tab!.path}
              output={tab!.output}
              label={tab!.title}
              lineStart={tab!.lineStart}
              lineEnd={tab!.lineEnd}
              jumpSeq={tab!.jumpSeq}
              embedded
            />
          ) : tab!.kind === "share" ? (
            <ShareTabView key={tab!.id} tab={tab!} />
          ) : tab!.transport === "loopback" ? (
            <LoopbackWebTabView key={tab!.id} tab={tab!} />
          ) : (
            <NativeWebSlot key={tab!.id} tab={tab!} paneEl={paneRef.current} />
          )}
        </div>
      </div>
    </>
  );
}
