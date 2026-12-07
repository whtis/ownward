// 「系统状态」分节的内部子页签状态（运行状态 | 用量统计），留在设置页 chunk 内、不进 main.js。
import { signal } from "@preact/signals";

export type StatusSubTab = "runtime" | "usage";
export const statusSubTab = signal<StatusSubTab>("runtime");
