package com.pico.spacedemo.net

import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import okhttp3.Call
import okhttp3.Callback
import okhttp3.HttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import org.json.JSONObject
import java.io.IOException
import java.io.InterruptedIOException
import java.net.ConnectException
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import java.util.concurrent.TimeUnit

/**
 * 局域网自动发现 + 4 位配对码配对（协议 §8）。
 *
 * 流程：
 * 1. 向 `255.255.255.255:8766` 与模拟器宿主机 `10.0.2.2:8766` 广播 probe；
 * 2. 桥单播回 announce（name / httpPort / wsPort / version），扫描窗口 3 秒；
 * 3. 用户输入 PC 桥窗口里的 4 位配对码，POST `http://<ip>:<httpPort>/pair`；
 * 4. 成功后拿到设备 token 与 wsPort，由调用方写入 [BridgeConfig] 并重连。
 *
 * 所有网络操作都在后台线程（UDP 扫描线程 / OkHttp 回调线程）执行，
 * 对外回调统一 post 到主线程，UI 层可以直接改 Compose 状态。
 */
object PairingClient {

    private const val TAG = "PairingClient"

    /** 桥端 UDP 发现端口（协议 §8.1）。 */
    const val DISCOVERY_PORT: Int = 8766

    /** 默认扫描时长：3 秒。 */
    const val DEFAULT_SCAN_TIMEOUT_MS: Long = 3_000L

    /** 配对时上报的设备名。 */
    const val DEFAULT_DEVICE_NAME: String = "PICO Headset"

    private const val SERVICE_NAME = "pico-agent-bridge"
    private const val PROTOCOL_VERSION = 1
    private const val PROBE_INTERVAL_MS = 600L
    private const val RECEIVE_TIMEOUT_MS = 250
    private const val MAX_ANNOUNCE_BYTES = 2048

    private val mainHandler = Handler(Looper.getMainLooper())
    private val jsonMediaType = "application/json; charset=utf-8".toMediaType()

