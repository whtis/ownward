package ai.ownward.app.ui

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.File

/**
 * 英文词典覆盖：src/main/kotlin 下每个含汉字的字符串字面量（注释不算、ui/Lang.kt 本身不算）
 * 必须是 tr("中文", "English") 的第一个参数，且第二个参数是不含汉字的字面量——否则英文界面上会漏出中文。
 * 不是界面文案的（匹配服务端原文的正则、发给服务端的固定说明）和还没翻的旧页面进 WHITELIST，
 * 旧页面按条数封顶：只许减不许加，新加的中文必须走 tr。
 */
class LangCoverageTest {
    private object WHITELIST {
        /** 不是界面文案：文件名 → 允许原样出现的字面量 */
        val data: Map<String, Set<String>> = mapOf(
            "ConversationShareModel.kt" to setOf("访问码|凭码访问|凭码|提取码|分享码|验证码|密码|口令|解锁码|密钥"), // 脱敏识别，双语界面都要匹配
            "TodayModel.kt" to setOf("失败|crash"),              // investigable：匹配服务端行动项原文（web today/model.ts 同一个正则）
            "WorkModel.kt" to setOf(
                "失败|没过|待确认",                                  // itemStatus：匹配服务端 reason 原文判 bad / wait
                "失败|没过",                                         // mobileRowSignal：匹配服务端 reason 原文判出错动作标
                "待答复|等你回答|待回复",                            // mobileRowSignal：匹配服务端 reason 原文判待回复动作标
                "可交付|放行",                                       // mobileRowSignal：匹配服务端 reason 原文判待放行动作标
                "拍板|选角色|确认角色",                              // mobileRowSignal：匹配服务端 reason 原文判待拍板动作标
            ),
            "SettingsScreen.kt" to setOf("中文"),                 // 语言选项用本族语写，两种界面下都是「中文」
            "DecisionModel.kt" to setOf("、"),                    // multiAnswer：多选答案拼给 agent 的分隔符（与 web 同表），不是界面文案
            "ItemModel.kt" to setOf(
                """\\n…（原文共 \\d+ 字[^）]*）$""",                // conclusionText：识别 assistant clipPayloadText 截断尾巴
                """\\n[#*\\s]*值得记住的[\\s\\S]*$""",              // conclusionText：剥离仅用于内部收割的末尾段落
            ),
            "AskModel.kt" to setOf(
                "这张卡已经答过了",                               // 匹配服务端 assistantSend 的回包原文（答过的卡幂等），界面上另走 tr
                """后台任务 \\S+ → (completed|success|succeeded|done)(?![\\w-])""", // isFailureSystemMsg：排除后台完成通知
                """本轮失败|进程退出 \\(code -?\\d+\\)""",          // isFailureSystemMsg：匹配 legacy 失败系统消息
                "没选，按默认",                                   // parseAskPicksFromText：解析客户端已发出的中文默认选项文案
                "、",                                             // parseAskPicksFromText：解析多选分隔符
                "我的选择：",                                     // parseAskPicksFromText：解析客户端已发出的中文回答前缀
            ),
            "Split.kt" to setOf(
                """后台任务 \\S+ → (completed|success|succeeded|done)(?![A-Za-z0-9_-])""", // splitConversation：排除后台完成通知
                """本轮失败|进程退出 \\(code -?\\d+\\)""",                                // splitConversation：legacy 失败系统消息
                "✎ 文件",                                                                  // segmentEdits：Codex 文件编辑工具名
                "后台",                                                                    // bgWaiting：匹配 runner 后台等待系统消息
            ),
            "DiffModel.kt" to setOf(
                "=== 未跟踪的新文件 ===",                                                   // parseUnifiedDiff：匹配服务端 repoDiff 分段头
            ),
            "UserMessageParser.kt" to setOf(
                """^\[附件\][ \t]*$""",                                                     // parseUserMessage：匹配服务端 session-uploads.uploadTrailer 拼接的附件区块头
            ),
        )

        /** V3 之前的旧页面，还没收进词典：文件名 → 最多允许的未翻字面量条数（只许往下调） */
        val legacyBudget: Map<String, Int> = mapOf(
            "DispatchScreen.kt" to 58,   // 指定目录派任务的表单
            "ObserveScreen.kt" to 16,    // terminal 旁观 / 接管
        )
    }

    private data class Lit(val start: Int, val end: Int, val text: String)

    /** 极简 Kotlin 词法：跳过注释与字符字面量，取出顶层字符串字面量（模板 ${…} 里的嵌套字符串算外层的一部分） */
    private fun literals(src: String): List<Lit> {
        val out = mutableListOf<Lit>()
        var i = 0
        val n = src.length
        while (i < n) {
            when {
                src.startsWith("//", i) -> { val j = src.indexOf('\n', i); i = if (j < 0) n else j }
                src.startsWith("/*", i) -> { val j = src.indexOf("*/", i + 2); i = if (j < 0) n else j + 2 }
                src.startsWith("\"\"\"", i) -> {
                    val j = src.indexOf("\"\"\"", i + 3)
                    out += Lit(i, j + 3, src.substring(i + 3, j)); i = j + 3
                }
                src[i] == '"' -> {
                    var j = i + 1
                    while (j < n && src[j] != '"') {
                        if (src[j] == '\\') { j += 2; continue }
                        if (src[j] == '$' && j + 1 < n && src[j + 1] == '{') {
                            var depth = 1; j += 2
                            while (j < n && depth > 0) {
                                if (src[j] == '"') {
                                    var k = j + 1
                                    while (k < n && src[k] != '"') { if (src[k] == '\\') k++; k++ }
                                    j = k + 1; continue
                                }
                                if (src[j] == '{') depth++ else if (src[j] == '}') depth--
                                j++
                            }
                            continue
                        }
                        j++
                    }
                    out += Lit(i, j + 1, src.substring(i + 1, j)); i = j + 1
                }
                src[i] == '\'' -> {
                    val j = src.indexOf('\'', i + 1)
                    i = if (j in (i + 1)..(i + 8)) j + 1 else i + 1
                }
                else -> i++
            }
        }
        return out
    }

