// 与 daemon 的契约一一对应（src/actions.ts、src/kernel/sessions/service.ts、src/chat.ts 等），
// 字段名与 android/app/.../data/Models.kt 保持一致。服务端字段会演进：缺字段/null 一律落默认值
// （@Defaulted），未知字段忽略（Codable 默认行为）。
import Foundation

// MARK: - 缺省值解码

protocol DefaultValue { static var defaultValue: Self { get } }
extension String: DefaultValue { static var defaultValue: String { "" } }
extension Int: DefaultValue { static var defaultValue: Int { 0 } }
extension Int64: DefaultValue { static var defaultValue: Int64 { 0 } }
extension Double: DefaultValue { static var defaultValue: Double { 0 } }
extension Bool: DefaultValue { static var defaultValue: Bool { false } }
extension Array: DefaultValue { static var defaultValue: [Element] { [] } }
extension Dictionary: DefaultValue { static var defaultValue: [Key: Value] { [:] } }

/// `@Defaulted var title: String`：键缺失、值为 null 或类型不匹配时取类型默认值，对齐 Kotlin 的默认参数。
@propertyWrapper
struct Defaulted<T: Decodable & DefaultValue>: Decodable {
    var wrappedValue: T
    init(wrappedValue: T) { self.wrappedValue = wrappedValue }
    init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        wrappedValue = (try? c.decode(T.self)) ?? T.defaultValue
    }
}
extension Defaulted: Sendable where T: Sendable {}
extension Defaulted: Equatable where T: Equatable {}
extension Defaulted: Hashable where T: Hashable {}
extension KeyedDecodingContainer {
    func decode<T>(_ type: Defaulted<T>.Type, forKey key: Key) throws -> Defaulted<T> {
        (try? decodeIfPresent(Defaulted<T>.self, forKey: key)) ?? Defaulted(wrappedValue: T.defaultValue)
    }
}

/// 毫秒时间戳：整数 / 浮点数字（如 stat.mtimeMs 输出的 1796375571557.461）或 ISO 串都收，解不出 / 缺键落 0（android EpochMsSerializer / epochMsOf 同口径）
@propertyWrapper
struct EpochMs: Decodable, Sendable, Equatable, Hashable {
    var wrappedValue: Int64
    init(wrappedValue: Int64) { self.wrappedValue = wrappedValue }

    static func decodeValue(from c: SingleValueDecodingContainer) -> Int64? {
        if c.decodeNil() { return nil }
        if (try? c.decode(Bool.self)) != nil { return nil }
        if let i = try? c.decode(Int64.self) { return i }
        if let n = try? c.decode(Double.self), n.isFinite {
            let f = floor(n)
            if f >= Double(Int64.min), f < Double(Int64.max) { return Int64(f) }
            return nil
        }
        if let s = try? c.decode(String.self) {
            let trimmed = s.trimmingCharacters(in: .whitespacesAndNewlines)
            if let i = Int64(trimmed) { return i }
            if let n = Double(trimmed), n.isFinite {
                let f = floor(n)
                if f >= Double(Int64.min), f < Double(Int64.max) { return Int64(f) }
                return nil
            }
            if let d = TimeFormat.parse(trimmed) { return Int64((d.timeIntervalSince1970 * 1000).rounded()) }
        }
        return nil
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        wrappedValue = Self.decodeValue(from: c) ?? 0
    }
}
extension KeyedDecodingContainer {
    func decode(_ type: EpochMs.Type, forKey key: Key) throws -> EpochMs {
        (try? decodeIfPresent(EpochMs.self, forKey: key)) ?? EpochMs(wrappedValue: 0)
    }
}

/// 可选毫秒时间戳：兼容整数与浮点 JSON 数字，缺键 / null 落 nil
@propertyWrapper
struct OptionalEpochMs: Decodable, Sendable, Equatable, Hashable {
    var wrappedValue: Int64?
    init(wrappedValue: Int64? = nil) { self.wrappedValue = wrappedValue }
    init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        wrappedValue = EpochMs.decodeValue(from: c)
    }
}
extension KeyedDecodingContainer {
    func decode(_ type: OptionalEpochMs.Type, forKey key: Key) throws -> OptionalEpochMs {
        (try? decodeIfPresent(OptionalEpochMs.self, forKey: key)) ?? OptionalEpochMs(wrappedValue: nil)
    }
}

/// 任意 JSON（权限请求的 input 形状由工具决定）
indirect enum JSONValue: Codable, Equatable, Hashable, Sendable {
    case string(String), number(Double), bool(Bool), null
    case array([JSONValue]), object([String: JSONValue])

    init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if c.decodeNil() { self = .null }
        else if let b = try? c.decode(Bool.self) { self = .bool(b) }
        else if let n = try? c.decode(Double.self) { self = .number(n) }
        else if let s = try? c.decode(String.self) { self = .string(s) }
        else if let a = try? c.decode([JSONValue].self) { self = .array(a) }
        else if let o = try? c.decode([String: JSONValue].self) { self = .object(o) }
        else { throw DecodingError.dataCorruptedError(in: c, debugDescription: "unsupported JSON") }
    }
    func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        switch self {
        case .string(let s): try c.encode(s)
        case .number(let n): try c.encode(n)
        case .bool(let b): try c.encode(b)
        case .null: try c.encodeNil()
        case .array(let a): try c.encode(a)
        case .object(let o): try c.encode(o)
        }
    }
    subscript(key: String) -> JSONValue? { if case .object(let o) = self { return o[key] } else { return nil } }
    var stringValue: String? { if case .string(let s) = self { return s } else { return nil } }
    var boolValue: Bool? {
        switch self { case .bool(let b): return b; case .string(let s): return s == "true"; default: return nil }
    }
    var arrayValue: [JSONValue]? { if case .array(let a) = self { return a } else { return nil } }
}

// MARK: - 状态 / 今日

struct StateSnapshot: Decodable, Sendable, Equatable {
    @Defaulted var now: String
    @Defaulted var pid: Int64
    @Defaulted var queue: Int
    var vaultToday: String?
    @Defaulted var allowFullAccess: Bool          // architecture.allowFullAccess：bypass 权限的服务端门
    @Defaulted var dispatchDefaults: DispatchDefaults   // config dispatch.defaults（派任务预填，前端不硬编码）
    var timezone: String?                          // daemon 的 config.timezone：时间格式化按它，不按手机本地时区（老 daemon 不下发）
    var assistantName: String? = nil               // 主助手自定义称呼（老 daemon 不下发时回退 Ownward）
}

/// config dispatch.defaults = {dir, model, effort, permission, codex, provider}，字段全可缺
struct DispatchDefaults: Decodable, Sendable, Equatable {
    var dir: String?
    var model: String?
    var effort: String?
    var permission: String?   // safe | bypass
    var codex: Bool?          // 旧开关；provider 优先
    var provider: String?     // claude | codex | codebuddy
    init() {}
}
extension DispatchDefaults: DefaultValue { static var defaultValue: DispatchDefaults { DispatchDefaults() } }

/// POST /api/work、/api/cc/adopt、/api/task/adopt-terminal 的成功体：{ok, msg, task}。
/// task 是完整 WorkTask，形状随服务端演进——只取 id，别整包强类型
struct DispatchResult: Decodable, Sendable, Equatable {
    @Defaulted var ok: Bool
    @Defaulted var msg: String
    var task: JSONValue?
    var taskId: String? { task?["id"]?.stringValue.flatMap { $0.isEmpty ? nil : $0 } }
}

struct ProjectDir: Decodable, Sendable, Equatable, Hashable, Identifiable {
    @Defaulted var name: String
    @Defaulted var dir: String
    var id: String { dir }
}

// MARK: - 角色（src/roles.ts + src/role-auto.ts，字段与 android data/Models.kt 一致）

/// 角色：type=project 是项目 Owner / 项目专家，type=lead 是跨项目角色 / 职能负责人；origin=auto 是 Ownward 自动建的。
/// origin=domain 是领域角色（管没有仓库的那类活，形状上是 type=project，primaryProject 是 vault 里的虚拟项目，对人没意义）
struct AgentRole: Decodable, Sendable, Equatable, Hashable, Identifiable {
    var id: String
    @Defaulted var name: String
    @Defaulted var description: String
    var type: String = "lead"            // lead | project
    @Defaulted var origin: String        // "" = 人建的 | auto | domain
    var status: String = "active"        // active | archived
    @Defaulted var scope: String         // work | private | ""（不分流）
    @Defaulted var primaryProject: String
    @Defaulted var projects: [String]
    @Defaulted var dirs: [String]        // 本机工作目录：派任务时第一个当主目录，其余当附加目录
    @Defaulted var conflict: Bool        // 同 id 两份 / 同项目两个在岗专家：服务端一概拒绝操作
    @Defaulted var conflictMsg: String

    enum CodingKeys: String, CodingKey {
        case id, name, description, type, origin, status, scope, primaryProject, projects, dirs, conflict, conflictMsg
    }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        _name = try c.decode(Defaulted<String>.self, forKey: .name)
        _description = try c.decode(Defaulted<String>.self, forKey: .description)
        type = (try? c.decodeIfPresent(String.self, forKey: .type)) ?? nil ?? "lead"
        _origin = try c.decode(Defaulted<String>.self, forKey: .origin)
        status = (try? c.decodeIfPresent(String.self, forKey: .status)) ?? nil ?? "active"
        _scope = try c.decode(Defaulted<String>.self, forKey: .scope)
        _primaryProject = try c.decode(Defaulted<String>.self, forKey: .primaryProject)
        _projects = try c.decode(Defaulted<[String]>.self, forKey: .projects)
        _dirs = try c.decode(Defaulted<[String]>.self, forKey: .dirs)
        _conflict = try c.decode(Defaulted<Bool>.self, forKey: .conflict)
        _conflictMsg = try c.decode(Defaulted<String>.self, forKey: .conflictMsg)
    }
    /// 单测 / 预览用
    init(id: String, name: String = "", description: String = "", type: String = "lead", origin: String = "",
         status: String = "active", scope: String = "", primaryProject: String = "", projects: [String] = [],
         dirs: [String] = [], conflict: Bool = false, conflictMsg: String = "") {
        self.id = id; self.name = name; self.description = description; self.type = type; self.origin = origin
        self.status = status; self.scope = scope; self.primaryProject = primaryProject; self.projects = projects
        self.dirs = dirs; self.conflict = conflict; self.conflictMsg = conflictMsg
    }
}

/// GET /api/roles。dispatchRole=true 才说明 /api/work 收 role 键——老 daemon 也有这个接口，但给它发 role 会整包 400
struct RolesResponse: Decodable, Sendable {
    @Defaulted var ok: Bool = false
    @Defaulted var roles: [AgentRole] = []
    @Defaulted var dispatchRole: Bool = false
    @Defaulted var autoRole: Bool = false
}

