import Cocoa

// MARK: - 配置

enum PetConfig {
    static let bundleId = Bundle.main.bundleIdentifier ?? "ai.ownward.desktop"
    static let args = CommandLine.arguments

    static func arg(_ name: String) -> String? {
        guard let i = args.firstIndex(of: name), i + 1 < args.count else { return nil }
        return args[i + 1]
    }

    static var baseURL: URL { Config.base }

    static var apiToken: String? {
        ConnectionEndpointBox.shared.current().token
    }

    static let customPetDir: URL? = {
        if let path = arg("--pet-dir"), !path.isEmpty {
            return URL(fileURLWithPath: (path as NSString).expandingTildeInPath, isDirectory: true)
        }
        return nil
    }()

    static func url(_ path: String) -> URL { Config.url(path) }
}

// MARK: - 状态与尺寸

enum PetState: String, CaseIterable, Codable {
    case idle
    case running
    case waiting
    case review
    case failed

    var title: String {
        switch self {
        case .idle: return "空闲"
        case .running: return "在跑"
        case .waiting: return "等你拍板"
        case .review: return "有结果"
        case .failed: return "出错"
        }
    }

    var badgeColor: NSColor {
        switch self {
        case .idle: return NSColor(srgbRed: 0.56, green: 0.61, blue: 0.68, alpha: 1)
        case .running: return NSColor(srgbRed: 0.16, green: 0.72, blue: 0.68, alpha: 1)
        case .waiting: return NSColor(srgbRed: 0.96, green: 0.62, blue: 0.09, alpha: 1)
        case .review: return NSColor(srgbRed: 0.25, green: 0.54, blue: 0.96, alpha: 1)
        case .failed: return NSColor(srgbRed: 0.93, green: 0.28, blue: 0.28, alpha: 1)
        }
    }

    /// 帧率自适应：空闲极低帧率省电，提醒态稍高帧率保证弹性
    var defaultFPS: Double {
        switch self {
        case .idle: return 9
        case .review: return 12
        case .running: return 15
        case .failed: return 18
        case .waiting: return 20
        }
    }
}

enum PetSize: String, CaseIterable {
    case small
    case medium
    case large

    var label: String {
        switch self {
        case .small: return "小 (78pt)"
        case .medium: return "中 (100pt)"
        case .large: return "大 (128pt)"
        }
    }

    /// 阿柴主体尺寸（窗口会额外预留动效跳跃与角标的安全边距）
    var characterSize: CGFloat {
        switch self {
        case .small: return 78
        case .medium: return 100
        case .large: return 128
        }
    }

    var windowSize: NSSize {
        let s = characterSize
        // 顶部留跳跃 + 呼吸空间，右侧留角标空间，底部留接地阴影空间
        return NSSize(width: ceil(s * 1.24), height: ceil(s * 1.32))
    }

    static var saved: PetSize {
        get {
            guard let raw = UserDefaults.standard.string(forKey: "petSize"),
                  let val = PetSize(rawValue: raw) else { return .medium }
            return val
        }
        set { UserDefaults.standard.set(newValue.rawValue, forKey: "petSize") }
    }
}

// MARK: - 阿柴素材与动作清单

struct PetManifest: Codable {
    struct Canvas: Codable {
        let width: Int
        let height: Int
    }

    struct StateSpec: Codable {
        let fps: Double?
        let motion: String?
        let label: String?
    }

    struct SpriteRow: Codable {
        let row: Int
        let frames: Int
        /// 从 0 开始的播放顺序，可复用同一帧回弹或停留。省略时按列顺序播放。
        let sequence: [Int]?
        let fps: Double?
    }

    struct SpriteSheet: Codable {
        let image: String
        let frameWidth: Int
        let frameHeight: Int
        let rows: [String: SpriteRow]
    }

    let schemaVersion: Int
    let id: String
    let name: String
    let description: String?
    let mode: String            // "cutout" | "spritesheet"
    let asset: String?
    let canvas: Canvas?
    let states: [String: StateSpec]?
    let spritesheet: SpriteSheet?

    static func load(from directory: URL) -> PetManifest? {
        let url = directory.appendingPathComponent("pet.json")
        guard let data = try? Data(contentsOf: url) else { return nil }
        return try? JSONDecoder().decode(PetManifest.self, from: data)
    }

    static func fallback() -> PetManifest {
        PetManifest(
            schemaVersion: 1,
            id: "achai-shopkeeper",
            name: "阿柴掌柜",
            description: nil,
            mode: "cutout",
            asset: "achai-cutout.png",
            canvas: Canvas(width: 512, height: 512),
            states: nil,
            spritesheet: nil
        )
    }
}

// MARK: - Ownward 业务状态模型

struct WorkItemSummary: Identifiable {
    let id: String
    let kind: String
    let headline: String
    let title: String
    let roleName: String
    let project: String
    let column: String      // "needs-you" | "running" | "done"
    let reason: String
    let pending: Int
    let seen: Bool
    let failed: Bool
    let aged: String?
    let lastAt: Double

    var petBucket: PetState {
        if column == "needs-you" {
            return failed && pending == 0 ? .failed : .waiting
        }
        if failed && !seen { return .failed }
        if column == "running" { return .running }
        if column == "done" && !seen && aged != "pr" { return .review }
        return .idle
    }

    var displaySubtitle: String {
        var parts: [String] = []
        if !roleName.isEmpty { parts.append(roleName) }
        else if !project.isEmpty { parts.append(project) }
        if !reason.isEmpty { parts.append(reason) }
        else if column == "running" { parts.append("办理中") }
        else if column == "done" && !seen { parts.append("有结果待看") }
        return parts.joined(separator: " · ")
    }
}

