package ai.ownward.app.data

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.booleanPreferencesKey
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.intPreferencesKey
import androidx.datastore.preferences.core.longPreferencesKey
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.datastore.preferences.preferencesDataStore
import ai.ownward.app.ui.tr
import java.net.URI
import java.security.KeyStore
import java.util.UUID
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString

private val Context.dataStore by preferencesDataStore(name = "ownward-settings")

@Serializable
data class ServerProfile(
    val id: String,
    val name: String = "",
    val baseUrl: String,
    val lastConnectedAtMs: Long? = null,
) {
    val hostDisplay: String get() = ServerProfilesLogic.hostDisplay(baseUrl)
    val displayName: String get() = name.trim().ifEmpty { hostDisplay }
}

/** 连接身份快照（供 MainActivity key(config) 与 client 缓存判等；不含 name，改名不重建主壳） */
@Serializable
data class ServerConfig(
    val baseUrl: String = "",
    val token: String = "",
    val profileId: String = "",
    val paired: Boolean = false,
) {
    val configured: Boolean get() = baseUrl.isNotBlank()  // token 可空：本地直连/免鉴权部署
}

data class ServerRegistrySnapshot(
    val profiles: List<ServerProfile> = emptyList(),
    val activeProfileId: String? = null,
    val tokens: Map<String, String> = emptyMap(),
) {
    val activeProfile: ServerProfile?
        get() = activeProfileId?.let { id -> profiles.firstOrNull { it.id == id } }

    val activeConfig: ServerConfig
        get() {
            val active = activeProfile ?: return ServerConfig()
            return ServerConfig(
                baseUrl = active.baseUrl,
                token = tokens[active.id].orEmpty(),
                profileId = active.id,
                paired = active.lastConnectedAtMs != null,
            )
        }

    fun profile(id: String): ServerProfile? = profiles.firstOrNull { it.id == id }
    fun tokenFor(id: String): String = tokens[id].orEmpty()
    fun hasSavedToken(id: String): Boolean = tokens.containsKey(id)
}

sealed class ServerProfileException(message: String) : IllegalArgumentException(message) {
    class InvalidUrl : ServerProfileException(
        tr("地址格式不对（需要 http:// 或 https:// 开头）", "Invalid URL (must start with http:// or https://)"),
    )
    class DuplicateUrl(val existingName: String) : ServerProfileException(
        tr("列表中已存在相同地址的设备（$existingName）", "A device with this address already exists ($existingName)"),
    )
    class ReconnectRequired : ServerProfileException(
        tr("地址已变更，请输入新令牌。若新设备免鉴权，请勾选清除已保存令牌。", "Enter a token for the new address, or clear the saved token to connect without one."),
    )
    class SecureStorage : ServerProfileException(
        tr("无法加密令牌，未保存更改。请解锁设备后重试。", "Could not encrypt the token. No changes were saved. Unlock the device and try again."),
    )
    class NotFound : ServerProfileException(
        tr("找不到对应的设备配置", "Device profile not found"),
    )
}

internal data class ResolvedRegistryState(
    val snapshot: ServerRegistrySnapshot,
    val migratedFromLegacy: Boolean,
)

/**
 * 多设备列表的纯逻辑层（不依赖 Android Context/Keystore，JVM 单测直接覆盖）：
 * - URL 归一化与同地址去重
 * - 旧版单设备配置（base_url / token）平滑迁移且防删除后复活
 * - 增删改查、单选互斥切换、删除活跃设备安全回落未连接引导态
 */
object ServerProfilesLogic {
    const val LEGACY_MIGRATED_ID = "migrated-legacy-device"

    fun normalizeUrl(raw: String): String? {
        val trimmed = raw.trim().trimEnd('/')
        if (trimmed.isEmpty()) return null
        val uri = runCatching { URI(trimmed) }.getOrNull() ?: return null
        val scheme = uri.scheme?.lowercase() ?: return null
        if (scheme != "http" && scheme != "https") return null
        val host = uri.host?.lowercase() ?: return null
        if (host.isBlank() || uri.rawUserInfo != null || uri.rawQuery != null || uri.rawFragment != null ||
            (uri.port != -1 && uri.port !in 1..65535)) return null
        val portPart = if (uri.port != -1) ":${uri.port}" else ""
        val cleanPath = uri.rawPath.orEmpty().trimEnd('/')
        return "$scheme://$host$portPart$cleanPath"
    }

