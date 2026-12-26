// 进行中卡（在跑 / 等你，DESIGN.md §6）：头行 ● 在跑 或 ◐ 已暂停等你批准 · 第 n 轮 · 第 m 步 · 已用；
// 进度行 + 一段「上一轮交付 / 这一轮在做」。读数都来自会话 view-model 与看板投影，没有就不画。
import { segmentDurationMs } from "../conversation/split.ts";
import type { ConvModel } from "../conversation/view-model.ts";
import { t } from "../i18n.ts";
import { durationText } from "../time.ts";
import type { DevMessages, PendingItem, WorkItem, WorkItemDetail } from "../types.ts";
import { nowDoing, steps, STEP_MARK } from "./card-model.ts";
import { pendingKind } from "./decision-model.ts";
import { PrStatus } from "./PrStatus.tsx";

const oneLine = (s: unknown, n: number) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);

export function RunningCard({ item, task, model, dev, pending }: { item: WorkItem; task: WorkItemDetail | null; model: ConvModel; dev: DevMessages; pending: PendingItem[] }) {
  const segs = model.segs, last = segs[segs.length - 1];
  const waiting = pending.length > 0;
  const state = waiting ? "ask" : model.bgWaiting ? "wait" : "run";
  const head = waiting ? t(pending.every((p) => pendingKind(p) === "question") ? "已暂停，等你回答" : "已暂停，等你批准")
    : model.bgWaiting ? t("等后台任务汇报") : t("在跑");
  const n = segs.length, m = last ? (last.hasCallIds ? last.toolCalls : last.tools) : 0;
  const stepText = m ? (last?.hasCallIds ? t("第 {0} 次调用", m) : t("工具记录 {0} 条", m)) : "";
  const elapsed = last ? durationText(segmentDurationMs(last, model.msgs), t) : "";
  const prog = steps(item.nodes);
  // 上一轮交付：上一段最后一条进主对话的回复；这一轮在做：计划里进行中的 > 正在跑的工具 > 思考 > 流式尾巴
  const prev = segs.length > 1 ? segs[segs.length - 2] : null;
  const prevSay = prev ? [...prev.main].reverse().map((i) => model.msgs[i]).find((x) => x.role === "assistant")?.text : "";
  const lastI = last?.process.length ? last.process[last.process.length - 1] : -1, lastMsg = lastI >= 0 ? model.msgs[lastI] : null;
  const now = nowDoing({ plan: dev.plan, lastTool: lastMsg?.role === "tool" ? lastMsg : null, thinking: lastMsg?.role === "thinking", partial: dev.partial });
  return (
    <article class="nx-report nx-running" aria-label={t("进行中")} data-state={state}>
      <div class="nx-report-head">
        <span class="nx-run-state"><span class="nx-run-dot" aria-hidden="true" />{head}</span>
        <span class="nx-sep">·</span>
        <span>{[n ? t("第 {0} 轮", n) : "", stepText, elapsed ? t("已用 {0}", elapsed) : ""].filter(Boolean).join(" · ")}</span>
        {last?.errors ? <><span class="nx-sep">·</span><span class="nx-err">⚠ {t("{0} 出错", last.errors)}</span></> : null}
        <span class="nx-spacer" />
        {task?.branch && <span class="mono nx-report-branch">{task.branch}</span>}
      </div>
      <PrStatus rows={item.prTracking} prUrl={item.links?.prUrl} busy />
      {prog.length > 0 && (
        <div class="nx-steps" aria-label={t("进度")}>
          {prog.map((s, i) => <span class="nx-step" key={i} data-glyph={s.glyph}>{STEP_MARK[s.glyph]} {t(s.label)}{s.n ? ` ×${s.n}` : ""}</span>)}
        </div>
      )}
      {(prevSay || now) && (
        <p class="nx-running-text">
          {prevSay && <>{t("上一轮交付：")}{oneLine(prevSay, 200)}{now ? " " : ""}</>}
          {now && <>{t("这一轮在做：")}{now}</>}
        </p>
      )}
    </article>
  );
}
