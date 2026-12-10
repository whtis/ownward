package ai.ownward.app.ui

import ai.ownward.app.data.CollaborationNode
import ai.ownward.app.data.CollaborationView
import ai.ownward.app.data.PinnedSession
import ai.ownward.app.data.WorkItem

// 「工作」页的纯逻辑：分组、每行一句状态、角色色、点行去哪、时间。不碰 Compose（WorkModelTest 直接测）。
// 判列 / 标题 / 结论都是服务端投影（src/work-items.ts，判列用例表在 src/work-items.test.ts）给的，这里不重判——
// 只决定怎么排、怎么说。与 web/src/work/list-model.ts 同口径，预期表对应 list-model.test.ts（SELF.md 规则 12）。

data class WorkGroupDef(val key: String, val label: String)

val WORK_GROUPS = listOf(
    WorkGroupDef("needs-you", tr("等你", "Needs you")),
    WorkGroupDef("running", tr("在跑", "Running")),
    WorkGroupDef("done", tr("有结论", "Has result")),
    WorkGroupDef("pr", "PR"),
)

/** 这件事进哪一组：按服务端 column；7 天没动静、没点「不再提醒」的 PR（aged=pr）单独一组，不算「有结论」（W8 评审 H2） */
fun groupKey(it: WorkItem): String = if (it.aged == "pr" && !it.seen) "pr" else it.column
/** 没看过的失败（服务端 failed）：在等你组还是降进了有结论组，都画 ✕ + 危险色原因（不拿 reason 文案猜） */
fun failedUnseen(it: WorkItem): Boolean = it.failed && !it.seen

/** 角色色：与 web roleColor（旧 web convRoleColor 的兜底）逐字一致——按 code point 走 h = h*31 + cp（uint32 回绕） */
val ROLE_PALETTE = listOf("#3F8E9B", "#5B74C9", "#B8743F", "#4F9A6E", "#8B6BC2", "#B5557A", "#7A6FBF", "#6B8E3F")

fun roleColor(roleName: String?, project: String? = null): String {
    val s = roleName?.ifEmpty { null } ?: project?.ifEmpty { null } ?: "?"
    var h = 0L
    s.codePoints().forEach { cp -> h = (h * 31 + cp) and 0xFFFFFFFFL }
    return ROLE_PALETTE[(h % ROLE_PALETTE.size).toInt()]
}

/** 头像色：角色表配过的（#rrggbb）优先，没配按名字哈希 */
fun itemColor(it: WorkItem): String {
    val own = it.who.color
    return if (own != null && Regex("^#[0-9a-fA-F]{6}$").matches(own)) own else roleColor(it.who.roleName, it.who.project)
}

fun whoName(it: WorkItem): String = if (it.kind == "ask") "Ownward" else it.who.roleName.ifEmpty { it.who.project }

/** 头像上那一个字：主助手固定 O，PR 卡固定 PR，其余取谁在办的第一个字 */
fun avatarText(it: WorkItem): String = when (it.kind) {
    "ask" -> "O"
    "pr" -> "PR"
    else -> whoName(it).trim().let { n ->
        if (n.isEmpty()) "?" else String(Character.toChars(n.codePointAt(0))).uppercase()
    }
}

/** 搜索：标题 / 谁在办 / 项目 / id，大小写不敏感，空格分词都要命中 */
fun matchesQuery(it: WorkItem, query: String): Boolean {
    val words = query.trim().lowercase().split(Regex("\\s+")).filter { w -> w.isNotEmpty() }
    if (words.isEmpty()) return true
    val hay = "${it.title} ${whoName(it)} ${it.who.project} ${it.id}".lowercase()
    return words.all { w -> hay.contains(w) }
}

data class WorkGroup(
    val key: String,
    val label: String,
    val items: List<WorkItem>,
    val seen: List<WorkItem>,
    val childrenByRoot: Map<String, List<WorkItem>> = emptyMap(),
) {
    val unseen: Int get() = items.size
}

/**
 * 三组竖排（有旧 PR 时多一组「PR」，空了不画），组内按服务端的顺序；看过的收进组尾「看过的 N 件」。
 * 协作有主事项时折叠子事项；筛选不含主事项时子事项仍成行。其余每件事恰好出现一次。
 */
fun groupWorkItems(items: List<WorkItem>, query: String = "", role: String = ""): List<WorkGroup> {
    fun pass(it: WorkItem) = matchesQuery(it, query) && (role.isEmpty() || whoName(it) == role)
    val matching = items.filter(::pass)
    val ids = matching.map { it.id }.toSet()
    val visible = matching.filter { it.collaboration?.rootTaskId.let { root -> root == null || root == it.id || root !in ids } }
    return WORK_GROUPS.mapNotNull { g ->
        val list = visible.filter { groupKey(it) == g.key }
        if (g.key == "pr" && list.isEmpty()) null else WorkGroup(g.key, g.label, list.filter { !it.seen }, list.filter { it.seen })
    }
}

/** 服务端浓缩短标题优先，回退原话 / id */
fun workHeadline(it: WorkItem): String =
    it.headline?.trim()?.takeIf { s -> s.isNotEmpty() } ?: it.title.ifEmpty { it.id }

fun isPrWorkItem(it: WorkItem): Boolean = it.kind == "pr" || it.aged == "pr"

/** 归档接口目标 ID：主对话卡用 as:<key>，协作室用 room:<id>，其余普通任务/线程用 links.sessionId || id */
fun mobileArchiveTargetId(it: WorkItem): String {
    if (it.kind == "ask" || it.room != null || it.id.startsWith("room:")) return it.id
    return it.links.sessionId.ifEmpty { it.id }
}

/** 判断事项当前是否允许手动归档：进行中或存在明确待处理请求时禁止，已结束或失败可归档 */
fun canArchiveMobileItem(it: WorkItem): Boolean {
    if (it.id.isEmpty() || it.kind == "pr" || it.id.startsWith("cc:")) return false
    if (it.column == "running") return false
    if (it.pending > 0) return false
    val rst = it.room?.status
    if (rst == "running" || rst == "ready_to_deliver" || rst == "halted") return false
    if (it.column == "needs-you" && !it.failed) return false
    return true
}

