package ai.ownward.app.ui

import android.content.Intent
import android.net.Uri
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.outlined.OpenInNew
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.RadioButton
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.ui.semantics.Role
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.core.content.FileProvider
import ai.ownward.app.App
import ai.ownward.app.BuildConfig
import ai.ownward.app.data.AppRelease
import ai.ownward.app.data.OwnwardClient
import ai.ownward.app.data.ServerConfig
import ai.ownward.app.ui.theme.ownwardColors
import kotlinx.coroutines.launch
import java.io.File
import java.util.Calendar

/** 公开仓库与项目主页：设置页「关于」里的两条外链（docs/app-guidelines.md 要求设置页必须能找到仓库）。 */
private const val REPO_URL = "https://github.com/whtis/ownward"
private const val HOMEPAGE_URL = "https://whtis.github.io/ownward/"

/**
 * 设置：服务器（地址 / token / 测试并保存）、关于（检查更新 / 源代码 / 项目主页）、页脚署名。
 * 版本号只在页脚出现一次；「检查更新」行的副标题说的是更新状态（有没有新版本），不再重复当前版本。
 * 更新检查的结果就近显示在「关于」卡片下面，不再混进服务器区的保存提示里。
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SettingsScreen(app: App, config: ServerConfig, onBack: () -> Unit) {
    var url by remember { mutableStateOf(config.baseUrl) }
    var token by remember { mutableStateOf(config.token) }
    var saving by remember { mutableStateOf(false) }
    var msg by remember { mutableStateOf<String?>(null) }
    var msgError by remember { mutableStateOf(false) }   // 颜色按结果定，不按文案里有没有「失败」（英文界面下认不出）
    var checking by remember { mutableStateOf(false) }
    var aboutMsg by remember { mutableStateOf<String?>(null) }
    var aboutError by remember { mutableStateOf(false) }
    var release by remember { mutableStateOf<AppRelease?>(null) }          // 正在弹窗展示的新版本
    var pending by remember { mutableStateOf<AppRelease?>(null) }          // 发现了但按了「以后再说」的新版本：行上留提示 + 侧栏红点
    var downloading by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    val context = LocalContext.current
    // 时间显示按服务端时区（/api/state.timezone），不按手机本地：这里写明是哪个
    var serverTz by remember { mutableStateOf<String?>(null) }
    androidx.compose.runtime.LaunchedEffect(config) {
        serverTz = runCatching { OwnwardClient(config.baseUrl.trim().trimEnd('/'), config.token.trim()).state().timezone }.getOrNull()
    }
    val open = { link: String -> context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(link)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }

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
            SectionHeader(tr("服务器", "Server"))
            OutlinedTextField(
                value = url, onValueChange = { url = it },
                label = { Text(tr("服务地址", "Server address")) }, singleLine = true,
                modifier = Modifier.fillMaxWidth(),
            )
            Spacer(Modifier.height(8.dp))
            OutlinedTextField(
                value = token, onValueChange = { token = it },
                label = { Text("API Token") }, singleLine = true,
                modifier = Modifier.fillMaxWidth(),
            )
            Spacer(Modifier.height(12.dp))
            if (msg != null) {
                Text(msg!!, style = MaterialTheme.typography.bodySmall,
                    color = if (msgError) ownwardColors.Danger else ownwardColors.Success)
                Spacer(Modifier.height(8.dp))
            }
            Button(
                onClick = {
                    saving = true; msg = null
                    scope.launch {
                        try {
                            OwnwardClient(url.trim().trimEnd('/'), token.trim()).state()
                            app.settings.save(url, token)
                            msg = tr("已保存", "Saved"); msgError = false
                        } catch (e: Exception) {
                            msg = tr("连接失败：${e.message}", "Connection failed: ${e.message}"); msgError = true
                        } finally {
                            saving = false
                        }
                    }
                },
                enabled = !saving,
            ) { Text(tr("测试并保存", "Test and save")) }
            Spacer(Modifier.height(8.dp))
            Text(
                serverTimezoneNote(serverTz, java.time.ZoneId.systemDefault().id),
                style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
            )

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
                            pending != null -> tr("可更新至 ${pending!!.versionName} (${pending!!.versionCode})", "Update available: ${pending!!.versionName} (${pending!!.versionCode})")
                            else -> tr("检查当前安装的版本是否有更新", "See whether a newer version is available")
                        },
                        enabled = !checking,
                        trailing = {
                            when {
                                checking -> CircularProgressIndicator(Modifier.size(16.dp), strokeWidth = 2.dp)
                                pending != null -> Box(Modifier.size(8.dp).background(ownwardColors.Danger, CircleShape))
                            }
                        },
                    ) {
                        // 已经发现过新版本：直接再弹一次，不用重新联网
                        pending?.let { release = it; return@AboutRow }
                        checking = true; aboutMsg = null
                        scope.launch {
                            try {
                                val r = app.client(config).appRelease()
                                if (r.versionCode > BuildConfig.VERSION_CODE) release = r
                                else { aboutMsg = tr("当前已是最新版本", "You're on the latest version"); aboutError = false; pending = null; app.updateAvailable.value = false }
                            } catch (e: Exception) {
                                aboutMsg = tr("检查失败：${e.message}", "Check failed: ${e.message}"); aboutError = true
                            } finally {
                                checking = false
                            }
                        }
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

    release?.let { r ->
        AlertDialog(
            onDismissRequest = { if (!downloading && !r.forceUpdate) { release = null; pending = r; app.updateAvailable.value = true } },
            title = { Text(tr("发现新版本", "New version available")) },
            text = {
                Column {
                    Text("${BuildConfig.VERSION_NAME} (${BuildConfig.VERSION_CODE}) → ${r.versionName} (${r.versionCode})")
                    if (r.notes.isNotBlank()) {
                        Spacer(Modifier.height(8.dp))
                        Text(r.notes, style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                    if (downloading) {
                        Spacer(Modifier.height(12.dp))
                        CircularProgressIndicator(Modifier.height(24.dp))
                    }
                }
            },
            confirmButton = {
                TextButton(
                    enabled = !downloading,
                    onClick = {
                        downloading = true
                        scope.launch {
                            try {
                                val apk = File(context.cacheDir, "ownward-update.apk")
                                app.client(config).downloadApk(
                                    dest = apk,
                                    downloadUrl = r.downloadUrl.takeIf { it.isNotBlank() },
                                    fallbackToDaemon = r.daemonFallbackAvailable,
                                    expectedSha256 = r.sha256,
                                )
                                val uri = FileProvider.getUriForFile(
                                    context, BuildConfig.APPLICATION_ID + ".fileprovider", apk
                                )
                                context.startActivity(Intent(Intent.ACTION_VIEW).apply {
                                    setDataAndType(uri, "application/vnd.android.package-archive")
                                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
                                })
                                release = null; pending = null; app.updateAvailable.value = false
                            } catch (e: Exception) {
                                aboutMsg = tr("下载失败：${e.message}", "Download failed: ${e.message}"); aboutError = true
                                release = null; pending = r; app.updateAvailable.value = true
                            } finally {
                                downloading = false
                            }
                        }
                    },
                ) { Text(tr("立即更新", "Update now")) }
            },
            dismissButton = if (r.forceUpdate) null else ({
                // 「以后再说」：行上保留可更新提示，侧栏设置按钮亮红点，直到装上新版或再查确认已是最新
                TextButton(enabled = !downloading, onClick = { release = null; pending = r; app.updateAvailable.value = true }) { Text(tr("以后再说", "Later")) }
            }),
        )
    }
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
