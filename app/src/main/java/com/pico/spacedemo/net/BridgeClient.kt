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
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit

/**
 * Spatial Bridge WebSocket 客户端（单例）。
 *
 * 职责：
 * - 连接 [BridgeConfig.wsUrl]，解析服务端帧（解析逻辑复用 [Protocol]）。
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

    /** 设置页触发重连后，用首条连接成功/失败 toast 反馈结果。 */
    private var reconnectToastPending = false

    /** 已发出、等待 action.result 的动作 id → action 名。 */
    private val pendingActions = ConcurrentHashMap<String, String>()

    /** 内部动作（如 action 成功后的自动 refresh）的 id；结果不覆盖用户可见反馈。 */
    private val silentActions = ConcurrentHashMap.newKeySet<String>()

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
        // 首次启动 / 用户选择了演示：先把内置数据亮出来，再在后台尝试连接真桥。
        // 连上后 hello/snapshot 会停掉演示并用 live 数据覆盖，避免空屏等待。
        if (BridgeConfig.shouldStartInDemo) {
            startDemoNow(notify = false)
        } else {
            AppStore.setConnection(ConnectionStatus.CONNECTING)
        }
        scheduleDemoFallback()
        mainHandler.removeCallbacks(watchdogRunnable)
        mainHandler.postDelayed(watchdogRunnable, WATCHDOG_INTERVAL_MS)
        openSocket()
    }

    /**
     * 立即进入内置演示（首次引导的「体验演示」按钮也走这里）。
     * 已连上真桥时不做任何事，避免把 live 数据替换成 mock。
     */
    @Synchronized
    fun startDemoNow(notify: Boolean = true) {
        if (connected || demoActive) return
        demoActive = true
        fallbackToken++
        fallbackPending = false
        AppStore.setConnection(ConnectionStatus.DEMO)
        AppStore.setError(null)
        DemoData.startDemo()
        if (notify) AppStore.showToast("info", "已进入演示模式，可随时在「设置」里连接电脑")
        Log.i(TAG, "entered built-in demo mode")
    }

    /**
     * 设置页保存后立即重连：关闭旧 socket、清掉退避/看门狗/演示状态，
     * 从 0 开始重新建连，无需等待下一次退避或 App 重启。
     */
    @Synchronized
    fun reconnect() {
        generation++
        mainHandler.removeCallbacks(pingRunnable)
        mainHandler.removeCallbacks(reconnectRunnable)
        mainHandler.removeCallbacks(watchdogRunnable)
        socket?.close(1000, "settings changed")
        socket = null
        connected = false
        started = false
        reconnectAttempt = 0
        fallbackToken++
        fallbackPending = false
        reconnectToastPending = true
        // 保留当前画面，避免重连的 10s 内变成空白；live 的 hello/snapshot 会全量覆盖。
        stopDemo(clearData = false)
        AppStore.setError(null)
        AppStore.setConnection(ConnectionStatus.CONNECTING)
        Log.i(TAG, "reconnect requested, target=${BridgeConfig.wsUrl}")
        connect()
    }

    /**
     * 重新拉取会话列表。
     *
     * @param auto true 表示动作成功后的内部刷新：演示循环不重置，
     *   且其 action.result 不覆盖用户可见的「上次动作」与 toast。
     */
    fun refresh(auto: Boolean = false) {
        val payload = if (auto) JSONObject().put("source", "auto") else null
        sendActionInternal(action = "refresh", payload = payload, silent = auto)
    }

    /**
     * 发送 action 帧（协议 §2）。
     *
     * @return 本次动作 id，便于和服务端 action.result 对齐。
     */
    fun sendAction(action: String, agentId: String? = null, payload: JSONObject? = null): String =
        sendActionInternal(action = action, agentId = agentId, payload = payload, silent = false)

    private fun sendActionInternal(
        action: String,
        agentId: String? = null,
        payload: JSONObject? = null,
        silent: Boolean = false,
    ): String {
        val id = UUID.randomUUID().toString()
        pendingActions[id] = action
        if (silent) silentActions.add(id)

        if (demoActive || !connected) {
            if (!demoActive) enterDemoIfNeeded()
            DemoData.handleAction(id, action, agentId, payload)
            return id
        }

        val current = socket
        if (current == null) {
            finishAction(id, false, "WebSocket 不可用")
            return id
        }
        val sent = current.send(Protocol.actionJson(id, action, agentId, payload))
        if (!sent) {
            finishAction(id, false, "动作发送失败")
        }
        return id
    }

    /**
     * action.result 的统一入口：更新「上次动作」、toast 成功/失败原因，
     * 成功后自动 refresh（refresh 自身除外，避免循环）。
     */
    fun finishAction(id: String, ok: Boolean, error: String?) {
        val action = pendingActions.remove(id)
        if (silentActions.remove(id)) return
        AppStore.applyActionResult(id = id, action = action, ok = ok, error = error)
        if (ok && action != null && action != "refresh") refresh(auto = true)
    }

    // region 连接生命周期

    private fun openSocket() {
        if (connected) return
        val gen = ++generation
        val request = Request.Builder().url(BridgeConfig.wsUrl).build()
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
        // 记住「连过真桥」，之后启动不再抢先进入演示。
        BridgeConfig.markLiveConnected()

        // 连上后立即停演示循环；mock 快照等 hello/snapshot 到达时再清，
        // 避免握手失败时看板先闪成空白。
        stopDemo(clearData = false)

        AppStore.setConnection(ConnectionStatus.CONNECTED)
        AppStore.setError(null)
        if (reconnectToastPending) {
            reconnectToastPending = false
            AppStore.showToast("success", "已连接到 PC 桥")
        }
        webSocket.send(Protocol.helloJson())

        mainHandler.removeCallbacks(pingRunnable)
        mainHandler.postDelayed(pingRunnable, PING_INTERVAL_MS)
        Log.i(TAG, "connected to ${BridgeConfig.wsUrl}")
    }

    /** 只要收到任意合法帧就认为链路可用（兼容服务端未发 hello 的情况）。 */
    private fun markConnected() {
        if (connected) return
        connected = true
        lastFrameAt = SystemClock.elapsedRealtime()
        fallbackToken++
        fallbackPending = false
        BridgeConfig.markLiveConnected()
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

        if (reconnectToastPending) {
            reconnectToastPending = false
            AppStore.showToast("error", "连接失败：$reason")
        }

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
        startDemoNow(notify = true)
    }

    // endregion
}
