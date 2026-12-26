package ai.ownward.app.ui

import ai.ownward.app.BuildConfig
import ai.ownward.app.data.OwnwardClient
import ai.ownward.app.data.UpdateManager
import ai.ownward.app.data.UpdatePhase
import ai.ownward.app.data.UpdateUiState
import ai.ownward.app.ui.theme.ownwardColors
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.ArrowCircleUp
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material3.Button
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.ModalBottomSheetProperties
import androidx.compose.material3.SheetValue
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import androidx.lifecycle.compose.LocalLifecycleOwner

private fun formatMb(bytes: Long): String =
    if (bytes > 0L) String.format(java.util.Locale.US, "%.1f MB", bytes / (1024.0 * 1024.0)) else ""

/**
 * 移动端第 1 层非打扰提示：顶层空闲且无审批条时，每构建号最多展示一次的 5 秒底部轻胶囊。
 * 绝不使用暖色（审批专用）或危险红。
 */
@Composable
fun UpdateBottomPill(
    state: UpdateUiState,
    onAction: () -> Unit,
    onDismiss: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val rel = state.release ?: return
    val isReady = state.phase is UpdatePhase.Ready
    val label = if (isReady) {
        tr("Ownward v${rel.versionName} 已就绪", "Ownward v${rel.versionName} is ready")
    } else {
        tr("发现新版本 v${rel.versionName}", "Update available: v${rel.versionName}")
    }
    val actionText = if (isReady) tr("安装", "Install") else tr("查看", "View")

    Surface(
        modifier = modifier.fillMaxWidth().padding(horizontal = 16.dp),
        shape = MaterialTheme.shapes.large,
        color = ownwardColors.Surface2,
        border = BorderStroke(1.dp, ownwardColors.Outline),
        shadowElevation = 4.dp,
    ) {
        Row(
            Modifier.fillMaxWidth().clickable(onClick = onAction).padding(start = 12.dp, end = 6.dp, top = 8.dp, bottom = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Icon(Icons.Outlined.ArrowCircleUp, null, tint = ownwardColors.Accent, modifier = Modifier.size(18.dp))
            Spacer(Modifier.width(8.dp))
            Text(
                text = label,
                style = MaterialTheme.typography.bodySmall,
                fontWeight = FontWeight.Medium,
                color = ownwardColors.Text,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            TextButton(onClick = onAction) {
                Text(actionText, color = ownwardColors.Accent, fontWeight = FontWeight.SemiBold)
            }
            IconButton(onClick = onDismiss, modifier = Modifier.size(30.dp)) {
                Icon(Icons.Outlined.Close, tr("关闭", "Dismiss"), tint = ownwardColors.TextDim, modifier = Modifier.size(16.dp))
            }
        }
    }
}

/**
 * 移动端第 2 层入口：「更多」页顶部的内联克制更新卡。
 */
@Composable
fun UpdateMoreCard(
    state: UpdateUiState,
    onOpen: () -> Unit,
    onDismiss: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val rel = state.release ?: return
    val isReady = state.phase is UpdatePhase.Ready
    val downloading = state.phase as? UpdatePhase.Downloading
    val sizeText = formatMb(rel.sizeBytes)
    val title = if (isReady) {
        tr("Ownward v${rel.versionName} 已就绪", "Ownward v${rel.versionName} is ready")
    } else {
        tr("发现新版本 v${rel.versionName}", "New version v${rel.versionName}")
    }
    val sub = when {
        downloading != null -> {
            val pct = downloading.progress?.let { "${(it * 100).toInt()}%" } ?: ""
            tr("正在后台下载 $pct…", "Downloading in background $pct…")
        }
        isReady -> tr("已在后台完成校验，点击即可安装", "Verified in background, ready to install")
        sizeText.isNotEmpty() -> tr("约 $sizeText · 点击查看更新说明", "~$sizeText · Tap to view release notes")
        else -> tr("点击查看更新说明并升级", "Tap to view release notes")
    }

    Surface(
        modifier = modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 6.dp),
        shape = MaterialTheme.shapes.medium,
        color = ownwardColors.Surface1,
        border = BorderStroke(1.dp, ownwardColors.Outline),
    ) {
        Row(
            Modifier.fillMaxWidth().clickable(onClick = onOpen).padding(start = 14.dp, end = 6.dp, top = 12.dp, bottom = 12.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Icon(Icons.Outlined.ArrowCircleUp, null, tint = ownwardColors.Accent, modifier = Modifier.size(22.dp))
            Spacer(Modifier.width(12.dp))
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(title, style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.Medium, color = ownwardColors.Text)
                Text(sub, style = MaterialTheme.typography.bodySmall, color = ownwardColors.TextDim, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            TextButton(onClick = onOpen) {
                Text(if (isReady) tr("安装", "Install") else tr("更新", "Update"), color = ownwardColors.Accent, fontWeight = FontWeight.SemiBold)
            }
            if (!state.mandatory) {
                IconButton(onClick = onDismiss, modifier = Modifier.size(32.dp)) {
                    Icon(Icons.Outlined.Close, tr("跳过此版本", "Skip version"), tint = ownwardColors.TextDim, modifier = Modifier.size(16.dp))
                }
            }
        }
    }
}

// Material3 把 confirmValueChange 当作保存 SheetState 的键。回调一旦捕获整个
// UpdateUiState，每次进度变化都会重建面板并从 Hidden 重新播放展开动画。
@OptIn(ExperimentalMaterial3Api::class)
internal enum class UpdateSheetPolicy : (SheetValue) -> Boolean {
    Optional, Mandatory;

    override fun invoke(target: SheetValue) = this == Optional || target != SheetValue.Hidden
}

internal val UpdateUiState.sheetPolicy: UpdateSheetPolicy
    get() = if (mandatory) UpdateSheetPolicy.Mandatory else UpdateSheetPolicy.Optional

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun UpdateBottomSheet(
    state: UpdateUiState,
    updater: UpdateManager,
    client: OwnwardClient,
) {
    val rel = state.release ?: return
    val context = LocalContext.current
    val sheetState = rememberModalBottomSheetState(
        skipPartiallyExpanded = true,
        confirmValueChange = state.sheetPolicy,
    )
    val downloading = state.phase as? UpdatePhase.Downloading
    val failed = state.phase as? UpdatePhase.Failed
    val isReady = state.phase is UpdatePhase.Ready
    val sizeText = formatMb(rel.sizeBytes)

    // 下载属于应用，调起安装器的意图只属于用户点击时的这个前台面板。
    var installWhenReady by remember(rel.versionCode) { mutableStateOf(false) }
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    LifecycleEventEffect(Lifecycle.Event.ON_PAUSE) { installWhenReady = false }
    LaunchedEffect(isReady, failed) {
        if (failed != null) installWhenReady = false
        if (isReady && installWhenReady) {
            installWhenReady = false
            if (lifecycle.currentState == Lifecycle.State.RESUMED && sheetState.targetValue != SheetValue.Hidden &&
                updater.state.value.sheetOpen
            ) {
                updater.installReadyApk(context)
            }
        }
    }

    ModalBottomSheet(
        onDismissRequest = updater::closeSheet,
        properties = ModalBottomSheetProperties(shouldDismissOnBackPress = !state.mandatory),
        sheetState = sheetState,
        containerColor = ownwardColors.Surface1,
    ) {
        Column(
            Modifier.fillMaxWidth().navigationBarsPadding().padding(horizontal = 20.dp, vertical = 8.dp),
        ) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Icon(Icons.Outlined.ArrowCircleUp, null, tint = ownwardColors.Accent, modifier = Modifier.size(22.dp))
                Text(
                    text = if (isReady) tr("新版本已就绪", "Update ready") else tr("发现新版本", "Update available"),
                    style = MaterialTheme.typography.titleMedium,
                    color = ownwardColors.Text,
                )
            }
            Spacer(Modifier.height(6.dp))
            Text(
                text = "v${BuildConfig.VERSION_NAME} (${BuildConfig.VERSION_CODE}) → v${rel.versionName} (${rel.versionCode})" +
                    if (sizeText.isNotEmpty()) " · $sizeText" else "",
                style = MaterialTheme.typography.bodySmall,
                color = ownwardColors.TextDim,
            )

            if (rel.notes.isNotBlank()) {
                Spacer(Modifier.height(12.dp))
                Surface(
                    shape = MaterialTheme.shapes.small,
                    color = ownwardColors.Surface2,
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    MarkdownText(
                        text = rel.notes,
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(max = 220.dp)
                            .verticalScroll(rememberScrollState())
                            .padding(12.dp),
                    )
                }
            }

            if (downloading != null) {
                Spacer(Modifier.height(14.dp))
                if (downloading.progress != null) {
                    LinearProgressIndicator(
                        progress = { downloading.progress },
                        modifier = Modifier.fillMaxWidth(),
                        color = ownwardColors.Accent,
                    )
                    Spacer(Modifier.height(6.dp))
                    val pct = (downloading.progress * 100).toInt()
                    val dlText = if (downloading.totalBytes > 0L) {
                        "${formatMb(downloading.downloadedBytes)} / ${formatMb(downloading.totalBytes)} ($pct%)"
                    } else {
                        "$pct%"
                    }
                    Text(tr("正在下载并校验… $dlText", "Downloading & verifying… $dlText"), style = MaterialTheme.typography.bodySmall, color = ownwardColors.TextDim)
                } else {
                    LinearProgressIndicator(modifier = Modifier.fillMaxWidth(), color = ownwardColors.Accent)
                    Spacer(Modifier.height(6.dp))
                    Text(tr("正在下载并校验…", "Downloading & verifying…"), style = MaterialTheme.typography.bodySmall, color = ownwardColors.TextDim)
                }
            }

            if (failed != null) {
                Spacer(Modifier.height(10.dp))
                Text(failed.message, style = MaterialTheme.typography.bodySmall, color = ownwardColors.Danger)
            }

            Spacer(Modifier.height(18.dp))
            Row(
                Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(10.dp, Alignment.End),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                if (downloading != null) {
                    if (!state.mandatory) {
                        TextButton(onClick = updater::closeSheet) {
                            Text(tr("收起并继续下载", "Continue in background"))
                        }
                    }
                    return@Row
                }
                if (!state.mandatory) {
                    TextButton(onClick = updater::dismissCurrent) {
                        Text(tr("跳过此版本", "Skip version"), color = ownwardColors.TextDim)
                    }
                }
                Button(
                    onClick = {
                        if (isReady) {
                            updater.installReadyApk(context)
                            updater.closeSheet()
                        } else {
                            if (updater.startDownload(client, rel)) installWhenReady = true
                        }
                    },
                ) {
                    Text(
                        when {
                            isReady -> tr("立即安装", "Install now")
                            failed != null -> tr("重试下载", "Retry download")
                            sizeText.isNotEmpty() -> tr("下载并安装（$sizeText）", "Download & install ($sizeText)")
                            else -> tr("下载并安装", "Download & install")
                        },
                    )
                }
            }
            Spacer(Modifier.height(12.dp))
        }
    }
}
