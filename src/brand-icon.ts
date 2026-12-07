// Ownward 柴犬掌柜「阿柴」品牌图标常量与共享页元数据注入（服务端各 HTML 页统一复用，避免多处漂移）。

/** 简化矢量版阿柴 SVG 的 data URI，与 web/public/icon.svg、web/index.html 保持一致 */
export const BRAND_FAVICON_DATA_URI =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64' fill='none'%3E%3Crect width='64' height='64' rx='14' fill='%23161E2A'/%3E%3Cpath d='M13 28L12 11L25 18Z' fill='%23E08631'/%3E%3Cpath d='M51 28L52 11L39 18Z' fill='%23E08631'/%3E%3Cellipse cx='32' cy='34' rx='19.5' ry='17' fill='%23E58D37'/%3E%3Cpath d='M13.5 36C16 32 22 32 26 36C29 33 35 33 38 36C42 32 48 32 50.5 36C49.5 45 42 51 32 51C22 51 14.5 45 13.5 36Z' fill='%23F8F4EC'/%3E%3Cellipse cx='25' cy='25' rx='2.6' ry='1.6' fill='%23F8F4EC'/%3E%3Cellipse cx='39' cy='25' rx='2.6' ry='1.6' fill='%23F8F4EC'/%3E%3Cpath d='M19 19C19 13.5 24.8 10 32 10C39.2 10 45 13.5 45 19H19Z' fill='%233A3F4B'/%3E%3Cpath d='M18 18.5H46C46 20.5 41 21.5 32 21.5C23 21.5 18 20.5 18 18.5Z' fill='%23252932'/%3E%3Ccircle cx='24' cy='30.5' r='2.7' fill='%2318191E'/%3E%3Ccircle cx='40' cy='30.5' r='2.7' fill='%2318191E'/%3E%3Ccircle cx='23.2' cy='29.7' r='0.9' fill='%23FFFFFF'/%3E%3Ccircle cx='39.2' cy='29.7' r='0.9' fill='%23FFFFFF'/%3E%3Cellipse cx='32' cy='36.2' rx='3.2' ry='2.3' fill='%23231F20'/%3E%3Cpath d='M26.5 41.2C28.5 43.2 35.5 43.2 37.5 41.2' stroke='%23231F20' stroke-width='2.2' stroke-linecap='round'/%3E%3Cpath d='M21 49L28 55L32 51L36 55L43 49Z' fill='%23FFFFFF'/%3E%3Cpath d='M44 56C44 52.5 47 50 50.5 50C54 50 57 52.5 57 56H44Z' fill='%23E5A246'/%3E%3Crect x='42.5' y='56' width='16' height='2.6' rx='1.3' fill='%23C47C22'/%3E%3C/svg%3E";

export const BRAND_FAVICON_LINK_TAG = `<link rel="icon" type="image/svg+xml" href="${BRAND_FAVICON_DATA_URI}">`;

/** 远程访问模式下允许免登只读获取的公开品牌静态图标白名单（无任何用户数据，用于令牌页与 /share/{link,auth}/<token>（及旧 /share/<token>）链接预览） */
export const PUBLIC_BRAND_ICON_PATHS: ReadonlySet<string> = new Set([
  "/favicon.ico",
  "/icon.svg",
  "/apple-touch-icon.png",
  "/icon-192.png",
  "/icon-512.png",
]);

function escapeHtmlAttr(s: string): string {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

const HAS_ICON_LINK_RE = /<link\b[^>]*\brel\s*=\s*(?:"(?:shortcut\s+)?icon"|'(?:shortcut\s+)?icon'|(?:shortcut\s+)?icon\b)/i;
const HAS_APPLE_TOUCH_RE = /<link\b[^>]*\brel\s*=\s*(?:"apple-touch-icon"|'apple-touch-icon'|apple-touch-icon\b)/i;
const HAS_OG_TITLE_RE = /<meta\b[^>]*\bproperty\s*=\s*(?:"og:title"|'og:title')/i;
const HAS_OG_IMAGE_RE = /<meta\b[^>]*\bproperty\s*=\s*(?:"og:image"|'og:image')/i;
const HAS_TWITTER_CARD_RE = /<meta\b[^>]*\bname\s*=\s*(?:"twitter:card"|'twitter:card')/i;
const HAS_TWITTER_IMAGE_RE = /<meta\b[^>]*\bname\s*=\s*(?:"twitter:image"|'twitter:image')/i;

/** 为分享 HTML 补齐缺失的品牌 favicon 与 OpenGraph/Twitter 预览元数据（不覆盖页面已显式声明的标签） */
export function injectShareBrandHead(html: string, opts: { title?: string; origin?: string } = {}): string {
  const tags: string[] = [];
  const origin = opts.origin ? opts.origin.replace(/\/+$/, "") : "";
  if (!HAS_ICON_LINK_RE.test(html)) {
    tags.push(BRAND_FAVICON_LINK_TAG);
  }
  if (!HAS_APPLE_TOUCH_RE.test(html)) {
    tags.push(`<link rel="apple-touch-icon" sizes="180x180" href="${origin ? `${escapeHtmlAttr(origin)}/apple-touch-icon.png` : "/apple-touch-icon.png"}">`);
  }
  const title = (opts.title || "").trim();
  if (title && !HAS_OG_TITLE_RE.test(html)) {
    tags.push(`<meta property="og:title" content="${escapeHtmlAttr(title)}">`);
  }
  if (origin) {
    const ogImg = escapeHtmlAttr(`${origin}/icon-512.png`);
    if (!HAS_OG_IMAGE_RE.test(html)) {
      tags.push(`<meta property="og:image" content="${ogImg}">`);
    }
    if (!HAS_TWITTER_CARD_RE.test(html)) {
      tags.push(`<meta name="twitter:card" content="summary">`);
    }
    if (!HAS_TWITTER_IMAGE_RE.test(html)) {
      tags.push(`<meta name="twitter:image" content="${ogImg}">`);
    }
  }
  if (!tags.length) return html;
  const block = `  ${tags.join("\n  ")}\n`;
  if (/<\/head>/i.test(html)) {
    return html.replace(/<\/head>/i, `${block}</head>`);
  }
  if (/<head(?:\s[^>]*)?>/i.test(html)) {
    return html.replace(/<head(?:\s[^>]*)?>/i, (m) => `${m}\n${block}`);
  }
  return html;
}
