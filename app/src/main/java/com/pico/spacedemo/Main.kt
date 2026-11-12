package com.pico.spacedemo

import androidx.compose.ui.unit.dp
import com.pico.spacedemo.content.AgentDetailPage
import com.pico.spacedemo.content.HomePage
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
 * 主窗 = Agent 看板（根目录/首页）。
 * 详情、钱包、设置都是次级窗口：
 * - 会话详情：点击看板卡片 / 通知「查看」时打开，位于主窗右侧；
 * - 钱包：主窗下方，从看板按钮打开；
 * - 设置：主窗上方，从看板按钮打开。
 */
private const val MAIN_WINDOW_ID = "YourPlanarWindowContainer"

fun mainApp(scope: SpatialAppScope) =
    with(scope) {
        DefaultWindowContainer {
            PicoTheme {
                // SnackbarHost 负责展示首页 action.result / 设置保存等 toast。
                SnackbarHost {
                    HomePage()
                    // 空间通知浮层：完成/待处理时从主窗下沿弹出，不打断当前操作。
                    NotificationHost()
                }
            }
        }
        WindowContainer(
            id = "AgentDetail",
            form = Form.Planar,
            defaultSize = WindowContainerSize(width = 760.dp, height = 780.dp),
        ) {
            PicoTheme {
                AgentDetailPage()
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
