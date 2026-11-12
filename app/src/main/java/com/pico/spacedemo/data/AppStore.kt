package com.pico.spacedemo.data

import android.os.Handler
import android.os.Looper
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue

/**
 * 全局状态单例。
 *
 * - Compose 状态用不可变 [AppState] 整体替换，避免原地修改集合。
 * - 所有写入都会合并到一次提交，最多 5Hz（200ms 一次），对应协议文档 §7 的刷新约束。
 * - 可从任意线程调用 [dispatch]，内部统一切回主线程。
 */
object AppStore {

    private const val FLUSH_INTERVAL_MS = 200L

    private val mainHandler = Handler(Looper.getMainLooper())

    /** UI 只读状态。 */
    var state: AppState by mutableStateOf(AppState())
        private set

    private var staged: AppState? = null
    private var flushScheduled = false

    /** toast 序号只在主线程递增，用于让连续相同文案也能重新展示。 */
    private var toastSequence = 0L

    private val flushRunnable = Runnable { flushNow() }

    /** 提交一次状态变更；高频调用会被合并。 */
    fun dispatch(reducer: (AppState) -> AppState) {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            stage(reducer)
        } else {
            mainHandler.post { stage(reducer) }
        }
    }

    private fun stage(reducer: (AppState) -> AppState) {
        staged = reducer(staged ?: state)
        if (!flushScheduled) {
            flushScheduled = true
            mainHandler.postDelayed(flushRunnable, FLUSH_INTERVAL_MS)
        }
    }

    private fun flushNow() {
        flushScheduled = false
        val next = staged ?: return
        staged = null
        state = next
    }

    // region 连接 / 协议事件

    fun setConnection(status: ConnectionStatus) = dispatch { it.copy(connection = status) }

    /** 首次引导页显隐；只在 Application 启动与引导按钮点击时调用。 */
    fun setOnboardingVisible(visible: Boolean) = dispatch {
        it.copy(showOnboarding = visible, updatedAt = System.currentTimeMillis())
    }

    /** 「连接电脑」页面显隐；作为主窗页面展示，避免新窗口被摆到视野外。 */
    fun setConnectVisible(visible: Boolean) = dispatch {
        it.copy(showConnect = visible, updatedAt = System.currentTimeMillis())
    }

    fun applyHello(
        serverName: String,
        serverVersion: String,
        mode: String,
        agents: List<Agent>?,
    ) = dispatch { current ->
        current.copy(
            connection = ConnectionStatus.CONNECTED,
            serverName = serverName.ifBlank { "spatial-bridge" },
            serverVersion = serverVersion,
            serverMode = mode.ifBlank { "live" },
            agents = agents ?: current.agents,
            lastError = null,
            updatedAt = System.currentTimeMillis(),
        )
    }

    fun applySnapshot(agents: List<Agent>, account: Account?) = dispatch { current ->
        current.copy(
            agents = agents,
            account = account ?: current.account,
            selectedAgentId = selectionFor(agents, current.selectedAgentId),
            updatedAt = System.currentTimeMillis(),
        )
    }

    /**
     * 选择优先级：新的待审批/待回答 Agent 优先浮到主窗（注意力路由），
     * 否则保持用户当前选择；没有选择时落到第一个可用 Agent。
     */
    private fun selectionFor(agents: List<Agent>, currentId: String?): String? {
        val current = agents.firstOrNull { it.id == currentId }
        val pendingAgent = agents
            .filter { it.pending.isNotEmpty() && !it.status.isUnavailable }
            .minByOrNull { if (it.status == AgentStatus.WAITING_APPROVAL) 0 else 1 }
        return when {
            pendingAgent != null && current?.pending.isNullOrEmpty() -> pendingAgent.id
            current != null -> current.id
            else -> agents.firstOrNull { !it.status.isUnavailable }?.id
        }
    }

    /**
     * 清空内置演示快照，避免真实连接建立后 mock Agent / 演示账户残留。
     * 随后到达的 hello/snapshot 会在干净状态上整体覆盖。
     */
    fun clearDemoSnapshot() = dispatch { current ->
        current.copy(
            agents = emptyList(),
            account = null,
            selectedAgentId = null,
            notifications = emptyList(),
            updatedAt = System.currentTimeMillis(),
        )
    }

    fun upsertAgent(agent: Agent) = dispatch { current ->
        val index = current.agents.indexOfFirst { it.id == agent.id }
        val agents = if (index >= 0) {
            current.agents.toMutableList().also { it[index] = agent }
        } else {
            current.agents + agent
        }
        current.copy(
            agents = agents,
            selectedAgentId = selectionFor(agents, current.selectedAgentId),
            updatedAt = System.currentTimeMillis(),
        )
    }

    fun removeAgent(agentId: String) = dispatch { current ->
        current.copy(
            agents = current.agents.filterNot { it.id == agentId },
            selectedAgentId = current.selectedAgentId?.takeIf { it != agentId },
            updatedAt = System.currentTimeMillis(),
        )
    }

    fun applyAccount(account: Account) = dispatch {
        it.copy(account = account, updatedAt = System.currentTimeMillis())
    }

    fun showToast(level: String, text: String) = dispatch {
        it.copy(
            lastToast = ToastMessage(level = level, text = text, seq = ++toastSequence),
            updatedAt = System.currentTimeMillis(),
        )
    }

    /** 收到桥通知：按 id 去重，最多保留 20 条，最新在前。 */
    fun addNotification(notification: AppNotification) = dispatch { current ->
        if (notification.id.isBlank()) return@dispatch current
        if (current.notifications.any { it.id == notification.id }) return@dispatch current
        current.copy(
            notifications = (listOf(notification) + current.notifications).take(20),
            updatedAt = System.currentTimeMillis(),
        )
    }

    fun markNotificationRead(id: String) = dispatch { current ->
        current.copy(
            notifications = current.notifications.map {
                if (it.id == id) it.copy(read = true) else it
            },
            updatedAt = System.currentTimeMillis(),
        )
    }

    fun markAllNotificationsRead() = dispatch { current ->
        current.copy(
            notifications = current.notifications.map { it.copy(read = true) },
            updatedAt = System.currentTimeMillis(),
        )
    }

    /**
     * action.result 到达：更新「上次动作」，同时 toast 成功/失败原因。
     * 成功后的自动 refresh 由 [com.pico.spacedemo.net.BridgeClient] 负责。
     */
    fun applyActionResult(
        id: String,
        action: String? = null,
        ok: Boolean,
        error: String? = null,
    ) = dispatch {
        val label = actionLabel(action)
        val toastText = when {
            ok -> if (action == null) "动作成功" else "「$label」成功"
            action == null -> "动作失败：${error?.takeIf { it.isNotBlank() } ?: "未知错误"}"
            else -> "「$label」失败：${error?.takeIf { it.isNotBlank() } ?: "未知错误"}"
        }
        it.copy(
            lastActionResult = ActionResult(id = id, action = action, ok = ok, error = error),
            lastToast = ToastMessage(
                level = if (ok) "success" else "error",
                text = toastText,
                seq = ++toastSequence,
            ),
            updatedAt = System.currentTimeMillis(),
        )
    }

    fun setError(message: String?) = dispatch {
        it.copy(lastError = message, updatedAt = System.currentTimeMillis())
    }

    fun applyPong(at: Long) = dispatch { it.copy(lastPongAt = at) }

    // endregion

    // region 本地交互

    fun selectAgent(agentId: String) = dispatch {
        it.copy(selectedAgentId = agentId, updatedAt = System.currentTimeMillis())
    }

    // endregion
}