    fun sameUrl(lhs: String, rhs: String): Boolean {
        val a = normalizeUrl(lhs) ?: return false
        val b = normalizeUrl(rhs) ?: return false
        // 只归一化协议和主机名，反向代理下大小写不同的路径可能属于不同实例。
        return a == b
    }

    fun hostDisplay(baseUrl: String): String {
        val uri = runCatching { URI(baseUrl) }.getOrNull() ?: return baseUrl
        val host = uri.host ?: return baseUrl
        val port = uri.port
        if (port == -1) return host
        val isDefault = (uri.scheme.equals("https", true) && port == 443) ||
            (uri.scheme.equals("http", true) && port == 80)
        return if (isDefault) host else "$host:$port"
    }

    fun relativeConnectedTime(tsMs: Long, nowMs: Long = System.currentTimeMillis()): String {
        val diffSec = ((nowMs - tsMs) / 1000L).coerceAtLeast(0L)
        return when {
            diffSec < 60L -> tr("刚刚", "Just now")
            diffSec < 3600L -> {
                val m = diffSec / 60L
                tr("$m 分钟前", "${m}m ago")
            }
            diffSec < 86400L -> {
                val h = diffSec / 3600L
                tr("$h 小时前", "${h}h ago")
            }
            else -> {
                val d = diffSec / 86400L
                tr("$d 天前", "${d}d ago")
            }
        }
    }

    internal fun resolveState(
        profilesJson: String?,
        activeProfileId: String?,
        profileTokens: Map<String, String>,
        migrated: Boolean,
        legacyBaseUrl: String?,
        legacyToken: String?,
        legacyIdGenerator: () -> String = { LEGACY_MIGRATED_ID },
        nowMs: Long = System.currentTimeMillis(),
    ): ResolvedRegistryState {
        var profiles = if (!profilesJson.isNullOrBlank()) {
            runCatching { AppJson.decodeFromString<List<ServerProfile>>(profilesJson) }.getOrDefault(emptyList())
        } else {
            emptyList()
        }
        var activeId = activeProfileId?.takeIf { it.isNotBlank() }
        val tokens = profileTokens.toMutableMap()

        // 去重重复 URL（优先保留当前激活设备）
        if (profiles.size > 1) {
            val ordered = profiles.sortedByDescending { it.id == activeId }
            val seen = HashSet<String>()
            profiles = ordered.filter { p ->
                val key = normalizeUrl(p.baseUrl) ?: p.baseUrl
                seen.add(key)
            }
        }

        var migratedFromLegacy = false
        if (!migrated && profiles.isEmpty() && !legacyBaseUrl.isNullOrBlank()) {
            val cleanUrl = normalizeUrl(legacyBaseUrl) ?: legacyBaseUrl.trim().trimEnd('/')
            val id = legacyIdGenerator()
            val cleanTok = legacyToken?.trim().orEmpty()
            profiles = listOf(
                ServerProfile(
                    id = id,
                    name = "",
                    baseUrl = cleanUrl,
                    lastConnectedAtMs = nowMs,
                ),
            )
            activeId = id
            if (cleanTok.isNotEmpty()) {
                tokens[id] = cleanTok
            }
            migratedFromLegacy = true
        }

        // 校验激活指针，悬空时安全回落未连接态
        if (activeId != null && profiles.none { it.id == activeId }) {
            activeId = null
        }

        return ResolvedRegistryState(
            snapshot = ServerRegistrySnapshot(
                profiles = profiles,
                activeProfileId = activeId,
                tokens = tokens.filterKeys { id -> profiles.any { it.id == id } },
            ),
            migratedFromLegacy = migratedFromLegacy,
        )
    }

