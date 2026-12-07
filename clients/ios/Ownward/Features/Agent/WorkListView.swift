// 「工作」：一件事一行，三列竖排 等你 / 在跑 / 有结论（android ui/WorkList.kt 同款）。
// 数据是服务端投影 GET /api/work/items（30s 兜底轮询），SSE `work` 到了整份替换；时间按 /api/state.timezone。
// 分组 / 一句状态 / 角色色 / 点行去哪都在 UI/WorkModel.swift（有单测）。
import SwiftUI

@MainActor @Observable
final class WorkListStore {
    let client: OwnwardClient
    var payload: WorkItemsPayload?
    var error: String?
    var timezone: String?

    init(client: OwnwardClient) { self.client = client }

    func refresh() async {
        do { payload = try await client.workItems(); error = nil }
        catch { self.error = error.userMessage }
    }

    func loadTimezone() async {
        if let s = try? await client.state() { timezone = s.timezone }
    }

    /// SSE 循环：断线 3s 重连；`work` 帧解不出就退回整拉一次（不让坏帧把列表停在旧状态）
    func stream() async {
        while !Task.isCancelled {
            do {
                for try await ev in client.events() {
                    if Task.isCancelled { break }
                    guard ev.event == "work" else { continue }
                    if let next = try? JSONDecoder().decode(WorkItemsPayload.self, from: Data(ev.data.utf8)) { payload = next; error = nil }
                    else { await refresh() }
                }
            } catch {}
            try? await Task.sleep(nanoseconds: 3_000_000_000)
        }
    }

