package com.pico.spacedemo.content

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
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
import com.pico.spacedemo.data.Agent
import com.pico.spacedemo.data.AppStore
import com.pico.spacedemo.data.Pending
import com.pico.spacedemo.data.actionLabel
import com.pico.spacedemo.net.BridgeClient
import com.pico.spacedemo.net.BridgeConfig
import com.pico.spacedemo.net.HistoryClient
import com.pico.spatial.ui.design.Button
import com.pico.spatial.ui.design.LinearProgressIndicator
import com.pico.spatial.ui.design.PicoTheme
import com.pico.spatial.ui.design.Text
import com.pico.spatial.ui.design.TextField
import org.json.JSONObject

/**
 * 默认空间窗口：选中 Agent 的详情 + 快捷动作。
 *
 * 待处理与动作按钮放在首屏，避免评审需要滚动才能批准/停止。
 */
@Composable
fun AgentDetailPage() {
    // 会话详情是次级窗口：从看板卡片或通知「查看」进入，因此这里不再负责引导/连接，
    // 也不再展示产品级标题，直接从选中 Agent 的身份与状态开始。
    val agent = AppStore.state.selectedAgent
    val scrollState = rememberScrollState()

    // 切换 Agent 时回到顶部，让「最近对话」从第一行开始阅读。
    LaunchedEffect(agent?.id) {
        scrollState.scrollTo(0)
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .verticalScroll(scrollState)
            .padding(28.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        if (agent == null) {
            EmptyCard("请先从 Agent 看板选择一个会话")
        } else {
            AgentHeader(agent)
            AgentUsageSummary(agent)

            if (agent.status.isUnavailable) {
                SurfaceCard {
                    SectionTitle("此会话暂不可用")
                    Text(
                        text = agent.unavailableReason
                            ?: "该会话由旧版 DSH 创建，需要先在桌面端迁移会话日志后才能读取。",
                        color = PicoTheme.colorScheme.labelSecondary,
                        style = PicoTheme.typography.bodySmall,
                    )
                }
            }

            if (agent.pending.isNotEmpty()) {
                SectionTitle("待处理（${agent.pending.size}）")
                agent.pending.forEach { pending ->
                    PendingCard(pending = pending, agentId = agent.id)
                }
            }

            AgentActionRow(agent)

            // 头显端直接撰写并发送指令（send_message）；只读来源禁用。
            ComposerCard(agent)

            // 最近输出信息量最大：占满主区域、完整渲染（不截断、不折行压缩）。
            AgentOutputCard(agent)

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(14.dp),
                verticalAlignment = Alignment.Top,
            ) {
                Column(
                    modifier = Modifier.weight(1f),
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    AgentInfoCard(agent)
                    AgentTaskCard(agent)
                }
                Column(
                    modifier = Modifier.weight(1f),
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    AgentUsageCard(agent)
                    FeedbackBlock()
                }
            }
        }
    }
}

@Composable
private fun AgentUsageSummary(agent: Agent) {
    val usage = agent.usage ?: return
    val cache = if (usage.inputTokens + usage.cacheReadTokens > 0L) {
        "${(usage.cacheHitRate * 100).toInt()}%"
    } else {
        "—"
    }
    Text(
        text = "用量 ${formatTokens(usage.totalTokens)} token · 缓存命中 $cache · " +
            "成本 ${formatCost(usage.cost, usage.costCurrency)}" +
            if (usage.cost > 0.0) "（估算）" else "",
        color = PicoTheme.colorScheme.labelSecondary,
        style = PicoTheme.typography.bodySmall,
        modifier = Modifier.fillMaxWidth(),
    )
}

