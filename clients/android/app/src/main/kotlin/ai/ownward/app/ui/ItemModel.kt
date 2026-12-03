package ai.ownward.app.ui

import ai.ownward.app.data.DevMsg
import ai.ownward.app.data.PipelineDetail
import ai.ownward.app.data.PipelineRunView
import ai.ownward.app.data.WorkItem
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull

// 一件事页（结论 / 对话 / 过程）的纯逻辑，不碰 Compose（ItemModelTest 直接测）。
// 结论的产物字段与文案搬自 web/src/work/ConclusionView.tsx（产物字段由服务端 src/work-item.ts stageArtifacts 挑过）；
// 过程页一次一轮的切法见 splitTurns。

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

/* ---------------- 结论：产物 ---------------- */
private val OUTCOME = mapOf("done" to tr("完成", "Done"), "failed" to tr("失败", "Failed"), "interrupted" to tr("被打断", "Interrupted"), "unknown" to tr("结果未知", "Unknown result"), "cancelled" to tr("没下发", "Not dispatched"))
private val ROUTE = mapOf("answer" to tr("直接回答", "Answer directly"), "do" to tr("不改代码，办完", "Get it done without code changes"), "simple" to tr("小改动", "Small change"), "code" to tr("正式改代码", "Full code change"))

/** 一段产物里的一节：kv = 一行「标题：内容」；md = 标题 + markdown；list = 标题 + 条目。tone = ok | bad | warn | "" */
data class ArtSection(val kind: String, val head: String, val text: String = "", val items: List<String> = emptyList(), val tone: String = "")

private fun JsonObject.str(k: String): String = (this[k] as? JsonPrimitive)?.takeIf { it.isString }?.content.orEmpty()
private fun JsonObject.strs(k: String): List<String> = (this[k] as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.takeIf { p -> p.isString }?.content } ?: emptyList()
private fun JsonObject.objs(k: String): List<JsonObject> = (this[k] as? JsonArray)?.mapNotNull { it as? JsonObject } ?: emptyList()

/** 产物 → 要画的几节（顺序同 web Artifacts） */
fun artifactSections(a: JsonObject): List<ArtSection> {
    val out = mutableListOf<ArtSection>()
    a.str("route").takeIf { it.isNotEmpty() }?.let { r ->
        out += ArtSection("kv", tr("路线", "Route"), (ROUTE[r] ?: r) + a.str("reason").let { if (it.isEmpty()) "" else " · $it" })
    }
    a.str("plan").takeIf { it.isNotEmpty() }?.let { out += ArtSection("md", tr("方案", "Plan"), it) }
    a.strs("verify").takeIf { it.isNotEmpty() }?.let { out += ArtSection("list", tr("要跑的测试", "Tests to run"), items = it) }
    a.str("summary").takeIf { it.isNotEmpty() }?.let { out += ArtSection("kv", tr("做了什么", "What was done"), it) }
    a.strs("files").takeIf { it.isNotEmpty() }?.let { out += ArtSection("list", tr("改了 ${it.size} 个文件", "Changed ${it.size} files"), items = it) }
    when (val v = a["verdict"]) {
        is JsonObject -> {
            val passed = (v["passed"] as? JsonPrimitive)?.booleanOrNull == true
            out += ArtSection("kv", tr("自测", "Self-test"), if (passed) tr("通过（真跑过）", "Passed (actually ran)") else tr("没过：", "Failed: ") + v.strs("failed").joinToString(tr("、", ", ")), tone = if (passed) "ok" else "bad")
        }
        else -> {}
    }
    if ((a["noTests"] as? JsonPrimitive)?.booleanOrNull == true) out += ArtSection("kv", tr("自测", "Self-test"), tr("项目没有可跑的测试", "The project has no runnable tests"))
    a.strs("failures").takeIf { it.isNotEmpty() }?.let { out += ArtSection("list", tr("失败的用例", "Failing cases"), items = it) }
    val issues = a.objs("issues")
    (a["verdict"] as? JsonPrimitive)?.takeIf { it.isString }?.content?.let { v ->
        out += ArtSection("kv", tr("评审", "Review"), if (v == "pass") tr("通过", "Passed") else if (issues.isNotEmpty()) tr("要改 ${issues.size} 条", "${issues.size} changes requested") else tr("要改", "Changes requested"), tone = if (v == "pass") "ok" else "warn")
    }
    if (issues.isNotEmpty()) out += ArtSection("list", tr("评审意见", "Review comments"), items = issues.map { x ->
        listOf(x.str("file"), x.str("problem")).filter { it.isNotEmpty() }.joinToString(" ") + x.str("fix").let { if (it.isEmpty()) "" else tr("\n建议：$it", "\nSuggestion: $it") }
    })
    a.objs("declined").takeIf { it.isNotEmpty() }?.let { d -> out += ArtSection("list", tr("没改的意见", "Comments not addressed"), items = d.map { "${it.str("issue")} — ${it.str("why")}" }) }
    return out
}

