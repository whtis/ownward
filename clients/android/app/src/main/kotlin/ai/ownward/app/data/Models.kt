package ai.ownward.app.data

import ai.ownward.app.ui.tr
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.nullable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement

// 与 daemon 的契约一一对应（src/actions.ts、src/agent-session.ts、src/chat.ts 等）。
// 服务端字段会演进，所以统一 ignoreUnknownKeys。
val AppJson = Json {
    ignoreUnknownKeys = true
    explicitNulls = false
    encodeDefaults = false
}

@Serializable
data class StateSnapshot(
    val now: String = "", // ISO 时间串
    val pid: Long = 0,
    val queue: Int = 0,
    val vaultToday: String? = null,
    val allowFullAccess: Boolean = false, // architecture.allowFullAccess：bypass 权限的服务端门
    val timezone: String? = null, // daemon 的 config.timezone：时间格式化按它，不按手机本地时区（老 daemon 不下发）
    val assistantName: String? = null, // 主助手自定义称呼（老 daemon 不下发时回退 Ownward）
    val dispatchDefaults: DispatchDefaults = DispatchDefaults(), // config dispatch.defaults（派任务预填，前端不硬编码）
)

/** config dispatch.defaults = {dir, model, effort, permission, codex, provider}，字段全可缺 */
@Serializable
data class DispatchDefaults(
    val dir: String? = null,
    val model: String? = null,
    val effort: String? = null,
    val permission: String? = null, // safe | bypass
    val codex: Boolean? = null,     // 旧开关；provider 优先
    val provider: String? = null,   // claude | codex | codebuddy
)

/** POST /api/work 成功体：{ok, msg, task}。task 是完整 WorkTask，形状随服务端演进——只解 id，别整包强类型 */
@Serializable
data class DispatchResult(
    val ok: Boolean = false,
    val msg: String = "",
    val task: JsonElement? = null,
) {
    fun taskId(): String? = runCatching {
        (task as? kotlinx.serialization.json.JsonObject)?.get("id")
            ?.let { it as? kotlinx.serialization.json.JsonPrimitive }?.content
    }.getOrNull()?.takeIf { it.isNotBlank() }
}

@Serializable
data class ActionRef(
    val chat_id: String? = null,
    val task_id: String? = null,
    val url: String? = null,
    val mail_id: String? = null,
    val note: String? = null,
    val vet_id: String? = null,
    val role_id: String? = null,
    val investigated_at: String? = null,
)

/** 行动项上挂的预制草稿摘要（src/actions.ts ActionStage）：正文另取 GET /api/actions/stage?id= */
@Serializable
data class ActionStage(
    val status: String = "",   // queued | running | ready | stale | failed
    val kind: String = "",     // reply_draft | review_brief | …
    val preview: String? = null,
    val error: String? = null,
)

/** GET /api/actions/stage?id= 的草稿正文（src/actions.ts StageArtifact） */
@Serializable
data class StageBasis(val label: String = "", val at: String? = null)

@Serializable
data class StageArtifact(
    val actionId: String = "",
    val kind: String = "",
    val body: String = "",
    val caveats: List<String> = emptyList(),
    val basis: List<StageBasis> = emptyList(),
    val createdAt: String = "",
)

/** GET /api/goals（src/goals.ts GoalsSummary；没有 goals.md 时 week 空、goals 空） */
@Serializable
data class Goal(val id: String = "", val text: String = "", val done: Boolean = false, val project: String? = null)

@Serializable
data class GoalsSummary(val week: String = "", val goals: List<Goal> = emptyList(), val updatedAt: String = "")

/** GET /api/roles/stewards 的一行（src/stewards.ts StewardInfo）：今日页「项目健康」 */
@Serializable
data class StewardInfo(
    val id: String = "",
    val name: String = "",
    val presence: String = "",          // busy | idle | …
    val runningTaskCount: Int = 0,
    val openActionCount: Int = 0,
    val gitDirty: Boolean = false,
    val changes: Int = 0,
    val staleLog: Boolean = false,
    val daysSinceLog: Int? = null,
    val summary: String = "",
)

@Serializable
data class StewardsResponse(val ok: Boolean = false, val stewards: List<StewardInfo> = emptyList())

/** GET /api/lark/chats 的一行（src/contract/sources.ts LarkChat） */
@Serializable
data class LarkChat(
    val chat_id: String = "",
    val name: String = "",
    val mode: String = "",
    val target_type: String = "",
    val last_text: String = "",
    @Serializable(with = EpochMsSerializer::class)
    val last_ts: Long = 0,
    val last_sender: String = "",
    val unread: Int = 0,
    val deleted: Boolean = false,
)

/** GET /api/lark/messages?chat_id= 的一条（时间正序；ts 是飞书原样的毫秒串或 "YYYY-MM-DD HH:mm:ss"） */
@Serializable
data class LarkMessage(val id: String = "", val sender: String = "", val ts: String = "", val text: String = "", val mine: Boolean = false)

@Serializable
data class Action(
    val id: String,
    val kind: String, // reply | review | approve | follow_up | decide
    val source: String = "",
    val title: String = "",
    val reason: String = "",
    val state: String = "open", // open | snoozed | processing | resolved | dismissed
    val createdAt: String = "",
    val updatedAt: String = "",
    val snoozedUntil: String? = null,
    val ref: ActionRef = ActionRef(),
    val stage: ActionStage? = null,
    val options: List<String>? = null,
)

@Serializable
data class AttentionItem(
    val taskId: String,
    val project: String = "",
    val backend: String = "",
    val kind: String = "stuck", // stuck | done
    val title: String = "",
    val detail: String = "",
    val age: Long = 0,
    val since: Long = 0,
)

@Serializable
data class AskMetaOption(
    val label: String = "",
    val description: String = "",
)

@Serializable
data class RememberHint(
    val kind: String = "bash", // bash | tool
    val pattern: String = "",
    val risky: Boolean = false,
) {
    fun scopeText(): String {
        val p = if (pattern.length > 32) pattern.take(32) + "…" else pattern
        return if (kind == "bash") tr("「$p」这类命令", "commands like “$p”") else tr("$p 工具", "the $p tool")
    }
}

@Serializable
data class Meeting(
    val id: String = "",
    val title: String = "",
    val start: String = "",
    val end: String = "",
    val organizer: String? = null,
    val meetingUrl: String? = null,
)

@Serializable
data class WorkTask(
    val id: String,
    val project: String = "",
    val projectDir: String? = null,
    val cwd: String = "",
    val task: String = "",
    val title: String? = null,
    val mode: String = "", // terminal | claude-bg | codex-bg
    val engine: Boolean? = null, // true = ownward 引擎驱动的会话（src/workbench.ts 写布尔）
    val model: String? = null,
    val status: String = "running", // running | exited | done
    val startedAt: String = "",
    val endedAt: String? = null,
    val exitCode: Int? = null,
    val ccSessionId: String? = null, // terminal 任务认领到的底层 Claude 会话（旁观/接管到引擎用）
    val roleId: String? = null,      // 接这个任务的角色（src/role-auto.ts，派发时定死）
    val roleName: String? = null,
)

@Serializable
data class RecentSession(
    val id: String,
    val project: String = "",
    val title: String = "",
    val mode: String = "",
    val status: String = "",
    val startedAt: String = "",
    @Serializable(with = EpochMsSerializer::class)
    val lastAt: Long = 0, // epoch ms
    val msgs: Int = 0,
    val userMsgs: Int = 0,
    val last: String = "",
    val backend: String? = null,
    val providerId: String? = null,
    val roleName: String? = null, // 接这个任务的角色；老 daemon 不下发
    val automated: Boolean = false,
)

