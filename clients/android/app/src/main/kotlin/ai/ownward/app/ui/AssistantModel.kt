package ai.ownward.app.ui

import ai.ownward.app.data.ActiveEngineSpec
import ai.ownward.app.data.AppJson
import ai.ownward.app.data.MessageQuote
import ai.ownward.app.data.AssistantActiveTurn
import ai.ownward.app.data.AssistantActivity
import ai.ownward.app.data.AssistantMsg
import ai.ownward.app.data.AssistantState
import ai.ownward.app.data.AssistantTurnControl
import ai.ownward.app.data.AssistantTurnStep
import ai.ownward.app.data.OutImage
import ai.ownward.app.data.WorkItem
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.encodeToJsonElement

// 主助手对话的纯逻辑（不碰 Compose，AssistantModelTest 直接测）：一件事一块（asThreads）、每块的状态、「新结论」、状态条计数与筛选。
// web/src/assistant/model.ts 的移动端同口径实现，预期表对应 model.test.ts（SELF.md 规则 12）。
// 服务端 src/work-items.ts 的 assistantGroups / assistantGroupState 是看板那份，语义一致。

data class AsTurn(val key: String, val user: AssistantMsg?, val items: List<AssistantMsg>, val lastTs: String)

data class AsThread(val key: String, val user: AssistantMsg?, val items: List<AssistantMsg>, val lastTs: String, val turns: List<AsTurn> = emptyList())

data class AsState(val key: String, val label: String) // key = run | ask | warn | done | bad

/** Shift 退出 0 但主动上报业务告警（兼容历史同时携带 error: true 的记录） */
fun isShiftAlertMsg(m: AssistantMsg): Boolean = m.shift?.status == "alert"

/** 真正的执行失败/系统报错（排除 shift.status == "alert"） */
fun isRealErrorMsg(m: AssistantMsg): Boolean = m.error && !isShiftAlertMsg(m)

/** 剥离 Shift 通知正文首行重复的「⚠️ 定时告警 · <Shift名>」等前缀标题，避免与卡片标题复读 */
fun shiftMessageBody(m: AssistantMsg): String {
    val raw = m.text.trim()
    if (raw.isEmpty()) return ""
    val lines = raw.lines()
    val firstIdx = lines.indexOfFirst { it.isNotBlank() }
    if (firstIdx < 0) return ""
    val firstLine = lines[firstIdx].trim()
    val stripped = firstLine.replaceFirst(Regex("^#{1,6}\\s*"), "").trim()
    val jobName = m.shift?.jobName?.trim().orEmpty()
    val dotIdx = stripped.indexOf('·')
    val matchesJob = jobName.isNotEmpty() && dotIdx >= 0 && stripped.substring(dotIdx + 1).trim() == jobName
    val matchesIconHeading = dotIdx >= 0 && (stripped.startsWith("⚠️") || stripped.startsWith("⏱️") || stripped.startsWith("🔔"))
    if (!matchesJob && !matchesIconHeading) return raw
    val rest = lines.drop(firstIdx + 1).joinToString("\n").trim()
    return rest.ifEmpty { raw }
}

/** 派出去的那个任务现在怎样：pending = 等人批准 / 回答；running / done / failed；"" = 不知道 */
typealias TaskLookup = (String) -> String

/** 计算每轮归属的事项根 key（web/src/assistant/model.ts threadParents 同口径） */
internal fun threadParents(msgs: List<AssistantMsg>): (String) -> String {
    val order = HashMap<String, Int>()
    val parent = HashMap<String, String>()
    val askOwner = HashMap<String, String>()
    val roleAskOwner = HashMap<String, String>()
    val taskOwner = HashMap<String, String>()
    fun noteKey(k: String) { if (k.isNotEmpty() && k !in order) order[k] = order.size }
    fun link(child: String, cand: String?) {
        if (child.isEmpty() || cand.isNullOrEmpty() || child == cand || child in parent) return
        val ci = order[child] ?: return
        val pi = order[cand] ?: return
        if (pi < ci) parent[child] = cand
    }
    for (m in msgs) {
        if (m.divider) continue
        val k = if (m.role == "user") m.id else m.replyTo?.ifEmpty { null } ?: m.id
        noteKey(k)
        if (m.role == "user") {
            link(k, m.threadId)
            m.answers?.askId?.takeIf { it.isNotEmpty() }?.let { link(k, askOwner[it]) }
        } else {
            val tid = m.threadId?.ifEmpty { null }
            m.askUser?.id?.takeIf { it.isNotEmpty() && it !in askOwner }?.let { askOwner[it] = tid ?: k }
            if (m.ask != null && m.id !in roleAskOwner) roleAskOwner[m.id] = tid ?: k
            link(k, tid)
            m.resolves?.takeIf { it.isNotEmpty() }?.let { link(k, roleAskOwner[it]) }
            val taskId = m.dispatch?.taskId?.ifEmpty { null }
            if (taskId != null) {
                val prev = taskOwner[taskId]
                if (prev == null) taskOwner[taskId] = tid ?: k
                else if (m.dispatch.mode == "follow") link(k, prev)
            }
        }
    }
    return { key ->
        var cur = key
        val seen = HashSet<String>()
        while (cur in parent && seen.add(cur)) cur = parent[cur]!!
        cur
    }
}

