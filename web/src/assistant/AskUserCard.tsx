// ask_user 卡：Ownward 主会话派活前一次问清的几道题（src/ask-ledger.ts）。每题一个标题 + 选项按钮（推荐项带「推荐」、说明一行灰字），
// 多选题可多选；推荐项预先选上，多数时候直接点「提交」。提交 = 以你的身份给主助手发一句「问题 → 选择」（AssistantView 的 onSubmit，
// 带卡 id，服务端按 id 幂等）；也可以不点卡、在输入框里直接打字回答，卡照样留着能点。提交过就只读，显示选了什么。
// 由 AssistantView 按需 import()：单独一个 chunk，main.js 不涨（verify.sh 第 6 步预算）。
import { useState } from "preact/hooks";
import { lang, t } from "../i18n.ts";
import { formatTime } from "../time.ts";
import type { AskPick, AssistantAskUser } from "../types.ts";
import { askAnswerText, askComplete, askInitialPicks, askPickList, askToggle } from "./ask-model.ts";

export function AskUserCard({ card, onSubmit }: { card: AssistantAskUser; onSubmit: (text: string, picks: AskPick[]) => Promise<boolean> }) {
  const [picks, setPicks] = useState<Record<string, string[]>>(() => askInitialPicks(card));
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState(false);
  const done = card.answer;
  // 提交过：显示当时选的（服务端投影的 answer）；刚提交、还没轮询到的那一两秒按本地选的画、键都锁住
  const shown: Record<string, readonly string[]> = done ? Object.fromEntries(done.picks.map((p) => [p.id, p.labels])) : picks;
  const locked = !!done || sent || sending;
  const submit = async () => {
    if (locked || !askComplete(card, picks)) return;
    setSending(true);
    const list = askPickList(card, picks);
    const ok = await onSubmit(askAnswerText(card, list, t, lang === "en" ? ", " : "、"), list).catch(() => false);
    setSending(false);
    if (ok) setSent(true);
  };
  return (
    <div class="nx-as-q" data-answered={done || sent ? "true" : undefined}>
      <div class="nx-as-q-h">{done ? <>{t("已回答")} <span class="mono">{formatTime(done.ts, "short")}</span></> : t("开工前需要你定")}</div>
      {card.questions.map((q) => {
        const cur = shown[q.id] || [];
        return (
          <fieldset key={q.id} class="nx-as-q-item">
            <legend class="nx-as-q-t">
              {q.header && <span class="nx-chip">{q.header}</span>}
              <span>{q.question}</span>
              {q.multiSelect && <span class="nx-dim">{t("可多选")}</span>}
            </legend>
            <div class="nx-as-q-opts" role="group" aria-label={q.header || q.question}>
              {q.options.map((o) => {
                const on = cur.includes(o.label);
                return (
                  <button key={o.label} type="button" class="nx-as-q-opt" aria-pressed={on} disabled={locked} data-on={on ? "true" : undefined}
                    onClick={() => setPicks({ ...picks, [q.id]: askToggle(q, picks[q.id] || [], o.label) })}>
                    <span class="nx-as-q-l"><b>{o.label}</b>{o.recommended && <span class="nx-as-q-rec">{t("推荐")}</span>}</span>
                    <span class="nx-as-q-d">{o.description}</span>
                  </button>
                );
              })}
            </div>
            {done && !cur.length && <div class="nx-dim nx-as-q-none">{t("没选，按默认")}</div>}
          </fieldset>
        );
      })}
      {!done && (
        <div class="nx-as-foot">
          <button type="button" class="nx-btn sm" data-act="submit" disabled={locked || !askComplete(card, picks)} onClick={() => void submit()}>{t(sending ? "正在提交…" : sent ? "已提交" : "提交")}</button>
          <span class="nx-dim">{t("也可以直接在下面打字回答")}</span>
        </div>
      )}
    </div>
  );
}
