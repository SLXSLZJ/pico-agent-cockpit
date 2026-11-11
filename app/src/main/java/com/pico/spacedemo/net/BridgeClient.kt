package com.pico.spacedemo.net

import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import com.pico.spacedemo.data.AppStore
import com.pico.spacedemo.data.ConnectionStatus
import com.pico.spacedemo.data.DemoData
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject
import java.util.UUID
import java.util.concurrent.TimeUnit

/**
 * Spatial Bridge WebSocket 客户端（单例）。
 *
 * 职责：
 * - 连接 [BridgeConfig.WS_URL]，解析服务端帧（解析逻辑复用 [Protocol]）。
 * - 断线按 [BridgeConfig.RECONNECT_BASE_MS] 指数退避重连。
 * - 连接失败 [BridgeConfig.DEMO_FALLBACK_MS] 后自动进入内置演示模式（[DemoData]）。
 * - 每 20s 发送 ping；每 15s 检查，连接中 45s 收不到任何服务端帧则主动断开重连。
 * - hello/snapshot 到达后停止 DemoData 并清空 mock 快照，确保 live 数据覆盖。
 * - 提供 [sendAction] / [refresh] 给 UI 调用。
 *
 * [connect] 幂等：应用只在 SpatialApplication.onCreate 调一次。
 */
object BridgeClient {

    private const val TAG = "BridgeClient"
    private const val PING_INTERVAL_MS = 20_000L
    private const val MAX_BACKOFF_SHIFT = 4

    /** 链路健康检查周期；[FRAME_TIMEOUT_MS] 内没有收到任何服务端帧即主动断开重连。 */
    private const val WATCHDOG_INTERVAL_MS = 15_000L
    private const val FRAME_TIMEOUT_MS = 45_000L

    private val mainHandler = Handler(Looper.getMainLooper())

