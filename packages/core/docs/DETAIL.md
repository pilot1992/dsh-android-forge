# Android workshop

「Android workshop」 wires Google's Android toolchain into DeepSeek Harness: a session can probe the environment, connect devices, install and drive apps, read the screen and logcat, and opt into emulator, build, toolchain and third-party emulator support.

## Components

`dsh-android-forge` is one bundle with component rows; the core row is required and the rest can be enabled or disabled in Plugin Manager.

| Component row | Responsibility | When disabled |
|---|---|---|
| `android-forge` (`packages/core`) | Shared services, 17 tools, routes, sidebar, right-sidebar Android tab, settings, adb/devices/apps/screen/input/logcat/files/performance/debugging | The whole plugin is unavailable |
| `android-forge-avd` (`packages/avd`) | AVD definitions, emulator process, snapshots, hardware config | AVD/emulator actions report the component is not loaded |
| `android-forge-build` (`packages/build`) | Gradle / quick / scaffold / signing | Build and signing report the component is not loaded |
| `android-forge-toolchain` (`packages/toolchain`) | JDK/Gradle detection, install and switching | Toolchain tools report the component is not loaded |
| `android-forge-mumu` (`packages/mumu`) | MuMu detection, instance identity, start/stop/connect | MuMu instances disappear; other devices are unaffected |
| `android-forge-external` (`packages/external`) | LDPlayer / BlueStacks / Nox / Genymotion / WSA detection and connect | Those emulators are not discovered; manual endpoints still work |
| `android-forge-wsl` (`packages/wsl`) | WSL2 runtime detection/configuration, Linux emulator start/stop and host adb bridge | WSL actions report the component is not loaded |
| `android-forge-appstudio` (`packages/appstudio`) | Project registry, candidate build/validate/promote, native scene checkpoint/restore, comments and iteration prompts | App Studio tools report the component is not loaded |

With only the core row you still get adb, app install/launch, live screen/touch, screenshots/UI, logcat, files, performance and debugging. You cannot create/boot AVDs, build/sign APKs, switch JDK/Gradle, auto-discover MuMu/third-party emulators or use WSL/App Studio. Full details are in `docs/COMPONENTS.md`.

## What it does

The following capabilities come from the core plus whichever component rows are enabled.

