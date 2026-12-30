import Foundation
import Testing
@testable import Ownward

@Suite(.lang(.zh))
struct HostInfoPageTests {
    @Test func 仅已配对的加密根地址与白名单引擎可生成只读页请求() throws {
        let client = try #require(OwnwardClient(baseURL: "https://host.test:445", token: "fixture"))
        #expect(HostInfoPage.endpoint(client, kind: .quotaGuide, provider: "codex")?.absoluteString == "https://host.test:445/api/providers/quota-guide-page?v=1&lang=zh&provider=codex")
        #expect(HostInfoPage.endpoint(client, kind: .quotaGuide, provider: "agy", language: .en)?.query == "v=1&lang=en&provider=agy")
        #expect(HostInfoPage.endpoint(client, kind: .quotaGuide, provider: "pi") == nil)
        #expect(HostInfoPage.endpoint(client, kind: .modelCapabilities, provider: "claude")?.absoluteString == "https://host.test:445/api/providers/model-capabilities-page?v=1&lang=zh&provider=claude")
        #expect(HostInfoPage.endpoint(client, kind: .modelCapabilities, provider: "unknown") == nil)
        #expect(HostInfoPage.endpoint(client, kind: .forkGuide, provider: "codex", tier: "priority")?.absoluteString == "https://host.test:445/api/providers/fork-guide-page?v=1&lang=zh&provider=codex&tier=priority")
        #expect(HostInfoPage.endpoint(client, kind: .forkGuide, provider: "agy") == nil)
        #expect(HostInfoPage.endpoint(client, kind: .forkGuide, provider: "codex", tier: "fast") == nil)
        #expect(HostInfoPage.endpoint(client, kind: .quotaGuide, provider: "codex", tier: "priority") == nil)
        for (base, token) in [("http://host.test", "t"), ("https://host.test", ""), ("https://user@host.test", "t"),
                              ("https://host.test/path", "t"), ("https://host.test?a=b", "t"), ("https://host.test#jump", "t"),
                              ("https://host.test:65536", "t")] {
            let c = try #require(OwnwardClient(baseURL: base, token: token))
            #expect(HostInfoPage.endpoint(c, kind: .quotaGuide, provider: "codex") == nil)
        }
    }

    @Test func 只读共享页解码两份生产契约样例并强制CSP() throws {
        let quotaData = try Payload.data("quota_guide_page")
        let quotaPage = try HostInfoPage(quotaData)
        #expect(quotaPage.html.hasPrefix("<!doctype html>"))
        #expect(quotaPage.html.contains("default-src 'none'"))
        #expect(quotaPage.html.contains("Codex 额度说明"))

        let capData = try Payload.data("model_capabilities_page")
        let capPage = try HostInfoPage(capData)
        #expect(capPage.html.hasPrefix("<!doctype html>"))
        #expect(capPage.html.contains("default-src 'none'"))
        #expect(capPage.html.contains("Codex 模型能力详情"))

        let forkData = try Payload.data("fork_guide_page")
        let forkPage = try HostInfoPage(forkData)
        #expect(forkPage.html.hasPrefix("<!doctype html>"))
        #expect(forkPage.html.contains("default-src 'none'"))
        #expect(forkPage.html.contains("Codex 会话分叉说明"))
    }

    @Test func 只读页拒绝链接脚本表单属性与越界内容() throws {
        let valid = "<main><h1>Title</h1><p>Body</p></main>"
        for (css, body, version) in [
            ("p{}", valid, 2),
            ("p{}", "plain text only", 1),
            ("@import 'https://other.test'", valid, 1),
            ("p{background:URL (file:///x)}", valid, 1),
            ("p{}", valid + #"<a href="https://model.invalid/pick/gpt-test">pick</a>"#, 1),
            ("p{}", valid + "<input type=file>", 1),
            ("p{}", valid + "<iframe></iframe>", 1),
            ("p{}", valid + "<script>alert(1)</script>", 1),
            ("p{}", valid + "<main onclick='f()'></main>", 1),
            ("p{}", valid + "<section>".repeating(17) + "</section>".repeating(17), 1),
            ("p{}", valid + String(repeating: "a", count: HostInfoPage.limit), 1),
        ] {
            let data = try JSONSerialization.data(withJSONObject: ["version": version, "html": "<style>\(css)</style>" + body])
            #expect(throws: (any Error).self) { _ = try HostInfoPage(data) }
        }
    }

    @Test func 关闭客户端后并发调用网络和SSE不会触发URLSession崩溃() async throws {
        let client = try #require(OwnwardClient(baseURL: "https://host.test:445", token: "fixture"))
        client.close()
        #expect(client.isClosed)
        await #expect(throws: URLError.self) {
            _ = try await client.state()
        }
        await #expect(throws: URLError.self) {
            _ = try await client.devMessagesIfChanged(id: "t1")
        }
        await #expect(throws: URLError.self) {
            _ = try await HostInfoPage.load(client, kind: .quotaGuide, provider: "codex")
        }
        await #expect(throws: URLError.self) {
            for try await _ in client.events() {}
        }
    }
}

private extension String {
    func repeating(_ count: Int) -> String { String(repeating: self, count: count) }
}