/** 一件事一块：同一件事的多轮归入同一个根 key；按最近动静排（ISO 串字典序），有新动静的沉到最下面 */
fun asThreads(st: AssistantState?): List<AsThread> {
    val msgs = st?.messages.orEmpty()
    val rootOf = threadParents(msgs)
    data class T(val key: String, var user: AssistantMsg?, val items: MutableList<AssistantMsg>, var lastTs: String)
    val rawTurns = LinkedHashMap<String, T>()
    for (m in msgs) {
        if (m.divider) continue
        val k = if (m.role == "user") m.id else m.replyTo?.ifEmpty { null } ?: m.id
        val t = rawTurns.getOrPut(k) { T(k, null, mutableListOf(), m.ts) }
        if (m.role == "user") t.user = m else t.items.add(m)
        if (m.ts > t.lastTs) t.lastTs = m.ts
    }
    data class G(val key: String, var user: AssistantMsg?, val items: MutableList<AssistantMsg>, var lastTs: String, val turns: MutableList<AsTurn>)
    val groups = LinkedHashMap<String, G>()
    for (t in rawTurns.values) {
        val root = rootOf(t.key)
        val turn = AsTurn(t.key, t.user, t.items.toList(), t.lastTs)
        val g = groups.getOrPut(root) { G(root, t.user, mutableListOf(), t.lastTs, mutableListOf()) }
        if (g.user == null && t.user != null && t.key == root) g.user = t.user
        g.turns.add(turn)
        g.items.addAll(t.items)
        if (t.lastTs > g.lastTs) g.lastTs = t.lastTs
    }
    // sortedWith 是稳定排序：同一时刻的块保持首次出现的顺序（JS Array#sort 同样稳定）
    return groups.values.map { AsThread(it.key, it.user, it.items.toList(), it.lastTs, it.turns.toList()) }.sortedWith { a, b -> a.lastTs.compareTo(b.lastTs) }
}

private val OUTCOME_BAD = mapOf("interrupted" to tr("被停掉了", "Stopped"), "cancelled" to tr("没有下发", "Not dispatched"))

fun visibleTurnControls(st: AssistantState?): List<AssistantTurnControl> {
    if (st == null) return emptyList()
    val raw = if (st.controls.isNotEmpty()) st.controls else listOfNotNull(st.control)
    return raw.filter { it.active != null || it.queued.isNotEmpty() || it.stalled != null }
}

internal val AsThread.turnIds: Set<String>
    get() = if (turns.isEmpty()) setOf(key) else turns.map { it.key }.toSet()

/** 这一块现在什么状态：控制态 > 正在安排 > 没处理完 > 等你选角色 > ask_user 卡等你回答 > 派出去等批准 > 在跑 > 结论 */
fun asThreadState(g: AsThread, st: AssistantState, task: TaskLookup = { "" }): AsState {
    val resolved = st.resolvedAsks.toSet()
    val controls = chatControls(st, g)
    if (controls.any { it.active?.waiting == true }) return AsState("ask", tr("本轮等待你决定", "Waiting for your decision"))
    if (controls.any { it.active != null }) {
        val count = controls.sumOf { it.queued.size }
        return AsState("run", if (count > 0) tr("本轮正在处理 · $count 条排队中", "Processing this turn · $count queued")
            else tr("本轮正在处理", "Processing this turn"))
    }
    if (controls.any { it.stalled != null }) return AsState("bad", tr("有一轮卡在等待结果", "Turn stalled waiting for result"))
    if (controls.any { it.queued.isNotEmpty() }) return AsState("run", tr("消息排队中", "Message queued"))
    val memberIds = g.turnIds
    if (memberIds.any { it in st.busy }) {
        return if (st.breaker != null) AsState("bad", tr("后台 AI 已暂停", "Background AI paused"))
        else AsState("run", tr("正在安排", "Arranging"))
    }
    if (memberIds.any { it in st.orphans }) return AsState("bad", tr("没处理完", "Not finished"))
    if (g.items.any { it.ask != null && it.id !in resolved }) return AsState("ask", tr("等你选角色", "Pick a role"))
    if (g.items.any { it.roleProposal?.status == "pending" }) return AsState("ask", tr("待确认角色", "Confirm role"))
    if (g.items.any { askWaiting(it, st.messages) }) return AsState("ask", tr("等你回答", "Waiting for your answer"))
    val reported = g.items.mapNotNull { it.reportFor?.ifEmpty { null } }.toSet()
    val open = g.items.filter { it.dispatch != null && it.id !in reported }
    if (open.any { task(it.dispatch!!.taskId) == "pending" }) return AsState("ask", tr("等你处理", "Needs you"))
    if (open.isNotEmpty()) return AsState("run", tr("在跑", "Running"))
    val lastSettledItems = if (g.turns.isNotEmpty()) (g.turns.lastOrNull { it.items.isNotEmpty() } ?: g.turns.last()).items else g.items
    val turnLast = lastSettledItems.lastOrNull { it.report != null }
    if (turnLast != null) return if (turnLast.report!!.outcome == "done") AsState("done", tr("有结论", "Has result")) else AsState("bad", OUTCOME_BAD[turnLast.report.outcome] ?: tr("没办成", "Didn't get done"))
    lastSettledItems.firstOrNull(::isRealErrorMsg)?.let { error ->
        val label = when (error.shift?.status) {
            "auto_paused" -> tr("定时任务已自动暂停", "Scheduled task automatically paused")
            "error" -> tr("定时任务执行出错", "Scheduled task execution error")
            else -> tr("出错了", "Error")
        }
        return AsState("bad", label)
    }
    if (lastSettledItems.any(::isShiftAlertMsg)) return AsState("warn", tr("定时任务报告异常", "Scheduled task reported a problem"))
    val last = g.items.lastOrNull { it.report != null }
    if (last != null) return if (last.report!!.outcome == "done") AsState("done", tr("有结论", "Has result")) else AsState("bad", OUTCOME_BAD[last.report.outcome] ?: tr("没办成", "Didn't get done"))
    return AsState("done", tr("已回复", "Replied"))
}

/** 这次打开之前看到哪了（seenAt）：之后回来的结论标「新结论」；从没打开过（空串）不标 */
fun asIsNew(g: AsThread, seenAt: String): Boolean = seenAt.isNotEmpty() && g.items.any { it.report != null && it.ts > seenAt }

data class AsCounts(val all: Int, val run: Int, val ask: Int, val new: Int)

fun asCounts(threads: List<AsThread>, st: AssistantState, seenAt: String, task: TaskLookup = { "" }): AsCounts {
    var run = 0; var ask = 0; var new = 0
    for (g in threads) {
        when (asThreadState(g, st, task).key) { "run" -> run++; "ask" -> ask++ }
        if (asIsNew(g, seenAt)) new++
    }
    return AsCounts(threads.size, run, ask, new)
}

