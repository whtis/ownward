// 工作页加载详情与会话；Workspace 管左侧分类导航和右侧角色事项。
import { useEffect, useRef, useState } from "preact/hooks";
import { effect } from "@preact/signals";
import { t } from "../i18n.ts";
import { navigate, route } from "../router.ts";
import { panelOpen, toggleDrawer } from "../state/drawer.ts";
import { detail, selectedItem, startSelected } from "../state/selected.ts";
import { refreshPending } from "../state/decisions.ts";
import { refreshSession, session, watchSession } from "../state/session.ts";
import { firstScreenDone } from "../first-screen.ts";
import { closePeek, listOpen, refreshWork, workItems } from "../state/work.ts";
import { autoMarkItemSeen, shouldAutoMarkSeenOnEntry, syncManualUnreadGuardOnRoute } from "./unread-actions.ts";
import { SpecialPane, paneKind } from "../new/pane.tsx";
import { lazyPage } from "../lazy.tsx";
import type { Item as ItemView } from "./Item.tsx";
import { composeTarget } from "./list-model.ts";
import { Capsule } from "./Peek.tsx";
import { startUsage } from "./meters.tsx";
import { Workspace } from "../role-workspace/Workspace.tsx";
import { syncSessionFromWork } from "./session-optimistic.ts";

// 先画工作列表。只有打开一件事时才载入对话、输入框和报告卡。
const Item = lazyPage<Parameters<typeof ItemView>[0]>(() => import("./Item.tsx").then((m) => m.Item));

const LIST_W_KEY = "ownward-next-work-list-w";
export const LIST_W = { min: 240, max: 400, def: 288 };
const clampW = (w: number) => Math.max(LIST_W.min, Math.min(LIST_W.max, Math.round(w)));
function readListWidth(): number { try { const v = Number(localStorage.getItem(LIST_W_KEY)); return v ? clampW(v) : LIST_W.def; } catch { return LIST_W.def; } }
function saveListWidth(w: number) { try { localStorage.setItem(LIST_W_KEY, String(w)); } catch { /* 存不住 */ } }

/** 地址里的那件事没在看板上、详情也没回来：载入中就说载入中，服务端说没有就把原因摆出来，给一条回收件箱的路 */
function Missing({ id }: { id: string }) {
  const d = detail.value?.id === id ? detail.value : null;
  const gone = !!d && !d.loading && !d.data;
  return (
    <section class="nx-item nx-empty">
      <div class="nx-empty-inner">
        <div class="nx-state" data-state={gone ? "error" : "loading"}>{gone ? t("找不到这件事：{0}", d!.error || id) : t("正在载入…")}</div>
        {gone && <button type="button" class="nx-btn sm" onClick={() => navigate({ item: null })}>{t("回收件箱")}</button>}
      </div>
    </section>
  );
}

