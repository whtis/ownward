// ＋ 新建选择器开着没有：单独一个只有信号的文件，shortcuts.ts（纯逻辑、根目录 bun test 也跑）引它不会连带 pane.tsx 这些 TSX
import { signal } from "@preact/signals";

export const pickerOpen = signal(false);
