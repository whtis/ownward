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
    var failWrites = false
    func loadToken(for account: String) -> String? { tokens[account] }
    func saveToken(_ token: String, for account: String) throws {
        if failWrites { throw ConnectionError.network("mock keychain unavailable") }
        tokens[account] = token
    }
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
        let origin = URL(string: "https://localhost")!
        assertTrue(ConnectionLogic.sameOrigin(origin, URL(string: "https://LOCALHOST:443/app")!), "default https port")
        for other in ["http://localhost:443", "https://localhost:444", "https://127.0.0.1", "https://user@localhost"] {
            assertTrue(!ConnectionLogic.sameOrigin(origin, URL(string: other)!), "nonmatching origin refused")
        }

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

        let cliWithoutToken = ConnectionManager(
            defaults: defaultsUninstalled, tokenStore: storeUninstalled, servicePort: 4517,
            cliURLString: "https://different.example", cliToken: nil, isSnapshot: false,
            publishGlobal: false, localInstallationCheck: { false }, localSetupInProgressCheck: { false },
            localServiceController: svcUninstalled
        )
        assertEq(cliWithoutToken.currentToken(), nil, "CLI cannot borrow stored credentials from another host")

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
            publishGlobal: true,
            localInstallationCheck: { true },
            localSetupInProgressCheck: { setupBusy },
            localServiceController: svc
        )

        assertEq(mgr.mode, .remote, "legacy remote URL migrates to .remote when local install exists")
        assertEq(mgr.baseURL.absoluteString, "https://mac-studio.tailnet.ts.net", "trailing slash trimmed on migration")
        assertEq(mgr.currentToken(), "secret-tok-abc", "migrated token readable from TokenStore")
        assertEq(ConnectionEndpointBox.shared.current().baseURL, mgr.baseURL, "global endpoint follows the initial remote profile")
        assertEq(ConnectionEndpointBox.shared.current().token, mgr.currentToken(), "global endpoint contains the active token")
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
        assertEq(ConnectionEndpointBox.shared.current().baseURL, mgr.baseURL, "global endpoint follows local mode")
        assertTrue(ConnectionEndpointBox.shared.current().token == nil, "local endpoint clears the remote token")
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

            // 6b. 多设备列表：新增第二台设备不覆盖原设备、同地址更新不重复、远端 A → 远端 B 不重复停本机、改名、地址冲突拦截、删非活跃保持连接、删活跃回落本机
            if let mockURLB = ProcessInfo.processInfo.environment["OWNWARD_MOCK_REMOTE_URL_B"], !mockURLB.isEmpty {
                func awaitAsync(_ run: (@escaping @MainActor () -> Void) -> Void) {
                    let g = DispatchGroup()
                    g.enter()
                    run { g.leave() }
                    while g.wait(timeout: .now() + 0.02) == .timedOut {
                        RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.02))
                    }
                }

                // 已有迁移来的 mac-studio + 刚连上的 MockHostA（共 2 台）；先切回 MockHostA
                guard let profileA = connectedProfile else { fail("missing profileA") }
                let stopBeforeA = svc.stopCount
                awaitAsync { done in
                    mgr.switchToProfile(id: profileA.id) { res in
                        if case .failure(let e) = res { fail("switch to profileA failed: \(e)") }
                        done()
                    }
                }
                assertEq(mgr.mode, .remote, "switch to saved profileA enters remote")
                assertEq(mgr.activeProfile?.id, profileA.id, "activeProfile points to profileA")
                assertEq(svc.stopCount, stopBeforeA + 1, "local -> remote A stops local services")

                // 新增远程设备 B（从远端 A 直接切到远端 B：追加进列表，不覆盖 A，且保持远端模式不重复停本机）
                let countBeforeB = mgr.profiles.count
                let stopBeforeB = svc.stopCount
                var profileB: ServerProfile?
                awaitAsync { done in
                    mgr.connectRemote(rawURL: mockURLB, tokenInput: "token-host-b", label: "") { res in
                        switch res {
                        case .success(let p): profileB = p
                        case .failure(let e): fail("connect profileB failed: \(e)")
                        }
                        done()
                    }
                }
                guard let profileB else { fail("missing profileB") }
                assertEq(profileB.name, "MockHostB", "blank label auto-fills handshake hostName")
                assertEq(mgr.profiles.count, countBeforeB + 1, "adding new device appends without overwriting existing")
                assertEq(mgr.activeProfile?.id, profileB.id, "active device switches to B")
                assertEq(mgr.currentToken(), "token-host-b", "B uses its own Keychain token")
                assertEq(mgr.savedToken(for: profileA.id), "valid-test-token", "A retains its own Keychain token")
                assertEq(svc.stopCount, stopBeforeB, "remote A -> remote B stays remote without re-stopping local services")

                // 同地址重复添加 B（不同大小写/尾斜杠、留空令牌）：更新而非产生重复项
                let countBeforeDup = mgr.profiles.count
                awaitAsync { done in
                    mgr.connectRemote(rawURL: mockURLB + "/", tokenInput: "", label: "Studio B") { res in
                        if case .failure(let e) = res { fail("dedup connect B failed: \(e)") }
                        done()
                    }
                }
                assertEq(mgr.profiles.count, countBeforeDup, "re-adding same URL updates in place without duplicate")
                assertEq(mgr.profile(id: profileB.id)?.name, "Studio B", "re-adding same URL updates label")
                assertEq(mgr.savedToken(for: profileB.id), "token-host-b", "blank token reuses saved token on dedup")

                // 仅改名（离线即刻生效，不改连接模式与活跃指针）
                let renamed = mgr.renameProfile(id: profileA.id, name: "Home Mac A")
                assertEq(renamed?.name, "Home Mac A", "renameProfile updates inactive device name")
                assertEq(mgr.activeProfile?.id, profileB.id, "renaming inactive device keeps B active")

                // 编辑 A 的地址与 B 冲突：必须拒绝且不脏写
                var dupErr: ConnectionError?
                awaitAsync { done in
                    mgr.updateProfile(id: profileA.id, rawURL: mockURLB, tokenInput: "", name: "Dup") { res in
                        if case .failure(let e) = res { dupErr = e }
                        done()
                    }
                }
                guard case .duplicateURL = dupErr else {
                    fail("editing profile A to collide with B must fail with .duplicateURL, got \(String(describing: dupErr))")
                }

                // 切到 A 后验证单选互斥，再故意把 B 的令牌改坏测试切换失败时保留当前 A 不掉线
                awaitAsync { done in
                    mgr.switchToProfile(id: profileA.id) { res in
                        if case .failure(let e) = res { fail("switch B -> A failed: \(e)") }
                        done()
                    }
                }
                assertEq(mgr.activeProfile?.id, profileA.id, "switched back to A")
                assertEq(mgr.currentToken(), "valid-test-token", "currentToken matches A")
                assertEq(svc.stopCount, stopBeforeB, "remote B -> remote A does not stop local services again")

                // 模拟 B 令牌失效后尝试切换：失败不得踢掉当前活跃的 A
                try? store.saveToken("bad-token", for: profileB.id)
                var switchFailErr: ConnectionError?
                awaitAsync { done in
                    mgr.switchToProfile(id: profileB.id) { res in
                        if case .failure(let e) = res { switchFailErr = e }
                        done()
                    }
                }
                guard case .unauthorized = switchFailErr else {
                    fail("switching to device with bad token must fail with .unauthorized, got \(String(describing: switchFailErr))")
                }
                assertEq(mgr.mode, .remote, "failed switch preserves remote mode")
                assertEq(mgr.activeProfile?.id, profileA.id, "failed switch preserves previous active device A")

                // 桥接元数据快照不得泄露任何令牌字段
                let bridgeList = mgr.bridgeProfilesPayload()
                assertEq(bridgeList.count, mgr.profiles.count, "bridge payload lists all profiles")
                for item in bridgeList {
                    assertTrue(item["token"] == nil, "bridge payload must never expose raw token")
                }
                let activeBridgeCount = bridgeList.filter { ($0["active"] as? Bool) == true }.count
                assertEq(activeBridgeCount, 1, "exactly one active profile in bridge payload")

                // 删除非活跃设备 B：清除 B 令牌，当前 A 保持连接
                let countBeforeDelB = mgr.profiles.count
                awaitAsync { done in
                    mgr.deleteProfile(id: profileB.id) { done() }
                }
                assertEq(mgr.profiles.count, countBeforeDelB - 1, "deleting inactive device removes it")
                assertTrue(mgr.savedToken(for: profileB.id) == nil, "deleted device token removed from Keychain")
                assertEq(mgr.mode, .remote, "deleting inactive device keeps remote mode")
                assertEq(mgr.activeProfile?.id, profileA.id, "deleting inactive device keeps A connected")

                assertTrue(Config.isWorkbench(Config.url("/?tab=work")), "workbench bridge available")
                assertTrue(Config.isWorkbench(Config.url("/library?tab=shares")), "workbench bridge available on /library")
                assertTrue(Config.isWorkbench(Config.url("/next?tab=work")), "workbench bridge available on /next")
                assertTrue(Config.isWorkbench(Config.url("/next/library?tab=files")), "workbench bridge available on /next/library")
                assertEq(Config.adaptRoute("/?tab=settings", forCurrent: Config.url("/next?tab=work")), "/next?tab=settings", "adaptRoute keeps /next prefix")
                assertEq(Config.adaptRoute("/library?tab=shares", forCurrent: Config.url("/next")), "/next/library?tab=shares", "adaptRoute maps /library to /next/library")
                assertTrue(!Config.isWorkbench(Config.url("/share/link/test")), "no bridge on shared content")
                assertTrue(!Config.isWorkbench(Config.url("/next/other")), "no bridge on unknown /next subpath")
                assertTrue(!Config.isWorkbench(URL(string: mockURLB)!), "no bridge on another port")

                // 同 IP 换端口也必须重新配对。拒绝跳转、伪登录页、错误握手与不可用的钥匙串。
                func rejectEdit(_ token: String, switchLocal: Bool = false) {
                    awaitAsync { done in
                        mgr.updateProfile(id: profileA.id, rawURL: mockURLB, tokenInput: token, name: "B") { res in
                            if case .success = res { fail("unexpectedly accepted host change") }
                            done()
                        }
                        if switchLocal { mgr.chooseLocalMode() }
                    }
                    assertEq(mgr.profile(id: profileA.id)?.urlString, profileA.urlString, "failed edit keeps original host")
                    assertEq(store.tokens[profileA.id], "valid-test-token", "original token intact")
                    assertEq(mgr.mode, switchLocal ? .local : .remote, "failed edit cannot override subsequent mode")
                }
                for token in ["", "redirect", "html", "invalid", "missing", "partial", "exposed"] { rejectEdit(token) }
                store.failWrites = true
                rejectEdit("token-host-b")
                awaitAsync { done in
                    mgr.connectRemote(rawURL: profileA.urlString, tokenInput: "rotated", label: nil) { result in
                        if case .success = result { fail("failed token rotation cannot replace current login") }
                        done()
                    }
                }
                assertEq(mgr.activeProfile?.id, profileA.id, "failed rotation retains previous account")
                assertEq(mgr.currentToken(), "valid-test-token", "old keychain entry survives failed rotation")
                awaitAsync { done in
                    mgr.currentWebsiteDataStore().httpCookieStore.getAllCookies { cookies in
                        let login = cookies.first { $0.name == "ownward_token" }
                        assertEq(login?.value, "valid-test-token", "failed rotation does not overwrite the active cookie")
                        done()
                    }
                }
                store.failWrites = false
                let pet = OwnwardClient()
                pet.onAuthFailure = { _ in fail("late failure cannot invalidate a new endpoint") }
                awaitAsync { done in
                    pet.sendToAssistant("fixture-only") { result in
                        guard case .failure(let error) = result, error.localizedDescription.contains("主机已切换") else {
                            fail("unexpected result for old endpoint")
                        }
                        done()
                    }
                    mgr.chooseLocalMode()
                }
                awaitAsync { done in
                    mgr.switchToProfile(id: profileA.id) { res in
                        if case .failure = res { fail("switch to A after delayed reply failed") }
                        done()
                    }
                }
                rejectEdit("token-host-b", switchLocal: true)
                awaitAsync { done in
                    mgr.switchToProfile(id: profileA.id) { res in
                        if case .failure(let e) = res { fail("switch to A failed: \(e)") }
                        done()
                    }
                }
                awaitAsync { done in
                    mgr.updateProfile(id: profileA.id, rawURL: mockURLB, tokenInput: "token-host-b", name: "B") { res in
                        if case .failure(let e) = res { fail("edit A to B failed: \(e)") }
                        done()
                    }
                }
                guard let edited = mgr.activeProfile else { fail("missing new host") }
                assertTrue(edited.id != profileA.id, "different origin requires fresh cookie store")
                assertEq(edited.urlString, mockURLB, "new endpoint active")
                assertEq(mgr.currentToken(), "token-host-b", "new credential active")
                assertTrue(store.tokens[profileA.id] == nil, "retired credential removed")

                // 删除当前活跃设备：安全断开并回落本机模式，不偷偷切到列表里其余旧设备
                let cancelBeforeDelA = svc.cancelCount
                awaitAsync { done in
                    mgr.deleteProfile(id: edited.id) { done() }
                }
                assertTrue(mgr.savedToken(for: edited.id) == nil, "deleted active device token removed")
                assertEq(mgr.mode, .local, "deleting active remote device falls back to local mode")
                assertTrue(mgr.activeProfile == nil, "deleting active device clears activeProfileId")
                assertEq(svc.cancelCount, cancelBeforeDelA + 1, "fallback to local cancels pending local service stop")
            }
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
