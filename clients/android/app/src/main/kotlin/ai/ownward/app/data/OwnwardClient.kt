package ai.ownward.app.data

import ai.ownward.app.ui.tr
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.encodeToJsonElement
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.Call
import okhttp3.Callback
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.sse.EventSource
import okhttp3.sse.EventSourceListener
import okhttp3.sse.EventSources
import java.io.IOException
import java.net.ProtocolException
import java.net.SocketException
import java.net.SocketTimeoutException
import java.util.concurrent.TimeUnit

/** /api/dev/messages 条件轮询结果：304 免传输与 JSON 解码 */
sealed class DevMessagesResult {
    data object NotModified : DevMessagesResult()
    data class Updated(val state: AgentState, val etag: String?) : DevMessagesResult()
}

/** body：失败体原文（409 DECISION_ALREADY_SETTLED 带当时那条 decision，调用方按需再解） */
class ApiException(val code: Int, message: String, val errorCode: String? = null, val body: String = "") : IOException(message)

/** 路径段编码：Decision id 是 `${taskId}:${requestId}`，work item id 带 `#`；URLEncoder 把空格编成 +，路径里得是 %20 */
internal fun pathSeg(s: String): String = java.net.URLEncoder.encode(s, "UTF-8").replace("+", "%20")

/** GET /api/decisions 的路径：state / taskId / limit（limit 服务端目前不认，客户端再截一次） */
internal fun decisionsPath(state: String, taskId: String? = null, limit: Int? = null): String =
    "/api/decisions?state=" + pathSeg(state) +
        (taskId?.takeIf { it.isNotEmpty() }?.let { "&taskId=" + pathSeg(it) } ?: "") +
        (limit?.let { "&limit=$it" } ?: "")

internal fun fsDirsPath(path: String?): String =
    "/api/fs/dirs" + (path?.takeIf { it.isNotBlank() }?.let {
        "?path=" + java.net.URLEncoder.encode(it, "UTF-8")
    } ?: "")

/**
 * ownward daemon 客户端。认证约定（src/server.ts）：
 * - Authorization: Bearer <token>，绝不发 Origin（发了就要过 CSRF 校验）
 * - 429 = 密码错误次数过多被封 10 分钟，不能拿旧 token 重试
 * - 错误体统一 {ok:false, msg}，msg 是中文、可直接展示
 */
