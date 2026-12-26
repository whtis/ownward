package ai.ownward.app.data

import ai.ownward.app.ui.CardEvent
import ai.ownward.app.ui.ApprovalCenter
import ai.ownward.app.ui.pendingKey
import ai.ownward.app.ui.CardPhase
import ai.ownward.app.ui.decideBody
import ai.ownward.app.ui.decisionFromErrorBody
import ai.ownward.app.ui.nextPhase
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test

// V3 审批 / 档位 / 工作的请求形状（src/contract/decisions.ts、work.ts；body 以 src/workbench.ts 为准）
class OwnwardClientDecisionTest {
    private lateinit var server: MockWebServer
    private lateinit var client: OwnwardClient

    @Before fun setUp() {
        server = MockWebServer()
        server.start()
        client = OwnwardClient(server.url("/").toString(), "tok")
    }

    @After fun tearDown() = server.shutdown()

    @Test fun staleAnswerAndAllowAreRejectedWhenSameIdChanges() = runBlocking {
        val center = ApprovalCenter(client)
        val question = Decision("t:r", taskId = "t", requestId = "r", kind = "question", state = "pending",
            subject = DecisionSubject(question = "选哪个分支？"))
        val tool = Decision("t:p", taskId = "t", requestId = "p", kind = "bash", state = "pending",
            subject = DecisionSubject(command = "git status"), rememberLimit = "any", policy = DecisionPolicy("ask"))
        center.ingest(listOf(question, tool))
        assertTrue(center.canQuickApprove(tool))
        val changed = question.copy(subject = DecisionSubject(question = "哪个环境？"))
        val changedTool = tool.copy(subject = DecisionSubject(command = "git branch"))
        center.ingest(listOf(changed, changedTool))
        server.enqueue(MockResponse().setBody("""{"ok":true}"""))
        center.submit(question, "answer", "main", "")
        assertTrue(center.phases[question.id] is CardPhase.Error)
        assertTrue(center.quickApprove(tool) != null)
        assertTrue(!center.canQuickApprove(tool))
        assertEquals(0, server.requestCount)
        center.submit(changed, "answer", "stage", "")
        assertEquals(1, server.requestCount)
        assertTrue(server.takeRequest().body.readUtf8().contains("stage"))
        center.ingest(emptyList())
        center.submit(changed, "answer", "stage", "")
        assertEquals(1, server.requestCount)
    }

    @Test fun oldReplyCannotRemoveOrSettleReplacementQuestion() = runBlocking {
        val center = ApprovalCenter(client)
        val old = Decision("t:r", kind = "bash", state = "pending", rememberLimit = "any",
            subject = DecisionSubject(command = "git status"), policy = DecisionPolicy("ask"))
        val replacement = old.copy(subject = DecisionSubject(command = "git branch"))
        center.ingest(listOf(old))
        server.enqueue(MockResponse().setBody("""{"ok":true}"""))
        val reply = async(start = CoroutineStart.UNDISPATCHED) { center.submit(old, "deny", "", "") }
        assertTrue(!center.canQuickApprove(old))
        center.ingest(listOf(replacement))
        reply.await()
        assertEquals(null, center.phases[replacement.id])
        assertTrue(center.canQuickApprove(replacement))
        server.enqueue(MockResponse().setBody("""{"ok":true}"""))
        val quick = async(start = CoroutineStart.UNDISPATCHED) { center.quickApprove(replacement) }
        center.ingest(listOf(old))
        quick.await()
        assertEquals(listOf(old), center.pending)
        assertEquals(2, server.requestCount)
    }

