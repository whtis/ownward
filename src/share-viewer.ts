// 私密分享的可信页面只渲染固定模板。分享正文永远走第二次鉴权，在 opaque origin 的 iframe 中运行。
import { createHash } from "crypto";
import { BRAND_FAVICON_LINK_TAG } from "./brand-icon.ts";
import { privateShareTarget } from "./share-target.ts";

const target = `const shareTarget = ${privateShareTarget.toString()};`;

function policy(script: string, extra: string): string {
  const hash = createHash("sha256").update(script).digest("base64");
  return `default-src 'none'; script-src 'sha256-${hash}'; style-src 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; ${extra}`;
}

// 在沙箱中只转交真实点击的本站私密分享链接。页内锚点和下载保持浏览器行为。
// 这段代码和分享正文一样不可信，父页面必须从头验证消息。
export function privateShareBridge(publicOrigin?: string): string {
  return `<script>(function(){
if (parent === window || !navigator.userActivation) return;
${target}
const publicOrigin = ${JSON.stringify(publicOrigin || "").replaceAll("<", "\\u003c")};
function follow(e) {
  if (!e.isTrusted || e.defaultPrevented || e.altKey || e.button !== (e.type === "click" ? 0 : 1)) return;
  const a = e.target.closest?.("a[href]");
  if (!(a instanceof HTMLAnchorElement) || a.hasAttribute("download")) return;
  const href = a.getAttribute("href").trim();
  if (!href || href.startsWith("#")) return;
  // 目录型分享的 <base> 带资源签名。只还原本目录的子页，签名不传出沙箱。
  let to;
  try { to = new URL(a.href); } catch { return; }
  const base = new URL(document.baseURI);
  const prefix = base.pathname.match(/^(\\/share\\/private\\/[\\w-]+\\/)~a\\/[\\w.-]+\\//);
  if (prefix && to.origin === location.origin && to.pathname.startsWith(prefix[0])) {
    to.pathname = prefix[1] + to.pathname.slice(prefix[0].length);
  }
  const path = shareTarget(to.href, location.origin, publicOrigin);
  if (!path) {
    // 外站和其他分享不允许被嵌入。让沙箱自己打开，绝不把任意 URL 交给父窗口。
    if (/^https?:$/.test(to.protocol) && (to.origin !== location.origin || /^\\/share\\/(?:link|code)\\//.test(to.pathname))
        && (!a.target || a.target === "_self")) {
      a.target = "_blank";
      a.relList.add("noopener", "noreferrer");
    }
    return;
  }
  e.preventDefault();
  parent.postMessage({type:"ownward:open-private-share",path}, location.origin);
}
document.addEventListener("click", follow);
document.addEventListener("auxclick", follow);
})();</script>`;
}

// 从旧分享页或浏览器菜单打开的窗口可能继承沙箱。即使地址相同，窗口仍是 opaque origin，
// 不能用 Cookie，也收不到 form 的 submit 事件。只提供核过的原链接，绝不在这里收取令牌。
const recoveryScript = `
function needsFreshTab(path) {
  if (window === top && self.origin === location.origin) return false;
  const main = document.createElement("main");
  document.title = "请在新标签页打开 · Ownward";
  main.innerHTML = '<h1>请在新标签页打开</h1>'
    + '<p>当前标签页受浏览器限制，无法使用工作台登录状态。请复制下方链接，手动新建标签页，粘贴到地址栏打开。</p>'
    + '<textarea readonly rows="3" aria-label="链接" style="width:100%;resize:vertical"></textarea>'
    + '<button type="button">复制链接</button><p class="foot" role="status"></p>';
  document.body.className = "";
  document.body.replaceChildren(main);
  const field = main.querySelector("textarea");
  field.value = location.origin + (path || "/");
  field.onclick = () => field.select();
  main.querySelector("button").onclick = async () => {
    field.select();
    let copied = false;
    try {
      await navigator.clipboard.writeText(field.value);
      copied = true;
    } catch {
      // 沙箱通常也拒绝 Clipboard API，仍允许用户主动复制选区。
      try { copied = document.execCommand("copy"); } catch {}
    }
    main.querySelector("[role=status]").textContent = copied
      ? "链接已复制，请新建标签页后粘贴打开。" : "链接已选中，请手动复制。";
  };
  return true;
}`;

