// LLM 输出的轻量 markdown → HTML 串：旧 web/app.js 的 mdHtml 原样移植（同一套规则，旧 web 和新 web 渲染同一段结论不能长得不一样）。
// 为什么自己写不引库：首屏有体积预算（main.js 原始 80KB / gzip 30KB、首屏 JS gzip 88KB，verify.sh 第 6 步），且运行时零 npm 依赖是底线；覆盖面只要「模型常写的那几种」。
// 安全：先 esc 再组装，链接只放行 http(s)（javascript:/data: 一点就在本页源里执行 = 打穿 localhost API）。
// 产物给组件用 dangerouslySetInnerHTML 塞进去——因为这里保证了先转义，这是唯一允许这么做的地方。

const ESC: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const esc = (s: unknown): string => String(s ?? "").replace(/[&<>"']/g, (c) => ESC[c]);

function inline(raw: string): string {
  let s = esc(raw);
  const codes: string[] = [];
  s = s.replace(/`([^`\n]+)`/g, (_, c: string) => `\u0000${codes.push(c) - 1}\u0000`);   // 护住 code span 不被其他规则改写
  s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  s = s.replace(/(^|[^*\w])\*([^*\n]+)\*(?!\*)/g, "$1<em>$2</em>");
  const links: string[] = [];   // 护住已组装的 <a> / 文件标签，免得裸链接规则再把属性里的 URL 包一层
  s = s.replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, (_, t: string, u: string) => `\u0001${links.push(`<a href="${u}" target="_blank" rel="noopener">${t}</a>`) - 1}\u0001`);
  // 本地 file:// 链接（Claude / Codex / AGY 常输出 [name](file:///abs/path#L10)）：浏览器拦跨源 file://，收成行内代码标签并把完整路径放悬停提示
  s = s.replace(/\[([^\]]+)\]\(file:\/\/([^)\s]+)\)/g, (_, t: string, p: string) => {
    const label = t.replace(/\u0000(\d+)\u0000/g, (__, n: string) => codes[+n]);
    const cleanPath = p.replace(/^\/+([A-Za-z]:\/)/, "$1").replace(/^\/+/, "/");
    return `\u0001${links.push(`<code title="${cleanPath}">${label}</code>`) - 1}\u0001`;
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
export function mdHtml(src: unknown): string {
  const lines = String(src ?? "").replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let i = 0;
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
      let inner = inline(cur.body);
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
    if (/^\s*```/.test(l)) {
      const buf: string[] = [];
      for (i++; i < lines.length && !/^\s*```/.test(lines[i]); i++) buf.push(lines[i]);
      i++;
      out.push(`<pre class="md-code">${esc(buf.join("\n"))}</pre>`);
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
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) buf.push(inline(lines[i++].replace(/^\s*>\s?/, "")));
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