@Serializable
data class ToolVerify(
    val label: String = "",
    val scope: String = "",
    val ok: Boolean? = null,
)

@Serializable
data class SessionReceipt(
    val id: String = "",
    val kind: String = "delivery",     // delivery | signoff
    val taskId: String = "",
    val sessionId: String? = null,
    val decisionId: String? = null,
    val actionId: String? = null,
    val jobId: String? = null,
    val title: String = "",
    val choiceLabel: String = "",
    val actedAt: String = "",
    val via: String? = null,           // web | lark | mobile | api | vertical
    val reason: String? = null,
    val action: String? = null,        // stage-ship | stage | pr | push | skip
    val status: String = "decided",    // running | waiting_idle | shipped | staged | pr_opened | pushed | skipped | shelved | decided | failed
    val phase: String? = null,
    val updatedAt: String? = null,
    val endedAt: String? = null,
    val branch: String? = null,
    val targetBranch: String? = null,
    val commitSha: String? = null,
    val pushed: Boolean? = null,
    val deployed: Boolean? = null,
    val previewUrl: String? = null,
    val prUrl: String? = null,
    val failureStage: String? = null,
    val errorSummary: String? = null,
    val summary: String? = null,
) {
    val isActive: Boolean get() = status == "running" || status == "waiting_idle"
}

@Serializable
data class TurnEnd(
    val type: String = "",
    val at: String = "",
    val commandId: String? = null,
    val reason: String? = null,
)

@Serializable
data class DevMsg(
    val role: String, // user | assistant | tool | system | thinking
    val text: String = "",
    val name: String? = null, // name="image" 的 tool 消息 = 图片行，内联渲染
    val ts: String = "",
    val images: List<String>? = null, // 服务端落盘出的图片路径（/api/agent-image/...）
    val callId: String? = null, // 稳定工具调用 ID，用于去重计数与关联结果
    val toolName: String? = null, // 规范工具名（Bash / Read / apply_edits / $ …）
    val outcome: String? = null, // ok | error | partial | denied | unknown
    val exitCode: Int? = null,
    val editedPaths: List<String>? = null, // 经工具结果证实写入的文件路径
    val askUser: AssistantAskUser? = null, // 会话内 AskUserQuestion / ask_question 结构化提问卡
    val verify: ToolVerify? = null, // 服务端投影的验证结果（✓/✗）
    val receipt: SessionReceipt? = null, // 会话内交付 / 拍板回执卡
)

/**
 * 会话 DTO 的 pending[] 元素（src/contract/decisions.ts SessionPendingApproval）：Runner 投影的旧形状 + Decision 的身份与策略判断。
 * at：Runner 链是 ISO 串、legacy 链是毫秒数——两种都收（JsonElement），用 atMs 取毫秒；写死 Long 会让整份 AgentState 解码失败。
 * decisionId=null：还没被判（超过 90 秒宽限才露出来），只能走旧 /api/dev/decision。
 */
@Serializable
data class PendingPerm(
    val requestId: String,
    val toolName: String = "",
    val input: JsonElement? = null,
    val at: JsonElement? = null,
    val brief: String = "",
    val remember: RememberHint? = null,
    val decisionId: String? = null,
    val kind: String? = null,          // tool | bash | question | signoff
    val policy: DecisionPolicy? = null,
    val rememberLimit: String? = null, // none | session | any
    val question: String? = null,
    val options: List<AskMetaOption>? = null,
    val multiSelect: Boolean? = null,
    val gate: String? = null,          // evolve | routine | memory | vet | other
) {
    val atMs: Long get() = epochMsOf(at)
}

/** 兼容整数与浮点（如 APFS/Node stat.mtimeMs 输出的 1796375571557.461）的毫秒时间戳解析，保留 64 位整数精度。 */
internal fun parseFlexibleEpochMs(v: JsonElement?): Long? {
    val p = v as? kotlinx.serialization.json.JsonPrimitive ?: return null
    if (p is kotlinx.serialization.json.JsonNull) return null
    val raw = p.content.trim()
    if (raw.isEmpty()) return null
    raw.toLongOrNull()?.let { return it }
    val d = raw.toDoubleOrNull() ?: return null
    if (!d.isFinite()) return null
    val floored = kotlin.math.floor(d)
    if (floored < Long.MIN_VALUE.toDouble() || floored >= Long.MAX_VALUE.toDouble()) return null
    return floored.toLong()
}

/** 毫秒时间戳反序列化：同时兼容整数与浮点 JSON 数字，避免遇到小数点抛 JsonDecodingException；缺省 / null 落 0。 */
object EpochMsSerializer : kotlinx.serialization.KSerializer<Long> {
    override val descriptor = kotlinx.serialization.descriptors.PrimitiveSerialDescriptor(
        "EpochMs",
        kotlinx.serialization.descriptors.PrimitiveKind.LONG,
    )

    override fun serialize(encoder: kotlinx.serialization.encoding.Encoder, value: Long) = encoder.encodeLong(value)

    override fun deserialize(decoder: kotlinx.serialization.encoding.Decoder): Long {
        val json = decoder as? kotlinx.serialization.json.JsonDecoder ?: return decoder.decodeLong()
        return parseFlexibleEpochMs(json.decodeJsonElement()) ?: 0L
    }
}

/** 可选毫秒时间戳反序列化：兼容整数与浮点 JSON 数字，null 落 null。 */
object NullableEpochMsSerializer : kotlinx.serialization.KSerializer<Long?> {
    private val inner = EpochMsSerializer.nullable
    override val descriptor = inner.descriptor

    override fun serialize(encoder: kotlinx.serialization.encoding.Encoder, value: Long?) = inner.serialize(encoder, value)

    override fun deserialize(decoder: kotlinx.serialization.encoding.Decoder): Long? {
        val json = decoder as? kotlinx.serialization.json.JsonDecoder ?: return inner.deserialize(decoder)
        return parseFlexibleEpochMs(json.decodeJsonElement())
    }
}

/** 数字（毫秒，兼容整数与浮点）或 ISO 串 → 毫秒；解析不出是 0 */
fun epochMsOf(v: JsonElement?): Long {
    parseFlexibleEpochMs(v)?.let { return it }
    val p = v as? kotlinx.serialization.json.JsonPrimitive ?: return 0
    if (!p.isString) return 0
    return runCatching { java.time.OffsetDateTime.parse(p.content).toInstant().toEpochMilli() }
        .recoverCatching { java.time.Instant.parse(p.content).toEpochMilli() }
        .getOrDefault(0)
}

@Serializable
data class DecisionPolicy(val verdict: String = "", val why: String = "")

@Serializable
data class DecisionSubject(
    val toolName: String = "",
    val command: String? = null,
    val brief: String = "",
    val question: String? = null,
    val options: List<AskMetaOption>? = null,
    val multiSelect: Boolean? = null,
)

@Serializable
data class DecisionOutcome(
    val by: String = "",       // policy | rule | human | timeout | all-access
    val choice: String = "",   // allow | deny | answer
    val answer: String? = null,
    val remember: String? = null,
    val at: String = "",
    val via: String? = null,   // web | lark | mobile | api
    val note: String? = null,
)

