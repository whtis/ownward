import Foundation

// 仅按服务端分叉能力判定。分叉不抢原会话输入权，运行中、排队或等审批并不妨碍分叉。
func forkUnavailableMessage(_ state: AgentState, taskKind: String?) -> String? {
    let reason: String
    if let code = state.forkUnavailableReason, !code.isEmpty { reason = code }
    else if taskKind == "role-main" || taskKind == "org-main" { reason = "main" }
    else if state.operability == "read-only" { reason = "read_only" }
    else if !["claude", "codex", "pi"].contains(state.sessionProvider) { reason = "unsupported" }
    else if state.lineage.contains(where: { $0.current && ($0.nativeRef ?? "").isEmpty }) { reason = "no_history" }
    else { return nil }
    switch reason {
    case "main": return tr("主会话不能分叉", "Main chat cannot be forked")
    case "not_engine": return tr("仅支持后台引擎", "Background engines only")
    case "read_only": return tr("会话只读", "Read-only chat")
    case "resetting": return tr("会话切换中", "Switching chats")
    case "no_history": return tr("请先完成一轮对话", "Complete a turn first")
    case "unsupported": return tr("当前引擎不支持", "Unsupported engine")
    case "disabled": return tr("未启用 Codex 分叉", "Codex forking disabled")
    default: return tr("当前会话不可分叉", "Fork unavailable")
    }
}

extension DispatchResult {
    func forkedTaskID(from source: String) throws -> String {
        guard ok, let id = taskId?.trimmingCharacters(in: .whitespacesAndNewlines), !id.isEmpty, id != source else {
            throw ApiError(code: 200, message: !ok && !msg.isEmpty ? msg : tr("未收到新会话编号，请先查看会话列表", "No new chat ID returned. Check the chat list first."))
        }
        return id
    }
}
