package ai.ownward.app.ui

import android.content.Context
import java.util.Locale

// 界面语言。文案一律按 tr(中文, English) 两套给——第一个参数就是词典的键，第二个是英文译文（Lang 表就是这些调用本身，
// 不另起 strings.xml：同一句话的中英文挨着写，改一处看得见另一处）。LangCoverageTest 扫 src/main 下所有 .kt：
// 中文字面量不是 tr(…) 的第一个参数、又不在它的白名单里，单测就红。
//
// 跟随系统时口径对齐 web/i18n.js 的 auto：语言列表里有任一中文就用中文，否则英文（ios Core/Lang.swift 同口径）。
// 设置页可以手动选「跟随系统 / 中文 / English」，存在 SharedPreferences（同步读，App.onCreate 里第一时间定下来）；
// 切换后重启进程：顶层 val 里的文案（列表标签、映射表）只在进程启动时求值一次，只重建 Activity 会留一半旧语言。
enum class UiLang {
    ZH, EN;

    companion object {
        fun resolve(tags: List<String>): UiLang = if (tags.any { it.lowercase().startsWith("zh") }) ZH else EN

        /** 用户在设置里的选择：auto（跟随系统）/ zh / en */
        const val PREF_FILE = "ownward-lang"
        const val PREF_KEY = "ui_lang"
        val CHOICES = listOf("auto", "zh", "en")

        /** 选择 → 生效语言。auto 看系统语言列表 */
        fun effective(choice: String?, systemTags: () -> List<String>): UiLang = when (choice) {
            "zh" -> ZH
            "en" -> EN
            else -> resolve(systemTags())
        }

        // LocaleList 在纯 JVM 单测里是桩（调用即抛），退回 JVM 默认 Locale
        private fun systemTags(): List<String> =
            runCatching { android.os.LocaleList.getDefault().toLanguageTags().split(',') }
                .getOrElse { listOf(Locale.getDefault().toLanguageTag()) }

        /**
         * 当前界面语言。单测由 gradle 的系统属性 ownward.lang 钉成 zh（共享用例表的预期是中文）；
         * App 启动时 init() 按用户在设置里的选择覆盖。
         */
        @Volatile
        var current: UiLang = effective(System.getProperty("ownward.lang"), ::systemTags)
            private set

        fun choice(context: Context): String =
            context.getSharedPreferences(PREF_FILE, Context.MODE_PRIVATE).getString(PREF_KEY, "auto") ?: "auto"

        fun init(context: Context) {
            current = effective(choice(context), ::systemTags)
        }

        /** 存下选择；返回 true = 生效语言变了，调用方要重启进程（所以用 commit 同步落盘，不用 apply） */
        @android.annotation.SuppressLint("ApplySharedPref")
        fun save(context: Context, choice: String): Boolean {
            context.getSharedPreferences(PREF_FILE, Context.MODE_PRIVATE).edit().putString(PREF_KEY, choice).commit()
            val next = effective(choice, ::systemTags)
            val changed = next != current
            current = next
            return changed
        }

        /** 日期格式（今日页页头）跟着界面语言走，不跟系统区域 */
        val locale: Locale get() = if (current == ZH) Locale.CHINA else Locale.US
    }
}

fun tr(zh: String, en: String): String = if (UiLang.current == UiLang.ZH) zh else en
