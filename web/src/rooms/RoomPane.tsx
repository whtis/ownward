// 站内多角色协作室（Room）主界面与新建页（由 SpecialPane 按需 import，零占首屏 main.js 预算）。
// 严格遵循 web/DESIGN.md：单行顶栏、Linear 式评论流（无气泡）、右侧黑板抽屉、底部暖色请求坞与 @角色 输入框。
import { useEffect, useRef, useState } from "preact/hooks";
import { focusFor } from "../palette/focus.ts";
import { useLocate } from "../palette/locate.ts";
import { safeUrl } from "../conversation/md.ts";
import { afterFirstScreen } from "../first-screen.ts";
import { t } from "../i18n.ts";
import { navigate } from "../router.ts";
import { labsReady, roomsLabEnabled } from "../state/labs.ts";
import { effectivePaneWidth } from "../state/panes.ts";
import { SplitHandle } from "../layout/SplitHandle.tsx";
import { toast } from "../state/toast.ts";
import { refreshRecent, refreshWork, workItems } from "../state/work.ts";
import { archivedRecentLoaded, archiveMatters, loadArchivedIndex, refreshArchivedRecent } from "../role-workspace/store.ts";
import { formatTime } from "../time.ts";
import type { DecisionView } from "../types.ts";
import { BackButton } from "../work/BackButton.tsx";
import { DecisionKeys } from "../work/DecisionKeys.tsx";
import { dockTitle } from "../work/decision-model.ts";
import { Md } from "../work/bits.tsx";
import { PinIcon } from "../work/gaps.tsx";
import { roleColor } from "../work/list-model.ts";
import { isPinned, loadListAux, togglePin } from "../work/task-actions.ts";
import { formatRoomProgress, roomStatusLabel } from "./progress.ts";
import { InboxButton, WorkflowInbox, WorkflowProgress } from "./Workflow.tsx";
import {
  createRoomApi,
  deliverRoomApi,
  fetchRoomDetail,
  fetchRoomPresets,
  fetchRooms,
  handoffRoomApi,
  sendRoomMessageApi,
  setupRoomPresets,
  updateRoomSettingsApi,
  type DeliveryActionKind,
  type RoomDetailResponse,
  type RoomPresetsResponse,
  type RoomSeat,
  type RoomStage,
  type RoomSummaryView,
  type RoomTimelineEventView,
} from "./api.ts";

const STAGES: { key: RoomStage; label: string }[] = [
  { key: "spec", label: "需求" },
  { key: "dev", label: "研发" },
  { key: "verify", label: "验收" },
  { key: "deliver", label: "交付" },
];

function seatName(seat: RoomSeat): string {
  if (seat === "spec") return t("需求");
  if (seat === "dev") return t("研发");
  if (seat === "qa") return t("验收");
  return t("协作者");
}

function statusLabel(status: string): string {
  return roomStatusLabel(status, t);
}

function stageGlyph(st: string): string {
  if (st === "done") return "✓";
  if (st === "running") return "●";
  if (st === "wait") return "◆";
  if (st === "halted") return "✕";
  return "○";
}

function RoomAvatar({ kind, name, color }: { kind: "human" | "role" | "system"; name: string; color?: string }) {
  const ch = (name || "?").trim().slice(0, 1).toUpperCase();
  if (kind === "human") return <span class="nx-sq nx-sq-me" aria-hidden="true">{ch}</span>;
  const c = kind === "system" ? undefined : (color || roleColor(name, ""));
  return <span class="nx-sq" style={c ? `--c:${c}` : undefined} aria-hidden="true">{ch}</span>;
}

function RoomDecisionDock({ decisions, onDone }: { decisions: DecisionView[]; onDone: () => void }) {
  const current = decisions[0];
  if (!current) return null;
  const [titleKey, ...titleArgs] = dockTitle({ kind: current.kind, toolName: current.subject.toolName, brief: current.subject.brief });
  const why = current.kind === "signoff"
    ? (current.subject.question || "")
    : (current.policy?.why || current.subject.command || current.subject.question || current.subject.brief || "");
  return (
    <div class="nx-rm-dock-wrap">
      <section class="nx-rm-dock" aria-label={t(titleKey, ...titleArgs)}>
        <div class="nx-rm-dock-hd">
          <span>{t(titleKey, ...titleArgs)}</span>
          <span class="nx-spacer" />
          {decisions.length > 1 && <span class="mono">{t("队列还有 {0} 项", decisions.length - 1)}</span>}
        </div>
        <div class="nx-rm-dock-bd">
          {why && <div class="nx-rm-dock-why">{why}</div>}
          <div class="nx-rm-dock-acts">
            <DecisionKeys
              decision={current}
              size="sm"
              onDone={(ph) => {
                if (ph.k === "error") toast(ph.msg, "bad");
                else if (ph.k === "settled") onDone();
              }}
            />
          </div>
        </div>
      </section>
    </div>
  );
}

