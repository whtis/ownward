// 「工作」：一件事一行，三列竖排 等你 / 在跑 / 有结论（android ui/WorkList.kt 同款）。
// 数据是服务端投影 GET /api/work/items（30s 兜底轮询），SSE `work` 到了整份替换；时间按 /api/state.timezone。
// 分组 / 一句状态 / 角色色 / 点行去哪都在 UI/WorkModel.swift（有单测）。
import SwiftUI

@MainActor @Observable
final class WorkListStore {
    let client: OwnwardClient
    var payload: WorkItemsPayload?
    var pinned: [PinnedSession] = []
    var error: String?
    var toast: ActionToast?
    var timezone: String?

    private let order = WorkSnapshotOrder()
    private var pinRequest = 0
    private var optimisticBase: WorkItemsPayload?

    init(client: OwnwardClient) { self.client = client }

    private func receive(_ next: WorkItemsPayload, request: WorkSnapshotOrder.Request? = nil, stream: WorkSnapshotOrder.Stream? = nil) {
        switch order.receive(next, request: request, stream: stream) {
        case .apply:
            payload = next
            if let p = next.pinned {
                pinRequest += 1
                pinned = p
            }
        case .unchanged:
            // 写入失败后的整拉可能命中同版缓存。只撤销乐观修改，不采信同版返回的另一份正文。
            if let optimisticBase { payload = optimisticBase }
        case .confirmed:
            error = nil
            return
        case .ignore: return
        }
        optimisticBase = nil
        error = nil
    }

    func refresh() async {
        let request = order.beginRequest()
        do {
            let next = try await client.workItems()
            guard !Task.isCancelled else { return }
            receive(next, request: request)
        } catch {
            if !Task.isCancelled, order.isCurrent(request) { self.error = error.userMessage }
        }
    }

    func refreshPinned() async {
        pinRequest += 1
        let request = pinRequest
        if let r = try? await client.pinnedSessions(), !Task.isCancelled, request == pinRequest { pinned = r.pinned }
    }

    func loadTimezone() async {
        if let s = try? await client.state() { timezone = s.timezone }
    }

    /// SSE 循环：断线 3s 重连；`work` 帧解不出就退回整拉一次（不让坏帧把列表停在旧状态）
    func stream() async {
        while !Task.isCancelled {
            do {
                var source: WorkSnapshotOrder.Stream?
                for try await ev in client.events() {
                    if Task.isCancelled { break }
                    if source == nil { source = order.beginStream() }
                    guard ev.event == "work" else { continue }
                    if let next = try? JSONDecoder().decode(WorkItemsPayload.self, from: Data(ev.data.utf8)) {
                        receive(next, stream: source)
                    } else { await refresh() }
                }
            } catch {}
            try? await Task.sleep(nanoseconds: 3_000_000_000)
        }
    }

    private func applyOptimisticSeen(_ ids: Set<String>, seen: Bool) {
        guard var p = payload else { return }
        if optimisticBase == nil { optimisticBase = p }
        p.items = p.items.map { it in
            guard ids.contains(it.id) else { return it }
            var next = it
            next.seen = seen
            next.fresh = !seen
            next.manualUnread = seen ? nil : true
            next.unreadCount = nil
            if var col = next.collaboration, col.rootTaskId == next.id {
                col.ownSeen = seen
                next.collaboration = col
            }
            return next
        }
        payload = p
    }

    /// 标已读；409 WORK_ITEM_GONE = 卡已经不在看板上，整拉一次就好，不报错
    func markSeen(_ ids: [String], silent: Bool = false) async {
        let unique = Array(Set(ids.filter { !$0.isEmpty }))
        guard !unique.isEmpty else { return }
        applyOptimisticSeen(Set(unique), seen: true)
        do {
            _ = try await client.workItemsSeen(ids: unique)
            if !silent { Haptics.success() }
        } catch let e as ApiError where e.errorCode == "WORK_ITEM_GONE" {}
        catch { self.error = error.userMessage }
        await refresh()
    }