/** 筛选：all | run | ask | new */
fun asFiltered(threads: List<AsThread>, st: AssistantState, f: String, seenAt: String, task: TaskLookup = { "" }): List<AsThread> =
    if (f == "all") threads else threads.filter { if (f == "new") asIsNew(it, seenAt) else asThreadState(it, st, task).key == f }

data class ReportFold(val short: String, val folded: Boolean)

/** 结论默认只露第一段（≤400 字），点开看全文 */
fun reportFold(text: String): ReportFold {
    val first = text.split(Regex("\\n\\s*\\n"))[0]
    val short = if (first.length > 400) first.substring(0, 400) + "…" else first
    return ReportFold(short, short.length < text.trim().length)
}

/** 看板上 ask 卡的 id 是 `as:<那一问的 id>`，点开就定位到那一块 */
fun askKeyOf(itemId: String?): String = if (itemId != null && itemId.startsWith("as:")) itemId.substring(3) else ""

/** 派出去的任务现在怎样：看板上那张卡说了算（等你 + 有待批准 = pending）——web AssistantView 的 taskLookup 同口径 */
fun workTaskLookup(items: List<ai.ownward.app.data.WorkItem>): TaskLookup = { id ->
    val it = items.firstOrNull { x -> x.id == id || x.links.sessionId == id }
    when {
        it == null -> ""
        it.column == "needs-you" -> if (it.pending > 0) "pending" else "failed"
        it.column == "running" -> "running"
        else -> "done"
    }
}

/** 主助手 POST 的 body（与 web Draft / AssistantView 同形；单测逐字断言）。
 *  resendOf：「重发」那句的 id——下发的正文超过 4000 字会被截短，服务端按 id 取线程里的原文重发（text 照带作兜底） */
fun assistantSendBody(
    text: String,
    clientMutationId: String? = null,
    resendOf: String? = null,
    threadId: String? = null,
    engine: ActiveEngineSpec? = null,
    images: List<OutImage> = emptyList(),
    uploadScope: String? = null,
    quote: MessageQuote? = null,
): kotlinx.serialization.json.JsonObject =
    buildJsonObject {
        put("text", JsonPrimitive(text))
        if (quote != null) {
            require(!threadId.isNullOrBlank() && resendOf == null && validQuoteReply(text))
            put("quote", AppJson.encodeToJsonElement(quote))
        }
        if (!clientMutationId.isNullOrEmpty()) put("clientMutationId", JsonPrimitive(clientMutationId))
        if (!resendOf.isNullOrEmpty()) put("resendOf", JsonPrimitive(resendOf))
        if (!threadId.isNullOrEmpty()) put("threadId", JsonPrimitive(threadId))
        else if (resendOf.isNullOrEmpty()) put("newThread", JsonPrimitive(true))
        if (engine != null) put("engine", buildJsonObject {
            put("provider", JsonPrimitive(engine.provider))
            put("model", JsonPrimitive(engine.model))
            put("effort", JsonPrimitive(engine.effort))
        })
        if (images.isNotEmpty()) put("images", buildJsonArray {
            images.forEach { im ->
                add(buildJsonObject {
                    put("media_type", JsonPrimitive(im.media_type))
                    put("data", JsonPrimitive(im.data))
                })
            }
        })
        if (!uploadScope.isNullOrEmpty()) put("uploadScope", JsonPrimitive(uploadScope))
    }

fun assistantDispatchRoleBody(
    roleId: String,
    text: String,
    engine: ActiveEngineSpec? = null,
    images: List<OutImage> = emptyList(),
    uploadScope: String? = null,
): kotlinx.serialization.json.JsonObject =
    buildJsonObject {
        put("roleId", JsonPrimitive(roleId))
        put("text", JsonPrimitive(text))
        if (engine != null && engine.provider.isNotEmpty()) put("engine", buildJsonObject {
            put("provider", JsonPrimitive(engine.provider))
            put("model", JsonPrimitive(engine.model))
            put("effort", JsonPrimitive(engine.effort))
        })
        if (images.isNotEmpty()) put("images", buildJsonArray {
            images.forEach { im ->
                add(buildJsonObject {
                    put("media_type", JsonPrimitive(im.media_type))
                    put("data", JsonPrimitive(im.data))
                })
            }
        })
        if (!uploadScope.isNullOrEmpty()) put("uploadScope", JsonPrimitive(uploadScope))
    }

fun assistantChooseBody(askId: String, roleId: String): kotlinx.serialization.json.JsonObject =
    kotlinx.serialization.json.buildJsonObject {
        put("askId", kotlinx.serialization.json.JsonPrimitive(askId))
        put("roleId", kotlinx.serialization.json.JsonPrimitive(roleId))
    }

// ---- ask_user 卡：主会话派活前一次问清的几道题（服务端 src/ask-ledger.ts；看板口径 src/work-items.ts askWaiting） ----

/** 卡还在等你：没在卡上提交、卡之后同一件事（或未显式归属别卡的新话）也没再说过话 */
fun askWaiting(m: AssistantMsg, msgs: List<AssistantMsg>): Boolean {
    if (m.askUser == null || m.askUser.answer != null) return false
    val owner = m.threadId?.ifEmpty { null } ?: m.replyTo?.ifEmpty { null } ?: ""
    return msgs.none { u -> u.role == "user" && u.delivery.isNullOrEmpty() && u.ts > m.ts && (u.threadId.isNullOrEmpty() || owner.isEmpty() || u.threadId == owner) }
}

// ---- 「了解情况」：主助手回答前问了哪些角色（/api/assistant 的 activity；老 daemon 没有 = 没问过谁）。web model.ts 同口径 ----

/** 「其他了解情况」块的时间窗 = 服务端等迟到答复的上限（src/consult-role.ts LATE_GIVE_UP_MS，2 小时）；改那边要跟着改这里 */
const val OTHER_WINDOW_MS = 2 * 3_600_000L

/** ISO 串 → 毫秒；解不出给 null（web Date.parse 的 NaN） */
internal fun isoMsOrNull(s: String?): Long? {
    if (s.isNullOrEmpty()) return null
    return runCatching { java.time.OffsetDateTime.parse(s).toInstant().toEpochMilli() }
        .recoverCatching { java.time.Instant.parse(s).toEpochMilli() }
        .getOrNull()
}

