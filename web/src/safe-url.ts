/** 外部可控 URL 只放行 http(s)（同旧 web/app.js safeUrl；独立小模块避免主壳因 safeUrl 拉进整份 markdown 渲染器） */
export function safeUrl(u: unknown): string {
  const s = String(u || "").trim();
  return /^https?:\/\//i.test(s) ? s : "";
}