export function WorkPage({ desktopSidebar = false }: { desktopSidebar?: boolean }) {
  const it = selectedItem.value, r = route.value;
  const target = composeTarget(it);
  // 看板还没回来时，地址里的一件事先按「任务 id = 会话 id」猜一个会话号（线程卡 <任务>#<n> 取任务）：会话 DTO 与看板 / 详情并行拉，
  // 不用等看板回来再排队（4519 实测会话是最后一个发的）。猜错了也只是多一次请求——卡回来后 watchSession 换成真的
  const guess = !it && r.tab === "work" && r.item && !paneKind(r.item) ? r.item.split("#")[0]! : "";
  const sid = target.kind === "session" ? target.sessionId : guess;
  const data = workItems.value;
  const [listW, setListW] = useState(readListWidth);
  const wRef = useRef(listW), wrap = useRef<HTMLDivElement>(null);
  wRef.current = listW;

  useEffect(() => { startSelected(); startUsage(); if (!workItems.value) void refreshWork(); }, []);
  // 通知点击或桌面端唤醒落在工作页（含同路由重聚焦）：立刻刷新看板、待审与当前会话，确保最新回复/审批坞立即可见
  useEffect(() => {
    const onRefocus = () => {
      if (route.value.tab !== "work") return;
      void refreshWork();
      void refreshPending();
      refreshSession();
    };
    addEventListener("nx-route-refocus", onRefocus);
    return () => removeEventListener("nx-route-refocus", onRefocus);
  }, []);
  // 选中会话才轮询；离开「工作」页（组件卸载）就停
  useEffect(() => { watchSession(sid); }, [sid]);
  useEffect(() => effect(() => { const w = workItems.value; if (w) syncSessionFromWork(w); }), []);
  useEffect(() => () => watchSession(""), []);
  // 首屏主数据到了（看板 + 选中的会话），次要请求（额度 / 扩展入口 / 置顶）才放行（first-screen.ts）
  const sess = session.value, boardIn = !!data;   // 在渲染里读：signal 变了这一页才重画、下面的 effect 才再判一次
  useEffect(() => { if (boardIn && (!sid || sess?.dev || sess?.error)) firstScreenDone(); });
  // 换了一件事：peek 属于上一行，收起；并同步手动未读保护守卫（离开原事项即解除守卫，刷新当前项则保持守卫）
  const activeMatterId = r.tab === "work" && r.item && (!paneKind(r.item) || r.item.startsWith("as:") || r.item.startsWith("room:")) ? r.item : null;
  const settledVisitRef = useRef<string>("");
  useEffect(() => {
    closePeek();
    syncManualUnreadGuardOnRoute(activeMatterId);
    if (settledVisitRef.current !== (activeMatterId || "")) settledVisitRef.current = "";
  }, [activeMatterId]);
  useEffect(() => () => { syncManualUnreadGuardOnRoute(null); }, []);
  // 真正进入并打开某事项时，自动消除普通未读（点开即消）；严禁消除待处理（needs-you / 失败 / PR）或刚手动标为未读的当前项
  const entryItem = activeMatterId
    ? (workItems.value?.items.find((x) => x.id === activeMatterId || x.links?.sessionId === activeMatterId) ?? null)
    : null;
  useEffect(() => {
    if (!activeMatterId || !entryItem) return;
    if (settledVisitRef.current === activeMatterId) return;
    settledVisitRef.current = activeMatterId;
    const hidden = typeof document !== "undefined" && document.visibilityState === "hidden";
    if (shouldAutoMarkSeenOnEntry(entryItem, { activeItemId: entryItem.id, hidden })) {
      autoMarkItemSeen(entryItem.id);
    }
  }, [activeMatterId, entryItem?.id, Boolean(entryItem)]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && (e.key === "j" || e.key === "J")) { if (target.kind === "session") { e.preventDefault(); toggleDrawer(); } return; }
      // Esc（收 peek / 关抽屉 / 手机回列表）与 ⌘1 / ⌘G 统一在 shortcuts.ts：弹层开着、焦点在输入框里都不动
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [target.kind]);

  // 工作列表宽度：拖右缘（240–400），键盘 ← → 每次 16px；记在 localStorage
  const setW = (w: number) => { const v = clampW(w); setListW(v); saveListWidth(v); };
  const startDrag = (e: PointerEvent) => {
    const el = e.currentTarget as HTMLElement, left = wrap.current?.getBoundingClientRect().left || 0;
    el.setPointerCapture?.(e.pointerId);
    const move = (ev: PointerEvent) => setListW(clampW(ev.clientX - left));
    const up = () => { el.removeEventListener("pointermove", move); el.removeEventListener("pointerup", up); el.removeEventListener("pointercancel", up); saveListWidth(wRef.current); };
    el.addEventListener("pointermove", move); el.addEventListener("pointerup", up); el.addEventListener("pointercancel", up);
    e.preventDefault();
  };
  // 沿用地址里的面板状态；工作区默认关闭过程浮层。
  const panel = panelOpen.value && target.kind === "session";   // 面板开合由 state/drawer.ts 决定

  return (
    <div ref={wrap} class="nx-work nx-role-workspace" style={`--nx-list-w:${listW}px`} data-has-item={r.item ? "true" : undefined} data-drawer={panel ? "true" : undefined} data-list-open={listOpen.value ? "true" : undefined}>
      <Workspace desktopSidebar={desktopSidebar} item={it} width={listW} onResize={startDrag} onResizeKey={(e) => { if (e.key === "ArrowLeft") { e.preventDefault(); setW(listW - 16); } else if (e.key === "ArrowRight") { e.preventDefault(); setW(listW + 16); } }}>
        {r.item ? (paneKind(r.item) ? <SpecialPane item={r.item} /> : it ? <Item key={it.id} item={it} drawerOverlay /> : <Missing id={r.item} />) : null}
      </Workspace>
      {listOpen.value && <div class="nx-list-backdrop" onClick={() => { listOpen.value = false; }} />}
      {!r.item && <Capsule />}
    </div>
  );
}