@Composable
private fun AgentHeader(agent: Agent) {
    Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Column(
            modifier = Modifier.weight(1f),
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            Text(
                text = agent.title.ifBlank { "未命名 Agent" },
                color = PicoTheme.colorScheme.labelPrimary,
                style = PicoTheme.typography.titleLarge.copy(fontSize = 30.sp),
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
            Text(
                text = "${agent.sourceLabel} · ${agent.id}",
                color = PicoTheme.colorScheme.labelSecondary,
                style = PicoTheme.typography.bodySmall,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
        StatusPill(agent.status)
    }
}

@Composable
private fun AgentInfoCard(agent: Agent) {
    SurfaceCard {
        InfoRow(label = "来源", value = agent.sourceLabel)
        InfoRow(label = "工作目录", value = agent.cwd ?: "未提供")
        InfoRow(
            label = "状态",
            value = agent.status.label,
            valueColor = statusColor(agent.status),
        )
        InfoRow(label = "最近更新", value = formatClock(agent.updatedAt))
        InfoRow(
            label = "待处理",
            value = agent.pending.size.toString(),
            valueColor = if (agent.pending.isEmpty()) {
                PicoTheme.colorScheme.labelPrimary
            } else {
                PicoTheme.colorScheme.alert
            },
        )
    }
}

@Composable
private fun AgentTaskCard(agent: Agent) {
    SurfaceCard {
        SectionTitle("当前任务")
        val task = agent.currentTask
        if (task == null) {
            Text(
                text = "暂无进行中的任务",
                color = PicoTheme.colorScheme.labelSecondary,
                style = PicoTheme.typography.bodySmall,
            )
        } else {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(
                    text = task.title.ifBlank { "未命名任务" },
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
    }
}

@Composable
private fun AgentOutputCard(agent: Agent) {
    var historyOffset by remember(agent.id) { mutableStateOf(0) }
    var historyTurn by remember(agent.id) { mutableStateOf<HistoryClient.HistoryTurn?>(null) }
    var historyLoading by remember(agent.id) { mutableStateOf(false) }
    var historyHasMore by remember(agent.id) { mutableStateOf(true) }
    var historyError by remember(agent.id) { mutableStateOf<String?>(null) }
    var historyTotal by remember(agent.id) { mutableStateOf(0) }
    var historyRequestKey by remember(agent.id) { mutableStateOf(0) }
    var loadedTurns by remember(agent.id) { mutableStateOf<Set<Int>>(emptySet()) }
    val canPage = agent.source == "dsh"
    val totalTurns = maxOf(agent.turnCount, historyTotal)

    // 初始化滑轨的「已加载」状态（也要先让桥加载第一页历史）。
    LaunchedEffect(agent.id) {
        if (!canPage) return@LaunchedEffect
        HistoryClient.fetch(
            agentId = agent.id,
            offset = 0,
            onSuccess = { page ->
                historyTotal = maxOf(historyTotal, page.total)
                loadedTurns = loadedTurns + page.loadedTurns
            },
            onError = { /* 滑轨状态失败不阻塞直播对话 */ },
        )
    }

    LaunchedEffect(agent.id) {
        val debugOffset = BridgeConfig.consumeDebugHistoryOffset() ?: return@LaunchedEffect
        if (canPage) historyOffset = debugOffset
    }

    LaunchedEffect(agent.id, historyOffset, historyRequestKey) {
        if (historyOffset <= 0) {
            historyTurn = null
            historyError = null
            historyLoading = false
            return@LaunchedEffect
        }
        historyLoading = true
        historyError = null
        HistoryClient.fetch(
            agentId = agent.id,
            offset = historyOffset,
            onSuccess = { page ->
                historyLoading = false
                historyHasMore = page.hasMore
                historyTotal = maxOf(historyTotal, page.total)
                loadedTurns = loadedTurns + page.loadedTurns
                if (page.turn == null) {
                    historyTurn = null
                    historyError = if (page.hasMore) {
                        "历史页较多，点「重试」继续加载"
                    } else {
                        "已经是该会话最早的一轮对话"
                    }
                } else {
                    historyTurn = page.turn
                }
            },
            onError = { message ->
                historyLoading = false
                historyError = message
            },
        )
    }

    val onLatest = historyOffset == 0
    val selectedTurn = if (onLatest) totalTurns else (totalTurns - historyOffset).coerceAtLeast(1)
    val shownUserInput = if (onLatest) {
        agent.lastUserInput?.ifBlank { null }
    } else {
        historyTurn?.prompt?.ifBlank { null }
    }
    val shownOutput = if (onLatest) {
        agent.lastOutput?.text?.ifBlank { null }
    } else {
        historyTurn?.response?.ifBlank { null }
    }

    SurfaceCard {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Column(
                modifier = Modifier.weight(1f),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Text(
                        text = "最近对话",
                        modifier = Modifier.weight(1f),
                        color = PicoTheme.colorScheme.labelPrimary,
                        style = PicoTheme.typography.titleMedium,
                    )
                    if (canPage) {
                        Text(
                            text = if (onLatest) {
                                "最新" + if (totalTurns > 0) " · 共 $totalTurns 轮" else ""
                            } else {
                                "历史第 $selectedTurn 轮"
                            },
                            color = PicoTheme.colorScheme.labelTertiary,
                            style = PicoTheme.typography.bodySmall,
                        )
                        ElevatedButton(
                            onClick = {
                                historyOffset += 1
                            },
                            enabled = !historyLoading &&
                                (onLatest || historyHasMore || historyError != null),
                        ) {
                            Text("上一轮")
                        }
                        if (!onLatest) {
                            ElevatedButton(onClick = { historyOffset = 0 }) {
                                Text("回到最新")
                            }
                        }
                    }
                }

                if (!onLatest) {
                    when {
                        historyLoading -> Text(
                            text = "正在加载上一轮对话…",
                            color = PicoTheme.colorScheme.labelTertiary,
                            style = PicoTheme.typography.bodySmall,
                        )

                        historyError != null -> Row(
                            modifier = Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Text(
                                text = historyError.orEmpty(),
                                modifier = Modifier.weight(1f),
                                color = PicoTheme.colorScheme.error,
                                style = PicoTheme.typography.bodySmall,
                            )
                            ElevatedButton(onClick = { historyRequestKey += 1 }) {
                                Text("重试")
                            }
                        }

                        else -> historyTurn?.let {
                            Text(
                                text = "历史第 ${it.turn} 轮" + (it.at?.let { at -> " · ${formatClock(at)}" } ?: ""),
                                color = PicoTheme.colorScheme.labelTertiary,
                                style = PicoTheme.typography.labelSmall,
                            )
                        }
                    }
                }

                if (shownUserInput != null) {
                    Text(
                        text = "你",
                        color = PicoTheme.colorScheme.labelTertiary,
                        style = PicoTheme.typography.labelSmall,
                    )
                    Text(
                        text = shownUserInput,
                        color = PicoTheme.colorScheme.labelPrimary,
                        style = PicoTheme.typography.bodyMedium,
                    )
                    Text(
                        text = "Agent",
                        color = PicoTheme.colorScheme.labelTertiary,
                        style = PicoTheme.typography.labelSmall,
                    )
                } else if (onLatest) {
                    Text(
                        text = "暂无用户指令（历史会话可能未携带）",
                        color = PicoTheme.colorScheme.labelTertiary,
                        style = PicoTheme.typography.bodySmall,
                    )
                }

                if (shownOutput == null) {
                    Text(
                        text = if (onLatest) "暂无输出" else "暂无该轮输出",
                        color = PicoTheme.colorScheme.labelSecondary,
                        style = PicoTheme.typography.bodyMedium,
                    )
                } else {
                    MarkdownText(markdown = shownOutput)
                    if (onLatest) {
                        agent.lastOutput?.let {
                            Text(
                                text = "更新于 ${formatClock(it.at)}",
                                color = PicoTheme.colorScheme.labelTertiary,
                                style = PicoTheme.typography.bodySmall,
                            )
                        }
                    }
                }
            }

            if (canPage && totalTurns > 1) {
                // 最近一段对话默认视为「已加载」，与 DSH 滑轨观感一致；
                // 桥返回的实际 loadedTurns 会继续向前扩展。
                val recentLoaded = ((totalTurns - 23).coerceAtLeast(1)..totalTurns).toSet()
                TurnRail(
                    total = totalTurns,
                    selected = selectedTurn,
                    loaded = loadedTurns + recentLoaded,
                    onSelect = { turn ->
                        val offset = (totalTurns - turn).coerceAtLeast(0)
                        if (offset == historyOffset && offset > 0) {
                            historyRequestKey += 1
                        } else {
                            historyOffset = offset
                        }
                    },
                )
            }
        }
    }
}

/**
 * DSH 比例对话轮次滑轨：仅复刻几何比例（3:1 条、2.3× 间距、选中条 2.33× 左伸），
 * 颜色跟随当前浅色主题——普通条用分隔线色、选中条用主文字色，不使用 DSH 深色轨道底色。
 */
@Composable
private fun TurnRail(total: Int, selected: Int, loaded: Set<Int>, onSelect: (Int) -> Unit) {
    if (total <= 0) return
    val maxRailHeight = 420f
    val pitch = (maxRailHeight / total).coerceIn(3.2f, 12f).dp
    val barHeight = (pitch.value * 0.30f).coerceIn(2f, 4f).dp
    val normalWidth = (barHeight.value * 3f).dp
    val loadedWidth = (barHeight.value * (13f / 3f)).dp
    val selectedWidth = (barHeight.value * 7f).dp
    val railWidth = selectedWidth + 8.dp
    val unloadedColor = PicoTheme.colorScheme.dividerLine
    // 已加载未选中：比选中态淡一档（再叠 0.65 透明度，进一步减轻视觉重量）
    val loadedColor = PicoTheme.colorScheme.labelTertiary.copy(alpha = 0.65f)
    val selectedColor = PicoTheme.colorScheme.labelPrimary

    Column(
        modifier = Modifier
            .width(railWidth)
            .height((pitch.value * total + 8f).dp)
            .padding(horizontal = 4.dp, vertical = 4.dp),
    ) {
        for (turn in 1..total) {
            val isSelected = turn == selected
            val isLoaded = turn in loaded
            val width = when {
                isSelected -> selectedWidth
                isLoaded -> loadedWidth
                else -> normalWidth
            }
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(pitch)
                    .clickable { onSelect(turn) },
                horizontalArrangement = Arrangement.End,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Box(
                    modifier = Modifier
                        .width(width)
                        .height(barHeight)
                        .clip(RoundedCornerShape((barHeight.value / 2).dp))
                        .background(
                            when {
                                isSelected -> selectedColor
                                isLoaded -> loadedColor
                                else -> unloadedColor
                            },
                        ),
                )
            }
        }
    }
}

@Composable
private fun AgentUsageCard(agent: Agent) {
    val usage = agent.usage
    SurfaceCard {
        SectionTitle("用量")
        if (usage == null) {
            Text(
                text = "暂无用量数据",
                color = PicoTheme.colorScheme.labelSecondary,
                style = PicoTheme.typography.bodySmall,
            )
        } else {
            usage.model?.takeIf { it.isNotBlank() }?.let { model ->
                InfoRow(label = "模型", value = model)
            }
            InfoRow(label = "总 token（累计）", value = formatTokens(usage.totalTokens))
            InfoRow(
                label = "输入 / 输出 token（累计）",
                value = "${formatTokens(usage.inputTokens)} / ${formatTokens(usage.outputTokens)}",
            )
            InfoRow(
                label = "缓存读 / 写",
                value = "${formatTokens(usage.cacheReadTokens)} / ${formatTokens(usage.cacheWriteTokens)}",
            )
            InfoRow(
                label = "缓存命中率",
                value = if (usage.inputTokens + usage.cacheReadTokens > 0L) {
                    "${(usage.cacheHitRate * 100).toInt()}%"
                } else {
                    "暂无数据"
                },
            )
            if (usage.hasLastTurn) {
                InfoRow(
                    label = "最近一轮输入 / 输出",
                    value = "${formatTokens(usage.lastInputTokens)} / ${formatTokens(usage.lastOutputTokens)}",
                )
                if (usage.lastCacheReadTokens + usage.lastCacheWriteTokens > 0L) {
                    InfoRow(
                        label = "最近一轮缓存读 / 写",
                        value = "${formatTokens(usage.lastCacheReadTokens)} / " +
                            formatTokens(usage.lastCacheWriteTokens),
                    )
                }
            }
            InfoRow(
                label = "上下文",
                value = if (usage.contextWindow > 0L) {
                    "${formatTokens(usage.contextUsed)} / ${formatTokens(usage.contextWindow)} " +
                        "(${(usage.contextRatio * 100).toInt()}%)"
                } else {
                    "暂无数据"
                },
            )
            InfoRow(
                label = "成本（会话累计估算）",
                value = formatCost(usage.cost, usage.costCurrency),
            )
            usage.costNote?.takeIf { it.isNotBlank() }?.let { note ->
                Text(
                    text = note,
                    color = PicoTheme.colorScheme.labelSecondary,
                    style = PicoTheme.typography.bodySmall,
                )
            }
        }
    }
}

@Composable
private fun AgentActionRow(agent: Agent) {
    Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.spacedBy(10.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        ElevatedButton(
            onClick = {
                BridgeClient.sendAction(
                    action = "send_message",
                    agentId = agent.id,
                    payload = JSONObject().put("text", "继续"),
                )
            },
            enabled = agent.capabilities.send,
        ) {
            Text("继续")
        }
        ElevatedButton(
            onClick = { BridgeClient.sendAction(action = "cancel", agentId = agent.id) },
            enabled = agent.capabilities.cancel,
        ) {
            Text("停止")
        }
        ElevatedButton(onClick = { BridgeClient.refresh() }) {
            Text("刷新")
        }
    }
}

@Composable
private fun ComposerCard(agent: Agent) {
    val canSend = agent.capabilities.send
    var text by remember(agent.id) { mutableStateOf("") }

    fun send() {
        val trimmed = text.trim()
        if (trimmed.isEmpty() || !canSend) return
        BridgeClient.sendAction(
            action = "send_message",
            agentId = agent.id,
            payload = JSONObject().put("text", trimmed),
        )
        text = ""
        AppStore.showToast("info", "指令已发送")
    }

    // 开发/验收辅助：无手势环境下自动发一条，验证演示模式/真桥的动作链路。
    LaunchedEffect(agent.id) {
        val debugText = BridgeConfig.consumeDebugAutoSend() ?: return@LaunchedEffect
        if (canSend) {
            BridgeClient.sendAction(
                action = "send_message",
                agentId = agent.id,
                payload = JSONObject().put("text", debugText),
            )
            AppStore.showToast("info", "指令已发送")
        }
    }

    SurfaceCard {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            TextField(
                value = text,
                onValueChange = { text = it.take(500) },
                modifier = Modifier.weight(1f),
                placeholder = {
                    Text(if (canSend) "给 Agent 发送指令，例如：继续 / 修复这个测试" else "只读来源，不能发送")
                },
                singleLine = true,
                enabled = canSend,
            )
            ElevatedButton(onClick = { send() }, enabled = canSend && text.isNotBlank()) {
                Text("发送")
            }
        }
        Text(
            text = if (canSend) {
                "发送后结果显示在下方「最近输出」（${text.length}/500）"
            } else if (agent.source == "claude-code") {
                "Claude Code 为只读来源；请在看板切回 DSH / Codex 会话再发送。"
            } else {
                "该来源为只读；请在看板切回 DSH / Codex 会话再发送。"
            },
            color = PicoTheme.colorScheme.labelTertiary,
            style = PicoTheme.typography.bodySmall,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

@Composable
private fun PendingCard(pending: Pending, agentId: String) {
    SurfaceCard {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(
                text = if (pending.isApproval) "待批准操作" else "待回答问题",
                modifier = Modifier.weight(1f),
                color = PicoTheme.colorScheme.labelPrimary,
                style = PicoTheme.typography.titleSmall,
            )
            Pill(
                text = if (pending.isApproval) "审批" else "提问",
                color = PicoTheme.colorScheme.alert,
            )
        }

        val detail = listOfNotNull(pending.tool, pending.command)
            .filter { it.isNotBlank() }
            .joinToString(" · ")
        if (detail.isNotBlank()) {
            Text(
                text = detail,
                color = PicoTheme.colorScheme.labelPrimary,
                style = PicoTheme.typography.bodySmall,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
        pending.reason?.let {
            Text(
                text = it,
                color = PicoTheme.colorScheme.labelSecondary,
                style = PicoTheme.typography.bodySmall,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
        pending.questions.forEach { question ->
            Text(
                text = question.header,
                color = PicoTheme.colorScheme.labelPrimary,
                style = PicoTheme.typography.bodySmall,
            )
            question.options.forEach { option ->
                Text(
                    text = "· ${option.label}",
                    color = PicoTheme.colorScheme.labelSecondary,
                    style = PicoTheme.typography.bodySmall,
                )
            }
        }

        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            ElevatedButton(
                onClick = {
                    BridgeClient.sendAction(
                        action = "approve",
                        agentId = agentId,
                        payload = JSONObject()
                            .put("pendingId", pending.id)
                            .put("value", "allowed-once"),
                    )
                },
            ) {
                Text("批准")
            }
            ElevatedButton(
                onClick = {
                    BridgeClient.sendAction(
                        action = "reject",
                        agentId = agentId,
                        payload = JSONObject().put("pendingId", pending.id),
                    )
                },
            ) {
                Text("拒绝")
            }
        }
    }
}

@Composable
private fun FeedbackBlock() {
    val state = AppStore.state
    state.lastActionResult?.let {
        Text(
            text = if (it.ok) {
                "上次动作：${actionLabel(it.action)} 成功"
            } else {
                "上次动作：${actionLabel(it.action)} 失败（${it.error ?: "未知错误"}）"
            },
            color = if (it.ok) PicoTheme.colorScheme.passable else PicoTheme.colorScheme.error,
            style = PicoTheme.typography.bodySmall,
        )
    }
    state.lastToast?.let {
        Text(
            text = "提示：${it.text}",
            color = PicoTheme.colorScheme.labelSecondary,
            style = PicoTheme.typography.bodySmall,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
        )
    }
    state.lastError?.let {
        Text(
            text = "连接：$it",
            color = PicoTheme.colorScheme.error,
            style = PicoTheme.typography.bodySmall,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
        )
    }
}
