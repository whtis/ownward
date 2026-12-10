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

private func assertNil<T>(_ value: T?, _ msg: String) {
    if let value {
        fail("\(msg): expected nil, got \(value)")
    }
}

@main
struct NotificationRoutingTests {
    static func main() {
        let base = URL(string: "http://127.0.0.1:4517")!

        // 1. 解析 SSE feed 通知帧（含 desktopNotify 与结构化目标）
        let taskFeedJSON = """
        {
          "id": "n-task-1",
          "ts": "2026-12-07T10:00:00Z",
          "kind": "notify",
          "source": "dispatch",
          "text": "🔐 任务 [20261207-ab12] 等待审批\\n允许运行 verify.sh",
          "route": "/?tab=work&item=20261207-ab12",
          "taskId": "20261207-ab12",
          "sessionId": "sess-ab12",
          "decisionId": "20261207-ab12:req-1",
          "desktopNotify": true
        }
        """.data(using: .utf8)!

        guard let taskPayload = NotificationRouteResolver.parseFeedJSON(taskFeedJSON) else {
            fail("taskFeedJSON should parse")
        }
        assertEq(taskPayload.id, "n-task-1", "payload id")
        assertEq(taskPayload.desktopNotify, true, "desktopNotify")
        assertEq(taskPayload.subtitle, "任务", "subtitle label")
        assertEq(taskPayload.title, "🔐 任务 [20261207-ab12] 等待审批", "title")
        assertEq(taskPayload.body, "允许运行 verify.sh", "body")
        assertEq(
            NotificationRouteResolver.resolve(payload: taskPayload, baseURL: base),
            .route("/?tab=work&item=20261207-ab12"),
            "task approval notification resolves to session route"
        )

        // 2. 主助手事卡通知 → item=as:<threadId>
        let cardInfo: [AnyHashable: Any] = [
            "id": "n-card-1",
            "source": "assistant",
            "threadId": "u-card-7",
            "route": "/?tab=work&item=as%3Au-card-7",
        ]
        assertEq(
            NotificationRouteResolver.resolve(userInfo: cardInfo, baseURL: base),
            .route("/?tab=work&item=as%3Au-card-7"),
            "assistant card route"
        )
        assertEq(
            NotificationRouteResolver.resolve(userInfo: ["threadId": "u-card-8"], baseURL: base),
            .route("/?tab=work&item=as%3Au-card-8"),
            "threadId without explicit route"
        )

        // 3. 协作室通知 → item=room:<roomId>
        assertEq(
            NotificationRouteResolver.resolve(userInfo: ["roomId": "rm-42", "taskId": "t-sub"], baseURL: base),
            .route("/?tab=work&item=room%3Arm-42"),
            "roomId takes precedence over taskId"
        )

        // 4. decisionId 兜底解析
        assertEq(
            NotificationRouteResolver.resolve(userInfo: ["decisionId": "20261207-xy:req:1"], baseURL: base),
            .route("/?tab=work&item=20261207-xy"),
            "decisionId splits on first colon"
        )

        // 5. 工作台 http(s) URL（localhost / 同源 / 旧 session=）转站内路由；外链保留 external
        assertEq(
            NotificationRouteResolver.resolve(userInfo: ["link": "http://localhost:4517/?tab=tasks&session=t-legacy"], baseURL: base),
            .route("/?tab=work&item=t-legacy"),
            "legacy session URL normalizes to work item"
        )
        assertEq(
            NotificationRouteResolver.resolve(userInfo: ["link": "http://127.0.0.1:4517/?tab=today&draft=job1%3A2026-12-07"], baseURL: base),
            .route("/?tab=today&draft=job1%3A2026-12-07"),
            "today draft URL stays internal"
        )
        assertEq(
            NotificationRouteResolver.resolve(userInfo: ["link": "https://github.com/org/repo/pull/9"], baseURL: base),
            .external(URL(string: "https://github.com/org/repo/pull/9")!),
            "GitHub URL resolves as external"
        )

        // 6. 历史文本兜底与危险链接拦截
        assertEq(
            NotificationRouteResolver.resolve(userInfo: ["text": "🔐 任务 [20261017-m3dy] 等待审批\n允许 rm"], baseURL: base),
            .route("/?tab=work&item=20261017-m3dy"),
            "legacy approval text fallback"
        )
        assertNil(
            NotificationRouteResolver.resolve(userInfo: ["route": "//evil.example/?tab=work", "link": "javascript:alert(1)"], baseURL: base),
            "dangerous route/link rejected"
        )

        // 7. kind=log 忽略不弹窗
        let logJSON = #"{"kind":"log","source":"github","text":"PR merged","desktopNotify":true}"#.data(using: .utf8)!
        assertNil(NotificationRouteResolver.parseFeedJSON(logJSON), "kind=log ignored")

        // 8. ownward:// 深链完整解析（修复 item / decision / assistant / room / today / path）
        let appLinkCases: [(String, String?)] = [
            ("ownward://item/t-123?view=chat", "/?tab=work&item=t-123"),
            ("ownward://item/t-123?view=process", "/?tab=work&item=t-123&drawer=process"),
            ("ownward://item/as%3Au-1?view=chat", "/?tab=work&item=as%3Au-1"),
            ("ownward://item/room%3Arm-1?view=chat", "/?tab=work&item=room%3Arm-1"),
            ("ownward://decision/t-123%3Areq-9", "/?tab=work&item=t-123"),
            ("ownward://assistant?threadId=u-9", "/?tab=work&item=as%3Au-9"),
            ("ownward://assistant", "/?tab=work&item=assistant"),
            ("ownward://room/rm-7", "/?tab=work&item=room%3Arm-7"),
            ("ownward://today?draft=daily%3A2026-12-07", "/?tab=today&draft=daily%3A2026-12-07"),
            ("ownward://settings?item=notify", "/?tab=settings&item=notify"),
            ("ownward://notes?path=README.md", "/?tab=notes&path=README.md"),
            ("ownward://open?path=%2F%3Ftab%3Dwork%26item%3Dt-5", "/?tab=work&item=t-5"),
            ("ownward://open?path=//evil.example/?tab=work", nil),
            ("ownward://unknown?foo=bar", nil),
        ]
        for (raw, want) in appLinkCases {
            guard let u = URL(string: raw) else { fail("invalid test URL: \(raw)") }
            assertEq(NotificationRouteResolver.routeFromAppLink(u), want, "appLink \(raw)")
        }

        // 9. query value 严格编码（冒号、#、+、&、中文）
        assertEq(NotificationRouteResolver.encodeQueryValue("as:u#1+a&b"), "as%3Au%231%2Ba%26b", "strict encodeQueryValue")

        // 10. 多台 Mac 定向通知字段 notifyTargetClientIds 解析与远程同源链接解析
        let targetedJSON = """
        {
          "id": "n-mac2-1",
          "ts": "2026-12-08T10:00:00Z",
          "kind": "notify",
          "source": "dispatch",
          "text": "任务已完成",
          "desktopNotify": true,
          "notifyTargetClientIds": ["mac-remote-2"]
        }
        """.data(using: .utf8)!
        guard let targetedPayload = NotificationRouteResolver.parseFeedJSON(targetedJSON) else {
            fail("targetedJSON should parse")
        }
        assertEq(targetedPayload.notifyTargetClientIds, ["mac-remote-2"], "notifyTargetClientIds parsed")
        let remoteBase = URL(string: "https://mac-studio.tailnet.ts.net")!
        assertEq(
            NotificationRouteResolver.resolve(userInfo: ["link": "https://mac-studio.tailnet.ts.net/?tab=work&item=t-remote"], baseURL: remoteBase),
            .route("/?tab=work&item=t-remote"),
            "remote origin workbench link resolves internally"
        )

        print("PASS: NotificationRoutingTests")
    }
}
