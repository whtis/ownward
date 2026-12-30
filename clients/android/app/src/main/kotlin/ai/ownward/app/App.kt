package ai.ownward.app

import android.app.Application
import ai.ownward.app.data.OwnwardClient
import ai.ownward.app.data.ServerConfig
import ai.ownward.app.data.Settings
import ai.ownward.app.data.UpdateManager

class App : Application() {
    override fun onCreate() {
        super.onCreate()
        // 界面语言最先定：后面任何地方的 tr() 都按它取
        ai.ownward.app.ui.UiLang.init(this)
    }

    val settings by lazy { Settings(this) }
    val updater by lazy { UpdateManager(this, settings) }

    // 配置变了就关闭旧连接池并重建，严格单连接互斥
    @Volatile private var cached: Pair<ServerConfig, OwnwardClient>? = null

    fun client(config: ServerConfig): OwnwardClient {
        cached?.let { (c, client) -> if (c == config) return client }
        synchronized(this) {
            cached?.let { (c, client) -> if (c == config) return client }
            cached?.second?.close()
            val client = OwnwardClient(config.baseUrl, config.token, pairedProfile = config.paired)
            cached = config to client
            return client
        }
    }

    fun clearCachedClient() {
        synchronized(this) {
            cached?.second?.close()
            cached = null
        }
    }
}
