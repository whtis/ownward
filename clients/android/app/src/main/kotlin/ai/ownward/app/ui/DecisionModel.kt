package ai.ownward.app.ui

import ai.ownward.app.data.Decision
import ai.ownward.app.data.PendingPerm
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put

// 审批 / 提问卡与档位的纯逻辑，不碰 Compose（DecisionModelTest 直接测）。
// 这是 web/src/work/decision-model.ts 的移动端同口径实现：三端各一份，就用同一张预期表
// （web/src/work/decision-model.test.ts ↔ DecisionModelTest.kt ↔ ios OwnwardTests/DecisionModelTests.swift，SELF.md 规则 12）。
// 作答走 POST /api/decisions/:id（规则 13）；pending 没有 decisionId（还没被判、宽限后露出来的）才回退旧 /api/dev/decision。

/* ---------------- 卡片状态机 ---------------- */
/** Idle：等你点；Submitting：请求在路上（按钮锁住）；Settled：答过了，灰着等轮询把它收走；Error：没答上，原因摆出来、可以再点 */
sealed class CardPhase {
    object Idle : CardPhase()
    data class Submitting(val choice: String) : CardPhase()
    data class Settled(val choice: String, val by: String, val at: String, val via: String? = null, val answer: String? = null) : CardPhase()
    data class Error(val msg: String) : CardPhase()
}

sealed class CardEvent {
    data class Submit(val choice: String) : CardEvent()
    /** 2xx：服务端确认这一答落到了 Decision 上 */
    data class Ok(val decision: Decision?, val at: String) : CardEvent()
    /** 失败：status + errorCode + 服务端 msg；409 DECISION_ALREADY_SETTLED 带当时那条 decision */
    data class Fail(val status: Int, val errorCode: String?, val msg: String, val decision: Decision?, val at: String) : CardEvent()
}

fun nextPhase(cur: CardPhase, ev: CardEvent): CardPhase {
    if (ev is CardEvent.Submit) return if (cur is CardPhase.Submitting || cur is CardPhase.Settled) cur else CardPhase.Submitting(ev.choice)
    if (cur !is CardPhase.Submitting) return cur // 迟到的回包不改状态
    return when (ev) {
        is CardEvent.Ok -> {
            val o = ev.decision?.outcome
            CardPhase.Settled(o?.choice?.ifBlank { null } ?: cur.choice, "you", o?.at?.ifBlank { null } ?: ev.at, answer = o?.answer?.ifBlank { null })
        }
        is CardEvent.Fail -> {
            // 已在别处答过（飞书 / 网页 / 策略 / 超时）：不是错误，照那条 decision 显示
            if (ev.status == 409 && ev.errorCode == "DECISION_ALREADY_SETTLED") {
                val o = ev.decision?.outcome
                CardPhase.Settled(o?.choice?.ifBlank { null } ?: "deny", "elsewhere", o?.at?.ifBlank { null } ?: ev.at,
                    via = o?.via?.ifBlank { null }, answer = o?.answer?.ifBlank { null })
            } else CardPhase.Error(ev.msg.ifBlank { if (ev.status != 0) "${ev.status}" else tr("没答上", "Not answered") })
        }
        is CardEvent.Submit -> cur
    }
}

/** 卡上的灰态一句：「已允许 · 你 · 刚刚」/「已在别处处理（飞书） · 已拒绝 · 3m 前」 */
fun settledText(p: CardPhase.Settled, age: String): String {
    val what = when (p.choice) { "allow" -> tr("已允许", "Allowed"); "answer" -> tr("已回答", "Answered"); else -> tr("已拒绝", "Denied") }
    if (p.by == "you") return listOf(what, tr("你", "you"), age).filter { it.isNotEmpty() }.joinToString(" · ")
    val where = when (p.via) { "lark" -> tr("飞书", "Lark"); "mobile" -> tr("手机", "phone"); "web" -> tr("网页", "web"); else -> tr("飞书 / 手机", "Lark / phone") }
    return listOf(tr("已在别处处理（$where）", "Handled elsewhere ($where)"), what, age).filter { it.isNotEmpty() }.joinToString(" · ")
}

