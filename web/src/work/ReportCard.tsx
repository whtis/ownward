// 汇报卡（有结论时主区第一眼，DESIGN.md §6）：头行 结果 · 轮数 · 用时 · verify / 预发布；正文；指标行 文件 diffstat · 测试 · PR；
// 动作行 看改动 · 打开 PR · 追问 · 右侧「标记已读」。数据沿用结论 / 会话 view-model，没有的读数不画。
// 正文和下面对话里那条回复是同一段话时，卡里只放第一段 +「看完整答复 ↓」，全文只在对话里留一份（W17，2026-11-06 用户定）。
import { useEffect, useState } from "preact/hooks";
import { safeUrl } from "../conversation/md.ts";
import { matchSegmentTurnEnd, segmentEdits } from "../conversation/split.ts";
import { latestErrors, type ConvModel } from "../conversation/view-model.ts";
import { parseStatLine } from "../conversation/diff.ts";
import { t } from "../i18n.ts";
import { deliverTaskApi, fetchTaskDeliveryInfo, upgradeTaskToRoomApi, type DeliveryActionKind, type TaskDeliveryInfo } from "../rooms/api.ts";
import { navigate } from "../router.ts";
import { openDrawer } from "../state/drawer.ts";
import { roomsLabEnabled } from "../state/labs.ts";
import { toast } from "../state/toast.ts";
import { markSeen, refreshWork, workItems } from "../state/work.ts";
import { durationText } from "../time.ts";
import type { WorkItem, WorkItemDetail, WorkItemDetailResponse } from "../types.ts";
import { Md } from "./bits.tsx";
import { allVerifications, duplicateReplyIndex, leadOf, outcomeOf, prMetric, testMetric, type Metric } from "./card-model.ts";
import { focusComposer } from "./Composer.tsx";
import { PrStatus } from "./PrStatus.tsx";
import { loadRepo, repoOf } from "./repo-state.ts";
import { refreshSession, segLimit, session } from "../state/session.ts";

/** 汇报正文：服务端整理的 report / 最终答复 > 线程的回答 > 看板上的结论一句 */
function bodyOf(item: WorkItem, data: WorkItemDetailResponse | null): string {
  const it = data?.item;
  if (data?.thread) return [...data.thread.messages].reverse().find((m) => m.role === "assistant")?.text || "";
  const rep = data?.report || "", fin = it?.final || "";
  return (rep && (!fin || !fin.startsWith(rep)) ? rep : fin || rep) || item.conclusion || "";
}

const GLYPH = { ok: "✓", bad: "✕", wait: "◆" } as const;

