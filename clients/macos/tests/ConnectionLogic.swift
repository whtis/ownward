import Foundation

private func fail(_ msg: String) -> Never {
    fputs("FAIL: \(msg)\n", stderr)
    exit(1)
}

private func assertEq<T: Equatable>(_ actual: T, _ expected: T, _ msg: String) {
    if actual != expected {
        fail("\(msg): expected \(expected), got \(actual)")
    }
}

private func assertTrue(_ cond: Bool, _ msg: String) {
    if !cond { fail(msg) }
}

private final class MockTokenStore: TokenStore {
    var tokens: [String: String] = [:]
    func loadToken(for account: String) -> String? { tokens[account] }
    func saveToken(_ token: String, for account: String) throws { tokens[account] = token }
    func deleteToken(for account: String) { tokens.removeValue(forKey: account) }
}

private final class MockLocalServiceController: LocalServiceControlling, @unchecked Sendable {
    var stopCount = 0
    var cancelCount = 0
    var waitCount = 0
    func stopLocalServicesIfInstalled() { stopCount += 1 }
    func cancelPendingStop() { cancelCount += 1 }
    func waitUntilIdle() { waitCount += 1 }
}

@main
struct ConnectionLogicTests {
    @MainActor static func main() {
        // 1. URL 归一化与严格 ATS 校验
        switch ConnectionLogic.normalizeServerURL("ownward.tailnet.ts.net") {
        case .success(let u):
            assertEq(u.absoluteString, "https://ownward.tailnet.ts.net", "bare remote host defaults to https")
        case .failure(let e):
            fail("bare remote host failed: \(e)")
        }

        switch ConnectionLogic.normalizeServerURL("https://ownward.example.com/") {
        case .success(let u):
            assertEq(u.absoluteString, "https://ownward.example.com", "trailing slash stripped")
        case .failure(let e):
            fail("https URL failed: \(e)")
        }

        switch ConnectionLogic.normalizeServerURL("192.168.1.20:4517") {
        case .success(let u):
            assertEq(u.absoluteString, "http://192.168.1.20:4517", "RFC 1918 LAN allows http")
        case .failure(let e):
            fail("LAN IP failed: \(e)")
        }

        switch ConnectionLogic.normalizeServerURL("http://mac-studio.local:4517") {
        case .success(let u):
            assertEq(u.absoluteString, "http://mac-studio.local:4517", "Bonjour .local allows http")
        case .failure(let e):
            fail(".local failed: \(e)")
        }

        switch ConnectionLogic.normalizeServerURL("http://100.101.20.3:4517") {
        case .failure(.atsRequiresHTTPS(let isTailscale)):
            assertTrue(isTailscale, "100.64.0.0/10 should be identified as Tailscale CGNAT")
        case let other:
            fail("Tailscale plain HTTP should be rejected by ATS: got \(other)")
        }

        switch ConnectionLogic.normalizeServerURL("http://example.com:4517") {
        case .failure(.atsRequiresHTTPS(let isTailscale)):
            assertTrue(!isTailscale, "public HTTP should fail ATS with isTailscale=false")
        case let other:
            fail("public plain HTTP should be rejected by ATS: got \(other)")
        }

        switch ConnectionLogic.normalizeServerURL("https://ownward.example.com/?token=leak") {
        case .failure(.invalidURL):
            break
        case let other:
            fail("URL with query token must be rejected: got \(other)")
        }

        switch ConnectionLogic.normalizeServerURL("https://user:pass@ownward.example.com") {
        case .failure(.invalidURL):
            break
        case let other:
            fail("URL with credentials must be rejected: got \(other)")
        }

        switch ConnectionLogic.normalizeServerURL("https://ownward.example.com/subpath") {
        case .failure(.invalidURL):
            break
        case let other:
            fail("URL with non-root path must be rejected: got \(other)")
        }

        // 2. 远程连接门禁：必须先完成本机 Ownward 安装（且非安装进行中）才解锁远程
        assertEq(
            ConnectionLogic.canAllowRemoteConnection(hasCLIURL: false, hasLocalInstallation: false, isLocalSetupInProgress: false),
            false,
            "fresh Mac without local installation must block remote connection"
        )
        assertEq(
            ConnectionLogic.canAllowRemoteConnection(hasCLIURL: false, hasLocalInstallation: true, isLocalSetupInProgress: true),
            false,
            "while local setup is running, remote connection stays locked"
        )
        assertEq(
            ConnectionLogic.canAllowRemoteConnection(hasCLIURL: false, hasLocalInstallation: true, isLocalSetupInProgress: false),
            true,
            "installed Mac with setup idle unlocks remote connection"
        )
        assertEq(
            ConnectionLogic.canAllowRemoteConnection(hasCLIURL: true, hasLocalInstallation: false, isLocalSetupInProgress: true),
            true,
            "explicit CLI --url bypasses gate for testing"
        )

        // 2b. 磁盘本机安装探测（要求 daemon + runner plist 均已落盘）
        let fm = FileManager.default
        let fakeHome = fm.temporaryDirectory.appendingPathComponent("ow-install-check-\(UUID().uuidString)")
        let agentsDir = fakeHome.appendingPathComponent("Library/LaunchAgents")
        defer { try? fm.removeItem(at: fakeHome) }
        try? fm.createDirectory(at: agentsDir, withIntermediateDirectories: true)

        assertEq(
            ConnectionManager.hasLocalInstallationOnDisk(home: fakeHome.path, daemonLabel: "t.daemon", runnerLabel: "t.runner"),
            false,
            "empty LaunchAgents is not installed"
        )
        fm.createFile(atPath: agentsDir.appendingPathComponent("t.runner.plist").path, contents: Data())
        assertEq(
            ConnectionManager.hasLocalInstallationOnDisk(home: fakeHome.path, daemonLabel: "t.daemon", runnerLabel: "t.runner"),
            false,
            "runner plist alone is incomplete installation"
        )
        fm.createFile(atPath: agentsDir.appendingPathComponent("t.daemon.plist").path, contents: Data())
        assertEq(
            ConnectionManager.hasLocalInstallationOnDisk(home: fakeHome.path, daemonLabel: "t.daemon", runnerLabel: "t.runner"),
            true,
            "both daemon and runner plists satisfy local installation check"
        )

        let launchdCfg = LocalServiceController.currentLaunchdConfig(
            env: ["HOME": fakeHome.path, "OWNWARD_DAEMON_LABEL": "t.daemon", "OWNWARD_RUNNER_LABEL": "t.runner"],
            uid: 501
        )
        assertEq(launchdCfg.domain, "gui/501", "launchd domain uses uid")
        assertEq(launchdCfg.daemonPlist, agentsDir.appendingPathComponent("t.daemon.plist").path, "daemon plist path matches")
        assertEq(launchdCfg.runnerPlist, agentsDir.appendingPathComponent("t.runner.plist").path, "runner plist path matches")

        // 3. 多台 Mac 通知定向路由过滤
        assertEq(
            ConnectionLogic.shouldDisplayDesktopNotification(payloadTargetIds: nil, localClientId: "mac-2", localNotificationsEnabled: true),
            true,
            "broadcast delivers when enabled"
        )
        assertEq(
            ConnectionLogic.shouldDisplayDesktopNotification(payloadTargetIds: nil, localClientId: "mac-2", localNotificationsEnabled: false),
            false,
            "local mute suppresses broadcast"
        )
        assertEq(
            ConnectionLogic.shouldDisplayDesktopNotification(payloadTargetIds: ["mac-2"], localClientId: "mac-2", localNotificationsEnabled: true),
            true,
            "targeted matches this Mac"
        )
        assertEq(
            ConnectionLogic.shouldDisplayDesktopNotification(payloadTargetIds: ["mac-1"], localClientId: "mac-2", localNotificationsEnabled: true),
            false,
            "targeted skips non-matching Mac"
        )

        // 4. 旧 UserDefaults 明文 url/token 自动迁移进 Keychain；未装本机时先收敛到 local 同时保留档案与令牌
        let suiteUninstalled = "ai.ownward.test.conn.uninstalled.\(UUID().uuidString)"
        guard let defaultsUninstalled = UserDefaults(suiteName: suiteUninstalled) else { fail("failed to create test UserDefaults") }
        defer { defaultsUninstalled.removePersistentDomain(forName: suiteUninstalled) }

        defaultsUninstalled.set("https://mac-studio.tailnet.ts.net/", forKey: "url")
        defaultsUninstalled.set("secret-tok-abc", forKey: "token")
        let storeUninstalled = MockTokenStore()
        let svcUninstalled = MockLocalServiceController()
        let mgrUninstalled = ConnectionManager(
            defaults: defaultsUninstalled,
            tokenStore: storeUninstalled,
            servicePort: 4517,
            cliURLString: nil,
            cliToken: nil,
            isSnapshot: false,
            publishGlobal: false,
            localInstallationCheck: { false },
            localSetupInProgressCheck: { false },
            localServiceController: svcUninstalled
        )
        assertEq(mgrUninstalled.mode, .local, "without local install, migrated remote profile converges to local first")
        assertEq(mgrUninstalled.canConnectRemote, false, "without local install, remote connection is locked")
        assertEq(mgrUninstalled.profiles.count, 1, "legacy remote profile still migrated and preserved")
        assertTrue(defaultsUninstalled.string(forKey: "token") == nil, "plaintext token removed even when not installed locally")
        assertEq(storeUninstalled.tokens.count, 1, "legacy token saved in TokenStore")

        var blockedError: ConnectionError?
        mgrUninstalled.connectRemote(rawURL: "https://mac-studio.tailnet.ts.net", tokenInput: "secret-tok-abc", label: nil) { res in
            if case .failure(let err) = res { blockedError = err }
        }
        assertEq(blockedError, .localInstallationRequired, "connectRemote rejects before local install")
        assertEq(svcUninstalled.stopCount, 0, "blocked remote connect never stops local services")

        // 5. 已安装本机时：旧配置正常迁移到 remote；安装中不可连远程；认证失败不停本机；认证成功停本机；切回本机取消待停
        let suiteInstalled = "ai.ownward.test.conn.installed.\(UUID().uuidString)"
        guard let defaults = UserDefaults(suiteName: suiteInstalled) else { fail("failed to create test UserDefaults") }
        defer { defaults.removePersistentDomain(forName: suiteInstalled) }

        defaults.set("https://mac-studio.tailnet.ts.net/", forKey: "url")
        defaults.set("secret-tok-abc", forKey: "token")
        let store = MockTokenStore()
        let svc = MockLocalServiceController()
        var setupBusy = false
        let mgr = ConnectionManager(
            defaults: defaults,
            tokenStore: store,
            servicePort: 4517,
            cliURLString: nil,
            cliToken: nil,
            isSnapshot: false,
            publishGlobal: false,
            localInstallationCheck: { true },
            localSetupInProgressCheck: { setupBusy },
            localServiceController: svc
        )

        assertEq(mgr.mode, .remote, "legacy remote URL migrates to .remote when local install exists")
        assertEq(mgr.baseURL.absoluteString, "https://mac-studio.tailnet.ts.net", "trailing slash trimmed on migration")
        assertEq(mgr.currentToken(), "secret-tok-abc", "migrated token readable from TokenStore")
        assertTrue(defaults.string(forKey: "token") == nil, "plaintext UserDefaults token removed after migration")
        assertEq(store.tokens.count, 1, "token stored in TokenStore")

        setupBusy = true
        assertEq(mgr.canConnectRemote, false, "setup in progress locks remote switching")
        var busyError: ConnectionError?
        mgr.connectRemote(rawURL: "http://127.0.0.1:4999", tokenInput: "tok", label: nil) { res in
            if case .failure(let err) = res { busyError = err }
        }
        assertEq(busyError, .localInstallationRequired, "connectRemote rejects while local setup is busy")
        setupBusy = false

        // 切回本机模式时保留远程 Profile 并取消待停任务
        mgr.chooseLocalMode()
        assertEq(mgr.mode, .local, "chooseLocalMode switches to .local")
        assertEq(mgr.baseURL.absoluteString, "http://127.0.0.1:4517", "local mode points to loopback servicePort")
        assertEq(mgr.profiles.count, 1, "remote profile retained when switching to local")
        assertEq(svc.cancelCount, 1, "chooseLocalMode cancels any pending local service stop")

        // 6. 结合本地 mock auth 服务器验证：401 绝不停本机，200 成功切换远程时自动停本机服务
        if let mockURL = ProcessInfo.processInfo.environment["OWNWARD_MOCK_REMOTE_URL"], !mockURL.isEmpty {
            let group = DispatchGroup()

            var authErr: ConnectionError?
            group.enter()
            mgr.connectRemote(rawURL: mockURL, tokenInput: "wrong-token", label: "Mac Studio") { res in
                if case .failure(let err) = res { authErr = err }
                group.leave()
            }
            while group.wait(timeout: .now() + 0.02) == .timedOut {
                RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.02))
            }
            guard case .unauthorized = authErr else {
                fail("wrong token should fail with .unauthorized, got \(String(describing: authErr))")
            }
            assertEq(svc.stopCount, 0, "failed remote auth must NOT stop local services")
            assertEq(mgr.mode, .local, "failed remote auth stays in local mode")

