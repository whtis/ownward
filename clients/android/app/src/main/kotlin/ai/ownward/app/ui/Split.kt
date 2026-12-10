package ai.ownward.app.ui

import ai.ownward.app.data.AgentState
import ai.ownward.app.data.DevMsg
import ai.ownward.app.data.PlanStep
import ai.ownward.app.data.QueuedView
import ai.ownward.app.data.ToolVerify
import ai.ownward.app.data.TurnEnd
import ai.ownward.app.data.WorkItemDetailLite
import kotlinx.serialization.json.JsonPrimitive

// 主对话 / 过程分层：web/src/conversation/split.ts 与 iOS UI/Split.swift 的同口径移植（SELF.md 规则 12）。
// 主对话只放「输入」和「输出」：用户消息、每段最终回复、图片、提问卡、真错误、分隔线与角色汇报；
// 思考、工具调用、中途旁白、普通系统消息进过程抽屉，消除对话与过程的重复呈现。

data class Segment(
    val start: Int,
    val main: List<Int>,
    val process: List<Int>,
    val tools: Int,
    val thinking: Int,
    val errors: Int,
    val running: Boolean,
    val toolCalls: Int = tools,
    val hasCallIds: Boolean = false,
    val systemErrors: Int = 0,
    val toolErrors: Int = errors,
)

data class SegmentEditsResult(
    val paths: List<String>,
    val proven: Boolean,
)

data class SegmentVerification(
    val label: String,
    val scope: String,
    val ok: Boolean?,
)

data class TurnAlert(
    val tone: String, // bad | warn | muted
    val kind: String, // failed | unknown | interrupted | verify_failed
    val label: String,
)

data class VerifySummary(
    val text: String,
    val tone: String, // ok | bad | none
)

data class SegmentSummary(
    val thinking: Int,
    val tools: Int,
    val edits: Int,
    val durationMs: Long,
    val errors: Int,
    val processCount: Int,
    val toolCalls: Int = tools,
    val hasCallIds: Boolean = false,
    val editsProven: Boolean = false,
    val systemErrors: Int = 0,
    val toolErrors: Int = errors,
    val verifications: List<SegmentVerification> = emptyList(),
)

private val SPLIT_BG_DONE_RE = Regex("后台任务 \\S+ → (completed|success|succeeded|done)(?![A-Za-z0-9_-])")
private val SPLIT_FAIL_PREFIX_RE = Regex("^(⚠️|⛔|⌛)")
private val SPLIT_FAIL_BODY_RE = Regex("本轮失败|进程退出 \\(code -?\\d+\\)")
private val EDIT_TOOL_RE = Regex("^(Edit|Write|MultiEdit|NotebookEdit)$")
private val EDIT_PREFIX_RE = Regex("^\\s*(add|added|create|created|update|updated|modify|modified|delete|deleted|remove|removed|rename|renamed)\\s+", RegexOption.IGNORE_CASE)
private const val CODEX_EDIT_TOOL = "✎ 文件"
private const val BG_WAIT_KEYWORD = "后台"

private class BuildingSegment(val start: Int) {
    val main = mutableListOf<Int>()
    val process = mutableListOf<Int>()
    var tools = 0
    var toolCalls = 0
    var hasCallIds = false
    var thinking = 0
    var errors = 0
    var systemErrors = 0
    var toolErrors = 0
    var running = false
    var userSeen = false
    var replied = false
    val held = mutableListOf<Int>()
    val seenCallIds = HashSet<String>()
    val seenErrCallIds = HashSet<String>()
}

fun isFailureSystemMsgSplit(m: DevMsg): Boolean {
    if (m.role != "system") return false
    if (m.name == "error") return true
    if (!m.name.isNullOrEmpty()) return false
    return SPLIT_FAIL_PREFIX_RE.containsMatchIn(m.text) || SPLIT_FAIL_BODY_RE.containsMatchIn(m.text)
}

fun bgWaiting(messages: List<DevMsg>, turn: String?): Boolean {
    val last = messages.lastOrNull() ?: return false
    return turn == "running" && last.role == "system" && last.text.startsWith("⏳") && last.text.contains(BG_WAIT_KEYWORD)
}

