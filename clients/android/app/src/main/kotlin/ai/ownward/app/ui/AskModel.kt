package ai.ownward.app.ui

import ai.ownward.app.data.AskUserAnswer
import ai.ownward.app.data.AskUserPick
import ai.ownward.app.data.AskUserQuestion
import ai.ownward.app.data.AssistantAskUser
import ai.ownward.app.data.DevMsg
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject

// ask_user 卡的纯逻辑（不碰 Compose，AskModelTest 直接测）：一开始选上什么、点一下怎么变、能不能提交、发给主助手的那句话。
// web/src/assistant/ask-model.ts 的移动端同口径实现，预期表对应 ask-model.test.ts（SELF.md 规则 12）。
// 卡还在不在等你（askWaiting）在 AssistantModel.kt，块状态要用。

/** 一开始选上什么：推荐项（多数时候直接点提交就行）；单选题只取第一个推荐 */
fun askInitialPicks(card: AssistantAskUser): Map<String, List<String>> =
    card.questions.associate { q ->
        val rec = q.options.filter { it.recommended }.map { it.label }
        q.id to if (q.multiSelect) rec else rec.take(1)
    }

/** 点了一个选项：单选换成它，多选开关它（按卡上的顺序排） */
fun askToggle(q: AskUserQuestion, cur: List<String>, label: String): List<String> {
    if (!q.multiSelect) return listOf(label)
    val on = cur.toMutableSet()
    if (!on.remove(label)) on.add(label)
    return q.options.map { it.label }.filter { it in on }
}

/** 每题都选了至少一个才能提交 */
fun askComplete(card: AssistantAskUser, picks: Map<String, List<String>>): Boolean =
    card.questions.all { picks[it.id].orEmpty().isNotEmpty() }

/** 提交给服务端的 picks（只带选了的题，按卡上题的顺序） */
fun askPickList(card: AssistantAskUser, picks: Map<String, List<String>>): List<AskUserPick> =
    card.questions.filter { picks[it.id].orEmpty().isNotEmpty() }.map { AskUserPick(it.id, picks[it.id].orEmpty()) }

/** 发给主助手的那句话：结构化的「问题 → 选择」列表（服务端会按 picks 重新生成，但要带）。sep：中文「、」，英文「, 」 */
fun askAnswerText(card: AssistantAskUser, picks: List<AskUserPick>, sep: String = tr("、", ", ")): String {
    val lines = mutableListOf(tr("我的选择：", "My choices:"))
    card.questions.forEachIndexed { i, q ->
        val l = picks.firstOrNull { it.id == q.id }?.labels.orEmpty()
        lines += "${i + 1}. ${q.question} → " + if (l.isNotEmpty()) l.joinToString(sep) else tr("没选，按默认", "Not chosen, go with the default")
    }
    return lines.joinToString("\n")
}

/** 卡上显示选了什么：答过的按服务端投影的 answer，没答的按本地选的 */
fun askShownPicks(card: AssistantAskUser, local: Map<String, List<String>>): Map<String, List<String>> =
    card.answer?.picks?.associate { it.id to it.labels } ?: local

/** 卡上「提交」的 body（与 web AssistantView answer 同形；单测逐字断言）：{text, clientMutationId, answers:{askId, picks}} */
fun assistantAnswerBody(text: String, clientMutationId: String, askId: String, picks: List<AskUserPick>, threadId: String? = null): JsonObject = buildJsonObject {
    put("text", JsonPrimitive(text))
    put("clientMutationId", JsonPrimitive(clientMutationId))
    if (!threadId.isNullOrBlank()) put("threadId", JsonPrimitive(threadId))
    put("answers", buildJsonObject {
        put("askId", JsonPrimitive(askId))
        put("picks", JsonArray(picks.map { p -> buildJsonObject { put("id", JsonPrimitive(p.id)); put("labels", JsonArray(p.labels.map(::JsonPrimitive))) } }))
    })
}

/** 服务端回「这张卡已经答过了」也算成功（幂等：答过的卡再交回原来那句） */
const val ASK_ALREADY_ANSWERED = "这张卡已经答过了"

/** 同一张卡的「提交」共用一个 clientMutationId：没回包再点一次复用，成功才删（web answerIds 同口径） */
/** 选了一半的卡：LazyColumn 里滚出屏幕的项会被回收、remember 跟着丢（评审 M），选择和「已提交」放在页面以外，
 *  进程内按卡 id 记（和 iOS AssistantStore.askPicks 同一个用意）。提交成功、或服务端已有 answer 后不再读它 */
object AskDrafts {
    private val picks = HashMap<String, Map<String, List<String>>>()
    private val sent = HashSet<String>()
    @Synchronized fun picks(askId: String): Map<String, List<String>>? = picks[askId]
    @Synchronized fun setPicks(askId: String, p: Map<String, List<String>>) { picks[askId] = p }
    @Synchronized fun isSent(askId: String): Boolean = askId in sent
    @Synchronized fun markSent(askId: String) { sent += askId; picks.remove(askId) }
}

object AskMutationIds {
    private val ids = HashMap<String, String>()
    @Synchronized fun take(askId: String): String = ids.getOrPut(askId) { "m-" + java.util.UUID.randomUUID() }
    @Synchronized fun done(askId: String) { ids.remove(askId) }
}

// ---- 会话内结构化提问卡（AskUserQuestion / ask_question，与 web split.ts + ask-model.ts 同口径） ----

private val BG_DONE_RE = Regex("后台任务 \\S+ → (completed|success|succeeded|done)(?![\\w-])")
private val LEGACY_FAIL_PREFIX_RE = Regex("^(⚠️|⛔|⌛)")
private val LEGACY_FAIL_BODY_RE = Regex("本轮失败|进程退出 \\(code -?\\d+\\)")
private val DEFAULT_NONE_ANSWERS = setOf("没选，按默认", "Not chosen, go with the default")
private val MULTI_SEPS = listOf("、", ", ")