    @Test fun decisionStreamResolvesOwnerBeforeNavigation() = runBlocking {
        val center = ApprovalCenter(client)
        val raw = """{"id":"shared:r","sessionId":"shared","state":"pending"}"""
        server.enqueue(MockResponse().setBody("""[{"id":"shared:r","sessionId":"shared","state":"pending","workItemId":"as:first"}]"""))
        assertEquals("as:first", center.onDecisionEvent(raw)?.pendingKey)
        assertEquals("/api/decisions?state=pending&limit=1000", server.takeRequest().path)
        assertEquals(null, center.onDecisionEvent(raw))
        center.onDecisionEvent(raw.replace("pending", "decided"))
        assertTrue(center.pending.isEmpty())
        server.enqueue(MockResponse().setResponseCode(503).setBody("{}"))
        assertEquals("unmapped:shared", center.onDecisionEvent(raw.replace("shared:r", "shared:s"))?.pendingKey)
        assertTrue(center.loadFailed)
        server.enqueue(MockResponse().setBody("[$raw]"))
        center.tick()
        assertTrue(!center.loadFailed)
        assertEquals("shared", center.pending.single().pendingKey)
    }

    @Test fun decidePostsToDecisionIdWithMobileVia() = runBlocking {
        server.enqueue(MockResponse().setBody("""{"ok":true,"msg":"已提交","decision":{"id":"20261104-ctap:approval-request","state":"decided","outcome":{"by":"human","choice":"allow","at":"2026-11-04T12:00:00.000Z","via":"mobile"}}}"""))
        val r = client.decide("20261104-ctap:approval-request", decideBody("allow", remember = "session"))
        val req = server.takeRequest()
        assertEquals("POST", req.method)
        assertEquals("/api/decisions/20261104-ctap%3Aapproval-request", req.path)
        assertEquals("Bearer tok", req.getHeader("Authorization"))
        assertEquals(null, req.getHeader("Origin"))
        assertEquals("""{"choice":"allow","remember":"session","via":"mobile"}""", req.body.readUtf8())
        assertEquals("mobile", r.decision?.outcome?.via)
    }

    @Test fun questionAnswerAndSkipBodies() = runBlocking {
        server.enqueue(MockResponse().setBody("""{"ok":true,"msg":"已提交"}"""))
        server.enqueue(MockResponse().setBody("""{"ok":true,"msg":"已提交"}"""))
        client.decide("20261104-dmqa:apr-demo-q", decideBody("answer", answer = "全部外呼"))
        client.decide("20261104-dmqa:apr-demo-q", decideBody("deny"))
        assertEquals("""{"choice":"answer","answer":"全部外呼","via":"mobile"}""", server.takeRequest().body.readUtf8())
        assertEquals("""{"choice":"deny","via":"mobile"}""", server.takeRequest().body.readUtf8())
    }

    @Test fun alreadySettled409BecomesElsewhereNotError() = runBlocking {
        server.enqueue(MockResponse().setResponseCode(409).setBody("""{"ok":false,"errorCode":"DECISION_ALREADY_SETTLED","msg":"这条审批已经答过了","decision":{"id":"a","state":"decided","outcome":{"by":"human","choice":"deny","at":"2026-11-04T12:00:00.000Z","via":"lark"}}}"""))
        val phase = try {
            client.decide("a", decideBody("allow"))
            fail("409 应该抛 ApiException"); CardPhase.Idle
        } catch (e: ApiException) {
            assertEquals(409, e.code)
            nextPhase(CardPhase.Submitting("allow"), CardEvent.Fail(e.code, e.errorCode, e.message ?: "", decisionFromErrorBody(e.body), "now"))
        }
        assertEquals(CardPhase.Settled("deny", "elsewhere", "2026-11-04T12:00:00.000Z", via = "lark"), phase)
    }

    @Test fun approvalModeBodyMatchesWorkbench() = runBlocking {
        server.enqueue(MockResponse().setBody("""{"ok":true,"msg":"已切到「每条都问我」","mode":"never","approved":0}"""))
        val r = client.setApprovalMode("20261104-ctap", "never")
        val req = server.takeRequest()
        assertEquals("/api/dev/approval-mode", req.path)
        assertEquals("""{"id":"20261104-ctap","mode":"never"}""", req.body.readUtf8())
        assertEquals("never", r.mode)
    }