/** 两条不变量：每个下标恰好出现一次；每段的 main、process 各自保持原顺序 */
fun splitConversation(list: List<DevMsg>, running: Boolean = false, paused: Boolean = false): List<Segment> {
    fun isUser(m: DevMsg) = m.role == "user"
    fun isBgDone(m: DevMsg) = SPLIT_BG_DONE_RE.containsMatchIn(m.text)
    fun isFailure(m: DevMsg) = isFailureSystemMsgSplit(m)
    fun isDivider(m: DevMsg) = m.role == "system" && (m.name == "handoff" || m.name == "fork" || m.name == "compact")
    fun isBg(m: DevMsg) = m.role == "system" && m.name == "background"
    fun isReceipt(m: DevMsg) = m.role == "system" && m.name == "delivery-receipt"
    fun isAskTool(m: DevMsg) = m.role == "tool" && (m.name == "AskUserQuestion" || m.name == "ask_question")
    fun isBoundary(m: DevMsg) = isUser(m) || isFailure(m) || isBg(m) || isReceipt(m) || isAskTool(m)

    val segs = mutableListOf<BuildingSegment>()
    for ((i, m) in list.withIndex()) {
        if (segs.isEmpty() || (isUser(m) && segs.last().userSeen && segs.last().replied)) {
            segs += BuildingSegment(i)
        }
        val cur = segs.last()
        if (isUser(m)) {
            cur.userSeen = true
            cur.main += i
            continue
        }
        if (cur.userSeen) cur.replied = true
        when (m.role) {
            "system" -> {
                if (isFailure(m) && !isBgDone(m)) {
                    cur.main += i
                    cur.systemErrors++
                    cur.errors++
                } else if (m.name == "warning" || isDivider(m) || m.name == "role-report" || m.name == "role-dirty" || isReceipt(m)) {
                    cur.main += i
                } else {
                    cur.process += i
                }
            }
            "tool" -> {
                if (m.name == "image" || isAskTool(m)) {
                    cur.main += i
                } else {
                    cur.tools++
                    val cid = m.callId?.trim().orEmpty()
                    if (cid.isNotEmpty()) {
                        cur.hasCallIds = true
                        if (cur.seenCallIds.add(cid)) cur.toolCalls++
                    } else {
                        cur.toolCalls++
                    }
                    if (m.isToolError()) {
                        if (cid.isNotEmpty()) {
                            if (cur.seenErrCallIds.add(cid)) {
                                cur.toolErrors++
                                cur.errors++
                            }
                        } else {
                            cur.toolErrors++
                            cur.errors++
                        }
                    }
                    cur.process += i
                }
            }
            "thinking" -> {
                cur.thinking++
                cur.process += i
            }
            "assistant" -> {
                var continued = false
                var j = i + 1
                while (j < list.size && !isBoundary(list[j])) {
                    if (list[j].role == "tool") {
                        continued = true
                        break
                    }
                    j++
                }
                if (continued) cur.process += i
                else {
                    cur.main += i
                    cur.held += i
                }
            }
            else -> cur.process += i
        }
    }
    if (running && segs.isNotEmpty()) {
        val last = segs.last()
        last.running = true
        if (!paused && last.held.isNotEmpty()) {
            val heldSet = last.held.toSet()
            last.main.removeAll(heldSet)
            last.process.addAll(last.held)
            last.process.sort()
        }
    }
    return segs.map {
        Segment(
            start = it.start,
            main = it.main.toList(),
            process = it.process.toList(),
            tools = it.tools,
            thinking = it.thinking,
            errors = it.errors,
            running = it.running,
            toolCalls = it.toolCalls,
            hasCallIds = it.hasCallIds,
            systemErrors = it.systemErrors,
            toolErrors = it.toolErrors,
        )
    }
}

/** 过程页看哪一轮：turnStart（段首全量绝对下标）对得上就是它；没给 / 已滑出窗口 → 最新一轮 */
fun pickSegment(segs: List<Segment>, base: Int, turnStart: Int?): Int {
    if (segs.isEmpty()) return -1
    if (turnStart != null) {
        val k = segs.indexOfFirst { it.start + base == turnStart }
        if (k >= 0) return k
    }
    return segs.lastIndex
}

