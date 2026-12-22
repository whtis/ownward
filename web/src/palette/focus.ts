import { effect, signal } from "@preact/signals";
import { route } from "../router.ts";
import type { SearchHit } from "../types.ts";

// 仅本次站内跳转持有关键词，不带进 URL、历史记录或本地存储。重复选同一行也要重新定位。
export type SearchFocus = { hit: SearchHit; query: string };
export const searchFocus = signal<SearchFocus | null>(null);
effect(() => {
  const request = searchFocus.value;
  if (request && (route.value.tab !== "work" || route.value.item !== request.hit.taskId)) searchFocus.value = null;
});

export function focusFor(id: string) {
  const current = searchFocus.value;
  return current?.hit.taskId === id ? current : null;
}
