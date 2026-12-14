package ai.ownward.app.ui

import ai.ownward.app.data.DevMsg
import ai.ownward.app.data.WorkItem
import kotlinx.serialization.json.JsonPrimitive

// 一件事页（结论 / 对话 / 过程）的纯逻辑，不碰 Compose（ItemModelTest 直接测）。

/* ---------------- 头部 ---------------- */
/** 头部第二行：谁 · 任务号 · 开始时间（MM/dd HH:mm，按 daemon 时区） */
fun itemHeadSub(card: WorkItem?, taskId: String, startedAt: String?, timezone: String?): String {
    val who = card?.let { whoName(it) }.orEmpty()
    val at = startedAt?.let { s ->
        val ms = ai.ownward.app.data.epochMsOf(JsonPrimitive(s))
        if (ms <= 0) "" else {
            val zone = runCatching { timezone?.takeIf { it.isNotBlank() }?.let { java.time.ZoneId.of(it) } }.getOrNull() ?: java.time.ZoneId.systemDefault()
            java.time.format.DateTimeFormatter.ofPattern("MM/dd HH:mm").withZone(zone).format(java.time.Instant.ofEpochMilli(ms))
        }
    }.orEmpty()
    return listOf(who, taskId, at).filter { it.isNotEmpty() }.joinToString(" · ")
}

/** 一件事的卡 id：线程卡是 `<taskId>#<n>`，其余就是任务 id */
fun itemCardId(taskId: String, threadIndex: Int?): String = if (threadIndex != null) "$taskId#$threadIndex" else taskId

/** 用时（web time.ts durationText 同口径）：不到 1 秒不写 */
fun durationText(ms: Long): String {
    if (ms < 1000) return ""
    val sec = Math.round(ms / 1000.0)
    return when {
        sec < 60 -> tr("$sec 秒", "$sec s")
        sec < 3600 -> tr("${Math.round(sec / 60.0)} 分钟", "${Math.round(sec / 60.0)} min")
        else -> tr("${sec / 3600} 小时 ${Math.round((sec % 3600) / 60.0)} 分", "${sec / 3600} h ${Math.round((sec % 3600) / 60.0)} min")
    }
}

/** 线程卡的结论：这一问最后一条 assistant 回复 */
fun threadAnswer(msgs: List<ai.ownward.app.data.WorkThreadMsg>): String = msgs.lastOrNull { it.role == "assistant" && it.text.isNotBlank() }?.text.orEmpty()

private val REPORT_CLIP_SUFFIX = Regex("\\n…（原文共 \\d+ 字[^）]*）$")
private val MEMO_TAIL = Regex("\\n[#*\\s]*值得记住的[\\s\\S]*$")

/** 任务的结论正文：当 assistant 台账的 report 只是 item.final 的截断前缀（4000 / 6000 字上限）时，
 *  改用完整的 item.final（去掉末尾的「值得记住的」段落），避免安卓结论页显示不全。 */
fun conclusionText(report: String, finalText: String): String {
    val rep = report.trim()
    val fin = finalText.trim()
    if (rep.isEmpty()) return fin
    if (fin.isEmpty()) return rep
    val finBody = fin.replace(MEMO_TAIL, "").trim().ifEmpty { fin }
    val repCore = rep.replace(REPORT_CLIP_SUFFIX, "").removeSuffix("…").trimEnd()
    if (repCore.isNotEmpty() && finBody.length > repCore.length && (finBody.startsWith(rep) || finBody.startsWith(repCore))) {
        return finBody
    }
    return rep
}

/* ---------------- 过程：一次一轮 ---------------- */
/**
 * 一轮 = 一条 user 消息到下一条 user 之前；第一条 user 之前的（系统提示、角色记忆）单独一轮「开场」，n=0；其余 n 从 1 数。
 * from = 这一轮在 msgs 里的起点下标（含 user 那条），msgs = 这一轮里除 user 以外的过程（工具 / 思考 / 旁白 / 系统），
 * 交给 foldToolRuns 折叠（规则 12，FeedTest 那张表不变）。不变量：所有轮的 user + msgs 拼回去就是原列表、顺序不动。
 */
data class Turn(val n: Int, val from: Int, val user: DevMsg?, val msgs: List<DevMsg>) {
    val errors: Int get() = msgs.count { it.isToolError() }
}

fun splitTurns(msgs: List<DevMsg>): List<Turn> {
    val out = mutableListOf<Turn>()
    var from = 0; var user: DevMsg? = null; val cur = mutableListOf<DevMsg>(); var k = 0
    fun flush() { if (user != null || cur.isNotEmpty()) out += Turn(if (user != null) ++k else 0, from, user, cur.toList()) }
    msgs.forEachIndexed { i, m ->
        if (m.role == "user") { flush(); from = i; user = m; cur.clear() } else cur += m
    }
    flush()
    return out
}

/** 过程页的折叠：沿用 foldToolRuns；from 平移成全量下标（key 唯一）。失败的组默认展开（errors > 0） */
fun turnFeed(t: Turn, offset: Int): List<FeedItem> = foldToolRuns(t.msgs).map { it.shifted(offset + t.from + if (t.user != null) 1 else 0) }

fun feedErrors(item: FeedItem): Int = when (item) {
    is FeedItem.One -> if (item.msg.isToolError()) 1 else 0
    is FeedItem.Tools -> item.msgs.count { it.isToolError() }
}
