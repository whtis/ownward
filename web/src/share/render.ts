// 分享图的 canvas 绘制（便签纸：纸面 + 双细框 + 角块，落款 Ownward）。
// 纯 Canvas 2D：零依赖；不走 SVG foreignObject（Safari 会污染画布，toBlob 直接抛错）。图片只在本机浏览器里生成，不上传。
import { lang } from "../i18n.ts";
import { blocks, inline, redact, wrap, type Line } from "./text.ts";
import { CELL_LH, CELL_PAD, layoutTable, type Panel } from "./table.ts";

type Theme = {
  label: string; paper: string; frame: string | null; text: string; heading: string; muted: string; accent: string;
  quote: string; quoteMark: string; pre: string; preText: string; inline: string; codeText: string; rule: string; foot: string; grain: number;
  glows?: [number, number, number, string][];
};
export const THEMES: Record<string, Theme> = {
  warm: {
    label: "暖白纸感", paper: "#fffcf7", frame: "#e4dccf", text: "#5f5044", heading: "#3f3127", muted: "#a39684", accent: "#b08a5e",
    quote: "#9a8b7b", quoteMark: "#dccfbf", pre: "#f6efe4", preText: "#6b5443", inline: "rgba(125,78,32,0.08)", codeText: "#8a6548", rule: "#ece4d7", foot: "#b9ad9c", grain: 0.035,
  },
  night: {
    label: "深夜便签", paper: "#1c1a1c", frame: "#353235", text: "#cdcacd", heading: "#e8e5e8", muted: "#7f7b7f", accent: "#d5ab36",
    quote: "#a29fa2", quoteMark: "#555155", pre: "#252225", preText: "#cfcccf", inline: "#2c292c", codeText: "#e0c27a", rule: "#2f2c2f", foot: "#6d696d", grain: 0.04,
  },
  memo: {
    label: "备忘录", paper: "#ffffff", frame: null, text: "#2c2c2e", heading: "#1c1c1e", muted: "#8e8e93", accent: "#e0a800",
    quote: "#636366", quoteMark: "#ebb800", pre: "#f2f2f7", preText: "#2c2c2e", inline: "#f0f0f5", codeText: "#3a3a3c", rule: "#e5e5ea", foot: "#aeaeb2", grain: 0,
  },
  aurora: {
    label: "极光", paper: "#0d1322", frame: "rgba(255,255,255,0.10)", text: "#d9e1ee", heading: "#f2f6fc", muted: "#7f8aa0", accent: "#6fb0ff",
    quote: "#9fb0c8", quoteMark: "#34507a", pre: "rgba(0,0,0,0.32)", preText: "#cfe2ff", inline: "rgba(255,255,255,0.08)", codeText: "#a9cdff", rule: "rgba(255,255,255,0.08)", foot: "#6f7b92", grain: 0,
    glows: [[0.1, 0.0, 0.9, "rgba(99,168,255,0.30)"], [1.0, 0.45, 0.7, "rgba(71,199,244,0.16)"], [0.2, 1.0, 0.9, "rgba(140,92,255,0.22)"]],
  },
};
// 版式只换纸宽：mobile 窄长条（手机里刷着顺眼），pc 宽幅（电脑屏上看、贴进文档/群聊不用一路往下拖）
export const FORMATS: Record<string, { label: string; W: number; SIDE: number }> = { mobile: { label: "手机", W: 390, SIDE: 30 }, pc: { label: "电脑", W: 760, SIDE: 52 } };
export const dims = (format: string) => { const f = FORMATS[format] || FORMATS.mobile; return { W: f.W, SIDE: f.SIDE, CONTENT: f.W - f.SIDE * 2 }; };
/** 没选过版式时按设备猜：宽屏 + 鼠标 → 电脑，其余 → 手机 */
export const guessFormat = () => { try { return matchMedia("(min-width: 900px) and (pointer: fine)").matches ? "pc" : "mobile"; } catch { return "mobile"; } };

export type CardMsg = { role: "user" | "assistant"; text: string; images?: number };
export type CardOpts = { theme: string; format: string; redact: boolean; title: string; project?: string; provider?: string; date?: string; messages: CardMsg[] };

