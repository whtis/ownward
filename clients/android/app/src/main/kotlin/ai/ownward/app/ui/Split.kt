package ai.ownward.app.ui

import ai.ownward.app.data.AgentState
import ai.ownward.app.data.DevMsg
import ai.ownward.app.data.PlanStep
import ai.ownward.app.data.QueuedView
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
)

data class SegmentSummary(
    val thinking: Int,
    val tools: Int,
    val edits: Int,
    val durationMs: Long,
    val errors: Int,
    val processCount: Int,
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
    var thinking = 0
    var errors = 0
    var running = false
    var userSeen = false
    var replied = false
    val held = mutableListOf<Int>()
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
    fun isDivider(m: DevMsg) = m.role == "system" && (m.name == "handoff" || m.name == "fork")
    fun isBg(m: DevMsg) = m.role == "system" && m.name == "background"
    fun isAskTool(m: DevMsg) = m.role == "tool" && (m.name == "AskUserQuestion" || m.name == "ask_question")
    fun isBoundary(m: DevMsg) = isUser(m) || isFailure(m) || isBg(m) || isAskTool(m)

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
                    cur.errors++
                } else if (m.name == "warning" || isDivider(m) || m.name == "role-report" || m.name == "role-dirty") {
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
                    if (m.isToolError()) cur.errors++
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
    return segs.map { Segment(it.start, it.main.toList(), it.process.toList(), it.tools, it.thinking, it.errors, it.running) }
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
    val parts = listOf(
        if (seg.thinking > 0) tr("思考 ${seg.thinking} 次", "${seg.thinking} thoughts") else "",
        if (seg.tools > 0) tr("${seg.tools} 步", "${seg.tools} steps") else "",
    ).filter { it.isNotEmpty() }
    return if (parts.isEmpty()) tr("没有过程", "No process") else parts.joinToString(" · ")
}

fun segmentEdits(msgs: List<DevMsg>, seg: Segment): List<String> {
    val out = mutableListOf<String>()
    val seen = LinkedHashSet<String>()
    fun add(raw: String) {
        val s = raw.trim()
        if (s.isNotEmpty() && !s.startsWith("{") && seen.add(s)) out += s
    }
    for (i in seg.process) {
        val m = msgs.getOrNull(i) ?: continue
        if (m.role != "tool" || m.isToolError()) continue
        val name = m.name.orEmpty()
        if (EDIT_TOOL_RE.matches(name)) add(m.text.lineSequence().firstOrNull().orEmpty())
        else if (name == CODEX_EDIT_TOOL) {
            for (line in m.text.lineSequence()) add(line.replace(EDIT_PREFIX_RE, ""))
        }
    }
    return out
}

fun segmentDurationMs(seg: Segment, msgs: List<DevMsg>): Long {
    val maxIdx = (seg.main + seg.process).maxOrNull() ?: return 0L
    val a = msgs.getOrNull(seg.start)?.ts?.takeIf { it.isNotEmpty() }?.let { ai.ownward.app.data.epochMsOf(JsonPrimitive(it)) } ?: 0L
    val b = msgs.getOrNull(maxIdx)?.ts?.takeIf { it.isNotEmpty() }?.let { ai.ownward.app.data.epochMsOf(JsonPrimitive(it)) } ?: 0L
    val ms = if (a > 0L && b > 0L) b - a else 0L
    return if (ms >= 1000L) ms else 0L
}

fun segmentSummary(seg: Segment, msgs: List<DevMsg>): SegmentSummary = SegmentSummary(
    thinking = seg.thinking,
    tools = seg.tools,
    edits = segmentEdits(msgs, seg).size,
    durationMs = segmentDurationMs(seg, msgs),
    errors = seg.errors,
    processCount = seg.process.size,
)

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