/// POST /api/roles/resolve：「自动」会落到谁（只读预览，不建任何东西）。
/// by 往后四个是领域角色带来的，老 daemon 不下发：主目录不是仓库时按任务描述匹配领域角色，
/// 没匹配上的几种情况（还没写描述 / 都不像 / 拿不准 / 模型失败）给人看的话在 reason 里
struct RoleAutoPick: Decodable, Sendable, Equatable {
    @Defaulted var roleId: String = ""
    @Defaulted var name: String = ""
    @Defaulted var willCreate: Bool = false
    @Defaulted var reason: String = ""
    @Defaulted var by: String = ""                   // "task" = 按任务描述匹配
    @Defaulted var needsTask: Bool = false           // by=task 但还没写任务描述
    @Defaulted var candidates: [RoleRefLite] = []    // by=task 且拿不准：要人从这几个里手选（派发时 auto 不会替人挑）
    @Defaulted var why: String = ""                  // 匹配上时的一句依据
}

/// 预览里点到的角色：只有 {id, name}
struct RoleRefLite: Decodable, Sendable, Equatable, Hashable, Identifiable {
    @Defaulted var id: String = ""
    @Defaulted var name: String = ""
}

/// 跨了 ≥2 个项目且没有角色同时管它们：possible=false 时 reason 说为什么建不成（工作/私人混搭）
struct RoleCross: Decodable, Sendable, Equatable {
    @Defaulted var possible: Bool = false
    @Defaulted var reason: String = ""
    @Defaulted var name: String = ""
    @Defaulted var labels: [String] = []
    @Defaulted var slugs: [String] = []
    @Defaulted var dirs: [String] = []
}

struct RolePreview: Decodable, Sendable, Equatable {
    @Defaulted var ok: Bool = false
    @Defaulted var msg: String = ""
    var auto: RoleAutoPick? = nil
    var cross: RoleCross? = nil
}

/// GET /api/roles/suggestions 的一条：近 90 天同时动过这几个项目、又没有角色同时管它们
struct RoleSuggestion: Decodable, Sendable, Equatable, Identifiable {
    var key: String
    @Defaulted var scope: String = ""
    @Defaulted var slugs: [String] = []
    @Defaulted var labels: [String] = []
    @Defaulted var dirs: [String] = []
    @Defaulted var count: Int = 0
    @Defaulted var lastAt: String = ""
    @Defaulted var name: String = ""
    var id: String { key }
}

struct RoleSuggestions: Decodable, Sendable {
    @Defaulted var ok: Bool = false
    @Defaulted var suggestions: [RoleSuggestion] = []
}

/// POST /api/roles/cross 等建角色接口：{ok, msg, role, created}
struct RoleMutation: Decodable, Sendable {
    @Defaulted var ok: Bool = false
    @Defaulted var msg: String = ""
    var role: AgentRole? = nil
    @Defaulted var created: Bool = false
}

/// GET /api/fs/dirs：目录浏览严格限制在服务端 architecture.allowedRoots 内（src/fs-browse.ts）。
/// path=null 是「授权根视图」：entries 是各个 allowedRoot，本身不可选。
struct FsDirEntry: Decodable, Sendable, Equatable, Hashable, Identifiable {
    @Defaulted var name: String
    @Defaulted var path: String
    @Defaulted var git: Bool
    var id: String { path }
}

struct FsDirListing: Decodable, Sendable, Equatable {
    @Defaulted var ok: Bool
    var path: String?
    var parent: String?
    @Defaulted var entries: [FsDirEntry]
    @Defaulted var truncated: Bool
    @Defaulted var msg: String
}

struct ActionRef: Decodable, Sendable, Equatable {
    var chat_id: String?
    var task_id: String?
    var url: String?
    var mail_id: String?
    var note: String?
    var vet_id: String?
    var role_id: String?
    var investigated_at: String?
    init() {}
}
extension ActionRef: DefaultValue { static var defaultValue: ActionRef { ActionRef() } }

struct ActionItem: Decodable, Sendable, Equatable, Identifiable {
    var id: String
    @Defaulted var kind: String      // reply | review | approve | follow_up | decide
    @Defaulted var source: String
    @Defaulted var title: String
    @Defaulted var reason: String
    @Defaulted var state: String     // open | snoozed | processing | resolved | dismissed
    @Defaulted var createdAt: String
    @Defaulted var updatedAt: String
    var snoozedUntil: String?
    @Defaulted var ref: ActionRef
    var stage: ActionStage?          // 预制草稿（Staged Actions）的摘要；正文另走 GET /api/actions/stage?id=
    @Defaulted var options: [String] = [] // 决策卡（外接扩展开的）的选项

    var kindLabel: String {
        switch kind {
        case "reply": "回复"; case "review": "评审"; case "approve": "审批"
        case "follow_up": "跟进"; case "decide": "决策"; default: kind
        }
    }
}

struct AttentionItem: Decodable, Sendable, Equatable, Identifiable {
    var taskId: String
    @Defaulted var project: String
    @Defaulted var backend: String
    @Defaulted var kind: String      // stuck | done
    @Defaulted var title: String
    @Defaulted var detail: String
    @Defaulted var age: Int64
    @Defaulted var since: Int64
    var id: String { taskId }
}

struct AskMetaOption: Decodable, Sendable, Equatable, Hashable {
    @Defaulted var label: String
    @Defaulted var description: String
}

struct RememberHint: Decodable, Sendable, Equatable, Hashable {
    @Defaulted var kind: String       // bash | tool
    @Defaulted var pattern: String
    @Defaulted var risky: Bool
    var scopeText: String {
        let p = pattern.count > 32 ? String(pattern.prefix(32)) + "…" : pattern
        return kind == "bash" ? tr("「\(p)」这类命令", "“\(p)” commands") : tr("\(p) 工具", "the \(p) tool")
    }
}

struct Meeting: Decodable, Sendable, Equatable, Hashable {
    @Defaulted var id: String
    @Defaulted var title: String
    @Defaulted var start: String
    @Defaulted var end: String
    var organizer: String?
    var meetingUrl: String?
}

// MARK: - 任务 / agent 会话

struct WorkTask: Decodable, Sendable, Equatable, Identifiable {
    var id: String
    @Defaulted var project: String
    var projectDir: String?
    @Defaulted var cwd: String
    @Defaulted var task: String
    var title: String?
    @Defaulted var mode: String      // terminal | claude-bg | codex-bg
    var engine: Bool?
    var model: String?
    @Defaulted var status: String    // running | exited | done
    @Defaulted var startedAt: String
    var endedAt: String?
    var exitCode: Int?
    var ccSessionId: String?         // terminal 任务认领到的底层 Claude 会话（旁观/接管到引擎用）
    var roleId: String?              // 接这个任务的角色（src/role-auto.ts，派发时定死）
    var roleName: String?
}

struct RecentSession: Decodable, Sendable, Equatable, Identifiable {
    var id: String
    @Defaulted var project: String
    @Defaulted var title: String
    @Defaulted var mode: String
    @Defaulted var status: String
    @Defaulted var startedAt: String
    @EpochMs var lastAt: Int64     // epoch ms
    @Defaulted var msgs: Int
    @Defaulted var userMsgs: Int
    @Defaulted var last: String
    // 跨引擎接力后 mode 不再反映真实引擎：新 daemon 下发 backend/providerId，老 daemon 缺省回退 mode
    var backend: String?
    var providerId: String?
    var roleName: String?            // 接这个任务的角色；老 daemon 不下发
    var automated: Bool? = nil
}

struct ToolVerify: Decodable, Sendable, Equatable, Hashable {
    @Defaulted var label: String
    @Defaulted var scope: String
    var ok: Bool?
}

struct SessionReceipt: Decodable, Sendable, Equatable, Hashable {
    @Defaulted var id: String
    @Defaulted var kind: String             // delivery | signoff
    @Defaulted var taskId: String
    var sessionId: String?
    var decisionId: String?
    var actionId: String?
    var jobId: String?
    @Defaulted var title: String
    @Defaulted var choiceLabel: String
    @Defaulted var actedAt: String
    var via: String?                        // web | lark | mobile | api | vertical
    var reason: String?
    var action: String?                     // stage-ship | stage | pr | push | skip
    @Defaulted var status: String           // running | waiting_idle | shipped | staged | pr_opened | pushed | skipped | shelved | decided | failed
    var phase: String?
    var updatedAt: String?
    var endedAt: String?
    var branch: String?
    var targetBranch: String?
    var commitSha: String?
    var pushed: Bool?
    var deployed: Bool?
    var previewUrl: String?
    var prUrl: String?
    var failureStage: String?
    var errorSummary: String?
    var summary: String?

    var isActive: Bool { status == "running" || status == "waiting_idle" }
}

struct TurnEnd: Decodable, Sendable, Equatable, Hashable {
    @Defaulted var type: String
    @Defaulted var at: String
    var commandId: String?
    var reason: String?

    init(type: String = "", at: String = "", commandId: String? = nil, reason: String? = nil) {
        self._type = Defaulted(wrappedValue: type)
        self._at = Defaulted(wrappedValue: at)
        self.commandId = commandId
        self.reason = reason
    }
}

struct DevMsg: Decodable, Sendable, Equatable, Hashable {
    var role: String                 // user | assistant | tool | system | thinking
    @Defaulted var text: String
    var name: String?                // name="image" 的 tool 消息 = 图片行
    @Defaulted var ts: String
    var images: [String]?            // /api/agent-image/... 绝对路径
    var callId: String?              // 稳定工具调用 ID，用于去重计数与关联结果
    var toolName: String?            // 规范工具名（Bash / Read / apply_edits / $ …）
    var outcome: String?             // ok | error | partial | denied | unknown
    var exitCode: Int?
    var editedPaths: [String]?       // 经工具结果证实写入的文件路径
    var askUser: AssistantAskUser?   // 会话内 AskUserQuestion / ask_question 结构化提问卡
    var verify: ToolVerify?
    var receipt: SessionReceipt?     // 会话内交付 / 拍板回执卡

    init(
        role: String,
        text: String = "",
        name: String? = nil,
        ts: String = "",
        images: [String]? = nil,
        callId: String? = nil,
        toolName: String? = nil,
        outcome: String? = nil,
        exitCode: Int? = nil,
        editedPaths: [String]? = nil,
        askUser: AssistantAskUser? = nil,
        verify: ToolVerify? = nil,
        receipt: SessionReceipt? = nil
    ) {
        self.role = role
        self._text = Defaulted(wrappedValue: text)
        self.name = name
        self._ts = Defaulted(wrappedValue: ts)
        self.images = images
        self.callId = callId
        self.toolName = toolName
        self.outcome = outcome
        self.exitCode = exitCode
        self.editedPaths = editedPaths
        self.askUser = askUser
        self.verify = verify
        self.receipt = receipt
    }
}

