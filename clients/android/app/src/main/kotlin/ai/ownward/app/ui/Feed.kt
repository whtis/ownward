package ai.ownward.app.ui

import ai.ownward.app.data.DevMsg

// 会话流的折叠规则。纯逻辑、不碰 Compose——渲染在 Components.kt，这里只管「怎么分组」，
// 好让它能在 JVM 上直接测（分组错了会当场炸 LazyColumn 的 key 唯一性，肉眼看不出来）。

/**
 * 会话流的一项：一条普通消息，或一段被折叠起来的连续工具调用。
 * index 是它在原始 messages 里的正序起点下标——LazyColumn 的 key 用它：
 * 尾部那组会一直长大，但起点不动，增量追加时旧项不换位。
 */
sealed interface FeedItem {
    val index: Int
    data class One(override val index: Int, val msg: DevMsg) : FeedItem
    data class Tools(override val index: Int, val msgs: List<DevMsg>) : FeedItem
}

/**
 * 把连续的工具调用折成一组。
 *
 * 为什么折：一轮任务动辄几十次 Edit/Bash/Read，一条一行能把整屏刷满，
 * 而这段时间用户真正想知道的只有三件事——还在跑吗、跑到第几步、有没有出错。
 * 路径和参数是要用的时候才展开的东西，不是默认要占屏幕的东西。
 *
 * 少于 minRun 条不折：两三行本来就不碍事，折起来反而多一次点击。
 * 图片行（agent 的截图/读图）不折也不进组，它是内容不是过程——夹在中间就把这段执行断开，
 * 宁可多分一组，也不把消息顺序重排：顺序被动过的流，看的人没法信任。
 *
 * 两条不变量（有测试盯着）：每一项的 index 唯一且严格递增；展开后逐条还原就是原列表。
 */
/** 消息只拿了尾部时，把下标平移成全量里的绝对位置 */
fun FeedItem.shifted(by: Int): FeedItem = if (by == 0) this else when (this) {
    is FeedItem.One -> copy(index = index + by)
    is FeedItem.Tools -> copy(index = index + by)
}

fun foldToolRuns(msgs: List<DevMsg>, minRun: Int = 3): List<FeedItem> {
    fun foldable(i: Int) = msgs[i].role == "tool" && msgs[i].name != "image" && msgs[i].name != "AskUserQuestion" && msgs[i].name != "ask_question"
    val out = ArrayList<FeedItem>(msgs.size)
    var i = 0
    while (i < msgs.size) {
        if (!foldable(i)) { out.add(FeedItem.One(i, msgs[i])); i++; continue }
        var j = i + 1
        while (j < msgs.size && foldable(j)) j++
        if (j - i >= minRun) out.add(FeedItem.Tools(i, msgs.subList(i, j).toList()))
        else for (k in i until j) out.add(FeedItem.One(k, msgs[k]))
        i = j
    }
    return out
}

/** 角色记忆提示：服务端把任务首条消息里的角色信封拆掉，换成这一条 system(name=role)（src/role-context.ts）。
 *  它不是过程也不是工具行：不进折叠组，单独画成一条分隔线（web 的 handoff-divider 同款） */
fun DevMsg.isRoleNotice() = role == "system" && name == "role"

/** 失败工具组展开时的原序分区：所有错误行直接原位露出，周围 ≥ minFoldRun 条非错误记录折成可点展开的段（规则 12） */
sealed interface ErrorGroupChunk {
    val offset: Int
    data class Item(override val offset: Int, val msg: DevMsg) : ErrorGroupChunk
    data class Collapsed(override val offset: Int, val msgs: List<DevMsg>, val position: String) : ErrorGroupChunk
}

data class ToolGroupCount(val count: Int, val hasCallIds: Boolean)

