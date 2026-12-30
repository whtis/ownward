package ai.ownward.app.ui

import ai.ownward.app.data.ActiveEngineSpec
import ai.ownward.app.data.AgentState
import ai.ownward.app.data.HostInfoKind
import ai.ownward.app.data.OwnwardClient
import ai.ownward.app.data.ProviderUsage
import ai.ownward.app.data.ProvidersUsage
import ai.ownward.app.data.RoleDetailFull
import ai.ownward.app.data.StateSnapshot
import ai.ownward.app.data.UsageWindow
import ai.ownward.app.ui.theme.ownwardColors
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.KeyboardArrowUp
import androidx.compose.material.icons.outlined.Speed
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import java.time.Instant

// agentProvider 为旧版引擎选择器保留了 Claude 兜底，账号读数必须使用后端明确返回的引擎。
internal fun AgentState.quotaEngine(): ActiveEngineSpec? {
    if (quotaUnavailable || stale) return null
    val provider = providerId?.ifBlank { null } ?: backend.ifBlank { return null }
    return ActiveEngineSpec(provider, model.orEmpty())
}

internal fun StateSnapshot.roleDefault(role: RoleDetailFull?): ActiveEngineSpec? {
    activeEngine?.takeIf { it.provider.isNotBlank() }?.let { return it }
    if (role == null) return null
    // 新版 daemon 已处理 CLI 是否可用以及自动降级。旧版才读原始角色配置。
    role.draftEngine?.takeIf { it.provider.isNotBlank() }?.let { return it }
    role.engine?.takeIf { it.isNotBlank() }?.let { return ActiveEngineSpec(it, role.model.orEmpty(), role.effort.orEmpty()) }
    val defaults = dispatchDefaults
    val p = defaults.provider?.takeIf { it.isNotBlank() } ?: return null
    return ActiveEngineSpec(p, defaults.model.orEmpty(), defaults.effort.orEmpty())
}

internal val ActiveEngineSpec.pickerLabel: String?
    get() = listOf(model.ifBlank { provider }, effort).filter { it.isNotBlank() }.joinToString(" · ").ifBlank { null }

private fun agyGroup(model: String): String? = when (model.trim().lowercase().substringBefore('-').substringBefore(' ')) {
    "gemini" -> "Gemini"
    "claude", "gpt" -> "Claude/GPT"
    else -> null
}

private fun UsageWindow.resetMs(): Long? = resetsAt?.let { runCatching { Instant.parse(it).toEpochMilli() }.getOrNull() }

internal fun UsageWindow.windowText(): String {
    val label = when {
        seconds == 604800L -> tr("周", "Week")
        seconds > 0 && seconds % 86400L == 0L -> tr("${seconds / 86400}天", "${seconds / 86400}d")
        else -> label
    }
    val value = checkNotNull(percent)
    val pct = when {
        value > 0 && value < 1 -> "<1"
        value > 99 && value < 100 -> ">99"
        else -> Math.round(value).toString()
    }
    return "$label $pct%"
}

internal fun validWindows(usage: ProviderUsage?, agy: Boolean, now: Long): List<UsageWindow> {
    if (agy && usage?.status != "ok") return emptyList()
    return usage?.windows.orEmpty().filter { w ->
        w.label.isNotBlank() && (w.percent ?: -1.0) in 0.0..100.0 &&
            (w.resetsAt == null || (w.resetMs() ?: 0) > now) &&
            if (agy) (w.group == "Gemini" || w.group == "Claude/GPT") && (w.seconds == 604800L || w.seconds == 18000L)
            else w.group == null
    }
}

data class ComposerQuota(
    val engine: String,
    val summary: String,
    val usage: ProviderUsage?,
    val notice: String?,
    val timezone: String? = null,
    val providerId: String = "",
    val quotaGuidePage: String? = null,
    val client: OwnwardClient? = null,
)

internal fun quotaReading(engine: ActiveEngineSpec, data: ProvidersUsage?, now: Long, verifiedSession: Boolean = false): ComposerQuota? {
    // 只有 /api/dev/messages 核对过会话账号。新建和助手预览不能借用其他 CODEX_HOME 的额度。
    if (engine.provider == "codex" && data?.codex?.nonDefaultAccount == true && !verifiedSession) return null
    val name = when (engine.provider) {
        "claude" -> "Claude"
        "codex" -> "Codex"
        "agy" -> "AGY"
        else -> return null
    }
    val agy = engine.provider == "agy"
    val usage = data?.takeIf { it.ok }?.forProvider(engine.provider)
    val windows = validWindows(usage, agy, now)
    val group = if (agy) agyGroup(engine.model) else null
    val selected = windows.filter { it.group == group }
    val notice = when {
        data == null -> tr("加载中…", "Loading…")
        !data.ok -> tr("额度刷新失败", "Quota refresh failed")
        agy && windows.isEmpty() -> agyUsageLabel(usage, now)
        agy && group == null -> tr("模型组额度", "Group quotas")
        selected.isEmpty() -> tr("暂无额度数据", "No quota data")
        else -> null
    }
    val label = listOfNotNull(name, group).joinToString(" ")
    val value = notice ?: (tr("已用 ", "Used ") + selected.joinToString(" · ") { it.windowText() })
    val guideFlag = data?.takeIf { it.ok }?.quotaGuidePage
    return ComposerQuota(name, "$label $value", usage?.copy(windows = windows), notice, providerId = engine.provider, quotaGuidePage = guideFlag)
}