/// 会话 DTO 的 pending[] 元素（src/contract/decisions.ts SessionPendingApproval）：Runner 投影的旧形状 + Decision 的身份与策略判断。
/// at：Runner 链是 ISO 串、legacy 链是毫秒数，两种都解成毫秒（@EpochMs；以前 @Defaulted 把 ISO 串落成 0，收件箱排序全乱）。
/// decisionId=nil：还没被判（超过 90 秒宽限才露出来），只能走旧 /api/dev/decision。
struct PendingPerm: Decodable, Sendable, Equatable, Hashable, Identifiable {
    var requestId: String
    @Defaulted var toolName: String
    var input: JSONValue?
    @EpochMs var at: Int64
    @Defaulted var brief: String
    var remember: RememberHint?
    var decisionId: String?
    var kind: String?                    // tool | bash | question | signoff
    var policy: DecisionPolicy?
    var rememberLimit: String?           // none | session | any
    var question: String?
    var options: [AskMetaOption]?
    var multiSelect: Bool?
    var gate: String?                    // evolve | routine | memory | vet | other
    var id: String { requestId }

    init(requestId: String, toolName: String = "", input: JSONValue? = nil, at: Int64 = 0, brief: String = "", remember: RememberHint? = nil,
         decisionId: String? = nil, kind: String? = nil, policy: DecisionPolicy? = nil, rememberLimit: String? = nil,
         question: String? = nil, options: [AskMetaOption]? = nil, multiSelect: Bool? = nil, gate: String? = nil) {
        self.requestId = requestId
        self._toolName = Defaulted(wrappedValue: toolName)
        self.input = input
        self._at = EpochMs(wrappedValue: at)
        self._brief = Defaulted(wrappedValue: brief)
        self.remember = remember
        self.decisionId = decisionId
        self.kind = kind
        self.policy = policy
        self.rememberLimit = rememberLimit
        self.question = question
        self.options = options
        self.multiSelect = multiSelect
        self.gate = gate
    }
}

// MARK: - 审批 Decision（kernel/approval；GET /api/decisions/:id、SSE `decision`、POST 回包与 409 体）

struct DecisionPolicy: Decodable, Sendable, Equatable, Hashable {
    @Defaulted var verdict: String       // allow | ask | deny
    @Defaulted var why: String
}

struct DecisionSubject: Decodable, Sendable, Equatable {
    @Defaulted var toolName: String
    var command: String?
    @Defaulted var brief: String
    var question: String?
    var options: [AskMetaOption]?
    var multiSelect: Bool?
}

struct DecisionOutcome: Decodable, Sendable, Equatable {
    @Defaulted var by: String            // policy | rule | human | timeout | all-access
    @Defaulted var choice: String        // allow | deny | answer
    var answer: String?
    var remember: String?
    @Defaulted var at: String
    var via: String?                     // web | lark | mobile | api
    var note: String?
}

struct Decision: Decodable, Sendable, Equatable {
    @Defaulted var id: String
    @Defaulted var taskId: String
    @Defaulted var sessionId: String
    @Defaulted var requestId: String
    @Defaulted var kind: String
    var subject: DecisionSubject?
    var policy: DecisionPolicy?
    @Defaulted var state: String         // pending | decided | expired
    @Defaulted var requestedAt: String
    var outcome: DecisionOutcome?
    var origin: String?                  // runner | action
    var actionId: String?                // signoff 背后的 Action id
    var gate: String?                    // evolve | routine | memory | vet | other
    /// 派生字段（2026-11 起 /api/decisions 与 SSE `decision` 都带）：none / session / any。老 daemon 没有 → nil，才去会话 pending[] 补
    var rememberLimit: String?
    /// 派生字段（2026-11 起，服务端一处算）：question/signoff → false；rememberLimit=session 或命令任一段命中风险键表（git push / sudo / rm -rf …）→ true。
    /// 老 daemon 没有 → nil，胶囊条退回只看 rememberLimit
    var risky: Bool?
}

/// POST /api/decisions/:id 的回包；失败体也是这个形状（409 DECISION_ALREADY_SETTLED 带当时那条 decision）
struct DecideResult: Decodable, Sendable {
    @Defaulted var ok: Bool
    @Defaulted var msg: String
    var errorCode: String?
    var decision: Decision?
}

/// POST /api/dev/approval-mode 的回包
struct ApprovalModeResult: Decodable, Sendable {
    @Defaulted var ok: Bool
    @Defaulted var msg: String
    var mode: String?
    @Defaulted var approved: Int
}

// MARK: - 工作：一件事的服务端投影（src/work-items.ts WorkItem；GET /api/work/items 与 SSE `work` 同形）

struct WorkWho: Decodable, Sendable, Equatable, Hashable {
    var roleId: String?
    @Defaulted var roleName: String
    @Defaulted var project: String
    var color: String?                   // 角色表里配的 #rrggbb；没有就按名字哈希（roleColor）
}

struct WorkLinks: Decodable, Sendable, Equatable, Hashable {
    @Defaulted var sessionId: String
    var threadIndex: Int?
    var prUrl: String?
    var url: String?
}

struct WorkNode: Decodable, Sendable, Equatable, Hashable {
    var stage: String?
    @Defaulted var label: String
    @Defaulted var state: String         // pending | running | done | failed | waiting | skipped
    var model: String?
    var n: Int?
}

struct WorkCollaboration: Decodable, Sendable, Equatable, Hashable {
    @Defaulted var rootTaskId: String
    @Defaulted var total: Int
    @Defaulted var running: Int
    @Defaulted var needsAttention: Int
    @Defaulted var reported: Int
    var ownColumn: String? = nil
    var ownFailed: Bool? = nil
    var ownSeen: Bool? = nil
}

struct CollaborationNode: Decodable, Sendable, Equatable, Hashable, Identifiable {
    @Defaulted var id: String
    var taskId: String?
    var parentTaskId: String?
    @Defaulted var depth: Int
    @Defaulted var title: String
    @Defaulted var roleName: String
    @Defaulted var purpose: String      // work | review | research
    @Defaulted var state: String        // running | waiting | reported | ended | failed | unknown | missing
    @Defaulted var summary: String
    @Defaulted var prUrl: String
}

struct CollaborationView: Decodable, Sendable, Equatable, Hashable {
    @Defaulted var rootTaskId: String
    @Defaulted var nodes: [CollaborationNode]
    @Defaulted var truncated: Bool
    @EpochMs var lastAt: Int64
    @Defaulted var running: Int
    @Defaulted var needsAttention: Int
    @Defaulted var reported: Int
}

struct WorkRoomInfo: Decodable, Sendable, Equatable, Hashable {
    @Defaulted var id: String
    @Defaulted var stage: String
    @Defaulted var status: String
    var activeSeat: String? = nil
    @Defaulted var participantCount: Int
    @Defaulted var autoHops: Int
    @Defaulted var maxAutoHops: Int
    var devTaskId: String? = nil

    init(
        id: String = "",
        stage: String = "",
        status: String = "",
        activeSeat: String? = nil,
        participantCount: Int = 0,
        autoHops: Int = 0,
        maxAutoHops: Int = 0,
        devTaskId: String? = nil
    ) {
        _id = Defaulted(wrappedValue: id)
        _stage = Defaulted(wrappedValue: stage)
        _status = Defaulted(wrappedValue: status)
        self.activeSeat = activeSeat
        _participantCount = Defaulted(wrappedValue: participantCount)
        _autoHops = Defaulted(wrappedValue: autoHops)
        _maxAutoHops = Defaulted(wrappedValue: maxAutoHops)
        self.devTaskId = devTaskId
    }
}

struct WorkItem: Decodable, Sendable, Equatable, Hashable, Identifiable {
    var id: String
    @Defaulted var kind: String          // task | thread | ask | pr
    @Defaulted var title: String         // 人的原话（workItemTitle）
    var headline: String? = nil          // 服务端浓缩短标题（≤ 24 字）
    @Defaulted var who: WorkWho
    @Defaulted var column: String        // needs-you | running | done
    @Defaulted var reason: String
    @Defaulted var pending: Int
    @Defaulted var nodes: [WorkNode]
    @Defaulted var conclusion: String
    @EpochMs var lastAt: Int64
    var startedAt: String?
    @Defaulted var links: WorkLinks
    @Defaulted var seen: Bool
    @Defaulted var fresh: Bool
    @Defaulted var acts: [String]
    /// 服务端显式给的（W8 评审 H1 / H2，src/work-items.ts）：failed = 失败 / 待确认 / 没办成且没看过；aged = failure（失败过 24h，留在 done 列）| pr（7 天没动静的 PR）
    var failed: Bool? = nil
    var aged: String? = nil
    var collaboration: WorkCollaboration? = nil
    var automated: Bool? = nil
    var fromAssistant: Bool? = nil
    var manualUnread: Bool? = nil
    var unreadCount: Int? = nil
    var room: WorkRoomInfo? = nil

    init(
        id: String,
        kind: String = "task",
        title: String = "",
        headline: String? = nil,
        who: WorkWho = WorkWho(roleId: nil, roleName: "", project: "", color: nil),
        column: String = "done",
        reason: String = "",
        pending: Int = 0,
        nodes: [WorkNode] = [],
        conclusion: String = "",
        lastAt: Int64 = 0,
        startedAt: String? = nil,
        links: WorkLinks = WorkLinks(sessionId: "", threadIndex: nil, prUrl: nil, url: nil),
        seen: Bool = false,
        fresh: Bool = false,
        acts: [String] = [],
        failed: Bool? = nil,
        aged: String? = nil,
        collaboration: WorkCollaboration? = nil,
        automated: Bool? = nil,
        fromAssistant: Bool? = nil,
        manualUnread: Bool? = nil,
        unreadCount: Int? = nil,
        room: WorkRoomInfo? = nil
    ) {
        self.id = id
        _kind = Defaulted(wrappedValue: kind)
        _title = Defaulted(wrappedValue: title)
        self.headline = headline
        _who = Defaulted(wrappedValue: who)
        _column = Defaulted(wrappedValue: column)
        _reason = Defaulted(wrappedValue: reason)
        _pending = Defaulted(wrappedValue: pending)
        _nodes = Defaulted(wrappedValue: nodes)
        _conclusion = Defaulted(wrappedValue: conclusion)
        _lastAt = EpochMs(wrappedValue: lastAt)
        self.startedAt = startedAt
        _links = Defaulted(wrappedValue: links)
        _seen = Defaulted(wrappedValue: seen)
        _fresh = Defaulted(wrappedValue: fresh)
        _acts = Defaulted(wrappedValue: acts)
        self.failed = failed
        self.aged = aged
        self.collaboration = collaboration
        self.automated = automated
        self.fromAssistant = fromAssistant
        self.manualUnread = manualUnread
        self.unreadCount = unreadCount
        self.room = room
    }
}
extension WorkWho: DefaultValue { static var defaultValue: WorkWho { WorkWho(roleId: nil, roleName: "", project: "", color: nil) } }
extension WorkLinks: DefaultValue { static var defaultValue: WorkLinks { WorkLinks(sessionId: "", threadIndex: nil, prUrl: nil, url: nil) } }

