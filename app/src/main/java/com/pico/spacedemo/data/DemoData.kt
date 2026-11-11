package com.pico.spacedemo.data

import android.os.Handler
import android.os.Looper
import com.pico.spacedemo.net.BridgeClient
import org.json.JSONObject

/**
 * 内置演示数据 + 本地演示循环。
 *
 * PC 桥不可用时，[com.pico.spacedemo.net.BridgeClient] 会调用 [startDemo]：
 * - 生成 DSH / Claude Code / Codex 三个 mock Agent；
 * - 每 2.5s 推进一轮状态（running → waiting_approval → done → idle）；
 * - 生成账户数据（余额 31.06 CNY、今日 token）；
 * - 动作调用在本地模拟成功并返回 action.result。
 *
 * 该对象只在主线程驱动（Handler + AppStore 已做线程切换）。
 */
object DemoData {

    private const val TICK_MS = 2_500L

    private const val DSH_ID = "dsh:demo-session-01"
    private const val CLAUDE_ID = "claude-code:demo-session-02"
    private const val CODEX_ID = "codex:demo-session-03"

    private val mainHandler = Handler(Looper.getMainLooper())

    private var running = false
    private var tick = 0
    private var stageIndex = intArrayOf(0, 1, 2)
    private var hold = intArrayOf(0, 3, 3)

    private data class Stage(
        val status: AgentStatus,
        val progress: Float,
        val output: String,
        val needsApproval: Boolean = false,
    )

    private val stages = listOf(
        Stage(AgentStatus.RUNNING, 0.25f, "正在读取仓库与任务上下文…"),
        Stage(
            status = AgentStatus.WAITING_APPROVAL,
            progress = 0.65f,
            output = "需要授权执行命令，等待确认。",
            needsApproval = true,
        ),
        Stage(AgentStatus.DONE, 1f, """
            ## 任务完成

            已修复 **3 个用例**，并补充了回归测试。

            - 修复登录接口的空 token 处理
            - 为 `AuthService` 增加单元测试
            - 更新 CHANGELOG

            | 文件 | 变更 | 状态 |
            | --- | --- | --- |
            | AuthService.kt | 空 token 校验 | 已完成 |
            | AuthServiceTest.kt | 新增 3 个用例 | 已完成 |
            | CHANGELOG.md | 补充条目 | 已完成 |

            > 说明：以上为演示数据，用于验证 Markdown 渲染。

            ```kotlin
            fun login(token: String): Boolean =
                token.isNotBlank() && repository.verify(token)
            ```
        """.trimIndent()),
        Stage(AgentStatus.IDLE, 1f, "空闲，等待下一条指令。"),
    )

    private val tickRunnable = object : Runnable {
        override fun run() {
            if (!running) return
            advance()
            if (running) mainHandler.postDelayed(this, TICK_MS)
        }
    }

    // region 生命周期

    /** 启动演示循环；若已启动则忽略。 */
    fun startDemo() {
        if (running) return
        running = true
        tick = 0
        stageIndex = intArrayOf(0, 1, 2)
        hold = intArrayOf(0, 3, 3)

        val now = System.currentTimeMillis()
        val agents = initialAgents(now)
        AppStore.applySnapshot(agents, demoAccount(now))
        AppStore.selectAgent(DSH_ID)
        AppStore.setConnection(ConnectionStatus.DEMO)

        mainHandler.removeCallbacks(tickRunnable)
        mainHandler.postDelayed(tickRunnable, TICK_MS)
    }

    /** 停止演示循环（切回真实桥时调用）。 */
    fun stopDemo() {
        running = false
        mainHandler.removeCallbacks(tickRunnable)
    }

    // endregion

    // region 动作

