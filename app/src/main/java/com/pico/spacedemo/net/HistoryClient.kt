package com.pico.spacedemo.net

import android.os.Handler
import android.os.Looper
import android.util.Log
import okhttp3.HttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import java.io.IOException
import java.util.concurrent.TimeUnit

/**
 * 会话历史翻页客户端。
 *
 * 桥端 `GET /history?token=...&agentId=...&offset=N` 从 DSH `session/page` 读取
 * 一整轮「用户指令 + Agent 输出」（offset=1 = 上一轮，2 = 再上一轮…）。
 * 与 WebSocket 推送分离：只在用户点「上一轮」时按需加载一套对话。
 */
object HistoryClient {

    private const val TAG = "HistoryClient"

    private val mainHandler = Handler(Looper.getMainLooper())

    private val httpClient: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .connectTimeout(4, TimeUnit.SECONDS)
            .readTimeout(35, TimeUnit.SECONDS)
            .callTimeout(45, TimeUnit.SECONDS)
            .retryOnConnectionFailure(false)
            .build()
    }

    /** 一整轮对话。 */
    data class HistoryTurn(
        val turn: Int,
        val prompt: String,
        val response: String,
        val at: Long?,
    )

    /** 翻页结果；hasMore=false 表示已到最早一轮。 */
    data class HistoryPage(
        val turn: HistoryTurn?,
        val total: Int,
        val hasMore: Boolean,
        val offset: Int,
        /** 桥端已从会话日志加载的轮次（滑轨上「已加载」态用）。 */
        val loadedTurns: Set<Int> = emptySet(),
    )

    /**
     * @param agentId 形如 dsh:session-xxxx
     * @param offset  1 = 上一轮，2 = 再上一轮…
     */
    fun fetch(
        agentId: String,
        offset: Int,
        onSuccess: (HistoryPage) -> Unit,
        onError: (String) -> Unit,
    ) {
        val url = try {
            HttpUrl.Builder()
                .scheme("http")
                .host(BridgeConfig.host)
                .port(BridgeConfig.port)
                .addPathSegment("history")
                .addQueryParameter("token", BridgeConfig.token)
                .addQueryParameter("agentId", agentId)
                .addQueryParameter("offset", offset.toString())
                .build()
        } catch (error: IllegalArgumentException) {
            onError("历史对话地址不合法，请检查连接设置")
            return
        }
        val request = Request.Builder().url(url).get().build()
        httpClient.newCall(request).enqueue(object : okhttp3.Callback {
            override fun onFailure(call: okhttp3.Call, error: IOException) {
                Log.w(TAG, "history failed: ${error.message}")
                post { onError("读取历史对话失败：${error.message ?: "网络错误"}") }
            }

            override fun onResponse(call: okhttp3.Call, response: okhttp3.Response) {
                val code = response.code
                val text = runCatching { response.body?.string().orEmpty() }.getOrDefault("")
                val json = runCatching { JSONObject(text) }.getOrNull()
                if (code == 401) {
                    post { onError("设备 token 已失效，请到「设置 → 重新配对」") }
                    return
                }
                if (code == 404) {
                    post { onError("此来源不支持历史对话") }
                    return
                }
                if (!response.isSuccessful || json?.optBoolean("ok") != true) {
                    val message = json?.optString("message").orEmpty().ifBlank { "读取历史对话失败（HTTP $code）" }
                    post { onError(message) }
                    return
                }
                val turns = json.optJSONArray("turns")
                val first = turns?.optJSONObject(0)
                val turn = first?.let {
                    HistoryTurn(
                        turn = it.optInt("turn"),
                        prompt = it.optString("prompt"),
                        response = it.optString("response"),
                        at = if (it.has("at") && !it.isNull("at")) it.optLong("at") else null,
                    )
                }
                val loadedArray = json.optJSONArray("loadedTurns")
                val loadedTurns = buildSet {
                    if (loadedArray != null) {
                        for (index in 0 until loadedArray.length()) {
                            val value = loadedArray.optInt(index, 0)
                            if (value > 0) add(value)
                        }
                    }
                }
                post {
                    onSuccess(
                        HistoryPage(
                            turn = turn,
                            total = json.optInt("total"),
                            hasMore = json.optBoolean("hasMore"),
                            offset = json.optInt("offset", offset),
                            loadedTurns = loadedTurns,
                        ),
                    )
                }
            }
        })
    }

    private fun post(block: () -> Unit) = mainHandler.post(block)
}
