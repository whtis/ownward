// Native macOS update checker & DMG downloader (zero third-party dependencies).
// Fetches site/macos.json from GitHub Pages (or override feed), compares build
// numbers, verifies SHA-256 on download, and opens the DMG so DesktopSetup +
// bootstrap.sh handle the seamless backend upgrade on next launch.
import Cocoa
import CryptoKit

struct DesktopRelease: Equatable {
    let versionName: String
    let build: Int
    let notes: String
    let downloadUrl: String
    let releaseUrl: String
    let sha256: String
    let arch: String
    let minMacOS: String
    let forceUpdate: Bool

    static func parse(from data: Data) -> DesktopRelease? {
        guard let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { return nil }
        if let ok = obj["ok"] as? Bool, !ok { return nil }
        guard let versionName = (obj["versionName"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
              !versionName.isEmpty,
              let downloadUrl = (obj["downloadUrl"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
              !downloadUrl.isEmpty else { return nil }
        let build: Int
        if let n = obj["build"] as? Int {
            build = n
        } else if let n = obj["versionCode"] as? Int {
            build = n
        } else if let s = obj["build"] as? String, let n = Int(s) {
            build = n
        } else {
            build = 0
        }
        let notes = (obj["notes"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let releaseUrl = (obj["releaseUrl"] as? String ?? "https://github.com/whtis/ownward/releases")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let sha256 = (obj["sha256"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let arch = (obj["arch"] as? String ?? "arm64").trimmingCharacters(in: .whitespacesAndNewlines)
        let minMacOS = (obj["minMacOS"] as? String ?? "14.0").trimmingCharacters(in: .whitespacesAndNewlines)
        let forceUpdate = (obj["forceUpdate"] as? Bool) ?? (obj["force_update"] as? Bool) ?? false
        return DesktopRelease(
            versionName: versionName,
            build: build,
            notes: notes,
            downloadUrl: downloadUrl,
            releaseUrl: releaseUrl,
            sha256: sha256,
            arch: arch,
            minMacOS: minMacOS,
            forceUpdate: forceUpdate
        )
    }

    func toDict() -> [String: Any] {
        [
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
}

@MainActor
final class DesktopUpdater: NSObject, URLSessionDownloadDelegate {
    static let shared = DesktopUpdater()
    static let stateChanged = Notification.Name("OwnwardDesktopUpdaterStateChanged")

    private static let lastCheckKey = "desktopUpdateLastCheckAt"
    private static let deferredBuildKey = "desktopUpdateDeferredBuild"
    private static let checkInterval: TimeInterval = 24 * 60 * 60

    enum Phase: Equatable {
        case idle
        case checking
        case upToDate
        case available(DesktopRelease)
        case downloading(DesktopRelease, Double?)
        case ready(DesktopRelease, URL)
        case failed(String)

        var name: String {
            switch self {
            case .idle: return "idle"
            case .checking: return "checking"
            case .upToDate: return "upToDate"
            case .available: return "available"
            case .downloading: return "downloading"
            case .ready: return "ready"
            case .failed: return "failed"
            }
        }
    }

    private(set) var phase: Phase = .idle {
        didSet { NotificationCenter.default.post(name: Self.stateChanged, object: self) }
    }
    private(set) var availableRelease: DesktopRelease?
    private(set) var lastCheckedAt: Date?
    private var downloadSession: URLSession?
    private var activeDownloadRelease: DesktopRelease?
    private var activeDownloadPresentUI = false
    private var bgTimer: Timer?

    var feedURL: URL {
        let env = ProcessInfo.processInfo.environment["OWNWARD_UPDATE_FEED_URL"]?.trimmingCharacters(in: .whitespacesAndNewlines)
        if let env, !env.isEmpty, let u = URL(string: env) { return u }
        if let raw = UserDefaults.standard.string(forKey: "updateFeedURL")?.trimmingCharacters(in: .whitespacesAndNewlines),
           !raw.isEmpty, let u = URL(string: raw) { return u }
        return DesktopUpdateLogic.defaultFeedURL
    }

    var localBuild: Int { Int(Config.build) ?? 0 }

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

    func scheduleBackgroundCheckIfNeeded() {
        guard !Snapshot.requested, installKind == .bundled else { return }
        let last = UserDefaults.standard.double(forKey: Self.lastCheckKey)
        if last > 0 && Date().timeIntervalSince1970 - last < Self.checkInterval { return }
        bgTimer?.invalidate()
        bgTimer = Timer.scheduledTimer(withTimeInterval: 8, repeats: false) { [weak self] _ in
            MainActor.assumeIsolated {
                self?.checkForUpdates(userInitiated: false, presentUI: true)
            }
        }
    }

    func checkForUpdates(userInitiated: Bool, presentUI: Bool) {
        switch phase {
        case .checking, .downloading:
            return
        default:
            break
        }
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
        UserDefaults.standard.set(now.timeIntervalSince1970, forKey: Self.lastCheckKey)

        if let err {
            let msg = "无法连接更新源：\(err.localizedDescription)"
            phase = .failed(msg)
            if userInitiated && presentUI { showInfoAlert(title: "检查更新失败", detail: msg) }
            return
        }
        let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(code), let data, let release = DesktopRelease.parse(from: data) else {
            let msg = code > 0 ? "更新源返回异常（HTTP \(code)）" : "更新源数据格式无效"
            phase = .failed(msg)
            if userInitiated && presentUI { showInfoAlert(title: "检查更新失败", detail: msg) }
            return
        }
        guard let dlURL = URL(string: release.downloadUrl),
              DesktopUpdateLogic.isTrustedDownloadURL(dlURL, feedURL: feedURL) else {
            let msg = "更新源中的下载地址未通过安全校验"
            phase = .failed(msg)
            if userInitiated && presentUI { showInfoAlert(title: "检查更新失败", detail: msg) }
            return
        }

        if DesktopUpdateLogic.hasUpdate(localBuild: localBuild, localVersion: Config.version, remote: release) {
            availableRelease = release
            phase = .available(release)
            let deferredBuild = UserDefaults.standard.integer(forKey: Self.deferredBuildKey)
            let shouldPrompt = presentUI && (userInitiated || release.forceUpdate || (release.build > 0 && deferredBuild != release.build))
            if shouldPrompt {
                presentUpdateDialog(release)
            }
        } else {
            availableRelease = nil
            UserDefaults.standard.removeObject(forKey: Self.deferredBuildKey)
            phase = .upToDate
            if userInitiated && presentUI {
                let buildNote = localBuild > 0 ? "（构建 \(localBuild)）" : ""
                showInfoAlert(title: "已是最新版本", detail: "当前 Ownward v\(Config.version)\(buildNote) 已是最新公开版本。")
            }
        }
    }

    func presentAvailableOrCheck() {
        if let release = availableRelease {
            presentUpdateDialog(release)
        } else {
            checkForUpdates(userInitiated: true, presentUI: true)
        }
    }

    func installAvailableUpdate(presentUI: Bool) {
        guard let release = availableRelease else {
            checkForUpdates(userInitiated: true, presentUI: presentUI)
            return
        }
        downloadAndOpen(release, presentUI: presentUI)
    }

    private func presentUpdateDialog(_ release: DesktopRelease) {
        let a = NSAlert()
        a.alertStyle = .informational
        let buildText = release.build > 0 ? "（\(release.build)）" : ""
        let curBuild = localBuild > 0 ? "（\(localBuild)）" : ""
        let notes = release.notes.isEmpty ? "" : "\n\n更新说明：\n\(release.notes)"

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
                downloadAndOpen(release, presentUI: true)
            }
            return
        }

        a.messageText = "发现新版本 Ownward v\(release.versionName)\(buildText)"
        a.informativeText = "当前版本：v\(Config.version)\(curBuild) → 新版本：v\(release.versionName)\(buildText)\(notes)\n\n点击「立即更新」将下载安装包并校验 SHA-256，完成后自动打开 DMG。"
        a.addButton(withTitle: "立即更新")
        a.addButton(withTitle: "打开发行页")
        if !release.forceUpdate {
            a.addButton(withTitle: "以后再说")
        }
        let res = runAlert(a)
        if res == .alertFirstButtonReturn {
            downloadAndOpen(release, presentUI: true)
        } else if res == .alertSecondButtonReturn {
            openReleasePage(release)
        } else if !release.forceUpdate, release.build > 0 {
            UserDefaults.standard.set(release.build, forKey: Self.deferredBuildKey)
        }
    }

    func openReleasePage(_ release: DesktopRelease) {
        let target = URL(string: release.releaseUrl).flatMap {
            DesktopUpdateLogic.isTrustedReleaseURL($0, feedURL: feedURL) ? $0 : nil
        } ?? DesktopUpdateLogic.defaultReleasesPage
        NSWorkspace.shared.open(target)
    }

    func downloadAndOpen(_ release: DesktopRelease, presentUI: Bool) {
        if case .downloading = phase { return }
        let currentFeed = feedURL
        guard let url = URL(string: release.downloadUrl),
              DesktopUpdateLogic.isTrustedDownloadURL(url, feedURL: currentFeed) else {
            let msg = "安装包地址未通过安全校验"
            phase = .failed(msg)
            if presentUI { showInfoAlert(title: "无法下载更新", detail: msg) }
            return
        }
        activeDownloadRelease = release
        activeDownloadPresentUI = presentUI
        phase = .downloading(release, nil)

        downloadSession?.invalidateAndCancel()
        let session = URLSession(configuration: .ephemeral, delegate: self, delegateQueue: nil)
        downloadSession = session
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 300)
        req.setValue("OwnwardDesktop/\(Config.version)", forHTTPHeaderField: "User-Agent")
        session.downloadTask(with: req).resume()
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
        let tempCopy = fm.temporaryDirectory.appendingPathComponent("ownward-update-\(UUID().uuidString).dmg")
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
        let presentUI = activeDownloadPresentUI
        activeDownloadRelease = nil

        if !release.sha256.isEmpty && release.sha256 != actualSha.lowercased() {
            try? FileManager.default.removeItem(at: tempFile)
            let msg = "安装包 SHA-256 校验未通过，已拒绝打开（预期 \(release.sha256.prefix(12))…，实际 \(actualSha.prefix(12))…）。"
            phase = .failed(msg)
            if presentUI { showInfoAlert(title: "校验失败", detail: msg) }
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
            let msg = "保存安装包失败：\(error.localizedDescription)"
            phase = .failed(msg)
            if presentUI { showInfoAlert(title: "保存失败", detail: msg) }
            return
        }

        phase = .ready(release, dest)
        NSWorkspace.shared.open(dest)
        if presentUI {
            let a = NSAlert()
            a.alertStyle = .informational
            a.messageText = "安装包已就绪并打开"
            a.informativeText = "已通过 SHA-256 校验并保存到「下载/\(dest.lastPathComponent)」。\n\n请在打开的 DMG 窗口中将 Ownward.app 拖入「应用程序」替换旧版并重新打开，后台服务会自动完成平滑升级并保留原有数据。"
            a.addButton(withTitle: "在访达中显示")
            a.addButton(withTitle: "好")
            if runAlert(a) == .alertFirstButtonReturn {
                NSWorkspace.shared.activateFileViewerSelecting([dest])
            }
        }
    }

    private func failDownload(_ msg: String) {
        let presentUI = activeDownloadPresentUI
        activeDownloadRelease = nil
        downloadSession?.invalidateAndCancel()
        downloadSession = nil
        phase = .failed(msg)
        if presentUI { showInfoAlert(title: "下载更新失败", detail: msg) }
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
        var dict: [String: Any] = [
            "isDesktop": true,
            "version": Config.version,
            "build": localBuild,
            "installKind": installKind.rawValue,
            "phase": phase.name,
        ]
        if let lastCheckedAt {
            dict["checkedAt"] = ISO8601DateFormatter().string(from: lastCheckedAt)
        }
        if let release = availableRelease {
            dict["available"] = release.toDict()
        }
        switch phase {
        case .downloading(_, let progress):
            if let progress { dict["progress"] = progress }
        case .ready(_, let fileURL):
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
