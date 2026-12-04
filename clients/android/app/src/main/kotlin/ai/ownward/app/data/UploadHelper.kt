package ai.ownward.app.data

import ai.ownward.app.ui.tr
import android.content.Context
import android.net.Uri
import android.provider.OpenableColumns
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.ByteArrayOutputStream
import java.util.Locale
import java.util.UUID

/** 服务端约束（src/session-uploads.ts）：单文件 ≤ 25MB、每条消息最多 20 个文件、合计 ≤ 100MB */
object UploadLimits {
    const val MAX_BYTES: Long = 25L * 1024 * 1024
    const val MAX_FILES: Int = 20
    const val MAX_TOTAL_BYTES: Long = 100L * 1024 * 1024

    fun newDraftScope(): String = "draft-${UUID.randomUUID().toString().lowercase(Locale.US)}"

    fun formatBytes(bytes: Long): String = when {
        bytes >= 1048576L -> String.format(Locale.US, "%.1fMB", bytes / 1048576.0)
        else -> "${maxOf(1L, (bytes + 512L) / 1024L)}KB"
    }
}

sealed class ReadUploadResult {
    data class Ok(val name: String, val bytes: ByteArray) : ReadUploadResult()
    data class Error(val message: String) : ReadUploadResult()
}

object UploadReader {
    suspend fun fromUri(context: Context, uri: Uri, existingCount: Int, existingTotalBytes: Long): ReadUploadResult =
        withContext(Dispatchers.IO) {
            if (existingCount >= UploadLimits.MAX_FILES) {
                return@withContext ReadUploadResult.Error(
                    tr("一次最多附带 ${UploadLimits.MAX_FILES} 个文件", "Up to ${UploadLimits.MAX_FILES} files per message"),
                )
            }
            val resolver = context.contentResolver
            var displayName = ""
            var declaredSize = -1L
            runCatching {
                resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { c ->
                    if (c.moveToFirst()) {
                        val nameIdx = c.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                        if (nameIdx >= 0) displayName = c.getString(nameIdx).orEmpty()
                        val sizeIdx = c.getColumnIndex(OpenableColumns.SIZE)
                        if (sizeIdx >= 0 && !c.isNull(sizeIdx)) declaredSize = c.getLong(sizeIdx)
                    }
                }
            }
            val name = displayName.trim()
                .ifEmpty { uri.lastPathSegment?.substringAfterLast('/')?.trim().orEmpty() }
                .ifEmpty { "upload" }
            if (declaredSize > UploadLimits.MAX_BYTES) {
                return@withContext ReadUploadResult.Error(
                    tr("「$name」超过 25MB 上限", "\"$name\" exceeds the 25MB limit"),
                )
            }
            if (declaredSize > 0 && existingTotalBytes + declaredSize > UploadLimits.MAX_TOTAL_BYTES) {
                return@withContext ReadUploadResult.Error(
                    tr("附件合计不能超过 100MB", "Total attachments cannot exceed 100MB"),
                )
            }
            val stream = resolver.openInputStream(uri)
                ?: return@withContext ReadUploadResult.Error(tr("无法读取「$name」", "Couldn't read \"$name\""))
            val out = ByteArrayOutputStream()
            val buf = ByteArray(16 * 1024)
            var total = 0L
            stream.use { input ->
                while (true) {
                    val n = input.read(buf)
                    if (n < 0) break
                    total += n
                    if (total > UploadLimits.MAX_BYTES) {
                        return@withContext ReadUploadResult.Error(
                            tr("「$name」超过 25MB 上限", "\"$name\" exceeds the 25MB limit"),
                        )
                    }
                    if (existingTotalBytes + total > UploadLimits.MAX_TOTAL_BYTES) {
                        return@withContext ReadUploadResult.Error(
                            tr("附件合计不能超过 100MB", "Total attachments cannot exceed 100MB"),
                        )
                    }
                    out.write(buf, 0, n)
                }
            }
            if (total == 0L) {
                return@withContext ReadUploadResult.Error(tr("「$name」是空文件", "\"$name\" is empty"))
            }
            ReadUploadResult.Ok(name, out.toByteArray())
        }
}
