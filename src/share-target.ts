// 这个纯函数也内联到私密分享的固定脚本中。保持自包含，不能依赖模块作用域或 Node API。
// 沙箱消息和登录回跳都不可信，只允许当前实例的私密分享与历史入口，不承接任意 next URL。
export function privateShareTarget(raw: unknown, origin: string, publicOrigin?: string): string | null {
  if (typeof raw !== "string" || raw.length > 8192) return null;
  try {
    const url = new URL(raw, origin);
    if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password
      || (url.origin !== origin && url.origin !== publicOrigin)) return null;
    const path = url.pathname;
    if (!/^\/share\/(?:(?:private|auth)\/)?[A-Za-z0-9_-]{20,64}(?:\/|$)/.test(path)) return null;
    // 禁止带签名的资源路径、二次解码和代理可能重新解释的路径分隔符。
    if (/%(?:25|2f|5c)/i.test(path) || /\/(?:~[ap]\/|\.{1,2}(?:\/|$)|\/)|[\\\x00-\x1f]/.test(decodeURIComponent(path))) return null;
    const reserved = /^(?:preview|token|passcode|code|pwd|password)$/i;
    for (const k of [...url.searchParams.keys()]) if (reserved.test(k)) url.searchParams.delete(k);
    const hash = url.hash;
    const sensitive = [...new URLSearchParams(hash.slice(1)).keys()].some(k => reserved.test(k));
    return path + url.search + (sensitive ? "" : hash);
  } catch {
    return null;
  }
}
