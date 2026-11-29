import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { t } from "../i18n.ts";
import { toastImportError } from "../lazy.tsx";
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

function position(root: HTMLElement, range: Range): Anchor | null {
  const bounds = root.getBoundingClientRect();
  const viewport = window.visualViewport;
  const viewLeft = viewport?.offsetLeft ?? 0, viewTop = viewport?.offsetTop ?? 0;
  const viewRight = viewLeft + (viewport?.width ?? window.innerWidth);
  const viewBottom = viewTop + (viewport?.height ?? window.innerHeight);
  const left = Math.max(viewLeft, bounds.left) + 8, right = Math.min(viewRight, bounds.right) - 8;
  const top = Math.max(viewTop, bounds.top) + 8, bottom = Math.min(viewBottom, bounds.bottom) - 8;
  const width = Math.min(120, right - left);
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
  const [anchor, setAnchor] = useState<Anchor | null>(null);
  const request = useRef(0);
  useLayoutEffect(() => {
    const root = scroll.current;
    if (!root) return;
    let timer: ReturnType<typeof setTimeout>;
    const update = () => {
      const range = currentSelection(root);
      setAnchor(range && rangeFragments(range, root, true) ? position(root, range) : null);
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
  }, [scroll]);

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
  return <button type="button" class="nx-btn" data-act="share-selection"
    style={{ position: "fixed", zIndex: 3, left: `${anchor.left}px`, top: `${anchor.top}px`, width: `${anchor.width}px`, height: `${anchor.height}px`, boxShadow: "var(--shadow-popover)" }}
    onPointerDown={(e) => { if (e.pointerType !== "mouse") e.preventDefault(); }}
    onMouseDown={(e) => e.preventDefault()} onClick={() => void open()}>{t("分享所选")}</button>;
}
