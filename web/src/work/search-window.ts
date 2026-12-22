import { useEffect, useState } from "preact/hooks";
import { getJSON } from "../api.ts";
import type { Msg } from "../conversation/fold.ts";
import type { ConvModel } from "../conversation/view-model.ts";
import type { SearchFocus } from "../palette/focus.ts";

type Window = { messages: Msg[]; omitted: number; matchedOrd: number };
function matches(m: Msg | undefined, { hit, query }: SearchFocus) {
  return m && m.role === hit.role && (!hit.ts || m.ts === hit.ts)
    && m.text?.toLowerCase().includes(query.toLowerCase()) && m.text.includes(hit.snippet.replace(/^…|…$/g, ""));
}

/** 只在旧消息不在本页或回执使序号偏移时单取历史窗口。保持活跃会话的轮询窗口与输入状态不变。 */
export function useSearchWindow(focus: SearchFocus | null, model: ConvModel, first: number) {
  const [page, setPage] = useState<{ focus: SearchFocus; data: Window | null } | null>(null);
  const ord = focus?.hit.ord;
  const local = focus && ord !== undefined && matches(model.msgs[ord - model.base], focus);
  const request = !local && ord !== undefined ? focus : null;
  useEffect(() => {
    if (!request) return;
    const ctrl = new AbortController();
    void getJSON<Window>(`/api/dev/messages?id=${encodeURIComponent(request.hit.taskId)}&around=${ord}&indexKey=${encodeURIComponent(request.hit.indexKey || "")}`, { signal: ctrl.signal })
      .then((data) => {
        if (!ctrl.signal.aborted) setPage({ focus: request, data });
      }, () => { if (!ctrl.signal.aborted) setPage({ focus: request, data: null }); });
    return () => ctrl.abort();
  }, [request]);
  const data = local ? { messages: model.msgs, omitted: model.base, matchedOrd: ord! } : page?.focus === request ? page.data : null;
  const pending = !!request && page?.focus !== request;
  if (!data || !focus || !matches(data.messages[data.matchedOrd - data.omitted], focus)) return { pending };
  const mi = data.matchedOrd;
  if (mi >= first && matches(model.msgs[mi - model.base], focus)) return { pending, mi };
  // 首屏只渲染 60 段。单独展示命中附近的对话，不能把中间几千轮全展开或混成连续的对话。
  const start = Math.max(data.omitted, mi - 24), end = Math.min(mi + 25, first > mi ? first : Infinity);
  const earlier = data.messages.slice(start - data.omitted, end - data.omitted)
    .map((m, i) => ({ m, index: start + i })).filter(({ m }) => (m.role === "user" || m.role === "assistant") && m.text);
  return { pending, mi, earlier };
}
