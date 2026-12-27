// M2 新请求的路径与 body：逐字断言（同一组请求用 bun scripts/dev-web.ts 起的隔离 daemon 拿 curl 核对过，见每条注释里的回包）。
import Foundation
import Testing
@testable import Ownward

private func wire(_ b: [String: JSONValue]) throws -> String {
    let e = JSONEncoder(); e.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
    return String(data: try e.encode(b), encoding: .utf8)!
}

@Suite(.lang(.zh))
struct ClientWireTests {
    @Test func 胶囊条与信息面板读Decision() {
        // GET /api/decisions?state=pending → [Decision]（新→旧，最多 500）
        #expect(OwnwardClient.decisionsPath(state: "pending") == "/api/decisions?state=pending")
        // GET …?state=decided&taskId=…&limit=10 → 至多 10 条（srv2 起服务端认 limit，1–1000、缺省 200；客户端再截一次只是防御老 daemon）
        #expect(OwnwardClient.decisionsPath(state: "decided", taskId: "20261104-ctap", limit: 10) == "/api/decisions?state=decided&taskId=20261104-ctap&limit=10")
        #expect(OwnwardClient.decisionsPath(state: "decided", taskId: "a&b", limit: nil) == "/api/decisions?state=decided&taskId=a%26b")
    }

    @Test func 一键批准走decide() throws {
        // POST /api/decisions/20261104-ctap%3Aapproval-request {"choice":"allow","remember":null,"via":"mobile"}
        //（过了人工校验与 body 校验；测试 daemon 没有 Runner，回 400 SESSION_ACTIVE_RUN_REQUIRED）
        let r = OwnwardClient.decideRequest(decisionId: "20261104-ctap:approval-request", body: decideBody("allow"))
        #expect(r.path == "/api/decisions/20261104-ctap%3Aapproval-request")
        #expect(try wire(r.body) == #"{"choice":"allow","remember":null,"via":"mobile"}"#)
    }

    @Test func 一件事详情路径() {
        // GET /api/work/items/20261104-6jsh%231 → {ok,item,card,ask,report,thread:{index,fromOrd,toOrd,ask,startedAt,messages},notices}
        #expect(OwnwardClient.workItemDetailPath("20261104-6jsh#1") == "/api/work/items/20261104-6jsh%231")
        #expect(OwnwardClient.workItemDetailPath("as:mw23gnnd-z3ogz") == "/api/work/items/as%3Amw23gnnd-z3ogz")
    }