            var connectedProfile: ServerProfile?
            group.enter()
            mgr.connectRemote(rawURL: mockURL, tokenInput: "valid-test-token", label: "Mac Studio") { res in
                if case .success(let p) = res { connectedProfile = p }
                group.leave()
            }
            while group.wait(timeout: .now() + 0.02) == .timedOut {
                RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.02))
            }
            assertEq(connectedProfile?.name, "Mac Studio", "valid remote connect returns profile")
            assertEq(mgr.mode, .remote, "valid remote connect switches to .remote")
            assertEq(svc.stopCount, 1, "successful remote connect automatically stops local services")

            mgr.chooseLocalMode()
            assertEq(mgr.mode, .local, "switch back to local succeeds")
            assertEq(svc.cancelCount, 2, "switch back to local cancels pending stop")
        }

        // 7. CLI --url 指向本机 servicePort 应视为 local（兼容 upgrade-retry.sh）
        let cliLocalMgr = ConnectionManager(
            defaults: defaults,
            tokenStore: store,
            servicePort: 4599,
            cliURLString: "http://127.0.0.1:4599",
            cliToken: nil,
            isSnapshot: false,
            publishGlobal: false,
            localInstallationCheck: { false },
            localSetupInProgressCheck: { false },
            localServiceController: svc
        )
        assertEq(cliLocalMgr.mode, .local, "CLI local servicePort URL is .local")

        let cliRemoteMgr = ConnectionManager(
            defaults: defaults,
            tokenStore: store,
            servicePort: 4517,
            cliURLString: "https://remote.example",
            cliToken: "cli-tok",
            isSnapshot: false,
            publishGlobal: false,
            localInstallationCheck: { false },
            localSetupInProgressCheck: { false },
            localServiceController: svc
        )
        assertEq(cliRemoteMgr.mode, .remote, "CLI non-loopback URL is .remote")
        assertEq(cliRemoteMgr.currentToken(), "cli-tok", "CLI token takes precedence")
        assertEq(cliRemoteMgr.canConnectRemote, true, "CLI --url bypasses local install gate")

        print("PASS: ConnectionLogicTests")
    }
}
