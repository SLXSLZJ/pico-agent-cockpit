package com.pico.spacedemo.net

import android.content.Context
import android.content.SharedPreferences
import java.net.URLEncoder
import java.nio.charset.StandardCharsets

/**
 * Spatial Bridge 连接配置。
 *
 * 默认值面向模拟器：模拟器内访问宿主机（PC 端 bridge）必须使用 10.0.2.2；
 * 真机调试时在 App 内「设置」窗口把 host 改成 PC 的局域网 IP（例如 "192.168.1.23"），
 * 并保证头显与 PC 在同一网段、PC 防火墙放行 8765 端口。
 *
 * 配置持久化在 SharedPreferences，App 重启后保留；修改后调用
 * [com.pico.spacedemo.net.BridgeClient.reconnect] 立即生效。
 */
object BridgeConfig {

    const val DEFAULT_HOST: String = "10.0.2.2"
    const val DEFAULT_PORT: Int = 8765
    const val DEFAULT_TOKEN: String = "dev-token"

    private const val PREFS_NAME = "spatial_bridge_settings"
    private const val KEY_HOST = "host"
    private const val KEY_PORT = "port"
    private const val KEY_TOKEN = "token"
    private const val KEY_USE_WSS = "use_wss"
    private const val KEY_ONBOARDING_DONE = "onboarding_done"
    private const val KEY_PREFER_DEMO = "prefer_demo"
    private const val KEY_LAST_CONNECTED_AT = "last_connected_at"

    /** 最近一次从 SharedPreferences 读取到的句柄；未初始化时为 null。 */
    @Volatile
    private var prefs: SharedPreferences? = null

    @Volatile
    var host: String = DEFAULT_HOST
        private set

    @Volatile
    var port: Int = DEFAULT_PORT
        private set

    @Volatile
    var token: String = DEFAULT_TOKEN
        private set

    /** TLS 占位开关：当前 PC 桥只监听 ws://，开启后仅改变 URL scheme，便于后续切换。 */
    @Volatile
    var useWss: Boolean = false
        private set

    /** 首次引导是否已完成（完成过就不再显示引导页）。 */
    @Volatile
    var onboardingDone: Boolean = false
        private set

    /** 用户主动选择「体验演示」后，下次启动直接进入演示，避免空等连接。 */
    @Volatile
    var preferDemo: Boolean = false
        private set

    /** 最近一次成功连上 PC 桥的时间；0 表示从未连过（首次启动直接给演示）。 */
    @Volatile
    var lastConnectedAt: Long = 0L
        private set

    /** 是否应该启动即进入演示：用户选了演示，或从未成功连接过真桥。 */
    val shouldStartInDemo: Boolean
        get() = preferDemo || lastConnectedAt <= 0L

    /** 当前连接地址，例如 ws://10.0.2.2:8765/ws?token=dev-token。 */
    val wsUrl: String
        get() {
            val scheme = if (useWss) "wss" else "ws"
            val encodedToken = URLEncoder.encode(token, StandardCharsets.UTF_8.name())
            return "$scheme://$host:$port/ws?token=$encodedToken"
        }

    /** WebSocket 建连超时。 */
    const val CONNECT_TIMEOUT_SECONDS: Long = 3L

    /** 断线重连指数退避：1s、2s、4s、8s、16s 封顶。 */
    const val RECONNECT_BASE_MS: Long = 1_000L
    const val RECONNECT_MAX_MS: Long = 16_000L

    /**
     * 连接失败后自动进入内置 Demo 模式的等待时间。
     *
     * 模拟器冷启动时首连可能要 10s 以上；过早进入 Demo 会先展示 mock 数据、
     * 连接成功后再切 live，产生闪烁和脏数据。MVP 放宽到 10s。
     */
    const val DEMO_FALLBACK_MS: Long = 10_000L

    /** 在 Application.onCreate 中调用一次，读取已持久化的配置。 */
    @Synchronized
    fun init(context: Context) {
        if (prefs != null) return
        val stored = context.applicationContext
            .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        prefs = stored
        host = stored.getString(KEY_HOST, DEFAULT_HOST)
            ?.trim()
            ?.takeIf { it.isNotEmpty() }
            ?: DEFAULT_HOST
        port = stored.getInt(KEY_PORT, DEFAULT_PORT).takeIf { it in 1..65535 } ?: DEFAULT_PORT
        token = stored.getString(KEY_TOKEN, DEFAULT_TOKEN).orEmpty()
        useWss = stored.getBoolean(KEY_USE_WSS, false)
        onboardingDone = stored.getBoolean(KEY_ONBOARDING_DONE, false)
        preferDemo = stored.getBoolean(KEY_PREFER_DEMO, false)
        lastConnectedAt = stored.getLong(KEY_LAST_CONNECTED_AT, 0L)
    }