const isEn = () => lang === "en";
const FOOT_H = 56;
const SANS = `-apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Segoe UI", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif`;
const MONO = `"SF Mono", Menlo, Consolas, "Liberation Mono", monospace`;
const SERIF = `Georgia, "Times New Roman", "Songti SC", serif`;
const BODY = 14.5, LH = 26;   // 正文字号 / 行高（约 1.8 倍，便签的松快感主要靠它）
const FONTS: Record<string, string> = { body: `400 ${BODY}px ${SANS}`, bold: `600 ${BODY}px ${SANS}`, link: `400 ${BODY}px ${SANS}`, code: `500 12.5px ${MONO}`, mono: `400 11.5px ${MONO}` };
const TABLE_FONTS: Record<string, string> = {
  body: `400 12px ${SANS}`, bold: `600 12px ${SANS}`, link: `400 12px ${SANS}`,
  code: `500 10.75px ${MONO}`, boldCode: `700 10.75px ${MONO}`,
  number: `400 11.25px ${MONO}`, boldNumber: `700 11.25px ${MONO}`,
};
const MAX_LINES = 80;   // 单条消息最多画这么多行，超出注明省略
type C2D = CanvasRenderingContext2D;

function roundRect(c: C2D, x: number, y: number, w: number, h: number, r: number | number[]) {
  const rr = typeof r === "number" ? [r, r, r, r] : r;
  c.beginPath(); c.moveTo(x + rr[0], y); c.lineTo(x + w - rr[1], y); c.quadraticCurveTo(x + w, y, x + w, y + rr[1]);
  c.lineTo(x + w, y + h - rr[2]); c.quadraticCurveTo(x + w, y + h, x + w - rr[2], y + h); c.lineTo(x + rr[3], y + h);
  c.quadraticCurveTo(x, y + h, x, y + h - rr[3]); c.lineTo(x, y + rr[0]); c.quadraticCurveTo(x, y, x + rr[0], y); c.closePath();
}