fun segmentTitle(seg: Segment, msgs: List<DevMsg>, omitted: Int, k: Int): String {
    val ui = seg.main.firstOrNull { msgs.getOrNull(it)?.role == "user" }
    if (ui != null) {
        return msgs[ui].text.trim().replace(Regex("\\s+"), " ").take(120)
    }
    return if (omitted > 0 && k == 0) tr("（更早的内容）", "(earlier content)") else tr("会话开始", "Session start")
}

fun segmentStatus(seg: Segment): String {
    if (seg.running) return tr("进行中", "In progress")
    val toolPart = when {
        seg.tools <= 0 -> ""
        seg.hasCallIds -> tr("${seg.toolCalls} 次调用", "${seg.toolCalls} calls")
        else -> tr("工具记录 ${seg.tools} 条", "${seg.tools} tool logs")
    }
    val parts = listOf(
        if (seg.thinking > 0) tr("思考 ${seg.thinking} 次", "${seg.thinking} thoughts") else "",
        toolPart,
    ).filter { it.isNotEmpty() }
    return if (parts.isEmpty()) tr("没有过程", "No process") else parts.joinToString(" · ")
}

fun segmentEditsDetail(msgs: List<DevMsg>, seg: Segment): SegmentEditsResult {
    val out = mutableListOf<String>()
    val seen = LinkedHashSet<String>()
    var anyProven = false
    var anyInferred = false
    val failedCallIds = HashSet<String>()
    val provenCallIds = HashSet<String>()
    for (i in seg.process) {
        val m = msgs.getOrNull(i) ?: continue
        if (m.role != "tool") continue
        val cid = m.callId?.trim().orEmpty()
        if (cid.isNotEmpty() && m.isToolError() && m.outcome != "partial") failedCallIds.add(cid)
        if (cid.isNotEmpty() && !m.editedPaths.isNullOrEmpty()) provenCallIds.add(cid)
    }
    fun add(raw: String, proven: Boolean) {
        val s = raw.trim()
        if (s.isEmpty() || s.startsWith("{") || !seen.add(s)) return
        out += s
        if (proven) anyProven = true else anyInferred = true
    }
    for (i in seg.process) {
        val m = msgs.getOrNull(i) ?: continue
        if (m.role != "tool") continue
        val ep = m.editedPaths
        if (!ep.isNullOrEmpty()) {
            for (p in ep) add(p, true)
            continue
        }
        if (m.isToolError()) continue
        val cid = m.callId?.trim().orEmpty()
        if (cid.isNotEmpty() && (failedCallIds.contains(cid) || provenCallIds.contains(cid))) continue
        val name = m.name.orEmpty()
        if (EDIT_TOOL_RE.matches(name)) add(m.text.lineSequence().firstOrNull().orEmpty(), false)
        else if (name == CODEX_EDIT_TOOL) {
            for (line in m.text.lineSequence()) add(line.replace(EDIT_PREFIX_RE, ""), true)
        }
    }
    return SegmentEditsResult(out, out.isNotEmpty() && anyProven && !anyInferred)
}

fun segmentEdits(msgs: List<DevMsg>, seg: Segment): List<String> = segmentEditsDetail(msgs, seg).paths

fun segmentVerifications(msgs: List<DevMsg>, seg: Segment): List<SegmentVerification> {
    val byScope = LinkedHashMap<String, SegmentVerification>()
    for (i in seg.process) {
        val v: ToolVerify = msgs.getOrNull(i)?.verify ?: continue
        if (v.label.isEmpty()) continue
        val scope = v.scope.ifEmpty { v.label }
        byScope.remove(scope)
        byScope[scope] = SegmentVerification(label = v.label, scope = scope, ok = v.ok)
    }
    return byScope.values.toList()
}

private const val TURN_END_SLACK_MS = 5_000L

fun matchSegmentTurnEnd(msgs: List<DevMsg>, segs: List<Segment>, k: Int, turnEnds: List<TurnEnd>): TurnEnd? {
    if (turnEnds.isEmpty() || k !in segs.indices || segs[k].running) return null
    fun segTs(idx: Int): Long? {
        val s = segs[idx]
        val ui = s.main.firstOrNull { msgs.getOrNull(it)?.role == "user" }
        val raw = (if (ui != null) msgs.getOrNull(ui)?.ts else msgs.getOrNull(s.start)?.ts).orEmpty()
        if (raw.isEmpty()) return null
        val ms = ai.ownward.app.data.epochMsOf(JsonPrimitive(raw))
        return if (ms > 0L) ms else null
    }
    val from = segTs(k) ?: return if (k == segs.lastIndex && turnEnds.size == segs.size) turnEnds.last() else null
    var to = Long.MAX_VALUE
    for (j in (k + 1) until segs.size) {
        val next = segTs(j)
        if (next != null) { to = next; break }
    }
    var hit: TurnEnd? = null
    for (te in turnEnds) {
        val at = te.at.takeIf { it.isNotEmpty() }?.let { ai.ownward.app.data.epochMsOf(JsonPrimitive(it)) } ?: 0L
        if (at <= 0L || at < from - TURN_END_SLACK_MS || at >= to) continue
        hit = te
    }
    return hit
}

