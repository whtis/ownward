package ai.ownward.app.data

import ai.ownward.app.ui.tr
import kotlinx.serialization.Serializable
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.IOException
import java.net.URI
import java.net.URLDecoder
import java.net.URLEncoder

data class UnifiedExitTarget(
    val tab: String?,
    val item: String? = null,
    val path: String? = null,
)

sealed interface UnifiedNavDecision {
    data object AllowInWebView : UnifiedNavDecision
    data class ExitToLegacy(val target: UnifiedExitTarget) : UnifiedNavDecision
    data class OpenExternal(val url: String) : UnifiedNavDecision
    data object Cancel : UnifiedNavDecision
}

data class UnifiedHandshakeSession(
    val origin: String,
    val entryUrl: String,
    val setCookies: List<String>,
)

@Serializable
private data class HostAuthSessionReply(
    val ok: Boolean = false,
    val authenticated: Boolean = false,
    val authRequired: Boolean = false,
    val nextWorkbench: Boolean? = null,
)

object UnifiedNextLogic {
    private val allowedCookieNames = setOf("ownward_token", "ownward_ui_session")

    fun normalizedOrigin(raw: String): String? = ServerProfilesLogic.normalizeUrl(raw)

    private fun effectivePort(uri: URI): Int {
        if (uri.port != -1) return uri.port
        return if (uri.scheme.equals("https", ignoreCase = true)) 443 else 80
    }

    fun sameOrigin(lhs: String, rhs: String): Boolean {
        val a = runCatching { URI(lhs.trim()) }.getOrNull() ?: return false
        val b = runCatching { URI(rhs.trim()) }.getOrNull() ?: return false
        val sa = a.scheme?.lowercase() ?: return false
        val sb = b.scheme?.lowercase() ?: return false
        if ((sa != "http" && sa != "https") || sa != sb) return false
        val ha = a.host?.lowercase() ?: return false
        val hb = b.host?.lowercase() ?: return false
        if (ha.isBlank() || ha != hb) return false
        return effectivePort(a) == effectivePort(b)
    }

    fun nextEntryUrl(baseUrl: String, english: Boolean, tab: String? = null, item: String? = null): String? {
        val clean = normalizedOrigin(baseUrl) ?: return null
        val params = mutableListOf(
            "shell=android",
            "lang=" + if (english) "en" else "zh",
        )
        if (!tab.isNullOrBlank()) params += "tab=" + URLEncoder.encode(tab, "UTF-8")
        if (!item.isNullOrBlank()) params += "item=" + URLEncoder.encode(item, "UTF-8")
        return "$clean/next?${params.joinToString("&")}"
    }

    fun unsupportedSubpath(raw: String): String? {
        val clean = normalizedOrigin(raw) ?: return null
        val uri = runCatching { URI(clean) }.getOrNull() ?: return null
        val trimmed = uri.rawPath.orEmpty().trim('/')
        return if (trimmed.isEmpty()) null else "/$trimmed"
    }

    fun normalizeAllowedMimeTypes(acceptTypes: Array<String>?): List<String> {
        val cleaned = acceptTypes.orEmpty()
            .flatMap { it.split(',') }
            .map { it.trim().lowercase() }
            .mapNotNull { token ->
                when {
                    token.isEmpty() || token == "*/*" -> null
                    token.contains('/') -> token
                    token == ".png" -> "image/png"
                    token == ".jpg" || token == ".jpeg" -> "image/jpeg"
                    token == ".webp" -> "image/webp"
                    token == ".gif" -> "image/gif"
                    token == ".heic" -> "image/heic"
                    token == ".heif" -> "image/heif"
                    token == ".pdf" -> "application/pdf"
                    token == ".json" -> "application/json"
                    token == ".md" || token == ".txt" -> "text/plain"
                    else -> null
                }
            }
            .distinct()
        return cleaned.ifEmpty { listOf("*/*") }
    }

