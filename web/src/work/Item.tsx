// 一件事（DESIGN.md §7 主区结构）：会话页为单行顶栏（角色面包屑 › 标题 · 项目 | 过程与改动 · 会话 · …）
// → 汇报卡 / 进行中卡 → 对话 → 请求坞 → 输入框，主区单一滚动；右侧面板三页（过程 / 改动 / 任务，Drawer.tsx）。
// 面板开合：地址 drawer= 说了算，没说按默认规则（≥ 1440 开过程页）；⌘J 开合（WorkPage）、⌘⇧1/2/3 切页（这里）。
import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { topLayer } from "../a11y.ts";
import { matchSegmentTurnEnd, segmentAlert } from "../conversation/split.ts";
import { conversationModel } from "../conversation/view-model.ts";
import { modKey } from "../desktop-bridge.ts";
import { afterFirstScreen } from "../first-screen.ts";
import { t } from "../i18n.ts";
import { DRAWERS } from "../route.ts";
import { route } from "../router.ts";
import { WorkspaceChromeContext } from "../role-workspace/chrome-context.ts";
import { archiveMatters, canArchiveItem, isArchivedNow, loadArchivedIndex, reloadRoleViews } from "../role-workspace/store.ts";
import { closeDrawer, openDrawer, panelTab, wide } from "../state/drawer.ts";
import { effectivePaneWidth } from "../state/panes.ts";
import { SplitHandle } from "../layout/SplitHandle.tsx";
import { isPhone } from "../viewport.ts";
import { detail } from "../state/selected.ts";
import { session } from "../state/session.ts";
import { toast } from "../state/toast.ts";
import { markSeen, refreshRecent, refreshWork } from "../state/work.ts";
import { formatTime } from "../time.ts";
import type { WorkItem, WorkItemDetail } from "../types.ts";
import { headlineOf, steps, STEP_MARK } from "./card-model.ts";
import { BackButton } from "./BackButton.tsx";
import { ChatView } from "./ChatView.tsx";
import { Composer, focusComposer } from "./Composer.tsx";
import { ReplyScope } from "./ReplyQuote.tsx";
import { ConclusionView } from "./ConclusionView.tsx";
import { Dock, dockBusy } from "./Dock.tsx";
import type { Drawer as DrawerComponent } from "./Drawer.tsx";
import { lazyPage } from "../lazy.tsx";
import { ItemMenu } from "./gaps.tsx";
import { composeTarget, roleColor, whoName } from "./list-model.ts";
import { ReportCard } from "./ReportCard.tsx";
import { RunningCard } from "./RunningCard.tsx";
import { AssistantHistory, AssistantThreadBar, Collaboration } from "./Collaboration.tsx";
import { chatScrollMemory } from "./scroll-memory.ts";
// 面板（四页 + diff 解析 + 过程视图）按需拆 chunk，不进首屏（W6 五块合并后 main.js 237KB 超预算时拆的）。
// 面板的 CSS 在 styles.ts（chunk 里 import 的 CSS 不会被加载）；选中一件事就预取，≥1440 默认开也不会白一下
const Drawer = lazyPage<Parameters<typeof DrawerComponent>[0]>(() => import("./Drawer.tsx").then((m) => m.Drawer), { quiet: true });
// 输入框上方的角色上下文条（当前上下文快捷切换 / 已归档说明）按需拆出去：只在这里出现，不占首屏预算
const MatterBar = lazyPage<{ item: WorkItem; task: WorkItemDetail | null }>(() => import("../role-workspace/MatterBar.tsx").then((m) => m.MatterBar), { quiet: true });

/** 进度一行（只在有结论时显示在汇报卡下）：✓ 判断 › ✓ 办理 */
function StepsLine({ item }: { item: WorkItem }) {
  const list = steps(item.nodes);
  if (list.length < 2) return null;
  return (
    <div class="nx-pl-line" aria-label={t("进度")}>
      {list.map((s, i) => (
        <span key={i}>
          {i > 0 && <span class="nx-pl-arrow" aria-hidden="true">›</span>}
          <span class="nx-step" data-glyph={s.glyph}>{STEP_MARK[s.glyph]} {t(s.label)}{s.glyph === "wait" ? t("，等你") : ""}{s.n ? ` ×${s.n}` : ""}</span>
        </span>
      ))}
    </div>
  );
}

