package ai.ownward.app.ui

import ai.ownward.app.data.Action
import ai.ownward.app.data.AttentionItem
import ai.ownward.app.data.Decision
import ai.ownward.app.data.GoalsSummary
import ai.ownward.app.data.StewardInfo
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

// 「今日」页的纯逻辑：web/src/today/model.ts 的移植，用例表与 web/src/today/model.test.ts 一一对应（TodayModelTest.kt）。
// 口径同 web：任务类的审批 / 提问 / 待上线（perm: / pipeline:）在工作页「等你」列，今日页不重复；审批只走胶囊条与工作页。

/* ---------------- 行动项 ---------------- */

/** 任务类：perm:<taskId>:<requestId>（Decision 承载）与 pipeline:<taskId>（待上线 / 流水线停下） */
fun isTaskClass(id: String): Boolean = id.startsWith("perm:") || id.startsWith("pipeline:")

/** V4 已移除旧 routines 引擎：遗留的 routine:* 行动项不再进入行动卡（草稿由 /api/report-drafts 承载） */
fun isLegacyRoutine(id: String): Boolean = id.startsWith("routine:")

/** pending 的拍板 Decision 背后的 Action id（web today/model.ts signoffActionIds 同口径）：已在请求坞/胶囊条承载，今日行动卡不重复摆 */
fun signoffActionIds(decisions: List<Decision>): Set<String> = buildSet {
    for (d in decisions) {
        if (d.state != "pending" || d.kind != "signoff") continue
        val id = d.actionId?.takeIf { it.isNotEmpty() }
            ?: d.requestId.takeIf { it.startsWith("action:") }?.removePrefix("action:")
        if (!id.isNullOrEmpty()) add(id)
    }
}

/** 「需要你处理」的行动项：open / snoozed、去掉任务类、旧 routine 与已桥接为拍板 Decision 的行动卡；approve 排前面，其余保持服务端顺序（sortedBy 稳定） */
fun todayActions(list: List<Action>, excluding: Set<String> = emptySet()): List<Action> =
    list.filter { (it.state == "open" || it.state == "snoozed") && !isTaskClass(it.id) && !isLegacyRoutine(it.id) && it.id !in excluding }
        .sortedBy { if (it.kind == "approve") 0 else 1 }

val KIND_LABEL = mapOf("reply" to tr("回复", "Reply"), "review" to "Review", "approve" to tr("审批", "Approvals"), "follow_up" to tr("跟进", "Follow up"), "decide" to tr("决定", "Decide"))

/** 单卡与批处理同一个接口：ids 优先，暂缓一律 2 小时（web actionStateBody 逐字同形） */
fun actionStateBody(id: String, state: String): JsonObject = buildJsonObject { put("id", id); put("state", state); put("snoozeMin", 120) }
fun actionStateBody(ids: List<String>, state: String): JsonObject =
    buildJsonObject { put("ids", buildJsonArray { ids.forEach { add(kotlinx.serialization.json.JsonPrimitive(it)) } }); put("state", state); put("snoozeMin", 120) }

/** 像是「出了问题、值得查一下根因」的行动项（同 src/actions.ts isInvestigable） */
fun investigable(a: Action): Boolean {
    if (a.source == "assistant") return false
    val text = "${a.title} ${a.reason}"
    return a.kind == "follow_up" || Regex("\\bCI\\b").containsMatchIn(text) || Regex("失败|crash", RegexOption.IGNORE_CASE).containsMatchIn(text)
}

/* ---------------- 预制草稿（Staged Actions） ---------------- */

private val STAGE_ERR = mapOf("llm_unavailable" to tr("模型暂时不可用", "The model is temporarily unavailable"), "context_unavailable" to tr("取不到上下文", "Couldn't get context"), "parse" to tr("模型输出解析失败", "Couldn't parse the model output"), "budget" to tr("今日预制额度已用完", "Today's drafting quota is used up"))
fun stageErr(code: String?): String = STAGE_ERR[code.orEmpty()] ?: code?.ifEmpty { null } ?: tr("未知原因", "unknown reason")

/** tone："" | accent | warn | bad；toggle = 能展开看草稿 */
data class StageBadge(val tone: String, val text: String, val title: String, val toggle: Boolean)

fun stageBadge(a: Action): StageBadge? {
    val st = a.stage ?: return null
    return when (st.status) {
        "ready" -> StageBadge("accent", tr("草稿就绪", "Draft ready"), tr("展开草稿", "Expand draft"), true)
        "stale" -> StageBadge("warn", tr("草稿已更新", "Draft updated"), tr("草稿生成后又有新消息，发送前留意；可重新生成", "New messages arrived after the draft was made; check before sending, or regenerate"), true)
        "running" -> StageBadge("", tr("预制中…", "Drafting…"), "", false)
        "queued" -> StageBadge("", tr("待预制", "Waiting to draft"), if (!st.error.isNullOrEmpty()) stageErr(st.error) else "", false)
        "failed" -> StageBadge("bad", tr("预制失败", "Drafting failed"), tr("预制失败：", "Drafting failed: ") + stageErr(st.error), false)
        else -> null
    }
}

/** 卡上折叠态的一行预览：只有就绪 / 已更新才给 */
fun stagePreview(a: Action): String {
    val st = a.stage ?: return ""
    return if (!st.preview.isNullOrEmpty() && (st.status == "ready" || st.status == "stale")) st.preview else ""
}

