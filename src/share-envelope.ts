// 任务/续聊会话的已发布 HTML 分享摘要信封（零依赖，供 role-context / kernel / org-main / share 共用）：
// 拼在续聊消息开头告诉模型「本对话/任务已发布过哪些 share_id」，让修改 HTML 时默认原地更新而无额外心智负担；
// 展示侧（KernelSessionService / session-index / work-items）统一经 splitEnvelopes 剥离，不污染用户消息与搜索预览。

export const SHARE_CONTEXT_OPEN = "<ownward-share-context>";
export const SHARE_CONTEXT_CLOSE = "</ownward-share-context>";

export interface ShareContextBrief {
  shareId: string;
  title: string;
  url: string;
  visibility: string;
  visibilityLabel: string;
  revision: number;
}

export function formatShareContextLines(items: readonly ShareContextBrief[]): string[] {
  return items.slice(0, 8).map((s) => {
    const cleanTitle = s.title.replace(/\s+/g, " ").trim().slice(0, 80);
    return `- share_id=${s.shareId} | v${s.revision} | [${s.visibilityLabel}/${s.visibility}] ${cleanTitle} | ${s.url}`;
  });
}

export function wrapShareContext(items: readonly ShareContextBrief[]): string {
  if (!items.length) return "";
  const lines = [
    "本任务/对话已发布的 HTML 分享（修改这些页面时默认调用 publish_share 并传入对应 share_id 原地更新，保持原链接、权限与访问码不变；仅当用户明确要求「另出一版 / 保留旧版 / 单独新链」时才省略 share_id 新建）：",
    ...formatShareContextLines(items),
  ];
  const body = lines.join("\n").replaceAll(SHARE_CONTEXT_CLOSE, "</ownward-share-context_>");
  return `${SHARE_CONTEXT_OPEN}\n${body}\n${SHARE_CONTEXT_CLOSE}\n\n`;
}

export function hasShareContextEnvelope(text: string): boolean {
  return typeof text === "string" && text.includes(`${SHARE_CONTEXT_OPEN}\n`) && text.includes(`\n${SHARE_CONTEXT_CLOSE}`);
}

/** 从消息开头剥离分享上下文信封；不是信封开头或格式不完整时返回 undefined（绝不吞用户正文）。 */
export function stripShareContextEnvelope(text: string): string | undefined {
  if (typeof text !== "string" || !text.startsWith(`${SHARE_CONTEXT_OPEN}\n`)) return undefined;
  const end = text.indexOf(`\n${SHARE_CONTEXT_CLOSE}`, SHARE_CONTEXT_OPEN.length);
  if (end < 0 || end > 16_000) return undefined;
  const after = end + SHARE_CONTEXT_CLOSE.length + 1;
  return text.slice(after).replace(/^\s+/, "");
}

const SHARE_URL_TOKEN_RE = /\/share\/(?:private|link|code|auth)\/([A-Za-z0-9_-]{8,64})(?=[/?#\s"'`<>()[\]{}，。、；：！？）》】]|$)/g;

/** 从用户原始消息里提取显式贴出的 Ownward 分享 token（去重保序，最多 8 个），供新开任务原地更新原分享页。 */
export function extractShareTokensFromText(text: string | undefined): string[] {
  if (typeof text !== "string" || !text.includes("/share/")) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const m of text.matchAll(SHARE_URL_TOKEN_RE)) {
    const token = m[1];
    if (!token || seen.has(token)) continue;
    seen.add(token);
    out.push(token);
    if (out.length >= 8) break;
  }
  return out;
}
