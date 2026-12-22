package ai.ownward.app.data

/** 每个看板消费者跟随客户端创建，重连沿用，切换服务器或账号重建。只在 UI 线程判定并同步写入。 */
internal class WorkSnapshotOrder(private val polling: Boolean = false) {
    enum class Result { APPLY, UNCHANGED, CONFIRMED, IGNORE }
    class Stream
    class Request(val stream: Stream)
    private var current = Stream()
    private var started = false
    private var reconnecting = false
    private var latest: Request? = null
    private var instanceId: String? = null
    private var revision = 0L
    private val retired = mutableSetOf<String>()

    /** 初次建连保留并发发出的首屏 GET，重连则使旧请求和旧流一起失效。 */
    fun beginStream(): Stream {
        if (started) {
            current = Stream()
            latest = null
            reconnecting = true
        }
        started = true
        return current
    }

    fun beginRequest() = Request(current).also { latest = it }

    fun isCurrent(request: Request) = latest === request

    /** request 为空表示 SSE。只有同代更高版本可以越过其他请求或推送；绝不按墙钟比较快照。 */
    fun receive(next: WorkItemsPayload, request: Request? = null, stream: Stream? = null): Result {
        val source = request?.stream ?: stream
        if (source != null && source !== current) return Result.IGNORE
        val fresh = request == null || latest === request
        val id = next.instanceId
        val rev = next.revision ?: 0L
        val legacy = id == null && next.revision == null
        if (!legacy && (id.isNullOrBlank() || rev <= 0)) return Result.IGNORE

        // 重连首个有效推送可以纠正曾被旧流误判为过期的实例，也允许服务端回退到旧协议。
        val first = request == null && reconnecting
        if (first) reconnecting = false
        if (id != instanceId) {
            // 纯 HTTP 视图没有重连首帧，只允许最新请求在服务回退后降级。
            val allowed = if (id == null) polling && request != null else id !in retired
            if (!fresh || (!first && !allowed)) return Result.IGNORE
            instanceId?.let {
                retired.add(it)
                if (polling) current = Stream()
            }
            if (id != null) retired.remove(id)
        } else if (legacy) {
            if (!fresh) return Result.IGNORE
        } else if (rev == revision) {
            if (request != null) return if (fresh) Result.UNCHANGED else Result.IGNORE
            latest = null
            return Result.CONFIRMED
        } else if (rev < revision) {
            return Result.IGNORE
        }
        instanceId = id
        revision = rev
        // 较早的 GET 可能读到同代更大的序号，但后发的 GET 仍可能是另一代服务的第一份快照。
        if (fresh) latest = null
        return Result.APPLY
    }
}
