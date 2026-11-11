package com.pico.spacedemo.content

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.pico.spacedemo.data.AppStore
import com.pico.spacedemo.data.ConnectionStatus
import com.pico.spatial.ui.design.Divider
import com.pico.spatial.ui.design.LinearProgressIndicator
import com.pico.spatial.ui.design.PicoTheme
import com.pico.spatial.ui.design.Text

/**
 * 钱包 / 用量窗：余额、bonus、今日 token、上下文压力与连接状态。
 * 按 520x420 的小窗排版，关键信息放在首屏。
 */
@Composable
fun WalletPage() {
    val state = AppStore.state
    val account = state.account
    val pressureAgent = state.agents.maxByOrNull { it.usage?.contextRatio ?: 0f }
    val pressure = pressureAgent?.usage?.contextRatio ?: 0f
    val hasContext = (pressureAgent?.usage?.contextWindow ?: 0L) > 0L
    val usageToday = account?.usageToday
    val costText = when {
        usageToday?.costAvailable == true -> "¥${formatMoney(usageToday.cost)}"
        usageToday?.costEstimate != null ->
            "≈¥${formatMoney(usageToday.costEstimate)}（余额差额估算）"
        else -> "—（暂无计价）"
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(20.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(
                text = "钱包与用量",
                modifier = Modifier.weight(1f),
                color = PicoTheme.colorScheme.labelPrimary,
                style = PicoTheme.typography.headlineMedium.copy(fontSize = 24.sp),
            )
            ConnectionPill(state.connection)
        }

        Row(verticalAlignment = Alignment.Bottom) {
            Column(modifier = Modifier.weight(1f)) {
                Text(
                    text = "可用余额",
                    color = PicoTheme.colorScheme.labelSecondary,
                    style = PicoTheme.typography.bodySmall,
                )
                Text(
                    text = "¥${formatMoney(account?.cnyBalance ?: 0.0)}",
                    color = PicoTheme.colorScheme.labelPrimary,
                    style = PicoTheme.typography.displayLarge.copy(fontSize = 40.sp),
                )
            }
        }
        Text(
            text = "${account?.profile?.name?.ifBlank { "演示账户" } ?: "演示账户"} · " +
                (account?.profile?.contactMasked?.ifBlank { "未绑定手机号" } ?: "未绑定手机号"),
            color = PicoTheme.colorScheme.labelTertiary,
            style = PicoTheme.typography.bodySmall,
        )

        Divider()

        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.Top,
        ) {
            SurfaceCard(modifier = Modifier.weight(1f)) {
                Text(
                    text = "赠送金 bonus",
                    color = PicoTheme.colorScheme.labelSecondary,
                    style = PicoTheme.typography.labelSmall,
                )
                Text(
                    text = "¥${formatMoney(account?.cnyBonus ?: 0.0)}",
                    color = PicoTheme.colorScheme.labelPrimary,
                    style = PicoTheme.typography.titleMedium,
                )
                Text(
                    text = "今日 token",
                    color = PicoTheme.colorScheme.labelSecondary,
                    style = PicoTheme.typography.labelSmall,
                )
                Text(
                    text = formatTokens(account?.usageToday?.totalTokens ?: 0L),
                    color = PicoTheme.colorScheme.labelPrimary,
                    style = PicoTheme.typography.titleMedium,
                )
                Text(
                    text = "今日花费（估算） $costText",
                    color = PicoTheme.colorScheme.labelTertiary,
                    style = PicoTheme.typography.bodySmall,
                )
                Text(
                    text = "今日 ${usageToday?.sessions ?: 0} 个会话",
                    color = PicoTheme.colorScheme.labelTertiary,
                    style = PicoTheme.typography.bodySmall,
                )
                usageToday?.costNote?.let { note ->
                    Text(
                        text = note,
                        color = PicoTheme.colorScheme.labelTertiary,
                        style = PicoTheme.typography.bodySmall,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }

            SurfaceCard(modifier = Modifier.weight(1f)) {
                Text(
                    text = "上下文压力",
                    color = PicoTheme.colorScheme.labelSecondary,
                    style = PicoTheme.typography.labelSmall,
                )
                if (!hasContext) {
                    Text(
                        text = "暂无数据",
                        color = PicoTheme.colorScheme.labelTertiary,
                        style = PicoTheme.typography.titleMedium,
                    )
                    Text(
                        text = "运行中或最近活跃的会话才会返回上下文窗口",
                        color = PicoTheme.colorScheme.labelTertiary,
                        style = PicoTheme.typography.bodySmall,
                    )
                } else {
                    Text(
                        text = "${(pressure * 100).toInt()}%",
                        color = PicoTheme.colorScheme.labelPrimary,
                        style = PicoTheme.typography.titleMedium,
                    )
                    LinearProgressIndicator(
                        progress = { pressure },
                        modifier = Modifier.fillMaxWidth(),
                    )
                    Text(
                        text = "${formatTokens(pressureAgent?.usage?.contextUsed ?: 0L)} / " +
                            formatTokens(pressureAgent?.usage?.contextWindow ?: 0L),
                        color = PicoTheme.colorScheme.labelTertiary,
                        style = PicoTheme.typography.bodySmall,
                    )
                    Text(
                        text = pressureAgent?.title ?: "—",
                        color = PicoTheme.colorScheme.labelSecondary,
                        style = PicoTheme.typography.bodySmall,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
        }

        SurfaceCard {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(
                    text = "连接状态",
                    modifier = Modifier.weight(1f),
                    color = PicoTheme.colorScheme.labelSecondary,
                    style = PicoTheme.typography.labelSmall,
                )
                Text(
                    text = state.connection.label,
                    color = connectionColor(state.connection),
                    style = PicoTheme.typography.bodySmall,
                )
            }
            Text(
                text = bridgeLine(state.connection, state.serverName, state.serverVersion),
                color = PicoTheme.colorScheme.labelPrimary,
                style = PicoTheme.typography.bodySmall,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            val heartbeat = when {
                state.lastPongAt <= 0L -> "等待心跳"
                System.currentTimeMillis() - state.lastPongAt < 60_000L -> "心跳正常"
                else -> "心跳超时"
            }
            Text(
                text = "最近心跳：${formatClock(state.lastPongAt)} · $heartbeat · " +
                    "全局待办 ${state.pendingTotal}",
                color = PicoTheme.colorScheme.labelTertiary,
                style = PicoTheme.typography.bodySmall,
            )
        }
    }
}

private fun bridgeLine(
    connection: ConnectionStatus,
    serverName: String,
    serverVersion: String,
): String = when (connection) {
    ConnectionStatus.DEMO -> "内置演示数据 · 无需 PC 桥"
    else -> "${serverName.ifBlank { "未连接" }} ${serverVersion}".trim()
}
