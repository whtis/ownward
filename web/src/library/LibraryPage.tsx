// /library?tab=notes|shares|files。三类列表各自搜索；三页签顺序支持拖拽与菜单自定义（首位为默认页）。
import { useEffect, useRef, useState } from "preact/hooks";
import { t } from "../i18n.ts";
import { SidebarToggle } from "../layout/SidebarToggle.tsx";
import { SplitHandle } from "../layout/SplitHandle.tsx";
import { NotesPage } from "../notes/NotesPage.tsx";
import {
  files as noteFiles,
  listError as noteListError,
  loadList as loadNoteList,
  loadPrefs as loadNotePrefs,
  saveLibraryTabs,
} from "../notes/store.ts";
import { navigate, route } from "../router.ts";
import { effectivePaneWidth, libraryNavCollapsed, setLibraryNavCollapsed } from "../state/panes.ts";
import { FilesTab } from "./FilesTab.tsx";
import { filesLoaded, libraryFiles, loadFiles } from "./files-store.ts";
import { loadShares, shareCounts, shares, sharesError } from "./shares-store.ts";
import { SharesTab } from "./SharesTab.tsx";
import {
  DEFAULT_LIBRARY_TABS,
  clearBareLibraryEntry,
  defaultLibraryRoute,
  firstLibraryTab,
  isBareLibraryEntry,
  libraryTabOrder,
  moveLibraryTab,
  sameLibraryTabs,
  setLibraryTabOrder,
  type LibraryTabKey,
} from "./tab-order.ts";

