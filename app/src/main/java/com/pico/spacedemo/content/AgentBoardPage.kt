package com.pico.spacedemo.content

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.pico.spacedemo.data.Agent
import com.pico.spacedemo.data.AppStore
import com.pico.spatial.ui.design.Button
import com.pico.spatial.ui.design.Divider
import com.pico.spatial.ui.design.PicoTheme
import com.pico.spatial.ui.design.Text
import com.pico.spatial.ui.platform.containers.LocalSpatialNavigator

/** 首屏与每次「加载更多」的增量。 */
private const val PAGE_SIZE = 60

/** 看板筛选：默认只看活跃会话，避免 200+ 条 idle 淹没运行中的 Agent。 */
private enum class BoardFilter(val label: String) {
    ACTIVE("活跃"),
    ALL("全部"),
    MIGRATION("需迁移"),
}

private fun BoardFilter.matches(agent: Agent): Boolean = when (this) {
    BoardFilter.ACTIVE -> agent.status.isActive
    BoardFilter.ALL -> true
    BoardFilter.MIGRATION -> agent.status.isUnavailable
}

/** 来源筛选：多 Agent 合并后按 DSH / Codex / Claude Code 分组查看。 */
private enum class SourceFilter(val label: String) {
    ALL("全部"),
    DSH("DeepSeek Harness"),
    CODEX("Codex"),
    CLAUDE("Claude Code"),
}

private fun SourceFilter.matches(agent: Agent): Boolean = when (this) {
    SourceFilter.ALL -> true
    SourceFilter.DSH -> agent.source == "dsh"
    SourceFilter.CODEX -> agent.source == "codex"
    SourceFilter.CLAUDE -> agent.source == "claude-code"
}

/** 来源行的强调色：用于圆点与选中态，和「状态」行做视觉区分。 */
private fun sourceAccent(filter: SourceFilter): Color = when (filter) {
    SourceFilter.ALL -> Color(0xFF6B7280)
    SourceFilter.DSH -> Color(0xFF2F6BFF)
    SourceFilter.CODEX -> Color(0xFF1F8A4C)
    SourceFilter.CLAUDE -> Color(0xFF8A4DDB)
}

/**
 * Agent 看板：活跃 / 全部 / 需迁移三档筛选 + 60 条一页的增量加载。
 *
 * 头部始终显示全局总数、待办与需迁移数量；筛选只影响下方列表，
 * 让用户在 200+ 会话的大快照里仍能快速定位正在运行的 Agent。
 */
@Composable
fun AgentBoardPage() {
    val state = AppStore.state
    val navigator = LocalSpatialNavigator.current
    val selectedId = state.selectedAgentId
    var filter by remember { mutableStateOf(BoardFilter.ACTIVE) }
    var sourceFilter by remember { mutableStateOf(SourceFilter.ALL) }
    var visibleCount by remember(filter, sourceFilter) { mutableStateOf(PAGE_SIZE) }

    val activeCount = state.agents.count { it.status.isActive }
    val sourceFiltered = state.agents.filter { sourceFilter.matches(it) }
    val filtered = sourceFiltered.filter { filter.matches(it) }
    val shown = filtered.take(visibleCount)
    val remaining = filtered.size - shown.size

    Column(
        modifier = Modifier.fillMaxSize().padding(24.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            Column(
                modifier = Modifier.weight(1f),
                verticalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                Text(
                    text = "Agent 看板",
                    color = PicoTheme.colorScheme.labelPrimary,
                    style = PicoTheme.typography.headlineMedium.copy(fontSize = 30.sp),
                )
                Text(
                    text = "总数 ${state.agents.size} · 待办 ${state.pendingTotal} · " +
                        "需迁移 ${state.unavailableCount} · ${state.connection.label}",
                    color = PicoTheme.colorScheme.labelSecondary,
                    style = PicoTheme.typography.bodySmall,
                )
                Text(
                    text = "点击 Agent 卡片打开会话详情",
                    color = PicoTheme.colorScheme.labelTertiary,
                    style = PicoTheme.typography.bodySmall,
                )
            }
            if (state.serverMode.equals("demo", ignoreCase = true)) {
                Text(
                    text = "演示数据",
                    color = PicoTheme.colorScheme.alert,
                    style = PicoTheme.typography.bodySmall,
                    modifier = Modifier.padding(end = 8.dp),
                )
            }
            Row(
                horizontalArrangement = Arrangement.spacedBy(20.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                ElevatedButton(onClick = { navigator.openWindowContainer("Wallet", tag = "wallet") }) {
                    Text("钱包")
                }
                ElevatedButton(onClick = { navigator.openWindowContainer("Settings", tag = "settings") }) {
                    Text("设置")
                }
            }
            NotificationBadge()
            ConnectionPill(state.connection)
        }

        Divider()

        // 来源筛选：彩色圆点 + 填充胶囊，突出「来源」维度
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                text = "来源",
                color = PicoTheme.colorScheme.labelTertiary,
                style = PicoTheme.typography.bodySmall,
            )
            SourceFilter.entries.forEach { option ->
                val count = state.agents.count { option.matches(it) }
                FilterChip(
                    text = "${option.label} $count",
                    selected = sourceFilter == option,
                    onClick = { sourceFilter = option },
                    accent = sourceAccent(option),
                    showDot = true,
                )
            }
        }

        // 状态筛选：紧凑的描边胶囊，与来源行形成层级差异
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                text = "状态",
                color = PicoTheme.colorScheme.labelTertiary,
                style = PicoTheme.typography.bodySmall,
            )
            FilterChip(
                text = "${BoardFilter.ACTIVE.label} $activeCount",
                selected = filter == BoardFilter.ACTIVE,
                onClick = { filter = BoardFilter.ACTIVE },
                compact = true,
            )
            FilterChip(
                text = "${BoardFilter.ALL.label} ${state.agents.size}",
                selected = filter == BoardFilter.ALL,
                onClick = { filter = BoardFilter.ALL },
                compact = true,
            )
            FilterChip(
                text = "${BoardFilter.MIGRATION.label} ${state.unavailableCount}",
                selected = filter == BoardFilter.MIGRATION,
                onClick = { filter = BoardFilter.MIGRATION },
                compact = true,
            )
            Spacer(Modifier.weight(1f))
            Text(
                text = "显示 ${shown.size} / ${filtered.size}",
                color = PicoTheme.colorScheme.labelTertiary,
                style = PicoTheme.typography.bodySmall,
            )
        }

        if (state.agents.isEmpty()) {
            EmptyCard("暂无 Agent。等待 PC 桥推送或内置演示数据…")
            return@Column
        }

        if (filtered.isEmpty()) {
            EmptyCard("「${sourceFilter.label} / ${filter.label}」筛选下暂无 Agent。")
            return@Column
        }

        Column(
            modifier = Modifier.weight(1f).verticalScroll(rememberScrollState()),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            shown.forEach { agent ->
                AgentCard(
                    agent = agent,
                    selected = agent.id == selectedId,
                    onClick = {
                        AppStore.selectAgent(agent.id)
                        navigator.openWindowContainer("AgentDetail", tag = "detail")
                    },
                )
            }

            if (remaining > 0) {
                ElevatedButton(
                    onClick = { visibleCount += PAGE_SIZE },
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text("加载更多（剩余 $remaining 个）")
                }
            } else if (filtered.size > PAGE_SIZE) {
                Text(
                    text = "已显示全部 ${filtered.size} 个",
                    color = PicoTheme.colorScheme.labelTertiary,
                    style = PicoTheme.typography.bodySmall,
                )
            }
        }
    }
}
