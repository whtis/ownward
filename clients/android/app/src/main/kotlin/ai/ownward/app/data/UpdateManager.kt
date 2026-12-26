package ai.ownward.app.data

import android.content.Context
import android.content.Intent
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import androidx.core.content.FileProvider
import ai.ownward.app.BuildConfig
import ai.ownward.app.ui.tr
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import java.security.MessageDigest
import java.util.concurrent.atomic.AtomicBoolean

/**
 * 移动端非打扰更新策略纯函数（JVM 单元测试直接覆盖，不依赖 Android 框架）。
 */
object UpdatePolicy {
    const val SILENT_CHECK_INTERVAL_MS: Long = 12L * 60L * 60L * 1000L
    const val MIN_PRELOAD_FREE_BYTES: Long = 200L * 1024L * 1024L

    fun shouldAutoCheck(lastCheckAtMs: Long, nowMs: Long, intervalMs: Long = SILENT_CHECK_INTERVAL_MS): Boolean {
        if (lastCheckAtMs <= 0L) return true
        return (nowMs - lastCheckAtMs) >= intervalMs
    }

    fun isUpdateAvailable(release: AppRelease?, localCode: Int): Boolean =
        release != null && release.versionCode > localCode

    fun shouldShowMoreBadge(release: AppRelease?, localCode: Int, dismissedCode: Int): Boolean {
        if (!isUpdateAvailable(release, localCode)) return false
        val rel = release!!
        if (rel.isMandatory(localCode)) return true
        return dismissedCode != rel.versionCode
    }

    fun shouldShowBottomPill(
        release: AppRelease?,
        localCode: Int,
        dismissedCode: Int,
        promptedCode: Int,
        isTopLevelTab: Boolean,
        hasVisibleApprovals: Boolean,
        hasOpenModal: Boolean,
    ): Boolean {
        if (!isUpdateAvailable(release, localCode)) return false
        val rel = release!!
        if (rel.isMandatory(localCode)) return false // 强更直接弹不可关闭的 Sheet
        if (dismissedCode == rel.versionCode || promptedCode == rel.versionCode) return false
        if (!isTopLevelTab || hasVisibleApprovals || hasOpenModal) return false
        return true
    }

    fun shouldAutoPreloadWifi(
        release: AppRelease,
        localCode: Int,
        autoDownloadWifi: Boolean,
        isUnmeteredWifi: Boolean,
        freeBytes: Long,
    ): Boolean {
        if (!autoDownloadWifi || !isUnmeteredWifi) return false
        if (release.versionCode <= localCode) return false
        if (release.sha256.isBlank()) return false // 静默预下载强制要求非空 SHA-256
        return freeBytes >= MIN_PRELOAD_FREE_BYTES
    }
}

sealed interface UpdatePhase {
    data object Idle : UpdatePhase
    data object Checking : UpdatePhase
    data object UpToDate : UpdatePhase
    data object Available : UpdatePhase
    data class Downloading(val progress: Float?, val downloadedBytes: Long = 0, val totalBytes: Long = 0) : UpdatePhase
    data class Ready(val apkFile: File) : UpdatePhase
    data class Failed(val message: String) : UpdatePhase
}

data class UpdateUiState(
    val phase: UpdatePhase = UpdatePhase.Idle,
    val release: AppRelease? = null,
    val dismissedCode: Int = 0,
    val promptedCode: Int = 0,
    val autoDownloadWifi: Boolean = true,
    val lastCheckedAtMs: Long = 0L,
    val sheetOpen: Boolean = false,
) {
    val localCode: Int get() = BuildConfig.VERSION_CODE
    val hasUpdate: Boolean get() = UpdatePolicy.isUpdateAvailable(release, localCode)
    val mandatory: Boolean get() = release?.isMandatory(localCode) == true
    val showMoreBadge: Boolean get() = UpdatePolicy.shouldShowMoreBadge(release, localCode, dismissedCode)
    val readyFile: File? get() = (phase as? UpdatePhase.Ready)?.apkFile

    internal fun canStartDownload(requested: AppRelease): Boolean =
        sheetOpen && hasUpdate && release == requested && (phase == UpdatePhase.Available || phase is UpdatePhase.Failed)
}