    /// 手动标为未读（多端持久化同步）
    func markUnread(_ ids: [String], showToast: Bool = false) async {
        let unique = Array(Set(ids.filter { !$0.isEmpty }))
        guard !unique.isEmpty else { return }
        applyOptimisticSeen(Set(unique), seen: false)
        do {
            _ = try await client.workItemsUnread(ids: unique)
            Haptics.success()
            if showToast {
                toast = ActionToast(message: tr("已标为未读", "Marked as unread"))
            }
        } catch let e as ApiError where e.errorCode == "WORK_ITEM_GONE" {}
        catch {
            self.error = error.userMessage
            Haptics.error()
        }
        await refresh()
    }

    /// 安全一键「全部已读」：只清除普通未读项，严格保留待处理（待回复/待确认/出错），附带撤销提示
    func markAllPlainUnread(ids: [String], includeAutomated: Bool = false) async {
        let unique = Array(Set(ids.filter { !$0.isEmpty }))
        guard !unique.isEmpty else { return }
        applyOptimisticSeen(Set(unique), seen: true)
        var marked: [String] = unique
        var preserved = 0
        do {
            let res = try await client.workItemsSeenAll(ids: unique, includeAutomated: includeAutomated)
            marked = res.marked
            preserved = res.preservedActionCount
            Haptics.success()
        } catch let e as ApiError where e.code == 404 || e.code == 405 {
            // 老 daemon 尚无 /api/work/items/seen-all 时安全回退到 /api/work/items/seen（ids 已经过纯未读过滤）
            do {
                _ = try await client.workItemsSeen(ids: unique)
                Haptics.success()
            } catch let inner as ApiError where inner.errorCode == "WORK_ITEM_GONE" {
                marked = []
            } catch {
                self.error = error.userMessage
                Haptics.error()
                await refresh()
                return
            }
        } catch {
            self.error = error.userMessage
            Haptics.error()
            await refresh()
            return
        }
        await refresh()
        if !marked.isEmpty && preserved > 0 {
            let undoIds = marked
            toast = ActionToast(
                message: tr("已将 \(String(marked.count)) 项标为已读，保留 \(String(preserved)) 项待处理", "Marked \(String(marked.count)) read, kept \(String(preserved)) needing action"),
                actionLabel: tr("撤销", "Undo")
            ) { [weak self] in
                Task { await self?.markUnread(undoIds) }
            }
        } else if !marked.isEmpty {
            let undoIds = marked
            toast = ActionToast(
                message: tr("已将 \(String(marked.count)) 项标为已读", "Marked \(String(marked.count)) read"),
                actionLabel: tr("撤销", "Undo")
            ) { [weak self] in
                Task { await self?.markUnread(undoIds) }
            }
        } else if preserved > 0 {
            toast = ActionToast(
                message: tr("暂无普通未读项，已保留 \(String(preserved)) 项待处理", "No plain unread items; kept \(String(preserved)) needing action")
            )
        }
    }

    func togglePin(_ it: WorkItem) async {
        guard let ref = pinRefOfItem(it) else { return }
        let nextPin = !isItemPinned(it, pinned: pinned)
        do {
            _ = try await client.setSessionPinned(
                kind: ref.kind,
                ref: ref.ref,
                pin: nextPin,
                project: it.who.project.isEmpty ? nil : it.who.project,
                title: it.title.isEmpty ? nil : it.title
            )
            Haptics.success()
            await refreshPinned()
            await refresh()
        } catch {
            self.error = error.userMessage
            Haptics.error()
        }
    }

    func archive(_ it: WorkItem) async {
        let targetId = mobileArchiveTargetId(it)
        guard !targetId.isEmpty else { return }
        if var p = payload {
            if optimisticBase == nil { optimisticBase = p }
            p.items.removeAll { $0.id == it.id || $0.id == targetId || mobileArchiveTargetId($0) == targetId }
            p.archivedCount = (p.archivedCount ?? 0) + 1
            payload = p
        }
        do {
            _ = try await client.archiveSessions(ids: [targetId], restore: false)
            Haptics.success()
            toast = ActionToast(
                message: tr("已归档", "Archived"),
                actionLabel: tr("撤销", "Undo")
            ) { [weak self] in
                Task { await self?.restoreSession(targetId) }
            }
        } catch {
            self.error = error.userMessage
            Haptics.error()
        }
        await refresh()
    }

