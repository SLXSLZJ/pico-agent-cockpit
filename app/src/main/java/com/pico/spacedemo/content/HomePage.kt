package com.pico.spacedemo.content

import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import com.pico.spacedemo.data.AppStore
import com.pico.spacedemo.data.ConnectionStatus
import com.pico.spacedemo.net.BridgeConfig
import com.pico.spatial.ui.platform.containers.LocalSpatialNavigator
import kotlinx.coroutines.delay

/**
 * 主窗首页：
 * - 首次启动显示引导页；连接页作为主窗页面；
 * - 正常状态直接显示 Agent 看板（根目录）；
 * - 详情页是独立副窗，只有点击看板卡片 / 通知「查看」才打开。
 */
@Composable
fun HomePage() {
    val state = AppStore.state
    if (state.showOnboarding) {
        OnboardingPage()
        return
    }
    if (state.showConnect) {
        ConnectPage(onClose = { AppStore.setConnectVisible(false) })
        return
    }

    val navigator = LocalSpatialNavigator.current
    LaunchedEffect(Unit) {
        if (BridgeConfig.consumeDebugOpenConnect()) {
            AppStore.setConnectVisible(true)
        }
        // 开发/验收辅助：无手势环境下打开选中 Agent 的详情窗。
        if (BridgeConfig.consumeDebugOpenDetail()) {
            // 等桥的 hello/snapshot 到达（serverName 非空），避免选中内置 demo 快照后又被真实快照清空。
            var waits = 0
            while (waits < 100 && AppStore.state.serverName.isBlank()) {
                delay(300)
                waits += 1
            }
            val preferredSource = BridgeConfig.consumeDebugOpenDetailSource()
            val agent = AppStore.state.agents.firstOrNull {
                preferredSource == null || it.source == preferredSource
            } ?: AppStore.state.agents.firstOrNull()
            if (agent != null) {
                AppStore.selectAgent(agent.id)
                navigator.openWindowContainer("AgentDetail", tag = "detail")
            }
        }
    }

    SnackToastEffect()
    AgentBoardPage()
}