fun isAskToolMsg(msg: DevMsg): Boolean =
    msg.role == "tool" && (msg.name == "AskUserQuestion" || msg.name == "ask_question")

private fun isFailureSystemMsg(m: DevMsg): Boolean {
    if (m.role != "system" || BG_DONE_RE.containsMatchIn(m.text)) return false
    if (m.name == "error") return true
    if (m.name.isNullOrEmpty()) {
        return LEGACY_FAIL_PREFIX_RE.containsMatchIn(m.text) || LEGACY_FAIL_BODY_RE.containsMatchIn(m.text)
    }
    return false
}

/** 某条 user 消息是否在产生任何进展前就被直接拒绝/报错（例如 agy pending question 拒收图片、撞锁、限流）：
 *  这类失败的 user 轮次并未被 agent 消费，不应把前面的提问卡误标为「已回答」。 */
private fun isRejectedUserTurn(msgs: List<DevMsg>, userIndex: Int): Boolean {
    var hasProgress = false
    var hasFailure = false
    for (k in (userIndex + 1) until msgs.size) {
        val next = msgs[k]
        if (next.role == "user") break
        if ((next.role == "assistant" && next.text.isNotBlank()) || next.role == "thinking" || next.role == "tool") {
            hasProgress = true
        } else if (isFailureSystemMsg(next)) {
            hasFailure = true
        }
    }
    return !hasProgress && hasFailure
}

data class SessionAskResolution(val kind: String, val msg: DevMsg) // kind = "user" | "progress"

/** 找出会话流中 askIndex 之后真正答复了该提问卡的消息（有效 user 消息或同轮后续 assistant/tool 进展）；
 *  会跳过未产生任何进展就报错的失败 user 轮次，避免提问卡被误锁为已答。 */
fun findSessionAskResolution(msgs: List<DevMsg>, askIndex: Int): SessionAskResolution? {
    if (askIndex !in msgs.indices) return null
    for (j in (askIndex + 1) until msgs.size) {
        val m = msgs[j]
        if (m.role != "user") continue
        if (isRejectedUserTurn(msgs, j)) continue
        return SessionAskResolution("user", m)
    }
    for (j in (askIndex + 1) until msgs.size) {
        val m = msgs[j]
        if (m.role == "assistant" && m.text.isNotBlank()) return SessionAskResolution("progress", m)
        if (m.role == "tool" && m.name != "AskUserQuestion" && m.name != "ask_question" && m.name != "image") {
            return SessionAskResolution("progress", m)
        }
    }
    return null
}

private fun matchMultiLabels(raw: String, labels: List<String>): List<String>? {
    val memo = HashMap<Int, List<String>?>()
    fun dfs(pos: Int, used: Set<String>): List<String>? {
        if (pos == raw.length) return emptyList()
        if (used.isEmpty() && pos in memo) return memo[pos]
        for (label in labels) {
            if (label in used || !raw.startsWith(label, pos)) continue
            val next = pos + label.length
            if (next == raw.length) return listOf(label)
            for (sep in MULTI_SEPS) {
                if (!raw.startsWith(sep, next)) continue
                val rest = dfs(next + sep.length, used + label)
                if (rest != null) return listOf(label) + rest
            }
        }
        if (used.isEmpty()) memo[pos] = null
        return null
    }
    val matched = dfs(0, emptySet())
    if (matched.isNullOrEmpty()) return null
    val on = matched.toSet()
    return labels.filter { it in on }
}

/** 从下一条用户消息还原问题卡的点选结果（若用户在输入框自由打字作答则返回 null） */
fun parseAskPicksFromText(card: AssistantAskUser, text: String): List<AskUserPick>? {
    val lines = text.trim().split(Regex("\\r?\\n")).map { it.trim() }.filter { it.isNotEmpty() }
    if (lines.size < 2) return null
    if (lines[0] != "我的选择：" && lines[0] != "My choices:") return null
    val bodyLines = lines.drop(1)
    if (bodyLines.size != card.questions.size) return null

    val picks = mutableListOf<AskUserPick>()
    card.questions.forEachIndexed { i, q ->
        val prefix = "${i + 1}. ${q.question} → "
        val line = bodyLines[i]
        if (!line.startsWith(prefix)) return null
        val rhs = line.removePrefix(prefix).trim()
        if (rhs in DEFAULT_NONE_ANSWERS) return@forEachIndexed
        val optionLabels = q.options.map { it.label }
        if (!q.multiSelect) {
            if (rhs !in optionLabels) return null
            picks += AskUserPick(q.id, listOf(rhs))
        } else {
            val matched = matchMultiLabels(rhs, optionLabels) ?: return null
            picks += AskUserPick(q.id, matched)
        }
    }
    return picks
}

/** 推导会话流中某张问题卡是否已作答（web ask-model.ts resolveSessionAskAnswer 同口径） */
fun resolveSessionAskAnswer(card: AssistantAskUser, msgs: List<DevMsg>, askIndex: Int): AskUserAnswer? {
    if (card.answer != null) return card.answer
    val res = findSessionAskResolution(msgs, askIndex) ?: return null
    if (res.kind == "user") {
        val parsed = parseAskPicksFromText(card, res.msg.text)
        return if (parsed != null) AskUserAnswer(ts = res.msg.ts, picks = parsed)
        else AskUserAnswer(ts = res.msg.ts, picks = emptyList(), freeform = true)
    }
    return AskUserAnswer(ts = res.msg.ts, picks = emptyList(), freeform = true)
}
