// 全局置顶列表 signal：独立零依赖模块，供 state/work.ts 在 SSE work 帧到达时即时同步，
// 避免把 task-actions.ts（及大量操作逻辑）拽进首屏 main.js 预算。
import { signal } from "@preact/signals";
import type { PinnedView } from "../work/task-types.ts";

export const pinned = signal<PinnedView[]>([]);
