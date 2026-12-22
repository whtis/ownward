// 结论：一眼看到「办成什么样了」。
// - 普通任务：直接渲染最终答复 markdown（有会话的一件事主区用 ReportCard，这里只剩 ask / PR 卡与没有会话模型时的兜底）；
// - 线程卡（kind thread）：只渲染这一问与它的回答——同一个会话里人问过别的事，不能串进来；
// - 主助手没派出去的一问（ask）/ PR 卡：卡片本身就是结论。
import { safeUrl } from "../conversation/md.ts";
import { t } from "../i18n.ts";
import { navigate } from "../router.ts";
import { formatTime } from "../time.ts";
import type { WorkItem, WorkItemDetailResponse } from "../types.ts";
import { Md, UserText } from "./bits.tsx";
import { assistantName } from "../state/assistant-name.ts";

export function ConclusionView({ item, data, loading, error }: { item: WorkItem; data: WorkItemDetailResponse | null; loading: boolean; error: string }) {
  if (item.kind === "pr") {
    const url = safeUrl(item.links?.url);
    return (
      <div class="nx-concl">
        <div class="nx-final"><div class="nx-concl-k">{t(item.reason || "请你 Review")}</div><div class="nx-concl-title">{item.title}</div>
          {url && <a class="nx-btn" href={url} target="_blank" rel="noopener">{t("去 GitHub")} ›</a>}</div>
      </div>
    );
  }
  if (item.kind === "ask") return (
    <div class="nx-concl">
      <div class="nx-final">
        <div class="nx-concl-k">{t("你问 {0} 的", assistantName())}</div><div class="nx-concl-title">{data?.ask || item.title}</div>
        {item.conclusion ? <Md outputFiles text={item.conclusion} class="nx-doc" /> : <div class="nx-dim">{t(item.reason || "还没有安排")}</div>}
        <div class="nx-dim">{t("在下面的输入框补一句会发给 {0}；要交给哪个角色，", assistantName())}<button type="button" class="nx-link" onClick={() => navigate({ item: "assistant" })}>{t("在主助手对话里选")}</button></div>
      </div>
    </div>
  );
  if (!data?.item) return <div class="nx-state" data-state={error ? "error" : "loading"}>{error || (loading ? t("正在载入…") : t("还没有结论"))}</div>;
  const it = data.item;
  // 线程：只这一问的问与答（服务端 thread.messages 只有 user / assistant，取最后一条 assistant 当这一问的回答）
  if (data.thread) {
    const th = data.thread, answer = [...th.messages].reverse().find((m) => m.role === "assistant");
    return (
      <div class="nx-concl">
        <div class="nx-q"><div class="nx-msg-who">{t("我")} <span class="mono">{formatTime(th.startedAt, "short")}</span></div><UserText text={th.ask} /></div>
        {answer ? <div class="nx-final"><Md outputFiles text={answer.text} class="nx-doc" /></div> : <div class="nx-state">{t(item.column === "running" ? "还在办，办完结论会出现在这里" : "这一问还没有回答")}</div>}
      </div>
    );
  }
  const text = data.report || it.final;
  return (
    <div class="nx-concl">
      {text ? <div class="nx-final"><Md outputFiles text={text} class="nx-doc" /></div> : <div class="nx-state">{t(it.turn === "running" ? "还在办，办完结论会出现在这里" : "还没有结论")}</div>}
    </div>
  );
}
