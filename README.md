# dsh-android-forge

[![CI](https://github.com/pilot1992/dsh-android-forge/actions/workflows/ci.yml/badge.svg)](https://github.com/pilot1992/dsh-android-forge/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Android workshop for DeepSeek Harness: Google's Android toolchain, device control, APK builds, tests, debugging and performance profiling — as agent tools plus a live right-sidebar panel.

English | [中文](README.zh.md)

![Android workshop](docs/preview.svg)

## Packages

This repository is a monorepo. **The core is required; every other package is optional and installed separately.** Install only the pieces you need.

| Package | Directory | Installed as | What it adds |
|---|---|---|---|
| `dsh-android-forge` | `packages/core` | required core bundle | 17 agent tools, left workshop page, right-sidebar Android tab, settings, adb/device/app/screen/input/logcat/files/performance/debugging |
| `dsh-android-forge-avd` | `packages/avd` | optional bundle | create/start/stop AVDs, snapshots, hardware config, emulator lifecycle |
| `dsh-android-forge-build` | `packages/build` | optional bundle | Gradle builds, Gradle-free quick builds, scaffolding, release keystores and signing |
| `dsh-android-forge-toolchain` | `packages/toolchain` | optional bundle | JDK/Gradle detection, downloads, switching |
| `dsh-android-forge-mumu` | `packages/mumu` | optional bundle | MuMu instance detection, UUID/port identity, start/stop/connect |
| `dsh-android-forge-external` | `packages/external` | optional bundle | detection/connect for LDPlayer, BlueStacks, Nox, Genymotion and WSA |
| `dsh-android-forge-wsl` | `packages/wsl` | optional bundle | WSL2 runtime detection/configuration, Linux emulator start/stop and host adb bridge |
| `dsh-android-forge-appstudio` | `packages/appstudio` | optional bundle | project registry, candidate build/validate/promote, native debug-scene checkpoint/restore, click comments, iteration prompts and a compact workbench page |

The optional packages declare `dsh-android-forge` as a **peer dependency**: install the core first. They register into the core through the public [`extension.js`](packages/core/extension.js) API, so disabling one package only removes that capability; the rest keeps working.

### What the core still does without optional packages

The core remains a useful adb + live-control + inspection + profiling plugin:

- environment/SDK/adb/device listing, app install/launch/uninstall, screen/UI/recording, touch/pinch input, logcat, device files, performance snapshots/traces, JDWP debugging, manual test APKs;
- the right-sidebar live screen and the left workshop page, for devices that already exist.

It cannot create/boot AVDs, build/sign APKs, switch JDK/Gradle, or auto-discover MuMu/third-party emulators unless the corresponding optional package is installed. Component-dependent tools answer with a readable "package not loaded" error instead of crashing.

## Requirements

| Item | Requirement |
|---|---|
| DSH | 0.2.x (tested with 0.2.2-rc.3) |
| OS | Windows 10/11; macOS/Linux are not verified |
| Android | SDK, platform-tools, build-tools and a system image; the core reports what is missing |
| Optional | JDK/Gradle, MuMu, LDPlayer, BlueStacks, Nox, Genymotion or WSA |

## Install

### One command from the GitHub release

`dsh plugin add` accepts a release tarball URL, installs the package into the profile and adds it to `dsh.profile.bundles`. Install the core first:

```powershell
dsh plugin --profile desktop add https://github.com/pilot1992/dsh-android-forge/releases/download/v2.4.0/dsh-android-forge-2.4.0.tgz --ignore-scripts
```

Optional components are separate tarballs:

```powershell
dsh plugin --profile desktop add https://github.com/pilot1992/dsh-android-forge/releases/download/v2.4.0/dsh-android-forge-avd-2.4.0.tgz --ignore-scripts
dsh plugin --profile desktop add https://github.com/pilot1992/dsh-android-forge/releases/download/v2.4.0/dsh-android-forge-build-2.4.0.tgz --ignore-scripts
dsh plugin --profile desktop add https://github.com/pilot1992/dsh-android-forge/releases/download/v2.4.0/dsh-android-forge-toolchain-2.4.0.tgz --ignore-scripts
dsh plugin --profile desktop add https://github.com/pilot1992/dsh-android-forge/releases/download/v2.4.0/dsh-android-forge-mumu-2.4.0.tgz --ignore-scripts
dsh plugin --profile desktop add https://github.com/pilot1992/dsh-android-forge/releases/download/v2.4.0/dsh-android-forge-external-2.4.0.tgz --ignore-scripts
dsh plugin --profile desktop add https://github.com/pilot1992/dsh-android-forge/releases/download/v2.4.0/dsh-android-forge-wsl-2.4.0.tgz --ignore-scripts
dsh plugin --profile desktop add https://github.com/pilot1992/dsh-android-forge/releases/download/v2.4.0/dsh-android-forge-appstudio-2.4.0.tgz --ignore-scripts
```

In DSH Desktop the bundled CLI is at `resources/runtime/cli/bin/dsh.cmd`. Replace `desktop` with the profile you actually use. The tarballs contain no install scripts, hence `--ignore-scripts` is safe. Release assets are produced by the `release` workflow on every `v*` tag.

### From a local clone

```powershell
git clone https://github.com/pilot1992/dsh-android-forge.git
```

1. In DSH open **Settings → Plugins**, choose **Install local plugin**, and point it at `packages/core`. This installs `dsh-android-forge` (core).
2. Install any optional packages the same way, pointing at `packages/avd`, `packages/build`, etc. Install the core first.
3. Reload the core after changing Host code.

The packages are not published to npm; the release tarballs or cloned directories are the supported paths. `git pull` then reload to upgrade.

## Quick start

1. `android_env` — confirm SDK, adb, emulator, build-tools and JDK/Gradle.
2. No system image? `android_sdk action=install packages=["system-images;android-35;google_apis;x86_64"]` (background task; wait with `android_task`).
3. Install `dsh-android-forge-avd`, then `android_avd action=create name=demo image=android-35` and `android_emulator action=start avd=demo`.
4. Open the right-sidebar **Android** tab and tap/drag directly, or use `android_app action=install` and `action=launch`.
5. Install `dsh-android-forge-build` for `android_build action=scaffold` → `action=quick install=true launch=true` — a few seconds from source to a running app.

## Tools (core)

| Tool | Purpose |
|---|---|
| `android_env` | probe SDK/adb/emulator/build-tools/platforms/images/JDK/Gradle/`android` CLI, with fixes for what is missing |
| `android_devices` | AVD definitions, connected adb devices and detected external emulators |
| `android_avd` | list AVDs/images; create/delete/wipe/config need `dsh-android-forge-avd` |
| `android_emulator` | start/stop/wait/log/snapshot need `dsh-android-forge-avd` |
| `android_sdk` | list/install/remove SDK packages and accept licenses |
| `android_adb` | raw adb passthrough |
| `android_app` | install/uninstall/launch/force-stop/clear/package info/permissions |
| `android_input` | tap/swipe/long-press/double-tap/gesture/scroll/key/text/tap_element/tap_label, plus `touch` pointer streams and `pinch` when scrcpy is available; `tap_element` can verify `expectText` / `expectGone` in the same call |
| `android_screen` | screenshot, annotated screenshot, UI tree/outline, screen recording |
| `android_logcat` | package/tag/priority logcat |
| `android_files` | device file list/read/mkdir/remove/rename/pull/push/space |
| `android_build` | quick/Gradle/scaffold/keystore need `dsh-android-forge-build`; both quick and Gradle accept `install=true` / `launch=true` |
| `android_task` | list/wait/cancel long-running tasks |
| `android_toolchain` | JDK/Gradle list/switch/install/remove needs `dsh-android-forge-toolchain` |
| `android_perf` | snapshot, continuous monitoring, comparison, Perfetto trace, heap dump, method trace |
| `android_test` | Gradle tests need `dsh-android-forge-build`; `am` and `results` work in the core |
| `android_debug` | JDWP attach, breakpoints, stepping, locals/stack/threads/print, crash buffer |

## UI

- **Right-sidebar Android tab**: live screen, mouse-as-finger touch, drag/scroll, keys/text, element overlay. Touch prefers the bundled scrcpy-server 5.0.1 and falls back to adb.
- **Left workshop page**: devices, AVD controls, install APK, screenshot, performance, tests, logs, file browser, adb console.
- **Settings**: Android workshop (paths/detection/stream/control), Toolchain (when installed), Control gestures.

## Extending

Third-party plugins can add an emulator family without patching the core. The core exposes a stable extension entry:

```js
import { registerExternalComponent } from 'dsh-android-forge/extension'

export function apply(ctx) {
  ctx.effect(() => registerExternalComponent({
    kind: 'my-emulator',
    family: {
      label: 'My emulator',
      processes: ['my-emu.exe'],
      managerHints: ['my-emu.exe'],
      roots: ['C:\\Program Files\\MyEmu'],
      control: 'external',
      adbPortBase: 5555,
      adbPortStep: 1,
    },
    factory: deps => ({
      kind: 'my-emulator',
      family: /* same family */,
      control: 'external',
      autoConnect: false,
      canStart: false,
      async records(found, processes) { /* return device records */ },
      async readState(record) { return { running: false, state: '', pid: 0 } },
    }),
  }))
}
```

Your package should be its own local DSH bundle with a `cordis.patch.yml` row. See [`docs/EXTENDING.md`](docs/EXTENDING.md) for the full record shape, optional start/stop, and packaging.

## Third-party code

- `vendor/scrcpy-server-5.0.1`: unmodified scrcpy 5.0.1 server (Apache-2.0), used for live touch/scroll injection. License and notice: `vendor/LICENSE.scrcpy`, `vendor/NOTICE.scrcpy`.
- The plugin itself is MIT. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## References

The plugin was implemented clean-room against the DSH and Android APIs. Community plugins reviewed for behavior/packaging ideas — and what was adopted or deliberately not copied — are listed in [docs/REFERENCES.md](docs/REFERENCES.md).

## Development

```powershell
npm install --no-package-lock
node test/core.test.mjs
pwsh -File test/all.ps1
```

`test/all.ps1` runs 26 files serially. Real-device/download cases are opt-in with `FORGE_E2E`, `FORGE_FILES_E2E`, `FORGE_TEST_E2E`, `FORGE_DEBUG_E2E`, `FORGE_PERF_TRACE`, `FORGE_KOTLIN_E2E`, `FORGE_TOOLCHAIN_E2E`, `FORGE_AGP_E2E`.

CI runs the syntax check and a device-free unit subset on Windows.

## Security

The plugin runs adb commands, injects touch through a bundled scrcpy server, installs SDKs/JDKs, and can delete AVDs or app data. Only enable it for devices and projects you trust. See [SECURITY.md](SECURITY.md) for reporting and operational notes.

## License

MIT — [LICENSE](LICENSE).




