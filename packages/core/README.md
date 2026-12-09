# dsh-android-forge (core component)

Core Android workshop for DeepSeek Harness. It is the required `android-forge` component row inside the single `dsh-android-forge` bundle; it is not a separately installed plugin.

It provides 17 agent tools (environment/SDK/adb, devices, apps, screen, input, logcat, files, performance, debugging), the left workshop page, the right-sidebar Android tab, settings, and the public `dsh-android-forge/extension` API.

The same bundle also contains these optional component rows:

- `android-forge-avd` — AVD and emulator lifecycle
- `android-forge-build` — Gradle, quick build, scaffolding, signing
- `android-forge-toolchain` — JDK/Gradle
- `android-forge-mumu` — MuMu
- `android-forge-external` — LDPlayer / BlueStacks / Nox / Genymotion / WSA
- `android-forge-wsl` — WSL2 runtime detection, Linux emulator start/stop and host adb bridge
- `android-forge-appstudio` — project registry, candidate builds, native debug-scene checkpoint/restore and comment drafts

See the repository [README](../../README.md), [component guide](../../docs/COMPONENTS.md), and [extension guide](../../docs/EXTENDING.md).

MIT licensed.
