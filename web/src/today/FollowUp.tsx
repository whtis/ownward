// 有上下文的跟进先让本人核对文字。报警续在原线程，PR / 独立任务新开一条。
import { useRef, useState } from "preact/hooks";
import { mutationId } from "../api.ts";
import { t } from "../i18n.ts";
import { sendToAssistant } from "../work/actions.ts";

export function FollowUp({ label, prompt, thread }: { label: string; prompt: string; thread?: string }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState(prompt);
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const attempt = useRef<{ id: string; text: string } | null>(null);
  const submit = async () => {
    if (busy || !text.trim()) return;
    if (attempt.current?.text !== text) attempt.current = { id: mutationId(), text };
    setBusy(true);
    try {
      const result = await sendToAssistant(text.trim(), attempt.current.id, [], thread);
      if (result.ok) setSent(true);
    } finally { setBusy(false); }
  };
  if (sent) return <span role="status">{t("已发给主助手")}</span>;
  if (!open) return <button type="button" class="nx-btn sm" onClick={() => setOpen(true)}>{label}</button>;
  return <div class="nx-td-follow">
    <textarea class="nx-td-edit" aria-label={t("跟进内容")} disabled={busy} rows={3} value={text} onInput={(e) => setText(e.currentTarget.value)} />
    <div class="nx-td-acts">
      <button type="button" class="nx-btn sm primary" disabled={busy || !text.trim()} onClick={submit}>{t("确认发给主助手")}</button>
      <button type="button" class="nx-btn sm ghost" disabled={busy} onClick={() => setOpen(false)}>{t("取消")}</button>
    </div>
  </div>;
}