function BlackboardDrawer({ detail, onClose, onOpenTask }: { detail: RoomDetailResponse; onClose: () => void; onOpenTask: (taskId: string) => void }) {
  const [tab, setTab] = useState<"spec" | "dev" | "qa" | "jobs">("spec");
  const { blackboard, deliveryJobs } = detail;
  return (
    <aside class="nx-rm-board" aria-label={t("协作室黑板")}>
      <div class="nx-rm-board-tabs" role="tablist">
        <button type="button" role="tab" class="nx-rm-btab" aria-selected={tab === "spec"} onClick={() => setTab("spec")}>{t("规格验收")}</button>
        <button type="button" role="tab" class="nx-rm-btab" aria-selected={tab === "dev"} onClick={() => setTab("dev")}>{t("研发交棒")}</button>
        <button type="button" role="tab" class="nx-rm-btab" aria-selected={tab === "qa"} onClick={() => setTab("qa")}>{t("验收报告")}</button>
        <button type="button" role="tab" class="nx-rm-btab" aria-selected={tab === "jobs"} onClick={() => setTab("jobs")}>{t("交付记录")}</button>
        <span class="nx-spacer" />
        <button type="button" class="nx-btn sm ghost" onClick={onClose}>{t("关闭")}</button>
      </div>
      <div class="nx-rm-board-body">
        {tab === "spec" && (
          <>
            <div class="nx-rm-card">
              <b>{t("任务目标")}</b>
              <Md text={blackboard.brief || detail.room.goal} class="nx-doc" />
            </div>
            <div class="nx-rm-card">
              <b>{t("产品 UI 与验收清单")}</b>
              {blackboard.spec
                ? <Md text={blackboard.spec} class="nx-doc" />
                : <div class="nx-dim">{t("尚未写入 spec.md（需求对齐后自动落盘）")}</div>}
            </div>
          </>
        )}
        {tab === "dev" && (
          blackboard.devHandoff ? (
            <div class="nx-rm-card">
              <div class="nx-rm-row">
                <b class="mono">{blackboard.devHandoff.branch || "-"}</b>
                {blackboard.devHandoff.commitSha && <span class="nx-chip mono">{blackboard.devHandoff.commitSha.slice(0, 8)}</span>}
                {blackboard.devHandoff.taskId && (
                  <button type="button" class="nx-link" onClick={() => onOpenTask(blackboard.devHandoff!.taskId!)}>{t("查看研发会话")}</button>
                )}
              </div>
              <div>{blackboard.devHandoff.summary}</div>
              {blackboard.devHandoff.diffStat && <pre class="nx-rm-pre">{blackboard.devHandoff.diffStat}</pre>}
              {blackboard.devHandoff.changedFiles.length > 0 && (
                <pre class="nx-rm-pre">{blackboard.devHandoff.changedFiles.join("\n")}</pre>
              )}
              {blackboard.devHandoff.verifyCmd && (
                <div class="nx-dim mono">{blackboard.devHandoff.verifyOk ? "✓" : "✕"} {blackboard.devHandoff.verifyCmd}</div>
              )}
            </div>
          ) : <div class="nx-state">{t("研发尚未提交交棒快照")}</div>
        )}
        {tab === "qa" && (
          blackboard.qaReport ? (
            <div class="nx-rm-card">
              <div class="nx-rm-row">
                <b>{t("验收结论：{0}", blackboard.qaReport.verdict === "pass" ? t("通过") : blackboard.qaReport.verdict === "fail" ? t("打回") : t("阻塞"))}</b>
                {blackboard.qaReport.commitSha && <span class="nx-chip mono">{blackboard.qaReport.commitSha.slice(0, 8)}</span>}
              </div>
              <div>{blackboard.qaReport.summary}</div>
              {blackboard.qaReport.checks.map((c) => (
                <div key={c.id} class="nx-rm-check">
                  <span class="nx-rm-check-st mono" data-st={c.status}>{c.status === "pass" ? "✓" : c.status === "fail" ? "✕" : "!"} {c.id}</span>
                  <div>
                    <div><b>{c.title}</b></div>
                    <div class="nx-dim">{c.evidence}</div>
                  </div>
                </div>
              ))}
              {blackboard.qaReport.rejectReasons.length > 0 && (
                <pre class="nx-rm-pre">{blackboard.qaReport.rejectReasons.map((x) => `- ${x}`).join("\n")}</pre>
              )}
            </div>
          ) : <div class="nx-state">{t("独立 QA 尚未提交验收报告")}</div>
        )}
        {tab === "jobs" && (
          deliveryJobs.length > 0 ? deliveryJobs.map((j) => (
            <div key={j.id} class="nx-rm-card">
              <div class="nx-rm-row">
                <b class="mono">{j.action}</b>
                <span class="nx-chip">{j.status === "succeeded" ? t("已完成") : j.status === "failed" ? t("失败") : t("执行中")}</span>
                <span class="nx-spacer" />
                <span class="mono nx-dim">{formatTime(j.startedAt, "short")}</span>
              </div>
              <div>{j.summary}</div>
              {j.url && safeUrl(j.url) && <a class="nx-link" href={safeUrl(j.url)} target="_blank" rel="noopener">{t("打开 PR")}</a>}
            </div>
          )) : <div class="nx-state">{t("还没有一键交付记录")}</div>
        )}
      </div>
    </aside>
  );
}

function formatElapsed(iso?: string, nowMs = Date.now()): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const sec = Math.max(0, Math.floor((nowMs - ms) / 1000));
  if (sec < 60) return t("已运行 {0} 秒", sec);
  const min = Math.floor(sec / 60);
  if (min < 60) return t("已运行 {0} 分钟", min);
  const hr = Math.floor(min / 60);
  const rem = min % 60;
  return rem > 0 ? t("已运行 {0} 小时 {1} 分钟", hr, rem) : t("已运行 {0} 小时", hr);
}

function TimelineItem({ ev, onOpenTask }: { ev: RoomTimelineEventView; onOpenTask: (taskId: string) => void }) {
  const prUrl = safeUrl(ev.meta?.prUrl || "");
  const renderMarkdown = ev.actor.kind !== "human";
  return (
    <article class="nx-rm-ev" data-kind={ev.type} data-search-hit={focusFor(`room:${ev.roomId}`)?.hit.messageId === ev.id || undefined}>
      <RoomAvatar kind={ev.actor.kind} name={ev.actor.name} color={ev.actor.color} />
      <div class="nx-rm-ev-body">
        <div class="nx-rm-ev-who">
          <b>{ev.actor.name}</b>
          {ev.actor.seat && <span class="nx-chip">{seatName(ev.actor.seat)}</span>}
          {ev.meta?.toRoleName && <span class="nx-dim">→ @{ev.meta.toRoleName}</span>}
          <span class="mono nx-dim">{formatTime(ev.ts, "short")}</span>
        </div>
        {renderMarkdown
          ? <Md text={ev.text} class="nx-doc nx-rm-ev-md" outputFiles={ev.actor.kind === "role" && ev.type === "role_reply"} />
          : <div class="nx-rm-ev-text">{ev.text}</div>}
        {(ev.meta?.taskId || ev.meta?.branch || prUrl || ev.meta?.diffStat || ev.meta?.truncated) && (
          <div class="nx-rm-ev-meta mono">
            {ev.meta?.branch && <span>{ev.meta.branch}</span>}
            {ev.meta?.commitSha && <span>{ev.meta.commitSha.slice(0, 8)}</span>}
            {ev.meta?.diffStat && <span>{ev.meta.diffStat}</span>}
            {prUrl && <a class="nx-link" href={safeUrl(ev.meta?.prUrl || "")} target="_blank" rel="noopener">{t("打开 PR")}</a>}
            {ev.meta?.taskId && (
              <button type="button" class="nx-link" onClick={() => onOpenTask(ev.meta!.taskId!)}>
                {ev.meta?.truncated ? t("查看完整答复 →") : t("看底层会话")}
              </button>
            )}
          </div>
        )}
      </div>
    </article>
  );
}

