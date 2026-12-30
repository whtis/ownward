import SwiftUI

enum FileReadOutcome: Sendable {
    case ok(name: String, data: Data)
    case fail(String)
}

func readFileForUpload(url: URL, existingTotalBytes: Int64) async -> FileReadOutcome {
    await Task.detached(priority: .userInitiated) {
        let accessed = url.startAccessingSecurityScopedResource()
        defer { if accessed { url.stopAccessingSecurityScopedResource() } }
        let name = url.lastPathComponent.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "upload" : url.lastPathComponent
        if let size = (try? url.resourceValues(forKeys: [.fileSizeKey]))?.fileSize {
            if Int64(size) > UploadLimits.maxBytes {
                return .fail(tr("「\(name)」超过 25MB 上限", "\"\(name)\" exceeds the 25MB limit"))
            }
            if existingTotalBytes + Int64(size) > UploadLimits.maxTotalBytes {
                return .fail(tr("附件合计不能超过 100MB", "Total attachments cannot exceed 100MB"))
            }
        }
        guard let data = try? Data(contentsOf: url) else {
            return .fail(tr("无法读取「\(name)」", "Couldn't read \"\(name)\""))
        }
        if data.isEmpty {
            return .fail(tr("「\(name)」是空文件", "\"\(name)\" is empty"))
        }
        if Int64(data.count) > UploadLimits.maxBytes {
            return .fail(tr("「\(name)」超过 25MB 上限", "\"\(name)\" exceeds the 25MB limit"))
        }
        if existingTotalBytes + Int64(data.count) > UploadLimits.maxTotalBytes {
            return .fail(tr("附件合计不能超过 100MB", "Total attachments cannot exceed 100MB"))
        }
        return .ok(name: name, data: data)
    }.value
}

@MainActor @Observable
final class AssistantStore {
    let client: OwnwardClient
    var state: AssistantState?
    var work: [WorkItem] = []
    let focusKey: String
    var thread: AssistantThread?
    var workAvailable = false
    var pendingIds: Set<String> = []
    private var generation = 0
    private var visit = 0
    private var handoffAction: String?

    func cancelHandoff() {
        visit += 1
        handoffAction = nil
    }

    var handoffTarget: String? {
        guard let thread, let state, error == nil, workAvailable, !sending else { return nil }
        return singleHandoffTarget(thread, state, action: handoffAction)
    }
    private let workOrder = WorkSnapshotOrder(polling: true)
    private var seenOnOpen = false
    private var resendKeys: [String: String] = [:]
    var assistantName: String = "Ownward"
    var error: String?
    var notice: String?
    var actionToast: ActionToast?
    var sending = false
    /// ask_user 卡：每张卡本地选了什么（没动过 = 推荐项）、正在提交的、已提交还没轮询到 answer 的
    var askPicks: [String: [String: [String]]] = [:]
    var askSending: Set<String> = []
    var askSent: Set<String> = []
    /// 「提交」按卡 id 记住 clientMutationId：没回包再点一次复用，成功才删（跨页面进出也留着，web answerIds 同口径）
    static var answerIds: [String: String] = [:]

    init(client: OwnwardClient, focusKey: String, justSent: Bool = false) {
        handoffAction = justSent ? focusKey : nil
        self.client = client
        self.focusKey = focusKey
    }

    func picks(for card: AssistantAskUser) -> [String: [String]] { askPicks[card.id] ?? askInitialPicks(card) }

    func togglePick(_ card: AssistantAskUser, _ q: AskUserQuestion, _ label: String) {
        var p = picks(for: card)
        p[q.id] = askToggle(q, p[q.id] ?? [], label)
        askPicks[card.id] = p
    }

    func answer(_ card: AssistantAskUser) async {
        guard !client.codexFast.blocksSend(state?.replyEngine?.provider) else { return }
        let p = picks(for: card)
        guard card.answer == nil, !askSending.contains(card.id), !askSent.contains(card.id), askComplete(card, p) else { return }
        cancelHandoff()
        let current = visit
        askSending.insert(card.id)
        defer { askSending.remove(card.id) }
        let list = askPickList(card, p)
        let cid = Self.answerIds[card.id] ?? mutationId()
        Self.answerIds[card.id] = cid
        do {
            let r = try await client.assistantSend(text: askAnswerText(card, list), clientMutationId: cid, threadId: thread?.key, answers: (askId: card.id, picks: list))
            if !r.ok { throw ApiError(code: 200, message: r.msg.isEmpty ? tr("没发出去", "Not sent") : r.msg) }
            Self.answerIds[card.id] = nil
            if visit == current && !askAlreadyAnswered(r.msg) { handoffAction = r.id }
            askSent.insert(card.id)
            notice = askAlreadyAnswered(r.msg) ? tr("这张卡已经答过了", "This card was already answered") : tr("已提交", "Submitted")
            Haptics.success()
        } catch { notice = error.userMessage; Haptics.error() }
        await refresh()
    }

