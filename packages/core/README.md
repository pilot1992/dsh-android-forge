# dsh-android-forge (core)

Core Android workshop for DeepSeek Harness. This package is required; install it before any optional capability package.

It provides 17 agent tools (environment/SDK/adb, devices, apps, screen, input, logcat, files, performance, debugging), the left workshop page, the right-sidebar Android tab, settings, and the public `dsh-android-forge/extension` API.

Optional packages live in the repository's `packages/` directory:

- `dsh-android-forge-avd` — AVD and emulator lifecycle
- `dsh-android-forge-build` — Gradle, quick build, scaffolding, signing
- `dsh-android-forge-toolchain` — JDK/Gradle
- `dsh-android-forge-mumu` — MuMu
- `dsh-android-forge-external` — LDPlayer / BlueStacks / Nox / Genymotion / WSA
- `dsh-android-forge-wsl` — WSL2 runtime detection, Linux emulator start/stop and host adb bridge
- `dsh-android-forge-appstudio` — project registry, candidate builds, native debug-scene checkpoint/restore and comment drafts

See the repository [README](../../README.md), [component guide](../../docs/COMPONENTS.md), and [extension guide](../../docs/EXTENDING.md).

MIT licensed.
