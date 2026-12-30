import Foundation

@main
struct PetEventTests {
    @MainActor static func main() throws {
        var tracker = PetWorkTracker()
        var snapshot = OwnwardSnapshot()

        func apply(_ version: Int, _ items: [[String: Any]], _ expected: PetWorkTracker.Update,
                   instance: String = "A", fromStream: Bool = true, line: UInt = #line) {
            let frame: [String: Any] = ["items": items, "instanceId": instance, "revision": version]
            let data = try! JSONSerialization.data(withJSONObject: frame)
            let update = tracker.apply(data, to: &snapshot, fromStream: fromStream)
            precondition(update == expected, "Expected \(expected), got \(update) at line \(line)")
        }

        let waiting = ["id": "a", "column": "needs-you"]
        let running = ["id": "b", "column": "running"]
        let result: [String: Any] = ["id": "b", "column": "done", "seen": false]
        let other: [String: Any] = ["id": "c", "column": "done", "seen": false]
        let done: [String: Any] = ["id": "a", "column": "done", "seen": false]

        // 首帧静默；REST 补拉与 SSE 重复、乱序时都不能使状态回退或误报。
        apply(2, [waiting, running], .refreshed, fromStream: false)
        apply(2, [waiting, running], .ignored)
        apply(4, [waiting, result], .ring)
        apply(3, [waiting, running], .ignored, fromStream: false)
        precondition(snapshot.derivedState == .waiting && snapshot.reviewCount == 1 && snapshot.runningCount == 0)
        apply(5, [result, waiting], .refreshed)
        apply(6, [waiting, other], .ring, fromStream: false) // 计数相同，事项不同
        apply(6, [waiting, other], .ignored)
        apply(7, [done, other], .ring) // 同一事项从等你处理转成有结果
        apply(8, [], .refreshed)
        apply(9, [waiting, result], .ring) // 同帧只提醒一次
        apply(10, [
            ["id": "failed", "column": "needs-you", "failed": true],
            ["id": "seen", "column": "done", "seen": true],
            ["id": "oldPR", "column": "done", "aged": "pr"],
            ["id": "manual", "column": "done", "manualUnread": true],
            ["id": "old", "column": "needs-you", "family": ["latest": false]],
        ], .refreshed)
        precondition(snapshot.waitingCount == 0 && snapshot.failedCount == 1 && snapshot.reviewCount == 1)

        // 重启、切主机和休眠重连后不补播。
        apply(1, [waiting], .refreshed, instance: "B")
        apply(11, [result], .ignored, fromStream: false)
        apply(2, [waiting, other], .ring, instance: "B")
        tracker = PetWorkTracker()
        precondition(tracker.apply(Data("{}".utf8), to: &snapshot) == .ignored)
        apply(3, [result], .refreshed, instance: "B")
        apply(4, [result, waiting], .ring, instance: "B")

        // 重连后 REST 的旧缓存先到，稍新的 SSE 首帧只校准，下一次广播才按铃。
        tracker = PetWorkTracker()
        apply(1, [running], .refreshed, fromStream: false)
        let initial = Data(#"{"instanceId":"A","revision":2,"since":null,"items":[{"id":"a","column":"needs-you"}]}"#.utf8)
        precondition(tracker.apply(initial, to: &snapshot, fromStream: true) == .refreshed)
        precondition(snapshot.waitingCount == 1)
        apply(3, [waiting, other], .ring)

        tracker = PetWorkTracker()
        let legacy = Data(#"{"generatedAt":"2026-12-20T00:00:02.000Z","items":[]}"#.utf8)
        let older = Data(#"{"generatedAt":"2026-12-20T00:00:01.000Z","items":[{"id":"d","column":"needs-you"}]}"#.utf8)
        precondition(tracker.apply(legacy, to: &snapshot) == .refreshed)
        precondition(tracker.apply(older, to: &snapshot) == .ignored)

        var gate = PetBellGate()
        precondition(!gate.admit(visible: false, demo: false, now: 1))
        precondition(!gate.admit(visible: true, demo: true, now: 1))
        precondition(gate.admit(visible: true, demo: false, now: 1))
        precondition(!gate.admit(visible: true, demo: false, now: 3.9))
        precondition(gate.admit(visible: true, demo: false, now: 4))
        print("Pet work events passed")
        try PetAnimationTests.run(directory: URL(fileURLWithPath: CommandLine.arguments[1]))
    }
}
