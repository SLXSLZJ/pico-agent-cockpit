package com.pico.spacedemo

import androidx.compose.ui.unit.dp
import com.pico.spacedemo.content.AgentBoardPage
import com.pico.spacedemo.content.AgentDetailPage
import com.pico.spacedemo.content.WalletPage
import com.pico.spatial.ui.design.PicoTheme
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
                AgentDetailPage()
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
    }
