import { statSync } from "fs";
import { hasWorkflowTools } from "../../agent-tools.ts";
import type { RunnerWriteGuard } from "../../runner/client.ts";
import type { SessionRecord, SessionRepository } from "../../sessions/repository.ts";
import { KernelSessionPolicyError } from "./runner-consumer.ts";

export function assertOperable(s: SessionRecord, workflowOperation?: "turn" | "stop" | "approval"): void {
  if (s.workflowAttemptId && !workflowOperation) throw new KernelSessionPolicyError("SESSION_WORKFLOW_LOCKED", "工作流节点由调度器管理，不能修改、接力或分叉");
  if (s.isolated) throw new KernelSessionPolicyError("SESSION_RECORD_UNOPERABLE", "历史 Codex Session 身份非法，仅供读取本地历史");
  if (s.archive) throw new KernelSessionPolicyError("SESSION_ARCHIVED_READ_ONLY", "归档 Session 仅供审计和读取历史，禁止运行态操作");
}

/** 接力后 Session id 不在自己的 taskIds 里。用它查找时，命令仍须归到实际任务。 */
export function taskIdFor(session: SessionRecord, id: string): string {
  return session.taskIds.includes(id) ? id : session.taskIds[0] ?? session.id;
}

const changed = () => new KernelSessionPolicyError("SESSION_RUN_CHANGED", "会话或授权已变更，请刷新后重试");

/** 直发、接力、排队与重试都走同一个授权判断。只有锁外可以恢复尚未收敛的历史重置。 */
export class SessionInputAuthority {
  constructor(
    private readonly repo: SessionRepository,
    private readonly recoverHistoryReset: (session: SessionRecord) => SessionRecord,
  ) {}

  open(id: string, expected?: SessionRecord): SessionRecord {
    const s = this.repo.getByTaskId(id) ?? this.repo.getById(id);
    if (!s) throw new KernelSessionPolicyError("SESSION_NOT_FOUND", `Session 不存在: ${id}`);
    return this.check(this.recoverHistoryReset(s), expected, id);
  }

  forQueue(sessionId: string, expected?: SessionRecord): SessionRecord | null {
    const s = this.repo.getById(sessionId);
    if (!s || s.archive || s.isolated || s.workflowAttemptId) return null;
    const current = this.recoverHistoryReset(s);
    if (current.pendingHistoryReset || current.control !== "ownward") return null;
    return this.check(current, expected);
  }

  private check(s: SessionRecord, expected?: SessionRecord, taskId?: string): SessionRecord {
    assertOperable(s, "turn");
    if (s.pendingHistoryReset) throw new KernelSessionPolicyError("SESSION_HISTORY_RESET_PENDING", "新会话切换尚未收敛，拒绝恢复旧 Provider ref");
    if (s.control !== "ownward") throw new KernelSessionPolicyError("SESSION_CONTROL_REQUIRED", "未持有输入权，请先接管");
    if (expected && (s.id !== expected.id || s.providerId !== expected.providerId || s.workflowAttemptId !== expected.workflowAttemptId
      || s.controlVersion !== expected.controlVersion || s.historyResetCommandId !== expected.historyResetCommandId
      || (taskId && !s.taskIds.includes(taskId)))) throw changed();
    let available = false;
    try { available = statSync(s.cwd).isDirectory(); } catch { /* 与目录已清理同样处理 */ }
    if (!available) throw new KernelSessionPolicyError("SESSION_CWD_UNAVAILABLE", "会话工作目录已不存在（可能已被清理），无法继续发送；请新开任务");
    return s;
  }

  /** 判忙后允许认领上一轮刚绑定的 nativeRef。命令一旦预占，引用与已经编码的选项就不能再变。 */
  guard(taskId: string, expected: SessionRecord): RunnerWriteGuard {
    return (write) => this.repo.withLockedSession(taskId, (current) => {
      if (!current) throw changed();
      this.check(current, expected, taskId);
      if (current.workflowAttemptId && !hasWorkflowTools(this.repo.dataRoot, current.id, current.workflowAttemptId)) throw changed();
      if (current.nativeRef !== expected.nativeRef || current.cwd !== expected.cwd || current.providerHome !== expected.providerHome
        || current.access !== expected.access || current.model !== expected.model || current.effort !== expected.effort
        || JSON.stringify(current.extraDirs) !== JSON.stringify(expected.extraDirs)) throw changed();
      return write();
    });
  }
}