data class MailRefId(val id: String, val account: String? = null)

/** mail_id 可写成 `<账号邮箱>:<id>`（同 src/staging.ts parseMailRef） */
fun mailRef(a: Action): MailRefId? {
    val s = a.ref.mail_id.orEmpty().trim()
    if (s.isEmpty()) return null
    val i = s.lastIndexOf(':')
    return if (i > 0) MailRefId(s.substring(i + 1), s.substring(0, i)) else MailRefId(s)
}

sealed class SendPlan {
    object Copy : SendPlan()
    data class Mail(val id: String, val account: String? = null, val resolveAfter: Boolean = true) : SendPlan()
    data class Lark(val chatId: String, val resolveAfter: Boolean) : SendPlan()
    data class None(val why: String) : SendPlan()
}

/** 草稿怎么发：review_brief 只复制；Gmail 回邮件；其余回飞书会话；缺 id 不能发（按钮禁用并说明） */
fun stageSendPlan(a: Action, artKind: String? = null): SendPlan {
    if ((artKind?.ifEmpty { null } ?: a.stage?.kind) == "review_brief") return SendPlan.Copy
    if (a.source == "gmail") return mailRef(a)?.let { SendPlan.Mail(it.id, it.account) } ?: SendPlan.None(tr("缺邮件 id，无法直接发送", "Missing the email id; can't send directly"))
    val chat = a.ref.chat_id?.ifEmpty { null } ?: return SendPlan.None(tr("缺会话 id，无法直接发送", "Missing the chat id; can't send directly"))
    // /api/lark/send 只收 lark:<chat_id> 这一种 id 的行动项；别的 id 形态发完要自己补一刀 resolved
    return SendPlan.Lark(chat, resolveAfter = a.id != "lark:$chat")
}

/** 与原稿一致算「原样采用」，否则算「改过」——预制质量的反馈信号 */
fun stageOutcome(text: String, body: String): String = if (text.trim() == body.trim()) "sent_as_is" else "edited"

/* ---------------- 页头 ---------------- */

/** 问候按 daemon 时区的钟点（hour 由调用方按 /api/state.timezone 算好传进来） */
fun hello(hour: Int): String = when {
    hour < 5 -> tr("夜深了", "Up late")
    hour < 11 -> tr("早上好", "Good morning")
    hour < 14 -> tr("中午好", "Good afternoon")
    hour < 18 -> tr("下午好", "Good afternoon")
    else -> tr("晚上好", "Good evening")
}

/** 页头「N 件待办」：与 web TodayPage「需要你处理」旁的计数同一口径 = 行动项 + 运行关注 + 待审草稿 */
fun todayPendingCount(actions: List<Action>, attention: List<AttentionItem>, pendingDrafts: Int = 0): Int =
    todayActions(actions).size + attention.size + maxOf(0, pendingDrafts)

fun hourIn(nowMs: Long, timezone: String?): Int {
    val zone = runCatching { timezone?.takeIf { it.isNotBlank() }?.let { java.time.ZoneId.of(it) } }.getOrNull() ?: java.time.ZoneId.systemDefault()
    return java.time.Instant.ofEpochMilli(nowMs).atZone(zone).hour
}

/* ---------------- 本周目标 / 项目健康 ---------------- */

data class GoalsWeek(val week: String, val done: Int, val total: Int)
fun goalsWeek(s: GoalsSummary): GoalsWeek = GoalsWeek(s.week, s.goals.count { it.done }, s.goals.size)

const val HEALTH_SHOW = 6
fun stewardActive(s: StewardInfo): Boolean = s.presence == "busy" || s.openActionCount > 0 || (s.gitDirty && !s.staleLog)
fun stewardStatus(s: StewardInfo): String = when {
    s.presence == "busy" -> "running"
    stewardActive(s) -> "attention"
    s.gitDirty || s.staleLog -> "dormant"
    else -> "ok"
}

/** 每段单独一条（{0} 留给数字） */
fun stewardParts(s: StewardInfo): List<Pair<String, Int>> = buildList {
    if (s.runningTaskCount > 0) add(tr("{0} 个任务进行中", "{0} tasks running") to s.runningTaskCount)
    if (s.openActionCount > 0) add(tr("{0} 件待办行动", "{0} open actions") to s.openActionCount)
    if (s.gitDirty) add(tr("{0} 个未提交改动", "{0} uncommitted changes") to (if (s.changes > 0) s.changes else 1))
    if (s.staleLog && s.daysSinceLog != null) add(tr("{0} 天没写日志", "{0} days without a log") to s.daysSinceLog)
}

data class HealthSplit(val shown: List<StewardInfo>, val rest: List<StewardInfo>, val active: Int)
/** 前排只放活跃的（最多 6），其余按 没挤进前排的活跃 → 有旧改动 → 日志旧 → 正常 收进「+N」 */
fun healthSplit(list: List<StewardInfo>): HealthSplit {
    val active = list.filter(::stewardActive)
    fun rank(s: StewardInfo) = if (stewardActive(s)) 0 else if (s.gitDirty) 1 else if (s.staleLog) 2 else 3
    val rest = (active.drop(HEALTH_SHOW) + list.filter { !stewardActive(it) }).sortedBy(::rank)
    return HealthSplit(active.take(HEALTH_SHOW), rest, active.size)
}