fun segmentAlert(seg: Segment, msgs: List<DevMsg>, turnEnd: TurnEnd? = null, taskFailed: Boolean = false): TurnAlert? {
    if (seg.running) return null
    if (turnEnd?.type == "unknown-outcome") return TurnAlert("warn", "unknown", tr("结果待核实", "Outcome unverified"))
    if (turnEnd?.type == "failed" || seg.systemErrors > 0 || taskFailed) return TurnAlert("bad", "failed", tr("本轮失败", "Turn failed"))
    if (turnEnd?.type == "interrupted") return TurnAlert("muted", "interrupted", tr("已中断", "Interrupted"))
    if (segmentVerifications(msgs, seg).any { it.ok == false }) return TurnAlert("bad", "verify_failed", tr("验证未通过", "Verification failed"))
    return null
}

fun formatVerifySummary(vs: List<SegmentVerification>): VerifySummary? {
    if (vs.isEmpty()) return null
    val failed = vs.filter { it.ok == false }
    val passed = vs.filter { it.ok == true }
    val unknown = vs.filter { it.ok == null }
    if (failed.isNotEmpty()) {
        if (passed.isNotEmpty()) return VerifySummary(tr("✗ ${failed.size} 项失败 · ${passed.size} 项通过", "✗ ${failed.size} failed · ${passed.size} passed"), "bad")
        return VerifySummary(if (failed.size == 1) "✗ ${failed[0].label}" else tr("✗ ${failed.size} 项验证失败", "✗ ${failed.size} checks failed"), "bad")
    }
    if (passed.isNotEmpty() && unknown.isEmpty()) {
        return VerifySummary(if (passed.size == 1) "✓ ${passed[0].label}" else tr("✓ ${passed.size} 项验证通过", "✓ ${passed.size} checks passed"), "ok")
    }
    if (passed.isNotEmpty() && unknown.isNotEmpty()) {
        return VerifySummary(tr("✓ ${passed.size} 项通过 · ? ${unknown.size} 项未明", "✓ ${passed.size} passed · ? ${unknown.size} unclear"), "none")
    }
    return VerifySummary(if (unknown.size == 1) "? ${unknown[0].label}" else tr("? ${unknown.size} 项验证未明", "? ${unknown.size} checks unclear"), "none")
}

fun isDeliveryReceiptMsg(m: DevMsg?): Boolean =
    m != null && m.role == "system" && m.name == "delivery-receipt"

fun splitMainForProc(main: List<Int>, msgs: List<DevMsg>): Pair<List<Int>, List<Int>> {
    var cut = main.lastIndex
    while (cut >= 0 && isDeliveryReceiptMsg(msgs.getOrNull(main[cut]))) cut--
    val before = if (cut >= 0) main.subList(0, cut + 1) else emptyList()
    val after = if (cut + 1 < main.size) main.subList(cut + 1, main.size) else emptyList()
    return before to after
}

private fun isIgnoredInDuration(m: DevMsg?): Boolean =
    m == null || (m.role == "system" && m.name == "compact") || isDeliveryReceiptMsg(m)

fun segmentDurationMs(seg: Segment, msgs: List<DevMsg>): Long {
    val all = (seg.main + seg.process).filter { !isIgnoredInDuration(msgs.getOrNull(it)) }
    val maxIdx = all.maxOrNull() ?: return 0L
    val minIdx = all.minOrNull() ?: return 0L
    val startIdx = if (!isIgnoredInDuration(msgs.getOrNull(seg.start))) seg.start else minIdx
    val a = msgs.getOrNull(startIdx)?.ts?.takeIf { it.isNotEmpty() }?.let { ai.ownward.app.data.epochMsOf(JsonPrimitive(it)) } ?: 0L
    val b = msgs.getOrNull(maxIdx)?.ts?.takeIf { it.isNotEmpty() }?.let { ai.ownward.app.data.epochMsOf(JsonPrimitive(it)) } ?: 0L
    val ms = if (a > 0L && b > 0L) b - a else 0L
    return if (ms >= 1000L) ms else 0L
}

