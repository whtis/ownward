package ai.ownward.app.ui

import ai.ownward.app.data.Action
import ai.ownward.app.data.OwnwardClient
import kotlinx.coroutines.CancellationException

/**
 * 预制草稿的「发送」（红线 4：不替人对外说话——只在人点了「发送」才调）。步骤与 web/src/today/ActionCard.tsx StagePanel.send 一致：
 * 1. Gmail → POST /api/gmail/reply {id, text, account?}；飞书 → POST /api/lark/send {chat_id, text}；
 * 2. 发成功才记质量反馈 POST /api/actions/stage/feedback {id, outcome: sent_as_is | edited}；
 * 3. 不是 lark:<chat_id> 这种 id 的行动项，再 POST /api/actions/state {id, state:"resolved"} 收掉。
 * 返回 null = 发出去了；否则是给人看的那句话（服务端的 msg 原样，规则 9：不吞成成功）。
 */
suspend fun sendStagedDraft(client: OwnwardClient, a: Action, artKind: String?, artBody: String, text: String): String? {
    val plan = stageSendPlan(a, artKind)
    val body = text.trim()
    if (plan is SendPlan.None) return plan.why
    if (plan !is SendPlan.Mail && plan !is SendPlan.Lark) return tr("这份草稿只能复制，不能直接发送", "This draft can only be copied, not sent directly")
    if (body.isEmpty()) return tr("回复内容为空", "The reply is empty")
    try {
        when (plan) {
            is SendPlan.Mail -> client.gmailReply(plan.id, body, plan.account)
            is SendPlan.Lark -> client.larkSend(plan.chatId, body)
            else -> Unit
        }
    } catch (e: Exception) {
        if (e is CancellationException) throw e
        return e.message?.ifBlank { null } ?: tr("发送失败", "Send failed")
    }
    // 已经发出去了：下面两步失败不能把「已发送」说成失败，只记一下
    runCatching { client.stageFeedback(a.id, stageOutcome(text, artBody)) }
    val resolveAfter = (plan as? SendPlan.Mail)?.resolveAfter ?: (plan as SendPlan.Lark).resolveAfter
    if (resolveAfter) runCatching { client.resolveAction(a.id) }
    return null
}