    func restoreSession(_ id: String) async {
        guard !id.isEmpty else { return }
        do {
            _ = try await client.archiveSessions(ids: [id], restore: true)
            Haptics.success()
            toast = ActionToast(message: tr("已恢复到工作中", "Restored to active"))
        } catch {
            self.error = error.userMessage
            Haptics.error()
        }
        await refresh()
    }
}
extension Color {
    /// "#rrggbb" → Color；格式不对给灰色（itemColor 已经校验过一次）
    init(hexString: String) {
        let hex = hexString.hasPrefix("#") ? String(hexString.dropFirst()) : hexString
        let v = UInt32(hex, radix: 16) ?? 0x888888
        self.init(red: Double((v >> 16) & 0xFF) / 255, green: Double((v >> 8) & 0xFF) / 255, blue: Double(v & 0xFF) / 255)
    }
}

/// 列表主体（V4 合一事项流：需要你跨来源置顶 + 四态未读层级 + 零空桶 + 搜索自动展开已看项）
struct WorkListSection: View {
    let store: WorkListStore
    let groups: [WorkGroup]
    let query: String
    var allItems: [WorkItem] = []
    var pendingSessionIds: [String] = []
    var source: WorkSourceFilter = .hand
    var highlight: String? = nil
    let open: (WorkItem) -> Void
    @State private var expandedSeen: Set<String> = []
    @State private var expandedSubtasks: [String: Bool] = [:]
    @State private var expandedPinned = false

    private func isSubExpanded(_ parentId: String, children: [WorkItem], searching: Bool) -> Bool {
        guard !children.isEmpty else { return false }
        if searching { return true }
        if let highlight, !highlight.isEmpty, children.contains(where: { $0.id == highlight }) { return true }
        return expandedSubtasks[parentId] ?? hasActiveSubtask(children, selectedId: highlight)
    }