/** 失败的工具行：优先认结构化 outcome（error / partial / denied），无 outcome 的旧日志退回 ⚠️ / ⛔ 前缀 */
fun DevMsg.isToolError(): Boolean =
    outcome == "error" || outcome == "partial" || outcome == "denied" ||
        (outcome.isNullOrEmpty() && name?.let { it.startsWith("⚠️") || it.startsWith("⛔") } == true)

/** 显示用的工具名：空名一律当 "tool"，口径必须和 web/src/conversation/fold.ts 一致 */
fun DevMsg.toolLabel() = name?.takeIf { it.isNotBlank() } ?: "tool"

/** 展示用规范工具名：优先 toolName，否则去掉 ⚠️ / ⛔ 前缀，空名退回 "tool" */
fun DevMsg.toolDisplayName(): String {
    val tn = toolName?.trim().orEmpty()
    if (tn.isNotEmpty()) return tn
    val cleaned = name.orEmpty().replace(Regex("^(⚠️|⛔)\\s*"), "").trim()
    return cleaned.ifEmpty { toolLabel() }
}

/** 统计一组工具消息的调用数：有 callId 时按 callId 去重，无 callId 时按记录数计 */
fun countToolGroup(msgs: List<DevMsg>): ToolGroupCount {
    var hasCallIds = false
    val seen = LinkedHashSet<String>()
    var unkeyed = 0
    for (m in msgs) {
        val id = m.callId?.trim().orEmpty()
        if (id.isNotEmpty()) {
            hasCallIds = true
            seen.add(id)
        } else {
            unkeyed++
        }
    }
    return ToolGroupCount(if (hasCallIds) seen.size + unkeyed else msgs.size, hasCallIds)
}

fun partitionErrorGroup(msgs: List<DevMsg>, minFoldRun: Int = 3): List<ErrorGroupChunk> {
    val errIndices = msgs.indices.filter { msgs[it].isToolError() }
    if (errIndices.isEmpty()) return msgs.mapIndexed { idx, m -> ErrorGroupChunk.Item(idx, m) }
    val firstErr = errIndices.first()
    val lastErr = errIndices.last()
    val out = ArrayList<ErrorGroupChunk>()
    var i = 0
    while (i < msgs.size) {
        if (msgs[i].isToolError()) {
            out.add(ErrorGroupChunk.Item(i, msgs[i]))
            i++
            continue
        }
        var j = i + 1
        while (j < msgs.size && !msgs[j].isToolError()) j++
        if (j - i >= minFoldRun) {
            val pos = when {
                j <= firstErr -> "before"
                i > lastErr -> "after"
                else -> "between"
            }
            out.add(ErrorGroupChunk.Collapsed(i, msgs.subList(i, j).toList(), pos))
        } else {
            for (k in i until j) out.add(ErrorGroupChunk.Item(k, msgs[k]))
        }
        i = j
    }
    return out
}

/**
 * 折叠组收起时的副标题。
 * 还在跑就显示当前这条（一眼看出卡在哪）；跑完了显示这段都干了什么，按次数取前 3 类。
 */
fun toolRunSubtitle(msgs: List<DevMsg>, live: Boolean): String {
    if (msgs.isEmpty()) return ""
    if (live) {
        val last = msgs.last()
        return "${last.toolLabel()} ${last.text.lineSequence().firstOrNull().orEmpty()}".trim()
    }
    val counts = LinkedHashMap<String, Int>()
    val seenCallIds = HashSet<String>()
    for (m in msgs) {
        if (m.isToolError()) continue
        val cid = m.callId?.trim().orEmpty()
        if (cid.isNotEmpty() && !seenCallIds.add(cid)) continue
        val label = m.toolName?.trim()?.takeIf { it.isNotEmpty() } ?: m.toolLabel()
        counts[label] = (counts[label] ?: 0) + 1
    }
    val kinds = counts.entries.sortedByDescending { it.value }
    return kinds.take(3).joinToString(" · ") { if (it.value > 1) "${it.key} ×${it.value}" else it.key } +
        if (kinds.size > 3) " …" else ""
}
