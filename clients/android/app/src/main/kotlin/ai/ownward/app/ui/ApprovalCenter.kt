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
 * rememberLimit 由 Decision 自带，缺失时按高危处理（不可一键批）。
 */
class ApprovalCenter(val client: OwnwardClient) {
    var items by mutableStateOf<List<Decision>>(emptyList())
        private set
    var inflight by mutableStateOf(setOf<String>())
        private set
    var disabled by mutableStateOf(false)
        private set
    var loadFailed by mutableStateOf(false)
        private set
    var loaded by mutableStateOf(false)
        private set
    private var revision = 0L
    /** 审批 sheet 里每张卡的状态（按 decisionId） */
    var phases by mutableStateOf(mapOf<String, CardPhase>())
        private set
    private var notified = setOf<String>()

    val pending: List<Decision> get() = items.filter { it.id !in inflight }

    fun permOf(d: Decision): PendingPerm = decisionToPerm(d)

    private fun current(d: Decision): Boolean = d.id.isNotBlank() && items.firstOrNull { it.id == d.id } == d
    private fun changedMessage() = tr("请求已更新或已处理，请重新核对。", "This request changed or was resolved. Review it again.")

    fun canQuickApprove(d: Decision): Boolean = current(d) && d.workItemId != null && d.id !in inflight &&
        phases[d.id] !is CardPhase.Submitting && phases[d.id] !is CardPhase.Settled && quickApprovable(d, d.rememberLimit)

    internal fun ingest(list: List<Decision>) {
        revision++
        loadFailed = false
        loaded = true
        // 服务端新→旧；条上先露最早等的那条
        val previous = items.associateBy { it.id }
        items = list.filter { it.state == "pending" && it.id.isNotBlank() }.distinctBy { it.id }.sortedBy { it.requestedAt }
        val unchanged = items.filter { previous[it.id] == it }.mapTo(mutableSetOf()) { it.id }
        inflight = inflight.intersect(unchanged)
        phases = phases.filterKeys { it in unchanged }
        // 轮询拉到的不提醒（打开 App 时已经在等的，条上看得见），只提醒 SSE 新来的
        notified = notified + items.map { it.id }
    }

    suspend fun tick(): Long {
        if (disabled) return 300_000L
        val request = ++revision
        try {
            val list = client.decisions("pending", limit = 1000)
            if (request != revision) return 5_000L
            ingest(list)
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            if (request != revision) return 5_000L
            // 老 daemon 没有 /api/decisions：停掉，不每 5s 撞一次 404
            if ((e as? ApiException)?.code == 404) disabled = true
            loadFailed = !disabled
        }
        return if (pending.isEmpty() && !loadFailed) 20_000L else 5_000L
    }

    /** SSE `decision` 的一帧。返回非空 = 新来的待批，调用方提醒一次（震动 / 提示） */
    suspend fun onDecisionEvent(data: String): Decision? {
        val d = runCatching { AppJson.decodeFromString<Decision>(data) }.getOrNull() ?: return null
        if (d.id.isBlank()) return null
        // 相同 ID 的更新也可能换了题目。立即作废旧表单，按新一帧重新拉取归属。
        if (d.state == "pending") items.find { it.id == d.id }?.let { old ->
            if (old.subject != d.subject || old.kind != d.kind || old.requestId != d.requestId) markSettled(d.id)
        }
        return when (val c = barChange(items, notified, d)) {
            is BarChange.Added -> {
                // SSE 是原始 Decision，只有 GET 才有共享 Runner → 话题的归属投影。
                // 补拉期间和断网时仍可按原 decision.id 作答，不能用 Runner ID 跳转。
                val provisional = if (c.d.workItemId == "") c.d.copy(workItemId = null) else c.d
                items = (items + provisional).sortedBy { it.requestedAt }
                notified = notified + c.d.id
                tick()
                if (c.notify) items.find { it.id == c.d.id } else null
            }
            is BarChange.Removed -> {
                markSettled(c.id)
                null
            }
            BarChange.None -> {
                if (d.state == "decided" || d.state == "expired") revision++
                null
            }
        }
    }

    /** 胶囊条上的一键批准：只这一次（remember=null）。409 已收敛 = 别处答过了，照样出条 */
    suspend fun quickApprove(d: Decision): String? {
        if (!current(d)) return changedMessage()
        if (!canQuickApprove(d)) return tr("这条要打开看过再答", "Open this one and review it before answering")
        inflight = inflight + d.id
        return try {
            client.decide(d.id, decideBody("allow"))
            if (!current(d)) return null
            markSettled(d.id)
            null
        } catch (e: Exception) {
            if (current(d)) inflight = inflight - d.id
            if (e is CancellationException) throw e
            if (!current(d)) return null
            if ((e as? ApiException)?.errorCode == "DECISION_ALREADY_SETTLED") { markSettled(d.id); null }
            else e.message ?: tr("操作失败", "Action failed")
        }
    }

    /** 会话页直接完成作答后同步移除（不等下一次轮询/SSE） */
    fun markSettled(id: String) {
        revision++
        items = items.filter { it.id != id }
        inflight = inflight - id
        phases = phases - id
    }

    /** 审批 sheet 里的卡：与会话页同一个状态机（nextPhase）、同一个入口（POST /api/decisions/:id） */
    suspend fun submit(d: Decision, choice: String, answer: String, remember: String) {
        if (d.id in inflight) return
        if (!current(d)) {
            if (items.any { it.id == d.id } && d.id !in phases) phases = phases + (d.id to CardPhase.Error(changedMessage()))
            return
        }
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
            if (e is CancellationException) {
                if (phases[d.id] === started) phases = phases - d.id
                throw e
            }
            CardEvent.Fail(0, null, e.message ?: "", null, now)
        }
        if (!current(d) || phases[d.id] !== started) return
        phases = phases + (d.id to nextPhase(started, ev))
        // 答过的卡灰着留一会儿让人看到结果，下一轮 tick / SSE 把它收走
    }
}

internal val Decision.pendingKey: String
    get() = when (workItemId) {
        null -> "unmapped:" + sessionId.ifBlank { taskId.ifBlank { id } }
        "" -> sessionId.ifBlank { taskId }
        else -> workItemId
    }
