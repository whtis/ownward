// 标题截断（W8 A1，web/DESIGN.md §10）：服务端 workHeadline 与前端列表第二行 / 标题兜底（web/src/work/list-model.ts clipTitle）共用这一份。
// 零依赖、不碰 Bun / DOM。两份逐字相同：src/headline-clip.ts（服务端）↔ web/src/work/headline-clip.ts（打进 main.js）——
// web/ 必须自己构建得出来（release 快照测试只拷 web/ 去构建），不能 import ../../../src；改一份就同步另一份，headline-clip.test.ts 逐字比对。
//
// 以前按码点硬切 24 字，生产里切出「之前算过 9 月线上 audio_record_」「给 sum.ts 加一个 multiply(a」这种半个标识符、半对括号的标题。
// 规则：
//   ① 先切成 token：ASCII 标识符串（字母数字 _ . / - : 连成、至少一个字母数字）、成对的反引号 / 括号 / 引号整段、其余一个码点一个；
//   ② 按 token 往里装，装不下就停——token 要么整个进来、要么整个退出，不在中间断；
//   ③ 退出后只剩不到 8 个字：允许这一个 token 超出，整段 ≤ n + 8 码点（24 → 32）；还装不下、且一个字都没有 → 才按码点硬切；
//   ④ 去尾标点（含落单的左括号）；
//   ⑤ 以 Latin 为主（非空白字符里 ASCII 字母 ≥ 70%）的标题上限放到 40：24 个字母只够三四个词。
const ID = /[A-Za-z0-9_.\/:\-]/;
const ALNUM = /[A-Za-z0-9_]/;
const PAIRS: Record<string, string> = { "`": "`", "(": ")", "（": "）", "[": "]", "「": "」", "『": "』", "\"": "\"", "“": "”" };
// 去尾：标点、空白、落单的左括号。不含 ` 和 "——它们左右同形，去掉会把成对的反引号截成半对
const TRAIL = /[\s。！？；，：、,.!?;:\-–—~～…(（\[「『“]+$/u;
export const LATIN_MAX = 40;

/** 按字素簇切（ZWJ 组合 emoji 👨‍👩‍👧、带变体选择符的字不会被切成半个）；没有 Intl.Segmenter 的环境退回按码点 */
const SEG = typeof Intl !== "undefined" && "Segmenter" in Intl ? new Intl.Segmenter(undefined, { granularity: "grapheme" }) : null;
const graphemes = (s: string): string[] => (SEG ? Array.from(SEG.segment(s), (x) => x.segment) : Array.from(s));

/** 切 token（按字素簇）。成对符号找最近的同型闭合（同型可嵌套计深度）；没闭合的左符号当单字 */
export function clipTokens(line: string): string[] {
  const cs = graphemes(line), out: string[] = [];
  for (let i = 0; i < cs.length;) {
    const c = cs[i]!, close = PAIRS[c];
    if (close) {
      let d = 0, j = i + 1;
      for (; j < cs.length; j++) {
        if (cs[j] === close) { if (d === 0) break; d--; }
        else if (cs[j] === c) d++;
      }
      if (j < cs.length) { out.push(cs.slice(i, j + 1).join("")); i = j + 1; continue; }
    }
    if (ID.test(c)) {
      let j = i;
      while (j < cs.length && ID.test(cs[j]!)) j++;
      // 尾巴上的 . / : - 不算标识符（「Fix the bug. Then」的句号要能断句、能被去尾标点吃掉）
      while (j > i && !ALNUM.test(cs[j - 1]!)) j--;
      if (j > i) { out.push(cs.slice(i, j).join("")); i = j; continue; }
    }
    out.push(c); i++;
  }
  return out;
}

const len = (s: string) => Array.from(s).length;
/** 以 Latin 为主：非空白字符里 ASCII 字母占 ≥ 70% */
export function isLatin(line: string): boolean {
  const cs = Array.from(line.replace(/\s+/g, ""));
  return cs.length > 0 && cs.filter((c) => /[A-Za-z]/.test(c)).length >= cs.length * 0.7;
}

/** 截到 ≤ n 码点（Latin 为主时 ≤ max(n, 40)），不劈开标识符、不拆成对符号，去尾标点。clipped：有没有丢掉内容（前端据此补「…」） */
export function clipSmart(s: unknown, n: number): { text: string; clipped: boolean } {
  const line = String(s ?? "").replace(/\s+/g, " ").trim();
  const max = isLatin(line) ? Math.max(n, LATIN_MAX) : n;
  const full = line.replace(TRAIL, "");
  if (len(line) <= max) return { text: full, clipped: false };
  let acc = "", k = 0;
  // 要截的时候链接去掉 https:// 头：「https://github.com/lobehub/lobehub」34 字装不下，「github.com/lobehub/lobehub」装得下
  for (const t of clipTokens(line.replace(/\bhttps?:\/\//g, ""))) {
    const tl = len(t);
    if (k + tl <= max) { acc += t; k += tl; continue; }
    if (tl > 1 && len(acc.trim()) < 8) {
      if (k + tl <= max + 8) acc += t;
      // 整段也装不下、而且只剩不到 8 个字（「看看 /Users/…/work-items.ts」「修复（很长的说明…）」以前塌成「看看」「修复」，W8 评审 M7）：
      // 在 token 里面找边界（/ 空白 ，、）切，切不到才按字素硬切
      else acc += inside(t, max - k);
    }
    break;
  }
  const text = acc.replace(TRAIL, "");
  return { text, clipped: text !== full };
}

/** 一个装不下的 token 里能放进 room 个码点的最长前缀：优先停在边界（/ 空白 ，、 ,）前，至少留住 room 的一半；否则按字素硬切 */
const BOUND = /^[\/\s，、,]$/;
function inside(t: string, room: number): string {
  const gs = graphemes(t);
  let out = "", n = 0, cut = "";
  for (const g of gs) {
    const gl = len(g);
    if (n + gl > room) break;
    if (BOUND.test(g) && n >= room / 2) cut = out;
    out += g; n += gl;
  }
  return cut || out;
}

const END = /^[。！？；，!?;]$/;
/** 第一子句：在第一个不在成对符号里的 。！？；，（及后面是空白 / 句尾的半角 , .）处截断。「multiply(a, b) 函数」里的逗号不断句 */
export function firstClauseOf(s: unknown): string {
  const line = String(s ?? "").replace(/\s+/g, " ").trim(), ts = clipTokens(line);
  let out = "";
  for (let i = 0; i < ts.length; i++) {
    const t = ts[i]!, next = ts[i + 1];
    if (END.test(t) || ((t === "," || t === ".") && (next === undefined || next === " "))) break;
    out += t;
  }
  return out;
}