    @Test func 主助手三个写接口的body() throws {
        // POST /api/assistant/send → {"ok":true,"id":"mw23z397-vwknk","msg":"已收到"}；同 cid 重发回同一个 id；空文本 400 {"ok":false,"msg":"内容为空"}
        #expect(try wire(OwnwardClient.assistantSendBody(text: "手机端联调：看看日报编号", clientMutationId: "m-ios-1")) == #"{"clientMutationId":"m-ios-1","text":"手机端联调：看看日报编号"}"#)
        #expect(try wire(OwnwardClient.assistantSendBody(text: "x", clientMutationId: nil)) == #"{"text":"x"}"#)
        #expect(try wire(OwnwardClient.assistantSendBody(text: "x", clientMutationId: "m-1", newThread: true)) == #"{"clientMutationId":"m-1","newThread":true,"text":"x"}"#)
        #expect(try wire(OwnwardClient.assistantSendBody(text: "x", clientMutationId: nil, threadId: "root", newThread: true)) == #"{"text":"x","threadId":"root"}"#)
        let engine = ActiveEngineSpec(provider: "codex", model: "m1", effort: "high")
        #expect(try wire(OwnwardClient.assistantSendBody(text: "x", clientMutationId: nil, threadId: "card", engine: engine)) == #"{"engine":{"effort":"high","model":"m1","provider":"codex"},"text":"x","threadId":"card"}"#)
        #expect(try wire(OwnwardClient.assistantSendBody(text: "截短版", clientMutationId: "m-ios-2", resendOf: "u1")) == #"{"clientMutationId":"m-ios-2","resendOf":"u1","text":"截短版"}"#)
        // ask_user 卡「提交」：带 answers {askId, picks}；同一张卡再交回 {"ok":true,"id":"<原来那句>","msg":"这张卡已经答过了"}
        #expect(try wire(OwnwardClient.assistantSendBody(text: "我的选择：\n1. 范围？ → 只改网页", clientMutationId: "m-ios-3",
                                                         answers: (askId: "ask-1", picks: [AskPick(id: "q1", labels: ["只改网页"]), AskPick(id: "q2", labels: ["预发布", "先不上"])])))
                == #"{"answers":{"askId":"ask-1","picks":[{"id":"q1","labels":["只改网页"]},{"id":"q2","labels":["预发布","先不上"]}]},"clientMutationId":"m-ios-3","text":"我的选择：\n1. 范围？ → 只改网页"}"#)
        // POST /api/assistant/dispatch-role → 成功 {ok,msg,taskId}；失败 409 {"ok":false,"msg":"这个角色现在不可用（可能已归档）"}
        #expect(try wire(OwnwardClient.dispatchRoleBody(roleId: "voice-bot", text: "手机端联调")) == #"{"roleId":"voice-bot","text":"手机端联调"}"#)
        #expect(try wire(OwnwardClient.dispatchRoleBody(roleId: "voice-bot", text: "指定模型", engine: engine)) == #"{"engine":{"effort":"high","model":"m1","provider":"codex"},"roleId":"voice-bot","text":"指定模型"}"#)
        #expect(try wire(OwnwardClient.dispatchRoleBody(roleId: "voice-bot", text: "默认回落", engine: ActiveEngineSpec(provider: "", model: "", effort: ""))) == #"{"roleId":"voice-bot","text":"默认回落"}"#)
        #expect(try wire(OwnwardClient.dispatchRoleBody(roleId: "voice-bot", text: "看附件", images: [OutImage(media_type: "image/png", data: "AA==")], uploadScope: "draft-11111111-2222-3333-4444-555555555555"))
                == #"{"images":[{"data":"AA==","media_type":"image/png"}],"roleId":"voice-bot","text":"看附件","uploadScope":"draft-11111111-2222-3333-4444-555555555555"}"#)
        #expect(try wire(OwnwardClient.dispatchBody(dir: "/w/a", task: "按文件修", provider: "claude", worktree: true, model: nil, effort: nil, permission: "safe", images: [], role: nil, extraDirs: [], uploadScope: "draft-22222222-2222-3333-4444-555555555555"))
                == #"{"bg":true,"dir":"/w/a","permission":"safe","provider":"claude","task":"按文件修","uploadScope":"draft-22222222-2222-3333-4444-555555555555","worktree":true}"#)
        // POST /api/assistant/choose → {"ok":true,"msg":"交给 ownward Owner"}；再点 409 {"ok":false,"msg":"这张卡已经处理过了"}
        #expect(try wire(OwnwardClient.assistantChooseBody(askId: "mw23gnwb-ij1cm", roleId: "ownward")) == #"{"askId":"mw23gnwb-ij1cm","roleId":"ownward"}"#)
    }

    @Test func 引用作为独立上下文而不改变发送目标和原文() throws {
        let quote = MessageQuote(messageId: "previous", role: "user", text: "/new")
        let body = OwnwardClient.assistantSendBody(text: "解释一下", clientMutationId: "m", threadId: "root", quote: quote)
        #expect(try wire(body) == #"{"clientMutationId":"m","quote":{"messageId":"previous","role":"user","text":"/new"},"text":"解释一下","threadId":"root"}"#)
        let dev = OwnwardClient.devSendBody(id: "task", text: "解释一下", clientMutationId: "m", quote: quote)
        #expect(try wire(dev) == #"{"clientMutationId":"m","id":"task","quote":{"messageId":"previous","role":"user","text":"/new"},"text":"解释一下"}"#)
        #expect(try wire(OwnwardClient.devSendBody(id: "task", text: "/new")) == #"{"id":"task","text":"/new"}"#)
    }

    @Test func 主助手带图片与附件的协议() throws {
        let scope = "draft-11111111-2222-3333-4444-555555555555"
        let body = OwnwardClient.assistantSendBody(
            text: "看附图和报告",
            clientMutationId: "m-ios-att",
            threadId: "card-1",
            images: [OutImage(media_type: "image/png", data: "AA==")],
            uploadScope: scope
        )
        #expect(try wire(body) == #"{"clientMutationId":"m-ios-att","images":[{"data":"AA==","media_type":"image/png"}],"text":"看附图和报告","threadId":"card-1","uploadScope":"draft-11111111-2222-3333-4444-555555555555"}"#)
        #expect(OwnwardClient.uploadPath(scope: scope, name: "报告 1.pdf") == "/api/uploads?scope=draft-11111111-2222-3333-4444-555555555555&name=%E6%8A%A5%E5%91%8A%201.pdf")
        #expect(try wire(OwnwardClient.uploadRemoveBody(scope: scope, name: "spec.pdf")) == #"{"name":"spec.pdf","scope":"draft-11111111-2222-3333-4444-555555555555"}"#)
        #expect(OwnwardClient.assistantImagePath(msgId: "u-1", index: 0) == "/api/assistant/image?msg=u-1&i=0")
        let decoded = try JSONDecoder().decode(AssistantMsg.self, from: Data(#"{"id":"u-1","role":"user","text":"看图","ts":"2026-12-04T12:00:00Z","images":[{"file":"u-1-0.png","mediaType":"image/png"}],"uploadScope":"sent-11111111-2222-3333-4444-555555555555","uploads":[{"name":"spec.pdf","bytes":2048}]}"#.utf8))
        #expect(decoded.images.count == 1 && decoded.images[0].file == "u-1-0.png")
        #expect(decoded.uploadScope == "sent-11111111-2222-3333-4444-555555555555")
        #expect(decoded.uploads == [AssistantUpload(name: "spec.pdf", bytes: 2048)])
    }

    @Test func 来源页的接口() {
        // GET /api/feed?limit=50 → FeedEntry[]（文件顺序，旧的在前；客户端倒过来）
        #expect(OwnwardClient.feedPath(limit: 50) == "/api/feed?limit=50")
        // GET /api/lark/messages?chat_id=oc_1（不带 peek：打开即读过）；源没开时 {ok:false,msg}
        #expect(OwnwardClient.larkMessagesPath("oc_1") == "/api/lark/messages?chat_id=oc_1")
        #expect(OwnwardClient.larkMessagesPath("oc&1") == "/api/lark/messages?chat_id=oc%261")
    }

    @Test func 回包能解() throws {
        let send = try JSONDecoder().decode(AssistantSendResult.self, from: Data(#"{"ok":true,"id":"mw23z397-vwknk","msg":"已收到"}"#.utf8))
        #expect(send.ok && send.id == "mw23z397-vwknk")
        let dr = try JSONDecoder().decode(DispatchRoleResult.self, from: Data(#"{"ok":true,"msg":"已派给 ERP","taskId":"20261104-x"}"#.utf8))
        #expect(dr.taskId == "20261104-x")
        let rules = try JSONDecoder().decode([ApprovalRuleView].self, from: Data(#"[{"id":"mw23go0d-2f9551","scope":"session","sessionId":"20261104-ctap","kind":"bash","pattern":"docker push","createdAt":"2026-11-04T12:29:53.677Z","hits":0},{"id":"g","scope":"global","kind":"bash","pattern":"git status","createdAt":"x","hits":3}]"#.utf8))
        #expect(rules.map(\.sessionId) == ["20261104-ctap", nil])
        #expect(rules[1].hits == 3)
        #expect(try wire(OwnwardClient.vaultSaveBody(path: "/v/goals.md", text: "正文", baseMtime: 1796375571557)) == #"{"baseMtime":1796375571557,"content":"正文","path":"/v/goals.md"}"#)
        #expect(try wire(OwnwardClient.workUnreadBody(ids: ["t1", "t2#1"])) == #"{"ids":["t1","t2#1"]}"#)
        #expect(try wire(OwnwardClient.workSeenAllBody()) == #"{}"#)
        #expect(try wire(OwnwardClient.workSeenAllBody(ids: ["t1"], includeAutomated: true)) == #"{"ids":["t1"],"includeAutomated":true}"#)
        let seenAll = try JSONDecoder().decode(WorkSeenAllResult.self, from: Data(#"{"ok":true,"marked":["t1","t2"],"preservedActionCount":3}"#.utf8))
        #expect(seenAll.ok && seenAll.marked == ["t1", "t2"] && seenAll.preservedActionCount == 3)
    }
}