    @Test fun workItemsAndSeenAndDetail() = runBlocking {
        server.enqueue(MockResponse().setBody("""{"items":[],"columns":{"needs-you":0,"running":0,"done":0},"generatedAt":"x"}"""))
        server.enqueue(MockResponse().setBody("""{"ok":true,"marked":["t#1"],"missing":[]}"""))
        server.enqueue(MockResponse().setResponseCode(409).setBody("""{"ok":false,"errorCode":"WORK_ITEM_GONE","msg":"这些卡已经不在看板上","marked":[],"missing":["x"]}"""))
        server.enqueue(MockResponse().setBody("""{"ok":true,"item":null,"thread":{"index":2,"fromOrd":21,"ask":"q","startedAt":"x","messages":[]}}"""))
        client.workItems()
        assertEquals("/api/work/items", server.takeRequest().path)
        client.workItemsSeen(listOf("t#1"))
        val seen = server.takeRequest()
        assertEquals("/api/work/items/seen", seen.path)
        assertEquals("""{"ids":["t#1"]}""", seen.body.readUtf8())
        try { client.workItemsSeen(listOf("x")); fail() } catch (e: ApiException) { assertEquals("WORK_ITEM_GONE", e.errorCode) }
        server.takeRequest()
        assertEquals(21, client.workItemDetail("20261104-6jsh#2").thread?.fromOrd)
        assertEquals("/api/work/items/20261104-6jsh%232", server.takeRequest().path)
    }

    @Test fun workItemsUnreadAndSeenAll() = runBlocking {
        server.enqueue(MockResponse().setBody("""{"ok":true,"marked":["t1","t2#1"],"missing":[]}"""))
        server.enqueue(MockResponse().setBody("""{"ok":true,"marked":["t1"],"preservedActionCount":2}"""))
        server.enqueue(MockResponse().setBody("""{"ok":true,"marked":["a1"],"preservedActionCount":0}"""))
        assertTrue(client.workItemsUnread(listOf("t1", "t2#1")).ok)
        server.takeRequest().let {
            assertEquals("POST", it.method)
            assertEquals("/api/work/items/unread", it.path)
            assertEquals("""{"ids":["t1","t2#1"]}""", it.body.readUtf8())
        }
        val res1 = client.workItemsSeenAll()
        assertEquals(listOf("t1"), res1.marked)
        assertEquals(2, res1.preservedActionCount)
        server.takeRequest().let {
            assertEquals("POST", it.method)
            assertEquals("/api/work/items/seen-all", it.path)
            assertEquals("{}", it.body.readUtf8())
        }
        val res2 = client.workItemsSeenAll(listOf("a1"), includeAutomated = true)
        assertEquals(listOf("a1"), res2.marked)
        server.takeRequest().let {
            assertEquals("/api/work/items/seen-all", it.path)
            assertEquals("""{"ids":["a1"],"includeAutomated":true}""", it.body.readUtf8())
        }
    }

    @Test fun pathSegEncodesSpacesAsPercent20() {
        assertTrue(pathSeg("a b:c#d").let { it == "a%20b%3Ac%23d" })
    }

    // ---- V3 M2：胶囊条 / (i) 审批一节 / 主助手 / 结论页。路径与 body 用隔离 daemon（bun scripts/dev-web.ts）curl 核对过 ----
    @Test fun decisionsListPathsForBarAndInfo() = runBlocking {
        server.enqueue(MockResponse().setBody("""[{"id":"20261104-ctap:approval-request","taskId":"20261104-ctap","sessionId":"20261104-ctap","requestId":"approval-request","runId":"run-20261104-ctap","kind":"bash","subject":{"toolName":"Bash","command":"git push origin master","brief":"Bash: git push origin master"},"policy":{"verdict":"ask","why":"推到受保护分支 master"},"state":"pending","requestedAt":"2026-11-04T12:39:22.759Z"}]"""))
        server.enqueue(MockResponse().setBody("[" + (1..12).joinToString(",") { """{"id":"t:r$it","state":"decided"}""" } + "]"))
        val pending = client.decisions("pending")
        assertEquals("/api/decisions?state=pending", server.takeRequest().path)
        assertEquals("ask", pending[0].policy?.verdict)
        // 最近 10 条已决定：服务端目前不认 limit（最多 500），客户端再截一次
        assertEquals(10, client.decisions("decided", taskId = "20261104-ctap", limit = 10).size)
        assertEquals("/api/decisions?state=decided&taskId=20261104-ctap&limit=10", server.takeRequest().path)
    }