    fun addOrUpdate(
        state: ServerRegistrySnapshot,
        baseUrl: String,
        token: String,
        name: String = "",
        activate: Boolean = true,
        nowMs: Long = System.currentTimeMillis(),
        idGenerator: () -> String = { UUID.randomUUID().toString() },
    ): Pair<ServerRegistrySnapshot, ServerProfile> {
        val normalized = normalizeUrl(baseUrl) ?: throw ServerProfileException.InvalidUrl()
        val trimmedName = name.trim()
        val trimmedToken = token.trim()
        val profiles = state.profiles.toMutableList()
        val tokens = state.tokens.toMutableMap()

        val existingIdx = profiles.indexOfFirst { sameUrl(it.baseUrl, normalized) }
        val saved = if (existingIdx >= 0) {
            val old = profiles[existingIdx]
            val updated = old.copy(
                name = trimmedName.ifEmpty { old.name },
                baseUrl = normalized,
                lastConnectedAtMs = if (activate) nowMs else old.lastConnectedAtMs,
            )
            profiles[existingIdx] = updated
            if (trimmedToken.isNotEmpty()) {
                tokens[updated.id] = trimmedToken
            }
            updated
        } else {
            val created = ServerProfile(
                id = idGenerator(),
                name = trimmedName,
                baseUrl = normalized,
                lastConnectedAtMs = if (activate) nowMs else null,
            )
            profiles.add(0, created)
            if (trimmedToken.isNotEmpty()) {
                tokens[created.id] = trimmedToken
            } else {
                tokens.remove(created.id)
            }
            created
        }

        val nextActive = if (activate) saved.id else state.activeProfileId
        return ServerRegistrySnapshot(profiles = profiles, activeProfileId = nextActive, tokens = tokens) to saved
    }

    // null 只表示沿用原地址令牌；显式清除传空串。探测前和写事务内都要检查。
    internal fun editToken(state: ServerRegistrySnapshot, id: String, baseUrl: String, token: String?): String {
        val profile = state.profile(id) ?: throw ServerProfileException.NotFound()
        if (token != null) return token.trim()
        if (sameUrl(profile.baseUrl, baseUrl)) return state.tokenFor(id)
        if (state.hasSavedToken(id)) throw ServerProfileException.ReconnectRequired()
        return ""
    }

    fun update(
        state: ServerRegistrySnapshot,
        id: String,
        baseUrl: String,
        token: String?,
        name: String,
        activate: Boolean = false,
        nowMs: Long = System.currentTimeMillis(),
    ): Pair<ServerRegistrySnapshot, ServerProfile> {
        val idx = state.profiles.indexOfFirst { it.id == id }
        if (idx < 0) throw ServerProfileException.NotFound()
        val normalized = normalizeUrl(baseUrl) ?: throw ServerProfileException.InvalidUrl()
        val conflict = state.profiles.firstOrNull { it.id != id && sameUrl(it.baseUrl, normalized) }
        if (conflict != null) throw ServerProfileException.DuplicateUrl(conflict.displayName)

        val profiles = state.profiles.toMutableList()
        val tokens = state.tokens.toMutableMap()
        val old = profiles[idx]
        val cleanToken = editToken(state, id, normalized, token)
        val updated = old.copy(
            name = name.trim(),
            baseUrl = normalized,
            lastConnectedAtMs = when {
                activate -> nowMs
                !sameUrl(old.baseUrl, normalized) || cleanToken != state.tokenFor(id) -> null
                else -> old.lastConnectedAtMs
            },
        )
        profiles[idx] = updated
        if (cleanToken.isEmpty()) tokens.remove(id) else tokens[id] = cleanToken

        val nextActive = if (activate) id else state.activeProfileId
        return ServerRegistrySnapshot(profiles = profiles, activeProfileId = nextActive, tokens = tokens) to updated
    }

    fun rename(state: ServerRegistrySnapshot, id: String, name: String): ServerRegistrySnapshot {
        val idx = state.profiles.indexOfFirst { it.id == id }
        if (idx < 0) return state
        val profiles = state.profiles.toMutableList()
        profiles[idx] = profiles[idx].copy(name = name.trim())
        return state.copy(profiles = profiles)
    }

    fun activate(
        state: ServerRegistrySnapshot,
        id: String,
        fallbackHostName: String? = null,
        nowMs: Long = System.currentTimeMillis(),
    ): Pair<ServerRegistrySnapshot, ServerProfile> {
        val idx = state.profiles.indexOfFirst { it.id == id }
        if (idx < 0) throw ServerProfileException.NotFound()
        val profiles = state.profiles.toMutableList()
        val old = profiles[idx]
        val filledName = old.name.trim().ifEmpty { fallbackHostName?.trim().orEmpty() }
        val updated = old.copy(name = filledName, lastConnectedAtMs = nowMs)
        profiles[idx] = updated
        return state.copy(profiles = profiles, activeProfileId = id) to updated
    }

