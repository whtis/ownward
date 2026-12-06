// 共享预期表：与 web/src/work/decision-model.test.ts、android DecisionModelTest.kt 一一对应（同一组输入、同一组期望）。
// 改任何一端的口径，三份一起改（SELF.md 规则 12）。
import Foundation
import Testing
@testable import Ownward

private let AT = "2026-11-04T10:00:00.000Z"

private func json<T: Decodable>(_ s: String) throws -> T { try JSONDecoder().decode(T.self, from: Data(s.utf8)) }
private func decided(choice: String, by: String = "human", at: String = AT, via: String? = nil, answer: String? = nil, remember: String? = nil) throws -> Decision {
    var o: [String: String] = ["by": by, "choice": choice, "at": at]
    if let via { o["via"] = via }
    if let answer { o["answer"] = answer }
    if let remember { o["remember"] = remember }
    let outcome = String(data: try JSONSerialization.data(withJSONObject: o), encoding: .utf8)!
    return try json(#"{"id":"t:r","taskId":"t","sessionId":"t","requestId":"r","kind":"bash","subject":{"toolName":"Bash","command":"git push origin master","brief":"Bash: git push origin master"},"state":"decided","requestedAt":"\#(AT)","outcome":\#(outcome)}"#)
}
/// [String: JSONValue] → 按键排序的 JSON 串，方便和 web / android 的期望逐字比
private func wire(_ b: [String: JSONValue]) throws -> String {
    let e = JSONEncoder(); e.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
    return String(data: try e.encode(b), encoding: .utf8)!
}

@Suite(.lang(.zh))
struct DecisionModelTests {
    // MARK: 卡片状态机
    @Test func 提交到已答_以服务端outcome为准() throws {
        let s = nextPhase(.idle, .submit("allow"))
        #expect(s == .submitting(choice: "allow"))
        let done = nextPhase(s, .ok(decision: try decided(choice: "allow", at: "2026-11-04T10:00:05.000Z", via: "web"), at: AT))
        #expect(done == .settled(choice: "allow", by: "you", at: "2026-11-04T10:00:05.000Z"))
    }

    @Test func 提交中再点不重复_已答之后不再变() {
        let s = CardPhase.submitting(choice: "allow")
        #expect(nextPhase(s, .submit("deny")) == s)
        let done = CardPhase.settled(choice: "allow", by: "you", at: AT)
        #expect(nextPhase(done, .submit("deny")) == done)
        #expect(nextPhase(done, .fail(status: 500, errorCode: nil, msg: "x", decision: nil, at: AT)) == done)
    }

    @Test func 冲突409已收敛_不是错误而是已在别处处理() throws {
        let r = nextPhase(.submitting(choice: "allow"), .fail(status: 409, errorCode: "DECISION_ALREADY_SETTLED", msg: "这条审批已经答过了",
                                                            decision: try decided(choice: "deny", via: "lark", answer: "别推"), at: "x"))
        #expect(r == .settled(choice: "deny", by: "elsewhere", at: AT, via: "lark", answer: "别推"))
        #expect(settledText(choice: "deny", by: "elsewhere", via: "lark", age: "3m 前") == "已在别处处理（飞书） · 已拒绝 · 3m 前")
    }

    @Test func 其它失败是错误_带服务端msg_可以再提交() {
        let s = CardPhase.submitting(choice: "allow")
        let e = nextPhase(s, .fail(status: 400, errorCode: "DECISION_REMEMBER_TOO_BROAD", msg: "「rm -rf」是高危命令，只能记住到本任务", decision: nil, at: AT))
        #expect(e == .error("「rm -rf」是高危命令，只能记住到本任务"))
        #expect(nextPhase(s, .fail(status: 409, errorCode: "DECISION_IN_FLIGHT", msg: "正在处理", decision: nil, at: AT)) == .error("正在处理"))
        #expect(nextPhase(e, .submit("allow")) == .submitting(choice: "allow"))
    }

    @Test func 灰态文案() {
        #expect(settledText(choice: "allow", by: "you", via: nil, age: "刚刚") == "已允许 · 你 · 刚刚")
        #expect(settledText(choice: "answer", by: "you", via: nil, age: "刚刚") == "已回答 · 你 · 刚刚")
        #expect(settledText(choice: "deny", by: "elsewhere", via: nil, age: "") == "已在别处处理（飞书 / 手机） · 已拒绝")
    }

    // MARK: rememberLimit → 「记住…」
    private func off(_ l: String?) -> [String] { rememberOptions(l).filter(\.disabled).map(\.value) }

    @Test func 记住选项按rememberLimit禁用() {
        #expect(off("any") == [])
        #expect(off("session") == ["window", "global"])
        #expect(off("none") == ["session", "window", "global"])
        #expect(off(nil) == ["session", "window", "global"])
    }

    @Test func 禁用的项说明原因() {
        #expect(rememberOptions("session").first { $0.value == "global" }?.why?.contains("高危命令只能记到本任务") == true)
        #expect(rememberOptions("none").first { $0.value == "session" }?.why?.contains("记不住") == true)
        #expect(rememberOptions("any").allSatisfy { $0.why == nil })
    }

    @Test func 作答body() throws {
        #expect(try wire(decideBody("allow", remember: "session")) == #"{"choice":"allow","remember":"session"}"#)
        #expect(try wire(decideBody("allow", answer: "忽略", remember: "")) == #"{"choice":"allow","remember":null}"#)
        #expect(try wire(decideBody("deny", answer: "  别推 ")) == #"{"answer":"别推","choice":"deny"}"#)
        #expect(try wire(decideBody("deny", answer: "  ")) == #"{"choice":"deny"}"#)
        #expect(try wire(decideBody("answer", answer: "左")) == #"{"answer":"左","choice":"answer"}"#)
    }

    // MARK: 档位
    @Test func 三档文案_只有全部放行是红的() {
        #expect(approvalModes.map(\.mode) == ["ask", "never", "all-access"])
        #expect(approvalModes.map(\.label) == ["策略自动", "全部问我", "全部放行"])
        #expect(approvalModes.allSatisfy { $0.explain.count > 10 })
        #expect(approvalModes.first { $0.mode == "all-access" }!.explain.contains("正在等的审批也会一并放行"))
        #expect(modeLabel(nil) == "策略自动")
        #expect(modeLabel("never") == "全部问我")
        #expect(["ask", "never", "all-access"].map(modeIsDanger) == [false, false, true])
    }

    @Test func 档位可用性() {
        #expect(!modeAvailability(providerId: "codex", operability: "active", fullAccess: false, allowFullAccess: true).can)
        #expect(!modeAvailability(providerId: "claude", operability: "readonly", fullAccess: false, allowFullAccess: true).can)
        let a = modeAvailability(providerId: "claude", operability: "active", fullAccess: false, allowFullAccess: false)
        #expect(a.can && !a.allAccess)
        let b = modeAvailability(providerId: "claude", operability: "active", fullAccess: true, allowFullAccess: false)
        #expect(b.can && b.allAccess)
        let c = modeAvailability(providerId: "codebuddy", operability: "active", fullAccess: false, allowFullAccess: true)
        #expect(c.can && c.allAccess)
        let d = modeAvailability(providerId: "agy", operability: "active", fullAccess: false, allowFullAccess: true)
        #expect(d.can && d.allAccess)
    }

    // MARK: 卡片内容
    @Test func 类别兜底_提问读投影的选项与多选_老形状兜底() throws {
        #expect(pendingKind(PendingPerm(requestId: "r", toolName: "AskUserQuestion")) == "question")
        #expect(pendingKind(PendingPerm(requestId: "r", toolName: "拍板", kind: "signoff")) == "signoff")
        #expect(pendingKind(PendingPerm(requestId: "r", toolName: "Bash", kind: "tool")) == "bash")
        #expect(pendingKind(PendingPerm(requestId: "r", toolName: "Edit", kind: "tool")) == "tool")
        let p: PendingPerm = try json(#"{"requestId":"r","question":"走哪边？","options":[{"label":"左","description":"近"}],"multiSelect":true,"input":{"questions":[{"question":"旧","options":[]}]}}"#)
        #expect(questionOf(p) == QuestionView(question: "走哪边？", options: [AskOption(label: "左", description: "近")], multiSelect: true))
        let old: PendingPerm = try json(#"{"requestId":"r","brief":"x","input":{"questions":[{"question":"旧问句","options":[{"label":"A"}]}]}}"#)
        #expect(questionOf(old) == QuestionView(question: "旧问句", options: [AskOption(label: "A", description: "")], multiSelect: false))
        #expect(multiAnswer(["A", "C"]) == "A、C")
        let so = PendingPerm(requestId: "action:deliver:t1", toolName: "拍板", brief: "可交付放行：修 CI", decisionId: "t1:action:deliver:t1", kind: "signoff", rememberLimit: "none",
                             question: "分支已就绪\n摘要：全绿", options: [AskMetaOption(label: "预发布并上线", description: ""), AskMetaOption(label: "仅放预发布", description: "")], gate: "other")
        #expect(signoffOf(so) == SignoffView(title: "可交付放行：修 CI", summary: "分支已就绪\n摘要：全绿", options: [AskOption(label: "预发布并上线", description: ""), AskOption(label: "仅放预发布", description: "")], gate: "other"))
        // question 与 brief 相同时不重复展示摘要
        let dup = PendingPerm(requestId: "action:a", brief: "同一句", kind: "signoff", question: "同一句")
        #expect(signoffOf(dup).summary == "")
        #expect(signoffNeedsConfirm(gate: "evolve", option: "上线", options: [AskOption(label: "上线", description: ""), AskOption(label: "不上线", description: "")]))
        #expect(!signoffNeedsConfirm(gate: "evolve", option: "不上线", options: [AskOption(label: "上线", description: ""), AskOption(label: "不上线", description: "")]))
        #expect(!signoffNeedsConfirm(gate: "other", option: "预发布并上线", options: [AskOption(label: "预发布并上线", description: "")]))
        #expect(signoffConfirmMessage("evolve")?.contains("重启 daemon") == true)
        #expect(signoffConfirmMessage("other") == nil)
    }

    // 会话 DTO 的真实形状（对着 bun scripts/dev-web.ts 的 seed 抓的）
    @Test func 会话pending带V3字段() throws {
        let s: AgentState = try json(#"""
        {"turn":"idle","approvalMode":"ask","fullAccess":false,"providerId":"claude","pending":[
         {"requestId":"approval-request","at":"2026-11-04T11:50:11.931Z","kind":"bash","toolName":"Bash","input":{"command":"git push origin master"},
          "brief":"Bash: git push origin master","remember":{"kind":"bash","pattern":"git push","risky":true},
          "decisionId":"20261104-ctap:approval-request","policy":{"verdict":"ask","why":"推到受保护分支 master"},"rememberLimit":"any"},
         {"requestId":"apr-demo-q","at":"2026-11-04T11:47:05.281Z","kind":"question","question":"空号率的分母用哪个？",
          "options":[{"label":"全部外呼","description":"含未接通，和老报表口径一致"},{"label":"已接通","description":"只算接通的，数值会偏高"}],
          "toolName":"AskUserQuestion","brief":"空号率的分母用哪个？","input":{"questions":[{"question":"空号率的分母用哪个？","options":[]}]},
          "decisionId":"20261104-dmqa:apr-demo-q","policy":null,"rememberLimit":"none","multiSelect":false},
         {"requestId":"legacy","at":1700000000000,"toolName":"Edit","brief":"Edit: a.ts"}]}
        """#)
        #expect(s.approvalMode == "ask")
        #expect(s.pending.count == 3)
        #expect(s.pending[0].decisionId == "20261104-ctap:approval-request")
        #expect(policyWhy(s.pending[0]) == "推到受保护分支 master")
        #expect(s.pending[0].rememberLimit == "any")
        #expect(s.pending[0].at == 1_793_793_011_931)   // ISO 串解成毫秒（收件箱按它排序）
        #expect(questionOf(s.pending[1]).options.map(\.label) == ["全部外呼", "已接通"])
        #expect(off(s.pending[1].rememberLimit) == off("none"))
        #expect(s.pending[2].decisionId == nil)
        #expect(s.pending[2].at == 1_700_000_000_000)
        #expect(policyWhy(s.pending[2]) == "")
    }

    @Test func SSE的decision只认这个会话() {
        let d = #"{"id":"t1:r","taskId":"t1","sessionId":"t1","requestId":"r","kind":"bash","subject":{"toolName":"Bash","brief":""},"state":"decided","requestedAt":"\#(AT)"}"#
        #expect(decisionConcerns(d, taskId: "t1"))
        #expect(!decisionConcerns(d, taskId: "t2"))
        #expect(!decisionConcerns("not json", taskId: "t1"))
        let body = Data(#"{"ok":false,"errorCode":"DECISION_ALREADY_SETTLED","msg":"x","decision":{"id":"a","outcome":{"by":"human","choice":"deny","at":"\#(AT)"}}}"#.utf8)
        #expect(decisionFromErrorBody(body)?.outcome?.choice == "deny")
        #expect(decisionFromErrorBody(nil) == nil)
    }

    // 请求形状（src/contract/decisions.ts；与 android OwnwardClientDecisionTest 同一组期望）
    @Test func 请求路径与body() throws {
        let r = OwnwardClient.decideRequest(decisionId: "20261104-ctap:approval-request", body: decideBody("allow", remember: "session"))
        #expect(r.path == "/api/decisions/20261104-ctap%3Aapproval-request")
        #expect(try wire(r.body) == #"{"choice":"allow","remember":"session","via":"mobile"}"#)
        let q = OwnwardClient.decideRequest(decisionId: "20261104-dmqa:apr-demo-q", body: decideBody("answer", answer: "全部外呼"))
        #expect(try wire(q.body) == #"{"answer":"全部外呼","choice":"answer","via":"mobile"}"#)
        #expect(try wire(OwnwardClient.approvalModeBody(id: "20261104-ctap", mode: "never")) == #"{"id":"20261104-ctap","mode":"never"}"#)
        #expect(try wire(OwnwardClient.workSeenBody(ids: ["t#1"])) == #"{"ids":["t#1"]}"#)
        #expect(pathSegment("20261104-6jsh#2") == "20261104-6jsh%232")
        #expect(pathSegment("a b:c#d") == "a%20b%3Ac%23d")
    }

    // bytes.lines 会吞空行：解析不能靠空行分帧
    @Test func SSE行解析不依赖空行() {
        var p = SSELineParser()
        #expect(p.feed("event: work") == nil)
        #expect(p.feed(#"data: {"items":[]}"#) == OwnwardClient.SSEEvent(event: "work", data: #"{"items":[]}"#))
        #expect(p.feed("event: decision") == nil)
        #expect(p.feed(#"data: {"id":"a"}"#)?.event == "decision")
        #expect(p.feed(#"data: {"x":1}"#)?.event == "message")   // 没有 event: 行的是默认 message
        #expect(p.feed("") == nil)
    }

    // MARK: 列表一句话与谁答的（web decision-model.test.ts「列表一句话与谁答的」同一组用例）

    private func dec(kind: String = "bash", toolName: String = "Bash", command: String? = "git push origin master", brief: String = "Bash: git push origin master",
                     question: String? = nil, verdict: String? = "ask", state: String = "pending", outcome: String? = nil) throws -> Decision {
        var subject: [String: Any] = ["toolName": toolName, "brief": brief]
        if let command { subject["command"] = command }
        if let question { subject["question"] = question }
        var o: [String: Any] = ["id": "t:r", "taskId": "t", "sessionId": "t", "requestId": "r", "kind": kind, "subject": subject, "state": state, "requestedAt": AT]
        if let verdict { o["policy"] = ["verdict": verdict, "why": "推到受保护分支 master"] }
        var s = String(data: try JSONSerialization.data(withJSONObject: o), encoding: .utf8)!
        if let outcome { s = String(s.dropLast()) + #","outcome":"# + outcome + "}" }
        return try json(s)
    }

    @Test func 等你那一句按kind写() throws {
        #expect(pendingSentence(try dec()) == "需要你批准 Bash: git push origin master")
        #expect(pendingSentence(try dec(command: "find data/releases -maxdepth 2 -type l -name node_modules -delete", brief: "")) == "需要你批准 Bash: find data/releases -maxdepth 2 -type…")
        #expect(pendingSentence(try dec(kind: "tool", toolName: "WebFetch", command: nil, brief: "WebFetch: https://x.invalid")) == "需要你批准 WebFetch: https://x.invalid")
        #expect(pendingSentence(try dec(kind: "question", toolName: "AskUserQuestion", command: nil, brief: "", question: "空号率的分母用哪个？")) == "等你回答：空号率的分母用哪个？")
        #expect(pendingSentence(try dec(kind: "signoff", toolName: "拍板", command: nil, brief: "可交付放行：修复公开仓持续集成故障", question: "分支已就绪", verdict: nil)) == "等你拍板：可交付放行：修复公开仓持续集成故障")
        #expect(pendingSentence(nil) == "")
    }

    @Test func 谁答的() throws {
        #expect(outcomeText(try dec(state: "decided", outcome: #"{"by":"policy","choice":"allow","at":"\#(AT)"}"#)) == OutcomeText(by: "策略", what: "允许"))
        #expect(outcomeText(try dec(state: "decided", outcome: #"{"by":"human","choice":"deny","answer":"别推","at":"\#(AT)","via":"lark"}"#)) == OutcomeText(by: "你（飞书）", what: "拒绝：别推"))
        #expect(outcomeText(try dec(state: "expired", outcome: #"{"by":"timeout","choice":"deny","at":"\#(AT)"}"#)).by == "超时")
        #expect(outcomeText(try dec(state: "decided", outcome: #"{"by":"human","choice":"allow","remember":"session","at":"\#(AT)","via":"web"}"#)) == OutcomeText(by: "你", what: "允许（记住：本任务）"))
        #expect(outcomeText(try dec(state: "decided", outcome: #"{"by":"human","choice":"allow","at":"\#(AT)","via":"mobile"}"#)).by == "你（手机）")
        #expect(outcomeText(try dec(state: "expired")) == OutcomeText(by: "", what: "已过期"))
        #expect(Set(byLabel.keys) == ["policy", "rule", "human", "timeout", "all-access"])
    }

    // MARK: 胶囊条一键批准（web decision-model.test.ts 的 dec() 夹具加一列 quick；android DecisionModelTest.kt 同表）
    // 只给 policy.verdict == ask、不是提问、且非高危（risky != true 且 rememberLimit 已知且 != session）的；rememberLimit 还没拿到（nil）当高危处理
    // risky 列：Decision 自带的派生字段（2026-11 起）；nil = 老 daemon 没下发，退回只看 rememberLimit

    static let capsuleTable: [(kind: String, verdict: String?, rememberLimit: String?, risky: Bool?, quick: Bool)] = [
        ("bash", "ask", "any", nil, true),          // 老 daemon（无 risky）：策略问你、记得住 → 一键批
        ("bash", "ask", "any", false, true),        // 服务端说不高危
        ("bash", "ask", "any", true, false),        // git push origin HEAD:master：rememberLimit=any 但命中风险键表 → 必须进卡
        ("bash", "ask", "session", false, false),   // rememberLimit=session 仍按高危（risky 与之矛盾也不信 false）
        ("bash", "ask", "none", nil, false),        // 策略人工门：必须进卡逐次确认
        ("bash", "ask", "none", false, false),      // 凭据请求没有高危键，仍不能一键批
        ("bash", "ask", "unknown", false, false),   // 不认识的限制不放宽
        ("tool", "ask", "any", nil, true),          // WebFetch 之类
        ("bash", "ask", "session", nil, false),     // 高危（rm -rf / force-push …）：必须看「为什么问你」
        ("bash", "ask", nil, nil, false),           // 还没补到 rememberLimit：拿不准就当高危
        ("bash", nil, "any", false, false),         // 策略没开（policy=null）
        ("bash", "allow", "none", nil, false),      // 策略判放行却还挂着（宽限期内）：不替人批
        ("bash", "deny", "any", false, false),
        ("question", "ask", "none", nil, false),    // 提问要选项，没法一键
        ("question", "ask", "any", false, false),
        ("question", nil, "none", nil, false),
        ("signoff", "ask", "any", false, false),    // 拍板永远不能一键批准，必须打开选选项
        ("signoff", nil, "none", false, false),
    ]

    @Test func 胶囊条一键批准的判定表() {
        for r in Self.capsuleTable {
            #expect(capsuleQuickApprovable(kind: r.kind, verdict: r.verdict, rememberLimit: r.rememberLimit, risky: r.risky) == r.quick, "\(r)")
        }
    }

    /// rememberLimit 用哪个（android DecisionModelTest「Decision 自带的值优先」同表）：Decision 自带的优先，缺失才用会话 pending[] 补的，两边都没有 = nil（当高危）
    static let limitTable: [(decision: String?, session: String?, want: String?)] = [
        ("any", nil, "any"),
        ("session", "any", "session"),    // Decision 自带的值优先：会话那份是旧的也不信
        ("none", "session", "none"),
        (nil, "session", "session"),      // 老 daemon：字段缺失才走 /api/dev/messages?tail=0 兜底
        (nil, nil, nil),                  // 兜不到：按高危（capsuleQuickApprovable 不给一键批）
    ]
    @Test func Decision自带的值优先() throws {
        for r in Self.limitTable {
            #expect(effectiveRememberLimit(decision: r.decision, session: r.session) == r.want, "\(r)")
        }
        // SSE `decision` 帧与 GET /api/decisions 同形，带 rememberLimit 时当场能判一键批
        let d = try JSONDecoder().decode(Decision.self, from: Data(#"{"id":"t:r","taskId":"t","sessionId":"t","requestId":"r","kind":"bash","subject":{"toolName":"Bash","command":"git push","brief":"Bash: git push"},"policy":{"verdict":"ask","why":"推到受保护分支"},"state":"pending","requestedAt":"\#(AT)","rememberLimit":"any"}"#.utf8))
        #expect(d.rememberLimit == "any")
        let lim = effectiveRememberLimit(decision: d.rememberLimit, session: nil)
        #expect(capsuleQuickApprovable(kind: pendingKind(pendingPerm(d, rememberLimit: lim)), verdict: d.policy?.verdict, rememberLimit: lim, risky: d.risky))
        #expect(d.risky == nil)                    // 缺 risky 字段能解（老 daemon）
        #expect(try dec().rememberLimit == nil)   // 老 daemon 的 Decision 没这个字段
        // 新 daemon 带 risky：git push 推受保护分支 rememberLimit=any 但 risky=true → 不给一键
        let r = try JSONDecoder().decode(Decision.self, from: Data(#"{"id":"t:r","taskId":"t","sessionId":"t","requestId":"r","kind":"bash","subject":{"toolName":"Bash","command":"git push origin HEAD:master","brief":"Bash: git push origin HEAD:master"},"policy":{"verdict":"ask","why":"推到受保护分支"},"state":"pending","requestedAt":"\#(AT)","rememberLimit":"any","risky":true}"#.utf8))
        #expect(r.risky == true)
        #expect(!capsuleQuickApprovable(kind: pendingKind(pendingPerm(r, rememberLimit: r.rememberLimit)), verdict: r.policy?.verdict, rememberLimit: r.rememberLimit, risky: r.risky))
    }

    @Test func Decision转卡片形状() throws {
        let d = try dec()
        let p = pendingPerm(d, rememberLimit: "any")
        #expect(p.decisionId == "t:r")
        #expect(p.requestId == "r")
        #expect(p.input?["command"]?.stringValue == "git push origin master")
        #expect(pendingKind(p) == "bash")
        #expect(p.policy?.verdict == "ask")
        #expect(p.at == 1_793_786_400_000)
        let q = pendingPerm(try dec(kind: "question", toolName: "AskUserQuestion", command: nil, brief: "", question: "走哪边？", verdict: nil), rememberLimit: nil)
        #expect(questionOf(q).question == "走哪边？")
        #expect(q.input == nil)
        let sd: Decision = try json(#"{"id":"t1:action:deliver:t1","taskId":"t1","sessionId":"t1","requestId":"action:deliver:t1","kind":"signoff","origin":"action","actionId":"deliver:t1","gate":"evolve","subject":{"toolName":"拍板","brief":"可交付放行","question":"分支就绪","options":[{"label":"预发布并上线"},{"label":"暂不发布"}]},"policy":null,"state":"pending","requestedAt":"\#(AT)","rememberLimit":"none","risky":false}"#)
        let sp = pendingPerm(sd, rememberLimit: sd.rememberLimit)
        #expect(pendingKind(sp) == "signoff")
        #expect(sp.gate == "evolve")
        #expect(signoffOf(sp).options.map(\.label) == ["预发布并上线", "暂不发布"])
    }

    @Test func 会话底部队列合并拍板并按时间去重排序() throws {
        let runnerPerm = PendingPerm(requestId: "r1", toolName: "Bash", at: 1_793_786_405_000, brief: "Bash: ls", decisionId: "t1:r1", kind: "bash")
        let s1: Decision = try json(#"{"id":"t1:action:deliver:t1","taskId":"t1","sessionId":"t1","requestId":"action:deliver:t1","kind":"signoff","subject":{"toolName":"拍板","brief":"可交付放行","question":"已就绪","options":[{"label":"预发布并上线"}]},"state":"pending","requestedAt":"2026-11-04T10:00:00.000Z","rememberLimit":"none"}"#)
        let otherTask: Decision = try json(#"{"id":"t2:action:deliver:t2","taskId":"t2","sessionId":"t2","requestId":"action:deliver:t2","kind":"signoff","subject":{"toolName":"拍板","brief":"别的任务"},"state":"pending","requestedAt":"2026-11-04T09:59:00.000Z"}"#)
        let settled: Decision = try json(#"{"id":"t1:action:old","taskId":"t1","sessionId":"t1","requestId":"action:old","kind":"signoff","subject":{"toolName":"拍板","brief":"已处理"},"state":"decided","requestedAt":"2026-11-04T09:58:00.000Z"}"#)
        // 重复传入同条 signoff（例如 ApprovalCenter + store.pendingSignoffs 合并）会去重，且按 at 升序排在 runnerPerm 前面
        let merged = mergeTaskPending(sessionPending: [runnerPerm], decisions: [s1, s1, otherTask, settled], taskId: "t1")
        #expect(merged.map(\.requestId) == ["action:deliver:t1", "r1"])
        #expect(pendingKind(merged[0]) == "signoff")
        #expect(merged[0].rememberLimit == "none")
    }

    // MARK: M4 胶囊条 / 审批卡的读屏文案（iOS 独有的一列：安卓同名函数在 ui/DecisionModel.kt 时对表）

    @Test func 胶囊条文案与读屏value() {
        #expect(capsuleHeadline(count: 1, isQuestion: true) == "agent 在等你回答")
        #expect(capsuleHeadline(count: 1, isQuestion: false) == "1 个等你审批")
        #expect(capsuleHeadline(count: 1, kind: "signoff") == "1 个等你拍板")
        #expect(capsuleHeadline(count: 3, isQuestion: true) == "3 个等你处理")
        #expect(capsuleAccessibilityValue(count: 3, first: "需要你批准 Bash: ls") == "3 个等你，最早的：需要你批准 Bash: ls")
        #expect(capsuleAccessibilityValue(count: 1, first: "") == "1 个等你")
    }

    @Test(.lang(.en)) func 胶囊条文案英文() {
        #expect(capsuleHeadline(count: 1, kind: "signoff") == "1 sign-off waiting for you")
        #expect(capsuleHeadline(count: 2, isQuestion: false) == "2 waiting for you")
        #expect(capsuleAccessibilityValue(count: 2, first: "Approve Bash: ls") == "2 waiting, earliest: Approve Bash: ls")
    }

    @Test func 允许拒绝的读屏提示() {
        let any = rememberOptions("any"), none = rememberOptions("none")
        #expect(allowAccessibilityHint(remember: "", options: any) == "只允许这一次")
        #expect(allowAccessibilityHint(remember: "session", options: any) == "允许，并记住：本任务")
        #expect(allowAccessibilityHint(remember: "global", options: any) == "允许，并记住：总是允许")
        #expect(allowAccessibilityHint(remember: "session", options: none) == "只允许这一次")   // 禁用的档不算数
        #expect(denyAccessibilityHint(reason: "  ") == "拒绝这一次操作")
        #expect(denyAccessibilityHint(reason: "别推 master") == "拒绝，并把理由告诉 agent")
        #expect(signoffSubmitAccessibilityHint(selected: "") == "请先选一个选项再提交")
        #expect(signoffSubmitAccessibilityHint(selected: "预发布并上线") == "按所选「预发布并上线」提交拍板决定")
        #expect(signoffShelveAccessibilityHint(reason: "") == "暂不拍板，收起这张卡")
        #expect(signoffShelveAccessibilityHint(reason: "等 CI") == "搁置这张卡，并把理由告诉 agent")
    }

    @Test(.lang(.en)) func 允许拒绝的读屏提示英文() {
        #expect(allowAccessibilityHint(remember: "window", options: rememberOptions("any")) == "Allows it and remembers: for 2 hours")
        #expect(denyAccessibilityHint(reason: "") == "Denies this action")
        #expect(signoffSubmitAccessibilityHint(selected: "Ship") == "Submits your sign-off choice: Ship")
        #expect(signoffShelveAccessibilityHint(reason: "") == "Shelves this sign-off card for now")
    }
}
