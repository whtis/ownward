package ai.ownward.app.ui

import ai.ownward.app.data.AssistantUpload
import java.util.Locale

enum class UserFileKind {
    DOC, SHEET, SLIDE, CODE, ARCHIVE, IMAGE, MEDIA, FILE
}

data class UserFileAttachment(
    val path: String,
    val name: String,
    val size: String,
    val ext: String,
    val kind: UserFileKind,
) {
    val subtitle: String get() = if (ext.isEmpty()) size else "$ext · $size"
}

data class ParsedUserMessage(
    val attachments: Int,
    val body: String,
    val files: List<UserFileAttachment>,
)

private val EXT_KIND: Map<String, UserFileKind> = mapOf(
    "pdf" to UserFileKind.DOC, "doc" to UserFileKind.DOC, "docx" to UserFileKind.DOC,
    "rtf" to UserFileKind.DOC, "pages" to UserFileKind.DOC, "txt" to UserFileKind.DOC,
    "md" to UserFileKind.DOC, "markdown" to UserFileKind.DOC,
    "xls" to UserFileKind.SHEET, "xlsx" to UserFileKind.SHEET, "csv" to UserFileKind.SHEET,
    "tsv" to UserFileKind.SHEET, "numbers" to UserFileKind.SHEET,
    "ppt" to UserFileKind.SLIDE, "pptx" to UserFileKind.SLIDE, "key" to UserFileKind.SLIDE,
    "ts" to UserFileKind.CODE, "tsx" to UserFileKind.CODE, "js" to UserFileKind.CODE,
    "jsx" to UserFileKind.CODE, "mjs" to UserFileKind.CODE, "cjs" to UserFileKind.CODE,
    "py" to UserFileKind.CODE, "rb" to UserFileKind.CODE, "go" to UserFileKind.CODE,
    "rs" to UserFileKind.CODE, "swift" to UserFileKind.CODE, "kt" to UserFileKind.CODE,
    "java" to UserFileKind.CODE, "c" to UserFileKind.CODE, "cpp" to UserFileKind.CODE,
    "h" to UserFileKind.CODE, "hpp" to UserFileKind.CODE, "cs" to UserFileKind.CODE,
    "sh" to UserFileKind.CODE, "bash" to UserFileKind.CODE, "zsh" to UserFileKind.CODE,
    "sql" to UserFileKind.CODE, "html" to UserFileKind.CODE, "css" to UserFileKind.CODE,
    "scss" to UserFileKind.CODE, "xml" to UserFileKind.CODE, "yaml" to UserFileKind.CODE,
    "yml" to UserFileKind.CODE, "toml" to UserFileKind.CODE, "json" to UserFileKind.CODE,
    "jsonl" to UserFileKind.CODE, "ini" to UserFileKind.CODE, "conf" to UserFileKind.CODE,
    "env" to UserFileKind.CODE, "log" to UserFileKind.CODE, "diff" to UserFileKind.CODE,
    "patch" to UserFileKind.CODE,
    "zip" to UserFileKind.ARCHIVE, "tar" to UserFileKind.ARCHIVE, "gz" to UserFileKind.ARCHIVE,
    "tgz" to UserFileKind.ARCHIVE, "bz2" to UserFileKind.ARCHIVE, "xz" to UserFileKind.ARCHIVE,
    "7z" to UserFileKind.ARCHIVE, "rar" to UserFileKind.ARCHIVE, "dmg" to UserFileKind.ARCHIVE,
    "png" to UserFileKind.IMAGE, "jpg" to UserFileKind.IMAGE, "jpeg" to UserFileKind.IMAGE,
    "gif" to UserFileKind.IMAGE, "webp" to UserFileKind.IMAGE, "svg" to UserFileKind.IMAGE,
    "heic" to UserFileKind.IMAGE, "heif" to UserFileKind.IMAGE, "bmp" to UserFileKind.IMAGE,
    "ico" to UserFileKind.IMAGE, "tiff" to UserFileKind.IMAGE, "avif" to UserFileKind.IMAGE,
    "mp3" to UserFileKind.MEDIA, "wav" to UserFileKind.MEDIA, "m4a" to UserFileKind.MEDIA,
    "flac" to UserFileKind.MEDIA, "aac" to UserFileKind.MEDIA, "ogg" to UserFileKind.MEDIA,
    "mp4" to UserFileKind.MEDIA, "mov" to UserFileKind.MEDIA, "mkv" to UserFileKind.MEDIA,
    "webm" to UserFileKind.MEDIA, "avi" to UserFileKind.MEDIA,
)

