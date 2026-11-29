package ai.ownward.app.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Check
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import ai.ownward.app.data.ActiveEngineResponse
import ai.ownward.app.data.AgentState
import ai.ownward.app.data.OwnwardClient
import ai.ownward.app.ui.theme.ownwardColors
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull

sealed class EngineSheetMode {
    data class GlobalDefault(
        val current: ActiveEngineResponse?,
        val onApplied: (ActiveEngineResponse) -> Unit,
    ) : EngineSheetMode()

    data class Session(
        val taskId: String,
        val state: AgentState,
        val onApplied: () -> Unit,
    ) : EngineSheetMode()
}

fun globalEnginePillLabel(active: ActiveEngineResponse?): String {
    if (active == null) return tr("派发默认", "Default")
    val p = active.activeEngine.provider
    if (p.isEmpty()) return tr("派发默认 · 跟随角色", "Default · Auto")
    val m = active.activeEngine.model.ifEmpty { p }
    return tr("派发默认 · $m", "Default · $m")
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun EngineTupleSheet(
    client: OwnwardClient,
    mode: EngineSheetMode,
    onDismiss: () -> Unit,
) {
    val isGlobal = mode is EngineSheetMode.GlobalDefault
    val sessionState = (mode as? EngineSheetMode.Session)?.state
    val currentSessionProvider = sessionState?.let(::agentProvider) ?: "claude"

    var provider by remember {
        mutableStateOf(
            when (mode) {
                is EngineSheetMode.GlobalDefault -> mode.current?.activeEngine?.provider.orEmpty()
                is EngineSheetMode.Session -> agentProvider(mode.state)
            }
        )
    }
    var model by remember {
        mutableStateOf(
            when (mode) {
                is EngineSheetMode.GlobalDefault -> mode.current?.activeEngine?.model.orEmpty()
                is EngineSheetMode.Session -> mode.state.model.orEmpty()
            }
        )
    }
    var effort by remember {
        mutableStateOf(
            when (mode) {
                is EngineSheetMode.GlobalDefault -> mode.current?.activeEngine?.effort.orEmpty()
                is EngineSheetMode.Session -> mode.state.effort.orEmpty()
            }
        )
    }
    var resolvedFallbackLabel by remember {
        mutableStateOf(
            (mode as? EngineSheetMode.GlobalDefault)?.current?.resolved?.let { r ->
                listOf(r.provider, r.model).filter { it.isNotEmpty() }.joinToString(" · ")
            }.orEmpty()
        )
    }
    var catalogModels by remember { mutableStateOf<Map<String, List<String>>>(emptyMap()) }
    var catalogEfforts by remember { mutableStateOf<Map<String, List<String>>>(emptyMap()) }
    var codexEffortsByModel by remember { mutableStateOf<Map<String, List<String>>>(emptyMap()) }
    var agyEffortsByModel by remember { mutableStateOf<Map<String, List<String>>>(emptyMap()) }
    var enabledProviders by remember { mutableStateOf<Map<String, Boolean>>(emptyMap()) }
    var saving by remember { mutableStateOf(false) }
    var confirmUnknown by remember { mutableStateOf(false) }
    var errorMsg by remember { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()

    LaunchedEffect(Unit) {
        if (mode is EngineSheetMode.GlobalDefault && mode.current == null) {
            runCatching { client.activeEngine() }.getOrNull()?.takeIf { it.ok }?.let { fresh ->
                provider = fresh.activeEngine.provider
                model = fresh.activeEngine.model
                effort = fresh.activeEngine.effort
                resolvedFallbackLabel = listOf(fresh.resolved.provider, fresh.resolved.model).filter { it.isNotEmpty() }.joinToString(" · ")
            }
        }
        runCatching { client.providerCatalogRaw() }.getOrNull()?.let { root ->
            val enMap = mutableMapOf<String, Boolean>()
            (root["enabled"] as? JsonObject)?.forEach { (k, v) ->
                (v as? JsonPrimitive)?.booleanOrNull?.let { enMap[k] = it }
            }
            enabledProviders = enMap

            val mMap = mutableMapOf<String, List<String>>()
            val eMap = mutableMapOf<String, List<String>>()
            val agyMap = mutableMapOf<String, List<String>>()
            for (p in listOf("claude", "codebuddy", "agy")) {
                val sec = root[p] as? JsonObject ?: continue
                (sec["models"] as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.content?.takeIf(String::isNotEmpty) }
                    ?.takeIf { it.isNotEmpty() }?.let { mMap[p] = it }
                (sec["efforts"] as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.content?.takeIf(String::isNotEmpty) }
                    ?.takeIf { it.isNotEmpty() }?.let { eMap[p] = it }
                if (p == "agy") {
                    (sec["modelEfforts"] as? JsonObject)?.forEach { (mKey, arrVal) ->
                        (arrVal as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.content }?.let { agyMap[mKey] = it }
                    }
                }
            }
            val cdxMap = mutableMapOf<String, List<String>>()
            val cdxModels = (root["codex"] as? JsonObject)?.get("models") as? JsonArray
            val slugs = mutableListOf<String>()
            cdxModels?.forEach { item ->
                val obj = item as? JsonObject ?: return@forEach
                val slug = (obj["slug"] as? JsonPrimitive)?.content?.takeIf(String::isNotEmpty) ?: return@forEach
                slugs += slug
                (obj["efforts"] as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.content }?.let { cdxMap[slug] = it }
            }
            if (slugs.isNotEmpty()) mMap["codex"] = slugs
            catalogModels = mMap
            catalogEfforts = eMap
            codexEffortsByModel = cdxMap
            agyEffortsByModel = agyMap
        }
    }

    fun modelsFor(p: String): List<String> {
        if (p.isEmpty()) return emptyList()
        val dyn = catalogModels[p].orEmpty()
        val fb = workProviderModels(p, catalogModels)
        return (dyn + fb).filter { it.isNotEmpty() }.distinct()
    }

    fun effortsFor(p: String, m: String): List<String> {
        if (p.isEmpty()) return emptyList()
        if (p == "codex") {
            val effM = m.ifEmpty { workProviderDefaultModel("codex") }
            return codexEffortsByModel[effM]?.takeIf { it.isNotEmpty() } ?: workProviderEfforts("codex", effM)
        }
        if (p == "agy" && m.isNotEmpty()) {
            agyEffortsByModel[m]?.takeIf { it.isNotEmpty() }?.let { return it }
        }
        return catalogEfforts[p]?.takeIf { it.isNotEmpty() } ?: workProviderEfforts(p, m)
    }

    val allowEmptyModelEffort = isGlobal || provider == currentSessionProvider
    val blockReason = sessionState?.let(::handoffBlockReason)
    val isNoop = when (mode) {
        is EngineSheetMode.GlobalDefault -> {
            val cur = mode.current
            cur != null && cur.activeEngine.provider == provider
                && cur.activeEngine.model == (if (provider.isEmpty()) "" else model)
                && cur.activeEngine.effort == (if (provider.isEmpty()) "" else effort)
        }
        is EngineSheetMode.Session -> sessionConfigIsNoop(
            currentSessionProvider, mode.state.model.orEmpty(), mode.state.effort.orEmpty(),
            provider, model, effort,
        )
    }

    val providerChoices = buildList {
        if (isGlobal) add("" to tr("跟随角色", "Auto"))
        for ((k, lbl) in listOf("agy" to "AGY", "claude" to "Claude", "codex" to "Codex")) {
            if (enabledProviders[k] != false || provider == k || (!isGlobal && currentSessionProvider == k)) {
                add(k to lbl)
            }
        }
        if (enabledProviders["codebuddy"] == true || provider == "codebuddy" || (!isGlobal && currentSessionProvider == "codebuddy")) {
            add("codebuddy" to "CodeBuddy")
        }
    }

    fun selectProvider(next: String) {
        confirmUnknown = false
        errorMsg = null
        provider = next
        if (next.isEmpty() || isGlobal) {
            model = ""
            effort = ""
        } else if (next == currentSessionProvider && sessionState != null) {
            model = sessionState.model.orEmpty()
            effort = sessionState.effort.orEmpty()
        } else {
            val mList = modelsFor(next)
            val defM = workProviderHandoffModel(next)
            model = if (defM in mList) defM else (mList.firstOrNull() ?: defM)
            val eList = effortsFor(next, model)
            effort = if ("medium" in eList) "medium" else (eList.firstOrNull() ?: "medium")
        }
    }

    fun applySelection() {
        if (saving) return
        saving = true
        errorMsg = null
        scope.launch {
            try {
                when (mode) {
                    is EngineSheetMode.GlobalDefault -> {
                        val res = client.setActiveEngine(
                            provider = provider,
                            model = if (provider.isEmpty()) "" else model,
                            effort = if (provider.isEmpty()) "" else effort,
                        )
                        if (!res.ok) {
                            errorMsg = res.msg.ifBlank { tr("保存失败", "Failed to save") }
                        } else {
                            mode.onApplied(res)
                            onDismiss()
                        }
                    }
                    is EngineSheetMode.Session -> {
                        val effM = if (!allowEmptyModelEffort && model.isEmpty()) workProviderHandoffModel(provider) else model
                        val effE = if (!allowEmptyModelEffort && effort.isEmpty()) workProviderDefaultEffort(provider, effM) else effort
                        client.devHandoff(
                            id = mode.taskId,
                            providerId = provider,
                            confirmUnknownOutcome = confirmUnknown,
                            model = effM,
                            effort = effE,
                            reason = if (provider == currentSessionProvider) "manual-reconfigure" else "manual-handoff",
                        )
                        confirmUnknown = false
                        mode.onApplied()
                        onDismiss()
                    }
                }
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                if (needsUnknownHandoffConfirmation(e)) {
                    confirmUnknown = true
                } else {
                    confirmUnknown = false
                    errorMsg = e.message ?: tr("操作失败", "Action failed")
                }
            } finally {
                saving = false
            }
        }
    }

    ModalBottomSheet(onDismissRequest = onDismiss) {
        Column(
            Modifier
                .fillMaxWidth()
                .navigationBarsPadding()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            Text(
                if (isGlobal) tr("新派发默认引擎", "Dispatch default engine") else tr("本会话引擎配置", "Session engine"),
                style = MaterialTheme.typography.titleMedium,
                fontWeight = FontWeight.Bold,
            )
            Text(
                if (isGlobal) tr("作用于新派发与主助手路由，不改变已在跑会话。", "Applies to new dispatches & routing; running sessions keep their engine.")
                else tr("仅调整当前会话（保留有界上下文接力）。", "Applies to this session only (retains bounded context)."),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )

            // 1. Provider
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(tr("1. 引擎 (Provider)", "1. Provider"), style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                Row(
                    Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    providerChoices.forEach { (k, lbl) ->
                        FilterChip(
                            selected = provider == k,
                            onClick = { selectProvider(k) },
                            label = { Text(lbl) },
                        )
                    }
                }
            }

            if (provider.isEmpty()) {
                Surface(shape = RoundedCornerShape(12.dp), color = ownwardColors.Surface1, modifier = Modifier.fillMaxWidth()) {
                    Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text(tr("跟随角色配置", "Follow role configuration"), style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.SemiBold)
                        Text(
                            tr("派发时优先采用目标角色自身的引擎与模型；角色未专门指定时走系统兜底。", "Uses each role's configured engine & model first, falling back to system defaults."),
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                        if (resolvedFallbackLabel.isNotEmpty()) {
                            Text(
                                tr("当前兜底：$resolvedFallbackLabel", "Current fallback: $resolvedFallbackLabel"),
                                style = MaterialTheme.typography.labelSmall,
                                color = MaterialTheme.colorScheme.primary,
                            )
                        }
                    }
                }
            } else {
                // 2. Model
                val models = modelsFor(provider)
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(tr("2. 模型 (Model)", "2. Model"), style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    Surface(shape = RoundedCornerShape(12.dp), color = ownwardColors.Surface1, modifier = Modifier.fillMaxWidth()) {
                        Column {
                            val allModels = if (allowEmptyModelEffort) listOf("" to tr("默认模型（跟随 CLI）", "Default model (CLI)")) + models.map { it to it } else models.map { it to it }
                            allModels.forEach { (v, lbl) ->
                                val selected = model == v
                                Row(
                                    Modifier.fillMaxWidth().clickable {
                                        confirmUnknown = false
                                        errorMsg = null
                                        model = v
                                        val allowed = effortsFor(provider, v)
                                        if (effort.isNotEmpty() && effort !in allowed) {
                                            effort = if (allowEmptyModelEffort) "" else if ("medium" in allowed) "medium" else allowed.firstOrNull().orEmpty()
                                        }
                                    }.padding(horizontal = 12.dp, vertical = 10.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    Text(
                                        lbl,
                                        style = MaterialTheme.typography.bodySmall,
                                        color = if (selected) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurface,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                        modifier = Modifier.weight(1f),
                                    )
                                    if (selected) {
                                        Icon(Icons.Filled.Check, null, tint = MaterialTheme.colorScheme.primary, modifier = Modifier.size(16.dp))
                                    }
                                }
                            }
                        }
                    }
                }

                // 3. Effort
                val efforts = effortsFor(provider, model)
                if (efforts.isNotEmpty()) {
                    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        Text(tr("3. 思考深度 (Effort)", "3. Thinking depth"), style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        Row(
                            Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            if (allowEmptyModelEffort) {
                                FilterChip(
                                    selected = effort.isEmpty(),
                                    onClick = { confirmUnknown = false; errorMsg = null; effort = "" },
                                    label = { Text(tr("默认", "Default")) },
                                )
                            }
                            efforts.forEach { ef ->
                                FilterChip(
                                    selected = effort == ef,
                                    onClick = { confirmUnknown = false; errorMsg = null; effort = ef },
                                    label = { Text(ef) },
                                )
                            }
                        }
                    }
                }
            }

            if (blockReason != null) {
                Text(blockReason, style = MaterialTheme.typography.bodySmall, color = ownwardColors.Warn)
            }
            if (confirmUnknown) {
                Text(
                    tr("旧轮次执行结果未知，可能已产生文件或命令副作用。再次点击下方按钮确认接力。", "Previous run outcome is unknown and may have side effects. Tap below again to confirm relay."),
                    style = MaterialTheme.typography.bodySmall,
                    color = ownwardColors.Warn,
                )
            }
            errorMsg?.let {
                Text(it, style = MaterialTheme.typography.bodySmall, color = ownwardColors.Danger)
            }

            val ctaTitle = when {
                saving -> tr("应用中…", "Applying…")
                confirmUnknown -> tr("理解风险，继续切换", "Understand risk & continue")
                isGlobal -> tr("设为派发默认", "Set as dispatch default")
                provider == currentSessionProvider -> tr("应用到本会话", "Apply to session")
                else -> tr("切换引擎并接力", "Switch engine & relay")
            }

            Button(
                onClick = ::applySelection,
                enabled = !saving && blockReason == null && (!isNoop || confirmUnknown),
                modifier = Modifier.fillMaxWidth(),
            ) {
                if (saving) {
                    CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp)
                    Spacer(Modifier.width(8.dp))
                }
                Text(ctaTitle)
            }
            Spacer(Modifier.height(12.dp))
        }
    }
}
