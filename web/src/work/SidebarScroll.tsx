import type { ComponentChildren, RefObject } from "preact";
import { useLayoutEffect, useRef } from "preact/hooks";
import { desktopBridge } from "../desktop-bridge.ts";

// macOS WebKit 在约 2048 个页面像素处切换整层和分块绘制。WKWebView 的
// devicePixelRatio 包含页面缩放，无法单独区分屏幕倍率，兼顾 1×、2× 两个边界。
function layerBand(list: HTMLElement) {
  const pixels = list.scrollHeight * window.devicePixelRatio;
  return pixels > 4096 ? 2 : pixels > 2048 ? 1 : 0;
}

export function SidebarScroll({ scrollRef, onScroll, children }: {
  scrollRef: RefObject<HTMLDivElement | null>;
  onScroll?: () => void;
  children: ComponentChildren;
}) {
  const content = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const list = scrollRef.current;
    if (!list || !content.current || typeof ResizeObserver === "undefined") return;
    let band = layerBand(list);
    const check = () => {
      if (!list.clientHeight) return;
      const next = layerBand(list);
      if (band === next) return;
      band = next;

      // 在绘制前让 WebKit 释放旧滚动图层，避免 WKCompositingLayer 循环引用。
      // hidden 保持可编程滚动，保留原节点、焦点及事件监听器。
      const top = list.scrollTop;
      const overflow = list.style.overflowY;
      list.style.overflowY = "hidden";
      void list.offsetHeight; // 必须提交中间布局，否则 WebKit 会合并两次样式修改。
      list.style.overflowY = overflow;
      if (list.scrollTop !== top) list.scrollTop = top;
    };
    const observer = new ResizeObserver(check);
    observer.observe(content.current);
    observer.observe(list);
    window.addEventListener("resize", check);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", check);
    };
  }, [scrollRef]);

  return (
    <div class="nx-sb-matters" ref={scrollRef} onScroll={onScroll}>
      {desktopBridge() ? <div class="nx-sb-content" ref={content}>{children}</div> : children}
    </div>
  );
}
