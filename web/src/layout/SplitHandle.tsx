// 统一可拖拽分割条：10px 隐形命中区 + 2px 悬停/拖拽态指示线 + 60fps CSS 变量直写 + 双击复位 + 键盘可达。
import { useEffect, useRef, useState } from "preact/hooks";
import { t } from "../i18n.ts";
import { clampPaneWidth, paneBounds, PANE_SPECS, resetPaneWidth, setPaneWidth, type PaneId } from "../state/panes.ts";

export interface SplitHandleProps {
  pane: PaneId;
  side: "left" | "right";
  label: string;
  value: number;
  cssVar: string;
  targetRef?: { current: HTMLElement | null };
  containerWidth?: number | (() => number);
  offsetPx?: number;
  overlay?: boolean;
  className?: string;
  onSnapCollapse?: () => void;
  onCommit?: (width: number) => void;
  onPreview?: (width: number, snapping: boolean) => void;
}

export function SplitHandle({
  pane,
  side,
  label,
  value,
  cssVar,
  targetRef,
  containerWidth,
  offsetPx = 0,
  overlay = false,
  className,
  onSnapCollapse,
  onCommit,
  onPreview,
}: SplitHandleProps) {
  const [dragging, setDragging] = useState(false);
  const [snapping, setSnapping] = useState(false);
  const cleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => () => { cleanupRef.current?.(); }, []);

  const resolveContainerWidth = (el: HTMLElement | null): number => {
    if (typeof containerWidth === "function") return containerWidth();
    if (typeof containerWidth === "number" && containerWidth > 0) return containerWidth;
    const host = targetRef?.current ?? el?.parentElement;
    return host?.getBoundingClientRect?.().width || (typeof window !== "undefined" ? window.innerWidth : 0);
  };

  const applyWidth = (host: HTMLElement | null, w: number) => {
    host?.style.setProperty(cssVar, `${w}px`);
  };

  const commit = (w: number, host: HTMLElement | null) => {
    const next = onCommit ? (onCommit(w), w) : setPaneWidth(pane, w);
    applyWidth(host, next);
  };

  const onPointerDown = (e: PointerEvent) => {
    if (e.button !== 0) return;
    const el = e.currentTarget as HTMLElement;
    const host = targetRef?.current ?? el.parentElement;
    const cw = resolveContainerWidth(el);
    const startX = e.clientX;
    const startVal = value;
    const snapBelow = onSnapCollapse ? PANE_SPECS[pane].snapCollapseBelow : undefined;
    let moved = false;
    let latest = startVal;
    let willSnap = false;

    setDragging(true);
    setSnapping(false);
    document.documentElement.setAttribute("data-nx-resizing", "true");
    try { el.setPointerCapture?.(e.pointerId); } catch { /* happy-dom / 非捕获设备忽略 */ }

    const onMove = (ev: PointerEvent) => {
      const dx = ev.clientX - startX;
      if (!moved && Math.abs(dx) < 2) return;
      moved = true;
      const raw = side === "left" ? startVal + dx : startVal - dx;
      const snap = snapBelow !== undefined && raw < snapBelow;
      const clamped = clampPaneWidth(pane, raw, cw, overlay);
      latest = clamped;
      if (snap !== willSnap) {
        willSnap = snap;
        setSnapping(snap);
      }
      applyWidth(host, clamped);
      onPreview?.(clamped, snap);
    };

    const finish = (cancelled: boolean) => {
      el.removeEventListener("pointermove", onMove);
      el.removeEventListener("pointerup", onUp);
      el.removeEventListener("pointercancel", onCancel);
      el.removeEventListener("lostpointercapture", onLost);
      try { if (el.hasPointerCapture?.(e.pointerId)) el.releasePointerCapture?.(e.pointerId); } catch { /* 忽略 */ }
      cleanupRef.current = null;
      document.documentElement.removeAttribute("data-nx-resizing");
      setDragging(false);
      setSnapping(false);
      if (cancelled || !moved) {
        applyWidth(host, value);
        return;
      }
      if (willSnap && onSnapCollapse) {
        applyWidth(host, value);
        onSnapCollapse();
        return;
      }
      commit(latest, host);
    };

    const onUp = () => finish(false);
    const onCancel = () => finish(true);
    const onLost = () => finish(false);

    el.addEventListener("pointermove", onMove);
    el.addEventListener("pointerup", onUp);
    el.addEventListener("pointercancel", onCancel);
    el.addEventListener("lostpointercapture", onLost);
    cleanupRef.current = () => finish(true);
    e.preventDefault();
  };

  const onDblClick = (e: MouseEvent) => {
    const el = e.currentTarget as HTMLElement;
    const host = targetRef?.current ?? el.parentElement;
    const def = PANE_SPECS[pane].def;
    if (onCommit) {
      onCommit(def);
      applyWidth(host, def);
    } else {
      // 偏好恢复默认值，当前布局仍须给正文留宽。偏好原本就是默认值时不会触发重绘。
      const next = resetPaneWidth(pane);
      applyWidth(host, Math.min(next, max));
    }
  };

  const onKeyDown = (e: KeyboardEvent) => {
    const el = e.currentTarget as HTMLElement;
    const host = targetRef?.current ?? el.parentElement;
    const cw = resolveContainerWidth(el);
    const bounds = paneBounds(pane, cw, overlay);
    const step = e.shiftKey ? 48 : 16;
    let next: number | null = null;
    if (e.key === "ArrowLeft") next = side === "left" ? value - step : value + step;
    else if (e.key === "ArrowRight") next = side === "left" ? value + step : value - step;
    else if (e.key === "Home") next = bounds.min;
    else if (e.key === "End") next = bounds.max;
    else if (e.key === "Enter" || e.key === "0") next = PANE_SPECS[pane].def;
    if (next === null) return;
    e.preventDefault();
    const clamped = clampPaneWidth(pane, next, cw, overlay);
    commit(clamped, host);
  };

  const { min, max } = paneBounds(pane, typeof containerWidth === "number" ? containerWidth : undefined, overlay);
  const posExpr = offsetPx
    ? `calc(var(${cssVar}, ${value}px) + ${offsetPx}px - 5px)`
    : `calc(var(${cssVar}, ${value}px) - 5px)`;
  const style = side === "left" ? { left: posExpr } : { right: posExpr };

  return (
    <div
      class={className ? `nx-split-handle ${className}` : "nx-split-handle"}
      style={style}
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuenow={Math.round(value)}
      aria-valuemin={min}
      aria-valuemax={max}
      tabIndex={0}
      title={t("拖拽调整宽度 · 双击恢复默认")}
      data-split-pane={pane}
      data-side={side}
      data-overlay={overlay ? "true" : undefined}
      data-dragging={dragging ? "true" : undefined}
      data-snap={snapping ? "true" : undefined}
      onPointerDown={onPointerDown}
      onDblClick={onDblClick}
      onKeyDown={onKeyDown}
    />
  );
}
