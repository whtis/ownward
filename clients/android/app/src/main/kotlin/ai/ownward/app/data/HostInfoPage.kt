package ai.ownward.app.data

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import okhttp3.OkHttpClient
import okhttp3.Request
import java.util.concurrent.TimeUnit

internal enum class HostInfoKind(val path: String, val allowedProviders: Set<String>) {
    QUOTA_GUIDE("/api/providers/quota-guide-page", setOf("claude", "codex", "agy")),
    MODEL_CAPABILITIES("/api/providers/model-capabilities-page", setOf("claude", "codex", "agy", "codebuddy", "pi")),
    FORK_GUIDE("/api/providers/fork-guide-page", setOf("codex", "claude", "pi")),
}

private const val INFO_LIMIT = 65536L
private val READONLY_TAGS = setOf("main", "h1", "h2", "p", "strong", "span", "small", "section")
private val EXTERNAL_CSS = Regex("""[<\\]|@import|url\s*\(""", RegexOption.IGNORE_CASE)

internal class HostInfoPage private constructor(val html: String) {
    companion object {
        fun endpointPath(kind: HostInfoKind, provider: String?, english: Boolean, tier: String? = null): String {
            val lang = if (english) "en" else "zh"
            val p = provider?.trim().orEmpty()
            val t = tier?.trim().orEmpty()
            val sb = StringBuilder("${kind.path}?v=1&lang=$lang")
            if (p.isNotEmpty()) {
                require(p in kind.allowedProviders) { "Unsupported provider: $p" }
                sb.append("&provider=").append(p)
            }
            if (t.isNotEmpty()) {
                require(kind == HostInfoKind.FORK_GUIDE && (t == "priority" || t == "default")) { "Unsupported tier: $t" }
                sb.append("&tier=").append(t)
            }
            return sb.toString()
        }

        fun fetch(client: OkHttpClient, request: Request): HostInfoPage {
            val http = client.newBuilder().followRedirects(false).followSslRedirects(false)
                .callTimeout(15, TimeUnit.SECONDS).build()
            return http.newCall(request).execute().use { response ->
                require(response.code == 200)
                val body = requireNotNull(response.body)
                val type = body.contentType()
                require(type?.type == "application" && type.subtype == "json")
                require(body.contentLength() < INFO_LIMIT && !body.source().request(INFO_LIMIT))
                parse(body.source().readUtf8())
            }
        }

        fun parse(raw: String): HostInfoPage {
            require(raw.toByteArray().size < INFO_LIMIT)
            val obj = Json.parseToJsonElement(raw).jsonObject
            require(obj["version"] == JsonPrimitive(1))
            val html = (obj["html"] as JsonPrimitive).also { require(it.isString) }.content
            val end = html.indexOf("</style>")
            require(html.startsWith("<style>") && end > 7 && !EXTERNAL_CSS.containsMatchIn(html.substring(7, end)))
            // 纯只读 v1 仅允许无属性排版标签，禁止任何链接、脚本、表单、属性或嵌套超限。
            val stack = ArrayDeque<String>()
            var seen = 0
            var offset = end + "</style>".length
            while (true) {
                val start = html.indexOf('<', offset)
                if (start < 0) break
                val stop = html.indexOf('>', start)
                require(stop >= 0)
                val element = html.substring(start + 1, stop)
                when {
                    element.startsWith('/') -> require(stack.removeLastOrNull() == element.drop(1))
                    element in READONLY_TAGS -> {
                        stack.addLast(element)
                        seen++
                    }
                    else -> throw IllegalArgumentException("Disallowed tag: $element")
                }
                require(stack.size <= 16)
                offset = stop + 1
            }
            require(seen > 0 && stack.isEmpty())
            return HostInfoPage(html)
        }
    }
}