struct WorkColumns: Decodable, Sendable, Equatable {
    @Defaulted var needsYou: Int
    @Defaulted var running: Int
    @Defaulted var done: Int
    enum CodingKeys: String, CodingKey { case needsYou = "needs-you", running, done }
}

struct PinnedSession: Decodable, Sendable, Equatable, Hashable {
    @Defaulted var kind: String          // task | cc | room
    @Defaulted var ref: String
    var project: String? = nil
    var title: String? = nil
    var cwd: String? = nil
    @EpochMs var pinnedAt: Int64
}

struct PinnedSessionsResponse: Decodable, Sendable, Equatable {
    @Defaulted var ok: Bool
    @Defaulted var pinned: [PinnedSession]
}

struct WorkItemsPayload: Decodable, Sendable, Equatable {
    @Defaulted var items: [WorkItem]
    var columns: WorkColumns?
    @Defaulted var generatedAt: String
    var pinned: [PinnedSession]? = nil
    var archivedCount: Int? = nil
}

/// GET /api/sessions/archived 的回包：普通会话、主对话事卡与协作室的归档索引
struct ArchivedSessionsIndex: Decodable, Sendable, Equatable {
    @Defaulted var ok: Bool
    @Defaulted var archived: [String: Int64]
    @Defaulted var assistantArchived: [String: String]
    @Defaulted var roomsArchived: [String: Int64]
}

/// POST /api/sessions/archive 与 /api/assistant/archive 的回包（含双向联动同步 ID）
struct SessionArchiveResult: Decodable, Sendable, Equatable {
    @Defaulted var ok: Bool
    @Defaulted var msg: String
    @Defaulted var ids: [String]
    @Defaulted var syncedThreadIds: [String]
    @Defaulted var syncedTaskIds: [String]
    @Defaulted var syncedRoomIds: [String]
}

/// GET /api/search 的单条命中（含已归档会话、主对话事卡与协作室）
struct SearchHit: Decodable, Sendable, Equatable, Identifiable {
    @Defaulted var taskId: String
    var snippet: String? = nil
    @Defaulted var project: String
    @Defaulted var title: String
    @Defaulted var archived: Bool
    @EpochMs var lastAt: Int64
    var id: String { "\(taskId):\(lastAt)" }
}

struct SearchResponse: Decodable, Sendable, Equatable {
    @Defaulted var ok: Bool
    @Defaulted var q: String
    @Defaulted var hits: [SearchHit]
}

/// POST /api/work/items/seen-all 的回包：安全一键全部已读（保留待处理项计数，并返 marked 供撤销）
struct WorkSeenAllResult: Decodable, Sendable, Equatable {
    @Defaulted var ok: Bool
    @Defaulted var msg: String
    @Defaulted var marked: [String]
    @Defaulted var preservedActionCount: Int
}

/// GET /api/work/items/:id 的线程切片（线程卡；ord = 会话全量消息里的下标，进会话后定位用）
struct WorkThreadMsg: Decodable, Sendable, Equatable, Hashable {
    @Defaulted var role: String
    @Defaulted var text: String
    @Defaulted var ts: String
}
struct WorkThreadSlice: Decodable, Sendable, Equatable {
    @Defaulted var index: Int
    @Defaulted var fromOrd: Int
    var toOrd: Int?
    @Defaulted var ask: String
    @Defaulted var startedAt: String
    @Defaulted var messages: [WorkThreadMsg]
}

/// 一段的产物（src/work-item.ts stageArtifacts）：只留人看得懂的字段。verdict 在 test 段是 {passed, failed}，在 review 段是 pass | changes
struct StageArtifacts: Decodable, Sendable, Equatable {
    var route: String?
    var reason: String?
    var plan: String?
    var verify: [String] = []
    var summary: String?
    var files: [String] = []
    var testVerdict: TestVerdict?
    var reviewVerdict: String?
    var noTests = false
    var failures: [String] = []
    var issues: [ReviewIssue] = []
    var declined: [DeclinedIssue] = []

    struct TestVerdict: Equatable, Sendable { var passed: Bool; var failed: [String] }
    struct ReviewIssue: Equatable, Sendable, Hashable { var file: String; var problem: String; var fix: String }
    struct DeclinedIssue: Equatable, Sendable, Hashable { var issue: String; var why: String }

    init() {}
    init(from decoder: Decoder) throws {
        let o = (try? JSONValue(from: decoder)) ?? .object([:])
        func str(_ v: JSONValue?) -> String? { v?.stringValue.flatMap { $0.isEmpty ? nil : $0 } }
        func strs(_ v: JSONValue?) -> [String] { (v?.arrayValue ?? []).compactMap(\.stringValue) }
        route = str(o["route"]); reason = str(o["reason"]); plan = str(o["plan"]); summary = str(o["summary"])
        verify = strs(o["verify"]); files = strs(o["files"]); failures = strs(o["failures"])
        noTests = o["noTests"]?.boolValue == true
        switch o["verdict"] {
        case .object(let v)?: testVerdict = TestVerdict(passed: v["passed"]?.boolValue == true, failed: strs(v["failed"]))
        case .string(let v)?: reviewVerdict = v
        default: break
        }
        issues = (o["issues"]?.arrayValue ?? []).map {
            ReviewIssue(file: $0["file"]?.stringValue ?? "", problem: $0["problem"]?.stringValue ?? "", fix: $0["fix"]?.stringValue ?? "")
        }
        declined = (o["declined"]?.arrayValue ?? []).map { DeclinedIssue(issue: $0["issue"]?.stringValue ?? "", why: $0["why"]?.stringValue ?? "") }
    }
    var isEmpty: Bool { self == StageArtifacts() }
}
extension StageArtifacts: DefaultValue { static var defaultValue: StageArtifacts { StageArtifacts() } }

struct PipelineRunView: Decodable, Sendable, Equatable {
    @Defaulted var stage: String
    @Defaulted var label: String
    @Defaulted var n: Int
    @Defaulted var model: String
    @Defaulted var startedAt: String
    @Defaulted var endedAt: String
    @Defaulted var outcome: String       // done | failed | interrupted | unknown | cancelled
    @Defaulted var note: String
    @Defaulted var followUp: String
    @Defaulted var summary: String
    @Defaulted var artifacts: StageArtifacts
}

struct PipelineRelease: Decodable, Sendable, Equatable {
    @Defaulted var reached: [String]
    @Defaulted var missing: [String]
    @Defaulted var released: Bool
    @Defaulted var releasedWhen: [String]
}
extension PipelineRelease: DefaultValue { static var defaultValue: PipelineRelease { PipelineRelease() } }
extension PipelineRelease { init() { _reached = Defaulted(wrappedValue: []); _missing = Defaulted(wrappedValue: []); _released = Defaulted(wrappedValue: false); _releasedWhen = Defaulted(wrappedValue: []) } }

struct PipelineDetail: Decodable, Sendable, Equatable {
    @Defaulted var status: String
    @Defaulted var route: String         // answer | do | simple | code | ""
    @Defaulted var note: String
    @Defaulted var prUrl: String
    @Defaulted var base: String
    @Defaulted var integrated: Bool
    @Defaulted var released: Bool
    @Defaulted var release: PipelineRelease
    @Defaulted var nodes: [WorkNode]
    @Defaulted var runs: [PipelineRunView]
}

/// GET /api/work/items/:id 的 item（src/work-item.ts workItemView）：任务本身 + 最终答复 + 流水线
struct WorkItemDetail: Decodable, Sendable, Equatable {
    @Defaulted var id: String
    @Defaulted var title: String
    @Defaulted var roleName: String
    @Defaulted var project: String
    @Defaulted var status: String
    var exitCode: Int? = nil
    @Defaulted var startedAt: String
    @Defaulted var pending: Int
    @Defaulted var turn: String
    @Defaulted var final: String
    var pipeline: PipelineDetail?
}

/// GET /api/work/items/:id（src/workbench.ts workItemDetail）：任务 / 线程有 item；as: / pr: 只有 card
struct WorkItemDetailResponse: Decodable, Sendable, Equatable {
    var item: WorkItemDetail?
    var card: WorkItem?
    @Defaulted var ask: String
    @Defaulted var report: String
    var thread: WorkThreadSlice?
    var collaboration: CollaborationView? = nil
}

// MARK: - 主助手（src/assistant.ts threadState；GET /api/assistant）

struct AssistantDispatch: Decodable, Sendable, Equatable, Hashable {
    @Defaulted var taskId: String
    var roleId: String?
    var roleName: String?
    var project: String?
    @Defaulted var mode: String          // new | follow
}
struct AssistantAskOption: Decodable, Sendable, Equatable, Hashable {
    @Defaulted var roleId: String
    @Defaulted var name: String
    var why: String?
}
struct AssistantAsk: Decodable, Sendable, Equatable, Hashable {
    @Defaulted var options: [AssistantAskOption]
    @Defaulted var instruction: String
}
struct AssistantReport: Decodable, Sendable, Equatable, Hashable {
    @Defaulted var taskId: String
    var roleName: String?
    var project: String?
    @Defaulted var outcome: String       // done | interrupted | unknown | cancelled | failed
    var truncated: Bool?
}
struct AskUserAnswers: Decodable, Sendable, Equatable, Hashable {
    @Defaulted var askId: String
    @Defaulted var picks: [AskPick]
    init(askId: String, picks: [AskPick]) { _askId = Defaulted(wrappedValue: askId); _picks = Defaulted(wrappedValue: picks) }
}
struct AssistantImage: Decodable, Sendable, Equatable, Hashable {
    @Defaulted var file: String
    @Defaulted var mediaType: String
    init(file: String = "", mediaType: String = "") {
        _file = Defaulted(wrappedValue: file); _mediaType = Defaulted(wrappedValue: mediaType)
    }
}
struct AssistantUpload: Decodable, Sendable, Equatable, Hashable, Identifiable {
    var id: String { name }
    @Defaulted var name: String
    @Defaulted var bytes: Int64
    init(name: String = "", bytes: Int64 = 0) {
        _name = Defaulted(wrappedValue: name); _bytes = Defaulted(wrappedValue: bytes)
    }
}
struct UploadStageResult: Decodable, Sendable, Equatable {
    @Defaulted var ok: Bool
    @Defaulted var msg: String
    @Defaulted var name: String
    @Defaulted var bytes: Int64
}
struct AssistantRoleProposalLite: Decodable, Sendable, Equatable, Hashable {
    @Defaulted var id: String
    @Defaulted var name: String
    @Defaulted var description: String
    @Defaulted var status: String
    @Defaulted var dispatch: Bool
    var roleId: String? = nil
    var taskId: String? = nil
    var msg: String? = nil
}

