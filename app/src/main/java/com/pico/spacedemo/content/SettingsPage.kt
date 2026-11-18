package com.pico.spacedemo.content

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.pico.spacedemo.data.AppStore
import com.pico.spacedemo.data.ConnectionStatus
import com.pico.spacedemo.net.BridgeClient
import com.pico.spacedemo.net.BridgeConfig
import com.pico.spatial.ui.design.Button
import com.pico.spatial.ui.design.Checkbox
import com.pico.spatial.ui.design.Divider
import com.pico.spatial.ui.design.PicoTheme
import com.pico.spatial.ui.design.Text
import com.pico.spatial.ui.design.TextField
import com.pico.spatial.ui.platform.containers.LocalSpatialNavigator

/**
 * 连接设置窗口（720×560 dp）。
 *
 * 修改 host / port / token 后保存到 SharedPreferences，并调用
 * [BridgeClient.reconnect] 立即生效，不需要重启 App。模拟器访问宿主机用
 * 10.0.2.2；真机填 PC 的局域网 IP。
 */
@Composable
fun SettingsPage() {
    val navigator = LocalSpatialNavigator.current
    val state = AppStore.state

    var host by remember { mutableStateOf(BridgeConfig.host) }
    var port by remember { mutableStateOf(BridgeConfig.port.toString()) }
    var token by remember { mutableStateOf(BridgeConfig.token) }
    var useWss by remember { mutableStateOf(BridgeConfig.useWss) }
    var status by remember { mutableStateOf<String?>(null) }
    var statusIsError by remember { mutableStateOf(false) }

    // 连接状态变化后更新提示，避免「正在重连」文案一直停留。
    LaunchedEffect(state.connection, state.serverName) {
        when (state.connection) {
            ConnectionStatus.CONNECTED -> {
                if (!statusIsError) {
                    status = "已连接：${state.serverName.ifBlank { "pico-space-bridge" }} · ${BridgeConfig.wsUrl}"
                }
            }

            ConnectionStatus.DEMO -> {
                statusIsError = false
                status = "未连接 PC 桥，已进入演示模式；请检查 Host / Port / Token"
            }

            ConnectionStatus.ERROR -> {
                statusIsError = true
                status = "连接失败：${state.lastError ?: "请检查地址与 token"}"
            }

            ConnectionStatus.CONNECTING -> Unit
        }
    }

    fun save() {
        val normalizedHost = host.trim()
        val parsedPort = port.trim().toIntOrNull()
        when {
            normalizedHost.isEmpty() -> {
                statusIsError = true
                status = "Host 不能为空"
            }

            parsedPort == null || parsedPort !in 1..65535 -> {
                statusIsError = true
                status = "端口需为 1–65535 的整数"
            }

            else -> {
                BridgeConfig.save(
                    host = normalizedHost,
                    port = parsedPort,
                    token = token,
                    useWss = useWss,
                )
                BridgeClient.reconnect()
                statusIsError = false
                status = "已保存，正在重连…"
                AppStore.showToast("info", "设置已保存，正在重新连接 PC 桥")
            }
        }
    }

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
                    text = "连接设置",
                    color = PicoTheme.colorScheme.labelPrimary,
                    style = PicoTheme.typography.headlineMedium.copy(fontSize = 28.sp),
                )
                Text(
                    text = "配置 PC 端 Spatial Bridge 的地址与 token",
                    color = PicoTheme.colorScheme.labelSecondary,
                    style = PicoTheme.typography.bodySmall,
                )
            }
            ConnectionPill(state.connection)
        }

        Divider()

        SurfaceCard {
            Text(
                text = "模拟器访问宿主机用 10.0.2.2；真机填 PC 的局域网 IP，并确保 PC 防火墙放行对应端口。",
                color = PicoTheme.colorScheme.labelSecondary,
                style = PicoTheme.typography.bodySmall,
            )

            FieldLabel("Host")
            TextField(
                value = host,
                onValueChange = { host = it },
                modifier = Modifier.fillMaxWidth(),
                placeholder = { Text("10.0.2.2") },
                singleLine = true,
            )

            FieldLabel("Port")
            TextField(
                value = port,
                onValueChange = { port = it },
                modifier = Modifier.fillMaxWidth(),
                placeholder = { Text("8765") },
                singleLine = true,
            )

            FieldLabel("Token")
            TextField(
                value = token,
                onValueChange = { token = it },
                modifier = Modifier.fillMaxWidth(),
                placeholder = { Text("dev-token") },
                singleLine = true,
            )

            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Checkbox(
                    checked = useWss,
                    onCheckedChange = { useWss = it },
                )
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = "使用 WSS（预留）",
                        color = PicoTheme.colorScheme.labelPrimary,
                        style = PicoTheme.typography.bodySmall,
                    )
                    Text(
                        text = "当前 PC 桥只监听 ws://；开启后仅把 URL 切换为 wss://，供后续 TLS 部署使用。",
                        color = PicoTheme.colorScheme.labelTertiary,
                        style = PicoTheme.typography.bodySmall,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
        }

        SurfaceCard {
            SectionTitle("当前连接")
            InfoRow(label = "地址", value = BridgeConfig.wsUrl)
            InfoRow(label = "状态", value = state.connection.label, valueColor = connectionColor(state.connection))
            InfoRow(label = "服务端", value = state.serverName.ifBlank { "—" })
        }

        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(10.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            ElevatedButton(onClick = { save() }) {
                Text("保存并重连")
            }
            ElevatedButton(
                onClick = {
                    host = BridgeConfig.DEFAULT_HOST
                    port = BridgeConfig.DEFAULT_PORT.toString()
                    token = BridgeConfig.DEFAULT_TOKEN
                    useWss = false
                    statusIsError = false
                    status = "已填入默认值，点击「保存并重连」生效"
                },
            ) {
                Text("填入默认值")
            }
            // 4 位配对码流程：自动发现 + 配对；手填 token 仍保留给高级用户。
            ElevatedButton(
                onClick = {
                    AppStore.setConnectVisible(true)
                    // 关掉设置窗，避免盖住主窗里的配对页。
                    navigator.closeWindowContainer()
                },
            ) {
                Text("重新配对")
            }
            Spacer(Modifier.weight(1f))
            ElevatedButton(onClick = { navigator.closeWindowContainer() }) {
                Text("关闭")
            }
        }

        status?.let {
            Text(
                text = it,
                color = if (statusIsError) PicoTheme.colorScheme.error else PicoTheme.colorScheme.passable,
                style = PicoTheme.typography.bodySmall,
                maxLines = 3,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

@Composable
private fun FieldLabel(text: String) {
    Text(
        text = text,
        color = PicoTheme.colorScheme.labelSecondary,
        style = PicoTheme.typography.labelSmall,
    )
}