class OwnwardClient(
    private val baseUrl: String,
    private val token: String,
    private val publicReleaseUrl: String = PUBLIC_RELEASE_URL,
    apkReadTimeoutMs: Long = 30_000L,
    private val pairedProfile: Boolean = false,
) {

    private val http = OkHttpClient.Builder()
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(20, TimeUnit.SECONDS)
        .build()

    // 配对和能力协商只能由当前主机直接响应，不能把跳转目标当作已配对的主机。
    private val directHttp = http.newBuilder().followRedirects(false).followSslRedirects(false).build()

    // 公开 Pages 元数据探活走短超时：国内网络若直连 GitHub Pages 黑洞，不拖慢服务端兜底结果
    private val releaseProbeHttp = http.newBuilder()
        .connectTimeout(5, TimeUnit.SECONDS)
        .readTimeout(8, TimeUnit.SECONDS)
        .build()

    // 聊天 NDJSON 流和 SSE：读超时要拉长（LLM 首 token 可能等很久）
    private val streamHttp = http.newBuilder()
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .build()

    // APK 下载不能沿用 SSE 的无限读超时。慢速网络可以持续下载，断流则及时退出。
    private val apkHttp = http.newBuilder()
        .readTimeout(apkReadTimeoutMs, TimeUnit.MILLISECONDS)
        .callTimeout(10, TimeUnit.MINUTES)
        .build()
    @Volatile private var closed = false
    private val callsLock = Any()
    private val ownedCalls = mutableSetOf<Call>()

    // 附件上传：单文件最大 25MB，写/读超时放宽到 90s
    private val uploadHttp = http.newBuilder()
        .writeTimeout(90, TimeUnit.SECONDS)
        .readTimeout(90, TimeUnit.SECONDS)
        .build()

    internal val library = LibraryApi(uploadHttp, ::req, ::failMsg)
    val codexFast = CodexFastStore(::providerCatalogRaw, ::fastSettings, ::applyFastSettings)
    internal suspend fun fastSettings(): JsonObject = get("/api/settings/effective")
    internal suspend fun applyFastSettings(body: JsonObject): JsonObject = post("/api/config", body)

    /** 切换设备或断开连接时主动取消全部在途请求并清空连接池 */
    fun close() {
        synchronized(callsLock) {
            closed = true
            ownedCalls.forEach { it.cancel() }
        }
        codexFast.close()
        for (c in listOf(http, releaseProbeHttp, streamHttp, uploadHttp, apkHttp)) {
            c.dispatcher.cancelAll()
            c.connectionPool.evictAll()
        }
    }

    private fun req(path: String): Request.Builder =
        Request.Builder()
            .url(baseUrl.trimEnd('/') + path)
            .apply { if (token.isNotBlank()) header("Authorization", "Bearer $token") }  // 空 token 不发头：本地直连免鉴权，远程发空 Bearer 只会吃 401+失败限速计数
            .header("Accept", "application/json")

    private fun jsonBody(obj: JsonObject) =
        obj.toString().toRequestBody("application/json".toMediaType())

    private fun failMsg(code: Int, body: String): String {
        val msg = runCatching { AppJson.decodeFromString<OkMsg>(body).msg }.getOrNull()
        val configMessage = runCatching { (AppJson.parseToJsonElement(body).jsonObject["error"] as? JsonObject)?.get("message")?.jsonPrimitive?.content }.getOrNull()
        return if (!msg.isNullOrBlank()) msg else if (!configMessage.isNullOrBlank()) configMessage else when (code) {
            401 -> tr("token 无效，请检查设置", "Invalid token; check Settings")
            429 -> tr("尝试次数过多，10 分钟后再试", "Too many attempts. Try again in 10 minutes.")
            else -> tr("请求失败 HTTP $code", "Request failed: HTTP $code")
        }
    }

    private suspend fun exec(rb: Request.Builder): String = withContext(Dispatchers.IO) {
        val call = synchronized(callsLock) {
            check(!closed) { tr("连接已关闭", "Connection closed") }
            http.newCall(rb.build()).also { ownedCalls.add(it) }
        }
        try { call.execute().use(::responseBody) }
        finally { synchronized(callsLock) { ownedCalls.remove(call) } }
    }

    private fun responseBody(resp: Response): String {
        val body = resp.body?.string() ?: ""
        if (!resp.isSuccessful) {
            val errorCode = runCatching {
                AppJson.parseToJsonElement(body).jsonObject["errorCode"]?.jsonPrimitive?.content
            }.getOrNull()
            throw ApiException(resp.code, failMsg(resp.code, body), errorCode, body)
        }
        return body
    }

    // 解码也挪出主线程：长会话的 /api/dev/messages 有好几 MB，在调用方（Poller 的主线程协程）上解会掉帧
    private suspend inline fun <reified T> get(path: String): T {
        val body = exec(req(path))
        return withContext(Dispatchers.Default) { AppJson.decodeFromString<T>(body) }
    }

    private suspend inline fun <reified T> post(path: String, obj: JsonObject): T {
        val body = exec(req(path).post(jsonBody(obj)))
        return withContext(Dispatchers.Default) { AppJson.decodeFromString<T>(body) }
    }

    private suspend inline fun <reified T> patch(path: String, obj: JsonObject): T {
        val body = exec(req(path).patch(jsonBody(obj)))
        return withContext(Dispatchers.Default) { AppJson.decodeFromString<T>(body) }
    }

    private suspend inline fun <reified T> delete(path: String): T {
        val body = exec(req(path).delete())
        return withContext(Dispatchers.Default) { AppJson.decodeFromString<T>(body) }
    }

    // ---- 连接检查 ----
    private suspend inline fun <reified T> directGet(path: String): T = withContext(Dispatchers.IO) {
        check(!closed)
        val body = directHttp.newCall(req(path).build()).execute().use { response ->
            if (response.isSuccessful && response.code != 200) throw IOException("HTTP ${response.code}")
            responseBody(response)
        }
        val result = AppJson.decodeFromString<T>(body)
        check(!closed)
        result
    }

    suspend fun state(): StateSnapshot = directGet<StateSnapshot>("/api/state").also {
        if (it.now.isBlank() || it.pid <= 0) throw IOException(tr("主机未返回有效状态", "Invalid server status"))
    }

    // ---- 今日 ----
    suspend fun actions(): List<Action> = get("/api/actions")
    suspend fun actionState(id: String, state: String, snoozeMin: Int? = null): OkMsg =
        post("/api/actions/state", buildJsonObject {
            put("id", id); put("state", state)
            if (snoozeMin != null) put("snoozeMin", snoozeMin)
        })

    /** 行动卡 完成 / 暂缓 / 忽略：web today/store setActionState 同一个请求体（actionStateBody：暂缓一律 120 分钟） */
    suspend fun setActionState(id: String, state: String): OkMsg =
        post<OkMsg>("/api/actions/state", ai.ownward.app.ui.actionStateBody(id, state)).requireOk()
    suspend fun goals(): GoalsSummary = get("/api/goals")
    suspend fun stewards(): StewardsResponse = get("/api/roles/stewards")
    /** 飞书回复：POST /api/lark/send {chat_id, text}（失败抛 ApiException，msg 是服务端原话） */
    suspend fun larkSend(chatId: String, text: String): OkMsg =
        post<OkMsg>("/api/lark/send", larkSendBody(chatId, text)).requireOk()

    // ---- 来源（只读）：源没开 / 出错时服务端回 {ok:false,msg}，折成异常照实说 ----
    suspend fun larkChats(): List<LarkChat> = list("/api/lark/chats")
    suspend fun larkMessages(chatId: String): List<LarkMessage> = list("/api/lark/messages?chat_id=" + chatId.urlEnc())

    private suspend inline fun <reified T> list(path: String): List<T> {
        val body = exec(req(path))
        return withContext(Dispatchers.Default) {
            val el = AppJson.parseToJsonElement(body)
            if (el is kotlinx.serialization.json.JsonArray) AppJson.decodeFromJsonElement<List<T>>(el)
            else throw ApiException(200, runCatching { AppJson.decodeFromJsonElement<OkMsg>(el).msg }.getOrNull()?.ifBlank { null } ?: tr("接口返回的不是列表", "The API didn't return a list"))
        }
    }

    suspend fun attention(): List<AttentionItem> = get("/api/attention")
    suspend fun calendarToday(): List<Meeting> = get("/api/calendar/today")

    // ---- 任务 / agent 会话 ----
    suspend fun tasks(): List<WorkTask> = get("/api/tasks")
    suspend fun recentSessions(archived: Boolean = false): List<RecentSession> =
        get(if (archived) "/api/dev/recent?archived=1" else "/api/dev/recent")
    suspend fun archivedSessions(): ArchivedSessionsIndex = get("/api/sessions/archived")
    suspend fun archiveSessions(ids: List<String>, restore: Boolean = false): SessionArchiveResult =
        post("/api/sessions/archive", buildJsonObject {
            put("ids", buildJsonArray { ids.forEach { add(kotlinx.serialization.json.JsonPrimitive(it)) } })
            if (restore) put("restore", true)
        })

    suspend fun archiveSelected(ids: List<String>, undo: SessionArchiveResult? = null): SessionArchiveResult =
        try {
            post("/api/sessions/archive-batch", selectedArchiveBody(ids, undo))
        } catch (e: ApiException) {
            // 旧服务静默忽略 skipActive 和撤销范围，不得回退到单项归档接口。
            if (e.code == 404) throw IOException(tr("请升级工作台后再批量归档或撤销", "Update the server to archive or undo in bulk"), e)
            throw e
        }

    suspend fun searchSessions(
        query: String,
        limit: Int = 30,
        history: Boolean = false,
        scope: String? = null,
    ): SearchResponse = suspendCancellableCoroutine { continuation ->
        val path = buildString {
            append("/api/search?q=").append(query.urlEnc()).append("&limit=").append(limit)
            if (history) append("&history=1")
            if (history && query.isNotBlank() && !scope.isNullOrBlank()) append("&scope=").append(scope.urlEnc())
        }
        // 搜索随输入和范围切换频繁取消。不让过期请求继续占着连接，或将结果覆盖到新列表。
        val request = http.newCall(req(path).build())
        continuation.invokeOnCancellation { request.cancel() }
        request.enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) {
                continuation.resumeWith(Result.failure(e))
            }

            override fun onResponse(call: Call, response: Response) {
                val result = runCatching { AppJson.decodeFromString<SearchResponse>(response.use(::responseBody)) }
                continuation.resumeWith(result)
            }
        })
    }

    /** 各家订阅额度（服务端 60s 缓存；拿不到的那家为 null） */
    suspend fun usage(): ProvidersUsage = get("/api/usage")
    suspend fun agyUsage(): ProvidersUsage = get("/api/usage?provider=agy")

    /** tail = 只要最后几条（服务端回 omitted = 前面省掉的条数）；0 = 只要元数据（审批卡之类）；null = 全量 */
    suspend fun devMessages(id: String, tail: Int? = null): AgentState =
        get("/api/dev/messages?id=" + id.urlEnc() + (if (tail != null) "&tail=$tail" else ""))

    /** 条件轮询：带 If-None-Match，命中 304 跳过解码；旧 daemon 不带 ETag 时正常回 Updated(state, null) */
    suspend fun devMessagesIfChanged(id: String, tail: Int? = null, etag: String? = null): DevMessagesResult {
        val path = "/api/dev/messages?id=" + id.urlEnc() + (if (tail != null) "&tail=$tail" else "")
        val rb = req(path).apply { if (!etag.isNullOrBlank()) header("If-None-Match", etag) }
        val pair = withContext(Dispatchers.IO) {
            http.newCall(rb.build()).execute().use { resp ->
                if (resp.code == 304) return@withContext null
                val body = resp.body?.string() ?: ""
                if (!resp.isSuccessful) {
                    val errorCode = runCatching {
                        AppJson.parseToJsonElement(body).jsonObject["errorCode"]?.jsonPrimitive?.content
                    }.getOrNull()
                    throw ApiException(resp.code, failMsg(resp.code, body), errorCode, body)
                }
                body to resp.header("ETag")
            }
        } ?: return DevMessagesResult.NotModified
        val state = withContext(Dispatchers.Default) { AppJson.decodeFromString<AgentState>(pair.first) }
        return DevMessagesResult.Updated(state, pair.second)
    }

    suspend fun devSend(
        id: String,
        text: String,
        images: List<OutImage> = emptyList(),
        uploadScope: String? = null,
        clientMutationId: String? = null,
        quote: MessageQuote? = null,
    ): OkMsg =
        post("/api/dev/send", buildJsonObject {
            put("id", id); put("text", text)
            if (quote != null) {
                require(id.isNotBlank() && ai.ownward.app.ui.validQuoteReply(text))
                put("quote", AppJson.encodeToJsonElement(quote))
            }
            if (images.isNotEmpty()) put("images", buildJsonArray {
                images.forEach { img ->
                    add(buildJsonObject { put("media_type", img.media_type); put("data", img.data) })
                }
            })
            if (!uploadScope.isNullOrBlank()) put("uploadScope", uploadScope)
            if (!clientMutationId.isNullOrBlank()) put("clientMutationId", clientMutationId)
        })

    // ---- 仓库改动（改动抽屉页） ----
    suspend fun repoStatus(id: String): RepoStatus = get("/api/dev/repo?id=" + id.urlEnc())
    suspend fun repoDiff(id: String): RepoDiffResponse = get("/api/dev/repo/diff?id=" + id.urlEnc())
    suspend fun repoTurns(id: String): RepoTurnsResponse = get("/api/dev/repo/turns?id=" + id.urlEnc())
    suspend fun repoTurnDiff(id: String, turn: String): RepoDiffResponse =
        get("/api/dev/repo/diff?id=" + id.urlEnc() + "&turn=" + turn.urlEnc())

    suspend fun devInterrupt(id: String): OkMsg =
        post("/api/dev/interrupt", buildJsonObject { put("id", id) })

    suspend fun devFork(id: String, inheritCodexServiceTier: String? = null): String {
        val body = buildJsonObject {
            put("id", id)
            if (inheritCodexServiceTier == "priority" || inheritCodexServiceTier == "default") {
                put("inheritCodexServiceTier", inheritCodexServiceTier)
            }
        }
        val reply = post<DispatchResult>("/api/dev/fork", body)
        if (!reply.ok) throw ApiException(200, reply.msg.ifBlank { tr("分叉失败", "Fork failed") })
        return reply.taskId()?.takeIf { it != id }
            ?: throw ApiException(200, tr("未收到新会话编号，请先检查会话列表", "Missing new session ID. Check the chat list first."))
    }

    suspend fun devHandoff(
        id: String,
        providerId: String,
        confirmUnknownOutcome: Boolean = false,
        model: String? = null,
        effort: String? = null,
        reason: String = "manual",
    ): OkMsg =
        post("/api/dev/handoff", buildJsonObject {
            put("id", id); put("providerId", providerId)
            if (!model.isNullOrEmpty()) put("model", model)
            if (!effort.isNullOrEmpty()) put("effort", effort)
            put("reason", reason)
            put("confirmUnknownOutcome", confirmUnknownOutcome)
        })

    /**
     * 接管租约：take = 取得输入权（ownward），release = 交还只旁观（observing）。
     * Run 执行中 take 会被拒（SESSION_CONTROL_BUSY），msg 可直接展示。
     */
    suspend fun devControl(id: String, action: String): ControlResult =
        post("/api/dev/control", buildJsonObject { put("id", id); put("action", action) })

    // ---- 外部会话：旁观 + 接管（对齐 web/tasks.js 的 CC 旁观区） ----
    suspend fun ccSessions(): List<ObservedSession> = get("/api/cc/sessions")

    /** 增量读：after 传上次 offset；首帧传 0。长会话首帧会截断前文（truncated） */
    suspend fun ccSession(id: String, after: Long): CcPage =
        get("/api/cc/session?id=" + id.urlEnc() + "&after=" + after)

    /** terminal 任务 → 底层 Claude 会话 id（还没落盘时 ok=false，稍后重试） */
    suspend fun taskCcSession(taskId: String): TaskCcSession =
        get("/api/tasks/" + taskId.urlEnc() + "/cc-session")

    /**
     * 接管外部会话两步走：先签一次性凭证（会话空闲、cwd 还在才签得出），再拿凭证接管成 ownward 任务。
     * 成功体同 /api/work：{ok, msg, task}，task.id 即新会话，可直接进详情续聊。
     */
    suspend fun ccAdoptCapability(id: String): AdoptCapability =
        post("/api/cc/adopt-capability", buildJsonObject { put("id", id) })

    suspend fun ccAdopt(id: String, adoptToken: String): DispatchResult =
        post("/api/cc/adopt", buildJsonObject { put("id", id); put("adoptToken", adoptToken) })

    /**
     * 撤回一条还没发出的排队消息。只能按 queueId 撤、不能按下标——手里的队列是轮询快照，
     * 下标随时会因为本轮结束、队列合并发出而错位。
     * 撤不到服务端回 409（"这条已经发出…"）并抛 ApiException 带中文原因——不许当成撤成功。
     */
    suspend fun devQueueRemove(id: String, queueId: String): OkMsg =
        post("/api/dev/queue", buildJsonObject { put("id", id); put("action", "remove"); put("queueId", queueId) })

    /**
     * 审批唯一的人工入口（src/contract/decisions.ts）：POST /api/decisions/:id。
     * body 由 decideBody 拼（与 web decision-model.ts 同一张表），这里只补 via=mobile（outcome 上显示「手机」）。
     * 失败照常抛 ApiException：409 DECISION_ALREADY_SETTLED 不是错误，由 nextPhase 判成「已在别处处理」
     */
    suspend fun decide(decisionId: String, body: JsonObject): DecideResult =
        post("/api/decisions/" + pathSeg(decisionId), JsonObject(body + ("via" to kotlinx.serialization.json.JsonPrimitive("mobile"))))

    suspend fun decisions(state: String = "pending", taskId: String? = null, limit: Int? = null): List<Decision> =
        get<List<Decision>>(decisionsPath(state, taskId, limit)).let { if (limit != null) it.take(limit) else it }

    /** 自动批准规则（「记住」过的）：GET /api/approvals，调用方按 sessionId 过滤本任务的 */
    suspend fun approvalRules(): List<ApprovalRuleView> = get("/api/approvals")

    /** 撤销一条记住的规则（不存在 404） */
    suspend fun approvalRevoke(id: String): OkMsg = post("/api/approvals/revoke", buildJsonObject { put("id", id) })

    // ---- 主助手（src/assistant.ts；body 与 web Draft / AssistantView 同形） ----
    suspend fun assistant(threadId: String? = null): AssistantState =
        get(if (threadId.isNullOrEmpty()) "/api/assistant" else "/api/assistant?threadId=" + pathSeg(threadId))

    suspend fun assistantSend(
        text: String,
        clientMutationId: String? = null,
        resendOf: String? = null,
        threadId: String? = null,
        engine: ActiveEngineSpec? = null,
        images: List<OutImage> = emptyList(),
        uploadScope: String? = null,
        quote: MessageQuote? = null,
    ): AssistantResult =
        post("/api/assistant/send", ai.ownward.app.ui.assistantSendBody(text, clientMutationId, resendOf, threadId, engine, images, uploadScope, quote))

    /** 主助手消息附图 URL 路径 */
    fun assistantImagePath(msgId: String, index: Int): String =
        "/api/assistant/image?msg=${pathSeg(msgId)}&i=$index"

    /** 会话/主助手附件上传：裸字节 POST /api/uploads?scope=&name=（与 web uploads.ts 同契约） */
    suspend fun uploadFile(scope: String, name: String, bytes: ByteArray): UploadStageResult {
        val path = "/api/uploads?scope=${pathSeg(scope)}&name=${pathSeg(name)}"
        val rb = req(path).post(bytes.toRequestBody("application/octet-stream".toMediaType()))
        val body = withContext(Dispatchers.IO) {
            uploadHttp.newCall(rb.build()).execute().use { resp ->
                val text = resp.body?.string() ?: ""
                if (!resp.isSuccessful) {
                    val errorCode = runCatching {
                        AppJson.parseToJsonElement(text).jsonObject["errorCode"]?.jsonPrimitive?.content
                    }.getOrNull()
                    throw ApiException(resp.code, failMsg(resp.code, text), errorCode, text)
                }
                text
            }
        }
        val res = withContext(Dispatchers.Default) { AppJson.decodeFromString<UploadStageResult>(body) }
        if (!res.ok) throw ApiException(200, res.msg.ifBlank { tr("上传失败", "Upload failed") })
        return res
    }

    /** 移除已暂存的附件：POST /api/uploads/remove {scope, name} */
    suspend fun removeUpload(scope: String, name: String): OkMsg =
        post("/api/uploads/remove", buildJsonObject {
            put("scope", nameOrEmpty(scope))
            put("name", nameOrEmpty(name))
        })

    private fun nameOrEmpty(v: String) = kotlinx.serialization.json.JsonPrimitive(v)

    /** ask_user 卡上「提交」：text 是「我的选择：…」（服务端按 picks 重新生成正文），answers 带卡 id 与每题选了什么；
     *  同一张卡没回包重点复用同一个 clientMutationId。卡已经答过了服务端回 ok + msg「这张卡已经答过了」，也算成功 */
    suspend fun assistantAnswer(text: String, askId: String, picks: List<AskUserPick>, clientMutationId: String, threadId: String? = null): AssistantResult =
        post("/api/assistant/send", ai.ownward.app.ui.assistantAnswerBody(text, clientMutationId, askId, picks, threadId))

    /** 失败 409 带 msg（角色不可用 / 没派出去）：照常抛 ApiException，msg 可直接展示 */
    suspend fun assistantDispatchRole(
        roleId: String,
        text: String,
        engine: ActiveEngineSpec? = null,
        images: List<OutImage> = emptyList(),
        uploadScope: String? = null,
    ): AssistantResult =
        post("/api/assistant/dispatch-role", ai.ownward.app.ui.assistantDispatchRoleBody(roleId, text, engine, images, uploadScope))

    suspend fun assistantChoose(askId: String, roleId: String): AssistantResult =
        post("/api/assistant/choose", ai.ownward.app.ui.assistantChooseBody(askId, roleId))

    suspend fun assistantArchive(threadId: String, archived: Boolean = true, undo: SessionArchiveResult? = null): SessionArchiveResult =
        post("/api/assistant/archive", buildJsonObject {
            put("threadId", threadId)
            put("archived", archived)
            // 撤销仅恢复这次联动归档的任务和协作室，空数组也要传；显式恢复仍按服务端默认全量处理。
            if (!archived && undo != null) {
                put("taskIds", buildJsonArray { undo.syncedTaskIds.forEach { add(JsonPrimitive(it)) } })
                put("roomIds", buildJsonArray { undo.syncedRoomIds.forEach { add(JsonPrimitive(it)) } })
            }
        })

    suspend fun assistantControl(action: String, target: String, confirm: String? = null): OkMsg =
        post("/api/assistant/control", buildJsonObject {
            put("action", action)
            put("target", target)
            if (!confirm.isNullOrBlank()) put("confirm", confirm)
        })

    // ---- 资料库 · HTML 分享管理（/api/shares） ----
    suspend fun shares(includeExpired: Boolean = true): SharesListResponse =
        get(if (includeExpired) "/api/shares?includeExpired=1&includeArchived=1" else "/api/shares?includeArchived=1")

    suspend fun organizeShares(action: String, items: List<ShareAdminItem>): ShareOrganizeResult =
        post("/api/shares/organize", shareOrganizeBody(action, items))

    suspend fun updateShare(id: String, body: JsonObject): ShareUpdateResponse =
        patch("/api/shares/" + pathSeg(id), body)

    suspend fun rollbackShare(id: String, revision: Int): ShareRollbackResponse =
        post("/api/shares/" + pathSeg(id) + "/rollback", buildJsonObject { put("revision", revision) })

    suspend fun deleteShare(id: String): OkMsg =
        delete("/api/shares/" + pathSeg(id))

    suspend fun batchDeleteShares(ids: List<String>): ShareBatchDeleteResponse =
        post("/api/shares/batch-delete", buildJsonObject {
            put("ids", buildJsonArray { ids.forEach { add(kotlinx.serialization.json.JsonPrimitive(it)) } })
        })

    /** 会话审批档位：body 以 src/workbench.ts 为准 {id, mode}；mode = ask | never | all-access */
    suspend fun setApprovalMode(id: String, mode: String): ApprovalModeResult =
        post("/api/dev/approval-mode", buildJsonObject { put("id", id); put("mode", mode) })

    // ---- 工作（一件事的服务端投影，src/work-items.ts） ----
    suspend fun workItems(): WorkItemsPayload = get("/api/work/items")

    suspend fun workItemDetail(id: String): WorkItemDetailLite = get("/api/work/items/" + pathSeg(id))

    /** 标看过（多端共享）。一张都没对上服务端回 409 WORK_ITEM_GONE——卡已经不在看板上，调用方当「没得标」处理，不当成功也不当错 */
    suspend fun workItemsSeen(ids: List<String>): OkMsg =
        post("/api/work/items/seen", buildJsonObject {
            put("ids", buildJsonArray { ids.forEach { add(kotlinx.serialization.json.JsonPrimitive(it)) } })
        })

    /** 手动标为未读（多端共享）。一张都没对上服务端回 409 WORK_ITEM_GONE */
    suspend fun workItemsUnread(ids: List<String>): OkMsg =
        post("/api/work/items/unread", buildJsonObject {
            put("ids", buildJsonArray { ids.forEach { add(kotlinx.serialization.json.JsonPrimitive(it)) } })
        })

    /** 安全一键全部已读（仅清除普通未读，严格保留 needs-you / 失败 / PR 动作标） */
    suspend fun workItemsSeenAll(ids: List<String>? = null, includeAutomated: Boolean = false): WorkSeenAllResult =
        post("/api/work/items/seen-all", buildJsonObject {
            if (!ids.isNullOrEmpty()) {
                put("ids", buildJsonArray { ids.forEach { add(kotlinx.serialization.json.JsonPrimitive(it)) } })
            }
            if (includeAutomated) put("includeAutomated", true)
        })

    suspend fun pinnedSessions(): PinnedSessionsResponse = get("/api/sessions/pinned")

    suspend fun setSessionPinned(
        kind: String,
        ref: String,
        pin: Boolean,
        project: String? = null,
        title: String? = null,
        cwd: String? = null,
    ): OkMsg = post("/api/sessions/pin", buildJsonObject {
        put("kind", kind)
        put("ref", ref)
        put("pin", pin)
        if (!project.isNullOrEmpty()) put("project", project)
        if (!title.isNullOrEmpty()) put("title", title)
        if (!cwd.isNullOrEmpty()) put("cwd", cwd)
    })

    fun authHeader(): Pair<String, String>? = if (token.isBlank()) null else "Authorization" to "Bearer $token"

    /** 服务端消息里带的绝对路径（如 /api/agent-image/...）拼成完整 URL */
    fun absUrl(path: String): String = baseUrl.trimEnd('/') + path

    // ---- 通知流 ----
    suspend fun feed(limit: Int = 100): List<FeedEntry> = get("/api/feed?limit=$limit")

    /** SSE /api/events：state 每 15s 一发即保活；断线由调用方重连 */
    fun events(): Flow<Pair<String, String>> = callbackFlow {
        val request = req("/api/events").header("Accept", "text/event-stream").build()
        val factory = EventSources.createFactory(streamHttp)
        val source = factory.newEventSource(request, object : EventSourceListener() {
            override fun onEvent(eventSource: EventSource, id: String?, type: String?, data: String) {
                trySend((type ?: "message") to data)
            }

            override fun onFailure(eventSource: EventSource, t: Throwable?, response: Response?) {
                close(t ?: IOException("SSE closed: ${response?.code}"))
            }

            override fun onClosed(eventSource: EventSource) {
                close()
            }
        })
        awaitClose { source.cancel() }
    }.flowOn(Dispatchers.IO)

    // ---- 派新任务 ----
    /**
     * POST /api/work（契约 src/verticals.ts scopedTasks.startWork：键白名单严格，多一个未知键整包 400）。
     * 固定 bg=true：手机端没有 terminal 通道。provider 只认 claude/codex/codebuddy；
     * 成功体 {ok, msg, task}，task 形状随服务端演进，只取 id（taskId()）。
     */
    suspend fun dispatchWork(
        dir: String, task: String, provider: String, worktree: Boolean,
        model: String?, effort: String? = null, permission: String?, images: List<OutImage> = emptyList(),
        role: String? = null, extraDirs: List<String> = emptyList(), uploadScope: String? = null,
    ): DispatchResult = post("/api/work", buildJsonObject {
        put("dir", dir); put("task", task); put("bg", true)
        put("provider", provider); put("worktree", worktree)
        if (!model.isNullOrBlank()) put("model", model)
        if (!effort.isNullOrBlank()) put("effort", effort)
        if (!permission.isNullOrBlank()) put("permission", permission)
        if (images.isNotEmpty()) put("images", buildJsonArray {
            images.forEach { img ->
                add(buildJsonObject { put("media_type", img.media_type); put("data", img.data) })
            }
        })
        // role 只在点名（角色 id / none，或按描述匹配上的领域角色）时才发：缺省 = 服务端自动匹配；
        // 老 daemon 的白名单不认这个键（见 roleSubmit）
        if (!role.isNullOrBlank()) put("role", role)
        if (extraDirs.isNotEmpty()) put("extraDirs", buildJsonArray { extraDirs.forEach { add(kotlinx.serialization.json.JsonPrimitive(it)) } })
        if (!uploadScope.isNullOrBlank()) put("uploadScope", uploadScope)
    })

    // ---- 角色（src/role-auto.ts）：派任务由角色接，项目 Owner 自动生成，跨项目时问要不要建跨项目角色 ----
    suspend fun roles(): RolesResponse = get("/api/roles")

    /**
     * 「自动」会落到谁、是不是跨项目：只读预览，服务端不建任何东西。目录要在 allowedRoots 里，不然 403。
     * task 总是带上（空串也发）：主目录不是仓库时服务端按任务描述匹配领域角色；老 daemon 不认这个键会直接忽略
     */
    suspend fun resolveRoles(dir: String, extraDirs: List<String> = emptyList(), task: String = ""): RolePreview =
        post("/api/roles/resolve", buildJsonObject {
            put("dir", dir)
            put("extraDirs", buildJsonArray { extraDirs.forEach { add(kotlinx.serialization.json.JsonPrimitive(it)) } })
            put("task", task)
        })

    /** 人点了「建」才调：几个项目已有角色同时管就直接返回它（created=false） */
    suspend fun createCrossRole(dirs: List<String>): RoleMutation =
        post("/api/roles/cross", buildJsonObject {
            put("dirs", buildJsonArray { dirs.forEach { add(kotlinx.serialization.json.JsonPrimitive(it)) } })
        })

    suspend fun roleSuggestions(): RoleSuggestions = get("/api/roles/suggestions")

    suspend fun dismissRoleSuggestion(key: String): OkMsg =
        post("/api/roles/suggestions/dismiss", buildJsonObject { put("key", key) })

    suspend fun projects(): List<ProjectDir> = get("/api/projects")

    suspend fun fsDirs(path: String? = null): FsDirListing =
        get(fsDirsPath(path))

    // ---- 应用自更新 ----
    private fun AppRelease.isValidRelease(): Boolean = ok && versionCode > 0 && versionName.isNotBlank()

    /**
     * 并发查询公开 Pages 与 daemon /api/app/android，按更高 versionCode 择优：
     * - 避免任一源滞后/CDN 缓存旧版 200 时掩盖另一源的新版本；
     * - 同版本时优先用 Pages 直链，但标记 daemonFallbackAvailable=true，GitHub 资产下载受阻时自动回退 daemon。
     */
    suspend fun appRelease(): AppRelease = withContext(Dispatchers.IO) {
        val (publicResult, daemonResult) = coroutineScope {
            val pubDeferred = async {
                runCatching {
                    val req = Request.Builder()
                        .url(publicReleaseUrl)
                        .header("Accept", "application/json")
                        .header("Cache-Control", "no-cache")
                        .header("Pragma", "no-cache")
                        .build()
                    releaseProbeHttp.newCall(req).execute().use { response ->
                        if (!response.isSuccessful) error("public metadata HTTP ${response.code}")
                        AppJson.decodeFromString<AppRelease>(response.body?.string() ?: error("empty metadata"))
                    }
                }
            }
            val srvDeferred = async { runCatching { get<AppRelease>("/api/app/android") } }
            pubDeferred.await() to srvDeferred.await()
        }
        val pub = publicResult.getOrNull()?.takeIf { it.isValidRelease() }
        val srv = daemonResult.getOrNull()?.takeIf { it.isValidRelease() }
        when {
            pub != null && srv != null -> when {
                srv.versionCode > pub.versionCode -> srv.copy(daemonFallbackAvailable = true)
                pub.versionCode > srv.versionCode -> pub.copy(daemonFallbackAvailable = false)
                else -> pub.copy(
                    downloadUrl = pub.downloadUrl.ifBlank { srv.downloadUrl },
                    sha256 = pub.sha256.ifBlank { srv.sha256 },
                    notes = pub.notes.ifBlank { srv.notes },
                    sizeBytes = if (pub.sizeBytes > 0L) pub.sizeBytes else srv.sizeBytes,
                    minRequiredBuild = maxOf(pub.minRequiredBuild, srv.minRequiredBuild),
                    forceUpdate = pub.forceUpdate || srv.forceUpdate,
                    daemonFallbackAvailable = true,
                )
            }
            pub != null -> pub.copy(daemonFallbackAvailable = false)
            srv != null -> srv.copy(daemonFallbackAvailable = true)
            else -> throw (
                daemonResult.exceptionOrNull()
                    ?: publicResult.exceptionOrNull()
                    ?: ApiException(503, tr("检查更新失败", "Update check failed"))
                )
        }
    }

    private fun downloadAndVerifyApk(
        request: Request,
        dest: java.io.File,
        expectedSha256: String,
        onProgress: ((downloadedBytes: Long, totalBytes: Long) -> Unit)? = null,
    ) {
        val parent = dest.parentFile ?: java.io.File(".")
        parent.mkdirs()
        val part = java.io.File(parent, dest.name + ".part")
        try {
            apkHttp.newCall(request).execute().use { resp ->
                if (!resp.isSuccessful) {
                    throw ApiException(resp.code, tr("下载失败 HTTP ${resp.code}", "Download failed: HTTP ${resp.code}"))
                }
                val body = resp.body ?: throw IOException(tr("下载内容为空", "Empty download response"))
                val total = body.contentLength()
                var downloaded = 0L
                var lastReportMs = 0L
                val buf = ByteArray(32 * 1024)
                part.outputStream().use { out ->
                    body.byteStream().use { input ->
                        while (true) {
                            val n = input.read(buf)
                            if (n <= 0) break
                            out.write(buf, 0, n)
                            downloaded += n
                            val now = System.currentTimeMillis()
                            if (onProgress != null && (now - lastReportMs >= 120L || (total > 0L && downloaded >= total))) {
                                lastReportMs = now
                                onProgress(downloaded, total)
                            }
                        }
                    }
                }
                onProgress?.invoke(downloaded, total)
            }
            val expected = expectedSha256.trim()
            if (expected.isNotEmpty()) {
                val digest = java.security.MessageDigest.getInstance("SHA-256")
                part.inputStream().use { input ->
                    val buf = ByteArray(DEFAULT_BUFFER_SIZE)
                    while (true) {
                        val n = input.read(buf)
                        if (n <= 0) break
                        digest.update(buf, 0, n)
                    }
                }
                val actual = digest.digest().joinToString("") { "%02x".format(it) }
                if (!actual.equals(expected, ignoreCase = true)) {
                    throw IOException(tr("安装包校验失败（SHA-256 不匹配）", "APK checksum mismatch (SHA-256)"))
                }
            }
            part.copyTo(dest, overwrite = true)
        } finally {
            part.delete()
        }
    }

    suspend fun downloadApk(
        dest: java.io.File,
        downloadUrl: String? = null,
        fallbackToDaemon: Boolean = false,
        expectedSha256: String = "",
        onProgress: ((downloadedBytes: Long, totalBytes: Long) -> Unit)? = null,
    ) = withContext(Dispatchers.IO) {
        val primaryUrl = downloadUrl?.trim().orEmpty()
        fun primaryRequest() = if (primaryUrl.isNotEmpty()) {
            Request.Builder().url(primaryUrl).build()
        } else {
            req("/app/ownward.apk").build()
        }
        if (closed) throw IOException(tr("连接已关闭", "Connection closed"))
        try {
            downloadAndVerifyApk(primaryRequest(), dest, expectedSha256, onProgress)
        } catch (e: Exception) {
            ensureActive()
            if (closed || (e !is IOException && e !is IllegalArgumentException)) throw e
            // 第二次优先走同版本备用源。没有备用源时只对断流和读超时再试一次。
            val retry = when {
                primaryUrl.isNotEmpty() && fallbackToDaemon -> req("/app/ownward.apk").build()
                e is SocketTimeoutException || e is SocketException || e is ProtocolException -> primaryRequest()
                else -> throw e
            }
            onProgress?.invoke(0, -1)
            downloadAndVerifyApk(retry, dest, expectedSha256, onProgress)
        }
    }

    companion object { private const val PUBLIC_RELEASE_URL = "https://whtis.github.io/ownward/android.json" }

    private fun JsonObject.str(key: String): String =
        (this[key] as? kotlinx.serialization.json.JsonPrimitive)?.content ?: ""

    private fun String.urlEnc(): String = java.net.URLEncoder.encode(this, "UTF-8")

    private fun OkMsg.requireOk(): OkMsg {
        if (!ok) throw ApiException(200, msg.ifBlank { tr("操作失败", "Action failed") })
        return this
    }

    // ---- V4 角色主页 / 笔记库 / 引擎切换 / Shift 排班 ----

    suspend fun roleDetail(id: String): RoleDetailResponse =
        get("/api/roles/" + id.urlEnc())

    suspend fun roleSessions(role: String, limit: Int = 25): RoleSessionsResponse =
        get("/api/work/role-sessions?role=" + role.urlEnc() + "&includeArchived=1&limit=$limit")

    suspend fun vaultList(): List<VaultNoteFile> {
        val obj = get<JsonObject>("/api/vault/list")
        val rootStr = obj.str("root")
        val base = if (rootStr == "/") "" else rootStr
        val dirs = (obj["dirs"] as? kotlinx.serialization.json.JsonArray)
            ?.map { (it as? kotlinx.serialization.json.JsonPrimitive)?.content.orEmpty() }
            .orEmpty()
        val rows = (obj["files"] as? kotlinx.serialization.json.JsonArray).orEmpty()
        val out = ArrayList<VaultNoteFile>(rows.size)
        for (r in rows) {
            val arr = r as? kotlinx.serialization.json.JsonArray ?: continue
            if (arr.size < 3) continue
            val dIdx = (arr[0] as? kotlinx.serialization.json.JsonPrimitive)?.content?.toIntOrNull() ?: -1
            val name = (arr[1] as? kotlinx.serialization.json.JsonPrimitive)?.content.orEmpty()
            val sec = (arr[2] as? kotlinx.serialization.json.JsonPrimitive)?.content?.toDoubleOrNull()?.toLong() ?: 0L
            if (name.isEmpty()) continue
            val dir = if (dIdx in dirs.indices) dirs[dIdx] else ""
            val path = "$base/${if (dir.isEmpty()) "" else "$dir/"}$name.md"
            out += VaultNoteFile(path = path, name = name, dir = dir, mtime = sec * 1000L)
        }
        return out
    }

    suspend fun vaultPrefs(): VaultPrefsResponse = get("/api/vault/prefs")

    suspend fun vaultTogglePin(path: String, pin: Boolean): VaultPrefsResponse =
        post("/api/vault/prefs", buildJsonObject {
            put("op", if (pin) "pin" else "unpin")
            put("path", path)
        })

    suspend fun vaultSaveTabs(tabs: List<String>): VaultPrefsResponse =
        post("/api/vault/prefs", buildJsonObject {
            put("op", "tabs")
            put("tabs", buildJsonArray { tabs.forEach { add(JsonPrimitive(it)) } })
        })

    suspend fun vaultFile(path: String): VaultFileResponse =
        get("/api/vault/file?path=" + path.urlEnc())

    suspend fun vaultSearch(query: String): VaultSearchResponse =
        get("/api/vault/search?q=" + query.urlEnc())

    suspend fun vaultSave(path: String, text: String, baseMtime: Long): VaultSaveResponse =
        post("/api/vault/save", buildJsonObject {
            put("path", path)
            put("content", text)
            put("baseMtime", baseMtime)
        })

    suspend fun activeEngine(): ActiveEngineResponse = get("/api/engine/active")

    suspend fun providerCatalogRaw(): JsonObject = directGet("/api/providers/catalog")

    internal val allowsDraftModelPage: Boolean
        get() = pairedProfile && !closed && canLoadDraftModelPage(baseUrl, token)

    internal suspend fun draftModelPage(models: List<String>, english: Boolean): DraftModelPage = withContext(Dispatchers.IO) {
        check(allowsDraftModelPage)
        state() // 每次重新打开时确认当前连接仍然有效。
        val lang = if (english) "en" else "zh"
        val request = req("/api/providers/draft-model-page?v=1&lang=$lang").header("Cache-Control", "no-store").build()
        DraftModelPage.fetch(http, request, models).also { check(!closed) }
    }

    internal suspend fun hostInfoPage(kind: HostInfoKind, provider: String?, english: Boolean, tier: String? = null): HostInfoPage = withContext(Dispatchers.IO) {
        check(allowsDraftModelPage)
        state() // 每次重新打开时确认当前连接仍然有效。
        val path = HostInfoPage.endpointPath(kind, provider, english, tier)
        val request = req(path).header("Cache-Control", "no-store").build()
        HostInfoPage.fetch(http, request).also { check(!closed) }
    }

    suspend fun providerCatalogModels(): Map<String, List<String>> {
        val root = providerCatalogRaw()
        val out = LinkedHashMap<String, List<String>>()
        for (p in listOf("claude", "codebuddy", "agy", "pi")) {
            val sec = root[p] as? JsonObject ?: continue
            val models = (sec["models"] as? kotlinx.serialization.json.JsonArray)
                ?.mapNotNull { (it as? kotlinx.serialization.json.JsonPrimitive)?.content?.takeIf(String::isNotEmpty) }
                .orEmpty()
            if (models.isNotEmpty()) out[p] = models
        }
        val slugs = ((root["codex"] as? JsonObject)?.get("models") as? kotlinx.serialization.json.JsonArray)
            ?.mapNotNull { item ->
                ((item as? JsonObject)?.get("slug") as? kotlinx.serialization.json.JsonPrimitive)?.content?.takeIf(String::isNotEmpty)
            }
            .orEmpty()
        if (slugs.isNotEmpty()) out["codex"] = slugs
        return out
    }

    suspend fun shifts(): ShiftsListResponse = get("/api/shifts")

    suspend fun runShift(id: String): ShiftMutationResponse =
        post("/api/shifts/" + id.urlEnc() + "/run", buildJsonObject {})

    suspend fun reportDrafts(): ReportDraftsListResponse = get("/api/report-drafts")

    suspend fun reportDraft(jobId: String, date: String): ReportDraftDetailResponse =
        get("/api/report-drafts/" + jobId.urlEnc() + "/" + date.urlEnc())

    suspend fun saveReportDraft(jobId: String, date: String, content: String): ReportDraftDetailResponse =
        post("/api/report-drafts/" + jobId.urlEnc() + "/" + date.urlEnc(), buildJsonObject { put("content", content) })

    suspend fun approveReportDraft(jobId: String, date: String): ReportDraftActionResponse =
        post("/api/report-drafts/" + jobId.urlEnc() + "/" + date.urlEnc() + "/approve", buildJsonObject {})

    suspend fun skipReportDraft(jobId: String, date: String): ReportDraftActionResponse =
        post("/api/report-drafts/" + jobId.urlEnc() + "/" + date.urlEnc() + "/skip", buildJsonObject {})

    internal suspend fun authenticateUnifiedNext(english: Boolean): UnifiedHandshakeSession = withContext(Dispatchers.IO) {
        val callReady = synchronized(callsLock) { !closed }
        check(callReady) { tr("连接已关闭", "Connection closed") }
        UnifiedNextHandshake.authenticate(baseUrl, token, english, directHttp)
    }
}

