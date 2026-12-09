# Packages and components

`dsh-android-forge` is a monorepo: a required core bundle plus optional component bundles. **Installing the core does not install the optional packages.**

| Package | Directory | Required? | Role |
|---|---|---|---|
| `dsh-android-forge` | `packages/core` | yes | shared services, 17 tools, routes, left workshop, right Android tab, settings, adb/app/screen/input/logcat/files/performance/debug |
| `dsh-android-forge-avd` | `packages/avd` | no | AVD definitions, emulator lifecycle, snapshots, hardware config |
| `dsh-android-forge-build` | `packages/build` | no | Gradle, quick build, scaffold, signing |
| `dsh-android-forge-toolchain` | `packages/toolchain` | no | JDK/Gradle detection, download, switching |
| `dsh-android-forge-mumu` | `packages/mumu` | no | MuMu detection, identity, start/stop/connect |
| `dsh-android-forge-external` | `packages/external` | no | LDPlayer / BlueStacks / Nox / Genymotion / WSA detection and connect |
| `dsh-android-forge-wsl` | `packages/wsl` | no | WSL2 detection/configuration, Linux emulator start/stop and host adb bridge. Requires a user-provided WSL2 + Linux Android SDK/emulator/AVD. |
| `dsh-android-forge-appstudio` | `packages/appstudio` | no | project registry, candidate build/validate/promote, native debug scene checkpoint/restore, comment drafts, iteration prompts and a compact workbench page. Requires core + build for actual runs. |

## Install rules

1. Install the package in `packages/core` as `dsh-android-forge` first.
2. Install only the optional directories you need, each as its own local bundle in the same DSH profile.
3. Optional packages declare `dsh-android-forge` as a **peer dependency**. They import the core's public `dsh-android-forge/extension` entry and its stable `dsh-android-forge/lib/*` helpers.
4. Disabling an optional package removes its capability. Component-dependent tools answer with a readable "package not loaded" error; the rest of the core keeps working.

## Core without optional packages

Still available:

- environment and SDK detection/install, raw adb, AVD definitions listing (but not lifecycle), adb device listing;
- app install/uninstall/launch/force-stop/clear/package info/permissions;
- screenshot, UI tree, annotated screenshots, screen recording;
- tap/swipe/long-press/double-tap/gesture/scroll/key/text/tap_element/tap_label, plus live `touch` streams and `pinch` when the bundled scrcpy server is available;
- logcat, device files;
- performance snapshot/monitor/report/compare/Perfetto/heap/method trace;
- JDWP debugging and crash logs;
- test `am` and report parsing (`run` needs the build package);
- right-sidebar live screen and left workshop page for already-existing devices.

Not available: creating/starting/stopping AVDs, snapshots, hardware config, MuMu/third-party detection, JDK/Gradle switching, Gradle/quick builds, scaffolding, signing, Gradle test runs.

## Internal boundaries

- `lib/components/registry.js` — external emulator family registry. Optional emulator packages call `registerExternalComponent`; the core merges families into `EXTERNAL_FAMILIES` and invalidates detection.
- `lib/components/runtime.js` — host services (`env/settings/tasks/logger/adb`) plus named services (`toolchain`, `avd`, `emulator`, `build`). The core keeps async proxies; packages publish services here.
- `extension.js` — public extension entry. It re-exports the registry and runtime for official and third-party packages. `EXTENSION_API_VERSION` documents compatibility.
- `lib/external.js` — detection/merge/connect facade; it contains no per-emulator branches.

## Versioning

All official packages are versioned together (`2.4.0`). Optional packages require `dsh-android-forge@^2.4.0`; a package built against a different core major version should declare that explicitly and be tested against it.

See [`EXTENDING.md`](EXTENDING.md) for a third-party emulator package example.




