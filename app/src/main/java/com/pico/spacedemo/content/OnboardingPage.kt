package com.pico.spacedemo.content

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.pico.spacedemo.data.AppStore
import com.pico.spacedemo.net.BridgeClient
import com.pico.spacedemo.net.BridgeConfig
import com.pico.spatial.ui.design.Button
import com.pico.spatial.ui.design.Divider
import com.pico.spatial.ui.design.PicoTheme
import com.pico.spatial.ui.design.Text
import com.pico.spatial.ui.platform.containers.LocalSpatialNavigator

/**
 * 首次启动引导：让评委/用户在 30 秒内看懂产品并选择路径。
 *
 * - 「开始体验演示」：立即进入内置演示，不需要 PC；状态持久化，下次启动直接进演示。
 * - 「连接我的电脑」：进入连接设置，填写 PC 局域网 IP / 端口 / token（后续由配对码替代）。
 */
@Composable
fun OnboardingPage() {
    val navigator = LocalSpatialNavigator.current

    fun startDemo() {
        BridgeConfig.setOnboardingDone()
        BridgeConfig.setPreferDemo(true)
        AppStore.setOnboardingVisible(false)
        BridgeClient.startDemoNow(notify = true)
    }

    fun connectPc() {
        BridgeConfig.setOnboardingDone()
        BridgeConfig.setPreferDemo(false)
        AppStore.setOnboardingVisible(false)
        BridgeClient.connect()
        navigator.openWindowContainer("Settings")
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(36.dp),
        verticalArrangement = Arrangement.spacedBy(18.dp),
    ) {
        Text(
            text = "Agent 驾驶舱",
            color = PicoTheme.colorScheme.labelPrimary,
            style = PicoTheme.typography.headlineLarge.copy(fontSize = 44.sp),
        )
        Text(
            text = "在空间里管理多个 AI Agent：看运行状态、读最近输出、审批操作、查看账户与用量。",
            color = PicoTheme.colorScheme.labelSecondary,
            style = PicoTheme.typography.bodyMedium,
        )

        Row(
            horizontalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            FeatureCard(
                modifier = Modifier.weight(1f),
                title = "多 Agent 同屏",
                body = "DSH / Claude Code / Codex 会话统一看板，按来源与状态筛选。",
            )
            FeatureCard(
                modifier = Modifier.weight(1f),
                title = "空间多窗口",
                body = "主驾驶舱、看板、钱包分窗摆放，不占用串流桌面。",
            )
            FeatureCard(
                modifier = Modifier.weight(1f),
                title = "审批与阅读",
                body = "头显里直接批准 / 拒绝，最近输出完整 Markdown 渲染。",
            )
        }

        Divider()

        Text(
            text = "选择启动方式",
            color = PicoTheme.colorScheme.labelPrimary,
            style = PicoTheme.typography.titleMedium,
        )
        Row(horizontalArrangement = Arrangement.spacedBy(14.dp)) {
            Button(onClick = { startDemo() }) {
                Text("开始体验演示")
            }
            Button(onClick = { connectPc() }) {
                Text("连接我的电脑")
            }
        }

        Text(
            text = "· 演示模式不需要电脑，内置完整的多 Agent / 审批 / 钱包数据，适合先体验界面。\n" +
                "· 连接电脑可查看本机 DSH、Claude Code、Codex 的真实会话；需要 PC 上先启动桥程序。\n" +
                "· 连接与模型设置之后都能从主窗右上角「设置」随时修改。",
            color = PicoTheme.colorScheme.labelSecondary,
            style = PicoTheme.typography.bodySmall,
        )
        Text(
            text = "模拟器提示：PC 桥地址填 10.0.2.2；真机填 PC 的局域网 IP。",
            color = PicoTheme.colorScheme.labelTertiary,
            style = PicoTheme.typography.bodySmall,
        )
    }
}

@Composable
private fun FeatureCard(modifier: Modifier, title: String, body: String) {
    SurfaceCard(modifier = modifier) {
        Text(
            text = title,
            color = PicoTheme.colorScheme.labelPrimary,
            style = PicoTheme.typography.titleSmall,
        )
        Text(
            text = body,
            color = PicoTheme.colorScheme.labelSecondary,
            style = PicoTheme.typography.bodySmall,
        )
    }
}