// 输入框和任务面板共用同一快照。仅当前页面在前台时读，切引擎后旧请求不会覆盖新读数。
@Composable
internal fun rememberQuota(
    client: OwnwardClient,
    engine: ActiveEngineSpec?,
    timezone: String?,
    verifiedSession: Boolean = false,
): ComposerQuota? {
    val provider = engine?.provider ?: return null
    if (provider != "codex" && provider != "claude" && provider != "agy") return null
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    var data by remember(client, provider) { mutableStateOf<ProvidersUsage?>(null) }
    var now by remember { mutableStateOf(System.currentTimeMillis()) }
    LaunchedEffect(client, provider, lifecycle) {
        lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            try {
                while (true) {
                    data = try {
                        if (provider == "agy") client.agyUsage() else client.usage()
                    } catch (e: CancellationException) {
                        throw e
                    } catch (_: Exception) {
                        ProvidersUsage(ok = false)
                    }
                    now = System.currentTimeMillis()
                    delay(60_000L)
                }
            } finally {
                data = null
            }
        }
    }
    val quota = remember(data, engine, now, timezone, verifiedSession, client) {
        quotaReading(engine, data, now, verifiedSession)?.copy(timezone = timezone, client = client)
    }
    // 重置发生在两次查询之间时及时撤下该窗口，不提前查询上游。
    val reset = quota?.usage?.windows?.mapNotNull { it.resetMs() }?.minOrNull()
    LaunchedEffect(reset) {
        if (reset != null) {
            delay((reset - System.currentTimeMillis()).coerceAtLeast(1))
            now = maxOf(reset, System.currentTimeMillis())
        }
    }
    return quota
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun QuotaButton(quota: ComposerQuota, modifier: Modifier = Modifier) {
    var open by remember(quota.engine) { mutableStateOf(false) }
    val title = if (quota.engine == "AGY") tr("AGY 模型组额度", "AGY group quotas")
        else tr("${quota.engine} 账号额度", "${quota.engine} account quota")
    Row(
        modifier.clickable(role = Role.Button, onClickLabel = title) { open = true }
            .heightIn(min = 44.dp).padding(horizontal = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Icon(Icons.Outlined.Speed, null, modifier = Modifier.size(16.dp), tint = ownwardColors.TextDim)
        Text(quota.summary, style = MaterialTheme.typography.labelSmall, color = ownwardColors.TextDim,
            modifier = Modifier.weight(1f, fill = false), maxLines = 2, overflow = TextOverflow.Ellipsis)
        Icon(Icons.Filled.KeyboardArrowUp, null, modifier = Modifier.size(16.dp), tint = ownwardColors.TextDim)
    }
    if (!open) return
    val sheetScope = rememberCoroutineScope()
    val guideClient = quota.client?.takeIf { quota.quotaGuidePage == "v1" && it.allowsDraftModelPage }
    LaunchedEffect(guideClient) {
        if (guideClient != null) HostWebViewRuntime.prewarmAsync(sheetScope)
    }
    ModalBottomSheet(onDismissRequest = { open = false }, sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)) {
        Column(
            Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).navigationBarsPadding().padding(horizontal = 20.dp, vertical = 16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Text(title, style = MaterialTheme.typography.titleMedium, modifier = Modifier.weight(1f))
                if (guideClient != null && quota.providerId.isNotEmpty()) {
                    HostInfoDialogButton(
                        client = guideClient,
                        kind = HostInfoKind.QUOTA_GUIDE,
                        provider = quota.providerId,
                        buttonLabel = tr("额度说明", "Quota guide"),
                        dialogTitle = tr("额度说明", "Quota guide"),
                    )
                }
            }
            val windows = quota.usage?.windows.orEmpty()
            if (windows.isEmpty()) Text(quota.notice.orEmpty(), color = ownwardColors.TextDim)
            windows.groupBy { it.group }.forEach { (group, rows) ->
                if (group != null) Text(group, style = MaterialTheme.typography.titleSmall)
                rows.forEach { w ->
                    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                            Text(tr("已用 ", "Used ") + w.windowText(), style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.Medium)
                            Spacer(Modifier.weight(1f))
                            val reset = itemHeadSub(null, "", w.resetsAt, quota.timezone)
                            if (reset.isNotEmpty()) Text(tr("$reset 重置", "Resets $reset"), style = MaterialTheme.typography.bodySmall, color = ownwardColors.TextDim)
                        }
                        LinearProgressIndicator(
                            progress = { (checkNotNull(w.percent) / 100).toFloat() },
                            modifier = Modifier.fillMaxWidth(), color = ownwardColors.TextDim, trackColor = ownwardColors.OutlineFaint,
                        )
                    }
                }
            }
            val updated = itemHeadSub(null, "", quota.usage?.fetchedAt, quota.timezone)
            if (updated.isNotEmpty()) Text(tr("服务端读取于 $updated", "Last checked by server at $updated"),
                style = MaterialTheme.typography.bodySmall, color = ownwardColors.TextDim)
        }
    }
}
