// 分享图的 Markdown 分块、行内样式与折行。点选消息和划选 HTML 片段共用，脱敏在分块前完成。

export { redact } from "./redact.ts";

export type Alignment = "left" | "center" | "right";
export type TableBlock = { type: "table"; rows: string[][]; align: (Alignment | undefined)[] };
export type Block =
  | { type: "p"; text: string } | { type: "h"; level: number; text: string } | { type: "hr" }
  | { type: "li"; indent: number; mark: string; text: string } | { type: "quote"; text: string }
  | { type: "code"; lang: string; lines: string[] } | TableBlock;

// 转义竖线和行内代码里的竖线属于单元格内容。
function cells(line: string): string[] {
  const row = line.trim().replace(/^\||(?<!\\)\|$/g, "");
  const cells = [""];
  for (const part of row.match(/`[^`]+`|\\\||\||[^`\\|]+|./g) || []) {
    if (part === "|") cells.push("");
    else cells[cells.length - 1] += part.replace(/\\\|/g, "|");
  }
  return cells.map((s) => s.trim());
}

const boxedRow = /^\s*\|.*\|\s*$/;
const otherBlock = /^\s*(?:```|~~~|>|(?:#+|[-+*]|\d+[.)])\s)/;
function tableAt(lines: string[], i: number) {
  if (otherBlock.test(lines[i])) return;
  const next = lines[i + 1] || "";
  const divider = next.includes("|") && /^[\s|:-]+$/.test(next) ? cells(next) : [];
  const hasDivider = divider.length > 0 && divider.every((s) => /^:?-+:?$/.test(s));
  // 划选表格经 htmlToMd 转换后只有带边框的行，没有分隔行。无外框的表格需要分隔行来判定。
  const boxed = boxedRow.test(lines[i]);
  if (!hasDivider && !boxed) return;
  const rows = [cells(lines[i])];
  const align = hasDivider ? divider.map((s): Alignment | undefined =>
    s.endsWith(":") ? (s.startsWith(":") ? "center" : "right") : s.startsWith(":") ? "left" : undefined) : [];
  if (hasDivider) i++;
  while (i + 1 < lines.length) {
    const line = lines[i + 1];
    if (boxed ? !boxedRow.test(line) : !line.includes("|") || otherBlock.test(line)) break;
    rows.push(cells(line));
    i++;
  }
  return { block: { type: "table", rows, align } as TableBlock, end: i };
}

/** Markdown 精简版 → 块：标题 / 列表 / 引用 / 代码 / 表格 / 分隔线 / 段落（段内单换行保留） */
export function blocks(src: unknown, quoted = false): Block[] {
  const out: Block[] = [], lines = String(src || "").replace(/\r/g, "").split("\n");
  let para: string[] | null = null;
  const flush = () => { if (para) { out.push({ type: "p", text: para.join("\n") }); para = null; } };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    // 与会话一致，列表首行也可能直接以代码围栏开头。
    const fence = /^\s*(?:(?:[-*+]|\d+[.)])\s+)?(`{3,}|~{3,})\s*([\w+-]*)/.exec(line);
    if (fence) {
      const start = i;
      const end = new RegExp("^\\s*" + fence[1][0] + "{" + fence[1].length + ",}\\s*$");
      i++;
      while (i < lines.length && !end.test(lines[i])) i++;
      if (quoted) { (para ??= []).push(lines.slice(start, i + 1).join("\n")); continue; }
      flush();
      out.push({ type: "code", lang: fence[2] || "", lines: lines.slice(start + 1, i) }); continue;
    }
    if (line.includes("|")) {
      const table = tableAt(lines, i);
      if (table) { flush(); out.push(table.block); i = table.end; continue; }
    }
    // 用户提问沿用原文引述，只有表格需要独立排版。
    if (quoted) { (para ??= []).push(line); continue; }
    if (!line.trim()) { flush(); continue; }
    let m: RegExpExecArray | null;
    if ((m = /^(#{1,6})\s+(.*)$/.exec(line))) { flush(); out.push({ type: "h", level: m[1].length, text: m[2] }); continue; }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { flush(); out.push({ type: "hr" }); continue; }
    if ((m = /^(\s*)[-*+]\s+(?:\[([ xX])\]\s+)?(.*)$/.exec(line))) { flush(); out.push({ type: "li", indent: Math.min(3, Math.floor(m[1].length / 2)), mark: m[2] ? (m[2] === " " ? "☐" : "☑") : "•", text: m[3] }); continue; }
    if ((m = /^(\s*)(\d+)[.)]\s+(.*)$/.exec(line))) { flush(); out.push({ type: "li", indent: Math.min(3, Math.floor(m[1].length / 2)), mark: `${m[2]}.`, text: m[3] }); continue; }
    if ((m = /^\s*>\s?(.*)$/.exec(line))) { flush(); const last = out[out.length - 1]; if (last?.type === "quote") last.text += "\n" + m[1]; else out.push({ type: "quote", text: m[1] }); continue; }
    (para ??= []).push(line);
  }
  flush();
  return out;
}

