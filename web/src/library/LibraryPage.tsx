// /library?tab=notes|shares|files。笔记与分享共用全文搜索，私人文件仅按文件名搜索；三页签顺序支持拖拽与菜单自定义（首位为默认页）。
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { t } from "../i18n.ts";
import { nameMatches } from "../notes/model.ts";
import { NotesPage } from "../notes/NotesPage.tsx";
import {
  files as noteFiles,
  loadList as loadNoteList,
  loadPrefs as loadNotePrefs,
  openNote,
  query as noteQuery,
  saveLibraryTabs,
  search as noteSearch,
  setQuery as setNoteQuery,
} from "../notes/store.ts";
import { navigate, route } from "../router.ts";
import { FilesTab } from "./FilesTab.tsx";
import { filesLoaded, libraryFiles, loadFiles } from "./files-store.ts";
import { matchesShareQuery } from "./shares-model.ts";
import { loadShares, shareCounts, shares } from "./shares-store.ts";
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
  const [fileQuery, setFileQuery] = useState("");
  const inFiles = activeTab === "files";
  const [searchInput, setSearchInput] = useState(noteQuery.value);
  const [orderOpen, setOrderOpen] = useState(false);
  const [draggingTab, setDraggingTab] = useState<LibraryTabKey | null>(null);

  const topbarLeftRef = useRef<HTMLDivElement>(null);
  const tabsRef = useRef<HTMLDivElement>(null);
  const orderBtnRef = useRef<HTMLButtonElement>(null);
  const suppressClickRef = useRef(false);
  const cleanupDragRef = useRef<(() => void) | null>(null);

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

  const updateSearch = (val: string, composing = false) => {
    if (inFiles) return setFileQuery(val);
    setSearchInput(val);
    if (!composing) setNoteQuery(val);
  };

  const clearSearch = () => {
    if (inFiles) return setFileQuery("");
    setSearchInput("");
    setNoteQuery("");
  };

  const trimmed = searchInput.trim();

  // 计算另一 Tab 的命中数，供顶部轻量提示一键切换
  const noteHitCount = useMemo(() => {
    if (!trimmed) return 0;
    const named = nameMatches(noteFiles.value, trimmed);
    const seen = new Set(named.map((f) => f.path));
    const s = noteSearch.value;
    const extra = s && s.q === trimmed && s.ok
      ? s.hits.filter((h) => !seen.has(h.path)).length
      : 0;
    return named.length + extra;
  }, [trimmed, noteFiles.value, noteSearch.value]);

  const shareHitCount = useMemo(() => {
    if (!trimmed) return 0;
    return shares.value.filter((item) => matchesShareQuery(item, trimmed)).length;
  }, [trimmed, shares.value]);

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
  const otherTab: "notes" | "shares" = activeTab === "notes" ? "shares" : "notes";
  const otherHits = activeTab === "notes" ? shareHitCount : noteHitCount;
  const notesCount = noteFiles.value.length;
  const sharesCount = shareCounts.value.total;

  return (
    <main class="nx-main lib-page" aria-label={t("资料库")}>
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

        <div class="lib-topbar-r">
          {!inFiles && trimmed && otherHits > 0 && (
            <button
              type="button"
              class="lib-cross-hit"
              data-cross-tab={otherTab}
              onClick={() => switchTab(otherTab)}
            >
              {otherTab === "shares" ? t("分享命中 {0}", otherHits) : t("笔记命中 {0}", otherHits)} →
            </button>
          )}
          <label class="lib-search-box">
            <svg class="lib-ic lib-search-ic" viewBox="0 0 20 20" width="14" height="14" aria-hidden="true">
              <circle cx="8.8" cy="8.8" r="5.2" />
              <path d="m13 13 3.8 3.8" />
            </svg>
            <input
              type="search"
              class="lib-search-in"
              value={inFiles ? fileQuery : searchInput}
              placeholder={inFiles ? t("搜索文件名…") : t("搜索笔记与分享…")}
              aria-label={inFiles ? t("搜索文件名") : t("搜索笔记与分享")}
              spellcheck={false}
              autocomplete="off"
              enterkeyhint="search"
              onInput={(e) => updateSearch((e.target as HTMLInputElement).value, (e as InputEvent).isComposing)}
              onCompositionEnd={(e) => updateSearch((e.target as HTMLInputElement).value, false)}
              onKeyDown={(e) => {
                if (e.isComposing) return;
                if (e.key === "Escape" && (inFiles ? fileQuery : searchInput)) {
                  e.preventDefault();
                  clearSearch();
                } else if (e.key === "Enter" && activeTab === "notes") {
                  e.preventDefault();
                  const first = nameMatches(noteFiles.value, noteQuery.value)[0] || noteSearch.value?.hits[0];
                  if (first) void openNote(first.path, { reveal: noteQuery.value.split(/\s+/)[0] || "" });
                }
              }}
            />
            {(inFiles ? fileQuery : searchInput) && (
              <button type="button" class="lib-search-clear" aria-label={t("清空搜索")} onClick={clearSearch}>×</button>
            )}
          </label>
        </div>
      </header>

      <div class="lib-body">
        {inFiles ? <FilesTab query={fileQuery.trim()} clear={clearSearch} /> : activeTab === "notes" ? (
          <NotesPage embedded />
        ) : (
          <SharesTab searchQuery={trimmed} onClearSearch={clearSearch} />
        )}
      </div>
    </main>
  );
}
