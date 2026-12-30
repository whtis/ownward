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
import androidx.compose.material3.TextButton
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
import ai.ownward.app.data.ActiveEngineSpec
import ai.ownward.app.data.AgentState
import ai.ownward.app.data.HostInfoKind
import ai.ownward.app.data.OwnwardClient
import ai.ownward.app.ui.theme.ownwardColors
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull

sealed class EngineSheetMode {
    data class Draft(
        val current: ActiveEngineSpec?,
        val onApplied: (ActiveEngineSpec?) -> Unit,
    ) : EngineSheetMode()

    data class Session(
        val taskId: String,
        val state: AgentState,
        val onApplied: () -> Unit,
    ) : EngineSheetMode()
}

@Composable
fun DraftEnginePicker(
    client: OwnwardClient,
    selection: ActiveEngineSpec?,
    defaultLabel: String? = null,
    onApplied: (ActiveEngineSpec?) -> Unit,
) {
    var presented by remember { mutableStateOf(false) }
    TextButton(onClick = { presented = true }) {
        Text(
            selection?.let { listOf(it.model.ifEmpty { it.provider }, it.effort).filter(String::isNotEmpty).joinToString(" · ") }
                ?: defaultLabel?.takeIf { it.isNotEmpty() }
                ?: tr("默认模型", "Default model"),
            style = MaterialTheme.typography.labelSmall,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
    if (presented) EngineTupleSheet(client, EngineSheetMode.Draft(selection, onApplied), onDismiss = { presented = false })
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun EngineTupleSheet(
    client: OwnwardClient,
    mode: EngineSheetMode,
    onDismiss: () -> Unit,
) {
    val isDraft = mode is EngineSheetMode.Draft
    val sessionState = (mode as? EngineSheetMode.Session)?.state
    val currentSessionProvider = sessionState?.let(::agentProvider) ?: "claude"

    var provider by remember {
        mutableStateOf(
            when (mode) {
                is EngineSheetMode.Draft -> mode.current?.provider.orEmpty()
                is EngineSheetMode.Session -> agentProvider(mode.state)
            }
        )
    }
    var model by remember {
        mutableStateOf(
            when (mode) {
                is EngineSheetMode.Draft -> mode.current?.model.orEmpty()
                is EngineSheetMode.Session -> mode.state.model.orEmpty()
            }
        )
    }
    var effort by remember {
        mutableStateOf(
            when (mode) {
                is EngineSheetMode.Draft -> mode.current?.effort.orEmpty()
                is EngineSheetMode.Session -> mode.state.effort.orEmpty()
            }
        )
    }
    var catalogLoaded by remember { mutableStateOf(false) }
    var hasDraftModelPage by remember(client) { mutableStateOf(false) }
    var hasModelCapabilitiesPage by remember(client) { mutableStateOf(false) }
    var catalogModels by remember { mutableStateOf<Map<String, List<String>>>(emptyMap()) }
    var catalogEfforts by remember { mutableStateOf<Map<String, List<String>>>(emptyMap()) }
    var catalogHandoffModels by remember { mutableStateOf<Map<String, String>>(emptyMap()) }
    var catalogDefaultModels by remember { mutableStateOf<Map<String, String>>(emptyMap()) }
    var catalogDefaultEfforts by remember { mutableStateOf<Map<String, String>>(emptyMap()) }
    var catalogCliDefaultModels by remember { mutableStateOf<Map<String, String>>(emptyMap()) }
    var catalogCliDefaultEfforts by remember { mutableStateOf<Map<String, String>>(emptyMap()) }
    var catalogDisplayNames by remember { mutableStateOf<Map<String, Map<String, String>>>(emptyMap()) }
    var modelDefaultEffortsByProvider by remember { mutableStateOf<Map<String, Map<String, String>>>(emptyMap()) }
    var codexEffortsByModel by remember { mutableStateOf<Map<String, List<String>>>(emptyMap()) }
    var modelEffortsByProvider by remember { mutableStateOf<Map<String, Map<String, List<String>>>>(emptyMap()) }
    var enabledProviders by remember { mutableStateOf<Map<String, Boolean>>(emptyMap()) }
    var saving by remember { mutableStateOf(false) }
    var effortTouched by remember { mutableStateOf(false) }
    var providerSwitched by remember { mutableStateOf(false) }
    var confirmUnknown by remember { mutableStateOf(false) }
    var errorMsg by remember { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()

    LaunchedEffect(client) {
        runCatching { client.providerCatalogRaw() }.getOrNull()?.let { root ->
            val enMap = mutableMapOf<String, Boolean>()
            (root["enabled"] as? JsonObject)?.forEach { (k, v) ->
                (v as? JsonPrimitive)?.booleanOrNull?.let { enMap[k] = it }
            }
            enabledProviders = enMap

            val mMap = mutableMapOf<String, List<String>>()
            val eMap = mutableMapOf<String, List<String>>()
            val hMap = mutableMapOf<String, String>()
            val defModelMap = mutableMapOf<String, String>()
            val defEffortMap = mutableMapOf<String, String>()
            val cliModelMap = mutableMapOf<String, String>()
            val cliEffortMap = mutableMapOf<String, String>()
            val dMap = mutableMapOf<String, Map<String, String>>()
            val mdeMap = mutableMapOf<String, Map<String, String>>()
            val meMap = mutableMapOf<String, Map<String, List<String>>>()
            for (p in listOf("claude", "codebuddy", "agy", "pi")) {
                val sec = root[p] as? JsonObject ?: continue
                (sec["models"] as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.content?.takeIf(String::isNotEmpty) }
                    ?.let { mMap[p] = it }
                (sec["efforts"] as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.content?.takeIf(String::isNotEmpty) }
                    ?.takeIf { it.isNotEmpty() }?.let { eMap[p] = it }
                (sec["handoffModel"] as? JsonPrimitive)?.content?.takeIf(String::isNotEmpty)?.let { hMap[p] = it }
                (sec["defaultModel"] as? JsonPrimitive)?.content?.takeIf(String::isNotEmpty)?.let { defModelMap[p] = it }
                ((sec["defaultEffort"] as? JsonPrimitive)?.content?.takeIf(String::isNotEmpty)
                    ?: (sec["handoffEffort"] as? JsonPrimitive)?.content?.takeIf(String::isNotEmpty))
                    ?.let { defEffortMap[p] = it }
                (sec["cliDefault"] as? JsonObject)?.let { cd ->
                    (cd["model"] as? JsonPrimitive)?.content?.takeIf(String::isNotEmpty)?.let { cliModelMap[p] = it }
                    (cd["effort"] as? JsonPrimitive)?.content?.takeIf(String::isNotEmpty)?.let { cliEffortMap[p] = it }
                }
                (sec["modelEfforts"] as? JsonObject)?.let { obj ->
                    val inner = mutableMapOf<String, List<String>>()
                    obj.forEach { (mKey, arrVal) ->
                        (arrVal as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.content }?.let { inner[mKey] = it }
                    }
                    meMap[p] = inner
                }
                (sec["modelInfo"] as? JsonObject)?.let { obj ->
                    val names = mutableMapOf<String, String>()
                    val defs = mutableMapOf<String, String>()
                    obj.forEach { (mKey, infoVal) ->
                        val infoObj = infoVal as? JsonObject ?: return@forEach
                        (infoObj["displayName"] as? JsonPrimitive)?.content?.takeIf(String::isNotEmpty)?.let { names[mKey] = it }
                        (infoObj["defaultEffort"] as? JsonPrimitive)?.content?.takeIf(String::isNotEmpty)?.let { defs[mKey] = it }
                    }
                    dMap[p] = names
                    if (defs.isNotEmpty()) mdeMap[p] = defs
                }
            }
            val cdxMap = mutableMapOf<String, List<String>>()
            val cdxNames = mutableMapOf<String, String>()
            val cdxDefs = mutableMapOf<String, String>()
            val cdxObj = root["codex"] as? JsonObject
            val cdxModels = cdxObj?.get("models") as? JsonArray
            val slugs = mutableListOf<String>()
            cdxModels?.forEach { item ->
                val obj = item as? JsonObject ?: return@forEach
                val slug = (obj["slug"] as? JsonPrimitive)?.content?.takeIf(String::isNotEmpty) ?: return@forEach
                slugs += slug
                (obj["displayName"] as? JsonPrimitive)?.content?.takeIf(String::isNotEmpty)?.let { cdxNames[slug] = it }
                (obj["defaultEffort"] as? JsonPrimitive)?.content?.takeIf(String::isNotEmpty)?.let { cdxDefs[slug] = it }
                (obj["efforts"] as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.content }?.let { cdxMap[slug] = it }
            }
            if (cdxObj != null) {
                mMap["codex"] = slugs
                dMap["codex"] = cdxNames
                if (cdxDefs.isNotEmpty()) mdeMap["codex"] = cdxDefs
                (cdxObj["defaultModel"] as? JsonPrimitive)?.content?.takeIf(String::isNotEmpty)?.let { defModelMap["codex"] = it }
                ((cdxObj["defaultEffort"] as? JsonPrimitive)?.content?.takeIf(String::isNotEmpty)
                    ?: (cdxObj["handoffEffort"] as? JsonPrimitive)?.content?.takeIf(String::isNotEmpty))
                    ?.let { defEffortMap["codex"] = it }
                (cdxObj["handoffModel"] as? JsonPrimitive)?.content?.takeIf(String::isNotEmpty)?.let { hMap["codex"] = it }
                (cdxObj["cliDefault"] as? JsonObject)?.let { cd ->
                    (cd["model"] as? JsonPrimitive)?.content?.takeIf(String::isNotEmpty)?.let { cliModelMap["codex"] = it }
                    (cd["effort"] as? JsonPrimitive)?.content?.takeIf(String::isNotEmpty)?.let { cliEffortMap["codex"] = it }
                }
            }
            catalogModels = mMap
            catalogEfforts = eMap
            catalogHandoffModels = hMap
            catalogDefaultModels = defModelMap
            catalogDefaultEfforts = defEffortMap
            catalogCliDefaultModels = cliModelMap
            catalogCliDefaultEfforts = cliEffortMap
            catalogDisplayNames = dMap
            modelDefaultEffortsByProvider = mdeMap
            codexEffortsByModel = cdxMap
            modelEffortsByProvider = meMap
            catalogLoaded = true
            hasDraftModelPage = root["draftModelPage"] == JsonPrimitive("v1") && enMap["codex"] != false && slugs.isNotEmpty()
            hasModelCapabilitiesPage = (root["sharedInfoPages"] as? JsonObject)?.get("modelCapabilities") == JsonPrimitive("v1")
            if ((hasDraftModelPage || hasModelCapabilitiesPage) && client.allowsDraftModelPage) {
                HostWebViewRuntime.prewarmAsync(scope)
            }
        }
    }

    fun modelsFor(p: String): List<String> {
        if (p.isEmpty()) return emptyList()
        val base = if (catalogLoaded) catalogModels[p].orEmpty() else workProviderModels(p, catalogModels)
        val extra = if (model.isNotEmpty() && p == provider && model !in base) listOf(model) else emptyList()
        return (extra + base).filter { it.isNotEmpty() }.distinct()
    }

    fun displayNameFor(p: String, m: String): String = catalogDisplayNames[p]?.get(m) ?: m

    fun effortsFor(p: String, m: String): List<String> {
        if (p.isEmpty()) return emptyList()
        if (p == "codex") {
            val effM = m.ifEmpty { catalogDefaultModels["codex"] ?: catalogModels["codex"]?.firstOrNull() ?: workProviderDefaultModel("codex") }
            return codexEffortsByModel[effM] ?: if (catalogLoaded) emptyList() else workProviderEfforts("codex", effM)
        }
        if (m.isNotEmpty()) {
            modelEffortsByProvider[p]?.get(m)?.let { return it }
        }
        return catalogEfforts[p]?.takeIf { it.isNotEmpty() } ?: workProviderEfforts(p, m)
    }

    /** 切到该引擎时默认选中的真实模型（Ownward 引擎默认 > CLI 本机默认 > 实时目录首项） */
    fun preferredDefaultModelFor(p: String): String {
        if (p.isEmpty()) return ""
        val mList = modelsFor(p)
        val defM = catalogDefaultModels[p].orEmpty()
        if (defM.isNotEmpty() && (mList.isEmpty() || defM in mList)) return defM
        val cliM = catalogCliDefaultModels[p].orEmpty()
        if (cliM.isNotEmpty()) return cliM
        val hm = catalogHandoffModels[p].orEmpty()
        if (hm.isNotEmpty() && (mList.isEmpty() || hm in mList)) return hm
        return mList.firstOrNull() ?: workProviderDefaultModel(p)
    }

    /** 仅返回引擎 / 模型明确声明的真实默认思考深度（Ownward 引擎默认 > CLI 配置 > 模型目录），未声明时返回空串，绝不猜测。 */
    fun knownDefaultEffortFor(p: String, m: String): String {
        if (p.isEmpty()) return ""
        val allowed = effortsFor(p, m)
        if (allowed.isEmpty()) return ""
        val defModel = catalogDefaultModels[p].orEmpty()
        val defEff = catalogDefaultEfforts[p].orEmpty()
        if ((m.isEmpty() || defModel.isEmpty() || defModel == m) && defEff.isNotEmpty() && defEff in allowed) return defEff
        val cliModel = catalogCliDefaultModels[p].orEmpty()
        val cliEff = catalogCliDefaultEfforts[p].orEmpty()
        val cliMatches = p != "agy" || m.isEmpty() || cliModel.isEmpty() || cliModel == m
        if (cliMatches && cliEff.isNotEmpty() && cliEff in allowed) return cliEff
        val effM = m.ifEmpty {
            defModel.ifEmpty { cliModel.ifEmpty { catalogModels[p]?.firstOrNull().orEmpty() } }
        }
        val modelDef = modelDefaultEffortsByProvider[p]?.get(effM).orEmpty()
        if (modelDef.isNotEmpty() && modelDef in allowed) return modelDef
        if (!catalogLoaded) {
            val offlineDef = workProviderDefaultEffort(p, effM)
            if (offlineDef.isNotEmpty() && offlineDef in allowed) return offlineDef
        }
        if (allowed.size == 1) return allowed.first()
        return ""
    }

    LaunchedEffect(catalogLoaded) {
        if (catalogLoaded && providerSwitched && provider.isNotEmpty()) {
            if (model.isEmpty()) model = preferredDefaultModelFor(provider)
            if (!effortTouched && effort.isEmpty()) {
                effort = knownDefaultEffortFor(provider, model)
            }
        }
    }

    val allowEmptyModelEffort = isDraft || provider == currentSessionProvider
    val blockReason = sessionState?.let(::handoffBlockReason)
    val isNoop = when (mode) {
        is EngineSheetMode.Draft -> (mode.current ?: ActiveEngineSpec()) == ActiveEngineSpec(provider, model, effort)
        is EngineSheetMode.Session -> sessionConfigIsNoop(
            currentSessionProvider, mode.state.model.orEmpty(), mode.state.effort.orEmpty(),
            provider, model, effort,
        )
    }

    val providerChoices = buildList {
        if (isDraft) add("" to tr("默认", "Default"))
        for ((k, lbl) in listOf("agy" to "AGY", "claude" to "Claude", "codex" to "Codex")) {
            if (enabledProviders[k] != false || provider == k || (!isDraft && currentSessionProvider == k)) {
                add(k to lbl)
            }
        }
        if (enabledProviders["codebuddy"] == true || provider == "codebuddy" || (!isDraft && currentSessionProvider == "codebuddy")) {
            add("codebuddy" to "CodeBuddy")
        }
        if (enabledProviders["pi"] == true || provider == "pi" || (!isDraft && currentSessionProvider == "pi")) {
            add("pi" to "pi")
        }
    }

    fun selectProvider(next: String) {
        confirmUnknown = false
        errorMsg = null
        providerSwitched = true
        effortTouched = false
        provider = next
        if (next.isEmpty()) {
            model = ""
            effort = ""
        } else if (isDraft) {
            model = preferredDefaultModelFor(next)
            effort = knownDefaultEffortFor(next, model)
        } else if (next == currentSessionProvider && sessionState != null) {
            model = sessionState.model.orEmpty()
            effort = sessionState.effort.orEmpty()
        } else {
            val mList = modelsFor(next)
            val defM = preferredDefaultModelFor(next)
            model = defM.ifEmpty { mList.firstOrNull() ?: workProviderHandoffModel(next) }
            effort = knownDefaultEffortFor(next, model)
        }
    }

    fun selectModel(next: String) {
        confirmUnknown = false
        errorMsg = null
        model = next
        val allowed = effortsFor(provider, next)
        if (effort.isEmpty() || effort !in allowed) {
            effort = knownDefaultEffortFor(provider, next)
        }
    }

    fun applySelection() {
        if (saving) return
        saving = true
        errorMsg = null
        scope.launch {
            try {
                when (mode) {
                    is EngineSheetMode.Draft -> {
                        mode.onApplied(if (provider.isEmpty()) null else ActiveEngineSpec(provider, model, effort))
                        onDismiss()
                    }
                    is EngineSheetMode.Session -> {
                        val effM = if (!allowEmptyModelEffort && model.isEmpty()) preferredDefaultModelFor(provider).ifEmpty { workProviderHandoffModel(provider) } else model
                        // 按界面当前选中值原样提交，不背着界面静默替换未展示的档位
                        client.devHandoff(
                            id = mode.taskId,
                            providerId = provider,
                            confirmUnknownOutcome = confirmUnknown,
                            model = effM,
                            effort = effort,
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
                if (isDraft) tr("本次发送的引擎", "Message engine") else tr("本会话引擎配置", "Session engine"),
                style = MaterialTheme.typography.titleMedium,
                fontWeight = FontWeight.Bold,
            )
            Text(
                if (isDraft) tr("仅用于这次发送。", "Applies to this message.")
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

            if (provider.isNotEmpty()) {
                // 2. Model
                val models = modelsFor(provider)
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                        Text(tr("2. 模型 (Model)", "2. Model"), style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.weight(1f))
                        if (hasModelCapabilitiesPage && client.allowsDraftModelPage) {
                            HostInfoDialogButton(
                                client = client,
                                kind = HostInfoKind.MODEL_CAPABILITIES,
                                provider = provider,
                                buttonLabel = tr("能力详情", "Capabilities"),
                                dialogTitle = tr("模型能力详情", "Model capabilities"),
                            )
                        }
                    }
                    if (isDraft && provider == "codex" && hasDraftModelPage && client.allowsDraftModelPage) {
                        DraftModelComparison(client, catalogModels["codex"].orEmpty(), ::selectModel)
                    }
                    Surface(shape = RoundedCornerShape(12.dp), color = ownwardColors.Surface1, modifier = Modifier.fillMaxWidth()) {
                        Column {
                            val allModels = models.map { it to displayNameFor(provider, it) }
                            allModels.forEach { (v, lbl) ->
                                val selected = model == v
                                Row(
                                    Modifier.fillMaxWidth().clickable { selectModel(v) }.padding(horizontal = 12.dp, vertical = 10.dp),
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
                val rawEfforts = effortsFor(provider, model)
                val efforts = if (effort.isNotEmpty() && effort !in rawEfforts) listOf(effort) + rawEfforts else rawEfforts
                if (efforts.isNotEmpty()) {
                    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        Text(tr("3. 思考深度 (Effort)", "3. Thinking depth"), style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        Row(
                            Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            efforts.forEach { ef ->
                                FilterChip(
                                    selected = effort == ef,
                                    onClick = { confirmUnknown = false; errorMsg = null; effortTouched = true; effort = ef },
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
                isDraft -> tr("用于本次发送", "Use for this message")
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
