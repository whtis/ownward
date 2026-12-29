package ai.ownward.app.ui

import ai.ownward.app.data.DevMsg

// 只从主对话的正文建候选。工具、思考、附件、审批和输入框均不进入快照。
internal data class ShareLine(val id: String, val user: Boolean, val text: String)

internal fun DevMsg.shareLine(index: Int): ShareLine? {
    if (role != "user" && role != "assistant" && !(role == "system" && name == "role-report")) return null
    return ShareLine(index.toString(), role == "user", text).takeIf { text.isNotBlank() }
}

internal fun AsThread.shareLines() = turns.flatMap { turn ->
    (listOfNotNull(turn.user) + turn.items).mapNotNull { msg ->
        if (msg.role !in setOf("user", "assistant") || msg.askUser != null || isRealErrorMsg(msg) || msg.text.isBlank()) null
        else ShareLine(msg.id, msg.role == "user", if (msg.shift != null) shiftMessageBody(msg) else msg.text)
    }
}

// 与 web/src/share/redact.ts 和 iOS 共用 test/share-redact-cases.json 的逐字预期。
private val redactRules = listOf(
    Regex("""-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)""") to "••••••",
    Regex("""(?:/private)?/var/folders/[^/\s'"`)\]]+/[^/\s'"`)\]]+(?:/T(?=[/\s'"`)\]]|$))?""") to "\\\$TMPDIR",
    Regex("""(?:/private/var/root|/root)(?=[/\s'"`)\]]|$)""") to "~",
    Regex("""\b[A-Za-z]:[\\/]+Users[\\/]+[^\\/\s'"`)\]]+""") to "~",
    Regex("""/(?:Users|home)/[^/\s'"`)\]]+""") to "~",
    Regex("""(?<![A-Za-z0-9])(?:sk-(?:ant-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,}|xox[abpr]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})\b""") to "••••••",
    Regex("""(hooks\.slack\.com/services/)[A-Za-z0-9/_-]+""") to "$1••••••",
    Regex("""(?i)(\b[a-z][a-z0-9+.-]*://[^\s:/@]+:)[^\s@/]+@""") to "$1••••••@",
    Regex("""(Bearer\s+)[A-Za-z0-9._~+/-]{12,}=*""") to "$1••••••",
    Regex("""(Basic\s+)[A-Za-z0-9+/]{8,}=*""") to "$1••••••",
    Regex("""(?i)((?:api[_-]?key|access[_-]?token|token|secret|password|passwd)["']?\s*[:=]\s*)(["'])[^"'\n]{4,}?\2""") to "$1$2••••••$2",
    Regex("""(?i)((?:api[_-]?key|access[_-]?token|token|secret|password|passwd)["']?\s*[:=]\s*)(["']?)[^\s"',;]{6,}\2""") to "$1$2••••••$2",
)

private const val codeLabels = "访问码|凭码访问|凭码|提取码|分享码|验证码|密码|口令|解锁码|密钥"
private val markdownLink = Regex("""!?\[([^\[\]\n]+)\]\((?:[^\s()<>]++|\([^\s()<>]*\))++\)""")

// 纯文本标题先保留链接文字，再由调用方截断，避免露出半条 URL。
internal fun linkLabels(text: String): String =
    if ("](" in text) markdownLink.replace(text, "$1").replace("**", "") else text

private val cardRules = listOf(
    Regex("""(?i)(?:[a-z][a-z0-9+.-]{0,15}://|/share/|/library[/?#]|www\.)[^\s<>\uFF0C\u3002\uFF01\uFF1F\uFF1B\u3001\uFF09]+""") to "••••",
    Regex("""(?m)^[ \t]*```[a-zA-Z0-9._+-]*[ \t]*\r?\n?""") to "",
    Regex("""\*\*|`""") to "",
    Regex("""(?i)($codeLabels|passcode|access[ _-]?code|api[ _-]?key|access[ _-]?token|token|secret|password|passwd|bearer|basic|[?#&]code)(?:["'](?=\s*[:=]))?[\s\uFF1A:=|]*(?:\u4E3A|\u662F|is\s+)?[\s\uFF1A:=|]*(?:"[^"\n]*"|'[^'\n]*'|\u201C[^\u201D\n]*\u201D|[^\s|\uFF0C\u3002\uFF01\uFF1F\uFF1B\u3001\uFF09]+)""") to "$1 ••••",
    Regex("""(?<![a-zA-Z0-9])[A-Z0-9]{6}(?![a-zA-Z0-9])""") to "••••",
    Regex("""(?m)^[ \t]*\|[-:| \t]{3,}\|[ \t]*\r?\n?""") to "",
)

internal fun redactShare(raw: String): String =
    redactRules.fold(raw) { text, (pattern, value) -> pattern.replace(text, value) }

// 预览和导出只使用处理后的正文，用户编辑后再次过滤。
private val shareCode = Regex("""(?i)[?#&]code=([a-z0-9._~!%+*'()-]{4,96})""")
private val tableCell = Regex("""[ \t]*\|[ \t]*""")

// encodeURIComponent 保留括号。正文里的副本可能跨消息出现，也可能没有标签。
// 从长到短去掉紧跟片段的 Markdown 收尾标记，保留编码值和解码值两种写法。
internal fun shareCodes(raw: String): Set<String> = buildSet {
    for (match in shareCode.findAll(raw)) {
        var key = match.groupValues[1]
        while (key.length >= 4) {
            add(key)
            val decoded = runCatching { java.net.URLDecoder.decode(key.replace("+", "%2B"), "UTF-8") }.getOrNull()
            if (decoded != null && decoded.length >= 4) add(decoded)
            if (key.last() !in ")*.!'") break
            key = key.dropLast(1)
        }
    }
}

internal fun shareText(raw: String, codes: Collection<String> = shareCodes(raw)): String {
    var masked = linkLabels(redactShare(raw))
    for (code in codes) masked = masked.replace(code, "••••")
    val clean = cardRules.fold(masked) { text, (pattern, value) -> pattern.replace(text, value) }
    return clean.lines().joinToString("\n") { line ->
        val t = line.trim()
        if (t.startsWith('|') && t.endsWith('|')) t.trim('|').trim().replace(tableCell, "  ·  ") else line
    }.trim()
}

private fun ShareLine.safe(codes: Collection<String>) =
    copy(text = shareText(if (user) parseUserMessage(text).body else text, codes))

// 点按/截屏时冻结，之后翻页、流式更新都不让选择漂到另一条。
internal data class ShareDraft(val lines: List<ShareLine>, val selected: String)

internal fun shareDraft(lines: List<ShareLine>, origin: ShareLine, selection: String? = null): ShareDraft? {
    val counts = lines.groupingBy { it.id }.eachCount()
    if (origin.id.isBlank() || counts[origin.id] != 1 || origin !in lines) return null
    val codes = lines.flatMapTo(mutableSetOf()) { shareCodes(it.text) }.sortedByDescending { it.length }
    // 选区可能只含单独的访问码，仍需从完整上下文收集要遮盖的码；预览不混入其它正文。
    if (selection != null) {
        val snippet = shareText(selection, codes + shareCodes(selection))
        return if (snippet.isBlank()) null else ShareDraft(listOf(origin.copy(text = snippet)), origin.id)
    }
    val clean = lines.filter { it.id.isNotBlank() && counts[it.id] == 1 }
        .map { it.safe(codes) }.filter { it.text.isNotBlank() }
    return if (clean.any { it.id == origin.id }) ShareDraft(clean, origin.id) else null
}