export function Item({ item, drawerOverlay = false }: { item: WorkItem; drawerOverlay?: boolean }) {
  const r = route.value;
  const d = detail.value?.id === item.id ? detail.value : null;
  const task = d?.data?.item || null, thread = d?.data?.thread || null;
  const target = composeTarget(item);
  const sessionId = target.kind === "session" ? target.sessionId : "";
  const sv = sessionId && session.value?.id === sessionId ? session.value : null;
  const dev = sv?.dev || null;
  const isThread = item.kind === "thread";
  // 输入框上方的上下文条：角色会话显示「快捷切换」，任意已归档会话（含无角色历史任务）必须露出「已归档 · 恢复会话」提示条
  const roleId = item.who?.roleId || task?.roleId || "";
  const chrome = useContext(WorkspaceChromeContext);
  const archived = target.kind === "session" && !!sessionId && isArchivedNow(sessionId, item.lastAt);
  const matterBar = target.kind === "session" && (item.kind === "task" || item.kind === "thread") && (!!roleId || archived);
  const [archBusy, setArchBusy] = useState(false);
  useEffect(() => { if (target.kind === "session") afterFirstScreen(() => void loadArchivedIndex()); }, [target.kind, sessionId]);
  const model = useMemo(() => (dev && (!isThread || thread) ? conversationModel({
    messages: dev.messages || [], omitted: dev.omitted, turn: dev.turn, pendingCount: (dev.pending || []).length,
    thread: thread ? { fromOrd: thread.fromOrd, toOrd: thread.toOrd } : null,
  }) : null), [dev, thread, isThread]);

  const panel = target.kind === "session" ? (drawerOverlay && !r.drawer ? null : panelTab.value) : null;
  const drawerOpen = !!panel;
  const phone = isPhone();
  const isOverlay = chrome?.drawerDocked !== undefined ? !chrome.drawerDocked : (drawerOverlay || !wide.value);
  const stageW = chrome?.stageWidth || (typeof window !== "undefined" ? window.innerWidth : 1440);
  const drawerW = effectivePaneWidth("drawer", stageW, isOverlay);
  const livePending = model?.live && dev ? dev.pending || [] : [];
  const agent = item.who?.roleName || item.who?.project || "agent";
  const head = headlineOf(item);
  const own = item.who?.color && /^#[0-9a-f]{6}$/i.test(item.who.color) ? item.who.color : roleColor(item.who?.roleName, item.who?.project);
  const engine = dev ? [dev.backend || dev.providerId, dev.model].filter(Boolean).join(" · ") : "";
  const started = task?.startedAt || item.startedAt;
  const latestKey = model?.segs.length ? model.segs[model.segs.length - 1].start + model.base : null;
  // 头部「…」菜单里的「过程与改动」：只开面板过程页，不碰当前事项 / 草稿 / 业务请求。
  // 焦点只在这次打开还成立时送进面板：面板 chunk 没到就等一拍；换事项 / 面板被关 / 更上层弹层
  // （窄屏事项 sheet、对话框）拿着焦点或用户已经去了别处，就放弃，绝不事后抢回来。
  const wrapRef = useRef<HTMLDivElement>(null), openedFromMenu = useRef(false);
  const panelFocused = useRef(false);
  const focusTimer = useRef<ReturnType<typeof setTimeout> | null>(null), focusSeq = useRef(0);
  const stopPanelFocus = () => { if (focusTimer.current) clearTimeout(focusTimer.current); focusTimer.current = null; ++focusSeq.current; };
  const focusPanel = (id: string, tries = 12) => {
    const seq = ++focusSeq.current;
    const attempt = () => {
      focusTimer.current = null;
      if (seq !== focusSeq.current) return;
      const wrap = wrapRef.current, panel = wrap?.querySelector<HTMLElement>(".nx-drawer");
      if (!panel) {
        if (tries > 0 && wrap && route.value.item === id && route.value.drawer && route.value.drawer !== "off") focusTimer.current = setTimeout(() => focusPanel(id, tries - 1), 50);
        return;
      }
      const top = topLayer();
      if (top && top !== panel && !top.contains(panel)) return;          // 更上层弹层（事项 sheet / 对话框）拿着焦点
      const active = document.activeElement;
      if (active && active !== document.body && active.isConnected && !panel.contains(active) && !wrap?.contains(active)) return;   // 用户已经点了别处
      (panel.querySelector<HTMLElement>('.nx-ptab[aria-selected="true"]') || panel.querySelector<HTMLElement>(".nx-panel-close") || panel).focus?.();
    };
    focusTimer.current = setTimeout(attempt, 0);
  };
  const toggleProcessPanel = () => {
    if (drawerOpen) { closeDrawer(); return; }
    openedFromMenu.current = true;
    openDrawer("process");
    focusPanel(item.id);
  };
  // 记住焦点最后是不是在面板里：关闭时只把「被面板带走的焦点」还回「…」，
  // 用户后来自己聚焦的输入框 / 事项栏 / 菜单入口不动（document 级，焦点移出面板也算离开）。
  useEffect(() => {
    const onFocus = (e: FocusEvent) => { panelFocused.current = !!wrapRef.current?.querySelector(".nx-drawer")?.contains(e.target as Node); };
    document.addEventListener("focusin", onFocus, true);
    return () => document.removeEventListener("focusin", onFocus, true);
  }, []);
  // 关闭只处理「这次是从菜单打开的」：同步（layout）恢复稳定入口，别拖到用户已经去做别的事之后。
  // 更上层弹层还开着、或焦点已经在别处（sheet 里、用户后来点的地方）就不抢。
  useLayoutEffect(() => {
    if (drawerOpen || !openedFromMenu.current) return;
    openedFromMenu.current = false;
    stopPanelFocus();
    const wrap = wrapRef.current;
    if (!wrap || route.value.item !== item.id) return;
    const top = topLayer();
    if (top && !wrap.contains(top)) return;
    const active = document.activeElement;
    const lost = !active || active === document.body || !active.isConnected;
    if (!lost && !panelFocused.current) return;
    (wrap.querySelector<HTMLButtonElement>(".nx-head-tools [data-act='toggle-drawer']") || wrap.querySelector<HTMLButtonElement>(".nx-head-tools .nx-more-btn"))?.focus();
  }, [drawerOpen]);
  useEffect(() => () => stopPanelFocus(), []);

  // 面板 chunk 预取：选中一件事就拉，≥1440 默认开的面板不会先白一下
  useEffect(() => { Drawer.preload(); }, []);
  // 角色上下文条同理：挂载就预取，打开时不用等（chunk 到之前那一格先空着，高度由 .nx-rw-quick-slot 占住）
  useEffect(() => { if (matterBar) MatterBar.preload(); }, [matterBar]);
  // ⌘⇧1/2/3：面板三页（焦点在输入框里也认——带 ⌘ 的组合键不和打字冲突）
  useEffect(() => {
    if (target.kind !== "session") return;
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || !e.shiftKey || e.altKey) return;
      const m = /^Digit([1-3])$/.exec(e.code);
      if (!m) return;
      e.preventDefault(); openDrawer(DRAWERS[Number(m[1]) - 1]!);
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [target.kind]);

  // 头卡：在跑 / 等你 → 进行中卡；有结论 → 汇报卡；都不是（补出来的行、空会话）就不画卡，主区只有对话。
  // 主区一律从最新消息开始（W8-F2）；头卡在滚动区开头，Home / 上翻回到它
  const running = !!model && !!dev && (model.running || livePending.length > 0);
  const failed = item.failed || (task?.status === "exited" && task.exitCode != null && task.exitCode !== 0);
  const lastSeg = model?.segs.length ? model.segs[model.segs.length - 1] : null;
  const latestTurnEnd = model && lastSeg ? matchSegmentTurnEnd(model.msgs, model.segs, model.segs.length - 1, dev?.turnEnds) : null;
  const headerAlert = model && lastSeg ? segmentAlert({ seg: lastSeg, msgs: model.msgs, turnEnd: latestTurnEnd, taskFailed: failed }) : null;
  const hasReport = !!(d?.data?.report || task?.final || item.conclusion || thread || failed || item.prTracking?.length ||
    (item.column === "done" && !item.unjudged && model?.msgs.some((msg) => msg.role === "assistant" && msg.text?.trim())));
  const headCard = !model || !dev ? null
    : running ? <RunningCard item={item} task={task} model={model} dev={dev} pending={livePending} />
    : hasReport ? <><ReportCard item={item} data={d?.data || null} model={model} sessionId={sessionId} /><StepsLine item={item} /></> : null;
  const canMarkHeadSeen = !running && !failed && item.acts.includes("seen") && !item.seen;
  const archivable = target.kind === "session" && !!sessionId && !archived && !running && canArchiveItem(item);
  const toggleArchive = async (restore: boolean) => {
    if (!sessionId || archBusy) return;
    setArchBusy(true);
    const r = await archiveMatters([sessionId], restore);
    setArchBusy(false);
    if (!r.ok) { toast(t(r.msg || (restore ? "没恢复成" : "没归档成")), "bad"); return; }
    reloadRoleViews();
    void Promise.all([refreshWork(), refreshRecent(true)]);
    if (restore) {
      toast(t("已恢复到工作中"));
    } else {
      toast(t("已归档「{0}」", (head.title || item.id).slice(0, 16)), "info", {
        label: t("撤销"),
        run: () => void archiveMatters([sessionId], true).then(() => { reloadRoleViews(); void Promise.all([refreshWork(), refreshRecent(true)]); }),
      });
    }
  };

  const metaHint = [item.who?.project, engine, task?.branch, started ? t("{0} 起", formatTime(started, "short")) : ""].filter(Boolean).join(" · ");
  const titleHint = head.sub ? `${head.title}\n${t("原话：")}${head.sub}` : item.title;

  return (
    <div ref={wrapRef} class="nx-item-wrap" style={drawerOpen ? `--nx-drawer-w:${drawerW}px` : undefined} data-drawer-overlay={isOverlay ? "true" : undefined} data-drawer-mode={isOverlay ? "overlay" : "column"} data-drawer={drawerOpen ? "true" : undefined} data-panel={drawerOpen ? "true" : undefined}>
      <section class="nx-item" aria-labelledby="nx-item-title">
        {target.kind === "session" ? (
          <header class="nx-head nx-head-bar">
            <div class="nx-head-bar-left">
              {chrome?.sidebarButton}
              <BackButton />
              {chrome?.roleCrumb && (
                <>
                  <button
                    type="button"
                    class="nx-link nx-rw-crumb-home"
                    data-act="crumb-role"
                    title={t("打开角色主页、记忆与全部会话")}
                    onClick={chrome.roleCrumb.onOpen}
                  >
                    {chrome.roleCrumb.label}
                  </button>
                  {chrome.roleCrumb.historical && <span class="nx-head-hist">{t("历史角色")}</span>}
                  <span class="nx-head-sep" aria-hidden="true">›</span>
                </>
              )}
              <h1 id="nx-item-title" class="nx-head-title" title={titleHint}>
                {head.title || t("（没有标题）")}
              </h1>
              {item.family && item.family.count > 1 && (
                <span class="nx-chip nx-head-fam" title={t("同一原话、同一项目、24 小时内重复派发折成一条")}>
                  ×{item.family.count}
                </span>
              )}
              {item.who?.project && (
                <span class="nx-head-proj" title={metaHint}>
                  <i class="nx-sw" style={`--c:${own}`} aria-hidden="true" />
                  <span>{item.who.project}</span>
                </span>
              )}
            </div>
            <div class="nx-head-tools">
              {canMarkHeadSeen && (
                <button
                  type="button"
                  class="nx-btn sm nx-head-done"
                  data-act="head-seen"
                  title={t("标为已读")}
                  onClick={() => void markSeen([item.id])}
                >
                  <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.2 8.4 6.5 11.7 12.8 4.8" /></svg>
                  <span>{t("标为已读")}</span>
                </button>
              )}
              {archived ? (
                <button
                  type="button"
                  class="nx-btn sm primary nx-head-archive"
                  data-act="head-restore"
                  disabled={archBusy}
                  onClick={() => void toggleArchive(true)}
                >
                  <span>{t("恢复到工作中")}</span>
                </button>
              ) : (
                <button
                  type="button"
                  class="nx-btn sm ghost nx-head-archive"
                  data-act="head-archive"
                  disabled={archBusy || !archivable}
                  title={archivable ? t("归档此会话，移出工作中（仍可搜回）") : t("进行中或有待处理请求时不可归档")}
                  onClick={() => void toggleArchive(false)}
                >
                  <svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2.2" y="2.8" width="11.6" height="2.6" rx="0.8" /><path d="M3.2 5.4v7.2a1 1 0 0 0 1 1h7.6a1 1 0 0 0 1-1V5.4M6.3 8.6h3.4" /></svg>
                  <span>{t("归档")}</span>
                </button>
              )}
              <button
                type="button"
                class="nx-btn sm ghost nx-head-inspect"
                data-act="toggle-drawer"
                data-on={drawerOpen ? "true" : undefined}
                aria-expanded={drawerOpen}
                title={t("过程、改动与任务详情（{0}）", modKey("J"))}
                onClick={toggleProcessPanel}
              >
                <svg class="nx-ic" viewBox="0 0 20 20" aria-hidden="true">
                  <rect x="3" y="4" width="14" height="12" rx="2" />
                  <path d="M12.5 4v12" />
                </svg>
                <span class="nx-head-inspect-lbl">{t("过程与改动")}</span>
                {headerAlert && (
                  <span class="nx-head-st" data-tone={headerAlert.tone} role="status" title={t(headerAlert.label)}>{t(headerAlert.label)}</span>
                )}
              </button>
              {chrome?.mattersControl}
              <ItemMenu item={item} sessionId={sessionId} roleId={roleId} />
            </div>
          </header>
        ) : (
          <header class="nx-head">
            <BackButton />
            <div class="nx-head-main">
              <h1 id="nx-item-title" class="nx-head-title" title={item.title}>
                {head.title || t("（没有标题）")}
                {item.family && item.family.count > 1 && <span class="nx-chip nx-head-fam" title={t("同一原话、同一项目、24 小时内重复派发折成一条")}>×{item.family.count} · {t("同一件事派了 {0} 次", item.family.count)}</span>}
              </h1>
              {head.sub && <div class="nx-head-sub" title={head.sub}>{t("原话：")}{head.sub}</div>}
              <div class="nx-head-chips">
                {item.who?.project && <span class="nx-chip"><i class="nx-sw" style={`--c:${own}`} aria-hidden="true" />{item.who.project}</span>}
                {whoName(item) && whoName(item) !== item.who?.project && <span class="nx-chip">{whoName(item)}</span>}
                {started && <span class="nx-head-time mono">{t("{0} 起", formatTime(started, "short"))}</span>}
              </div>
            </div>
            <div class="nx-head-tools">
              {canMarkHeadSeen && (
                <button
                  type="button"
                  class="nx-btn sm nx-head-done"
                  data-act="head-seen"
                  title={t("标为已读")}
                  onClick={() => void markSeen([item.id])}
                >
                  <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.2 8.4 6.5 11.7 12.8 4.8" /></svg>
                  <span>{t("标为已读")}</span>
                </button>
              )}
            </div>
          </header>
        )}
        {target.kind === "session" && <AssistantThreadBar origin={d?.data?.assistantThread} selected={item.id} collaboration={d?.data?.collaboration} />}
        {target.kind === "session" && <Collaboration view={d?.data?.collaboration} selected={item.id} />}
        <ReplyScope scope={JSON.stringify([item.id, sessionId])} focus={focusComposer}
          enabled={!!sessionId && !!model?.live && dev?.operability !== "read-only" && (dev?.control ?? "ownward") === "ownward" && !dockBusy(sessionId)}>
        {target.kind !== "session"
          ? <div class="nx-main nx-scroll"><div class="nx-main-col"><ConclusionView item={item} data={d?.data || null} loading={!!d?.loading} error={d?.error || ""} /></div></div>
          : !model || !dev ? <div class="nx-main nx-scroll"><div class="nx-main-col"><div class="nx-state" data-state={sv?.error || d?.error ? "error" : "loading"}>{sv?.error || d?.error || t("正在载入会话…")}</div></div></div>
          : <ChatView model={model} dev={dev} agent={agent} item={item} task={task} sessionId={sessionId} activeTurn={panel === "process" ? r.turn ?? latestKey : null} error={sv?.error || ""} head={<>{headCard}
              {target.kind === "session" && !thread && <AssistantHistory origin={d?.data?.assistantThread} agent={agent} />}
            </>} memory={chatScrollMemory} />}
        {target.kind === "session" && <Dock sessionId={sessionId} />}
        {/* key：换一件事就是一个新输入框，跨会话复用同一个 DOM 会把 A 发送失败退回的草稿塞进 B（评审 H1） */}
        <Composer key={item.id} item={item} target={target} dev={dev}
          above={matterBar ? <div class="nx-rw-quick-slot"><MatterBar item={item} task={task} /></div> : undefined} />
        </ReplyScope>
      </section>
      {drawerOpen && isOverlay && <button type="button" class="nx-rw-drawer-backdrop" aria-label={t("关闭面板")} onClick={closeDrawer} />}
      {drawerOpen && !phone && (
        <SplitHandle
          pane="drawer"
          side="right"
          label={t("调整过程与改动面板宽度")}
          value={drawerW}
          cssVar="--nx-drawer-w"
          targetRef={wrapRef}
          containerWidth={() => wrapRef.current?.getBoundingClientRect().width || stageW}
          overlay={isOverlay}
        />
      )}
      {drawerOpen && <Drawer overlay={isOverlay} item={item} model={model} dev={dev} task={task} sessionId={sessionId} tab={panel!} />}
    </div>
  );
}
