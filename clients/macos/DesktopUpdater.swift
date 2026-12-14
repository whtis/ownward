// Native macOS silent auto-updater & atomic app swapper (zero third-party dependencies).
// Fetches site/macos.json from GitHub Pages (or override feed), silently pre-downloads
// and verifies the signed .zip bundle (SHA-256 + Info.plist + codesign + Team ID),
// surfaces a non-intrusive ready state to the Web shell / menu bar, and atomically
// swaps Ownward.app on user-confirmed restart or app quit so DesktopSetup + bootstrap.sh
// upgrade the bundled daemon & runner cleanly on next launch.
import Cocoa
import CryptoKit

struct DesktopRelease: Equatable {
    let versionName: String
    let build: Int
    let notes: String
    let downloadUrl: String
    let releaseUrl: String
    let sha256: String
    let updateUrl: String
    let updateSha256: String
    let updateSizeBytes: Int
    let publishedAt: String
    let arch: String
    let minMacOS: String
    let forceUpdate: Bool
    let minRequiredBuild: Int

    func isMandatory(localBuild: Int) -> Bool {
        if forceUpdate { return true }
        return minRequiredBuild > 0 && localBuild > 0 && localBuild < minRequiredBuild
    }

    func supportsSilentZipUpdate(feedURL: URL) -> Bool {
        guard !updateUrl.isEmpty, !updateSha256.isEmpty, let url = URL(string: updateUrl) else { return false }
        return DesktopUpdateLogic.isTrustedDownloadURL(url, feedURL: feedURL)
    }