fun larkSendBody(chatId: String, text: String): JsonObject = buildJsonObject { put("chat_id", chatId); put("text", text) }

internal fun selectedArchiveBody(ids: List<String>, undo: SessionArchiveResult? = null): JsonObject {
    require(ids.size in 1..200 && ids.none { it.isBlank() })
    return buildJsonObject {
        put("ids", buildJsonArray { ids.forEach { add(JsonPrimitive(it)) } })
        if (undo == null) put("skipActive", true)
        else {
            put("restore", true)
            put("threadIds", buildJsonArray { undo.syncedThreadIds.forEach { add(JsonPrimitive(it)) } })
            put("taskIds", buildJsonArray { undo.syncedTaskIds.forEach { add(JsonPrimitive(it)) } })
            put("roomIds", buildJsonArray { undo.syncedRoomIds.forEach { add(JsonPrimitive(it)) } })
        }
    }
}

internal fun shareOrganizeBody(action: String, items: List<ShareAdminItem>): JsonObject {
    require(action in setOf("archive", "restore", "delete") && items.size in 1..200)
    require(items.map { it.token }.distinct().size == items.size)
    return buildJsonObject {
        put("action", action)
        put("items", buildJsonArray {
            items.forEach { item ->
                require(item.token.isNotBlank() && item.stateTag.isNotBlank())
                add(buildJsonObject {
                    put("id", item.token)
                    put("stateTag", item.stateTag)
                })
            }
        })
    }
}
