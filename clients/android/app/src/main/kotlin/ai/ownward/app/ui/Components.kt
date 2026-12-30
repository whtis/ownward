package ai.ownward.app.ui

import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.semantics
import android.net.Uri
import android.os.Build
import android.widget.Toast
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.StartOffset
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.LocalIndication
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.wrapContentSize
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.selection.DisableSelection
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.ArrowUpward
import androidx.compose.material.icons.filled.AttachFile
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Image
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.filled.KeyboardArrowUp
import androidx.compose.material.icons.filled.Search
import androidx.compose.material.icons.filled.Stop
import androidx.compose.material.icons.filled.Warning
import androidx.compose.material.icons.automirrored.outlined.InsertDriveFile
import androidx.compose.material.icons.outlined.AttachFile
import androidx.compose.material.icons.outlined.Code
import androidx.compose.material.icons.outlined.Description
import androidx.compose.material.icons.outlined.FolderZip
import androidx.compose.material.icons.outlined.Image
import androidx.compose.material.icons.outlined.PlayCircle
import androidx.compose.material.icons.outlined.Slideshow
import androidx.compose.material.icons.outlined.TableChart
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.widthIn
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.LocalLifecycleOwner
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.runtime.LaunchedEffect
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.repeatOnLifecycle
import ai.ownward.app.data.AssistantUpload
import ai.ownward.app.data.OwnwardClient
import ai.ownward.app.data.DevMsg
import ai.ownward.app.data.OutImage
import ai.ownward.app.data.PendingPerm
import ai.ownward.app.data.PlanStep
import ai.ownward.app.data.QueuedView
import ai.ownward.app.data.UploadLimits
import ai.ownward.app.ui.theme.ownwardColors
import kotlinx.coroutines.delay
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

/**
 * 生命周期感知轮询：仅前台（STARTED）时运行，离开页面自动取消。
 * intervalMs 由调用方每轮返回，便于「运行中 2.5s / 空闲 10s」的动态节奏。
 */
@Composable
fun Poller(key: Any?, tick: suspend () -> Long) {
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val latest by rememberUpdatedState(tick)
    LaunchedEffect(key, lifecycle) {
        lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            while (true) {
                val interval = try {
                    latest()
                } catch (e: Exception) {
                    8000L // 失败退避
                }
                delay(interval)
            }
        }
    }
}

/** ISO 时间串（服务端 toISOString / +08:00 偏移都可能出现）→ 相对时间 */
fun timeAgoIso(iso: String): String = runCatching {
    timeAgo(java.time.OffsetDateTime.parse(iso).toInstant().toEpochMilli())
}.getOrElse {
    runCatching { timeAgo(java.time.Instant.parse(iso).toEpochMilli()) }.getOrDefault("")
}

fun timeAgo(epochMs: Long): String {
    if (epochMs <= 0) return ""
    val diff = (System.currentTimeMillis() - epochMs) / 1000
    return when {
        diff < 60 -> tr("刚刚", "just now")
        diff < 3600 -> tr("${diff / 60} 分钟前", "${diff / 60} min ago")
        diff < 86400 -> tr("${diff / 3600} 小时前", "${diff / 3600} h ago")
        else -> tr("${diff / 86400} 天前", "${diff / 86400} d ago")
    }
}

@Composable
fun StatusDot(color: Color, modifier: Modifier = Modifier) {
    Box(modifier.size(8.dp).background(color, CircleShape))
}

@Composable
fun SectionHeader(text: String) {
    Text(
        text,
        style = MaterialTheme.typography.labelLarge,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
        modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp),
    )
}

// ---- 搜索与列表行（侧边栏与任务页共用，两处口径/样式不会各走各的）----

/** 搜索命中：空查询全放行；任一字段包含即命中（忽略大小写） */
fun searchHit(query: String, vararg fields: String?): Boolean {
    val q = query.trim()
    return q.isEmpty() || fields.any { it?.contains(q, ignoreCase = true) == true }
}

/** 新 daemon 给真实 provider；老 daemon 回退到 mode。 */
fun engineLabel(mode: String, backend: String? = null, providerId: String? = null): String =
    providerId?.takeIf { it.isNotBlank() }
        ?: backend?.takeIf { it.isNotBlank() }
        ?: when {
            mode.startsWith("codex") -> "codex"
            mode.startsWith("codebuddy") -> "codebuddy"
            mode.startsWith("agy") -> "agy"
            mode.startsWith("pi") -> "pi"
            else -> "claude"
        }

/** 列表行副标题：「项目 · 引擎 · 时间」，空段自动省略 */
fun sessionSub(vararg parts: String): String = parts.filter { it.isNotBlank() }.joinToString(" · ")

/** 圆形图标钮（顶栏「搜索」等）：看上去 40dp 的圆，可点区域 48dp（无障碍触控目标下限），描述给读屏 */
@Composable
fun RoundIconButton(icon: ImageVector, desc: String, onClick: () -> Unit) {
    Surface(
        onClick = onClick,
        shape = CircleShape,
        color = Color.Transparent,
        modifier = Modifier.size(48.dp).semantics { role = Role.Button },
    ) {
        Box(contentAlignment = Alignment.Center) {
            Box(Modifier.size(40.dp).background(MaterialTheme.colorScheme.surfaceVariant, CircleShape), contentAlignment = Alignment.Center) {
                Icon(icon, desc, modifier = Modifier.size(20.dp))
            }
        }
    }
}

/**
 * 系统「移除动画」（开发者选项 / 无障碍里的 animator_duration_scale = 0）：sheet 出入、呼吸点、按钮形变一律不做。
 * Compose 的动画本身也按这个比例缩放，这里是给无限循环与自定义过渡兜底，并让调用方能直接跳到终态。
 */
@Composable
fun reduceMotion(): Boolean {
    val context = androidx.compose.ui.platform.LocalContext.current
    return remember(context) {
        runCatching {
            android.provider.Settings.Global.getFloat(context.contentResolver, android.provider.Settings.Global.ANIMATOR_DURATION_SCALE, 1f) == 0f
        }.getOrDefault(false)
    }
}

