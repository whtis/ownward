package ai.ownward.app.data

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.assertThrows
import org.junit.Test

class ServerProfilesTest {
    @Test
    fun urlNormalizationAndHostDisplay() {
        assertEquals("https://mac-studio.ts.net", ServerProfilesLogic.normalizeUrl("  HTTPS://Mac-Studio.ts.net/// "))
        assertEquals("http://192.168.1.20:4517", ServerProfilesLogic.normalizeUrl("http://192.168.1.20:4517/"))
        assertNull(ServerProfilesLogic.normalizeUrl("ftp://example.com"))
        assertNull(ServerProfilesLogic.normalizeUrl("not-a-url"))
        assertTrue(ServerProfilesLogic.sameUrl("https://Host.Example.com/", "https://host.example.com"))
        assertEquals("mac-studio.ts.net", ServerProfilesLogic.hostDisplay("https://mac-studio.ts.net"))
        assertEquals("192.168.1.20:4517", ServerProfilesLogic.hostDisplay("http://192.168.1.20:4517"))
    }

    @Test
    fun editingRequiresExplicitCredentialsBeforeProbeAndBeforeSave() {
        val (state, device) = ServerProfilesLogic.addOrUpdate(
            ServerRegistrySnapshot(), "https://host.example/Team", "old",
        )
        val id = device.id
        val same = "HTTPS://HOST.EXAMPLE/Team/"
        assertEquals("old", ServerProfilesLogic.editToken(state, id, same, null))
        assertEquals("old", ServerProfilesLogic.update(state, id, same, null, "renamed").first.tokenFor(id))
        assertTrue(state.activeConfig.paired)
        for (url in listOf("https://other.example", "http://host.example/Team", "https://host.example:8443/Team",
            "https://host.example/team", "https://host.example")) {
            assertThrows(ServerProfileException.ReconnectRequired::class.java) {
                ServerProfilesLogic.editToken(state, id, url, null)
            }
            assertThrows(ServerProfileException.ReconnectRequired::class.java) {
                ServerProfilesLogic.update(state, id, url, null, "")
            }
            assertEquals("new", ServerProfilesLogic.editToken(state, id, url, " new "))
            val changed = ServerProfilesLogic.update(state, id, url, "new", "").first
            assertEquals("new", changed.tokenFor(id))
            assertFalse(changed.activeConfig.paired)
            assertTrue(ServerProfilesLogic.activate(changed, id).first.activeConfig.paired)
            val cleared = ServerProfilesLogic.update(state, id, url, "", "").first
            assertFalse(cleared.hasSavedToken(id))
            assertEquals("", ServerProfilesLogic.editToken(cleared, id, same, null))
        }
        for (url in listOf("https://user@host", "https://host:0", "https://host:65536", "https://host#x", "https://host?x")) {
            assertNull(ServerProfilesLogic.normalizeUrl(url))
        }
    }

    @Test
    fun legacySingleDeviceMigratesAndDoesNotResurrectAfterDelete() {
        val resolved = ServerProfilesLogic.resolveState(
            profilesJson = null,
            activeProfileId = null,
            profileTokens = emptyMap(),
            migrated = false,
            legacyBaseUrl = "https://Mac-Studio.ts.net/",
            legacyToken = "legacy-tok-abc",
            legacyIdGenerator = { "migrated-1" },
            nowMs = 10_000L,
        )
        assertTrue(resolved.migratedFromLegacy)
        val snap = resolved.snapshot
        assertEquals(1, snap.profiles.size)
        assertEquals("migrated-1", snap.activeProfileId)
        assertTrue(snap.activeConfig.configured)
        assertEquals("https://mac-studio.ts.net", snap.activeConfig.baseUrl)
        assertEquals("legacy-tok-abc", snap.activeConfig.token)

        // 删除迁移出来的设备后（已标记 migrated = true），不会再次复活旧配置
        val afterDelete = ServerProfilesLogic.delete(snap, "migrated-1")
        assertTrue(afterDelete.profiles.isEmpty())
        assertNull(afterDelete.activeProfileId)
        assertFalse(afterDelete.activeConfig.configured)

        val reloaded = ServerProfilesLogic.resolveState(
            profilesJson = "[]",
            activeProfileId = null,
            profileTokens = emptyMap(),
            migrated = true,
            legacyBaseUrl = "https://Mac-Studio.ts.net/",
            legacyToken = "legacy-tok-abc",
        )
        assertFalse(reloaded.migratedFromLegacy)
        assertTrue(reloaded.snapshot.profiles.isEmpty())
        assertFalse(reloaded.snapshot.activeConfig.configured)
    }