export function ReportCard({ item, data, model, sessionId }: { item: WorkItem; data: WorkItemDetailResponse | null; model: ConvModel | null; sessionId: string }) {
  const task: WorkItemDetail | null = data?.item || null;
  const [delivery, setDeliverInfo] = useState<TaskDeliveryInfo | null>(null);
  const deliverInfo = delivery?.taskId === sessionId ? delivery : null;
  const [deliverBusy, setDeliverBusy] = useState(false);
  const roomsOn = roomsLabEnabled();
  useEffect(() => { if (sessionId) void loadRepo(sessionId); }, [sessionId, task?.endedAt]);
  const workTick = workItems.value?.generatedAt || "";
  useEffect(() => {
    if (!sessionId || !task?.branch) { setDeliverInfo(null); return; }
    let live = true;
    void fetchTaskDeliveryInfo(sessionId).then((r) => { if (live && r?.ok && r.capability) setDeliverInfo(r); }).catch(() => {});
    return () => { live = false; };
  }, [sessionId, task?.branch, task?.endedAt, roomsOn, workTick]);
  const runDeliver = async (action: DeliveryActionKind) => {
    if (!sessionId || deliverBusy || !deliverInfo || deliverInfo.workflowId) return;
    setDeliverBusy(true);
    const res = await deliverTaskApi(sessionId, action);
    setDeliverBusy(false);
    if (!res.ok) { toast(res.msg, "bad"); refreshSession(); return; }
    toast(res.msg || t("已启动交付"), "info");
    refreshSession();
    void fetchTaskDeliveryInfo(sessionId).then((r) => { if (r?.ok && r.capability) setDeliverInfo(r); }).catch(() => {});
    void loadRepo(sessionId, true);
    void refreshWork();
  };
  const upgradeRoom = async () => {
    if (!sessionId || deliverBusy) return;
    if (deliverInfo?.roomId) { navigate({ item: `room:${deliverInfo.roomId}`, turn: null }); return; }
    setDeliverBusy(true);
    const res = await upgradeTaskToRoomApi(sessionId, { includeQa: true });
    setDeliverBusy(false);
    if (!res.ok) { toast(res.msg, "bad"); return; }
    toast(t("已升级为协作室"), "info");
    void refreshWork();
    navigate({ item: `room:${res.room.id}`, turn: null });
  };
  const repo = repoOf(sessionId)?.status || null;
  const body = bodyOf(item, data);
  const dup = model ? duplicateReplyIndex(body, model, model.segs.length - segLimit.value) : -1;
  const short = dup >= 0 ? leadOf(body) : null;
  const toReply = () => document.querySelector(`.nx-msg[data-mi="${dup + (model?.base || 0)}"]`)?.scrollIntoView({ block: "start", behavior: "smooth" });
  const vs = allVerifications(model);
  const dev = session.value?.id === sessionId ? session.value.dev : null;
  const lastSeg = model?.segs.length ? model.segs[model.segs.length - 1] : null;
  const lastTurnEnd = model && lastSeg ? matchSegmentTurnEnd(model.msgs, model.segs, model.segs.length - 1, dev?.turnEnds) : null;
  const outcome = outcomeOf({
    status: task?.status,
    exitCode: task?.exitCode,
    hasConclusion: !!body,
    latestErrors: model ? latestErrors(model) : 0,
    turnEndType: lastTurnEnd?.type ?? null,
    systemErrors: lastSeg?.systemErrors,
    failedVerifies: vs.filter((v) => v.ok === false).length,
  }, t);
  const rounds = model?.segs.length || 0;
  const dur = task?.startedAt ? durationText((Date.parse(task.endedAt || "") || item.lastAt || 0) - Date.parse(task.startedAt), t) : "";
  const gates = vs.filter((v) => /verify|预发布|stag(e|ing)/i.test(`${v.label} ${v.scope}`));
  // 文件数：仓库 diffstat（含 agent 已提交的）> 会话里认出的编辑
  const stat = repo ? parseStatLine(repo.diffStat) : null;
  const edited = model ? new Set(model.segs.flatMap((s) => segmentEdits(model.msgs, s))).size : 0;
  const files: Metric | null = stat ? { key: "files", label: "文件", value: t("{0} 个文件", stat.files), add: stat.add, del: stat.del } : edited ? { key: "files", label: "文件", value: t("{0} 个文件", edited) } : null;
  // 仓库探测可以暂时失败，已有 PR 订阅时不能同时显示「PR 未开」。
  const metrics = [files, testMetric(vs, t), item.prTracking?.length ? null : prMetric(repo?.pr, item.links?.prUrl, t)].filter((m): m is Metric => !!m);
  const prUrl = safeUrl(repo?.pr?.url || item.links?.prUrl || "");
  const canSeen = item.acts.includes("seen") && !item.seen;
  const latestDelivery = deliverInfo?.jobs?.[0] ?? null;
  return (
    <article class="nx-report" aria-label={t("汇报")} data-outcome={outcome.glyph}>
      <div class="nx-report-head">
        <span class="nx-report-outcome" data-glyph={outcome.glyph}>{GLYPH[outcome.glyph]} {outcome.text}</span>
        {rounds > 0 && <><span class="nx-sep">·</span><span>{t("{0} 轮", rounds)}{dur ? ` · ${dur}` : ""}</span></>}
        {gates.length > 0 && <><span class="nx-sep">·</span><span>{gates.map((v) => `${v.label} ${t(v.ok === true ? "通过" : v.ok === false ? "失败" : "看不出结果")}`).join(" · ")}</span></>}
        <span class="nx-spacer" />
        {task?.branch && <span class="mono nx-report-branch">{task.branch}</span>}
      </div>
      {item.kind === "task" && <PrStatus rows={item.prTracking} prUrl={prUrl} busy={(item.collaboration?.ownColumn ?? item.column) !== "done"} />}
      {short ? <div class="nx-report-body nx-report-lead"><Md outputFiles text={short.lead} class="nx-doc" />{short.more && <button type="button" class="nx-act nx-report-full" onClick={toReply}>{t("看完整答复")} ↓</button>}</div>
        : body ? <Md outputFiles text={body} class="nx-report-body nx-doc" /> : <div class="nx-report-body nx-dim">{t("还没有结论")}</div>}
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
      {latestDelivery && (latestDelivery.status === "running" || latestDelivery.status === "failed") && (
        <div
          class="nx-report-delivery"
          data-st={latestDelivery.status}
          role={latestDelivery.status === "failed" ? "alert" : "status"}
        >
          {latestDelivery.status === "failed" ? "✕ " : "● "}
          {latestDelivery.summary}
        </div>
      )}
      <div class="nx-report-acts">
        <button type="button" class="nx-act" onClick={() => openDrawer("changes")}>{t("看改动")}</button>
        {prUrl && <a class="nx-act" href={safeUrl(prUrl)} target="_blank" rel="noopener">{t("打开 PR")}</a>}
        {task?.branch && !deliverInfo?.workflowId && deliverInfo?.capability?.hasStageShip && (
          <button type="button" class="nx-act" disabled={deliverBusy} data-act="deliver-ship" onClick={() => void runDeliver("stage-ship")}>{t("预发布上线")}</button>
        )}
        {task?.branch && !deliverInfo?.workflowId && !prUrl && deliverInfo?.capability?.isGit && (
          <button type="button" class="nx-act" disabled={deliverBusy} data-act="deliver-pr" onClick={() => void runDeliver("pr")}>{t("开 PR")}</button>
        )}
        {task?.branch && roomsOn && deliverInfo && (!deliverInfo.workflowId || deliverInfo.roomId) && (
          <button type="button" class="nx-act" disabled={deliverBusy} data-act="upgrade-room" onClick={() => void upgradeRoom()}>
            {deliverInfo?.roomId ? t("打开协作室") : t("升为协作室")}
          </button>
        )}
        <button type="button" class="nx-act" onClick={focusComposer}>{t("追问")}</button>
        <span class="nx-spacer" />
        {canSeen && <button type="button" class="nx-btn sm" onClick={() => void markSeen([item.id])}>{t("标记已读")}</button>}
      </div>
    </article>
  );
}