    fun delete(state: ServerRegistrySnapshot, id: String): ServerRegistrySnapshot {
        val nextProfiles = state.profiles.filterNot { it.id == id }
        val nextTokens = state.tokens - id
        val nextActive = if (state.activeProfileId == id) null else state.activeProfileId
        return ServerRegistrySnapshot(
            profiles = nextProfiles,
            activeProfileId = nextActive,
            tokens = nextTokens,
        )
    }
}

/** 默认首页：「主对话」（V4 四底栏：主对话 / 事项 / 今日 / 更多）；上次停在哪仍按 keyTopLevelRoot 记住 */
internal const val DEFAULT_TOP_LEVEL_ROOT = "assistant"

internal fun normalizeTopLevelRoot(root: String?): String = when (root) {
    "assistant", "work", "today", "more" -> root
    else -> DEFAULT_TOP_LEVEL_ROOT
}

/**
 * token 用 Android Keystore（AES-GCM）加密后再落 DataStore——远程 daemon 的 token 是敏感凭据，
 * 明文存在 /data/data 里，root 设备或未加密备份就能读走（iOS 端存 Keychain，这里对齐其安全性）。
 * 密钥不出 Keystore、绑定本机。旧明文（无 enc: 前缀）读时原样返回，下次 save 自动加密——透明迁移。
 * 加密失败抛给 DataStore 终止事务。解密失败按未配置显示，除非用户显式替换、清除或删除，否则保留密文。
 */
private object TokenCrypto {
    private const val KEY_ALIAS = "ownward-token-key"
    private const val TRANSFORM = "AES/GCM/NoPadding"
    private const val PREFIX = "enc:v1:"
    private const val IV_LEN = 12
    private const val TAG_BITS = 128

    private fun secretKey(): SecretKey {
        val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (ks.getEntry(KEY_ALIAS, null) as? KeyStore.SecretKeyEntry)?.let { return it.secretKey }
        val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        gen.init(
            KeyGenParameterSpec.Builder(
                KEY_ALIAS,
                KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
            )
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .build(),
        )
        return gen.generateKey()
    }

    fun encrypt(plain: String): String {
        if (plain.isEmpty()) return ""
        return try {
            val cipher = Cipher.getInstance(TRANSFORM).apply { init(Cipher.ENCRYPT_MODE, secretKey()) }
            val ct = cipher.doFinal(plain.toByteArray(Charsets.UTF_8))
            PREFIX + Base64.encodeToString(cipher.iv + ct, Base64.NO_WRAP)
        } catch (e: Exception) {
            throw ServerProfileException.SecureStorage()
        }
    }

    fun isEncrypted(stored: String) = stored.startsWith(PREFIX)

    fun decrypt(stored: String): String {
        if (stored.isEmpty()) return ""
        if (!isEncrypted(stored)) return stored  // 旧明文（迁移前）原样读
        return try {
            val raw = Base64.decode(stored.removePrefix(PREFIX), Base64.NO_WRAP)
            val iv = raw.copyOfRange(0, IV_LEN)
            val ct = raw.copyOfRange(IV_LEN, raw.size)
            val cipher = Cipher.getInstance(TRANSFORM).apply {
                init(Cipher.DECRYPT_MODE, secretKey(), GCMParameterSpec(TAG_BITS, iv))
            }
            String(cipher.doFinal(ct), Charsets.UTF_8)
        } catch (e: Exception) {
            ""  // 解密失败（换机/密钥丢失）：当未配置处理
        }
    }
}

data class UpdatePrefs(
    val lastCheckAtMs: Long = 0L,
    val dismissedCode: Int = 0,
    val promptedCode: Int = 0,
    val autoDownloadWifi: Boolean = true,
)

class Settings internal constructor(private val dataStore: DataStore<Preferences>) {
    constructor(context: Context) : this(context.dataStore)

