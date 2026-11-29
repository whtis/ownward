package ai.ownward.app.ui

import ai.ownward.app.data.AgentRole

// ＋ 新建的「联系人」：主助手 / 项目 Owner / 领域角色 / 跨项目角色 / 其他（随便问、指定目录派任务）。
// web/src/new/contacts.ts 的移动端同口径实现，预期表对应 contacts.test.ts（ContactsModelTest）。纯逻辑，不碰 Compose。

data class Contact(val key: String, val name: String, val sub: String, val role: AgentRole? = null)
data class ContactGroup(val key: String, val label: String, val items: List<Contact>)

val ROLE_GROUP_DEFS = listOf("owner" to tr("项目 Owner", "Project owner"), "domain" to tr("领域角色", "Domain roles"), "cross" to tr("跨项目角色", "Cross-project roles"))

fun roleGroupKey(r: AgentRole): String = if (r.origin == "domain") "domain" else if (r.type == "project") "owner" else "cross"

/** 能派活的角色：在岗、无冲突、有目录（或有主项目） */
fun roleUsable(r: AgentRole): Boolean = r.status != "archived" && !r.conflict && (r.dirs.isNotEmpty() || r.primaryProject.isNotEmpty())

/** 名字下面那一行：主项目（没有就前三个项目）· 描述 */
fun contactSub(r: AgentRole): String =
    listOf(r.primaryProject.ifEmpty { r.projects.take(3).joinToString(tr("、", ", ")) }, r.description).filter { it.isNotEmpty() }.joinToString(" · ")

private fun isHan(cp: Int) = Character.UnicodeScript.of(cp) == Character.UnicodeScript.HAN

/** 名字排序：与 JS localeCompare(…, "zh") 一致——汉字（按拼音）排在拉丁字母前。
 *  JVM 的 Collator 不做 CLDR 的 Hani 前置，这里显式先按「首字是不是汉字」分，再交给 zh Collator */
private val zhCollator: java.text.Collator = java.text.Collator.getInstance(java.util.Locale.CHINESE)
val zhNameOrder: Comparator<String> = Comparator { a, b ->
    val ha = a.isNotEmpty() && isHan(a.codePointAt(0))
    val hb = b.isNotEmpty() && isHan(b.codePointAt(0))
    if (ha != hb) (if (ha) -1 else 1) else zhCollator.compare(a, b)
}

/** 最近派过活的排前面（看板上同名角色的最近时间），其余按名字 */
fun sortRoles(roles: List<AgentRole>, recent: List<Pair<String, Long>>): List<AgentRole> {
    val last = HashMap<String, Long>()
    for ((name, at) in recent) if (name.isNotEmpty() && (last[name] ?: 0) <= at) last[name] = at
    return roles.filter(::roleUsable).sortedWith(
        compareByDescending<AgentRole> { last[it.name] ?: 0L }.thenComparing({ it.name }, zhNameOrder),
    )
}

/** 搜索：大小写不敏感，空格分词都要命中 */
fun contactMatches(q: String, vararg hay: String?): Boolean {
    val words = q.trim().lowercase().split(Regex("\\s+")).filter { it.isNotEmpty() }
    if (words.isEmpty()) return true
    val s = hay.joinToString(" ") { it.orEmpty() }.lowercase()
    return words.all { s.contains(it) }
}

fun contactGroups(roles: List<AgentRole>?, recent: List<Pair<String, Long>>, q: String): List<ContactGroup> {
    val out = mutableListOf<ContactGroup>()
    if (contactMatches(q, "Ownward", tr("主助手", "Assistant"), "assistant"))
        out += ContactGroup("assistant", tr("主助手", "Assistant"), listOf(Contact("assistant", "Ownward", tr("说一句，它判断交给哪个角色；拿不准才问你", "Say what you need; it picks the role and only asks you when unsure"))))
    val sorted = sortRoles(roles.orEmpty(), recent).filter { r ->
        contactMatches(q, r.name, r.primaryProject, r.description, *r.projects.toTypedArray(), *r.dirs.toTypedArray())
    }
    for ((key, label) in ROLE_GROUP_DEFS) {
        val items = sorted.filter { roleGroupKey(it) == key }.map { Contact("role:${it.id}", it.name.ifEmpty { it.id }, contactSub(it), it) }
        if (items.isNotEmpty()) out += ContactGroup(key, label, items)
    }
    val other = mutableListOf<Contact>()
    if (contactMatches(q, tr("指定目录派任务", "Dispatch to a folder"), tr("派发", "dispatch"), tr("目录", "folder"), "dir")) other += Contact("dir", tr("指定目录派任务", "Dispatch to a folder"), tr("选目录、引擎、模型，自己派一个任务", "Pick the folder, engine and model and dispatch it yourself"))
    if (other.isNotEmpty()) out += ContactGroup("other", tr("其他", "Other"), other)
    return out
}

/** 看板上的最近：每个角色名最后一次动静（排序用） */
fun recentFromWork(items: List<ai.ownward.app.data.WorkItem>): List<Pair<String, Long>> =
    items.filter { it.who.roleName.isNotEmpty() }.map { it.who.roleName to it.lastAt }

/** 发出去之后回工作列表要选中的那张卡：主助手的一问 = `as:<消息 id>`，派给角色 = 任务 id；取不到是 null（等 SSE `work`） */
fun newCardId(target: String, res: ai.ownward.app.data.AssistantResult): String? = when {
    target == "assistant" -> res.id?.takeIf { it.isNotEmpty() }?.let { "as:$it" }
    else -> res.taskId?.takeIf { it.isNotEmpty() }
}
