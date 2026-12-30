package ai.ownward.app.data

import ai.ownward.app.BuildConfig
import android.os.Build
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import okhttp3.OkHttpClient
import okhttp3.Request
import java.net.URI
import java.util.concurrent.TimeUnit

internal fun canLoadDraftModelPage(base: String, token: String): Boolean {
    if (token.isBlank()) return false
    val uri = runCatching { URI(base) }.getOrNull() ?: return false
    if (uri.host.isNullOrBlank() || uri.rawUserInfo != null || uri.rawQuery != null || uri.rawFragment != null ||
        uri.rawPath !in listOf("", "/") || (uri.port != -1 && uri.port !in 1..65535)
    ) return false
    // 假凭据仅供 Debug 模拟器通过 adb reverse 验收，真机和发布包只允许系统验证的 TLS。
    return uri.scheme == "https" || (BuildConfig.DEBUG && uri.scheme == "http" &&
        uri.host == "127.0.0.1" && token == "pilot-test" && Build.HARDWARE in listOf("ranchu", "goldfish"))
}

private const val LIMIT = 65536L
private val link = Regex("""https://model\.invalid/pick/([A-Za-z0-9][A-Za-z0-9._-]{0,127})""")
private val tags = setOf("main", "h1", "p", "strong", "span", "small", "section")
private val anchor = Regex("a href=\"${link.pattern}\"")
private val externalCss = Regex("""[<\\]|@import|url\s*\(""", RegexOption.IGNORE_CASE)

internal class DraftModelPage private constructor(val html: String, private val options: Set<String>) {
    fun pick(url: String, mainFrame: Boolean, gesture: Boolean): String? {
        if (!mainFrame || !gesture) return null
        return link.matchEntire(url)?.groupValues?.get(1)?.takeIf { it in options }
    }

    companion object {
        // 每次主动打开都从当前连接重新取，不在 WebView 里发请求、放 cookie 或传入服务地址。
        fun fetch(client: OkHttpClient, request: Request, models: List<String>): DraftModelPage {
            val http = client.newBuilder().followRedirects(false).followSslRedirects(false)
                .callTimeout(15, TimeUnit.SECONDS).build()
            return http.newCall(request).execute().use { response ->
                require(response.code == 200)
                val body = requireNotNull(response.body)
                val type = body.contentType()
                require(type?.type == "application" && type.subtype == "json")
                require(body.contentLength() < LIMIT && !body.source().request(LIMIT))
                parse(body.source().readUtf8(), models)
            }
        }

        fun parse(raw: String, models: List<String>): DraftModelPage {
            require(raw.toByteArray().size < LIMIT)
            val obj = Json.parseToJsonElement(raw).jsonObject
            require(obj["version"] == JsonPrimitive(1))
            val html = (obj["html"] as JsonPrimitive).also { require(it.isString) }.content
            val end = html.indexOf("</style>")
            require(html.startsWith("<style>") && end > 7 && !externalCss.containsMatchIn(html.substring(7, end)))
            // v1 只认无属性排版标签和固定选项链接，拒绝输入框、跳转、外部资源等新能力。
            val options = mutableSetOf<String>()
            val stack = ArrayDeque<String>()
            var offset = end + "</style>".length
            while (true) {
                val start = html.indexOf('<', offset)
                if (start < 0) break
                val stop = html.indexOf('>', start)
                require(stop >= 0)
                val element = html.substring(start + 1, stop)
                when {
                    element.startsWith('/') -> require(stack.removeLastOrNull() == element.drop(1))
                    element in tags -> stack.addLast(element)
                    else -> {
                        val slug = requireNotNull(anchor.matchEntire(element)).groupValues[1]
                        require(slug in models && "a" !in stack)
                        options.add(slug)
                        stack.addLast("a")
                    }
                }
                require(stack.size <= 16)
                offset = stop + 1
            }
            require(options.isNotEmpty() && stack.isEmpty())
            return DraftModelPage(html, options)
        }
    }
}
