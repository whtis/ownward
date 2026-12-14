// 分享图的文本处理：旧 web/share-card.js 的 redact / blocks / inline / wrap / htmlToMd 原样移植成 TS（规则一个字不改）。
// 为什么原样：同一段对话在旧工作台和新前端晒出来，脱敏规则得是同一套——分享出去的图收不回来，哪边漏遮都是事故。
// 预期与 旧 web/share-card.test.ts 的「隐去路径与密钥；Markdown 分块；中英混排折行」同一组样例（text.test.ts）。纯函数，htmlToMd 只碰传进来的节点。

export { redact } from "./redact.ts";

export type Block =
  | { type: "p"; text: string } | { type: "h"; level: number; text: string } | { type: "hr" }
  | { type: "li"; indent: number; mark: string; text: string } | { type: "quote"; text: string }
  | { type: "code"; lang: string; lines: string[] } | { type: "table"; rows: string[][] };

/** Markdown 精简版 → 块：标题 / 列表 / 引用 / 代码 / 表格 / 分隔线 / 段落（段内单换行保留） */
export function blocks(src: unknown): Block[] {
  const out: Block[] = [], lines = String(src || "").replace(/\r/g, "").split("\n");
  let para: string[] | null = null;
  const flush = () => { if (para) { out.push({ type: "p", text: para.join("\n") }); para = null; } };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = /^\s*(```|~~~)\s*([\w+-]*)/.exec(line);
    if (fence) {
      flush(); const body: string[] = [];
      for (i++; i < lines.length && !lines[i].trim().startsWith(fence[1]); i++) body.push(lines[i]);
      out.push({ type: "code", lang: fence[2] || "", lines: body }); continue;
    }
    if (!line.trim()) { flush(); continue; }
    let m: RegExpExecArray | null;
    if ((m = /^(#{1,6})\s+(.*)$/.exec(line))) { flush(); out.push({ type: "h", level: m[1].length, text: m[2] }); continue; }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { flush(); out.push({ type: "hr" }); continue; }
    if ((m = /^(\s*)[-*+]\s+(?:\[([ xX])\]\s+)?(.*)$/.exec(line))) { flush(); out.push({ type: "li", indent: Math.min(3, Math.floor(m[1].length / 2)), mark: m[2] ? (m[2] === " " ? "☐" : "☑") : "•", text: m[3] }); continue; }
    if ((m = /^(\s*)(\d+)[.)]\s+(.*)$/.exec(line))) { flush(); out.push({ type: "li", indent: Math.min(3, Math.floor(m[1].length / 2)), mark: `${m[2]}.`, text: m[3] }); continue; }
    if ((m = /^\s*>\s?(.*)$/.exec(line))) { flush(); const last = out[out.length - 1]; if (last?.type === "quote") last.text += "\n" + m[1]; else out.push({ type: "quote", text: m[1] }); continue; }
    if (/^\s*\|.*\|\s*$/.test(line)) {
      flush(); if (/^\s*\|[\s:|-]+\|\s*$/.test(line)) continue;   // |---|---| 分隔行
      const cells = line.trim().slice(1, -1).split("|").map((c) => c.trim());
      const last = out[out.length - 1]; if (last?.type === "table") last.rows.push(cells); else out.push({ type: "table", rows: [cells] }); continue;
    }
    (para ??= []).push(line);
  }
  flush();
  return out;
}

export type Run = { text: string; style: string };
/** 行内：`code` / **粗体** / [链接](url) / 裸链接，其余原样 */
export function inline(text: string): Run[] {
  const runs: Run[] = [], re = /`([^`\n]+)`|\*\*([^*\n]+)\*\*|\[([^\]\n]+)\]\((?:[^)\s]+)\)|(https?:\/\/[^\s)]+)/g;
  let last = 0, m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (m.index > last) runs.push({ text: text.slice(last, m.index), style: "body" });
    if (m[1] !== undefined) runs.push({ text: m[1], style: "code" });
    else if (m[2] !== undefined) runs.push({ text: m[2].replace(/`/g, ""), style: "bold" });   // 粗体里的 `code` 只留字，不露反引号
    else runs.push({ text: m[3] ?? m[4], style: "link" });
    last = re.lastIndex;
  }
  if (last < text.length) runs.push({ text: text.slice(last), style: "body" });
  return runs.map((r) => ({ ...r, text: r.style === "body" ? r.text.replace(/(^|[^*])\*([^*\n]+)\*/g, "$1$2") : r.text }));
}

// 中日韩字符逐个成词（随处可断），其余按空白切词
const TOKEN = /[⺀-鿿豈-﫿＀-￯　-〿]|[^\s⺀-鿿豈-﫿＀-￯　-〿]+|\s+/g;
const NO_START = /^[，。、；：！？）」』”’》〉,.;:!?)\]}%…]/;
export type Seg = { text: string; style: string; w: number };
export type Line = { segs: Seg[]; w: number };
/** 按宽度折行：中文逐字可断，西文按词断，词比整行还宽就逐字断；行首不放收尾标点 */
export function wrap(measure: (s: string, style: string) => number, runs: Run[], maxW: number): Line[] {
  const lines: Line[] = []; let cur: Seg[] = [], curW = 0;
  const push = () => {
    while (cur.length && /^\s+$/.test(cur[cur.length - 1].text)) curW -= cur.pop()!.w;
    lines.push({ segs: cur, w: curW }); cur = []; curW = 0;
  };
  const add = (text: string, style: string, w: number) => { const last = cur[cur.length - 1]; if (last && last.style === style) { last.text += text; last.w += w; } else cur.push({ text, style, w }); curW += w; };
  for (const run of runs) {
    run.text.split("\n").forEach((part, n) => {
      if (n > 0) push();
      for (let tok of part.match(TOKEN) || []) {
        if (/^\s+$/.test(tok)) { if (!cur.length) continue; tok = " "; }
        const w = measure(tok, run.style);
        if (w > maxW) { for (const ch of tok) { const cw = measure(ch, run.style); if (curW + cw > maxW && cur.length) push(); add(ch, run.style, cw); } continue; }
        if (curW + w > maxW && cur.length && !NO_START.test(tok)) { push(); if (tok === " ") continue; }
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
  function walk(n: Node): string {
    if (n.nodeType === 3) return n.nodeValue || "";
    if (n.nodeType !== 1 && n.nodeType !== 11) return "";
    if (n.nodeType === 11) return kids(n);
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
    if (tag === "tr") return `| ${[...el.children].map((c) => kids(c).trim()).join(" | ")} |\n`;
    if (tag === "p" || tag === "div" || tag === "table") return `${kids(el)}\n\n`;
    return kids(el);
  }
  return walk(node).replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}
