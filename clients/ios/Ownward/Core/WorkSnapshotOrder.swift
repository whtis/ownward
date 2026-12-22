import Foundation

/// 每个看板消费者跟随客户端创建，重连沿用，切换服务器或账号重建。所有判定和写入都在主线程同步完成。
@MainActor
final class WorkSnapshotOrder {
    enum Result { case apply, unchanged, confirmed, ignore }
    final class Stream {}
    final class Request {
        fileprivate let stream: Stream
        fileprivate init(_ stream: Stream) { self.stream = stream }
    }
    private let polling: Bool
    private var current = Stream()
    private var started = false
    private var reconnecting = false
    private var latest: Request?
    private var instanceId: String?
    private var revision: Int64 = 0
    private var retired: Set<String> = []

    init(polling: Bool = false) { self.polling = polling }

    /// 初次建连保留并发发出的首屏 GET，重连则使旧请求和旧流一起失效。
    func beginStream() -> Stream {
        if started {
            current = Stream()
            latest = nil
            reconnecting = true
        }
        started = true
        return current
    }

    func beginRequest() -> Request {
        let request = Request(current)
        latest = request
        return request
    }

    func isCurrent(_ request: Request) -> Bool { latest === request }

    /// request 为空表示 SSE。只有同代更高版本可以越过其他请求或推送；绝不按墙钟比较快照。
    func receive(_ next: WorkItemsPayload, request: Request? = nil, stream: Stream? = nil) -> Result {
        if let source = request?.stream ?? stream, source !== current { return .ignore }
        let fresh = request == nil || latest === request
        let id = next.instanceId
        let rev = next.revision ?? 0
        let legacy = id == nil && next.revision == nil
        guard legacy || (id?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false && rev > 0) else { return .ignore }

        // 重连首个有效推送可以纠正曾被旧流误判为过期的实例，也允许服务端回退到旧协议。
        let first = request == nil && reconnecting
        if first { reconnecting = false }
        if id != instanceId {
            // 纯 HTTP 视图没有重连首帧，只允许最新请求在服务回退后降级。
            let allowed = id.map { !retired.contains($0) } ?? (polling && request != nil)
            guard fresh, first || allowed else { return .ignore }
            if let previous = instanceId {
                retired.insert(previous)
                if polling { current = Stream() }
            }
            if let id { retired.remove(id) }
        } else if legacy {
            guard fresh else { return .ignore }
        } else if rev == revision {
            if request != nil { return fresh ? .unchanged : .ignore }
            latest = nil
            return .confirmed
        } else if rev < revision {
            return .ignore
        }
        instanceId = id
        revision = rev
        // 较早的 GET 可能读到同代更大的序号，但后发的 GET 仍可能是另一代服务的第一份快照。
        if fresh { latest = nil }
        return .apply
    }
}
