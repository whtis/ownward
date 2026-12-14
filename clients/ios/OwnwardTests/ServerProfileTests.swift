import Foundation
import Testing
@testable import Ownward

private final class MockTokenStore: TokenStoring, @unchecked Sendable {
    private let lock = NSLock()
    private var items: [String: String] = [:]

    func read(_ account: String) -> String? {
        lock.lock(); defer { lock.unlock() }
        return items[account]
    }

    func write(_ account: String, _ value: String) {
        lock.lock(); defer { lock.unlock() }
        if value.isEmpty {
            items.removeValue(forKey: account)
        } else {
            items[account] = value
        }
    }

    func allKeys() -> Set<String> {
        lock.lock(); defer { lock.unlock() }
        return Set(items.keys)
    }
}

@Suite(.lang(.zh))
@MainActor
struct ServerProfileTests {
    private func makeDefaults() -> (UserDefaults, String) {
        let suite = "ai.ownward.ios.server-profiles.\(UUID().uuidString)"
        let d = UserDefaults(suiteName: suite)!
        return (d, suite)
    }

    @Test func urlNormalizationAndComparison() {
        #expect(ServerProfileLogic.normalizeURL("https://Mac-Studio.ts.net/") == "https://mac-studio.ts.net")
        #expect(ServerProfileLogic.normalizeURL("  http://192.168.1.10:4517/// ") == "http://192.168.1.10:4517")
        #expect(ServerProfileLogic.normalizeURL("ftp://example.com") == nil)
        #expect(ServerProfileLogic.normalizeURL("not-a-url") == nil)
        #expect(ServerProfileLogic.sameURL("https://Host.Example.com/", "https://host.example.com"))
    }

    @Test func legacySingleDeviceMigratesAndDoesNotResurrectAfterDelete() {
        let (defaults, suite) = makeDefaults()
        defer { defaults.removePersistentDomain(forName: suite) }

        let store = MockTokenStore()
        defaults.set("https://Mac-Studio.ts.net/", forKey: AppSettings.legacyURLKey)
        store.write(AppSettings.legacyTokenAccount, "legacy-secret-123")

        let settings = AppSettings(defaults: defaults, tokenStore: store)
        #expect(settings.profiles.count == 1)
        #expect(settings.config.configured == true)
        #expect(settings.config.baseURL == "https://mac-studio.ts.net")
        #expect(settings.config.token == "legacy-secret-123")
        #expect(defaults.string(forKey: AppSettings.legacyURLKey) == nil)
        #expect(store.read(AppSettings.legacyTokenAccount) == nil)

        guard let migratedId = settings.activeProfileId else {
            Issue.record("expected migrated activeProfileId")
            return
        }
        #expect(settings.token(for: migratedId) == "legacy-secret-123")

        // 删除迁移出来的唯一设备后重启 AppSettings，不能重新复活旧设备
        settings.deleteDevice(id: migratedId)
        #expect(settings.profiles.isEmpty)
        #expect(settings.config.configured == false)
        #expect(store.read(AppSettings.tokenAccount(for: migratedId)) == nil)

        let reloaded = AppSettings(defaults: defaults, tokenStore: store)
        #expect(reloaded.profiles.isEmpty)
        #expect(reloaded.config.configured == false)
    }

    @Test func multiDeviceCrudDedupSwitchAndDeleteFallback() throws {
        let (defaults, suite) = makeDefaults()
        defer { defaults.removePersistentDomain(forName: suite) }
        let store = MockTokenStore()
        let settings = AppSettings(defaults: defaults, tokenStore: store)

        // 添加设备 A
        let devA = try settings.addOrUpdateDevice(
            baseURL: "https://studio-a.ts.net/",
            token: "tok-a",
            name: "Mac Studio",
            activate: true,
            now: 1_000
        )
        #expect(settings.profiles.count == 1)
        #expect(settings.activeProfileId == devA.id)
        #expect(settings.config.baseURL == "https://studio-a.ts.net")
        #expect(settings.config.token == "tok-a")

        // 添加设备 B：追加进列表不覆盖 A，同时单选切换激活至 B
        let devB = try settings.addOrUpdateDevice(
            baseURL: "http://192.168.1.20:4517",
            token: "tok-b",
            name: "Mac Mini",
            activate: true,
            now: 2_000
        )
        #expect(settings.profiles.count == 2)
        #expect(settings.activeProfileId == devB.id)
        #expect(settings.config.profileId == devB.id)
        #expect(settings.config.token == "tok-b")
        #expect(settings.token(for: devA.id) == "tok-a")

        // 同地址重复添加 A（不同大小写 + 尾斜杠 + 空 token）：更新而非产生重复项，沿用原 token
        let devADup = try settings.addOrUpdateDevice(
            baseURL: "HTTPS://STUDIO-A.TS.NET///",
            token: "",
            name: "Studio A+",
            activate: true,
            now: 3_000
        )
        #expect(devADup.id == devA.id)
        #expect(settings.profiles.count == 2)
        #expect(settings.profile(id: devA.id)?.name == "Studio A+")
        #expect(settings.token(for: devA.id) == "tok-a")
        #expect(settings.activeProfileId == devA.id)

        // 仅重命名当前活跃设备：不改 config 身份，不触发断连
        let configBeforeRename = settings.config
        settings.renameDevice(id: devA.id, name: "Home Studio")
        #expect(settings.profile(id: devA.id)?.name == "Home Studio")
        #expect(settings.config == configBeforeRename)

        // 编辑 A 的地址与 B 冲突：必须抛 duplicateURL
        #expect(throws: ServerProfileError.duplicateURL("Mac Mini")) {
            try settings.updateDevice(id: devA.id, baseURL: "http://192.168.1.20:4517/", token: nil, name: "Conflict")
        }

        // 切换激活到 B，确认单选互斥与 fallbackHostName 仅在名字为空时生效
        try settings.activateDevice(id: devB.id, fallbackHostName: "IgnoredName", now: 4_000)
        #expect(settings.activeProfileId == devB.id)
        #expect(settings.profile(id: devB.id)?.name == "Mac Mini")
        #expect(settings.config.baseURL == "http://192.168.1.20:4517")
        #expect(settings.config.token == "tok-b")

        // 删除非活跃设备 A：清掉 A 的 Keychain，B 保持连接
        settings.deleteDevice(id: devA.id)
        #expect(settings.profiles.count == 1)
        #expect(store.read(AppSettings.tokenAccount(for: devA.id)) == nil)
        #expect(settings.activeProfileId == devB.id)
        #expect(settings.config.configured == true)

        // 再添加设备 C 后删除当前活跃设备 C：安全断开并回落未连接引导态，不擅自切到 B
        let devC = try settings.addOrUpdateDevice(baseURL: "https://host-c.ts.net", token: "tok-c", name: "Host C", activate: true)
        #expect(settings.activeProfileId == devC.id)
        settings.deleteDevice(id: devC.id)
        #expect(settings.activeProfileId == nil)
        #expect(settings.config.configured == false)
        #expect(settings.client == nil)
        #expect(settings.profiles.count == 1) // B 仍保存在列表里供引导页一键重连
        #expect(store.read(AppSettings.tokenAccount(for: devC.id)) == nil)
        #expect(store.read(AppSettings.tokenAccount(for: devB.id)) == "tok-b")
    }
}
