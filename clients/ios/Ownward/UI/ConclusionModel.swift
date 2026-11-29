// 一件事页「结论」视图的纯逻辑（web/src/work/ConclusionView.tsx 的口径，产物字段见 src/work-item.ts stageArtifacts）：
// 走不走节点条、节点条上露哪些段、总览块写什么、每一段的元信息一句话。不碰 SwiftUI（ConclusionModelTests 直接测）。
import Foundation

var runOutcomeLabel: [String: String] { ["done": tr("完成", "Done"), "failed": tr("失败", "Failed"), "interrupted": tr("被打断", "Interrupted"), "unknown": tr("结果未知", "Outcome unknown"), "cancelled": tr("没下发", "Not dispatched")] }
var routeLabel: [String: String] { ["answer": tr("直接回答", "Direct answer"), "do": tr("不改代码，办完", "Done without code changes"), "simple": tr("小改动", "Small change"), "code": tr("正式改代码", "Full code change")] }
var nodeStateLabel: [String: String] { ["pending": tr("未开始", "Not started"), "running": tr("进行中", "In progress"), "done": tr("完成", "Done"), "failed": tr("失败", "Failed"), "waiting": tr("等你", "Waiting for you"), "skipped": tr("跳过", "Skipped")] }

/// 改代码的流水线才画节点条；直接回答 / 办完不改代码的按普通任务渲染最终答复
func isCodePipeline(_ pl: PipelineDetail?) -> Bool {
    guard let pl else { return false }
    return pl.route != "answer" && pl.route != "do"
}

/// 节点条上露的段：跳过的不画；ship 段叫 PR
func visibleNodes(_ nodes: [WorkNode]) -> [WorkNode] { nodes.filter { $0.state != "skipped" } }
func nodeLabel(_ n: WorkNode) -> String { n.stage == "ship" ? "PR" : n.label }
/// 能点开的段：跑过的（有 run）
func nodePickable(_ n: WorkNode, runs: [PipelineRunView]) -> Bool {
    guard let s = n.stage, !s.isEmpty else { return false }
    return runs.contains { $0.stage == s }
}

/// 多久：web time.ts durationText 同口径（不到 1 秒不说）
func durationText(ms: Int64) -> String {
    guard ms >= 1000 else { return "" }
    let sec = Int64((Double(ms) / 1000).rounded(.toNearestOrAwayFromZero))
    if sec < 60 { return tr("\(sec) 秒", "\(sec)s") }
    if sec < 3600 { return tr("\(Int64((Double(sec) / 60).rounded(.toNearestOrAwayFromZero))) 分钟", "\(Int64((Double(sec) / 60).rounded(.toNearestOrAwayFromZero))) min") }
    return tr("\(sec / 3600) 小时 \(Int64((Double(sec % 3600) / 60).rounded(.toNearestOrAwayFromZero))) 分", "\(sec / 3600) h \(Int64((Double(sec % 3600) / 60).rounded(.toNearestOrAwayFromZero))) min")
}

private func isoMs(_ s: String) -> Int64 { TimeFormat.parse(s).map { Int64(($0.timeIntervalSince1970 * 1000).rounded()) } ?? 0 }

/// 一段的元信息：「第 2 轮 · opus · 3 分钟 · 完成」（还没结束的说「进行中」）
func runMeta(_ r: PipelineRunView) -> String {
    let dur = r.endedAt.isEmpty ? "" : durationText(ms: isoMs(r.endedAt) - isoMs(r.startedAt))
    let state = r.endedAt.isEmpty ? tr("进行中", "In progress") : (runOutcomeLabel[r.outcome] ?? r.outcome)
    return [r.n > 1 ? tr("第 \(r.n) 轮", "Round \(r.n)") : "", r.model, dur, state].filter { !$0.isEmpty }.joined(separator: " · ")
}

func testVerdictText(_ a: StageArtifacts, outcome: String) -> String {
    if let v = a.testVerdict { return v.passed ? tr("通过（真跑过）", "Passed (actually ran)") : tr("没过：", "Failed: ") + v.failed.joined(separator: "、") }
    if a.noTests { return tr("项目没有可跑的测试", "The project has no runnable tests") }
    return runOutcomeLabel[outcome] ?? ""
}