    var body: some View {
        let now = Int64(Date().timeIntervalSince1970 * 1000)
        let searching = !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        let pendingSet = Set(pendingSessionIds.filter { !$0.isEmpty })
        let delegatedParents = mobileDelegatedParents(allItems, pendingSessionIds: pendingSessionIds)
        ErrorBanner(message: store.error)
        ForEach(groups) { g in
            HStack {
                if g.key == "pinned" {
                    HStack(spacing: 4) {
                        Image(systemName: "pin")
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(OW.textDim)
                        Text("\(g.label) \(String(g.items.count))")
                            .font(.owLabelS.weight(.semibold))
                            .foregroundStyle(OW.textDim)
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 8)
                    .accessibilityAddTraits(.isHeader)
                } else {
                    SectionHeader(text: g.label + (g.items.isEmpty ? "" : " \(String(g.items.count))"))
                        .accessibilityAddTraits(.isHeader)
                }
                Spacer()
            }
            let visibleItems: [WorkItem] = (g.key == "pinned" && !expandedPinned && !searching && g.items.count > mobilePinCap)
                ? Array(g.items.prefix(mobilePinCap))
                : g.items
            let hiddenPinned = g.key == "pinned" ? max(0, g.items.count - visibleItems.count) : 0
            ForEach(visibleItems) { it in
                parentWithChildren(it, group: g, now: now, canMark: true, searching: searching, delegatedParents: delegatedParents, pendingSet: pendingSet)
            }
            if hiddenPinned > 0 {
                Button(tr("展开其余 \(String(hiddenPinned)) 条", "Show \(String(hiddenPinned)) more")) {
                    expandedPinned = true
                }
                .font(.owLabelS).buttonStyle(.borderless).padding(.horizontal, 20).padding(.vertical, 4)
            }
            if !g.seen.isEmpty {
                let isOpen = searching || expandedSeen.contains(g.key)
                if !searching {
                    Button(isOpen ? tr("收起", "Collapse") : tr("已读 \(String(g.seen.count)) 项", "\(String(g.seen.count)) read")) {
                        if isOpen { expandedSeen.remove(g.key) } else { expandedSeen.insert(g.key) }
                    }
                    .font(.owLabelS).buttonStyle(.borderless).padding(.horizontal, 20).padding(.vertical, 4)
                }
                if isOpen {
                    ForEach(g.seen) { it in
                        parentWithChildren(it, group: g, now: now, canMark: false, searching: searching, delegatedParents: delegatedParents, pendingSet: pendingSet)
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func parentWithChildren(
        _ parent: WorkItem,
        group: WorkGroup,
        now: Int64,
        canMark: Bool,
        searching: Bool,
        delegatedParents: Set<String>,
        pendingSet: Set<String>
    ) -> some View {
        let children = group.childrenByRoot[parent.id] ?? []
        let subOpen = isSubExpanded(parent.id, children: children, searching: searching)
        let ownSig = mobileRowSignal(parent, delegatedParents: delegatedParents, pendingSet: pendingSet, hasVisibleChildren: !children.isEmpty)
        let childrenAgg = aggregateMobileSubtasksSignal(children, delegatedParents: delegatedParents, pendingSet: pendingSet)
        let displaySig = effectiveMobileParentSignal(ownSig, childrenAgg: childrenAgg, subExpanded: subOpen)
        row(
            parent,
            now: now,
            canMark: canMark,
            ownSignal: ownSig,
            displaySignal: displaySig,
            isDelegatedParent: delegatedParents.contains(parent.id),
            isChild: false,
            subtasksCount: children.count,
            subtasksExpanded: subOpen,
            subtasksAgg: childrenAgg,
            onToggleSubtasks: children.isEmpty ? nil : {
                Haptics.selection()
                withOWAnimation(.snappy) {
                    expandedSubtasks[parent.id] = !subOpen
                }
            }
        )
        if subOpen {
            ForEach(children) { child in
                let childSig = mobileRowSignal(child, delegatedParents: delegatedParents, pendingSet: pendingSet, hasVisibleChildren: false)
                row(child, now: now, canMark: !child.seen, ownSignal: childSig, displaySignal: childSig, isDelegatedParent: false, isChild: true)
            }
        }
    }

    private func row(
        _ it: WorkItem,
        now: Int64,
        canMark: Bool,
        ownSignal: MobileRowSignal,
        displaySignal: MobileRowSignal,
        isDelegatedParent: Bool = false,
        isChild: Bool = false,
        subtasksCount: Int = 0,
        subtasksExpanded: Bool = false,
        subtasksAgg: MobileSubtasksAggregate? = nil,
        onToggleSubtasks: (() -> Void)? = nil
    ) -> some View {
        let quickDismiss: (() -> Void)? = (canMark && canQuickDismiss(it)) ? { Task { await store.markSeen([it.id]) } } : nil
        let canPin = pinRefOfItem(it) != nil
        let rowPinned = canPin && isItemPinned(it, pinned: store.pinned)
        let allowMarkSeen = canMark && canQuickMarkSeen(it)
        let allowDismiss = canMark && !allowMarkSeen && canQuickDismiss(it)
        let allowMarkUnread = !allowMarkSeen && !allowDismiss && canMarkUnread(it, ownSignal: ownSignal)
        let allowArchive = canArchiveMobileItem(it)
        return WorkRow(
            item: it,
            now: now,
            timezone: store.timezone,
            signal: displaySignal,
            isDelegatedParent: isDelegatedParent,
            isChild: isChild,
            subtasksCount: subtasksCount,
            subtasksExpanded: subtasksExpanded,
            subtasksAgg: subtasksAgg,
            onToggleSubtasks: onToggleSubtasks,
            onDismiss: quickDismiss
        ) { open(it) }
            .background(highlight == it.id ? OW.accent.opacity(0.14) : .clear)
            .owAnimation(.snappy, value: highlight)
            .id(it.id)
            .contextMenu {
                if canPin {
                    Button(
                        rowPinned ? tr("取消置顶", "Unpin") : tr("置顶到顶部", "Pin to top"),
                        systemImage: rowPinned ? "pin.slash" : "pin"
                    ) { Task { await store.togglePin(it) } }
                }
                if allowMarkSeen {
                    Button(tr("标为已读", "Mark as read"), systemImage: "envelope.open") {
                        Task { await store.markSeen([it.id]) }
                    }
                } else if allowDismiss {
                    Button(
                        it.kind == "pr" ? tr("不再提醒", "Dismiss PR") : tr("忽略失败", "Dismiss failure"),
                        systemImage: "xmark.circle"
                    ) { Task { await store.markSeen([it.id]) } }
                } else if allowMarkUnread {
                    Button(tr("标为未读", "Mark as unread"), systemImage: "envelope.badge") {
                        Task { await store.markUnread([it.id], showToast: true) }
                    }
                }
                if allowArchive {
                    Button(tr("归档", "Archive"), systemImage: "archivebox") {
                        Task { await store.archive(it) }
                    }
                }
            }
    }
}

private struct WorkRow: View {
    let item: WorkItem
    let now: Int64
    let timezone: String?
    let signal: MobileRowSignal
    var isDelegatedParent: Bool = false
    var isChild: Bool = false
    var subtasksCount: Int = 0
    var subtasksExpanded: Bool = false
    var subtasksAgg: MobileSubtasksAggregate? = nil
    var onToggleSubtasks: (() -> Void)? = nil
    var onDismiss: (() -> Void)? = nil
    let action: () -> Void
    @Environment(\.dynamicTypeSize) private var typeSize

    private var isEmphasized: Bool {
        signal.kind == .action || signal.kind == .unread || signal.kind == .running
    }

    private var subToggleToneColor: Color {
        guard !subtasksExpanded, let agg = subtasksAgg else { return OW.textDim }
        switch agg.kind {
        case "action": return agg.actionTag?.isDanger == true ? OW.danger : OW.warn
        case "unread": return OW.accent
        case "running": return OW.success
        default: return OW.textDim
        }
    }

    /// 列表行展示的状态摘要：连带提升的协作父任务退回自身状态（不重复显示「协作有 N 项需关注」黄标）
    private var rowStatus: ItemStatus {
        if isDelegatedParent {
            let ownCol = item.collaboration?.ownColumn
            if ownCol == "running" || (item.collaboration?.running ?? 0) > 0 {
                return ItemStatus(tone: "run", text: item.reason.isEmpty ? tr("在办", "In progress") : item.reason)
            }
            return ItemStatus(tone: "done", text: item.conclusion)
        }
        return itemStatus(item)
    }

    var body: some View {
        let color = Color(hexString: itemColor(item))
        let st = rowStatus
        let avatarSize: CGFloat = isChild ? 24 : 32
        let subActive = (subtasksAgg?.kind ?? "none") != "none"
        HStack(alignment: .center, spacing: 0) {
            if isChild {
                Rectangle()
                    .fill(OW.outline)
                    .frame(width: 1)
                    .padding(.leading, 30)
                    .padding(.trailing, 8)
                    .accessibilityHidden(true)
            }
            HStack(alignment: .top, spacing: isChild ? 10 : 12) {
                // 角色色头像：淡底 + 色字；主助手统一使用柴犬掌柜阿柴头像
                if item.kind == "ask" {
                    Image("ShibaAvatar")
                        .resizable()
                        .scaledToFill()
                        .frame(width: avatarSize, height: avatarSize)
                        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(OW.outline, lineWidth: 0.75))
                        .accessibilityHidden(true)
                } else {
                    Text(avatarText(item))
                        .font(isChild ? .owLabelS : .owLabelM).foregroundStyle(color)
                        .frame(width: avatarSize, height: avatarSize)
                        .background(color.opacity(0.16), in: Circle())
                        .dynamicTypeSize(...DynamicTypeSize.xLarge)     // 头像是定尺寸的圆，字跟着放大就溢出圈外
                        .accessibilityHidden(true)
                }
                VStack(alignment: .leading, spacing: 2) {
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Text(workHeadline(item))
                            .font(isChild ? (isEmphasized ? .owBodyS.weight(.semibold) : .owBodyS) : (isEmphasized ? .owBodyM.weight(.semibold) : .owBodyM))
                            .foregroundStyle(signal.kind == .read ? OW.text.opacity(0.82) : OW.text)
                            .lineLimit(typeSize.isAccessibilitySize ? 5 : 2)
                        Spacer(minLength: 4)
                        if !isChild, subtasksCount > 0, let onToggleSubtasks {
                            Button(action: onToggleSubtasks) {
                                Text("↳ \(String(subtasksCount))")
                                    .font(.owLabelS.monospacedDigit())
                                    .fontWeight(subActive ? .semibold : .medium)
                                    .foregroundStyle(subtasksExpanded ? OW.text : (subActive ? subToggleToneColor : OW.textDim))
                                    .padding(.horizontal, 7)
                                    .padding(.vertical, 2)
                                    .background(subtasksExpanded ? OW.surface3 : OW.surface2, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                                    .overlay(
                                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                                            .strokeBorder(subActive && !subtasksExpanded ? subToggleToneColor.opacity(0.45) : (subActive ? OW.outline : OW.outlineFaint), lineWidth: 1)
                                    )
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel(tr("\(String(subtasksCount)) 个子任务", "\(String(subtasksCount)) subtasks"))
                            .accessibilityValue(subtasksExpanded ? tr("已展开", "Expanded") : tr("已收起", "Collapsed"))
                            .accessibilityHint(subtasksExpanded ? tr("轻点收起子任务", "Tap to collapse subtasks") : tr("轻点展开子任务", "Tap to expand subtasks"))
                        }
                        rowSignalView
                    }
                    HStack(alignment: .center, spacing: 6) {
                        Text(workSubtitle(item, now: now, timezone: timezone))
                            .font(.owLabelS)
                            .foregroundStyle(OW.textDim)
                            .lineLimit(typeSize.isAccessibilitySize ? 3 : 1)
                        Spacer(minLength: 4)
                        if let onDismiss {
                            Button {
                                Haptics.tap()
                                onDismiss()
                            } label: {
                                Image(systemName: "xmark.circle")
                                    .font(.system(size: 14, weight: .regular))
                                    .foregroundStyle(OW.textDim)
                                    .frame(width: 24, height: 22, alignment: .trailing)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel(item.kind == "pr" ? tr("不再提醒", "Dismiss PR") : tr("忽略", "Dismiss"))
                        }
                    }
                    if !st.text.isEmpty {
                        rowDetailLine(st)
                    }
                }
            }
            .padding(.leading, isChild ? 2 : 16)
            .padding(.trailing, 16)
            .padding(.vertical, isChild ? 6 : 8)
            .contentShape(Rectangle())
            .onTapGesture(perform: action)
            // VoiceOver 一行一个元素：「标题 · 谁 · 状态」（时间放 value，不抢在前面）
            .accessibilityElement(children: .combine)
            .accessibilityLabel(workRowAccessibilityLabel(item, signal: signal))
            .accessibilityValue(workTimeLabel(ms: item.lastAt, now: now, timezone: timezone))
            .accessibilityAddTraits(.isButton)
        }
    }

    @ViewBuilder
    private func rowDetailLine(_ st: ItemStatus) -> some View {
        let text = st.text + (st.count.map { " ×\(String($0))" } ?? "")
        if !text.isEmpty {
            switch st.tone {
            case "wait":
                Text(text).font(.owLabelS).foregroundStyle(OW.warn).lineLimit(typeSize.isAccessibilitySize ? 4 : 1)
            case "bad":
                Text(text).font(.owLabelS).foregroundStyle(OW.danger).lineLimit(typeSize.isAccessibilitySize ? 4 : 1)
            case "run":
                HStack(spacing: 6) {
                    StatusDot(color: OW.success, size: 6)
                    Text(text).font(.owLabelS).foregroundStyle(OW.textDim).lineLimit(typeSize.isAccessibilitySize ? 4 : 1)
                }
            default:
                Text(text).font(.owLabelS).foregroundStyle(OW.textDim).lineLimit(typeSize.isAccessibilitySize ? 4 : 1)
            }
        }
    }

    @ViewBuilder
    private var rowSignalView: some View {
        switch signal.kind {
        case .action:
            if let tag = signal.actionTag {
                let c = tag.isDanger ? OW.danger : OW.warn
                Text(tag.label)
                    .font(.owLabelS.weight(.semibold))
                    .foregroundStyle(c)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(c.opacity(0.14), in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                    .fixedSize()
            }
        case .unread:
            if let n = signal.unreadCount, n > 0 {
                Text(n > 99 ? "99+" : String(n))
                    .font(.owLabelS.weight(.semibold).monospacedDigit())
                    .foregroundStyle(OW.onAccent)
                    .padding(.horizontal, n > 9 ? 5 : 4)
                    .frame(minWidth: 18, minHeight: 18)
                    .background(OW.accent, in: Capsule())
                    .fixedSize()
            } else {
                Circle()
                    .fill(OW.accent)
                    .frame(width: 8, height: 8)
                    .padding(.horizontal, 2)
            }
        case .running:
            StatusDot(color: OW.success, size: 7)
                .padding(.horizontal, 2)
        case .read:
            EmptyView()
        }
    }
}