/** 一段运行的那行小字：第 n 轮 · 模型 · 用时 · 结果（还没结束写「进行中」） */
fun runMeta(r: PipelineRunView): String = listOf(
    if (r.n > 1) tr("第 ${r.n} 轮", "Round ${r.n}") else "",
    r.model,
    durationText(isoMs(r.endedAt) - isoMs(r.startedAt)),
    if (r.endedAt.isNotEmpty()) OUTCOME[r.outcome] ?: r.outcome else tr("进行中", "In progress"),
).filter { it.isNotEmpty() }.joinToString(" · ")

private fun isoMs(s: String): Long = if (s.isEmpty()) 0 else ai.ownward.app.data.epochMsOf(JsonPrimitive(s))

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

/** 改代码的流水线才画节点条；answer / do 两条路线的结论就是最终答复 */
fun isCodePipeline(pl: PipelineDetail?): Boolean = pl != null && pl.route != "answer" && pl.route != "do"

/** 节点能不能点：有这一段的运行才有东西看 */
fun nodePickable(pl: PipelineDetail, stage: String?): Boolean = stage != null && pl.runs.any { it.stage == stage }

/** 点开某个节点：这一段的所有轮次，新的在前 */
fun runsOfStage(pl: PipelineDetail, stage: String): List<PipelineRunView> = pl.runs.filter { it.stage == stage }.reversed()

data class OverviewBox(val stage: String, val head: String, val text: String, val sub: String = "", val md: Boolean = false, val url: String = "")

/** 总览：方案 / 改动 / 自测 / 评审 / PR / 上线（web Overview 同口径；只取已结束的最后一轮） */
fun overviewBoxes(pl: PipelineDetail): List<OverviewBox> {
    fun last(pred: (PipelineRunView) -> Boolean) = pl.runs.lastOrNull { pred(it) && it.endedAt.isNotEmpty() }
    val plan = last { it.stage == "plan" }
    val impl = last { it.stage == "implement" || it.stage == "fix" }
    val test = last { it.stage == "test" }
    val review = last { it.stage == "review" }
    val reviews = pl.runs.count { it.stage == "review" && it.endedAt.isNotEmpty() }
    val out = mutableListOf<OverviewBox>()
    val planText = plan?.artifacts?.str("plan").orEmpty()
    if (planText.isNotEmpty()) out += OverviewBox("plan", tr("方案", "Plan"), planText, md = true)
    else if (pl.route == "simple") out += OverviewBox("triage", tr("方案", "Plan"), tr("小改动，没有单独写方案", "Small change, no separate plan"))
    if (impl != null) {
        val files = impl.artifacts.strs("files")
        out += OverviewBox(impl.stage, tr("改动", "Changes"),
            impl.artifacts.str("summary").ifEmpty { impl.summary.replace(Regex("\\s+"), " ").take(200) }.ifEmpty { tr("已提交", "Committed") },
            if (files.isNotEmpty()) tr("${files.size} 个文件", "${files.size} files") else "")
    }
    if (test != null) {
        val v = test.artifacts["verdict"] as? JsonObject
        val text = when {
            v != null -> if ((v["passed"] as? JsonPrimitive)?.booleanOrNull == true) tr("通过（真跑过）", "Passed (actually ran)") else tr("没过：", "Failed: ") + v.strs("failed").joinToString(tr("、", ", "))
            (test.artifacts["noTests"] as? JsonPrimitive)?.booleanOrNull == true -> tr("项目没有可跑的测试", "The project has no runnable tests")
            else -> OUTCOME[test.outcome].orEmpty()
        }
        out += OverviewBox("test", tr("自测", "Self-test"), text)
    }
    if (review != null) {
        val v = review.artifacts.str("verdict")
        val text = when (v) { "pass" -> tr("通过", "Passed"); "changes" -> tr("要改 ${review.artifacts.objs("issues").size} 条", "${review.artifacts.objs("issues").size} changes requested"); else -> OUTCOME[review.outcome].orEmpty() }
        out += OverviewBox("review", if (reviews > 1) tr("评审 · $reviews 轮", "Review · $reviews rounds") else tr("评审", "Review"), text, review.model)
    }
    val pr = pl.prUrl.trim().takeIf { Regex("^https?://", RegexOption.IGNORE_CASE).containsMatchIn(it) }
    if (pr != null) out += OverviewBox("ship", "PR", pr.removePrefix("https://github.com/"),
        if (pl.base.isNotEmpty()) tr("目标 ${pl.base}", "Target ${pl.base}") + (if (pl.integrated) tr(" · 已合", " · merged") else "") else "", url = pr)
    if (pl.status == "done" && pl.release.releasedWhen.isNotEmpty())
        out += OverviewBox("release", tr("上线", "Release"), pl.release.releasedWhen.joinToString(" → "), if (pl.released) tr("已上线", "Released") else "")
    return out
}

/** 线程卡的结论：这一问最后一条 assistant 回复 */
fun threadAnswer(msgs: List<ai.ownward.app.data.WorkThreadMsg>): String = msgs.lastOrNull { it.role == "assistant" && it.text.isNotBlank() }?.text.orEmpty()

private val REPORT_CLIP_SUFFIX = Regex("\\n…（原文共 \\d+ 字[^）]*）$")
private val MEMO_TAIL = Regex("\\n[#*\\s]*值得记住的[\\s\\S]*$")

/** 非流水线任务的结论正文：当 assistant 台账的 report 只是 item.final 的截断前缀（4000 / 6000 字上限）时，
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