function RoomView({ roomId }: { roomId: string }) {
  const [data, setData] = useState<RoomDetailResponse | null>(null);
  const [err, setErr] = useState("");
  const [boardOpen, setBoardOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [addRoleId, setAddRoleId] = useState("");
  const [text, setText] = useState("");
  const [targetSeat, setTargetSeat] = useState<RoomSeat | "">("");
  const [busy, setBusy] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const scrollRef = useRef<HTMLDivElement>(null);
  useLocate(scrollRef, focusFor(`room:${roomId}`), data?.room.id === roomId);
  const bodyRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const request = useRef(0);
  const applied = useRef(0);

  const load = async () => {
    const token = ++request.current;
    try {
      const d = await fetchRoomDetail(roomId);
      if (token < applied.current) return;
      applied.current = token;
      setData(d);
      setErr("");
    } catch (e) {
      if (token < applied.current) return;
      setErr(e instanceof Error ? e.message : String(e));
    }
  };

  useEffect(() => { void load(); }, [roomId]);
  // 借助 workItems SSE 帧实时联动刷新（不新增 SSE 事件名，零破坏移动端契约）
  const boardTick = workItems.value?.generatedAt || "";
  useEffect(() => { if (boardTick) void load(); }, [boardTick]);
  const anySeatRunning = Boolean(data?.room?.status === "running" || data?.room?.participants?.some((p) => p.status === "running"));
  const activeWorkflow = ["running", "queued"].includes(data?.workflow?.status || "");
  useEffect(() => {
    if (!anySeatRunning && !activeWorkflow) return;
    const timer = setInterval(() => {
      setNowMs(Date.now());
      void load();
    }, 3000);
    return () => clearInterval(timer);
  }, [anySeatRunning, activeWorkflow, roomId]);

  const send = async () => {
    const trimmed = text.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    const res = await sendRoomMessageApi(roomId, { text: trimmed, ...(targetSeat ? { targetSeat } : {}) });
    setBusy(false);
    if (!res.ok) { toast(res.msg, "bad"); return; }
    setText("");
    setTargetSeat("");
    void import("../work/unread-actions.ts").then((m) => m.clearManualUnreadGuard([`room:${roomId}`]), () => {});
    if (data?.room.archived) {
      void loadArchivedIndex(true);
      if (archivedRecentLoaded.value) void refreshArchivedRecent(true);
    }
    await load();
    void refreshWork();
    scrollRef.current?.scrollTo?.({ top: scrollRef.current.scrollHeight, behavior: "smooth" });
  };

  const triggerHandoff = async (to: string, summary: string) => {
    setBusy(true);
    const res = await handoffRoomApi(roomId, { to, summary });
    setBusy(false);
    if (!res.ok) { toast(res.msg, "bad"); return; }
    toast(res.msg || t("已交棒"), "info");
    await load();
    void refreshWork();
  };

  const triggerDeliver = async (action: DeliveryActionKind) => {
    setBusy(true);
    const res = await deliverRoomApi(roomId, action);
    setBusy(false);
    if (!res.ok) { toast(res.msg, "bad"); return; }
    toast(res.msg || t("已启动交付"), "info");
    await load();
    void refreshWork();
  };

  const toggleAutoShip = async (nextVal: boolean) => {
    const res = await updateRoomSettingsApi(roomId, { autoShipAfterQa: nextVal });
    if (!res.ok) { toast(res.msg, "bad"); return; }
    toast(nextVal ? t("已开启：QA 全绿自动预发布上线") : t("已关闭自动上线，改回人工点放行卡"), "info");
    await load();
  };

  const ensureQaSeat = async () => {
    setBusy(true);
    const res = await updateRoomSettingsApi(roomId, { ensureQa: true });
    setBusy(false);
    if (!res.ok) { toast(res.msg, "bad"); return; }
    toast(t("已补齐独立 QA 验收席位"), "info");
    await load();
    void refreshWork();
  };

  const addCollaborator = async () => {
    if (!addRoleId || busy) return;
    const role = (data?.availableRoles || []).find((r) => r.id === addRoleId);
    setBusy(true);
    const res = await updateRoomSettingsApi(roomId, { addRoleId, addSeat: role?.seatHint || "guest" });
    setBusy(false);
    if (!res.ok) { toast(res.msg, "bad"); return; }
    toast(t("已添加协作成员"), "info");
    setAddRoleId("");
    await load();
    void refreshWork();
  };

  const toggleDoneStatus = async (nextDone: boolean) => {
    setBusy(true);
    const res = await updateRoomSettingsApi(roomId, { status: nextDone ? "done" : "waiting_human" });
    setBusy(false);
    if (!res.ok) { toast(res.msg, "bad"); return; }
    toast(nextDone ? t("已标记协作室完成") : t("已重新打开协作室"), "info");
    await load();
    void refreshWork();
  };

  const toggleRoomArchive = async (restore: boolean) => {
    if (busy) return;
    setBusy(true);
    const res = await archiveMatters([`room:${roomId}`], restore);
    setBusy(false);
    if (!res.ok) { toast(t(res.msg || (restore ? "没恢复成" : "没归档成")), "bad"); return; }
    setSettingsOpen(false);
    await load();
    void Promise.all([refreshWork(), refreshRecent(true)]);
    if (restore) {
      toast(t("已恢复到工作中"));
    } else {
      const label = (data?.room.title || roomId).slice(0, 16);
      toast(t("已归档「{0}」", label), "info", {
        label: t("撤销"),
        run: () => void archiveMatters([`room:${roomId}`], true).then(() => {
          void load();
          void Promise.all([refreshWork(), refreshRecent(true)]);
          toast(t("已恢复到工作中"));
        }),
      });
    }
  };

  useEffect(() => { afterFirstScreen(() => void loadListAux()); }, [roomId]);

  if (err && !data) {
    return (
      <section class="nx-item nx-empty">
        <div class="nx-empty-inner">
          <div class="nx-state" data-state="error">{t("载入协作室失败：{0}", err)}</div>
          <button type="button" class="nx-btn sm" onClick={() => navigate({ item: "new:room" })}>{t("返回协作室")}</button>
        </div>
      </section>
    );
  }
  if (!data) {
    return <section class="nx-item nx-empty"><div class="nx-empty-inner"><div class="nx-state" data-state="loading">{t("正在载入…")}</div></div></section>;
  }

  const { room, timeline, decisions, capability, blackboard, devGit, availableRoles = [] } = data;
  // 工作流的写入口只认需求和放行请求，即使流程快照暂时缺失也不退回普通交付按钮。
  const managed = Boolean(room.workflowId || data.workflow);
  const stageIdx = room.stage === "done" ? 4 : Math.max(0, STAGES.findIndex((s) => s.key === room.stage));
  const hasSpec = room.participants.some((p) => p.seat === "spec");
  const hasQa = room.participants.some((p) => p.seat === "qa");
  const devSeat = room.participants.find((p) => p.seat === "dev");
  const activeParticipant = room.participants.find((p) => p.seat === room.activeSeat)
    || room.participants.find((p) => p.status === "running");
  const hasPendingDock = decisions.length > 0;
  const dirtyCount = devGit ? devGit.dirty : (blackboard.devHandoff?.dirtyCount ?? 0);
  const aheadCount = devGit
    ? devGit.ahead
    : (blackboard.devHandoff?.aheadCount !== undefined
      ? blackboard.devHandoff.aheadCount
      : (room.stage === "deliver" || room.status === "ready_to_deliver" || Boolean(blackboard.devHandoff?.commitSha && blackboard.devHandoff.commitSha !== blackboard.devHandoff.baseSha) ? 1 : 0));
  const hasDeliverableCommits = aheadCount > 0 || room.stage === "deliver" || room.status === "ready_to_deliver";
  const canDeliver = !!devSeat?.taskId && capability.isGit && room.status !== "running" && room.status !== "done";
  const canStageDeliver = canDeliver && capability.hasStageShip && hasDeliverableCommits && dirtyCount === 0;
  const canPrDeliver = canDeliver && (hasDeliverableCommits || dirtyCount > 0);
  const primaryInSubbar = !room.archived && !hasPendingDock && (
    (canStageDeliver && (room.stage === "deliver" || room.status === "ready_to_deliver"))
    || (!capability.hasStageShip && canPrDeliver && (room.stage === "deliver" || room.status === "ready_to_deliver"))
  );
  const roomArchivable = !room.archived
    && !anySeatRunning
    && decisions.length === 0
    && room.status !== "running"
    && room.status !== "ready_to_deliver"
    && room.status !== "halted";
  const roomArchiveWhy = roomArchivable
    ? t("归档此会话，移出工作中（仍可搜回）")
    : (anySeatRunning || room.status === "running"
      ? t("进行中不可归档")
      : room.status === "ready_to_deliver"
        ? t("待交付放行，请先处理或标记完成")
        : room.status === "halted"
          ? t("协作室已熔断，请先处理或标记完成")
          : t("有待处理请求，请先处理"));
  const progress = formatRoomProgress({
    status: room.status,
    participantCount: room.participants.length,
    autoHops: room.budget.autoHops,
    maxAutoHops: room.budget.maxAutoHops,
  }, t);

  const roomPinned = isPinned("room", room.id);

  return (
    <section class="nx-rm-wrap" data-room-id={room.id} data-workflow={managed || undefined}>
      <header class="nx-rm-head">
        <BackButton />
        <span class="nx-rm-title" title={room.goal}>{room.title}</span>
        {!managed && room.project && <span class="nx-chip">{room.project}</span>}
        {!managed && <span class="nx-rm-stages" aria-label={t("协作阶段")}>
          {STAGES.map((st, idx) => {
            if ((st.key === "spec" && !hasSpec) || (st.key === "verify" && !hasQa)) return null;
            const state = idx < stageIdx ? "done"
              : idx === stageIdx
                ? (room.status === "running" ? "running" : room.status === "halted" ? "halted" : (hasPendingDock || room.status === "ready_to_deliver" || room.status === "waiting_human") ? "wait" : "pending")
                : "pending";
            return (
              <span key={st.key} class="nx-rm-stage" data-st={state}>
                {idx > 0 && <span aria-hidden="true">›</span>}
                <span>{stageGlyph(state)} {t(st.label)}</span>
              </span>
            );
          })}
        </span>}
        <span class="nx-spacer" />
        {managed ? <InboxButton roleId={data.workflow?.roleId} /> : <span class="nx-rm-meta">{progress.summaryText}</span>}
        {!managed && progress.autoHopBadge && (
          <span class="nx-chip mono nx-rm-hops" data-warn={progress.autoHopBadge.warn ? "true" : undefined} title={progress.autoHopBadge.title}>
            {progress.autoHopBadge.text}
          </span>
        )}
        <button
          type="button"
          class="nx-btn sm ghost nx-pin-btn"
          data-act="room-pin"
          data-pinned={roomPinned ? "true" : undefined}
          aria-pressed={roomPinned}
          onClick={() => void togglePin({ kind: "room", ref: room.id, project: room.project, title: room.title })}
        >
          <PinIcon class="nx-pin-btn-ic" filled={roomPinned} />
          <span>{t(roomPinned ? "取消置顶" : "置顶")}</span>
        </button>
        {room.archived ? (
          <button
            type="button"
            class="nx-btn sm primary nx-head-archive"
            data-act="room-restore"
            disabled={busy}
            onClick={() => void toggleRoomArchive(true)}
          >
            <span>{t("恢复到工作中")}</span>
          </button>
        ) : (
          <button
            type="button"
            class="nx-btn sm ghost nx-head-archive"
            data-act="room-archive"
            disabled={busy || !roomArchivable}
            title={roomArchiveWhy}
            onClick={() => void toggleRoomArchive(false)}
          >
            <svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2.2" y="2.8" width="11.6" height="2.6" rx="0.8" /><path d="M3.2 5.4v7.2a1 1 0 0 0 1 1h7.6a1 1 0 0 0 1-1V5.4M6.3 8.6h3.4" /></svg>
            <span>{t("归档")}</span>
          </button>
        )}
        <button type="button" class="nx-btn sm ghost" data-act="toggle-board" aria-expanded={boardOpen} onClick={() => setBoardOpen((v) => !v)}>
          {t("黑板")}
        </button>
        {!managed && <button type="button" class="nx-btn sm ghost" data-act="toggle-settings" aria-expanded={settingsOpen} onClick={() => setSettingsOpen((v) => !v)}>
          {t("设置")}
        </button>}
      </header>

      {!managed && <div class="nx-rm-subbar">
        {room.participants.map((p) => (
          <button
            key={`${p.seat}-${p.roleId}`}
            type="button"
            class="nx-rm-seat-btn"
            data-active={room.activeSeat === p.seat ? "true" : undefined}
            title={p.taskId ? t("点击打开该席位底层会话") : p.roleName}
            onClick={() => { if (p.taskId) navigate({ item: p.taskId, turn: null }); }}
          >
            <span class="nx-rm-dot" data-st={p.status || "idle"} aria-hidden="true" />
            <span>{p.roleName}</span>
            <span class="nx-rm-seat-tag">{seatName(p.seat)}</span>
          </button>
        ))}
        {!hasQa && room.status !== "done" && (
          <button type="button" class="nx-btn sm ghost" disabled={busy} data-act="room-ensure-qa" onClick={() => void ensureQaSeat()}>
            {t("+ 补齐 QA 验收")}
          </button>
        )}
        <span class="nx-spacer" />
        {devGit && devGit.dirty > 0 && (
          <span class="nx-chip mono" title={t("研发工作区仍有未提交文件，需先提交后再预发布")}>
            {t("{0} 未提交", devGit.dirty)}
          </span>
        )}
        {devSeat?.taskId && hasQa && room.status !== "running" && room.status !== "done" && room.stage === "dev" && (
          <button
            type="button"
            class="nx-btn sm"
            disabled={busy || dirtyCount > 0}
            title={dirtyCount > 0 ? t("工作区有未提交改动，请先让研发提交后再交独立 QA 验收") : undefined}
            onClick={() => void triggerHandoff("qa", t("请对研发当前提交进行只读验收"))}
          >
            {t("转独立 QA 验收")}
          </button>
        )}
        {canDeliver && capability.hasStageShip && !hasPendingDock && (hasDeliverableCommits || dirtyCount === 0) && (
          <button
            type="button"
            class={`nx-btn sm${primaryInSubbar ? " primary" : ""}`}
            disabled={busy || !canStageDeliver}
            data-act="room-ship"
            title={dirtyCount > 0 ? t("工作区有 {0} 个未提交改动，无法直接预发布", dirtyCount) : !hasDeliverableCommits ? t("当前分支还没有新提交，暂不可预发布") : undefined}
            onClick={() => void triggerDeliver("stage-ship")}
          >
            {t("一键预发布上线")}
          </button>
        )}
        {canDeliver && capability.hasStageShip && hasDeliverableCommits && (
          <button
            type="button"
            class="nx-btn sm"
            disabled={busy || !canStageDeliver}
            data-act="room-stage"
            title={dirtyCount > 0 ? t("工作区有 {0} 个未提交改动，请先提交", dirtyCount) : undefined}
            onClick={() => void triggerDeliver("stage")}
          >
            {t("仅放预发布")}
          </button>
        )}
        {canPrDeliver && (
          <button
            type="button"
            class={`nx-btn sm${!capability.hasStageShip && primaryInSubbar ? " primary" : ""}`}
            disabled={busy}
            data-act="room-pr"
            onClick={() => void triggerDeliver("pr")}
          >
            {t("提交并开 PR")}
          </button>
        )}
      </div>}

      {!managed && settingsOpen && (
        <div class="nx-rm-popover">
          <div class="nx-rm-row">
            <b>{t("协作室设置")}</b>
            <span class="mono nx-dim">{room.id}</span>
            <span class="nx-spacer" />
            <button type="button" class="nx-btn sm ghost" onClick={() => setSettingsOpen(false)}>{t("收起")}</button>
          </div>
          {capability.hasStageShip && (
            <label class="nx-rm-toggle" data-disabled={!hasQa ? "true" : undefined}>
              <input
                type="checkbox"
                checked={room.autoShipAfterQa}
                disabled={!hasQa}
                onChange={(e) => void toggleAutoShip((e.target as HTMLInputElement).checked)}
              />
              <span>
                {hasQa
                  ? t("QA 验收全绿后自动执行预发布并上线（默认关闭，改由人工点放行卡）")
                  : t("QA 验收全绿后自动执行预发布并上线（需先补齐独立 QA 席位）")}
              </span>
            </label>
          )}
          {availableRoles.length > 0 && (
            <div class="nx-rm-row">
              <select
                class="nx-rm-select nx-rm-select-inline"
                value={addRoleId}
                onChange={(e) => setAddRoleId((e.target as HTMLSelectElement).value)}
                aria-label={t("添加同范围协作者")}
              >
                <option value="">{t("添加同范围协作者…")}</option>
                {availableRoles.map((r) => (
                  <option key={r.id} value={r.id}>{r.name}（{seatName(r.seatHint)}）</option>
                ))}
              </select>
              <button type="button" class="nx-btn sm" disabled={busy || !addRoleId} data-act="room-add-role" onClick={() => void addCollaborator()}>
                {t("加入协作室")}
              </button>
            </div>
          )}
          <div class="nx-rm-row">
            <span class="nx-dim">
              {t("自动接力已用 {0}/{1} 次（仅计 Agent 自动交棒） · QA 打回 {2}/{3} 轮", room.budget.autoHops, room.budget.maxAutoHops, room.budget.rejectLoops, room.budget.maxRejectLoops)}
            </span>
            <span class="nx-spacer" />
            <button
              type="button"
              class="nx-btn sm"
              disabled={busy}
              data-act="room-toggle-done"
              onClick={() => void toggleDoneStatus(room.status !== "done")}
            >
              {room.status === "done" ? t("重新打开") : t("标记已完成")}
            </button>
            <button
              type="button"
              class="nx-btn sm ghost"
              data-act="room-settings-archive"
              disabled={busy || (!room.archived && (anySeatRunning || room.status === "running"))}
              onClick={() => void toggleRoomArchive(Boolean(room.archived))}
            >
              {room.archived ? t("恢复协作室") : t("归档协作室")}
            </button>
          </div>
        </div>
      )}

      <div ref={bodyRef} class="nx-rm-body" style={`--nx-room-board-w:${effectivePaneWidth("roomBoard")}px`}>
        <div class="nx-rm-main">
          <div class="nx-rm-scroll" ref={scrollRef}>
            <div class="nx-rm-inner">
              {managed && (data.workflow
                ? <WorkflowProgress item={data.workflow} onChange={load} />
                : <div class="nx-rm-banner" data-tone="attention" role="status">{t("流程记录暂不可用，请到需求箱刷新。")}</div>)}
              {(room.status === "halted" || room.status === "waiting_human") && room.lastError && room.lastError !== data.workflow?.reason && (
                <div class="nx-rm-banner" data-tone="danger" role="alert">{room.lastError}</div>
              )}
              {!managed && room.status === "ready_to_deliver" && !hasPendingDock && (
                <div class="nx-rm-banner" data-tone="attention">
                  <span>{t("研发与验收已就绪，可直接在顶栏一键交付，无需再进底层会话。")}</span>
                </div>
              )}
              {!managed && room.status === "waiting_human" && !hasPendingDock && (
                <div class="nx-rm-banner" data-role="guidance">
                  <span>
                    {dirtyCount > 0 && aheadCount === 0
                      ? t("本轮已结束（工作区有 {0} 个未提交改动，尚未形成代码提交）。在下方回复确认方案/继续开发，或标记协作室完成。", dirtyCount)
                      : hasDeliverableCommits
                        ? t("本轮已结束并有新提交。你可以在下方继续追问、{0}，或在顶栏执行交付。", hasQa ? t("点击顶栏「转独立 QA 验收」") : t("补齐 QA 验收席位"))
                        : t("本轮已结束，正在等你下一步指示：可在下方输入框继续对话推进，或标记该协作室完成。")}
                  </span>
                  <span class="nx-spacer" />
                  <button
                    type="button"
                    class="nx-btn sm"
                    onClick={() => textareaRef.current?.focus()}
                  >
                    {t("继续指示")}
                  </button>
                  {!hasQa && (
                    <button type="button" class="nx-btn sm ghost" disabled={busy} onClick={() => void ensureQaSeat()}>
                      {t("补齐 QA 席位")}
                    </button>
                  )}
                  <button type="button" class="nx-btn sm ghost" disabled={busy} onClick={() => void toggleDoneStatus(true)}>
                    {t("标记完成")}
                  </button>
                </div>
              )}
              {!managed && room.status === "done" && (
                <div class="nx-rm-banner">
                  <span>{t("该协作室已收口完成。如需继续推进，可重新打开或直接发送新消息。")}</span>
                  <span class="nx-spacer" />
                  <button type="button" class="nx-btn sm ghost" disabled={busy} onClick={() => void toggleDoneStatus(false)}>
                    {t("重新打开")}
                  </button>
                </div>
              )}
              {timeline.map((ev) => (
                <TimelineItem key={ev.id} ev={ev} onOpenTask={(tid) => navigate({ item: tid, turn: null })} />
              ))}
              {anySeatRunning && (!managed || activeParticipant?.status === "running") && (
                <div class="nx-live-line" data-state="run">
                  <span class="nx-live-row">
                    <span class="nx-live-dot" aria-hidden="true" />
                    <b>{t("席位执行中")}</b>
                    <span class="nx-live-now">{activeParticipant?.roleName || ""}</span>
                    {activeParticipant?.lastTurnAt && (
                      <span class="mono nx-dim">{formatElapsed(activeParticipant.lastTurnAt, nowMs)}</span>
                    )}
                    <span class="nx-spacer" />
                    {activeParticipant?.taskId && (
                      <button
                        type="button"
                        class="nx-link"
                        data-act="open-live-task"
                        onClick={() => navigate({ item: activeParticipant.taskId!, turn: null })}
                      >
                        {t("看实时过程 →")}
                      </button>
                    )}
                  </span>
                </div>
              )}
            </div>
          </div>

          <RoomDecisionDock decisions={decisions} onDone={() => { void load(); void refreshWork(); }} />

          {!managed && <div class="nx-rm-composer-wrap">
            {room.archived && (
              <div class="nx-rw-archived nx-rm-archived" role="status">
                <span>{t("这个会话已归档：对话保留，有新活动会自动回到工作中")}</span>
                <button type="button" class="nx-btn sm" data-act="room-banner-restore" disabled={busy} onClick={() => void toggleRoomArchive(true)}>
                  {t("恢复到工作中")}
                </button>
              </div>
            )}
            <div class="nx-rm-composer">
              <div class="nx-rm-mentions">
                <span>{t("指定席位：")}</span>
                <button type="button" class="nx-rm-mention-chip" data-on={targetSeat === "" ? "true" : undefined} onClick={() => setTargetSeat("")}>
                  {t("当前阶段自动")}
                </button>
                {room.participants.map((p) => (
                  <button
                    key={`${p.seat}-${p.roleId}`}
                    type="button"
                    class="nx-rm-mention-chip"
                    data-on={targetSeat === p.seat ? "true" : undefined}
                    onClick={() => setTargetSeat(targetSeat === p.seat ? "" : p.seat)}
                  >
                    @{p.roleName}（{seatName(p.seat)}）
                  </button>
                ))}
              </div>
              <textarea
                ref={textareaRef}
                class="nx-rm-textarea"
                value={text}
                disabled={busy}
                placeholder={t("输入下一步指令或直接 @角色名（Enter 发送，Shift+Enter 换行）")}
                onInput={(e) => setText((e.target as HTMLTextAreaElement).value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
                    e.preventDefault();
                    void send();
                  }
                }}
              />
              <div class="nx-rm-composer-ft">
                <span>{t("支持直接写 @研发 / @验收 / @产品 或按需 @同范围角色名")}</span>
                <span class="nx-spacer" />
                <button type="button" class={`nx-btn sm${!room.archived && !hasPendingDock && !primaryInSubbar ? " primary" : ""}`} disabled={busy || !text.trim()} onClick={() => void send()}>
                  {t("发送")}
                </button>
              </div>
            </div>
          </div>}
        </div>

        {boardOpen && (
          <>
            <SplitHandle
              pane="roomBoard"
              side="right"
              label={t("调整协作黑板宽度")}
              value={effectivePaneWidth("roomBoard")}
              cssVar="--nx-room-board-w"
              targetRef={bodyRef}
              className="nx-split-hide-960"
            />
            <BlackboardDrawer detail={data} onClose={() => setBoardOpen(false)} onOpenTask={(tid) => navigate({ item: tid, turn: null })} />
          </>
        )}
      </div>
    </section>
  );
}

