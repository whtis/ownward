import XCTest

final class PilotTests: XCTestCase {
    private let origin = "TEST_ORIGIN"

    @MainActor private func status(_ value: String) async throws -> [String: Any] {
        let (data, _) = try await URLSession.shared.data(from: URL(string: origin + "/test/" + value)!)
        let state = try JSONSerialization.jsonObject(with: data) as! [String: Any]
        XCTAssertEqual(state["writes"] as? [String], [])
        XCTAssertEqual(state["redirects"] as? Int, 0)
        XCTAssertEqual(state["wrongCredential"] as? Int, 0)
        return state
    }

    @MainActor private func revision(_ value: String, after attempt: String? = nil) async throws -> Int {
        let state = try await status(value)
        if let attempt {
            XCTAssertTrue((state["attempted"] as? [String])?.contains(attempt) == true)
        }
        return state["pages"] as! Int
    }

    @MainActor func testSharedPicker() async throws {
        continueAfterFailure = false
        let app = XCUIApplication(bundleIdentifier: "ai.ownward.app")
        app.launchArguments = ["-ownward.lang", "en"]
        app.launch()
        XCTAssertTrue(app.buttons["Connect"].waitForExistence(timeout: 10))
        let url = app.textFields.element(boundBy: 1)
        url.tap()
        url.typeText(origin)
        let token = app.secureTextFields.firstMatch
        token.tap()
        token.typeText("pilot-test")
        for rev in ["state-redirect", "state-empty"] {
            _ = try await revision(rev)
            app.buttons["Connect"].tap()
            XCTAssertTrue(app.buttons["Connect"].waitForExistence(timeout: 10))
            _ = try await revision("0", after: rev)
        }
        app.buttons["Connect"].tap()
        // 首次配对后由系统提示保存密码。重启一次验证 Keychain 恢复，之后同一进程连续验四版页面。
        XCTAssertTrue(app.buttons["New chat"].firstMatch.waitForExistence(timeout: 10))
        app.terminate()
        app.launch()
        func tap(_ element: XCUIElement) throws {
            _ = try XCTUnwrap(element.waitForExistence(timeout: 8) ? element : nil, app.debugDescription)
            element.tap()
        }
        try tap(app.buttons["New chat"].firstMatch)
        try tap(app.staticTexts["Ownward"].firstMatch)
        try tap(app.buttons["gpt-test · high"].firstMatch)
        try tap(app.buttons["Codex"].firstMatch)
        let compare = app.buttons["Compare models (pilot)"].firstMatch
        let views = app.webViews
        let baseline = try await revision("0")
        for rev in ["0", "1", "2", "0"] {
            _ = try await revision(rev)
            try tap(compare)
            let title = rev == "0" ? "Compare Codex models" : "Compare Codex models · A"
            XCTAssertTrue(views.staticTexts[title].waitForExistence(timeout: 10), app.debugDescription)
            XCTAssertEqual(views.staticTexts["Preview B"].exists, rev == "2")
            let shot = XCTAttachment(screenshot: app.screenshot())
            shot.name = "page-" + rev
            shot.lifetime = .keepAlways
            add(shot)
            let mini = views.links.containing(NSPredicate(format: "label CONTAINS %@", "GPT Mini")).firstMatch
            XCTAssertGreaterThanOrEqual(mini.frame.height, 44)
            XCTAssertLessThanOrEqual(mini.frame.maxX, app.frame.width)
            try tap(mini)
            XCTAssertTrue(compare.waitForExistence(timeout: 5))
        }
        let beforeExpiry = try await revision("state-expired")
        try tap(compare)
        try tap(app.buttons["Return to model list"].firstMatch)
        let afterExpiry = try await revision("0", after: "state-expired")
        XCTAssertEqual(afterExpiry, beforeExpiry)
        for rev in ["off", "bad", "redirect", "unauthorized"] {
            _ = try await revision(rev)
            try tap(compare)
            try tap(app.buttons["Return to model list"].firstMatch)
        }
        let count = try await revision("old")
        XCTAssertEqual(count - baseline, 8)
        // 验证两张新增只读共享页：模型能力详情（同包热更新 0 → 2 → bad 降级）与额度说明
        _ = try await revision("0")
        let capabilities = app.buttons["Capabilities"].firstMatch
        try tap(capabilities)
        XCTAssertTrue(views.staticTexts["Codex Model Capabilities"].waitForExistence(timeout: 10), app.debugDescription)
        try tap(app.navigationBars["Model capabilities"].buttons["Close"].firstMatch)
        _ = try await revision("2")
        try tap(capabilities)
        XCTAssertTrue(views.staticTexts["Codex Model Capabilities · A"].waitForExistence(timeout: 10), app.debugDescription)
        XCTAssertTrue(views.staticTexts["Preview B"].exists)
        try tap(app.navigationBars["Model capabilities"].buttons["Close"].firstMatch)
        _ = try await revision("bad")
        try tap(capabilities)
        try tap(app.buttons["Back"].firstMatch)
        _ = try await revision("0")
        try tap(app.buttons["Use for this message"].firstMatch)
        // 在新会话输入区打开额度详情并查看主机提供的只读「Quota guide」
        let quotaBtn = app.buttons["Codex account quota"].firstMatch
        try tap(quotaBtn)
        try tap(app.buttons["Quota guide"].firstMatch)
        XCTAssertTrue(views.staticTexts["Codex Quota Guide"].waitForExistence(timeout: 10), app.debugDescription)
        try tap(app.navigationBars["Quota guide"].buttons["Close"].firstMatch)
        try tap(app.buttons["Done"].firstMatch)
        for rev in ["old", "unsupported", "off"] {
            _ = try await revision(rev)
            try tap(app.buttons["gpt-mini · low"].firstMatch)
            XCTAssertTrue(app.buttons["GPT Mini"].firstMatch.waitForExistence(timeout: 5), app.debugDescription)
            XCTAssertFalse(compare.exists)
            XCTAssertFalse(capabilities.exists)
            try tap(app.buttons["Close"].firstMatch)
        }
        _ = try await revision("catalog-redirect")
        try tap(app.buttons["gpt-mini · low"].firstMatch)
        XCTAssertTrue(app.buttons["gpt-mini"].firstMatch.waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertFalse(compare.exists)
        try tap(app.buttons["Close"].firstMatch)
        let finalCount = try await revision("0", after: "catalog-redirect")
        XCTAssertEqual(finalCount, count)

        // 已配对设备换端口。空白输入应在探测前失败；重新输入专用令牌后才允许访问另一台主机。
        app.terminate()
        app.launch()
        try tap(app.tabBars.buttons["More"].firstMatch)
        try tap(app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Settings")).firstMatch)
        try tap(app.buttons["Manage Device"].firstMatch)
        try tap(app.buttons["Edit Device"].firstMatch)
        let peer = try await status("0")["peer"] as! String
        let address = app.textFields.element(boundBy: 1)
        XCTAssertTrue(address.waitForExistence(timeout: 5))
        address.coordinate(withNormalizedOffset: CGVector(dx: 0.95, dy: 0.5)).tap()
        address.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: origin.count) + peer)
        XCTAssertEqual(address.value as? String, peer)
        try tap(app.buttons["Save"].firstMatch)
        let error = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "The address changed")).firstMatch
        XCTAssertTrue(error.waitForExistence(timeout: 5), app.debugDescription)
        let rejected = try await status("0")
        XCTAssertEqual(rejected["peerRequests"] as? Int, 0)
        let fresh = app.secureTextFields.firstMatch
        try tap(fresh)
        fresh.typeText("pilot-peer")
        try tap(app.buttons["Save"].firstMatch)
        XCTAssertTrue(app.buttons["Manage Device"].firstMatch.waitForExistence(timeout: 15), app.debugDescription)
        let paired = try await status("0")
        XCTAssertGreaterThan(paired["peerRequests"] as! Int, 0)
    }
}
