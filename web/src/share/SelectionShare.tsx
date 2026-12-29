import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { t } from "../i18n.ts";
import { toastImportError } from "../lazy.tsx";
import type { MessageQuote } from "../conversation/reply.ts";
import { useQuoteAction } from "../work/ReplyQuote.tsx";
import { rangeFragments } from "./model.ts";
import { selectionPosition, selectionSize } from "./selection-position.ts";
import type { ShareCtx } from "./ShareSheet.tsx";

type Scroll = { readonly current: HTMLElement | null };

function currentSelection(root: HTMLElement): Range | null {
  const selection = document.getSelection();
  if (selection?.rangeCount !== 1 || selection.isCollapsed || !selection.toString().trim()) return null;
  const range = selection.getRangeAt(0);
  return root.contains(range.startContainer) && root.contains(range.endContainer) ? range : null;
}

// 只认同一条消息的正文。时间、历史引文、附件、跨消息选区仍可走原分享逻辑。
function selectedQuote(range: Range): MessageQuote | null {
  const start = range.startContainer;
  const body = (start.nodeType === 1 ? start as Element : start.parentElement)?.closest(".nx-msg-text, .nx-md");
  if (!body?.contains(range.endContainer)) return null;
  const row = body.closest<HTMLElement>(".nx-msg, [data-share-report]");
  const messageId = row?.querySelector<HTMLElement>("[data-quote-id]")?.dataset.quoteId;
  const role = row?.dataset.role;
  if (!messageId || (role !== "user" && role !== "assistant")) return null;
  const text = document.getSelection()?.toString().trim();
  return text ? { messageId, role, text } : null;
}

// 从选区结束处量到当前段落末尾，包含链接、行内代码等拆开的文字。
function trailingRects(range: Range) {
  const end = range.endContainer;
  const block = (end.nodeType === 1 ? end as Element : end.parentElement)?.closest(".md-p, li, pre, tr, .nx-msg-text, .nx-md");
  if (!block) return [];
  const tail = document.createRange();
  tail.selectNodeContents(block);
  tail.setStart(end, range.endOffset);
  return Array.from(tail.getClientRects());
}

function position(root: HTMLElement, range: Range, quote: boolean) {
  const bounds = root.getBoundingClientRect();
  const viewport = window.visualViewport;
  const viewLeft = viewport?.offsetLeft ?? 0, viewTop = viewport?.offsetTop ?? 0;
  const viewRight = viewLeft + (viewport?.width ?? window.innerWidth);
  const viewBottom = viewTop + (viewport?.height ?? window.innerHeight);
  const left = Math.max(viewLeft, bounds.left), right = Math.min(viewRight, bounds.right);
  const top = Math.max(viewTop, bounds.top), bottom = Math.min(viewBottom, bounds.bottom);
  const touch = window.matchMedia("(pointer: coarse), (max-width: 760px)").matches;
  const size = selectionSize(quote, touch);
  const { width, height } = size;
  const lines = Array.from(range.getClientRects());
  const pos = selectionPosition({ left, right, top, bottom }, lines, () => trailingRects(range), size);
  if (!pos) return null;
  const tipBelow = pos.top < viewTop + 36 || (pos.top + height + 36 <= viewBottom &&
    lines.some(r => r.bottom <= pos.top && r.bottom > pos.top - 36 && r.right > pos.left - 40 && r.left < pos.left + width + 40));
  const edge = pos.left < viewLeft + 48 ? "left" : pos.left + width > viewRight - 48 ? "right" : undefined;
  return { ...pos, ...size, tipBelow, edge, quote };
}

export function SelectionShare({ scroll, context }: { scroll: Scroll; context: () => Omit<ShareCtx, "range" | "fragments"> }) {
  const select = useQuoteAction();
  const canQuote = !!select;
  const [anchor, setAnchor] = useState<ReturnType<typeof position>>(null);
  const request = useRef(0);
  useLayoutEffect(() => {
    const root = scroll.current;
    if (!root) return;
    let timer: ReturnType<typeof setTimeout>;
    const update = () => {
      const range = currentSelection(root);
      const quote = !!(canQuote && range && selectedQuote(range));
      setAnchor(range && rangeFragments(range, root, true) ? position(root, range, quote) : null);
    };
    const settle = () => { clearTimeout(timer); timer = setTimeout(update, 180); };
    const viewport = window.visualViewport;
    // 收起侧栏、拖动分栏时窗口尺寸不变，正文却会重新换行。
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(update) : null;
    observer?.observe(root);
    document.addEventListener("selectionchange", settle);
    root.addEventListener("scroll", update, { capture: true, passive: true });
    window.addEventListener("resize", update);
    viewport?.addEventListener("resize", update);
    viewport?.addEventListener("scroll", update, { passive: true });
    update();
    return () => {
      request.current++;
      clearTimeout(timer);
      observer?.disconnect();
      document.removeEventListener("selectionchange", settle);
      root.removeEventListener("scroll", update, true);
      window.removeEventListener("resize", update);
      viewport?.removeEventListener("resize", update);
      viewport?.removeEventListener("scroll", update);
    };
  }, [scroll, canQuote]);

  if (!anchor) return null;
  const open = async () => {
    const root = scroll.current;
    setAnchor(null);
    if (!root) return;
    // 点击时提取正文。懒加载期间的滚动或 Markdown 重绘不会改变这份分享内容。
    const fragments = rangeFragments(currentSelection(root), root, true);
    if (!fragments) return;
    const info = context(), mine = ++request.current;
    try {
      const { openShare } = await import("./ShareSheet.tsx");
      if (request.current === mine && root.isConnected) openShare({ ...info, fragments });
    } catch (e) {
      if (request.current === mine) toastImportError("分享没载进来：{0}", e);
    }
  };
  const quoteSelection = () => {
    setAnchor(null);
    const root = scroll.current;
    const range = root && currentSelection(root);
    if (!root || !select || !range || !rangeFragments(range, root, true)) return;
    const quote = selectedQuote(range);
    if (!quote) return;
    document.getSelection()?.removeAllRanges();
    select(quote);
  };
  const { left, top, width, height, hitPad, tipBelow, edge } = anchor;
  return <div class="nx-selection" role="group" aria-label={t("操作")}
    style={{ left: `${left}px`, top: `${top}px`, width: `${width}px`, height: `${height}px`, "--hit-pad": `${hitPad}px` }}
    data-tip-below={tipBelow || undefined} data-edge={edge}
    onPointerDown={e => { if (e.pointerType !== "mouse") e.preventDefault(); }}
    onMouseDown={e => e.preventDefault()}>
    {anchor.quote && select && <button type="button" data-act="quote-selection" aria-label={t("引用回复")} onClick={quoteSelection}>
      <svg viewBox="0 0 20 20" aria-hidden="true">
        <path d="M4.5 3.5h11a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H10L6 17.5v-3H4.5a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2Z" />
        <path d="M8.5 7.5h-1v1.4h1q0 1.3-1.2 2m5.2-3.4h-1v1.4h1q0 1.3-1.2 2" />
      </svg>
    </button>}
    <button type="button" data-act="share-selection" aria-label={t("分享所选")} onClick={() => void open()}>
      <svg viewBox="0 0 20 20" aria-hidden="true">
        <path d="m11 3 6.5 6-6.5 6v-3.5c-4 0-6.7 1.1-8.5 4.5.3-6.2 3.3-9.1 8.5-9.5Z" />
      </svg>
    </button>
  </div>;
}
