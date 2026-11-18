package com.pico.spacedemo.content

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.pico.spacedemo.data.AppStore
import com.pico.spacedemo.net.BridgeClient
import com.pico.spacedemo.net.BridgeConfig
import com.pico.spacedemo.net.PairingClient
import com.pico.spacedemo.net.PairingClient.DiscoveredDevice
import com.pico.spatial.ui.design.Button
import com.pico.spatial.ui.design.Divider
import com.pico.spatial.ui.design.PicoTheme
import com.pico.spatial.ui.design.Text
import com.pico.spatial.ui.design.TextField
import com.pico.spatial.ui.platform.containers.LocalSpatialNavigator

/**
 * 「连接电脑」窗口（720×620 dp）：局域网自动发现 + 4 位配对码。
 *
 * - 自动发现：UDP 8766 广播，扫描 3 秒，列出同一 Wi-Fi 下的 PC 桥；
 * - 配对：输入 PC 桥窗口显示的 4 位配对码，成功后保存 token/wsPort 并立即重连；
 * - 兜底：模拟器一键填 10.0.2.2:8765；「手动输入 IP」打开完整设置窗口。
 *
 * 网络全部由 [PairingClient] 在后台线程执行，这里只处理主线程回调。
 *
 * 入口：引导页「连接我的电脑」与设置页「重新配对」。
 */
