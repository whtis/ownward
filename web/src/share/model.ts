// 分享的选择逻辑（纯函数 + 一个读划选的 DOM 函数）：哪些消息能选、默认选哪几条、划选的一段落在哪几条消息里。
// 口径同旧 web/tasks.js tkShareStart：只从主对话里看得见的挑（splitConversation 的 main），藏在过程里的旁白不给选；
// 默认选最近一问一答——大多数时候想晒的就是这一段。
import type { Msg } from "../conversation/fold.ts";
import { splitUserText } from "../conversation/md.ts";
import { splitConversation } from "../conversation/split.ts";
import { clipSmart } from "../work/headline-clip.ts";
import { blocks, htmlToMd, inline, redact } from "./text.ts";
import type { CardMsg } from "./render.ts";

export type Pickable = { i: number; role: "user" | "assistant"; text: string; images: number };

/** 可选的消息：主对话里的你的话和 agent 的结论段；i 是全量绝对下标（加上服务端省掉的 omitted），轮询换快照也对得上 */
export function pickables(messages: Msg[] | null | undefined, omitted = 0): Pickable[] {
  const msgs = messages || [];
  const main = new Set(splitConversation(msgs).flatMap((s) => s.main));
  const out: Pickable[] = [];
  msgs.forEach((m, k) => {
    if ((m.role === "user" || m.role === "assistant") && main.has(k) && (m.text || "").trim()) out.push({ i: k + omitted, role: m.role, text: m.text || "", images: (m.images || []).length });
  });
  return out;
}
/** 默认选最近一问一答（没有回答就只选最后一问） */
export function defaultPicks(list: Pickable[]): number[] {
  const lastA = [...list].reverse().find((x) => x.role === "assistant");
  const lastU = lastA ? [...list].reverse().find((x) => x.role === "user" && x.i < lastA.i) : [...list].reverse().find((x) => x.role === "user");
  return [lastU, lastA].filter((x): x is Pickable => !!x).map((x) => x.i).sort((a, b) => a - b);
}
/** 选中的 → 画图用的消息（按会话顺序） */
export const toCard = (list: Pickable[], picked: number[]): CardMsg[] =>
  list.filter((x) => picked.includes(x.i)).map((x) => ({ role: x.role, text: x.text, images: x.images }));

function titleFromLine(line: string): string {
  // inline 只解析到链接的第一个右括号。地址里另有括号时跳过，避免把地址尾段当成正文。
  if (/\]\([^\s)]*\(/.test(line)) return "";
  // 去掉 Markdown 后，原来被粗体等标记隔开的密钥字段才能被识别。
  const plain = redact(inline(line).map((run) => run.text).join(""));
  for (const sentence of plain.split(/(?<=[。！？!?])|(?<=\.)\s+/)) {
    // 问号后可能是链接参数，遇到地址就放弃该行余下的文字。
    if (/\/\/|www\.|\/share\/|\.[a-z]{2,}\/|mailto:|#code=|••••••/i.test(sentence)) break;
    const title = clipSmart(sentence.slice(0, 400), 32).text;
    if (/[\p{L}\p{N}]/u.test(title) && !/^(好的?|收到|继续|ok)$/i.test(title)) return title;
  }
  return "";
}

/** 只读即将入图的片段。按图中顺序取第一句可用文字，不从会话里猜它对应哪一问。 */
export function defaultShareTitle(messages: readonly CardMsg[]): string {
  for (const { role, text } of messages) {
    const body = role === "user" ? splitUserText(text).body : text;
    // 截短后可能认不出完整密钥，先按整条消息脱敏。代码块、表格、分隔线都不作标题。
    for (const block of blocks(redact(body))) {
      if (!("text" in block)) continue;
      for (const line of block.text.split("\n")) {
        const title = titleFromLine(line);
        if (title) return title;
      }
    }
  }
  return "";
}

/** 划选落在哪几条消息里，各取被选中的那段（旧 share-card.js fragments 的新前端版：消息是 .nx-msg[data-role]，正文是 .nx-msg-text / .nx-md）。
 *  整段落在一个代码块里时，克隆出的片段没有 <pre> 外壳，会被当成普通段落——补回代码块。没有可用的划选返回 null */
export function rangeFragments(range: Range | null, root: ParentNode = document, visibleOnly = false): (CardMsg & { partial: boolean })[] | null {
  if (!range || range.collapsed) return null;
  const out: (CardMsg & { partial: boolean })[] = [];
  const messages = ".nx-msg[data-role=user], .nx-msg[data-role=assistant]";
  for (const el of root.querySelectorAll<HTMLElement>(visibleOnly ? `${messages}, [data-share-report]` : messages)) {
    const bubble = el.querySelector(".nx-msg-text, .nx-md");
    if (!bubble || !range.intersectsNode(bubble)) continue;
    const r = document.createRange(); r.selectNodeContents(bubble);
    let partial = false;
    if (range.compareBoundaryPoints(Range.START_TO_START, r) > 0) { r.setStart(range.startContainer, range.startOffset); partial = true; }
    if (range.compareBoundaryPoints(Range.END_TO_END, r) < 0) { r.setEnd(range.endContainer, range.endOffset); partial = true; }
    if (!r.toString().trim()) continue;
    if (visibleOnly && bubble.getAttribute("data-clamp") === "true") {
      // 跨过折叠问题时，DOM 选区会包含被裁掉的行。展开后再选，避免把它们画进分享图。
      const bottom = bubble.getBoundingClientRect().bottom;
      if (Array.from(r.getClientRects()).some((line) => line.bottom > bottom + 1)) return null;
    }
    const anc = r.commonAncestorContainer;
    const pre = (anc.nodeType === 1 ? (anc as Element) : anc.parentElement)?.closest?.("pre") || null;
    const user = el.dataset.role === "user";
    const isMd = bubble.classList.contains("nx-md");
    const text = user && !isMd ? r.toString().trim() : pre && bubble.contains(pre) ? `\`\`\`\n${r.toString().replace(/\n$/, "")}\n\`\`\`` : htmlToMd(r.cloneContents());
    if (text) out.push({ role: user ? "user" : "assistant", text, partial });
  }
  return out.length ? out : null;
}

/** 下载 / 系统分享的文件名：ownward-YYYYMMDD-HHMM.png */
export const fileName = (d = new Date()) => { const p = (n: number) => String(n).padStart(2, "0"); return `ownward-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}.png`; };

/** 预览缓存键：按内容哈希（FNV-1a 32 位，逐 UTF-16 码元），不是只看长度——改一个字长度不变，预览也得重画（评审 L6）。
 *  带上条数和总长，碰撞的两份还得条数、长度都一样才会撞上 */
export function cardKey(messages: { role: string; text: string }[]): string {
  let h = 0x811c9dc5, n = 0;
  for (const m of messages) {
    const s = `${m.role}\u0000${m.text}\u0001`;
    n += s.length;
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  }
  return `${messages.length}:${n}:${h.toString(36)}`;
}
