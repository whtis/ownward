package ai.ownward.app.data

import ai.ownward.app.ui.tr
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import java.io.File
import java.io.OutputStream
import java.io.RandomAccessFile
import java.util.UUID

internal const val LIBRARY_LIMIT = 1024L * 1024 * 1024
private const val CHUNK = 4 * 1024 * 1024
private const val ROOT = "/api/library/files"

@Serializable
internal data class LibraryFile(
    val id: String, val name: String, val size: Long, val createdAt: Long, val preview: String,
)

@Serializable private data class FileList(val ok: Boolean, val files: List<LibraryFile>)
@Serializable private data class Receipt(val ok: Boolean, val offset: Long, val file: LibraryFile? = null)

// 同一次重试沿用 ID 和私有临时副本，避免用户修改源文件后把两个版本拼在一起。
internal class LibraryUpload(val source: File, val name: String) {
    val id: String = UUID.randomUUID().toString()
    val size = source.length()
    var acknowledged = 0L
}

internal class LibraryApi(
    client: OkHttpClient,
    private val request: (String) -> Request.Builder,
    private val failMsg: (Int, String) -> String,
) {
    // 二进制内容及令牌只发给当前连接的 Ownward。共享原 dispatcher，断开连接会一并取消。
    private val http = client.newBuilder().followRedirects(false).build()

    private fun execute(builder: Request.Builder): Response {
        val response = http.newCall(builder.build()).execute()
        if (response.isSuccessful) return response
        response.use { throw ApiException(it.code, failMsg(it.code, it.peekBody(4096L).string())) }
    }

    suspend fun list(): List<LibraryFile> = withContext(Dispatchers.IO) {
        execute(request(ROOT)).use {
            val result = AppJson.decodeFromString<FileList>(requireNotNull(it.body).string())
            check(result.ok) { tr("文件列表加载失败", "Couldn't load files") }
            result.files
        }
    }

    suspend fun upload(job: LibraryUpload, progress: (Float) -> Unit): LibraryFile = withContext(Dispatchers.IO) {
        require(job.size in 0..LIBRARY_LIMIT && job.source.length() == job.size) {
            tr("文件已改变或超过 1 GiB", "File changed or exceeds 1 GiB")
        }
        val invalid = tr("未收到有效确认，请重试", "Invalid upload receipt. Please retry.")
        val bytes = ByteArray(minOf(CHUNK.toLong(), job.size).toInt())
        RandomAccessFile(job.source, "r").use { input ->
            input.seek(job.acknowledged)
            var result: LibraryFile?
            do {
                ensureActive()
                val offset = job.acknowledged
                val count = minOf(CHUNK.toLong(), job.size - offset).toInt()
                input.readFully(bytes, 0, count)
                val req = request("$ROOT/${job.id}?offset=$offset")
                    .header("X-File-Name", pathSeg(job.name))
                    .header("X-File-Size", job.size.toString())
                    .post(bytes.toRequestBody("application/octet-stream".toMediaType(), 0, count))
                val receipt = try {
                    execute(req).use { AppJson.decodeFromString<Receipt>(requireNotNull(it.body).string()) }
                } catch (e: ApiException) {
                    // 未完成的分块过期时，下一次人工重试要从 0 开始。
                    if (e.code == 409) job.acknowledged = 0
                    throw e
                }
                check(receipt.ok && receipt.offset == offset + count) { invalid }
                result = receipt.file
                if (receipt.offset == job.size) {
                    check(result?.id == job.id && result.size == job.size) { invalid }
                } else check(result == null) { invalid }
                job.acknowledged = receipt.offset
                progress(if (job.size == 0L) 1f else receipt.offset.toFloat() / job.size)
            } while (result == null)
            result
        }
    }

    suspend fun download(
        file: LibraryFile,
        preview: Boolean,
        destination: () -> OutputStream,
    ) = withContext(Dispatchers.IO) {
        require(UUID.fromString(file.id).toString() == file.id && file.size in 0..LIBRARY_LIMIT)
        val action = if (preview) "preview" else "download"
        val incomplete = tr("文件大小不一致，请重新下载", "Unexpected file size. Please download again.")
        execute(request("$ROOT/${file.id}/$action").header("Accept", "*/*")).use {
            val body = requireNotNull(it.body)
            check(it.code == 200 && (body.contentLength() < 0 || body.contentLength() == file.size)) { incomplete }
            ensureActive()
            destination().use { out ->
                val input = body.byteStream()
                val buffer = ByteArray(64 * 1024)
                var written = 0L
                while (true) {
                    ensureActive()
                    val n = input.read(buffer)
                    if (n < 0) break
                    written += n
                    check(written <= file.size) { incomplete }
                    out.write(buffer, 0, n)
                }
                check(written == file.size) { incomplete }
            }
        }
    }
}
