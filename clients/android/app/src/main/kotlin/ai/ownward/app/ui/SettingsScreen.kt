package ai.ownward.app.ui

import android.content.Intent
import android.net.Uri
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.outlined.OpenInNew
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import ai.ownward.app.App
import ai.ownward.app.BuildConfig
import ai.ownward.app.data.OwnwardClient
import ai.ownward.app.data.ServerConfig
import ai.ownward.app.data.ServerProfile
import ai.ownward.app.data.ServerProfileException
import ai.ownward.app.data.ServerProfilesLogic
import ai.ownward.app.data.ServerRegistrySnapshot
import ai.ownward.app.data.UpdatePhase
import ai.ownward.app.ui.theme.ownwardColors
import kotlinx.coroutines.launch
import java.util.Calendar

/** 公开仓库与项目主页：设置页「关于」里的两条外链（docs/app-guidelines.md 要求设置页必须能找到仓库）。 */
private const val REPO_URL = "https://github.com/whtis/ownward"
private const val HOMEPAGE_URL = "https://whtis.github.io/ownward/"

private sealed interface DeviceDialogState {
    data object Add : DeviceDialogState
    data class Edit(val profile: ServerProfile) : DeviceDialogState
}

/**
 * 设置：已保存设备列表与单选切换、语言、关于（检查更新 / 源代码 / 项目主页）、页脚署名。
 * 版本号只在页脚出现一次；「检查更新」行的副标题说的是更新状态（有没有新版本），不再重复当前版本。
 * 更新检查的结果就近显示在「关于」卡片下面，不再混进服务器区的状态提示里。
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SettingsScreen(
    app: App,
    config: ServerConfig,
    registry: ServerRegistrySnapshot,
    onDeviceSwitched: () -> Unit,
    onBack: () -> Unit,
) {
    var switchingId by remember { mutableStateOf<String?>(null) }
    var msg by remember { mutableStateOf<String?>(null) }
    var msgError by remember { mutableStateOf(false) }   // 颜色按结果定，不按文案里有没有「失败」（英文界面下认不出）
    var dialogState by remember { mutableStateOf<DeviceDialogState?>(null) }
    var pendingDelete by remember { mutableStateOf<ServerProfile?>(null) }
    val updateState by app.updater.state.collectAsState()
    val checking = updateState.phase is UpdatePhase.Checking
    val downloadingPhase = updateState.phase as? UpdatePhase.Downloading
    val aboutMsg: String? = when (val ph = updateState.phase) {
        is UpdatePhase.UpToDate -> tr("当前已是最新版本", "You're on the latest version")
        is UpdatePhase.Failed -> ph.message
        else -> null
    }
    val aboutError = updateState.phase is UpdatePhase.Failed
    val useUnifiedNext by app.settings.useUnifiedNextWorkbench.collectAsState(initial = false)
    val scope = rememberCoroutineScope()
    val context = LocalContext.current
    // 时间显示按服务端时区（/api/state.timezone），不按手机本地：这里写明是哪个
    var serverTz by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(config) {
        serverTz = runCatching { app.client(config).state().timezone }.getOrNull()
    }
    val open = { link: String -> context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(link)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }

    val switchToProfile: (ServerProfile) -> Unit = { profile ->
        if (switchingId == null && registry.activeProfileId != profile.id) {
            switchingId = profile.id
            msg = null
            scope.launch {
                val probe = OwnwardClient(profile.baseUrl, registry.tokenFor(profile.id))
                try {
                    val st = probe.state()
                    app.settings.activateDevice(profile.id, fallbackHostName = st.hostName)
                    onDeviceSwitched()
                } catch (e: Exception) {
                    val err = e.message ?: tr("连接失败", "Connection failed")
                    msg = tr("无法切换到「${profile.displayName}」：$err", "Could not switch to \"${profile.displayName}\": $err")
                    msgError = true
                } finally {
                    probe.close()
                    switchingId = null
                }
            }
        }
    }

    Scaffold(
        containerColor = MaterialTheme.colorScheme.background,
        topBar = {
            TopAppBar(
                title = { Text(tr("设置", "Settings"), fontWeight = FontWeight.Bold) },
                navigationIcon = {
                    IconButton(onClick = onBack) { Icon(Icons.AutoMirrored.Filled.ArrowBack, tr("返回", "Back")) }
                },
                colors = TopAppBarDefaults.topAppBarColors(containerColor = MaterialTheme.colorScheme.background),
            )
        },
    ) { padding ->
        Column(
            Modifier
                .fillMaxSize()
                .padding(padding)
                .verticalScroll(rememberScrollState())
                .padding(16.dp),
        ) {
            SectionHeader(tr("服务器与设备", "Devices & Server"))
            Surface(
                shape = MaterialTheme.shapes.medium,
                color = MaterialTheme.colorScheme.surface,
                modifier = Modifier.fillMaxWidth(),
            ) {
                Column {
                    registry.profiles.forEachIndexed { idx, profile ->
                        if (idx > 0) HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
                        val active = registry.activeProfileId == profile.id
                        val isSwitchingThis = switchingId == profile.id
                        DeviceRow(
                            profile = profile,
                            active = active,
                            switching = isSwitchingThis,
                            enabled = switchingId == null,
                            onSelect = { switchToProfile(profile) },
                            onEdit = {
                                msg = null
                                dialogState = DeviceDialogState.Edit(profile)
                            },
                            onDelete = { pendingDelete = profile },
                        )
                    }
                    if (registry.profiles.isNotEmpty()) {
                        HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
                    }
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .clickable(enabled = switchingId == null) {
                                msg = null
                                dialogState = DeviceDialogState.Add
                            }
                            .padding(horizontal = 14.dp, vertical = 12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Icon(
                            Icons.Filled.Add,
                            contentDescription = null,
                            tint = ownwardColors.Accent,
                            modifier = Modifier.size(18.dp),
                        )
                        Spacer(Modifier.width(10.dp))
                        Text(
                            tr("添加设备", "Add device"),
                            style = MaterialTheme.typography.bodyMedium,
                            fontWeight = FontWeight.Medium,
                            color = ownwardColors.Accent,
                        )
                    }
                }
            }
            if (msg != null) {
                Spacer(Modifier.height(8.dp))
                Text(
                    msg!!,
                    style = MaterialTheme.typography.bodySmall,
                    color = if (msgError) ownwardColors.Danger else ownwardColors.Success,
                    modifier = Modifier.padding(horizontal = 4.dp),
                )
            }
            Spacer(Modifier.height(6.dp))
            Text(
                tr("同时仅连接一台设备，点选列表项可一键切换。", "Only one device is connected at a time. Tap any saved device to switch."),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.padding(horizontal = 4.dp),
            )
            Spacer(Modifier.height(4.dp))
            Text(
                serverTimezoneNote(serverTz, java.time.ZoneId.systemDefault().id),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.padding(horizontal = 4.dp),
            )

            Spacer(Modifier.height(24.dp))
            SectionHeader(tr("界面模式", "Workbench Mode"))
            Surface(shape = MaterialTheme.shapes.medium, color = MaterialTheme.colorScheme.surface, modifier = Modifier.fillMaxWidth()) {
                Row(
                    Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 12.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Column(Modifier.weight(1f)) {
                        Text(tr("新版统一工作台（/next）", "Unified Next Workbench (/next)"), style = MaterialTheme.typography.bodyLarge)
                        Text(
                            tr("开启后直连主机 React 统一界面，顶部可一键切回旧原生版", "Use host-served React unified UI; switch back anytime"),
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                    Spacer(Modifier.width(12.dp))
                    Switch(
                        checked = useUnifiedNext,
                        onCheckedChange = { enabled ->
                            scope.launch { app.settings.setUseUnifiedNextWorkbench(enabled) }
                        },
                    )
                }
            }

            Spacer(Modifier.height(24.dp))
            // 界面语言：跟随系统 / 中文 / English。换了就重启 App（ui/Lang.kt：顶层文案只在进程启动时求值）
            SectionHeader(tr("语言", "Language"))
            LanguagePicker()

            Spacer(Modifier.height(24.dp))
            SectionHeader(tr("关于", "About"))
            Surface(shape = MaterialTheme.shapes.medium, color = MaterialTheme.colorScheme.surface, modifier = Modifier.fillMaxWidth()) {
                Column {
                    AboutRow(
                        title = tr("检查更新", "Check for updates"),
                        subtitle = when {
                            checking -> tr("检查中…", "Checking…")
                            downloadingPhase != null -> {
                                val pct = downloadingPhase.progress?.let { "${(it * 100).toInt()}%" } ?: ""
                                tr("正在下载更新 $pct…", "Downloading update $pct…")
                            }
                            updateState.phase is UpdatePhase.Ready && updateState.release != null ->
                                tr("v${updateState.release!!.versionName} 已就绪，点击安装", "v${updateState.release!!.versionName} ready, tap to install")
                            updateState.hasUpdate && updateState.release != null ->
                                tr("可更新至 ${updateState.release!!.versionName} (${updateState.release!!.versionCode})", "Update available: ${updateState.release!!.versionName} (${updateState.release!!.versionCode})")
                            else -> tr("检查当前安装的版本是否有更新", "See whether a newer version is available")
                        },
                        enabled = !checking,
                        trailing = {
                            when {
                                checking || downloadingPhase != null -> CircularProgressIndicator(Modifier.size(16.dp), strokeWidth = 2.dp)
                                updateState.hasUpdate -> Box(Modifier.size(8.dp).background(ownwardColors.Accent, CircleShape))
                            }
                        },
                    ) {
                        if (updateState.hasUpdate) {
                            app.updater.openSheet()
                            return@AboutRow
                        }
                        scope.launch { app.updater.checkManually(app.client(config)) }
                    }
                    HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
                    Row(
                        Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Column(Modifier.weight(1f)) {
                            Text(tr("Wi-Fi 下自动预下载更新", "Pre-download updates on Wi-Fi"), style = MaterialTheme.typography.bodyLarge)
                            Text(
                                tr("静默下载并校验，准备好后轻量提示安装", "Silently download and verify, then notify lightly"),
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                        Spacer(Modifier.width(12.dp))
                        Switch(
                            checked = updateState.autoDownloadWifi,
                            onCheckedChange = { app.updater.setAutoDownloadWifi(it) },
                        )
                    }
                    HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
                    AboutRow(tr("源代码", "Source code"), "github.com/whtis/ownward · Apache-2.0", trailing = { ExternalLinkIcon() }) { open(REPO_URL) }
                    HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
                    AboutRow(tr("项目主页", "Homepage"), "whtis.github.io/ownward", trailing = { ExternalLinkIcon() }) { open(HOMEPAGE_URL) }
                }
            }
            if (aboutMsg != null) {
                Spacer(Modifier.height(8.dp))
                Text(aboutMsg!!, style = MaterialTheme.typography.bodySmall,
                    color = if (aboutError) ownwardColors.Danger else MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.padding(horizontal = 4.dp))
            }

            // 页脚署名（docs/app-guidelines.md「署名」）：居中两行，版本号只在这里出现
            Spacer(Modifier.height(32.dp))
            Column(Modifier.fillMaxWidth(), horizontalAlignment = Alignment.CenterHorizontally) {
                Text(
                    "Ownward v${BuildConfig.VERSION_NAME} (${BuildConfig.VERSION_CODE})",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                Spacer(Modifier.height(4.dp))
                Text(
                    "© ${Calendar.getInstance().get(Calendar.YEAR)} Tis Wu · Apache-2.0",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.6f),
                )
                Spacer(Modifier.height(16.dp))
            }
        }
    }

    dialogState?.let { dlg ->
        DeviceEditorDialog(
            state = dlg,
            registry = registry,
            onDismiss = { dialogState = null },
            onSave = { resultMsg, switched ->
                dialogState = null
                msg = resultMsg
                msgError = false
                if (switched) onDeviceSwitched()
            },
            app = app,
        )
    }

    pendingDelete?.let { target ->
        val deletingActive = registry.activeProfileId == target.id
        AlertDialog(
            onDismissRequest = { pendingDelete = null },
            title = { Text(tr("删除设备", "Delete device")) },
            text = {
                Text(
                    if (deletingActive) {
                        tr(
                            "「${target.displayName}」是当前已连接的设备。删除后将断开连接并清除加密保存的令牌，回落到未连接引导页。",
                            "\"${target.displayName}\" is currently connected. Deleting it will disconnect, remove its saved token, and return to setup.",
                        )
                    } else {
                        tr(
                            "删除「${target.displayName}」将清除该设备保存的访问令牌，不影响当前连接。",
                            "Deleting \"${target.displayName}\" removes its saved token without affecting your current connection.",
                        )
                    },
                )
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        pendingDelete = null
                        scope.launch {
                            try {
                                app.settings.deleteDevice(target.id)
                                if (!deletingActive) {
                                    msg = tr("已删除设备", "Device deleted")
                                    msgError = false
                                }
                            } catch (e: Exception) {
                                msg = e.message ?: tr("删除失败", "Could not delete device")
                                msgError = true
                            }
                        }
                    },
                ) {
                    Text(tr("删除", "Delete"), color = ownwardColors.Danger)
                }
            },
            dismissButton = {
                TextButton(onClick = { pendingDelete = null }) {
                    Text(tr("取消", "Cancel"))
                }
            },
        )
    }
}

@Composable
private fun DeviceRow(
    profile: ServerProfile,
    active: Boolean,
    switching: Boolean,
    enabled: Boolean,
    onSelect: () -> Unit,
    onEdit: () -> Unit,
    onDelete: () -> Unit,
) {
    var menuOpen by remember { mutableStateOf(false) }
    Row(
        Modifier
            .fillMaxWidth()
            .clickable(enabled = enabled && !active, onClick = onSelect)
            .padding(start = 8.dp, end = 4.dp, top = 10.dp, bottom = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        RadioButton(selected = active, onClick = if (enabled && !active) onSelect else null)
        Spacer(Modifier.width(6.dp))
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(
                    profile.displayName,
                    style = MaterialTheme.typography.bodyMedium,
                    fontWeight = if (active) FontWeight.SemiBold else FontWeight.Normal,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                if (active) {
                    Surface(
                        shape = RoundedCornerShape(999.dp),
                        color = ownwardColors.Success.copy(alpha = 0.14f),
                    ) {
                        Text(
                            tr("当前连接", "Connected"),
                            style = MaterialTheme.typography.labelSmall,
                            color = ownwardColors.Success,
                            modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp),
                        )
                    }
                }
            }
            Text(
                profile.baseUrl,
                style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace),
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            profile.lastConnectedAtMs?.let { ts ->
                val rel = ServerProfilesLogic.relativeConnectedTime(ts)
                Text(
                    tr("最近连接：$rel", "Last connected: $rel"),
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.8f),
                )
            }
        }
        if (switching) {
            CircularProgressIndicator(Modifier.padding(horizontal = 8.dp).size(16.dp), strokeWidth = 2.dp)
        }
        Box {
            IconButton(onClick = { menuOpen = true }, enabled = enabled) {
                Icon(Icons.Filled.MoreVert, contentDescription = tr("更多操作", "More actions"))
            }
            DropdownMenu(expanded = menuOpen, onDismissRequest = { menuOpen = false }) {
                if (!active) {
                    DropdownMenuItem(
                        text = { Text(tr("切换到此设备", "Switch to device")) },
                        onClick = { menuOpen = false; onSelect() },
                    )
                }
                DropdownMenuItem(
                    text = { Text(tr("编辑设备", "Edit device")) },
                    onClick = { menuOpen = false; onEdit() },
                )
                DropdownMenuItem(
                    text = { Text(tr("删除设备", "Delete device"), color = ownwardColors.Danger) },
                    onClick = { menuOpen = false; onDelete() },
                )
            }
        }
    }
}

@Composable
private fun DeviceEditorDialog(
    state: DeviceDialogState,
    registry: ServerRegistrySnapshot,
    app: App,
    onDismiss: () -> Unit,
    onSave: (String, Boolean) -> Unit,
) {
    val editing = (state as? DeviceDialogState.Edit)?.profile
    val hasSavedToken = editing != null && registry.hasSavedToken(editing.id)
    var name by remember(state) { mutableStateOf(editing?.name.orEmpty()) }
    var url by remember(state) { mutableStateOf(editing?.baseUrl.orEmpty()) }
    var token by remember(state) { mutableStateOf("") }
    var clearSavedToken by remember(state) { mutableStateOf(false) }
    val addressChanged = editing != null && !ServerProfilesLogic.sameUrl(editing.baseUrl, url)
    var saving by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()

    AlertDialog(
        onDismissRequest = { if (!saving) onDismiss() },
        title = {
            Text(if (editing == null) tr("添加设备", "Add device") else tr("编辑设备", "Edit device"))
        },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                OutlinedTextField(
                    value = name,
                    onValueChange = { name = it },
                    label = { Text(tr("设备名称（可选）", "Device name (optional)")) },
                    placeholder = { Text(tr("留空自动获取主机名", "Leave blank to use host name")) },
                    singleLine = true,
                    enabled = !saving,
                    modifier = Modifier.fillMaxWidth(),
                )
                OutlinedTextField(
                    value = url,
                    onValueChange = { url = it },
                    label = { Text(tr("服务地址", "Server address")) },
                    placeholder = { Text(tr("https://your-domain 或 http://192.168.x.x:4517", "https://your-domain or http://192.168.x.x:4517")) },
                    singleLine = true,
                    enabled = !saving,
                    modifier = Modifier.fillMaxWidth(),
                )
                OutlinedTextField(
                    value = token,
                    onValueChange = {
                        token = it
                        if (it.isNotEmpty()) clearSavedToken = false
                    },
                    label = { Text("API Token") },
                    placeholder = {
                        Text(
                            if (hasSavedToken && !clearSavedToken) {
                                if (addressChanged) tr("新地址请重新输入令牌", "Enter a token for the new address")
                                else tr("留空沿用已保存令牌", "Leave blank to keep saved token")
                            } else {
                                tr("本地/免鉴权部署可留空", "Optional for local or no-auth")
                            },
                        )
                    },
                    visualTransformation = PasswordVisualTransformation(),
                    singleLine = true,
                    enabled = !saving,
                    modifier = Modifier.fillMaxWidth(),
                )
                if (hasSavedToken && token.isEmpty()) {
                    Row(
                        Modifier.fillMaxWidth().clickable(enabled = !saving) { clearSavedToken = !clearSavedToken },
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Checkbox(checked = clearSavedToken, onCheckedChange = { clearSavedToken = it }, enabled = !saving)
                        Spacer(Modifier.width(4.dp))
                        Text(tr("清除已保存令牌", "Clear saved token"), style = MaterialTheme.typography.bodySmall)
                    }
                }
                if (error != null) {
                    Text(error!!, color = ownwardColors.Danger, style = MaterialTheme.typography.bodySmall)
                }
            }
        },
        confirmButton = {
            TextButton(
                enabled = !saving && url.isNotBlank(),
                onClick = {
                    val normalized = ServerProfilesLogic.normalizeUrl(url)
                    if (normalized == null) {
                        error = ServerProfileException.InvalidUrl().message
                        return@TextButton
                    }
                    val trimmedName = name.trim()
                    val trimmedToken = token.trim()

                    if (editing != null) {
                        val urlUnchanged = ServerProfilesLogic.sameUrl(editing.baseUrl, normalized)
                        // 仅修改别名时直接落盘，不触发网络验证或重建连接
                        if (urlUnchanged && trimmedToken.isEmpty() && !clearSavedToken) {
                            saving = true
                            scope.launch {
                                try {
                                    app.settings.renameDevice(editing.id, trimmedName)
                                    onSave(tr("已更新设备名称", "Device name updated"), false)
                                } catch (e: Exception) {
                                    error = e.message ?: tr("保存失败", "Could not save changes")
                                } finally {
                                    saving = false
                                }
                            }
                            return@TextButton
                        }
                        val conflict = registry.profiles.firstOrNull { it.id != editing.id && ServerProfilesLogic.sameUrl(it.baseUrl, normalized) }
                        if (conflict != null) {
                            error = ServerProfileException.DuplicateUrl(conflict.displayName).message
                            return@TextButton
                        }
                        val tokenUpdate = if (clearSavedToken) "" else trimmedToken.ifEmpty { null }
                        val effectiveToken = try {
                            ServerProfilesLogic.editToken(registry, editing.id, normalized, tokenUpdate)
                        } catch (e: ServerProfileException) {
                            error = e.message
                            return@TextButton
                        }
                        saving = true
                        error = null
                        scope.launch {
                            val probe = OwnwardClient(normalized, effectiveToken)
                            try {
                                val st = probe.state()
                                val resolvedName = trimmedName.ifEmpty { st.hostName.orEmpty() }
                                val isEditingActive = registry.activeProfileId == editing.id
                                app.settings.updateDevice(
                                    id = editing.id,
                                    baseUrl = normalized,
                                    token = tokenUpdate,
                                    name = resolvedName,
                                    activate = isEditingActive,
                                )
                                onSave(tr("设备已更新", "Device updated"), isEditingActive)
                            } catch (e: Exception) {
                                error = tr("连接失败：${e.message}", "Connection failed: ${e.message}")
                            } finally {
                                probe.close()
                                saving = false
                            }
                        }
                    } else {
                        saving = true
                        error = null
                        scope.launch {
                            val existingSame = registry.profiles.firstOrNull { ServerProfilesLogic.sameUrl(it.baseUrl, normalized) }
                            val effectiveToken = trimmedToken.ifEmpty { existingSame?.let { registry.tokenFor(it.id) }.orEmpty() }
                            val probe = OwnwardClient(normalized, effectiveToken)
                            try {
                                val st = probe.state()
                                val resolvedName = trimmedName.ifEmpty { st.hostName.orEmpty() }
                                app.settings.addOrUpdateDevice(
                                    baseUrl = normalized,
                                    token = trimmedToken,
                                    name = resolvedName,
                                    activate = true,
                                )
                                onSave(tr("已连接设备", "Device connected"), true)
                            } catch (e: Exception) {
                                error = tr("连接失败：${e.message}", "Connection failed: ${e.message}")
                            } finally {
                                probe.close()
                                saving = false
                            }
                        }
                    }
                },
            ) {
                if (saving) {
                    CircularProgressIndicator(Modifier.size(16.dp), strokeWidth = 2.dp)
                } else {
                    Text(if (editing == null) tr("连接", "Connect") else tr("保存", "Save"))
                }
            }
        },
        dismissButton = {
            TextButton(enabled = !saving, onClick = onDismiss) {
                Text(tr("取消", "Cancel"))
            }
        },
    )
}

/** 语言三选一：整行可点、Role.RadioButton（TalkBack 念「单选按钮，已选中」），选中项变了就存下并重启进程 */
@Composable
private fun LanguagePicker() {
    val context = LocalContext.current
    var choice by remember { mutableStateOf(UiLang.choice(context)) }
    val labels = mapOf(
        "auto" to tr("跟随系统", "System default"),
        "zh" to "中文",
        "en" to "English",
    )
    Surface(shape = MaterialTheme.shapes.medium, color = MaterialTheme.colorScheme.surface, modifier = Modifier.fillMaxWidth()) {
        Column(Modifier.selectableGroup()) {
            UiLang.CHOICES.forEachIndexed { i, c ->
                if (i > 0) HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
                Row(
                    Modifier.fillMaxWidth()
                        .selectable(selected = choice == c, role = Role.RadioButton) {
                            if (choice == c) return@selectable
                            choice = c
                            if (UiLang.save(context, c)) restartApp(context)
                        }
                        .heightIn(min = 48.dp)
                        .padding(horizontal = 14.dp, vertical = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    RadioButton(selected = choice == c, onClick = null)
                    Spacer(Modifier.width(12.dp))
                    Text(labels[c].orEmpty(), style = MaterialTheme.typography.bodyMedium)
                }
            }
        }
    }
    Spacer(Modifier.height(4.dp))
    Text(
        tr("切换后 App 会重新打开", "The app restarts after switching"),
        style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
        modifier = Modifier.padding(horizontal = 4.dp),
    )
}

/** 重启进程回到首页：新进程按存下的选择定语言 */
private fun restartApp(context: android.content.Context) {
    val launch = context.packageManager.getLaunchIntentForPackage(context.packageName) ?: return
    context.startActivity(Intent.makeRestartActivityTask(launch.component))
    Runtime.getRuntime().exit(0)
}

/** 「关于」卡片里的一行：标题 + 副标题，右侧可放进度圈 / 红点 / 外链图标 */
@Composable
private fun AboutRow(title: String, subtitle: String, enabled: Boolean = true, trailing: @Composable () -> Unit = {}, onClick: () -> Unit) {
    Row(
        Modifier.fillMaxWidth().clickable(enabled = enabled, onClick = onClick).padding(horizontal = 14.dp, vertical = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(Modifier.weight(1f)) {
            Text(title, style = MaterialTheme.typography.bodyMedium)
            Text(subtitle, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        Spacer(Modifier.width(12.dp))
        trailing()
    }
}

@Composable
private fun ExternalLinkIcon() {
    Icon(Icons.AutoMirrored.Outlined.OpenInNew, contentDescription = tr("打开链接", "Open link"), modifier = Modifier.size(18.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
}

/** 设置页那一行时区说明：列表 / 今日 / 来源的时间都按 daemon 的 config.timezone 显示；老 daemon 不下发就说按手机本地 */
internal fun serverTimezoneNote(serverTz: String?, deviceTz: String): String = when {
    serverTz.isNullOrBlank() -> tr("时间按手机本地时区（$deviceTz）显示：服务端没下发时区", "Times use the phone's local time zone ($deviceTz): the server didn't send one")
    serverTz == deviceTz -> tr("时间按服务端时区 $serverTz 显示（与手机一致）", "Times use the server time zone $serverTz (same as the phone)")
    else -> tr("时间按服务端时区 $serverTz 显示（手机是 $deviceTz）", "Times use the server time zone $serverTz (the phone is on $deviceTz)")
}
