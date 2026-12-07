// 事项详情顶部协作进展条（对齐 web/src/work/Collaboration.tsx 与 android ui/CollaborationBar.kt）：
// - 平时折叠仅占一行标题 + 横向可点芯片直达主事项/子任务；
// - 存在需处理/异常项时自动展开完整协作树与失败回报原文。
import SwiftUI

struct CollaborationBarView: View {
    let view: CollaborationView
    let currentTaskId: String
    let openTask: (String) -> Void

    @State private var expanded: Bool
    @State private var lastRootId: String
    @Environment(\.openURL) private var openURL

    init(view: CollaborationView, currentTaskId: String, openTask: @escaping (String) -> Void) {
        self.view = view
        self.currentTaskId = currentTaskId
        self.openTask = openTask
        _expanded = State(initialValue: view.needsAttention > 0)
        _lastRootId = State(initialValue: view.rootTaskId)
    }

    private var children: [CollaborationNode] { view.nodes.filter { $0.depth > 0 } }
    private var childAttention: Int { children.filter { collabAttentionStates.contains($0.state) }.count }
    private var summary: String { collabSummaryText(view) }
    private var quickNodes: [CollaborationNode] { collabQuickNodes(view, selectedTaskId: currentTaskId) }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button {
                Haptics.selection()
                withOWAnimation(.snappy) { expanded.toggle() }
            } label: {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text(children.isEmpty ? tr("协作进展", "Collaboration") : tr("子任务 · \(String(children.count))", "Subtasks · \(String(children.count))"))
                        .font(.owLabelM.weight(.semibold))
                        .foregroundStyle(OW.text)
                    if !summary.isEmpty {
                        Text(summary)
                            .font(.owLabelS)
                            .fontWeight(childAttention > 0 ? .medium : .regular)
                            .foregroundStyle(childAttention > 0 ? OW.warn : OW.textDim)
                            .lineLimit(1)
                    }
                    Spacer(minLength: 4)
                    Text(expanded ? tr("收起详情", "Hide") : tr("查看详情", "Details"))
                        .font(.owLabelS.weight(.medium))
                        .foregroundStyle(OW.accent)
                }
                .contentShape(Rectangle())
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
            }
            .buttonStyle(.plain)

            if !expanded, !quickNodes.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(quickNodes) { node in
                            quickChip(node)
                        }
                    }
                    .padding(.horizontal, 12)
                    .padding(.bottom, 9)
                }
            }

            if expanded {
                ScrollView {
                    VStack(alignment: .leading, spacing: 6) {
                        Text(tr("回报与执行结果在这里汇总；本轮结束不代表已验收或上线。", "Reports and results are summarized here; turn completion does not mean accepted or shipped."))
                            .font(.owLabelS)
                            .foregroundStyle(OW.textDim)
                        ForEach(view.nodes) { node in
                            CollaborationNodeRow(
                                node: node,
                                selected: node.taskId == currentTaskId,
                                openTask: openTask,
                                openUrl: { url in if let u = URL(string: url) { openURL(u) } }
                            )
                        }
                        if view.truncated {
                            Text(tr("协作记录较多，当前展示前 33 项；可打开子事项继续查看。", "Many collaboration records; showing the first 33. Open a subtask to inspect more."))
                                .font(.owLabelS)
                                .foregroundStyle(OW.warn)
                        }
                    }
                    .padding(.horizontal, 12)
                    .padding(.bottom, 10)
                }
                .frame(maxHeight: 260)
            }
        }
        .onChange(of: view.rootTaskId) { _, nextRoot in
            guard nextRoot != lastRootId else { return }
            lastRootId = nextRoot
            expanded = view.needsAttention > 0
        }
        .onChange(of: view.needsAttention) { _, nextAttention in
            if nextAttention > 0 { expanded = true }
        }
    }

    private func quickChip(_ node: CollaborationNode) -> some View {
        Button {
            if let tid = node.taskId, !tid.isEmpty {
                Haptics.tap()
                openTask(tid)
            }
        } label: {
            HStack(spacing: 5) {
                if node.depth == 0 {
                    Text("←").font(.owLabelS).foregroundStyle(OW.accent)
                    Text(tr("主事项", "Main")).font(.owLabelS.weight(.medium)).foregroundStyle(OW.textDim)
                    Text(node.title.isEmpty ? node.id : node.title)
                        .font(.owLabelS)
                        .foregroundStyle(OW.text)
                        .lineLimit(1)
                        .frame(maxWidth: 180, alignment: .leading)
                } else {
                    Circle().fill(collabDotColor(node.state)).frame(width: 6, height: 6)
                    if !node.roleName.isEmpty {
                        Text(node.roleName)
                            .font(.owLabelS.weight(.medium))
                            .foregroundStyle(OW.textDim)
                            .lineLimit(1)
                            .frame(maxWidth: 96, alignment: .leading)
                    }
                    Text(node.title.isEmpty ? node.id : node.title)
                        .font(.owLabelS)
                        .foregroundStyle(OW.text)
                        .lineLimit(1)
                        .frame(maxWidth: 150, alignment: .leading)
                    Text(collabStateLabel(node.state))
                        .font(.owLabelS)
                        .foregroundStyle(collabStateColor(node.state))
                        .lineLimit(1)
                    Text("→").font(.owLabelS).foregroundStyle(OW.accent)
                }
            }
            .padding(.horizontal, 9)
            .padding(.vertical, 5)
            .background(OW.surface1, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 7, style: .continuous).strokeBorder(OW.outlineFaint, lineWidth: 1))
        }
        .buttonStyle(.plain)
    }
}

