package com.pico.spacedemo.platform

import android.app.Application
import com.pico.spatial.ui.foundation.dsl.launch
import com.pico.spacedemo.mainApp
import com.pico.spacedemo.net.BridgeClient

class SpatialApplication : Application() {
    override fun onCreate() {
        super.onCreate()
        launch(::mainApp)
        // 整个进程只启动一次；BridgeClient.connect() 内部做了幂等保护。
        BridgeClient.connect()
    }
}