private fun otherInWindow(a: AssistantActivity, now: Long): Boolean {
    if (a.state == "running") return true
    // 超时后迟到的答复：endedAt 是超时那一刻，答复真正到的是 lateAt——按它算
    val end = isoMsOrNull(a.lateAt?.ifEmpty { null } ?: a.endedAt?.ifEmpty { null } ?: a.startedAt) ?: return true   // 时间解不出：宁可留着
    return now - end <= OTHER_WINDOW_MS
}

data class ActivitySplit(val byThread: Map<String, List<AssistantActivity>>, val other: List<AssistantActivity>)

/** 每一块（AsThread.key）挂哪些 consult，按 startedAt 正序：replyTo 对得上某一块 key 的挂那一块；replyTo 为空、或那一问和回话都不在窗口里的
 *  进 other（「其他了解情况」块，画在对话最末），只收在跑的、和最后动静在 2 小时内的。不借「正在安排」的那句（那句忙完就没处挂了）。now 可注入 */
fun activityByThread(st: AssistantState?, now: Long = System.currentTimeMillis()): ActivitySplit {
    val acts = st?.activity.orEmpty()
    if (acts.isEmpty()) return ActivitySplit(emptyMap(), emptyList())
    val msgs = st!!.messages
    val rootOf = threadParents(msgs)
    val keys = msgs.filter { !it.divider }.map { if (it.role == "user") it.id else it.replyTo?.ifEmpty { null } ?: it.id }.toSet()
    val byThread = LinkedHashMap<String, MutableList<AssistantActivity>>()
    val other = mutableListOf<AssistantActivity>()
    for (a in acts) {
        if (a.replyTo.isEmpty() || a.replyTo !in keys) { if (otherInWindow(a, now)) other += a; continue }
        byThread.getOrPut(rootOf(a.replyTo)) { mutableListOf() } += a
    }
    val byStart = compareBy<AssistantActivity> { it.startedAt }   // 稳定排序，与 JS sort 同
    return ActivitySplit(byThread.mapValues { it.value.sortedWith(byStart) }, other.sortedWith(byStart))
}

/** tone = run | done | bad */
data class ConsultStatus(val tone: String, val label: String)

/** 一条 consult 的状态字。失败、没等到用危险色（bad），其余一律次要色；超时不是「需要你」，不用暖色。
 *  超时之后（late）才有结果的：state 仍是 timeout，按 outcome 分——done =「超时后已答」，其它 =「没等到」。running 的计时另画 */
fun consultStatus(a: AssistantActivity): ConsultStatus = when (a.state) {
    "running" -> ConsultStatus("run", tr("正在问", "Asking"))
    "answered" -> ConsultStatus("done", if (a.late) tr("超时后已答", "Answered after timeout") else tr("已答", "Answered"))
    "timeout" -> when {
        !a.late -> ConsultStatus("done", tr("超时，答复会稍后送到", "Timed out; answer will arrive later"))
        a.outcome == "done" -> ConsultStatus("done", tr("超时后已答", "Answered after timeout"))
        else -> ConsultStatus("bad", tr("没等到", "No answer"))
    }
    "failed" -> ConsultStatus("bad", tr("失败", "Failed"))
    else -> ConsultStatus("done", "")
}

/** 答复正文按 markdown 画：答上了的（含超时后迟到的答复）；其余（超时 / 失败的一句原因）是纯文本 */
fun consultAnswerIsMd(a: AssistantActivity): Boolean = a.state == "answered" || (a.state == "timeout" && a.late)

data class ConsultTally(val bad: Int, val timeout: Int)

/** 折起来那一行的计数：bad = 失败 + 没等到（危险色，不许折没）；timeout = 超时了、迟到的答复还没到 */
fun consultTally(list: List<AssistantActivity>): ConsultTally {
    var bad = 0; var timeout = 0
    for (a in list) { if (consultStatus(a).tone == "bad") bad++ else if (a.state == "timeout" && !a.late) timeout++ }
    return ConsultTally(bad, timeout)
}

/** running 的已用时长（毫秒）：now - startedAt；结束了的用 endedAt - startedAt；解析不出给 0，不出负数 */
fun consultElapsed(a: AssistantActivity, now: Long): Long {
    val s = isoMsOrNull(a.startedAt) ?: return 0
    val e = (if (a.state == "running") now else isoMsOrNull(a.endedAt)) ?: return 0
    return maxOf(0L, e - s)
}

/** 计时文字：「12 秒」「1 分 20 秒」「1 小时 5 分」（秒级跳动，所以分钟档也带秒） */
fun elapsedText(ms: Long): String {
    val sec = maxOf(0L, ms / 1000)
    return when {
        sec < 60 -> tr("$sec 秒", "${sec}s")
        sec < 3600 -> tr("${sec / 60} 分 ${sec % 60} 秒", "${sec / 60}m ${sec % 60}s")
        else -> tr("${sec / 3600} 小时 ${(sec % 3600) / 60} 分", "${sec / 3600}h ${(sec % 3600) / 60}m")
    }
}

/** 问题的前一子句（一行里只放这么多，全文点开看）：按中英文标点 / 换行切第一段，切不出就整句 */
fun questionHead(q: String): String {
    val s = q.trim()
    val head = s.split(Regex("[\uFF0C\u3002\uFF1B\uFF01\uFF1F,;!?\n]"))[0].trim()
    return head.ifEmpty { s }
}

/** 角色名去重、按出现顺序：折叠行「问了 ERP、web-portal」与输入框上方「正在问 ERP…」共用 */
fun consultRoles(list: List<AssistantActivity>): List<String> =
    list.map { it.roleName.ifEmpty { it.roleId } }.filter { it.isNotEmpty() }.distinct()

/** 输入框上方那一行：现在还在问的角色（整份 activity，不分块；先问的在前） */
fun runningRoles(st: AssistantState?): List<String> =
    consultRoles(st?.activity.orEmpty().filter { it.state == "running" }.sortedBy { it.startedAt })

/** 角色名列表拼成一句：中文「、」，英文「, 」 */
fun joinNames(names: List<String>): String = names.joinToString(tr("、", ", "))