export type Run = { text: string; style: string };
/** 行内：`code` / **粗体** / [链接](url) / 裸链接，其余原样 */
export function inline(text: string, cell = false): Run[] {
  const runs: Run[] = [], re = /`([^`\n]+)`|\*\*((?:`[^`\n]+`|[^*`\n])+)\*\*|\[([^\]\n]+)\]\((?:[^)\s]+)\)|(https?:\/\/[^\s)]+)/g;
  let last = 0, m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (m.index > last) runs.push({ text: text.slice(last, m.index), style: "body" });
    if (m[1] !== undefined) runs.push({ text: m[1], style: "code" });
    else if (m[2] !== undefined && cell) {
      for (const r of inline(m[2])) runs.push({ text: r.text, style: r.style === "code" ? "boldCode" : "bold" });
    } else if (m[2] !== undefined) runs.push({ text: m[2].replace(/`/g, ""), style: "bold" });
    else runs.push({ text: m[3] ?? m[4], style: "link" });
    last = re.lastIndex;
  }
  if (last < text.length) runs.push({ text: text.slice(last), style: "body" });
  const emphasis = cell ? /(^|[^*])\*(?!\s)([^*\n]+)(?<!\s)\*/g : /(^|[^*])\*([^*\n]+)\*/g;
  return runs.map((r) => ({ ...r, text: r.style === "body" ? r.text.replace(emphasis, "$1$2") : r.text }));
}

// 中日韩字符逐个成词（随处可断），其余按空白切词
const TOKEN = /[⺀-鿿豈-﫿＀-￯　-〿]|[^\s⺀-鿿豈-﫿＀-￯　-〿]+|\s+/g;
const NO_START = /^[，。、；：！？）」』”’》〉,.;:!?)\]}%…]/;
export type Seg = { text: string; style: string; w: number };
export type Line = { segs: Seg[]; w: number };
/** 按宽度折行：中文逐字可断，西文按词断，词比整行还宽就逐字断；行首不放收尾标点 */
export function wrap(measure: (s: string, style: string) => number, runs: Run[], maxW: number, cell = false): Line[] {
  const lines: Line[] = []; let cur: Seg[] = [], curW = 0;
  const push = () => {
    while (cur.length && /^\s+$/.test(cur[cur.length - 1].text)) curW -= cur.pop()!.w;
    lines.push({ segs: cur, w: curW }); cur = []; curW = 0;
  };
  const add = (text: string, style: string, w: number) => { const last = cur[cur.length - 1]; if (last && last.style === style) { last.text += text; last.w += w; } else cur.push({ text, style, w }); curW += w; };
  for (const run of runs) {
    run.text.split("\n").forEach((part, n) => {
      if (n > 0) push();
      // 表格不能借用下一列的留白放标点。能整段放下的代码（如分数）优先一起换行。
      const keep = cell && (run.style === "code" || run.style === "boldCode") && measure(part, run.style) <= maxW;
      for (let tok of keep ? [part] : part.match(TOKEN) || []) {
        if (/^\s+$/.test(tok)) { if (!cur.length) continue; tok = " "; }
        const w = measure(tok, run.style);
        if (w > maxW) { for (const ch of tok) { const cw = measure(ch, run.style); if (curW + cw > maxW && cur.length) push(); add(ch, run.style, cw); } continue; }
        if (curW + w > maxW && cur.length && (cell || !NO_START.test(tok))) { push(); if (tok === " ") continue; }
        add(tok, run.style, w);
      }
    });
  }
  if (cur.length || !lines.length) push();
  return lines;
}

/** 渲染后的 HTML 片段 → 精简 Markdown：保住标题/列表/代码/引用/粗体，图片与按钮丢掉（划选分享用） */
export function htmlToMd(node: Node): string {
  const kids = (n: Node): string => [...n.childNodes].map(walk).join("");
  const row = (cells: Element[]) => `| ${cells.map((c) => kids(c).trim().replace(/\|/g, "\\|").replace(/\n/g, "<br>")).join(" | ")} |\n`;
  function walk(n: Node): string {
    if (n.nodeType === 3) return n.nodeValue || "";
    if (n.nodeType !== 1 && n.nodeType !== 11) return "";
    if (n.nodeType === 11) {
      // 同一行内跨格划选时，cloneContents 的根是并列的 td/th，没有 tr 外壳。
      const children = [...(n as DocumentFragment).children];
      return children.length > 1 && children.every((e) => e.matches("td, th")) ? row(children) : kids(n);
    }
    const el = n as Element, tag = el.tagName.toLowerCase();
    if (tag === "button" && el.classList?.contains("nx-local-file")) {
      const name = (el.querySelector(".nx-lf-name")?.textContent || el.textContent || "").trim();
      return name ? `\`${name}\`` : "";
    }
    if (/^(img|button|svg|script|style|input|textarea)$/.test(tag)) return "";
    if (tag === "br") return "\n";
    if (tag === "pre") return `\n\`\`\`\n${(el.textContent || "").replace(/\n$/, "")}\n\`\`\`\n\n`;
    if (tag === "code") return `\`${el.textContent}\``;
    if (tag === "strong" || tag === "b") return `**${kids(el)}**`;
    if (/^h[1-6]$/.test(tag)) return `\n${"#".repeat(Number(tag[1]))} ${kids(el).trim()}\n\n`;
    if (tag === "li") return `${el.parentElement?.tagName === "OL" ? "1." : "-"} ${kids(el).trim()}\n`;
    if (tag === "ul" || tag === "ol") return `\n${kids(el)}\n`;
    if (tag === "blockquote") return kids(el).trim().split("\n").map((l) => `> ${l}`).join("\n") + "\n\n";
    if (tag === "tr") return row([...el.children]);
    if (tag === "p" || tag === "div" || tag === "table") return `${kids(el)}\n\n`;
    return kids(el);
  }
  return walk(node).replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}