    @Test fun approvalRulesAndRevoke() = runBlocking {
        server.enqueue(MockResponse().setBody("""[{"id":"mw23toz7-y7wfkb","scope":"session","sessionId":"20261104-ctap","kind":"bash","pattern":"docker push","createdAt":"2026-11-04T12:40:01.459Z","hits":0},{"id":"mw23toxs-2l4t5v","scope":"global","kind":"bash","pattern":"git status","createdAt":"2026-11-04T12:40:01.408Z","hits":3}]"""))
        server.enqueue(MockResponse().setBody("""{"ok":true,"msg":"已撤销"}"""))
        val rules = client.approvalRules()
        assertEquals("/api/approvals", server.takeRequest().path)
        assertEquals(listOf("docker push"), rules.filter { it.scope == "session" && it.sessionId == "20261104-ctap" }.map { it.pattern })
        client.approvalRevoke("mw23toz7-y7wfkb")
        val rv = server.takeRequest()
        assertEquals("/api/approvals/revoke", rv.path)
        assertEquals("""{"id":"mw23toz7-y7wfkb"}""", rv.body.readUtf8())
    }

    @Test fun assistantRequests() = runBlocking {
        server.enqueue(MockResponse().setBody("""{"messages":[{"id":"mw23togk-satac","role":"user","text":"契约快照预置的一问","ts":"2026-11-04T12:40:00.788Z","cid":"contract-fixture"},{"id":"mw23tox7-fwtld","role":"assistant","ts":"2026-11-04T12:40:01.387Z","replyTo":"mw23togk-satac","text":"分派引擎这次没给出结果，你直接选交给谁：","ask":{"options":[],"instruction":"契约快照预置的一问"}}],"busy":[],"orphans":[],"resolvedAsks":[]}"""))
        server.enqueue(MockResponse().setBody("""{"ok":true,"id":"mw23u1p7-ofmod","msg":"已收到"}"""))
        server.enqueue(MockResponse().setResponseCode(409).setBody("""{"ok":false,"msg":"没派出去：Runner 不可用"}"""))
        server.enqueue(MockResponse().setBody("""{"ok":true,"msg":"交给 ownward Owner"}"""))
        assertEquals("契约快照预置的一问", client.assistant().messages[1].ask?.instruction)
        assertEquals("/api/assistant", server.takeRequest().path)
        assertEquals("mw23u1p7-ofmod", client.assistantSend("测一下", "m-1").id)
        server.takeRequest().let { assertEquals("POST", it.method); assertEquals("/api/assistant/send", it.path); assertEquals("""{"text":"测一下","clientMutationId":"m-1","newThread":true}""", it.body.readUtf8()) }
        try { client.assistantDispatchRole("voice-bot", "测一下派给角色"); fail() } catch (e: ApiException) { assertEquals(409, e.code); assertEquals("没派出去：Runner 不可用", e.message) }
        server.takeRequest().let { assertEquals("/api/assistant/dispatch-role", it.path); assertEquals("""{"roleId":"voice-bot","text":"测一下派给角色"}""", it.body.readUtf8()) }
        assertEquals("交给 ownward Owner", client.assistantChoose("mw23tox7-fwtld", "ownward").msg)
        server.takeRequest().let { assertEquals("/api/assistant/choose", it.path); assertEquals("""{"askId":"mw23tox7-fwtld","roleId":"ownward"}""", it.body.readUtf8()) }
    }

