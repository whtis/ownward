// 共享预期表：＋ 新建的联系人分组 / 排序 / 搜索与 web/src/new/contacts.test.ts 同一组角色夹具、同一组期望。
import Foundation
import Testing
@testable import Ownward

private func r(_ id: String, name: String? = nil, description: String = "", type: String = "project", origin: String = "auto", status: String = "active",
               primaryProject: String? = nil, projects: [String] = [], dirs: [String]? = nil, conflict: Bool = false) -> AgentRole {
    AgentRole(id: id, name: name ?? id, description: description, type: type, origin: origin, status: status, primaryProject: primaryProject ?? id,
              projects: projects, dirs: dirs ?? ["/ws/\(id)"], conflict: conflict)
}
private let ROLES = [
    r("erp", name: "ERP Owner", description: "客户管理后台"),
    r("api-gateway", name: "api-gateway Owner"),
    r("ops", name: "运维", type: "lead", origin: "domain", primaryProject: "", dirs: ["/ws"]),
    r("arch", name: "架构负责人", type: "lead", origin: "", primaryProject: "", projects: ["erp", "api-gateway"], dirs: ["/ws/erp", "/ws/api-gateway"]),
    r("old", status: "archived"),
    r("dup", conflict: true),
    r("nodir", primaryProject: "", dirs: []),
]

@Suite(.lang(.zh))
struct NewModelTests {
    @Test func 分组_归档冲突没目录的不列() {
        let g = contactGroups(roles: ROLES, recent: [], query: "")
        #expect(g.map(\.key) == ["assistant", "owner", "domain", "cross", "other"])
        #expect(g.first { $0.key == "owner" }!.items.map(\.id) == ["role:api-gateway", "role:erp"])
        #expect(g.first { $0.key == "domain" }!.items.map(\.id) == ["role:ops"])
        #expect(g.first { $0.key == "cross" }!.items.map(\.id) == ["role:arch"])
        #expect(g.first { $0.key == "other" }!.items.map(\.id) == ["dir"])
        #expect(g.map(\.label) == ["主助手", "项目 Owner", "领域角色", "跨项目角色", "其他"])
        #expect(roleUsable(ROLES[4]) == false)
        #expect([roleGroupKey(ROLES[2]), roleKindLabel(ROLES[2]), roleKindLabel(ROLES[0]), roleKindLabel(ROLES[3])] == ["domain", "领域角色", "项目 Owner", "职能负责人"])
    }

    @Test func 最近派过活的角色排前面_其余按名字() {
        // zh 排序：汉字在拉丁字母前（同 web localeCompare "zh"）
        #expect(sortRoles(ROLES, recent: [RecentRoleUse(roleName: "ERP Owner", lastAt: 5), RecentRoleUse(roleName: "ERP Owner", lastAt: 2)]).map(\.id) == ["erp", "arch", "ops", "api-gateway"])
    }

    @Test func 搜索() {
        func keys(_ q: String, roles: [AgentRole]? = ROLES) -> [String] { contactGroups(roles: roles, recent: [], query: q).flatMap { $0.items.map(\.id) } }
        #expect(keys("客户") == ["role:erp"])
        #expect(keys("api-gateway") == ["role:api-gateway", "role:arch"])
        #expect(keys("owner erp") == ["role:erp"])
        #expect(contactGroups(roles: ROLES, recent: [], query: "主助手").map(\.key) == ["assistant"])
        #expect(contactGroups(roles: nil, recent: [], query: "").map(\.key) == ["assistant", "other"])
        #expect(contactMatches("", ["x"]))
        #expect(ContactKey.role("erp").wire == "role:erp")
    }

    @Test func 名字下面那一行与头像色() {
        #expect(contactSub(ROLES[0]) == "erp · 客户管理后台")
        #expect(contactSub(ROLES[3]) == "erp、api-gateway")
        #expect(roleHue(ROLES[0]) == roleColor("ERP Owner", "erp"))
    }
}