/** 药丸搜索框：原位替换标题（ChatGPT 同款）。展开即抢焦点弹键盘，X 关闭并清空 */
@Composable
fun SearchField(
    value: String,
    onValueChange: (String) -> Unit,
    onClose: () -> Unit,
    modifier: Modifier = Modifier,
    placeholder: String = tr("搜索任务、会话、对话", "Search tasks, sessions, chats"),
    persistent: Boolean = false,
) {
    val focus = remember { FocusRequester() }
    val focusManager = androidx.compose.ui.platform.LocalFocusManager.current
    Surface(shape = if (persistent) RoundedCornerShape(14.dp) else CircleShape,
        color = MaterialTheme.colorScheme.surfaceVariant, modifier = modifier.heightIn(min = 48.dp)) {
        Row(Modifier.padding(start = 14.dp, end = 4.dp), verticalAlignment = Alignment.CenterVertically) {
            BasicTextField(
                value = value,
                onValueChange = onValueChange,
                singleLine = true,
                keyboardOptions = androidx.compose.foundation.text.KeyboardOptions(
                    imeAction = androidx.compose.ui.text.input.ImeAction.Search,
                ),
                keyboardActions = androidx.compose.foundation.text.KeyboardActions(onSearch = { focusManager.clearFocus() }),
                textStyle = MaterialTheme.typography.bodyLarge.copy(color = ownwardColors.Text),
                cursorBrush = SolidColor(ownwardColors.Accent),
                modifier = Modifier.weight(1f).focusRequester(focus),
                decorationBox = { field ->
                    Row(Modifier.heightIn(min = 48.dp), verticalAlignment = Alignment.CenterVertically) {
                        Icon(Icons.Filled.Search, null, tint = ownwardColors.TextDim, modifier = Modifier.size(18.dp))
                        Spacer(Modifier.width(8.dp))
                        Box(Modifier.weight(1f), contentAlignment = Alignment.CenterStart) {
                            if (value.isEmpty()) Text(
                                placeholder, maxLines = 1, overflow = TextOverflow.Ellipsis,
                                style = MaterialTheme.typography.bodyMedium, color = ownwardColors.TextDim,
                            )
                            field()
                        }
                    }
                },
            )
            if (!persistent || value.isNotEmpty()) IconButton(onClick = onClose) {
                Icon(Icons.Filled.Close, if (persistent) tr("清空搜索", "Clear search") else tr("关闭搜索", "Close search"), modifier = Modifier.size(18.dp))
            }
        }
    }
    if (!persistent) LaunchedEffect(Unit) { focus.requestFocus() }
}

/**
 * 列表行：状态点 + 标题一行 + 「项目 · 引擎 · 时间」一行。
 * 紧凑（两行 ~52dp）是刻意的——任务/会话动辄上百条，卡片式三行的列表滚不到底。
 */
