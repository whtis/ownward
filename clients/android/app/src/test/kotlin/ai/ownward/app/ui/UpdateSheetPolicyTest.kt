package ai.ownward.app.ui

import ai.ownward.app.data.AppRelease
import ai.ownward.app.data.UpdatePhase
import ai.ownward.app.data.UpdateUiState
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.SheetValue
import org.junit.Assert.assertFalse
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

@OptIn(ExperimentalMaterial3Api::class)
class UpdateSheetPolicyTest {
    private val release = AppRelease(versionCode = Int.MAX_VALUE, versionName = "next", ok = true)
    private val open = UpdateUiState(phase = UpdatePhase.Available, release = release, sheetOpen = true)

    @Test
    fun `下载进度、重试和就绪沿用同一个面板回调且允许收起`() {
        val original = open.sheetPolicy
        val phases = listOf(
            UpdatePhase.Downloading(null),
            UpdatePhase.Downloading(.34f, 340, 1000),
            UpdatePhase.Downloading(.98f, 980, 1000),
            UpdatePhase.Failed("timeout"),
            UpdatePhase.Downloading(.01f, 10, 1000),
            UpdatePhase.Ready(File("test.apk")),
        )
        for (phase in phases) {
            val policy = open.copy(phase = phase, promptedCode = release.versionCode).sheetPolicy
            assertSame(original, policy)
            assertTrue(policy(SheetValue.Expanded))
            assertTrue(policy(SheetValue.Hidden))
        }
    }

    @Test
    fun `强更始终能展开但不能隐藏`() {
        for (required in listOf(release.copy(forceUpdate = true), release.copy(minRequiredBuild = Int.MAX_VALUE))) {
            val state = open.copy(release = required)
            val downloading = state.copy(phase = UpdatePhase.Downloading(.4f))
            assertSame(state.sheetPolicy, downloading.sheetPolicy)
            assertTrue(state.sheetPolicy(SheetValue.Expanded))
            assertFalse(downloading.sheetPolicy(SheetValue.Hidden))
        }
    }
}
