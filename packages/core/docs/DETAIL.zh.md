# 安卓工坊

「安卓工坊」把 Google 的安卓开发工具链接进 DeepSeek Harness：一个会话可以自己探测环境、连接设备、装应用、点按截图、读日志，按需加上模拟器、构建、工具链和第三方模拟器支持。

## 组件组成

`dsh-android-forge` 是一个 bundle + 多个组件行；核心行必需，其余可在插件管理器里启用/停用。

| 组件行 | 负责 | 停用时 |
|---|---|---|
| `android-forge`（`packages/core`） | 共享服务、17 个工具、路由、侧边栏、右侧「安卓」页签、设置页、adb/设备/应用/画面/输入/日志/文件/性能/调试 | 整个插件不可用 |
| `android-forge-avd`（`packages/avd`） | AVD 定义、模拟器进程、快照、硬件参数 | AVD/模拟器动作报「组件未加载」 |
| `android-forge-build`（`packages/build`） | Gradle / quick / scaffold / 签名 | 构建/签名报「组件未加载」 |
| `android-forge-toolchain`（`packages/toolchain`） | JDK / Gradle 检测、安装、切换 | 工具链工具报「组件未加载」 |
| `android-forge-mumu`（`packages/mumu`） | MuMu 检测、实例身份、启动/停止/连接 | MuMu 实例不出现，其他设备不受影响 |
| `android-forge-external`（`packages/external`） | LDPlayer / BlueStacks / Nox / Genymotion / WSA 检测（只连接） | 这些模拟器不自动出现，可手动填地址 |
| `android-forge-wsl`（`packages/wsl`） | WSL2 运行时检测/配置、Linux 模拟器启动/停止和主机 adb 桥接 | WSL 工具报「组件未加载」 |
| `android-forge-appstudio`（`packages/appstudio`） | 项目登记、candidate 构建/验证/应用、native scene 读写、评论和迭代提示 | App Studio 工具报「组件未加载」 |

只启用核心行时，仍可用 adb、装应用、实时画面/触控、截图/UI、日志、文件、性能、调试；不能建/启动 AVD、构建/签名、切换 JDK/Gradle、自动发现 MuMu/第三方模拟器，也没有 WSL/App Studio。完整说明见 `docs/COMPONENTS.md`。

## 能做什么

以下能力由核心行和已启用的组件行共同组成。

