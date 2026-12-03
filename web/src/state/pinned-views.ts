// 固定到左侧导航栏的自定义功能视图信号（轻量纯 TS，守住首屏 main.js 80KB 预算）。
import { signal } from "@preact/signals";

export type ViewIconName = "chart" | "wallet" | "send" | "globe" | "layers" | "terminal" | "sparkles" | "table";
export interface PinnedViewItem { id: string; name: string; shortName: string; icon: ViewIconName }

const KEY = "ownward-pinned-views-v1";
const ICON_D: Record<string, string> = {
  wallet: "M3 5.5h14v9H3zm9.5 2.5H17v2h-4.5z",
  chart: "M3.2 4.5h13.6v11H3.2zM6 12.5 9 9.5l2.4 2 2.8-3.5",
  send: "M3 9.4 17 3.2l-4.5 13.6-3-5.5zm6.5 1.9 3.3-3.3",
  globe: "M10 3a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM3 10h14M10 3c2 2 2.8 4.4 2.8 7s-.8 5-2.8 7c-2-2-2.8-4.4-2.8-7S8 5 10 3z",
  terminal: "M3 4.2h14v11.6H3zm3.2 4 2.6 2-2.6 2m4.2 0h3.4",
  sparkles: "m10 3 1.6 4.4L16 9l-4.4 1.6L10 15l-1.6-4.4L4 9l4.4-1.6z",
  table: "M3.2 4.2h13.6v11.6H3.2zM3.2 8.2h13.6M8.2 8.2v7.6",
};

function readCached(): PinnedViewItem[] {
  try {
    const a = JSON.parse(localStorage.getItem(KEY) || "[]");
    return Array.isArray(a) ? a.filter((x) => x && typeof x.id === "string") : [];
  } catch { return []; }
}

export const pinnedViews = signal<PinnedViewItem[]>(readCached());

export function applyPinnedViews(list: PinnedViewItem[]): void {
  pinnedViews.value = list;
  try { localStorage.setItem(KEY, JSON.stringify(list)); } catch {}
}

export async function refreshPinnedViews(): Promise<void> {
  try {
    const j = await fetch("/api/plugins/views", { credentials: "same-origin" }).then((r) => (r.ok ? r.json() : null));
    if (j?.ok && Array.isArray(j.pinned)) applyPinnedViews(j.pinned);
  } catch {}
}

export const viewIconPath = (icon: string): string => ICON_D[icon] || "m10 3.5 6.5 3.5L10 10.5 3.5 7zm-6.5 7L10 14l6.5-3.5";
