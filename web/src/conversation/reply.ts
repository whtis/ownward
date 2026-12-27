export type MessageQuote = { messageId: string; role: "user" | "assistant"; text: string };
export type ReplyDraft = { quote: MessageQuote; clipped: boolean };

/** 与服务端约定 4000 个 UTF-16 码元。截断的提示只展示，不能改写引文。 */
export function replyDraft(source: MessageQuote): ReplyDraft {
  const full = source.text.trim();
  const text = full.slice(0, 4000).replace(/[\uD800-\uDBFF]$/, "");
  return { quote: { ...source, text }, clipped: text.length < full.length };
}
