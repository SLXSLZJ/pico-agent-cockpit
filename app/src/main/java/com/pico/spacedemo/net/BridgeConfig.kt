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
}