/** kernel/approval 的 Decision（GET /api/decisions/:id、SSE `decision`、POST 回包与 409 体里的 decision） */
@Serializable
data class Decision(
    val id: String = "",
    val taskId: String = "",
    val sessionId: String = "",
    val requestId: String = "",
    val kind: String = "",
    val subject: DecisionSubject = DecisionSubject(),
    val policy: DecisionPolicy? = null,
    val state: String = "",    // pending | decided | expired
    val requestedAt: String = "",
    val outcome: DecisionOutcome? = null,
    val origin: String? = null, // runner | action
    val actionId: String? = null, // signoff 背后的 Action id
    val gate: String? = null, // evolve | routine | memory | vet | other
    /** 派生字段（服务端 rememberLimitOf，2026-11 起 /api/decisions 与 SSE 都带）：none | session | any；老 daemon 不下发 = null */
    val rememberLimit: String? = null,
    /** 派生字段（2026-11 起，服务端一处算）：question/signoff → false；rememberLimit=session 或命令任一段命中风险键表（git push / sudo / rm -rf …）→ true。老 daemon 不下发 = null，胶囊条退回只看 rememberLimit */
    val risky: Boolean? = null,
)

/** POST /api/decisions/:id 的回包；失败时 ApiException.body 里也是这个形状（409 带当时那条 decision） */
@Serializable
data class DecideResult(
    val ok: Boolean = false,
    val msg: String = "",
    val errorCode: String? = null,
    val decision: Decision? = null,
)

/** POST /api/dev/approval-mode 的回包 */
@Serializable
data class ApprovalModeResult(
    val ok: Boolean = false,
    val msg: String = "",
    val mode: String? = null,
    val approved: Int = 0,
)

// ---- 「工作」：一件事的服务端投影（src/work-items.ts WorkItem，GET /api/work/items 与 SSE `work` 同形） ----
@Serializable
data class WorkWho(
    val roleId: String? = null,
    val roleName: String = "",
    val project: String = "",
    val color: String? = null, // 角色表里配的 #rrggbb；没有就按名字哈希（roleColor）
)

@Serializable
data class WorkLinks(
    val sessionId: String = "",
    val threadIndex: Int? = null,
    val prUrl: String? = null,
    val url: String? = null,
)

@Serializable
data class WorkNode(
    val stage: String? = null,
    val label: String = "",
    val state: String = "",  // pending | running | done | failed | waiting | skipped
    val model: String? = null,
    val n: Int? = null,
)

@Serializable
data class WorkCollaboration(
    val rootTaskId: String,
    val total: Int = 0,
    val running: Int = 0,
    val needsAttention: Int = 0,
    val reported: Int = 0,
    val ownColumn: String? = null,
    val ownFailed: Boolean = false,
    val ownSeen: Boolean? = null,
)

@Serializable
data class CollaborationNode(
    val id: String = "",
    val taskId: String? = null,
    val parentTaskId: String? = null,
    val depth: Int = 0,
    val title: String = "",
    val roleName: String = "",
    val purpose: String = "work",       // work | review | research
    val state: String = "ended",        // running | waiting | reported | ended | failed | unknown | missing
    val summary: String = "",
    val prUrl: String = "",
)

@Serializable
data class CollaborationView(
    val rootTaskId: String = "",
    val nodes: List<CollaborationNode> = emptyList(),
    val truncated: Boolean = false,
    @Serializable(with = EpochMsSerializer::class)
    val lastAt: Long = 0,
    val running: Int = 0,
    val needsAttention: Int = 0,
    val reported: Int = 0,
)

@Serializable
data class WorkRoomInfo(
    val id: String = "",
    val status: String = "",       // running | ready_to_deliver | halted | delivered | closed
    val roleCount: Int = 0,
    val memberNames: List<String> = emptyList(),
    val devTaskId: String? = null,
)

@Serializable
data class WorkItem(
    val id: String,
    val kind: String = "task",      // task | thread | ask | pr
    val title: String = "",         // 人的原话（workItemTitle）
    val who: WorkWho = WorkWho(),
    val column: String = "done",    // needs-you | running | done
    val reason: String = "",
    val pending: Int = 0,
    val nodes: List<WorkNode> = emptyList(),
    val conclusion: String = "",
    @Serializable(with = EpochMsSerializer::class)
    val lastAt: Long = 0,
    val startedAt: String? = null,
    val links: WorkLinks = WorkLinks(),
    val seen: Boolean = false,
    val fresh: Boolean = false,
    /** 服务端显式给的（W8 评审 H1 / H2，src/work-items.ts）：failed = 失败 / 待确认 / 没办成且没看过；aged = failure（失败过 24h，留在 done 列）| pr（7 天没动静的 PR） */
    val failed: Boolean = false,
    val aged: String? = null,
    val collaboration: WorkCollaboration? = null,
    val automated: Boolean = false,
    val manualUnread: Boolean = false,
    val unreadCount: Int? = null,
    val headline: String? = null,   // 服务端浓缩短标题
    val acts: List<String> = emptyList(),
    val fromAssistant: Boolean? = null,
    val room: WorkRoomInfo? = null,
)

@Serializable
data class WorkColumns(
    @kotlinx.serialization.SerialName("needs-you") val needsYou: Int = 0,
    val running: Int = 0,
    val done: Int = 0,
)

@Serializable
data class PinnedSession(
    val kind: String = "task",      // task | cc | room
    val ref: String = "",
    val project: String? = null,
    val title: String? = null,
    val cwd: String? = null,
    @Serializable(with = EpochMsSerializer::class)
    val pinnedAt: Long = 0,
)

@Serializable
data class PinnedSessionsResponse(
    val ok: Boolean = true,
    val pinned: List<PinnedSession> = emptyList(),
)

@Serializable
data class WorkItemsPayload(
    val items: List<WorkItem> = emptyList(),
    val columns: WorkColumns = WorkColumns(),
    val generatedAt: String = "",
    val pinned: List<PinnedSession>? = null,
    val archivedCount: Int? = null,
)

@Serializable
data class ArchivedSessionsIndex(
    val ok: Boolean = true,
    val archived: Map<String, Long> = emptyMap(),
    val assistantArchived: Map<String, String> = emptyMap(),
    val roomsArchived: Map<String, Long> = emptyMap(),
)

@Serializable
data class SessionArchiveResult(
    val ok: Boolean = false,
    val msg: String = "",
    val ids: List<String> = emptyList(),
    val syncedThreadIds: List<String> = emptyList(),
    val syncedTaskIds: List<String> = emptyList(),
    val syncedRoomIds: List<String> = emptyList(),
)

@Serializable
data class SearchHit(
    val taskId: String = "",
    val snippet: String? = null,
    val project: String = "",
    val title: String = "",
    val archived: Boolean = false,
    @Serializable(with = EpochMsSerializer::class)
    val lastAt: Long = 0,
)

@Serializable
data class SearchResponse(
    val ok: Boolean = true,
    val q: String = "",
    val hits: List<SearchHit> = emptyList(),
)

/** POST /api/work/items/seen-all 的回包：安全一键全部已读（保留待处理项计数，并返 marked 供撤销） */
@Serializable
data class WorkSeenAllResult(
    val ok: Boolean = false,
    val msg: String = "",
    val marked: List<String> = emptyList(),
    val preservedActionCount: Int = 0,
)

/** GET /api/work/items/:id 的线程切片（ord = 会话全量消息里的下标；线程卡进会话后定位、结论页只画这一问） */
@Serializable
data class WorkThreadSlice(
    val index: Int = 0,
    val fromOrd: Int = 0,
    val toOrd: Int? = null,
    val ask: String = "",
    val startedAt: String = "",
    val messages: List<WorkThreadMsg> = emptyList(),
)

