// 一件事（DESIGN.md §7 主区结构）：标题（16/600，模型一句话 headline）+ 原话副标题（12.5，一行省略）+ 芯片行（项目色块 · 角色 · 引擎·模型 · 分支 mono · 起始时间）
// → 汇报卡 / 进行中卡 → 流水线一行 → 对话 → 请求坞 → 输入框，主区单一滚动；右侧面板四页（Drawer.tsx）。
// 旧的 view=conclusion|chat|process 三页签取消：主区永远是「卡 + 对话」，过程在面板（地址 view=process 已在 route.ts 映射成 drawer=process）。
// 面板开合：地址 drawer= 说了算，没说按默认规则（≥ 1440 开过程页）；⌘J 开合（WorkPage）、⌘⇧1/2/3/4 切页（这里）。
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { topLayer } from "../a11y.ts";
import { conversationModel, latestErrors } from "../conversation/view-model.ts";
import { t } from "../i18n.ts";
import { DRAWERS } from "../route.ts";
import { navigate, route } from "../router.ts";
import { roleById } from "../roles/store.ts";
import { nextRoleTab } from "../role-workspace/store.ts";
import { closeDrawer, openDrawer, panelTab } from "../state/drawer.ts";
import { detail } from "../state/selected.ts";
import { session } from "../state/session.ts";
import { markSeen } from "../state/work.ts";
import { formatTime } from "../time.ts";
import type { WorkItem, WorkItemDetail } from "../types.ts";
import { headlineOf, steps, STEP_MARK } from "./card-model.ts";
import { BackButton } from "./BackButton.tsx";
import { ChatView } from "./ChatView.tsx";
import { Composer } from "./Composer.tsx";
import { ConclusionView } from "./ConclusionView.tsx";
import { Dock } from "./Dock.tsx";
import type { Drawer as DrawerComponent } from "./Drawer.tsx";
import { lazyPage } from "../lazy.tsx";
import { ItemMenu } from "./gaps.tsx";
import { composeTarget, roleColor, whoName } from "./list-model.ts";
import { ReportCard } from "./ReportCard.tsx";
import { RunningCard } from "./RunningCard.tsx";
import { Collaboration } from "./Collaboration.tsx";
import { chatScrollMemory } from "./scroll-memory.ts";
// 面板（四页 + diff 解析 + 过程视图）按需拆 chunk，不进首屏（W6 五块合并后 main.js 237KB 超预算时拆的）。
// 面板的 CSS 在 styles.ts（chunk 里 import 的 CSS 不会被加载）；选中一件事就预取，≥1440 默认开也不会白一下
const Drawer = lazyPage<Parameters<typeof DrawerComponent>[0]>(() => import("./Drawer.tsx").then((m) => m.Drawer), { quiet: true });
// 输入框上方的角色上下文条（当前上下文快捷切换 / 已归档说明）按需拆出去：只在这里出现，不占首屏预算
const MatterBar = lazyPage<{ item: WorkItem; task: WorkItemDetail | null }>(() => import("../role-workspace/MatterBar.tsx").then((m) => m.MatterBar), { quiet: true });

