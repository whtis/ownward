package ai.ownward.app.ui

import ai.ownward.app.BuildConfig
import ai.ownward.app.data.ApiException
import ai.ownward.app.data.LIBRARY_LIMIT
import ai.ownward.app.data.LibraryFile
import ai.ownward.app.data.LibraryUpload
import ai.ownward.app.data.OwnwardClient
import android.content.Context
import android.net.Uri
import android.provider.OpenableColumns
import android.widget.MediaController
import android.widget.VideoView
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.compose.ui.window.Dialog
import androidx.core.content.FileProvider
import coil.compose.AsyncImage
import coil.request.CachePolicy
import coil.request.ImageRequest
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File

private const val PROVIDER = BuildConfig.APPLICATION_ID + ".fileprovider"

// 云盘 URI 不一定有大小或可重复打开，先以原始字节暂存。校验实际读取量，不依赖 provider 的声明。
private suspend fun stageFile(context: Context, uri: Uri, target: File): LibraryUpload = withContext(Dispatchers.IO) {
    require(uri.scheme == "content" && uri.authority != PROVIDER)
    val resolver = context.contentResolver
    val tooBig = tr("单个文件不能超过 1 GiB", "Files must be 1 GiB or smaller")
    var expectedSize = -1L
    val name = resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use {
        if (!it.moveToFirst()) return@use null
        val size = it.getColumnIndex(OpenableColumns.SIZE)
        if (size >= 0 && !it.isNull(size)) expectedSize = it.getLong(size)
        require(expectedSize <= LIBRARY_LIMIT) { tooBig }
        val index = it.getColumnIndex(OpenableColumns.DISPLAY_NAME)
        if (index >= 0) it.getString(index) else null
    }?.takeIf { it.isNotBlank() } ?: "upload"
    val input = resolver.openInputStream(uri) ?: error(tr("无法读取所选文件", "Can't read the selected file"))
    input.use {
        target.outputStream().use { out ->
            val bytes = ByteArray(64 * 1024)
            var total = 0L
            while (true) {
                ensureActive()
                val count = input.read(bytes)
                if (count < 0) break
                total += count
                require(total <= LIBRARY_LIMIT) { tooBig }
                out.write(bytes, 0, count)
            }
        }
    }
    check(expectedSize < 0 || target.length() == expectedSize) {
        tr("未能完整读取文件，请重新选择", "Incomplete file. Select it again.")
    }
    LibraryUpload(target, name)
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun LibraryFilesTab(client: OwnwardClient, active: Boolean, query: String, modifier: Modifier) {
    val context = LocalContext.current
    val listState = rememberLazyListState()
    val scratch = remember { File(context.cacheDir, "library-transfers") }
    val scope = rememberCoroutineScope()
    val library = client.library
    var files by remember { mutableStateOf<List<LibraryFile>>(emptyList()) }
    var pending by remember { mutableStateOf<LibraryUpload?>(null) }
    var cameraName by rememberSaveable { mutableStateOf<String?>(null) }
    var exporting by remember { mutableStateOf<File?>(null) }
    var preview by remember { mutableStateOf<Pair<LibraryFile, File>?>(null) }
    var progress by remember { mutableStateOf<Float?>(null) }
    var activity by remember { mutableStateOf<String?>(null) }
    var feedback by remember { mutableStateOf<String?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    val ready = activity == null && pending == null && exporting == null

    // 系统直接回收进程时不会触发 onDispose，下一次进入资料库回收遗留副本。
    LaunchedEffect(Unit) {
        withContext(Dispatchers.IO) {
            val cutoff = System.currentTimeMillis() - 86_400_000L
            scratch.listFiles()?.filter { it.isFile && it.lastModified() < cutoff }?.forEach { it.delete() }
        }
    }
    fun temporary(prefix: String, suffix: String): File {
        scratch.mkdirs()
        return File.createTempFile(prefix, suffix, scratch)
    }

    DisposableEffect(Unit) {
        onDispose {
            pending?.source?.delete()
            preview?.second?.delete()
            exporting?.delete()
        }
    }

    fun runTransfer(message: String, block: suspend () -> Unit) {
        if (activity != null) return
        activity = message
        feedback = null
        error = null
        scope.launch {
            try {
                block()
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                if (e is ApiException && e.code in listOf(401, 403)) files = emptyList()
                error = e.message ?: tr("操作失败，请重试", "Operation failed. Please retry.")
            } finally {
                activity = null
                progress = null
            }
        }
    }

    fun refresh() = runTransfer(tr("正在加载文件…", "Loading files…")) {
        files = library.list()
    }

    LaunchedEffect(active) {
        if (active && ready) refresh()
    }

    fun upload(uri: Uri? = null) = runTransfer(tr("正在准备原件…", "Preparing original…")) {
        if (uri != null) {
            val copy = temporary("library-", ".bin")
            try {
                pending = stageFile(context, uri, copy)
            } finally {
                if (pending == null) copy.delete()
            }
        }
        val job = requireNotNull(pending)
        activity = tr("正在上传 ${job.name}", "Uploading ${job.name}")
        progress = job.acknowledged.toFloat() / job.size.coerceAtLeast(1)
        val saved = library.upload(job) { progress = it }
        files = listOf(saved) + files.filterNot { it.id == saved.id }
        feedback = tr("已上传 ${saved.name}", "Uploaded ${saved.name}")
        pending = null
        job.source.delete()
    }

    val documents = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        if (uri != null) upload(uri)
    }
    val photos = rememberLauncherForActivityResult(ActivityResultContracts.PickVisualMedia()) { uri ->
        if (uri != null) upload(uri)
    }
    val camera = rememberLauncherForActivityResult(ActivityResultContracts.TakePicture()) { captured ->
        val photo = cameraName?.let { File(scratch, it) }
        cameraName = null
        if (captured && photo != null && photo.length() > 0) {
            pending = LibraryUpload(photo, photo.name)
            upload()
        } else {
            photo?.delete()
            if (captured) error = tr("相机没有返回照片", "The camera didn't return a photo")
        }
    }
    val save = rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument("application/octet-stream")) { uri ->
        val copy = exporting
        if (uri == null || copy == null) {
            copy?.delete()
            exporting = null
            if (uri != null) error = tr("临时文件已失效，请重新下载", "Temporary file expired. Download again.")
        } else runTransfer(tr("正在保存原件…", "Saving original…")) {
            try {
                require(uri.scheme == "content" && uri.authority != PROVIDER)
                withContext(Dispatchers.IO) {
                    val out = context.contentResolver.openOutputStream(uri)
                        ?: error(tr("无法写入所选位置", "Can't write to this location"))
                    out.use { copy.inputStream().use { it.copyTo(out) } }
                }
                feedback = tr("原件已保存", "Original saved")
            } finally {
                copy.delete()
                exporting = null
            }
        }
    }

    // 下载成功且大小正确后再让用户选择保存位置，网络中断时不留下半个文件。
    fun receive(file: LibraryFile, show: Boolean) {
        val message = if (show) tr("正在加载预览…", "Loading preview…")
            else tr("正在下载 ${file.name}", "Downloading ${file.name}")
        runTransfer(message) {
            listState.scrollToItem(0)
            val copy = temporary("library-", ".bin")
            try {
                library.download(file, preview = show) { copy.outputStream() }
                if (show) preview = file to copy
                else {
                    save.launch(file.name)
                    exporting = copy
                }
            } finally {
                if (preview == null && exporting == null) copy.delete()
            }
        }
    }

    if (!active) return

    fun pick(action: () -> Unit) {
        try {
            action()
        } catch (e: Exception) {
            cameraName?.let { File(scratch, it).delete() }
            cameraName = null
            error = tr("设备无法打开此功能，请尝试其他方式", "Unavailable on this device. Try another option.")
        }
    }

    val filtered = remember(files, query) { files.filter { it.name.contains(query, ignoreCase = true) } }
    LazyColumn(modifier, state = listState, contentPadding = PaddingValues(horizontal = 16.dp, vertical = 8.dp)) {
        item {
            FlowRow(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Button(onClick = { pick { documents.launch(arrayOf("*/*")) } }, enabled = ready) {
                    Text(tr("上传文件", "Upload"))
                }
                OutlinedButton(enabled = ready, onClick = {
                    pick { photos.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageAndVideo)) }
                }) { Text(tr("相册", "Gallery")) }
                OutlinedButton(enabled = ready, onClick = {
                    pick {
                        val photo = temporary("IMG_", ".jpg")
                        cameraName = photo.name
                        camera.launch(FileProvider.getUriForFile(context, PROVIDER, photo))
                    }
                }) { Text(tr("拍照", "Camera")) }
            }
            Text(tr("仅本人可见 · 单个文件最大 1 GiB，传输时请保持资料库打开。", "Private · Up to 1 GiB per file. Keep Library open during transfers."),
                style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.padding(vertical = 8.dp))
            (activity ?: feedback)?.let { Text(it, style = MaterialTheme.typography.bodyMedium) }
            val fraction = progress
            if (fraction != null) {
                LinearProgressIndicator(progress = { fraction }, modifier = Modifier.fillMaxWidth())
                Text("${(fraction * 100).toInt()}%")
            } else if (activity != null) LinearProgressIndicator(Modifier.fillMaxWidth())
            ErrorBanner(error)
            if (pending != null && activity == null) {
                Text(pending?.name.orEmpty(), maxLines = 1, overflow = TextOverflow.Ellipsis)
                Row {
                    TextButton(onClick = { upload() }) { Text(tr("重试上传", "Retry upload")) }
                    TextButton(onClick = {
                        pending?.source?.delete()
                        pending = null
                        error = null
                    }) { Text(tr("取消", "Cancel")) }
                }
            }
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(tr("文件 (${filtered.size})", "Files (${filtered.size})"), modifier = Modifier.weight(1f))
                TextButton(onClick = { refresh() }, enabled = ready) { Text(tr("刷新", "Refresh")) }
            }
            if (filtered.isEmpty() && activity == null && error == null) {
                Text(if (query.isEmpty()) tr("暂无文件", "No files yet") else tr("没有匹配的文件", "No matching files"))
            }
        }
        items(filtered, key = { it.id }) { file ->
            HorizontalDivider()
            Row(Modifier.fillMaxWidth().padding(vertical = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) {
                    Text(file.name, maxLines = 2, overflow = TextOverflow.Ellipsis, style = MaterialTheme.typography.bodyMedium)
                    Text("${formatShareBytes(file.size)} · ${timeAgo(file.createdAt)}",
                        style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
                if (file.preview.substringBefore('/') in listOf("audio", "video", "image")) {
                    TextButton(enabled = ready, onClick = { receive(file, true) }) { Text(tr("预览", "Preview")) }
                }
                TextButton(enabled = ready, onClick = { receive(file, false) }) { Text(tr("下载", "Download")) }
            }
        }
    }
    preview?.let { (entry, local) ->
        FilePreview(entry, local) {
            preview = null
            local.delete()
        }
    }
}