    /**
     * 保存配置。调用方应先校验 [host] 与 [port]；这里仍做一次兜底，
     * 避免把非法值写进 SharedPreferences 导致每次启动都连不上。
     */
    @Synchronized
    fun save(host: String, port: Int, token: String, useWss: Boolean) {
        this.host = host.trim().ifBlank { DEFAULT_HOST }
        this.port = port.takeIf { it in 1..65535 } ?: DEFAULT_PORT
        this.token = token.trim()
        this.useWss = useWss

        val editor = prefs?.edit() ?: return
        editor.putString(KEY_HOST, this.host)
            .putInt(KEY_PORT, this.port)
            .putString(KEY_TOKEN, this.token)
            .putBoolean(KEY_USE_WSS, this.useWss)
            .apply()
    }

    /** 首次引导完成一次后持久化，后续启动直接进入驾驶舱。 */
    @Synchronized
    fun setOnboardingDone() {
        onboardingDone = true
        prefs?.edit()?.putBoolean(KEY_ONBOARDING_DONE, true)?.apply()
    }

    /** 用户选择「体验演示」后记住偏好；下次启动直接给演示数据。 */
    @Synchronized
    fun setPreferDemo(value: Boolean) {
        preferDemo = value
        prefs?.edit()?.putBoolean(KEY_PREFER_DEMO, value)?.apply()
    }

    /** 成功连上真桥后记录时间，之后启动不再立即进入演示。 */
    @Synchronized
    fun markLiveConnected() {
        lastConnectedAt = System.currentTimeMillis()
        if (preferDemo) setPreferDemo(false)
        prefs?.edit()?.putLong(KEY_LAST_CONNECTED_AT, lastConnectedAt)?.apply()
    }

    /**
     * 开发/验收辅助：SharedPreferences 里 `debug_open_connect=true` 时，
     * 启动后自动弹出「连接电脑」窗口（读取一次后清除）。供无手势环境截图/验收用。
     */
    @Synchronized
    fun consumeDebugOpenConnect(): Boolean {
        val stored = prefs ?: return false
        if (!stored.getBoolean("debug_open_connect", false)) return false
        stored.edit()?.putBoolean("debug_open_connect", false)?.apply()
        return true
    }

    /**
     * 开发/验收辅助：预置 `debug_auto_pair_pin=1234` 时，连接页自动选择模拟器宿主机
     * 并用该 PIN 发起配对，用于无手势环境下的端到端验收（读取一次后清除）。
     */
    @Synchronized
    fun consumeDebugAutoPairPin(): String? {
        val stored = prefs ?: return null
        val pin = stored.getString("debug_auto_pair_pin", null)?.trim()
        if (pin.isNullOrEmpty()) return null
        stored.edit()?.remove("debug_auto_pair_pin")?.apply()
        return pin
    }

    /** 开发/验收辅助：预置 `debug_auto_send_text` 时，详情页自动发送一条指令（读取一次后清除）。 */
    @Synchronized
    fun consumeDebugAutoSend(): String? {
        val stored = prefs ?: return null
        val text = stored.getString("debug_auto_send_text", null)?.trim()
        if (text.isNullOrEmpty()) return null
        stored.edit()?.remove("debug_auto_send_text")?.apply()
        return text
    }

    /** 开发/验收辅助：预置 `debug_history_offset` 时，自动翻到第 N 轮前（读取一次后清除）。 */
    @Synchronized
    fun consumeDebugHistoryOffset(): Int? {
        val stored = prefs ?: return null
        val offset = stored.getInt("debug_history_offset", 0)
        if (offset <= 0) return null
        stored.edit()?.remove("debug_history_offset")?.apply()
        return offset
    }

    /** 开发/验收辅助：预置 `debug_notification_title` 时，启动后注入一条本地通知用于验收。 */
    @Synchronized
    fun consumeDebugNotificationTitle(): String? {
        val stored = prefs ?: return null
        val title = stored.getString("debug_notification_title", null)?.trim()
        if (title.isNullOrEmpty()) return null
        stored.edit()?.remove("debug_notification_title")?.apply()
        return title
    }

    /** 开发/验收辅助：预置 `debug_open_detail=true` 时，首页自动打开第一个 Agent 的详情窗。 */
    @Synchronized
    fun consumeDebugOpenDetail(): Boolean {
        val stored = prefs ?: return false
        if (!stored.getBoolean("debug_open_detail", false)) return false
        stored.edit()?.putBoolean("debug_open_detail", false)?.apply()
        return true
    }

    /** 开发/验收辅助：`debug_open_detail_source=dsh|claude-code|codex` 指定自动打开的 Agent 来源。 */
    @Synchronized
    fun consumeDebugOpenDetailSource(): String? {
        val stored = prefs ?: return null
        val source = stored.getString("debug_open_detail_source", null)?.trim()
        if (source.isNullOrEmpty()) return null
        stored.edit()?.remove("debug_open_detail_source")?.apply()
        return source
    }
}