    static func parse(from data: Data) -> DesktopRelease? {
        guard let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { return nil }
        if let ok = obj["ok"] as? Bool, !ok { return nil }
        guard let versionName = (obj["versionName"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
              !versionName.isEmpty,
              let downloadUrl = (obj["downloadUrl"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
              !downloadUrl.isEmpty else { return nil }
        func intField(_ keys: [String]) -> Int {
            for k in keys {
                if let n = obj[k] as? Int { return n }
                if let s = obj[k] as? String, let n = Int(s) { return n }
            }
            return 0
        }
        let build = intField(["build", "versionCode"])
        let notes = (obj["notes"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let releaseUrl = (obj["releaseUrl"] as? String ?? "https://github.com/whtis/ownward/releases")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let sha256 = (obj["sha256"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let updateUrl = (obj["updateUrl"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let updateSha256 = (obj["updateSha256"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let updateSizeBytes = max(0, intField(["updateSizeBytes", "sizeBytes"]))
        let publishedAt = (obj["publishedAt"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let arch = (obj["arch"] as? String ?? "arm64").trimmingCharacters(in: .whitespacesAndNewlines)
        let minMacOS = (obj["minMacOS"] as? String ?? "14.0").trimmingCharacters(in: .whitespacesAndNewlines)
        let forceUpdate = (obj["forceUpdate"] as? Bool) ?? (obj["force_update"] as? Bool) ?? false
        let minRequiredBuild = max(0, intField(["minRequiredBuild", "min_required_build"]))
        return DesktopRelease(
            versionName: versionName,
            build: build,
            notes: notes,
            downloadUrl: downloadUrl,
            releaseUrl: releaseUrl,
            sha256: sha256,
            updateUrl: updateUrl,
            updateSha256: updateSha256,
            updateSizeBytes: updateSizeBytes,
            publishedAt: publishedAt,
            arch: arch,
            minMacOS: minMacOS,
            forceUpdate: forceUpdate,
            minRequiredBuild: minRequiredBuild
        )
    }

    func toDict() -> [String: Any] {
        var d: [String: Any] = [
            "versionName": versionName,
            "build": build,
            "notes": notes,
            "downloadUrl": downloadUrl,
            "releaseUrl": releaseUrl,
            "sha256": sha256,
            "arch": arch,
            "minMacOS": minMacOS,
            "forceUpdate": forceUpdate,
        ]
        if !updateUrl.isEmpty { d["updateUrl"] = updateUrl }
        if !updateSha256.isEmpty { d["updateSha256"] = updateSha256 }
        if updateSizeBytes > 0 { d["updateSizeBytes"] = updateSizeBytes }
        if !publishedAt.isEmpty { d["publishedAt"] = publishedAt }
        if minRequiredBuild > 0 { d["minRequiredBuild"] = minRequiredBuild }
        return d
    }
}

enum DesktopInstallKind: String {
    case bundled
    case source
}

enum DesktopUpdateLogic {
    static let defaultFeedURL = URL(string: "https://whtis.github.io/ownward/macos.json")!
    static let defaultReleasesPage = URL(string: "https://github.com/whtis/ownward/releases")!

    static func compareSemver(_ lhs: String, _ rhs: String) -> Int {
        func parts(_ s: String) -> [Int] {
            let core = s.split(separator: "-", maxSplits: 1).first.map(String.init) ?? s
            return core.split(separator: ".").map { Int($0) ?? 0 }
        }
        let a = parts(lhs), b = parts(rhs)
        let count = max(a.count, b.count)
        for i in 0..<count {
            let av = i < a.count ? a[i] : 0
            let bv = i < b.count ? b[i] : 0
            if av != bv { return av < bv ? -1 : 1 }
        }
        // Release beats prerelease for same X.Y.Z
        let aPre = lhs.contains("-"), bPre = rhs.contains("-")
        if aPre != bPre { return aPre ? -1 : 1 }
        return 0
    }

    static func hasUpdate(localBuild: Int, localVersion: String, remote: DesktopRelease) -> Bool {
        if localBuild > 0 && remote.build > 0 {
            return remote.build > localBuild
        }
        return compareSemver(remote.versionName, localVersion) > 0
    }

    static func isTrustedDownloadURL(_ url: URL, feedURL: URL) -> Bool {
        let scheme = url.scheme?.lowercased() ?? ""
        let host = url.host?.lowercased() ?? ""
        if scheme == "https" && host == "github.com" && url.path.hasPrefix("/whtis/ownward/releases/download/") {
            return true
        }
        // Allow same-origin downloads only when using an explicit non-default feed (e.g. local tests / mirror).
        if feedURL != defaultFeedURL,
           scheme == feedURL.scheme?.lowercased(),
           host == feedURL.host?.lowercased(),
           (url.port ?? (scheme == "https" ? 443 : 80)) == (feedURL.port ?? (feedURL.scheme?.lowercased() == "https" ? 443 : 80)) {
            return true
        }
        return false
    }

    static func isTrustedReleaseURL(_ url: URL, feedURL: URL) -> Bool {
        let scheme = url.scheme?.lowercased() ?? ""
        let host = url.host?.lowercased() ?? ""
        if scheme == "https" && host == "github.com" && url.path.hasPrefix("/whtis/ownward") {
            return true
        }
        return isTrustedDownloadURL(url, feedURL: feedURL)
    }

    /// Converts common Markdown release-note syntax into clean plain text for native NSAlert fallback dialogs.
    static func plainTextNotes(_ raw: String) -> String {
        let norm = raw.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
        var out: [String] = []
        for line in norm.split(separator: "\n", omittingEmptySubsequences: false) {
            var s = String(line)
            if s.trimmingCharacters(in: .whitespaces).hasPrefix("```") { continue }
            s = s.replacingOccurrences(of: "^\\s*#{1,6}\\s+", with: "", options: .regularExpression)
            s = s.replacingOccurrences(of: "^(\\s*)[-*+]\\s+", with: "$1• ", options: .regularExpression)
            s = s.replacingOccurrences(of: "\\[([^\\]]+)\\]\\((https?://[^)\\s]+)\\)", with: "$1", options: .regularExpression)
            s = s.replacingOccurrences(of: "`([^`]+)`", with: "$1", options: .regularExpression)
            s = s.replacingOccurrences(of: "\\*\\*([^*]+)\\*\\*", with: "$1", options: .regularExpression)
            s = s.replacingOccurrences(of: "(^|[^*\\w])\\*([^*\n]+)\\*(?!\\*)", with: "$1$2", options: .regularExpression)
            out.append(s)
        }
        return out.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
    }

    static func sha256Hex(of fileURL: URL) throws -> String {
        let handle = try FileHandle(forReadingFrom: fileURL)
        defer { try? handle.close() }
        var hasher = SHA256()
        while true {
            let chunk = try handle.read(upToCount: 512 * 1024) ?? Data()
            if chunk.isEmpty { break }
            hasher.update(data: chunk)
        }
        return hasher.finalize().map { String(format: "%02x", $0) }.joined()
    }

    /// Only allow atomic self-replacement when running from a writable local .app
    /// (not a mounted DMG /Volumes/... and not Gatekeeper App Translocation).
    static func canAutoSwapBundle(bundleURL: URL) -> Bool {
        let path = bundleURL.standardizedFileURL.path
        guard path.hasSuffix(".app") else { return false }
        if path.hasPrefix("/Volumes/") || path.contains("/AppTranslocation/") { return false }
        let parent = bundleURL.deletingLastPathComponent().standardizedFileURL
        return FileManager.default.isWritableFile(atPath: parent.path)
    }

    static func teamIdentifier(of appURL: URL) -> String? {
        let p = Process()
        let pipe = Pipe()
        p.executableURL = URL(fileURLWithPath: "/usr/bin/codesign")
        p.arguments = ["-dv", "--verbose=4", appURL.path]
        p.standardOutput = pipe
        p.standardError = pipe
        do {
            try p.run()
            let data = pipe.fileHandleForReading.readDataToEndOfFile()
            p.waitUntilExit()
            guard p.terminationStatus == 0 else { return nil }
            let text = String(decoding: data, as: UTF8.self)
            for line in text.split(separator: "\n") {
                if line.hasPrefix("TeamIdentifier=") {
                    let v = String(line.dropFirst("TeamIdentifier=".count)).trimmingCharacters(in: .whitespacesAndNewlines)
                    return (v.isEmpty || v == "not set") ? nil : v
                }
            }
        } catch {
            return nil
        }
        return nil
    }

    /// Validates an unpacked staged .app before marking it ready to replace the running bundle.
    /// Returns nil when valid, or a user-readable error string on mismatch.
    static func validateStagedApp(
        at appURL: URL,
        expectedBundleID: String = "ai.ownward.desktop",
        expectedBuild: Int,
        localBuild: Int,
        currentTeamID: String? = nil,
        verifySignature: Bool = true
    ) -> String? {
        let plistURL = appURL.appendingPathComponent("Contents/Info.plist")
        guard let dict = NSDictionary(contentsOf: plistURL) as? [String: Any] else {
            return "更新包缺少 Info.plist"
        }
        let bundleID = (dict["CFBundleIdentifier"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard bundleID == expectedBundleID else {
            return "更新包 Bundle ID 不匹配（\(bundleID)）"
        }
        let stagedBuild = Int((dict["CFBundleVersion"] as? String) ?? "") ?? (dict["CFBundleVersion"] as? Int) ?? 0
        if expectedBuild > 0 && stagedBuild != expectedBuild {
            return "更新包构建号不匹配（预期 \(expectedBuild)，实际 \(stagedBuild)）"
        }
        if localBuild > 0 && stagedBuild > 0 && stagedBuild <= localBuild {
            return "更新包构建号不高于当前版本"
        }
        if verifySignature {
            let p = Process()
            let pipe = Pipe()
            p.executableURL = URL(fileURLWithPath: "/usr/bin/codesign")
            p.arguments = ["--verify", "--deep", "--strict", appURL.path]
            p.standardOutput = pipe
            p.standardError = pipe
            do {
                try p.run()
                _ = pipe.fileHandleForReading.readDataToEndOfFile()
                p.waitUntilExit()
                guard p.terminationStatus == 0 else {
                    return "更新包代码签名校验未通过"
                }
            } catch {
                return "无法执行签名校验：\(error.localizedDescription)"
            }
            if let currentTeamID, !currentTeamID.isEmpty {
                let stagedTeam = teamIdentifier(of: appURL)
                if stagedTeam != currentTeamID {
                    return "更新包签名团队与当前应用不一致"
                }
            }
        }
        return nil
    }

    /// Detached POSIX shell helper for atomic same-volume replacement with rollback.
    /// Positional args: $1=parent_pid $2=target_app $3=staged_app $4=relaunch(1|0) $5=cleanup_dir
    static func swapHelperScript() -> String {
        return """
        #!/bin/sh
        set -eu
        PARENT_PID="$1"
        TARGET_APP="$2"
        STAGED_APP="$3"
        RELAUNCH="$4"
        CLEANUP_DIR="${5:-}"

        if [ "$PARENT_PID" -gt 0 ] 2>/dev/null; then
          i=0
          while kill -0 "$PARENT_PID" 2>/dev/null; do
            i=$((i + 1))
            if [ "$i" -ge 150 ]; then
              exit 1
            fi
            sleep 0.1
          done
        fi

        [ -d "$TARGET_APP" ] || exit 2
        [ -d "$STAGED_APP" ] || exit 3

        PARENT_DIR=$(dirname "$TARGET_APP")
        BACKUP_APP="$PARENT_DIR/.Ownward.app.backup.$$"
        rm -rf "$BACKUP_APP"

        mv "$TARGET_APP" "$BACKUP_APP"
        if mv "$STAGED_APP" "$TARGET_APP"; then
          /usr/bin/xattr -dr com.apple.quarantine "$TARGET_APP" 2>/dev/null || true
          rm -rf "$BACKUP_APP"
          if [ -n "$CLEANUP_DIR" ] && [ -d "$CLEANUP_DIR" ]; then
            rm -rf "$CLEANUP_DIR"
          fi
          if [ "$RELAUNCH" = "1" ]; then
            /usr/bin/open -n "$TARGET_APP"
          fi
          exit 0
        else
          mv "$BACKUP_APP" "$TARGET_APP" 2>/dev/null || true
          exit 4
        fi
        """
    }
}

@MainActor
final class DesktopUpdater: NSObject, URLSessionDownloadDelegate {
    static let shared = DesktopUpdater()
    static let stateChanged = Notification.Name("OwnwardDesktopUpdaterStateChanged")

    private static let lastCheckKey = "desktopUpdateLastCheckAt"
    private static let dismissedBuildKey = "desktopUpdateDismissedBuild"
    private static let legacyDeferredBuildKey = "desktopUpdateDeferredBuild"
    private static let autoDownloadKey = "desktopUpdateAutoDownload"
    private static let installOnQuitKey = "desktopUpdateInstallOnQuit"
    private static let checkInterval: TimeInterval = 4 * 60 * 60
    private static let failureRetryInterval: TimeInterval = 60 * 60

    enum Phase: Equatable {
        case idle
        case checking
        case upToDate
        case available(DesktopRelease)
        case downloading(DesktopRelease, Double?)
        case ready(DesktopRelease, URL, Bool) // URL = staged .app (autoSwap=true) or .dmg (autoSwap=false)
        case installing(DesktopRelease)
        case failed(String)

        var name: String {
            switch self {
            case .idle: return "idle"
            case .checking: return "checking"
            case .upToDate: return "upToDate"
            case .available: return "available"
            case .downloading: return "downloading"
            case .ready: return "ready"
            case .installing: return "installing"
            case .failed: return "failed"
            }
        }
    }

    private(set) var phase: Phase = .idle {
        didSet { NotificationCenter.default.post(name: Self.stateChanged, object: self) }
    }
    private(set) var availableRelease: DesktopRelease?
    private(set) var lastCheckedAt: Date?
    private var lastCheckFailedAt: Date?
    private var downloadSession: URLSession?
    private var activeDownloadRelease: DesktopRelease?
    private var activeDownloadIsZip = false
    private var activeDownloadPresentUI = false
    private var restartAfterDownloadReady = false
    private var isLaunchingSwapOnQuit = false
    private var bgStartupTimer: Timer?
    private var bgPeriodicTimer: Timer?
    private var lifecycleObserversRegistered = false

    var autoDownloadUpdates: Bool {
        get {
            if UserDefaults.standard.object(forKey: Self.autoDownloadKey) == nil { return true }
            return UserDefaults.standard.bool(forKey: Self.autoDownloadKey)
        }
        set {
            UserDefaults.standard.set(newValue, forKey: Self.autoDownloadKey)
            NotificationCenter.default.post(name: Self.stateChanged, object: self)
        }
    }

    var installOnQuit: Bool {
        get {
            if UserDefaults.standard.object(forKey: Self.installOnQuitKey) == nil { return true }
            return UserDefaults.standard.bool(forKey: Self.installOnQuitKey)
        }
        set {
            UserDefaults.standard.set(newValue, forKey: Self.installOnQuitKey)
            NotificationCenter.default.post(name: Self.stateChanged, object: self)
        }
    }

    var dismissedBuild: Int {
        get {
            let v = UserDefaults.standard.integer(forKey: Self.dismissedBuildKey)
            if v > 0 { return v }
            return UserDefaults.standard.integer(forKey: Self.legacyDeferredBuildKey)
        }
        set {
            if newValue > 0 {
                UserDefaults.standard.set(newValue, forKey: Self.dismissedBuildKey)
            } else {
                UserDefaults.standard.removeObject(forKey: Self.dismissedBuildKey)
                UserDefaults.standard.removeObject(forKey: Self.legacyDeferredBuildKey)
            }
            NotificationCenter.default.post(name: Self.stateChanged, object: self)
        }
    }

    var feedURL: URL {
        let env = ProcessInfo.processInfo.environment["OWNWARD_UPDATE_FEED_URL"]?.trimmingCharacters(in: .whitespacesAndNewlines)
        if let env, !env.isEmpty, let u = URL(string: env) { return u }
        if let raw = UserDefaults.standard.string(forKey: "updateFeedURL")?.trimmingCharacters(in: .whitespacesAndNewlines),
           !raw.isEmpty, let u = URL(string: raw) { return u }
        return DesktopUpdateLogic.defaultFeedURL
    }

    var localBuild: Int { Int(Config.build) ?? 0 }

    var canAutoSwap: Bool {
        installKind == .bundled && DesktopUpdateLogic.canAutoSwapBundle(bundleURL: Bundle.main.bundleURL)
    }

    var installKind: DesktopInstallKind {
        let hasBundledRuntime = Bundle.main.url(forResource: "runtime.tar", withExtension: "gz") != nil
        if !hasBundledRuntime { return .source }
        let env = ProcessInfo.processInfo.environment
        let home = env["HOME"] ?? NSHomeDirectory()
        let label = env["OWNWARD_DAEMON_LABEL"] ?? "ai.ownward.v4.daemon"
        let plist = URL(fileURLWithPath: home).appendingPathComponent("Library/LaunchAgents/\(label).plist")
        if let job = NSDictionary(contentsOf: plist) as? [String: Any],
           let sourceDir = job["WorkingDirectory"] as? String {
            let managedPrefix = URL(fileURLWithPath: home).appendingPathComponent(".ownward/desktop/releases/").standardizedFileURL.path
            let actual = URL(fileURLWithPath: sourceDir).standardizedFileURL.path
            if !actual.hasPrefix(managedPrefix) { return .source }
        }
        return .bundled
    }

    private var cacheRootURL: URL {
        let base = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory
        return base.appendingPathComponent("ai.ownward.desktop/updates", isDirectory: true)
    }

    func startBackgroundMonitoring() {
        cleanupObsoleteCache()
        guard !Snapshot.requested, installKind == .bundled else { return }

        if !lifecycleObserversRegistered {
            lifecycleObserversRegistered = true
            NSWorkspace.shared.notificationCenter.addObserver(
                self,
                selector: #selector(handleWakeOrActive),
                name: NSWorkspace.didWakeNotification,
                object: nil
            )
            NotificationCenter.default.addObserver(
                self,
                selector: #selector(handleWakeOrActive),
                name: NSApplication.didBecomeActiveNotification,
                object: nil
            )
        }

        bgStartupTimer?.invalidate()
        bgStartupTimer = Timer.scheduledTimer(withTimeInterval: 10, repeats: false) { [weak self] _ in
            MainActor.assumeIsolated {
                self?.checkIfThrottleElapsed()
            }
        }
        bgPeriodicTimer?.invalidate()
        bgPeriodicTimer = Timer.scheduledTimer(withTimeInterval: Self.checkInterval, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated {
                self?.checkIfThrottleElapsed()
            }
        }
    }

    @objc private func handleWakeOrActive() {
        checkIfThrottleElapsed()
    }

    private func checkIfThrottleElapsed() {
        guard !Snapshot.requested, installKind == .bundled else { return }
        if case .ready = phase { return }
        if case .installing = phase { return }
        let now = Date().timeIntervalSince1970
        if let failAt = lastCheckFailedAt, now - failAt.timeIntervalSince1970 < Self.failureRetryInterval {
            return
        }
        let last = UserDefaults.standard.double(forKey: Self.lastCheckKey)
        if last > 0 && now - last < Self.checkInterval { return }
        checkForUpdates(userInitiated: false, presentUI: false)
    }

    func checkForUpdates(userInitiated: Bool, presentUI: Bool) {
        switch phase {
        case .checking, .downloading, .installing:
            return
        default:
            break
        }
        if !userInitiated, case .ready = phase { return }
        phase = .checking
        let url = feedURL
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 12)
        req.setValue("OwnwardDesktop/\(Config.version)", forHTTPHeaderField: "User-Agent")

        URLSession.shared.dataTask(with: req) { [weak self] data, resp, err in
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    self?.handleCheckResult(data: data, resp: resp, err: err, feedURL: url, userInitiated: userInitiated, presentUI: presentUI)
                }
            }
        }.resume()
    }

    private func handleCheckResult(data: Data?, resp: URLResponse?, err: Error?, feedURL: URL, userInitiated: Bool, presentUI: Bool) {
        let now = Date()
        lastCheckedAt = now

        func fail(_ msg: String) {
            lastCheckFailedAt = now
            if userInitiated {
                phase = .failed(msg)
                if presentUI { showInfoAlert(title: "检查更新失败", detail: msg) }
            } else {
                // Silent background check failures stay invisible and retry after backoff.
                if case .checking = phase { phase = availableRelease != nil ? .available(availableRelease!) : .idle }
            }
        }

        if let err {
            fail("无法连接更新源：\(err.localizedDescription)")
            return
        }
        let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(code), let data, let release = DesktopRelease.parse(from: data) else {
            let msg = code > 0 ? "更新源返回异常（HTTP \(code)）" : "更新源数据格式无效"
            fail(msg)
            return
        }
        guard let dlURL = URL(string: release.downloadUrl),
              DesktopUpdateLogic.isTrustedDownloadURL(dlURL, feedURL: feedURL) else {
            fail("更新源中的下载地址未通过安全校验")
            return
        }

        lastCheckFailedAt = nil
        UserDefaults.standard.set(now.timeIntervalSince1970, forKey: Self.lastCheckKey)

        if DesktopUpdateLogic.hasUpdate(localBuild: localBuild, localVersion: Config.version, remote: release) {
            availableRelease = release
            if let cachedApp = existingValidatedStagedApp(for: release) {
                phase = .ready(release, cachedApp, true)
                if userInitiated && presentUI {
                    presentReadyDialog(release, autoSwap: true)
                }
                return
            }

            phase = .available(release)
            let canSilentZip = canAutoSwap && release.supportsSilentZipUpdate(feedURL: feedURL)
            if !userInitiated {
                if autoDownloadUpdates && canSilentZip {
                    startDownload(release, preferZip: true, presentUI: false, restartOnReady: false)
                } else if release.isMandatory(localBuild: localBuild) {
                    presentUpdateDialog(release)
                }
                return
            }
            if presentUI {
                presentUpdateDialog(release)
            }
        } else {
            availableRelease = nil
            dismissedBuild = 0
            cleanupObsoleteCache()
            phase = .upToDate
            if userInitiated && presentUI {
                let buildNote = localBuild > 0 ? "（构建 \(localBuild)）" : ""
                showInfoAlert(title: "已是最新版本", detail: "当前 Ownward v\(Config.version)\(buildNote) 已是最新公开版本。")
            }
        }
    }

    func dismissCurrentUpdate() {
        guard let release = availableRelease, !release.isMandatory(localBuild: localBuild) else { return }
        if release.build > 0 {
            dismissedBuild = release.build
        }
    }

    func setPreferences(autoDownload: Bool?, installOnQuit: Bool?) {
        if let autoDownload {
            autoDownloadUpdates = autoDownload
            if autoDownload, case .available(let release) = phase,
               canAutoSwap, release.supportsSilentZipUpdate(feedURL: feedURL) {
                startDownload(release, preferZip: true, presentUI: false, restartOnReady: false)
            }
        }
        if let installOnQuit {
            self.installOnQuit = installOnQuit
        }
    }

    func presentAvailableOrCheck() {
        switch phase {
        case .ready(let release, _, let autoSwap):
            presentReadyDialog(release, autoSwap: autoSwap)
        case .available(let release):
            presentUpdateDialog(release)
        case .downloading:
            break
        default:
            checkForUpdates(userInitiated: true, presentUI: true)
        }
    }

    func downloadAvailableUpdate(presentUI: Bool, restartOnReady: Bool = false) {
        guard let release = availableRelease else {
            checkForUpdates(userInitiated: true, presentUI: presentUI)
            return
        }
        if case .ready(let readyRelease, let url, let autoSwap) = phase, readyRelease == release {
            if restartOnReady {
                if autoSwap {
                    triggerAtomicSwap(release: readyRelease, stagedApp: url, relaunch: true)
                } else {
                    NSWorkspace.shared.open(url)
                }
            }
            return
        }
        let preferZip = canAutoSwap && release.supportsSilentZipUpdate(feedURL: feedURL)
        startDownload(release, preferZip: preferZip, presentUI: presentUI, restartOnReady: restartOnReady)
    }

    func restartAndInstall(presentUI: Bool = false) {
        switch phase {
        case .ready(let release, let targetURL, true):
            triggerAtomicSwap(release: release, stagedApp: targetURL, relaunch: true)
        case .ready(_, let dmgURL, false):
            NSWorkspace.shared.open(dmgURL)
            if presentUI {
                NSWorkspace.shared.activateFileViewerSelecting([dmgURL])
            }
        case .available:
            downloadAvailableUpdate(presentUI: presentUI, restartOnReady: true)
        case .downloading:
            restartAfterDownloadReady = true
        default:
            checkForUpdates(userInitiated: true, presentUI: presentUI)
        }
    }

    /// Invoked from AppDelegate.applicationWillTerminate: silently applies a staged update on quit.
    func installOnQuitIfReady() {
        guard !isLaunchingSwapOnQuit, installOnQuit else { return }
        guard case .ready(let release, let stagedApp, true) = phase else { return }
        guard FileManager.default.fileExists(atPath: stagedApp.path) else { return }
        guard canAutoSwap else { return }
        _ = launchSwapHelper(release: release, stagedApp: stagedApp, relaunch: false)
    }

    private func triggerAtomicSwap(release: DesktopRelease, stagedApp: URL, relaunch: Bool) {
        guard FileManager.default.fileExists(atPath: stagedApp.path), canAutoSwap else {
            // Fall back to DMG if staged bundle disappeared or app moved to read-only path.
            startDownload(release, preferZip: false, presentUI: true, restartOnReady: false)
            return
        }
        phase = .installing(release)
        if launchSwapHelper(release: release, stagedApp: stagedApp, relaunch: relaunch) {
            isLaunchingSwapOnQuit = true
            NSApp.terminate(nil)
        } else {
            phase = .failed("启动自动替换程序失败，请前往「设置 → 关于与更新」重试或手动下载 DMG。")
        }
    }

    @discardableResult
    private func launchSwapHelper(release: DesktopRelease, stagedApp: URL, relaunch: Bool) -> Bool {
        let fm = FileManager.default
        let scriptURL = fm.temporaryDirectory.appendingPathComponent("ownward-swap-\(UUID().uuidString).sh")
        do {
            try DesktopUpdateLogic.swapHelperScript().write(to: scriptURL, atomically: true, encoding: .utf8)
            try fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: scriptURL.path)
            let p = Process()
            p.executableURL = URL(fileURLWithPath: "/usr/bin/nohup")
            let cleanupDir = stagedApp.deletingLastPathComponent().deletingLastPathComponent().path
            p.arguments = [
                "/bin/sh",
                scriptURL.path,
                String(ProcessInfo.processInfo.processIdentifier),
                Bundle.main.bundleURL.standardizedFileURL.path,
                stagedApp.standardizedFileURL.path,
                relaunch ? "1" : "0",
                cleanupDir,
            ]
            p.standardInput = FileHandle.nullDevice
            p.standardOutput = FileHandle.nullDevice
            p.standardError = FileHandle.nullDevice
            try p.run()
            return true
        } catch {
            try? fm.removeItem(at: scriptURL)
            return false
        }
    }

    private func presentReadyDialog(_ release: DesktopRelease, autoSwap: Bool) {
        let a = NSAlert()
        a.alertStyle = .informational
        let buildText = release.build > 0 ? "（\(release.build)）" : ""
        let cleanedNotes = DesktopUpdateLogic.plainTextNotes(release.notes)
        let notes = cleanedNotes.isEmpty ? "" : "\n\n更新说明：\n\(cleanedNotes)"
        a.messageText = "Ownward v\(release.versionName)\(buildText) 已准备就绪"
        if autoSwap {
            a.informativeText = ConnectionManager.shared.isRemote
                ? "桌面客户端更新包已在后台下载并完成签名与 SHA-256 校验。点击「重启并更新」将自动替换本机桌面端并重新连接远程主机（不影响远端正在运行的任务）。\(notes)"
                : "安装包已在后台下载并完成签名与 SHA-256 校验。点击「重启并更新」将自动替换并重新打开；若暂不重启，退出应用时也会自动完成安装。\(notes)"
            a.addButton(withTitle: "重启并更新")
            if !release.isMandatory(localBuild: localBuild) {
                a.addButton(withTitle: "退出时再装")
            }
            if runAlert(a) == .alertFirstButtonReturn {
                restartAndInstall(presentUI: true)
            }
        } else {
            a.informativeText = "安装包已下载完成，点击打开 DMG 后将 Ownward.app 拖入「应用程序」替换并重开。\(notes)"
            a.addButton(withTitle: "打开安装包")
            a.addButton(withTitle: "稍后")
            if runAlert(a) == .alertFirstButtonReturn {
                restartAndInstall(presentUI: true)
            }
        }
    }

    private func presentUpdateDialog(_ release: DesktopRelease) {
        let a = NSAlert()
        a.alertStyle = .informational
        let buildText = release.build > 0 ? "（\(release.build)）" : ""
        let curBuild = localBuild > 0 ? "（\(localBuild)）" : ""
        let cleanedNotes = DesktopUpdateLogic.plainTextNotes(release.notes)
        let notes = cleanedNotes.isEmpty ? "" : "\n\n更新说明：\n\(cleanedNotes)"

        if installKind == .source {
            a.messageText = "发现公开新版 Ownward v\(release.versionName)\(buildText)"
            a.informativeText = "当前以源码模式运行（v\(Config.version)\(curBuild)），建议使用 git pull / own stage 升级，或前往发行页查看桌面安装包。\(notes)"
            a.addButton(withTitle: "打开发行页")
            a.addButton(withTitle: "下载 DMG")
            a.addButton(withTitle: "好")
            let res = runAlert(a)
            if res == .alertFirstButtonReturn {
                openReleasePage(release)
            } else if res == .alertSecondButtonReturn {
                startDownload(release, preferZip: false, presentUI: true, restartOnReady: false)
            }
            return
        }

        let canSilentZip = canAutoSwap && release.supportsSilentZipUpdate(feedURL: feedURL)
        a.messageText = "发现新版本 Ownward v\(release.versionName)\(buildText)"
        let actionHint = canSilentZip
            ? "点击「下载并更新」将在后台拉取并校验更新包，完成后一键重启替换。"
            : "点击「立即更新」将下载安装包并校验 SHA-256，完成后打开 DMG。"
        a.informativeText = "当前版本：v\(Config.version)\(curBuild) → 新版本：v\(release.versionName)\(buildText)\(notes)\n\n\(actionHint)"
        a.addButton(withTitle: canSilentZip ? "下载并更新" : "立即更新")
        a.addButton(withTitle: "打开发行页")
        if !release.isMandatory(localBuild: localBuild) {
            a.addButton(withTitle: "稍后再说")
        }
        let res = runAlert(a)
        if res == .alertFirstButtonReturn {
            startDownload(release, preferZip: canSilentZip, presentUI: true, restartOnReady: canSilentZip)
        } else if res == .alertSecondButtonReturn {
            openReleasePage(release)
        } else if !release.isMandatory(localBuild: localBuild), release.build > 0 {
            dismissedBuild = release.build
        }
    }

    func openReleasePage(_ release: DesktopRelease) {
        let target = URL(string: release.releaseUrl).flatMap {
            DesktopUpdateLogic.isTrustedReleaseURL($0, feedURL: feedURL) ? $0 : nil
        } ?? DesktopUpdateLogic.defaultReleasesPage
        NSWorkspace.shared.open(target)
    }

    private func startDownload(_ release: DesktopRelease, preferZip: Bool, presentUI: Bool, restartOnReady: Bool) {
        if case .downloading = phase { return }
        let currentFeed = feedURL
        let useZip = preferZip && release.supportsSilentZipUpdate(feedURL: currentFeed)
        let rawUrl = useZip ? release.updateUrl : release.downloadUrl
        guard let url = URL(string: rawUrl),
              DesktopUpdateLogic.isTrustedDownloadURL(url, feedURL: currentFeed) else {
            let msg = "安装包地址未通过安全校验"
            if presentUI {
                phase = .failed(msg)
                showInfoAlert(title: "无法下载更新", detail: msg)
            } else {
                phase = .available(release)
            }
            return
        }
        activeDownloadRelease = release
        activeDownloadIsZip = useZip
        activeDownloadPresentUI = presentUI
        restartAfterDownloadReady = restartOnReady
        phase = .downloading(release, nil)

        downloadSession?.invalidateAndCancel()
        let session = URLSession(configuration: .ephemeral, delegate: self, delegateQueue: nil)
        downloadSession = session
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 300)
        req.setValue("OwnwardDesktop/\(Config.version)", forHTTPHeaderField: "User-Agent")
        session.downloadTask(with: req).resume()
    }

    // MARK: Cache helpers

    private func stagedAppURL(for build: Int) -> URL {
        cacheRootURL
            .appendingPathComponent(String(build), isDirectory: true)
            .appendingPathComponent("ready", isDirectory: true)
            .appendingPathComponent("Ownward.app", isDirectory: true)
    }

    private func existingValidatedStagedApp(for release: DesktopRelease) -> URL? {
        guard release.build > 0, canAutoSwap else { return nil }
        let candidate = stagedAppURL(for: release.build)
        guard FileManager.default.fileExists(atPath: candidate.path) else { return nil }
        let team = DesktopUpdateLogic.teamIdentifier(of: Bundle.main.bundleURL)
        if DesktopUpdateLogic.validateStagedApp(
            at: candidate,
            expectedBuild: release.build,
            localBuild: localBuild,
            currentTeamID: team,
            verifySignature: true
        ) == nil {
            return candidate
        }
        try? FileManager.default.removeItem(at: candidate.deletingLastPathComponent().deletingLastPathComponent())
        return nil
    }

    private func cleanupObsoleteCache() {
        let fm = FileManager.default
        guard let items = try? fm.contentsOfDirectory(at: cacheRootURL, includingPropertiesForKeys: nil) else { return }
        for item in items {
            if let b = Int(item.lastPathComponent), localBuild > 0, b <= localBuild {
                try? fm.removeItem(at: item)
            }
        }
    }

    // MARK: URLSessionDownloadDelegate

    nonisolated func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didWriteData bytesWritten: Int64, totalBytesWritten: Int64, totalBytesExpectedToWrite: Int64) {
        let progress: Double? = totalBytesExpectedToWrite > 0
            ? min(1.0, max(0.0, Double(totalBytesWritten) / Double(totalBytesExpectedToWrite)))
            : nil
        DispatchQueue.main.async {
            MainActor.assumeIsolated {
                guard let release = self.activeDownloadRelease else { return }
                self.phase = .downloading(release, progress)
            }
        }
    }

    nonisolated func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didFinishDownloadingTo location: URL) {
        let statusCode = (downloadTask.response as? HTTPURLResponse)?.statusCode ?? 0
        let fm = FileManager.default
        let tempCopy = fm.temporaryDirectory.appendingPathComponent("ownward-update-\(UUID().uuidString).bin")
        do {
            guard (200..<300).contains(statusCode) else {
                throw NSError(domain: "OwnwardUpdater", code: statusCode, userInfo: [NSLocalizedDescriptionKey: "下载失败（HTTP \(statusCode)）"])
            }
            try fm.moveItem(at: location, to: tempCopy)
            let actualSha = try DesktopUpdateLogic.sha256Hex(of: tempCopy)
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    self.finishDownloadedFile(tempCopy, actualSha: actualSha)
                }
            }
        } catch {
            try? fm.removeItem(at: tempCopy)
            let msg = error.localizedDescription
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    self.failDownload(msg)
                }
            }
        }
    }

    nonisolated func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        guard let error else { return }
        let msg = error.localizedDescription
        DispatchQueue.main.async {
            MainActor.assumeIsolated {
                self.failDownload("下载未完成：\(msg)")
            }
        }
    }

    private func finishDownloadedFile(_ tempFile: URL, actualSha: String) {
        defer {
            downloadSession?.finishTasksAndInvalidate()
            downloadSession = nil
        }
        guard let release = activeDownloadRelease else {
            try? FileManager.default.removeItem(at: tempFile)
            return
        }
        let isZip = activeDownloadIsZip
        let presentUI = activeDownloadPresentUI
        let autoRestart = restartAfterDownloadReady
        activeDownloadRelease = nil
        restartAfterDownloadReady = false

        if isZip {
            finishZipDownload(tempFile, release: release, actualSha: actualSha, presentUI: presentUI, autoRestart: autoRestart)
        } else {
            finishDmgDownload(tempFile, release: release, actualSha: actualSha, presentUI: presentUI)
        }
    }

    private func finishZipDownload(_ tempFile: URL, release: DesktopRelease, actualSha: String, presentUI: Bool, autoRestart: Bool) {
        let fm = FileManager.default
        guard !release.updateSha256.isEmpty && release.updateSha256 == actualSha.lowercased() else {
            try? fm.removeItem(at: tempFile)
            failDownload("更新包 SHA-256 校验未通过，已拒绝安装。", presentUI: presentUI, fallbackRelease: release)
            return
        }
        let buildDir = cacheRootURL.appendingPathComponent(String(release.build), isDirectory: true)
        let unpackDir = buildDir.appendingPathComponent("unpack-\(UUID().uuidString)", isDirectory: true)
        let readyDir = buildDir.appendingPathComponent("ready", isDirectory: true)
        let finalApp = readyDir.appendingPathComponent("Ownward.app", isDirectory: true)
        let currentTeam = DesktopUpdateLogic.teamIdentifier(of: Bundle.main.bundleURL)
        let localBuildCopy = localBuild

        DispatchQueue.global(qos: .utility).async {
            let fm = FileManager.default
            var errorMsg: String?
            do {
                try fm.createDirectory(at: unpackDir, withIntermediateDirectories: true)
                let p = Process()
                p.executableURL = URL(fileURLWithPath: "/usr/bin/ditto")
                p.arguments = ["-x", "-k", tempFile.path, unpackDir.path]
                p.standardOutput = FileHandle.nullDevice
                p.standardError = FileHandle.nullDevice
                try p.run()
                p.waitUntilExit()
                try? fm.removeItem(at: tempFile)
                guard p.terminationStatus == 0 else {
                    throw NSError(domain: "OwnwardUpdater", code: Int(p.terminationStatus), userInfo: [NSLocalizedDescriptionKey: "解压更新包失败"])
                }
                let unpackedApp = unpackDir.appendingPathComponent("Ownward.app", isDirectory: true)
                guard fm.fileExists(atPath: unpackedApp.path) else {
                    throw NSError(domain: "OwnwardUpdater", code: 2, userInfo: [NSLocalizedDescriptionKey: "更新包中未找到 Ownward.app"])
                }
                if let validationErr = DesktopUpdateLogic.validateStagedApp(
                    at: unpackedApp,
                    expectedBuild: release.build,
                    localBuild: localBuildCopy,
                    currentTeamID: currentTeam,
                    verifySignature: true
                ) {
                    throw NSError(domain: "OwnwardUpdater", code: 3, userInfo: [NSLocalizedDescriptionKey: validationErr])
                }
                try? fm.removeItem(at: readyDir)
                try fm.createDirectory(at: readyDir, withIntermediateDirectories: true)
                try fm.moveItem(at: unpackedApp, to: finalApp)
                try? fm.removeItem(at: unpackDir)
            } catch {
                try? fm.removeItem(at: tempFile)
                try? fm.removeItem(at: unpackDir)
                errorMsg = error.localizedDescription
            }

            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    if let errorMsg {
                        self.failDownload(errorMsg, presentUI: presentUI, fallbackRelease: release)
                    } else {
                        self.cleanupObsoleteCache()
                        self.phase = .ready(release, finalApp, true)
                        if autoRestart {
                            self.triggerAtomicSwap(release: release, stagedApp: finalApp, relaunch: true)
                        } else if presentUI {
                            self.presentReadyDialog(release, autoSwap: true)
                        }
                    }
                }
            }
        }
    }

    private func finishDmgDownload(_ tempFile: URL, release: DesktopRelease, actualSha: String, presentUI: Bool) {
        if !release.sha256.isEmpty && release.sha256 != actualSha.lowercased() {
            try? FileManager.default.removeItem(at: tempFile)
            failDownload("安装包 SHA-256 校验未通过，已拒绝打开。", presentUI: presentUI, fallbackRelease: release)
            return
        }

        let downloads = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask).first
            ?? URL(fileURLWithPath: NSHomeDirectory())
        let safeVersion = release.versionName.replacingOccurrences(of: "/", with: "-")
        let baseName = "Ownward-\(safeVersion)-macOS-\(release.arch)"
        var dest = downloads.appendingPathComponent("\(baseName).dmg")
        var idx = 1
        while FileManager.default.fileExists(atPath: dest.path) {
            idx += 1
            dest = downloads.appendingPathComponent("\(baseName) \(idx).dmg")
        }
        do {
            try FileManager.default.moveItem(at: tempFile, to: dest)
        } catch {
            try? FileManager.default.removeItem(at: tempFile)
            failDownload("保存安装包失败：\(error.localizedDescription)", presentUI: presentUI, fallbackRelease: release)
            return
        }

        phase = .ready(release, dest, false)
        NSWorkspace.shared.open(dest)
        if presentUI {
            let a = NSAlert()
            a.alertStyle = .informational
            a.messageText = "安装包已就绪并打开"
            a.informativeText = ConnectionManager.shared.isRemote
                ? "已通过 SHA-256 校验并保存到「下载/\(dest.lastPathComponent)」。\n\n请在打开的 DMG 窗口中将 Ownward.app 拖入「应用程序」替换旧版并重新打开，原有远程主机连接配置会自动保留。"
                : "已通过 SHA-256 校验并保存到「下载/\(dest.lastPathComponent)」。\n\n请在打开的 DMG 窗口中将 Ownward.app 拖入「应用程序」替换旧版并重新打开，后台服务会自动完成平滑升级并保留原有数据。"
            a.addButton(withTitle: "在访达中显示")
            a.addButton(withTitle: "好")
            if runAlert(a) == .alertFirstButtonReturn {
                NSWorkspace.shared.activateFileViewerSelecting([dest])
            }
        }
    }

    private func failDownload(_ msg: String, presentUI: Bool? = nil, fallbackRelease: DesktopRelease? = nil) {
        let shouldShow = presentUI ?? activeDownloadPresentUI
        let rel = fallbackRelease ?? activeDownloadRelease
        activeDownloadRelease = nil
        restartAfterDownloadReady = false
        downloadSession?.invalidateAndCancel()
        downloadSession = nil
        if shouldShow {
            phase = .failed(msg)
            showInfoAlert(title: "下载更新失败", detail: msg)
        } else if let rel {
            // Silent background pre-download failed: fall back gracefully to available.
            phase = .available(rel)
        } else {
            phase = .idle
        }
    }

    private func showInfoAlert(title: String, detail: String) {
        let a = NSAlert()
        a.alertStyle = .informational
        a.messageText = title
        a.informativeText = detail
        a.addButton(withTitle: "好")
        _ = runAlert(a)
    }

    private func runAlert(_ alert: NSAlert) -> NSApplication.ModalResponse {
        NSApp.activate()
        return alert.runModal()
    }

    // MARK: Web bridge state snapshot

    func statePayloadJSON() -> String {
        let cm = ConnectionManager.shared
        var dict: [String: Any] = [
            "isDesktop": true,
            "mode": cm.mode.rawValue,
            "isRemote": cm.isRemote,
            "serverOrigin": cm.baseURL.absoluteString,
            "serverLabel": cm.serverLabel,
            "activeProfileId": cm.isRemote ? (cm.activeProfile?.id ?? "") : "",
            "canConnectRemote": cm.canConnectRemote,
            "profiles": cm.bridgeProfilesPayload(),
            "clientId": cm.clientId,
            "localNotificationsEnabled": cm.localNotificationsEnabled,
            "version": Config.version,
            "build": localBuild,
            "installKind": installKind.rawValue,
            "phase": phase.name,
            "canAutoSwap": canAutoSwap,
            "autoDownload": autoDownloadUpdates,
            "installOnQuit": installOnQuit,
            "dismissedBuild": dismissedBuild,
        ]
        if let lastCheckedAt {
            dict["checkedAt"] = ISO8601DateFormatter().string(from: lastCheckedAt)
        }
        if let release = availableRelease {
            dict["available"] = release.toDict()
            dict["mandatory"] = release.isMandatory(localBuild: localBuild)
        }
        switch phase {
        case .downloading(_, let progress):
            if let progress { dict["progress"] = progress }
        case .ready(_, let fileURL, let autoSwap):
            dict["autoSwapReady"] = autoSwap
            dict["downloadedPath"] = fileURL.lastPathComponent
        case .failed(let msg):
            dict["error"] = msg
        default:
            break
        }
        guard let data = try? JSONSerialization.data(withJSONObject: dict),
              let json = String(data: data, encoding: .utf8) else { return "{}" }
        return json
    }
}
