import { createContext, type ComponentChildren } from "preact";
import { useContext, useMemo } from "preact/hooks";
import { signal } from "@preact/signals";
import { splitUserText } from "../conversation/md.ts";
import { replyDraft, type MessageQuote, type ReplyDraft } from "../conversation/reply.ts";
import { t } from "../i18n.ts";

// 引用随当前事项的草稿走，不把被引消息写进 localStorage 或 ↑ 输入历史。
const drafts = signal(new Map<string, ReplyDraft>());
function save(key: string, draft?: ReplyDraft) {
  const next = new Map(drafts.peek());
  if (draft) next.set(key, draft); else next.delete(key);
  drafts.value = next;
}

type Target = { scope: string; enabled: boolean; focus: () => void };
const Context = createContext<Target | null>(null);
export function ReplyScope({ scope, enabled, focus, children }: Target & { children: ComponentChildren }) {
  const target = useMemo(() => ({ scope, enabled, focus }), [scope, enabled, focus]);
  return <Context.Provider value={target}>{children}</Context.Provider>;
}

export function useReplyDraft() {
  const target = useContext(Context);
  if (!target) return;
  const { scope, enabled } = target;
  return {
    draft: drafts.value.get(scope),
    enabled,
    clear: () => save(scope),
    hasDraft: () => drafts.peek().has(scope),
    restore: (draft: ReplyDraft) => save(scope, draft),
  };
}

export function useQuoteAction() {
  const target = useContext(Context);
  if (!target?.enabled) return;
  return (quote: MessageQuote) => {
    save(target.scope, replyDraft(quote));
    target.focus();
  };
}

export function QuoteButton({ messageId, role, text }: { messageId?: string; role: MessageQuote["role"]; text?: string }) {
  const select = useQuoteAction();
  if (!select || !messageId || !text) return null;
  const body = role === "user" ? splitUserText(text).body : text;
  if (!body.trim()) return null;
  return <button type="button" class="nx-link nx-quote-action" data-act="quote-message" data-quote-id={messageId}
    onClick={() => select({ messageId, role, text: body })}>{t("引用")}</button>;
}

export function QuotePreview({ quote, clipped, cancel }: { quote: MessageQuote; clipped?: boolean; cancel?: () => void }) {
  return <div class="nx-quote" role={cancel ? "status" : undefined}>
    <b>{t(quote.role === "user" ? "引用 · 我" : "引用 · 助手")}</b>
    <span title={quote.text}>{quote.text}</span>
    {clipped && <small>{t("已截短")}</small>}
    {cancel && <button type="button" class="nx-btn sm ghost" data-act="cancel-quote" aria-label={t("取消引用")} onClick={cancel}>✕</button>}
  </div>;
}