/** 流水线一行（只在有结论时显示在汇报卡下）：✓ 分流 › ✓ 实现 › … › ◆ 可发布，等你 */
function PipelineLine({ item }: { item: WorkItem }) {
  const list = steps(item.pipeline?.nodes?.length ? item.pipeline.nodes : item.nodes);
  if (list.length < 2) return null;
  return (
    <div class="nx-pl-line" aria-label={t("流水线")}>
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
  // 输入框上方的角色上下文条只在「真角色的一件事」里出现（主助手 / 旁观 / 无角色卡不塞无效入口）
  const roleId = item.who?.roleId || task?.roleId || "";
  const ownerRole = roleById(roleId);
  const [roleCardOpen, setRoleCardOpen] = useState(false);
  useEffect(() => { setRoleCardOpen(false); }, [item.id]);
  const longConversation = task?.kind === "role-main" || !!ownerRole?.mainTaskId && ownerRole.mainTaskId === item.id;
  const matterBar = target.kind === "session" && item.kind === "task" && !!roleId;
  const model = useMemo(() => (dev && (!isThread || thread) ? conversationModel({
    messages: dev.messages || [], omitted: dev.omitted, turn: dev.turn, pendingCount: (dev.pending || []).length,
    thread: thread ? { fromOrd: thread.fromOrd, toOrd: thread.toOrd } : null,
  }) : null), [dev, thread, isThread]);

  const panel = target.kind === "session" ? (drawerOverlay && !r.drawer ? null : panelTab.value) : null;
  const drawerOpen = !!panel;
  const livePending = model?.live && dev ? dev.pending || [] : [];
  const errs = model ? latestErrors(model) : 0;
  const pl = task?.pipeline || null;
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
  const openProcessPanel = () => { openedFromMenu.current = true; openDrawer("process"); focusPanel(item.id); };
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
    wrap.querySelector<HTMLButtonElement>(".nx-head-tools .nx-more-btn")?.focus();
  }, [drawerOpen]);
  useEffect(() => () => stopPanelFocus(), []);

  // 面板 chunk 预取：选中一件事就拉，≥1440 默认开的面板不会先白一下
  useEffect(() => { Drawer.preload(); }, []);
  // 角色上下文条同理：挂载就预取，打开时不用等（chunk 到之前那一格先空着，高度由 .nx-rw-quick-slot 占住）
  useEffect(() => { if (matterBar) MatterBar.preload(); }, [matterBar]);
  // ⌘⇧1/2/3/4：面板四页（焦点在输入框里也认——带 ⌘ 的组合键不和打字冲突）
  useEffect(() => {
    if (target.kind !== "session") return;
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || !e.shiftKey || e.altKey) return;
      const m = /^Digit([1-4])$/.exec(e.code);
      if (!m) return;
      e.preventDefault(); openDrawer(DRAWERS[Number(m[1]) - 1]!);
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [target.kind]);

  // 头卡：在跑 / 等你 → 进行中卡；有结论 → 汇报卡；都不是（补出来的行、空会话）就不画卡，主区只有对话。
  // 主区一律从最新消息开始（W8-F2）；头卡在滚动区开头，Home / 上翻回到它
  const pipelineStatus = pl?.status ?? item.pipeline?.status;
  const running = !!model && !!dev && (model.running || livePending.length > 0 ||
    (model.live && (pipelineStatus === "running" || pipelineStatus === "waiting" || pipelineStatus === "stopped")));
  const failed = item.failed || (task?.status === "exited" && task.exitCode != null && task.exitCode !== 0);
  const hasReport = !!(pl || d?.data?.report || task?.final || item.conclusion || thread || failed ||
    (item.column === "done" && !item.unjudged && model?.msgs.some((msg) => msg.role === "assistant" && msg.text?.trim())));
  const headCard = !model || !dev ? null
    : running ? <RunningCard item={item} task={task} model={model} dev={dev} pending={livePending} />
    : hasReport ? <><ReportCard item={item} data={d?.data || null} model={model} sessionId={sessionId} /><PipelineLine item={item} /></> : null;
  const canMarkHeadSeen = !running && !failed && item.acts.includes("seen") && !item.seen;

  return (
    <div ref={wrapRef} class="nx-item-wrap" data-drawer-overlay={drawerOverlay ? "true" : undefined} data-drawer={drawerOpen ? "true" : undefined} data-panel={drawerOpen ? "true" : undefined}>
      <section class="nx-item" aria-labelledby="nx-item-title">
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
              {whoName(item) && whoName(item) !== item.who?.project && (roleId
                ? <button type="button" class="nx-chip nx-role-chip" title={t("查看角色摘要与记忆")} aria-expanded={roleCardOpen} onClick={() => setRoleCardOpen((v) => !v)}>{whoName(item)}</button>
                : <span class="nx-chip">{whoName(item)}</span>)}
              {engine && <span class="nx-chip">{engine}</span>}
              {task?.branch && <span class="nx-chip mono">{task.branch}</span>}
              {target.kind === "session" && sessionId && !task?.branch && <span class="nx-chip mono">{sessionId}</span>}
              {started && <span class="nx-head-time mono">{t("{0} 起", formatTime(started, "short"))}</span>}
            </div>
            {roleCardOpen && roleId && (
              <div class="nx-role-peek" role="region" aria-label={t("角色摘要")}>
                <div class="nx-role-peek-body">
                  <strong>{ownerRole?.name || whoName(item)}</strong>
                  <span>{ownerRole?.description || t("负责该事项的角色工作空间")}</span>
                </div>
                <div class="nx-role-peek-acts">
                  <button type="button" class="nx-btn sm" onClick={() => { setRoleCardOpen(false); nextRoleTab.value = "profile"; navigate({ tab: "roles", item: `role-chat:${roleId}` }); }}>{t("记忆与配置")}</button>
                  <button type="button" class="nx-btn sm ghost" onClick={() => { setRoleCardOpen(false); nextRoleTab.value = "sessions"; navigate({ tab: "roles", item: `role-chat:${roleId}` }); }}>{t("全部会话")}</button>
                  <button type="button" class="nx-btn sm ghost" aria-label={t("关闭")} onClick={() => setRoleCardOpen(false)}>×</button>
                </div>
              </div>
            )}
          </div>
          <div class="nx-head-tools">
            {canMarkHeadSeen && (
              <button
                type="button"
                class="nx-btn sm nx-head-done"
                data-act="head-seen"
                title={t("标为已读：收进已完成·更早")}
                onClick={() => void markSeen([item.id])}
              >
                <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.2 8.4 6.5 11.7 12.8 4.8" /></svg>
                <span>{t("标为已读")}</span>
              </button>
            )}
            {errs > 0 && (
              <span class="nx-err-dot" role="status" title={t("最近一轮 {0} 处出错", errs)} aria-label={t("最近一轮 {0} 处出错", errs)}>{errs}</span>
            )}
            {target.kind === "session" && <ItemMenu item={item} sessionId={sessionId} onOpenProcess={openProcessPanel} />}
          </div>
        </header>
        {drawerOverlay && target.kind === "session" && <div class="nx-rw-context" data-kind={longConversation ? "long" : "task"}><strong>{t(longConversation ? "长期沟通" : "会话")}</strong><span>{t(longConversation ? "聊背景、查问题、直接改代码；并行任务可另开会话" : "这个会话的对话、执行和交付都在这里")}</span></div>}
        {target.kind === "session" && <Collaboration view={d?.data?.collaboration} selected={item.id} />}
        {target.kind !== "session"
          ? <div class="nx-main nx-scroll"><div class="nx-main-col"><ConclusionView item={item} data={d?.data || null} loading={!!d?.loading} error={d?.error || ""} /></div></div>
          : !model || !dev ? <div class="nx-main nx-scroll"><div class="nx-main-col"><div class="nx-state" data-state={sv?.error || d?.error ? "error" : "loading"}>{sv?.error || d?.error || t("正在载入会话…")}</div></div></div>
          : <ChatView model={model} dev={dev} agent={agent} item={item} task={task} sessionId={sessionId} activeTurn={panel === "process" ? r.turn ?? latestKey : null} error={sv?.error || ""} head={headCard} memory={chatScrollMemory} />}
        {target.kind === "session" && <Dock sessionId={sessionId} />}
        {/* key：换一件事就是一个新输入框，跨会话复用同一个 DOM 会把 A 发送失败退回的草稿塞进 B（评审 H1） */}
        <Composer key={item.id} item={item} target={target} dev={dev} task={task}
          above={matterBar ? <div class="nx-rw-quick-slot"><MatterBar item={item} task={task} /></div> : undefined} />
      </section>
      {drawerOpen && drawerOverlay && <button type="button" class="nx-rw-drawer-backdrop" aria-label={t("关闭面板")} onClick={closeDrawer} />}
      {drawerOpen && <Drawer forceOverlay={drawerOverlay} item={item} model={model} dev={dev} task={task} roleSkill={d?.data?.roleSkill} sessionId={sessionId} tab={panel!} />}
    </div>
  );
}
