// 与 Android WorkSnapshotOrderTest 使用同一张交错响应表。
import Foundation
import Testing
@testable import Ownward

@MainActor
@Suite(.lang(.zh))
struct WorkSnapshotOrderTests {
    private func frame(_ id: String? = nil, _ revision: Int64? = nil) -> WorkItemsPayload {
        WorkItemsPayload(items: [], columns: nil, generatedAt: "same-clock", instanceId: id, revision: revision)
    }

    @Test func concurrentPullsAndPushes() {
        let order = WorkSnapshotOrder()
        let slow = order.beginRequest()
        #expect(order.receive(frame("a", 43)) == .apply)
        #expect(!order.isCurrent(slow))
        #expect(order.receive(frame("a", 42), request: slow) == .ignore)
        let lateFailure = order.beginRequest()
        #expect(order.receive(frame("a", 43)) == .confirmed)
        #expect(!order.isCurrent(lateFailure))
        let newer = order.beginRequest()
        #expect(order.receive(frame("a", 44)) == .apply)
        #expect(order.receive(frame("a", 45), request: newer) == .apply)
        #expect(order.receive(frame("a", 44)) == .ignore)
        let cached = order.beginRequest()
        #expect(order.receive(frame("a", 45), request: cached) == .unchanged)
    }

    @Test func earlyResponseDoesNotInvalidateLaterRestart() {
        for polling in [false, true] {
            let order = WorkSnapshotOrder(polling: polling)
            #expect(order.receive(frame("a", 1), request: order.beginRequest()) == .apply)
            let early = order.beginRequest()
            let latest = order.beginRequest()
            #expect(order.receive(frame("a", 2), request: early) == .apply)
            #expect(order.isCurrent(latest))
            #expect(order.receive(frame("b", 1), request: latest) == .apply)
            #expect(order.receive(frame("a", 3)) == .ignore)
        }
    }

    @Test func reconnectRestartAndSwitchAccount() {
        let order = WorkSnapshotOrder()
        #expect(order.receive(frame("a", 5_000_000_000)) == .apply)
        let old = order.beginRequest()
        #expect(order.receive(frame("a", 1)) == .ignore)
        #expect(order.receive(frame("b", 1)) == .apply)
        #expect(order.receive(frame("a", 5_000_000_001), request: old) == .ignore)
        #expect(order.receive(frame("a", 5_000_000_002)) == .ignore)
        #expect(order.receive(frame("c", 1), request: old) == .ignore)
        let fresh = order.beginRequest()
        #expect(order.receive(frame("c", 1), request: fresh) == .apply)
        #expect(order.receive(frame("b", 8)) == .ignore)
        #expect(WorkSnapshotOrder().receive(frame("a", 1)) == .apply)
    }

    @Test func firstValidFrameReanchorsOnlyAfterReconnect() {
        let order = WorkSnapshotOrder()
        let old = order.beginStream()
        let http = order.beginRequest()
        #expect(order.receive(frame("b", 1), request: http) == .apply)
        #expect(order.receive(frame("a", 99), stream: old) == .apply)
        let late = order.beginRequest()
        let fresh = order.beginStream()
        #expect(order.receive(frame("bad"), stream: fresh) == .ignore)
        #expect(order.receive(frame("b", 2), stream: fresh) == .apply)
        #expect(order.receive(frame("b", 30), request: late) == .ignore)
        #expect(order.receive(frame("b", 31), stream: old) == .ignore)
        #expect(order.receive(frame("a", 100), stream: fresh) == .ignore)
        let again = order.beginStream()
        #expect(order.receive(frame("b", 1), stream: again) == .ignore)
        #expect(order.receive(frame(), stream: again) == .ignore)
        let rollback = order.beginStream()
        #expect(order.receive(frame(), stream: rollback) == .apply)
        #expect(order.receive(frame("b", 32), stream: again) == .ignore)
        #expect(order.receive(frame(), request: order.beginRequest()) == .apply)
    }

    @Test func pollingOnlyDowngradesOnLatestCompleteLegacyResponse() {
        let order = WorkSnapshotOrder(polling: true)
        #expect(order.receive(frame("a", 12), request: order.beginRequest()) == .apply)
        let old = order.beginRequest()
        let current = order.beginRequest()
        #expect(order.receive(frame(), request: old) == .ignore)
        #expect(order.receive(frame("b"), request: current) == .ignore)
        #expect(order.receive(frame(), request: order.beginRequest()) == .apply)
        #expect(order.receive(frame("a", 13), request: old) == .ignore)
        #expect(order.receive(frame(), request: order.beginRequest()) == .apply)
        #expect(order.receive(frame("b", 1), request: order.beginRequest()) == .apply)
        #expect(order.receive(frame("a", 14), request: order.beginRequest()) == .ignore)
    }

    @Test func legacyAndPartialVersions() throws {
        let legacy = try JSONDecoder().decode(WorkItemsPayload.self, from: Data(#"{"items":[]}"#.utf8))
        #expect(legacy.instanceId == nil && legacy.revision == nil)
        let order = WorkSnapshotOrder()
        let a = order.beginRequest()
        let b = order.beginRequest()
        #expect(order.receive(legacy, request: a) == .ignore)
        #expect(order.receive(legacy, request: b) == .apply)
        let c = order.beginRequest()
        #expect(order.receive(legacy) == .apply)
        #expect(order.receive(legacy, request: c) == .ignore)
        #expect(order.receive(frame("a")) == .ignore)
        #expect(order.receive(frame(nil, 1)) == .ignore)
        #expect(order.receive(frame("a", 0)) == .ignore)
        #expect(order.receive(frame(" ", 1)) == .ignore)
        #expect(order.receive(frame("a", 1)) == .apply)
        #expect(order.receive(legacy) == .ignore)
        let d = order.beginRequest()
        #expect(order.receive(legacy, request: d) == .ignore)
    }
}
