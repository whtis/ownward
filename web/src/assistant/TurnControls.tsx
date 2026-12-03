import { useEffect, useRef, useState } from "preact/hooks";
import { postResult } from "../api.ts";
import { t } from "../i18n.ts";
import { decisionsFor, refreshPending } from "../state/decisions.ts";
import { toast } from "../state/toast.ts";
import { refreshWork } from "../state/work.ts";
import type { AssistantControlRequest, AssistantState, AssistantTurnControl } from "../types.ts";
import { refreshAssistant } from "./store.ts";

const WAIT_RETRY_MS = 5_000;

export function TurnControls({ state, control }: { state: AssistantState; control: AssistantTurnControl }) {
  const { active, queued, stalled } = control;
  const [confirmId, setConfirmId] = useState<string>();
  const [stopId, setStopId] = useState<string>();
  const [pending, setPending] = useState(false);
  const [checkedKey, setCheckedKey] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const posting = useRef(false);
  const hasDecision = !!active?.sessionId && decisionsFor(active.sessionId).length > 0;
  const waitKey = active?.waiting && stopId !== active.commandId && !hasDecision
    ? `${active.commandId}:${active.sessionId || ""}`
    : "";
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
  return <>
    {active && <div class="nx-composer-notice" data-kind="active-turn" data-missing-decision={missingDecision ? "true" : undefined}>
      <span class="nx-composer-notice-text" role="status">
        <b>{t(stopId === active.commandId ? "正在停止本轮…" : active.waiting ? "本轮等待你决定" : "本轮正在处理")}</b>
        {missingDecision && <span>{t("审批卡尚未就绪（正在判定或同步延迟），可刷新同步或停止本轮")}</span>}
      </span>
      <span class="nx-composer-notice-actions">
        {missingDecision && <button type="button" class="nx-btn sm ghost" disabled={pending || refreshing}
          onClick={() => void retrySync()}>{t(refreshing ? "正在刷新…" : "刷新审批")}</button>}
        <button type="button" class="nx-btn sm danger" disabled={pending || stopId === active.commandId}
          onClick={() => void mutate({ action: "stop", target: active.commandId })}>{t("停止本轮")}</button>
      </span>
    </div>}
    {queued.map(({ queueId, messageId }) => {
      const text = state.messages.find((m) => m.id === messageId)?.text.trim();
      return <div key={queueId} class="nx-composer-notice" data-kind="queued-turn">
        <span class="nx-composer-notice-text"><b>{t("消息排队中")}</b>{text && <span>{text.length > 80 ? `${text.slice(0, 80)}…` : text}</span>}</span>
        <button type="button" class="nx-btn sm ghost" disabled={pending}
          onClick={() => void mutate({ action: "withdraw", target: queueId })}>{t("撤回排队消息")}</button>
      </div>;
    })}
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
