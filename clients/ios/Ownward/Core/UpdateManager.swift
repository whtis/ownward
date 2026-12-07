// iOS 端自动静默更新检查与非打扰策略管理（与 Android UpdateManager / macOS DesktopUpdater 同一状态机口径）。
import Foundation
import Observation

enum IOSUpdatePolicy {
    static let silentCheckInterval: TimeInterval = 12 * 60 * 60

    static func shouldAutoCheck(lastCheckAt: Date?, now: Date = Date(), interval: TimeInterval = silentCheckInterval) -> Bool {
        guard let lastCheckAt else { return true }
        return now.timeIntervalSince(lastCheckAt) >= interval
    }

    static func isUpdateAvailable(_ release: AppRelease?, localBuild: Int) -> Bool {
        guard let release else { return false }
        return release.versionCode > localBuild
    }

    static func shouldShowMoreBadge(_ release: AppRelease?, localBuild: Int, dismissedCode: Int) -> Bool {
        guard let release, isUpdateAvailable(release, localBuild: localBuild) else { return false }
        if release.isMandatory(localBuild: localBuild) { return true }
        return dismissedCode != release.versionCode
    }

    static func shouldShowBottomPill(
        release: AppRelease?,
        localBuild: Int,
        dismissedCode: Int,
        promptedCode: Int,
        isTopLevel: Bool,
        hasVisibleApprovals: Bool,
        hasOpenModal: Bool
    ) -> Bool {
        guard let release, isUpdateAvailable(release, localBuild: localBuild) else { return false }
        if release.isMandatory(localBuild: localBuild) { return false }
        if dismissedCode == release.versionCode || promptedCode == release.versionCode { return false }
        if !isTopLevel || hasVisibleApprovals || hasOpenModal { return false }
        return true
    }
}

enum IOSUpdatePhase: Equatable {
    case idle
    case checking
    case upToDate
    case available
    case failed(String)
}

@MainActor @Observable
final class UpdateManager {
    private static let lastCheckKey = "ownward.update.lastCheckAt"
    private static let dismissedKey = "ownward.update.dismissedCode"
    private static let promptedKey = "ownward.update.promptedCode"

    private let defaults: UserDefaults
    private var checkInFlight = false

    private(set) var phase: IOSUpdatePhase = .idle
    private(set) var release: AppRelease?
    private(set) var dismissedCode: Int
    private(set) var promptedCode: Int
    private(set) var lastCheckedAt: Date?
    var sheetOpen = false

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        self.dismissedCode = defaults.integer(forKey: Self.dismissedKey)
        self.promptedCode = defaults.integer(forKey: Self.promptedKey)
        let ts = defaults.double(forKey: Self.lastCheckKey)
        self.lastCheckedAt = ts > 0 ? Date(timeIntervalSince1970: ts) : nil
    }

    var localBuild: Int { AppVersion.build }
    var hasUpdate: Bool { IOSUpdatePolicy.isUpdateAvailable(release, localBuild: localBuild) }
    var mandatory: Bool { release?.isMandatory(localBuild: localBuild) == true }
    var showMoreBadge: Bool { IOSUpdatePolicy.shouldShowMoreBadge(release, localBuild: localBuild, dismissedCode: dismissedCode) }

    /// 后台静默检查（12h 节流，失败完全静默不报错、不打扰用户）。
    func checkSilentlyIfDue(client: OwnwardClient) async {
        guard !checkInFlight else { return }
        guard IOSUpdatePolicy.shouldAutoCheck(lastCheckAt: lastCheckedAt) else { return }
        await runCheck(client: client, userInitiated: false)
    }

    /// 设置页手动检查（绕过冷却节流，返回清晰结果）。
    func checkManually(client: OwnwardClient) async {
        guard !checkInFlight else { return }
        await runCheck(client: client, userInitiated: true)
    }

    private func runCheck(client: OwnwardClient, userInitiated: Bool) async {
        checkInFlight = true
        defer { checkInFlight = false }
        let prevPhase = phase
        if userInitiated { phase = .checking }
        do {
            let r = try await client.appRelease()
            let now = Date()
            lastCheckedAt = now
            defaults.set(now.timeIntervalSince1970, forKey: Self.lastCheckKey)

            if r.versionCode > localBuild {
                release = r
                phase = .available
                if userInitiated || r.isMandatory(localBuild: localBuild) {
                    presentOW { sheetOpen = true }
                }
            } else {
                release = nil
                dismissedCode = 0
                promptedCode = 0
                defaults.removeObject(forKey: Self.dismissedKey)
                defaults.removeObject(forKey: Self.promptedKey)
                phase = userInitiated ? .upToDate : .idle
                sheetOpen = false
            }
        } catch {
            if userInitiated {
                let msg = (error as? ApiError)?.message ?? error.localizedDescription
                phase = .failed(tr("检查失败：\(msg)", "Check failed: \(msg)"))
            } else {
                phase = prevPhase
            }
        }
    }

    func openSheet() {
        guard hasUpdate else { return }
        presentOW { sheetOpen = true }
    }

    func closeSheet() {
        guard !mandatory else { return }
        presentOW { sheetOpen = false }
    }

    func markPrompted(_ code: Int) {
        guard code > 0, promptedCode != code else { return }
        promptedCode = code
        defaults.set(code, forKey: Self.promptedKey)
    }

    func dismissCurrent() {
        guard let rel = release, !rel.isMandatory(localBuild: localBuild) else { return }
        dismissedCode = rel.versionCode
        promptedCode = rel.versionCode
        defaults.set(rel.versionCode, forKey: Self.dismissedKey)
        defaults.set(rel.versionCode, forKey: Self.promptedKey)
        presentOW { sheetOpen = false }
    }
}