fun segmentSummary(seg: Segment, msgs: List<DevMsg>): SegmentSummary {
    val ed = segmentEditsDetail(msgs, seg)
    return SegmentSummary(
        thinking = seg.thinking,
        tools = seg.tools,
        edits = ed.paths.size,
        durationMs = segmentDurationMs(seg, msgs),
        errors = seg.errors,
        processCount = seg.process.size,
        toolCalls = seg.toolCalls,
        hasCallIds = seg.hasCallIds,
        editsProven = ed.proven,
        systemErrors = seg.systemErrors,
        toolErrors = seg.toolErrors,
        verifications = segmentVerifications(msgs, seg),
    )
}

fun latestErrors(segs: List<Segment>): Int = segs.lastOrNull()?.errors ?: 0

/** 实时状态条里的一句话「现在在做什么」 */
fun liveNowDoing(plan: List<PlanStep>, lastProcessMsg: DevMsg?): String {
    val activeStep = plan.firstOrNull { it.status == "in_progress" }?.text?.trim()
    if (!activeStep.isNullOrEmpty()) return activeStep.take(48)
    if (lastProcessMsg == null) return ""
    return when (lastProcessMsg.role) {
        "tool" -> {
            val first = lastProcessMsg.text.lineSequence().firstOrNull()?.trim().orEmpty().take(36)
            listOf(lastProcessMsg.toolLabel(), first).filter { it.isNotEmpty() }.joinToString(" ")
        }
        "thinking" -> tr("思考中…", "Thinking…")
        else -> ""
    }
}

// ---- 乐观发送 & 进程内会话快照缓存 ----

data class OptimisticSend(
    val id: String,
    val text: String,
    val imageCount: Int = 0,
    val fileNames: List<String> = emptyList(),
    val baseUserCount: Int = 0,
    val failedError: String? = null,
)

/** 当服务端已把该消息落盘进 messages 或 queued 时，移除对应的乐观占位气泡，避免重复渲染 */
fun reconcileOptimistic(
    pending: List<OptimisticSend>,
    serverMsgs: List<DevMsg>,
    queued: List<QueuedView>,
    omitted: Int = 0,
): List<OptimisticSend> {
    if (pending.isEmpty()) return pending
    val totalUserCount = omitted + serverMsgs.count { it.role == "user" }
    val recentUsers = serverMsgs.filter { it.role == "user" }.takeLast(6).map { it.text.trim() }
    val queuedTexts = queued.map { it.text.trim() }
    return pending.filterNot { opt ->
        if (opt.failedError != null) return@filterNot false
        val needle = opt.text.trim()
        val matchedText = needle.isNotEmpty() && (
            recentUsers.any { it == needle || it.startsWith(needle) } ||
                queuedTexts.any { it == needle || it.startsWith(needle) }
        )
        matchedText || (needle.isEmpty() && totalUserCount > opt.baseUserCount)
    }
}

data class CachedSessionSnapshot(
    val state: AgentState?,
    val detail: WorkItemDetailLite?,
    val etag: String?,
    val tail: Int,
)

/** 进程内最近会话快照缓存（最多 16 个）：二次打开秒开首帧，不等首次网络回包 */
object SessionSnapshotCache {
    private const val MAX_ENTRIES = 16
    private val map = LinkedHashMap<String, CachedSessionSnapshot>(MAX_ENTRIES, 0.75f, true)

    @Synchronized
    fun get(taskId: String): CachedSessionSnapshot? = map[taskId]

    @Synchronized
    fun put(taskId: String, state: AgentState?, detail: WorkItemDetailLite?, etag: String?, tail: Int) {
        map[taskId] = CachedSessionSnapshot(state, detail, etag, tail)
        while (map.size > MAX_ENTRIES) {
            val eldest = map.keys.firstOrNull() ?: break
            map.remove(eldest)
        }
    }
}
