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

/** 「需要你处理」的行动项：open、去掉任务类、旧 routine 与已桥接为拍板 Decision 的行动卡；approve 排前面，其余保持服务端顺序（sortedBy 稳定） */
fun todayActions(list: List<Action>, excluding: Set<String> = emptySet()): List<Action> =
    list.filter { it.state == "open" && !isTaskClass(it.id) && !isLegacyRoutine(it.id) && it.id !in excluding }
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

fun todayHeadline(hour: Int, count: Int, failed: Boolean): String {
    val greeting = hello(hour)
    if (count > 0) return tr("$greeting · $count 件待办", "$greeting · $count to do")
    return if (failed) tr("$greeting · 有来源没加载出来", "$greeting · some sources didn't load")
    else tr("$greeting · 都处理完了", "$greeting · all caught up")
}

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