struct AssistantMsg: Decodable, Sendable, Equatable, Hashable, Identifiable {
    @Defaulted var id: String
    @Defaulted var role: String          // user | assistant
    @Defaulted var text: String
    @Defaulted var ts: String
    var replyTo: String?
    var threadId: String?
    var delivery: String?
    var divider: Bool?
    var error: Bool?
    var reportFor: String?
    var resolves: String?
    var dispatch: AssistantDispatch?
    var ask: AssistantAsk?
    var report: AssistantReport?
    @Defaulted var images: [AssistantImage]
    var uploadScope: String?
    @Defaulted var uploads: [AssistantUpload]
    /// 这条回话是降级路径（一次性分派）答的："simple"；长期会话答的不带
    var mode: String?
    /// 主会话 ask_user 的卡（src/ask-ledger.ts）：text 是纯文本兜底；answer = 卡上提交过（服务端投影时补）
    var askUser: AssistantAskUser?
    var roleProposal: AssistantRoleProposalLite?
    var answers: AskUserAnswers?
    var shift: AssistantShiftMeta?

    init(id: String, role: String, text: String = "", ts: String = "", replyTo: String? = nil, threadId: String? = nil, delivery: String? = nil, divider: Bool? = nil, error: Bool? = nil, reportFor: String? = nil, resolves: String? = nil,
         dispatch: AssistantDispatch? = nil, ask: AssistantAsk? = nil, report: AssistantReport? = nil, images: [AssistantImage] = [], uploadScope: String? = nil, uploads: [AssistantUpload] = [], mode: String? = nil, askUser: AssistantAskUser? = nil, roleProposal: AssistantRoleProposalLite? = nil, answers: AskUserAnswers? = nil, shift: AssistantShiftMeta? = nil) {
        _id = Defaulted(wrappedValue: id); _role = Defaulted(wrappedValue: role); _text = Defaulted(wrappedValue: text); _ts = Defaulted(wrappedValue: ts)
        self.replyTo = replyTo; self.threadId = threadId; self.delivery = delivery; self.divider = divider; self.error = error; self.reportFor = reportFor; self.resolves = resolves
        self.dispatch = dispatch; self.ask = ask; self.report = report; _images = Defaulted(wrappedValue: images); self.uploadScope = uploadScope; _uploads = Defaulted(wrappedValue: uploads)
        self.mode = mode; self.askUser = askUser; self.roleProposal = roleProposal; self.answers = answers; self.shift = shift
    }
}

struct AssistantShiftMeta: Decodable, Sendable, Equatable, Hashable {
    @Defaulted var jobId: String
    var jobName: String?
    var taskId: String?
    var status: String?
    init(jobId: String, jobName: String? = nil, taskId: String? = nil, status: String? = nil) {
        _jobId = Defaulted(wrappedValue: jobId); self.jobName = jobName; self.taskId = taskId; self.status = status
    }
}

/// ask_user 卡的一个选项 / 一题 / 一题选了什么 / 整张卡（src/ask-ledger.ts；web/src/types.ts 同形）
struct AskUserOption: Decodable, Sendable, Equatable, Hashable {
    @Defaulted var label: String
    @Defaulted var description: String
    var recommended: Bool?
    init(label: String, description: String = "", recommended: Bool? = nil) {
        _label = Defaulted(wrappedValue: label); _description = Defaulted(wrappedValue: description); self.recommended = recommended
    }
}
struct AskUserQuestion: Decodable, Sendable, Equatable, Hashable {
    @Defaulted var id: String
    @Defaulted var question: String
    var header: String?
    var multiSelect: Bool?
    @Defaulted var options: [AskUserOption]
    init(id: String, question: String, header: String? = nil, multiSelect: Bool? = nil, options: [AskUserOption]) {
        _id = Defaulted(wrappedValue: id); _question = Defaulted(wrappedValue: question); self.header = header; self.multiSelect = multiSelect
        _options = Defaulted(wrappedValue: options)
    }
}
struct AskPick: Decodable, Sendable, Equatable, Hashable {
    @Defaulted var id: String
    @Defaulted var labels: [String]
    init(id: String, labels: [String]) { _id = Defaulted(wrappedValue: id); _labels = Defaulted(wrappedValue: labels) }
}
struct AskAnswer: Decodable, Sendable, Equatable, Hashable {
    @Defaulted var msgId: String
    @Defaulted var ts: String
    @Defaulted var picks: [AskPick]
    init(msgId: String, ts: String, picks: [AskPick]) { _msgId = Defaulted(wrappedValue: msgId); _ts = Defaulted(wrappedValue: ts); _picks = Defaulted(wrappedValue: picks) }
}
struct AssistantAskUser: Decodable, Sendable, Equatable, Hashable {
    @Defaulted var id: String
    @Defaulted var questions: [AskUserQuestion]
    @Defaulted var modelInput: Bool
    var answer: AskAnswer?
    init(id: String, questions: [AskUserQuestion], answer: AskAnswer? = nil) {
        _id = Defaulted(wrappedValue: id); _questions = Defaulted(wrappedValue: questions); _modelInput = Defaulted(wrappedValue: true); self.answer = answer
    }
}

/// 主助手回答前「了解情况」的一条（src/consult-ledger.ts AssistantActivity）：问了哪个角色、问的什么、答了什么
struct AssistantActivity: Decodable, Sendable, Equatable, Hashable, Identifiable {
    @Defaulted var id: String
    @Defaulted var kind: String          // consult
    @Defaulted var roleId: String
    @Defaulted var roleName: String
    @Defaulted var question: String      // ≤ 200 字（服务端已截）
    @Defaulted var state: String         // running | answered | timeout | failed
    @Defaulted var startedAt: String
    var endedAt: String?
    /// 触发这次的那句 user（AssistantMsg.id）；解不出来是 ""
    @Defaulted var replyTo: String
    /// answered：答复（≤ 2000 字已截）；timeout / failed：一句原因
    var answer: String?
    /// 答复是超时之后才到的；lateAt = 迟到答复到达的时间
    var late: Bool?
    var lateAt: String?
    /// 那次命令的结论（done / failed / interrupted / unknown / cancelled）
    var outcome: String?

    init(id: String, roleId: String = "", roleName: String = "", question: String = "", state: String, startedAt: String, endedAt: String? = nil,
         replyTo: String = "", answer: String? = nil, late: Bool? = nil, lateAt: String? = nil, outcome: String? = nil) {
        _id = Defaulted(wrappedValue: id); _kind = Defaulted(wrappedValue: "consult"); _roleId = Defaulted(wrappedValue: roleId)
        _roleName = Defaulted(wrappedValue: roleName); _question = Defaulted(wrappedValue: question); _state = Defaulted(wrappedValue: state)
        _startedAt = Defaulted(wrappedValue: startedAt); self.endedAt = endedAt; _replyTo = Defaulted(wrappedValue: replyTo)
        self.answer = answer; self.late = late; self.lateAt = lateAt; self.outcome = outcome
    }
}

struct BreakerIncident: Decodable, Sendable, Equatable {
    @Defaulted var status: String
    @Defaulted var incidentId: String
    @Defaulted var reason: String
    var retryAt: String?

    init(status: String = "", incidentId: String = "", reason: String = "", retryAt: String? = nil) {
        _status = Defaulted(wrappedValue: status); _incidentId = Defaulted(wrappedValue: incidentId)
        _reason = Defaulted(wrappedValue: reason); self.retryAt = retryAt
    }
}

struct AssistantTurnStep: Decodable, Sendable, Equatable, Hashable {
    @Defaulted var tool: String
    var detail: String? = nil
    @Defaulted var at: String
    var error: Bool? = nil

    init(tool: String, detail: String? = nil, at: String = "", error: Bool? = nil) {
        _tool = Defaulted(wrappedValue: tool); self.detail = detail; _at = Defaulted(wrappedValue: at); self.error = error
    }
}

struct AssistantCurrentTool: Decodable, Sendable, Equatable, Hashable {
    @Defaulted var tool: String
    var detail: String? = nil

    init(tool: String, detail: String? = nil) {
        _tool = Defaulted(wrappedValue: tool); self.detail = detail
    }
}

struct AssistantActiveTurn: Decodable, Sendable, Equatable, Hashable {
    @Defaulted var commandId: String
    var messageId: String? = nil
    var sessionId: String? = nil
    @Defaulted var waiting: Bool
    var startedAt: String? = nil
    var lastEventAt: String? = nil
    var phase: String? = nil              // starting | thinking | tool | responding | waiting
    var currentTool: AssistantCurrentTool? = nil
    var stepCount: Int? = nil
    var errorCount: Int? = nil
    @Defaulted var recentSteps: [AssistantTurnStep]
    var partial: String? = nil
    var model: String? = nil
    var effort: String? = nil
    var contextTokens: Int? = nil

    init(
        commandId: String,
        messageId: String? = nil,
        sessionId: String? = nil,
        waiting: Bool = false,
        startedAt: String? = nil,
        lastEventAt: String? = nil,
        phase: String? = nil,
        currentTool: AssistantCurrentTool? = nil,
        stepCount: Int? = nil,
        errorCount: Int? = nil,
        recentSteps: [AssistantTurnStep] = [],
        partial: String? = nil,
        model: String? = nil,
        effort: String? = nil,
        contextTokens: Int? = nil
    ) {
        _commandId = Defaulted(wrappedValue: commandId)
        self.messageId = messageId; self.sessionId = sessionId
        _waiting = Defaulted(wrappedValue: waiting)
        self.startedAt = startedAt; self.lastEventAt = lastEventAt; self.phase = phase
        self.currentTool = currentTool; self.stepCount = stepCount; self.errorCount = errorCount
        _recentSteps = Defaulted(wrappedValue: recentSteps)
        self.partial = partial; self.model = model; self.effort = effort; self.contextTokens = contextTokens
    }
}

struct AssistantQueuedTurn: Decodable, Sendable, Equatable, Hashable, Identifiable {
    @Defaulted var queueId: String
    @Defaulted var messageId: String
    var id: String { queueId }

    init(queueId: String, messageId: String) {
        _queueId = Defaulted(wrappedValue: queueId); _messageId = Defaulted(wrappedValue: messageId)
    }
}

struct AssistantStalledTurn: Decodable, Sendable, Equatable, Hashable {
    @Defaulted var commandId: String
    var messageId: String? = nil

    init(commandId: String, messageId: String? = nil) {
        _commandId = Defaulted(wrappedValue: commandId); self.messageId = messageId
    }
}

struct AssistantTurnControl: Decodable, Sendable, Equatable, Hashable {
    var active: AssistantActiveTurn? = nil
    @Defaulted var queued: [AssistantQueuedTurn]
    var stalled: AssistantStalledTurn? = nil