@Composable
fun EntityRow(
    title: String,
    sub: String,
    dot: Color? = null,
    selected: Boolean = false,
    trailing: (@Composable () -> Unit)? = null, // 行尾动作（如列表页的删除钮）；抽屉里不给
    onClick: () -> Unit,
) {
    Surface(
        shape = MaterialTheme.shapes.medium,
        color = if (selected) MaterialTheme.colorScheme.surfaceContainerHighest else Color.Transparent,
        // clickable 把状态点 / 标题 / 副标题合成一个读屏元素；行至少 48dp 高（单行副标题为空时也够触控下限）
        modifier = Modifier.fillMaxWidth().padding(horizontal = 8.dp, vertical = 1.dp).clickable(onClick = onClick),
    ) {
        Row(
            Modifier.heightIn(min = 48.dp).padding(start = 12.dp, end = if (trailing == null) 12.dp else 4.dp, top = 8.dp, bottom = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (dot != null) {
                StatusDot(dot)
                Spacer(Modifier.width(10.dp))
            }
            Column(Modifier.weight(1f)) {
                Text(title, style = MaterialTheme.typography.bodyMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                if (sub.isNotBlank()) Text(
                    sub, style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 1, overflow = TextOverflow.Ellipsis,
                )
            }
            trailing?.invoke()
        }
    }
}

// ---- 长按复制 ----

/**
 * 长按复制整条消息。流式输出途中同样可用——复制的是当前已经吐出来的那部分，
 * 所以 text 传 lambda（每次长按现取），不能在组合时把字符串定死。
 *
 * 用 combinedClickable 而不是 detectTapGestures：前者是列表里的标准手势，
 * 与 LazyColumn 的滚动判定协作正确（后者会吃掉 down 事件，按住再滑动就滚不动了）。
 * indication = null：点一下不该有涟漪（点击本身不做事），反馈交给震动 + 系统剪贴板提示。
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
fun copyOnLongPress(
    onClick: () -> Unit = {},
    indicate: Boolean = false,
    text: () -> String,
): Modifier {
    val clipboard = LocalClipboardManager.current
    val haptics = LocalHapticFeedback.current
    val context = LocalContext.current
    val latest by rememberUpdatedState(text)
    val onTap by rememberUpdatedState(onClick)
    val interaction = remember { MutableInteractionSource() }
    return Modifier.combinedClickable(
        interactionSource = interaction,
        indication = if (indicate) LocalIndication.current else null,
        onClick = { onTap() },
        onLongClickLabel = tr("复制", "Copy"),
        onLongClick = {
            val t = latest().trim()
            if (t.isNotEmpty()) {
                clipboard.setText(AnnotatedString(t))
                haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                // Android 13+ 系统自带剪贴板提示条，再弹 Toast 就是两条重复反馈
                if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
                    Toast.makeText(context, tr("已复制", "Copied"), Toast.LENGTH_SHORT).show()
                }
            }
        },
    )
}

@Composable
fun ErrorBanner(msg: String?) {
    if (msg.isNullOrBlank()) return
    Surface(
        color = ownwardColors.Danger.copy(alpha = 0.15f),
        shape = MaterialTheme.shapes.medium,
        modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp),
    ) {
        Text(
            msg,
            color = ownwardColors.Danger,
            style = MaterialTheme.typography.bodySmall,
            modifier = Modifier.padding(10.dp),
        )
    }
}

// ---- 提问卡的选项（DecisionModel.questionOf 解析 AskUserQuestion 用）----

data class AskOption(val label: String, val description: String)

// ---- 任务会话消息 ----

@Composable
fun DevMessageRow(
    msg: DevMsg,
    client: OwnwardClient,
    allMsgs: List<DevMsg> = emptyList(),
    msgIndex: Int = -1,
    readOnlyAsk: Boolean = true,
    onSubmitAsk: (suspend (text: String) -> Boolean)? = null,
) {
    // 图片行（agent 截图/读图）：不折叠进工具行，直接内联展示
    if (msg.role == "tool" && msg.name == "image") {
        MsgImages(msg.images, client)
        return
    }
    if (isAskToolMsg(msg)) {
        val card = msg.askUser
        Box(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 6.dp)) {
            if (card != null && card.questions.isNotEmpty()) {
                SessionAskCard(
                    card = card,
                    msgs = allMsgs,
                    askIndex = msgIndex,
                    readOnly = readOnlyAsk,
                    onSubmit = onSubmitAsk,
                )
            } else {
                Surface(
                    shape = RoundedCornerShape(12.dp),
                    color = ownwardColors.Surface2,
                    border = BorderStroke(1.dp, ownwardColors.OutlineFaint),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Box(Modifier.padding(12.dp)) {
                        MessageBody(msg.text) { MarkdownText(msg.text) }
                    }
                }
            }
        }
        return
    }
    if (msg.isRoleNotice()) {
        RoleNoticeDivider(msg.text)
        return
    }
    val line = msg.shareLine(msgIndex)
    when (msg.role) {
        "user" -> {
            val body = remember(msg.text) { parseUserMessage(msg.text).body }
            MessageBody(body, Modifier.fillMaxWidth().padding(start = 56.dp, end = 16.dp, top = 8.dp), line,
                source = msg.quoteSource(body), sentQuote = msg.quote) {
                Surface(shape = RoundedCornerShape(20.dp), color = ownwardColors.UserBubble) {
                    UserMessageContent(msg.text, Modifier.padding(horizontal = 14.dp, vertical = 10.dp))
                }
            }
        }
        "assistant" -> MessageBody(msg.text, Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 6.dp), line,
            source = msg.quoteSource(), sentQuote = msg.quote) {
            MarkdownText(msg.text)
        }
        "tool" -> ToolRow(name = msg.name ?: "tool", text = msg.text)
        else -> MessageBody(msg.text, Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp), line) {
            if (msg.role == "system" && msg.name == "role-report") {
                Surface(
                    shape = RoundedCornerShape(12.dp),
                    color = ownwardColors.Surface2,
                    border = BorderStroke(1.dp, ownwardColors.OutlineFaint),
                    modifier = Modifier.fillMaxWidth(),
                ) { MarkdownText(msg.text, Modifier.padding(12.dp)) }
            } else {
                InlineText(rememberInline(msg.text, plain = true), style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
    }
    MsgImages(msg.images, client, alignEnd = msg.role == "user") // 用户消息带附件时，缩略图跟在气泡下、同样靠右
}

/** 文件类型图标：全部采用 Material Outlined 线框图标，不使用 emoji */
private fun fileKindIcon(kind: UserFileKind): ImageVector = when (kind) {
    UserFileKind.DOC -> Icons.Outlined.Description
    UserFileKind.SHEET -> Icons.Outlined.TableChart
    UserFileKind.SLIDE -> Icons.Outlined.Slideshow
    UserFileKind.CODE -> Icons.Outlined.Code
    UserFileKind.ARCHIVE -> Icons.Outlined.FolderZip
    UserFileKind.IMAGE -> Icons.Outlined.Image
    UserFileKind.MEDIA -> Icons.Outlined.PlayCircle
    UserFileKind.FILE -> Icons.AutoMirrored.Outlined.InsertDriveFile
}

/** 结构化文件附件卡片列表：只展类型图标、文件名（单行省略）与弱化格式/大小，隐藏本机绝对路径 */
@Composable
fun UserFileCards(files: List<UserFileAttachment>, modifier: Modifier = Modifier) {
    if (files.isEmpty()) return
    Column(modifier, verticalArrangement = Arrangement.spacedBy(6.dp)) {
        files.forEach { file ->
            Surface(
                shape = RoundedCornerShape(10.dp),
                color = ownwardColors.Surface2,
                border = BorderStroke(1.dp, ownwardColors.OutlineFaint),
            ) {
                Row(
                    Modifier.padding(start = 8.dp, end = 11.dp, top = 7.dp, bottom = 7.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(9.dp),
                ) {
                    Box(
                        Modifier
                            .size(28.dp)
                            .clip(RoundedCornerShape(6.dp))
                            .background(ownwardColors.Surface3),
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(
                            fileKindIcon(file.kind),
                            contentDescription = null,
                            tint = MaterialTheme.colorScheme.onSurfaceVariant,
                            modifier = Modifier.size(16.dp),
                        )
                    }
                    Column(verticalArrangement = Arrangement.spacedBy(1.dp)) {
                        Text(
                            file.name,
                            style = MaterialTheme.typography.labelLarge,
                            color = MaterialTheme.colorScheme.onSurface,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        Text(
                            file.subtitle,
                            style = MaterialTheme.typography.labelSmall.copy(fontFamily = FontFamily.Monospace),
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
            }
        }
    }
}

/** 解析后的用户消息内容：分离 📎×N 计数徽标、正文与末尾 [附件] 文件卡片 */
@Composable
fun UserMessageContent(
    text: String,
    modifier: Modifier = Modifier,
    compact: Boolean = false,
    maxLines: Int = Int.MAX_VALUE,
    overflow: TextOverflow = TextOverflow.Clip,
) {
    val parsed = remember(text) { parseUserMessage(text) }
    val hasBody = parsed.body.isNotBlank()
    Column(modifier, verticalArrangement = Arrangement.spacedBy(6.dp)) {
        if (parsed.attachments > 0) DisableSelection {
            Surface(
                shape = RoundedCornerShape(6.dp),
                color = ownwardColors.Surface2,
                border = BorderStroke(1.dp, ownwardColors.OutlineFaint),
            ) {
                Row(
                    Modifier.padding(horizontal = 7.dp, vertical = 3.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Icon(
                        Icons.Outlined.AttachFile,
                        contentDescription = null,
                        tint = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.size(12.dp),
                    )
                    Text(
                        tr("附件 ×${parsed.attachments}", "Attachment ×${parsed.attachments}"),
                        style = MaterialTheme.typography.labelSmall.copy(fontFamily = FontFamily.Monospace),
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
        }
        if (hasBody) {
            InlineText(
                rememberInline(parsed.body, plain = true),
                style = if (compact) MaterialTheme.typography.bodyMedium else MaterialTheme.typography.bodyLarge,
                maxLines = maxLines,
                overflow = overflow,
            )
        }
        if (parsed.files.isNotEmpty()) DisableSelection {
            UserFileCards(parsed.files)
        }
    }
}

/** 「已带上角色「X」的记忆」：两侧细线夹一行小字，跟 web 的 handoff-divider 一个样子 */
@Composable
private fun RoleNoticeDivider(text: String) {
    Row(
        Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(Modifier.weight(1f).height(1.dp).background(ownwardColors.OutlineFaint))
        Text(
            text,
            style = MaterialTheme.typography.labelSmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            textAlign = androidx.compose.ui.text.style.TextAlign.Center,
            modifier = Modifier.padding(horizontal = 10.dp).weight(4f, fill = false),
        )
        Box(Modifier.weight(1f).height(1.dp).background(ownwardColors.OutlineFaint))
    }
}

/** 消息图片条：横向可滚。用户发的图靠右（跟气泡一边），agent 的图靠左。
 *  横滚容器给子项无限宽度，Row 自己没有多余空间可排——靠右只能靠外层 Box 把整条 Row 对齐到末端。 */
@Composable
private fun MsgImages(images: List<String>?, client: OwnwardClient, alignEnd: Boolean = false) {
    if (images.isNullOrEmpty()) return
    val context = LocalContext.current
    val auth = client.authHeader()
    val urls = remember(images, client) { images.map(client::absUrl) }
    var viewing by remember { mutableStateOf<Int?>(null) }
    viewing?.let { ImageViewer(urls, it, auth) { viewing = null } }
    Box(
        Modifier
            .fillMaxWidth()
            .padding(start = if (alignEnd) 56.dp else 16.dp, end = 16.dp, top = 4.dp, bottom = 4.dp),
        contentAlignment = if (alignEnd) Alignment.CenterEnd else Alignment.CenterStart,
    ) {
    Row(
        Modifier.horizontalScroll(rememberScrollState()),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        urls.forEachIndexed { i, url ->
            val req = remember(url, auth) { ownwardImageRequest(context, url, auth).build() }
            coil.compose.AsyncImage(
                model = req,
                contentDescription = null,
                modifier = Modifier
                    .heightIn(min = 120.dp, max = 240.dp)
                    .widthIn(min = 120.dp)
                    .clip(RoundedCornerShape(12.dp))
                    .background(MaterialTheme.colorScheme.surfaceVariant)
                    .viewerThumb(i, urls.size) { viewing = i },
            )
        }
    }
    }
}

// ---- 连续工具调用折叠 ----

// 分组规则（FeedItem / foldToolRuns / toolRunSubtitle）在 Feed.kt——那边不碰 Compose，能直接跑 JVM 测试

/** 会话流一项的渲染入口。live = 这是流的末尾且本轮还在跑（调用方按倒序下标 i==0 判断）。 */
@Composable
fun FeedRow(
    item: FeedItem,
    live: Boolean,
    client: OwnwardClient,
    allMsgs: List<DevMsg> = emptyList(),
    msgIndex: Int = -1,
    readOnlyAsk: Boolean = true,
    onSubmitAsk: (suspend (text: String) -> Boolean)? = null,
) {
    when (item) {
        is FeedItem.One -> DevMessageRow(
            msg = item.msg,
            client = client,
            allMsgs = allMsgs,
            msgIndex = msgIndex,
            readOnlyAsk = readOnlyAsk,
            onSubmitAsk = onSubmitAsk,
        )
        is FeedItem.Tools -> ToolRunGroup(item.msgs, live)
    }
}

/**
 * 折叠起来的一段工具调用。
 * 收起时只说「跑到第几步、有没有出错」，展开才是原来那一条条的明细。
 * 出错条数单独标红摆在标题上：折叠可以省掉过程，但不能把失败一起藏了。
 */
@Composable
fun ToolRunGroup(msgs: List<DevMsg>, live: Boolean, initiallyOpen: Boolean = false) {
    // 过程页：失败的组默认展开（initiallyOpen）；运行中新出错自动展开，用户手动切换后尊重用户选择（规则 12）
    var userToggled by rememberSaveable { mutableStateOf(false) }
    var open by rememberSaveable { mutableStateOf(initiallyOpen) }
    val expandedGaps = remember { mutableStateOf(emptySet<Int>()) }
    val errors = msgs.count { it.isToolError() }
    LaunchedEffect(errors) {
        if (errors > 0 && !userToggled) open = true
    }
    val groupCount = countToolGroup(msgs)
    val subtitle = toolRunSubtitle(msgs, live)
    val headText = if (live) {
        if (groupCount.hasCallIds) tr("⚙ 正在执行 · 第 ${groupCount.count} 次调用", "⚙ Running · call ${groupCount.count}")
        else tr("⚙ 正在执行 · 工具记录 ${groupCount.count} 条", "⚙ Running · ${groupCount.count} tool logs")
    } else {
        if (groupCount.hasCallIds) tr("⚙ 执行了 ${groupCount.count} 次调用", "⚙ Ran ${groupCount.count} calls")
        else tr("⚙ 工具记录 ${groupCount.count} 条", "⚙ ${groupCount.count} tool logs")
    }
    // 点开/收起；长按复制整段明细（收起状态下也能复制，不用先展开）
    val copy = copyOnLongPress(onClick = { userToggled = true; open = !open }, indicate = true) {
        msgs.joinToString("\n") { "${it.toolLabel()} ${it.text}".trim() }
    }
    Surface(
        shape = RoundedCornerShape(12.dp),
        color = ownwardColors.Surface2,
        border = BorderStroke(1.dp, ownwardColors.OutlineFaint),
        modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp),
    ) {
        Column(Modifier.then(copy).padding(horizontal = 12.dp, vertical = 8.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(
                    headText,
                    style = MaterialTheme.typography.bodySmall,
                    color = ownwardColors.TextDim,
                )
                if (errors > 0) {
                    Spacer(Modifier.width(6.dp))
                    Text(
                        tr("· $errors 处出错", "· $errors failed"),
                        style = MaterialTheme.typography.bodySmall,
                        color = ownwardColors.Danger,
                    )
                }
                Spacer(Modifier.weight(1f))
                Icon(
                    if (open) Icons.Filled.KeyboardArrowUp else Icons.Filled.KeyboardArrowDown,
                    contentDescription = if (open) tr("收起明细", "Collapse details") else tr("展开明细", "Expand details"),
                    tint = ownwardColors.TextDim,
                    modifier = Modifier.size(18.dp),
                )
            }
            if (!open && subtitle.isNotBlank()) {
                Text(
                    subtitle,
                    style = MaterialTheme.typography.bodySmall,
                    color = ownwardColors.TextDim.copy(alpha = 0.65f),
                    fontFamily = FontFamily.Monospace,
                    fontSize = 11.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.padding(top = 2.dp),
                )
            }
        }
    }
    // 明细走原来的 ToolRow：失败组超 6 条时原序折叠非错行，立即露出失败行与原因（规则 12）
    if (open) {
        if (errors > 0 && msgs.size > 6) {
            for (chunk in partitionErrorGroup(msgs)) {
                when (chunk) {
                    is ErrorGroupChunk.Item -> {
                        val m = chunk.msg
                        ToolRow(name = m.toolDisplayName(), text = m.text, initiallyOpen = m.isToolError(), isError = m.isToolError())
                    }
                    is ErrorGroupChunk.Collapsed -> {
                        if (expandedGaps.value.contains(chunk.offset)) {
                            chunk.msgs.forEach { m ->
                                ToolRow(name = m.toolDisplayName(), text = m.text, initiallyOpen = m.isToolError(), isError = m.isToolError())
                            }
                        } else {
                            val gapLabel = when (chunk.position) {
                                "before" -> tr("前 ${chunk.msgs.size} 条记录 · 展开", "${chunk.msgs.size} earlier logs · Expand")
                                "after" -> tr("后 ${chunk.msgs.size} 条记录 · 展开", "${chunk.msgs.size} later logs · Expand")
                                else -> tr("中间 ${chunk.msgs.size} 条记录 · 展开", "${chunk.msgs.size} logs between · Expand")
                            }
                            Text(
                                gapLabel,
                                style = MaterialTheme.typography.labelSmall,
                                fontFamily = FontFamily.Monospace,
                                color = ownwardColors.TextDim,
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clickable { expandedGaps.value = expandedGaps.value + chunk.offset }
                                    .padding(horizontal = 24.dp, vertical = 6.dp),
                            )
                        }
                    }
                }
            }
        } else {
            msgs.forEach { ToolRow(name = it.toolDisplayName(), text = it.text, initiallyOpen = it.isToolError(), isError = it.isToolError()) }
        }
    }
}

@Composable
fun ToolRow(name: String, text: String, initiallyOpen: Boolean = false, isError: Boolean = false) {
    var open by rememberSaveable { mutableStateOf(initiallyOpen) }
    val firstLine = text.lineSequence().firstOrNull()?.take(80) ?: ""
    // 点开/收起照旧；长按复制整段工具输出（折叠状态下也能复制，不用先展开）
    val copy = copyOnLongPress(onClick = { open = !open }, indicate = true) { text }
    Column(
        Modifier
            .fillMaxWidth()
            .let { mod -> if (isError) mod.background(ownwardColors.Danger.copy(alpha = 0.08f)) else mod }
            .padding(horizontal = 16.dp, vertical = 4.dp),
    ) {
        Row(Modifier.fillMaxWidth().then(copy), verticalAlignment = Alignment.CenterVertically) {
            Text(
                "⚙ $name",
                style = MaterialTheme.typography.bodySmall,
                color = if (isError) ownwardColors.Danger else MaterialTheme.colorScheme.onSurfaceVariant,
                fontFamily = FontFamily.Monospace,
            )
            Spacer(Modifier.width(6.dp))
            Text(
                firstLine,
                style = MaterialTheme.typography.bodySmall,
                color = if (isError) ownwardColors.Danger.copy(alpha = 0.85f) else MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.7f),
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
        if (open) MessageBody(text) {
            Text(
                text,
                fontFamily = FontFamily.Monospace,
                fontSize = 11.sp,
                lineHeight = 15.sp,
                color = if (isError) ownwardColors.Danger else MaterialTheme.colorScheme.onSurface,
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(top = 4.dp)
                    .background(if (isError) ownwardColors.Danger.copy(alpha = 0.10f) else MaterialTheme.colorScheme.surfaceVariant, RoundedCornerShape(6.dp))
                    .horizontalScroll(rememberScrollState())
                    .padding(8.dp),
            )
        }
    }
}

// ---- 一体化 composer（ChatGPT 式 pill：附件/输入/主动作一个容器，主动作原位 morph）----

/**
 * 排队中的消息：贴在输入框正上方。
 * 放会话顶部（原来的位置）等于没放——那儿在滚动内容的最上头，人正盯着底部等回复，
 * 根本看不见自己刚发的那条还卡在队里。队列讲的就是「我刚发的还没轮到」，得挨着输入框。
 */
@Composable
private fun QueuedStrip(queued: List<QueuedView>, onCancel: ((QueuedView) -> Unit)?) {
    if (queued.isEmpty()) return
    Column(Modifier.fillMaxWidth().padding(start = 8.dp, end = 8.dp, bottom = 6.dp)) {
        Text(
            tr("排队中 ${queued.size} 条 · 本轮结束自动发出", "${queued.size} queued · sent when this turn ends"),
            style = MaterialTheme.typography.labelSmall,
            color = ownwardColors.TextDim,
            modifier = Modifier.padding(start = 4.dp, bottom = 3.dp),
        )
        queued.forEach { q ->
            Surface(
                shape = RoundedCornerShape(14.dp),
                color = ownwardColors.Surface2,
                border = BorderStroke(1.dp, ownwardColors.OutlineFaint),
                modifier = Modifier.fillMaxWidth().padding(vertical = 1.dp),
            ) {
                Row(
                    Modifier.padding(start = 12.dp, end = 4.dp, top = 4.dp, bottom = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        q.text.ifBlank { if (q.images > 0) tr("${q.images} 张图片", "${q.images} images") else tr("（空）", "(empty)") },
                        style = MaterialTheme.typography.bodySmall,
                        color = ownwardColors.Text,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f).padding(vertical = 4.dp),
                    )
                    if (q.text.isNotBlank() && q.images > 0) Text(
                        tr(" +${q.images} 图", " +${q.images} images"),
                        style = MaterialTheme.typography.labelSmall,
                        color = ownwardColors.TextDim,
                    )
                    // 撤回按 q.id 走。老 daemon 不带 id，撤不了——那就不画钮，不摆假按钮
                    if (onCancel != null && q.id.isNotBlank()) IconButton(
                        onClick = { onCancel(q) },
                    ) { Icon(Icons.Filled.Close, tr("撤回这条", "Withdraw this message"), tint = ownwardColors.TextDim, modifier = Modifier.size(16.dp)) }
                }
            }
        }
    }
}

/**
 * 斜杠命令补全：浮在输入框正上方（键盘挡不到），点一条就把整条输入换成 "/name "，
 * 光标落在末尾直接写参数。超过一屏就滚，最多 40 条（Slash.matches 截断）。
 */
@Composable
private fun SlashMenu(items: List<SlashCmd>, onPick: (SlashCmd) -> Unit) {
    if (items.isEmpty()) return
    Surface(
        shape = RoundedCornerShape(16.dp),
        color = ownwardColors.Surface2,
        border = BorderStroke(1.dp, ownwardColors.OutlineFaint),
        modifier = Modifier.fillMaxWidth().padding(start = 4.dp, end = 4.dp, bottom = 6.dp),
    ) {
        Column(Modifier.heightIn(max = 200.dp).verticalScroll(rememberScrollState())) {
            items.forEach { cmd ->
                Row(
                    Modifier
                        .fillMaxWidth()
                        .clickable { onPick(cmd) }
                        .padding(horizontal = 14.dp, vertical = 9.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        "/${cmd.name}",
                        style = MaterialTheme.typography.bodyMedium,
                        fontFamily = FontFamily.Monospace,
                        color = ownwardColors.Text,
                    )
                    if (cmd.desc.isNotBlank()) {
                        Spacer(Modifier.width(10.dp))
                        Text(
                            cmd.desc,
                            style = MaterialTheme.typography.bodySmall,
                            color = ownwardColors.TextDim,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
            }
        }
    }
}

/**
 * busy：不可中断的忙碌（chat 流式/发送落盘中）→ 主动作转圈
 * running + onInterrupt：任务运行中且无草稿 → 主动作为 Stop；一旦输入内容切回 Send（排队发送）
 * 容器自带毛玻璃（glassBar），调用方直接放 Scaffold bottomBar
 */
@Composable
fun OwnwardComposer(
    input: String,
    onInput: (String) -> Unit,
    pendingImages: List<Pair<Uri, OutImage>>,
    onRemoveImage: (Uri) -> Unit,
    onPickImages: (() -> Unit)?, // null = 这个输入框不收图
    canSend: Boolean,
    busy: Boolean,
    running: Boolean = false,
    queued: List<QueuedView> = emptyList(), // agent 忙时已发出、等本轮结束的消息
    onCancelQueued: ((QueuedView) -> Unit)? = null, // 撤回其中一条（服务端按 id 撤，撤不到会报错）
    controlHint: String? = null,
    controlAction: Pair<String, () -> Unit>? = null, // 提示旁的动作（如「接管输入」）：label to onClick
    commands: List<String>? = null, // 斜杠命令补全表；null = 这个输入框不开补全（非 claude 引擎 / AI 对话）
    placeholder: String = tr("发消息…", "Message…"),
    onSend: () -> Unit,
    onInterrupt: (() -> Unit)? = null,
    pendingUploads: List<AssistantUpload> = emptyList(),
    uploadingCount: Int = 0,
    onRemoveUpload: ((String) -> Unit)? = null,
    onPickFiles: (() -> Unit)? = null,
    quota: ComposerQuota? = null,
    tools: (@Composable () -> Unit)? = null,
    quoteDraft: QuoteDraft? = null,
    onClearQuote: (() -> Unit)? = null,
) {
    Column(
        Modifier
            .fillMaxWidth()
            .glassBar()
            .navigationBarsPadding()
            .imePadding()
            .padding(horizontal = 10.dp, vertical = 8.dp),
    ) {
        if (controlHint != null) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                modifier = Modifier.fillMaxWidth().padding(start = 12.dp, bottom = 2.dp),
            ) {
                Text(
                    controlHint,
                    style = MaterialTheme.typography.labelMedium,
                    color = ownwardColors.Warn,
                    modifier = Modifier.weight(1f),
                )
                controlAction?.let { (label, onClick) ->
                    TextButton(onClick = onClick) { Text(label) }
                }
            }
        }
        tools?.invoke()
        if (quota != null) QuotaButton(quota)
        QueuedStrip(queued, onCancelQueued)
        if (quoteDraft != null) {
            QuotePreview(quoteDraft.quote, quoteDraft.truncated, onClearQuote, busy)
            if (input.isNotBlank() && !validQuoteReply(input)) {
                Text(tr("发送斜杠命令前，请先取消引用", "Remove the quote before sending a slash command"),
                    style = MaterialTheme.typography.labelSmall, color = ownwardColors.TextDim)
            }
        }
        // 斜杠命令补全：只在「整条输入就是一个 / 开头的词」时弹（规则见 Slash.kt）
        val slashItems = if (canSend && quoteDraft == null) Slash.matches(input, commands) else emptyList()
        SlashMenu(slashItems) { onInput(Slash.accept(it)) }
        if (pendingUploads.isNotEmpty() || uploadingCount > 0) {
            Row(
                Modifier.horizontalScroll(rememberScrollState()).padding(start = 4.dp, bottom = 6.dp),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                pendingUploads.forEach { file ->
                    Surface(
                        shape = RoundedCornerShape(12.dp),
                        color = ownwardColors.Surface2,
                        border = BorderStroke(1.dp, ownwardColors.OutlineFaint),
                    ) {
                        Row(
                            Modifier.padding(start = 10.dp, end = 4.dp, top = 4.dp, bottom = 4.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Icon(Icons.Filled.AttachFile, null, tint = ownwardColors.TextDim, modifier = Modifier.size(14.dp))
                            Spacer(Modifier.width(4.dp))
                            Text(
                                "${file.name} · ${UploadLimits.formatBytes(file.bytes)}",
                                style = MaterialTheme.typography.labelSmall,
                                color = ownwardColors.Text,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            if (onRemoveUpload != null) {
                                IconButton(
                                    onClick = { onRemoveUpload(file.name) },
                                    modifier = Modifier.size(24.dp),
                                ) { Icon(Icons.Filled.Close, tr("移除附件", "Remove file"), tint = ownwardColors.TextDim, modifier = Modifier.size(14.dp)) }
                            }
                        }
                    }
                }
                if (uploadingCount > 0) {
                    Surface(
                        shape = RoundedCornerShape(12.dp),
                        color = ownwardColors.Surface2,
                        border = BorderStroke(1.dp, ownwardColors.OutlineFaint),
                    ) {
                        Row(
                            Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            CircularProgressIndicator(Modifier.size(12.dp), strokeWidth = 1.5.dp)
                            Text(tr("上传中…", "Uploading…"), style = MaterialTheme.typography.labelSmall, color = ownwardColors.TextDim)
                        }
                    }
                }
            }
        }
        if (pendingImages.isNotEmpty()) {
            var viewing by remember { mutableStateOf<Int?>(null) }
            viewing?.let { start -> ImageViewer(pendingImages.map { it.first }, start, null) { viewing = null } }
            Row(
                Modifier.horizontalScroll(rememberScrollState()).padding(start = 4.dp, bottom = 8.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                pendingImages.forEachIndexed { i, (uri, _) ->
                    Box {
                        coil.compose.AsyncImage(
                            model = uri,
                            contentDescription = null,
                            modifier = Modifier
                                .size(64.dp)
                                .clip(RoundedCornerShape(12.dp))
                                .background(ownwardColors.Surface2)
                                .viewerThumb(i, pendingImages.size) { viewing = i },
                        )
                        IconButton(
                            onClick = { onRemoveImage(uri) },
                            modifier = Modifier.size(20.dp).align(Alignment.TopEnd),
                        ) { Icon(Icons.Filled.Close, tr("移除", "Remove"), modifier = Modifier.size(12.dp)) }
                    }
                }
            }
        }
        Surface(
            shape = RoundedCornerShape(26.dp),
            color = ownwardColors.Surface2,
            border = BorderStroke(1.dp, ownwardColors.OutlineFaint),
        ) {
            val actionSize = 48.dp
            // Use visual lines so a soft wrap moves the controls to the bottom too.
            var multiline by remember { mutableStateOf(false) }
            var attachMenu by remember { mutableStateOf(false) }
            Row(
                Modifier.padding(6.dp),
                verticalAlignment = if (multiline) Alignment.Bottom else Alignment.CenterVertically,
            ) {
                if (onPickImages != null || onPickFiles != null) {
                    Box {
                        IconButton(
                            onClick = {
                                if (onPickImages != null && onPickFiles != null) attachMenu = true
                                else (onPickImages ?: onPickFiles)?.invoke()
                            },
                            enabled = canSend,
                            modifier = Modifier.size(actionSize),
                        ) { Icon(Icons.Filled.Add, tr("附件", "Attach"), tint = ownwardColors.TextDim) }
                        if (onPickImages != null && onPickFiles != null) {
                            DropdownMenu(expanded = attachMenu, onDismissRequest = { attachMenu = false }) {
                                DropdownMenuItem(
                                    text = { Text(tr("选择图片", "Choose photos")) },
                                    leadingIcon = { Icon(Icons.Filled.Image, null, modifier = Modifier.size(18.dp)) },
                                    onClick = { attachMenu = false; onPickImages() },
                                )
                                DropdownMenuItem(
                                    text = { Text(tr("选择文件", "Choose files")) },
                                    leadingIcon = { Icon(Icons.Filled.AttachFile, null, modifier = Modifier.size(18.dp)) },
                                    onClick = { attachMenu = false; onPickFiles() },
                                )
                            }
                        }
                    }
                } else Spacer(Modifier.width(8.dp))
                Box(
                    Modifier.weight(1f).heightIn(min = actionSize).padding(horizontal = 6.dp, vertical = 9.dp),
                    contentAlignment = Alignment.CenterStart,
                ) {
                    BasicTextField(
                        value = input,
                        onValueChange = onInput,
                        enabled = canSend,
                        maxLines = 6,
                        onTextLayout = { multiline = it.lineCount > 1 },
                        textStyle = MaterialTheme.typography.bodyLarge.copy(color = ownwardColors.Text),
                        cursorBrush = SolidColor(ownwardColors.Accent),
                        modifier = Modifier.fillMaxWidth(),
                    )
                    if (input.isEmpty()) Text(
                        if (canSend) placeholder else tr("无法输入", "Input unavailable"),
                        style = MaterialTheme.typography.bodyLarge,
                        color = ownwardColors.TextDim,
                    )
                }
                val sendEnabled = canSend && uploadingCount == 0 && if (quoteDraft != null) validQuoteReply(input)
                    else input.isNotBlank() || pendingImages.isNotEmpty() || pendingUploads.isNotEmpty()
                val mode = when {
                    busy -> "busy"
                    running && onInterrupt != null && !sendEnabled && quoteDraft == null -> "stop"
                    else -> "send"
                }
                val still = reduceMotion()
                AnimatedContent(
                    targetState = mode,
                    modifier = Modifier.size(actionSize).wrapContentSize(Alignment.Center),
                    transitionSpec = {
                        if (still) androidx.compose.animation.EnterTransition.None togetherWith androidx.compose.animation.ExitTransition.None
                        else (fadeIn(tween(180)) + scaleIn(initialScale = 0.7f, animationSpec = tween(180)))
                            .togetherWith(fadeOut(tween(120)) + scaleOut(targetScale = 0.7f, animationSpec = tween(120)))
                    },
                    label = "composerAction",
                ) { m ->
                    when (m) {
                        "busy" -> Box(Modifier.size(40.dp), contentAlignment = Alignment.Center) {
                            CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp)
                        }

                        "stop" -> Box(
                            Modifier
                                .size(40.dp)
                                .clip(CircleShape)
                                .background(ownwardColors.Danger)
                                .clickable { onInterrupt?.invoke() },
                            contentAlignment = Alignment.Center,
                        ) { Icon(Icons.Filled.Stop, tr("中断", "Interrupt"), tint = ownwardColors.Bg, modifier = Modifier.size(20.dp)) }

                        else -> Box(
                            Modifier
                                .size(40.dp)
                                .clip(CircleShape)
                                .background(if (sendEnabled) ownwardColors.Text else ownwardColors.Surface3)
                                .clickable(enabled = sendEnabled, onClick = onSend),
                            contentAlignment = Alignment.Center,
                        ) {
                            Icon(
                                Icons.Filled.ArrowUpward, tr("发送", "Send"),
                                tint = if (sendEnabled) ownwardColors.Bg else ownwardColors.TextDim,
                                modifier = Modifier.size(20.dp),
                            )
                        }
                    }
                }
            }
        }
    }
}

/** 流式等待三点：alpha 错峰呼吸，取代打字机光标 */
@Composable
fun ThinkingDots(modifier: Modifier = Modifier) {
    if (reduceMotion()) {
        // 移除动画：三个静止的点，不呼吸
        Row(modifier.semantics { contentDescription = tr("正在生成", "Generating") }, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
            repeat(3) { Box(Modifier.size(6.dp).background(ownwardColors.TextDim.copy(alpha = 0.6f), CircleShape)) }
        }
        return
    }
    val t = rememberInfiniteTransition(label = "thinking")
    Row(modifier, horizontalArrangement = Arrangement.spacedBy(4.dp), verticalAlignment = Alignment.CenterVertically) {
        repeat(3) { i ->
            val alpha by t.animateFloat(
                initialValue = 0.25f,
                targetValue = 1f,
                animationSpec = infiniteRepeatable(
                    animation = tween(600),
                    repeatMode = RepeatMode.Reverse,
                    initialStartOffset = StartOffset(i * 200),
                ),
                label = "dot$i",
            )
            Box(Modifier.size(6.dp).background(ownwardColors.TextDim.copy(alpha = alpha), CircleShape))
        }
    }
}

@Composable
fun PlanStrip(plan: List<PlanStep>) {
    if (plan.isEmpty()) return
    var open by rememberSaveable { mutableStateOf(false) }
    val done = plan.count { it.status == "completed" }
    val current = plan.firstOrNull { it.status == "in_progress" }?.text
        ?: plan.firstOrNull { it.status == "pending" }?.text ?: tr("全部完成", "All done")
    Surface(
        color = Color.Transparent, // 在任务详情顶栏玻璃层内，不再自带底色
        modifier = Modifier.fillMaxWidth().clickable { open = !open },
    ) {
        Column(Modifier.padding(horizontal = 16.dp, vertical = 6.dp)) {
            Text(
                "▶ $current · $done/${plan.size}",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.primary,
                maxLines = 1,
            )
            if (open) plan.forEach { step ->
                Text(
                    when (step.status) {
                        "completed" -> "☑ ${step.text}"
                        "in_progress" -> "▶ ${step.text}"
                        else -> "☐ ${step.text}"
                    },
                    style = MaterialTheme.typography.bodySmall,
                    color = if (step.status == "completed") MaterialTheme.colorScheme.onSurfaceVariant
                    else MaterialTheme.colorScheme.onSurface,
                    modifier = Modifier.padding(top = 3.dp),
                )
            }
        }
    }
}