/* ---------------- 类别与内容 ---------------- */
fun pendingKind(p: PendingPerm): String = when {
    p.kind == "signoff" -> "signoff"
    p.kind == "question" || p.toolName == "AskUserQuestion" -> "question"
    p.kind == "bash" || p.toolName == "Bash" -> "bash"
    else -> "tool"
}

data class SignoffView(val title: String, val summary: String, val options: List<AskOption>, val gate: String?)

/** 拍板（signoff / 交付放行卡）的展示内容：brief = 标题、question = 摘要/理由（与标题重复则不复读）、options = 全部可选项 */
fun signoffOf(p: PendingPerm): SignoffView {
    val title = p.brief.trim().ifEmpty { tr("待拍板事项", "Item awaiting sign-off") }
    val rawSummary = p.question?.trim().orEmpty()
    val summary = if (rawSummary == title) "" else rawSummary
    val options = p.options.orEmpty().map { AskOption(it.label, it.description) }.filter { it.label.isNotEmpty() }.take(20)
    return SignoffView(title, summary, options, p.gate)
}

/** evolve 门的第一个选项（「上线」）提示会合并代码并重启 daemon（与 web DecisionKeys 同口径） */
fun signoffNeedsConfirm(gate: String?, option: String, options: List<AskOption>): Boolean =
    gate == "evolve" && option.isNotEmpty() && options.firstOrNull()?.label == option

fun signoffConfirmMessage(gate: String?): String? =
    if (gate == "evolve") tr("上线会合并代码并重启 daemon，请再次确认", "Shipping merges code and restarts the daemon. Please double-check.") else null

data class QuestionView(val question: String, val options: List<AskOption>, val multiSelect: Boolean)

/** 提问的内容：优先读 Decision 投影的 question / options / multiSelect；老形状（input.questions[0]）兜底 */
fun questionOf(p: PendingPerm): QuestionView {
    val q0 = runCatching { (p.input as? JsonObject)?.get("questions")?.jsonArray?.firstOrNull()?.jsonObject }.getOrNull()
    val legacy = runCatching {
        q0?.get("options")?.jsonArray?.map {
            val o = it.jsonObject
            AskOption(o["label"]?.jsonPrimitive?.content ?: "", o["description"]?.jsonPrimitive?.content ?: "")
        }
    }.getOrNull() ?: emptyList()
    val raw = if (!p.options.isNullOrEmpty()) p.options.map { AskOption(it.label, it.description) } else legacy
    val options = raw.filter { it.label.isNotEmpty() }.take(8)
    val q0Text = runCatching { q0?.get("question")?.jsonPrimitive?.content }.getOrNull()
    val question = (p.question?.ifBlank { null } ?: q0Text?.ifBlank { null } ?: p.brief).trim().ifEmpty { tr("agent 有问题要问", "The agent has a question") }
    val q0Multi = runCatching { q0?.get("multiSelect")?.jsonPrimitive?.content == "true" }.getOrDefault(false)
    return QuestionView(question, options, p.multiSelect == true || q0Multi)
}

/** 多选的答案：按勾选的先后用「、」连起来（web DecisionCard 同款） */
fun multiAnswer(picked: List<String>): String = picked.joinToString("、")

/** 「为什么问你」：策略给的理由；策略没开 / 提问时没有 */
fun policyWhy(p: PendingPerm): String = p.policy?.why?.trim().orEmpty()

/* ---------------- 「记住…」 ---------------- */
data class RememberOption(val value: String, val label: String, val disabled: Boolean, val why: String? = null)

/**
 * rememberLimit → 四项。none：只能「只这一次」（提问 / 策略本来就放行 / 归纳不出规则键）；
 * session：高危命令只能记到本任务；any：三档都行。禁用的项带原因。
 */
