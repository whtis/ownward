// 「工作」页能点的动作 → 现有接口。每个动作都把结果说出来（toast）：做成了说做成了，排队了说排队了，
// 撤不到（409 QUEUE_ITEM_GONE）、输入权不在这（403）照实说——规则 9，不吞成「成功」，也不静默 no-op。
// 审批 / 提问走 state/decisions.ts（唯一入口 POST /api/decisions/:id），这里不放审批动作。
import type { MessageQuote } from "../conversation/reply.ts";
import { mutationId, postResult } from "../api.ts";
import { t } from "../i18n.ts";
import { refreshSession } from "../state/session.ts";
import { acceptOptimisticSend, beginOptimisticSend, boostSessionPoll, clearOptimisticSend } from "./session-optimistic.ts";
import { applySyncedArchiveState, archivedAt, archivedRecentLoaded, loadArchivedIndex, refreshArchivedRecent } from "../role-workspace/store.ts";
import { toast } from "../state/toast.ts";
import { refreshWork } from "../state/work.ts";
import { clearManualUnreadGuard } from "./unread-actions.ts";
import type { ComposerImage } from "./images.ts";
import type { EngineTuple } from "../EngineTuplePicker.tsx";
import { assistantName } from "../state/assistant-name.ts";

export type SendOutcome = { ok: boolean; queued?: boolean; msg?: string; id?: string };

/** 发到会话。忙时服务端入队（queued=true），不是失败。
 *  cmid：调用方（Composer）把它和那份原文绑在一起，失败后原样重发时复用——服务端按它去重，不会入队两条（规则 11 / 评审 M2） */
export async function sendToSession(id: string, text: string, images: ComposerImage[], cmid = mutationId(), uploadScope?: string, quote?: MessageQuote): Promise<SendOutcome> {
  const trimmed = text.trim();
  const isResetCmd = trimmed === "/new" || trimmed === "/clear";
  const wasArchived = id in archivedAt.value;
  const echoText = !isResetCmd && (trimmed || images.length)
    ? (images.length ? `📎×${images.length}${trimmed ? ` ${trimmed}` : ""}` : text)
    : "";
  const hasOptimistic = !isResetCmd && beginOptimisticSend(id, cmid, echoText, quote);
  const r = await postResult<{ queued?: boolean; msg?: string; restored?: boolean }>("/api/dev/send", {
    id, text,
    ...(images.length ? { images: images.map(({ media_type, data }) => ({ media_type, data })) } : {}),
    ...(uploadScope ? { uploadScope } : {}),
    ...(quote ? { quote } : {}),
    clientMutationId: cmid,
  });
  if (!r.ok) {
    if (hasOptimistic) clearOptimisticSend(id, cmid);
    refreshSession();
    toast(t(r.msg || "没发出去"), "bad");
    return { ok: false, msg: r.msg };
  }
  if (r.queued) {
    if (hasOptimistic) clearOptimisticSend(id, cmid);
    toast(t("agent 忙，已入队（本轮结束自动发出）"));
  } else {
    if (hasOptimistic) acceptOptimisticSend(id, cmid);
    else boostSessionPoll(id);
  }
  refreshSession();
  clearManualUnreadGuard([id]);
  if (wasArchived || r.restored) {
    applySyncedArchiveState([id], [], true);
    void loadArchivedIndex(true);
    if (archivedRecentLoaded.value) void refreshArchivedRecent(true);
  }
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

export async function sendToAssistant(text: string, cmid = mutationId(), images: { media_type: string; data: string }[] = [], threadId?: string, engine?: EngineTuple, uploadScope?: string, quote?: MessageQuote): Promise<SendOutcome> {
  const r = await postResult<{ id?: string; msg?: string }>("/api/assistant/send", {
    text, clientMutationId: cmid,
    ...(threadId ? { threadId } : { newThread: true }),
    ...(engine ? { engine } : {}),
    ...(images.length ? { images: images.map(({ media_type, data }) => ({ media_type, data })) } : {}),
    ...(uploadScope ? { uploadScope } : {}),
    ...(quote ? { quote } : {}),
  });
  if (!r.ok) { toast(t(r.msg || "没发出去"), "bad"); return { ok: false }; }
  toast(threadId ? t("已接着发送给 {0}", assistantName()) : t("已发给 {0}", assistantName()));
  if (threadId) clearManualUnreadGuard([`as:${threadId}`]);
  void refreshWork();
  return { ok: true, id: r.id };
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

/** 「作为新需求开任务」：有角色就派给那个角色，没有就按项目目录开 */
export async function newTaskFrom(opts: { roleId?: string; projectDir?: string }, text: string): Promise<string | null> {
  const r = opts.roleId
    ? await postResult<{ taskId?: string; task?: { id: string }; msg?: string }>("/api/assistant/dispatch-role", { roleId: opts.roleId, text })
    : await postResult<{ taskId?: string; task?: { id: string }; msg?: string }>("/api/work", { dir: opts.projectDir, task: text, bg: true, role: "auto" });
  if (!r.ok) { toast(t(r.msg || "没开出来"), "bad"); return null; }
  toast(t(r.msg || "已开新任务"));
  const createdId = r.taskId || r.task?.id || null;
  if (createdId) boostSessionPoll(createdId);
  void refreshWork();
  return createdId;
}

export async function repoAct(id: string, action: "commit" | "push" | "pr", msg?: string): Promise<boolean> {
  const r = await postResult<{ msg?: string }>("/api/dev/repo/act", { id, action, ...(msg ? { msg } : {}) });
  toast(t(r.msg || (r.ok ? "完成" : "失败")), r.ok ? "info" : "bad");
  return r.ok;
}
