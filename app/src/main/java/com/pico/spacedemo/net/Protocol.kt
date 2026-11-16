package com.pico.spacedemo.net

import com.pico.spacedemo.data.Account
import com.pico.spacedemo.data.Agent
import com.pico.spacedemo.data.AgentStatus
import com.pico.spacedemo.data.AppStore
import com.pico.spacedemo.data.AppNotification
import com.pico.spacedemo.data.Balance
import com.pico.spacedemo.data.BonusWallet
import com.pico.spacedemo.data.Capabilities
import com.pico.spacedemo.data.LastOutput
import com.pico.spacedemo.data.Pending
import com.pico.spacedemo.data.Profile
import com.pico.spacedemo.data.Question
import com.pico.spacedemo.data.QuestionOption
import com.pico.spacedemo.data.TaskProgress
import com.pico.spacedemo.data.Usage
import com.pico.spacedemo.data.UsageToday
import org.json.JSONArray
import org.json.JSONObject

/**
 * Spatial Bridge 协议 v0 的编解码（严格对齐 docs/spatial-bridge-protocol.md）。
 *
 * 所有帧都是 JSON 文本，顶层必须有 `type`；未知 type 直接忽略，保证向前兼容。
 */
object Protocol {

    const val VERSION: Int = 1

    private const val CLIENT_NAME = "agent-cockpit"
    private const val CLIENT_VERSION = "0.1.0"

    // region 客户端 → 服务端

    fun helloJson(): String = JSONObject()
        .put("type", "hello")
        .put("client", JSONObject().put("name", CLIENT_NAME).put("version", CLIENT_VERSION))
        .put("protocol", VERSION)
        .toString()

    fun pingJson(at: Long): String = JSONObject()
        .put("type", "ping")
        .put("at", at)
        .toString()

    fun actionJson(id: String, action: String, agentId: String?, payload: JSONObject?): String =
        JSONObject()
            .put("type", "action")
            .put("id", id)
            .put("action", action)
            .apply {
                if (!agentId.isNullOrBlank()) put("agentId", agentId)
                if (payload != null) put("payload", payload)
            }
            .toString()

    // endregion

    // region 服务端 → 客户端

    /** hello / snapshot 会全量覆盖 Agent 列表，用于连接成功后清掉演示快照。 */
    fun isLiveStateFrame(raw: String): Boolean = try {
        when (JSONObject(raw).optString("type")) {
            "hello", "snapshot" -> true
            else -> false
        }
    } catch (_: Exception) {
        false
    }

    fun handleFrame(raw: String) {
        val json = try {
            JSONObject(raw)
        } catch (_: Exception) {
            return
        }
        when (json.optString("type")) {
            "hello" -> {
                val server = json.optJSONObject("server")
                AppStore.applyHello(
                    serverName = server?.optString("name").orEmpty(),
                    serverVersion = server?.optString("version").orEmpty(),
                    mode = json.optString("mode", "live"),
                    agents = json.optJSONArray("agents")?.let(::parseAgents),
                )
            }

            "snapshot" -> AppStore.applySnapshot(
                agents = parseAgents(json.optJSONArray("agents")),
                account = json.optJSONObject("account")?.let(::parseAccount),
            )

            "agent.updated" -> json.optJSONObject("agent")?.let { AppStore.upsertAgent(parseAgent(it)) }

            "agent.removed" -> json.textOrNull("agentId")?.let(AppStore::removeAgent)

            "account.updated" -> json.optJSONObject("account")?.let(::parseAccount)
                ?.let { AppStore.applyAccount(it) }

            "toast" -> AppStore.showToast(
                level = json.optString("level", "info"),
                text = json.optString("text"),
            )

            "notification" -> AppStore.addNotification(
                AppNotification(
                    id = json.optString("id"),
                    kind = json.optString("kind", "agent_completed"),
                    level = json.optString("level", "info"),
                    agentId = json.textOrNull("agentId"),
                    title = json.optString("title", "Agent"),
                    body = json.optString("body"),
                    at = json.optLong("at", System.currentTimeMillis()),
                ),
            )

            "pong" -> AppStore.applyPong(json.optLong("at", System.currentTimeMillis()))

            "action.result" -> BridgeClient.finishAction(
                id = json.optString("id"),
                ok = json.optBoolean("ok", false),
                error = json.textOrNull("error"),
            )
        }
    }

    // endregion

    // region 解析

    fun parseAgents(array: JSONArray?): List<Agent> = array.mapObjects(::parseAgent)