    /** 配对请求专用客户端；短超时，避免 UI 长时间停在「配对中…」。 */
    private val httpClient: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .connectTimeout(3, TimeUnit.SECONDS)
            .readTimeout(5, TimeUnit.SECONDS)
            .writeTimeout(5, TimeUnit.SECONDS)
            .callTimeout(8, TimeUnit.SECONDS)
            .retryOnConnectionFailure(false)
            .build()
    }

    /** 同一时间只允许一轮扫描；扫描线程结束时复位。 */
    @Volatile
    private var scanning = false

    /** 发现到的桥设备。 */
    data class DiscoveredDevice(
        val name: String,
        val host: String,
        val httpPort: Int,
        val wsPort: Int,
        val version: String = "",
    ) {
        /** 去重键：同一台 PC 的同一 HTTP 端口只保留一条。 */
        val key: String get() = "$host:$httpPort"
    }

    /** 配对成功返回的数据。 */
    data class PairingResult(
        val token: String,
        val wsPort: Int,
        val serverName: String = "",
        val serverVersion: String = "",
        val deviceName: String = DEFAULT_DEVICE_NAME,
    )

    /** 模拟器（PICO 模拟器访问宿主机）的固定地址，可直接用于配对。 */
    fun emulatorDevice(): DiscoveredDevice = DiscoveredDevice(
        name = "模拟器宿主机（10.0.2.2）",
        host = "10.0.2.2",
        httpPort = BridgeConfig.DEFAULT_PORT,
        wsPort = BridgeConfig.DEFAULT_PORT,
        version = "emulator",
    )

    /**
     * 广播发现局域网内的 PC 桥。
     *
     * @param timeoutMs 扫描窗口，默认 3 秒。
     * @param onStarted 开始扫描（主线程）。
     * @param onDevice 每发现一台新设备回调一次（主线程，已去重）。
     * @param onFinished 扫描结束，返回本轮全部设备（主线程，未发现时为空列表）。
     * @param onError 网络层错误的中文提示（主线程），与 [onFinished] 一起回调。
     */
    fun discover(
        timeoutMs: Long = DEFAULT_SCAN_TIMEOUT_MS,
        onStarted: () -> Unit = {},
        onDevice: (DiscoveredDevice) -> Unit = {},
        onFinished: (List<DiscoveredDevice>) -> Unit = {},
        onError: (String) -> Unit = {},
    ) {
        synchronized(this) {
            if (scanning) return
            scanning = true
        }
        val thread = Thread(
            { runDiscovery(timeoutMs.coerceAtLeast(500L), onStarted, onDevice, onFinished, onError) },
            "pico-pairing-discovery",
        )
        thread.isDaemon = true
        thread.start()
    }

    /**
     * 用 4 位配对码换取设备 token。
     *
     * 错误信息统一为中文：配对码错误 / 配对码过期 / 尝试过多 / 连接超时 / 无法连接。
     */
    fun pair(
        host: String,
        httpPort: Int,
        pin: String,
        deviceName: String = DEFAULT_DEVICE_NAME,
        onSuccess: (PairingResult) -> Unit,
        onError: (String) -> Unit,
    ) {
        val url = try {
            HttpUrl.Builder()
                .scheme("http")
                .host(host.trim())
                .port(httpPort)
                .addPathSegment("pair")
                .build()
        } catch (error: IllegalArgumentException) {
            onError("电脑地址不合法：$host，请改用「手动输入 IP」")
            return
        }

        val payload = JSONObject()
            .put("pin", pin.trim())
            .put("name", deviceName)
            .toString()
            .toRequestBody(jsonMediaType)
        val request = Request.Builder().url(url).post(payload).build()

        // enqueue 让 OkHttp 在后台线程发起请求；回调再切主线程。
        httpClient.newCall(request).enqueue(object : Callback {
            override fun onFailure(call: Call, error: IOException) {
                val message = when (error) {
                    is SocketTimeoutException,
                    is InterruptedIOException,
                    -> "配对超时：PC 桥没有响应，请确认桥已启动、防火墙放行 8765/8766"
                    is ConnectException -> "无法连接电脑：请确认 PICO 与 PC 在同一 Wi-Fi，且防火墙放行 8765/8766"
                    is UnknownHostException -> "无法解析电脑地址，请改用「手动输入 IP」填写"
                    else -> "无法连接电脑：${error.message ?: "网络错误"}"
                }
                Log.w(TAG, "pair request failed: ${error.message}")
                post { onError(message) }
            }

            override fun onResponse(call: Call, response: Response) {
                val code = response.code
                val text = runCatching { response.body?.string().orEmpty() }.getOrDefault("")
                val json = runCatching { JSONObject(text) }.getOrNull()

                if (response.isSuccessful && json?.optBoolean("ok") == true) {
                    val token = json.optString("token", "").trim()
                    if (token.isEmpty()) {
                        post { onError("配对失败：电脑没有返回 token，请检查 PC 桥版本") }
                        return
                    }
                    val wsPort = json.optInt("wsPort", httpPort).takeIf { it in 1..65535 } ?: httpPort
                    val server = json.optJSONObject("server")
                    val result = PairingResult(
                        token = token,
                        wsPort = wsPort,
                        serverName = server?.optString("name", "").orEmpty(),
                        serverVersion = server?.optString("version", "").orEmpty(),
                        deviceName = json.optString("name", deviceName).ifBlank { deviceName },
                    )
                    post { onSuccess(result) }
                } else {
                    post { onError(pairErrorMessage(code, json)) }
                }
            }
        })
    }

    // region 内部实现

    private fun runDiscovery(
        timeoutMs: Long,
        onStarted: () -> Unit,
        onDevice: (DiscoveredDevice) -> Unit,
        onFinished: (List<DiscoveredDevice>) -> Unit,
        onError: (String) -> Unit,
    ) {
        post { onStarted() }
        val deadline = SystemClock.elapsedRealtime() + timeoutMs
        val found = LinkedHashMap<String, DiscoveredDevice>()
        var socket: DatagramSocket? = null
        var failure: String? = null

        try {
            socket = DatagramSocket().apply {
                broadcast = true
                soTimeout = RECEIVE_TIMEOUT_MS
            }
            val probe = JSONObject()
                .put("service", SERVICE_NAME)
                .put("type", "probe")
                .put("protocol", PROTOCOL_VERSION)
                .toString()
                .toByteArray(Charsets.UTF_8)
            val targets = listOf("255.255.255.255", "10.0.2.2")
            val buffer = ByteArray(MAX_ANNOUNCE_BYTES)
            var nextProbeAt = 0L

            while (SystemClock.elapsedRealtime() < deadline) {
                val now = SystemClock.elapsedRealtime()
                if (now >= nextProbeAt) {
                    // 广播可能丢包，扫描窗口内每 600ms 重发一次。
                    targets.forEach { target -> sendProbe(socket, target, probe) }
                    nextProbeAt = now + PROBE_INTERVAL_MS
                }
                try {
                    val packet = DatagramPacket(buffer, buffer.size)
                    socket.receive(packet)
                    val host = packet.address?.hostAddress ?: continue
                    val raw = String(packet.data, 0, packet.length, Charsets.UTF_8)
                    val device = parseAnnounce(raw, host) ?: continue
                    if (found.putIfAbsent(device.key, device) == null) {
                        post { onDevice(device) }
                    }
                } catch (_: SocketTimeoutException) {
                    // 正常：本轮没收到包，继续发探测。
                } catch (error: IOException) {
                    // 单次收包失败（如网络切换）不终止整轮扫描。
                    Log.d(TAG, "discovery receive failed: ${error.message}")
                }
            }
        } catch (error: Exception) {
            failure = "无法启动局域网发现：${error.message ?: "网络不可用"}，可改用「手动输入 IP」"
            Log.w(TAG, "discovery failed", error)
        } finally {
            runCatching { socket?.close() }
            val devices = found.values.toList()
            val errorText = failure
            post {
                scanning = false
                if (errorText != null) onError(errorText)
                onFinished(devices)
            }
        }
    }

    /** 发送一次 UDP 探测；单个目标失败不影响其他目标。 */
    private fun sendProbe(socket: DatagramSocket, host: String, payload: ByteArray) {
        try {
            val address = InetAddress.getByName(host)
            socket.send(DatagramPacket(payload, payload.size, address, DISCOVERY_PORT))
        } catch (error: IOException) {
            Log.d(TAG, "probe to $host failed: ${error.message}")
        }
    }

    /** 解析 announce；非本服务 / 非 announce / 协议不符一律丢弃。 */
    private fun parseAnnounce(raw: String, host: String): DiscoveredDevice? = try {
        val json = JSONObject(raw)
        val service = json.optString("service", "")
        val type = json.optString("type", "")
        val protocol = json.optInt("protocol", 0)
        val httpPort = json.optInt("httpPort", 0)
        if (service != SERVICE_NAME || type != "announce" || protocol != PROTOCOL_VERSION) {
            null
        } else if (httpPort !in 1..65535) {
            null
        } else {
            val wsPort = json.optInt("wsPort", httpPort).takeIf { it in 1..65535 } ?: httpPort
            DiscoveredDevice(
                name = json.optString("name", "").ifBlank { host },
                host = host,
                httpPort = httpPort,
                wsPort = wsPort,
                version = json.optString("version", ""),
            )
        }
    } catch (_: Exception) {
        null
    }

    private fun pairErrorMessage(code: Int, json: JSONObject?): String {
        val error = json?.optString("error", "").orEmpty()
        val message = json?.optString("message", "").trim().orEmpty()
        return when (error) {
            "invalid_pin" -> "配对码错误，请核对 PC 桥窗口里的 4 位数字"
            "pin_expired" -> "配对码已过期，请在 PC 桥窗口查看新的 4 位配对码"
            "too_many_attempts" -> "配对码尝试次数过多，请重启 PC 桥或等待新的配对码"
            "pairing_disabled" -> "此桥未启用配对，请用「手动输入 IP」填写 token"
            "invalid_body" -> "配对请求格式错误，请升级 App 或 PC 桥"
            else -> when {
                message.isNotBlank() -> message
                code == 404 -> "电脑上的桥不支持配对，请升级 PC 桥"
                else -> "配对失败（HTTP $code）"
            }
        }
    }

    /** 统一切主线程；网络线程只读状态，UI 状态只在这里改。 */
    private fun post(block: () -> Unit) {
        mainHandler.post(block)
    }

    // endregion
}