    init(active: AssistantActiveTurn? = nil, queued: [AssistantQueuedTurn] = [], stalled: AssistantStalledTurn? = nil) {
        self.active = active; _queued = Defaulted(wrappedValue: queued); self.stalled = stalled
    }
}

/// 老 daemon 没有 mode / activity / breaker / control：一律按「没有」处理（长期会话、没问过谁、未熔断）
struct AssistantState: Decodable, Sendable, Equatable {
    @Defaulted var messages: [AssistantMsg]
    @Defaulted var busy: [String]
    @Defaulted var orphans: [String]
    @Defaulted var resolvedAsks: [String]
    /// 已手动收口的卡片：threadKey -> archivedAt ISO；若卡片之后有新回复/新结论则自动复活
    @Defaulted var archivedThreads: [String: String]
    /// session = 长期会话；simple = 降级到一次性分派
    var mode: String?
    /// 「了解情况」记录，最近 50 条，新的在前（不是数组 / 缺 → []）
    @Defaulted var activity: [AssistantActivity]
    var control: AssistantTurnControl? = nil
    @Defaulted var controls: [AssistantTurnControl]
    var breaker: BreakerIncident?

    init(
        messages: [AssistantMsg] = [],
        busy: [String] = [],
        orphans: [String] = [],
        resolvedAsks: [String] = [],
        archivedThreads: [String: String] = [:],
        mode: String? = nil,
        activity: [AssistantActivity] = [],
        control: AssistantTurnControl? = nil,
        controls: [AssistantTurnControl] = [],
        breaker: BreakerIncident? = nil
    ) {
        _messages = Defaulted(wrappedValue: messages); _busy = Defaulted(wrappedValue: busy)
        _orphans = Defaulted(wrappedValue: orphans); _resolvedAsks = Defaulted(wrappedValue: resolvedAsks)
        _archivedThreads = Defaulted(wrappedValue: archivedThreads)
        self.mode = mode; _activity = Defaulted(wrappedValue: activity)
        self.control = control; _controls = Defaulted(wrappedValue: controls)
        self.breaker = breaker
    }
}
/// POST /api/assistant/send：id = 你这一问的 id（看板上 ask 卡是 as:<id>）
struct AssistantSendResult: Decodable, Sendable { @Defaulted var ok: Bool; var id: String?; @Defaulted var msg: String }
/// POST /api/assistant/dispatch-role：taskId = 新任务（看板卡 id 同它）
struct DispatchRoleResult: Decodable, Sendable { @Defaulted var ok: Bool; @Defaulted var msg: String; var taskId: String? }

/// GET /api/approvals 的一条（src/approval.ts ApprovalRule + hits）
struct ApprovalRuleView: Decodable, Sendable, Equatable, Identifiable {
    @Defaulted var id: String
    @Defaulted var scope: String         // session | global
    var sessionId: String?
    @Defaulted var kind: String          // bash | tool
    @Defaulted var pattern: String
    @Defaulted var createdAt: String
    var expiresAt: String?
    @Defaulted var hits: Int
}

struct PlanStep: Decodable, Sendable, Equatable, Hashable {
    @Defaulted var text: String
    @Defaulted var status: String    // pending | in_progress | completed
}

struct TokenUsage: Decodable, Sendable, Equatable {
    var input: Int64?
    var output: Int64?
    var total: Int64?
}

struct QueuedView: Decodable, Sendable, Equatable, Hashable, Identifiable {
    // 撤回按 id 认人（服务端只收 queueId，不收下标）。老 daemon 不带 id → 空串，
    // 这种时候不画撤回钮：撤不了就别摆按钮
    @Defaulted var id: String
    @Defaulted var text: String
    @Defaulted var btw: Bool
    @Defaulted var images: Int
}

/// 释放输入权后在别的终端续聊的命令（kernel/sessions/contracts.ts）
struct ResumeInfo: Decodable, Sendable, Equatable {
    @Defaulted var id: String
    @Defaulted var tool: String
    @Defaulted var cmd: String
}

struct SessionLineageEntry: Decodable, Sendable, Equatable, Identifiable {
    @Defaulted var sessionId: String
    @Defaulted var providerId: String
    var model: String?
    var effort: String?
    @Defaulted var cwd: String
    var nativeRef: String?
    var resume: ResumeInfo?
    @Defaulted var createdAt: String
    var handedOffAt: String?
    var reason: String?
    @Defaulted var current: Bool
    @Defaulted var previousRefs: [PreviousRef]
    var id: String { sessionId }
}

struct PreviousRef: Decodable, Sendable, Equatable {
    @Defaulted var nativeRef: String
    var resume: ResumeInfo?
}

/// POST /api/dev/control 回执：control 是切换后的租约状态
struct ControlResult: Decodable, Sendable, Equatable {
    @Defaulted var ok: Bool
    @Defaulted var control: String
    @Defaulted var msg: String
}

struct AgentState: Decodable, Sendable, Equatable {
    @Defaulted var messages: [DevMsg]
    @Defaulted var turnEnds: [TurnEnd]
    @Defaulted var turn: String          // running | idle
    @Defaulted var alive: Bool
    @Defaulted var partial: String
    @Defaulted var pending: [PendingPerm]
    @Defaulted var backend: String
    var providerId: String?
    @Defaulted var control: String       // ownward | external | observing
    @Defaulted var queued: [QueuedView]
    @Defaulted var plan: [PlanStep]
    var tokens: TokenUsage?
    var model: String?
    var effort: String?
    var ctxTokens: Int64?
    @EpochMs var lastActivityAt: Int64
    // Runner 不可达时服务端仍回 200 但标 stale——不显示会让人对着过期快照以为 agent 还在干活
    @Defaulted var stale: Bool
    var errorCode: String?
    @Defaulted var operability: String   // active | read-only
    // provider init 帧回报的 slash_commands（输入框 / 补全用）；codex 之类不回报时为空
    @Defaulted var commands: [String]
    var resume: ResumeInfo?              // 释放输入权后在别的终端续聊的命令
    // 会话谱系：接力链上每个 Session（含当前）各一条，带原生会话 ID 与恢复命令（kernel/sessions/contracts.ts SessionLineageEntry）
    @Defaulted var lineage: [SessionLineageEntry]
    // 带 tail 请求时：messages 前面省掉的条数。下标加上它才是全量里的绝对位置（ForEach id 不随窗口滑动）
    @Defaulted var omitted: Int
    // 会话审批档位（kernel/approval）：ask | never | all-access；老 daemon 不下发 = nil（不显示档位）
    var approvalMode: String?
    @Defaulted var fullAccess: Bool
    @Defaulted var cwd: String

    var isRunning: Bool { turn == "running" }
    var hasActiveDeliveryReceipt: Bool {
        messages.contains { $0.role == "system" && $0.name == "delivery-receipt" && $0.receipt?.isActive == true }
    }
    var canInput: Bool { control == "ownward" && operability != "read-only" }
}

/// GET /api/usage：各家订阅额度窗口（src/provider-usage.ts）。窗口按各家实际返回：Claude 5h + 周，
/// Codex 按套餐（Pro 只有周）；label 已是「5h」「周」这种展示用短标签，resetsAt 是标准 ISO
struct UsageWindow: Decodable, Sendable, Equatable {
    @Defaulted var label: String
    @Defaulted var seconds: Int64
    @Defaulted var percent: Double
    var resetsAt: String?
}
struct ProviderUsage: Decodable, Sendable, Equatable {
    @Defaulted var windows: [UsageWindow]
    var plan: String?
    var fetchedAt: String?
}
struct ProvidersUsage: Decodable, Sendable, Equatable {
    var claude: ProviderUsage?
    var codex: ProviderUsage?
    /// 会话是谁的引擎就取谁的额度；codebuddy 之类没有额度源返回 nil
    func usage(for provider: String) -> ProviderUsage? {
        switch provider { case "claude": return claude; case "codex": return codex; default: return nil }
    }
}

// MARK: - 外部会话旁观 / 接管

/// GET /api/cc/sessions：本机全部外部 agent 会话（Claude ~/.claude/projects + Codex ~/.codex/sessions 合并）。
/// id 是稳定引用键（claude "<hashDir>/<uuid>"、codex "cdx:<home>:<id>"），含 "/" 和 ":"。
/// kind 只有 codex 会带；缺省即 claude。
struct ObservedSession: Decodable, Sendable, Equatable, Identifiable {
    var id: String
    @Defaulted var cwd: String
    @Defaulted var project: String
    @Defaulted var title: String
    @Defaulted var firstUser: String
    @EpochMs var mtime: Int64          // epoch ms
    @Defaulted var active: Bool          // 2 分钟内有写入 = 正被别的端驱动，此时不能接管
    var kind: String?
    var isCodex: Bool { kind == "codex" }
    var isAgy: Bool { kind == "agy" }
}

/// GET /api/cc/session?id&after：增量页。offset 回传给下一次 after；
/// 文件缩小（offset < 上次）= 截断重建，需清空累积
struct CcPage: Decodable, Sendable, Equatable {
    // 服务端只在失败时显式写 ok:false，成功体不带这个键——缺省必须视为 true，
    // 否则每一页都被当成读取失败（Kotlin 那边是 `val ok: Boolean = true`）
    private var ok: Bool?
    @Defaulted var msg: String
    @Defaulted var messages: [DevMsg]
    @Defaulted var offset: Int64
    @Defaulted var truncated: Bool
    var isOK: Bool { ok ?? true }
}

/// POST /api/cc/adopt-capability：接管凭证（一次性、短时；会话正在被驱动时 409 DEV_SESSION_DISCOVERY_ACTIVE）
struct AdoptCapability: Decodable, Sendable, Equatable {
    @Defaulted var ok: Bool
    var adoptToken: String?
    @Defaulted var msg: String
    var errorCode: String?
}

/// GET /api/tasks/{id}/cc-session：terminal 任务底层 Claude 会话 id（还没认领到时 ok=false）
struct TaskCcSession: Decodable, Sendable, Equatable {
    @Defaulted var ok: Bool
    var sessionId: String?
    @Defaulted var active: Bool
    @Defaulted var msg: String
}

/// 发送图片：裸 base64，无 data: 前缀
struct OutImage: Encodable, Sendable, Equatable, Hashable {
    var media_type: String
    var data: String
}

struct OkMsg: Decodable, Sendable {
    @Defaulted var ok: Bool
    @Defaulted var msg: String

    /// HTTP 200 但 ok:false 也是失败（android requireOk 同款）：msg 是中文可直接展示
    @discardableResult
    func requireOk(_ fallback: String = "操作失败") throws -> OkMsg {
        if ok { return self }
        throw ApiError(code: 200, message: msg.isEmpty ? fallback : msg)
    }
}