@Serializable
data class WorkThreadMsg(val role: String = "", val text: String = "", val ts: String = "")

/** 流水线一段的运行（src/work-item.ts workItemView.pipeline.runs）；artifacts 按 stage 不同形状，交给 ConclusionModel 解 */
@Serializable
data class PipelineRunView(
    val stage: String = "",
    val label: String = "",
    val n: Int = 1,
    val model: String = "",
    val provider: String = "",
    val startedAt: String = "",
    val endedAt: String = "",
    val outcome: String = "",
    val note: String = "",
    val followUp: String = "",
    val summary: String = "",
    val artifacts: kotlinx.serialization.json.JsonObject = kotlinx.serialization.json.JsonObject(emptyMap()),
)

@Serializable
data class PipelineRelease(val reached: List<String> = emptyList(), val releasedWhen: List<String> = emptyList())

@Serializable
data class PipelineDetail(
    val status: String = "",
    val route: String = "",
    val note: String = "",
    val prUrl: String = "",
    val base: String = "",
    val integrated: Boolean = false,
    val released: Boolean = false,
    val release: PipelineRelease = PipelineRelease(),
    val nodes: List<WorkNode> = emptyList(),
    val runs: List<PipelineRunView> = emptyList(),
)

/** 契约 WorkItemDetail（src/work-item.ts workItemView）：只取界面用得上的字段 */
@Serializable
data class WorkItemView(
    val id: String = "",
    val title: String = "",
    val task: String = "",
    val roleName: String = "",
    val project: String = "",
    val status: String = "",
    val exitCode: Int? = null,
    val startedAt: String = "",
    val endedAt: String = "",
    val pending: Int = 0,
    val turn: String = "",
    val final: String = "",
    val pipeline: PipelineDetail? = null,
)

/** GET /api/work/items/:id（契约 WorkItemDetailResponse）：任务 / 线程有 item；as: / pr: 只有 card */
@Serializable
data class WorkItemDetailLite(
    val ok: Boolean = true,
    val item: WorkItemView? = null,
    val card: WorkItem? = null,
    val ask: String = "",
    val report: String = "",
    val thread: WorkThreadSlice? = null,
    val collaboration: CollaborationView? = null,
)

// ---- 主助手（src/assistant.ts，GET /api/assistant） ----
@Serializable
data class AssistantDispatch(
    val taskId: String = "",
    val roleId: String? = null,
    val roleName: String? = null,
    val project: String? = null,
    val mode: String = "new", // new | follow
)

@Serializable
data class AssistantAskOption(val roleId: String = "", val name: String = "", val why: String? = null)

@Serializable
data class AssistantAsk(val options: List<AssistantAskOption> = emptyList(), val instruction: String = "")

@Serializable
data class AssistantReport(
    val taskId: String = "",
    val roleName: String? = null,
    val project: String? = null,
    val outcome: String = "",
    val truncated: Boolean = false,
)

@Serializable
data class AssistantImage(val file: String = "", val mediaType: String = "")

@Serializable
data class AssistantUpload(val name: String = "", val bytes: Long = 0)

@Serializable
data class UploadStageResult(val ok: Boolean = false, val msg: String = "", val name: String = "", val bytes: Long = 0)

@Serializable
data class AssistantMsg(
    val id: String = "",
    val role: String = "",
    val text: String = "",
    val ts: String = "",
    val replyTo: String? = null,
    val threadId: String? = null,
    val delivery: String? = null,
    val divider: Boolean = false,
    val error: Boolean = false,
    val reportFor: String? = null,
    val resolves: String? = null,
    val dispatch: AssistantDispatch? = null,
    val ask: AssistantAsk? = null,
    val report: AssistantReport? = null,
    val images: List<AssistantImage> = emptyList(),
    val uploadScope: String? = null,
    val uploads: List<AssistantUpload> = emptyList(),
    /** "simple" = 这条回话是降级路径（一次性分派）答的；长期会话答的不带 */
    val mode: String? = null,
    /** 主会话 ask_user 的卡（src/ask-ledger.ts）：text 是纯文本兜底；answer = 卡上提交过（服务端投影时补） */
    val askUser: AssistantAskUser? = null,
    /** 你这句是在回答哪张 ask_user 卡 */
    val answers: AskUserAnswers? = null,
    /** 由 Shift 定时任务主动冒泡到主助手的元数据（仅异常/告警/自动暂停或显式 main 模式写入） */
    val shift: AssistantShiftMeta? = null,
    val roleProposal: AssistantRoleProposalLite? = null,
)

@Serializable
data class AssistantRoleProposalLite(
    val id: String = "",
    val name: String = "",
    val status: String = "",
    val taskId: String? = null,
)

@Serializable
data class AssistantTurnStep(
    val tool: String = "",
    val detail: String? = null,
    val at: String = "",
    val error: Boolean = false,
)

@Serializable
data class AssistantCurrentTool(
    val tool: String = "",
    val detail: String? = null,
)

@Serializable
data class AssistantActiveTurn(
    val commandId: String = "",
    val messageId: String? = null,
    val sessionId: String? = null,
    val waiting: Boolean = false,
    val startedAt: String? = null,
    val lastEventAt: String? = null,
    val phase: String? = null,     // starting | thinking | tool | responding | waiting
    val currentTool: AssistantCurrentTool? = null,
    val stepCount: Int? = null,
    val errorCount: Int? = null,
    val recentSteps: List<AssistantTurnStep> = emptyList(),
    val partial: String? = null,
    val model: String? = null,
    val effort: String? = null,
    val contextTokens: Int? = null,
)

@Serializable
data class AssistantQueuedTurn(
    val queueId: String = "",
    val messageId: String = "",
)

@Serializable
data class AssistantStalledTurn(
    val commandId: String = "",
    val messageId: String? = null,
)

@Serializable
data class AssistantTurnControl(
    val active: AssistantActiveTurn? = null,
    val queued: List<AssistantQueuedTurn> = emptyList(),
    val stalled: AssistantStalledTurn? = null,
)

@Serializable
data class AssistantShiftMeta(
    val jobId: String = "",
    val jobName: String? = null,
    val taskId: String? = null,
    val status: String? = null,
)

// ---- ask_user 卡（src/ask-ledger.ts；web/src/types.ts AssistantAskUser 同形） ----
@Serializable
data class AskUserOption(val label: String = "", val description: String = "", val recommended: Boolean = false)

@Serializable
data class AskUserQuestion(
    val id: String = "",
    val question: String = "",
    val header: String? = null,
    val multiSelect: Boolean = false,
    val options: List<AskUserOption> = emptyList(),
)

/** 一题选了什么：题 id + 选项 label（多选按卡上的顺序） */
@Serializable
data class AskUserPick(val id: String = "", val labels: List<String> = emptyList())

@Serializable
data class AskUserAnswer(
    val msgId: String = "",
    val ts: String = "",
    val picks: List<AskUserPick> = emptyList(),
    val freeform: Boolean = false,
)

@Serializable
data class AskUserAnswers(val askId: String = "", val picks: List<AskUserPick> = emptyList())

@Serializable
data class AssistantAskUser(
    val id: String = "",
    val questions: List<AskUserQuestion> = emptyList(),
    val modelInput: Boolean = true,
    val answer: AskUserAnswer? = null,
)

