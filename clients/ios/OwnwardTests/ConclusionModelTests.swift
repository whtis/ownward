// 「结论」视图的纯逻辑：走不走节点条、总览块、每段元信息（口径同 web/src/work/ConclusionView.tsx，产物字段见 src/work-item.ts stageArtifacts）。
import Foundation
import Testing
@testable import Ownward

private func pl(_ json: String) throws -> PipelineDetail { try JSONDecoder().decode(PipelineDetail.self, from: Data(json.utf8)) }

@Suite(.lang(.zh))
struct ConclusionModelTests {
    @Test func 真实详情能解() throws {
        // dev daemon GET /api/work/items/20261104-ctpl 的形状（节选）
        let raw = #"{"ok":true,"item":{"id":"20261104-ctpl","title":"契约快照流水线任务","status":"running","startedAt":"2026-11-04T12:29:03.162Z","pending":0,"turn":"running","final":"契约快照预置回答","pipeline":{"status":"running","route":"","release":{"reached":[],"missing":["main","release"],"released":false,"releasedWhen":["main","release"]},"nodes":[{"stage":"triage","label":"判断","state":"running","n":1,"model":"sonnet"},{"stage":"plan","label":"方案","state":"pending","n":0},{"stage":"release","label":"待上线","state":"skipped","n":0}],"runs":[{"stage":"triage","label":"判断","n":1,"model":"sonnet","provider":"","startedAt":"2026-11-04T12:29:53.162Z","endedAt":"","outcome":"","note":"","followUp":"","summary":"","artifacts":{}}],"addenda":[]}},"card":null,"ask":"","report":"","thread":null,"notices":[]}"#
        let d = try JSONDecoder().decode(WorkItemDetailResponse.self, from: Data(raw.utf8))
        let p = try #require(d.item?.pipeline)
        #expect(isCodePipeline(p))
        #expect(visibleNodes(p.nodes).map(\.label) == ["判断", "方案"])
        #expect(nodePickable(p.nodes[0], runs: p.runs))
        #expect(!nodePickable(p.nodes[1], runs: p.runs))
        #expect(runMeta(p.runs[0]) == "sonnet · 进行中")
        #expect(overviewBoxes(p).isEmpty)
        #expect(p.runs[0].artifacts.isEmpty)
    }

    @Test func 直接回答和办完不改代码的不画节点条() throws {
        #expect(!isCodePipeline(try pl(#"{"route":"answer"}"#)))
        #expect(!isCodePipeline(try pl(#"{"route":"do"}"#)))
        #expect(isCodePipeline(try pl(#"{"route":"simple"}"#)))
        #expect(!isCodePipeline(nil))
        #expect(nodeLabel(WorkNode(stage: "ship", label: "推分支 / PR / 合 integration", state: "done", model: nil, n: 1)) == "PR")
    }

    @Test func 总览块() throws {
        let p = try pl(#"""
        {"status":"done","route":"code","prUrl":"https://github.com/tis/ownward/pull/12","base":"main","integrated":true,"released":false,
         "release":{"reached":["main"],"missing":["release"],"released":false,"releasedWhen":["main","release"]},
         "runs":[
          {"stage":"plan","label":"方案","n":1,"startedAt":"2026-11-04T10:00:00Z","endedAt":"2026-11-04T10:03:00Z","outcome":"done","artifacts":{"plan":"先改 A 再改 B","verify":["bun test"]}},
          {"stage":"implement","label":"实现","n":1,"startedAt":"2026-11-04T10:03:00Z","endedAt":"2026-11-04T10:20:00Z","outcome":"done","summary":"改好了","artifacts":{"summary":"改了排序","files":["a.ts","b.ts"]}},
          {"stage":"test","label":"自测","n":1,"startedAt":"2026-11-04T10:20:00Z","endedAt":"2026-11-04T10:21:00Z","outcome":"done","artifacts":{"verdict":{"passed":false,"failed":["x.test.ts"]}}},
          {"stage":"review","label":"评审","n":1,"model":"opus","startedAt":"2026-11-04T10:21:00Z","endedAt":"2026-11-04T10:25:00Z","outcome":"done","artifacts":{"verdict":"changes","issues":[{"file":"a.ts","problem":"漏了空值","fix":"加判断"}]}},
          {"stage":"review","label":"评审","n":2,"model":"opus","startedAt":"2026-11-04T10:30:00Z","endedAt":"2026-11-04T10:31:30Z","outcome":"done","artifacts":{"verdict":"pass"}}
         ]}
        """#)
        let b = overviewBoxes(p)
        #expect(b.map(\.key) == ["plan", "impl", "test", "review", "pr", "rel"])
        #expect(b[0].body == "先改 A 再改 B" && b[0].stage == "plan" && b[0].markdown)
        #expect(b[1].body == "改了排序" && b[1].dim == "2 个文件" && b[1].stage == "implement")
        #expect(b[2].body == "没过：x.test.ts")
        #expect(b[3].head == "评审 · 2 轮" && b[3].body == "通过" && b[3].dim == "opus")
        #expect(b[4].body == "tis/ownward/pull/12" && b[4].dim == "目标 main · 已合" && b[4].url != nil && b[4].stage == nil)
        #expect(b[5].body == "✓ main → release")
        #expect(runMeta(p.runs[4]) == "第 2 轮 · opus · 2 分钟 · 完成")
        #expect(runMeta(p.runs[0]) == "3 分钟 · 完成")
        #expect(p.runs[3].artifacts.issues == [StageArtifacts.ReviewIssue(file: "a.ts", problem: "漏了空值", fix: "加判断")])
        #expect(reviewVerdictText(p.runs[3].artifacts, outcome: "done") == "要改 1 条")
        // 小改动没有方案段：方案块说明一句，点开看判断
        let simple = try pl(#"{"status":"running","route":"simple","runs":[]}"#)
        #expect(overviewBoxes(simple).map(\.body) == ["小改动，没有单独写方案"])
        #expect(overviewBoxes(simple).first?.stage == "triage")
    }

    @Test func 用时文案() {
        #expect(durationText(ms: 500) == "")
        #expect(durationText(ms: 1_500) == "2 秒")
        #expect(durationText(ms: 90_000) == "2 分钟")
        #expect(durationText(ms: 3_600_000 + 30 * 60_000) == "1 小时 30 分")
        #expect(dateTimeLabel("2026-11-04T10:00:00.000Z", timezone: "Asia/Shanghai") == "11/04 18:00")
        #expect(dateTimeLabel("bad", timezone: nil) == "")
    }
}