    fun mimeMatchesAllowed(actualMime: String?, allowedMimes: List<String>): Boolean {
        if (allowedMimes.isEmpty() || "*/*" in allowedMimes) return true
        val mime = actualMime?.trim()?.lowercase().orEmpty()
        if (mime.isEmpty()) return false
        return allowedMimes.any { allowed ->
            when {
                allowed == "*/*" -> true
                allowed.endsWith("/*") -> mime.startsWith(allowed.removeSuffix("*"))
                else -> mime == allowed
            }
        }
    }

    fun isAllowedChosenUriSchemeAndPath(
        scheme: String?,
        uriPath: String?,
        appDataDir: String?,
        allowedCapturePath: String? = null,
    ): Boolean {
        val cleanScheme = scheme?.trim()?.lowercase().orEmpty()
        if (cleanScheme != "content") return false
        val path = uriPath?.trim().orEmpty()
        if (!allowedCapturePath.isNullOrBlank() && path == allowedCapturePath) return true
        if (!appDataDir.isNullOrBlank() && path.isNotEmpty()) {
            val normApp = appDataDir.trimEnd('/')
            if (path == normApp || path.startsWith("$normApp/")) return false
        }
        return true
    }

    fun classifyNavigation(targetUrl: String, hostBaseUrl: String, isMainFrame: Boolean = true): UnifiedNavDecision {
        val trimmed = targetUrl.trim()
        if (trimmed.isEmpty()) return UnifiedNavDecision.Cancel
        if (trimmed == "about:blank") return UnifiedNavDecision.AllowInWebView

        val uri = runCatching { URI(trimmed) }.getOrNull() ?: return UnifiedNavDecision.Cancel
        val scheme = uri.scheme?.lowercase().orEmpty()
        if (scheme == "ownward-shell") {
            if (!isMainFrame) return UnifiedNavDecision.Cancel
            val action = (uri.host ?: uri.path?.trim('/')).orEmpty().lowercase()
            if (action == "exit-next") {
                return UnifiedNavDecision.ExitToLegacy(
                    UnifiedExitTarget(
                        tab = parseQueryParam(uri.rawQuery, "tab"),
                        item = parseQueryParam(uri.rawQuery, "item"),
                        path = parseQueryParam(uri.rawQuery, "path"),
                    ),
                )
            }
            return UnifiedNavDecision.Cancel
        }
        if (scheme != "http" && scheme != "https") {
            return UnifiedNavDecision.Cancel
        }
        val origin = normalizedOrigin(hostBaseUrl) ?: return UnifiedNavDecision.Cancel
        if (sameOrigin(trimmed, origin)) {
            val path = uri.rawPath.orEmpty()
            if (path.startsWith("/share/")) {
                return if (isMainFrame) UnifiedNavDecision.OpenExternal(trimmed) else UnifiedNavDecision.AllowInWebView
            }
            return UnifiedNavDecision.AllowInWebView
        }
        return if (isMainFrame) UnifiedNavDecision.OpenExternal(trimmed) else UnifiedNavDecision.AllowInWebView
    }

    fun filterSetCookieHeaders(setCookies: List<String>, hostBaseUrl: String): List<String> {
        val originUri = normalizedOrigin(hostBaseUrl)?.let { runCatching { URI(it) }.getOrNull() } ?: return emptyList()
        val expectedHost = originUri.host?.lowercase()?.trim('[', ']').orEmpty()
        if (expectedHost.isEmpty()) return emptyList()

        return setCookies.filter { raw ->
            val segments = raw.split(';').map { it.trim() }.filter { it.isNotEmpty() }
            val first = segments.firstOrNull() ?: return@filter false
            val eq = first.indexOf('=')
            if (eq <= 0) return@filter false
            val name = first.substring(0, eq).trim()
            if (name !in allowedCookieNames) return@filter false

            val domainAttr = segments.drop(1).firstOrNull { it.startsWith("domain=", ignoreCase = true) }
            if (domainAttr != null) {
                val dom = domainAttr.substringAfter('=').trim().trimStart('.').lowercase().trim('[', ']')
                if (dom != expectedHost) return@filter false
            }
            true
        }
    }