- **环境探测与工具链**：找到 SDK（`ANDROID_HOME`、注册表、常见目录）、platform-tools、build-tools、平台、系统镜像、cmdline-tools、`android` CLI、JDK、Gradle，给出缺什么、怎么补；列出本机所有 JDK/Gradle（版本、厂商、是否适配当前 Gradle），一键切换，或从 Adoptium / Microsoft 镜像下载安装 JDK 17/21、从 services.gradle.org 安装指定 Gradle（支持断点续传）。
- **模拟器**：从系统镜像创建 AVD、启动（headless / 冷启动 / 清数据 / **从快照启动**）、等待就绪、停止、删除、清数据；查看和修改 AVD 硬件参数（内存、Java 堆、摄像头、GPS、键盘、麦克风、传感器、data 分区、设备外框、GPU），改完提示重启；快照可保存/加载/删除（保存约 3.5 秒，从快照启动约 8 秒，冷启动约 60 秒）。
- **第三方模拟器**：自动识别已安装的 MuMu / LDPlayer / BlueStacks / Nox / Genymotion / WSA，按记录连接 adb 端口，能启动/停止的就地控制；也能手动填 `host:port`。
- **设备与 adb**：统一列出 AVD、已连接设备、外部模拟器（按 `android_id` 去重），透传任意 adb 命令。
- **应用与交互**：安装/卸载/启动/强停/清数据/包信息/权限；按坐标或按元素点按、滑动、长按、双击、逐点拖动（`gesture`）、按屏幕比例滚动、按键、输入文本（ASCII 走 adb；中文给选择器走 Android CLI）；按标注截图上的编号点按。
- **实时操控**：设备卡片「操控」、左侧「操控台」或**右侧边栏「安卓」页签**（会话顶部「安卓」按钮打开）都能看实时画面（adb 长连接，约 2–10 fps，按画面复杂度），鼠标即手指：单击点按、拖动逐帧发送 MOVE（不再等松手回放）、滚轮原生滚动、双击、按住长按；工具条发返回/主页/多任务/回车/删除/电源，中文输入自动找焦点输入框；「元素」模式点框即点控件，「检查」模式显示节点属性与搜索；断流有原因、重试和静态截图回退。触控优先走随插件分发的 scrcpy-server 5.0.1（Apache-2.0，真 MotionEvent、低延迟），不可用时回退到常驻 adb shell。
- **观察**：截图（工具按会话工作目录、页面按 `~/.dsh/android-forge/shots` 存盘，并嵌预览图，可带编号标注）、界面结构（树 / 扁平 / 带坐标文本）、logcat（按包名、tag、级别、缓冲区）；屏幕录制 3–180 秒，MP4 自动拉回本地；设备文件浏览器可以列目录、读文本、建目录、删除、重命名、上传/下载（含剩余空间；下载会把整份文件先拉回 Host 临时目录，超过 64 MB 时页面改为让浏览器直接流式下载）。
- **构建**：`quick` 用 aapt2 + javac(+kotlinc) + d8 + zipalign + apksigner 直接出包，不需要 Gradle——支持 Java、Kotlin 和混合工程（首次构建自动下载 Kotlin 编译器）；`gradle` 在真实工程里跑任务并回报产物；`scaffold` 生成 quick / gradle / kotlin 三种最小工程；`keystore` 生成发布签名，release 构建可直接用它签名（Gradle 走 `android.injected.signing.*`）。
- **测试与调试**：跑 Gradle 单元测试 / 仪器测试并解析 JUnit 报告（通过/失败/跳过、耗时、失败堆栈），对现成 APK 跑 `am instrument`；JDWP 调试可 attach、设断点、继续/单步、看局部变量/调用栈/线程、求值表达式，还能读 crash 缓冲。
- **性能**：快照（应用 CPU/PSS/Java/Native 堆、系统负载与空闲内存、gfxinfo 掉帧率与分位、最近 FPS、温度、电池、磁盘）、连续监测（均值/p95/峰值 + CSV 导出）、两段会话对比、Perfetto trace。

## 界面

- 侧边栏 **安卓工坊**：设备（状态、启动/停止/冷启动/清数据/删除、硬件配置、快照、截图预览、装 APK、adb 控制台）、新建、性能（快照、连续采样曲线、会话对比、Perfetto）、日志（后台任务进度与输出）。
- 侧边栏 **操控台**：独立的实时控制页，设备下拉 + 画面 + 工具条 + 文字输入 + 元素/检查器，附操作提示。
- **设置 → 安卓工坊**：工具链选择、检测结果与重新检测、路径覆盖、模拟器默认参数、外部模拟器开关、构建默认值、界面刷新、画面流。
- **设置 → 工具链**：当前 JDK/Gradle、检测到的全部版本（含兼容性）、一键下载安装、删除已装版本、安装目录、发布签名（keystore/别名/密码/环境变量、生成与校验）。
- **设置 → 操控**：长按阈值、点击容差、按下涟漪、拖动方式、滚轮与滚动速度，以及画面流帧率/宽度/保留时间。

## 限制

- `adb input text` 只支持 ASCII；中文要带选择器走 Android CLI（会先找焦点输入框）。
- 界面结构来自 `uiautomator` / Android CLI 的 layout；Compose / 自绘控件可能拿不到文字。
- 代码级调试只对 debuggable 的 debug 构建有效，结果是文本级；不做原生崩溃符号化。
- Compose 工程必须用 Gradle（quick 构建会明确提示），这是有意的取舍。
- 第三方模拟器只做「连接 + 能启动就启动」，创建/删除实例仍由各自的工具负责。
- 删除 AVD、清用户数据、删除快照不可逆：页面有二次确认；agent 调用工具时没有对话框，应先跟用户确认。
- Gradle 构建需要 Gradle 支持的 JDK（8.x/9.x 一般 17–23）；JDK 太新会报 `Unsupported class file major version`，用工具链页切换或安装一个合适的即可。
- 签名密码存在设置文件里是明文，建议用「环境变量名」字段。
- 平台目前是 Windows。


