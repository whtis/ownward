// ＋ 新建的「联系人」：主助手 / 角色（项目 Owner / 领域角色 / 跨项目角色）/ 其他（随便问、指定目录派任务）。
// 分组、排序、搜索是纯逻辑，web/src/new/contacts.ts 的移动端同口径实现（NewModelTests ↔ contacts.test.ts 同一张表）。
// 角色按最近派过活的排前面（会话列表里同名角色的最近时间），其余按名字（zh 排序：汉字在拉丁字母前，同 web localeCompare "zh"）。
import Foundation

enum ContactKey: Hashable, Sendable {
    case assistant, dir
    case role(String)
    var wire: String {
        switch self {
        case .assistant: "assistant"
        case .dir: "dir"
        case .role(let id): "role:" + id
        }
    }
}

struct Contact: Equatable, Sendable, Identifiable {
    let key: ContactKey
    let name: String
    let sub: String
    var role: AgentRole? = nil
    var id: String { key.wire }
}

struct ContactGroup: Equatable, Sendable, Identifiable {
    let key: String              // assistant | owner | domain | cross | other
    let label: String
    let items: [Contact]
    var id: String { key }
}

/// 角色分组（web roles/model.ts roleGroup）：领域角色单独一组；其余按 type
func roleGroupKey(_ r: AgentRole) -> String { r.origin == "domain" ? "domain" : r.type == "project" ? "owner" : "cross" }
var roleGroupDefs: [(key: String, label: String)] { [("owner", tr("项目 Owner", "Project owners")), ("domain", tr("领域角色", "Domain roles")), ("cross", tr("跨项目角色", "Cross-project roles"))] }

/// 能派：在岗、没冲突、登记过目录或主项目（web roleUsable）
func roleUsable(_ r: AgentRole) -> Bool { r.status != "archived" && !r.conflict && (!r.dirs.isEmpty || !r.primaryProject.isEmpty) }

/// 名字下面那一行：主项目（没有就前三个项目）· 描述
func contactSub(_ r: AgentRole) -> String {
    let proj = !r.primaryProject.isEmpty ? r.primaryProject : r.projects.prefix(3).joined(separator: "、")
    return [proj, r.description].filter { !$0.isEmpty }.joined(separator: " · ")
}

/// 头像色：与「工作」列表同一个哈希（roleColor(名字, 主项目)），同一个角色在两处一个颜色
func roleHue(_ r: AgentRole) -> String { roleColor(r.name, r.primaryProject) }

struct RecentRoleUse: Sendable { let roleName: String; let lastAt: Int64 }

func sortRoles(_ roles: [AgentRole], recent: [RecentRoleUse]) -> [AgentRole] {
    var last: [String: Int64] = [:]
    for s in recent where !s.roleName.isEmpty { if (last[s.roleName] ?? 0) <= s.lastAt { last[s.roleName] = s.lastAt } }
    let zh = Locale(identifier: "zh")
    return roles.filter(roleUsable).enumerated().sorted { a, b in
        let (la, lb) = (last[a.element.name] ?? 0, last[b.element.name] ?? 0)
        if la != lb { return la > lb }
        let c = a.element.name.compare(b.element.name, locale: zh)
        return c == .orderedSame ? a.offset < b.offset : c == .orderedAscending
    }.map(\.element)
}

/// 搜索：大小写不敏感，空格分词都要命中（空查询全中——Swift 的 contains("") 是 false，这里显式挡）
func contactMatches(_ q: String, _ hay: [String]) -> Bool {
    let words = q.lowercased().split(whereSeparator: \.isWhitespace).map(String.init)
    if words.isEmpty { return true }
    let s = hay.joined(separator: " ").lowercased()
    return words.allSatisfy { s.contains($0) }
}

func contactGroups(roles: [AgentRole]?, recent: [RecentRoleUse], query q: String) -> [ContactGroup] {
    var out: [ContactGroup] = []
    if contactMatches(q, ["Ownward", tr("主助手", "Assistant"), "assistant"]) {
        out.append(ContactGroup(key: "assistant", label: tr("主助手", "Assistant"), items: [Contact(key: .assistant, name: "Ownward", sub: tr("说一句，它判断交给哪个角色；拿不准才问你", "Say it once; it decides which role takes it and only asks when unsure"))]))
    }
    let sorted = sortRoles(roles ?? [], recent: recent).filter { r in
        contactMatches(q, [r.name, r.primaryProject, r.description] + r.projects + r.dirs)
    }
    for g in roleGroupDefs {
        let items = sorted.filter { roleGroupKey($0) == g.key }.map { r in
            Contact(key: .role(r.id), name: r.name.isEmpty ? r.id : r.name, sub: contactSub(r), role: r)
        }
        if !items.isEmpty { out.append(ContactGroup(key: g.key, label: g.label, items: items)) }
    }
    var other: [Contact] = []
    if contactMatches(q, [tr("指定目录派任务", "Dispatch to a folder"), tr("派发", "Dispatch"), tr("目录", "Folder"), "dir"]) { other.append(Contact(key: .dir, name: tr("指定目录派任务", "Dispatch to a folder"), sub: tr("选目录、引擎、模型，自己派一个任务", "Pick a folder, engine and model and dispatch a task yourself"))) }
    if !other.isEmpty { out.append(ContactGroup(key: "other", label: tr("其他", "Other"), items: other)) }
    return out
}

/// 草稿态发出去之后，看板上那张新卡的 id：主助手的一问是 as:<那一问的 id>，派给角色的是任务号；取不到是 nil（等 SSE `work`）
func draftCardId(_ target: NewTarget, sendId: String?, taskId: String?) -> String? {
    switch target {
    case .assistant: return sendId.flatMap { $0.isEmpty ? nil : "as:" + $0 }
    case .role: return taskId.flatMap { $0.isEmpty ? nil : $0 }
    }
}