export function LibraryPage() {
  const r = route.value;
  const activeTab: LibraryTabKey = r.libraryTab ?? "notes";
  const inFiles = activeTab === "files";
  const [shareQuery, setShareQuery] = useState("");
  const [fileQuery, setFileQuery] = useState("");
  const [orderOpen, setOrderOpen] = useState(false);
  const [draggingTab, setDraggingTab] = useState<LibraryTabKey | null>(null);

  const pageRef = useRef<HTMLElement>(null);
  const [narrow, setNarrow] = useState(() => window.innerWidth <= 760);
  const [availableWidth, setAvailableWidth] = useState<number>();
  // 首次加载失败时先露出列表内的错误与重试入口，不改写桌面开合偏好。
  const listFailed = (activeTab === "notes" && !!noteListError.value && !noteFiles.value.length)
    || (activeTab === "shares" && !!sharesError.value && !shares.value.length);
  const collapsible = !narrow && !listFailed;
  const collapsed = collapsible && libraryNavCollapsed.value;
  const sideWidth = effectivePaneWidth(activeTab, availableWidth);
  const topbarLeftRef = useRef<HTMLDivElement>(null);
  const tabsRef = useRef<HTMLDivElement>(null);
  const orderBtnRef = useRef<HTMLButtonElement>(null);
  const suppressClickRef = useRef(false);
  const cleanupDragRef = useRef<(() => void) | null>(null);

  // 窄屏沿用各页签的单栏交互。桌面还可能被停靠栏挤窄，只夹紧当前宽度，保留每个列表的偏好。
  useEffect(() => {
    const sync = () => setNarrow(window.innerWidth <= 760);
    window.addEventListener("resize", sync);
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(([entry]) => {
      if (entry) setAvailableWidth(entry.contentRect.width);
    });
    if (pageRef.current) observer?.observe(pageRef.current);
    return () => {
      window.removeEventListener("resize", sync);
      observer?.disconnect();
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    void Promise.all([loadNoteList(), loadShares(), loadFiles()]);
    void loadNotePrefs().then(() => {
      if (cancelled || !isBareLibraryEntry()) return;
      clearBareLibraryEntry();
      const first = firstLibraryTab();
      const cur = route.value.libraryTab ?? "notes";
      if (route.value.tab === "notes" && !route.value.path && !route.value.shareId && cur !== first) {
        navigate(defaultLibraryRoute(), { replace: true });
      }
    });
    return () => {
      cancelled = true;
      cleanupDragRef.current?.();
    };
  }, []);

  useEffect(() => {
    if (!orderOpen) return;
    const onDown = (e: MouseEvent) => {
      if (topbarLeftRef.current && !topbarLeftRef.current.contains(e.target as Node)) {
        setOrderOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setOrderOpen(false);
        orderBtnRef.current?.focus();
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [orderOpen]);

  const switchTab = (next: LibraryTabKey) => {
    clearBareLibraryEntry();
    if (next !== activeTab) navigate({ tab: "notes", libraryTab: next === "notes" ? null : next, shareId: null });
  };

  const tabLabel = (key: LibraryTabKey) => (key === "notes" ? t("笔记") : key === "shares" ? t("分享") : t("文件"));

  const startTabDrag = (key: LibraryTabKey, e: PointerEvent) => {
    if (e.button !== 0) return;
    cleanupDragRef.current?.();
    const pointerId = e.pointerId;
    const startX = e.clientX;
    const startOrder = [...libraryTabOrder.value];
    let moved = false;

    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      if (!moved && Math.abs(ev.clientX - startX) < 5) return;
      if (!moved) {
        moved = true;
        suppressClickRef.current = true;
        setDraggingTab(key);
        setOrderOpen(false);
      }
      const btns = [...(tabsRef.current?.querySelectorAll<HTMLElement>("button[data-lib-tab]") || [])];
      const curOrder = libraryTabOrder.value;
      const fromIdx = curOrder.indexOf(key);
      if (fromIdx < 0 || btns.length !== curOrder.length) return;
      let targetIdx = fromIdx;
      for (let i = 0; i < btns.length; i++) {
        if (i === fromIdx) continue;
        const rect = btns[i]!.getBoundingClientRect();
        if (rect.width <= 0) continue;
        const mid = rect.left + rect.width / 2;
        if (i < fromIdx && ev.clientX < mid) {
          targetIdx = i;
          break;
        }
        if (i > fromIdx && ev.clientX > mid) {
          targetIdx = i;
        }
      }
      if (targetIdx !== fromIdx) {
        setLibraryTabOrder(moveLibraryTab(curOrder, key, targetIdx), false);
      }
    };

    const finish = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      cleanup();
      if (!moved) return;
      setDraggingTab(null);
      const finalOrder = libraryTabOrder.value;
      if (!sameLibraryTabs(finalOrder, startOrder)) {
        void saveLibraryTabs(finalOrder);
      } else {
        setLibraryTabOrder(finalOrder);
      }
      setTimeout(() => { suppressClickRef.current = false; }, 0);
    };

    const cleanup = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
      cleanupDragRef.current = null;
    };

    cleanupDragRef.current = cleanup;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
  };

  const onTabsKeyDown = (e: KeyboardEvent) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    const order = libraryTabOrder.value;
    const focused = ((e.target as HTMLElement | null)?.closest?.("button[data-lib-tab]") as HTMLElement | null)?.dataset?.libTab as LibraryTabKey | undefined;
    const curKey = focused && order.includes(focused) ? focused : activeTab;
    const idx = order.indexOf(curKey);
    if (idx < 0) return;
    const delta = e.key === "ArrowLeft" ? -1 : 1;

    if (e.altKey && !e.metaKey && !e.ctrlKey) {
      e.preventDefault();
      const targetIdx = idx + delta;
      if (targetIdx < 0 || targetIdx >= order.length) return;
      const next = moveLibraryTab(order, curKey, targetIdx);
      void saveLibraryTabs(next);
      requestAnimationFrame(() => {
        tabsRef.current?.querySelector<HTMLElement>(`button[data-lib-tab="${curKey}"]`)?.focus();
      });
      return;
    }

    if (!e.altKey && !e.metaKey && !e.ctrlKey) {
      e.preventDefault();
      const nextKey = order[(idx + delta + order.length) % order.length]!;
      switchTab(nextKey);
      requestAnimationFrame(() => {
        tabsRef.current?.querySelector<HTMLElement>(`button[data-lib-tab="${nextKey}"]`)?.focus();
      });
    }
  };

  const order = libraryTabOrder.value;
  const isDefaultOrder = sameLibraryTabs(order, DEFAULT_LIBRARY_TABS);
  const notesCount = noteFiles.value.length;
  const sharesCount = shareCounts.value.total;

  return (
    <main ref={pageRef} class="nx-main lib-page" aria-label={t("资料库")}
      data-nav-collapsed={collapsed || undefined} style={`--lib-side-w:${sideWidth}px`}>
      <header class="lib-topbar">
        <div class="lib-topbar-l" ref={topbarLeftRef}>
          <div
            ref={tabsRef}
            class="nx-segctl lib-tabs"
            role="tablist"
            aria-label={t("资料库视图")}
            data-reordering={draggingTab ? "true" : undefined}
            onKeyDown={onTabsKeyDown}
            onContextMenu={(e) => {
              e.preventDefault();
              setOrderOpen(true);
            }}
          >
            {order.map((key) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={activeTab === key}
                data-on={activeTab === key ? "true" : undefined}
                data-dragging={draggingTab === key ? "true" : undefined}
                data-lib-tab={key}
                title={t("拖动可调整页签顺序")}
                onPointerDown={(e) => startTabDrag(key, e)}
                onClick={(e) => {
                  if (suppressClickRef.current) {
                    suppressClickRef.current = false;
                    e.preventDefault();
                    return;
                  }
                  switchTab(key);
                }}
              >
                <span>{tabLabel(key)}</span>
                {(key !== "files" || inFiles || filesLoaded.value) && (
                  <span class="lib-tab-cnt mono">
                    {key === "notes" ? notesCount : key === "shares" ? sharesCount : libraryFiles.value.length}
                  </span>
                )}
              </button>
            ))}
          </div>

          <button
            ref={orderBtnRef}
            type="button"
            class="lib-order-btn"
            data-lib-order-btn="true"
            data-open={orderOpen ? "true" : undefined}
            aria-haspopup="dialog"
            aria-expanded={orderOpen}
            aria-label={t("自定义页签顺序")}
            title={t("自定义页签顺序（也可直接拖动页签）")}
            onClick={() => setOrderOpen((v) => !v)}
          >
            <svg class="lib-ic" viewBox="0 0 20 20" width="15" height="15" aria-hidden="true">
              <path d="M4 7h11m-2.8-2.8L15 7l-2.8 2.8M16 13H5m2.8-2.8L5 13l2.8 2.8" />
            </svg>
          </button>

          {collapsible && (
            <SidebarToggle
              expanded={!collapsed}
              controls="lib-sidebar"
              action={collapsed ? "expand-library-nav" : "collapse-library-nav"}
              label={collapsed ? t("展开资料库侧栏") : t("收起资料库侧栏")}
              onClick={() => { setOrderOpen(false); setLibraryNavCollapsed(!collapsed); }}
            />
          )}

          {orderOpen && (
            <div class="lib-order-pop" role="dialog" aria-label={t("自定义页签顺序")}>
              <div class="lib-order-head">
                <span class="lib-order-title">{t("页签顺序")}</span>
                {!isDefaultOrder && (
                  <button
                    type="button"
                    class="lib-order-reset"
                    data-order-reset="true"
                    onClick={() => void saveLibraryTabs([...DEFAULT_LIBRARY_TABS])}
                  >
                    {t("恢复默认")}
                  </button>
                )}
              </div>
              <p class="lib-order-tip">{t("排在首位的页签作为默认打开页，也可直接拖动页签")}</p>
              <div class="lib-order-list">
                {order.map((key, idx) => {
                  const lbl = tabLabel(key);
                  return (
                    <div key={key} class="lib-order-row" data-order-item={key}>
                      <span class="lib-order-idx mono">{idx + 1}</span>
                      <span class="lib-order-name">{lbl}</span>
                      {idx === 0 && <span class="lib-order-def">{t("默认")}</span>}
                      <div class="lib-order-acts">
                        <button
                          type="button"
                          class="lib-order-mv"
                          data-order-move={`${key}:-1`}
                          disabled={idx === 0}
                          aria-label={t("前移「{0}」", lbl)}
                          title={t("前移")}
                          onClick={() => void saveLibraryTabs(moveLibraryTab(order, key, idx - 1))}
                        >
                          <svg class="lib-ic" viewBox="0 0 20 20" width="14" height="14" aria-hidden="true">
                            <path d="M10 15V5m-4 4 4-4 4 4" />
                          </svg>
                        </button>
                        <button
                          type="button"
                          class="lib-order-mv"
                          data-order-move={`${key}:1`}
                          disabled={idx === order.length - 1}
                          aria-label={t("后移「{0}」", lbl)}
                          title={t("后移")}
                          onClick={() => void saveLibraryTabs(moveLibraryTab(order, key, idx + 1))}
                        >
                          <svg class="lib-ic" viewBox="0 0 20 20" width="14" height="14" aria-hidden="true">
                            <path d="M10 5v10m-4-4 4 4 4-4" />
                          </svg>
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      </header>

      <div class="lib-body">
        {inFiles ? <FilesTab query={fileQuery} onQueryChange={setFileQuery} narrow={narrow} /> : activeTab === "notes" ? (
          <NotesPage embedded />
        ) : (
          <SharesTab searchQuery={shareQuery} onQueryChange={setShareQuery} />
        )}
        {!narrow && !collapsed && (
          <SplitHandle
            key={activeTab}
            pane={activeTab}
            side="left"
            label={inFiles ? t("调整文件列表宽度") : activeTab === "notes" ? t("调整笔记目录宽度") : t("调整分享列表宽度")}
            value={sideWidth}
            containerWidth={availableWidth}
            cssVar="--lib-side-w"
            targetRef={pageRef}
            onSnapCollapse={collapsible ? () => setLibraryNavCollapsed(true) : undefined}
          />
        )}
      </div>
    </main>
  );
}
