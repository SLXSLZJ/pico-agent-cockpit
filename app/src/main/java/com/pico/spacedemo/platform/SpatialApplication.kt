package com.pico.spacedemo.platform

import android.app.Application
import com.pico.spatial.ui.foundation.dsl.launch
import com.pico.spacedemo.mainApp
import com.pico.spacedemo.net.BridgeClient
import com.pico.spacedemo.net.BridgeConfig

class SpatialApplication : Application() {
    override fun onCreate() {
        super.onCreate()
        // 先恢复持久化的连接设置，再启动连接。
        BridgeConfig.init(this)
        launch(::mainApp)
        // 整个进程只启动一次；BridgeClient.connect() 内部做了幂等保护。
        BridgeClient.connect()
    }
}
