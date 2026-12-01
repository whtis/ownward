// 汇报卡（有结论时主区第一眼，DESIGN.md §6）：头行 结果 · 轮数 · 用时 · verify / 预发布；正文；指标行 文件 diffstat · 测试 · 评审 · PR；
// 动作行 看改动 · 开 PR / 打开 PR · 标记已上线 · 追问 · 右侧「标记已读」。数据沿用结论 / 流水线 / 会话 view-model，没有的读数不画。
// 各段产物（方案 / 改动文件 / 自测 / 评审意见 / 时间线）折在卡底「各段产物」里（ConclusionView 的 PipelineDetails）。
// 正文和下面对话里那条回复是同一段话时（不走流水线的任务），卡里只放第一段 +「看完整答复 ↓」，全文只在对话里留一份（W17，2026-11-06 用户定）。
import { useEffect } from "preact/hooks";
import { safeUrl } from "../conversation/md.ts";
import { segmentEdits } from "../conversation/split.ts";
import { latestErrors, type ConvModel } from "../conversation/view-model.ts";
import { parseStatLine } from "../conversation/diff.ts";
import { t } from "../i18n.ts";
import { openDrawer } from "../state/drawer.ts";
import { markSeen } from "../state/work.ts";
import { durationText } from "../time.ts";
import type { WorkItem, WorkItemDetail, WorkItemDetailResponse } from "../types.ts";
import { markReleased, repoAct, retryPipeline } from "./actions.ts";
import { Md } from "./bits.tsx";
import { allVerifications, duplicateReplyIndex, leadOf, outcomeOf, prMetric, reviewMetric, testMetric, type Metric } from "./card-model.ts";
import { focusComposer } from "./Composer.tsx";
import { isCodePipeline, PipelineDetails } from "./ConclusionView.tsx";
import { loadRepo, repoOf } from "./repo-state.ts";
import { segLimit } from "../state/session.ts";

/** 汇报正文：实现段的 summary > 服务端整理的 report / 最终答复 > 线程的回答 > 看板上的结论一句 */
function bodyOf(item: WorkItem, data: WorkItemDetailResponse | null): string {
  const it = data?.item, pl = it?.pipeline;
  if (data?.thread) return [...data.thread.messages].reverse().find((m) => m.role === "assistant")?.text || "";
  if (isCodePipeline(pl)) {
    const impl = [...pl.runs].reverse().find((r) => (r.stage === "implement" || r.stage === "fix") && r.endedAt);
    const sum = (impl?.artifacts as { summary?: string } | undefined)?.summary;
    if (sum) return sum;
  }
  const rep = data?.report || "", fin = it?.final || "";
  return (rep && (!fin || !fin.startsWith(rep)) ? rep : fin || rep) || item.conclusion || "";
}

const GLYPH = { ok: "✓", bad: "✕", wait: "◆" } as const;