// ---- 方案 B 主页卡片纯逻辑（与 web/src/assistant/model.ts、ios AssistantModel.swift 同口径；asThreads 保持升序不动） ----

data class AsBentoGroups(val active: List<AsThread>, val settled: List<AsThread>)

data class AsHeroCounts(val all: Int, val ask: Int, val run: Int, val newCount: Int)

/** 这张事卡能否直接续聊（「接着说 / 接着这件事说」）：
 *  有首问 user、已有后续用户轮次，或由系统/主助手主动发出的独立提醒/告警/汇报卡（无 replyTo、非分隔线）均可续聊；
 *  仅当原首问已滚出最近记录且只剩带 replyTo 的孤立回复时隐藏续聊入口。 */
fun canContinueThread(g: AsThread): Boolean {
    if (g.user != null) return true
    if (g.turns.any { it.user != null }) return true
    return g.items.any { !it.divider && it.replyTo.isNullOrEmpty() }
}

fun threadBriefTitle(g: AsThread): String {
    if (g.user == null) {
        val shiftMsg = g.items.firstOrNull { it.shift != null } ?: g.items.firstOrNull()
        val jobName = shiftMsg?.shift?.jobName?.trim().orEmpty()
        if (jobName.isNotEmpty()) return if (jobName.length <= 64) jobName else jobName.take(63) + "…"
        if (shiftMsg != null) {
            val first = shiftMsg.text.lineSequence().firstOrNull { it.isNotBlank() }?.trim().orEmpty()
            val stripped = first.replaceFirst(Regex("^#{1,6}\\s*"), "").trim()
            val dotIdx = stripped.indexOf('·')
            if (dotIdx >= 0 && (stripped.startsWith("⚠️") || stripped.startsWith("⏱️") || stripped.startsWith("🔔"))) {
                val extracted = stripped.substring(dotIdx + 1).trim()
                if (extracted.isNotEmpty()) return if (extracted.length <= 64) extracted else extracted.take(63) + "…"
            }
        }
    }
    val raw = g.user?.text ?: g.items.firstOrNull()?.text ?: ""
    val rawLine = linkLabels(raw.lineSequence().firstOrNull { it.isNotBlank() }?.trim().orEmpty())
    val line = if (g.user == null) rawLine.replaceFirst(Regex("^#{1,6}\\s*"), "").trim() else rawLine
    return if (line.length <= 64) line else line.take(63) + "…"
}

fun threadSummaryText(g: AsThread): String {
    fun clean(s: String) = s.replace(Regex("\\s+"), " ").trim()
    for (m in g.items.asReversed()) {
        if (m.report != null) {
            val t = clean(m.text)
            if (t.isNotEmpty()) return t
        }
    }
    for (m in g.items.asReversed()) {
        val inst = m.ask?.instruction?.let(::clean).orEmpty()
        if (inst.isNotEmpty()) return inst
        val qs = m.askUser?.questions.orEmpty()
        if (qs.isNotEmpty()) return qs.joinToString(" · ") { it.question }
        val t = clean(if (m.shift != null || g.user == null) shiftMessageBody(m) else m.text)
        if (t.isNotEmpty()) return t
    }
    return clean(g.user?.text.orEmpty())
}

fun threadPrimaryRole(g: AsThread): Pair<String, String>? {
    for (m in g.items.asReversed()) {
        m.report?.let { r ->
            val name = r.roleName?.ifEmpty { null } ?: r.project?.ifEmpty { null } ?: ""
            if (name.isNotEmpty()) return name to r.project.orEmpty()
        }
        m.dispatch?.let { d ->
            val name = d.roleName?.ifEmpty { null } ?: d.project?.ifEmpty { null } ?: ""
            if (name.isNotEmpty()) return name to d.project.orEmpty()
        }
    }
    return null
}

fun threadTaskIds(g: AsThread): List<String> {
    val seen = LinkedHashSet<String>()
    for (m in g.items) {
        m.dispatch?.taskId?.takeIf { it.isNotEmpty() }?.let { seen += it }
        m.report?.taskId?.takeIf { it.isNotEmpty() }?.let { seen += it }
        m.roleProposal?.taskId?.takeIf { it.isNotBlank() }?.let { seen += it }
    }
    return seen.toList()
}

/** Shift 定时异常/告警卡关联的最近执行任务 ID（用于直达例行执行会话，不计入主助手派发未读结论） */
fun threadShiftTaskId(g: AsThread): String {
    for (m in g.items.asReversed()) {
        val tid = m.shift?.taskId
        if (!tid.isNullOrEmpty()) return tid
    }
    return ""
}

/** 卡片是否已手动收口（若之后有新回复/新结论且 lastTs > archivedAt，则自动复活回案头） */
fun isThreadArchived(g: AsThread, st: AssistantState?): Boolean {
    val at = st?.archivedThreads?.get(g.key).orEmpty()
    return at.isNotEmpty() && (g.lastTs.isEmpty() || g.lastTs <= at)
}

fun threadHasUnread(g: AsThread, unreadTaskIds: Set<String>, st: AssistantState? = null): Boolean =
    !isThreadArchived(g, st) && unreadTaskIds.isNotEmpty() && threadTaskIds(g).any { it in unreadTaskIds }

fun asHeroCounts(
    threads: List<AsThread>,
    st: AssistantState,
    task: TaskLookup = { "" },
    unreadTaskIds: Set<String> = emptySet(),
): AsHeroCounts {
    var ask = 0; var run = 0; var newCount = 0
    for (g in threads) {
        when (asThreadState(g, st, task).key) {
            "ask" -> ask++
            "run" -> run++
            "done" -> if (threadHasUnread(g, unreadTaskIds, st)) newCount++
        }
    }
    return AsHeroCounts(threads.size, ask, run, newCount)
}

fun asBentoFiltered(
    threads: List<AsThread>,
    st: AssistantState,
    filter: String,
    task: TaskLookup = { "" },
    unreadTaskIds: Set<String> = emptySet(),
): List<AsThread> = when (filter) {
    "all" -> threads
    "new" -> threads.filter { asThreadState(it, st, task).key == "done" && threadHasUnread(it, unreadTaskIds, st) }
    else -> threads.filter { asThreadState(it, st, task).key == filter }
}

