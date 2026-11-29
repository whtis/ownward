// 「用户的决定」信封：agent 下一轮的首条消息最前面那几行（V3 P1.3 决定回传）。
//
// 和角色记忆信封（role-context.ts）同一个拆法：只拼在 Provider 收到的那份输入里，展示侧一律拆掉——
// 会话视图换成一行 system(name=decision)「已告诉 agent：…」，标题 / 搜索 / 旁观认领只取用户自己的话。
// 不用 append-system-prompt 的理由也一样：Runner options 是严格白名单，且活不过 resume。
//
// 用中文方括号当边界而不是尖括号标签：这几行本来就是写给 agent 读的，「【用户的决定】」开头它一眼看得懂；
// 结尾标记让拆信封不靠猜（空行可能出现在用户原话里）。
//
// 本文件零依赖：kernel 投影器、会话扫描（cc-sessions / transcript-history）都要用。
export const DECISIONS_OPEN = "【用户的决定】";
export const DECISIONS_CLOSE = "【/用户的决定】";

/** 一条决定 = 一行：换行压成空格（一行一条，拆的时候按行认），正文里恰好有结尾标记就改掉，免得拆出半截 */
function oneLine(text: string): string {
  return String(text).replace(/\s*\n\s*/g, " ").trim().replaceAll(DECISIONS_CLOSE, "【/用户的决定_】");
}

/** 没有决定就原样返回；有就拼成：开头标记、每条一行「- …」、结尾标记、空行、用户这轮的话 */
export function wrapDecisions(lines: readonly string[], text: string): string {
  const body = lines.map(oneLine).filter(Boolean);
  if (!body.length) return text;
  return `${DECISIONS_OPEN}\n${body.map((l) => `- ${l}`).join("\n")}\n${DECISIONS_CLOSE}\n\n${text}`;
}

/** 不是信封开头 / 信封残缺 → null，调用方原样展示（宁可露出原文也不吞掉用户的话） */
export function splitDecisions(text: string): { lines: string[]; rest: string } | null {
  if (typeof text !== "string" || !text.startsWith(`${DECISIONS_OPEN}\n`)) return null;
  const end = text.indexOf(`\n${DECISIONS_CLOSE}`, DECISIONS_OPEN.length);
  if (end < 0) return null;
  const lines = text.slice(DECISIONS_OPEN.length + 1, end).split("\n").map((l) => l.replace(/^- /, "").trim()).filter(Boolean);
  return { lines, rest: text.slice(end + DECISIONS_CLOSE.length + 1).replace(/^\s+/, "") };
}

/** 会话视图里替代信封的那一行 */
export function decisionsNotice(lines: readonly string[]): string {
  return `已告诉 agent：${lines.join("；")}`;
}