export function ReportCard({ item, data, model, sessionId }: { item: WorkItem; data: WorkItemDetailResponse | null; model: ConvModel | null; sessionId: string }) {
  const task: WorkItemDetail | null = data?.item || null, pl = task?.pipeline || null;
  useEffect(() => { if (sessionId) void loadRepo(sessionId); }, [sessionId, task?.endedAt]);
  const repo = repoOf(sessionId)?.status || null;
  const body = bodyOf(item, data);
  const dup = model ? duplicateReplyIndex(body, model, model.segs.length - segLimit.value) : -1;
  const short = dup >= 0 ? leadOf(body) : null;
  const toReply = () => document.querySelector(`.nx-msg[data-mi="${dup + (model?.base || 0)}"]`)?.scrollIntoView({ block: "start", behavior: "smooth" });
  const vs = allVerifications(model);
  const outcome = outcomeOf({ pipeline: pl, status: task?.status, exitCode: task?.exitCode, hasConclusion: !!body, latestErrors: model ? latestErrors(model) : 0 }, t);
  const rounds = pl ? pl.runs.filter((r) => r.endedAt).length : model?.segs.length || 0;
  const dur = task?.startedAt ? durationText((Date.parse(task.endedAt || "") || item.lastAt || 0) - Date.parse(task.startedAt), t) : "";
  const gates = vs.filter((v) => /verify|预发布|stag(e|ing)/i.test(`${v.label} ${v.scope}`));
  // 文件数：仓库 diffstat（含 agent 已提交的）> 会话里认出的编辑
  const stat = repo ? parseStatLine(repo.diffStat) : null;
  const edited = model ? new Set(model.segs.flatMap((s) => segmentEdits(model.msgs, s))).size : 0;
  const files: Metric | null = stat ? { key: "files", label: "文件", value: t("{0} 个文件", stat.files), add: stat.add, del: stat.del } : edited ? { key: "files", label: "文件", value: t("{0} 个文件", edited) } : null;
  const metrics = [files, testMetric(pl, vs, t), reviewMetric(pl, t), prMetric(repo?.pr, pl?.prUrl || item.pipeline?.prUrl, t)].filter((m): m is Metric => !!m);
  const prUrl = safeUrl(repo?.pr?.url || pl?.prUrl || item.pipeline?.prUrl || "");
  const code = isCodePipeline(pl);
  const canSeen = item.acts.includes("seen") && !item.seen;
  return (
    <article class="nx-report" aria-label={t("汇报")} data-outcome={outcome.glyph}>
      <div class="nx-report-head">
        <span class="nx-report-outcome" data-glyph={outcome.glyph}>{GLYPH[outcome.glyph]} {outcome.text}</span>
        {rounds > 0 && <><span class="nx-sep">·</span><span>{t("{0} 轮", rounds)}{dur ? ` · ${dur}` : ""}</span></>}
        {gates.length > 0 && <><span class="nx-sep">·</span><span>{gates.map((v) => `${v.label} ${t(v.ok === true ? "通过" : v.ok === false ? "失败" : "看不出结果")}`).join(" · ")}</span></>}
        <span class="nx-spacer" />
        {task?.branch && <span class="mono nx-report-branch">{task.branch}</span>}
      </div>
      {short ? <div class="nx-report-body nx-report-lead"><Md text={short.lead} class="nx-doc" />{short.more && <button type="button" class="nx-act nx-report-full" onClick={toReply}>{t("看完整答复")} ↓</button>}</div>
        : body ? <Md text={body} class="nx-report-body nx-doc" /> : <div class="nx-report-body nx-dim">{t(pl ? "流水线还没给出汇报" : "还没有结论")}</div>}
      {metrics.length > 0 && (
        <div class="nx-report-metrics">
          {metrics.map((m) => (
            <span class="nx-metric" key={m.key} data-tone={m.tone || undefined}>
              {m.key === "files" ? <span class="nx-ds">{m.value}{m.add !== undefined && <> <span class="p">+{m.add}</span> <span class="m">−{m.del}</span></>}</span>
                : <>{t(m.label)} {m.url && safeUrl(m.url) ? <a href={safeUrl(m.url)} target="_blank" rel="noopener"><b>{m.value}</b></a> : <b>{m.value}</b>}{m.note && <span class="nx-dim"> · {m.note}</span>}</>}
            </span>
          ))}
        </div>
      )}
      <div class="nx-report-acts">
        <button type="button" class="nx-act" onClick={() => openDrawer("changes")}>{t("看改动")}</button>
        {prUrl ? <a class="nx-act" href={safeUrl(prUrl)} target="_blank" rel="noopener">{t("打开 PR")}</a>
          : code && pl.status === "done" && <button type="button" class="nx-act" onClick={() => void repoAct(sessionId, "pr").then(() => loadRepo(sessionId, true))}>{t("开 PR")}</button>}
        {pl && pl.status === "done" && !pl.released && task && <button type="button" class="nx-act" onClick={() => void markReleased(task.id)}>{t("标记已上线")}</button>}
        {pl && (pl.status === "waiting" || pl.status === "stopped") && task && <button type="button" class="nx-act" onClick={() => void retryPipeline(task.id)}>{t("从这一段重来")}</button>}
        <button type="button" class="nx-act" onClick={focusComposer}>{t("追问")}</button>
        <span class="nx-spacer" />
        {canSeen && <button type="button" class="nx-btn sm" onClick={() => void markSeen([item.id])}>{t("标记已读")}</button>}
      </div>
      {code && <details class="nx-report-more"><summary>{t("各段产物与时间线")}</summary><PipelineDetails pl={pl} /></details>}
    </article>
  );
}