fun rememberOptions(limit: String?): List<RememberOption> {
    val l = limit ?: "none"
    val noneWhy = tr("这一类记不住，请按次确认", "This request cannot be remembered; confirm each time")
    val riskWhy = tr("高危命令只能记到本任务：2 小时 / 总是会替以后所有会话放行它", "High-risk commands can only be remembered for this task: 2 hours / always would allow it for every future session")
    val wideWhy = when (l) { "none" -> noneWhy; "session" -> riskWhy; else -> null }
    return listOf(
        RememberOption("", tr("只这一次", "Just this once"), false),
        RememberOption("session", tr("记住：本任务", "Remember: this task"), l == "none", if (l == "none") noneWhy else null),
        RememberOption("window", tr("记住：2 小时内", "Remember: for 2 hours"), l != "any", wideWhy),
        RememberOption("global", tr("记住：总是允许", "Remember: always allow"), l != "any", wideWhy),
    )
}

/** POST /api/decisions/:id 的 body（web decideBody 同口径）。remember 只跟 allow（只这一次 = null）；deny 的理由放 answer；空理由不带 */
fun decideBody(choice: String, answer: String = "", remember: String = ""): JsonObject {
    val a = answer.trim()
    return buildJsonObject {
        put("choice", choice)
        if (choice == "allow") put("remember", if (remember.isNotEmpty()) JsonPrimitive(remember) else kotlinx.serialization.json.JsonNull)
        else if (a.isNotEmpty()) put("answer", a)
    }
}

/* ---------------- 档位 ---------------- */
data class ApprovalModeInfo(val mode: String, val label: String, val explain: String)

val APPROVAL_MODES = listOf(
    ApprovalModeInfo("ask", tr("策略自动", "Policy decides"), tr("逐条判断：策略能答的自动答（读文件、跑测试这类），其余问你；「记住」过的规则也生效。", "Case by case: the policy answers what it can (reading files, running tests and the like) and asks you about the rest; remembered rules apply too.")),
    ApprovalModeInfo("never", tr("全部问我", "Ask me everything"), tr("每条都问你：策略只给意见（卡上照写为什么），记住的规则也不生效。", "Every request asks you: the policy only advises (the card still says why), and remembered rules don't apply.")),
    ApprovalModeInfo("all-access", tr("全部放行", "Allow everything"), tr("agent 执行命令、改文件、联网都不再逐条询问（等同派发时选 bypass），正在等的审批也会一并放行。", "The agent runs commands, edits files and goes online without asking (same as bypass at dispatch); pending approvals are allowed too.")),
)

fun modeLabel(m: String?): String = APPROVAL_MODES.firstOrNull { it.mode == m }?.label ?: APPROVAL_MODES[0].label

/** 只有全部放行画红色（会话头的档位胶囊） */
fun modeIsDanger(m: String?): Boolean = m == "all-access"

data class ModeAvailability(val can: Boolean, val why: String, val allAccess: Boolean, val allWhy: String)

/** 能不能在会话里切档：只有 Runner 的 claude / codebuddy 会话；全部放行还要 allowFullAccess（已经放开的总能切回） */
fun modeAvailability(providerId: String?, operability: String?, fullAccess: Boolean, allowFullAccess: Boolean): ModeAvailability {
    val engine = providerId == "claude" || providerId == "codebuddy" || providerId == "agy"
    if (!engine) return ModeAvailability(false, tr("只有 Claude / CodeBuddy / Antigravity 会话有审批档位（Codex 用沙箱开关）", "Only Claude / CodeBuddy / Antigravity sessions have approval modes (Codex uses its sandbox switch)"), false, "")
    if (operability != "active") return ModeAvailability(false, tr("会话不在运行器里（只读 / 旁观），切不了档位", "The session isn't in the runner (read-only / observing), so the mode can't change"), false, "")
    val all = fullAccess || allowFullAccess
    return ModeAvailability(true, "", all, if (all) "" else tr("配置里没开 architecture.allowFullAccess，不能全部放行", "architecture.allowFullAccess is off in the config, so Allow everything is unavailable"))
}

/** SSE `decision` 的 payload 是不是这个会话的（会话页据此立刻刷新）：taskId 或 sessionId 对上即可；解不出就不算 */
fun decisionConcerns(data: String, taskId: String): Boolean = runCatching {
    val d = ai.ownward.app.data.AppJson.decodeFromString<Decision>(data)
    d.taskId == taskId || d.sessionId == taskId
}.getOrDefault(false)

