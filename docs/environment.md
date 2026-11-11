# PICO Space Program 2026 · 环境与工程记录

> 日期：2026-11-07 ｜ 赛道：PICO Spatial（Spatial SDK / Kotlin）
> 工程：`D:\工作区\pico-space-2026` ｜ 包名：`com.pico.spacedemo`

## 1. 当前工程规格

| 项 | 值 |
|---|---|
| 模板 | `pico-cli project create --template planar`（planar / volumetric / stage 三种） |
| PICO Spatial BOM | 6.1.9（`com.pico.spatial:bom`） |
| Gradle / AGP / Kotlin | 8.13 / 8.13.2 / 2.1.20 |
| compileSdk / minSdk / targetSdk | 35 / 35 / 35（Java 11，arm64-v8a） |
| 入口 | `SpatialApplication.onCreate → launch(::mainApp)`；`mainApp` 中用 `DefaultWindowContainer` + `WindowContainer(id="SecondaryWindow")` 声明多窗口 |
| 关键实验代码 | `Main.kt`（默认窗口 + 第二窗口）、`content/HomePage.kt`（标题/按钮/3D 模型 `asset://box.usdz`）、`content/SecondPage.kt` |
| 构建产物 | `app/build/outputs/apk/debug/app-debug.apk`（31.3 MB） |

## 2. 常用命令

```powershell
# 模拟器（AVD：Pico_6_0 或 Pico_Emulator_6_1）
pico-cli emulator start --avd Pico_Emulator_6_1
pico-cli emulator status / stop

# 构建（需 ANDROID_HOME；当前工程已用 local.properties 指定 SDK）
$env:ANDROID_HOME = "$env:LOCALAPPDATA\Android\Sdk"
Set-Location D:\工作区\pico-space-2026
.\gradlew.bat :app:assembleDebug --no-daemon

# 安装 / 启动 / 看日志 / 截图
pico-cli app install app\build\outputs\apk\debug\app-debug.apk --replace
pico-cli app launch com.pico.spacedemo
pico-cli app logcat
pico-cli capture screenshot -o D:\工作区\pico-space-2026\docs\screenshots\shot.png --replace
```

## 3. 本机环境现状（2026-11-07 修复后）

- PICO CLI：0.6.1（公共版）；PICO SDK 6.1 已装（`%LOCALAPPDATA%\PICO\sdk\6.1`，7.5 GB，含 Emulator 6.1.0 / templates / agent-vault）
- Android Studio 2025.1.3；Android SDK Platform 35 + Sources；build-tools 35/36/37
- JDK：primer 内置 JDK 21.0.12.1（`~\.pico\primer-cli\jdk\`）+ JAVA_HOME 微软 JDK 21
- Node.js 24.15.0、npm 11.12.1、Hyper-V/WHPX 已启用
- `pico-cli doctor`：critical checks 全绿；仅剩非阻塞警告（Spatial Editor 未安装、Claude Code/Codex 的 PICO 插件仍是 Unity 平台）

## 4. 今天做过的系统级修复（可回溯）

1. `pico-cli update -y`：0.5.0 → 0.6.1
2. 修复 primer 内置 JDK：缺少 `lib/tzdb.dat`，已从 `C:\Program Files\Microsoft\jdk-21.0.11.10-hotspot\lib\tzdb.dat` 复制补齐
3. `pico-cli perf doctor install --all`：安装 Perfetto Trace Processor 到 `C:\Users\NewUser\trace_processor`
4. 用户环境变量：`ANDROID_HOME`、`ANDROID_SDK_ROOT` 指向 `%LOCALAPPDATA%\Android\Sdk`；用户 PATH 追加 `platform-tools`（adb）
5. `~\.gradle\gradle.properties` 增加本地代理：`systemProp.http(s).proxyHost=127.0.0.1`、`proxyPort=7810`（Gradle 不自动读取系统代理；代理关闭时需删除这 4 行）
6. 工程 `gradle.properties` 增加 `android.overridePathCheck=true`（AGP 不允许非 ASCII 工程路径，`D:\工作区` 含中文，已实测可正常构建）
7. 生成 `local.properties`（sdk.dir / spatial.tools.dir），已被 `.gitignore` 忽略

## 5. 已知限制 / 注意事项

- 模拟器限制：无 SpatialML；立体窗口/手柄射线/手势不可靠；GPU 指标恒 0、上限约 60 FPS；性能与交互最终需真机验证
- Spatial Editor 未安装：`pico-cli editor install -y`（做 USD 3D 资产/ShaderGraph 时才需要）
- Agent 插件：之前安装的是 Unity 平台 `pico-unity-agentic-tools`；本赛道如需 Claude Code 的 spatial 插件，运行
  `pico-cli setup --agent-tool claude-code --platform spatial --region cn --scope local --project D:\工作区\pico-space-2026 --yes`（会切换该宿主的平台记录，执行前确认）
- 真机：赛事 FAQ 说明入围后申请真机调试；京沪穗字节工区调试窗口待官方公布
- 工程尚未 `git init`（提交要求：GitHub 仓库 + Commit ID）

## 6. 官方资料入口

- 官网：https://spaceprogram-cn.picoxr.com/
- 规则 PDF（含提交物/评分/奖励细则）：https://spaceprogram-cn.picoxr.com/docs/pico-space-program-rules.pdf
- 官方 llms.txt（Agent 直读）：https://developer-cn.picoxr.com/llmstxt/document/spatial/zh/llms.txt
- 本地知识库：`%LOCALAPPDATA%\PICO\sdk\6.1\agent-vault\spatial\`（documentation / api-reference / sample-snippets / experience）
- Sample：https://github.com/Pico-Developer/PICO-Spatial-SDK-Samples
- CLI npm：https://www.npmjs.com/package/@picoxr/pico-cli
