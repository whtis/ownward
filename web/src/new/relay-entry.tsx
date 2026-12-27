// 抽屉「任务」页的两个动作（W2）：
//   分叉 → POST /api/dev/fork：带着完整上下文新开一个任务会话，原会话不打断、不抢输入权，成功就选中新会话；
//   接力到另一引擎 → 小面板（Relay.tsx，按需加载）选引擎 / 模型 / 深度 → POST /api/dev/handoff。
import { signal } from "@preact/signals";
import type { FunctionComponent } from "preact";
import { postResult } from "../api.ts";
import { t } from "../i18n.ts";
import { ChunkFailed } from "../lazy.tsx";
import { FORK_FIELD } from "./codex-tier.ts";
import type { CodexTier } from "./catalog.ts";
import { navigate, route } from "../router.ts";
import { toast } from "../state/toast.ts";
import { refreshWork } from "../state/work.ts";
import type { DevMessages } from "../types.ts";

type ForkChoice = { tier?: CodexTier; availableTier?: CodexTier };
export const pendingFork = signal<({ id: string } & ForkChoice) | null>(null);
export function openForkSettings(id: string, choice: ForkChoice = {}) {
  pendingFork.value = { id, ...choice };
  navigate({ tab: "settings", item: "models", field: FORK_FIELD });
}
const submitting = new Set<string>();
export async function forkSession(id: string, tier?: CodexTier): Promise<boolean> {
  if (submitting.has(id)) return false;
  submitting.add(id);
  try { return await submitFork(id, tier); }
  finally { submitting.delete(id); }
}

async function submitFork(id: string, tier?: CodexTier): Promise<boolean> {
  const from = route.peek();
  const r = await postResult<{ msg?: string; setting?: string; task?: { id: string } }>("/api/dev/fork", { id, ...(tier ? { inheritCodexServiceTier: tier } : {}) });
  if (!r.ok && r.errorCode === "SESSION_FORK_UNSUPPORTED" && r.setting === FORK_FIELD) {
    toast(t("Codex 会话分叉已关闭"), "bad", { label: t("去开启"), run: () => openForkSettings(id, { tier }) });
    return false;
  }
  const next = typeof r.task?.id === "string" ? r.task.id.trim() : "";
  if (!r.ok || !next || next === id) {
    toast(t(r.ok ? "未收到新会话编号，请先查看会话列表" : r.msg || "分叉失败"), "bad");
    return false;
  }
  pendingFork.value = null;
  void refreshWork();
  if (route.peek() === from) navigate({ tab: "work", item: next, view: "chat", turn: null, drawer: null });
  toast(t(r.msg || "已分叉到新会话"));
  return true;
}

export function forkReason(dev: DevMessages) {
  const reason = dev.forkUnavailableReason;
  if (reason === "main") return t("主会话不能分叉");
  if (reason === "not_engine") return t("只有后台引擎会话能分叉");
  if (reason === "read_only" || dev.operability === "read-only") return t("只读会话不能分叉");
  if (reason === "resetting") return t("原会话正在切换新会话，稍后再分叉");
  if (reason === "no_history") return t("请先完成一轮对话再分叉");
  if (reason === "disabled") return t("Codex 会话分叉尚未启用");
  if (reason === "unsupported" || ["agy", "codebuddy"].includes(dev.providerId || dev.backend || "")) return t("当前引擎不支持分叉");
  return reason ? t("当前会话无法分叉") : "";
}

type PopProps = { sessionId: string; dev: DevMessages; onClose: () => void };
const Pop = signal<FunctionComponent<PopProps> | null>(null), popErr = signal("");
export function LazyHandoff(p: PopProps) {
  const C = Pop.value;
  if (C) return <C {...p} />;
  if (!popErr.value) import("./Relay.tsx").then((m) => { Pop.value = m.HandoffPop; }, (e) => { popErr.value = String((e as Error)?.message || e); });
  return <div class="nx-pop nx-pop-down" role="dialog">{popErr.value ? <ChunkFailed err={popErr.value} compact /> : <div class="nx-state" data-state="loading">{t("正在载入…")}</div>}</div>;
}
