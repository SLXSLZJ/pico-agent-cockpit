package com.pico.spacedemo.net

/**
 * Spatial Bridge 连接配置（Spike）。
 *
 * 模拟器内访问宿主机（PC 端 bridge）必须使用 10.0.2.2；
 * 真机调试时把 [HOST] 改成 PC 的局域网 IP（例如 "192.168.1.23"），
 * 并保证头显与 PC 在同一网段、PC 防火墙放行 8765 端口。
 */
object BridgeConfig {

    const val HOST: String = "10.0.2.2"
    const val PORT: Int = 8765
    const val TOKEN: String = "dev-token"

    /** ws://10.0.2.2:8765/ws?token=dev-token */
    const val WS_URL: String = "ws://$HOST:$PORT/ws?token=$TOKEN"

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
}