    private val keyBaseUrl = stringPreferencesKey("base_url")
    private val keyToken = stringPreferencesKey("token")
    private val keyProfilesJson = stringPreferencesKey("server_profiles_json")
    private val keyActiveProfileId = stringPreferencesKey("active_server_profile_id")
    private val keyProfilesMigrated = booleanPreferencesKey("server_profiles_migrated")
    private val keyTopLevelRoot = stringPreferencesKey("top_level_root")
    private val keyLastUpdateCheck = longPreferencesKey("last_update_check_at")
    private val keyDismissedUpdateCode = intPreferencesKey("dismissed_update_code")
    private val keyPromptedUpdateCode = intPreferencesKey("prompted_update_code")
    private val keyAutoDownloadWifi = booleanPreferencesKey("auto_download_wifi")
    private val keyUseUnifiedNext = booleanPreferencesKey("use_unified_next_workbench")

    private fun tokenKey(profileId: String) = stringPreferencesKey("profile_token_$profileId")

    private fun extractProfileTokens(p: Preferences): Map<String, String> {
        val out = LinkedHashMap<String, String>()
        for ((k, v) in p.asMap()) {
            val name = k.name
            if (name.startsWith("profile_token_") && v is String && v.isNotEmpty()) {
                val id = name.removePrefix("profile_token_")
                val dec = TokenCrypto.decrypt(v)
                // 密文可能因设备暂时未解锁而不可读，仍要把它视为已保存。
                out[id] = dec
            }
        }
        return out
    }

    private fun resolveFromPrefs(p: Preferences, legacyIdGenerator: () -> String = { ServerProfilesLogic.LEGACY_MIGRATED_ID }): ResolvedRegistryState =
        ServerProfilesLogic.resolveState(
            profilesJson = p[keyProfilesJson],
            activeProfileId = p[keyActiveProfileId],
            profileTokens = extractProfileTokens(p),
            migrated = p[keyProfilesMigrated] ?: false,
            legacyBaseUrl = p[keyBaseUrl],
            legacyToken = TokenCrypto.decrypt(p[keyToken] ?: ""),
            legacyIdGenerator = legacyIdGenerator,
        )

    private fun writeSnapshot(
        p: androidx.datastore.preferences.core.MutablePreferences,
        next: ServerRegistrySnapshot,
        previousIds: Set<String>,
        replaceTokenFor: String? = null,
    ) {
        p[keyProfilesJson] = AppJson.encodeToString(next.profiles)
        if (next.activeProfileId != null) {
            p[keyActiveProfileId] = next.activeProfileId
        } else {
            p.remove(keyActiveProfileId)
        }
        val keepIds = next.profiles.map { it.id }.toSet()
        for (oldId in previousIds - keepIds) {
            p.remove(tokenKey(oldId))
        }
        for (profile in next.profiles) {
            val key = tokenKey(profile.id)
            val legacy = profile.id == ServerProfilesLogic.LEGACY_MIGRATED_ID && p[keyProfilesMigrated] != true
            val previous = if (legacy) p[keyToken] else p[key]
            val tok = next.tokenFor(profile.id)
            when {
                profile.id != replaceTokenFor && previous != null && TokenCrypto.isEncrypted(previous) -> p[key] = previous
                tok.isEmpty() -> p.remove(key)
                else -> p[key] = TokenCrypto.encrypt(tok)
            }
        }
        p[keyProfilesMigrated] = true
        p.remove(keyBaseUrl)
        p.remove(keyToken)
    }

    val registry: Flow<ServerRegistrySnapshot> = dataStore.data
        .map { p -> resolveFromPrefs(p).snapshot }
        .distinctUntilChanged()

    val config: Flow<ServerConfig> = registry
        .map { it.activeConfig }
        .distinctUntilChanged()

    val topLevelRoot: Flow<String> = dataStore.data
        .map { p -> normalizeTopLevelRoot(p[keyTopLevelRoot]) }
        .distinctUntilChanged()

    val useUnifiedNextWorkbench: Flow<Boolean> = dataStore.data
        .map { p -> p[keyUseUnifiedNext] ?: false }
        .distinctUntilChanged()

    val updatePrefs: Flow<UpdatePrefs> = dataStore.data
        .map { p ->
            UpdatePrefs(
                lastCheckAtMs = p[keyLastUpdateCheck] ?: 0L,
                dismissedCode = p[keyDismissedUpdateCode] ?: 0,
                promptedCode = p[keyPromptedUpdateCode] ?: 0,
                autoDownloadWifi = p[keyAutoDownloadWifi] ?: true,
            )
        }
        .distinctUntilChanged()

