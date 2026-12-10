// 一件事页的「结论」：一眼看到办成什么样了（web/src/work/ConclusionView.tsx 的手机端；纯逻辑在 UI/ConclusionModel.swift）。
// 数据是 GET /api/work/items/:id（契约 WorkItemDetail）：
// - 改代码的流水线：节点条（点节点展开那一段的产物：方案 / 改动文件 / 自测 / 评审意见）+ 总览块；
// - 没走流水线的任务：最终答复 markdown（report 优先——主助手派的任务以角色带回的结论为准）；
// - 线程卡：只渲染这一问与它的回答（thread.messages），同一会话里别的问题不串进来。
import SwiftUI

struct ConclusionView: View {
    let detail: WorkItemDetailResponse?
    let error: String?
    let isThread: Bool
    @State private var sel = ""

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                content
                Spacer(minLength: 24)
            }
            .padding(.horizontal, 16).padding(.top, 8)
        }
        .background(OW.bg)
    }

    @ViewBuilder private var content: some View {
        if let d = detail, let th = d.thread, isThread {
            threadBody(th, running: d.card?.column == "running")
        } else if let d = detail, let it = d.item {
            if let pl = it.pipeline, isCodePipeline(pl) { pipelineBody(pl) }
            else {
                let text = !d.report.isEmpty ? d.report : it.final
                if text.isEmpty { Text(it.turn == "running" ? tr("还在办，办完结论会出现在这里", "Still working. The conclusion will appear here when it's done.") : tr("还没有结论", "No conclusion yet")).caption() }
                else { MarkdownText(text: text).textSelection(.enabled) }
            }
        } else if let error {
            ErrorBanner(message: error)
        } else if detail == nil {
            HStack(spacing: 8) { ProgressView(); Text(tr("正在载入…", "Loading…")).caption() }
        } else {
            Text(tr("还没有结论", "No conclusion yet")).caption()
        }
    }

    private func threadBody(_ th: WorkThreadSlice, running: Bool) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            VStack(alignment: .leading, spacing: 4) {
                Text(tr("我 · ", "Me · ") + TimeFormat.ago(iso: th.startedAt)).font(.owLabelS).foregroundStyle(OW.textDim)
                UserMessageContent(text: th.ask, compact: true).textSelection(.enabled)
            }
            .padding(12).frame(maxWidth: .infinity, alignment: .leading)
            .background(OW.surface2, in: RoundedRectangle(cornerRadius: OWRadius.m))
            if let answer = th.messages.last(where: { $0.role == "assistant" }) {
                MarkdownText(text: answer.text).textSelection(.enabled)
            } else {
                Text(running ? tr("还在办，办完结论会出现在这里", "Still working. The conclusion will appear here when it's done.") : tr("这一问还没有回答", "This question has no answer yet")).caption()
            }
        }
    }

    @ViewBuilder private func pipelineBody(_ pl: PipelineDetail) -> some View {
        NodeStrip(nodes: visibleNodes(pl.nodes), runs: pl.runs, selected: sel) { stage in
            Haptics.selection(); sel = sel == stage ? "" : stage
        }
        if !sel.isEmpty {
            HStack {
                Text(pl.runs.first { $0.stage == sel }?.label ?? sel).font(.owTitleS)
                Spacer()
                Button(tr("回到总览", "Back to overview")) { sel = "" }.font(.owLabelS).buttonStyle(.borderless)
            }
            ForEach(Array(pl.runs.filter { $0.stage == sel }.reversed().enumerated()), id: \.offset) { _, r in RunCard(r: r) }
        } else {
            let boxes = overviewBoxes(pl)
            if boxes.isEmpty { Text(tr("流水线刚开始，第一段的结论出来后显示在这里", "The pipeline just started. The first stage's conclusion will show up here.")).caption() }
            ForEach(boxes) { b in BoxView(box: b) { if let s = b.stage { Haptics.selection(); sel = s } } }
        }
    }
}

/// 节点条：一段一个胶囊，状态上色；跑过的能点开
private struct NodeStrip: View {
    let nodes: [WorkNode]
    let runs: [PipelineRunView]
    let selected: String
    let pick: (String) -> Void

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 4) {
                ForEach(Array(nodes.enumerated()), id: \.offset) { i, n in
                    if i > 0 { Text("›").font(.owLabelS).foregroundStyle(OW.textDim) }
                    let on = selected == n.stage
                    Button { if let s = n.stage { pick(s) } } label: {
                        HStack(spacing: 4) {
                            Circle().fill(color(n.state)).frame(width: 6, height: 6)
                            Text(nodeLabel(n)).font(.owLabelS)
                            if (n.n ?? 0) > 1 { Text("×\(n.n!)").font(.owLabelS).foregroundStyle(OW.textDim) }
                        }
                        .padding(.horizontal, 10).padding(.vertical, 5)
                        .background(on ? OW.accent.opacity(0.18) : OW.surface2, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .disabled(!nodePickable(n, runs: runs))
                    .accessibilityLabel("\(nodeLabel(n)) · \(nodeStateLabel[n.state] ?? n.state)")
                }
            }
        }
    }

    private func color(_ state: String) -> Color {
        switch state {
        case "done": OW.success
        case "running": OW.accent
        case "failed": OW.danger
        case "waiting": OW.warn
        default: OW.textDim
        }
    }
}

