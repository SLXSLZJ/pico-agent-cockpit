package com.pico.spacedemo.content

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.pico.spacedemo.data.Agent
import com.pico.spacedemo.data.AgentStatus
import com.pico.spacedemo.data.AppStore
import com.pico.spacedemo.data.ConnectionStatus
import com.pico.spatial.ui.design.Button
import com.pico.spatial.ui.design.LinearProgressIndicator
import com.pico.spatial.ui.design.NumberBadge
import com.pico.spatial.ui.design.PicoTheme
import com.pico.spatial.ui.design.Text
import com.pico.spatial.ui.design.windows.LocalSnackbarHostState
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/** 卡片圆角。 */
private val CardShape = RoundedCornerShape(16.dp)

// region 颜色 / 标签

internal fun statusColor(status: AgentStatus): Color = when (status) {
    AgentStatus.RUNNING -> Color(0xFF2F6BFF)
    AgentStatus.WAITING_APPROVAL -> Color(0xFFB26A00)
    AgentStatus.WAITING_ANSWER -> Color(0xFF8A4DDB)
    AgentStatus.DONE -> Color(0xFF1F8A4C)
    AgentStatus.ERROR -> Color(0xFFD93025)
    AgentStatus.IDLE -> Color(0xFF6B7280)
    AgentStatus.UNAVAILABLE -> Color(0xFF8A6D3B)
}

internal fun connectionColor(status: ConnectionStatus): Color = when (status) {
    ConnectionStatus.CONNECTED -> Color(0xFF1F8A4C)
    ConnectionStatus.CONNECTING -> Color(0xFF2F6BFF)
    ConnectionStatus.DEMO -> Color(0xFFB26A00)
    ConnectionStatus.ERROR -> Color(0xFFD93025)
}

@Composable
internal fun Pill(text: String, color: Color, modifier: Modifier = Modifier) {
    Row(
        modifier = modifier
            .clip(RoundedCornerShape(50))
            .background(color.copy(alpha = 0.12f))
            .padding(horizontal = 10.dp, vertical = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Box(Modifier.size(7.dp).clip(CircleShape).background(color))
        Text(text = text, color = color, style = PicoTheme.typography.labelSmall)
    }
}

@Composable
internal fun StatusPill(status: AgentStatus, modifier: Modifier = Modifier) {
    Pill(text = status.label, color = statusColor(status), modifier = modifier)
}

@Composable
internal fun ConnectionPill(status: ConnectionStatus, modifier: Modifier = Modifier) {
    Pill(text = status.label, color = connectionColor(status), modifier = modifier)
}

/** 看板筛选胶囊：活跃 / 全部 / 需迁移。 */
@Composable
internal fun FilterChip(
    text: String,
    selected: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    accent: Color? = null,
    showDot: Boolean = false,
    compact: Boolean = false,
) {
    val shape = RoundedCornerShape(50)
    val accentColor = accent
    val contentColor = when {
        selected && accentColor != null -> accentColor
        selected -> PicoTheme.colorScheme.labelPrimary
        else -> PicoTheme.colorScheme.labelSecondary
    }
    val lineColor = when {
        selected && accentColor != null -> accentColor.copy(alpha = 0.55f)
        selected -> PicoTheme.colorScheme.labelPrimary
        else -> PicoTheme.colorScheme.dividerLine
    }
    val background = when {
        selected && accentColor != null -> accentColor.copy(alpha = 0.16f)
        selected -> PicoTheme.colorScheme.fillTertiary
        else -> PicoTheme.colorScheme.fillSecondary
    }
    Row(
        modifier = modifier
            .clip(shape)
            .background(background)
            .border(if (selected) 1.5.dp else 1.dp, lineColor, shape)
            .clickable(onClick = onClick)
            .padding(
                horizontal = if (compact) 10.dp else 14.dp,
                vertical = if (compact) 5.dp else 7.dp,
            ),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        if (showDot) {
            Box(
                Modifier
                    .size(if (compact) 6.dp else 7.dp)
                    .clip(CircleShape)
                    .background(accentColor ?: PicoTheme.colorScheme.labelTertiary),
            )
        }
        Text(
            text = text,
            color = contentColor,
            style = if (compact) {
                PicoTheme.typography.labelSmall.copy(fontSize = 11.sp)
            } else {
                PicoTheme.typography.labelSmall
            },
        )
    }
}

// endregion

// region 反馈 / 演示提示

/**
 * 把 [AppStore] 里的 lastToast 接到 PICO SnackbarHost。
 * 必须放在 [com.pico.spatial.ui.design.windows.SnackbarHost] 的内容里。
 */
@Composable
internal fun SnackToastEffect() {
    val snackbar = LocalSnackbarHostState.current
    val toast = AppStore.state.lastToast
    LaunchedEffect(toast?.seq) {
        val message = toast ?: return@LaunchedEffect
        snackbar.show(message = message.text)
    }
}

/** 主窗顶部的演示模式提示卡。 */
@Composable
internal fun DemoModeBanner(bridgeDemo: Boolean = false) {
    val accent = PicoTheme.colorScheme.alert
    val shape = RoundedCornerShape(14.dp)
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(shape)
            .background(accent.copy(alpha = 0.12f))
            .border(1.dp, accent.copy(alpha = 0.35f), shape)
            .padding(horizontal = 14.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Box(Modifier.size(8.dp).clip(CircleShape).background(accent))
        Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(
                text = if (bridgeDemo) {
                    "演示数据：当前连接的是 Demo Bridge（Mock Agent）"
                } else {
                    "演示模式：未连接 PC 桥，以下为内置数据"
                },
                color = PicoTheme.colorScheme.labelPrimary,
                style = PicoTheme.typography.titleSmall,
            )
            Text(
                text = if (bridgeDemo) {
                    "不是真实 DSH 会话；在「设置 → 重新配对」可连接真实桥。"
                } else {
                    "点击「刷新」可重置演示状态（运行中 → 待批准 → 已完成 → 空闲）。"
                },
                color = PicoTheme.colorScheme.labelSecondary,
                style = PicoTheme.typography.bodySmall,
            )
        }
    }
}