    /** 幂等落盘旧版单设备配置迁移，清理旧键防止删设备后复活 */
    suspend fun ensureMigrated() {
        dataStore.edit { p ->
            if (p[keyProfilesMigrated] == true) return@edit
            val resolved = resolveFromPrefs(p) { ServerProfilesLogic.LEGACY_MIGRATED_ID }
            if (resolved.migratedFromLegacy) {
                writeSnapshot(p, resolved.snapshot, emptySet())
            } else {
                p[keyProfilesMigrated] = true
            }
        }
    }

    suspend fun save(baseUrl: String, token: String) {
        addOrUpdateDevice(baseUrl = baseUrl, token = token, name = "", activate = true)
    }

    suspend fun addOrUpdateDevice(
        baseUrl: String,
        token: String,
        name: String = "",
        activate: Boolean = true,
    ): ServerProfile {
        var result: ServerProfile? = null
        dataStore.edit { p ->
            val current = resolveFromPrefs(p).snapshot
            val prevIds = current.profiles.map { it.id }.toSet()
            val (next, saved) = ServerProfilesLogic.addOrUpdate(
                state = current,
                baseUrl = baseUrl,
                token = token,
                name = name,
                activate = activate,
            )
            writeSnapshot(p, next, prevIds, replaceTokenFor = saved.id.takeIf { token.isNotBlank() })
            result = saved
        }
        return result!!
    }

    suspend fun updateDevice(
        id: String,
        baseUrl: String,
        token: String?,
        name: String,
        activate: Boolean = false,
    ): ServerProfile {
        var result: ServerProfile? = null
        dataStore.edit { p ->
            val current = resolveFromPrefs(p).snapshot
            val prevIds = current.profiles.map { it.id }.toSet()
            val (next, updated) = ServerProfilesLogic.update(
                state = current,
                id = id,
                baseUrl = baseUrl,
                token = token,
                name = name,
                activate = activate,
            )
            val changedAddress = !ServerProfilesLogic.sameUrl(current.profile(id)!!.baseUrl, updated.baseUrl)
            writeSnapshot(p, next, prevIds, replaceTokenFor = id.takeIf { token != null || changedAddress })
            result = updated
        }
        return result!!
    }

    suspend fun renameDevice(id: String, name: String) {
        dataStore.edit { p ->
            val current = resolveFromPrefs(p).snapshot
            val prevIds = current.profiles.map { it.id }.toSet()
            val next = ServerProfilesLogic.rename(current, id, name)
            writeSnapshot(p, next, prevIds)
        }
    }

    suspend fun activateDevice(id: String, fallbackHostName: String? = null): ServerProfile {
        var result: ServerProfile? = null
        dataStore.edit { p ->
            val current = resolveFromPrefs(p).snapshot
            val prevIds = current.profiles.map { it.id }.toSet()
            val (next, activated) = ServerProfilesLogic.activate(
                state = current,
                id = id,
                fallbackHostName = fallbackHostName,
            )
            writeSnapshot(p, next, prevIds)
            result = activated
        }
        return result!!
    }

    suspend fun deleteDevice(id: String) {
        dataStore.edit { p ->
            val current = resolveFromPrefs(p).snapshot
            val prevIds = current.profiles.map { it.id }.toSet()
            val next = ServerProfilesLogic.delete(current, id)
            writeSnapshot(p, next, prevIds)
        }
    }

    suspend fun saveTopLevelRoot(root: String) {
        val normalized = normalizeTopLevelRoot(root)
        dataStore.edit { p ->
            if (p[keyTopLevelRoot] != normalized) p[keyTopLevelRoot] = normalized
        }
    }

    suspend fun saveLastUpdateCheck(ms: Long) {
        dataStore.edit { p -> p[keyLastUpdateCheck] = ms }
    }

    suspend fun saveDismissedUpdateCode(code: Int) {
        dataStore.edit { p -> p[keyDismissedUpdateCode] = code }
    }

    suspend fun savePromptedUpdateCode(code: Int) {
        dataStore.edit { p -> p[keyPromptedUpdateCode] = code }
    }

    suspend fun saveAutoDownloadWifi(enabled: Boolean) {
        dataStore.edit { p -> p[keyAutoDownloadWifi] = enabled }
    }

    suspend fun setUseUnifiedNextWorkbench(enabled: Boolean) {
        dataStore.edit { p -> p[keyUseUnifiedNext] = enabled }
    }
}