private struct BoxView: View {
    let box: OverviewBox
    let tap: () -> Void
    @Environment(\.openURL) private var openURL

    var body: some View {
        Button {
            if let u = box.url, let url = URL(string: u) { openURL(url) } else { tap() }
        } label: {
            VStack(alignment: .leading, spacing: 4) {
                Text(box.head).font(.owLabel).foregroundStyle(OW.textDim)
                if box.markdown { MarkdownText(text: box.body).lineLimit(8) }
                else { Text(box.body).font(box.key == "pr" ? .owMonoS : .owBodyS).foregroundStyle(OW.text).lineLimit(6) }
                if !box.dim.isEmpty { Text(box.dim).caption() }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(12)
            .background(OW.surface1, in: RoundedRectangle(cornerRadius: OWRadius.m))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(box.stage == nil && box.url == nil)
    }
}

/// 一段的一次运行：元信息 + 追加 / 备注 + 产物 + 这一段的回复
private struct RunCard: View {
    let r: PipelineRunView

    var body: some View {
        let a = r.artifacts
        VStack(alignment: .leading, spacing: 8) {
            Text(runMeta(r)).font(.owLabelS).foregroundStyle(r.endedAt.isEmpty ? OW.accent : (r.outcome == "done" ? OW.textDim : OW.danger))
            if !r.followUp.isEmpty { Text(tr("追加：", "Follow-up: ") + r.followUp).font(.owBodyS).foregroundStyle(OW.warn) }
            if !r.note.isEmpty { Text(r.note).font(.owBodyS).foregroundStyle(OW.warn) }
            if let route = a.route { kv(tr("路线", "Route"), (routeLabel[route] ?? route) + (a.reason.map { " · " + $0 } ?? "")) }
            if let plan = a.plan { section(tr("方案", "Plan")) { MarkdownText(text: plan) } }
            if !a.verify.isEmpty { section(tr("要跑的测试", "Tests to run")) { list(a.verify) } }
            if let s = a.summary { kv(tr("做了什么", "What was done"), s) }
            if !a.files.isEmpty { section(tr("改了 \(a.files.count) 个文件", "Changed \(a.files.count) files")) { list(a.files) } }
            if let v = a.testVerdict { kv(tr("自测", "Self-test"), v.passed ? tr("通过（真跑过）", "Passed (actually ran)") : tr("没过：", "Failed: ") + v.failed.joined(separator: "、"), tone: v.passed ? OW.success : OW.danger) }
            if a.noTests { kv(tr("自测", "Self-test"), tr("项目没有可跑的测试", "The project has no runnable tests")) }
            if !a.failures.isEmpty { section(tr("失败的用例", "Failing cases")) { list(a.failures) } }
            if let rv = a.reviewVerdict { kv(tr("评审", "Review"), reviewVerdictText(a, outcome: r.outcome), tone: rv == "pass" ? OW.success : OW.warn) }
            if !a.issues.isEmpty {
                section(tr("评审意见", "Review comments")) {
                    ForEach(Array(a.issues.enumerated()), id: \.offset) { i, x in
                        VStack(alignment: .leading, spacing: 2) {
                            Text("\(i + 1). " + (x.file.isEmpty ? "" : x.file + " ") + x.problem).font(.owBodyS)
                            if !x.fix.isEmpty { Text(tr("建议：", "Suggestion: ") + x.fix).caption() }
                        }
                    }
                }
            }
            if !a.declined.isEmpty { section(tr("没改的意见", "Comments not addressed")) { ForEach(Array(a.declined.enumerated()), id: \.offset) { _, x in Text(x.issue + " — " + x.why).font(.owBodyS) } } }
            if !r.summary.isEmpty {
                DisclosureGroup(tr("这一段的回复", "Reply for this stage")) { MarkdownText(text: r.summary).textSelection(.enabled) }
                    .font(.owLabel)
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(OW.surface1, in: RoundedRectangle(cornerRadius: OWRadius.m))
    }

    private func kv(_ k: String, _ v: String, tone: Color = OW.text) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text(k).font(.owLabel).foregroundStyle(OW.textDim)
            Text(v).font(.owBodyS).foregroundStyle(tone).textSelection(.enabled)
        }
    }
    private func section<C: View>(_ head: String, @ViewBuilder _ c: () -> C) -> some View {
        VStack(alignment: .leading, spacing: 4) { Text(head).font(.owLabel).foregroundStyle(OW.textDim); c() }
    }
    private func list(_ xs: [String]) -> some View {
        VStack(alignment: .leading, spacing: 2) { ForEach(Array(xs.enumerated()), id: \.offset) { _, x in Text(x).font(.owMonoS).textSelection(.enabled) } }
    }
}