    private fun parseQueryParam(rawQuery: String?, key: String): String? {
        if (rawQuery.isNullOrBlank()) return null
        for (pair in rawQuery.split('&')) {
            val idx = pair.indexOf('=')
            val k = if (idx >= 0) pair.substring(0, idx) else pair
            if (URLDecoder.decode(k, "UTF-8") == key) {
                val v = if (idx >= 0) pair.substring(idx + 1) else ""
                return URLDecoder.decode(v, "UTF-8").takeIf { it.isNotEmpty() }
            }
        }
        return null
    }
}

internal object UnifiedNextHandshake {
    fun authenticate(
        baseUrl: String,
        token: String,
        english: Boolean,
        directHttp: OkHttpClient,
    ): UnifiedHandshakeSession {
        val sub = UnifiedNextLogic.unsupportedSubpath(baseUrl)
        if (sub != null) {
            throw IOException(
                tr(
                    "当前设备配对在反向代理子路径（$sub）下，新版 /next 暂需根路径域名部署；请先切回旧原生版使用",
                    "This host is paired under a reverse-proxy subpath ($sub). /next currently requires root-path hosting; please switch back to native UI.",
                ),
            )
        }
        val origin = UnifiedNextLogic.normalizedOrigin(baseUrl)
            ?: throw IOException(tr("服务器地址格式无效，请检查设置", "Invalid server URL. Check Settings."))
        val entryUrl = UnifiedNextLogic.nextEntryUrl(origin, english)
            ?: throw IOException(tr("无法生成统一工作台地址", "Could not build unified workbench URL"))

        val reqBuilder = Request.Builder()
            .url("$origin/api/auth/session")
            .post("{}".toRequestBody("application/json".toMediaType()))
            .header("Accept", "application/json")
        val cleanToken = token.trim()
        if (cleanToken.isNotEmpty()) {
            reqBuilder.header("Authorization", "Bearer $cleanToken")
        }

        directHttp.newCall(reqBuilder.build()).execute().use { resp ->
            when (resp.code) {
                200 -> Unit
                401 -> throw ApiException(401, tr("访问令牌无效或已过期，请在设置中核对", "Invalid or expired token. Check Settings."))
                429 -> throw ApiException(429, tr("尝试次数过多，请 10 分钟后再试", "Too many attempts. Try again in 10 minutes."))
                404 -> throw ApiException(
                    404,
                    tr(
                        "当前主机尚未启用新版统一工作台（/next），请先升级主机服务端或切回旧原生版",
                        "This host does not serve the /next unified workbench yet. Upgrade the host or switch back to native UI.",
                    ),
                )
                else -> throw ApiException(resp.code, tr("连接主机失败（HTTP ${resp.code}）", "Host returned HTTP ${resp.code}"))
            }

            val body = resp.body?.string().orEmpty()
            val reply = runCatching { AppJson.decodeFromString<HostAuthSessionReply>(body) }.getOrNull()
                ?: throw IOException(tr("主机握手响应无法解析", "Could not parse host handshake response"))
            if (!reply.ok || !reply.authenticated) {
                throw ApiException(401, tr("主机未确认身份，请重新配对", "Host did not confirm authentication. Re-pair device."))
            }
            if (reply.nextWorkbench != true) {
                throw IOException(
                    tr(
                        "当前连接的主机尚未升级新版统一工作台（/next），请先升级主机或切回旧原生版",
                        "This host has not been upgraded with the /next unified workbench yet. Upgrade the host or return to native UI.",
                    ),
                )
            }
            val cookies = UnifiedNextLogic.filterSetCookieHeaders(resp.headers("Set-Cookie"), origin)
            if (reply.authRequired && cookies.isEmpty()) {
                throw IOException(
                    tr(
                        "远程主机未签发有效会话 Cookie（请检查反向代理是否透传 Set-Cookie），请重试或切回旧原生版",
                        "Remote host did not issue session cookies (check reverse-proxy Set-Cookie forwarding). Retry or switch back to native UI.",
                    ),
                )
            }
            return UnifiedHandshakeSession(
                origin = origin,
                entryUrl = entryUrl,
                setCookies = cookies,
            )
        }
    }
}
