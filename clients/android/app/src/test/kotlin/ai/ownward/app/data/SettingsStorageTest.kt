package ai.ownward.app.data

import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.booleanPreferencesKey
import androidx.datastore.preferences.core.preferencesOf
import androidx.datastore.preferences.core.stringPreferencesKey
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SettingsStorageTest {
    // 和 DataStore 一样，仅在整个 edit 成功后提交。JVM 没有 AndroidKeyStore，用来验证失败路径。
    private class Store(initial: Preferences) : DataStore<Preferences> {
        override val data = MutableStateFlow(initial)
        override suspend fun updateData(transform: suspend (Preferences) -> Preferences): Preferences =
            transform(data.value).also { data.value = it }
    }

    @Test fun failedEncryptionPreservesExistingEncryptedProfileUntilExplicitClear() = runBlocking {
        val key = stringPreferencesKey("profile_token_a")
        val store = Store(preferencesOf(
            stringPreferencesKey("server_profiles_json") to """[{"id":"a","baseUrl":"https://one","lastConnectedAtMs":1}]""",
            stringPreferencesKey("active_server_profile_id") to "a",
            booleanPreferencesKey("server_profiles_migrated") to true,
            key to "enc:v1:unavailable",
        ))
        val settings = Settings(store)
        assertTrue(settings.registry.first().hasSavedToken("a"))
        assertEquals("", settings.config.first().token)
        settings.renameDevice("a", "saved")
        val saved = store.data.value
        assertEquals("enc:v1:unavailable", saved[key])
        assertTrue(runCatching { settings.updateDevice("a", "https://two", null, "") }.exceptionOrNull()
            is ServerProfileException.ReconnectRequired)
        assertTrue(runCatching { settings.updateDevice("a", "https://two", "replacement", "") }.exceptionOrNull()
            is ServerProfileException.SecureStorage)
        assertEquals(saved, store.data.value)
        settings.updateDevice("a", "https://two", "", "")
        assertNull(store.data.value[key])
    }

    @Test fun failedLegacyMigrationKeepsOldDataAndRejectsNewPlaintext() = runBlocking {
        val legacy = preferencesOf(
            stringPreferencesKey("base_url") to "https://one",
            stringPreferencesKey("token") to "legacy",
        )
        val store = Store(legacy)
        val settings = Settings(store)
        assertTrue(runCatching { settings.ensureMigrated() }.exceptionOrNull() is ServerProfileException.SecureStorage)
        assertTrue(runCatching { settings.save("https://two", "new") }.exceptionOrNull() is ServerProfileException.SecureStorage)
        assertEquals(legacy, store.data.value)
        assertEquals("legacy", settings.config.first().token)
    }
}