/** 方案 B 分组排序：待拍板 > 异常 > 进行中 > 未读新结论 > 未收口进活跃区，手动收口进已收口委托；同优先级按最近活跃倒序 */
fun splitBentoThreads(
    threads: List<AsThread>,
    st: AssistantState,
    task: TaskLookup = { "" },
    unreadTaskIds: Set<String> = emptySet(),
): AsBentoGroups {
    fun rank(g: AsThread): Int {
        val k = asThreadState(g, st, task).key
        if (k == "ask") return 0
        if (k == "run") return 2
        if (isThreadArchived(g, st)) return 5
        if (k == "bad" || k == "warn") return 1
        return if (threadHasUnread(g, unreadTaskIds, st)) 3 else 4
    }
    fun sortBento(list: List<IndexedValue<AsThread>>): List<AsThread> =
        list.sortedWith { a, b ->
            val ra = rank(a.value); val rb = rank(b.value)
            if (ra != rb) ra - rb
            else if (a.value.lastTs != b.value.lastTs) b.value.lastTs.compareTo(a.value.lastTs)
            else b.index - a.index
        }.map { it.value }

    val active = mutableListOf<IndexedValue<AsThread>>()
    val settled = mutableListOf<IndexedValue<AsThread>>()
    for (iv in threads.withIndex()) {
        if (rank(iv.value) <= 4) active += iv else settled += iv
    }
    return AsBentoGroups(sortBento(active), sortBento(settled))
}

data class StableBentoResult(
    val active: List<AsThread>,
    val settled: List<AsThread>,
    val activeOrder: List<String>,
    val settledOrder: List<String>,
    val orderDrifted: Boolean,
)

/**
 * 停留期间的卡片顺序稳定器（与 web/src/assistant/model.ts、ios AssistantModel.swift 同口径）：
 * - 首次渲染（prev 为空）采用 fresh 的最新优先序；
 * - 停留期间仍在同一分组的旧卡原地不动，不因标已读、状态变更或后台轮询把正在读/点的卡踢走；
 * - 新卡或跨组迁移（归档/复活）的卡排在对应分组头部；
 * - 活跃区理论顺序与当前固定顺序不同时标记 orderDrifted，供轻入口「按状态重排」。
 */
fun stabilizeBentoOrder(
    fresh: AsBentoGroups,
    prevActiveOrder: List<String>,
    prevSettledOrder: List<String>,
): StableBentoResult {
    fun stabilizeList(list: List<AsThread>, prev: List<String>): List<AsThread> {
        if (prev.isEmpty() || list.isEmpty()) return list
        val byKey = LinkedHashMap<String, AsThread>(list.size)
        for (item in list) byKey[item.key] = item
        val kept = ArrayList<AsThread>(list.size)
        val keptKeys = HashSet<String>(list.size)
        for (key in prev) {
            val item = byKey[key]
            if (item != null && keptKeys.add(key)) kept += item
        }
        val newcomers = list.filter { it.key !in keptKeys }
        return newcomers + kept
    }
    val active = stabilizeList(fresh.active, prevActiveOrder)
    val settled = stabilizeList(fresh.settled, prevSettledOrder)
    val activeOrder = active.map { it.key }
    val settledOrder = settled.map { it.key }
    val freshActiveKeys = fresh.active.map { it.key }
    return StableBentoResult(
        active = active,
        settled = settled,
        activeOrder = activeOrder,
        settledOrder = settledOrder,
        orderDrifted = freshActiveKeys != activeOrder,
    )
}

/** 计算指定 focusKey 在主助手 LazyColumn 中的真实项下标（计入条件渲染的新开卡框/正在问/提示/正在安排与已收口折叠行） */
fun assistantCardScrollIndex(
    focusKey: String,
    activeKeys: List<String>,
    settledKeys: List<String>,
    showNewEditor: Boolean,
    hasAsking: Boolean,
    hasHint: Boolean,
    hasBusy: Boolean,
    filter: String,
    extraPrefix: Int = 0,
): Pair<Int, Boolean>? {
    if (focusKey.isEmpty()) return null
    var prefix = 1 + extraPrefix // hero + optional breaker/controls/scope
    if (showNewEditor) prefix++
    if (hasAsking) prefix++
    if (hasHint) prefix++
    if (hasBusy) prefix++
    val ai = activeKeys.indexOf(focusKey)
    if (ai >= 0) return (prefix + ai) to false
    val si = settledKeys.indexOf(focusKey)
    if (si < 0) return null
    var between = 0
    if (activeKeys.isEmpty() && settledKeys.isNotEmpty() && filter == "all") between++ // desk-empty
    if (settledKeys.isNotEmpty() && filter == "all") between++ // settled-toggle
    return (prefix + activeKeys.size + between + si) to true
}

// ---- 主对话派发卡短状态、双向归档保护与 B+ 双视图（web/src/assistant/model.ts & turn-progress.ts 同口径） ----

enum class DeskScope(val raw: String) {
    ALL("all"), ASSISTANT("assistant");
    companion object {
        fun from(raw: String?): DeskScope = entries.firstOrNull { it.raw == raw } ?: ALL
    }
}

/** 内联派发条与直派角色卡头的短状态标签（绝不把整段 conclusion 塞进状态位） */
fun dispatchCardStatus(it: WorkItem): ItemStatus {
    val isFailed = it.failed && !it.seen
    if (it.column == "needs-you" || isFailed || it.pending > 0) {
        if (isFailed || it.room?.status == "halted") return ItemStatus("bad", tr("出错", "Error"))
        if (RE_REPLY_WAIT.containsMatchIn(it.reason)) return ItemStatus("wait", tr("待回复", "Reply"))
        if (it.room?.status == "ready_to_deliver" || RE_DELIVER_WAIT.containsMatchIn(it.reason)) return ItemStatus("wait", tr("待放行", "Release"))
        if (it.kind == "ask" || RE_DECIDE_WAIT.containsMatchIn(it.reason)) return ItemStatus("wait", tr("待拍板", "Decide"))
        return ItemStatus("wait", tr("待确认", "Confirm"))
    }
    if (it.column == "running") return ItemStatus("run", tr("进行中", "Running"))
    return ItemStatus("done", tr("有结论", "Concluded"))
}

