import { resolve } from "node:path";
import { codexHomeDir } from "../codex-catalog.ts";
import type { WorkTask } from "../dispatch.ts";
import { PROVIDER_CAPABILITIES } from "../kernel/sessions/runner-consumer.ts";
import { expandCodexHome } from "../sessions/provider-home.ts";
import type { SessionRecord } from "../sessions/repository.ts";

type Origin = Pick<WorkTask, "kind" | "engine" | "mode">;
type Session = Pick<SessionRecord, "archive" | "isolated" | "source" | "nativeRef" | "providerId" | "providerHome" | "pendingHistoryReset">;

// 只投影已知的不可用原因，忙碌、等待审批或已释放输入权并不阻止分叉。
// POST 仍由网关、forkTask、KernelSessionService.fork 复核权限和实时状态。
export function forkUnavailableReason(task: Origin | undefined, session: Session | null, codexFork: boolean) {
  if (task?.kind === "role-main" || task?.kind === "org-main") return "main";
  if (!task?.engine || task.mode === "terminal") return "not_engine";
  if (!session || session.archive || session.isolated || session.source === "legacy") return "read_only";
  if (!PROVIDER_CAPABILITIES[session.providerId]?.has("fork")) return "unsupported";
  if (session.providerId === "codex" && !codexFork) return "disabled";
  if (session.pendingHistoryReset) return "resetting";
  if (!session.nativeRef) return "no_history";
  return undefined;
}

// Codex Runner 默认清掉 CODEX_HOME，接管的会话还可能绑定另一目录。
// 只比对路径，不向客户端下发目录或尝试读取其他账号。
export function quotaUnavailable(session: Session | null, usageHome = codexHomeDir()) {
  return !session || (session.providerId === "codex" &&
    resolve(expandCodexHome(session.providerHome || "codex")) !== resolve(usageHome));
}
