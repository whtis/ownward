package ai.ownward.app.ui

import ai.ownward.app.data.ApiException
import ai.ownward.app.data.AppJson
import ai.ownward.app.data.Decision
import ai.ownward.app.data.OwnwardClient
import ai.ownward.app.data.PendingPerm
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.coroutines.CancellationException

/**
 * 全局「等你审批」胶囊条的数据：GET /api/decisions?state=pending 打底（20s / 有待批 5s），SSE `decision` 增量
 * （pending 新增进条并提醒一次；decided / expired 出条）。不再读 /api/inbox 的 approvals（规则 13：都从 Decision 投影）。
 * rememberLimit 现在 Decision 自己带（服务端 srv3）：卡片直接用 Decision 拼；只有字段缺失（老 daemon）时才按任务读一次
 * /api/dev/messages?tail=0 补（只要元数据），读不到按高危处理。
 */
class ApprovalCenter(val client: OwnwardClient) {
    var items by mutableStateOf<List<Decision>>(emptyList())
        private set
    /** decisionId → 会话里那条 pending（带 rememberLimit） */
    var perms by mutableStateOf<Map<String, PendingPerm>>(emptyMap())
        private set
    var inflight by mutableStateOf(setOf<String>())
        private set
    var disabled by mutableStateOf(false)
        private set
    /** 审批 sheet 里每张卡的状态（按 decisionId） */
    var phases by mutableStateOf(mapOf<String, CardPhase>())
        private set
    private var notified = setOf<String>()

    val pending: List<Decision> get() = items.filter { it.id !in inflight }

    fun permOf(d: Decision): PendingPerm = perms[d.id] ?: decisionToPerm(d)

    fun canQuickApprove(d: Decision): Boolean = quickApprovable(d, effectiveRememberLimit(d, perms[d.id]?.rememberLimit))

    /** 要不要为这条去读会话 DTO 补字段：只在 Decision 没带 rememberLimit（老 daemon）、非拍板、且还没补过时 */
    internal fun needsSessionPerm(d: Decision): Boolean = d.kind != "signoff" && d.rememberLimit == null && d.id !in perms

    internal fun ingest(list: List<Decision>) {
        // 服务端新→旧；条上先露最早等的那条
        items = list.filter { it.state == "pending" }.sortedBy { it.requestedAt }
        val ids = items.map { it.id }.toSet()
        inflight = inflight.intersect(ids)
        perms = perms.filterKeys { it in ids }
        // 轮询拉到的不提醒（打开 App 时已经在等的，条上看得见），只提醒 SSE 新来的
        notified = notified + ids
    }

    private suspend fun loadPerms(taskIds: Collection<String>) {
        for (t in taskIds.distinct().filter { it.isNotEmpty() }) {
            val st = runCatching { client.devMessages(t, tail = 0) }.getOrNull() ?: continue
            val byReq = st.pending.associateBy { it.requestId }
            val add = items.filter { it.taskId == t || it.sessionId == t }.mapNotNull { d -> byReq[d.requestId]?.let { d.id to it } }
            if (add.isNotEmpty()) perms = perms + add
        }
    }

    suspend fun tick(): Long {
        if (disabled) return 300_000L
        try {
            ingest(client.decisions("pending"))
            loadPerms(items.filter(::needsSessionPerm).map { it.taskId.ifEmpty { it.sessionId } })
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            // 老 daemon 没有 /api/decisions：停掉，不每 5s 撞一次 404
            if ((e as? ApiException)?.code == 404) disabled = true
        }
        return if (pending.isEmpty()) 20_000L else 5_000L
    }

    /** SSE `decision` 的一帧。返回 true = 新来的待批，调用方提醒一次（震动 / 提示） */
    suspend fun onDecisionEvent(data: String): Decision? {
        val d = runCatching { AppJson.decodeFromString<Decision>(data) }.getOrNull() ?: return null
        return when (val c = barChange(items, notified, d)) {
            is BarChange.Added -> {
                items = (items + c.d).sortedBy { it.requestedAt }
                notified = notified + c.d.id
                if (needsSessionPerm(c.d)) loadPerms(listOf(c.d.taskId.ifEmpty { c.d.sessionId }))
                if (c.notify) c.d else null
            }
            is BarChange.Removed -> {
                items = items.filter { it.id != c.id }
                perms = perms - c.id
                null
            }
            BarChange.None -> null
        }
    }

    /** 胶囊条上的一键批准：只这一次（remember=null）。409 已收敛 = 别处答过了，照样出条 */
    suspend fun quickApprove(d: Decision): String? {
        if (!canQuickApprove(d)) return tr("这条要打开看过再答", "Open this one and review it before answering")
        inflight = inflight + d.id
        return try {
            client.decide(d.id, decideBody("allow"))
            items = items.filter { it.id != d.id }
            null
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            if ((e as? ApiException)?.errorCode == "DECISION_ALREADY_SETTLED") { items = items.filter { it.id != d.id }; null }
            else { inflight = inflight - d.id; e.message ?: tr("操作失败", "Action failed") }
        }
    }

    /** 会话页直接完成作答后同步移除（不等下一次轮询/SSE） */
    fun markSettled(id: String) {
        items = items.filter { it.id != id }
        perms = perms - id
        inflight = inflight - id
    }

    /** 审批 sheet 里的卡：与会话页同一个状态机（nextPhase）、同一个入口（POST /api/decisions/:id） */
    suspend fun submit(d: Decision, choice: String, answer: String, remember: String) {
        val cur = phases[d.id] ?: CardPhase.Idle
        val started = nextPhase(cur, CardEvent.Submit(choice))
        if (started === cur) return
        phases = phases + (d.id to started)
        val now = java.time.Instant.now().toString()
        val ev = try {
            CardEvent.Ok(client.decide(d.id, decideBody(choice, answer, remember)).decision, now)
        } catch (e: ApiException) {
            CardEvent.Fail(e.code, e.errorCode, e.message ?: "", decisionFromErrorBody(e.body), now)
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            CardEvent.Fail(0, null, e.message ?: "", null, now)
        }
        phases = phases + (d.id to nextPhase(phases[d.id] ?: started, ev))
        // 答过的卡灰着留一会儿让人看到结果，下一轮 tick / SSE 把它收走
    }
}