/** 判断主对话事卡是否关联了仍在运行或有待处理请求的子任务/协作室，避免卡片侧误归档导致双侧失步 */
fun hasActiveLinkedWork(g: AsThread, work: List<WorkItem>): Boolean {
    val ids = LinkedHashSet<String>(threadTaskIds(g))
    for (m in g.items) {
        m.roleProposal?.taskId?.takeIf { it.isNotEmpty() }?.let { ids += it }
    }
    if (ids.isEmpty()) return false
    for (it in work) {
        val sid = it.links.sessionId.ifEmpty { it.id }
        val roomDev = it.room?.devTaskId
        val linked = it.id in ids || sid in ids || (roomDev != null && roomDev in ids)
        if (linked && !canArchiveMobileItem(it)) return true
    }
    return false
}

/** 主对话「全部工作中」视图：纳入未被主对话事卡覆盖的活跃角色直派会话（排除 PR / 静默例行 / 协作室 / 子任务 / 已归档） */
fun directRoleWorkItems(
    work: List<WorkItem>,
    threads: List<AsThread>,
    archivedSessions: Map<String, Long> = emptyMap(),
): List<WorkItem> {
    val renderedTaskIds = threads.flatMap(::threadTaskIds).toSet()
    return work.filter { it ->
        if (isPrWorkItem(it) || it.kind == "ask" || it.room != null || it.id.startsWith("room:")) return@filter false
        if (it.automated && it.column != "needs-you") return@filter false
        val col = it.collaboration
        if (col != null && col.rootTaskId.isNotEmpty() && col.rootTaskId != it.id) return@filter false
        val sid = it.links.sessionId.ifEmpty { it.id }
        if (it.id in renderedTaskIds || sid in renderedTaskIds) return@filter false
        val archAt = archivedSessions[sid]
        if (archAt != null && it.lastAt <= archAt) return@filter false
        true
    }
}

fun roleCardIsPending(it: WorkItem): Boolean = it.column == "needs-you" || it.pending > 0
fun roleCardIsRunning(it: WorkItem): Boolean = it.column == "running"
fun roleCardIsUnread(it: WorkItem): Boolean = canQuickMarkSeen(it)

fun filteredDirectRoleItems(items: List<WorkItem>, filter: String): List<WorkItem> {
    val matched = when (filter) {
        "ask" -> items.filter(::roleCardIsPending)
        "run" -> items.filter(::roleCardIsRunning)
        "new" -> items.filter(::roleCardIsUnread)
        else -> items
    }
    fun pri(it: WorkItem): Int = when {
        roleCardIsPending(it) -> 0
        roleCardIsRunning(it) -> 1
        roleCardIsUnread(it) -> 2
        else -> 3
    }
    return matched.sortedWith(compareBy<WorkItem>(::pri).thenByDescending { it.lastAt })
}

// ---- 主对话实时轮次进度（web/src/assistant/turn-progress.ts 同口径） ----

fun compactTokenText(tokens: Int?): String {
    if (tokens == null || tokens <= 0) return ""
    if (tokens >= 1_000_000) return String.format(java.util.Locale.US, "%.1fM", tokens / 1_000_000.0)
    if (tokens >= 1_000) return "${Math.round(tokens / 1_000.0)}k"
    return tokens.toString()
}

private fun toolHeadlineLabel(tool: String): String = when (tool) {
    "list_roles" -> tr("正在查阅在岗角色", "Checking active roles")
    "list_tasks" -> tr("正在查看最近任务", "Checking recent tasks")
    "dispatch_task" -> tr("正在派发任务", "Dispatching task")
    "follow_task" -> tr("正在追加到任务", "Following up on task")
    "ask_user" -> tr("正在整理问题卡", "Preparing question card")
    "propose_role" -> tr("正在提交角色建议", "Proposing role")
    "publish_share" -> tr("正在生成分享页面", "Publishing share page")
    "list_shares" -> tr("正在查看分享列表", "Checking shares")
    "debate_plan" -> tr("正在双脑推演", "Running plan review")
    "git_hygiene_scan" -> tr("正在巡检仓库状态", "Scanning repo hygiene")
    "open_room", "upgrade_task_to_room", "list_rooms" -> tr("正在协调协作室", "Coordinating room")
    "Read" -> tr("正在查阅记忆", "Reading memory")
    "Grep", "Glob", "LS" -> tr("正在搜索记忆", "Searching memory")
    "WebSearch", "WebFetch" -> tr("正在联网查阅", "Searching web")
    else -> if (tool.startsWith("shift_")) tr("正在处理定时任务", "Handling scheduled task") else tr("正在调用 $tool", "Calling $tool")
}

fun stepRowVerb(step: AssistantTurnStep): String = when (step.tool) {
    "list_roles" -> tr("查阅角色", "Roles")
    "list_tasks" -> tr("查看任务", "Tasks")
    "dispatch_task" -> tr("派发任务", "Dispatch")
    "follow_task" -> tr("追加任务", "Follow up")
    "ask_user" -> tr("整理问题", "Ask")
    "propose_role" -> tr("角色建议", "Propose role")
    "publish_share" -> tr("生成分享", "Publish share")
    "list_shares" -> tr("查看分享", "List shares")
    "debate_plan" -> tr("双脑推演", "Plan review")
    "git_hygiene_scan" -> tr("巡检仓库", "Git scan")
    "open_room" -> tr("开协作室", "Open room")
    "upgrade_task_to_room" -> tr("升协作室", "Upgrade room")
    "list_rooms" -> tr("查协作室", "List rooms")
    "Read" -> tr("查阅记忆", "Read")
    "Grep" -> tr("搜索记忆", "Search")
    "Glob" -> tr("查找记忆", "Find")
    "LS" -> tr("列出目录", "List")
    "WebSearch" -> tr("联网搜索", "Web search")
    "WebFetch" -> tr("抓取网页", "Web fetch")
    else -> if (step.tool.startsWith("shift_")) tr("定时任务", "Shift") else step.tool
}