@Composable
fun ConnectPage(onClose: () -> Unit = {}) {
    val navigator = LocalSpatialNavigator.current

    var devices by remember { mutableStateOf<List<DiscoveredDevice>>(emptyList()) }
    var selected by remember { mutableStateOf<DiscoveredDevice?>(null) }
    var scanning by remember { mutableStateOf(false) }
    var scanNote by remember {
        mutableStateOf("点击「自动发现」，搜索同一 Wi-Fi 下的 PC 桥（约 3 秒）")
    }
    var pin by remember { mutableStateOf("") }
    var pairing by remember { mutableStateOf(false) }
    var errorText by remember { mutableStateOf<String?>(null) }
    var infoText by remember { mutableStateOf<String?>(null) }

    fun startScan() {
        if (scanning) return
        scanning = true
        errorText = null
        infoText = null
        devices = emptyList()
        selected = null
        scanNote = "正在向 255.255.255.255:8766 / 10.0.2.2:8766 广播探测…"
        PairingClient.discover(
            onDevice = { device ->
                if (devices.none { it.key == device.key }) devices = devices + device
            },
            onFinished = { list ->
                scanning = false
                devices = list
                selected = selected?.takeIf { current -> list.any { it.key == current.key } }
                    ?: list.firstOrNull()
                scanNote = if (list.isEmpty()) {
                    "未发现设备：请确认 PC 桥已启动、与头显在同一 Wi-Fi，且防火墙放行 UDP 8766；也可用下方「模拟器 10.0.2.2」或「手动输入 IP」。"
                } else {
                    "发现 ${list.size} 台设备，点击列表选中要连接的电脑"
                }
            },
            onError = { message -> errorText = message },
        )
    }

    fun selectEmulator() {
        val emulator = PairingClient.emulatorDevice()
        devices = devices.filterNot { it.host == emulator.host } + emulator
        selected = emulator
        errorText = null
        infoText = "已填入模拟器地址 10.0.2.2:8765，输入 PC 桥窗口的 4 位配对码即可配对"
        scanNote = "当前选中的是模拟器宿主机地址"
    }

    fun pairNow(pinOverride: String? = null) {
        val device = selected ?: return
        val effectivePin = pinOverride ?: pin
        if (pairing || effectivePin.length != 4) return
        pairing = true
        errorText = null
        infoText = "正在向 ${device.host}:${device.httpPort} 提交配对码…"
        PairingClient.pair(
            host = device.host,
            httpPort = device.httpPort,
            pin = effectivePin,
            onSuccess = { result ->
                pairing = false
                // 保存设备 token + 桥的 ws 端口，立即重连，不重启 App。
                BridgeConfig.save(
                    host = device.host,
                    port = result.wsPort,
                    token = result.token,
                    useWss = false,
                )
                // 已明确选择连接 PC，取消「启动即演示」偏好，下次启动直接连桥。
                BridgeConfig.setPreferDemo(false)
                BridgeClient.reconnect()
                val label = device.name.ifBlank { device.host }
                AppStore.showToast("success", "已配对并连接「$label」")
                infoText = "配对成功：${device.host}:${result.wsPort}，正在连接…"
                onClose()
            },
            onError = { message ->
                pairing = false
                errorText = message
                infoText = null
            },
        )
    }

    // 开发/验收辅助：预置 PIN 时自动选择模拟器宿主机并完成一次真实配对。
    LaunchedEffect(Unit) {
        val debugPin = BridgeConfig.consumeDebugAutoPairPin() ?: return@LaunchedEffect
        selectEmulator()
        pin = debugPin
        pairNow(debugPin)
    }

    val canPair = selected != null && pin.length == 4 && !pairing

    Column(
        modifier = Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(24.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Column(
                modifier = Modifier.weight(1f),
                verticalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                Text(
                    text = "连接电脑",
                    color = PicoTheme.colorScheme.labelPrimary,
                    style = PicoTheme.typography.headlineMedium.copy(fontSize = 30.sp),
                )
                Text(
                    text = "局域网自动发现 + 4 位配对码，不用手抄 IP 和 token",
                    color = PicoTheme.colorScheme.labelSecondary,
                    style = PicoTheme.typography.bodySmall,
                )
            }
            ConnectionPill(AppStore.state.connection)
        }

        Divider()

        SurfaceCard {
            Text(
                text = "① 在 PC 上启动 PicoAgentBridge，桥窗口会显示 4 位配对码（30 分钟有效，每次配对后自动轮换；过期会自动生成新码并打印）。",
                color = PicoTheme.colorScheme.labelSecondary,
                style = PicoTheme.typography.bodySmall,
            )
            Text(
                text = "② 确认 PICO 与 PC 连接同一 Wi-Fi；PC 防火墙放行 UDP 8766 与 TCP 8765。",
                color = PicoTheme.colorScheme.labelSecondary,
                style = PicoTheme.typography.bodySmall,
            )
            Text(
                text = "③ 点「自动发现」选中电脑，输入配对码后点「配对并连接」。模拟器可点底部「模拟器 10.0.2.2」直接填入宿主机地址。",
                color = PicoTheme.colorScheme.labelSecondary,
                style = PicoTheme.typography.bodySmall,
            )
        }

        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            ElevatedButton(onClick = { startScan() }, enabled = !scanning) {
                Text(if (scanning) "扫描中…" else "自动发现")
            }
            Text(
                text = scanNote,
                modifier = Modifier.weight(1f),
                color = PicoTheme.colorScheme.labelTertiary,
                style = PicoTheme.typography.bodySmall,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
        }

        if (devices.isNotEmpty()) {
            Text(
                text = "发现的电脑（${devices.size}）",
                color = PicoTheme.colorScheme.labelPrimary,
                style = PicoTheme.typography.titleSmall,
            )
            devices.forEach { device ->
                DeviceRow(
                    device = device,
                    selected = device.key == selected?.key,
                    onClick = {
                        selected = device
                        errorText = null
                        infoText = null
                    },
                )
            }
        }

        SurfaceCard {
            SectionTitle("输入配对码")
            Text(
                text = "配对码显示在 PC 桥窗口（4 位数字），只在本机输入，不会通过局域网广播。",
                color = PicoTheme.colorScheme.labelSecondary,
                style = PicoTheme.typography.bodySmall,
            )
            TextField(
                value = pin,
                onValueChange = { raw -> pin = raw.filter { it in '0'..'9' }.take(4) },
                modifier = Modifier.width(220.dp),
                placeholder = { Text("1234") },
                singleLine = true,
                enabled = !pairing,
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                textStyle = PicoTheme.typography.headlineSmall.copy(letterSpacing = 8.sp),
            )
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                ElevatedButton(onClick = { pairNow() }, enabled = canPair) {
                    Text(if (pairing) "配对中…" else "配对并连接")
                }
                Text(
                    text = when {
                        pairing -> "正在校验配对码…"
                        selected == null -> "请先在上方选择一台电脑"
                        pin.length < 4 -> "请输入 4 位配对码（${pin.length}/4）"
                        else -> "将连接 ${selected?.host}:${selected?.wsPort}"
                    },
                    color = PicoTheme.colorScheme.labelTertiary,
                    style = PicoTheme.typography.bodySmall,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }

        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(10.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            ElevatedButton(onClick = { selectEmulator() }) {
                Text("模拟器 10.0.2.2")
            }
            ElevatedButton(onClick = {
                onClose()
                navigator.openWindowContainer("Settings")
            }) {
                Text("手动输入 IP")
            }
            Spacer(Modifier.weight(1f))
            ElevatedButton(onClick = { onClose() }) {
                Text("返回")
            }
        }

        errorText?.let {
            Text(
                text = it,
                color = PicoTheme.colorScheme.error,
                style = PicoTheme.typography.bodySmall,
                maxLines = 3,
                overflow = TextOverflow.Ellipsis,
            )
        }
        infoText?.let {
            Text(
                text = it,
                color = PicoTheme.colorScheme.passable,
                style = PicoTheme.typography.bodySmall,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

/** 单个发现结果：名称 + IP:端口，选中态用描边与填充区分。 */
@Composable
private fun DeviceRow(
    device: DiscoveredDevice,
    selected: Boolean,
    onClick: () -> Unit,
) {
    val shape = RoundedCornerShape(14.dp)
    val lineColor =
        if (selected) PicoTheme.colorScheme.labelPrimary else PicoTheme.colorScheme.dividerLine
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(shape)
            .background(
                if (selected) PicoTheme.colorScheme.fillTertiary
                else PicoTheme.colorScheme.fillSecondary,
            )
            .border(if (selected) 2.dp else 1.dp, lineColor, shape)
            .clickable(onClick = onClick)
            .padding(horizontal = 16.dp, vertical = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Column(
            modifier = Modifier.weight(1f),
            verticalArrangement = Arrangement.spacedBy(3.dp),
        ) {
            Text(
                text = device.name.ifBlank { "未命名电脑" },
                color = PicoTheme.colorScheme.labelPrimary,
                style = PicoTheme.typography.titleSmall,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Text(
                text = buildString {
                    append("http://")
                    append(device.host)
                    append(':')
                    append(device.httpPort)
                    if (device.wsPort != device.httpPort) {
                        append(" · ws ")
                        append(device.wsPort)
                    }
                    if (device.version.isNotBlank() && device.version != "emulator") {
                        append(" · v")
                        append(device.version)
                    }
                },
                color = PicoTheme.colorScheme.labelSecondary,
                style = PicoTheme.typography.bodySmall,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
        Text(
            text = if (selected) "已选中" else "选择",
            color = if (selected) PicoTheme.colorScheme.labelPrimary
            else PicoTheme.colorScheme.labelSecondary,
            style = PicoTheme.typography.labelSmall,
        )
    }
}