    /**
     * 处理来自 UI 的动作，模拟成功并回写 action.result。
     *
     * 动作成功后 [BridgeClient] 会自动 refresh；带 `source=auto` 的刷新只确认状态，
     * 不重置演示进度，避免刚点完「批准」就被重置回初始阶段。
     */
    fun handleAction(actionId: String, action: String, agentId: String?, payload: JSONObject?) {
        if (!running) startDemo()

        if (action == "refresh") {
            if (payload?.optString("source") == "auto") {
                AppStore.dispatch { it.copy(updatedAt = System.currentTimeMillis()) }
            } else {
                refresh()
            }
            BridgeClient.finishAction(actionId, true, null)
            return
        }

        val now = System.currentTimeMillis()
        val targetId = agentId
            ?: AppStore.state.selectedAgentId
            ?: AppStore.state.agents.firstOrNull()?.id
            ?: DSH_ID

        AppStore.dispatch { current ->
            val index = current.agents.indexOfFirst { it.id == targetId }
            if (index < 0) return@dispatch current

            val agent = current.agents[index]
            val updated = when (action) {
                "send_message" -> {
                    val text = payload?.optString("text").orEmpty().ifBlank { "继续" }
                    agent.copy(
                        status = AgentStatus.RUNNING,
                        pending = emptyList(),
                        currentTask = (agent.currentTask
                            ?: TaskProgress(id = "task-${agent.id}", title = text))
                            .copy(title = text, progress = 0.2f),
                        lastOutput = LastOutput("已收到指令：$text", now),
                        lastUserInput = text,
                        updatedAt = now,
                    )
                }

                "cancel" -> agent.copy(
                    status = AgentStatus.DONE,
                    pending = emptyList(),
                    currentTask = agent.currentTask?.copy(progress = 1f),
                    lastOutput = LastOutput("已取消当前任务。", now),
                    updatedAt = now,
                )

                "approve" -> agent.copy(
                    status = AgentStatus.RUNNING,
                    pending = emptyList(),
                    currentTask = agent.currentTask?.copy(progress = 0.8f),
                    lastOutput = LastOutput("已批准，继续执行…", now),
                    updatedAt = now,
                )

                "reject" -> agent.copy(
                    status = AgentStatus.DONE,
                    pending = emptyList(),
                    currentTask = agent.currentTask?.copy(progress = 1f),
                    lastOutput = LastOutput("已拒绝该操作。", now),
                    updatedAt = now,
                )

                "answer" -> agent.copy(
                    status = AgentStatus.RUNNING,
                    pending = emptyList(),
                    currentTask = agent.currentTask?.copy(progress = 0.5f),
                    lastOutput = LastOutput("已提交回答，继续执行…", now),
                    updatedAt = now,
                )

                "new_task" -> {
                    val text = payload?.optString("text").orEmpty().ifBlank { "新任务" }
                    agent.copy(
                        status = AgentStatus.RUNNING,
                        pending = emptyList(),
                        currentTask = TaskProgress(id = "task-${now}", title = text, progress = 0.05f),
                        lastOutput = LastOutput("已创建任务：$text", now),
                        updatedAt = now,
                    )
                }

                else -> agent.copy(
                    lastOutput = LastOutput("已执行动作：$action", now),
                    updatedAt = now,
                )
            }

            if (index < stageIndex.size) {
                stageIndex[index] = when (action) {
                    "send_message", "answer", "new_task" -> 0
                    // 下一 tick 推进到 DONE；批准后应看到完成结果，而不是再次待批准。
                    "approve" -> 1
                    "cancel", "reject" -> 2
                    else -> stageIndex[index]
                }
                if (stageIndex[index] >= stages.size) stageIndex[index] = 0
            }
            if (index < hold.size) hold[index] = 0

            current.copy(
                agents = current.agents.toMutableList().also { it[index] = updated },
                updatedAt = now,
            )
        }

        BridgeClient.finishAction(actionId, true, null)
    }

    /** 重置演示快照（对应协议里的 refresh）。 */
    fun refresh() {
        if (!running) {
            startDemo()
            return
        }
        tick = 0
        stageIndex = intArrayOf(0, 1, 2)
        hold = intArrayOf(0, 3, 3)
        val now = System.currentTimeMillis()
        AppStore.applySnapshot(initialAgents(now), demoAccount(now))
    }

    // endregion

    // region 演示循环

    private fun advance() {
        if (!running) return
        if (AppStore.state.connection != ConnectionStatus.DEMO) {
            stopDemo()
            return
        }

        tick++
        val now = System.currentTimeMillis()
        AppStore.dispatch { current ->
            if (current.connection != ConnectionStatus.DEMO) return@dispatch current
            val agents = current.agents.mapIndexed { index, agent ->
                if (index < hold.size && hold[index] > 0) {
                    // 待批准 / 已完成状态多停留几轮：给评审留出批准时间，也让 Markdown 输出可读。
                    hold[index]--
                    applyStage(agent, stages[stageIndex.getOrElse(index) { 0 }], now)
                } else {
                    if (index < stageIndex.size) {
                        stageIndex[index] = (stageIndex[index] + 1) % stages.size
                    }
                    val stage = stages[stageIndex.getOrElse(index) { index % stages.size }]
                    if (index < hold.size) {
                        hold[index] = when {
                            stage.needsApproval -> 3
                            stage.status == AgentStatus.DONE -> 3
                            else -> 0
                        }
                    }
                    applyStage(agent, stage, now)
                }
            }
            val account = current.account?.let {
                val today = it.usageToday
                it.copy(
                    usageToday = today.copy(
                        inputTokens = today.inputTokens + 900,
                        outputTokens = today.outputTokens + 240,
                        cost = today.cost + 0.01,
                    ),
                    updatedAt = now,
                )
            }
            current.copy(agents = agents, account = account, updatedAt = now)
        }
    }

