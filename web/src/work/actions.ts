// 「工作」页能点的动作 → 现有接口。每个动作都把结果说出来（toast）：做成了说做成了，排队了说排队了，
// 撤不到（409 QUEUE_ITEM_GONE）、输入权不在这（403）照实说——规则 9，不吞成「成功」，也不静默 no-op。
// 审批 / 提问走 state/decisions.ts（唯一入口 POST /api/decisions/:id），这里不放审批动作。
import { getJSON, mutationId, postResult, type ApiError } from "../api.ts";
import { t } from "../i18n.ts";
import { refreshSession } from "../state/session.ts";
import { toast } from "../state/toast.ts";
import { refreshWork } from "../state/work.ts";
import type { ComposerImage } from "./images.ts";
import type { EngineTuple } from "../EngineTuplePicker.tsx";
import { assistantName } from "../state/assistant-name.ts";

export type SendOutcome = { ok: boolean; queued?: boolean; msg?: string };

/** 发到会话。忙时服务端入队（queued=true），不是失败；流水线任务的话进流水线（pipeline 字段）。
 *  cmid：调用方（Composer）把它和那份原文绑在一起，失败后原样重发时复用——服务端按它去重，不会入队两条（规则 11 / 评审 M2） */
export async function sendToSession(id: string, text: string, images: ComposerImage[], cmid = mutationId(), opts: { reopen?: boolean } = {}): Promise<SendOutcome> {
  const r = await postResult<{ queued?: boolean; msg?: string; pipeline?: string }>("/api/dev/send", {
    id, text, ...(images.length ? { images: images.map(({ media_type, data }) => ({ media_type, data })) } : {}), clientMutationId: cmid,
    // 答完的流水线任务：默认接着会话聊；reopen = 人点了「按流水线改」，从「判断」重新走
    ...(opts.reopen ? { reopen: true } : {}),
  });
  refreshSession();
  if (!r.ok) {
    toast(r.code === "PIPELINE_RELEASED" ? t("这件事已经上线了，不再接新需求：点「作为新需求开任务」") : t(r.msg || "没发出去"), "bad");
    return { ok: false, msg: r.msg };
  }
  if (r.queued) toast(t("agent 忙，已入队（本轮结束自动发出）"));
  else if (r.pipeline) toast(t(r.msg || "已记下"));
  void refreshWork();
  return { ok: true, queued: !!r.queued };
}

/** /model <名> 与 /effort <档>：Ownward 自己的命令，同引擎就地切换（不接力）——两家 CLI 的 headless 通道都没有这两条 */
export async function reconfigure(id: string, patch: { model?: string; effort?: string }): Promise<boolean> {
  const r = await postResult<{ msg?: string }>("/api/dev/reconfigure", { id, ...patch });
  toast(t(r.msg || (r.ok ? "已切换" : "切换失败")), r.ok ? "info" : "bad");
  refreshSession();
  return r.ok;
}

export async function sendToAssistant(text: string, cmid = mutationId(), images: { media_type: string; data: string }[] = [], threadId?: string, engine?: EngineTuple): Promise<SendOutcome> {
  const r = await postResult<{ msg?: string }>("/api/assistant/send", {
    text, clientMutationId: cmid,
    ...(threadId ? { threadId } : {}),
    ...(engine ? { engine } : {}),
    ...(images.length ? { images: images.map(({ media_type, data }) => ({ media_type, data })) } : {}),
  });
  if (!r.ok) { toast(t(r.msg || "没发出去"), "bad"); return { ok: false }; }
  toast(threadId ? t("已接着发送给 {0}", assistantName()) : t("已交给 {0}，它会派给合适的角色", assistantName()));
  void refreshWork();
  return { ok: true };
}

export async function interrupt(id: string) {
  const r = await postResult<{ msg?: string }>("/api/dev/interrupt", { id });
  toast(t(r.msg || (r.ok ? "已中断" : "中断失败")), r.ok ? "info" : "bad");
  refreshSession();
}

/** 撤一条排队消息：只按 queueId（规则 11）。撤不到是 409 QUEUE_ITEM_GONE（本轮刚结束、已经合并发出），照实说 */
export async function removeQueued(id: string, queueId: string) {
  const r = await postResult<{ msg?: string }>("/api/dev/queue", { id, action: "remove", queueId });
  toast(r.ok ? t("已撤回") : r.errorCode === "QUEUE_ITEM_GONE" ? t("撤不回了：这条已经发出去了") : t(r.msg || "撤回失败"), r.ok ? "info" : "bad");
  refreshSession();
}

export async function control(id: string, action: "take" | "release") {
  const r = await postResult<{ msg?: string; deferred?: boolean }>("/api/dev/control", { id, action });
  toast(r.ok && action === "release" && !r.deferred ? t("已释放输入权，恢复命令显示在输入框上方") : t(r.msg || (r.ok ? "已接管输入" : "没办成")), r.ok ? "info" : "bad");
  refreshSession();
}

/** 流水线任务「作为新需求开任务」：有角色就派给那个角色，没有就按项目目录开（同旧 web pipelineNewTask） */
export async function newTaskFrom(opts: { roleId?: string; projectDir?: string }, text: string): Promise<string | null> {
  const r = opts.roleId
    ? await postResult<{ taskId?: string; task?: { id: string }; msg?: string }>("/api/assistant/dispatch-role", { roleId: opts.roleId, text })
    : await postResult<{ taskId?: string; task?: { id: string }; msg?: string }>("/api/work", { dir: opts.projectDir, task: text, bg: true, role: "auto" });
  if (!r.ok) { toast(t(r.msg || "没开出来"), "bad"); return null; }
  toast(t(r.msg || "已开新任务"));
  void refreshWork();
  return r.taskId || r.task?.id || null;
}

export async function repoAct(id: string, action: "commit" | "push" | "pr", msg?: string): Promise<boolean> {
  const r = await postResult<{ msg?: string }>("/api/dev/repo/act", { id, action, ...(msg ? { msg } : {}) });
  toast(t(r.msg || (r.ok ? "完成" : "失败")), r.ok ? "info" : "bad");
  return r.ok;
}

export async function repoDiff(id: string): Promise<string | null> {
  try {
    const r = await getJSON<{ ok: boolean; text?: string; msg?: string }>(`/api/dev/repo/diff?id=${encodeURIComponent(id)}`);
    if (!r.ok) { toast(t(r.msg || "diff 获取失败"), "bad"); return null; }
    return r.text || t("(无改动)");
  } catch (e) { toast(t("diff 获取失败：{0}", (e as ApiError).message), "bad"); return null; }
}

export async function retryPipeline(id: string) {
  const r = await postResult<{ msg?: string }>("/api/pipeline/retry", { id });
  toast(t(r.msg || (r.ok ? "已重来" : "没能重来")), r.ok ? "info" : "bad");
  void refreshWork();
}
export async function markReleased(id: string) {
  const r = await postResult<{ msg?: string }>("/api/pipeline/released", { id });
  toast(t(r.msg || (r.ok ? "已标记上线" : "没标上")), r.ok ? "info" : "bad");
  void refreshWork();
}