/// GET /api/app/ios 或公开 site/ios.json（由 scripts/ios-release.sh 或发布流写入）
struct AppRelease: Decodable, Sendable, Equatable {
    @Defaulted var ok: Bool
    @Defaulted var versionName: String
    @Defaulted var versionCode: Int
    @Defaulted var notes: String
    var url: String?                 // TestFlight / 自托管安装页，"立即更新" 打开它
    @Defaulted var forceUpdate: Bool
    @Defaulted var force_update: Bool
    @Defaulted var minRequiredBuild: Int

    func isMandatory(localBuild: Int) -> Bool {
        if forceUpdate || force_update { return true }
        return minRequiredBuild > 0 && localBuild < minRequiredBuild
    }
}

// MARK: - 今日（web today/ 同一批接口：/api/actions /api/attention /api/routines /api/goals /api/roles/stewards）

/// Action.stage（src/actions.ts ActionStage）：status = queued | running | ready | failed | stale；kind = reply_draft | review_brief
struct ActionStage: Decodable, Sendable, Equatable {
    @Defaulted var status: String
    @Defaulted var kind: String
    var error: String?
    var preview: String?
    var outcome: String?
}

/// GET /api/actions/stage?id=（src/actions.ts StageArtifact；没有产物 404 {ok:false,msg}）
struct StageArtifact: Decodable, Sendable, Equatable {
    @Defaulted var actionId: String
    @Defaulted var kind: String
    @Defaulted var body: String
    @Defaulted var caveats: [String]
    @Defaulted var basis: [StageBasis]
}
struct StageBasis: Decodable, Sendable, Equatable {
    @Defaulted var label: String
    var at: String?
}

/// GET /api/goals（没有 goals.md 时 {week:"", goals:[]}）
struct GoalsSummary: Decodable, Sendable, Equatable {
    @Defaulted var week: String
    @Defaulted var goals: [ActiveGoal]
}
struct ActiveGoal: Decodable, Sendable, Equatable, Identifiable {
    @Defaulted var id: String
    @Defaulted var text: String
    @Defaulted var done: Bool
    var project: String?
}

/// GET /api/roles/stewards → {ok, stewards:[StewardInfo]}（src/stewards.ts）
struct StewardsResponse: Decodable, Sendable { @Defaulted var stewards: [StewardInfo] }
struct StewardInfo: Decodable, Sendable, Equatable, Identifiable {
    @Defaulted var id: String
    @Defaulted var name: String
    @Defaulted var presence: String      // busy | normal | …
    @Defaulted var runningTaskCount: Int
    @Defaulted var openActionCount: Int
    @Defaulted var gitDirty: Bool
    var changes: Int?
    var daysSinceLog: Int?
    @Defaulted var staleLog: Bool
}

// MARK: - 来源（web sources/：通知流 /api/feed + SSE feed；飞书 /api/lark/chats、/api/lark/messages）

/// /api/feed 与 SSE `feed` 的一条（src/feed.ts FeedEntry）
struct FeedEntry: Decodable, Sendable, Equatable, Hashable {
    var id: String? = nil
    @Defaulted var ts: String
    @Defaulted var kind: String          // notify | log
    @Defaulted var source: String        // lark | github | gmail | stock | dispatch | heartbeat | system | 扩展自定
    @Defaulted var text: String
    var detail: String?
    @Defaulted var channels: [String]
    var link: String?
    var route: String? = nil
    var taskId: String? = nil
    var sessionId: String? = nil
    var threadId: String? = nil
    var roomId: String? = nil
    var decisionId: String? = nil
    var chat_id: String?
    var mail_id: String?
}

/// GET /api/lark/chats（src/contract/sources.ts LarkChat）
struct LarkChat: Decodable, Sendable, Equatable, Identifiable, Hashable {
    @Defaulted var chat_id: String
    @Defaulted var name: String
    @Defaulted var mode: String          // p2p | group
    @Defaulted var last_text: String
    @EpochMs var last_ts: Int64
    @Defaulted var last_sender: String
    @Defaulted var unread: Int
    var id: String { chat_id }
}

/// GET /api/lark/messages?chat_id=（时间正序；ts 是飞书原样的 ms 串 / 10 位秒 / "YYYY-MM-DD HH:mm:ss" 东八区）
struct LarkMessage: Decodable, Sendable, Equatable, Identifiable {
    @Defaulted var id: String
    @Defaulted var sender: String
    @Defaulted var ts: String
    @Defaulted var text: String
    @Defaulted var mine: Bool

    private enum K: String, CodingKey { case id, sender, ts, text, mine }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: K.self)
        _id = try c.decode(Defaulted<String>.self, forKey: .id)
        _sender = try c.decode(Defaulted<String>.self, forKey: .sender)
        _text = try c.decode(Defaulted<String>.self, forKey: .text)
        _mine = try c.decode(Defaulted<Bool>.self, forKey: .mine)
        // ts 契约是字符串，防御一手数字（老版本 lark-cli 直出 ms 数字）
        if let s = try? c.decode(String.self, forKey: .ts) { _ts = Defaulted(wrappedValue: s) }
        else if let n = try? c.decode(Int64.self, forKey: .ts) { _ts = Defaulted(wrappedValue: String(n)) }
        else { _ts = Defaulted(wrappedValue: "") }
    }
    init(id: String, sender: String, ts: String, text: String, mine: Bool) {
        _id = Defaulted(wrappedValue: id); _sender = Defaulted(wrappedValue: sender); _ts = Defaulted(wrappedValue: ts)
        _text = Defaulted(wrappedValue: text); _mine = Defaulted(wrappedValue: mine)
    }
}

// MARK: - V4 角色主页 / Topic 编排辩论 / Vault 笔记库 / 三元组引擎 / Shift 排班

struct RoleSessionItem: Decodable, Sendable, Equatable, Identifiable {
    var id: String
    @Defaulted var project: String
    @Defaulted var title: String
    var askTitle: String?
    var roleId: String?
    var roleName: String?
    var kind: String?
    @Defaulted var mode: String
    var backend: String?
    var providerId: String?
    @Defaulted var status: String
    @Defaulted var startedAt: String
    @EpochMs var lastAt: Int64
    @Defaulted var msgs: Int
    @Defaulted var last: String
    @Defaulted var archived: Bool
    var automated: Bool? = nil
}

struct RoleSessionSummary: Decodable, Sendable, Equatable {
    @Defaulted var roleId: String
    @Defaulted var roleName: String
    @Defaulted var total: Int
    @Defaulted var running: Int
    @Defaulted var pending: Int
    @EpochMs var lastAt: Int64
    @Defaulted var last: String
    var mainTaskId: String?
    var activeTaskId: String?
}

struct RoleSessionsResponse: Decodable, Sendable, Equatable {
    @Defaulted var ok: Bool
    @Defaulted var items: [RoleSessionItem]
    var nextCursor: String?
    @Defaulted var total: Int
    var independentTotal: Int?
    @Defaulted var roles: [RoleSessionSummary]
}

struct RoleMemoryCandidate: Decodable, Sendable, Equatable, Identifiable {
    @Defaulted var id: String
    @Defaulted var text: String
    @Defaulted var evidence: String
    @Defaulted var createdAt: String
}

struct RoleAutoDecision: Decodable, Sendable, Equatable, Identifiable {
    @Defaulted var id: String
    @Defaulted var text: String
    @Defaulted var source: String
    @Defaulted var addedAt: String
}

struct RoleDetailFull: Decodable, Sendable, Equatable {
    @Defaulted var id: String
    @Defaulted var name: String
    @Defaulted var description: String
    @Defaulted var type: String
    @Defaulted var origin: String
    @Defaulted var status: String
    @Defaulted var primaryProject: String
    @Defaulted var projects: [String]
    @Defaulted var dirs: [String]
    var instructions: String?
    var engine: String?
    var model: String?
    var effort: String?
    var mainTaskId: String?
}

struct RoleDetailResponse: Decodable, Sendable, Equatable {
    @Defaulted var ok: Bool
    @Defaulted var msg: String
    var role: RoleDetailFull?
    @Defaulted var candidates: [RoleMemoryCandidate]
    @Defaulted var projectCandidates: [RoleMemoryCandidate]
    @Defaulted var autoDecisions: [RoleAutoDecision]
}

struct DebateView: Decodable, Sendable, Equatable, Identifiable {
    @Defaulted var id: String
    @Defaulted var question: String
    @Defaulted var verdict: String       // proceed | revise | hold
    @Defaulted var criticEngine: String
    @Defaulted var risks: [String]
    @Defaulted var improvements: [String]
    @Defaulted var finalPlan: String
    @Defaulted var at: String
}

struct VerificationView: Decodable, Sendable, Equatable {
    @Defaulted var taskId: String
    @Defaulted var passed: Bool
    @Defaulted var gitClean: Bool
    @Defaulted var commitsAhead: Int
    @Defaulted var changedFiles: Int
    @Defaulted var notes: [String]
    @Defaulted var verifiedAt: String
}

struct TopicView: Decodable, Sendable, Equatable, Identifiable {
    @Defaulted var id: String
    @Defaulted var title: String
    @Defaulted var goal: String
    @Defaulted var status: String        // open | verifying | blocked | done
    @Defaulted var masterTaskId: String
    var masterRoleId: String?
    @Defaulted var workerTaskIds: [String]
    var summary: String?
    @Defaulted var debates: [DebateView]
    @Defaulted var verifications: [VerificationView]
    @Defaulted var updatedAt: String
}

struct TopicsResponse: Decodable, Sendable, Equatable {
    @Defaulted var ok: Bool
    @Defaulted var topics: [TopicView]
}

struct VaultNoteFile: Sendable, Equatable, Identifiable, Hashable {
    var path: String
    var name: String
    var dir: String
    var mtime: Int64
    var id: String { path }
    var relPath: String { dir.isEmpty ? name : "\(dir)/\(name)" }
}

struct VaultLineHit: Decodable, Sendable, Equatable, Hashable {
    @Defaulted var line: Int
    @Defaulted var text: String
}

struct VaultSearchHit: Decodable, Sendable, Equatable, Identifiable {
    @Defaulted var path: String
    @Defaulted var name: String
    @Defaulted var dir: String
    @EpochMs var mtime: Int64
    @Defaulted var matches: [VaultLineHit]
    var id: String { path }
}

struct VaultSearchResponse: Decodable, Sendable, Equatable {
    @Defaulted var ok: Bool
    @Defaulted var msg: String
    @Defaulted var hits: [VaultSearchHit]
    @Defaulted var total: Int
    @Defaulted var truncated: Bool
}

struct VaultFileResponse: Decodable, Sendable, Equatable {
    @Defaulted var ok: Bool
    @Defaulted var msg: String
    @Defaulted var text: String
    @EpochMs var mtime: Int64
}

struct VaultRecentRef: Decodable, Sendable, Equatable {
    @Defaulted var path: String
    @Defaulted var at: String
}

struct VaultPrefsResponse: Decodable, Sendable, Equatable {
    @Defaulted var ok: Bool
    @Defaulted var msg: String
    @Defaulted var recent: [VaultRecentRef]
    @Defaulted var pinned: [String]
}

