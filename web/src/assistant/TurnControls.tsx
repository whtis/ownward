import { useEffect, useRef, useState } from "preact/hooks";
import { postResult } from "../api.ts";
import { t } from "../i18n.ts";
import { refreshPending } from "../state/decisions.ts";
import { toast } from "../state/toast.ts";
import { refreshWork } from "../state/work.ts";
import { formatTime } from "../time.ts";
import type { AssistantControlRequest, AssistantState, AssistantTurnControl } from "../types.ts";
import { refreshAssistant } from "./store.ts";
import { activeTurnHeadline, activeTurnMeta, queuedTurnLabel, stepRowVerb } from "./turn-progress.ts";

const WAIT_RETRY_MS = 5_000;

export function TurnControls({ state, control, hasDecision }: { state: AssistantState; control: AssistantTurnControl; hasDecision: boolean }) {
  const { active, queued, stalled } = control;
  const [confirmId, setConfirmId] = useState<string>();
  const [stopId, setStopId] = useState<string>();
  const [pending, setPending] = useState(false);
  const [checkedKey, setCheckedKey] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const [stepsOpen, setStepsOpen] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const posting = useRef(false);
  const waitKey = active?.waiting && stopId !== active.commandId && !hasDecision
    ? `${active.commandId}:${active.sessionId || ""}`
    : "";
  const activeTickKey = active?.commandId || queued[0]?.queueId;
  useEffect(() => {
    if (!activeTickKey) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [activeTickKey]);
  useEffect(() => {
    setStepsOpen(false);
  }, [active?.commandId]);
  useEffect(() => {
    if (!waitKey) { setCheckedKey(""); return; }
    let dead = false;
    void refreshPending().finally(() => { if (!dead) setCheckedKey(waitKey); });
    const timer = setInterval(() => {
      void refreshPending();
      void refreshAssistant();
    }, WAIT_RETRY_MS);
    return () => { dead = true; clearInterval(timer); };
  }, [waitKey]);
  const missingDecision = !!waitKey && checkedKey === waitKey;
  const retrySync = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      await Promise.all([refreshPending(), refreshAssistant()]);
    } finally {
      setRefreshing(false);
    }
  };
  const mutate = async (request: AssistantControlRequest) => {
    if (posting.current) return;
    posting.current = true;
    setPending(true);
    try {
      const result = await postResult<{ msg?: string }>("/api/assistant/control", request);
      if (result.ok && request.action === "stop") setStopId(request.target);
      setConfirmId(undefined);
      toast(t(result.msg || (result.ok ? "已处理" : "没办成")), result.ok ? "info" : "bad");
      await refreshAssistant();
      void refreshWork();
    } finally {
      posting.current = false;
      setPending(false);
    }
  };
  const stopping = !!active && stopId === active.commandId;
  const headline = active ? activeTurnHeadline(active, stopping, t) : null;
  const meta = active ? activeTurnMeta(active, now, t) : null;
  const metaParts = meta ? [meta.elapsed, meta.steps, meta.heartbeat].filter(Boolean) : [];
  const recentSteps = active?.recentSteps ?? [];
  const progress = active?.partial || active?.lastProgress;
  return <>
    {active && headline && meta && <div
      class="nx-composer-notice nx-as-turn"
      data-kind="active-turn"
      data-phase={active.waiting ? "waiting" : active.runningTools?.length ? "tool" : active.phase || "starting"}
      data-missing-decision={missingDecision ? "true" : undefined}
    >
      <div class="nx-as-turn-row">
        <span class="nx-composer-notice-text">
          <span class="nx-as-turn-head" role="status">
            <span class="nx-as-turn-dot" data-state={active.waiting ? "ask" : "run"} aria-hidden="true" />
            <b>{headline.title}</b>
            {headline.detail && <span class="nx-as-turn-detail mono" title={headline.detail}>{headline.detail}</span>}
          </span>
          {missingDecision && <span>{t("审批卡尚未就绪（正在判定或同步延迟），可刷新同步或停止本轮")}</span>}
          {(metaParts.length > 0 || meta.errors || meta.context) && (
            <span class="nx-as-turn-meta">
              {metaParts.map((part, i) => (
                <span key={i} class={meta.heartbeatQuiet && part === meta.heartbeat ? "nx-as-turn-quiet" : undefined}>
                  {i > 0 && <span class="nx-as-meta-sep" aria-hidden="true">·</span>}
                  {part}
                </span>
              ))}
              {meta.errors && (
                <span class="nx-as-turn-err">
                  {metaParts.length > 0 && <span class="nx-as-meta-sep" aria-hidden="true">·</span>}
                  {meta.errors}
                </span>
              )}
              {meta.context && (
                <span class="nx-as-turn-ctx mono">
                  {(metaParts.length > 0 || meta.errors) && <span class="nx-as-meta-sep" aria-hidden="true">·</span>}
                  {meta.context}
                </span>
              )}
            </span>
          )}
        </span>
        <span class="nx-composer-notice-actions">
          {missingDecision && <button type="button" class="nx-btn sm ghost" disabled={pending || refreshing}
            onClick={() => void retrySync()}>{t(refreshing ? "正在刷新…" : "刷新审批")}</button>}
          <button type="button" class="nx-btn sm danger" disabled={pending || stopping}
            onClick={() => void mutate({ action: "stop", target: active.commandId })}>{t("停止本轮")}</button>
        </span>
      </div>
      {progress && (
        <div class="nx-as-turn-partial" title={progress}>{progress}</div>
      )}
      {recentSteps.length > 0 && (
        <div class="nx-as-turn-trail">
          <button
            type="button"
            class="nx-as-turn-toggle"
            data-act="toggle-turn-steps"
            aria-expanded={stepsOpen}
            onClick={() => setStepsOpen((open) => !open)}
          >
            <span class="nx-as-turn-chev" data-open={stepsOpen ? "true" : undefined} aria-hidden="true">›</span>
            <span>{stepsOpen ? t("收起过程") : t("查看本轮过程（{0} 步）", active.stepCount ?? recentSteps.length)}</span>
            {!stepsOpen && meta.errors && <span class="nx-as-turn-err">· {meta.errors}</span>}
          </button>
          {stepsOpen && (
            <ul class="nx-as-turn-steps">
              {recentSteps.map((step, i) => (
                <li key={`${step.at}-${step.tool}-${i}`} class="nx-as-turn-step" data-error={step.error ? "true" : undefined}>
                  <span class="nx-as-turn-verb" title={step.tool}>{stepRowVerb(step, t)}</span>
                  <span class="nx-as-turn-path mono" title={step.detail || step.tool}>{step.detail || step.tool}</span>
                  {step.error && <span class="nx-as-turn-err">{t("出错")}</span>}
                  <span class="nx-as-turn-time mono">{formatTime(step.at, "time")}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>}
    {queued.length > 0 && <div class="nx-as-queue">
      {active && !state.breaker && !stalled && <span class="nx-as-queue-hint">{t("本轮结束后自动依次处理")}</span>}
      <div class="nx-as-queue-list">
        {queued.map(({ queueId, messageId }) => {
          const message = state.messages.find((m) => m.id === messageId);
          const text = message?.text.trim();
          return <div key={queueId} class="nx-composer-notice" data-kind="queued-turn">
            <span class="nx-composer-notice-text">
              <b>{queuedTurnLabel(message?.ts, now, t)}</b>
              {text && <span title={text}>{text.slice(0, 80)}{text.length > 80 && "…"}</span>}
            </span>
            <button type="button" class="nx-btn sm ghost" disabled={pending}
              onClick={() => void mutate({ action: "withdraw", target: queueId })}>{t("撤回排队消息")}</button>
          </div>;
        })}
      </div>
    </div>}
    {stalled && <div class="nx-composer-notice" data-kind="stalled-turn">
      <span class="nx-composer-notice-text" role="status">
        <b>{t("有一轮卡在等待结果")}</b>
        {confirmId === stalled.commandId && <span>{t("结束等待会保留会话记录，但这轮可能执行过。请先核对结果再重发。")}</span>}
      </span>
      {confirmId === stalled.commandId ? <span class="nx-composer-notice-actions">
        <button type="button" class="nx-btn sm ghost" disabled={pending} onClick={() => setConfirmId(undefined)}>{t("取消")}</button>
        <button type="button" class="nx-btn sm" disabled={pending}
          onClick={() => void mutate({ action: "resolve", target: stalled.commandId, confirm: "MARK_UNKNOWN_OUTCOME" })}>{t("确认结束等待")}</button>
      </span> : <button type="button" class="nx-btn sm" disabled={pending} onClick={() => setConfirmId(stalled.commandId)}>{t("结束等待")}</button>}
    </div>}
  </>;
}