/** 主助手回答前「了解情况」的一条（src/consult-ledger.ts AssistantActivity）：问了哪个角色、问的什么、答了什么 */
@Serializable
data class AssistantActivity(
    val id: String = "",
    val kind: String = "consult",
    val roleId: String = "",
    val roleName: String = "",
    /** ≤ 200 字（服务端已截） */
    val question: String = "",
    /** running | answered | timeout | failed */
    val state: String = "",
    val startedAt: String = "",
    val endedAt: String? = null,
    /** 触发这次的那句 user（AssistantMsg.id）；解不出来是 "" */
    val replyTo: String = "",
    /** answered：答复（≤ 2000 字已截）；timeout / failed：一句原因 */
    val answer: String? = null,
    /** 答复是超时之后才到、以新消息送回主会话的 */
    val late: Boolean = false,
    /** 迟到答复到达的时间（late 时才有）；endedAt 仍是超时那一刻 */
    val lateAt: String? = null,
    /** 那次命令的结论（done / failed / interrupted / unknown / cancelled）：timeout + late 时分「超时后已答」/「没等到」 */
    val outcome: String? = null,
)

/** activity 宽松解：老 daemon 没这个字段、或不是数组 → 空；单条坏了跳过那条（web activityByThread 同口径，不让整份主助手状态解码失败） */
object LenientActivityList : kotlinx.serialization.KSerializer<List<AssistantActivity>> {
    private val inner = kotlinx.serialization.builtins.ListSerializer(AssistantActivity.serializer())
    override val descriptor = inner.descriptor
    override fun serialize(encoder: kotlinx.serialization.encoding.Encoder, value: List<AssistantActivity>) = inner.serialize(encoder, value)
    override fun deserialize(decoder: kotlinx.serialization.encoding.Decoder): List<AssistantActivity> {
        val json = decoder as? kotlinx.serialization.json.JsonDecoder ?: return inner.deserialize(decoder)
        val arr = json.decodeJsonElement() as? kotlinx.serialization.json.JsonArray ?: return emptyList()
        return arr.mapNotNull { runCatching { json.json.decodeFromJsonElement(AssistantActivity.serializer(), it) }.getOrNull() }
    }
}

@Serializable
data class BreakerIncident(
    val status: String = "",
    val incidentId: String = "",
    val reason: String = "",
    val retryAt: String? = null,
)

@Serializable
data class AssistantState(
    val messages: List<AssistantMsg> = emptyList(),
    val busy: List<String> = emptyList(),
    val orphans: List<String> = emptyList(),
    val resolvedAsks: List<String> = emptyList(),
    /** 已手动收口的卡片：threadKey -> archivedAt ISO；若卡片之后有新回复/新结论则自动复活 */
    val archivedThreads: Map<String, String> = emptyMap(),
    val name: String? = null,
    /** session = 长期会话；simple = 降级到一次性分派；老 daemon 没有 */
    val mode: String? = null,
    /** 「了解情况」记录，最近 50 条，新的在前；老 daemon 没有 = 没问过谁 */
    @Serializable(with = LenientActivityList::class)
    val activity: List<AssistantActivity> = emptyList(),
    val breaker: BreakerIncident? = null,
    val control: AssistantTurnControl? = null,
    val controls: List<AssistantTurnControl> = emptyList(),
)

/** POST /api/assistant/send → {ok, id?, msg}；dispatch-role → {ok, msg, taskId?}；choose → {ok, msg} */
@Serializable
data class AssistantResult(val ok: Boolean = false, val msg: String = "", val id: String? = null, val taskId: String? = null)

/** GET /api/approvals 的一行（契约 ApprovalsResponse）：scope=session 的带 sessionId；hits = 审计里自动放行的次数 */
@Serializable
data class ApprovalRuleView(
    val id: String = "",
    val scope: String = "",
    val sessionId: String? = null,
    val kind: String = "",
    val pattern: String = "",
    val createdAt: String = "",
    val expiresAt: String? = null,
    val hits: Int = 0,
)

@Serializable
data class PlanStep(
    val text: String = "",
    val status: String = "pending", // pending | in_progress | completed
)

@Serializable
data class TokenUsage(
    val input: Long? = null,
    val output: Long? = null,
    val total: Long? = null,
)

@Serializable
data class QueuedView(
    // 撤回按 id 认人（服务端只收 queueId，不收下标）。老 daemon 不带 id → 空串，
    // 这种时候不画撤回钮：撤不了就别摆按钮
    val id: String = "",
    val text: String = "",
    val btw: Boolean = false,
    val images: Int = 0,
)

@Serializable
data class AgentState(
    val messages: List<DevMsg> = emptyList(),
    val turnEnds: List<TurnEnd> = emptyList(),
    val turn: String = "idle", // running | idle
    val alive: Boolean = false,
    val partial: String = "",
    val pending: List<PendingPerm> = emptyList(),
    val backend: String = "claude",
    val providerId: String? = null,
    val control: String = "ownward", // ownward | external | observing
    val queued: List<QueuedView> = emptyList(),
    val plan: List<PlanStep> = emptyList(),
    val tokens: TokenUsage? = null,
    val model: String? = null,
    val effort: String? = null,
    // provider init 帧回报的 slash_commands（输入框 / 补全用）；codex 之类不回报时为空表
    val commands: List<String> = emptyList(),
    val ctxTokens: Long? = null,
    @Serializable(with = EpochMsSerializer::class)
    val lastActivityAt: Long = 0,
    // Runner 不可达时服务端仍回 200 但标 stale——不显示会让人对着过期快照以为 agent 还在干活
    val stale: Boolean = false,
    val errorCode: String? = null,
    val operability: String = "active", // active | read-only（归档/隔离会话禁止输入）
    val resume: ResumeInfo? = null, // 释放输入权后在别的终端续聊的命令（kernel/sessions/contracts.ts）
    // 会话谱系：接力链上每个 Session（含当前）各一条，带原生会话 ID 与恢复命令（kernel/sessions/contracts.ts SessionLineageEntry）
    val lineage: List<SessionLineageEntry> = emptyList(),
    // 带 tail 请求时：messages 前面省掉的条数。下标加上它才是全量里的绝对位置（列表 key 不随窗口滑动）
    val omitted: Int = 0,
    // 会话审批档位（kernel/approval）：ask | never | all-access；老 daemon 不下发 = null（不显示档位）
    val approvalMode: String? = null,
    val fullAccess: Boolean = false,
    val cwd: String = "",
) {
    val hasActiveDeliveryReceipt: Boolean
        get() = messages.any { it.role == "system" && it.name == "delivery-receipt" && it.receipt?.isActive == true }
}

@Serializable
data class ResumeInfo(
    val id: String = "",
    val tool: String = "",
    val cmd: String = "",
)

/** GET /api/usage：各家订阅额度窗口（src/provider-usage.ts）。窗口按各家实际返回：Claude 5h + 周，
 *  Codex 按套餐（Pro 只有周）；label 已是「5h」「周」这种展示用短标签，resetsAt 是标准 ISO */
@Serializable
data class UsageWindow(
    val label: String = "",
    val seconds: Long = 0,
    val percent: Double = 0.0,
    val resetsAt: String? = null,
)

@Serializable
data class ProviderUsage(
    val windows: List<UsageWindow> = emptyList(),
    val plan: String? = null,
    val fetchedAt: String? = null,
)

