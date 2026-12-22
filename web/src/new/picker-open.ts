// ＋ 新建选择器开着没有：单独一个只有信号的文件，shortcuts.ts（纯逻辑、根目录 bun test 也跑）引它不会连带 pane.tsx 这些 TSX
import { signal } from "@preact/signals";
import type { Route } from "../route.ts";

export const pickerOpen = signal(false);
// 仅本次键盘确认的目标，工作区聚焦后即消费。重选当前角色也能再次请求。
export const keyboardPick = signal<Route | null>(null);
