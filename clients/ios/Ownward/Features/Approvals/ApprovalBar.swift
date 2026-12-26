// 全局「等你」胶囊条 + 展开后的审批面板。数据是 ApprovalCenter（GET /api/decisions?state=pending + SSE `decision`）。
// 一键「批准」只给 capsuleQuickApprovable 的（策略判 ask 且非高危，DecisionModel.swift 有共享表）；
// 高危 / 提问 / 策略没判的点了只打开面板，卡上「为什么问你」看完再答。
import SwiftUI

struct ApprovalBar: View {
    let items: [PendingDecision]
    let onQuickApprove: (PendingDecision) -> Void
    let onExpand: () -> Void
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        if let first = items.first {
            let kind = pendingKind(first.perm)
            let detail = pendingSentence(first.decision) + (first.title.isEmpty ? "" : " — \(first.title)")
            // 辅助功能字号：胶囊放不下一行，改成圆角卡、两段竖排（文字可换行，批准钮挪到下面），不裁字
            let big = typeSize.isAccessibilitySize
            Group {
                if big {
                    VStack(alignment: .leading, spacing: 8) {
                        summary(first, kind: kind, detail: detail, lines: 4)
                        if first.quickApprovable { approve(first) }
                    }
                    .padding(.vertical, 10)
                } else {
                    HStack(spacing: 10) {
                        summary(first, kind: kind, detail: detail, lines: 1)
                        if first.quickApprovable { approve(first) }
                    }
                }
            }
            .padding(.horizontal, 14).frame(minHeight: 44)
            .background(.regularMaterial, in: RoundedRectangle(cornerRadius: big ? OWRadius.l : 22, style: .continuous))
            .padding(.horizontal, 12).padding(.bottom, 4)
            .transition(.move(edge: .top).combined(with: .opacity))
        }
    }

    /// 左边整块是一个按钮（打开面板）：VoiceOver 读「等你处理，N 个等你，<第一条>」+ 提示
    private func summary(_ first: PendingDecision, kind: String, detail: String, lines: Int) -> some View {
        Button(action: onExpand) {
            HStack(spacing: 10) {
                StatusDot(color: OW.warn)
                VStack(alignment: .leading, spacing: 1) {
                    Text(capsuleHeadline(count: items.count, kind: kind))
                        .font(.owLabel).foregroundStyle(OW.warn).lineLimit(lines)
                    Text(detail).font(.owBodyS).foregroundStyle(OW.text).lineLimit(lines)
                }
                Spacer(minLength: 4)
                Image(systemName: "chevron.right").font(.caption).foregroundStyle(OW.textDim)
            }
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(tr("等你处理", "Waiting for you"))
        .accessibilityValue(capsuleAccessibilityValue(count: items.count, first: detail))
        .accessibilityHint(tr("轻点查看全部审批", "Tap to see all approvals"))
        .accessibilityAddTraits(.isButton)
    }

    private func approve(_ first: PendingDecision) -> some View {
        Button(tr("批准", "Approve")) { Haptics.action(); onQuickApprove(first) }
            .buttonStyle(.borderedProminent).tint(OW.success).controlSize(.small)
            .frame(minHeight: 44)
            .accessibilityHint(tr("只批准最早的这一条：", "Approves only the earliest one: ") + pendingSentence(first.decision))
    }
}

struct ApprovalSheet: View {
    @Environment(ApprovalCenter.self) private var center
    let items: [PendingDecision]
    let openTask: (Route) -> Void
    @State private var toast: String?

    var body: some View {
        NavigationStack {
            ScrollView {
                LazyVStack(spacing: 0) {
                    if let toast {
                        Text(toast).font(.owBodyS).foregroundStyle(OW.danger).padding(8)
                    }
                    ForEach(items) { item in
                        VStack(alignment: .leading, spacing: 2) {
                            if let route = item.destination {
                                Button { openTask(route) } label: {
                                    Label(item.title.isEmpty ? item.workID ?? item.taskId : item.title, systemImage: "arrow.up.right.square")
                                        .font(.owLabelS).foregroundStyle(OW.textDim).lineLimit(1)
                                }.padding(.horizontal, 16).padding(.top, 8)
                            }
                            DecisionCardView(perm: item.perm, phase: center.phases[item.id] ?? .idle) { choice, answer, remember in
                                Task { toast = await center.decide(item, choice: choice, answer: answer, remember: remember, hideWhileInflight: false) }
                            }
                            .id(item.perm)
                        }
                    }
                    if items.isEmpty { EmptyHint(text: tr("都处理完了", "All caught up")) }
                }
            }
            .navigationTitle(tr("等你处理", "Waiting for you")).navigationBarTitleDisplayMode(.inline)
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }
}

/// 和全局审批条共用提交状态。请求或选项更换时重建表单，不复用上一个答案。
struct InlineRequests: View {
    @Environment(ApprovalCenter.self) private var center
    let items: [PendingDecision]

    var body: some View {
        ForEach(items) { item in
            DecisionCardView(perm: item.perm, phase: center.phases[item.id] ?? .idle) { choice, answer, remember in
                Task { await center.decide(item, choice: choice, answer: answer, remember: remember, hideWhileInflight: false) }
            }
            .id(item.perm)
        }
    }
}