class UpdateManager(
    private val context: Context,
    private val settings: Settings,
) {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val _state = MutableStateFlow(UpdateUiState())
    val state: StateFlow<UpdateUiState> = _state.asStateFlow()

    @Volatile private var prefsLoaded = false
    // 检查会清理旧包，静默预下载和手动重试也共用同一个 .part，必须互斥。
    private val updateInFlight = AtomicBoolean()

    init {
        scope.launch {
            settings.updatePrefs.collect { p ->
                prefsLoaded = true
                _state.update {
                    it.copy(
                        dismissedCode = p.dismissedCode,
                        promptedCode = p.promptedCode,
                        autoDownloadWifi = p.autoDownloadWifi,
                        lastCheckedAtMs = p.lastCheckAtMs,
                    )
                }
            }
        }
    }

    private fun updatesDir(): File = File(context.cacheDir, "updates").apply { mkdirs() }
    private fun apkFileFor(versionCode: Int): File = File(updatesDir(), "ownward-$versionCode.apk")

    private fun cleanupOldApks(keepVersionCode: Int?) {
        val dir = updatesDir()
        dir.listFiles()?.forEach { f ->
            val expected = keepVersionCode?.let { "ownward-$it.apk" }
            if (expected == null || f.name != expected) {
                runCatching { f.delete() }
            }
        }
    }

    private fun verifyFileSha256(file: File, expectedSha256: String): Boolean {
        if (!file.isFile || file.length() <= 0L) return false
        val expected = expectedSha256.trim()
        if (expected.isEmpty()) return false
        return runCatching {
            val digest = MessageDigest.getInstance("SHA-256")
            file.inputStream().use { input ->
                val buf = ByteArray(DEFAULT_BUFFER_SIZE)
                while (true) {
                    val n = input.read(buf)
                    if (n <= 0) break
                    digest.update(buf, 0, n)
                }
            }
            val actual = digest.digest().joinToString("") { "%02x".format(it) }
            actual.equals(expected, ignoreCase = true)
        }.getOrDefault(false)
    }

    private fun isOnUnmeteredWifi(): Boolean = runCatching {
        val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return false
        val network = cm.activeNetwork ?: return false
        val caps = cm.getNetworkCapabilities(network) ?: return false
        caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) &&
            caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED)
    }.getOrDefault(false)

    private suspend fun ensurePrefs(): UpdatePrefs {
        if (!prefsLoaded) {
            val p = settings.updatePrefs.first()
            prefsLoaded = true
            _state.update {
                it.copy(
                    dismissedCode = p.dismissedCode,
                    promptedCode = p.promptedCode,
                    autoDownloadWifi = p.autoDownloadWifi,
                    lastCheckedAtMs = p.lastCheckAtMs,
                )
            }
            return p
        }
        val cur = _state.value
        return UpdatePrefs(cur.lastCheckedAtMs, cur.dismissedCode, cur.promptedCode, cur.autoDownloadWifi)
    }

    /** 后台静默检查：受 12h 节流保护，失败完全静默不打扰用户。 */
    fun checkSilentlyIfDue(client: OwnwardClient) {
        if (updateInFlight.get()) return
        scope.launch {
            val prefs = ensurePrefs()
            val now = System.currentTimeMillis()
            if (!UpdatePolicy.shouldAutoCheck(prefs.lastCheckAtMs, now)) return@launch
            runCheck(client, userInitiated = false)
        }
    }

    /** 手动检查更新：绕过节流，向设置页反馈真实结果。 */
    suspend fun checkManually(client: OwnwardClient): UpdateUiState = withContext(Dispatchers.IO) {
        ensurePrefs()
        runCheck(client, userInitiated = true)
        _state.value
    }

    private suspend fun runCheck(client: OwnwardClient, userInitiated: Boolean) {
        if (!updateInFlight.compareAndSet(false, true)) return
        val prevPhase = _state.value.phase
        if (userInitiated) {
            _state.update { it.copy(phase = UpdatePhase.Checking) }
        }
        try {
            val release = client.appRelease()
            val now = System.currentTimeMillis()
            settings.saveLastUpdateCheck(now)
            val localCode = BuildConfig.VERSION_CODE

            if (release.versionCode > localCode) {
                cleanupOldApks(release.versionCode)
                val cached = apkFileFor(release.versionCode)
                if (release.sha256.isNotBlank() && verifyFileSha256(cached, release.sha256)) {
                    _state.update {
                        it.copy(
                            release = release,
                            phase = UpdatePhase.Ready(cached),
                            lastCheckedAtMs = now,
                            sheetOpen = it.sheetOpen || userInitiated || release.isMandatory(localCode),
                        )
                    }
                    return
                }

                _state.update {
                    it.copy(
                        release = release,
                        phase = UpdatePhase.Available,
                        lastCheckedAtMs = now,
                        sheetOpen = it.sheetOpen || userInitiated || release.isMandatory(localCode),
                    )
                }

                if (!userInitiated) {
                    val freeBytes = runCatching { updatesDir().usableSpace }.getOrDefault(0L)
                    if (UpdatePolicy.shouldAutoPreloadWifi(
                            release = release,
                            localCode = localCode,
                            autoDownloadWifi = _state.value.autoDownloadWifi,
                            isUnmeteredWifi = isOnUnmeteredWifi(),
                            freeBytes = freeBytes,
                        )
                    ) {
                        downloadInternal(client, release, silent = true)
                    }
                }
            } else {
                cleanupOldApks(null)
                settings.saveDismissedUpdateCode(0)
                settings.savePromptedUpdateCode(0)
                _state.update {
                    it.copy(
                        release = null,
                        phase = if (userInitiated) UpdatePhase.UpToDate else UpdatePhase.Idle,
                        lastCheckedAtMs = now,
                        sheetOpen = false,
                    )
                }
            }
        } catch (e: Exception) {
            if (userInitiated) {
                _state.update { it.copy(phase = UpdatePhase.Failed(e.message ?: tr("检查更新失败", "Update check failed"))) }
            } else {
                _state.update { it.copy(phase = prevPhase) }
            }
        } finally {
            updateInFlight.set(false)
        }
    }

    fun startDownload(client: OwnwardClient, release: AppRelease): Boolean {
        if (!updateInFlight.compareAndSet(false, true)) return false
        if (!_state.value.canStartDownload(release)) {
            updateInFlight.set(false)
            return false
        }
        scope.launch {
            try {
                downloadInternal(client, release, silent = false)
            } finally {
                updateInFlight.set(false)
            }
        }
        return true
    }

    private suspend fun downloadInternal(client: OwnwardClient, release: AppRelease, silent: Boolean) {
        val dest = apkFileFor(release.versionCode)
        _state.update { it.copy(phase = UpdatePhase.Downloading(progress = null, downloadedBytes = 0, totalBytes = release.sizeBytes)) }
        try {
            client.downloadApk(
                dest = dest,
                downloadUrl = release.downloadUrl.takeIf { it.isNotBlank() },
                fallbackToDaemon = release.daemonFallbackAvailable,
                expectedSha256 = release.sha256,
                onProgress = { downloaded, total ->
                    val effTotal = if (total > 0L) total else release.sizeBytes
                    val pct = if (effTotal > 0L) (downloaded.toFloat() / effTotal.toFloat()).coerceIn(0f, 1f) else null
                    _state.update { cur ->
                        if (cur.phase is UpdatePhase.Downloading) {
                            cur.copy(phase = UpdatePhase.Downloading(pct, downloaded, effTotal))
                        } else cur
                    }
                },
            )
            _state.update { it.copy(phase = UpdatePhase.Ready(dest)) }
        } catch (e: Exception) {
            runCatching { dest.delete() }
            if (silent) {
                _state.update { it.copy(phase = UpdatePhase.Available) }
            } else {
                _state.update { it.copy(phase = UpdatePhase.Failed(tr("下载失败：${e.message}", "Download failed: ${e.message}"))) }
            }
        }
    }

    fun openSheet() {
        if (_state.value.hasUpdate) _state.update { it.copy(sheetOpen = true) }
    }

    fun closeSheet() {
        _state.update { if (it.mandatory) it else it.copy(sheetOpen = false) }
    }

    fun markPrompted(versionCode: Int) {
        if (versionCode <= 0 || _state.value.promptedCode == versionCode) return
        _state.update { it.copy(promptedCode = versionCode) }
        scope.launch { settings.savePromptedUpdateCode(versionCode) }
    }

    fun dismissCurrent() {
        val rel = _state.value.release ?: return
        if (rel.isMandatory(BuildConfig.VERSION_CODE)) return
        _state.update { it.copy(dismissedCode = rel.versionCode, promptedCode = rel.versionCode, sheetOpen = false) }
        scope.launch {
            settings.saveDismissedUpdateCode(rel.versionCode)
            settings.savePromptedUpdateCode(rel.versionCode)
        }
    }

    fun setAutoDownloadWifi(enabled: Boolean) {
        _state.update { it.copy(autoDownloadWifi = enabled) }
        scope.launch { settings.saveAutoDownloadWifi(enabled) }
    }

    fun installReadyApk(hostContext: Context = context) {
        val file = _state.value.readyFile ?: return
        if (!file.isFile) {
            _state.update { it.copy(phase = UpdatePhase.Available) }
            return
        }
        installApk(hostContext, file)
    }

    companion object {
        fun installApk(context: Context, apk: File) {
            val uri = FileProvider.getUriForFile(context, BuildConfig.APPLICATION_ID + ".fileprovider", apk)
            context.startActivity(
                Intent(Intent.ACTION_VIEW).apply {
                    setDataAndType(uri, "application/vnd.android.package-archive")
                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
                },
            )
        }
    }
}