    /** 汉字或全角标点（「，」「：」「（）」这种单独成串的分隔符也会漏进英文界面） */
    private val cjk = Regex("[\\u4e00-\\u9fff\\u3000-\\u303f\\uff00-\\uffef]")

    @Test fun everyChineseLiteralIsInTheDictionary() {
        val root = File("src/main/kotlin")
        assertTrue("从 android/app 跑（gradle 单测的工作目录）：找不到 ${root.absolutePath}", root.isDirectory)
        val files = root.walkTopDown().filter { it.isFile && it.extension == "kt" && it.name != "Lang.kt" }.toList()
        assertTrue(files.size > 30)
        val problems = mutableListOf<String>()
        val legacyCount = mutableMapOf<String, Int>()
        var dictionary = 0
        for (f in files) {
            val src = f.readText()
            val lits = literals(src)
            for ((idx, lit) in lits.withIndex()) {
                if (!cjk.containsMatchIn(lit.text)) continue
                val line = src.substring(0, lit.start).count { it == '\n' } + 1
                val before = src.substring(0, lit.start).trimEnd()
                if (before.endsWith("tr(")) {
                    // 第二个参数：紧跟着的逗号 + 不含汉字的字面量（英文译文）
                    val next = lits.getOrNull(idx + 1)
                    val between = next?.let { src.substring(lit.end, it.start).trim() }
                    if (next == null || between != ",") problems += "${f.name}:$line tr 的第二个参数不是字面量：「${lit.text}」"
                    else if (cjk.containsMatchIn(next.text)) problems += "${f.name}:$line 英文译文里还有汉字：「${next.text}」"
                    else if (next.text.isBlank()) problems += "${f.name}:$line 英文译文是空的：「${lit.text}」"
                    else dictionary++
                    continue
                }
                if (lit.text in WHITELIST.data[f.name].orEmpty()) continue
                if (f.name in WHITELIST.legacyBudget) { legacyCount[f.name] = (legacyCount[f.name] ?: 0) + 1; continue }
                problems += "${f.name}:$line 没进词典（改成 tr(\"中文\", \"English\")）：「${lit.text}」"
            }
        }
        for ((name, budget) in WHITELIST.legacyBudget) {
            val n = legacyCount[name] ?: 0
            if (n > budget) problems += "$name 旧页面的未翻中文从 $budget 条涨到了 $n 条：新文案要走 tr"
        }
        if (problems.isNotEmpty()) fail(problems.joinToString("\n", "词典没覆盖（${problems.size} 处）：\n"))
        assertTrue("词典条数异常少：$dictionary", dictionary > 400)
    }

    @Test fun whitelistHasNoStaleEntries() {
        // 白名单里的数据字面量必须还在原文件里，不然就是该删的过期条目
        val root = File("src/main/kotlin")
        val byName = root.walkTopDown().filter { it.isFile && it.extension == "kt" }.associateBy { it.name }
        for ((name, set) in WHITELIST.data) {
            val src = byName[name]?.readText() ?: error("白名单里的文件不存在：$name")
            val lits = literals(src).map { it.text }.toSet()
            for (s in set) assertTrue("$name 里已经没有「$s」，从白名单删掉", s in lits)
        }
        for (name in WHITELIST.legacyBudget.keys) assertTrue("白名单里的文件不存在：$name", name in byName)
    }

    @Test fun languageChoiceResolves() {
        val zhSystem = { listOf("zh-Hans-CN") }
        val enSystem = { listOf("en-US") }
        assertEquals(UiLang.ZH, UiLang.effective("auto", zhSystem))
        assertEquals(UiLang.EN, UiLang.effective("auto", enSystem))
        assertEquals(UiLang.EN, UiLang.effective(null, enSystem))
        assertEquals(UiLang.EN, UiLang.effective("en", zhSystem))   // 手动选的压过系统语言
        assertEquals(UiLang.ZH, UiLang.effective("zh", enSystem))
        assertEquals(listOf("auto", "zh", "en"), UiLang.CHOICES)
        assertEquals(UiLang.ZH, UiLang.resolve(listOf("zh-Hans-CN")))
        assertEquals(UiLang.ZH, UiLang.resolve(listOf("en-US", "zh-Hant-TW")))
        assertEquals(UiLang.EN, UiLang.resolve(listOf("en-US")))
        assertEquals(UiLang.EN, UiLang.resolve(emptyList()))
        // 单测由 gradle 钉成中文（共享用例表的预期是中文）
        assertEquals(UiLang.ZH, UiLang.current)
        assertEquals("中", tr("中", "en"))
    }
}