func reviewVerdictText(_ a: StageArtifacts, outcome: String) -> String {
    if a.reviewVerdict == "pass" { return tr("通过", "Passed") }
    if a.reviewVerdict == "changes" { return tr("要改 \(a.issues.count) 条", "\(a.issues.count) to fix") }
    return runOutcomeLabel[outcome] ?? ""
}

/// 总览块：方案 / 改动 / 自测 / 评审 / PR / 上线。stage = 点了展开哪一段（PR / 上线不能点）
struct OverviewBox: Equatable, Sendable, Identifiable {
    let key: String
    let head: String
    let body: String
    var dim: String = ""
    var stage: String? = nil
    var url: String? = nil
    var markdown = false
    var id: String { key }
}

func overviewBoxes(_ pl: PipelineDetail) -> [OverviewBox] {
    func last(_ pred: (PipelineRunView) -> Bool) -> PipelineRunView? { pl.runs.last { pred($0) && !$0.endedAt.isEmpty } }
    let plan = last { $0.stage == "plan" }, impl = last { $0.stage == "implement" || $0.stage == "fix" }
    let test = last { $0.stage == "test" }, review = last { $0.stage == "review" }
    let reviews = pl.runs.filter { $0.stage == "review" && !$0.endedAt.isEmpty }.count
    var out: [OverviewBox] = []
    if let p = plan?.artifacts.plan { out.append(OverviewBox(key: "plan", head: tr("方案", "Plan"), body: p, stage: "plan", markdown: true)) }
    else if pl.route == "simple" { out.append(OverviewBox(key: "plan", head: tr("方案", "Plan"), body: tr("小改动，没有单独写方案", "Small change, no separate plan"), stage: "triage")) }
    if let impl {
        let ia = impl.artifacts
        let text = ia.summary ?? String(impl.summary.split(whereSeparator: \.isWhitespace).joined(separator: " ").prefix(200))
        out.append(OverviewBox(key: "impl", head: tr("改动", "Changes"), body: text.isEmpty ? tr("已提交", "Committed") : text, dim: ia.files.isEmpty ? "" : tr("\(ia.files.count) 个文件", "\(ia.files.count) files"), stage: impl.stage))
    }
    if let test { out.append(OverviewBox(key: "test", head: tr("自测", "Self-test"), body: testVerdictText(test.artifacts, outcome: test.outcome), stage: "test")) }
    if let review {
        out.append(OverviewBox(key: "review", head: reviews > 1 ? tr("评审 · \(reviews) 轮", "Review · \(reviews) rounds") : tr("评审", "Review"), body: reviewVerdictText(review.artifacts, outcome: review.outcome), dim: review.model, stage: "review"))
    }
    if pl.prUrl.hasPrefix("https://") {
        let dim = pl.base.isEmpty ? "" : tr("目标 \(pl.base)", "Target \(pl.base)") + (pl.integrated ? tr(" · 已合", " · merged") : "")
        out.append(OverviewBox(key: "pr", head: "PR", body: pl.prUrl.replacingOccurrences(of: "https://github.com/", with: ""), dim: dim, url: pl.prUrl))
    }
    if pl.status == "done", !pl.release.releasedWhen.isEmpty {
        let reached = Set(pl.release.reached)
        let chain = pl.release.releasedWhen.map { reached.contains($0) || pl.released ? "✓ \($0)" : $0 }.joined(separator: " → ")
        out.append(OverviewBox(key: "rel", head: tr("上线", "Ship"), body: chain, dim: pl.released ? tr("已上线", "Shipped") : ""))
    }
    return out
}

/// 绝对时刻「MM/dd HH:mm」，按 daemon 的时区（/api/state.timezone）；解析不出给空串（规则过期时间这类将来的时刻用它，不说「多久前」）
func dateTimeLabel(_ iso: String, timezone: String?) -> String {
    guard let d = TimeFormat.parse(iso) else { return "" }
    let f = DateFormatter()
    f.locale = Locale(identifier: "en_US_POSIX")
    f.dateFormat = "MM/dd HH:mm"
    f.timeZone = timezone.flatMap { $0.isEmpty ? nil : TimeZone(identifier: $0) } ?? .current
    return f.string(from: d)
}
