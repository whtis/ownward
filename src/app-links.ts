// 移动端 App 的 URL scheme 深链（V3 M2）。iOS / Android 按这里的格式注册 ownward:// scheme，
// Web 和移动端以后也按它解析——格式定了就别改，改了已经发出去的飞书卡片上的按钮全部失效。
//   一件事：ownward://item/<taskId>?view=chat
//   一条审批：ownward://decision/<decisionId>（decisionId = `${taskId}:${requestId}`）
//   今日：ownward://today
// id 一律 encodeURIComponent：decisionId 里的冒号、中文 taskId 原样拼进 path 会被各端 URL 解析器各自理解。
// 纯函数、不读配置：开关（notify.appLinks）由调用方（lark-cards）判断。

export type AppLinkKind = "item" | "decision" | "today";

export const APP_SCHEME = "ownward";

export function appLink(kind: "today"): string;
export function appLink(kind: "item" | "decision", id: string): string;
export function appLink(kind: AppLinkKind, id?: string): string {
  if (kind === "today") return `${APP_SCHEME}://today`;
  // 空 id 拼出来的 ownward://item/ 在 App 里只会打开一个找不到的页面——宁可让调用方当场炸
  if (!id) throw new Error(`appLink(${kind}) 需要 id`);
  const enc = encodeURIComponent(id);
  return kind === "item" ? `${APP_SCHEME}://item/${enc}?view=chat` : `${APP_SCHEME}://decision/${enc}`;
}

/** 报告草稿深链：直接打开 App 今日页并弹出对应草稿审阅面板；旧版本 App 忽略 query 仍能正常落到今日页 */
export function reportDraftAppLink(jobId: string, date: string): string {
  if (!jobId || !date) throw new Error("reportDraftAppLink 需要 jobId 和 date");
  return `${APP_SCHEME}://today?draft=${encodeURIComponent(`${jobId}:${date}`)}`;
}

/** 从一条工作台链接推出对应的 App 深链：`session=<id>` / `item=<id>` → item，`tab=today` → today（带 draft 则透传），其余 null。
 *  base = 工作台根地址（util.workbenchUrl("/")）：只认指向工作台的链接，入会 / 文档链接里碰巧带 session= 的不算。 */
export function appLinkForWorkbenchUrl(url: string, base: string): string | null {
  if (!base || !url.startsWith(base)) return null;
  let u: URL;
  try { u = new URL(url); } catch { return null; }
  const id = u.searchParams.get("item") || u.searchParams.get("session");
  if (id) return appLink("item", id);
  const threadId = (u.searchParams.get("threadId") || "").trim();
  if (threadId) return appLink("item", `as:${threadId}`);
  const roomId = (u.searchParams.get("roomId") || "").trim();
  if (roomId) return appLink("item", `room:${roomId}`);
  if (u.searchParams.get("tab") === "today") {
    const draft = (u.searchParams.get("draft") || "").trim();
    if (draft) return `${APP_SCHEME}://today?draft=${encodeURIComponent(draft)}`;
    return appLink("today");
  }
  return null;
}
