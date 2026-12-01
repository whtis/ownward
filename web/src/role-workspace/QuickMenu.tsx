// 快捷切换的下拉（按需加载的独立 chunk）：固定第一行「角色聊天」，其下最多 5 个当前角色未归档的独立事项，
// 底部「查看全部事项」打开原来的右栏。顺序只认人主动打开过的（recents.ts）；候选 / 归档 truth 可以后台刷新，但顺序不跟着 lastAt 跳。
// 不在最近候选页里的已访问任务（第 51 个之后、刷新后）按任务 id 用现有详情接口补齐，真实角色归属不符的不显示。
import { useEffect, useRef } from "preact/hooks";
import { t } from "../i18n.ts";
import { navigate } from "../router.ts";
import { setMattersOpen, workItems } from "../state/work.ts";
import type { WorkItem } from "../types.ts";
import { headlineOf, rowStatus } from "../work/list-model.ts";
import { quickEntries, seedIdsFor, type QuickEntry } from "./recent-model.ts";
import { recentsOf, replaceRecents, seedRecents } from "./recents.ts";
import { ensureRecentCards, recentCardAttempted, recentCards, recentCardsRev } from "./recent-cards.ts";
import { archivedReady, isArchivedNow, roleRecents } from "./store.ts";
import type { QuickMenuProps } from "./QuickSwitch.tsx";

export function QuickMenu({ roleId, roleKey, mainTaskId, isMain, current, onClose }: QuickMenuProps) {
  const cand = roleRecents.state.value, candReady = cand.key === roleKey && cand.loaded;
  const mru = recentsOf(roleId);
  const candidates = candReady ? cand.items.filter((row) => row.roleId === roleId && !row.archived && !isArchivedNow(row.id, row.lastAt)) : [];
  const mainIds = new Set(candidates.filter((row) => row.kind === "role-main").map((row) => row.id));
  const known = new Set([...candidates.map((row) => row.id), mainTaskId, ...Object.keys(recentCards.value)]);
  // 还没确认的 MRU：补卡按批（每次最多 6 个、失败也记账），所以这里不再截断到 6
  const unresolved = mru.filter((id) => !known.has(id) && !mainIds.has(id) && !recentCardAttempted(id));
  const seen = new Set(candidates.map((row) => row.id));
  const extra = mru.filter((id) => !seen.has(id)).map((id) => recentCards.value[id]).filter((it): it is WorkItem => !!it && it.kind === "task" && it.who?.roleId === roleId && !isArchivedNow(it.id, it.lastAt));
  const entries: QuickEntry[] = quickEntries(candidates, workItems.value?.items || [], current, mainTaskId, mru, extra);
  const menu = useRef<HTMLDivElement>(null);

  // 候选与归档 truth 可能过期：打开时补一次（换角色 / 新建任务 / 别处归档都能反映出来）；顺序仍由 MRU 决定
  useEffect(() => { if ((!candReady && !(cand.key === roleKey && cand.loading)) || cand.error) void roleRecents.load(roleKey); }, [candReady, cand.key, cand.loading, cand.error, roleKey]);
  // 补卡：rev 变了就接着补下一批（每批最多 6 个，失败的记下来不再反复打）
  const missing = unresolved.join(",");
  useEffect(() => { if (archivedReady.value && missing) ensureRecentCards(roleId, unresolved); }, [roleId, missing, archivedReady.value, recentCardsRev.value]);
  // 第一次用：已访问的排前面，再用未归档候选（按 lastAt）补足到 5 个，只种一次；主会话不占名额
  const seed = entries.map((e) => e.item.id).join(",");
  const seedIds = seedIdsFor(mru, candidates, mainTaskId);
  useEffect(() => {
    if (!candReady || !seedIds.length) return;
    seedRecents(roleId, seedIds);
  }, [roleId, candReady, seedIds.join(",")]);
  // MRU 全部失效（归档了 / 都取不到）：把 fallback 固定下来，之后刷新不再按 lastAt 跳
  useEffect(() => {
    if (!candReady || !entries.length || unresolved.length) return;
    if (!entries.some((e) => mru.includes(e.item.id))) replaceRecents(roleId, entries.map((e) => e.item.id));
  }, [roleId, candReady, seed, missing]);
  useEffect(() => { menu.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus(); }, []);

  const close = () => onClose();
  const go = (id: string) => { close(); navigate({ item: id, turn: null, drawer: null }); };
  const openAll = () => { close(); setMattersOpen(true); };
  const onKey = (e: KeyboardEvent) => {
    const items = [...(menu.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') || [])];
    if (!items.length) return;
    const i = items.indexOf(document.activeElement as HTMLElement);
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const next = e.key === "ArrowDown" ? (i + 1) % items.length : (i - 1 + items.length) % items.length;
      items[next]?.focus();
    } else if (e.key === "Home") { e.preventDefault(); items[0]?.focus(); }
    else if (e.key === "End") { e.preventDefault(); items[items.length - 1]?.focus(); }
  };

  return (
    <div ref={menu} class="nx-rw-quick-menu" role="menu" aria-label={t("切换会话")} onKeyDown={onKey}>
      <button type="button" role="menuitem" class="nx-rw-quick-row" data-on={isMain ? "true" : undefined} aria-current={isMain ? "true" : undefined}
        onClick={() => go(mainTaskId || `role:${roleId}`)}>
        <span class="nx-rw-quick-title">{t("角色聊天")}</span>
        <span class="nx-rw-quick-sub">{t(mainTaskId ? "长期沟通" : "角色资料")}</span>
        {isMain && <span class="nx-rw-quick-now">{t("当前")}</span>}
      </button>
      {entries.map(({ item, current: isCurrent }) => {
        const st = rowStatus(item);
        return (
          <button type="button" role="menuitem" class="nx-rw-quick-row" key={item.id} data-on={isCurrent ? "true" : undefined}
            aria-current={isCurrent ? "true" : undefined} onClick={() => go(item.id)}>
            <span class="nx-rw-quick-title">{headlineOf(item)}</span>
            <span class="nx-rw-quick-sub" data-tone={st.tone}>{t(st.text)}</span>
            {isCurrent && <span class="nx-rw-quick-now">{t("当前")}</span>}
          </button>
        );
      })}
      {!candReady && !(cand.key === roleKey && cand.error) && <div class="nx-rw-quick-state" role="status">{t("正在载入会话列表…")}</div>}
      {cand.key === roleKey && cand.error && (
        <div class="nx-rw-quick-state" role="alert">{t("会话列表没拉到：{0}", cand.error)}
          <button type="button" class="nx-link" onClick={() => void roleRecents.load(roleKey)}>{t("重试")}</button></div>
      )}
      {candReady && !cand.error && cand.loaded && !entries.length && <div class="nx-rw-quick-state">{t("还没有会话")}</div>}
      <div class="nx-rw-quick-foot"><button type="button" class="nx-btn ghost" onClick={openAll}>{t("查看全部会话")} →</button></div>
    </div>
  );
}