    @Test
    fun multiDeviceCrudDedupSwitchAndDeleteFallback() {
        var nextId = 1
        val gen = { "dev-${nextId++}" }
        var state = ServerRegistrySnapshot()

        // 新增设备 A
        val (s1, devA) = ServerProfilesLogic.addOrUpdate(
            state = state,
            baseUrl = "https://studio-a.ts.net/",
            token = "tok-a",
            name = "Mac Studio",
            activate = true,
            nowMs = 1_000L,
            idGenerator = gen,
        )
        state = s1
        assertEquals(1, state.profiles.size)
        assertEquals(devA.id, state.activeProfileId)
        assertEquals("https://studio-a.ts.net", state.activeConfig.baseUrl)
        assertEquals("tok-a", state.activeConfig.token)

        // 新增设备 B：追加进列表不覆盖 A，单选互斥切换至 B
        val (s2, devB) = ServerProfilesLogic.addOrUpdate(
            state = state,
            baseUrl = "http://192.168.1.30:4517",
            token = "tok-b",
            name = "Mac Mini",
            activate = true,
            nowMs = 2_000L,
            idGenerator = gen,
        )
        state = s2
        assertEquals(2, state.profiles.size)
        assertEquals(devB.id, state.activeProfileId)
        assertEquals("tok-b", state.activeConfig.token)
        assertEquals("tok-a", state.tokenFor(devA.id))

        // 同地址重复添加 A（不同大小写/尾斜杠、留空令牌）：原地更新不重复，沿用原令牌
        val (s3, devADup) = ServerProfilesLogic.addOrUpdate(
            state = state,
            baseUrl = "HTTPS://STUDIO-A.TS.NET///",
            token = "",
            name = "Studio A+",
            activate = true,
            nowMs = 3_000L,
            idGenerator = gen,
        )
        state = s3
        assertEquals(devA.id, devADup.id)
        assertEquals(2, state.profiles.size)
        assertEquals("Studio A+", state.profile(devA.id)?.name)
        assertEquals("tok-a", state.tokenFor(devA.id))
        assertEquals(devA.id, state.activeProfileId)

        // 仅重命名活跃设备：activeConfig 不变（不会触发 MainShell 重建）
        val configBeforeRename = state.activeConfig
        state = ServerProfilesLogic.rename(state, devA.id, "Home Studio")
        assertEquals("Home Studio", state.profile(devA.id)?.name)
        assertEquals(configBeforeRename, state.activeConfig)

        // 编辑 A 的 URL 与 B 冲突：拒绝并抛 DuplicateUrl
        var caughtDup = false
        try {
            ServerProfilesLogic.update(
                state = state,
                id = devA.id,
                baseUrl = "http://192.168.1.30:4517/",
                token = null,
                name = "Dup",
            )
        } catch (e: ServerProfileException.DuplicateUrl) {
            caughtDup = true
            assertEquals("Mac Mini", e.existingName)
        }
        assertTrue(caughtDup)

        // 切回 B：单选互斥切换且已有名称不被 fallbackHostName 覆盖
        val (s4, _) = ServerProfilesLogic.activate(state, devB.id, fallbackHostName = "Ignored", nowMs = 4_000L)
        state = s4
        assertEquals(devB.id, state.activeProfileId)
        assertEquals("Mac Mini", state.profile(devB.id)?.name)
        assertEquals("tok-b", state.activeConfig.token)

        // 删除非活跃设备 A：移除 A 与其令牌，当前 B 保持连接
        state = ServerProfilesLogic.delete(state, devA.id)
        assertEquals(1, state.profiles.size)
        assertEquals("", state.tokenFor(devA.id))
        assertEquals(devB.id, state.activeProfileId)
        assertTrue(state.activeConfig.configured)

        // 再添加 C 并删除当前活跃设备 C：安全断开并回落未连接引导态，不自动跳连 B
        val (s5, devC) = ServerProfilesLogic.addOrUpdate(
            state = state,
            baseUrl = "https://host-c.ts.net",
            token = "tok-c",
            name = "Host C",
            activate = true,
            idGenerator = gen,
        )
        state = s5
        assertEquals(devC.id, state.activeProfileId)
        state = ServerProfilesLogic.delete(state, devC.id)
        assertNull(state.activeProfileId)
        assertFalse(state.activeConfig.configured)
        assertEquals(1, state.profiles.size)
        assertEquals("tok-b", state.tokenFor(devB.id))
        assertEquals("", state.tokenFor(devC.id))
    }

    @Test
    fun danglingActiveIdFallsBackSafelyToDisconnected() {
        val resolved = ServerProfilesLogic.resolveState(
            profilesJson = """[{"id":"dev-1","name":"One","baseUrl":"https://one.ts.net"}]""",
            activeProfileId = "deleted-id",
            profileTokens = mapOf("dev-1" to "t1"),
            migrated = true,
            legacyBaseUrl = null,
            legacyToken = null,
        )
        assertNull(resolved.snapshot.activeProfileId)
        assertFalse(resolved.snapshot.activeConfig.configured)
        assertEquals(1, resolved.snapshot.profiles.size)
    }
}