fun queuedTurnLabel(ts: String?, nowMs: Long): String {
    val queuedMs = isoMsOrNull(ts)?.takeIf { nowMs - it >= 1_000 } ?: return tr("消息排队中", "Message queued")
    val elapsed = elapsedText(nowMs - queuedMs)
    return tr("已排队 $elapsed", "Queued for $elapsed")
}

val AssistantActiveTurn.progressText: String?
    get() = partial?.trim()?.takeIf { it.isNotEmpty() } ?: lastProgress?.trim()?.takeIf { it.isNotEmpty() }

data class ActiveTurnHeadline(val title: String, val detail: String? = null)

fun activeTurnHeadline(active: AssistantActiveTurn, stopping: Boolean = false): ActiveTurnHeadline {
    if (stopping) return ActiveTurnHeadline(tr("正在停止本轮…", "Stopping this turn…"))
    if (active.waiting) return ActiveTurnHeadline(tr("本轮等待你决定", "Waiting for your decision"))
    val running = active.runningTools
    if (running.size > 1) {
        val count = running.size
        return ActiveTurnHeadline(
            tr("正在并行调用 $count 个工具", "Calling $count tools in parallel"),
            running.map { it.tool }.distinct().joinToString(" · "),
        )
    }
    val current = active.currentTool?.takeIf { active.phase == "tool" }
    val tool = running.firstOrNull()?.tool ?: current?.tool
    if (!tool.isNullOrEmpty()) {
        val detail = current?.takeIf { it.tool == tool }?.detail?.trim()?.takeIf { it.isNotEmpty() }
        return ActiveTurnHeadline(toolHeadlineLabel(tool), detail)
    }
    return when (active.phase) {
        "responding" -> ActiveTurnHeadline(tr("正在生成回复…", "Writing reply…"))
        else -> ActiveTurnHeadline(tr("本轮正在处理", "Processing this turn"))
    }
}

data class ActiveTurnMeta(
    val elapsed: String,
    val steps: String,
    val errors: String,
    val heartbeat: String,
    val heartbeatQuiet: Boolean,
    val context: String,
)

fun activeTurnMeta(active: AssistantActiveTurn, nowMs: Long = System.currentTimeMillis()): ActiveTurnMeta {
    val startedMs = isoMsOrNull(active.startedAt)
    val elapsed = if (startedMs != null) {
        val diff = maxOf(0L, nowMs - startedMs)
        if (diff >= 1_000L) {
            val txt = elapsedText(diff)
            tr("已用 $txt", "Elapsed $txt")
        } else ""
    } else ""
    val count = active.stepCount ?: 0
    // Codex 在工具完成后才计数，不能将上一步的序号标到在途调用上。
    val steps = if (count > 0 && active.runningTools.isEmpty()) {
        if (active.phase == "tool") tr("第 $count 步", "Step $count") else tr("已完成 $count 步", "$count steps")
    } else ""
    val errCount = active.errorCount ?: 0
    val errors = if (errCount > 0) tr("$errCount 处出错", "$errCount errors") else ""

    var heartbeat = ""
    var heartbeatQuiet = false
    if (!active.waiting) {
        val start = active.runningTools.mapNotNull { isoMsOrNull(it.startedAt) }.minOrNull()
        val lastMs = isoMsOrNull(active.lastEventAt)
        if (start != null) {
            val txt = elapsedText(nowMs - start)
            heartbeat = if (active.runningTools.size > 1) tr("最长已运行 $txt", "Longest running for $txt")
                else tr("工具已运行 $txt", "Tool running for $txt")
        } else if (active.runningTools.isEmpty() && lastMs != null) {
            val gapMs = maxOf(0L, nowMs - lastMs)
            when {
                gapMs >= 15_000L -> {
                    val txt = elapsedText(gapMs)
                    heartbeat = tr("已 $txt 无新事件", "No events for $txt")
                    heartbeatQuiet = gapMs >= 60_000L
                }
                gapMs >= 5_000L -> {
                    val txt = elapsedText(gapMs)
                    heartbeat = tr("${txt}前有进展", "Progress $txt ago")
                }
                else -> heartbeat = tr("刚刚有进展", "Progress just now")
            }
        }
    }
    val ctx = compactTokenText(active.contextTokens)
    val context = listOf(
        active.model.orEmpty(),
        active.effort.orEmpty(),
        if (ctx.isNotEmpty()) tr("上下文 $ctx", "Context $ctx") else "",
    ).filter { it.isNotEmpty() }.joinToString(" · ")

    return ActiveTurnMeta(elapsed, steps, errors, heartbeat, heartbeatQuiet, context)
}

fun activeTurnCompactSummary(active: AssistantActiveTurn, nowMs: Long = System.currentTimeMillis()): String {
    val head = activeTurnHeadline(active, stopping = false)
    val meta = activeTurnMeta(active, nowMs)
    val main = if (!head.detail.isNullOrEmpty()) "${head.title} · ${head.detail}" else head.title
    return listOf(main, meta.steps, meta.elapsed, meta.heartbeat).filter { it.isNotEmpty() }.joinToString(" · ")
}

/** 仅本页发起的最后一轮可跳转，唯一目标在整个话题内判断，避免第二份派发尚未落盘就抢先跳走。 */
internal fun singleHandoffTarget(thread: AsThread, state: AssistantState, action: String?): String? {
    if (action.isNullOrBlank() || state.breaker != null || isThreadArchived(thread, state)) return null
    val turn = thread.turns.lastOrNull() ?: return null
    if (turn.user?.quote != null) return null
    if (turn.items.none {
            (it.dispatch != null && (turn.user?.id == action || it.resolves == action)) ||
                (it.roleProposal?.id == action && it.roleProposal.status == "dispatched" && !it.roleProposal.taskId.isNullOrBlank())
        }) return null
    if (turn.items.any { it.error } || thread.items.any { it.roleProposal?.status == "preparing" }) return null
    if (chatControls(state, thread).isNotEmpty() || thread.turns.any { it.key in state.busy }) return null
    if (asThreadState(thread, state).key !in setOf("run", "done")) return null
    return threadTaskIds(thread).singleOrNull()
}