/** 失败体里的 decision（409 DECISION_ALREADY_SETTLED 带当时那条）；解不出是 null */
fun decisionFromErrorBody(body: String): Decision? =
    runCatching { ai.ownward.app.data.AppJson.decodeFromString<ai.ownward.app.data.DecideResult>(body).decision }.getOrNull()

/* ---------------- 胶囊条（全局「等你审批」条） ---------------- */
/**
 * 胶囊条上的「批准」能不能一键点：只给策略判 ask、rememberLimit=any、还在等、不是提问且不是高危的工具 / Bash。
 * 高危 = Decision.risky == true（服务端一处算，与桌面请求坞「高危」芯片同源：git push 这类 rememberLimit=any 也可能是高危），
 * 或 rememberLimit == session；risky 缺失（老 daemon）退回只看 rememberLimit。
 * 高危的点了只打开卡——必须看「为什么问你」再答。rememberLimit 不知道（null，会话没读到）按高危处理：宁可多点一下。
 * 用例表：DecisionModelTest「胶囊条一键批准」↔ iOS DecisionModelTests 同名一列（web 没有胶囊条，这列是移动端加的）。
 */
/** rememberLimit 取哪个：Decision 自带的（服务端 rememberLimitOf 一处算，2026-11 起）优先；老 daemon 不下发时才用会话 DTO 那条 */
fun effectiveRememberLimit(d: Decision, fromSession: String?): String? = d.rememberLimit ?: fromSession

fun quickApprovable(d: Decision, rememberLimit: String?): Boolean =
    d.risky != true && d.state == "pending" && d.kind != "question" && d.kind != "signoff" && d.subject.toolName != "AskUserQuestion" &&
        d.policy?.verdict == "ask" && rememberLimit == "any"

internal fun clipLine(s: String, n: Int): String {
    val v = s.replace(Regex("\\s+"), " ").trim()
    return if (v.length > n) v.substring(0, n) + "…" else v
}

/** 等你那一行：「需要你批准 Bash: git push …」「等你回答：…」「等你拍板：…」（web pendingSentence 同口径） */
fun pendingSentence(d: Decision?): String {
    if (d == null) return ""
    if (d.kind == "question") return tr("等你回答：", "Waiting for your answer: ") + clipLine(d.subject.question?.ifEmpty { null } ?: d.subject.brief, 40)
    if (d.kind == "signoff") return tr("等你拍板：", "Waiting for your sign-off: ") + clipLine(d.subject.brief.ifEmpty { null } ?: d.subject.question.orEmpty(), 40)
    val tool = d.subject.toolName.ifEmpty { tr("工具", "tool") }
    val what = if (d.kind == "bash") d.subject.command.orEmpty() else d.subject.brief.replaceFirst(Regex("^[^:]+:\\s*"), "")
    return tr("需要你批准 $tool", "Needs your approval: $tool") + if (what.isNotEmpty()) ": " + clipLine(what, 36) else ""
}

/** 胶囊条第一行：一条提问 / 一条拍板 / 一条审批 / N 条（与 iOS capsuleHeadline 同口径） */
fun capsuleHeadline(count: Int, kind: String): String = when {
    count == 1 && kind == "question" -> tr("agent 在等你回答", "The agent is waiting for your answer")
    count == 1 && kind == "signoff" -> tr("1 个等你拍板", "1 sign-off waiting")
    count == 1 -> tr("1 个等你审批", "1 approval waiting")
    else -> tr("$count 个等你处理", "$count waiting")
}

val BY_LABEL = linkedMapOf("policy" to tr("策略", "policy"), "rule" to tr("规则", "rule"), "human" to tr("你", "you"), "timeout" to tr("超时", "timeout"), "all-access" to tr("全部放行", "Allow everything"))

data class OutcomeText(val by: String, val what: String)

