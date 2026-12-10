// 一件事页的「过程」：把对话里的工具调用流单独成一页，一次只看一轮（上一轮 / 下一轮；没点过看最新一轮）。
// 分轮是 splitConversation（UI/Split.swift，与 web split.test.ts 同一张表），轮里的过程用 foldToolRuns 折（Feed.swift 共享表不变）。
// 规则 12：出错的组默认展开，出错数常驻在这一轮的标题和组标题上（标红）；最新一轮带计划条。
import SwiftUI

struct ProcessView: View {
    let state: AgentState
    let client: OwnwardClient
    @Binding var turnStart: Int?          // 选中那一轮的段首（全量绝对下标）；nil = 最新一轮

    var body: some View {
        let msgs = state.messages
        let running = state.isRunning
        let segs = splitConversation(msgs, running: running, paused: running && !state.pending.isEmpty)
        let k = segs.isEmpty ? -1 : pickSegment(segs, base: state.omitted, turnStart: turnStart)
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 0) {
                if k < 0 {
                    EmptyHint(text: tr("还没有过程记录", "No process log yet"))
                } else {
                    let s = segs[k]
                    nav(segs: segs, k: k)
                    header(s, msgs: msgs, k: k)
                    if k == segs.count - 1, !state.plan.isEmpty { PlanStrip(plan: state.plan).padding(.horizontal, 8) }
                    let list = s.process.map { msgs[$0] }
                    let items = foldToolRuns(list)
                    if list.isEmpty { Text(tr("这一轮没有过程", "No process in this round")).caption().padding(16) }
                    ForEach(items) { it in
                        switch it {
                        case .tools(_, let group):
                            ToolRunGroup(msgs: group, live: s.running && it.index == items.last?.index,
                                         initiallyOpen: group.contains(where: \.isToolError))
                        case .one(_, let m):
                            if m.role == "tool" { ToolRow(name: m.toolDisplayName, text: m.text, initiallyOpen: m.isToolError, isError: m.isToolError) }
                            else { DevMessageRow(msg: m, client: client) }
                        }
                    }
                }
                Spacer(minLength: 24)
            }
            .padding(.top, 4)
            .id(k < 0 ? -1 : segs[k].start + state.omitted)   // 换一轮整页换掉：用绝对段首 ID，避免省略窗口变化重置展开态
        }
        .background(OW.bg)
    }

    private func nav(segs: [Segment], k: Int) -> some View {
        HStack {
            Button(tr("‹ 上一轮", "‹ Previous")) { Haptics.selection(); turnStart = segs[k - 1].start + state.omitted }
                .disabled(k <= 0).tapTarget()
                .accessibilityLabel(tr("上一轮", "Previous round"))
            Spacer()
            Text(tr("第 \(k + 1) / \(segs.count) 轮", "Round \(k + 1) / \(segs.count)")).font(.owMonoS).foregroundStyle(OW.textDim)
                .lineLimit(1).minimumScaleFactor(0.6)
            Spacer()
            Button(tr("下一轮 ›", "Next ›")) { Haptics.selection(); turnStart = k + 1 == segs.count - 1 ? nil : segs[k + 1].start + state.omitted }
                .disabled(k >= segs.count - 1).tapTarget()
                .accessibilityLabel(tr("下一轮", "Next round"))
        }
        .font(.owLabel).buttonStyle(.borderless)
        .padding(.horizontal, 16).padding(.vertical, 8)
    }

    private func header(_ s: Segment, msgs: [DevMsg], k: Int) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(segmentTitle(s, msgs: msgs, omitted: state.omitted, k: k)).font(.owBodyM.weight(.semibold)).lineLimit(3)
            AdaptiveStack(spacing: 6) {
                Text(TimeFormat.ago(iso: msgs[s.start].ts)).font(.owLabelS).foregroundStyle(OW.textDim)
                Text(segmentStatus(s)).font(.owLabelS).foregroundStyle(s.running ? OW.success : OW.textDim)
                if s.errors > 0 { Text(tr("⚠ \(s.errors) 出错", "⚠ \(s.errors) errors")).font(.owLabelS).foregroundStyle(OW.danger) }
            }
        }
        .padding(.horizontal, 16).padding(.bottom, 8)
    }
}
