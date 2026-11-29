// 无障碍的全局部分（W5）：弹层（aria-modal 对话框、窄屏抽屉 sheet）的焦点陷阱与关闭后焦点回位。
// 各弹层自己管 Esc 关闭（它们早就有），这里只补两件它们各写各的、容易漏的事：
//   ① Tab / Shift+Tab 在最上层弹层里循环，不漏到背后的页面；弹层出来时焦点还在外面就挪进去（第一个可聚焦元素）；
//   ② 弹层从 DOM 里消失、焦点掉回 <body> 时，回到打开它之前聚焦的那个元素（触发按钮）。
// 纯逻辑（topLayer / cycleTarget）有单测（a11y.test.ts），绑定在 main 里只跑一次。
export const FOCUSABLE = 'a[href],button:not([disabled]),input:not([disabled]):not([type="hidden"]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';
export const LAYER = '[aria-modal="true"],[data-overlay="true"]';

/** 最上层的弹层：DOM 里最后一个（弹层都挂在 app 根的末尾，后开的在后） */
export function topLayer(doc: Document = document): HTMLElement | null {
  const all = doc.querySelectorAll<HTMLElement>(LAYER);
  return all.length ? all[all.length - 1]! : null;
}

export function focusables(root: Element): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => !el.closest("[hidden],[inert]") && el.getAttribute("aria-hidden") !== "true");
}

/** Tab 之后该落在哪：在陷阱里循环；焦点在外面就进到第一个（Shift 进最后一个）。null = 不用管（浏览器默认就对） */
export function cycleTarget(items: readonly HTMLElement[], active: Element | null, back: boolean): HTMLElement | null {
  if (!items.length) return null;
  const i = active ? items.indexOf(active as HTMLElement) : -1;
  if (i < 0) return back ? items[items.length - 1]! : items[0]!;
  if (!back && i === items.length - 1) return items[0]!;
  if (back && i === 0) return items[items.length - 1]!;
  return null;
}

let bound = false;
export function bindA11y(doc: Document = document) {
  if (bound) return;
  bound = true;
  doc.addEventListener("keydown", (e) => {
    if (e.key !== "Tab" || e.altKey || e.ctrlKey || e.metaKey) return;
    const layer = topLayer(doc);
    if (!layer) return;
    const next = cycleTarget(focusables(layer), doc.activeElement && layer.contains(doc.activeElement) ? doc.activeElement : null, e.shiftKey);
    if (next) { e.preventDefault(); next.focus(); }
  }, true);
  // 弹层出现 / 消失：记住打开前的焦点，关掉后焦点掉回 body 就还回去
  const opener = new WeakMap<Element, Element>();
  let last: Element | null = null;
  doc.addEventListener("focusin", (e) => { const t = e.target as Element; if (!t.closest?.(LAYER)) last = t; }, true);
  const seen = new Set<Element>();
  new MutationObserver(() => {
    const now = new Set(doc.querySelectorAll(LAYER));
    let appeared = false;
    for (const el of now) if (!seen.has(el)) {
      seen.add(el);
      appeared = true;
      if (last && last.isConnected) opener.set(el, last);
    }
    // 新弹层出现时焦点进最上层那个：后开的对话框盖住 sheet 就进对话框；过程层在 sheet 背后出现时不能把焦点抢回去。
    if (appeared) setTimeout(() => {
      const top = topLayer(doc);
      if (top && !top.contains(doc.activeElement)) (focusables(top)[0] || top as HTMLElement).focus?.();
    }, 0);
    for (const el of [...seen]) if (!now.has(el)) {
      seen.delete(el);
      const back = opener.get(el) as HTMLElement | undefined;
      setTimeout(() => { if (back?.isConnected && (!doc.activeElement || doc.activeElement === doc.body)) back.focus?.(); }, 0);
    }
  }).observe(doc.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["aria-modal", "data-overlay"] });
}
