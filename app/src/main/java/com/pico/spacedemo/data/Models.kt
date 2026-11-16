package com.pico.spacedemo.data

import androidx.compose.runtime.Immutable

/** 头显侧连接状态。 */
@Immutable
enum class ConnectionStatus(val label: String) {
    CONNECTING("连接中"),
    CONNECTED("已连接"),
    DEMO("演示模式"),
    ERROR("错误"),
}

/** Agent 状态，wire 值与 docs/spatial-bridge-protocol.md 对齐。 */
@Immutable
enum class AgentStatus(val wire: String, val label: String) {
    RUNNING("running", "运行中"),
    WAITING_APPROVAL("waiting_approval", "待批准"),
    WAITING_ANSWER("waiting_answer", "待回答"),
    DONE("done", "已完成"),
    ERROR("error", "错误"),
    IDLE("idle", "空闲"),
    UNAVAILABLE("unavailable", "需迁移");

    val isPending: Boolean
        get() = this == WAITING_APPROVAL || this == WAITING_ANSWER

    val isUnavailable: Boolean
        get() = this == UNAVAILABLE

    /** 看板「活跃」筛选：运行中 / 待批准 / 待回答 / 已完成。 */
    val isActive: Boolean
        get() = this == RUNNING ||
            this == WAITING_APPROVAL ||
            this == WAITING_ANSWER ||
            this == DONE

    companion object {
        fun fromWire(value: String?): AgentStatus =
            entries.firstOrNull { it.wire == value } ?: IDLE
    }
}

@Immutable
data class TaskProgress(
    val id: String = "",
    val title: String = "",
    val progress: Float = 0f,
)

@Immutable
data class QuestionOption(val label: String = "")

@Immutable
data class Question(
    val id: String = "",
    val header: String = "",
    val options: List<QuestionOption> = emptyList(),
    val multiSelect: Boolean = false,
)

/** 待用户处理的审批 / 提问。 */
@Immutable
data class Pending(
    val id: String = "",
    val kind: String = "approval",
    val tool: String? = null,
    val command: String? = null,
    val reason: String? = null,
    val questions: List<Question> = emptyList(),
) {
    val isApproval: Boolean get() = kind == "approval"
}

@Immutable
data class LastOutput(val text: String = "", val at: Long = 0L)

@Immutable
data class Usage(
    val inputTokens: Long = 0L,
    val outputTokens: Long = 0L,
    val cacheReadTokens: Long = 0L,
    val cacheWriteTokens: Long = 0L,
    val lastInputTokens: Long = 0L,
    val lastOutputTokens: Long = 0L,
    val lastCacheReadTokens: Long = 0L,
    val lastCacheWriteTokens: Long = 0L,
    val contextUsed: Long = 0L,
    val contextWindow: Long = 0L,
    val cost: Double = 0.0,
    val costCurrency: String = "CNY",
    val costNote: String? = null,
    val model: String? = null,
) {
    val contextRatio: Float
        get() = if (contextWindow <= 0L) 0f
        else (contextUsed.toFloat() / contextWindow.toFloat()).coerceIn(0f, 1f)

    val totalTokens: Long
        get() = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens

    val lastTotalTokens: Long
        get() = lastInputTokens + lastOutputTokens + lastCacheReadTokens + lastCacheWriteTokens

    val hasLastTurn: Boolean
        get() = lastTotalTokens > 0L

    /** Prompt-side cache hit share; cache writes are not counted as hits. */
    val cacheHitRate: Float
        get() {
            val prompt = inputTokens + cacheReadTokens
            return if (prompt <= 0L) 0f else (cacheReadTokens.toFloat() / prompt.toFloat()).coerceIn(0f, 1f)
        }
}

@Immutable
data class Capabilities(
    val send: Boolean = true,
    val approve: Boolean = true,
    val cancel: Boolean = true,
    val upload: Boolean = false,
)

@Immutable
data class Agent(
    val id: String = "",
    val source: String = "mock",
    val title: String = "",
    val cwd: String? = null,
    val status: AgentStatus = AgentStatus.IDLE,
    val currentTask: TaskProgress? = null,
    val pending: List<Pending> = emptyList(),
    val lastOutput: LastOutput? = null,
    /** 最近一轮用户指令（来自 DSH turnOutline），用于「最近对话」卡片。 */
    val lastUserInput: String? = null,
    /** 会话总轮次数（DSH sessionStats.turns），用于对话轮次选择器。 */
    val turnCount: Int = 0,
    /** 不可用原因（如旧版会话待迁移），与「最近输出」区分。 */
    val unavailableReason: String? = null,
    val usage: Usage? = null,
    val capabilities: Capabilities = Capabilities(),
    val updatedAt: Long = 0L,
) {
    val sourceLabel: String
        get() = when (source) {
            "dsh" -> "DSH"
            "claude-code" -> "Claude Code"
            "codex" -> "Codex"
            "mock" -> "Mock"
            else -> source
        }
}

