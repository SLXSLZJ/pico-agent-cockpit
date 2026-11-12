package com.pico.spacedemo

import androidx.compose.ui.unit.dp
import com.pico.spacedemo.content.AgentBoardPage
import com.pico.spacedemo.content.AgentDetailPage
import com.pico.spacedemo.content.NotificationHost
import com.pico.spacedemo.content.SettingsPage
import com.pico.spacedemo.content.WalletPage
import com.pico.spatial.ui.design.PicoTheme
import com.pico.spatial.ui.design.windows.SnackbarHost
import com.pico.spatial.ui.foundation.dsl.DefaultWindowContainer
import com.pico.spatial.ui.foundation.dsl.Form
import com.pico.spatial.ui.foundation.dsl.Placement
import com.pico.spatial.ui.foundation.dsl.SpatialAppScope
import com.pico.spatial.ui.foundation.dsl.WindowContainer
import com.pico.spatial.ui.foundation.dsl.WindowContainerSize

/**
 * 主窗为默认容器（Manifest: YourPlanarWindowContainer）。
 * 副窗固定以主窗为锚点：看板在主窗右侧、钱包在主窗下方，避免新窗抢占主视野。
 */
private const val MAIN_WINDOW_ID = "YourPlanarWindowContainer"

fun mainApp(scope: SpatialAppScope) =
    with(scope) {
        DefaultWindowContainer {
            PicoTheme {
                // SnackbarHost 负责展示 action.result / 设置保存等 toast；
                // PicoTheme 自身不包含 host，需要显式包裹。
                SnackbarHost {
                    AgentDetailPage()
                    // 空间通知浮层：完成/待处理时从主窗下沿弹出，不打断当前操作。
                    NotificationHost()
                }
            }
        }
        WindowContainer(
            id = "AgentBoard",
            form = Form.Planar,
            defaultSize = WindowContainerSize(width = 900.dp, height = 640.dp),
            placement = {
                containers.firstOrNull { it.id == MAIN_WINDOW_ID }
                    ?.let { Placement.right(it) }
                    ?: Placement.none()
            },
        ) {
            PicoTheme {
                AgentBoardPage()
            }
        }
        WindowContainer(
            id = "Wallet",
            form = Form.Planar,
            defaultSize = WindowContainerSize(width = 520.dp, height = 420.dp),
            placement = {
                containers.firstOrNull { it.id == MAIN_WINDOW_ID }
                    ?.let { Placement.bottom(it) }
                    ?: Placement.none()
            },
        ) {
            PicoTheme {
                WalletPage()
            }
        }
        // 连接电脑：作为主窗页面显示（AgentDetailPage 根据 AppStore.showConnect 渲染），
        // 不再单独开 WindowContainer，避免新窗口被摆到视野外。
        // 设置窗口不自动打开；主窗动作栏「设置」按钮通过 navigator 打开。
        WindowContainer(
            id = "Settings",
            form = Form.Planar,
            defaultSize = WindowContainerSize(width = 720.dp, height = 560.dp),
            placement = {
                containers.firstOrNull { it.id == MAIN_WINDOW_ID }
                    ?.let { Placement.top(it) }
                    ?: Placement.none()
            },
        ) {
            PicoTheme {
                SettingsPage()
            }
        }
    }