    private fun applyStage(agent: Agent, stage: Stage, now: Long): Agent = agent.copy(
        status = stage.status,
        currentTask = (agent.currentTask ?: TaskProgress(id = "task-${agent.id}", title = "演示任务"))
            .copy(progress = stage.progress),
        pending = if (stage.needsApproval) {
            listOf(
                Pending(
                    id = "evt-${agent.id}-approval",
                    kind = "approval",
                    tool = "shell",
                    command = "npm test",
                    reason = "需要执行命令以继续任务",
                ),
            )
        } else {
            emptyList()
        },
        lastOutput = LastOutput(text = stage.output, at = now),
        updatedAt = now,
    )

    private fun initialAgents(now: Long): List<Agent> {
        val bases = listOf(
            Agent(
                id = DSH_ID,
                source = "dsh",
                title = "修复登录接口测试",
                cwd = "D:\\work\\pico-space-2026",
                currentTask = TaskProgress(id = "task-dsh-01", title = "运行测试套件", progress = 0.42f),
                lastOutput = LastOutput("已定位失败用例：登录 token 刷新竞态", now - 40_000L),
                lastUserInput = "请修复登录接口的空 token 处理，并补充回归测试。",
                usage = Usage(
                    inputTokens = 128_400,
                    outputTokens = 32_100,
                    cacheReadTokens = 96_000,
                    contextUsed = 86_400,
                    contextWindow = 128_000,
                    cost = 0.42,
                ),
                updatedAt = now,
            ),
            Agent(
                id = CLAUDE_ID,
                source = "claude-code",
                title = "重构账户设置页组件",
                cwd = "D:\\work\\pico-space-2026\\app",
                currentTask = TaskProgress(id = "task-claude-02", title = "批量重命名与 lint 修复", progress = 0.6f),
                lastOutput = LastOutput("已完成组件拆分，等待确认 lint 自动修复", now - 70_000L),
                lastUserInput = "重构账户设置页组件，拆分为更小的可复用组件。",
                usage = Usage(
                    inputTokens = 210_800,
                    outputTokens = 54_600,
                    cacheReadTokens = 150_000,
                    contextUsed = 48_000,
                    contextWindow = 200_000,
                    cost = 0.68,
                ),
                updatedAt = now,
            ),
            Agent(
                id = CODEX_ID,
                source = "codex",
                title = "生成 Release 构建脚本",
                cwd = "D:\\work\\pico-space-2026\\scripts",
                currentTask = TaskProgress(id = "task-codex-03", title = "编写 gradle 发布任务", progress = 0.18f),
                lastOutput = LastOutput("已生成 build-release.sh 初稿", now - 110_000L),
                lastUserInput = "生成 Release 构建脚本，包含签名与产物输出。",
                usage = Usage(
                    inputTokens = 64_200,
                    outputTokens = 18_900,
                    cacheReadTokens = 40_000,
                    contextUsed = 32_000,
                    contextWindow = 128_000,
                    cost = 0.21,
                ),
                updatedAt = now,
            ),
        )

        return bases.mapIndexed { index, agent ->
            val stage = stages[stageIndex.getOrElse(index) { index % stages.size }]
            applyStage(agent, stage, now)
        }
    }

    private fun demoAccount(now: Long): Account = Account(
        provider = "dsh",
        profile = Profile(name = "LZJ", contactMasked = "135******36"),
        balance = listOf(Balance(currency = "CNY", amount = 31.06)),
        bonusWallets = listOf(
            BonusWallet(
                currency = "CNY",
                amount = 5.00,
                expiresAt = now + 7L * 24L * 60L * 60L * 1000L,
            ),
        ),
        usageToday = UsageToday(
            inputTokens = 1_284_300,
            outputTokens = 356_800,
            cacheReadTokens = 2_386_000,
            sessions = 3,
            cost = 0.86,
            costAvailable = true,
        ),
        updatedAt = now,
    )

    // endregion
}
