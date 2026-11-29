// 分享图的脱敏规则：原样移植自 V2 旧 web 的 share-card.js redact（预期表 test/share-redact-cases.ts，规则 12）。
// 默认开：本机路径（/Users、/home、/root、C:\Users 的个人目录 → ~；macOS 临时目录 /private/var/folders/… → $TMPDIR）
// 与常见密钥形态（sk- / ghp_ / github_pat_ / glpat- / xox* / AKIA / AIza / JWT / 私钥块 / Bearer · Basic / URL 里的口令 /
// Slack webhook / key=value，含带引号带空格的值）。
// 评审 M3 补的：/private/var、/root、C:\Users、前面贴着 _ 的 sk-ant（\b 在 _ 后面不成立）、glpat-、私钥块、Basic、
// postgres://user:pass@host、hooks.slack.com/services、password: "带空格的口令"。
/** 隐去本机路径与常见密钥形态。宁可多遮：分享出去的图收不回来 */
export function redact(s: unknown): string {
  return String(s || "")
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, "••••••")
    .replace(/(?:\/private)?\/var\/folders\/[^/\s'"`)\]]+\/[^/\s'"`)\]]+(?:\/T(?=[/\s'"`)\]]|$))?/g, "$TMPDIR")
    .replace(/(?:\/private\/var\/root|\/root)(?=[/\s'"`)\]]|$)/g, "~")
    .replace(/\b[A-Za-z]:[\\/]+Users[\\/]+[^\\/\s'"`)\]]+/g, "~")
    .replace(/\/(?:Users|home)\/[^/\s'"`)\]]+/g, "~")
    .replace(/(?<![A-Za-z0-9])(?:sk-(?:ant-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,}|xox[abpr]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})\b/g, "••••••")
    .replace(/(hooks\.slack\.com\/services\/)[A-Za-z0-9/_-]+/g, "$1••••••")
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)[^\s@/]+@/gi, "$1••••••@")
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]{12,}=*/g, "$1••••••")
    .replace(/(Basic\s+)[A-Za-z0-9+/]{8,}=*/g, "$1••••••")
    .replace(/((?:api[_-]?key|access[_-]?token|token|secret|password|passwd)["']?\s*[:=]\s*)(["'])[^"'\n]{4,}?\2/gi, "$1$2••••••$2")
    .replace(/((?:api[_-]?key|access[_-]?token|token|secret|password|passwd)["']?\s*[:=]\s*)(["']?)[^\s"',;]{6,}\2/gi, "$1$2••••••$2");
}