@Immutable
data class Profile(
    val name: String = "",
    val contactMasked: String = "",
)

@Immutable
data class Balance(
    val currency: String = "CNY",
    val amount: Double = 0.0,
)

@Immutable
data class BonusWallet(
    val currency: String = "CNY",
    val amount: Double = 0.0,
    val expiresAt: Long = 0L,
)

@Immutable
data class UsageToday(
    val inputTokens: Long = 0L,
    val outputTokens: Long = 0L,
    val cacheReadTokens: Long = 0L,
    val sessions: Int = 0,
    val cost: Double = 0.0,
    /** 无官方计价时为 null；桥可用余额差额给出估算。 */
    val costEstimate: Double? = null,
    val costAvailable: Boolean = false,
    val costNote: String? = null,
) {
    val totalTokens: Long get() = inputTokens + outputTokens
}

@Immutable
data class Account(
    val provider: String = "dsh",
    val profile: Profile? = null,
    val balance: List<Balance> = emptyList(),
    val bonusWallets: List<BonusWallet> = emptyList(),
    val usageToday: UsageToday = UsageToday(),
    val updatedAt: Long = 0L,
) {
    val cnyBalance: Double
        get() = balance.firstOrNull { it.currency == "CNY" }?.amount ?: 0.0

    val cnyBonus: Double
        get() = bonusWallets.filter { it.currency == "CNY" }.sumOf { it.amount }
}

@Immutable
data class ToastMessage(
    val level: String = "info",
    val text: String = "",
    /** 单调递增序号，保证相同文案的连续 toast 也能触发一次新的展示。 */
    val seq: Long = 0L,
)

@Immutable
data class ActionResult(
    val id: String = "",
    val action: String? = null,
    val ok: Boolean = true,
    val error: String? = null,
)

/** 桥推送的头显通知（Agent 完成 / 待处理 / 错误）。 */
@Immutable
data class AppNotification(
    val id: String = "",
    val kind: String = "agent_completed",
    val level: String = "info",
    val agentId: String? = null,
    val title: String = "",
    val body: String = "",
    val at: Long = 0L,
    val read: Boolean = false,
)

/** action 的中文名，用于「上次动作」与 action.result toast。 */
internal fun actionLabel(action: String?): String = when (action) {
    "send_message" -> "发送消息"
    "cancel" -> "停止任务"
    "approve" -> "批准"
    "reject" -> "拒绝"
    "answer" -> "回答"
    "new_task" -> "新建任务"
    "refresh" -> "刷新"
    null, "" -> "动作"
    else -> action
}

/** 全局不可变 UI 状态，由 AppStore 整体替换。 */
@Immutable
data class AppState(
    val agents: List<Agent> = emptyList(),
    val account: Account? = null,
    val selectedAgentId: String? = null,
    val connection: ConnectionStatus = ConnectionStatus.CONNECTING,
    val serverName: String = "",
    val serverVersion: String = "",
    val serverMode: String = "live",
    val lastToast: ToastMessage? = null,
    val lastActionResult: ActionResult? = null,
    val lastError: String? = null,
    val lastPongAt: Long = 0L,
    val updatedAt: Long = 0L,
    /** 首次启动引导页是否可见（由 Application 根据 SharedPreferences 初始化）。 */
    val showOnboarding: Boolean = false,
    /** 「连接电脑」（局域网发现 + 配对码）是否作为主窗页面显示。 */
    val showConnect: Boolean = false,
    /** 最近通知，最新在前；最多保留 20 条。 */
    val notifications: List<AppNotification> = emptyList(),
) {
    val unreadNotificationCount: Int
        get() = notifications.count { !it.read }

    /** 当前需要弹空间通知卡的最新一条。 */
    val latestNotification: AppNotification?
        get() = notifications.firstOrNull()
    /** 当前选中；由看板卡片点击 / 通知「查看」显式设置，冷启动为 null。 */
    val selectedAgent: Agent?
        get() = agents.firstOrNull { it.id == selectedAgentId }

    val pendingTotal: Int
        get() = agents.sumOf { it.pending.size }

    val unavailableCount: Int
        get() = agents.count { it.status.isUnavailable }
}
