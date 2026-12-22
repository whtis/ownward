import { useLayoutEffect, useRef } from "preact/hooks";
import { t } from "../i18n.ts";
import { toast } from "../state/toast.ts";
import type { SearchFocus } from "./focus.ts";

/** 只操作选中消息的正文文本节点，不把查询拼入 Markdown 或 HTML，也不匹配头像、时间、操作按钮。 */
function markBody(row: HTMLElement, { query, hit }: SearchFocus) {
  const body = row.querySelector(".nx-md, .nx-rm-ev-text") || row;
  const walker = document.createTreeWalker(body, 4 /* SHOW_TEXT */);
  const needle = query.toLowerCase();
  const texts: Text[] = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (!n.parentElement?.closest("button,.nx-cv-who,.nx-rm-ev-who,.nx-rr-head") && n.textContent?.toLowerCase().includes(needle)) texts.push(n as Text);
  }
  const cleanup: (() => void)[] = [];
  let first: HTMLElement | undefined;
  const mark = (s: string) => {
    const el = document.createElement("mark");
    el.className = "nx-found-word";
    el.textContent = s;
    first ??= el;
    return el;
  };
  for (const node of texts) {
    const text = node.data, lower = text.toLowerCase(), parts: ChildNode[] = [];
    let i = 0;
    for (let pos = lower.indexOf(needle); pos >= 0; pos = lower.indexOf(needle, i)) {
      if (pos > i) parts.push(document.createTextNode(text.slice(i, pos)));
      i = pos + needle.length;
      parts.push(mark(text.slice(pos, i)));
    }
    if (i < text.length) parts.push(document.createTextNode(text.slice(i)));
    node.replaceWith(...parts);
    cleanup.push(() => { parts[0]?.replaceWith(node); for (const part of parts.slice(1)) part.parentNode?.removeChild(part); });
  }
  // 链接地址、附件标记等原文有命中，格式化后可能不再可见。保留与搜索结果相同的原文片段。
  if (!first) {
    const excerpt = document.createElement("div");
    excerpt.className = "nx-found-excerpt";
    const pos = hit.snippet.toLowerCase().indexOf(needle);
    if (pos >= 0) {
      excerpt.append(hit.snippet.slice(0, pos), mark(hit.snippet.slice(pos, pos + needle.length)), hit.snippet.slice(pos + needle.length));
      (row.querySelector(".nx-cv-body,.nx-rm-ev-body") || row).prepend(excerpt);
      cleanup.push(() => excerpt.remove());
    }
  }
  return { target: first || row, dispose: () => cleanup.forEach((f) => f()) };
}

export function useLocate(
  ref: { current: HTMLElement | null }, focus: SearchFocus | null, ready: boolean,
  locate?: (target: HTMLElement) => void,
) {
  const placed = useRef<SearchFocus | null>(null), warned = useRef<SearchFocus | null>(null);
  const active = useRef<ReturnType<typeof markBody> | null>(null);
  const clear = () => { active.current?.dispose(); active.current = null; };
  useLayoutEffect(() => clear, [focus]);
  useLayoutEffect(() => {
    if (!ready || !ref.current || focus?.hit.field !== "message" || !focus.query) return;
    if (active.current && ref.current.contains(active.current.target)) return;
    const row = ref.current.querySelector<HTMLElement>("[data-search-hit]");
    if (!row) {
      if (placed.current !== focus && warned.current !== focus) toast(t("未找到原消息，内容可能已更新"), "bad");
      warned.current = focus;
      return;
    } else {
      clear();
      active.current = markBody(row, focus);
      // 后台刷新可以重建标记，但不能再抢一次滚动。
      if (placed.current !== focus) {
        if (locate) locate(active.current.target);
        else active.current.target.scrollIntoView?.({ block: "center" });
      }
    }
    placed.current = focus;
  });
}