@Serializable
data class ProvidersUsage(
    val claude: ProviderUsage? = null,
    val codex: ProviderUsage? = null,
) {
    /** 会话是谁的引擎就取谁的额度；codebuddy 之类没有额度源返回 null */
    fun forProvider(providerId: String): ProviderUsage? = when (providerId) {
        "claude" -> claude
        "codex" -> codex
        else -> null
    }
}

@Serializable
data class SessionLineageEntry(
    val sessionId: String = "",
    val providerId: String = "",
    val model: String? = null,
    val effort: String? = null,
    val cwd: String = "",
    val nativeRef: String? = null,
    val resume: ResumeInfo? = null,
    val createdAt: String = "",
    val handedOffAt: String? = null,
    val reason: String? = null,
    val current: Boolean = false,
    val previousRefs: List<PreviousRef> = emptyList(),
)

@Serializable
data class PreviousRef(
    val nativeRef: String = "",
    val resume: ResumeInfo? = null,
)

/** POST /api/dev/control 回执：control 是切换后的租约状态 */
@Serializable
data class ControlResult(
    val ok: Boolean = false,
    val control: String = "",
    val msg: String = "",
)

/**
 * GET /api/cc/sessions：本机全部外部 agent 会话（Claude ~/.claude/projects + Codex ~/.codex/sessions 合并）。
 * id 是稳定引用键（claude "<hashDir>/<uuid>"、codex "cdx:<home>:<id>"），含 "/" 和 ":"——进路由参数必须 Uri.encode。
 * kind 只有 codex 会带；缺省即 claude。
 */
@Serializable
data class ObservedSession(
    val id: String,
    val cwd: String = "",
    val project: String = "",
    val title: String = "",
    val firstUser: String = "",
    @Serializable(with = EpochMsSerializer::class)
    val mtime: Long = 0, // epoch ms
    val active: Boolean = false, // 2 分钟内有写入 = 正被别的端驱动，此时不能接管
    val kind: String? = null,
) {
    val isCodex: Boolean get() = kind == "codex"
    val isAgy: Boolean get() = kind == "agy"
}

/** GET /api/cc/session?id&after：增量页。offset 回传给下一次 after；文件缩小（offset < 上次）= 截断重建，需清空累积 */
@Serializable
data class CcPage(
    val ok: Boolean = true,
    val msg: String = "",
    val messages: List<DevMsg> = emptyList(),
    val offset: Long = 0,
    val truncated: Boolean = false,
)

/** POST /api/cc/adopt-capability：接管凭证（一次性、短时；会话正在被驱动时 409 DEV_SESSION_DISCOVERY_ACTIVE） */
@Serializable
data class AdoptCapability(
    val ok: Boolean = false,
    val adoptToken: String? = null,
    val msg: String = "",
    val errorCode: String? = null,
)

/** GET /api/tasks/{id}/cc-session：terminal 任务底层 Claude 会话 id（还没认领到时 ok=false） */
@Serializable
data class TaskCcSession(
    val ok: Boolean = false,
    val sessionId: String? = null,
    val active: Boolean = false,
    val msg: String = "",
)

@Serializable
data class FeedEntry(
    val id: String? = null,
    val ts: String = "",
    val kind: String = "log", // notify | log
    val source: String = "",
    val text: String = "",
    val detail: String? = null,
    val link: String? = null,
    val route: String? = null,
    val taskId: String? = null,
    val sessionId: String? = null,
    val threadId: String? = null,
    val roomId: String? = null,
    val decisionId: String? = null,
    val channels: List<String> = emptyList(), // 通知发到了哪些渠道（macos / lark …）；log 是空
)

/** 发送图片：裸 base64，无 data: 前缀 */
@Serializable
data class OutImage(
    val media_type: String,
    val data: String,
)

@Serializable
data class OkMsg(
    val ok: Boolean = false,
    val msg: String = "",
)

@Serializable
data class ProjectDir(
    val name: String = "",
    val dir: String = "",
)

// ---- 角色（src/roles.ts + src/role-auto.ts）----

/** 角色：type=project 是项目 Owner / 项目专家，type=lead 是跨项目角色 / 职能负责人；origin=auto 是 Ownward 自动建的，
 *  origin=domain 是领域角色（管没有仓库的那类活，形状上是 type=project，primaryProject 是 vault 里的虚拟项目） */
@Serializable
data class AgentRole(
    val id: String,
    val name: String = "",
    val description: String = "",
    val type: String = "lead",          // lead | project
    val origin: String = "",            // "" = 人建的 | auto | domain
    val status: String = "active",      // active | archived
    val scope: String = "",             // work | private | ""（不分流）
    val primaryProject: String = "",
    val projects: List<String> = emptyList(),
    val dirs: List<String> = emptyList(), // 本机工作目录：派任务时第一个当主目录，其余当附加目录
    val conflict: Boolean = false,      // 同 id 两份 / 同项目两个在岗专家：服务端一概拒绝操作
    val conflictMsg: String = "",
)

/** GET /api/roles。dispatchRole=true 才说明 /api/work 收 role 键——老 daemon 也有这个接口，但给它发 role 会整包 400 */
@Serializable
data class RolesResponse(
    val ok: Boolean = false,
    val roles: List<AgentRole> = emptyList(),
    val dispatchRole: Boolean = false,
    val autoRole: Boolean = false,
)

/** POST /api/roles/resolve：「自动」会落到谁（只读预览，不建任何东西）。
 *  by 往后四个是领域角色带来的，老 daemon 不下发：by="task" = 主目录不是仓库、按任务描述匹配领域角色；
 *  needsTask = 还没写任务描述；candidates = 拿不准，要人从这几个里手选（派发时服务端不替人挑）；why = 匹配上的一句依据 */
@Serializable
data class RoleAutoPick(
    val roleId: String = "",
    val name: String = "",
    val willCreate: Boolean = false,
    val reason: String = "",
    val by: String = "",
    val needsTask: Boolean = false,
    val candidates: List<RoleRefLite> = emptyList(),
    val why: String = "",
)

/** 只带 id 和名字的角色引用（预览里的候选） */
@Serializable
data class RoleRefLite(
    val id: String,
    val name: String = "",
)

/** 跨了 ≥2 个项目且没有角色同时管它们：possible=false 时 reason 说为什么建不成（工作/私人混搭） */
@Serializable
data class RoleCross(
    val possible: Boolean = false,
    val reason: String = "",
    val name: String = "",
    val labels: List<String> = emptyList(),
    val slugs: List<String> = emptyList(),
    val dirs: List<String> = emptyList(),
)

@Serializable
data class RolePreview(
    val ok: Boolean = false,
    val msg: String = "",
    val auto: RoleAutoPick = RoleAutoPick(),
    val cross: RoleCross? = null,
)

/** GET /api/roles/suggestions 的一条：近 90 天同时动过这几个项目、又没有角色同时管它们 */
@Serializable
data class RoleSuggestion(
    val key: String,
    val scope: String = "",
    val slugs: List<String> = emptyList(),
    val labels: List<String> = emptyList(),
    val dirs: List<String> = emptyList(),
    val count: Int = 0,
    val lastAt: String = "",
    val name: String = "",
)

@Serializable
data class RoleSuggestions(
    val ok: Boolean = false,
    val suggestions: List<RoleSuggestion> = emptyList(),
)

/** POST /api/roles/cross 等建角色接口：{ok, msg, role, created} */
@Serializable
data class RoleMutation(
    val ok: Boolean = false,
    val msg: String = "",
    val role: AgentRole? = null,
    val created: Boolean = false,
)

