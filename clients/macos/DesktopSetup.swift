// Coordinates first-run installation across windows. Only the native shell can
// start the bundled installer, and only after a local service connection fails.
import Foundation

@MainActor
final class DesktopSetup {
    static let shared = DesktopSetup()
    static let updated = Notification.Name("OwnwardDesktopSetupUpdated")

    enum Phase {
        case idle, running(String), finished, failed(String)
    }
    private(set) var phase = Phase.idle {
        didSet { NotificationCenter.default.post(name: Self.updated, object: self) }
    }

    var holdsWorkbench: Bool {
        switch phase {
        case .running, .failed: return true
        case .idle, .finished: return false
        }
    }
    private(set) var attemptedUpgrade = false
    var needsUpgrade: Bool {
        guard Self.isLocal, Bundle.main.url(forResource: "runtime.tar", withExtension: "gz") != nil else { return false }
        let home = ProcessInfo.processInfo.environment["HOME"] ?? NSHomeDirectory()
        let desktop = URL(fileURLWithPath: home).appendingPathComponent(".ownward/desktop")
        guard let old = try? FileManager.default.destinationOfSymbolicLink(atPath: desktop.appendingPathComponent("current").path),
              URL(fileURLWithPath: old).deletingLastPathComponent().standardizedFileURL.path == desktop.appendingPathComponent("releases").standardizedFileURL.path,
              let oldBuild = Int(URL(fileURLWithPath: old).lastPathComponent), let newBuild = Int(Config.build) else { return false }
        return newBuild > oldBuild
    }

    static var isLocal: Bool {
        guard ConnectionManager.shared.isLocal else { return false }
        return ConnectionLogic.isLocalDaemonURL(Config.base, servicePort: Config.servicePort)
    }

    func connected() {
        // A later outage in the same app session must be able to start services again.
        guard !holdsWorkbench else { return }
        phase = .idle
    }

    func retry() {
        guard case .failed = phase else { return }
        attemptedUpgrade = false
        phase = .idle
        start()
    }

    func resetForModeSwitch() {
        if case .running = phase { return }
        attemptedUpgrade = false
        phase = .idle
    }

    func start() {
        guard case .idle = phase, Self.isLocal,
              let script = Bundle.main.url(forResource: "bootstrap", withExtension: "sh") else { return }
        if needsUpgrade { attemptedUpgrade = true }
        phase = .running("正在检查本机服务…")
        DispatchQueue.global(qos: .userInitiated).async {
            LocalServiceController.shared.waitUntilIdle()
            let result = Self.runInstaller(script) { message in
                DispatchQueue.main.async { self.phase = .running(message) }
            }
            DispatchQueue.main.async {
                if let result { self.phase = .failed(result) }
                else { self.phase = .finished }
            }
        }
    }

    nonisolated private static func runInstaller(_ script: URL, progress: (String) -> Void) -> String? {
        let process = Process(), pipe = Pipe()
        process.executableURL = URL(fileURLWithPath: "/bin/bash")
        process.arguments = [script.path]
        // Finder and shells can inherit a checkout's config/data overrides. A
        // desktop installation owns its paths; existing jobs retain their plists.
        let env = ProcessInfo.processInfo.environment
        var childEnv = env.filter { !$0.key.hasPrefix("OWNWARD_") }
        if let runner = env["OWNWARD_RUNNER_LABEL"], runner != "ai.ownward.v4.runner",
           let daemon = env["OWNWARD_DAEMON_LABEL"], daemon != "ai.ownward.v4.daemon" {
            for key in ["OWNWARD_RUNNER_LABEL", "OWNWARD_DAEMON_LABEL", "OWNWARD_CONFIG_OVERLAY", "OWNWARD_DASHBOARD_PORT"] {
                childEnv[key] = env[key]
            }
        }
        process.environment = childEnv
        process.standardInput = FileHandle.nullDevice
        process.standardOutput = pipe
        process.standardError = pipe
        do { try process.run() } catch { return error.localizedDescription }
        var buffer = Data(), latest = ""
        func consume(_ line: Data) {
            let value = String(decoding: line, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
            if value.hasPrefix("OWNWARD_STEP ") { progress(String(value.dropFirst("OWNWARD_STEP ".count))) }
            else if !value.isEmpty { latest = String(value.suffix(600)) }
        }
        while true {
            let chunk = pipe.fileHandleForReading.availableData
            if chunk.isEmpty { break }
            buffer.append(chunk)
            while let end = buffer.firstIndex(of: 10) {
                consume(Data(buffer[..<end]))
                buffer.removeSubrange(...end)
            }
        }
        consume(buffer)
        process.waitUntilExit()
        guard process.terminationStatus != 0 else { return nil }
        return latest.isEmpty ? "安装器退出（\(process.terminationStatus)）" : latest
    }
}