/** 今日页静默展示的未读 GitHub PR 列表（全部 PR 移出工作事项列表，留在今日页安静折叠查看） */
fun quietPrItems(items: List<WorkItem>): List<WorkItem> =
    items.filter { isPrWorkItem(it) && !it.seen }.sortedByDescending { it.lastAt }

/** 列表行与详情页顶栏的一键「标为已读」判定：普通未读（done、非失败、非 PR） */
fun canQuickMarkSeen(it: WorkItem): Boolean =
    it.column == "done" && (!it.seen || it.manualUnread) && !it.failed && !isPrWorkItem(it) && groupKey(it) == "done"

/** 点开事项自动消未读判定：仅限普通未读（done、非失败、非 PR），绝不自动消除待处理 */
fun canAutoMarkSeen(it: WorkItem): Boolean {
    if (it.column != "done") return false
    if (it.failed) return false
    if (it.kind == "pr" || it.aged == "pr") return false
    return !it.seen || it.manualUnread
}

/** 列表行与详情页的手动「标为未读」判定：已读的普通事项可标为未读（PR / 失败 / 旁观 / 运行中 / 待处理除外） */
fun canMarkUnread(it: WorkItem, ownSignal: MobileRowSignal? = null): Boolean {
    if (it.kind == "pr" || it.aged == "pr" || it.id.startsWith("cc:") || it.failed) return false
    if (ownSignal != null) {
        return ownSignal.kind == MobileSignalKind.READ && (it.column == "done" || it.collaboration?.ownColumn == "done")
    }
    return it.column == "done" && it.seen
}

/** 列表行右侧的一键「忽略 / 不再提醒」判定：失败或 PR 未读；独立于 canQuickMarkSeen，绝不进「全部已读」 */
fun canQuickDismiss(it: WorkItem): Boolean = !it.seen && (it.failed || it.kind == "pr")

const val MOBILE_PIN_CAP = 5

/** 提取一条事项的置顶引用（kind to ref）；PR 与主助手事卡不参与会话置顶 */
fun pinRefOfItem(it: WorkItem): Pair<String, String>? {
    if (it.id.startsWith("room:")) {
        val ref = it.id.removePrefix("room:")
        return if (ref.isNotEmpty()) "room" to ref else null
    }
    if (it.kind == "pr" || it.kind == "ask" || it.id.startsWith("cc:")) return null
    val ref = it.links.sessionId.ifEmpty { if (it.kind == "task") it.id else "" }
    return if (ref.isNotEmpty()) "task" to ref else null
}

fun isItemPinned(it: WorkItem, pinned: List<PinnedSession>): Boolean {
    val pair = pinRefOfItem(it) ?: return false
    return pinned.any { it.kind == pair.first && it.ref == pair.second }
}

/** 可以「全部标为看过」的：有结论组里没看过的（含挂在未读父行下的未读子任务），不含失败（失败一条条看过再标，W8 评审 M4） */
fun unseenDone(g: WorkGroup): List<String> {
    val mounted = if (g.key == "done") g.items.flatMap { g.childrenByRoot[it.id].orEmpty() } else emptyList()
    return (g.items + mounted).filter { canQuickMarkSeen(it) }.map { it.id }
}

private fun childUrgency(it: WorkItem): Int = when (val gk = groupKey(it)) {
    "needs-you" -> if (!it.seen) 0 else 4
    "running" -> 1
    "done" -> if (!it.seen) 2 else 4
    "pr" -> if (!it.seen) 3 else 4
    else -> 4
}

/** 判断父事项的子任务里是否有活跃/未读/待处理项或当前高亮项（有则列表默认展开子行） */
fun hasActiveSubtask(children: List<WorkItem>, selectedId: String? = null): Boolean =
    children.any { c ->
        if (!selectedId.isNullOrEmpty() && c.id == selectedId) return@any true
        when (groupKey(c)) {
            "running" -> true
            "needs-you", "done" -> !c.seen
            else -> false
        }
    }

val COLLAB_ATTENTION_STATES = setOf("waiting", "failed", "unknown", "missing")

fun collabStateLabel(state: String): String = when (state) {
    "running" -> tr("正在处理", "Running")
    "waiting" -> tr("等待处理", "Waiting")
    "reported" -> tr("已有回报", "Reported")
    "ended" -> tr("本轮已结束", "Turn ended")
    "failed" -> tr("未办成", "Failed")
    "unknown" -> tr("结果待确认", "Status unknown")
    "missing" -> tr("派工待确认", "Dispatch pending")
    else -> state
}

fun collabPurposeLabel(purpose: String): String = when (purpose) {
    "review" -> tr("独立评审", "Review")
    "research" -> tr("核查", "Research")
    else -> tr("协作", "Work")
}

fun collabSummaryText(view: CollaborationView): String {
    val children = view.nodes.filter { it.depth > 0 }
    if (children.isEmpty()) {
        return listOf(
            tr("${view.running} 项在办", "${view.running} running"),
            tr("${view.needsAttention} 项需处理", "${view.needsAttention} need attention"),
        ).joinToString(" · ")
    }
    val att = children.count { it.state in COLLAB_ATTENTION_STATES }
    val run = children.count { it.state == "running" }
    val rep = children.count { it.state == "reported" }
    val ended = children.count { it.state == "ended" }
    val parts = mutableListOf<String>()
    if (att > 0) parts += tr("$att 项需处理", "$att need attention")
    if (run > 0) parts += tr("$run 项在办", "$run running")
    if (rep > 0) parts += tr("$rep 项已回报", "$rep reported")
    if (parts.isEmpty() && ended > 0) parts += tr("$ended 项已结束", "$ended ended")
    return parts.joinToString(" · ")
}

fun collabQuickNodes(view: CollaborationView, selectedTaskId: String): List<CollaborationNode> =
    view.nodes.filter { !it.taskId.isNullOrEmpty() && it.taskId != selectedTaskId }

fun isSafeGithubPrUrl(url: String): Boolean = url.startsWith("https://github.com/")

/* ---------------- V4 移动端「事项」合一页规则（与 web/src/work/mobile-model.ts、ios UI/WorkModel.swift 同一张表） ---------------- */

