# Plugin components

`dsh-android-forge` is **one installable plugin bundle** with multiple component rows. The bundle's [`cordis.patch.yml`](../cordis.patch.yml) mounts every row; DSH Plugin Manager can enable or disable each row independently. The `packages/*` directories are internal source boundaries, not separately installed plugins.

| Component row | Source | Required? | Role |
|---|---|---|---|
| `android-forge` | `packages/core` | yes | shared services, 17 tools, routes, left workshop, right Android tab, settings, adb/app/screen/input/logcat/files/performance/debug |
| `android-forge-avd` | `packages/avd` | no | AVD definitions, emulator lifecycle, snapshots, hardware config |
| `android-forge-build` | `packages/build` | no | Gradle, quick build, scaffold, signing |
| `android-forge-toolchain` | `packages/toolchain` | no | JDK/Gradle detection, download, switching |
| `android-forge-mumu` | `packages/mumu` | no | MuMu detection, identity, start/stop/connect |
| `android-forge-external` | `packages/external` | no | LDPlayer / BlueStacks / Nox / Genymotion / WSA detection and connect |
| `android-forge-wsl` | `packages/wsl` | no | WSL2 detection/configuration, Linux emulator start/stop and host adb bridge. Requires a user-provided WSL2 + Linux Android SDK/emulator/AVD. |
| `android-forge-appstudio` | `packages/appstudio` | no | project registry, candidate build/validate/promote, native debug scene checkpoint/restore, comment drafts, iteration prompts and a compact workbench page. Requires the build row for actual runs. |

Each row has its own localized `meta.title`/`meta.description` and SVG icon under `components/<row>/`; the package exports the matching `./components/<row>/locale/*.json` and `./components/<row>/icon` subpaths so Plugin Manager can render them without activating the row.

## Install and enable rules

1. Install the single bundle from the repository root / release tarball. Do not install `packages/*` as separate plugins.
2. Open DSH Plugin Manager and enable or disable component rows. Disabling a row removes its tools/services; the bundle and other rows keep working.
3. All rows share `packages/core/extension.js`; component source imports the core helpers relatively, so one tarball is self-contained.
4. Component-dependent tools answer with a readable "component not loaded" error while a row is disabled.

## Core row without other rows

Still available:

- environment and SDK detection/install, raw adb, AVD definitions listing (but not lifecycle), adb device listing;
- app install/uninstall/launch/force-stop/clear/package info/permissions;
- screenshot, UI tree, annotated screenshots, screen recording;
- tap/swipe/long-press/double-tap/gesture/scroll/key/text/tap_element/tap_label, plus live `touch` streams and `pinch` when the bundled scrcpy server is available;
- logcat, device files;
- performance snapshot/monitor/report/compare/Perfetto/heap/method trace;
- JDWP debugging and crash logs;
- test `am` and report parsing (`run` needs the build component);
- right-sidebar live screen and left workshop page for already-existing devices.

Not available: creating/starting/stopping AVDs, snapshots, hardware config, MuMu/third-party detection, JDK/Gradle switching, Gradle/quick builds, scaffolding, signing, Gradle test runs.

## Internal boundaries

- `packages/core/lib/components/registry.js` — external emulator family registry. Component rows call `registerExternalComponent`; the core merges families into `EXTERNAL_FAMILIES` and invalidates detection.
- `packages/core/lib/components/runtime.js` — host services (`env/settings/tasks/logger/adb`) plus named services (`toolchain`, `avd`, `emulator`, `build`). The core keeps async proxies; component rows publish services here.
- `packages/core/extension.js` — public extension entry. It re-exports the registry and runtime for internal and third-party components. `EXTENSION_API_VERSION` documents compatibility.
- `packages/core/lib/external.js` — detection/merge/connect facade; it contains no per-emulator branches.

## Versioning

The bundle and internal component sources are versioned together (`2.5.2`). Component rows are mounted by the root `cordis.patch.yml`; there is no per-component install or peer dependency. A third-party extension outside this repository can still declare `dsh-android-forge@^2.5.2` and call the public extension API.

See [`EXTENDING.md`](EXTENDING.md) for a third-party emulator example.