struct OwnwardSnapshot {
    var connected: Bool = false
    var authFailed: Bool = false
    var rateLimited: Bool = false
    var assistantName: String = "Ownward"
    var hostName: String = ""
    var version: String = ""
    var waitingCount: Int = 0
    var failedCount: Int = 0
    var runningCount: Int = 0
    var reviewCount: Int = 0
    var items: [WorkItemSummary] = []
    var lastUpdatedAt: Date? = nil
    var errorMessage: String? = nil

    var derivedState: PetState {
        if waitingCount > 0 { return .waiting }
        if failedCount > 0 { return .failed }
        if runningCount > 0 { return .running }
        if reviewCount > 0 { return .review }
        return .idle
    }

    func badgeText(for state: PetState, demo: Bool) -> String? {
        switch state {
        case .idle:
            return nil
        case .running:
            let n = demo ? max(runningCount, 2) : runningCount
            return n > 0 ? "\(n)" : nil
        case .waiting:
            let n = demo ? max(waitingCount, 1) : waitingCount
            return n > 0 ? "\(n)" : "!"
        case .review:
            let n = demo ? max(reviewCount, 1) : reviewCount
            return n > 0 ? "\(n)" : "•"
        case .failed:
            let n = demo ? max(failedCount, 1) : failedCount
            return n > 0 ? "✕\(n)" : "✕"
        }
    }

    func hoverSummary(for state: PetState, demo: Bool) -> String {
        if demo {
            switch state {
            case .idle: return "演示 · 空闲看店中"
            case .running: return "演示 · 2 件事在跑"
            case .waiting: return "演示 · 1 件事等你拍板"
            case .review: return "演示 · 1 条结果未读"
            case .failed: return "演示 · 1 件事出错"
            }
        }
        if authFailed {
            return "远程访问令牌失效（点击重新验证）"
        }
        if rateLimited {
            return "远程验证次数过多，请稍后重试"
        }
        if !connected {
            let ep = ConnectionEndpointBox.shared.current()
            return ep.isRemote ? "未连上远程主机 \(ep.serverLabel)" : "未连上 Ownward（重连中）"
        }
        switch state {
        case .waiting:
            if let top = items.first(where: { $0.petBucket == .waiting }) {
                return "等你 \(waitingCount) · \(top.headline)"
            }
            return "等你拍板 · \(waitingCount) 项"
        case .failed:
            if let top = items.first(where: { $0.petBucket == .failed }) {
                return "出错 \(failedCount) · \(top.headline)"
            }
            return "有事项出错 · \(failedCount) 项"
        case .running:
            if let top = items.first(where: { $0.petBucket == .running }) {
                return "在跑 \(runningCount) · \(top.headline)"
            }
            return "在跑 · \(runningCount) 项"
        case .review:
            if let top = items.first(where: { $0.petBucket == .review }) {
                return "待看 \(reviewCount) · \(top.headline)"
            }
            return "有结果未读 · \(reviewCount) 项"
        case .idle:
            return "阿柴看店中 · 全部空闲"
        }
    }

    static func demoItems(for state: PetState) -> [WorkItemSummary] {
        switch state {
        case .idle:
            return []
        case .running:
            return [
                WorkItemSummary(id: "demo-run-1", kind: "task", headline: "开发阿柴桌宠原型", title: "开发阿柴桌宠原型", roleName: "ownward Owner", project: "internal", column: "running", reason: "办理中", pending: 0, seen: false, failed: false, aged: nil, lastAt: Date().timeIntervalSince1970 * 1000),
                WorkItemSummary(id: "demo-run-2", kind: "task", headline: "整理今日巡检数据", title: "整理今日巡检数据", roleName: "数据分析", project: "ops", column: "running", reason: "自测中", pending: 0, seen: false, failed: false, aged: nil, lastAt: Date().timeIntervalSince1970 * 1000 - 120_000)
            ]
        case .waiting:
            return [
                WorkItemSummary(id: "demo-wait-1", kind: "task", headline: "发布前确认推送分支", title: "发布前确认推送分支", roleName: "ownward Owner", project: "internal", column: "needs-you", reason: "待批准", pending: 1, seen: false, failed: false, aged: nil, lastAt: Date().timeIntervalSince1970 * 1000),
                WorkItemSummary(id: "demo-run-1", kind: "task", headline: "开发阿柴桌宠原型", title: "开发阿柴桌宠原型", roleName: "ownward Owner", project: "internal", column: "running", reason: "办理中", pending: 0, seen: false, failed: false, aged: nil, lastAt: Date().timeIntervalSince1970 * 1000 - 60_000)
            ]
        case .review:
            return [
                WorkItemSummary(id: "demo-rev-1", kind: "task", headline: "桌面端性能排查结论已出", title: "桌面端性能排查结论已出", roleName: "ownward Owner", project: "internal", column: "done", reason: "有结论", pending: 0, seen: false, failed: false, aged: nil, lastAt: Date().timeIntervalSince1970 * 1000)
            ]
        case .failed:
            return [
                WorkItemSummary(id: "demo-fail-1", kind: "task", headline: "预发布冒烟用例超时", title: "预发布冒烟用例超时", roleName: "ownward Owner", project: "internal", column: "needs-you", reason: "失败", pending: 0, seen: false, failed: true, aged: nil, lastAt: Date().timeIntervalSince1970 * 1000)
            ]
        }
    }
}