    func refresh() async {
        generation += 1
        let token = generation
        async let assistantTask: Result<AssistantState, Error> = {
            do { return .success(try await client.assistant(threadId: focusKey)) }
            catch { return .failure(error) }
        }()
        let request = workOrder.beginRequest()
        async let workTask = try? client.workItems()
        let (assistantRes, workRes) = await (assistantTask, workTask)
        guard !Task.isCancelled else { return }
        // 看板自带版本，旧请求若读到同代更高版本可只更新看板；话题和已读动作仍归最后一次刷新。
        if let w = workRes {
            switch workOrder.receive(w, request: request) {
            case .apply:
                if w.items != work { work = w.items }
                workAvailable = true
            case .unchanged: workAvailable = true
            case .confirmed, .ignore: break
            }
        } else if workOrder.isCurrent(request) { workAvailable = false }
        guard token == generation else { return }
        switch assistantRes {
        case .success(let next):
            if next != state {
                state = next
                thread = focusedThread(next, key: focusKey)
            }
            if let name = next.name?.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty {
                assistantName = name
            }
            error = nil
        case .failure(let err):
            self.error = err.userMessage
        }
        if !workAvailable, error == nil { error = tr("关联事项状态暂时无法载入", "Linked task status unavailable") }
        if let thread, !seenOnOpen, workAvailable, error == nil, !isThreadArchived(thread, state) {
            seenOnOpen = true
            let ids = unreadItems(thread, work: work, pending: pendingIds)
            if !ids.isEmpty {
                do { try await client.workItemsSeen(ids: ids).requireOk() }
                catch let e as ApiError where e.errorCode == "WORK_ITEM_GONE" {}
                catch { if !Task.isCancelled { notice = error.userMessage } }
            }
        }
    }

    /// 正在安排、有实时轮次控制、或有角色在答（了解情况在跑）时 1.5s，平时 10s（和 web / Android 一致）
    var pollInterval: Duration {
        let busy = !(state?.busy.isEmpty ?? true)
            || !visibleTurnControls(state).isEmpty
            || (state?.activity.contains { $0.state == "running" } ?? false)
        return busy ? .milliseconds(1500) : .seconds(10)
    }

    func send(_ text: String, cid: String, resendOf: String? = nil, threadId: String? = nil, engine: ActiveEngineSpec? = nil, images: [OutImage] = [], uploadScope: String? = nil, quote: MessageQuote? = nil) async -> Bool {
        guard !sending, !client.codexFast.blocksSend((engine ?? state?.replyEngine)?.provider) else { return false }
        cancelHandoff()
        let current = visit
        sending = true
        defer { sending = false }
        do {
            let r = try await client.assistantSend(text: text, clientMutationId: cid, resendOf: resendOf, threadId: threadId, engine: engine, images: images, uploadScope: uploadScope, quote: quote)
            if !r.ok { throw ApiError(code: 200, message: r.msg.isEmpty ? tr("没发出去", "Not sent") : r.msg) }
            if visit == current && quote == nil { handoffAction = r.id }
            Haptics.success()
            await refresh()
            return true
        } catch { notice = error.userMessage; Haptics.error(); return false }
    }

    func uploadFile(scope: String, url: URL, existingCount: Int, existingTotalBytes: Int64) async -> AssistantUpload? {
        if existingCount >= UploadLimits.maxFiles {
            notice = tr("一次最多附带 \(String(UploadLimits.maxFiles)) 个文件", "Up to \(String(UploadLimits.maxFiles)) files per message")
            Haptics.error()
            return nil
        }
        switch await readFileForUpload(url: url, existingTotalBytes: existingTotalBytes) {
        case .fail(let msg):
            notice = msg
            Haptics.error()
            return nil
        case .ok(let name, let data):
            do {
                let res = try await client.uploadFile(scope: scope, name: name, data: data)
                return AssistantUpload(name: res.name, bytes: res.bytes)
            } catch {
                notice = error.userMessage
                Haptics.error()
                return nil
            }
        }
    }

    func removeUpload(scope: String, name: String) async -> Bool {
        do {
            let r = try await client.removeUpload(scope: scope, name: name)
            if !r.ok {
                notice = r.msg.isEmpty ? tr("移除失败", "Failed to remove") : r.msg
                Haptics.error()
                return false
            }
            return true
        } catch {
            notice = error.userMessage
            Haptics.error()
            return false
        }
    }

    func choose(askId: String, roleId: String) async {
        cancelHandoff()
        let current = visit
        do {
            let r = try await client.assistantChoose(askId: askId, roleId: roleId)
            _ = try r.requireOk()
            if visit == current { handoffAction = askId }
            notice = r.msg.isEmpty ? tr("已派出", "Dispatched") : r.msg
            Haptics.success()
        } catch { notice = error.userMessage; Haptics.error() }
        await refresh()
    }

    /// 按 id 重发：原文由服务端从线程里取
    func resend(_ m: AssistantMsg) async {
        let key = resendKeys[m.id] ?? mutationId()
        resendKeys[m.id] = key
        if await send(m.text, cid: key, resendOf: m.id, threadId: thread?.key) {
            resendKeys[m.id] = nil
            notice = tr("已重发", "Resent")
        }
    }

    func archive(threadId: String, title: String = "", archived: Bool, undo: SessionArchiveResult? = nil) async {
        do {
            let r = try await client.assistantArchive(threadId: threadId, archived: archived, undo: undo)
            if !r.ok {
                notice = r.msg.isEmpty ? tr("操作失败", "Action failed") : r.msg
                Haptics.error()
            } else {
                Haptics.success()
                let label = String((title.isEmpty ? threadId : title).prefix(16))
                if archived {
                    actionToast = ActionToast(
                        message: tr("已归档「\(label)」", "Archived “\(label)”"),
                        actionLabel: tr("撤销", "Undo")
                    ) { [weak self] in
                        Task { await self?.archive(threadId: threadId, title: title, archived: false, undo: r) }
                    }
                } else {
                    notice = tr("已恢复到工作中", "Restored to working")
                }
            }
        } catch {
            notice = error.userMessage
            Haptics.error()
        }
        await refresh()
    }
}
