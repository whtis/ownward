package ai.ownward.app.ui

import ai.ownward.app.data.AgentRole
import ai.ownward.app.data.AssistantResult
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

// 共享预期表：与 web/src/new/contacts.test.ts 一一对应（同一份 ROLES 夹具）
private fun r(id: String, name: String = id, status: String = "active", type: String = "project", origin: String = "auto", primaryProject: String = id,
              dirs: List<String> = listOf("/ws/$id"), description: String = "", projects: List<String> = emptyList(), conflict: Boolean = false) =
    AgentRole(id = id, name = name, description = description, type = type, origin = origin, status = status, primaryProject = primaryProject, projects = projects, dirs = dirs, conflict = conflict)

private val ROLES = listOf(
    r("erp", name = "ERP Owner", description = "客户管理后台"),
    r("api-gateway", name = "api-gateway Owner"),
    r("ops", name = "运维", origin = "domain", type = "lead", primaryProject = "", dirs = listOf("/ws")),
    r("arch", name = "架构负责人", type = "lead", origin = "", primaryProject = "", projects = listOf("erp", "api-gateway"), dirs = listOf("/ws/erp", "/ws/api-gateway")),
    r("old", status = "archived"),
    r("dup", conflict = true),
    r("nodir", primaryProject = "", dirs = emptyList()),
)

class ContactsModelTest {
    @Test fun `分组：主助手 项目 Owner 领域 跨项目 其他；归档 冲突 没目录的不列`() {
        val g = contactGroups(ROLES, emptyList(), "")
        assertEquals(listOf("assistant", "owner", "domain", "cross", "other"), g.map { it.key })
        assertEquals(listOf("role:api-gateway", "role:erp"), g.first { it.key == "owner" }.items.map { it.key })
        assertEquals(listOf("role:ops"), g.first { it.key == "domain" }.items.map { it.key })
        assertEquals(listOf("role:arch"), g.first { it.key == "cross" }.items.map { it.key })
        assertEquals(listOf("dir"), g.first { it.key == "other" }.items.map { it.key })
        assertFalse(roleUsable(ROLES[4]))
        assertEquals(listOf("domain", "领域角色", "项目 Owner", "职能负责人"), listOf(roleGroupKey(ROLES[2]), roleKindLabel(ROLES[2]), roleKindLabel(ROLES[0]), roleKindLabel(ROLES[3])))
    }

    @Test fun `最近派过活的角色排前面，其余按名字（汉字在拉丁字母前）`() {
        assertEquals(listOf("erp", "arch", "ops", "api-gateway"), sortRoles(ROLES, listOf("ERP Owner" to 5L, "ERP Owner" to 2L)).map { it.id })
    }

    @Test fun `搜索：按名字 项目 描述，空格分词都要命中；没有角色列表时其余几组照样在`() {
        assertEquals(listOf("role:erp"), contactGroups(ROLES, emptyList(), "客户").flatMap { g -> g.items.map { it.key } })
        assertEquals(listOf("role:api-gateway", "role:arch"), contactGroups(ROLES, emptyList(), "api-gateway").flatMap { g -> g.items.map { it.key } })
        assertEquals(listOf("role:erp"), contactGroups(ROLES, emptyList(), "owner erp").flatMap { g -> g.items.map { it.key } })
        assertEquals(listOf("assistant"), contactGroups(ROLES, emptyList(), "主助手").map { it.key })
        assertEquals(listOf("assistant", "other"), contactGroups(null, emptyList(), "").map { it.key })
        assertTrue(contactMatches("", "x"))
    }

    @Test fun `发出去之后要选中的卡：主助手 as 加消息 id；角色 任务 id；取不到 null 等 SSE`() {
        assertEquals("as:u9", newCardId("assistant", AssistantResult(ok = true, id = "u9")))
        assertEquals(null, newCardId("assistant", AssistantResult(ok = true)))
        assertEquals("20261104-abcd", newCardId("role:erp", AssistantResult(ok = true, taskId = "20261104-abcd")))
        assertEquals(null, newCardId("role:erp", AssistantResult(ok = true, taskId = "")))
    }
}