function NewRoomForm() {
  const [presets, setPresets] = useState<RoomPresetsResponse | null>(null);
  const [rooms, setRooms] = useState<RoomSummaryView[]>([]);
  const [title, setTitle] = useState("");
  const [goal, setGoal] = useState("");
  const [devRoleId, setDevRoleId] = useState("");
  const [includeSpec, setIncludeSpec] = useState(false);
  const [includeQa, setIncludeQa] = useState(true);
  const [autoShipAfterQa, setAutoShipAfterQa] = useState(false);
  const [busy, setBusy] = useState(false);
  const [presetBusy, setPresetBusy] = useState(false);

  const loadMeta = async () => {
    const [p, rs] = await Promise.all([
      fetchRoomPresets().catch(() => null),
      fetchRooms().catch(() => ({ ok: true, rooms: [] })),
    ]);
    if (p) {
      setPresets(p);
      if (!devRoleId && p.devOwners.length > 0) setDevRoleId(p.devOwners[0]!.id);
    }
    setRooms(rs.rooms || []);
  };

  useEffect(() => { void loadMeta(); }, []);

  const selectedDev = presets?.devOwners.find((d) => d.id === devRoleId) || null;
  const missingQaScopes = (presets?.qaRoles || []).filter((q) => !q.active).map((q) => q.scope);
  const selectedScopeHasQa = selectedDev
    ? (presets?.qaRoles || []).some((q) => q.scope === selectedDev.scope && q.active)
    : false;
  const selectedScopeHasSpec = selectedDev
    ? (presets?.specRoles || []).some((s) => s.scope === selectedDev.scope)
    : false;
  const canAutoShipAfterQa = Boolean(selectedDev?.hasStageShip && includeQa && selectedScopeHasQa);

  const submit = async (e: Event) => {
    e.preventDefault();
    if (!title.trim() || !goal.trim() || busy) return;
    setBusy(true);
    const res = await createRoomApi({
      title: title.trim(),
      goal: goal.trim(),
      devRoleId: selectedDev?.id,
      repoDir: selectedDev?.repoDir,
      scope: selectedDev?.scope,
      includeSpec,
      includeQa,
      autoShipAfterQa: Boolean(canAutoShipAfterQa && autoShipAfterQa),
    });
    setBusy(false);
    if (!res.ok) { toast(res.msg, "bad"); return; }
    void refreshWork();
    navigate({ item: `room:${res.room.id}`, turn: null });
  };

  const applyPresetSetup = async (opts: { ensureQaScopes?: string[]; refineSpecRoleId?: string; archiveRoleIds?: string[] }) => {
    setPresetBusy(true);
    const res = await setupRoomPresets(opts);
    setPresetBusy(false);
    if (!res.ok) { toast(res.msg || t("角色整理部分失败"), "bad"); }
    else { toast(t("已完成协作室角色配置"), "info"); }
    if (res.ok && res.presets) setPresets(res.presets);
    else await loadMeta();
  };

  return (
    <section class="nx-rm-wrap">
      <header class="nx-rm-head">
        <BackButton />
        <span class="nx-rm-title">{t("新建协作室")}</span>
        <span class="nx-spacer" />
        <InboxButton full />
      </header>
      <div class="nx-rm-scroll">
        <div class="nx-rm-new">
          <form class="nx-rm-form" onSubmit={submit}>
            <div class="nx-rm-field">
              <label for="rm-title">{t("事项标题")}</label>
              <input id="rm-title" class="nx-rm-input" value={title} onInput={(e) => setTitle((e.target as HTMLInputElement).value)} placeholder={t("例如：补齐移动端附件上传与验收")} required />
            </div>
            <div class="nx-rm-field">
              <label for="rm-dev">{t("目标项目与研发 Owner")}</label>
              <select id="rm-dev" class="nx-rm-select" value={devRoleId} onChange={(e) => setDevRoleId((e.target as HTMLSelectElement).value)}>
                {(presets?.devOwners || []).map((d) => (
                  <option key={d.id} value={d.id}>{d.name}（{d.primaryProject}{d.scope ? ` · ${d.scope}` : ""}）</option>
                ))}
              </select>
            </div>
            <div class="nx-rm-field">
              <label for="rm-goal">{t("目标、边界与已知条件")}</label>
              <textarea id="rm-goal" class="nx-rm-input" rows={4} value={goal} onInput={(e) => setGoal((e.target as HTMLTextAreaElement).value)} placeholder={t("说明希望做什么、验收关注点或相关链接")} required />
            </div>
            <div class="nx-rm-row">
              <label class="nx-rm-toggle">
                <input type="checkbox" checked={includeSpec} onChange={(e) => setIncludeSpec((e.target as HTMLInputElement).checked)} />
                <span>{t("先由产品/交互席位出 UI 与验收清单（AC）")}</span>
              </label>
              <label class="nx-rm-toggle">
                <input type="checkbox" checked={includeQa} onChange={(e) => setIncludeQa((e.target as HTMLInputElement).checked)} />
                <span>{t("启用独立只读 QA 验收席位")}</span>
              </label>
            </div>
            {selectedDev && includeQa && !selectedScopeHasQa && (
              <div class="nx-dim">
                {t("提示：当前范围尚未初始化独立 QA 验收角色，创建后将先按单研发席位启动；可先点击下方「一键补齐只读 QA 验收角色」。")}
              </div>
            )}
            {selectedDev && includeSpec && !selectedScopeHasSpec && (
              <div class="nx-dim">
                {t("提示：当前范围未找到产品/需求角色，将跳过需求席位直接从研发起步。")}
              </div>
            )}
            {selectedDev?.hasStageShip && (
              <label class="nx-rm-toggle" data-disabled={!canAutoShipAfterQa ? "true" : undefined}>
                <input
                  type="checkbox"
                  checked={canAutoShipAfterQa && autoShipAfterQa}
                  disabled={!canAutoShipAfterQa}
                  onChange={(e) => setAutoShipAfterQa((e.target as HTMLInputElement).checked)}
                />
                <span>
                  {canAutoShipAfterQa
                    ? t("可选：QA 全绿后自动执行预发布并上线（默认关闭，改由人工点放行卡）")
                    : t("可选：QA 全绿后自动执行预发布并上线（需先启用并补齐独立 QA 席位）")}
                </span>
              </label>
            )}
            <div class="nx-rm-row">
              <span class="nx-spacer" />
              <button type="submit" class="nx-btn primary" disabled={busy || !title.trim() || !goal.trim()}>
                {busy ? t("正在创建…") : t("创建并启动协作室")}
              </button>
            </div>
          </form>

          {presets && (missingQaScopes.length > 0 || presets.dormantCandidates.length > 0 || presets.specRoles.length > 0) && (
            <div class="nx-rm-form">
              <b>{t("协作室角色席位一键配置")}</b>
              <div class="nx-dim">{t("按工作 / 个人范围严格隔离，不跨范围取数；仅在点击按钮后写入角色清单。")}</div>
              <div class="nx-rm-row">
                {missingQaScopes.length > 0 && (
                  <button
                    type="button"
                    class="nx-btn sm"
                    disabled={presetBusy}
                    data-act="setup-qa-roles"
                    onClick={() => void applyPresetSetup({ ensureQaScopes: missingQaScopes })}
                  >
                    {t("一键补齐只读 QA 验收角色（{0}）", missingQaScopes.map((s) => s || "default").join(" / "))}
                  </button>
                )}
                {presets.specRoles.map((sp) => (
                  <button
                    key={sp.id}
                    type="button"
                    class="nx-btn sm ghost"
                    disabled={presetBusy}
                    onClick={() => void applyPresetSetup({ refineSpecRoleId: sp.id })}
                  >
                    {t("精修「{0}」为 UI/交互/AC 模板", sp.name)}
                  </button>
                ))}
                {presets.dormantCandidates.slice(0, 6).map((d) => (
                  <button
                    key={d.id}
                    type="button"
                    class="nx-btn sm ghost"
                    disabled={presetBusy}
                    onClick={() => void applyPresetSetup({ archiveRoleIds: [d.id] })}
                  >
                    {t("归档冗余角色「{0}」", d.name)}
                  </button>
                ))}
              </div>
            </div>
          )}

          {rooms.length > 0 && (
            <div class="nx-rm-form">
              <b>{t("近期协作室")}</b>
              {rooms.slice(0, 8).map((rm) => (
                <button
                  key={rm.id}
                  type="button"
                  class="nx-rm-wall-card"
                  data-needs={rm.status === "ready_to_deliver" || rm.status === "halted" ? "true" : undefined}
                  onClick={() => navigate({ item: `room:${rm.id}`, turn: null })}
                >
                  <div class="nx-rm-wall-hd">
                    <span class="nx-chip">{rm.project}</span>
                    <span>{statusLabel(rm.status)}</span>
                    <span class="nx-spacer" />
                    <span class="mono">{formatTime(rm.updatedAt, "short")}</span>
                  </div>
                  <div class="nx-rm-wall-title">{rm.title}</div>
                  {rm.summary && <div class="nx-rm-wall-sum">{rm.summary}</div>}
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}

function RoomsLabDisabled() {
  return (
    <section class="nx-rm" data-lab-disabled="rooms">
      <header class="nx-rm-hd">
        <BackButton />
        <h1 class="nx-rm-title">{t("协作室")}</h1>
      </header>
      <div class="nx-rm-body">
        <div class="nx-rm-col">
          <div class="nx-rm-form">
            <b>{t("协作室当前未开启")}</b>
            <div class="nx-dim">
              {t("「协作室」属于实验室功能，默认关闭。已有协作室记录仍完整保留，在「设置 → 实验室」开启后即可恢复入口并继续。")}
            </div>
            <div class="nx-rm-row">
              <button
                type="button"
                class="nx-btn primary"
                data-act="goto-labs"
                onClick={() => navigate({ tab: "settings", item: "labs", field: "/labs/rooms" })}
              >
                {t("前往实验室开启")}
              </button>
              <button
                type="button"
                class="nx-btn"
                data-act="back-to-work"
                onClick={() => navigate({ tab: "work", item: "assistant", turn: null })}
              >
                {t("返回工作台")}
              </button>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}

export function RoomPane({ itemId }: { itemId: string }) {
  if (!labsReady()) {
    return (
      <section class="nx-rm">
        <div class="nx-rm-body">
          <div class="nx-rm-col">
            <div class="nx-state" data-state="loading">{t("正在读取状态…")}</div>
          </div>
        </div>
      </section>
    );
  }
  if (!roomsLabEnabled()) return <RoomsLabDisabled />;
  if (itemId === "new:workflow") return <WorkflowInbox />;
  if (itemId === "new:room") return <NewRoomForm />;
  const roomId = itemId.startsWith("room:") ? itemId.slice("room:".length) : itemId;
  return <RoomView key={roomId} roomId={roomId} />;
}