struct VaultSaveResponse: Decodable, Sendable, Equatable {
    @Defaulted var ok: Bool
    @Defaulted var msg: String
    @EpochMs var mtime: Int64
    var code: String?
}

struct ActiveEngineSpec: Decodable, Sendable, Equatable {
    @Defaulted var provider: String
    @Defaulted var model: String
    @Defaulted var effort: String
}

struct ResolvedEngineSpec: Decodable, Sendable, Equatable {
    @Defaulted var provider: String
    @Defaulted var model: String
    var effort: String?
    @Defaulted var source: String
    var degradedNote: String?
}

struct ActiveEngineResponse: Decodable, Sendable, Equatable {
    @Defaulted var ok: Bool
    @Defaulted var msg: String
    @Defaulted var activeEngine: ActiveEngineSpec
    @Defaulted var resolved: ResolvedEngineSpec
}
extension ActiveEngineSpec: DefaultValue { static var defaultValue: ActiveEngineSpec { ActiveEngineSpec(provider: "", model: "", effort: "") } }
extension ResolvedEngineSpec: DefaultValue { static var defaultValue: ResolvedEngineSpec { ResolvedEngineSpec(provider: "claude", model: "", effort: nil, source: "fallback", degradedNote: nil) } }

struct ShiftScheduleSpec: Decodable, Sendable, Equatable {
    @Defaulted var kind: String          // at | every | cron
    var at: String?
    @OptionalEpochMs var everyMs: Int64? = nil
    var expr: String?
    var tz: String?
}
extension ShiftScheduleSpec: DefaultValue { static var defaultValue: ShiftScheduleSpec { ShiftScheduleSpec(kind: "cron") } }

struct ShiftRuntimeStateSpec: Decodable, Sendable, Equatable {
    @OptionalEpochMs var nextRunAtMs: Int64? = nil
    @OptionalEpochMs var runningAtMs: Int64? = nil
    var runningTaskId: String?
    @OptionalEpochMs var lastRunAtMs: Int64? = nil
    var lastStatus: String?
    var lastError: String?
    @Defaulted var consecutiveErrors: Int
}
extension ShiftRuntimeStateSpec: DefaultValue { static var defaultValue: ShiftRuntimeStateSpec { ShiftRuntimeStateSpec(consecutiveErrors: 0) } }

struct ShiftRunLogSpec: Decodable, Sendable, Equatable {
    @Defaulted var runAt: String
    @Defaulted var scheduledFor: String
    var endedAt: String?
    @Defaulted var manual: Bool
    var taskId: String?
    @Defaulted var status: String
    var summary: String?
    var error: String?
}

struct ShiftLatestDraft: Decodable, Sendable, Equatable {
    @Defaulted var jobId: String
    @Defaulted var date: String
    @Defaulted var title: String
    @Defaulted var status: String
    var docUrl: String?
}

struct ShiftJobItem: Decodable, Sendable, Equatable, Identifiable {
    @Defaulted var id: String
    @Defaulted var name: String
    @Defaulted var enabled: Bool
    @Defaulted var schedule: ShiftScheduleSpec
    @Defaulted var prompt: String
    var roleId: String?
    var roleName: String?
    var engine: String?
    var model: String?
    @Defaulted var state: ShiftRuntimeStateSpec
    @Defaulted var recentRuns: [ShiftRunLogSpec]
    var latestDraft: ShiftLatestDraft?
}

struct ShiftsListResponse: Decodable, Sendable, Equatable {
    @Defaulted var ok: Bool
    @Defaulted var shifts: [ShiftJobItem]
}

struct ShiftMutationResponse: Decodable, Sendable, Equatable {
    @Defaulted var ok: Bool
    @Defaulted var msg: String
    var shift: ShiftJobItem?
}

struct ReportDraftSummary: Decodable, Sendable, Equatable, Identifiable {
    @Defaulted var id: String
    @Defaulted var jobId: String
    @Defaulted var date: String
    @Defaulted var title: String
    var roleId: String?
    var roleName: String?
    @Defaulted var status: String
    @Defaulted var diffSummary: String
    @Defaulted var preview: String
    var docUrl: String?
    var sourceTaskId: String?
    var writeTaskId: String?
    var lastError: String?
    @Defaulted var updatedAt: String
}

struct ReportDraftDetail: Decodable, Sendable, Equatable, Identifiable {
    @Defaulted var id: String
    @Defaulted var jobId: String
    @Defaulted var date: String
    @Defaulted var title: String
    var roleId: String?
    var roleName: String?
    @Defaulted var status: String
    @Defaulted var diffSummary: String
    @Defaulted var preview: String
    var docUrl: String?
    var sourceTaskId: String?
    var writeTaskId: String?
    var lastError: String?
    @Defaulted var updatedAt: String
    @Defaulted var content: String
    @Defaulted var filePath: String
}

struct ReportDraftsListResponse: Decodable, Sendable, Equatable {
    @Defaulted var ok: Bool
    @Defaulted var drafts: [ReportDraftSummary]
}

struct ReportDraftDetailResponse: Decodable, Sendable, Equatable {
    @Defaulted var ok: Bool
    @Defaulted var msg: String
    var draft: ReportDraftDetail?
}

struct ReportDraftActionResponse: Decodable, Sendable, Equatable {
    @Defaulted var ok: Bool
    @Defaulted var msg: String
    var taskId: String?
}

struct RepoPr: Decodable, Sendable, Equatable {
    @Defaulted var number: Int
    @Defaulted var state: String
    @Defaulted var url: String
    @Defaulted var isDraft: Bool
    @Defaulted var title: String
}

struct RepoStatus: Decodable, Sendable, Equatable {
    @Defaulted var branch: String
    @Defaulted var dirty: Int
    @Defaulted var ahead: Int
    @Defaulted var behind: Int
    @Defaulted var statusShort: String
    @Defaulted var diffStat: String
    @Defaulted var recentLog: String
    @Defaulted var isWorktree: Bool
    var gitOk: Bool?
    var upstream: Bool?
    var pr: RepoPr?
}

struct RepoDiffResponse: Decodable, Sendable, Equatable {
    @Defaulted var ok: Bool
    @Defaulted var text: String
    @Defaulted var msg: String
    @Defaulted var truncated: Bool
}

struct TurnFile: Decodable, Sendable, Equatable, Hashable {
    @Defaulted var path: String
    @Defaulted var add: Int
    @Defaulted var del: Int
    @Defaulted var status: String
}

struct TurnSummary: Decodable, Sendable, Equatable, Identifiable {
    @Defaulted var n: Int
    @Defaulted var commandId: String
    @Defaulted var startedAt: String
    var endedAt: String?
    @Defaulted var files: [TurnFile]
    @Defaulted var add: Int
    @Defaulted var del: Int
    @Defaulted var complete: Bool
    var unavailable: String?
    var id: String { commandId.isEmpty ? "turn-\(n)" : commandId }
}

struct RepoTurnsResponse: Decodable, Sendable, Equatable {
    @Defaulted var ok: Bool
    @Defaulted var turns: [TurnSummary]
    @Defaulted var msg: String
}

// MARK: - 资料库 · HTML 分享管理（src/share.ts；GET/PATCH/DELETE /api/shares）

struct ShareSource: Decodable, Sendable, Equatable, Hashable {
    var taskId: String? = nil
    var sessionId: String? = nil
    var threadId: String? = nil
    var roleId: String? = nil
    var roleName: String? = nil
}

struct ShareRevisionItem: Decodable, Sendable, Equatable, Hashable, Identifiable {
    @Defaulted var revision: Int
    @Defaulted var archivedAt: String
    @Defaulted var createdAt: String
    @Defaulted var bytes: Int64
    @Defaulted var isDir: Bool
    var title: String? = nil
    var summary: String? = nil
    var changeNote: String? = nil
    var restoredFromRevision: Int? = nil
    var id: Int { revision }
}

struct ShareAdminItem: Decodable, Sendable, Equatable, Hashable, Identifiable {
    @Defaulted var id: String
    @Defaulted var token: String
    @Defaulted var title: String
    @Defaulted var summary: String
    @Defaulted var slug: String
    @Defaulted var visibility: String        // private | passcode | link
    @Defaulted var visibilityLabel: String
    @Defaulted var url: String
    @Defaulted var path: String
    @Defaulted var previewPath: String
    @Defaulted var isDir: Bool
    @Defaulted var hasPasscode: Bool
    var passcode: String? = nil
    @Defaulted var passcodeVersion: Int
    var source: ShareSource? = nil
    var roleId: String? = nil
    var taskId: String? = nil
    @Defaulted var createdAt: String
    var updatedAt: String? = nil
    var expiresAt: String? = nil
    @Defaulted var expired: Bool
    @Defaulted var bytes: Int64
    var storageBytes: Int64? = nil
    var revision: Int? = nil
    var changeNote: String? = nil
    var restoredFromRevision: Int? = nil
    @Defaulted var revisions: [ShareRevisionItem]
}

struct ShareListCounts: Decodable, Sendable, Equatable {
    @Defaulted var total: Int
    @Defaulted var active: Int
    @Defaulted var expired: Int
    @Defaulted var privateCount: Int
    @Defaulted var passcode: Int
    @Defaulted var link: Int
    enum CodingKeys: String, CodingKey {
        case total, active, expired, privateCount = "private", passcode, link
    }
    init(total: Int = 0, active: Int = 0, expired: Int = 0, privateCount: Int = 0, passcode: Int = 0, link: Int = 0) {
        _total = Defaulted(wrappedValue: total); _active = Defaulted(wrappedValue: active); _expired = Defaulted(wrappedValue: expired)
        _privateCount = Defaulted(wrappedValue: privateCount); _passcode = Defaulted(wrappedValue: passcode); _link = Defaulted(wrappedValue: link)
    }
}

struct SharesListResponse: Decodable, Sendable, Equatable {
    @Defaulted var ok: Bool
    @Defaulted var shares: [ShareAdminItem]
    var counts: ShareListCounts? = nil
}

struct ShareUpdateResponse: Decodable, Sendable, Equatable {
    @Defaulted var ok: Bool
    @Defaulted var msg: String
    var share: ShareAdminItem? = nil
    var generatedPasscode: Bool? = nil
}

struct ShareRollbackResponse: Decodable, Sendable, Equatable {
    @Defaulted var ok: Bool
    @Defaulted var msg: String
    var share: ShareAdminItem? = nil
    var rolledBackTo: Int? = nil
    var revision: Int? = nil
}

struct ShareBatchDeleteResponse: Decodable, Sendable, Equatable {
    @Defaulted var ok: Bool
    @Defaulted var msg: String
    @Defaulted var deletedIds: [String]
    @Defaulted var notFoundIds: [String]
    @Defaulted var freedBytes: Int64
}
