import Foundation
import Testing
@testable import Ownward

@Suite("UnifiedNextSession · /next 统一工作台会话与导航边界")
struct UnifiedNextSessionTests {
    @Test("生成带 shell=ios 与语言标识的 /next 入口地址")
    func buildsNextEntryURL() {
        let zh = UnifiedNextLogic.nextEntryURL(baseURL: "https://mac.tail.ts.net:8443/", english: false)
        #expect(zh?.absoluteString == "https://mac.tail.ts.net:8443/next?shell=ios&lang=zh")

        let en = UnifiedNextLogic.nextEntryURL(baseURL: "http://127.0.0.1:4517", english: true, tab: "today", item: "t-1")
        #expect(en?.absoluteString == "http://127.0.0.1:4517/next?shell=ios&lang=en&tab=today&item=t-1")
    }

    @Test("同源判定、ownward-shell://exit-next（主框架限制 + item/path 解析）、分享预览子框架放行与子路径代理检测")
    func classifiesNavigationsStrictly() throws {
        let origin = try #require(URL(string: "https://host.example.com:8443"))

        let exitURL = try #require(URL(string: "ownward-shell://exit-next?tab=notes&item=x&path=ownward%2F2026-12-31.md"))
        #expect(UnifiedNextLogic.classifyNavigation(target: exitURL, hostOrigin: origin, isMainFrame: true) == .exitToLegacy(UnifiedExitTarget(tab: "notes", item: "x", path: "ownward/2026-12-31.md")))
        // 子框架不得触发原生退出协议
        #expect(UnifiedNextLogic.classifyNavigation(target: exitURL, hostOrigin: origin, isMainFrame: false) == .cancel)

        let inApp = try #require(URL(string: "https://host.example.com:8443/next?tab=roles"))
        #expect(UnifiedNextLogic.classifyNavigation(target: inApp, hostOrigin: origin) == .allowInWebView)

        let share = try #require(URL(string: "https://host.example.com:8443/share/code/abc123?preview=1"))
        // 主框架访问 /share/ 外跳系统浏览器，资料库沙箱 iframe 预览（isMainFrame=false）允许正常渲染
        #expect(UnifiedNextLogic.classifyNavigation(target: share, hostOrigin: origin, isMainFrame: true) == .openExternal(share))
        #expect(UnifiedNextLogic.classifyNavigation(target: share, hostOrigin: origin, isMainFrame: false) == .allowInWebView)

        let wrongPort = try #require(URL(string: "https://host.example.com:9443/next"))
        #expect(UnifiedNextLogic.classifyNavigation(target: wrongPort, hostOrigin: origin, isMainFrame: true) == .openExternal(wrongPort))

        let jsScheme = try #require(URL(string: "javascript:alert(1)"))
        #expect(UnifiedNextLogic.classifyNavigation(target: jsScheme, hostOrigin: origin) == .cancel)

        #expect(UnifiedNextLogic.unsupportedSubpath("https://host.example.com:8443/") == nil)
        #expect(UnifiedNextLogic.unsupportedSubpath("https://host.example.com/ownward") == "/ownward")
    }

    @Test("仅导入当前主机的 ownward_token 与 ownward_ui_session Cookie，且不同设备 DataStore UUID 物理隔离")
    func filtersCookiesAndIsolatesDataStore() throws {
        let origin = try #require(URL(string: "https://host.example.com:8443"))
        let goodToken = try #require(HTTPCookie(properties: [
            .domain: "host.example.com",
            .path: "/",
            .name: "ownward_token",
            .value: "tok123",
        ]))
        let goodSession = try #require(HTTPCookie(properties: [
            .domain: "host.example.com",
            .path: "/",
            .name: "ownward_ui_session",
            .value: "sess456",
        ]))
        let wrongName = try #require(HTTPCookie(properties: [
            .domain: "host.example.com",
            .path: "/",
            .name: "tracking_id",
            .value: "bad",
        ]))
        let wrongHost = try #require(HTTPCookie(properties: [
            .domain: "other.example.com",
            .path: "/",
            .name: "ownward_token",
            .value: "stolen",
        ]))

        let filtered = UnifiedNextLogic.filterSessionCookies([goodToken, goodSession, wrongName, wrongHost], for: origin)
        #expect(filtered.map(\.name) == ["ownward_token", "ownward_ui_session"])

        let idA = UnifiedNextLogic.dataStoreIdentifier(for: "profile-a")
        let idB = UnifiedNextLogic.dataStoreIdentifier(for: "profile-b")
        #expect(idA != idB)
        #expect(idA == UnifiedNextLogic.dataStoreIdentifier(for: "profile-a"))
    }

    @Test("AppSettings 持久化新版统一工作台开关且支持一键切回")
    @MainActor
    func persistsUnifiedNextPreference() {
        let suiteName = "ownward.test.next.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let settings = AppSettings(defaults: defaults, tokenStore: InMemoryTokenStore())
        #expect(settings.useUnifiedNextWorkbench == false)

        settings.setUnifiedNextWorkbench(true)
        #expect(settings.useUnifiedNextWorkbench == true)

        let reloaded = AppSettings(defaults: defaults, tokenStore: InMemoryTokenStore())
        #expect(reloaded.useUnifiedNextWorkbench == true)

        reloaded.setUnifiedNextWorkbench(false)
        #expect(reloaded.useUnifiedNextWorkbench == false)
    }
}

private final class InMemoryTokenStore: TokenStoring, @unchecked Sendable {
    private var map: [String: String] = [:]
    func read(_ account: String) throws -> String? { map[account] }
    func write(_ account: String, _ value: String) -> Bool {
        if value.isEmpty { map.removeValue(forKey: account) }
        else { map[account] = value }
        return true
    }
}
