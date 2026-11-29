// 一行提示（右下角，2.6s 自己消失）。为什么要有：发送 / 撤回 / 中断这些动作的结果必须说出来——
// 撤不到（409）、被拒（403）、排队了，界面都得有一句话，不然人以为点了没反应（规则 9）。
import { signal } from "@preact/signals";

export type ToastAction = { label: string; run: () => void };
export type Toast = { id: number; text: string; tone: "info" | "bad"; action?: ToastAction };
export const toastNow = signal<Toast | null>(null);
let seq = 0, timer: ReturnType<typeof setTimeout> | undefined;

export function toast(text: string, tone: Toast["tone"] = "info", action?: ToastAction) {
  if (!text) return;
  toastNow.value = action ? { id: ++seq, text, tone, action } : { id: ++seq, text, tone };
  clearTimeout(timer);
  timer = setTimeout(() => { toastNow.value = null; }, action ? 8000 : tone === "bad" ? 4200 : 2600);
}
