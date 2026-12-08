# 安卓工坊组件说明

`dsh-android-forge` 是**一个 bundle / 一个 npm 包**，通过 `cordis.patch.yml` 插入 6 个 loader 组件。它们不是 6 个独立插件，而是同一 package 的 6 个入口；插件详情页会按行分别列出。

## 总览

| 组件 id | moduleName | 角色 | 依赖 | 缺失时 |
|---|---|---|---|---|
| `android-forge` | `dsh-android-forge` | 主组件：共享服务、17 个工具、路由、左侧面板、右侧「安卓」页签、设置页 | 无（宿主） | 整个插件不可用 |
| `android-forge-mumu` | `dsh-android-forge/mumu` | MuMu 模拟器生命周期与实例识别 | 主组件的 host services | MuMu 实例不再出现，其他模拟器/AVD 不受影响 |
| `android-forge-external` | `dsh-android-forge/external` | LDPlayer / BlueStacks / Nox / Genymotion / WSA 的检测（只连接） | 主组件的 host services | 这些模拟器不再被自动发现，可手动填 adb 地址 |
| `android-forge-toolchain` | `dsh-android-forge/toolchain` | JDK / Gradle 检测、下载安装、切换 | 主组件的 host services | 工具链工具报「组件还没加载」，设备/构建描述仍可用 |
| `android-forge-avd` | `dsh-android-forge/avd` | AVD 定义、模拟器进程、快照、硬件参数 | 主组件的 host services（含 adb） | AVD/模拟器动作报「组件还没加载」，adb 设备仍可见 |
| `android-forge-build` | `dsh-android-forge/build` | Gradle / quick / scaffold / signing | 主组件的 host services | 构建/签名报「组件还没加载」，设备/画面不受影响 |

加载方式（`cordis.patch.yml`）：

```yaml
- insert:
    - id: android-forge
      name: dsh-android-forge
    - id: android-forge-mumu
      name: dsh-android-forge/mumu
    - id: android-forge-external
      name: dsh-android-forge/external
    - id: android-forge-toolchain
      name: dsh-android-forge/toolchain
    - id: android-forge-avd
      name: dsh-android-forge/avd
    - id: android-forge-build
      name: dsh-android-forge/build
```

主组件先创建共享服务，再通过 `lib/components/runtime.js` 发布 `env/settings/tasks/logger/adb`；兄弟组件在 `onHostReady` 里构建自己的服务并注册。加载顺序不影响结果，插件重载时兄弟组件会重新绑定新的 host services。

---

## 1. `android-forge`（主组件）

**职责**

- 共享服务：`settings`、`env`、`adb`、`tasks`、`sdk`、`devices`、`actions`、`routes`、`tools`。
- 17 个 agent 工具：`android_env`、`android_sdk`、`android_avd`、`android_emulator`、`android_devices`、`android_app`、`android_screen`、`android_input`、`android_logcat`、`android_build`、`android_test`、`android_toolchain`、`android_files`、`android_debug`、`android_perf`、`android_adb`、`android_task`。
- 左侧「安卓工坊」面板：设备、创建、外部模拟器、性能、测试、日志、文件。
- 右侧「安卓」页签：实时画面、鼠标/触摸触控、按键、输入、滚动；触控优先 scrcpy，回退 adb。
- 设置页：路径、模拟器、默认值、构建、截图、UI、流、控制、工具链、签名。
- 三条数据流：工具 / 页面共享同一套 `actions`；设备上下文每轮注入；模型指导（GUIDANCE）随插件注册。

**为什么它是主组件**

其他五个组件都依赖它的 settings/adb/tasks；把它拆掉就没有宿主。它只保留这些共享基础设施和 UI，不包含 MuMu、外部模拟器、JDK/Gradle、AVD 生命周期、构建实现。

**缺失时**：整个插件不可用。

---

## 2. `android-forge-mumu`（MuMu 组件）

**职责**

- 通过进程名、安装目录、`MuMuManager.exe` 找到 MuMu。
- 调用 manager 的 `info` / `control`：列出实例、启动、停止、查询状态。
- 从 `vms/<instance>/configs/vm_config.json` 读取持久 adb 端口（`info` 只在运行时才有端口）。
- 用 `remote_target_uuid` 作为实例身份，避免把 `emulator-5554` 这种会被下一个 AVD 复用的名字当成身份。
- 端口规则：`127.0.0.1:(5555 + 2*index)`（MuMu 的约定）。
- 启动/停止后轮询 `player_state`，因为 manager 命令立即返回，不能信退出码。

**边界**

- 只处理 MuMu；不替 MuMu 做 AVD 管理，也不影响 Google AVD。
- 没有安装 MuMu 时组件仍加载，只是检测不到实例。
- 支持手动保存实例；组件被禁用后，保存记录不会再自动出现（`EXTERNAL_FAMILIES` 里没有该家族）。

**缺失时**：MuMu 实例从 `android_devices` 消失，其他模拟器/AVD 不受影响。

---

## 3. `android-forge-external`（其他模拟器检测组件）

**职责**