const viewerScript = `(function(){
${recoveryScript}
${target}
if (needsFreshTab(shareTarget(location.href, location.origin))) return;
const frame = document.querySelector("iframe");
function show() {
  const path = shareTarget(location.href, location.origin) || location.pathname;
  const url = new URL(path, location.origin);
  url.searchParams.set("preview", "1");
  frame.src = url.href;
}
show();
addEventListener("hashchange", show);
addEventListener("message", e => {
  if (e.source !== frame.contentWindow || e.origin !== "null" || !navigator.userActivation?.isActive
      || e.data?.type !== "ownward:open-private-share") return;
  const path = shareTarget(e.data.path, location.origin);
  if (path) window.open(path, "_blank", "noopener,noreferrer");
});
})();`;

export function privateShareViewer(title: string, head: boolean, css = ""): Response {
  const escaped = title.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escaped}</title>${BRAND_FAVICON_LINK_TAG}
<style>${css}html,body.viewer,iframe{margin:0;padding:0;border:0;width:100%;height:100%;display:block}</style></head>
<body class="viewer"><iframe title="私密分享" referrerpolicy="no-referrer" sandbox="allow-scripts allow-popups allow-downloads allow-modals"></iframe>
<noscript>请启用 JavaScript 查看私密分享。</noscript><script>${viewerScript}</script></body></html>`;
  return new Response(head ? null : html, { headers: {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy": policy(viewerScript, "frame-src 'self'"),
    "Cache-Control": "private, no-store",
    "X-Robots-Tag": "noindex, nofollow",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
  } });
}

// 回跳路径只存在于 fragment 中，不传给登录接口。已经登录但首次从站外进入时，先同源检查一次。
export const privateGateScript = `(function(){
${target}
${recoveryScript}
const path = shareTarget(location.href, location.origin);
if (needsFreshTab(path) || !path) return;
const link = document.getElementById("share-login");
link.href = "/auth/share#" + encodeURIComponent(path);
if (link.hasAttribute("data-resume")) {
  fetch("/auth/share", {method:"HEAD",redirect:"error"}).then(r => {
    // 同一地址带锚点时直接 replace 只会在 401 页内定位，不会重新发起鉴权请求。
    if (r.status === 204) location.replace(link.href);
  }).catch(() => {});
}
})();`;

export const privateGatePolicy = policy(privateGateScript, "connect-src 'self'");

// 只有工作台登录页接受本人凭据。复用 /api/auth/session 的校验、退避与 HttpOnly Cookie 签发。
const loginScript = `(function(){
${target}
${recoveryScript}
let path;
try { path = shareTarget(decodeURIComponent(location.hash.slice(1)), location.origin); } catch {}
if (needsFreshTab(path)) return;
const form = document.querySelector("form");
if (!form) { location.replace(path || "/"); return; }
const input = form.querySelector("input"), error = document.getElementById("error");
const button = form.querySelector("button");
form.addEventListener("submit", async e => {
  e.preventDefault();
  if (button.disabled) return;
  const token = input.value.trim();
  if (!token) { error.textContent = "请输入工作台访问令牌。"; input.focus(); return; }
  error.textContent = "";
  button.disabled = input.disabled = true;
  button.textContent = "正在登录…";
  input.value = "";
  try {
    const response = await fetch("/api/auth/session", {method:"POST",redirect:"error",signal:globalThis.AbortSignal?.timeout?.(15000),
      headers:{Authorization:"Bearer " + token, Accept:"application/json"}});
    if (response.ok && (await response.json()).authenticated) { location.replace(path || "/"); return; }
    error.textContent = response.status === 429 ? "尝试次数过多，请稍后再试。" : "登录失败，请检查访问令牌。";
  } catch { error.textContent = "连接工作台失败，请重试。"; }
  button.disabled = input.disabled = false;
  button.textContent = "登录并返回";
  input.focus();
});
form.hidden = false;
input.disabled = false;
input.focus();
})();`;

export function shareLoginResponse(authed: boolean, head: boolean, css: string): Response {
  const headers = {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy": policy(loginScript, "connect-src 'self'"),
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "DENY",
  };
  if (head) return new Response(null, { status: authed ? 204 : 401, headers });
  const content = authed ? "<p>正在返回分享页…</p>" : `<noscript>请启用 JavaScript 后重新打开工作台登录页。</noscript><form hidden>
<h1>登录 Ownward 工作台</h1><p>仅限工作台本人。登录后将返回原分享页。</p>
<label>工作台访问令牌<input type="password" required disabled autocomplete="off"></label>
<p id="error" role="alert"></p><button type="submit">登录并返回</button></form>`;
  return new Response(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>登录工作台 · Ownward</title>
${BRAND_FAVICON_LINK_TAG}<style>${css}</style></head><body><main>${content}</main>
<script>${loginScript}</script></body></html>`, {status: authed ? 200 : 401, headers});
}
