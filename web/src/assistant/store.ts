// 主助手的状态（GET /api/assistant）：主助手对话视图轮询它，「全部」模式的主助手那一行也读它。
// 没有 SSE：有人在看（watchAssistant）时，正在安排 / 有角色在答 1.5s 一轮，平时 10s，页面在后台 30s；没人看就只在被叫到时拉一次。
import { signal } from "@preact/signals";
import { getJSON, postJSON, type ApiError } from "../api.ts";
import { t } from "../i18n.ts";
import { loadRoles } from "../roles/store.ts";
import { refreshWork } from "../state/work.ts";
import type { AssistantRoleProposal, AssistantState } from "../types.ts";

export const assistant = signal<AssistantState | null>(null);
export const assistantError = signal("");
let timer: ReturnType<typeof setTimeout> | undefined, watching = 0, sig = "", inflight: Promise<void> | null = null;

/** 同时只有一条在飞：定时器和人的动作（选角色 / 重发）撞在一起时复用那一条，否则会各自续一个定时器、变成两条轮询链 */
export function pollAssistant(): Promise<void> {
  inflight ||= pollOnce().finally(() => { inflight = null; });
  return inflight;
}
/** 操作回包后取一次新状态，即使刚好已有一条旧快照在飞。 */
export async function refreshAssistant(): Promise<void> {
  if (inflight) await inflight;
  await pollAssistant();
}
async function pollOnce() {
  clearTimeout(timer);
  try {
    const st = await getJSON<AssistantState>("/api/assistant");
    if (!Array.isArray(st?.messages)) throw new Error(t("主助手的回包形状不对"));
    const s = JSON.stringify(st);
    if (s !== sig) { sig = s; assistant.value = st; }
    assistantError.value = "";
  } catch (e) { assistantError.value = (e as ApiError).message || String(e); }
  // 正在安排、或还有角色在答（了解情况的 consult 在跑）：1.5s 一轮，答复回来就能看到
  const shown = assistant.value;
  const live = !!shown?.control?.active || (!shown?.breaker && !!shown?.busy?.length) || shown?.activity?.some((a) => a.state === "running")
    || shown?.messages.some((m) => m.roleProposal?.status === "preparing");
  if (watching) timer = setTimeout(() => void pollAssistant(), live ? 1_500 : document.hidden ? 30_000 : 10_000);
}

export type RoleProposalAction = "create" | "create-and-dispatch" | "once" | "dismiss" | "retry";
type ProposalResult = { ok: boolean; msg: string; proposal?: AssistantRoleProposal };
type ProposalRequest = { id: string; action: RoleProposalAction; name?: string; description?: string; scope?: AssistantRoleProposal["scope"] };
// 按提案而非组件锁住：双击、筛选切走再回来，也只允许一条在途请求。
export const pendingRoleProposals = signal<ReadonlySet<string>>(new Set());
export async function submitRoleProposal(body: ProposalRequest): Promise<ProposalResult> {
  if (pendingRoleProposals.value.has(body.id)) return { ok: false, msg: t("正在提交…") };
  pendingRoleProposals.value = new Set([...pendingRoleProposals.value, body.id]);
  try {
    let result: ProposalResult;
    try {
      result = await postJSON<ProposalResult>("/api/assistant/role-proposal", body);
      if (typeof result?.ok !== "boolean") result = { ok: false, msg: t("角色提案的回包形状不对") };
    } catch (e) {
      const err = e as ApiError;
      let envelope: Partial<ProposalResult> = {};
      try { envelope = JSON.parse(err.body || "{}"); } catch { /* 网络和非 JSON 错误仍保留原文 */ }
      result = { ok: false, msg: envelope.msg || err.message || String(e), proposal: envelope.proposal };
    }
    // 先等旧轮询结束，防止点击之前发出的 GET 把回包里的已创建/失败状态盖回 pending。
    if (inflight) await inflight;
    if (result.proposal?.id === body.id && assistant.value) {
      const next = { ...assistant.value, messages: assistant.value.messages.map((m) => m.roleProposal?.id === body.id ? { ...m, roleProposal: result.proposal } : m) };
      sig = JSON.stringify(next);
      assistant.value = next;
    }
    const refreshRoles = result.proposal?.roleId ? loadRoles() : Promise.resolve();
    await Promise.all([pollAssistant(), refreshWork(), refreshRoles]);
    return { ...result, msg: result.msg || (result.ok ? "" : t("没办成")) };
  } finally {
    const next = new Set(pendingRoleProposals.value); next.delete(body.id); pendingRoleProposals.value = next;
  }
}

/** 视图挂上时调用，返回卸载函数 */
export function watchAssistant(): () => void {
  watching++; void pollAssistant();
  return () => { watching--; if (!watching) clearTimeout(timer); };
}
