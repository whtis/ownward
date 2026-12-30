import Foundation
import Testing
@testable import Ownward

private final class MockTokenStore: TokenStoring, @unchecked Sendable {
    private let lock = NSLock()
    private var items: [String: String] = [:]
    var rejectReads = false
    var rejectWrites = false

    func read(_ account: String) throws -> String? {
        lock.lock(); defer { lock.unlock() }
        if rejectReads { throw ServerProfileError.keychainFailure }
        return items[account]
    }

    @discardableResult func write(_ account: String, _ value: String) -> Bool {
        lock.lock(); defer { lock.unlock() }
        if rejectWrites { return false }
        if value.isEmpty {
            items.removeValue(forKey: account)
        } else {
            items[account] = value
        }
        return true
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
        #expect(ServerProfileLogic.sameURL("https://Host.Example.com:443/", "https://host.example.com"))
        #expect(!ServerProfileLogic.sameURL("https://host/Team", "https://host/team"))
        #expect(!ServerProfileLogic.sameURL("https://host/a%2Fb", "https://host/a/b"))
        for bad in ["https://user:secret@host", "https://host:65536", "https://host:0",
                    "https://host?path", "https://host#fragment"] {
            #expect(ServerProfileLogic.normalizeURL(bad) == nil)
        }
    }

    @Test func 换地址时探测和保存都要求独立配对() throws {
        let (defaults, suite) = makeDefaults()
        defer { defaults.removePersistentDomain(forName: suite) }
        let store = MockTokenStore()
        let settings = AppSettings(defaults: defaults, tokenStore: store)
        let old = try settings.addOrUpdateDevice(baseURL: "https://old.test", token: "old")
        let original = try #require(settings.client)
        try settings.updateDevice(id: old.id, baseURL: "https://OLD.test:443/", token: nil, name: "renamed")
        #expect(settings.client === original)
        for address in ["https://new.test", "http://old.test", "https://old.test:4517", "https://old.test/prefix"] {
            #expect(throws: ServerProfileError.requiresPairing) {
                try ServerProfileLogic.editedToken(from: old.baseURL, to: address, replacement: nil)
            }
            #expect(throws: ServerProfileError.requiresPairing) {
                try settings.updateDevice(id: old.id, baseURL: address, token: " ", name: "new")
            }
        }
        store.rejectWrites = true
        #expect(throws: ServerProfileError.keychainFailure) {
            try settings.updateDevice(id: old.id, baseURL: "https://new.test", token: "new", name: "new")
        }
        #expect(settings.client === original)
        #expect(settings.config.token == "old")
        store.rejectWrites = false
        let new = try settings.updateDevice(id: old.id, baseURL: "https://new.test", token: "new", name: "new", activate: true)
        #expect(new.id != old.id)
        #expect(settings.activeProfileId == new.id)
        #expect(settings.token(for: old.id).isEmpty)
        #expect(settings.config.token == "new")
        #expect(!settings.canUseDraftPage(original))
        #expect(AppSettings(defaults: defaults, tokenStore: store).config == settings.config)
        let local = try settings.updateDevice(id: new.id, baseURL: "http://127.0.0.1:4517", token: "", name: "local", activate: true)
        #expect(settings.config.profileId == local.id)
        #expect(settings.config.token.isEmpty)
        #expect(store.allKeys().isEmpty)
        let localClient = try #require(settings.client)
        #expect(!settings.canUseDraftPage(localClient))
    }

    @Test func 连接切出再切回也不接受旧连接结果() throws {
        let (defaults, suite) = makeDefaults()
        defer { defaults.removePersistentDomain(forName: suite) }
        let settings = AppSettings(defaults: defaults, tokenStore: MockTokenStore())
        let a = try settings.addOrUpdateDevice(baseURL: "https://a.test", token: "A")
        let first = try #require(settings.client)
        #expect(settings.canUseDraftPage(first))
        try settings.addOrUpdateDevice(baseURL: "https://b.test", token: "B")
        #expect(!settings.canUseDraftPage(first))
        try settings.activateDevice(id: a.id)
        #expect(!settings.canUseDraftPage(first))
        let fresh = try #require(settings.client)
        #expect(settings.canUseDraftPage(fresh))
    }

    @Test func 钥匙串不可写时不把新连接标作已配对() throws {
        let (defaults, suite) = makeDefaults()
        defer { defaults.removePersistentDomain(forName: suite) }
        let store = MockTokenStore()
        let settings = AppSettings(defaults: defaults, tokenStore: store)
        let original = try settings.addOrUpdateDevice(baseURL: "https://a.test", token: "A")
        store.rejectWrites = true
        for host in ["https://a.test", "https://b.test"] {
            #expect(throws: ServerProfileError.keychainFailure) {
                try settings.addOrUpdateDevice(baseURL: host, token: "new", name: "new")
            }
        }
        #expect(throws: ServerProfileError.keychainFailure) {
            try settings.updateDevice(id: original.id, baseURL: original.baseURL, token: "", name: "")
        }
        #expect(settings.profiles == [original])
        #expect(settings.config.token == "A")
        #expect(AppSettings(defaults: defaults, tokenStore: store).config == settings.config)
    }

    @Test func 旧凭据暂不可读写时保留旧档案并允许下次重试() throws {
        let (defaults, suite) = makeDefaults()
        defer { defaults.removePersistentDomain(forName: suite) }
        let store = MockTokenStore()
        defaults.set("https://legacy.test", forKey: AppSettings.legacyURLKey)
        store.write(AppSettings.legacyTokenAccount, "legacy")
        for rejectReads in [true, false] {
            store.rejectReads = rejectReads
            store.rejectWrites = !rejectReads
            let pending = AppSettings(defaults: defaults, tokenStore: store)
            #expect(pending.profiles.isEmpty)
            #expect(!defaults.bool(forKey: AppSettings.migratedKey))
            #expect(defaults.string(forKey: AppSettings.legacyURLKey) == "https://legacy.test")
            #expect(store.allKeys() == [AppSettings.legacyTokenAccount])
        }
        store.rejectWrites = false
        let retried = AppSettings(defaults: defaults, tokenStore: store)
        #expect(retried.config.token == "legacy")
        #expect(retried.config.baseURL == "https://legacy.test")
        #expect(defaults.bool(forKey: AppSettings.migratedKey))
        #expect(try store.read(AppSettings.legacyTokenAccount) == nil)
    }

    @Test func legacySingleDeviceMigratesAndDoesNotResurrectAfterDelete() throws {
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
        #expect(try store.read(AppSettings.legacyTokenAccount) == nil)

        guard let migratedId = settings.activeProfileId else {
            Issue.record("expected migrated activeProfileId")
            return
        }
        #expect(settings.token(for: migratedId) == "legacy-secret-123")

        // 删除迁移出来的唯一设备后重启 AppSettings，不能重新复活旧设备
        settings.deleteDevice(id: migratedId)
        #expect(settings.profiles.isEmpty)
        #expect(settings.config.configured == false)
        #expect(try store.read(AppSettings.tokenAccount(for: migratedId)) == nil)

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
        #expect(try store.read(AppSettings.tokenAccount(for: devA.id)) == nil)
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
        #expect(try store.read(AppSettings.tokenAccount(for: devC.id)) == nil)
        #expect(try store.read(AppSettings.tokenAccount(for: devB.id)) == "tok-b")
    }
}