/** 看板卡片的待办数量徽标。 */
@Composable
internal fun PendingBadge(count: Int, modifier: Modifier = Modifier) {
    if (count <= 0) return
    Row(
        modifier = modifier,
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Text(
            text = "待办",
            color = statusColor(AgentStatus.WAITING_APPROVAL),
            style = PicoTheme.typography.labelSmall,
        )
        NumberBadge(number = count, threshold = 99)
    }
}

// endregion

// region 通用布局

@Composable
internal fun SurfaceCard(
    modifier: Modifier = Modifier,
    content: @Composable ColumnScope.() -> Unit,
) {
    Column(
        modifier = modifier
            .fillMaxWidth()
            .shadow(10.dp, CardShape, clip = false)
            .clip(CardShape)
            .background(PicoTheme.colorScheme.fillSecondary)
            .border(1.dp, PicoTheme.colorScheme.dividerLine, CardShape)
            .padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
        content = content,
    )
}

/**
 * PICO Spatial UI 的 Button 只有尺寸/颜色/形状，没有 elevation 参数。
 * 这里在按钮背后画一层向下偏移的圆角底盘，制造“按钮离面板几毫米”的
 * 空间层次；不依赖阴影通道，因此在 Compose 空间窗口里也能稳定显示。
 */
internal fun Modifier.spatialLift(lift: Dp = 5.dp): Modifier = drawBehind {
    drawRoundRect(
        color = Color.Black.copy(alpha = 0.16f),
        topLeft = Offset(0f, lift.toPx()),
        size = size,
        cornerRadius = CornerRadius(size.height / 2f),
    )
}

@Composable
internal fun ElevatedButton(
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    content: @Composable RowScope.() -> Unit,
) {
    Button(
        onClick = onClick,
        modifier = modifier.spatialLift(),
        enabled = enabled,
        content = content,
    )
}

@Composable
internal fun SectionTitle(text: String) {
    Text(
        text = text,
        color = PicoTheme.colorScheme.labelPrimary,
        style = PicoTheme.typography.titleMedium,
    )
}