- 检测 LDPlayer、BlueStacks、Nox、Genymotion、Windows Subsystem for Android。
- 通过进程名、安装目录、常见 adb 端口生成记录。
- 只提供「连接」：不猜启动命令、不提供启动/停止/删除。
- 手动保存的 `host:port` 会合并进记录，优先级高于自动检测。

**为什么只连接**

商业模拟器的启动参数没有稳定文档；猜错可能损坏用户数据。MuMu 有文档化的 manager CLI，所以它的生命周期单独放在 `android-forge-mumu`；其余家族只做“发现 + adb connect”。

**缺失时**：这些模拟器不再自动出现；用户仍可在「外部模拟器」里手动填 `host:port` 连接。

---

## 4. `android-forge-toolchain`（JDK/Gradle 组件）

**职责**

- 探测本机 JDK、Gradle（版本、路径、来源）。
- 判断 JDK 是否适配当前 Gradle（例如 JDK 27 对 Gradle 9 太新）。
- 一键下载安装 Adoptium JDK 17/21、Gradle 稳定版。
- 切换当前使用的 JDK / Gradle，删除插件装出来的工具链。
- 设置页「工具链」和 `android_toolchain` 工具共用同一服务。

**边界**

- 只负责工具链管理，不负责构建；构建在 `android-forge-build`。
- 安装是后台任务，进度/取消走 `android_task`。
- 主组件通过 `runtime.js` 的 `getToolchainService()` 代理调用；组件缺失时 `android_toolchain` 返回可读错误，不会崩。

**缺失时**：工具链工具不可用；已有 JDK/Gradle 仍可被构建使用（设置里的路径不变）。

---

## 5. `android-forge-avd`（AVD/模拟器组件）

**职责**

- AVD 定义：列出、创建、删除、清数据、硬件参数读取/修改。
- Google 模拟器进程：启动、停止、重启、等待启动完成、日志、状态。
- 快照：保存、加载、删除、列出。
- AVD 运行判定：本插件启动的 emulator state + adb 里 Google AVD console 的 `emu avd name`。
- 安全策略：删除/清数据/改配置前 fail-closed；探测不到或 booting 时按“可能在运行”拒绝，避免删到活着的 AVD。

**边界**

- 只管 Google AVD；MuMu/其他模拟器不在这里。
- 依赖主组件的 `env`、`settings`、`adb`、`tasks`；没有 adb 时无法判断运行状态。
- 不负责安装系统镜像；镜像用 `android_sdk`。

**缺失时**：AVD 列表和模拟器动作不可用；`android_devices` 仍能显示 adb 设备和外部模拟器。

---

## 6. `android-forge-build`（构建组件）

**职责**

- `quick`：aapt2 + javac（+ kotlinc）+ d8 + apksigner，不依赖 Gradle，几秒出 APK；适合 agent 快速迭代。
- `gradle`：在真实项目里跑 Gradle 任务，支持 debug/release、签名注入、Gradle user home 回退。
- `scaffold`：生成 quick / gradle / kotlin 最小工程。
- `signing`：查看/生成/描述 keystore，release 构建注入签名。
- `quick` 的 debug 模式会加 aapt2 `--debug-mode`，保证 APK 可 `run-as`、jdb、heap、method-trace。
- `android_build quick` 可带 `install=true` / `launch=true`，构建→安装→启动一次完成。

**边界**

- 不管理 AVD；构建前设备解析由主组件 `devices` 完成。
- `quick` 面向小工程：资源/Manifest 简单；复杂依赖、Compose、多模块用 Gradle。
- 测试运行器仍在主组件，通过 gradle 代理调用本组件的 `gradle.build`。

**缺失时**：构建/签名工具报「组件还没加载」；设备、画面、adb、AVD 不受影响。

---

## 组件之间的共享

- `lib/components/registry.js`：外部模拟器组件的注册表。`mumu` 和 `external` 各注册自己的 family/factory；主组件监听变化，维护 `EXTERNAL_FAMILIES`，并让 `external` 失效重查。
- `lib/components/runtime.js`：主组件发布 host services；`toolchain`、`avd`、`build` 在 `onHostReady` 里构建服务；主组件用异步代理调用，组件缺失时返回 `{ ok:false, message }`。
- 外部模拟器 facade：`lib/external.js` 只做检测/记录/连接，不包含具体模拟器分支；具体家族在组件文件里。

## 组件被禁用/缺失时的表现

| 操作 | 表现 |
|---|---|
| `android_devices` | 仍列 AVD 定义 + adb 设备；少了被禁用组件的记录 |
| `android_screen` / `android_input` | 不受影响 |
| `android_avd` / `android_emulator` | 返回「AVD/模拟器组件还没加载」 |
| `android_toolchain` | 返回「工具链组件还没加载」 |
| `android_build` | 返回「构建组件还没加载」 |
| MuMu / 外部模拟器 | 对应实例消失；可手动填 adb 地址连接 |

## 相关文件

- `lib/components/README.md`：组件接口与新增家族步骤。
- `lib/components/mumu.js`、`external-emulators.js`：两个外部模拟器组件。
- `lib/components/toolchain-plugin.js`、`avd-plugin.js`、`build-plugin.js`：三个服务型组件入口。
- `lib/components/runtime.js`、`registry.js`：共享桥。