- **Environment and toolchains**: finds the SDK (`ANDROID_HOME`, registry, common folders), platform-tools, build-tools, platforms, system images, cmdline-tools, the `android` CLI, JDK and Gradle, and says what is missing and how to fix it. Lists every JDK/Gradle on the machine (version, vendor, whether it fits the current Gradle), switches between them, and downloads/installs JDK 17/21 (Adoptium or Microsoft mirror) or a chosen Gradle from services.gradle.org — with HTTP range resume.
- **Emulators**: create AVDs from installed images, start (headless, cold boot, wipe data, **boot from a snapshot**), wait for boot, stop, delete and wipe; read and edit hardware config (RAM, heap, cameras, GPS, keyboard, mic, sensors, data partition, device frame, GPU) with a restart hint; save/load/delete snapshots (save ≈3.5 s, snapshot boot ≈8 s vs ≈60 s cold boot).
- **Third-party emulators**: detects MuMu / LDPlayer / BlueStacks / Nox / Genymotion / WSA, attaches to their adb endpoints, starts and stops the ones it can drive, and accepts a manual `host:port`.
- **Devices and adb**: one list of AVDs, connected devices, and external emulators (deduplicated by `android_id`), plus raw adb passthrough.
- **Apps and input**: install/uninstall/launch/force-stop/clear/package info/permissions; tap by coordinate or element, swipe, long-press, double-tap, point-by-point drag (`gesture`), proportional scroll, key events, text (ASCII through adb, any text through the Android CLI with a selector), and taps by the numbers on an annotated screenshot.
- **Live control**: 「操控」 on a device card, the left 「Control desk」, or the **right-sidebar Android tab** (opened from the session-header 「Android」 button) opens a real-time screen (one long-lived adb connection, ~2–10 fps depending on content) where the mouse acts as a finger: click = tap, drag streams MOVE events frame by frame (no replay after release), wheel = native scroll, double-click = double tap, hold = long press. The toolbar sends back/home/recents/enter/delete/power and types text (non-ASCII goes through the Android CLI into the focused field). An element overlay taps a box instead of aiming pixels; an inspector mode shows node properties and search. A dead stream explains why and offers retry or a static screenshot. Touch prefers the bundled scrcpy-server 5.0.1 (Apache-2.0, real MotionEvents, low latency) and falls back to a persistent adb shell.
- **Observation**: screenshots (tools save to the session workspace, the page saves under `~/.dsh/android-forge/shots`; embedded as a preview, optionally labelled), the view hierarchy (tree, flat, or a text outline with tap coordinates), logcat filtered by package/tag/level/buffer, screen recording (3–180 s, MP4 pulled back to the host), and a device file browser (list, read, mkdir, delete, rename, upload/download with free-space info; a download is pulled to a Host temp file first, and above 64 MB the page lets the browser stream it directly).
- **Builds**: `quick` runs aapt2 + javac(+kotlinc) + d8 + zipalign + apksigner for a Gradle-free APK in seconds, with Java, Kotlin or mixed sources (the Kotlin compiler downloads on first use); `gradle` runs tasks in a real project and reports artifacts; `scaffold` writes a minimal quick/gradle/kotlin project; `keystore` creates a release keystore that release builds can sign with (Gradle gets `android.injected.signing.*`).
- **Tests and debugging**: run Gradle unit or instrumented tests and parse the JUnit report (pass/fail/skip, durations, failure stack); run `am instrument` against a prebuilt test APK; attach over JDWP to set breakpoints, continue/step, inspect locals/stack/threads and evaluate expressions; read the crash buffer.
- **Performance**: snapshots (app CPU/PSS/heap, system load/free memory, gfxinfo jank percentiles, recent FPS, thermal, battery, disk), continuous sessions with a summary (avg/p95/peak) and CSV export, before/after comparison, and Perfetto traces.

## Surfaces

- Sidebar **Android workshop**: devices (start/stop/cold boot/wipe/delete, hardware config, snapshots, screenshot preview, install APK, adb console), create, performance (snapshot, live curves, comparison, Perfetto), logs.
- Sidebar **Control desk**: a dedicated live-control page with a device picker, the picture, toolbar, text input, element/inspector modes and a gesture cheat-sheet.
- **Settings → Android workshop**: toolchain choice, detected tools with re-check, path overrides, emulator defaults, external emulator switches, build defaults, refresh cadence, stream settings.
- **Settings → Toolchain**: current JDK/Gradle, every detected version with compatibility, one-click install, remove what the plugin installed, install directory, release signing (keystore/alias/passwords/env names, generate and verify).
- **Settings → Control**: long-press threshold, tap tolerance, ripple, drag mode, wheel scrolling and speed, plus stream fps/width/keep-alive.

## Limits

- `adb input text` accepts ASCII only; non-ASCII goes through the Android CLI with a selector.
- The hierarchy comes from `uiautomator` or the Android CLI layout, so Compose and fully custom-drawn controls may expose no text.
- Code-level debugging only works on debuggable debug builds and is text-level; native crashes are not symbolicated.
- Compose projects must use Gradle — the quick pipeline says so explicitly; this is deliberate.
- Third-party emulators are attached and, where possible, started or stopped — creating or deleting their instances remains their own tool's job.
- Deleting an AVD, wiping user data and deleting a snapshot are irreversible: the page asks for confirmation, while a tool call has no dialog and should confirm with the user first.
- Gradle builds need a JDK Gradle accepts (17–23 for 8.x/9.x); a too-new JDK fails with `Unsupported class file major version` and is fixed by switching in the Toolchain page.
- Signing passwords are stored in plain text in the settings file unless the environment-variable fields are used.
- Windows only for now.


