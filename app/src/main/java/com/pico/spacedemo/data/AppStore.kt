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
            selectedAgentId = current.selectedAgentId?.takeIf { id -> agents.any { it.id == id } },
            updatedAt = System.currentTimeMillis(),
        )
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
        current.copy(agents = agents, updatedAt = System.currentTimeMillis())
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
            lastToast = ToastMessage(level = level, text = text),
            updatedAt = System.currentTimeMillis(),
        )
    }

    fun applyActionResult(id: String, ok: Boolean, error: String?) = dispatch {
        it.copy(
            lastActionResult = ActionResult(id = id, ok = ok, error = error),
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
