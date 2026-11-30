// ask_user / AskUserQuestion 问题卡：主助手派活前确认（src/ask-ledger.ts）与会话内结构化提问（src/ask-questions.ts）共用。
// 每题一个标题 + 选项按钮（推荐项带「推荐」、说明一行灰字），多选题可多选；推荐项预先选上，多数时候直接点「提交」。
// 提交 = 以你的身份发一句结构化「问题 → 选择」；也可以不点卡、在输入框里直接打字回答。已作答或只读旁观时锁为只读态。
// 由 AssistantView / ChatView / ObserveView 按需 import()：单独一个 chunk，main.js 不涨（verify.sh 第 6 步预算）。
import { useState } from "preact/hooks";
import { lang, t } from "../i18n.ts";
import { formatTime } from "../time.ts";
import type { AskPick, AssistantAskUser } from "../types.ts";
import { askAnswerText, askComplete, askInitialPicks, askPickList, askToggle, resolveSessionAskAnswer } from "./ask-model.ts";

export function AskUserCard({ card, title = "开工前需要你定", hint = "也可以直接在下面打字回答", readOnly = false, onSubmit }: {
  card: AssistantAskUser;
  title?: string;
  hint?: string;
  readOnly?: boolean;
  onSubmit?: (text: string, picks: AskPick[]) => Promise<boolean>;
}) {
  const [picks, setPicks] = useState<Record<string, string[]>>(() => askInitialPicks(card));
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState(false);
  const done = card.answer;
  // 提交过：显示当时选的（服务端投影或会话消息还原的 answer）；刚提交、还没轮询到的那一两秒按本地选的画、键都锁住；只读态不预选误导
  const shown: Record<string, readonly string[]> = done
    ? Object.fromEntries(done.picks.map((p) => [p.id, p.labels]))
    : readOnly ? {} : picks;
  const locked = !!done || sent || sending || readOnly || !onSubmit;
  const submit = async () => {
    if (locked || !onSubmit || !askComplete(card, picks)) return;
    setSending(true);
    const list = askPickList(card, picks);
    const ok = await onSubmit(askAnswerText(card, list, t, lang === "en" ? ", " : "、"), list).catch(() => false);
    setSending(false);
    if (ok) setSent(true);
  };
  const answeredTime = done?.ts ? formatTime(done.ts, "short") : "";
  return (
    <div class="nx-as-q" data-answered={done || sent || readOnly ? "true" : undefined}>
      <div class="nx-as-q-h">
        {done ? <>{t("已回答")}{answeredTime && <> <span class="mono">{answeredTime}</span></>}</> : t(readOnly ? "待回答" : title)}
      </div>
      <div class="nx-as-q-grid">
      {card.questions.map((q) => {
        const cur = shown[q.id] || [];
        const stack = q.options.some((o) => o.label.length > 22);
        return (
          <fieldset key={q.id} class="nx-as-q-item">
            <legend class="nx-as-q-t">
              {q.header && <span class="nx-chip">{q.header}</span>}
              <span>{q.question}</span>
              {q.multiSelect && <span class="nx-dim">{t("可多选")}</span>}
            </legend>
            <div class="nx-as-q-opts" data-stack={stack ? "true" : undefined} role="group" aria-label={q.header || q.question}>
              {q.options.map((o) => {
                const on = cur.includes(o.label);
                return (
                  <button key={o.label} type="button" class="nx-as-q-opt" aria-pressed={on} disabled={locked} data-on={on ? "true" : undefined}
                    onClick={() => setPicks({ ...picks, [q.id]: askToggle(q, picks[q.id] || [], o.label) })}>
                    <span class="nx-as-q-l"><b>{o.label}</b>{o.recommended && <span class="nx-as-q-rec">{t("推荐")}</span>}</span>
                    {o.description ? <span class="nx-as-q-d">{o.description}</span> : null}
                  </button>
                );
              })}
            </div>
            {done && !done.freeform && !cur.length && <div class="nx-dim nx-as-q-none">{t("没选，按默认")}</div>}
          </fieldset>
        );
      })}
      </div>
      {!done && !readOnly && onSubmit && (
        <div class="nx-as-foot">
          <button type="button" class="nx-btn sm primary" data-act="submit" disabled={locked || !askComplete(card, picks)} onClick={() => void submit()}>{t(sending ? "正在提交…" : sent ? "已提交" : "提交")}</button>
          <span class="nx-dim">{t(hint)}</span>
        </div>
      )}
    </div>
  );
}

/** 会话消息流内的结构化提问卡：自动结合后续消息判定「待作答 / 已作答（含还原选项或自由打字作答）」 */
export function SessionAskCard({ card, msgs, askIndex, readOnly = false, onSubmit }: {
  card: AssistantAskUser;
  msgs: readonly { role: string; name?: string; text?: string; ts?: string }[];
  askIndex: number;
  readOnly?: boolean;
  onSubmit?: (text: string, picks: AskPick[]) => Promise<boolean>;
}) {
  const answer = resolveSessionAskAnswer(card, msgs, askIndex);
  const resolved = answer ? { ...card, answer } : card;
  return <AskUserCard card={resolved} title="需要你确认" readOnly={readOnly} onSubmit={onSubmit} />;
}