enum class WorkSourceFilter(val raw: String) {
    HAND("hand"), AUTO("auto"), ALL("all");
    val label: String get() = when (this) {
        HAND -> tr("手头", "In hand")
        AUTO -> tr("自动运行", "Automated")
        ALL -> tr("全部来源", "All sources")
    }
    companion object {
        fun from(raw: String?): WorkSourceFilter = entries.firstOrNull { it.raw == raw } ?: HAND
    }
}

enum class WorkAttentionFilter(val raw: String) {
    ALL("all"), PENDING("pending"), UNREAD("unread");
    companion object {
        fun from(raw: String?): WorkAttentionFilter = entries.firstOrNull { it.raw == raw } ?: ALL
    }
}

private fun sessionKeyOf(it: WorkItem): String = it.links.sessionId.ifEmpty { it.id }

/** 方案 A「需要你」两级分层：Tier 0 硬阻塞优先，Tier 1 失败 / 自己 PR 阻塞次之 */
fun needsYouTier(it: WorkItem): Int = when {
    it.pending > 0 -> 0
    it.kind == "ask" && !it.failed -> 0
    it.failed || it.kind == "pr" -> 1
    else -> 0
}

fun compareNeedsYou(a: WorkItem, b: WorkItem, pendingRequestedAt: Map<String, Long> = emptyMap()): Int {
    val ta = needsYouTier(a)
    val tb = needsYouTier(b)
    if (ta != tb) return ta.compareTo(tb)
    if (ta == 0) {
        val wa = pendingRequestedAt[sessionKeyOf(a)] ?: pendingRequestedAt[a.id] ?: a.lastAt
        val wb = pendingRequestedAt[sessionKeyOf(b)] ?: pendingRequestedAt[b.id] ?: b.lastAt
        if (wa != wb) return wa.compareTo(wb)
        return b.lastAt.compareTo(a.lastAt)
    }
    return b.lastAt.compareTo(a.lastAt)
}

private fun delegatedOnlyParentIds(items: List<WorkItem>, isNeeds: (WorkItem) -> Boolean): Set<String> {
    val rootsWithVisibleNeedsChild = HashSet<String>()
    for (it in items) {
        val rootId = it.collaboration?.rootTaskId
        if (rootId.isNullOrEmpty() || rootId == it.id) continue
        if (isNeeds(it)) rootsWithVisibleNeedsChild += rootId
    }
    val out = HashSet<String>()
    for (it in items) {
        val col = it.collaboration
        if (
            col != null
            && col.rootTaskId == it.id
            && it.id in rootsWithVisibleNeedsChild
            && it.pending == 0
            && col.ownColumn != null
            && col.ownColumn != "needs-you"
        ) {
            out += it.id
        }
    }
    return out
}

private fun effectiveGroupKey(it: WorkItem, delegatedParents: Set<String>): String {
    if (it.id in delegatedParents) {
        val col = it.collaboration
        return if (col?.ownColumn == "running" || (col?.running ?: 0) > 0) "running" else "done"
    }
    return groupKey(it)
}

fun pinnedFallbackWorkItem(p: PinnedSession): WorkItem {
    val label = p.title?.takeIf { it.isNotBlank() } ?: p.project?.takeIf { it.isNotBlank() } ?: p.ref
    val id = if (p.kind == "room") "room:${p.ref}" else p.ref
    return WorkItem(
        id = id,
        kind = "task",
        title = label,
        who = ai.ownward.app.data.WorkWho(
            roleName = if (p.kind == "room") tr("协作室", "Room") else "",
            project = p.project.orEmpty(),
        ),
        column = "done",
        reason = "",
        conclusion = "",
        lastAt = p.pinnedAt,
        links = ai.ownward.app.data.WorkLinks(sessionId = if (p.kind == "room") "" else p.ref),
        seen = true,
        fresh = false,
    )
}

fun needsYouBadgeCount(items: List<WorkItem>, pendingSessionIds: List<String> = emptyList()): Int {
    val nonPr = items.filter { !isPrWorkItem(it) }
    val pendingSet = pendingSessionIds.filter { it.isNotEmpty() }.toSet()
    fun isNeeds(it: WorkItem): Boolean = (it.column == "needs-you" && !it.seen) || (sessionKeyOf(it) in pendingSet && !it.seen)
    val delegatedParents = delegatedOnlyParentIds(nonPr, ::isNeeds)
    val seen = HashSet<String>()
    for (it in nonPr) {
        if (it.id in delegatedParents) continue
        if (it.column == "needs-you" && !it.seen) seen += sessionKeyOf(it)
    }
    for (sid in pendingSessionIds) if (sid.isNotEmpty()) seen += sid
    return seen.size
}

fun recentSessionAsWorkItem(r: ai.ownward.app.data.RecentSession): WorkItem {
    val running = r.status == "running"
    val trimmed = r.last.replace(Regex("\\s+"), " ").trim()
    val conclusion = if (trimmed.startsWith("Me:") || trimmed.startsWith("\u6211:") || trimmed.startsWith("\u6211\uFF1A")) "" else trimmed.take(160)
    return WorkItem(
        id = r.id, kind = "task", title = r.title.ifEmpty { r.id },
        who = ai.ownward.app.data.WorkWho(roleName = r.roleName.orEmpty(), project = r.project),
        column = if (running) "running" else "done",
        reason = if (running) tr("在办", "In progress") else "",
        conclusion = conclusion, lastAt = r.lastAt, startedAt = r.startedAt,
        links = ai.ownward.app.data.WorkLinks(sessionId = r.id),
        seen = true, fresh = false, automated = r.automated,
    )
}

enum class MobileSignalKind { RUNNING, ACTION, UNREAD, READ }

enum class MobileActionTag {
    ERROR, DELIVER, DECIDE, REPLY, CONFIRM;
    val label: String get() = when (this) {
        ERROR -> tr("出错", "Error")
        DELIVER -> tr("待放行", "Release")
        DECIDE -> tr("待拍板", "Decide")
        REPLY -> tr("待回复", "Reply")
        CONFIRM -> tr("待确认", "Confirm")
    }
    val isDanger: Boolean get() = this == ERROR
}

data class MobileRowSignal(
    val kind: MobileSignalKind,
    val actionTag: MobileActionTag? = null,
    val unreadCount: Int? = null,
    val manualUnread: Boolean = false,
)