    private val httpClient: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .connectTimeout(BridgeConfig.CONNECT_TIMEOUT_SECONDS, TimeUnit.SECONDS)
            .readTimeout(0, TimeUnit.MILLISECONDS)
            .retryOnConnectionFailure(true)
            .build()
    }

    private var socket: WebSocket? = null
    private var started = false
    private var reconnectAttempt = 0
    private var fallbackToken = 0
    private var fallbackPending = false

    @Volatile
    private var connected = false

    @Volatile
    private var demoActive = false

    @Volatile
    private var generation = 0

    /** 最近一次收到服务端任意帧的单调时钟（[SystemClock.elapsedRealtime]）。 */
    @Volatile
    private var lastFrameAt = 0L

    private val pingRunnable = object : Runnable {
        override fun run() {
            val current = socket
            if (connected && current != null) {
                current.send(Protocol.pingJson(System.currentTimeMillis()))
                mainHandler.postDelayed(this, PING_INTERVAL_MS)
            }
        }
    }

    private val reconnectRunnable = Runnable { openSocket() }

    /**
     * 45s 无帧看门狗：半开连接（TCP 还在但服务端已不响应）不会触发 OkHttp 的 onFailure，
     * 必须由客户端主动 cancel，让 onFailure → onDisconnected → 重连链路跑起来。
     */
    private val watchdogRunnable = object : Runnable {
        override fun run() {
            val current = socket
            if (connected && current != null && lastFrameAt > 0L) {
                val idleFor = SystemClock.elapsedRealtime() - lastFrameAt
                if (idleFor >= FRAME_TIMEOUT_MS) {
                    Log.w(TAG, "no frame for ${idleFor}ms, cancelling socket to force reconnect")
                    // 先刷新时间戳，避免下一次检查重复 cancel。
                    lastFrameAt = SystemClock.elapsedRealtime()
                    current.cancel()
                }
            }
            if (started) mainHandler.postDelayed(this, WATCHDOG_INTERVAL_MS)
        }
    }

    /** 启动连接；重复调用无副作用。 */
    @Synchronized
    fun connect() {
        if (started) return
        started = true
        AppStore.setConnection(ConnectionStatus.CONNECTING)
        scheduleDemoFallback()
        mainHandler.removeCallbacks(watchdogRunnable)
        mainHandler.postDelayed(watchdogRunnable, WATCHDOG_INTERVAL_MS)
        openSocket()
    }

    /** 重新拉取会话列表（演示模式下刷新本地演示数据）。 */
    fun refresh() {
        sendAction("refresh")
    }

    /**
     * 发送 action 帧（协议 §2）。
     *
     * @return 本次动作 id，便于和服务端 action.result 对齐。
     */
    fun sendAction(action: String, agentId: String? = null, payload: JSONObject? = null): String {
        val id = UUID.randomUUID().toString()

        if (demoActive || !connected) {
            if (!demoActive) enterDemoIfNeeded()
            DemoData.handleAction(id, action, agentId, payload)
            return id
        }

        val current = socket
        if (current == null) {
            AppStore.applyActionResult(id, false, "WebSocket 不可用")
            return id
        }
        val sent = current.send(Protocol.actionJson(id, action, agentId, payload))
        if (!sent) {
            AppStore.applyActionResult(id, false, "动作发送失败")
        }
        return id
    }

    // region 连接生命周期

    private fun openSocket() {
        if (connected) return
        val gen = ++generation
        val request = Request.Builder().url(BridgeConfig.WS_URL).build()
        socket = httpClient.newWebSocket(request, createListener(gen))
    }

    private fun createListener(gen: Int): WebSocketListener = object : WebSocketListener() {

        override fun onOpen(webSocket: WebSocket, response: Response) {
            mainHandler.post {
                if (gen != generation) {
                    webSocket.close(1000, "stale connection")
                } else {
                    onConnected(webSocket)
                }
            }
        }

        override fun onMessage(webSocket: WebSocket, text: String) {
            if (gen != generation) return
            // 任何服务端帧都算链路存活；45s 无帧由看门狗主动断开并重连。
            lastFrameAt = SystemClock.elapsedRealtime()
            mainHandler.post {
                if (gen != generation) return@post
                // hello/snapshot 是全量 live 状态：先停掉演示循环并清空 mock 快照，
                // 保证随后的 live 数据在干净状态上覆盖，不会与演示数据混合。
                if (demoActive && Protocol.isLiveStateFrame(text)) {
                    stopDemo(clearData = true)
                }
                Protocol.handleFrame(text)
                markConnected()
            }
        }

        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
            webSocket.close(1000, null)
        }

        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
            mainHandler.post {
                if (gen == generation) onDisconnected("连接已关闭（$code）")
            }
        }

        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
            mainHandler.post {
                if (gen == generation) onDisconnected(t.message ?: "WebSocket 连接失败")
            }
        }
    }

    private fun onConnected(webSocket: WebSocket) {
        socket = webSocket
        connected = true
        lastFrameAt = SystemClock.elapsedRealtime()
        reconnectAttempt = 0
        fallbackToken++
        fallbackPending = false
        mainHandler.removeCallbacks(reconnectRunnable)

        // 连上后立即停演示循环；mock 快照等 hello/snapshot 到达时再清，
        // 避免握手失败时看板先闪成空白。
        stopDemo(clearData = false)

        AppStore.setConnection(ConnectionStatus.CONNECTED)
        AppStore.setError(null)
        webSocket.send(Protocol.helloJson())

        mainHandler.removeCallbacks(pingRunnable)
        mainHandler.postDelayed(pingRunnable, PING_INTERVAL_MS)
        Log.i(TAG, "connected to ${BridgeConfig.WS_URL}")
    }

    /** 只要收到任意合法帧就认为链路可用（兼容服务端未发 hello 的情况）。 */
    private fun markConnected() {
        if (connected) return
        connected = true
        lastFrameAt = SystemClock.elapsedRealtime()
        fallbackToken++
        fallbackPending = false
        stopDemo(clearData = false)
        AppStore.setConnection(ConnectionStatus.CONNECTED)
    }

    /** 停掉演示循环；[clearData] 为 true 时连同 mock 快照一起清空，交给 live 帧全量覆盖。 */
    private fun stopDemo(clearData: Boolean) {
        if (!demoActive) return
        demoActive = false
        fallbackToken++
        fallbackPending = false
        DemoData.stopDemo()
        if (clearData) AppStore.clearDemoSnapshot()
    }

    private fun onDisconnected(reason: String) {
        mainHandler.removeCallbacks(pingRunnable)
        connected = false
        socket = null
        lastFrameAt = 0L

        if (demoActive) {
            AppStore.setError(null)
        } else {
            AppStore.setConnection(ConnectionStatus.ERROR)
            AppStore.setError(reason)
            scheduleDemoFallback()
        }
        scheduleReconnect()
    }

    private fun scheduleReconnect() {
        val shift = reconnectAttempt.coerceAtMost(MAX_BACKOFF_SHIFT)
        reconnectAttempt++
        val delay = (BridgeConfig.RECONNECT_BASE_MS shl shift)
            .coerceAtMost(BridgeConfig.RECONNECT_MAX_MS)
        mainHandler.removeCallbacks(reconnectRunnable)
        mainHandler.postDelayed(reconnectRunnable, delay)
    }

    private fun scheduleDemoFallback() {
        // 一轮断线里只排一次；重连失败不重置这 10 秒，保证能按预期进入演示模式。
        if (fallbackPending || demoActive || connected) return
        fallbackPending = true
        val token = ++fallbackToken
        mainHandler.postDelayed({
            fallbackPending = false
            if (token == fallbackToken) enterDemoIfNeeded()
        }, BridgeConfig.DEMO_FALLBACK_MS)
    }

    private fun enterDemoIfNeeded() {
        if (connected || demoActive) return
        demoActive = true
        AppStore.setConnection(ConnectionStatus.DEMO)
        AppStore.setError(null)
        DemoData.startDemo()
        AppStore.showToast("info", "未连接到 PC 桥，已进入内置演示模式")
        Log.i(TAG, "entered built-in demo mode")
    }

    // endregion
}