    private fun parseAgent(json: JSONObject): Agent {
        val caps = json.optJSONObject("capabilities")
        return Agent(
            id = json.optString("id"),
            source = json.optString("source", "mock"),
            title = json.optString("title"),
            cwd = json.textOrNull("cwd"),
            status = AgentStatus.fromWire(json.textOrNull("status")),
            currentTask = json.optJSONObject("currentTask")?.let(::parseTask),
            pending = json.optJSONArray("pending").mapObjects(::parsePending),
            lastOutput = json.optJSONObject("lastOutput")?.let {
                LastOutput(text = it.optString("text"), at = it.optLong("at"))
            },
            lastUserInput = json.textOrNull("lastUserInput"),
            turnCount = json.optInt("turnCount"),
            unavailableReason = json.textOrNull("unavailableReason"),
            usage = json.optJSONObject("usage")?.let(::parseUsage),
            capabilities = Capabilities(
                send = caps?.optBoolean("send", true) ?: true,
                approve = caps?.optBoolean("approve", true) ?: true,
                cancel = caps?.optBoolean("cancel", true) ?: true,
                upload = caps?.optBoolean("upload", false) ?: false,
            ),
            updatedAt = json.optLong("updatedAt"),
        )
    }

    private fun parseTask(json: JSONObject): TaskProgress = TaskProgress(
        id = json.optString("id"),
        title = json.optString("title"),
        progress = json.optDouble("progress", 0.0).toFloat().coerceIn(0f, 1f),
    )

    private fun parsePending(json: JSONObject): Pending = Pending(
        id = json.optString("id"),
        kind = json.optString("kind", "approval"),
        tool = json.textOrNull("tool"),
        command = json.textOrNull("command"),
        reason = json.textOrNull("reason"),
        questions = json.optJSONArray("questions").mapObjects(::parseQuestion),
    )

    private fun parseQuestion(json: JSONObject): Question = Question(
        id = json.optString("id"),
        header = json.optString("header"),
        options = json.optJSONArray("options").mapObjects {
            QuestionOption(label = it.optString("label"))
        },
        multiSelect = json.optBoolean("multiSelect", false),
    )

    private fun parseUsage(json: JSONObject): Usage = Usage(
        inputTokens = json.optLong("inputTokens"),
        outputTokens = json.optLong("outputTokens"),
        cacheReadTokens = json.optLong("cacheReadTokens"),
        cacheWriteTokens = json.optLong("cacheWriteTokens"),
        lastInputTokens = json.optLong("lastInputTokens"),
        lastOutputTokens = json.optLong("lastOutputTokens"),
        lastCacheReadTokens = json.optLong("lastCacheReadTokens"),
        lastCacheWriteTokens = json.optLong("lastCacheWriteTokens"),
        contextUsed = json.optLong("contextUsed"),
        contextWindow = json.optLong("contextWindow"),
        cost = json.optDouble("cost", 0.0),
        costCurrency = if (json.has("costCurrency") && !json.isNull("costCurrency")) {
            json.optString("costCurrency", "CNY")
        } else {
            "CNY"
        },
        costNote = json.textOrNull("costNote"),
        model = json.textOrNull("model"),
    )

    private fun parseAccount(json: JSONObject): Account = Account(
        provider = json.optString("provider", "dsh"),
        profile = json.optJSONObject("profile")?.let {
            Profile(name = it.optString("name"), contactMasked = it.optString("contactMasked"))
        },
        balance = json.optJSONArray("balance").mapObjects {
            Balance(currency = it.optString("currency", "CNY"), amount = it.optDouble("amount", 0.0))
        },
        bonusWallets = json.optJSONArray("bonusWallets").mapObjects {
            BonusWallet(
                currency = it.optString("currency", "CNY"),
                amount = it.optDouble("amount", 0.0),
                expiresAt = it.optLong("expiresAt"),
            )
        },
        usageToday = json.optJSONObject("usageToday")?.let {
            UsageToday(
                inputTokens = it.optLong("inputTokens"),
                outputTokens = it.optLong("outputTokens"),
                cacheReadTokens = it.optLong("cacheReadTokens"),
                sessions = it.optInt("sessions"),
                cost = it.optDouble("cost", 0.0),
                costEstimate = if (!it.has("costEstimate") || it.isNull("costEstimate")) null else it.optDouble("costEstimate"),
                costAvailable = it.optBoolean("costAvailable", false),
                costNote = it.textOrNull("costNote"),
            )
        } ?: UsageToday(),
        updatedAt = json.optLong("updatedAt"),
    )

    // endregion

    // region JSON 扩展

    private fun JSONObject.textOrNull(key: String): String? =
        if (!has(key) || isNull(key)) null else optString(key).takeIf { it.isNotEmpty() }

    private inline fun <T> JSONArray?.mapObjects(transform: (JSONObject) -> T): List<T> {
        if (this == null || length() == 0) return emptyList()
        val result = ArrayList<T>(length())
        for (index in 0 until length()) {
            optJSONObject(index)?.let { result.add(transform(it)) }
        }
        return result
    }

    // endregion
}