/** 同一个 layout 跑两遍：第一遍只量高度（draw=false），第二遍按量出的尺寸真画 */
function layout(c: C2D, opts: CardOpts, draw: boolean): { height: number; frameBottom: number } {
  const th = THEMES[opts.theme] || THEMES.warm, { SIDE, CONTENT } = dims(opts.format);
  const measure = (s: string, style: string) => { c.font = FONTS[style] || style; return c.measureText(s).width; };
  const text = (s: string, x: number, y: number, style: string, color: string) => { if (!draw) return; c.font = FONTS[style] || style; c.fillStyle = color; c.fillText(s, x, y); };
  const clean = (s: unknown) => (opts.redact ? redact(s) : String(s || ""));
  const left = SIDE;
  let y = 52;
  c.textBaseline = "middle";

  // 标题 + 一行小字（项目 · 引擎 · 日期）
  const title = clean(opts.title).trim(), tfont = `700 22px ${SANS}`;
  if (title) {
    for (const line of wrap((s) => measure(s, tfont), [{ text: title, style: tfont }], CONTENT).slice(0, 3)) { text(line.segs.map((s) => s.text).join(""), left, y + 15, tfont, th.heading); y += 31; }
    y += 4;
  }
  const sub = [clean(opts.project), opts.provider, opts.date].filter(Boolean).join("  ·  ");
  if (sub) { for (const line of wrap((s) => measure(s, `400 11.5px ${SANS}`), [{ text: sub, style: "s" }], CONTENT).slice(0, 2)) { text(line.segs.map((s) => s.text).join(""), left, y + 8, `400 11.5px ${SANS}`, th.muted); y += 18; } }
  y += 18;

  const drawLine = (line: Line, x: number, cy: number, color: string, cell = false, header = false) => {
    if (!draw) return;
    for (const seg of line.segs) {
      const code = seg.style === "code" || seg.style === "boldCode";
      if (code) {
        const h = cell ? 16 : LH - 8;
        roundRect(c, x - 1.5, cy - h / 2, seg.w + 3, h, 3);
        c.fillStyle = header ? th.paper : th.inline; c.fill();
      }
      text(seg.text, x, cy, cell ? TABLE_FONTS[seg.style] : seg.style, seg.style === "link" ? th.accent : code ? th.codeText : color);
      if (seg.style === "link") { c.fillStyle = th.accent; c.globalAlpha = 0.35; c.fillRect(x, cy + (cell ? 7 : 9), seg.w, 1); c.globalAlpha = 1; }
      x += seg.w;
    }
  };
  const drawLines = (lines: Line[], x: number, lh: number, color: string, max = Infinity) => {
    const shown = lines.slice(0, max);
    for (const line of shown) {
      drawLine(line, x, y + lh / 2, color);
      y += lh;
    }
    return lines.length - shown.length;
  };
  const omittedNote = (n: number, x: number) => { if (n > 0) { text(isEn() ? `… ${n} more lines omitted` : `…以下省略 ${n} 行`, x, y + 10, `400 11.5px ${SANS}`, th.muted); y += 22; } };

  // 首尾两列文字与正文对齐，表格外框借用两侧各一个单元格内边距。
  const tableLeft = left - CELL_PAD, tableWidth = CONTENT + 2 * CELL_PAD;
  const drawPanel = ({ widths, rows }: Panel, top: number) => {
    let y = top;
    rows.forEach((row, i) => {
      if (i % 2 === 0) {
        roundRect(c, tableLeft, y, tableWidth, row.height, [i ? 0 : 6, i ? 0 : 6, 0, 0]);
        c.fillStyle = th.pre; c.globalAlpha = i ? 0.32 : 1; c.fill(); c.globalAlpha = 1;
      }
      if (i) { c.fillStyle = th.rule; c.fillRect(tableLeft, y, tableWidth, i === 1 ? 1 : 0.75); }
      let x = tableLeft;
      row.cells.forEach(({ lines, align }, j) => {
        if (j) { c.fillStyle = th.rule; c.fillRect(x, y, 0.75, row.height); }
        const cy = y + (row.height - (lines.length - 1) * CELL_LH) / 2;
        lines.forEach((line, k) => {
          const gap = widths[j] - line.w;
          const inset = align === "right" ? gap - CELL_PAD : align === "center" ? gap / 2 : CELL_PAD;
          drawLine(line, x + inset, cy + k * CELL_LH, i ? th.text : th.heading, true, i === 0);
        });
        x += widths[j];
      });
      y += row.height;
    });
    roundRect(c, tableLeft, top, tableWidth, y - top, 6);
    c.strokeStyle = th.rule; c.lineWidth = 1; c.stroke();
  };

  opts.messages.forEach((m, idx) => {
    if (idx) y += 14;
    const question = m.role === "user", parts = blocks(clean(m.text), question);
    if (question) {
      // 提问画成引文：左上一个大引号，正文退格、颜色压一档——一眼分得清「问」和「答」
      text("“", left - 2, y + 14, `700 30px ${SERIF}`, th.quoteMark);
      if (parts[0]?.type === "table") y += 20;
    }
    let budget = MAX_LINES, cut = 0;
    for (const b of parts) {
      if (budget <= 0) { cut += b.type === "code" ? b.lines.length : b.type === "table" ? b.rows.length : 1; continue; }
      if (question && b.type === "p") {
        const lines = wrap(measure, [{ text: b.text, style: "body" }], CONTENT - 20);
        cut += drawLines(lines, left + 20, LH, th.quote, budget); budget -= lines.length;
      } else if (b.type === "h") {
        const size = b.level <= 1 ? 18 : b.level === 2 ? 16 : 15, font = `700 ${size}px ${SANS}`;
        const ls = wrap((s) => measure(s, font), [{ text: b.text.replace(/\*\*/g, ""), style: font }], CONTENT);
        y += 8; for (const l of ls) { text(l.segs.map((s) => s.text).join(""), left, y + size * 0.75, font, th.heading); y += size * 1.5; } y += 4; budget -= ls.length;
      } else if (b.type === "li") {
        const indent = 16 + b.indent * 16, ls = wrap(measure, inline(b.text), CONTENT - indent);
        if (b.mark === "•") { if (draw) { c.beginPath(); c.arc(left + indent - 9, y + LH / 2, 2.2, 0, Math.PI * 2); c.fillStyle = th.accent; c.fill(); } }
        else text(b.mark, left + indent - (b.mark.length > 1 ? 16 : 13), y + LH / 2, b.mark.length > 1 ? `600 13px ${SANS}` : FONTS.body, th.accent);
        cut += drawLines(ls, left + indent, LH, th.text, budget); budget -= ls.length; y += 2;
      } else if (b.type === "quote") {
        const ls = wrap(measure, inline(b.text), CONTENT - 16), top = y;
        cut += drawLines(ls, left + 16, LH, th.quote, budget); budget -= ls.length;
        if (draw) { c.fillStyle = th.quoteMark; c.fillRect(left + 2, top + 5, 2.5, y - top - 10); } y += 6;
      } else if (b.type === "table") {
        const table = layoutTable(b, tableWidth, budget, (s, style) => measure(s, TABLE_FONTS[style]));
        for (const panel of table.panels) {
          y += 6;
          if (draw) drawPanel(panel, y);
          y += panel.rows.reduce((h, row) => h + row.height, 0) + 10;
        }
        budget -= table.used;
        omittedNote(table.omitted, left);
      } else if (b.type === "code") {
        const ls = wrap(measure, [{ text: b.lines.join("\n"), style: "mono" }], CONTENT - 28);
        const n = Math.min(ls.length, Math.max(1, budget)), h = n * 18.5 + 22 + (ls.length > n ? 20 : 0);
        y += 4; if (draw) { roundRect(c, left, y, CONTENT, h, 6); c.fillStyle = th.pre; c.fill(); }
        y += 11; const rest = drawLines(ls, left + 14, 18.5, th.preText, n);
        if (rest) { text(isEn() ? `… ${rest} more lines` : `…还有 ${rest} 行`, left + 14, y + 9, `400 11px ${SANS}`, th.muted); y += 20; }
        y += 19; budget -= n;
      } else if (b.type === "hr") {
        y += 10; if (draw) { c.fillStyle = th.rule; c.fillRect(left + CONTENT * 0.35, y, CONTENT * 0.3, 1); } y += 12;
      } else {
        const ls = wrap(measure, inline(b.text), CONTENT); cut += drawLines(ls, left, LH, th.text, budget); budget -= ls.length; y += 8;
      }
    }
    omittedNote(cut, question ? left + 20 : left);
    if (question) {
      if (m.images) { text(isEn() ? `🖼 ${m.images} image(s)` : `🖼 ${m.images} 张图片`, left + 20, y + 10, `400 11.5px ${SANS}`, th.muted); y += 22; }
      y += 2;
    }
  });

  // 正文收尾；落款在框外的底带里
  y += 30;
  const frameBottom = y;
  const fy = y + FOOT_H / 2 + 2;
  if (draw) drawLogo(c, left - 4, fy - 9, 18);
  const made = isEn() ? "Made with Ownward" : "由 Ownward 生成";
  text(made, left + 20, fy, `500 11px ${SANS}`, th.foot);
  c.font = `500 11px ${SANS}`; const mw = c.measureText(made).width;
  text("github.com/whtis/ownward", left + 20 + mw + 10, fy, `400 9.5px ${MONO}`, th.foot + "aa");
  return { height: Math.ceil(frameBottom + FOOT_H), frameBottom };
}
/** 柴犬掌柜「阿柴」矢量图标（与 web/public/icon.svg 同源 64×64 几何，纯 Canvas 2D 无外部资源依赖、Safari 零画布污染） */
export function drawLogo(c: C2D, x: number, y: number, size: number) {
  const s = size / 64;
  c.save(); c.translate(x, y); c.scale(s, s);
  // 深墨蓝圆角底框与微弱内描边
  roundRect(c, 0, 0, 64, 64, 14); c.fillStyle = "#161E2A"; c.fill();
  roundRect(c, 0.75, 0.75, 62.5, 62.5, 13.25); c.strokeStyle = "rgba(255,255,255,0.1)"; c.lineWidth = 1.5; c.stroke();
  // 左右竖耳
  c.fillStyle = "#E08631";
  c.beginPath(); c.moveTo(13, 28); c.lineTo(12, 11); c.lineTo(25, 18); c.closePath(); c.fill();
  c.beginPath(); c.moveTo(51, 28); c.lineTo(52, 11); c.lineTo(39, 18); c.closePath(); c.fill();
  // 橘色脸廓
  c.fillStyle = "#E58D37";
  c.beginPath(); c.ellipse(32, 34, 19.5, 17, 0, 0, Math.PI * 2); c.fill();
  // 米白脸颊与眉豆
  c.fillStyle = "#F8F4EC";
  c.beginPath();
  c.moveTo(13.5, 36);
  c.bezierCurveTo(16, 32, 22, 32, 26, 36);
  c.bezierCurveTo(29, 33, 35, 33, 38, 36);
  c.bezierCurveTo(42, 32, 48, 32, 50.5, 36);
  c.bezierCurveTo(49.5, 45, 42, 51, 32, 51);
  c.bezierCurveTo(22, 51, 14.5, 45, 13.5, 36);
  c.closePath(); c.fill();
  c.beginPath(); c.ellipse(25, 25, 2.6, 1.6, 0, 0, Math.PI * 2); c.fill();
  c.beginPath(); c.ellipse(39, 25, 2.6, 1.6, 0, 0, Math.PI * 2); c.fill();
  // 掌柜帽顶与帽檐
  c.fillStyle = "#3A3F4B";
  c.beginPath();
  c.moveTo(19, 19);
  c.bezierCurveTo(19, 13.5, 24.8, 10, 32, 10);
  c.bezierCurveTo(39.2, 10, 45, 13.5, 45, 19);
  c.closePath(); c.fill();
  c.fillStyle = "#252932";
  c.beginPath();
  c.moveTo(18, 18.5); c.lineTo(46, 18.5);
  c.bezierCurveTo(46, 20.5, 41, 21.5, 32, 21.5);
  c.bezierCurveTo(23, 21.5, 18, 20.5, 18, 18.5);
  c.closePath(); c.fill();
  // 眼睛与高光
  c.fillStyle = "#18191E";
  c.beginPath(); c.arc(24, 30.5, 2.7, 0, Math.PI * 2); c.fill();
  c.beginPath(); c.arc(40, 30.5, 2.7, 0, Math.PI * 2); c.fill();
  c.fillStyle = "#FFFFFF";
  c.beginPath(); c.arc(23.2, 29.7, 0.9, 0, Math.PI * 2); c.fill();
  c.beginPath(); c.arc(39.2, 29.7, 0.9, 0, Math.PI * 2); c.fill();
  // 鼻子与微笑
  c.fillStyle = "#231F20";
  c.beginPath(); c.ellipse(32, 36.2, 3.2, 2.3, 0, 0, Math.PI * 2); c.fill();
  c.strokeStyle = "#231F20"; c.lineWidth = 2.2; c.lineCap = "round";
  c.beginPath(); c.moveTo(26.5, 41.2); c.bezierCurveTo(28.5, 43.2, 35.5, 43.2, 37.5, 41.2); c.stroke();
  // 白色领结
  c.fillStyle = "#FFFFFF";
  c.beginPath(); c.moveTo(21, 49); c.lineTo(28, 55); c.lineTo(32, 51); c.lineTo(36, 55); c.lineTo(43, 49); c.closePath(); c.fill();
  // 金色前台铃铛
  c.fillStyle = "#E5A246";
  c.beginPath();
  c.moveTo(44, 56);
  c.bezierCurveTo(44, 52.5, 47, 50, 50.5, 50);
  c.bezierCurveTo(54, 50, 57, 52.5, 57, 56);
  c.closePath(); c.fill();
  roundRect(c, 42.5, 56, 16, 2.6, 1.3); c.fillStyle = "#C47C22"; c.fill();
  c.restore();
}
/** 纸面：底色 + 品牌光晕 + 极淡的纸纹噪点（固定种子，同一内容每次画出来一样） */
function paper(c: C2D, th: Theme, h: number, W: number) {
  c.fillStyle = th.paper; c.fillRect(0, 0, W, h);
  for (const [gx, gy, r, col] of th.glows || []) {
    const g = c.createRadialGradient(gx * W, gy * h, 0, gx * W, gy * h, r * Math.max(W, Math.min(h, 900)));
    g.addColorStop(0, col); g.addColorStop(1, "rgba(0,0,0,0)"); c.fillStyle = g; c.fillRect(0, 0, W, h);
  }
  if (th.grain) {
    let seed = 7; const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    const dark = /^#[0-3]/.test(th.paper);
    for (let k = 0, n = Math.round(W * h / 9); k < n; k++) { c.fillStyle = dark ? `rgba(255,255,255,${rnd() * th.grain})` : `rgba(90,60,30,${rnd() * th.grain})`; c.fillRect(rnd() * W, rnd() * h, 1, 1); }
  }
}
/** 双细框 + 四角小方块：便签纸的标志性边框 */
function frame(c: C2D, th: Theme, bottom: number, W: number) {
  if (!th.frame) return;
  c.strokeStyle = th.frame; c.lineWidth = 0.75;
  c.strokeRect(10.5, 16.5, W - 21, bottom - 16.5);
  c.strokeRect(13.5, 19.5, W - 27, bottom - 22.5);
  for (const [x, y] of [[8, 14], [W - 13, 14], [8, bottom - 2], [W - 13, bottom - 2]]) { c.fillStyle = th.paper; c.fillRect(x, y, 5, 5); c.strokeRect(x + 0.5, y + 0.5, 4, 4); }
}
/** 画整张图：返回 canvas。3 倍清晰度；超过浏览器画布上限（Safari 约 1670 万像素）时自动降。拿不到 2D 上下文就抛（调用方照实说） */
export function renderCard(opts: CardOpts): HTMLCanvasElement {
  const probe = document.createElement("canvas").getContext("2d");
  if (!probe) throw new Error("浏览器不给 canvas 2D 上下文");
  const { height, frameBottom } = layout(probe, opts, false), { W } = dims(opts.format);
  let scale = 3;
  while (scale > 1 && W * scale * height * scale > 16_000_000) scale -= 0.25;
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(W * scale); canvas.height = Math.round(height * scale);
  const c = canvas.getContext("2d")!; c.scale(scale, scale);
  const th = THEMES[opts.theme] || THEMES.warm;
  paper(c, th, height, W); frame(c, th, frameBottom, W);
  layout(c, opts, true);
  return canvas;
}
