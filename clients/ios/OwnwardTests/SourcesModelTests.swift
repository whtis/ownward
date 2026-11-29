// 「来源」纯逻辑：用例原样搬自 web/src/sources/feed-model.test.ts 与 lark-model.test.ts（android 对同一张表）。
import Foundation
import Testing
@testable import Ownward

private func e(_ ts: String, _ source: String, _ kind: String, _ text: String? = nil, channels: [String] = []) -> FeedEntry {
    FeedEntry(ts: ts, kind: kind, source: source, text: text ?? "\(source)-\(ts)", detail: nil, channels: channels, link: nil, chat_id: nil, mail_id: nil)
}
private let list = [e("3", "lark", "notify"), e("2", "github", "log"), e("1", "gmail", "notify"), e("0", "system", "log")]

private func chat(_ id: String, _ name: String, _ mode: String, _ last: String, _ unread: Int) -> LarkChat {
    LarkChat(chat_id: id, name: name, mode: mode, last_text: last, last_ts: 0, last_sender: "", unread: unread)
}
private func m(_ id: String, _ ts: Int64, _ text: String? = nil, mine: Bool = false) -> LarkMessage {
    // 飞书 ts 是 13 位 ms 串：在一个真实时刻上加偏移（web 用例里的 "1000" 靠 Date.parse 把它当年份才排得动，这里不学那个巧合）
    LarkMessage(id: id, sender: mine ? "我" : "张三", ts: String(1_784_188_263_000 + ts), text: text ?? id, mine: mine)
}

@Suite(.lang(.zh))
struct SourcesModelTests {
    // MARK: 通知流

    @Test func 全部_已通知_仅记录() {
        #expect(filterFeed(list, FeedFilter(kind: .all)).count == 4)
        #expect(filterFeed(list, FeedFilter(kind: .notify)).map(\.source) == ["lark", "gmail"])
        #expect(filterFeed(list, FeedFilter(kind: .log)).map(\.source) == ["github", "system"])
    }

    @Test func 来源多选是并集_和种类取交集() {
        #expect(filterFeed(list, FeedFilter(kind: .all, sources: ["lark", "github"])).map(\.source) == ["lark", "github"])
        #expect(filterFeed(list, FeedFilter(kind: .log, sources: ["lark", "github"])).map(\.source) == ["github"])
        #expect(filterFeed(list, FeedFilter(kind: .notify, sources: ["github"])).isEmpty)
    }

    @Test func 来源chip_固定几家不含system加流里出现过的() {
        #expect(sourceChips(list + [e("9", "desk", "log")]) == ["lark", "github", "gmail", "stock", "dispatch", "heartbeat", "desk"])
        #expect(feedSourceLabel("desk") == feedSourceLabel("system"))
        #expect(feedKnownSource("desk") == "system")
    }

    @Test func 已通知飞书_已通知_记录() {
        #expect(feedFlag(e("1", "lark", "notify", "x", channels: ["macos", "lark"])).text == "已通知 · 飞书")
        #expect(feedFlag(e("1", "lark", "notify", "x", channels: ["macos"])) == (true, "已通知"))
        #expect(feedFlag(e("1", "lark", "log")) == (false, "记录"))
    }

    @Test func mergeFeed_新的放最前_去重_封顶() {
        let merged = mergeFeed(list, [e("5", "lark", "log"), list[0]], cap: 3)
        #expect(merged.map(\.ts) == ["5", "3", "2"])
    }

    @Test func SSE的feed帧能解() throws {
        let f = try JSONDecoder().decode(FeedEntry.self, from: Data(#"{"ts":"2026-11-04T10:00:00.000Z","kind":"notify","source":"github","text":"PR #12 合并了","channels":["lark"],"link":"https://github.com/x/y/pull/12"}"#.utf8))
        #expect(f.kind == "notify" && f.channels == ["lark"] && f.link?.hasPrefix("https://") == true)
        let bare = try JSONDecoder().decode(FeedEntry.self, from: Data(#"{"ts":"1","kind":"log","source":"system","text":"x"}"#.utf8))
        #expect(bare.channels.isEmpty && bare.detail == nil)
    }

    // MARK: 飞书

    @Test func larkTsMs_13位ms_10位秒_东八区文本_空() {
        #expect(larkTsMs("1784188263201") == 1_784_188_263_201)
        #expect(larkTsMs("1784188263") == 1_784_188_263_000)
        #expect(larkTsMs("2026-07-16 18:19:31") == Int64(TimeFormat.parse("2026-07-16T18:19:31+08:00")!.timeIntervalSince1970 * 1000))
        #expect(larkTsMs("") == 0)
        #expect(larkTsMs("garbage") == 0)
    }

    static let chats = [chat("1", "张三", "p2p", "周报呢", 2), chat("2", "产品群", "group", "上线了", 0), chat("3", "李四", "p2p", "", 120)]

    @Test func 会话筛选加搜索() {
        #expect(filterChats(Self.chats, .p2p).map(\.chat_id) == ["1", "3"])
        #expect(filterChats(Self.chats, .group).map(\.chat_id) == ["2"])
        #expect(filterChats(Self.chats, .all, "上线").map(\.chat_id) == ["2"])
    }

    @Test func 有未读的在待处理_未读合计() {
        let s = splitChats(Self.chats)
        #expect(s.pending.map(\.chat_id) == ["1", "3"])
        #expect(s.done.map(\.chat_id) == ["2"])
        #expect(unreadTotal(Self.chats) == 122)
        #expect(badgeText(120) == "99+")
        #expect(badgeText(7) == "7")
    }

    /// 只读版的消息整理：mergeLarkMsgs 去掉乐观气泡那几条后的同一组用例（时间正序、同 id 去重、坏条目丢掉、同时间按到达顺序）
    @Test func 消息按时间正序去重() {
        #expect(orderLarkMsgs([m("b", 2000), m("a", 1000)]).map(\.id) == ["a", "b"])
        // 新一页在前、旧的在后拼起来：同 id 以新的为准，翻出窗口的旧消息留着
        var b2 = m("b", 2000); b2.sender = "ou_x"
        let merged = orderLarkMsgs([m("b", 2000), m("c", 3000)] + [m("a", 1000), b2])
        #expect(merged.map(\.id) == ["a", "b", "c"])
        #expect(merged[1].sender == "张三")
        #expect(orderLarkMsgs([m("p", 1000), m("", 1000), m("q", 1000)]).map(\.id) == ["p", "q"])
    }

    @Test func 飞书接口形状能解() throws {
        let cs = try JSONDecoder().decode([LarkChat].self, from: Data(#"[{"chat_id":"oc_1","name":"张三","mode":"p2p","target_type":"user","last_text":"周报呢","last_ts":1784188263201,"last_sender":"张三","unread":2,"deleted":false}]"#.utf8))
        #expect(cs[0].unread == 2 && cs[0].last_ts == 1_784_188_263_201)
        let ms = try JSONDecoder().decode([LarkMessage].self, from: Data(#"[{"id":"om_1","sender":"张三","ts":"2026-07-16 18:19:31","text":"在吗","mine":false},{"id":"om_2","sender":"我","ts":1784188263201,"text":"在","mine":true}]"#.utf8))
        #expect(ms[0].ts == "2026-07-16 18:19:31")
        #expect(ms[1].ts == "1784188263201" && ms[1].mine)
    }
}