    @Test fun assistantDispatchRoleWithEngine() = runBlocking {
        server.enqueue(MockResponse().setBody("""{"ok":true,"taskId":"20261211-eng1","msg":"已派给 voice-bot"}"""))
        server.enqueue(MockResponse().setBody("""{"ok":true,"taskId":"20261211-eng2","msg":"已派给 voice-bot"}"""))
        assertEquals("20261211-eng1", client.assistantDispatchRole("voice-bot", "指定模型", engine = ActiveEngineSpec("codex", "m1", "high")).taskId)
        server.takeRequest().let { assertEquals("/api/assistant/dispatch-role", it.path); assertEquals("""{"roleId":"voice-bot","text":"指定模型","engine":{"provider":"codex","model":"m1","effort":"high"}}""", it.body.readUtf8()) }
        assertEquals("20261211-eng2", client.assistantDispatchRole("voice-bot", "空引擎回默认", engine = ActiveEngineSpec("", "", "")).taskId)
        server.takeRequest().let { assertEquals("/api/assistant/dispatch-role", it.path); assertEquals("""{"roleId":"voice-bot","text":"空引擎回默认"}""", it.body.readUtf8()) }
    }

    @Test fun assistantUploadAndSendWithAttachments() = runBlocking {
        server.enqueue(MockResponse().setBody("""{"ok":true,"name":"spec.pdf","bytes":12}"""))
        server.enqueue(MockResponse().setBody("""{"ok":true,"id":"mw23u1p7-att","msg":"已收到"}"""))
        server.enqueue(MockResponse().setBody("""{"ok":true,"msg":"已移除"}"""))
        val scope = "draft-11111111-2222-3333-4444-555555555555"
        val staged = client.uploadFile(scope, "spec.pdf", "hello-report".toByteArray())
        assertEquals("spec.pdf", staged.name)
        assertEquals(12L, staged.bytes)
        server.takeRequest().let {
            assertEquals("POST", it.method)
            assertEquals("/api/uploads?scope=$scope&name=spec.pdf", it.path)
            assertEquals("application/octet-stream", it.getHeader("Content-Type")?.substringBefore(";"))
            assertEquals("hello-report", it.body.readUtf8())
        }
        val sent = client.assistantSend(
            text = "看附件和图",
            clientMutationId = "m-att",
            threadId = "root-1",
            images = listOf(OutImage("image/png", "AA==")),
            uploadScope = scope,
        )
        assertEquals("mw23u1p7-att", sent.id)
        server.takeRequest().let {
            assertEquals("POST", it.method)
            assertEquals("/api/assistant/send", it.path)
            assertEquals(
                """{"text":"看附件和图","clientMutationId":"m-att","threadId":"root-1","images":[{"media_type":"image/png","data":"AA=="}],"uploadScope":"$scope"}""",
                it.body.readUtf8(),
            )
        }
        assertEquals(true, client.removeUpload(scope, "spec.pdf").ok)
        server.takeRequest().let {
            assertEquals("POST", it.method)
            assertEquals("/api/uploads/remove", it.path)
            assertEquals("""{"scope":"$scope","name":"spec.pdf"}""", it.body.readUtf8())
        }
        assertEquals("/api/assistant/image?msg=m-1&i=2", client.assistantImagePath("m-1", 2))
    }

    @Test fun workItemDetailFullShape() = runBlocking {
        server.enqueue(MockResponse().setBody("""{"ok":true,"item":{"id":"20261104-6jsh","title":"Adapt inspector","task":"核查网关告警","roleName":"voice-bot Owner","roleId":"","project":"voice-bot","projectDir":"/x","branch":"b","kind":"","status":"exited","exitCode":0,"startedAt":"2026-11-04T11:50:01.410Z","endedAt":"2026-11-04T12:20:01.410Z","pending":0,"turn":"idle","final":"覆盖了"},"card":null,"ask":"核查网关告警","report":"","thread":null,"notices":[]}"""))
        val d = client.workItemDetail("20261104-6jsh")
        assertEquals("/api/work/items/20261104-6jsh", server.takeRequest().path)
        assertEquals("覆盖了", d.item?.final)
        assertEquals(0, d.item?.exitCode)
    }
}
