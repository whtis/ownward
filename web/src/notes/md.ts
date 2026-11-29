// 笔记阅读视图专用的 markdown → HTML：旧 web/app.js mdHtml 原样移植，比 conversation/md.ts 多一条——
// 裸链接遇到私用区字符（-）就截断：阅读视图拿私用区给双链 / 图片占位，被吞进 href 就拼坏了
// （共享表 RENDER_CONTAINS 的「https://a.com/x[[想法]]」那条盯着）。为什么不改 conversation/md.ts：那是对话渲染的唯一实现，
// 别的页在用，改它要另起一次评审；这里只服务笔记。安全口径相同：先 esc 再组装，链接只放行 http(s)。
import { esc } from "../conversation/md.ts";

export { esc };

function inline(raw: string): string {
  let s = esc(raw);
  const codes: string[] = [];
  s = s.replace(/`([^`\n]+)`/g, (_, c: string) => `\u0000${codes.push(c) - 1}\u0000`);
  s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  s = s.replace(/(^|[^*\w])\*([^*\n]+)\*(?!\*)/g, "$1<em>$2</em>");
  const links: string[] = [];
  s = s.replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, (_, t: string, u: string) => `\u0001${links.push(`<a href="${u}" target="_blank" rel="noopener">${t}</a>`) - 1}\u0001`);
  s = s.replace(/https?:\/\/(?:(?!&(?:lt|gt|quot);)[^\s<>\u0000\u0001　-〿＀-￯-])+/g, (u0: string) => {
    const tail = u0.match(/[.,;:!?)\]'*]+$/)?.[0] || "";
    const u = u0.slice(0, u0.length - tail.length);
    return `\u0001${links.push(`<a href="${u}" target="_blank" rel="noopener">${u}</a>`) - 1}\u0001${tail}`;
  });
  s = s.replace(/\u0001(\d+)\u0001/g, (_, n: string) => links[+n]);
  return s.replace(/\u0000(\d+)\u0000/g, (_, n: string) => `<code>${codes[+n]}</code>`);
}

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