data class MobileSubtasksAggregate(
    val kind: String, // action | unread | running | none
    val actionCount: Int,
    val actionTag: MobileActionTag? = null,
    val unreadCount: Int,
    val unreadItemCount: Int,
    val runningCount: Int,
)

internal val RE_FAIL_OR_ERROR = Regex("失败|没过")
internal val RE_REPLY_WAIT = Regex("待答复|等你回答|待回复")
internal val RE_DELIVER_WAIT = Regex("可交付|放行")
internal val RE_DECIDE_WAIT = Regex("拍板|选角色|确认角色")

private fun rootsWithVisibleChildren(items: List<WorkItem>): Set<String> {
    val out = HashSet<String>()
    for (it in items) {
        val rootId = it.collaboration?.rootTaskId
        if (!rootId.isNullOrEmpty() && rootId != it.id) out += rootId
    }
    return out
}

fun mobileDelegatedParents(items: List<WorkItem>, pendingSessionIds: List<String> = emptyList()): Set<String> {
    val nonPr = items.filter { !isPrWorkItem(it) }
    val pendingSet = pendingSessionIds.filter { it.isNotEmpty() }.toSet()
    return delegatedOnlyParentIds(nonPr) { it ->
        (it.column == "needs-you" && !it.seen) || (sessionKeyOf(it) in pendingSet && !it.seen)
    }
}

/** 移动端四态层级判定（进行中 > 5 标待处理[出错/待放行/待拍板/待回复/待确认] > 仿飞书未读[加粗+真实角标/点] > 已读留白） */
fun mobileRowSignal(
    it: WorkItem,
    delegatedParents: Set<String> = emptySet(),
    pendingSet: Set<String> = emptySet(),
    hasVisibleChildren: Boolean = false,
): MobileRowSignal {
    val gk = effectiveGroupKey(it, delegatedParents)
    if (gk == "running") return MobileRowSignal(MobileSignalKind.RUNNING)
    val delegatedDoneWithKids = it.id in delegatedParents && hasVisibleChildren && it.collaboration?.ownColumn != "needs-you"
    val ownFailed = it.failed && !it.seen && (!delegatedDoneWithKids || it.collaboration?.ownFailed == true)
    val isNeeds = (gk == "needs-you" && !it.seen) || (it.id !in delegatedParents && sessionKeyOf(it) in pendingSet && !it.seen)
    if (isNeeds || ownFailed) {
        if (
            ownFailed
            || it.room?.status == "halted"
            || (it.kind == "pr" && RE_FAIL_OR_ERROR.containsMatchIn(it.reason))
            || (it.column == "needs-you" && RE_FAIL_OR_ERROR.containsMatchIn(it.reason))
        ) {
            return MobileRowSignal(MobileSignalKind.ACTION, MobileActionTag.ERROR)
        }
        if (RE_REPLY_WAIT.containsMatchIn(it.reason)) {
            return MobileRowSignal(MobileSignalKind.ACTION, MobileActionTag.REPLY)
        }
        if (it.room?.status == "ready_to_deliver" || RE_DELIVER_WAIT.containsMatchIn(it.reason)) {
            return MobileRowSignal(MobileSignalKind.ACTION, MobileActionTag.DELIVER)
        }
        if (it.kind == "ask" || RE_DECIDE_WAIT.containsMatchIn(it.reason)) {
            return MobileRowSignal(MobileSignalKind.ACTION, MobileActionTag.DECIDE)
        }
        return MobileRowSignal(MobileSignalKind.ACTION, MobileActionTag.CONFIRM)
    }
    if (isPrWorkItem(it)) return MobileRowSignal(MobileSignalKind.READ)
    if ((gk == "done" && !ownFailed && !it.seen) || it.manualUnread) {
        if (hasVisibleChildren && !it.manualUnread && it.collaboration?.rootTaskId == it.id && it.collaboration.ownSeen == true) {
            return MobileRowSignal(MobileSignalKind.READ)
        }
        val count = it.unreadCount?.takeIf { n -> n > 0 }
        return MobileRowSignal(MobileSignalKind.UNREAD, unreadCount = count, manualUnread = it.manualUnread)
    }
    return MobileRowSignal(MobileSignalKind.READ)
}

private fun actionTagPriority(tag: MobileActionTag): Int = when (tag) {
    MobileActionTag.ERROR -> 0
    MobileActionTag.DELIVER -> 1
    MobileActionTag.DECIDE -> 2
    MobileActionTag.REPLY -> 3
    MobileActionTag.CONFIRM -> 4
}

/** 汇总父节点下子任务状态（折叠态向上透出：待处理 > 未读 > 进行中） */
fun aggregateMobileSubtasksSignal(
    children: List<WorkItem>,
    delegatedParents: Set<String> = emptySet(),
    pendingSet: Set<String> = emptySet(),
): MobileSubtasksAggregate {
    var actionCount = 0
    var actionTag: MobileActionTag? = null
    var unreadCount = 0
    var unreadItemCount = 0
    var runningCount = 0
    for (c in children) {
        val sig = mobileRowSignal(c, delegatedParents, pendingSet, hasVisibleChildren = false)
        if (sig.kind == MobileSignalKind.ACTION && sig.actionTag != null) {
            actionCount++
            if (actionTag == null || actionTagPriority(sig.actionTag) < actionTagPriority(actionTag)) {
                actionTag = sig.actionTag
            }
        } else if (sig.kind == MobileSignalKind.UNREAD) {
            unreadItemCount++
            unreadCount += sig.unreadCount?.takeIf { n -> n > 0 } ?: 1
        } else if (sig.kind == MobileSignalKind.RUNNING) {
            runningCount++
        }
    }
    val kind = when {
        actionCount > 0 -> "action"
        unreadItemCount > 0 -> "unread"
        runningCount > 0 -> "running"
        else -> "none"
    }
    return MobileSubtasksAggregate(kind, actionCount, actionTag, unreadCount, unreadItemCount, runningCount)
}