/** GET /api/fs/dirs：目录浏览严格限制在服务端 architecture.allowedRoots 内。 */
@Serializable
data class FsDirEntry(
    val name: String = "",
    val path: String = "",
    val git: Boolean = false,
)

@Serializable
data class FsDirListing(
    val ok: Boolean = false,
    val path: String? = null,
    val parent: String? = null,
    val entries: List<FsDirEntry> = emptyList(),
    val truncated: Boolean = false,
    val msg: String = "",
)

/** GET /api/app/android：daemon 端 data/app/android.json（由 scripts/android-release.sh 写入） */
@Serializable
data class AppRelease(
    val ok: Boolean = false,
    val versionName: String = "",
    val versionCode: Int = 0,
    val notes: String = "",
    val downloadUrl: String = "",
    val sha256: String = "",
    val sizeBytes: Long = 0,
    val minRequiredBuild: Int = 0,
    /** docs/app-guidelines.md §2：带 force_update 或低于 minRequiredBuild 时不给跳过 */
    @kotlinx.serialization.SerialName("force_update") val forceUpdate: Boolean = false,
    /** 仅客户端内部标记：daemon 的 /api/app/android 也处于同一 versionCode，GitHub 直链失败时可安全回退 /app/ownward.apk */
    @kotlinx.serialization.Transient val daemonFallbackAvailable: Boolean = false,
) {
    fun isMandatory(currentCode: Int): Boolean =
        forceUpdate || (minRequiredBuild > 0 && currentCode < minRequiredBuild)
}

// ---- V4 角色主页 / Topic 编排辩论 / Vault 笔记库 / 三元组引擎 / Shift 排班 ----

@Serializable
data class RoleSessionItem(
    val id: String,
    val project: String = "",
    val title: String = "",
    val askTitle: String? = null,
    val roleId: String? = null,
    val roleName: String? = null,
    val kind: String? = null,
    val mode: String = "",
    val backend: String? = null,
    val providerId: String? = null,
    val status: String = "",
    val startedAt: String = "",
    @Serializable(with = EpochMsSerializer::class)
    val lastAt: Long = 0,
    val msgs: Int = 0,
    val last: String = "",
    val archived: Boolean = false,
    val automated: Boolean = false,
)

@Serializable
data class RoleSessionSummary(
    val roleId: String = "",
    val roleName: String = "",
    val total: Int = 0,
    val running: Int = 0,
    val pending: Int = 0,
    @Serializable(with = EpochMsSerializer::class)
    val lastAt: Long = 0,
    val last: String = "",
    val mainTaskId: String? = null,
    val activeTaskId: String? = null,
)

@Serializable
data class RoleSessionsResponse(
    val ok: Boolean = false,
    val items: List<RoleSessionItem> = emptyList(),
    val nextCursor: String? = null,
    val total: Int = 0,
    val independentTotal: Int? = null,
    val roles: List<RoleSessionSummary> = emptyList(),
)

@Serializable
data class RoleMemoryCandidate(
    val id: String = "",
    val text: String = "",
    val evidence: String = "",
    val createdAt: String = "",
)

@Serializable
data class RoleAutoDecision(
    val id: String = "",
    val text: String = "",
    val source: String = "",
    val addedAt: String = "",
)

@Serializable
data class RoleDetailFull(
    val id: String = "",
    val name: String = "",
    val description: String = "",
    val type: String = "",
    val origin: String = "",
    val status: String = "",
    val primaryProject: String = "",
    val projects: List<String> = emptyList(),
    val dirs: List<String> = emptyList(),
    val instructions: String? = null,
    val engine: String? = null,
    val model: String? = null,
    val effort: String? = null,
    val mainTaskId: String? = null,
)

@Serializable
data class RoleDetailResponse(
    val ok: Boolean = false,
    val msg: String = "",
    val role: RoleDetailFull? = null,
    val candidates: List<RoleMemoryCandidate> = emptyList(),
    val projectCandidates: List<RoleMemoryCandidate> = emptyList(),
    val autoDecisions: List<RoleAutoDecision> = emptyList(),
)

@Serializable
data class DebateView(
    val id: String = "",
    val question: String = "",
    val verdict: String = "proceed",
    val criticEngine: String = "",
    val risks: List<String> = emptyList(),
    val improvements: List<String> = emptyList(),
    val finalPlan: String = "",
    val at: String = "",
)

@Serializable
data class VerificationView(
    val taskId: String = "",
    val passed: Boolean = false,
    val gitClean: Boolean = false,
    val commitsAhead: Int = 0,
    val changedFiles: Int = 0,
    val notes: List<String> = emptyList(),
    val verifiedAt: String = "",
)

@Serializable
data class TopicView(
    val id: String = "",
    val title: String = "",
    val goal: String = "",
    val status: String = "open",
    val masterTaskId: String = "",
    val masterRoleId: String? = null,
    val workerTaskIds: List<String> = emptyList(),
    val summary: String? = null,
    val debates: List<DebateView> = emptyList(),
    val verifications: List<VerificationView> = emptyList(),
    val updatedAt: String = "",
)

@Serializable
data class TopicsResponse(
    val ok: Boolean = false,
    val topics: List<TopicView> = emptyList(),
)

data class VaultNoteFile(
    val path: String,
    val name: String,
    val dir: String,
    val mtime: Long,
) {
    val relPath: String get() = if (dir.isEmpty()) name else "$dir/$name"
}

@Serializable
data class VaultLineHit(
    val line: Int = 0,
    val text: String = "",
)

@Serializable
data class VaultSearchHit(
    val path: String = "",
    val name: String = "",
    val dir: String = "",
    @Serializable(with = EpochMsSerializer::class)
    val mtime: Long = 0,
    val matches: List<VaultLineHit> = emptyList(),
)

@Serializable
data class VaultSearchResponse(
    val ok: Boolean = false,
    val msg: String = "",
    val hits: List<VaultSearchHit> = emptyList(),
    val total: Int = 0,
    val truncated: Boolean = false,
)

@Serializable
data class VaultFileResponse(
    val ok: Boolean = false,
    val msg: String = "",
    val text: String = "",
    @Serializable(with = EpochMsSerializer::class)
    val mtime: Long = 0,
)

@Serializable
data class VaultRecentRef(
    val path: String = "",
    val at: String = "",
)

@Serializable
data class VaultPrefsResponse(
    val ok: Boolean = false,
    val msg: String = "",
    val recent: List<VaultRecentRef> = emptyList(),
    val pinned: List<String> = emptyList(),
)

@Serializable
data class VaultSaveResponse(
    val ok: Boolean = false,
    val msg: String = "",
    @Serializable(with = EpochMsSerializer::class)
    val mtime: Long = 0,
    val code: String? = null,
)

@Serializable
data class ActiveEngineSpec(
    val provider: String = "",
    val model: String = "",
    val effort: String = "",
) : java.io.Serializable

@Serializable
data class ResolvedEngineSpec(
    val provider: String = "claude",
    val model: String = "",
    val effort: String? = null,
    val source: String = "fallback",
    val degradedNote: String? = null,
)

@Serializable
data class ActiveEngineResponse(
    val ok: Boolean = false,
    val msg: String = "",
    val activeEngine: ActiveEngineSpec = ActiveEngineSpec(),
    val resolved: ResolvedEngineSpec = ResolvedEngineSpec(),
)

@Serializable
data class ShiftScheduleSpec(
    val kind: String = "cron",
    val at: String? = null,
    @Serializable(with = NullableEpochMsSerializer::class)
    val everyMs: Long? = null,
    val expr: String? = null,
    val tz: String? = null,
)

