// V4 Topic × 双脑推演进展卡（对齐桌面 assistant/TopicCard.tsx）：
// 聚合 Master + Workers 进度、Watcher 核验回执与双脑推演结论，受阻时默认展开。
import SwiftUI

struct TopicCardView: View {
    let topic: TopicView
    let work: [WorkItem]
    let openItem: (String) -> Void
    @State private var manualOpen: Bool?

    private func findCard(_ id: String) -> WorkItem? {
        work.first { $0.id == id || $0.links.sessionId == id }
    }

    private var masterCard: WorkItem? { findCard(topic.masterTaskId) }

    private var needsYou: Bool {
        topic.status == "blocked"
            || masterCard?.column == "needs-you"
            || topic.workerTaskIds.contains { findCard($0)?.column == "needs-you" }
    }

    private var running: Bool {
        topic.status == "open" || topic.status == "verifying"
            || masterCard?.column == "running"
            || topic.workerTaskIds.contains { findCard($0)?.column == "running" }
    }

    private var isOpen: Bool { manualOpen ?? needsYou }

    private var dotColor: Color {
        if needsYou { return OW.warn }
        if running { return OW.accent }
        return OW.textDim
    }

    private func verdictText(_ v: String) -> String {
        switch v {
        case "proceed": tr("建议推进", "Proceed")
        case "revise": tr("建议修订", "Revise")
        default: tr("建议暂缓", "Hold")
        }
    }

    private var workerDigest: String {
        let masterName = masterCard?.who.roleName.isEmpty == false ? masterCard!.who.roleName : tr("操盘角色", "Lead role")
        if topic.workerTaskIds.isEmpty {
            switch topic.status {
            case "verifying": return tr("\(masterName) 核验中", "\(masterName) verifying")
            case "blocked": return tr("受阻待拍板", "Blocked, needs decision")
            case "done": return tr("\(masterName) 已收口", "\(masterName) concluded")
            default: return tr("\(masterName) 统筹推进中", "\(masterName) coordinating")
            }
        }
        let sep = UILang.current == .en ? ", " : "，"
        return topic.workerTaskIds.prefix(3).map { wid in
            let card = findCard(wid)
            let name = (card?.who.roleName.isEmpty == false ? card!.who.roleName : card?.who.project) ?? String(wid.prefix(10))
            if card?.column == "needs-you" { return tr("\(name) 等你决定", "\(name) waiting") }
            if let rec = topic.verifications.last(where: { $0.taskId == wid }) {
                return rec.passed ? tr("\(name) 已核验", "\(name) verified") : tr("\(name) 核验未过", "\(name) check failed")
            }
            if card?.column == "done" { return tr("\(name) 已回报", "\(name) reported") }
            return tr("\(name) 推进中", "\(name) running")
        }.joined(separator: sep)
    }

    var body: some View {
        let latestDebate = topic.debates.last
        VStack(alignment: .leading, spacing: 8) {
            Button {
                Haptics.selection()
                withOWAnimation(.snappy) { manualOpen = !isOpen }
            } label: {
                HStack(spacing: 8) {
                    Circle().fill(dotColor).frame(width: 8, height: 8)
                    Text(topic.title).font(.owBodyS.weight(.semibold)).foregroundStyle(OW.text).lineLimit(1)
                    Text("·").foregroundStyle(OW.textDim)
                    Text(workerDigest).font(.owLabelS).foregroundStyle(OW.textDim).lineLimit(1)
                    Spacer(minLength: 4)
                    if let d = latestDebate {
                        Text(verdictText(d.verdict))
                            .font(.owLabelS).foregroundStyle(OW.accent)
                            .padding(.horizontal, 6).padding(.vertical, 2)
                            .background(OW.accent.opacity(0.12), in: Capsule())
                    }
                    if needsYou {
                        Text(tr("需要你", "Needs you"))
                            .font(.owLabelS).foregroundStyle(OW.warn)
                            .padding(.horizontal, 6).padding(.vertical, 2)
                            .background(OW.warn.opacity(0.14), in: Capsule())
                    }
                    Image(systemName: isOpen ? "chevron.down" : "chevron.right")
                        .font(.system(size: 11, weight: .semibold)).foregroundStyle(OW.textDim)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if isOpen {
                Divider()
                if let sum = topic.summary, !sum.isEmpty {
                    Text(sum).font(.owBodyS).foregroundStyle(OW.textDim)
                }
                if let d = latestDebate {
                    VStack(alignment: .leading, spacing: 4) {
                        HStack {
                            Text(tr("双脑推演 · \(verdictText(d.verdict))", "Dual-brain debate · \(verdictText(d.verdict))"))
                                .font(.owLabelS.weight(.semibold)).foregroundStyle(OW.text)
                            Spacer()
                            if !d.criticEngine.isEmpty {
                                Text(d.criticEngine).font(.owMonoS).foregroundStyle(OW.textDim)
                            }
                        }
                        if !d.finalPlan.isEmpty {
                            Text(d.finalPlan).font(.owBodyS).foregroundStyle(OW.text)
                        }
                        ForEach(Array(d.risks.prefix(3).enumerated()), id: \.offset) { _, r in
                            Text("• \(r)").font(.owLabelS).foregroundStyle(OW.textDim)
                        }
                    }
                    .padding(8)
                    .background(OW.bg, in: RoundedRectangle(cornerRadius: OWRadius.s))
                }
                if !topic.masterTaskId.isEmpty {
                    topicTaskRow(id: topic.masterTaskId, fallback: tr("统筹主会话", "Master session"), receipt: nil)
                }
                ForEach(topic.workerTaskIds, id: \.self) { wid in
                    let rec = topic.verifications.last(where: { $0.taskId == wid })
                    topicTaskRow(id: wid, fallback: String(wid.prefix(12)), receipt: rec)
                }
            }
        }
        .padding(10)
        .background(OW.surface2, in: RoundedRectangle(cornerRadius: OWRadius.m))
        .overlay(
            RoundedRectangle(cornerRadius: OWRadius.m)
                .strokeBorder(needsYou ? OW.warn.opacity(0.6) : OW.outlineFaint, lineWidth: 1)
        )
    }

    private func topicTaskRow(id: String, fallback: String, receipt: VerificationView?) -> some View {
        let card = findCard(id)
        let role = card?.who.roleName.isEmpty == false ? card!.who.roleName : fallback
        let title = card?.title.isEmpty == false ? card!.title : id
        return Button {
            Haptics.tap()
            openItem(id)
        } label: {
            HStack(spacing: 6) {
                Text(role).font(.owLabelS.weight(.semibold)).foregroundStyle(OW.text)
                Text(title).font(.owLabelS).foregroundStyle(OW.textDim).lineLimit(1)
                Spacer()
                if let r = receipt {
                    Text(r.passed ? tr("已核验", "Verified") : tr("核验未过", "Check failed"))
                        .font(.owLabelS).foregroundStyle(r.passed ? OW.success : OW.danger)
                }
                Image(systemName: "chevron.right").font(.system(size: 10)).foregroundStyle(OW.textDim)
            }
            .padding(.vertical, 3)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}
