// 当前选中会话的只读 signal 壳：拆出独立轻量模块供 decisions.ts 订阅，不把轮询与缓存逻辑拽进首屏 main.js。
import { signal } from "@preact/signals";
import type { DevMessages } from "../types.ts";

export type SessionState = { id: string; dev: DevMessages | null; error: string; loadedAt: number };
export const session = signal<SessionState | null>(null);
