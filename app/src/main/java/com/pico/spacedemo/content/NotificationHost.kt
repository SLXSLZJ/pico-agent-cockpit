package com.pico.spacedemo.content

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.pico.spacedemo.data.AppNotification
import com.pico.spacedemo.data.AppStore
import com.pico.spacedemo.net.BridgeConfig
import com.pico.spatial.ui.design.Button
import com.pico.spatial.ui.design.PicoTheme
import com.pico.spatial.ui.design.Text
import com.pico.spatial.ui.foundation.geometry.NormalizedPoint3D
import com.pico.spatial.ui.foundation.window.Augment
import com.pico.spatial.ui.foundation.window.AugmentContentAlignment
import com.pico.spatial.ui.platform.containers.LocalSpatialNavigator
import kotlinx.coroutines.delay

/**
 * Agent 完成 / 待处理通知：
 * - 用 Augment 浮在主窗口下沿外，不打断当前操作；
 * - 6 秒自动收起，保留未读数；
 * - 「查看」跳到对应 Agent 并标记已读。
 */
@Composable
fun NotificationHost() {
    val state = AppStore.state
    val navigator = LocalSpatialNavigator.current
    val notification = state.latestNotification
    var shownId by remember { mutableStateOf<String?>(null) }
    var visible by remember { mutableStateOf(false) }

    LaunchedEffect(Unit) {
        // 开发/验收辅助：无桥环境也能验证通知卡视觉。
        val debugTitle = BridgeConfig.consumeDebugNotificationTitle() ?: return@LaunchedEffect
        AppStore.addNotification(
            AppNotification(
                id = "debug:${System.currentTimeMillis()}",
                kind = "agent_completed",
                level = "info",
                agentId = AppStore.state.selectedAgentId,
                title = debugTitle,
                body = "修复登录接口的回归测试已全部通过，2 个文件有更新。",
                at = System.currentTimeMillis(),
            ),
        )
    }

    LaunchedEffect(notification?.id) {
        val current = notification ?: return@LaunchedEffect
        if (current.id == shownId) return@LaunchedEffect
        shownId = current.id
        visible = true
        delay(8_000)
        visible = false
    }

    if (!visible || notification == null) return

    Augment(
        anchor = NormalizedPoint3D(0.5f, 0.97f, 0f),
        alignment = AugmentContentAlignment(0.5f, 0f),
        focusable = false,
    ) {
        Box(modifier = Modifier.width(440.dp)) {
            SurfaceCard {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.Top,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Box(
                        modifier = Modifier
                            .padding(top = 6.dp)
                            .size(10.dp)
                            .clip(CircleShape)
                            .background(notificationAccent(notification.level)),
                    )
                    Column(
                        modifier = Modifier.weight(1f),
                        verticalArrangement = Arrangement.spacedBy(3.dp),
                    ) {
                        Text(
                            text = notificationKindLabel(notification.kind),
                            color = PicoTheme.colorScheme.labelTertiary,
                            style = PicoTheme.typography.labelSmall,
                        )
                        Text(
                            text = notification.title.ifBlank { "Agent" },
                            color = PicoTheme.colorScheme.labelPrimary,
                            style = PicoTheme.typography.titleMedium.copy(fontSize = 26.sp),
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        if (notification.body.isNotBlank()) {
                            Text(
                                text = notification.body,
                                color = PicoTheme.colorScheme.labelSecondary,
                                style = PicoTheme.typography.bodyMedium,
                                maxLines = 3,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                }
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End),
                ) {
                    ElevatedButton(onClick = {
                        AppStore.markNotificationRead(notification.id)
                        visible = false
                    }) {
                        Text("忽略")
                    }
                    ElevatedButton(onClick = {
                        notification.agentId?.let {
                            AppStore.selectAgent(it)
                            navigator.openWindowContainer("AgentDetail", tag = "detail")
                        }
                        AppStore.markNotificationRead(notification.id)
                        AppStore.setOnboardingVisible(false)
                        AppStore.setConnectVisible(false)
                        visible = false
                    }) {
                        Text("查看")
                    }
                }
            }
        }
    }
}

/** 主窗标题旁的未读通知入口；点击先全部标为已读。 */
@Composable
fun NotificationBadge() {
    val count = AppStore.state.unreadNotificationCount
    if (count <= 0) return
    ElevatedButton(onClick = { AppStore.markAllNotificationsRead() }) {
        Text("通知 $count")
    }
}

private fun notificationKindLabel(kind: String): String = when (kind) {
    "waiting_approval" -> "待批准"
    "waiting_answer" -> "待回答"
    "error" -> "出错"
    else -> "已完成"
}

@Composable
private fun notificationAccent(level: String) = when (level) {
    "warn", "alert" -> PicoTheme.colorScheme.alert
    else -> PicoTheme.colorScheme.labelPrimary
}