@Composable
internal fun InfoRow(
    label: String,
    value: String,
    valueColor: Color = PicoTheme.colorScheme.labelPrimary,
) {
    Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            text = label,
            color = PicoTheme.colorScheme.labelSecondary,
            style = PicoTheme.typography.bodySmall,
        )
        Spacer(Modifier.size(12.dp))
        Text(
            text = value,
            modifier = Modifier.weight(1f),
            color = valueColor,
            style = PicoTheme.typography.bodySmall,
            textAlign = TextAlign.End,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

@Composable
internal fun EmptyCard(text: String) {
    SurfaceCard {
        Text(
            text = text,
            color = PicoTheme.colorScheme.labelSecondary,
            style = PicoTheme.typography.bodyMedium,
        )
    }
}

// endregion

// region Agent 卡片

@Composable
internal fun AgentCard(
    agent: Agent,
    selected: Boolean,
    onClick: () -> Unit,
) {
    val borderColor =
        if (selected) PicoTheme.colorScheme.labelPrimary else PicoTheme.colorScheme.dividerLine
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .shadow(if (selected) 12.dp else 8.dp, CardShape, clip = false)
            .clip(CardShape)
            .background(
                if (selected) PicoTheme.colorScheme.fillTertiary
                else PicoTheme.colorScheme.fillSecondary,
            )
            .border(if (selected) 2.dp else 1.dp, borderColor, CardShape)
            .clickable(onClick = onClick)
            .padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text(
                text = agent.title.ifBlank { "未命名 Agent" },
                modifier = Modifier.weight(1f),
                color = PicoTheme.colorScheme.labelPrimary,
                style = PicoTheme.typography.titleMedium,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            if (agent.pending.isNotEmpty()) {
                PendingBadge(agent.pending.size)
            }
            StatusPill(agent.status)
        }

        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Text(
                text = agent.sourceLabel,
                color = PicoTheme.colorScheme.labelSecondary,
                style = PicoTheme.typography.bodySmall,
            )
            Text(
                text = "·",
                color = PicoTheme.colorScheme.labelTertiary,
                style = PicoTheme.typography.bodySmall,
            )
            Text(
                text = agent.cwd ?: "未提供工作目录",
                modifier = Modifier.weight(1f),
                color = PicoTheme.colorScheme.labelTertiary,
                style = PicoTheme.typography.bodySmall,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }

        if (agent.status.isUnavailable) {
            Text(
                text = agent.unavailableReason ?: "该会话由旧版 DSH 创建，需迁移后才能读取",
                color = PicoTheme.colorScheme.labelTertiary,
                style = PicoTheme.typography.bodySmall,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
        }

        agent.currentTask?.let { task ->
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(
                    text = task.title.ifBlank { "暂无任务" },
                    modifier = Modifier.weight(1f),
                    color = PicoTheme.colorScheme.labelSecondary,
                    style = PicoTheme.typography.bodySmall,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(
                    text = "${(task.progress * 100).toInt()}%",
                    color = PicoTheme.colorScheme.labelSecondary,
                    style = PicoTheme.typography.bodySmall,
                )
            }
            LinearProgressIndicator(
                progress = { task.progress },
                modifier = Modifier.fillMaxWidth(),
            )
        }

        agent.lastOutput?.text?.takeIf { it.isNotBlank() }?.let { output ->
            Text(
                text = markdownToPlain(output).take(160),
                color = PicoTheme.colorScheme.labelTertiary,
                style = PicoTheme.typography.bodySmall,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

// endregion

// region 格式化

internal fun formatClock(at: Long): String =
    if (at <= 0L) "—"
    else SimpleDateFormat("HH:mm:ss", Locale.getDefault()).format(Date(at))

internal fun formatTokens(value: Long): String = String.format(Locale.US, "%,d", value)

internal fun formatMoney(value: Double): String = String.format(Locale.US, "%.2f", value)

/** 成本展示：未提供计价（<=0）时不伪造成 ¥0.00。 */
internal fun formatCost(value: Double, currency: String = "CNY"): String {
    if (value <= 0.0) return "—（未计价）"
    val symbol = if (currency.equals("USD", ignoreCase = true)) "$" else "¥"
    val amount = if (value < 0.01) String.format(Locale.US, "%.4f", value) else formatMoney(value)
    return "$symbol$amount"
}

// endregion