/** 计算父行最终呈现信号：展开时各自独立精确展示自身态；折叠时若子任务存在待处理（优先于父行运行中）或未读则向上透出汇总提示 */
fun effectiveMobileParentSignal(
    own: MobileRowSignal,
    childrenAgg: MobileSubtasksAggregate,
    subExpanded: Boolean,
): MobileRowSignal {
    if (subExpanded || childrenAgg.kind == "none") return own
    if (own.kind == MobileSignalKind.ACTION) return own
    if (childrenAgg.kind == "action" && childrenAgg.actionTag != null) {
        return MobileRowSignal(MobileSignalKind.ACTION, childrenAgg.actionTag)
    }
    if (own.kind == MobileSignalKind.RUNNING) return own
    if (own.kind == MobileSignalKind.UNREAD) {
        if (childrenAgg.kind == "unread" && childrenAgg.unreadCount > 0) {
            val ownN = own.unreadCount?.takeIf { n -> n > 0 } ?: 1
            return MobileRowSignal(MobileSignalKind.UNREAD, unreadCount = ownN + childrenAgg.unreadCount, manualUnread = own.manualUnread)
        }
        return own
    }
    if (childrenAgg.kind == "unread") {
        return MobileRowSignal(MobileSignalKind.UNREAD, unreadCount = childrenAgg.unreadCount.takeIf { it > 0 })
    }
    if (childrenAgg.kind == "running") return MobileRowSignal(MobileSignalKind.RUNNING)
    return own
}

private fun passMobileSourceForUnread(it: WorkItem, source: WorkSourceFilter): Boolean = when (source) {
    WorkSourceFilter.ALL -> true
    WorkSourceFilter.AUTO -> it.automated
    WorkSourceFilter.HAND -> !it.automated || it.manualUnread
}

fun isMobilePendingAction(
    it: WorkItem,
    delegatedParents: Set<String> = emptySet(),
    pendingSet: Set<String> = emptySet(),
    rootsWithKids: Set<String> = emptySet(),
): Boolean {
    if (isPrWorkItem(it)) return false
    return mobileRowSignal(it, delegatedParents, pendingSet, hasVisibleChildren = it.id in rootsWithKids).kind == MobileSignalKind.ACTION
}

fun isMobilePlainUnread(
    it: WorkItem,
    delegatedParents: Set<String> = emptySet(),
    pendingSet: Set<String> = emptySet(),
    rootsWithKids: Set<String> = emptySet(),
    source: WorkSourceFilter = WorkSourceFilter.HAND,
): Boolean {
    if (isPrWorkItem(it)) return false
    val sig = mobileRowSignal(it, delegatedParents, pendingSet, hasVisibleChildren = it.id in rootsWithKids)
    return sig.kind == MobileSignalKind.UNREAD && passMobileSourceForUnread(it, source)
}

fun isMobileUnreadOrAction(
    it: WorkItem,
    delegatedParents: Set<String> = emptySet(),
    pendingSet: Set<String> = emptySet(),
    rootsWithKids: Set<String> = emptySet(),
    source: WorkSourceFilter = WorkSourceFilter.HAND,
): Boolean =
    isMobilePendingAction(it, delegatedParents, pendingSet, rootsWithKids) ||
        isMobilePlainUnread(it, delegatedParents, pendingSet, rootsWithKids, source)

/** 移动端顶部「待处理 N」计数（与「未读 M」正交，跨来源覆盖所有 ACTION 待处理项，不含 PR） */
fun countMobilePendingAttention(
    items: List<WorkItem>,
    pendingSessionIds: List<String> = emptyList(),
    query: String = "",
    role: String = "",
): Int {
    val q = query.trim()
    val pendingSet = pendingSessionIds.filter { it.isNotEmpty() }.toSet()
    val scoped = items.filter { !isPrWorkItem(it) && matchesQuery(it, q) && (role.isEmpty() || whoName(it) == role) }
    val delegated = delegatedOnlyParentIds(scoped) { it ->
        (it.column == "needs-you" && !it.seen) || (sessionKeyOf(it) in pendingSet && !it.seen)
    }
    val rootsWithKids = rootsWithVisibleChildren(scoped)
    return scoped.count { isMobilePendingAction(it, delegated, pendingSet, rootsWithKids) }
}

/** 移动端顶部「未读 M」计数（与「待处理 N」正交，严格仅统计当前来源下的普通未读条目） */
fun countMobilePlainUnread(
    items: List<WorkItem>,
    pendingSessionIds: List<String> = emptyList(),
    source: WorkSourceFilter = WorkSourceFilter.HAND,
    query: String = "",
    role: String = "",
): Int {
    val q = query.trim()
    val pendingSet = pendingSessionIds.filter { it.isNotEmpty() }.toSet()
    val scoped = items.filter { !isPrWorkItem(it) && matchesQuery(it, q) && (role.isEmpty() || whoName(it) == role) }
    val delegated = delegatedOnlyParentIds(scoped) { it ->
        (it.column == "needs-you" && !it.seen) || (sessionKeyOf(it) in pendingSet && !it.seen)
    }
    val rootsWithKids = rootsWithVisibleChildren(scoped)
    return scoped.count { isMobilePlainUnread(it, delegated, pendingSet, rootsWithKids, source) }
}

/** 兼容统计：待处理 + 普通未读总数 */
fun countMobileUnreadAttention(
    items: List<WorkItem>,
    pendingSessionIds: List<String> = emptyList(),
    source: WorkSourceFilter = WorkSourceFilter.HAND,
    query: String = "",
    role: String = "",
): Int =
    countMobilePendingAttention(items, pendingSessionIds, query, role) +
        countMobilePlainUnread(items, pendingSessionIds, source, query, role)

/** 移动端安全一键「全部已读」目标列表（严格只包含普通未读，保留待处理 / 失败 / PR / 进行中） */
fun mobilePlainUnreadIds(
    items: List<WorkItem>,
    pendingSessionIds: List<String> = emptyList(),
    source: WorkSourceFilter = WorkSourceFilter.HAND,
    query: String = "",
    role: String = "",
): List<String> {
    val q = query.trim()
    val pendingSet = pendingSessionIds.filter { it.isNotEmpty() }.toSet()
    val scoped = items.filter { !isPrWorkItem(it) && matchesQuery(it, q) && (role.isEmpty() || whoName(it) == role) }
    val delegated = delegatedOnlyParentIds(scoped) { it ->
        (it.column == "needs-you" && !it.seen) || (sessionKeyOf(it) in pendingSet && !it.seen)
    }
    val rootsWithKids = rootsWithVisibleChildren(scoped)
    val seenIds = HashSet<String>()
    val out = mutableListOf<String>()
    for (it in scoped) {
        if (it.id in seenIds) continue
        if (!isMobilePlainUnread(it, delegated, pendingSet, rootsWithKids, source)) continue
        seenIds += it.id
        out += it.id
    }
    return out
}

