// LLM 输出的轻量 markdown → HTML 串：旧 web/app.js 的 mdHtml 原样移植（同一套规则，旧 web 和新 web 渲染同一段结论不能长得不一样）。
// 为什么自己写不引库：首屏有体积预算（main.js 原始 80KB / gzip 30KB、首屏 JS gzip 88KB，verify.sh 第 6 步），且运行时零 npm 依赖是底线；覆盖面只要「模型常写的那几种」。
// 安全：先 esc 再组装，链接只放行 http(s)（javascript:/data: 一点就在本页源里执行 = 打穿 localhost API）。
// 产物给组件用 dangerouslySetInnerHTML 塞进去——因为这里保证了先转义，这是唯一允许这么做的地方。

const ESC: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const esc = (s: unknown): string => String(s ?? "").replace(/[&<>"']/g, (c) => ESC[c]);
const unescBasic = (s: string): string => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

const LINE_FRAG_RE = /^L(\d+)(?:-L?(\d+))?$/i;

export interface ParsedFileUri {
  path: string;
  name: string;
  lineStart?: number;
  lineEnd?: number;
  lineLabel?: string;
}

/** 解析本机 file:///... 或 file://localhost/... 链接，返回规范化后的路径与可选行号范围；远程主机或非法路径返回 null。 */
export function parseLocalFileUri(raw: string): ParsedFileUri | null {
  const s = String(raw || "").trim();
  if (!/^file:\/\//i.test(s)) return null;
  let rest = s.slice(7);
  let lineStart: number | undefined;
  let lineEnd: number | undefined;
  let lineLabel: string | undefined;
  const hashIdx = rest.indexOf("#");
  if (hashIdx >= 0) {
    const frag = rest.slice(hashIdx + 1).trim();
    const lm = LINE_FRAG_RE.exec(frag);
    if (lm) {
      const a = Number.parseInt(lm[1]!, 10);
      const b = lm[2] ? Number.parseInt(lm[2], 10) : a;
      if (Number.isFinite(a) && a >= 1) {
        lineStart = a;
        lineEnd = Number.isFinite(b) && b >= a ? b : a;
        lineLabel = lineEnd > lineStart ? `L${lineStart}-L${lineEnd}` : `L${lineStart}`;
      }
    }
    rest = rest.slice(0, hashIdx);
  }
  const qIdx = rest.indexOf("?");
  if (qIdx >= 0) rest = rest.slice(0, qIdx);

  let rawPath = "";
  if (rest.startsWith("/")) {
    rawPath = rest.replace(/^\/+([A-Za-z]:\/)/, "$1").replace(/^\/+/, "/");
  } else if (/^localhost\//i.test(rest)) {
    rawPath = rest.slice("localhost".length).replace(/^\/+([A-Za-z]:\/)/, "$1").replace(/^\/+/, "/");
  } else {
    return null;
  }

  let path = rawPath;
  try { path = decodeURIComponent(rawPath); } catch { /* 保留原串，避免合法含裸 % 的文本解析崩掉 */ }
  // eslint-disable-next-line no-control-regex
  if (!path || /[\x00-\x1f\x7f]/.test(path)) return null;
  const trimmed = path.length > 1 ? path.replace(/\/+$/, "") : path;
  const name = trimmed.split("/").pop() || trimmed;
  return { path: trimmed, name, ...(lineStart !== undefined ? { lineStart, lineEnd, lineLabel } : {}) };
}

const FILE_PILL_SVG: Record<UserFileKind, string> = {
  doc: `<path d="M5 2.5h4.5L13 6v7.5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1Z"/><path d="M9.5 2.5V6H13M6.2 9.2h3.8M6.2 11.6h2.6"/>`,
  sheet: `<rect x="2.5" y="3.5" width="11" height="9" rx="1.2"/><path d="M2.5 6.8h11M6.5 6.8v5.7"/>`,
  slide: `<rect x="2.5" y="3.2" width="11" height="7.6" rx="1.2"/><path d="M8 10.8v2.4M5.6 13.2h4.8"/>`,
  code: `<path d="M5.8 5.2 3 8l2.8 2.8M10.2 5.2 13 8l-2.8 2.8M9 4.2 7 11.8"/>`,
  archive: `<path d="M3.2 3.8h9.6a.8.8 0 0 1 .8.8v1.6H2.4V4.6a.8.8 0 0 1 .8-.8ZM3.6 6.2h8.8v6a.8.8 0 0 1-.8.8H4.4a.8.8 0 0 1-.8-.8v-6ZM6.8 8.8h2.4"/>`,
  image: `<rect x="2.5" y="3.5" width="11" height="9" rx="1.2"/><path d="M2.8 10.8 6 7.8l2.4 2.2 1.6-1.4 3.2 2.5"/>`,
  media: `<rect x="2.5" y="3.5" width="11" height="9" rx="1.2"/><path d="M6.8 6.2 10.6 8 6.8 9.8V6.2Z"/>`,
  file: `<path d="M5 2.5h4.5L13 6v7.5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1Z"/><path d="M9.5 2.5V6H13"/>`,
};

function renderLocalFilePill(parsed: ParsedFileUri, escapedLabel: string, outputLabel?: string): string {
  const kind = fileMeta(parsed.name).kind;
  const fullTip = parsed.lineLabel ? `${parsed.path}#${parsed.lineLabel}` : parsed.path;
  const lineAttr = parsed.lineStart !== undefined
    ? ` data-local-line="${parsed.lineEnd && parsed.lineEnd > parsed.lineStart ? `${parsed.lineStart}-${parsed.lineEnd}` : String(parsed.lineStart)}"`
    : "";
  const plainLabel = unescBasic(escapedLabel);
  const showLine = parsed.lineLabel && !plainLabel.includes(parsed.lineLabel) && !plainLabel.includes(`:${parsed.lineStart}`);
  const lineBadge = showLine ? `<span class="nx-lf-line mono">${parsed.lineLabel}</span>` : "";
  const purpose = outputLabel ? ' data-file-purpose="output"' : "";
  const badge = outputLabel ? `<span class="nx-lf-line">${esc(outputLabel)}</span>` : lineBadge;
  return `<button type="button" class="nx-local-file" data-local-file="${esc(parsed.path)}"${lineAttr}${purpose} data-file-kind="${kind}" title="${esc(fullTip)}">` +
    `<svg class="nx-lf-svg" viewBox="0 0 16 16" aria-hidden="true">${FILE_PILL_SVG[kind]}</svg>` +
    `<span class="nx-lf-name">${escapedLabel}</span>${badge}</button>`;
}

const MD_FILE_LINK_RE = /\[([^\]]+)\]\(((?:file:\/\/|\/(?!\/)|[a-z]:[\\/])(?:[^()\s]|\([^()\s]*\))+)\)/gi;
const BARE_FILE_URI_RE = /file:\/\/(?:(?!&(?:lt|gt|quot);)[^\s<>"'\u0000\u0001　-〿＀-￯-])+/gi;

// Codex 交付标记只认 path 与 purpose 两个引号属性。这里的路径是文件名原文，
// 不能走 URI 解码（文件名中的 %、#、? 都可能是原文），访问权限仍由 daemon 逐次校验。
const CITATION_RE = /(?<![\\\w]):codex-file-citation\{[ \t]*(path|purpose)[ \t]*=[ \t]*"((?:[^"\\]|\\.)*)"[ \t]+(path|purpose)[ \t]*=[ \t]*"((?:[^"\\]|\\.)*)"[ \t]*\}/g;
function outputFile(raw: string): ParsedFileUri | null {
  // 同时兼容 JSON 式双反斜杠与 Windows 原始路径。不可把 \t、\n 等目录前缀当转义字符。
  return absoluteFile(raw.replace(/\\(["\\])/g, "$1"));
}

function absoluteFile(path: string): ParsedFileUri | null {
  if (path.length > 4096 || path.trim() !== path || /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(path)) return null;
  // 后端会把行号片段从本地路径剥离，不能以这个文件名提示保存另一个文件。
  if (/#L\d+(?:-L?\d+)?$/i.test(path)) return null;
  const win = /^[A-Za-z]:[\\/]/.test(path);
  if (!win && (!path.startsWith("/") || path.includes("\\"))) return null;
  const segments = path.slice(win ? 3 : 1).split(/[\\/]/);
  if (segments.some(p => !p || p === "." || p === "..")) return null;
  return { path, name: segments.at(-1)! };
}

// 助手常省略 file://。只在显式 Markdown 目标中补齐，复用 URI 的解码和行号逻辑。
// 排除站内路由、查询串和非行号锚点，解码后再检查目录段，访问权仍由 daemon 判定。
function absoluteLink(target: string): ParsedFileUri | null {
  if (target.includes("?") || /#(?!L\d+(?:-L?\d+)?$)/i.test(target)) return null;
  const uriPath = target.startsWith("/") ? target : "/" + target.replace(/\\/g, "/");
  const file = parseLocalFileUri("file://" + uriPath);
  if (!file || !absoluteFile(file.path) || /^\/(?:api|share|library|notes|verticals)(?:\/|$)/i.test(file.path)) return null;
  return file;
}

function inlineMarkup(raw: string, outputLabel?: string): string {
  // 两类占位符仅供本函数使用，防止原文伪造按钮或替换属性。
  if (/[\u0000\u0001]/.test(raw)) return esc(raw);
  const codes: string[] = [];
  let s = raw.replace(/`([^`\n]+)`/g, (_, c: string) => `\u0000${codes.push(esc(c)) - 1}\u0000`);   // 护住 code span 不被其他规则改写
  const links: string[] = [];
  const citations: string[] = [];
  if (outputLabel) s = s.replace(CITATION_RE, (match, a, av, b, bv) => {
    citations.push(esc(match));
    const output = a !== b && (a === "purpose" ? av : bv) === "output";
    const file = output && outputFile(a === "path" ? av : bv);
    const html = file ? renderLocalFilePill(file, esc(file.name), outputLabel) : esc(match);
    return `\u0001${links.push(html) - 1}\u0001`;
  });
  // Markdown 链接里的文件标记按原文保留，不能把交付按钮嵌进另一个链接或按钮。
  const literal = (link: string) => link.replace(/\u0001(\d+)\u0001/g, (_, n) => citations[+n] ?? "");
  s = esc(s);
  s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  s = s.replace(/(^|[^*\w])\*([^*\n]+)\*(?!\*)/g, "$1<em>$2</em>");
  // 护住已组装的 <a> / 文件标签，免得裸链接规则再把属性里的 URL 包一层
  s = s.replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, (m, t: string, u: string) =>
    `\u0001${links.push(m.includes("\u0001") ? literal(m) : `<a href="${u}" target="_blank" rel="noopener">${t}</a>`) - 1}\u0001`);
  // 绝对路径只在助手回答中识别，避免把外部消息或文档里的站点相对链接当作本机文件。
  s = s.replace(MD_FILE_LINK_RE, (m, t: string, u: string) => {
    const uri = /^file:\/\//i.test(u);
    if (!uri && !outputLabel) return m;
    if (m.includes("\u0001")) return `\u0001${links.push(literal(m)) - 1}\u0001`;
    const label = t.replace(/\u0000(\d+)\u0000/g, (__, n: string) => codes[+n]);
    const target = unescBasic(u);
    const parsed = uri ? parseLocalFileUri(target) : absoluteLink(target);
    if (!parsed && !uri) return m;
    if (!parsed) return `\u0001${links.push(`<code>${label}</code>`) - 1}\u0001`;
    return `\u0001${links.push(renderLocalFilePill(parsed, label)) - 1}\u0001`;
  });
  // 裸 file:// 链接：遇到全角标点或空白截断，句尾半角标点不计入路径
  s = s.replace(BARE_FILE_URI_RE, (u0: string) => {
    const tail = u0.match(/[.,;:!?)\]'*]+$/)?.[0] || "";
    const u = u0.slice(0, u0.length - tail.length);
    const parsed = parseLocalFileUri(unescBasic(u));
    if (!parsed) return u0;
    return `\u0001${links.push(renderLocalFilePill(parsed, esc(parsed.name))) - 1}\u0001${tail}`;
  });
  // 裸链接：中文里 URL 常紧跟全角标点，遇到全角字符或转义后的 <>" 就截断；句尾的半角标点不算进链接
  s = s.replace(/https?:\/\/(?:(?!&(?:lt|gt|quot);)[^\s<>\u0000\u0001　-〿＀-￯-])+/g, (u0: string) => {
    const tail = u0.match(/[.,;:!?)\]'*]+$/)?.[0] || "";
    const u = u0.slice(0, u0.length - tail.length);
    return `\u0001${links.push(`<a href="${u}" target="_blank" rel="noopener">${u}</a>`) - 1}\u0001${tail}`;
  });
  s = s.replace(/\u0001(\d+)\u0001/g, (_, n: string) => links[+n]);
  return s.replace(/\u0000(\d+)\u0000/g, (_, n: string) => `<code>${codes[+n]}</code>`);
}

const LIST_RE = /^([ \t]*)([-*+]|\d+[.)])\s+(.*)$/;
function listLine(s: string) {
  const m = LIST_RE.exec(s);
  return m ? { indent: m[1].replace(/\t/g, "  ").length, ordered: /^\d/.test(m[2]), start: parseInt(m[2], 10) || 1, body: m[3] } : null;
}

export type UserFileKind = "doc" | "sheet" | "slide" | "code" | "archive" | "image" | "media" | "file";
export type UserFileAttachment = { path: string; name: string; size: string; ext: string; kind: UserFileKind };

const EXT_KIND: Record<string, UserFileKind> = {
  pdf: "doc", doc: "doc", docx: "doc", rtf: "doc", pages: "doc", txt: "doc", md: "doc", markdown: "doc",
  xls: "sheet", xlsx: "sheet", csv: "sheet", tsv: "sheet", numbers: "sheet",
  ppt: "slide", pptx: "slide", key: "slide",
  ts: "code", tsx: "code", js: "code", jsx: "code", mjs: "code", cjs: "code",
  py: "code", rb: "code", go: "code", rs: "code", swift: "code", kt: "code", java: "code",
  c: "code", cpp: "code", h: "code", hpp: "code", cs: "code", sh: "code", bash: "code", zsh: "code",
  sql: "code", html: "code", css: "code", scss: "code", xml: "code", yaml: "code", yml: "code",
  toml: "code", json: "code", jsonl: "code", ini: "code", conf: "code", env: "code", log: "code", diff: "code", patch: "code",
  zip: "archive", tar: "archive", gz: "archive", tgz: "archive", bz2: "archive", xz: "archive", "7z": "archive", rar: "archive", dmg: "archive",
  png: "image", jpg: "image", jpeg: "image", gif: "image", webp: "image", svg: "image", heic: "image", heif: "image", bmp: "image", ico: "image", tiff: "image", avif: "image",
  mp3: "media", wav: "media", m4a: "media", flac: "media", aac: "media", ogg: "media", mp4: "media", mov: "media", mkv: "media", webm: "media", avi: "media",
};

/** 从文件名提取简短格式标识与图标分类（无扩展名或过长后缀归入通用 file） */
export function fileMeta(name: string): { ext: string; kind: UserFileKind } {
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return { ext: "", kind: "file" };
  const raw = name.slice(dot + 1);
  if (!/^[A-Za-z0-9]{1,8}$/.test(raw)) return { ext: "", kind: "file" };
  const lower = raw.toLowerCase();
  return { ext: raw.toUpperCase(), kind: EXT_KIND[lower] ?? "file" };
}

/** 拆出服务端给带图用户消息前置的「📎×N」标记与末尾由 session-uploads.uploadTrailer 拼接的「[附件]」清单 */
const ATTACH_PREFIX_RE = /^📎[ \t]*×[ \t]*(\d+)(?:[ \t]+|\r?\n|$)/;
const FILE_HEADER_RE = /^\[附件\][ \t]*$/;
const FILE_ITEM_RE = /^- (\/(?:[^\n/]+\/)+[^\n/]+|[A-Za-z]:\\(?:[^\n\\]+\\)+[^\n\\]+) \((\d+(?:\.\d+)?)\s*(B|KB|MB|GB)\)$/i;

export function splitUserText(raw: unknown): { attachments: number; body: string; files: UserFileAttachment[] } {
  const orig = String(raw ?? "");
  let attachments = 0;
  let rest = orig;
  const pm = ATTACH_PREFIX_RE.exec(rest);
  if (pm) {
    attachments = Number(pm[1]) || 0;
    rest = rest.slice(pm[0].length).replace(/^(?:[ \t]*\r?\n)+/, "");
  }

  const norm = rest.replace(/\r\n?/g, "\n");
  const lines = norm.split("\n");
  let end = lines.length - 1;
  while (end >= 0 && !lines[end]!.trim()) end--;
  if (end < 1) return { attachments, body: rest, files: [] };

  const files: UserFileAttachment[] = [];
  let i = end;
  while (i >= 0) {
    const fm = FILE_ITEM_RE.exec(lines[i]!);
    if (!fm) break;
    const path = fm[1]!;
    const name = path.split(/[\\/]/).pop()?.trim() || "";
    if (!name || name === "." || name === "..") return { attachments, body: rest, files: [] };
    const { ext, kind } = fileMeta(name);
    files.push({ path, name, size: `${fm[2]} ${fm[3]!.toUpperCase()}`, ext, kind });
    i--;
  }
  if (!files.length || i < 0 || !FILE_HEADER_RE.test(lines[i]!)) return { attachments, body: rest, files: [] };

  const before = lines.slice(0, i);
  const hasBefore = before.some((l) => l.trim().length > 0);
  if (hasBefore) {
    if (lines[i - 1]!.trim().length > 0) return { attachments, body: rest, files: [] };
    let fences = 0;
    for (const l of before) if (/^\s*```/.test(l)) fences++;
    if (fences % 2 === 1) return { attachments, body: rest, files: [] };
  }

  files.reverse();
  let bodyEnd = before.length - 1;
  while (bodyEnd >= 0 && !before[bodyEnd]!.trim()) bodyEnd--;
  const body = bodyEnd >= 0 ? before.slice(0, bodyEnd + 1).join("\n") : "";
  return { attachments, body, files };
}

/** 覆盖：粗斜体、行内代码、链接、围栏代码块（没闭合就吃到结尾——流式输出常见半截块）、表格、有序/无序及嵌套列表、标题、分隔线、引用 */
export function mdHtml(src: unknown, outputLabel?: string): string {
  const inline = (s: string) => inlineMarkup(s, /^\s*>/.test(s) ? undefined : outputLabel);
  const lines = String(src ?? "").replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let i = 0;
  const fenceStart = /^\s*(`{3,}|~{3,})/;
  // 列表中的围栏也要一次消费到匹配的独立结束行，避免把示例当成交付物。
  const codeBlock = (fence: string) => {
    const start = i;
    const end = new RegExp("^\\s*" + fence[0] + "{" + fence.length + ",}\\s*$");
    while (i < lines.length && !end.test(lines[i])) i++;
    return `<pre class="md-code">${esc(lines.slice(start, i++).join("\n"))}</pre>`;
  };
  const parseList = (minIndent: number): string => {
    const first = listLine(lines[i])!;
    const base = first.indent, ordered = first.ordered, startAttr = ordered && first.start !== 1 ? ` start="${first.start}"` : "";
    const items: string[] = [];
    while (i < lines.length) {
      const cur = listLine(lines[i]);
      if (!cur || cur.indent < minIndent) break;
      if (cur.indent > base) {
        const sub = parseList(base + 1);
        if (items.length) items[items.length - 1] = `${items[items.length - 1].slice(0, -5)}${sub}</li>`;
        else items.push(`<li>${sub}</li>`);
        continue;
      }
      if (cur.ordered !== ordered) break;
      i++;
      const fence = fenceStart.exec(cur.body)?.[1];
      let inner = fence ? codeBlock(fence) : inline(cur.body);
      while (i < lines.length) {
        const next = listLine(lines[i]);
        if (!next || next.indent <= cur.indent) break;
        inner += parseList(cur.indent + 1);
      }
      items.push(`<li>${inner}</li>`);
    }
    return ordered ? `<ol${startAttr}>${items.join("")}</ol>` : `<ul>${items.join("")}</ul>`;
  };
  while (i < lines.length) {
    const l = lines[i];
    const fence = fenceStart.exec(l)?.[1];
    if (fence) {
      i++;
      out.push(codeBlock(fence));
    } else if (/^\s*\|.*\|\s*$/.test(l) && /^\s*\|[\s:|-]+\|\s*$/.test(lines[i + 1] || "")) {
      const rows: string[] = [];
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) rows.push(lines[i++]);
      const cells = (r: string) => r.trim().replace(/^\||\|$/g, "").split("|").map((c) => inline(c.trim()));
      out.push(`<div class="md-tablewrap"><table><thead><tr>${cells(rows[0]).map((c) => `<th>${c}</th>`).join("")}</tr></thead><tbody>${
        rows.slice(2).map((r) => `<tr>${cells(r).map((c) => `<td>${c}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`);
    } else if (listLine(l)) {
      out.push(parseList(0));
    } else if (/^\s*>\s?/.test(l)) {
      const buf: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) buf.push(inlineMarkup(lines[i++].replace(/^\s*>\s?/, "")));
      out.push(`<blockquote>${buf.join("<br>")}</blockquote>`);
    } else if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(l)) { out.push("<hr>"); i++; }
    else if (/^\s*#{1,6}\s+/.test(l)) {
      const h = l.match(/^\s*(#{1,6})\s+(.*)/)!;
      out.push(`<div class="md-h${Math.min(h[1].length, 4)}">${inline(h[2])}</div>`); i++;
    } else if (!l.trim()) {
      if (out[out.length - 1] !== `<div class="md-gap"></div>`) out.push(`<div class="md-gap"></div>`);
      i++;
    } else { out.push(`<div class="md-p">${inline(l)}</div>`); i++; }
  }
  return `<div class="md">${out.join("")}</div>`;
}

export { safeUrl } from "../safe-url.ts";

/** 会话图片只能来自 daemon 自己的两个只读图片仓（同 旧 web/image-viewer.js safeTaskImageUrl） */
export function safeTaskImageUrl(value: unknown): string {
  const url = String(value || "").trim();
  const agent = /^\/api\/agent-image\/[A-Za-z0-9][A-Za-z0-9._-]{0,79}\/[a-f0-9]{16}\.(png|jpg|webp|gif)$/;
  const session = /^\/api\/session-image\/[A-Za-z0-9][A-Za-z0-9._:-]{0,127}\/[a-f0-9]{64}$/;
  return agent.test(url) || session.test(url) ? url : "";
}