    /// 标看过；409 WORK_ITEM_GONE = 卡已经不在看板上，整拉一次就好，不报错
    func markSeen(_ ids: [String]) async {
        guard !ids.isEmpty else { return }
        do { _ = try await client.workItemsSeen(ids: ids); Haptics.success() }
        catch let e as ApiError where e.errorCode == "WORK_ITEM_GONE" {}
        catch { self.error = error.userMessage }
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

/// 列表主体（V4 合一事项流：需要你跨来源置顶 + 零空桶 + 搜索自动展开已看项）
struct WorkListSection: View {
    let store: WorkListStore
    let groups: [WorkGroup]
    let query: String
    var highlight: String? = nil
    let open: (WorkItem) -> Void
    @State private var expandedSeen: Set<String> = []
    @State private var expandedSubtasks: [String: Bool] = [:]

    private func isSubExpanded(_ parentId: String, children: [WorkItem], searching: Bool) -> Bool {
        guard !children.isEmpty else { return false }
        if searching { return true }
        if let highlight, !highlight.isEmpty, children.contains(where: { $0.id == highlight }) { return true }
        return expandedSubtasks[parentId] ?? hasActiveSubtask(children, selectedId: highlight)
    }

    var body: some View {
        let now = Int64(Date().timeIntervalSince1970 * 1000)
        let searching = !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        ErrorBanner(message: store.error)
        ForEach(groups) { g in
            HStack {
                SectionHeader(text: g.label + (g.items.isEmpty ? "" : " \(String(g.items.count))"))
                    .accessibilityAddTraits(.isHeader)
                Spacer()
                let unseen = unseenDone(g)
                if !unseen.isEmpty {
                    Button(tr("全部看过", "Mark all seen")) { Task { await store.markSeen(unseen) } }.font(.owLabelS).buttonStyle(.borderless).padding(.trailing, 16)
                }
            }
            ForEach(g.items) { it in
                parentWithChildren(it, group: g, now: now, canMark: true, searching: searching)
            }
            if !g.seen.isEmpty {
                let isOpen = searching || expandedSeen.contains(g.key)
                if !searching {
                    Button(isOpen ? tr("收起", "Collapse") : tr("看过的 \(String(g.seen.count)) 件", "\(String(g.seen.count)) seen")) {
                        if isOpen { expandedSeen.remove(g.key) } else { expandedSeen.insert(g.key) }
                    }
                    .font(.owLabelS).buttonStyle(.borderless).padding(.horizontal, 20).padding(.vertical, 4)
                }
                if isOpen {
                    ForEach(g.seen) { it in
                        parentWithChildren(it, group: g, now: now, canMark: false, searching: searching)
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func parentWithChildren(_ parent: WorkItem, group: WorkGroup, now: Int64, canMark: Bool, searching: Bool) -> some View {
        let children = group.childrenByRoot[parent.id] ?? []
        let subOpen = isSubExpanded(parent.id, children: children, searching: searching)
        let subActive = !children.isEmpty && hasActiveSubtask(children)
        row(
            parent,
            now: now,
            canMark: canMark,
            isChild: false,
            subtasksCount: children.count,
            subtasksExpanded: subOpen,
            subtasksActive: subActive,
            onToggleSubtasks: children.isEmpty ? nil : {
                Haptics.selection()
                withOWAnimation(.snappy) {
                    expandedSubtasks[parent.id] = !subOpen
                }
            }
        )
        if subOpen {
            ForEach(children) { child in
                row(child, now: now, canMark: !child.seen, isChild: true)
            }
        }
    }

    private func row(
        _ it: WorkItem,
        now: Int64,
        canMark: Bool,
        isChild: Bool = false,
        subtasksCount: Int = 0,
        subtasksExpanded: Bool = false,
        subtasksActive: Bool = false,
        onToggleSubtasks: (() -> Void)? = nil
    ) -> some View {
        let quickSeen: (() -> Void)? = (canMark && canQuickMarkSeen(it)) ? { Task { await store.markSeen([it.id]) } } : nil
        return WorkRow(
            item: it,
            now: now,
            timezone: store.timezone,
            isChild: isChild,
            subtasksCount: subtasksCount,
            subtasksExpanded: subtasksExpanded,
            subtasksActive: subtasksActive,
            onToggleSubtasks: onToggleSubtasks,
            onMarkSeen: quickSeen
        ) { open(it) }
            .background(highlight == it.id ? OW.accent.opacity(0.14) : .clear)
            .owAnimation(.snappy, value: highlight)
            .id(it.id)
            .contextMenu {
                if canMark { Button(tr("标为看过", "Mark as seen"), systemImage: "checkmark.circle") { Task { await store.markSeen([it.id]) } } }
            }
    }
}

private struct WorkRow: View {
    let item: WorkItem
    let now: Int64
    let timezone: String?
    var isChild: Bool = false
    var subtasksCount: Int = 0
    var subtasksExpanded: Bool = false
    var subtasksActive: Bool = false
    var onToggleSubtasks: (() -> Void)? = nil
    var onMarkSeen: (() -> Void)? = nil
    let action: () -> Void
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        let color = Color(hexString: itemColor(item))
        let st = itemStatus(item)
        let avatarSize: CGFloat = isChild ? 24 : 32
        HStack(alignment: .center, spacing: 4) {
            if isChild {
                Rectangle()
                    .fill(OW.outline)
                    .frame(width: 1)
                    .padding(.leading, 30)
                    .padding(.trailing, 8)
                    .accessibilityHidden(true)
            }
            Button(action: action) {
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
                        Text(item.title.isEmpty ? item.id : item.title)
                            .font(isChild ? (item.seen ? .owBodyS : .owBodyS.weight(.semibold)) : (item.seen ? .owBodyM : .owBodyM.weight(.semibold)))
                            .foregroundStyle(OW.text)
                            .lineLimit(typeSize.isAccessibilitySize ? 5 : 2)
                        Text(workSubtitle(item, now: now, timezone: timezone)).font(.owLabelS).foregroundStyle(OW.textDim).lineLimit(typeSize.isAccessibilitySize ? 3 : 1)
                        WorkStatusLine(st: st)
                    }
                    Spacer(minLength: 0)
                }
                .contentShape(Rectangle())
                .padding(.leading, isChild ? 2 : 16)
                .padding(.trailing, (onMarkSeen == nil && onToggleSubtasks == nil) ? 16 : 4)
                .padding(.vertical, isChild ? 6 : 8)
            }
            .buttonStyle(.plain)
            // VoiceOver 一行一个元素：「标题 · 谁 · 状态」（时间放 value，不抢在前面）
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(workRowAccessibilityLabel(item))
            .accessibilityValue(workTimeLabel(ms: item.lastAt, now: now, timezone: timezone))
            .accessibilityAddTraits(.isButton)

            if !isChild, subtasksCount > 0, let onToggleSubtasks {
                Button(action: onToggleSubtasks) {
                    Text("↳ \(String(subtasksCount))")
                        .font(.owLabelS.monospacedDigit())
                        .fontWeight(subtasksActive ? .semibold : .medium)
                        .foregroundStyle(subtasksActive || subtasksExpanded ? OW.text : OW.textDim)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 4)
                        .background(subtasksExpanded ? OW.surface3 : OW.surface2, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .strokeBorder(subtasksActive ? OW.outline : OW.outlineFaint, lineWidth: 1)
                        )
                        .frame(minHeight: 36)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .padding(.trailing, onMarkSeen == nil ? 12 : 2)
                .accessibilityLabel(tr("\(String(subtasksCount)) 个子任务", "\(String(subtasksCount)) subtasks"))
                .accessibilityValue(subtasksExpanded ? tr("已展开", "Expanded") : tr("已收起", "Collapsed"))
                .accessibilityHint(subtasksExpanded ? tr("轻点收起子任务", "Tap to collapse subtasks") : tr("轻点展开子任务", "Tap to expand subtasks"))
            }

            if let onMarkSeen {
                Button {
                    Haptics.tap()
                    onMarkSeen()
                } label: {
                    Image(systemName: "checkmark.circle")
                        .font(.system(size: 19, weight: .medium))
                        .foregroundStyle(OW.success)
                        .frame(width: 40, height: 40)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .padding(.trailing, 8)
                .accessibilityLabel(tr("标为已读", "Mark as read"))
            }
        }
    }
}

/// 一句状态：只有「等你」铺暖底；失败标红；在跑 / 有结论是色点 + 文字（列表行与一件事页的头部共用）
struct WorkStatusLine: View {
    let st: ItemStatus
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        let text = st.text + (st.count.map { " ×\(String($0))" } ?? "")
        switch st.tone {
        case "wait", "bad":
            let c = st.tone == "wait" ? OW.warn : OW.danger
            Text(text).font(.owLabelS).foregroundStyle(c).lineLimit(typeSize.isAccessibilitySize ? 4 : 1)
                .padding(.horizontal, 6).padding(.vertical, 2)
                .background(c.opacity(0.12), in: RoundedRectangle(cornerRadius: 6))
        default:
            HStack(spacing: 6) {
                StatusDot(color: st.tone == "run" ? OW.success : OW.textDim)
                Text(text).font(.owLabelS).foregroundStyle(OW.textDim).lineLimit(typeSize.isAccessibilitySize ? 4 : 1)
            }
        }
    }
}
