import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { t } from "../i18n.ts";
import { toastImportError } from "../lazy.tsx";
import type { MessageQuote } from "../conversation/reply.ts";
import { useQuoteAction } from "../work/ReplyQuote.tsx";
import { rangeFragments } from "./model.ts";
import type { ShareCtx } from "./ShareSheet.tsx";

type Scroll = { readonly current: HTMLElement | null };
type Anchor = { left: number; top: number; width: number; height: number };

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

function position(root: HTMLElement, range: Range, quote: boolean): Anchor | null {
  const bounds = root.getBoundingClientRect();
  const viewport = window.visualViewport;
  const viewLeft = viewport?.offsetLeft ?? 0, viewTop = viewport?.offsetTop ?? 0;
  const viewRight = viewLeft + (viewport?.width ?? window.innerWidth);
  const viewBottom = viewTop + (viewport?.height ?? window.innerHeight);
  const left = Math.max(viewLeft, bounds.left) + 8, right = Math.min(viewRight, bounds.right) - 8;
  const top = Math.max(viewTop, bounds.top) + 8, bottom = Math.min(viewBottom, bounds.bottom) - 8;
  const width = Math.min(quote ? 228 : 120, right - left);
  const height = window.matchMedia("(pointer: coarse), (max-width: 760px)").matches ? 44 : 28;
  if (width < 80 || bottom - top < height) return null;
  // 长选区锚定在视野内最后一行，避免按钮挡住顶栏和输入框。
  const line = Array.from(range.getClientRects()).findLast((r) => r.width > 0 && r.height > 0 &&
    r.bottom > top && r.top < bottom && r.right > left && r.left < right);
  if (!line) return null;
  const below = line.bottom + 6, above = line.top - height - 6;
  const y = below + height <= bottom ? below : Math.max(top, above);
  return { left: Math.max(left, Math.min(line.right - width, right - width)), top: y, width, height };
}

export function SelectionShare({ scroll, context }: { scroll: Scroll; context: () => Omit<ShareCtx, "range" | "fragments"> }) {
  const select = useQuoteAction();
  const canQuote = !!select;
  const [anchor, setAnchor] = useState<(Anchor & { quote: boolean }) | null>(null);
  const request = useRef(0);
  useLayoutEffect(() => {
    const root = scroll.current;
    if (!root) return;
    let timer: ReturnType<typeof setTimeout>;
    const update = () => {
      const range = currentSelection(root);
      const quote = !!(canQuote && range && selectedQuote(range));
      const pos = range && rangeFragments(range, root, true) ? position(root, range, quote) : null;
      setAnchor(pos && { ...pos, quote });
    };
    const settle = () => { clearTimeout(timer); timer = setTimeout(update, 180); };
    const viewport = window.visualViewport;
    document.addEventListener("selectionchange", settle);
    root.addEventListener("scroll", update, { capture: true, passive: true });
    window.addEventListener("resize", update);
    viewport?.addEventListener("resize", update);
    viewport?.addEventListener("scroll", update, { passive: true });
    update();
    return () => {
      request.current++;
      clearTimeout(timer);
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
  const style = { position: "fixed", zIndex: 3, top: `${anchor.top}px`, height: `${anchor.height}px`, boxShadow: "var(--shadow-popover)" } as const;
  const width = anchor.quote ? (anchor.width - 4) / 2 : anchor.width;
  const keep = {
    onPointerDown: (e: PointerEvent) => { if (e.pointerType !== "mouse") e.preventDefault(); },
    onMouseDown: (e: MouseEvent) => e.preventDefault(),
  };
  return <>
    {anchor.quote && select && <button type="button" class="nx-btn" data-act="quote-selection" {...keep}
      style={{ ...style, left: anchor.left, width }} onClick={quoteSelection}>{t("引用回复")}</button>}
    <button type="button" class="nx-btn" data-act="share-selection" {...keep}
      style={{ ...style, left: anchor.left + anchor.width - width, width }} onClick={() => void open()}>{t("分享所选")}</button>
  </>;
}