private fun needsYouRep(
    root: WorkItem,
    children: List<WorkItem>?,
    isNeeds: (WorkItem) -> Boolean,
    pendingRequestedAt: Map<String, Long>,
): WorkItem {
    val waiting = mutableListOf<WorkItem>()
    if (isNeeds(root)) waiting += root
    children?.forEach { c -> if (isNeeds(c)) waiting += c }
    if (waiting.size <= 1) return waiting.firstOrNull() ?: root
    return waiting.sortedWith { a, b -> compareNeedsYou(a, b, pendingRequestedAt) }.first()
}

fun v4WorkSections(
    items: List<WorkItem>,
    recent: List<ai.ownward.app.data.RecentSession> = emptyList(),
    pendingSessionIds: List<String> = emptyList(),
    source: WorkSourceFilter = WorkSourceFilter.HAND,
    query: String = "",
    role: String = "",
    pinned: List<PinnedSession> = emptyList(),
    pendingRequestedAt: Map<String, Long> = emptyMap(),
    attentionFilter: WorkAttentionFilter = WorkAttentionFilter.ALL,
): List<WorkGroup> {
    val q = query.trim()
    val boardNonPr = items.filter { !isPrWorkItem(it) }
    val covered = boardNonPr.map(::sessionKeyOf).toSet()
    val merged = if (q.isEmpty()) boardNonPr else boardNonPr + recent.filter { it.id !in covered }.map(::recentSessionAsWorkItem)
    val pendingSet = pendingSessionIds.filter { it.isNotEmpty() }.toSet()

    fun rawNeedsYou(it: WorkItem): Boolean =
        (it.column == "needs-you" && !it.seen) || (sessionKeyOf(it) in pendingSet && !it.seen)
    fun passQueryRole(it: WorkItem): Boolean =
        matchesQuery(it, q) && (role.isEmpty() || whoName(it) == role)
    fun passSource(it: WorkItem): Boolean = when (source) {
        WorkSourceFilter.ALL -> true
        WorkSourceFilter.AUTO -> it.automated
        WorkSourceFilter.HAND -> !it.automated || it.manualUnread
    }

    val queryScoped = merged.filter(::passQueryRole)
    val scopedIds = queryScoped.map { it.id }.toSet()
    val delegatedParents = delegatedOnlyParentIds(queryScoped, ::rawNeedsYou)
    val rootsWithKids = rootsWithVisibleChildren(queryScoped)
    fun isNeedsYou(it: WorkItem): Boolean = it.id !in delegatedParents && rawNeedsYou(it)
    fun matchesPending(it: WorkItem): Boolean = isMobilePendingAction(it, delegatedParents, pendingSet, rootsWithKids)
    fun matchesPlainUnread(it: WorkItem): Boolean = isMobilePlainUnread(it, delegatedParents, pendingSet, rootsWithKids, source)
    fun matchesFilter(it: WorkItem): Boolean = when (attentionFilter) {
        WorkAttentionFilter.ALL -> true
        WorkAttentionFilter.PENDING -> matchesPending(it)
        WorkAttentionFilter.UNREAD -> matchesPlainUnread(it)
    }
    fun ownRead(it: WorkItem): Boolean =
        if (it.id in delegatedParents && !it.manualUnread && it.collaboration?.ownSeen != null) it.collaboration.ownSeen else it.seen

    val byUrgency = compareBy<WorkItem>({ childUrgency(it) }, { -it.lastAt })
    val placed = HashSet<String>()
    fun topLevel(list: List<WorkItem>): List<WorkItem> {
        val ids = list.map { it.id }.toSet()
        return list.filter { x -> x.collaboration?.rootTaskId.let { root -> root == null || root == x.id || root !in ids } }
    }

    val out = mutableListOf<WorkGroup>()

    // 0. 顶部独立「置顶」区：跨来源稳定置顶（按 pinnedAt 倒序），与下方严格去重，滑出 3 天窗口用快照兜底
    val pinnedParentIds = HashSet<String>()
    val pinnedItems = mutableListOf<WorkItem>()
    if (pinned.isNotEmpty()) {
        for (p in pinned.sortedByDescending { it.pinnedAt }) {
            if (p.ref.isBlank() || p.kind == "cc") continue
            val matches = queryScoped.filter {
                if (p.kind == "room") it.room?.id == p.ref || it.id == "room:${p.ref}"
                else it.kind != "pr" && it.kind != "ask" && it.room == null && !it.id.startsWith("room:") && (it.id == p.ref || it.links.sessionId == p.ref)
            }
            val best = matches.sortedWith(byUrgency).firstOrNull()
            if (best != null) {
                if (attentionFilter != WorkAttentionFilter.ALL) {
                    val hasMatchingChild = queryScoped.any { c ->
                        c.collaboration?.rootTaskId == best.id && c.id != best.id && matchesFilter(c)
                    }
                    if (!matchesFilter(best) && !hasMatchingChild) continue
                }
                if (best.id !in placed) {
                    placed += best.id
                    pinnedItems += best
                    pinnedParentIds += best.id
                }
            } else if (attentionFilter == WorkAttentionFilter.ALL) {
                val fb = pinnedFallbackWorkItem(p)
                if (passQueryRole(fb) && fb.id !in placed) {
                    placed += fb.id
                    pinnedItems += fb
                    pinnedParentIds += fb.id
                }
            }
        }
    }

    // 收集协作子任务（完整父子层级树）：只要父任务在当前池中可见，子任务（含 needs-you 弹卡子任务）始终挂载在父任务下，不拆平脱离父行
    val poolChildren = mutableMapOf<String, MutableList<WorkItem>>()
    for (it in queryScoped) {
        val rootId = it.collaboration?.rootTaskId
        if (rootId.isNullOrEmpty() || rootId == it.id || rootId !in scopedIds) continue
        val isPinnedParent = rootId in pinnedParentIds
        if (!isPinnedParent && !isNeedsYou(it) && !matchesPending(it) && !passSource(it)) continue
        if (attentionFilter != WorkAttentionFilter.ALL && !matchesFilter(it)) continue
        poolChildren.getOrPut(rootId) { mutableListOf() }.add(it)
    }
    for (list in poolChildren.values) {
        list.sortWith { a, b ->
            val ua = childUrgency(a); val ub = childUrgency(b)
            if (ua != ub) ua - ub
            else if (ua == 0) compareNeedsYou(a, b, pendingRequestedAt)
            else b.lastAt.compareTo(a.lastAt)
        }
    }

    fun attach(
        parents: List<WorkItem>,
        allowChild: (WorkItem) -> Boolean = { true },
        into: MutableMap<String, List<WorkItem>> = linkedMapOf(),
    ): MutableMap<String, List<WorkItem>> {
        for (p in parents) {
            val raw = poolChildren[p.id] ?: continue
            val picked = raw.filter { it.id !in placed && allowChild(it) }
            if (picked.isEmpty()) continue
            picked.forEach { placed += it.id }
            into[p.id] = picked
        }
        return into
    }

    if (pinnedItems.isNotEmpty()) {
        val childrenByRoot = attach(pinnedItems)
        out += WorkGroup("pinned", tr("置顶", "Pinned"), pinnedItems, emptyList(), childrenByRoot)
    }

    // 1. 「等你」区：两级分层排序 + 保留完整协作父子层级树 + 与置顶区去重（UNREAD 筛选下跳过）
    if (attentionFilter != WorkAttentionFilter.UNREAD) {
        val unclaimedIds = queryScoped.filter { it.id !in placed }.map { it.id }.toSet()
        val parentsWithNeedsChild = HashSet<String>()
        for ((rootId, kids) in poolChildren) {
            if (rootId in unclaimedIds && kids.any { it.id !in placed && isNeedsYou(it) }) {
                parentsWithNeedsChild += rootId
            }
        }
        val needsRoots = queryScoped.filter { it ->
            if (it.id in placed) return@filter false
            if (it.id in parentsWithNeedsChild) return@filter true
            if (!isNeedsYou(it)) return@filter false
            val rootId = it.collaboration?.rootTaskId
            if (!rootId.isNullOrEmpty() && rootId != it.id && rootId in unclaimedIds && poolChildren[rootId]?.any { c -> c.id == it.id } == true) {
                return@filter false
            }
            true
        }.toMutableList()
        if (needsRoots.isNotEmpty()) {
            needsRoots.forEach { placed += it.id }
            val childrenByRoot = attach(needsRoots)
            needsRoots.sortWith { a, b ->
                compareNeedsYou(
                    needsYouRep(a, childrenByRoot[a.id], ::isNeedsYou, pendingRequestedAt),
                    needsYouRep(b, childrenByRoot[b.id], ::isNeedsYou, pendingRequestedAt),
                    pendingRequestedAt,
                )
            }
            out += WorkGroup("needs-you", tr("等你", "Needs you"), needsRoots, emptyList(), childrenByRoot)
        }
    }

    // 2. 其余分组（在跑 / 已完成）：PR 已移出工作区交由今日页静默查看
    val nonNeeds = queryScoped.filter { it ->
        if (it.id in placed) return@filter false
        if (isNeedsYou(it)) return@filter false
        if (attentionFilter == WorkAttentionFilter.PENDING) {
            matchesPending(it) || (poolChildren[it.id]?.any { c -> c.id !in placed && matchesPending(c) } == true)
        } else {
            passSource(it)
        }
    }

    val defs = listOf(
        "running" to tr("在跑", "Running"),
        "done" to tr("已完成", "Completed"),
    )
    for ((key, label) in defs) {
        val bucket = nonNeeds.filter { it ->
            if (it.id in placed) return@filter false
            if (attentionFilter != WorkAttentionFilter.ALL) {
                val hasMatchingChild = poolChildren[it.id]?.any { c -> c.id !in placed && matchesFilter(c) } == true
                if (!matchesFilter(it) && !hasMatchingChild) return@filter false
            }
            val gk = effectiveGroupKey(it, delegatedParents)
            if (gk == "needs-you") key == "done" else gk == key
        }
        val unseenTop = topLevel(bucket.filter { !ownRead(it) })
        unseenTop.forEach { placed += it.id }
        val childrenByRoot = attach(unseenTop)

        val seenTop = if (attentionFilter != WorkAttentionFilter.ALL) emptyList()
        else topLevel(bucket.filter { ownRead(it) && it.id !in placed })
        seenTop.forEach { placed += it.id }
        if (seenTop.isNotEmpty()) attach(seenTop, allowChild = { ownRead(it) }, into = childrenByRoot)

        if (unseenTop.isNotEmpty() || seenTop.isNotEmpty()) {
            out += WorkGroup(key, label, unseenTop, seenTop, childrenByRoot)
        }
    }
    return out
}

