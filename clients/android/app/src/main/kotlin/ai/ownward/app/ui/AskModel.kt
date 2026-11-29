package ai.ownward.app.ui

import ai.ownward.app.data.AskUserPick
import ai.ownward.app.data.AskUserQuestion
import ai.ownward.app.data.AssistantAskUser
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
fun assistantAnswerBody(text: String, clientMutationId: String, askId: String, picks: List<AskUserPick>): JsonObject = buildJsonObject {
    put("text", JsonPrimitive(text))
    put("clientMutationId", JsonPrimitive(clientMutationId))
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
