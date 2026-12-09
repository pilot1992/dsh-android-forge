# dsh-android-forge（安卓工坊）

[![CI](https://github.com/pilot1992/dsh-android-forge/actions/workflows/ci.yml/badge.svg)](https://github.com/pilot1992/dsh-android-forge/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

[English](README.md) | 中文

DeepSeek Harness 的安卓开发插件：把 Google 的安卓工具链、模拟器、adb 和 APK 构建能力交给会话，同时给用户一个能看设备、建模拟器、装 APK、跑 adb 的侧边栏页面，以及一个用来选工具链和路径的设置页。

![安卓工坊](docs/preview.svg)

## 包组成

这是一个**插件 bundle + 多个组件行**，不是多个独立插件。只安装一次，然后在 DSH 插件管理器里按需启用/停用组件行。

| 组件行 | 源码 | 提供 |
|---|---|---|
| `android-forge` | `packages/core` | 必需核心：17 个工具、左侧工坊、右侧「安卓」页签、设置、adb/设备/应用/画面/输入/日志/文件/性能/调试 |
| `android-forge-avd` | `packages/avd` | AVD 创建/启动/停止、快照、硬件参数、模拟器生命周期 |
| `android-forge-build` | `packages/build` | Gradle、免 Gradle 的 quick 构建、脚手架、release 签名 |
| `android-forge-toolchain` | `packages/toolchain` | JDK/Gradle 检测、下载、切换 |
| `android-forge-mumu` | `packages/mumu` | MuMu 实例检测、UUID/端口身份、启动/停止/连接 |
| `android-forge-external` | `packages/external` | LDPlayer/BlueStacks/Nox/Genymotion/WSA 检测与连接 |
| `android-forge-wsl` | `packages/wsl` | WSL2 运行时检测/配置、Linux 模拟器启动/停止、主机 adb 桥接 |
| `android-forge-appstudio` | `packages/appstudio` | 项目登记、candidate 构建/验证/应用、native debug scene 读写、点击评论、迭代提示和紧凑工作台页面 |

这些行共享同一个 [`extension.js`](packages/core/extension.js) 契约。停用某个组件行只会移除对应工具/服务，不会卸载整个插件，也不影响其他行。`packages/*` 是内部源码边界，不是可独立安装的插件。每个组件行在 `components/<row>/` 下都有自己的本地化标题、介绍和图标。

### 只启用核心行时

核心仍然是一个可用的 **adb + 实时操控 + 巡检 + 性能** 组件：环境/SDK/adb/设备列表、装应用、截图/UI/录屏、触控/捏合、logcat、设备文件、性能快照/trace、JDWP 调试、现成测试 APK；已存在的设备仍可在右侧画面和左侧工坊里操作。

但核心不能创建/启动 AVD、不能构建/签名 APK、不能切换 JDK/Gradle、不会自动发现 MuMu/第三方模拟器。依赖这些能力的工具会返回“组件未加载”的可读错误，而不是崩溃。

### 按需求选择组件组合

仍然只安装一次；下表只是说在插件管理器里启用哪些行，没列出的行可以关掉。

| 需求 | 建议启用的组件行 | 说明 |
|---|---|---|
| 只控制/自动化已经运行的真机或模拟器 | `android-forge` | SDK/adb、装现成 APK、实时画面、点按/输入、logcat、文件、性能、JDWP、`am` 跑测试 APK。不能构建 APK，也不能创建/启动 AVD。 |
| 日常 Android 开发，设备由自己启动 | `android-forge` + `android-forge-build` + `android-forge-toolchain` | 有构建/安装/启动和 JDK/Gradle 切换。需要插件帮你创建 Google 模拟器时再加 AVD。 |
| 从零开始做一个 app，全在本机完成 | `android-forge` + `android-forge-avd` + `android-forge-build` + `android-forge-toolchain` | 完整闭环：创建/启动 AVD、scaffold、quick/Gradle 构建、安装、启动、检查、迭代。 |
| MuMu 用户 | `android-forge` + `android-forge-mumu`（开发时再加 `build`/`toolchain`） | MuMu 身份、UUID/adb 端口、启动/停止/连接。只用 MuMu 不需要 `external`。 |
| LDPlayer / BlueStacks / Nox / Genymotion / WSA | `android-forge` + `android-forge-external`（开发时再加 `build`/`toolchain`） | 只做检测和 adb 连接，不猜商业模拟器的启动命令。如果也用 MuMu，再加 `mumu`。 |
| 在 WSL2 里跑模拟器 | `android-forge` + `android-forge-wsl`（开发时再加 `build`/`toolchain`） | WSL 行负责检测/配置 WSL2、启动 Linux emulator、桥接 adb。WSL2、Linux Android SDK 和 AVD 由用户提供。 |
| App Studio 视觉迭代 | `android-forge` + `android-forge-appstudio` + `android-forge-build` + `android-forge-toolchain`（目标设备在 WSL 时加 `wsl`，要建 Google AVD 时加 `avd`） | 项目登记、candidate、场景读写、评论和工作台。应用需要集成 debug scene bridge；目前是 native 适配器，Flutter/RN 和自动 agent session 还没做。 |
| 全功能 | 8 个行全部启用 | 适合探索；只有一种模拟器来源的机器没必要全开。 |

如果愿意用通用 shell 兜底，只开 core 也能写代码并手动跑 Gradle wrapper；但插件本身不会提供构建、AVD 生命周期或工具链切换，直到启用对应组件行。

## 状态

- 版本 2.5.2，主要在 Windows 10/11 + DSH 0.2.2-rc.3 上开发和验证。
- 核心没有运行时 npm 依赖；scrcpy server 作为 Apache-2.0 二进制随核心分发。
- 这是本地开发工具：它会通过 adb 执行命令、注入触控、读写设备文件；请只对你信任的设备和项目启用。

## 要求

| 项 | 要求 |
|---|---|
| DSH | 0.2.x（当前验证 0.2.2-rc.3） |
| 系统 | Windows 10/11；macOS/Linux 未验证（脚本和路径按 Windows 优先） |
| Android | SDK、platform-tools、build-tools、一个系统镜像；插件可以探测并提示缺什么 |
| 可选 | JDK / Gradle（构建）、MuMu / LDPlayer / BlueStacks / Nox / Genymotion / WSA（外部模拟器） |

装好后多出十七个工具：

| 工具 | 作用 |
|---|---|
| `android_env` | 探测 SDK / adb / 模拟器（含加速状态）/ build-tools / 平台 / 系统镜像 / JDK / Gradle / `android` CLI，并给出缺什么、怎么补 |
| `android_devices` | 列出 AVD、已连接设备、第三方模拟器，带状态、Android 版本、分辨率 |
| `android_avd` | 列出/创建/删除 AVD、列系统镜像、列设备配置、清用户数据 |
| `android_emulator` | 启动（可 headless/冷启动/清数据）、停止、重启、等启动完成、看日志 |
| `android_sdk` | 列包、安装（emulator、系统镜像、platforms、build-tools…）、删除、更新、接受许可 |
| `android_adb` | 透传任意 adb 命令 |
| `android_app` | 安装/卸载/启动/强停/清数据/列包/包信息/权限/前台窗口 |
| `android_input` | 点按、滑动、长按、双击、逐点拖动（gesture）、跨调用实时指针流（touch：begin → move* → end）、双指捏合（pinch，需 scrcpy 通道）、按屏幕比例滚动、按键、输入文本（ASCII 走 adb；中文给 selector 走 Android CLI）、按元素选择器点按（可用 expectText/expectGone 同一次调用验证）、按标注截图上的编号点按 |
| `android_screen` | 截图（存盘 + 结果里嵌预览，可要求带编号的标注图）、界面结构（树/扁平/带坐标的文本大纲）、录屏（record，3–180 秒 MP4） |
| `android_logcat` | 按包名/tag/优先级读日志，可先清空 |
| `android_files` | 设备文件管理：列目录、读文本、建目录、删除、重命名、pull/push、剩余空间 |
| `android_build` | `quick`（免 Gradle：Java 或 Kotlin，几秒出包）/ `gradle` / `scaffold`（quick / gradle / kotlin）/ `describe` / `keystore`（生成发布签名）；quick 和 gradle 都支持 `install=true` 直接装、`launch=true` 装完即启动 |
| `android_task` | 查看/等待/取消长任务（装 SDK 包、启动模拟器、装 APK、构建） |
| `android_toolchain` | 列出本机 JDK / Gradle（版本、来源、是否适配）、切换当前使用的那一个、按版本一键下载安装、删除插件装的工具链 |
| `android_perf` | 性能快照（CPU/PSS/堆/掉帧与分位/FPS/温度/电池/磁盘）、连续监测与报告（均值/p95/峰值 + CSV）、两段会话对比、Perfetto trace、Java 堆转储（hprof）、方法 trace（.trace） |
| `android_test` | 跑 Gradle 单元测试/仪器测试并解析 JUnit 报告，或对现成 APK 跑 `am instrument` |
| `android_debug` | JDWP 调试：attach 后可设断点、继续/单步、看变量/栈/线程、求值表达式；读 crash 日志 |

## 安装

### 从 GitHub Release 一键安装

`dsh plugin add` 支持直接装 Release 里的 tarball：安装到 profile 并把插件 bundle 加入 `dsh.profile.bundles`。只有一个安装命令：

```powershell
dsh plugin --profile desktop add https://github.com/pilot1992/dsh-android-forge/releases/download/v2.5.2/dsh-android-forge-2.5.2.tgz --ignore-scripts
```

然后打开「设置 → 插件」，按需启用/停用组件行。所有组件都在同一个 tarball 里，不需要分别下载或安装。

DSH Desktop 的 CLI 在 `resources/runtime/cli/bin/dsh.cmd`；把 `desktop` 换成实际 profile。tarball 里没有安装脚本，所以 `--ignore-scripts` 是安全的。Release 资产由 `release` workflow 在每个 `v*` tag 自动生成。

### 从本地 clone 安装

```powershell
git clone https://github.com/pilot1992/dsh-android-forge.git
```

1. 打开 DSH 的「设置 → 插件」，选择「安装本地插件」，指向**仓库根目录**，安装单个 `dsh-android-forge` bundle。
2. 在插件管理器里启用/停用组件行。
3. 改过 Host 代码后重新加载插件。

这个 bundle 没有发布到 npm；Release tarball 或从 clone 目录安装都可以。升级时 `git pull` 后重新加载插件。

## 快速开始

1. `android_env`：确认 SDK、adb、模拟器、build-tools 是否齐全。
2. 没有系统镜像：`android_sdk action=install packages=["system-images;android-35;google_apis;x86_64"]`（后台任务，用 `android_task` 等）。
3. 启用 **AVD** 组件后：`android_avd action=create name=demo image=android-35` 建一个 AVD。
4. `android_emulator action=start avd=demo` 启动并等待开机。
5. 右侧「安卓」页签里直接点按/拖动；或者 `android_app action=install` → `android_app action=launch`。
6. 启用 **Build** 组件后：`android_build action=scaffold template=quick projectDir=...` → `android_build action=quick install=true launch=true projectDir=...`。

## 页面

- **右侧边栏「安卓」页签**：像 WebGL 工作台一样挂在右栏——会话顶部的「安卓」按钮或右栏「+」里的「安卓工坊」打开，里面是设备下拉、实时画面、点按/滑动/长按/按键/输入文字。触控走常驻 scrcpy 控制通道（真 MotionEvent、低延迟、支持多点），不可用时自动回退到 adb 通道。
- **侧边栏 → 安卓工坊**：设备（状态、启动/停止/冷启动/清数据/删除、硬件配置、快照、截图预览、文件浏览器、装 APK、调试、adb 控制台）、新建（系统镜像 + 设备配置 + 参数；连接外部模拟器）、性能、测试（单元/仪器测试与报告）、日志（任务进度与输出）。
- **操控台**：独立全窗口控制面——设备下拉、实时画面、工具条、文字输入、元素/检查器；单击=点按、滚轮=滚动、双击=双击、按住=长按、拖动=手指轨迹。
- **测试与调试**：「测试」标签页跑单元/仪器测试并解析 JUnit 报告（通过/失败/跳过、耗时、失败堆栈），也能对现成测试 APK 跑 am instrument；设备卡片「调试」打开 JDWP 面板——附加、设断点、继续/单步、变量/调用栈/线程、求值、崩溃日志。
- **设备文件**：设备卡片「文件」打开文件浏览器——面包屑、目录/大小/时间、下载/上传/重命名/删除/新建文件夹、剩余空间。
- **性能监测**：设备卡片上的「性能」打开监测面板——选应用后一键快照，或开始连续采样（默认 1 秒一个点）看 CPU / 内存 / 帧率曲线，停止后出摘要（均值/p95/峰值/掉帧率）并导出 CSV；调优前后可以对比两次会话；需要深入分析时抓 Perfetto trace、Java 堆转储（用 Studio Memory Profiler/MAT 打开）或方法 trace（用 Studio CPU Profiler 打开）。
- **画面操控**：点设备卡片上的「操控」打开实时控制窗口——约 6–10 fps 的实时画面（adb 长连接在设备端循环 `screencap`），可以直接点按、拖动（滑动）、长按，用工具栏发返回/主页/多任务/回车/删除/电源，或往输入框里打字（中文自动走 Android CLI 找到焦点输入框）；「元素」开关会把界面树里的可点元素叠加到画面上，点框就等于点那个控件。流断了会给出原因和重试/静态截图回退。
- **设置 → 安卓工坊**：工具链（自动 / Android CLI / 经典 SDK 工具）、检测结果与「重新检测」、各工具路径覆盖、模拟器默认参数、外部模拟器开关、构建默认值、界面刷新、画面流帧率与停止延迟。
- **设置 → 工具链 / 操控**：工具链页一键切换或安装 JDK/Gradle；操控页调拖动模式、长按阈值、滚轮速度、画面流参数。

## 触控后端

实时画面上的触控优先走随插件分发的 scrcpy-server 5.0.1（Apache-2.0，见 `vendor/LICENSE.scrcpy`）：它以 shell 身份常驻、通过 `InputManager.injectInputEvent` 注入真实 MotionEvent，拖动是逐帧 MOVE，滚动是原生 `ACTION_SCROLL`。首次打开画面时后台预热；服务端无法启动（例如设备禁止 shell 注入）时自动回退到一条常驻 `adb shell` 的 `input motionevent` 通道，再不行才用旧的 gesture 回放。

## 第三方代码

- `vendor/scrcpy-server-5.0.1`：scrcpy 5.0.1 的独立 server（Apache-2.0），用于低延迟触控/滚动注入；版权与许可见 `vendor/NOTICE.scrcpy` 和 `vendor/LICENSE.scrcpy`。插件只把它 push 到 `/data/local/tmp/scrcpy-server.jar` 以 shell 身份运行，未修改二进制。
- 插件自身代码以 MIT 发布；第三方组件的许可证见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

## 配置

设置存在 `<DSH_HOME>/android-forge/settings.json`（默认 `~/.dsh/android-forge/settings.json`），与页面读写的是同一份校验逻辑。所有路径留空表示「自动探测」。插件本身没有 `Config` 表单，因为 profile 安装拿不到 schemastery；改设置请用设置页或用工具 `android_env` 看当前值。

## 设计

- `index.js` 装配服务：settings → env → adb → tasks → avd/emulator/external/apps/inspect/sdk/build → devices → actions → tools+routes。
- `packages/core/lib/actions.js` 是**操作层**：每个用户可见动作只有一份实现，工具和 HTTP 路由都调它。
- `packages/core/lib/process.js` 是唯一启动外部进程的地方：`.bat` 通过 `cmd.exe` + verbatim 参数正确传参、超时杀进程树、UTF-8（可选 GBK）解码、输出裁剪。
- `packages/core/lib/env.js` 缓存探测结果，`packages/core/lib/devices.js` 把 AVD / adb 设备 / 第三方模拟器合并成一个列表（用 `android_id` 去重，MuMu 的 `emulator-5554` 与 `127.0.0.1:16384` 会合成一条）。
- `packages/core/lib/streamer.js` 是画面操控的后端：每个被观看的设备保留一条 `adb exec-out sh -c 'while true; do screencap -p; sleep 0.06; done'` 长连接，把连续 PNG 切帧成内存里的最新帧（本机实测 ~6–10 fps、~100ms 间隔），按观看者引用计数启停、空闲 20s 自动收；浏览器侧是一个 `multipart/x-mixed-replace` 的 MJPEG 流，点按/滑动/按键/文本走 `/control`（和设备像素同一坐标系）。
- `packages/build/quick.js` 不依赖 Gradle：aapt2 compile/link → javac（`-source 8 -target 8 -bootclasspath android.jar`）→ d8 → 把 `classes.dex` 写回 APK → zipalign（并用 `-c -p 4` 复核对齐）→ apksigner（默认参数即产出 v2/v3 签名，Android 7+ 可直接安装）。

## 限制

- `adb input text` 只支持 ASCII；要往输入框里打中文，用 `android_input` 的 `text` 并给出 `selector`（内部走 Android CLI 的 `input text`）。
- 界面结构来自 Android CLI 的 layout 或 `uiautomator`；Compose/自绘控件可能拿不到文字。部分模拟器镜像上 `uiautomator dump` 会被系统杀掉（exit 137），此时优先用 Android CLI（工具链保持 `auto` 即可，classic 模式失败时会自动改用 CLI）。
- 截图上的 `#N` 编号是图像识别出来的：可能把一个控件拆成几块、编号也不是阅读顺序，精确点按优先用 `tap_element` 或坐标。
- 第三方模拟器：MuMu 可以启动/停止/连接；其他家族只做检测和连接（不猜它们的启动命令）。在设置里「停用」后，页面仍会显示正在运行的实例，但工具与页面都不会对它执行操作。
- **组件化**：只安装一个 `dsh-android-forge` bundle；核心、AVD、构建、工具链、MuMu、第三方模拟器、WSL、App Studio 都是同一 bundle 里的组件行，在插件管理器里按需启用/停用。源码分别在 `packages/*`，它们是内部边界，不是独立安装的插件。组件通过 `dsh-android-forge/extension` 的 `registerExternalComponent` / `onHostReady` 注册；停用某行只会返回“组件未加载”，不会带崩其他功能。第三方要加一个模拟器家族，仍可新建自己的 DSH bundle 并调用 `registerExternalComponent`；接口和示例见 [`docs/EXTENDING.md`](docs/EXTENDING.md)。
- 删除 AVD、清用户数据不可逆：页面上的这两个按钮有二次确认；agent 调用工具时没有确认对话框，应当先跟用户确认再执行。
- Gradle 构建需要 Gradle 支持的 JDK（Gradle 8.x 一般 17/21）；本机若 JDK 太新会报 `Unsupported class file major version`，在设置里指定 Java Home 即可，快速构建不受影响。同一时间只能有一个 Gradle 构建使用默认 `GRADLE_USER_HOME`。

## 参考与净室说明

这个插件是对着 DSH 和 Android API 独立实现的。阅读过哪些社区插件、采用了哪些行为/打包思路、哪些刻意没有搬，见 [docs/REFERENCES.md](docs/REFERENCES.md)。

## 测试

先安装工作区链接（根目录）：

```powershell
npm install --no-package-lock
```

Windows 上跑全部 26 个测试文件（按文件名串行，任何一个失败都会非零退出）：

```powershell
pwsh -File test/all.ps1
```

单个文件也可以直接跑：

```powershell
node test/core.test.mjs
```

`test/core.test.mjs` 覆盖工具函数、设置持久化与损坏隔离、任务生命周期、进程超时/批处理引号、adb 输出解析、AVD 文件解析，以及一次真实环境探测；其余模块各有自己的测试文件：`avd` / `avd-extra` / `emulator` / `inspect` / `app` / `build` / `control` / `stream` / `perf` / `toolchain` / `tests` / `debug` / `kotlin` / `quick-kotlin` / `signing` / `files` / `record` / `tools` / `spine` / `client` / `gradle-agp` / `touch` / `scrcpy` / `components`，以及真实 HTTP 路由回归 `routes-files.test.mjs`（共 26 个文件）。需要真实设备或下载的用例默认跳过，可用 `FORGE_E2E` / `FORGE_FILES_E2E` / `FORGE_TEST_E2E` / `FORGE_DEBUG_E2E` / `FORGE_PERF_TRACE` / `FORGE_KOTLIN_E2E` / `FORGE_TOOLCHAIN_E2E` / `FORGE_AGP_E2E` 打开。

CI 在 Windows 上跑单元测试子集和全部 JS 语法检查；真实设备/下载类用例需要本地环境。

## 安全

插件通过 adb 执行命令、注入触控、读写设备文件；AVD 删除、清数据、卸载应用等操作不可逆。工具调用没有二次确认，agent 应先征得用户同意。漏洞报告方式见 [SECURITY.md](SECURITY.md)。

## 许可证

MIT，见 [LICENSE](LICENSE)。第三方组件许可见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

















