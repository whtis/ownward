// 资料库（原「笔记库」升级）：顶部统一「笔记 ｜ 分享」双 Tab 与跨 Tab 统一搜索框。
// 路由：/library?tab=notes（默认）、/library?tab=shares、/library?tab=shares&id=<id>（/notes 永久兼容重定向）。
import { useEffect, useMemo, useState } from "preact/hooks";
import { t } from "../i18n.ts";
import { nameMatches } from "../notes/model.ts";
import { NotesPage } from "../notes/NotesPage.tsx";
import { files as noteFiles, loadList as loadNoteList, loadPrefs as loadNotePrefs, openNote, query as noteQuery, search as noteSearch, setQuery as setNoteQuery } from "../notes/store.ts";
import { navigate, route } from "../router.ts";
import { matchesShareQuery } from "./shares-model.ts";
import { loadShares, shares, shareCounts } from "./shares-store.ts";
import { SharesTab } from "./SharesTab.tsx";

export function LibraryPage() {
  const r = route.value;
  const activeTab: "notes" | "shares" = r.libraryTab === "shares" ? "shares" : "notes";
  const [searchInput, setSearchInput] = useState(noteQuery.value);

  useEffect(() => {
    void Promise.all([loadNoteList(), loadNotePrefs(), loadShares()]);
  }, []);

  const updateSearch = (val: string, composing = false) => {
    setSearchInput(val);
    if (!composing) setNoteQuery(val);
  };

  const clearSearch = () => {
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

  const switchTab = (next: "notes" | "shares") => {
    if (next === activeTab) return;
    if (next === "shares") {
      navigate({ tab: "notes", libraryTab: "shares", shareId: null });
    } else {
      navigate({ tab: "notes", libraryTab: null, shareId: null });
    }
  };

  const otherTab: "notes" | "shares" = activeTab === "notes" ? "shares" : "notes";
  const otherHits = activeTab === "notes" ? shareHitCount : noteHitCount;
  const notesCount = noteFiles.value.length;
  const sharesCount = shareCounts.value.total;

  return (
    <main class="nx-main lib-page" aria-label={t("资料库")}>
      <header class="lib-topbar">
        <div class="lib-topbar-l">
          <div class="nx-segctl lib-tabs" role="tablist" aria-label={t("资料库视图")}>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "notes"}
              data-on={activeTab === "notes" ? "true" : undefined}
              data-lib-tab="notes"
              onClick={() => switchTab("notes")}
            >
              <span>{t("笔记")}</span>
              <span class="lib-tab-cnt mono">{notesCount}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "shares"}
              data-on={activeTab === "shares" ? "true" : undefined}
              data-lib-tab="shares"
              onClick={() => switchTab("shares")}
            >
              <span>{t("分享")}</span>
              <span class="lib-tab-cnt mono">{sharesCount}</span>
            </button>
          </div>
        </div>

        <div class="lib-topbar-r">
          {trimmed && otherHits > 0 && (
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
              value={searchInput}
              placeholder={t("搜索笔记与分享…")}
              aria-label={t("搜索笔记与分享")}
              spellcheck={false}
              autocomplete="off"
              enterkeyhint="search"
              onInput={(e) => updateSearch((e.target as HTMLInputElement).value, (e as InputEvent).isComposing)}
              onCompositionEnd={(e) => updateSearch((e.target as HTMLInputElement).value, false)}
              onKeyDown={(e) => {
                if (e.isComposing) return;
                if (e.key === "Escape" && searchInput) {
                  e.preventDefault();
                  clearSearch();
                } else if (e.key === "Enter" && activeTab === "notes") {
                  e.preventDefault();
                  const first = nameMatches(noteFiles.value, noteQuery.value)[0] || noteSearch.value?.hits[0];
                  if (first) void openNote(first.path, { reveal: noteQuery.value.split(/\s+/)[0] || "" });
                }
              }}
            />
            {searchInput && (
              <button type="button" class="lib-search-clear" aria-label={t("清空搜索")} onClick={clearSearch}>×</button>
            )}
          </label>
        </div>
      </header>

      <div class="lib-body">
        {activeTab === "notes" ? (
          <NotesPage embedded />
        ) : (
          <SharesTab searchQuery={trimmed} onClearSearch={clearSearch} />
        )}
      </div>
    </main>
  );
}