@Serializable
data class ShiftRuntimeStateSpec(
    @Serializable(with = NullableEpochMsSerializer::class)
    val nextRunAtMs: Long? = null,
    @Serializable(with = NullableEpochMsSerializer::class)
    val runningAtMs: Long? = null,
    val runningTaskId: String? = null,
    @Serializable(with = NullableEpochMsSerializer::class)
    val lastRunAtMs: Long? = null,
    val lastStatus: String? = null,
    val lastError: String? = null,
    val consecutiveErrors: Int = 0,
)

@Serializable
data class ShiftRunLogSpec(
    val runAt: String = "",
    val scheduledFor: String = "",
    val endedAt: String? = null,
    val manual: Boolean = false,
    val taskId: String? = null,
    val status: String = "ok",
    val summary: String? = null,
    val error: String? = null,
)

@Serializable
data class ShiftLatestDraft(
    val jobId: String = "",
    val date: String = "",
    val title: String = "",
    val status: String = "pending",
    val docUrl: String? = null,
)

@Serializable
data class ShiftJobItem(
    val id: String = "",
    val name: String = "",
    val enabled: Boolean = true,
    val schedule: ShiftScheduleSpec = ShiftScheduleSpec(),
    val prompt: String = "",
    val roleId: String? = null,
    val roleName: String? = null,
    val engine: String? = null,
    val model: String? = null,
    val state: ShiftRuntimeStateSpec = ShiftRuntimeStateSpec(),
    val recentRuns: List<ShiftRunLogSpec> = emptyList(),
    val latestDraft: ShiftLatestDraft? = null,
)

@Serializable
data class ShiftsListResponse(
    val ok: Boolean = false,
    val shifts: List<ShiftJobItem> = emptyList(),
)

@Serializable
data class ShiftMutationResponse(
    val ok: Boolean = false,
    val msg: String = "",
    val shift: ShiftJobItem? = null,
)

@Serializable
data class ReportDraftSummary(
    val id: String = "",
    val jobId: String = "",
    val date: String = "",
    val title: String = "",
    val roleId: String? = null,
    val roleName: String? = null,
    val status: String = "pending",
    val diffSummary: String = "",
    val preview: String = "",
    val docUrl: String? = null,
    val sourceTaskId: String? = null,
    val writeTaskId: String? = null,
    val lastError: String? = null,
    val updatedAt: String = "",
)

@Serializable
data class ReportDraftDetail(
    val id: String = "",
    val jobId: String = "",
    val date: String = "",
    val title: String = "",
    val roleId: String? = null,
    val roleName: String? = null,
    val status: String = "pending",
    val diffSummary: String = "",
    val preview: String = "",
    val docUrl: String? = null,
    val sourceTaskId: String? = null,
    val writeTaskId: String? = null,
    val lastError: String? = null,
    val updatedAt: String = "",
    val content: String = "",
    val filePath: String = "",
)

@Serializable
data class ReportDraftsListResponse(
    val ok: Boolean = false,
    val drafts: List<ReportDraftSummary> = emptyList(),
)

@Serializable
data class ReportDraftDetailResponse(
    val ok: Boolean = false,
    val msg: String = "",
    val draft: ReportDraftDetail? = null,
)

@Serializable
data class ReportDraftActionResponse(
    val ok: Boolean = false,
    val msg: String = "",
    val taskId: String? = null,
)

@Serializable
data class RepoPr(
    val number: Int = 0,
    val state: String = "",
    val url: String = "",
    val isDraft: Boolean = false,
    val title: String = "",
)

@Serializable
data class RepoStatus(
    val branch: String = "",
    val dirty: Int = 0,
    val ahead: Int = 0,
    val behind: Int = 0,
    val statusShort: String = "",
    val diffStat: String = "",
    val recentLog: String = "",
    val isWorktree: Boolean = false,
    val gitOk: Boolean = true,
    val upstream: Boolean = true,
    val pr: RepoPr? = null,
)

@Serializable
data class RepoDiffResponse(
    val ok: Boolean = false,
    val text: String = "",
    val msg: String = "",
    val truncated: Boolean = false,
)

@Serializable
data class TurnFile(
    val path: String = "",
    val add: Int = 0,
    val del: Int = 0,
    val status: String = "",
)

@Serializable
data class TurnSummary(
    val n: Int = 0,
    val commandId: String = "",
    val startedAt: String = "",
    val endedAt: String? = null,
    val files: List<TurnFile> = emptyList(),
    val add: Int = 0,
    val del: Int = 0,
    val complete: Boolean = false,
    val unavailable: String? = null,
)

@Serializable
data class RepoTurnsResponse(
    val ok: Boolean = false,
    val turns: List<TurnSummary> = emptyList(),
    val msg: String = "",
)

// ---- 资料库 · HTML 分享管理（src/share.ts；GET/PATCH/DELETE /api/shares） ----

@Serializable
data class ShareSource(
    val taskId: String? = null,
    val sessionId: String? = null,
    val threadId: String? = null,
    val roleId: String? = null,
    val roleName: String? = null,
)

@Serializable
data class ShareRevisionItem(
    val revision: Int = 1,
    val archivedAt: String = "",
    val createdAt: String = "",
    val bytes: Long = 0,
    val isDir: Boolean = false,
    val title: String? = null,
    val summary: String? = null,
    val changeNote: String? = null,
    val restoredFromRevision: Int? = null,
)

@Serializable
data class ShareAdminItem(
    val id: String = "",
    val token: String = "",
    val title: String = "",
    val summary: String = "",
    val slug: String = "",
    val visibility: String = "private",   // private | passcode | link
    val visibilityLabel: String = "",
    val url: String = "",
    val path: String = "",
    val previewPath: String = "",
    val isDir: Boolean = false,
    val hasPasscode: Boolean = false,
    val passcode: String? = null,
    val passcodeVersion: Int = 0,
    val source: ShareSource? = null,
    val roleId: String? = null,
    val taskId: String? = null,
    val createdAt: String = "",
    val updatedAt: String? = null,
    val expiresAt: String? = null,
    val expired: Boolean = false,
    val bytes: Long = 0,
    val storageBytes: Long? = null,
    val revision: Int? = null,
    val changeNote: String? = null,
    val restoredFromRevision: Int? = null,
    val revisions: List<ShareRevisionItem> = emptyList(),
)

@Serializable
data class ShareListCounts(
    val total: Int = 0,
    val active: Int = 0,
    val expired: Int = 0,
    @kotlinx.serialization.SerialName("private") val privateCount: Int = 0,
    val passcode: Int = 0,
    val link: Int = 0,
)

@Serializable
data class SharesListResponse(
    val ok: Boolean = false,
    val shares: List<ShareAdminItem> = emptyList(),
    val counts: ShareListCounts? = null,
)

@Serializable
data class ShareUpdateResponse(
    val ok: Boolean = false,
    val msg: String = "",
    val share: ShareAdminItem? = null,
    val generatedPasscode: Boolean? = null,
)

@Serializable
data class ShareRollbackResponse(
    val ok: Boolean = false,
    val msg: String = "",
    val share: ShareAdminItem? = null,
    val rolledBackTo: Int? = null,
    val revision: Int? = null,
)

@Serializable
data class ShareBatchDeleteResponse(
    val ok: Boolean = false,
    val msg: String = "",
    val deletedIds: List<String> = emptyList(),
    val notFoundIds: List<String> = emptyList(),
    val freedBytes: Long = 0,
)
