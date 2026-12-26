package ai.ownward.app.data

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 移动端非打扰自动更新策略单元测试：节流、单次轻胶囊护栏、版本级静音、Wi-Fi 预下载门禁。
 */
class UpdatePolicyTest {
    private val sample = AppRelease(
        ok = true,
        versionName = "4.8.0",
        versionCode = 202612081,
        notes = "自动更新",
        downloadUrl = "https://github.com/whtis/ownward/releases/download/android-v4.8.0%2B202612081/ownward.apk",
        sha256 = "a".repeat(64),
        sizeBytes = 18_000_000,
    )

    @Test
    fun `只有当前面板上的可下载版本能发起下载或重试`() {
        val release = sample.copy(versionCode = Int.MAX_VALUE)
        val state = UpdateUiState(phase = UpdatePhase.Available, release = release, sheetOpen = true)
        assertTrue(state.canStartDownload(release))
        assertTrue(state.copy(phase = UpdatePhase.Failed("timeout")).canStartDownload(release))
        assertFalse(state.copy(sheetOpen = false).canStartDownload(release))
        assertFalse(state.canStartDownload(sample))
        assertFalse(state.copy(phase = UpdatePhase.Downloading(.1f)).canStartDownload(release))
        assertFalse(state.copy(phase = UpdatePhase.Ready(java.io.File("test.apk"))).canStartDownload(release))
    }

    @Test
    fun `12 小时静默检查节流`() {
        val t0 = 1_700_000_000_000L
        assertTrue(UpdatePolicy.shouldAutoCheck(0L, t0))
        assertFalse(UpdatePolicy.shouldAutoCheck(t0, t0 + 11L * 3600_000L))
        assertTrue(UpdatePolicy.shouldAutoCheck(t0, t0 + 12L * 3600_000L))
    }

    @Test
    fun `底部轻胶囊仅在顶层空闲且无审批条时每构建号最多展示一次`() {
        val local = 202612061
        assertTrue(
            UpdatePolicy.shouldShowBottomPill(
                release = sample,
                localCode = local,
                dismissedCode = 0,
                promptedCode = 0,
                isTopLevelTab = true,
                hasVisibleApprovals = false,
                hasOpenModal = false,
            ),
        )
        // 有待审批条时不抢位置
        assertFalse(
            UpdatePolicy.shouldShowBottomPill(
                release = sample,
                localCode = local,
                dismissedCode = 0,
                promptedCode = 0,
                isTopLevelTab = true,
                hasVisibleApprovals = true,
                hasOpenModal = false,
            ),
        )
        // 已经提示过同一构建号后不再重复弹出
        assertFalse(
            UpdatePolicy.shouldShowBottomPill(
                release = sample,
                localCode = local,
                dismissedCode = 0,
                promptedCode = sample.versionCode,
                isTopLevelTab = true,
                hasVisibleApprovals = false,
                hasOpenModal = false,
            ),
        )
        // 跳过当前构建号后角标与轻胶囊都隐藏
        assertFalse(UpdatePolicy.shouldShowMoreBadge(sample, local, dismissedCode = sample.versionCode))
        // 新构建号发布后自动恢复展示
        val newer = sample.copy(versionCode = 202612091)
        assertTrue(UpdatePolicy.shouldShowMoreBadge(newer, local, dismissedCode = sample.versionCode))
    }

    @Test
    fun `Wi-Fi 静默预下载强制要求非计费 Wi-Fi、空间充足与非空 SHA-256`() {
        val local = 202612061
        assertTrue(UpdatePolicy.shouldAutoPreloadWifi(sample, local, true, true, 500L * 1024 * 1024))
        assertFalse(UpdatePolicy.shouldAutoPreloadWifi(sample, local, false, true, 500L * 1024 * 1024))
        assertFalse(UpdatePolicy.shouldAutoPreloadWifi(sample, local, true, false, 500L * 1024 * 1024))
        assertFalse(UpdatePolicy.shouldAutoPreloadWifi(sample, local, true, true, 50L * 1024 * 1024))
        assertFalse(UpdatePolicy.shouldAutoPreloadWifi(sample.copy(sha256 = ""), local, true, true, 500L * 1024 * 1024))
    }

    @Test
    fun `低于 minRequiredBuild 判定为强制更新且不隐藏角标`() {
        val mandatory = sample.copy(minRequiredBuild = 202612070)
        assertTrue(mandatory.isMandatory(202612061))
        assertFalse(mandatory.isMandatory(202612070))
        assertTrue(UpdatePolicy.shouldShowMoreBadge(mandatory, 202612061, dismissedCode = mandatory.versionCode))
    }
}
