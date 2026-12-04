package ai.ownward.app.ui

// 统一 diff 纯解析（web/src/conversation/diff.ts 的同口径移植；DiffModelTest 直接测）。

data class DiffLine(val t: Char, val text: String, val oldNo: Int?, val newNo: Int?)
data class DiffHunk(val header: String, val oldStart: Int, val newStart: Int, val lines: List<DiffLine>)
data class DiffFile(
    val path: String,
    val oldPath: String,
    val add: Int,
    val del: Int,
    val hunks: List<DiffHunk>,
    val binary: Boolean,
    val untracked: Boolean,
    val status: String, // modified | added | deleted | renamed | untracked
)
data class DiffStat(val files: Int, val add: Int, val del: Int)

private const val UNTRACKED_HEADER = "=== 未跟踪的新文件 ==="
private val DIFF_GIT_RE = Regex("^diff --git (?:\"?a/[^\"]*\"?|a/\\S+) (.*)$")
private val DIFF_B_RE = Regex("(?:^|\\s)(?:\"b/(.*)\"|b/(\\S+))\\s*$")
private val HUNK_HEAD_RE = Regex("^@@ -(\\d+)(?:,(\\d+))? \\+(\\d+)(?:,(\\d+))? @@(.*)$")
private val STAT_LINE_RE = Regex("(\\d+) files? changed(?:, (\\d+) insertions?\\(\\+\\))?(?:, (\\d+) deletions?\\(-\\))?")

private fun stripAB(p: String): String =
    p.removePrefix("a/").removePrefix("b/").let { s ->
        if (s.length >= 2 && s.startsWith("\"") && s.endsWith("\"")) s.substring(1, s.length - 1) else s
    }

private class MutableDiffFile(
    var path: String,
    var oldPath: String,
    var add: Int = 0,
    var del: Int = 0,
    val hunks: MutableList<MutableDiffHunk> = mutableListOf(),
    var binary: Boolean = false,
    var untracked: Boolean = false,
    var status: String = "modified",
) {
    fun freeze() = DiffFile(path, oldPath, add, del, hunks.map { it.freeze() }, binary, untracked, status)
}

private class MutableDiffHunk(
    val header: String,
    val oldStart: Int,
    val newStart: Int,
    val lines: MutableList<DiffLine> = mutableListOf(),
) {
    fun freeze() = DiffHunk(header, oldStart, newStart, lines.toList())
}

fun parseUnifiedDiff(text: String): List<DiffFile> {
    if (text.isBlank()) return emptyList()
    val out = mutableListOf<MutableDiffFile>()
    var f: MutableDiffFile? = null
    var h: MutableDiffHunk? = null
    var oldNo = 0
    var newNo = 0
    var untrackedMode = false
    for (raw in text.split('\n')) {
        val line = raw.removeSuffix("\r")
        if (line.startsWith(UNTRACKED_HEADER)) {
            untrackedMode = true
            f = null
            h = null
            continue
        }
        if (untrackedMode) {
            val p = line.trim()
            if (p.isNotEmpty() && !p.startsWith("…")) {
                out += MutableDiffFile(p, p, untracked = true, status = "untracked")
            }
            continue
        }
        if (line.startsWith("=== ")) continue
        if (DIFF_GIT_RE.matches(line)) {
            val parts = line.removePrefix("diff --git ")
            val m = DIFF_B_RE.find(parts)
            val path = stripAB(
                when {
                    m != null -> m.groupValues[1].ifEmpty { m.groupValues[2] }
                    else -> parts.substringAfterLast(" b/", parts)
                },
            )
            f = MutableDiffFile(path, path)
            out += f
            h = null
            continue
        }
        val curF = f ?: continue
        when {
            line.startsWith("new file mode") -> { curF.status = "added"; continue }
            line.startsWith("deleted file mode") -> { curF.status = "deleted"; continue }
            line.startsWith("rename from ") -> { curF.oldPath = line.removePrefix("rename from "); curF.status = "renamed"; continue }
            line.startsWith("rename to ") -> { curF.path = line.removePrefix("rename to "); continue }
            line.startsWith("Binary files ") -> { curF.binary = true; continue }
            line.startsWith("--- ") || line.startsWith("+++ ") || line.startsWith("index ") ||
                line.startsWith("old mode") || line.startsWith("new mode") || line.startsWith("similarity index") -> continue
        }
        val hh = HUNK_HEAD_RE.matchEntire(line)
        if (hh != null) {
            oldNo = hh.groupValues[1].toInt()
            newNo = hh.groupValues[3].toInt()
            h = MutableDiffHunk(line, oldNo, newNo)
            curF.hunks += h
            continue
        }
        val curH = h ?: continue
        if (line.startsWith("\\")) continue
        when (line.firstOrNull()) {
            '+' -> { curH.lines += DiffLine('+', line.drop(1), null, newNo++); curF.add++ }
            '-' -> { curH.lines += DiffLine('-', line.drop(1), oldNo++, null); curF.del++ }
            else -> curH.lines += DiffLine(' ', if (line.isNotEmpty()) line.drop(1) else "", oldNo++, newNo++)
        }
    }
    return out.map { it.freeze() }
}

fun diffStatOf(files: List<DiffFile>): DiffStat =
    DiffStat(files = files.size, add = files.sumOf { it.add }, del = files.sumOf { it.del })

fun parseStatLine(stat: String): DiffStat? {
    val line = stat.split('\n').map { it.trim() }.lastOrNull { it.isNotEmpty() } ?: return null
    val m = STAT_LINE_RE.find(line) ?: return null
    return DiffStat(
        files = m.groupValues[1].toInt(),
        add = m.groupValues[2].toIntOrNull() ?: 0,
        del = m.groupValues[3].toIntOrNull() ?: 0,
    )
}

fun quoteDiffLine(path: String, line: DiffLine?, hunk: DiffHunk? = null): String {
    val no = line?.let { it.newNo ?: it.oldNo } ?: hunk?.newStart
    return if (no == null) "> $path\n" else "> $path:$no\n"
}
