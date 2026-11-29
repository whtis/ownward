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

/** 覆盖：粗斜体、行内代码、链接、围栏代码块（没闭合就吃到结尾——流式输出常见半截块）、表格、有序/无序列表、标题、分隔线、引用 */
export function mdHtml(src: unknown): string {
  const lines = String(src ?? "").replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const l = lines[i];
    if (/^```/.test(l)) {
      const buf: string[] = [];
      for (i++; i < lines.length && !/^```/.test(lines[i]); i++) buf.push(lines[i]);
      i++;
      out.push(`<pre class="md-code">${esc(buf.join("\n"))}</pre>`);
    } else if (/^\s*\|.*\|\s*$/.test(l) && /^\s*\|[\s:|-]+\|\s*$/.test(lines[i + 1] || "")) {
      const rows: string[] = [];
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) rows.push(lines[i++]);
      const cells = (r: string) => r.trim().replace(/^\||\|$/g, "").split("|").map((c) => inline(c.trim()));
      out.push(`<div class="md-tablewrap"><table><thead><tr>${cells(rows[0]).map((c) => `<th>${c}</th>`).join("")}</tr></thead><tbody>${
        rows.slice(2).map((r) => `<tr>${cells(r).map((c) => `<td>${c}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`);
    } else if (/^\s*([-*+]|\d+[.)])\s+/.test(l)) {
      const ordered = /^\s*\d/.test(l), items: string[] = [];
      while (i < lines.length && /^\s*([-*+]|\d+[.)])\s+/.test(lines[i]))
        items.push(`<li>${inline(lines[i++].replace(/^\s*([-*+]|\d+[.)])\s+/, ""))}</li>`);
      out.push(ordered ? `<ol>${items.join("")}</ol>` : `<ul>${items.join("")}</ul>`);
    } else if (/^\s*>\s?/.test(l)) {
      const buf: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) buf.push(inline(lines[i++].replace(/^\s*>\s?/, "")));
      out.push(`<blockquote>${buf.join("<br>")}</blockquote>`);
    } else if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(l)) { out.push("<hr>"); i++; }
    else if (/^#{1,4}\s+/.test(l)) {
      const h = l.match(/^(#{1,4})\s+(.*)/)!;
      out.push(`<div class="md-h${h[1].length}">${inline(h[2])}</div>`); i++;
    } else if (!l.trim()) {
      if (out[out.length - 1] !== `<div class="md-gap"></div>`) out.push(`<div class="md-gap"></div>`);
      i++;
    } else { out.push(`<div class="md-p">${inline(l)}</div>`); i++; }
  }
  return `<div class="md">${out.join("")}</div>`;
}

/** 外部可控 URL 只放行 http(s)（同 旧 web/app.js safeUrl） */
export function safeUrl(u: unknown): string {
  const s = String(u || "").trim();
  return /^https?:\/\//i.test(s) ? s : "";
}

/** 会话图片只能来自 daemon 自己的两个只读图片仓（同 旧 web/image-viewer.js safeTaskImageUrl） */
export function safeTaskImageUrl(value: unknown): string {
  const url = String(value || "").trim();
  const agent = /^\/api\/agent-image\/[A-Za-z0-9][A-Za-z0-9._-]{0,79}\/[a-f0-9]{16}\.(png|jpg|webp|gif)$/;
  const session = /^\/api\/session-image\/[A-Za-z0-9][A-Za-z0-9._:-]{0,127}\/[a-f0-9]{64}$/;
  return agent.test(url) || session.test(url) ? url : "";
}