/** 已决定那一行：谁答的（策略 / 规则 / 你（非网页注明渠道）/ 超时）、答了什么（web outcomeText 同口径） */
fun outcomeText(d: Decision): OutcomeText {
    val o = d.outcome ?: return OutcomeText("", if (d.state == "expired") tr("已过期", "Expired") else "")
    val kept = when (o.remember) { "session" -> tr("（记住：本任务）", " (remembered: this task)"); "window" -> tr("（记住：2 小时）", " (remembered: 2 hours)"); "global" -> tr("（记住：总是）", " (remembered: always)"); else -> "" }
    val what = when {
        o.choice == "allow" -> tr("允许$kept", "Allowed$kept")
        o.choice == "answer" -> tr("回答：", "Answered: ") + clipLine(o.answer.orEmpty(), 30)
        !o.answer.isNullOrEmpty() -> tr("拒绝：", "Denied: ") + clipLine(o.answer, 30)
        else -> tr("拒绝", "Deny")
    }
    val via = if (o.by == "human" && !o.via.isNullOrEmpty() && o.via != "web") tr("（", " (") + when (o.via) { "lark" -> tr("飞书", "Lark"); "mobile" -> tr("手机", "phone"); else -> o.via } + tr("）", ")") else ""
    return OutcomeText((BY_LABEL[o.by] ?: o.by) + via, what)
}

/** 会话没读到时，从 Decision 本身拼一张卡（rememberLimit 用 Decision 自带的；老 daemon 不带 = 不知道，只能「只这一次」，最保守） */
fun decisionToPerm(d: Decision): PendingPerm = PendingPerm(
    requestId = d.requestId,
    toolName = d.subject.toolName,
    input = d.subject.command?.let { kotlinx.serialization.json.buildJsonObject { put("command", it) } },
    at = JsonPrimitive(d.requestedAt),
    brief = d.subject.brief,
    decisionId = d.id,
    kind = d.kind,
    policy = d.policy,
    rememberLimit = d.rememberLimit,
    question = d.subject.question,
    options = d.subject.options,
    multiSelect = d.subject.multiSelect,
    gate = d.gate,
)

/** 会话页底部请求坞的待处理队列：合并会话 DTO 的 pending[]（Runner 审批/提问）与该任务的 pending 拍板 Decision（signoff 不在会话 pending[] 里），按 decisionId/requestId 去重并按出现时间升序排 */
fun mergeTaskPending(sessionPending: List<PendingPerm>, decisions: List<Decision>, taskId: String): List<PendingPerm> {
    val out = sessionPending.toMutableList()
    val seenDecisionIds = sessionPending.mapNotNull { it.decisionId?.takeIf { id -> id.isNotEmpty() } }.toMutableSet()
    val seenRequestIds = sessionPending.map { it.requestId }.filter { it.isNotEmpty() }.toMutableSet()
    for (d in decisions) {
        if (d.state != "pending" || d.kind != "signoff") continue
        if (d.taskId != taskId && d.sessionId != taskId) continue
        if (d.id.isNotEmpty() && d.id in seenDecisionIds) continue
        if (d.requestId.isNotEmpty() && d.requestId in seenRequestIds) continue
        if (d.id.isNotEmpty()) seenDecisionIds += d.id
        if (d.requestId.isNotEmpty()) seenRequestIds += d.requestId
        out += decisionToPerm(d).copy(rememberLimit = "none")
    }
    return out.withIndex()
        .sortedWith(compareBy<IndexedValue<PendingPerm>> { if (it.value.atMs > 0L) it.value.atMs else Long.MAX_VALUE }.thenBy { it.index })
        .map { it.value }
}

/** SSE `decision` 对胶囊条的作用：pending 进条（新的才提醒一次）、decided / expired 出条 */
sealed class BarChange {
    data class Added(val d: Decision, val notify: Boolean) : BarChange()
    data class Removed(val id: String) : BarChange()
    object None : BarChange()
}

fun barChange(current: List<Decision>, notified: Set<String>, d: Decision): BarChange = when (d.state) {
    "pending" -> if (current.any { it.id == d.id }) BarChange.None else BarChange.Added(d, d.id !in notified)
    "decided", "expired" -> if (current.any { it.id == d.id }) BarChange.Removed(d.id) else BarChange.None
    else -> BarChange.None
}