private val PREFIX_RE = Regex("""^📎[ \t]*×[ \t]*(\d+)(?:[ \t]+|\r?\n|$)""")
private val LEADING_BLANK_RE = Regex("""^(?:[ \t]*\r?\n)+""")
private val HEADER_RE = Regex("""^\[附件\][ \t]*$""")
private val ITEM_RE = Regex(
    """^- (\/(?:[^\n/]+\/)+[^\n/]+|[A-Za-z]:\\(?:[^\n\\]+\\)+[^\n\\]+) \((\d+(?:\.\d+)?)\s*(B|KB|MB|GB)\)$""",
    RegexOption.IGNORE_CASE,
)
private val EXT_RE = Regex("""^[A-Za-z0-9]{1,8}$""")
private val FENCE_RE = Regex("""^\s*```""")

fun fileMeta(name: String): Pair<String, UserFileKind> {
    val dot = name.lastIndexOf('.')
    if (dot <= 0 || dot == name.length - 1) return "" to UserFileKind.FILE
    val raw = name.substring(dot + 1)
    if (!EXT_RE.matches(raw)) return "" to UserFileKind.FILE
    val lower = raw.lowercase(Locale.US)
    return raw.uppercase(Locale.US) to (EXT_KIND[lower] ?: UserFileKind.FILE)
}

fun formatDisplayBytes(bytes: Long): String =
    if (bytes >= 1_048_576L) String.format(Locale.US, "%.1f MB", bytes / 1_048_576.0)
    else "${maxOf(1L, (bytes + 512L) / 1024L)} KB"

fun uploadsToAttachments(uploads: List<AssistantUpload>): List<UserFileAttachment> =
    uploads.map { f ->
        val (ext, kind) = fileMeta(f.name)
        UserFileAttachment(
            path = "",
            name = f.name,
            size = formatDisplayBytes(f.bytes),
            ext = ext,
            kind = kind,
        )
    }

/**
 * 解析用户消息中的图片计数前缀（📎×N）与服务端 session-uploads.uploadTrailer 拼接的末尾 [附件] 清单。
 * 与 Web web/src/conversation/md.ts、iOS UserMessageParser.swift 保持同口径。
 */
fun parseUserMessage(raw: String): ParsedUserMessage {
    var attachments = 0
    var rest = raw
    val pm = PREFIX_RE.find(rest)
    if (pm != null) {
        attachments = pm.groupValues[1].toIntOrNull() ?: 0
        rest = rest.substring(pm.range.last + 1).replaceFirst(LEADING_BLANK_RE, "")
    }

    val norm = rest.replace("\r\n", "\n").replace("\r", "\n")
    val lines = norm.split('\n')
    var end = lines.lastIndex
    while (end >= 0 && lines[end].isBlank()) end--
    if (end < 1) return ParsedUserMessage(attachments, rest, emptyList())

    val files = mutableListOf<UserFileAttachment>()
    var i = end
    while (i >= 0) {
        val m = ITEM_RE.matchEntire(lines[i]) ?: break
        val path = m.groupValues[1]
        val base = path.substringAfterLast('/').substringAfterLast('\\').trim()
        if (base.isEmpty() || base == "." || base == "..") {
            return ParsedUserMessage(attachments, rest, emptyList())
        }
        val (ext, kind) = fileMeta(base)
        val size = "${m.groupValues[2]} ${m.groupValues[3].uppercase(Locale.US)}"
        files += UserFileAttachment(path = path, name = base, size = size, ext = ext, kind = kind)
        i--
    }
    if (files.isEmpty() || i < 0 || !HEADER_RE.matches(lines[i])) {
        return ParsedUserMessage(attachments, rest, emptyList())
    }

    val before = lines.subList(0, i)
    val hasBefore = before.any { it.isNotBlank() }
    if (hasBefore) {
        if (lines[i - 1].isNotBlank()) return ParsedUserMessage(attachments, rest, emptyList())
        var fences = 0
        for (l in before) if (FENCE_RE.containsMatchIn(l)) fences++
        if (fences % 2 == 1) return ParsedUserMessage(attachments, rest, emptyList())
    }

    files.reverse()
    var bodyEnd = before.lastIndex
    while (bodyEnd >= 0 && before[bodyEnd].isBlank()) bodyEnd--
    val body = if (bodyEnd >= 0) before.subList(0, bodyEnd + 1).joinToString("\n") else ""
    return ParsedUserMessage(attachments, body, files)
}