private struct CollaborationNodeRow: View {
    let node: CollaborationNode
    let selected: Bool
    let openTask: (String) -> Void
    let openUrl: (String) -> Void

    @State private var reportOpen: Bool

    init(node: CollaborationNode, selected: Bool, openTask: @escaping (String) -> Void, openUrl: @escaping (String) -> Void) {
        self.node = node
        self.selected = selected
        self.openTask = openTask
        self.openUrl = openUrl
        _reportOpen = State(initialValue: node.state == "failed" || node.state == "unknown" || node.state == "missing")
    }

    var body: some View {
        let indent = CGFloat(min(max(node.depth, 0), 3) * 12)
        VStack(alignment: .leading, spacing: 4) {
            Divider().overlay(OW.outlineFaint)
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text(collabStateLabel(node.state))
                    .font(.owLabelS)
                    .fontWeight(collabAttentionStates.contains(node.state) ? .semibold : .regular)
                    .foregroundStyle(collabStateColor(node.state))
                Text(node.roleName)
                    .font(.owLabelM.weight(.semibold))
                    .foregroundStyle(OW.text)
                    .lineLimit(1)
                Text(node.depth > 0 ? collabPurposeLabel(node.purpose) : tr("主事项", "Main"))
                    .font(.owLabelS)
                    .foregroundStyle(OW.textDim)
            }
            .padding(.top, 4)

            if let tid = node.taskId, !tid.isEmpty, !selected {
                Button {
                    Haptics.tap()
                    openTask(tid)
                } label: {
                    Text("\(node.title.isEmpty ? tid : node.title) →")
                        .font(.owBodyS)
                        .foregroundStyle(OW.accent)
                        .multilineTextAlignment(.leading)
                }
                .buttonStyle(.plain)
            } else {
                Text(node.title.isEmpty ? node.id : node.title)
                    .font(selected ? .owBodyS.weight(.semibold) : .owBodyS)
                    .foregroundStyle(OW.text)
            }

            if !node.summary.isEmpty {
                Button {
                    Haptics.selection()
                    withOWAnimation(.snappy) { reportOpen.toggle() }
                } label: {
                    Text(reportOpen ? tr("收起回报", "Hide report") : tr("查看回报", "View report"))
                        .font(.owLabelS)
                        .foregroundStyle(OW.textDim)
                }
                .buttonStyle(.plain)

                if reportOpen {
                    Text(node.summary)
                        .font(.owBodyS)
                        .foregroundStyle(OW.textDim)
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(8)
                        .background(OW.surface1, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                }
            }

            if isSafeGithubPrUrl(node.prUrl) {
                Button {
                    Haptics.tap()
                    openUrl(node.prUrl)
                } label: {
                    Text(tr("查看 PR ↗", "View PR ↗"))
                        .font(.owLabelS)
                        .foregroundStyle(OW.accent)
                }
                .buttonStyle(.plain)
            }
        }
        .padding(.leading, indent)
    }
}

private func collabDotColor(_ state: String) -> Color {
    switch state {
    case "running": OW.accent
    case "reported": OW.success
    case "waiting": OW.warn
    case "failed", "unknown", "missing": OW.danger
    default: OW.textDim
    }
}

private func collabStateColor(_ state: String) -> Color {
    switch state {
    case "waiting": OW.warn
    case "failed", "unknown", "missing": OW.danger
    default: OW.textDim
    }
}