/** 兼容旧布尔参数签名 */
fun v4WorkSections(
    items: List<WorkItem>,
    recent: List<ai.ownward.app.data.RecentSession> = emptyList(),
    pendingSessionIds: List<String> = emptyList(),
    source: WorkSourceFilter = WorkSourceFilter.HAND,
    query: String = "",
    role: String = "",
    pinned: List<PinnedSession> = emptyList(),
    pendingRequestedAt: Map<String, Long> = emptyMap(),
    unreadOnly: Boolean,
): List<WorkGroup> = v4WorkSections(
    items = items,
    recent = recent,
    pendingSessionIds = pendingSessionIds,
    source = source,
    query = query,
    role = role,
    pinned = pinned,
    pendingRequestedAt = pendingRequestedAt,
    attentionFilter = if (unreadOnly) WorkAttentionFilter.UNREAD else WorkAttentionFilter.ALL,
)

data class RoutineReportEntry(val key: String, val item: WorkItem, val count: Int)

fun routineReports(items: List<WorkItem>): List<RoutineReportEntry> {
    val autoItems = items
        .filter { it.automated && it.column != "needs-you" }
        .sortedByDescending { it.lastAt }
    val order = mutableListOf<String>()
    val byKey = mutableMapOf<String, RoutineReportEntry>()
    for (it in autoItems) {
        val title = it.title.ifEmpty { it.id }
        val k = "${it.who.roleId.orEmpty()}::$title"
        val existing = byKey[k]
        if (existing != null) {
            byKey[k] = existing.copy(count = existing.count + 1)
        } else {
            order += k
            byKey[k] = RoutineReportEntry(k, it, 1)
        }
    }
    return order.mapNotNull { byKey[it] }
}

