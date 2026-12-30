package ai.ownward.app.data

import ai.ownward.app.ui.tr
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.sync.Mutex
import kotlinx.serialization.json.*
import java.util.concurrent.atomic.AtomicLong

data class CodexFastState(
    val loaded: Boolean = false,
    val preference: String = "auto",
    val effective: String? = null,
    val cli: String? = null,
    val source: String? = null,
    val defaultModel: String = "",
    val models: Map<String, Boolean> = emptyMap(),
    val saving: Boolean = false,
    val error: String? = null,
) {
    val on get() = effective == "priority"
    fun canToggle(model: String) = loaded && !saving && (on || models[model.ifBlank { defaultModel }] == true)
    // 默认引擎尚未读到时可能实际落到 Codex，也要等这次配置写入完成。
    fun blocksSend(provider: String?) = saving && (provider.isNullOrBlank() || provider == "codex")
}

private fun JsonObject.string(key: String) = (get(key) as? JsonPrimitive)?.contentOrNull
private fun tier(value: String?) = value?.takeIf { it == "priority" || it == "default" }
internal fun parseCodexFast(raw: JsonObject): CodexFastState {
    val codex = raw["codex"] as? JsonObject ?: return CodexFastState()
    val info = codex["serviceTier"] as? JsonObject ?: return CodexFastState()
    val models = (codex["models"] as? JsonArray).orEmpty().mapNotNull { it as? JsonObject }
    val model = codex.string("defaultModel").orEmpty().ifBlank {
        (codex["cliDefault"] as? JsonObject)?.string("model").orEmpty().ifBlank { models.firstOrNull()?.string("slug").orEmpty() }
    }
    return CodexFastState(true, tier(info.string("preference")) ?: "auto", tier(info.string("effective")),
        tier(info.string("cli")), info.string("source"), model,
        models.filter { it.containsKey("fast") }.mapNotNull { entry ->
            entry.string("slug")?.let { it to (entry["fast"] is JsonObject) }
        }.toMap())
}

internal fun fastPreference(snapshot: JsonObject): String? {
    val providers = (snapshot["effective"] as? JsonObject)?.get("providers") as? JsonObject
    return ((providers?.get("codex") as? JsonObject)?.string("serviceTier"))?.takeIf { it in listOf("auto", "priority", "default") }
}

// 每个连接实例独占状态；关闭连接与保存成功都使更早的读取失效。
class CodexFastStore internal constructor(
    private val catalog: suspend () -> JsonObject,
    private val settings: suspend () -> JsonObject,
    private val apply: suspend (JsonObject) -> JsonObject,
) {
    private val mutable = MutableStateFlow(CodexFastState())
    val state = mutable.asStateFlow()
    private val writes = Mutex()
    private val stateLock = Any()
    private val generation = AtomicLong()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    @Volatile private var closed = false

    fun close() {
        synchronized(stateLock) { closed = true; generation.incrementAndGet(); mutable.value = CodexFastState() }
        scope.cancel()
    }

    // 页面离开只停止等待提示，不能取消已提交的配置写入及回读确认。
    // undispatched 在点击回调内先立起 saving，避免后台调度前抢先发送。
    fun startToggle(model: String) = scope.async(start = CoroutineStart.UNDISPATCHED) { toggle(model) }

    fun dismissError(message: String) {
        synchronized(stateLock) {
            if (mutable.value.error == message) mutable.value = mutable.value.copy(error = null)
        }
    }

    suspend fun refresh() {
        val request = synchronized(stateLock) {
            if (closed || mutable.value.saving) return
            generation.incrementAndGet()
        }
        try {
            val next = parseCodexFast(catalog())
            synchronized(stateLock) {
                if (!closed && generation.get() == request) mutable.value = next.copy(error = mutable.value.error)
            }
        } catch (e: Exception) { if (e is CancellationException) throw e }
    }

    suspend fun toggle(model: String): String? {
        if (closed || !writes.tryLock()) return null
        val before: CodexFastState
        val request: Long
        synchronized(stateLock) {
            before = mutable.value
            if (closed || !before.canToggle(model)) { writes.unlock(); return null }
            request = generation.incrementAndGet()
            mutable.value = before.copy(saving = true, error = null)
        }
        val next = if (before.on) "default" else "priority"
        var failure: String? = null
        try {
            val current = settings()
            check(!closed && generation.get() == request) { tr("连接已切换", "Connection changed") }
            check(fastPreference(current) == before.preference) { tr("Fast 设置已在别处更新，请重试", "Fast changed elsewhere; try again") }
            val digest = current.string("sourceDigest")?.takeIf { it.isNotBlank() }
                ?: error(tr("生效配置读不到", "Could not read current settings"))
            val result = apply(buildJsonObject {
                put("sourceDigest", digest)
                put("patches", buildJsonArray { add(buildJsonObject {
                    put("op", "set"); put("path", "/providers/codex/serviceTier"); put("value", next)
                }) })
            })
            check((result["ok"] as? JsonPrimitive)?.booleanOrNull != false) { tr("保存 Fast 失败", "Could not save Fast") }
            val confirmed = result["snapshot"] as? JsonObject ?: settings()
            check(!confirmed.string("sourceDigest").isNullOrBlank() && fastPreference(confirmed) == next) {
                tr("无法确认 Fast 设置，请重试", "Could not confirm Fast; try again")
            }
            synchronized(stateLock) {
                if (!closed && generation.get() == request) {
                    mutable.value = before.copy(preference = next, effective = next, source = "ownward", saving = true, error = null)
                }
            }
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            failure = e.message ?: tr("保存 Fast 失败", "Could not save Fast")
        } finally {
            synchronized(stateLock) {
                if (!closed) mutable.value = mutable.value.copy(saving = false, error = failure)
            }
            writes.unlock()
        }
        if (failure != null && !closed) refresh()
        return if (closed) null else failure
    }
}