@Composable
private fun FilePreview(entry: LibraryFile, source: File, close: () -> Unit) {
    var failed by remember { mutableStateOf(false) }
    Dialog(onDismissRequest = close) {
        Surface(shape = MaterialTheme.shapes.large) {
            Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                Text(entry.name, maxLines = 2, overflow = TextOverflow.Ellipsis)
                val frame = Modifier.fillMaxWidth().height(240.dp)
                if (failed) {
                    Text(tr("设备无法预览，请下载原件", "Can't preview here. Download the original instead."))
                } else if (entry.preview.startsWith("image/")) {
                    val request = ImageRequest.Builder(LocalContext.current).data(source)
                        .memoryCachePolicy(CachePolicy.DISABLED).diskCachePolicy(CachePolicy.DISABLED).build()
                    AsyncImage(request, entry.name, modifier = frame, onError = { failed = true })
                } else {
                    AndroidView(modifier = frame, factory = { ctx ->
                        VideoView(ctx).apply {
                            setMediaController(MediaController(ctx))
                            setOnErrorListener { _, _, _ -> failed = true; true }
                            setVideoPath(source.absolutePath)
                            start()
                        }
                    }, onRelease = { it.stopPlayback() })
                }
                TextButton(onClick = close, modifier = Modifier.align(Alignment.End)) { Text(tr("关闭", "Close")) }
            }
        }
    }
}
