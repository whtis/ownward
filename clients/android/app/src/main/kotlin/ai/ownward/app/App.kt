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

    // 配置变了就重建，client 本身无状态
    @Volatile private var cached: Pair<ServerConfig, OwnwardClient>? = null

    fun client(config: ServerConfig): OwnwardClient {
        cached?.let { (c, client) -> if (c == config) return client }
        val client = OwnwardClient(config.baseUrl, config.token)
        cached = config to client
        return client
    }
}
