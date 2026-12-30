import Foundation
import Testing
@testable import Ownward

@Suite(.lang(.zh))
struct DraftModelPageTests {
    @Test func 仅已配对的加密根地址可生成请求() throws {
        let client = try #require(OwnwardClient(baseURL: "https://host.test:445", token: "fixture"))
        #expect(DraftModelPage.endpoint(client)?.absoluteString == "https://host.test:445/api/providers/draft-model-page?v=1&lang=zh")
        #expect(DraftModelPage.endpoint(client, language: .en)?.query == "v=1&lang=en")
        for (base, token) in [("http://host.test", "t"), ("https://host.test", ""), ("https://user@host.test", "t"),
                              ("https://host.test/path", "t"), ("https://host.test?a=b", "t"), ("https://host.test#jump", "t"),
                              ("https://host.test:65536", "t")] {
            let c = try #require(OwnwardClient(baseURL: base, token: token))
            #expect(DraftModelPage.endpoint(c) == nil)
        }
    }

    @Test func 共享页面只能回填本次目录中的选项() throws {
        let data = try Payload.data("draft_model_page")
        let page = try DraftModelPage(data, models: ["gpt-test", "gpt-mini", "not-on-page"])
        #expect(page.html.hasPrefix("<!doctype html>"))
        #expect(page.html.contains("default-src 'none'"))
        #expect(page.selection(URL(string: "https://model.invalid/pick/gpt-mini")!) == "gpt-mini")
        for url in ["https://other.invalid/pick/gpt-mini", "http://model.invalid/pick/gpt-mini", "file:///gpt-mini",
                    "https://model.invalid/pick/gpt-mini?x", "https://model.invalid/pick/not-on-page",
                    "https://model.invalid/pick/gpt%2Dmini", "https://model.invalid:443/pick/gpt-mini"] {
            #expect(page.selection(URL(string: url)!) == nil)
        }
        #expect(throws: (any Error).self) { _ = try DraftModelPage(data, models: ["gpt-test"]) }
    }

    @Test func 旧协议越界页面和额外能力拒绝加载() throws {
        let card = #"<a href="https://model.invalid/pick/new">Model</a>"#
        for (css, body, version) in [
            ("p{}", card, 2), ("p{}", "<main>Empty</main>", 1),
            ("@import 'https://other.test'", card, 1), ("p{background:URL (file:///x)}", card, 1),
            ("p{}", card + "<input type=file>", 1), ("p{}", card + "<iframe>", 1),
            ("p{}", card + "<script>alert(1)</script>", 1), ("p{}", card + "<main onclick='f()'></main>", 1),
            ("p{}", card + #"<a href="https://model.invalid/pick/../new">x</a>"#, 1),
            ("p{}", card + String(repeating: "a", count: DraftModelPage.limit), 1)
        ] {
            let data = try JSONSerialization.data(withJSONObject: ["version": version, "html": "<style>\(css)</style>" + body])
            #expect(throws: (any Error).self) { _ = try DraftModelPage(data, models: ["new", "../new"]) }
        }
    }
}