fun noteNameMatches(files: List<ai.ownward.app.data.VaultNoteFile>, query: String): List<ai.ownward.app.data.VaultNoteFile> {
    val terms = query.lowercase().trim().split(Regex("\\s+")).filter { it.isNotEmpty() }
    if (terms.isEmpty()) return files
    return files.filter { f ->
        val rel = f.relPath.lowercase()
        terms.all { rel.contains(it) }
    }
}

data class ParsedNote(val props: List<Pair<String, String>>, val body: String)

fun stripNoteFrontmatter(raw: String): ParsedNote {
    val lines = raw.split("\n")
    if (lines.firstOrNull()?.trim() != "---") return ParsedNote(emptyList(), raw)
    val endIdx = lines.drop(1).indexOfFirst { val t = it.trim(); t == "---" || t == "..." }.let { if (it < 0) -1 else it + 1 }
    if (endIdx < 0) return ParsedNote(emptyList(), raw)
    val props = mutableListOf<Pair<String, String>>()
    for (line in lines.subList(1, endIdx)) {
        val colon = line.indexOf(':')
        if (colon <= 0) continue
        val k = line.substring(0, colon).trim()
        val v = line.substring(colon + 1).trim().trim('"', '\'')
        if (k.isNotEmpty() && !k.startsWith("#") && v.isNotEmpty()) props += k to v
    }
    val body = lines.subList(endIdx + 1, lines.size).joinToString("\n")
    return ParsedNote(props, body)
}

data class ItemStatus(val tone: String, val text: String, val count: Int? = null)

/** 每行那一句状态：等你说为什么等你（暖色）；在跑说走到哪；有结论给结论第一句。tone = wait | run | done | bad */
fun itemStatus(it: WorkItem): ItemStatus = when (it.column) {
    "needs-you" -> ItemStatus(
        if (failedUnseen(it) || Regex("失败|没过|待确认").containsMatchIn(it.reason)) "bad" else "wait",
        it.reason.ifEmpty { tr("等你处理", "Needs you") },
        if (it.pending > 1) it.pending else null,
    )
    "running" -> {
        val cur = it.nodes.firstOrNull { n -> n.state == "running" }
        ItemStatus("run", if (cur != null && it.nodes.size > 2) cur.label + (cur.model?.let { m -> " · $m" } ?: "") else it.reason.ifEmpty { tr("在办", "In progress") })
    }
    else -> if (failedUnseen(it)) ItemStatus("bad", it.reason.ifEmpty { tr("失败", "Failed") }) else ItemStatus("done", it.conclusion.ifEmpty { it.reason })
}

/** 点一行去哪：任务 / 线程 → 那个会话（线程带第几问）；ask → 主助手（移动端没有主助手页，展示结论）；PR → 外链 */
sealed class WorkTarget {
    data class Session(val sessionId: String, val threadIndex: Int? = null) : WorkTarget()
    object Assistant : WorkTarget()
    data class Url(val url: String) : WorkTarget()
    object None : WorkTarget()
}

fun workTarget(it: WorkItem): WorkTarget = when (it.kind) {
    "ask" -> WorkTarget.Assistant
    "pr" -> (it.links.url ?: it.links.prUrl)?.takeIf { u -> u.startsWith("https://") || u.startsWith("http://") }
        ?.let { u -> WorkTarget.Url(u) } ?: WorkTarget.None
    else -> {
        val sid = it.links.sessionId.ifEmpty { if (it.kind == "task") it.id else "" }
        if (sid.isEmpty()) WorkTarget.None
        else WorkTarget.Session(sid, if (it.kind == "thread") it.links.threadIndex else null)
    }
}

/* ---------------- 时间（web/src/time.ts 同口径） ---------------- */
/** 多久前：90 秒内按秒、90 分钟内按分、48 小时内按时，再往后按天。时间差与时区无关 */
fun ageText(ms: Long, now: Long): String {
    if (ms <= 0) return ""
    val s = maxOf(0L, Math.round((now - ms) / 1000.0))
    return when {
        s < 90 -> tr("${s}s 前", "${s}s ago")
        s < 5400 -> tr("${Math.round(s / 60.0)}m 前", "${Math.round(s / 60.0)}m ago")
        s < 172800 -> tr("${Math.round(s / 3600.0)}h 前", "${Math.round(s / 3600.0)}h ago")
        else -> tr("${Math.round(s / 86400.0)}d 前", "${Math.round(s / 86400.0)}d ago")
    }
}

/** 列表上的时间：48 小时内说多久前；更早的写日期时刻（MM/dd HH:mm），按 daemon 的时区（/api/state.timezone），不认手机本地 */
fun workTimeLabel(ms: Long, now: Long, timezone: String?): String {
    if (ms <= 0) return ""
    if (now - ms < 172_800_000L) return ageText(ms, now)
    val zone = runCatching { timezone?.takeIf { it.isNotBlank() }?.let { java.time.ZoneId.of(it) } }.getOrNull()
        ?: java.time.ZoneId.systemDefault()
    return java.time.format.DateTimeFormatter.ofPattern("MM/dd HH:mm").withZone(zone).format(java.time.Instant.ofEpochMilli(ms))
}

/** 行上的第二行：谁 · 多久前 */
fun workSubtitle(it: WorkItem, now: Long, timezone: String?): String =
    listOf(whoName(it), workTimeLabel(it.lastAt, now, timezone)).filter { s -> s.isNotEmpty() }.joinToString(" · ")

/** 线程卡进会话后定位：第一项起点 ≤ 这一问 ord 的最后一项（user 消息不折叠，通常正好落在那条上）；找不到是 -1 */
fun threadFeedIndex(feed: List<FeedItem>, ord: Int): Int = feed.indexOfLast { it.index <= ord }
