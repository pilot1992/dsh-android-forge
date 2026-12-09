# Changelog

## 2.5.2 — 2026-12-09

- Fix `android_build action=describe` rendering Android Gradle plugin entries as `[object Object]`; it now prints the plugin name and version.
- Keep the one-bundle component-row packaging and per-row metadata/icons from 2.5.1.

## 2.5.1 — 2026-12-09

- Give every component row its own localized `meta.title` / `meta.description` and a distinct SVG icon (AVD, build, JDK/Gradle, MuMu, third-party emulators, WSL2, App Studio).
- Export each component's locale and icon through explicit package subpaths so DSH Plugin Manager can read them without loading the component.
- Rename the core row to “Android workshop core” / “安卓工坊核心” and describe the component-row model.
- Tested component isolation: disabling **build** leaves devices/toolchain/screen working while `android_build` reports the component is not loaded; disabling **AVD** leaves devices/screen working while AVD lifecycle/config reports the component is not loaded; disabling **App Studio** leaves build/WSL/core working. All rows were re-enabled afterwards.
- Release workflow now writes the matching `CHANGELOG.md` section into the GitHub release body, so release notes are not just generated commit titles.

## 2.5.0 — 2026-12-09

- Repackage the project as **one DSH plugin bundle with component rows**, not multiple separately installed plugins. The root `cordis.patch.yml` mounts core, AVD, build, toolchain, MuMu, external, WSL and App Studio rows; Plugin Manager enables/disables each row.
- `packages/*` are now internal source boundaries; their package manifests no longer declare separate bundles. Component source imports the core helpers relatively so the single tarball is self-contained.
- The core client now includes the compact App Studio page in the same client bundle, so one plugin install exposes the page when the App Studio row is enabled.
- Release workflow packs only the root `dsh-android-forge` tarball.
- README/docs installation is one `dsh plugin add` command.

## 2.4.0 — 2026-12-09

- App Studio candidates are persisted with their source-tree baseline and APK.
- Add `appstudio_candidate`: list, validate (reinstall/start), promote with `confirm=true`, and discard. Promotion refuses to overwrite a source tree that changed after the candidate was copied.
- Add `appstudio_iteration`: generate a markdown iteration prompt from comments and the latest candidate; it does not create a DSH session or edit source automatically.
- The App Studio page shows the latest candidate with validate/promote/discard/iteration buttons.

## 2.3.0 — 2026-12-09

- Add optional `dsh-android-forge-appstudio`: backend tools for project registry, candidate Gradle builds/install/launch, native debug-scene export/restore, comment drafts, plus a compact App Studio page with live screen and click-to-comment.
- Include a native `AppStudioScene.java` debug bridge template; scene restore writes `appstudio-resume.json`, restarts and reads the checkpoint back.
- App Studio routes are registered on the core webserver; the page is a separate main/sidebar slot and does not change the Android tab.
- Not yet included: Flutter/React Native scene adapters, agent iteration/candidate promotion, layout/text generation, WebRTC/gRPC and the full visual scene protocol.

## 2.2.0 — 2026-12-09

- Add optional `dsh-android-forge-wsl`: WSL2/KVM/SDK/AVD status, persisted configuration (`~/.dsh/android-forge/wsl.json`), emulator start/stop, host adb connect, explicit WSL command execution and emulator logs.
- The WSL component is runtime-only: it does not install WSL2/SDK/AVD, and it does not include App Studio's visual comments, scene restore, candidate handoff, framework adapters or WebRTC/gRPC gateway.
- Release workflow now packs the WSL package too.

## 2.1.0 — 2026-12-09

- Gradle builds now support `install=true` / `launch=true`; the target device is resolved before the build, and a failed install/launch is reported separately from the build.
- `android_input action=tap_element` accepts `selector.expectText` / `selector.expectGone` and verifies the UI in the same call.
- Manifest compatibility metadata and release-tarball installation (see `docs/REFERENCES.md` for clean-room provenance).
- The release workflow packs core and optional packages on a `v*` tag.

## 2.0.1 — 2026-12-08

- Fix the core package `exports` map to add `"."`, so DSH can import `dsh-android-forge` after the core moved to `packages/core`.
- Add `dsh.manifestVersion`, `engines.dsh` and `dsh.compatibility.dsh` to every package.
- Add a Release workflow that packs core + optional packages and attaches the tarballs to a `v*` release.
- Document one-command installation with `dsh plugin add <release tarball URL>`; verified against a local profile.

## 2.0.0 — 2026-12-08

Monorepo split: install only the components you need.

- **Core `dsh-android-forge`** is now required and contains shared services, 17 tools, the right-sidebar control surface, device/app/screen/input/logcat/files/performance/debugging, and the public `dsh-android-forge/extension` API.
- **Optional packages**, each its own DSH bundle with a peer dependency on the core:
  - `dsh-android-forge-avd` — AVD definitions, emulator lifecycle, snapshots, hardware config.
  - `dsh-android-forge-build` — Gradle, quick builds, scaffolding, signing.
  - `dsh-android-forge-toolchain` — JDK/Gradle detection, download, switching.
  - `dsh-android-forge-mumu` — MuMu detection, identity and lifecycle.
  - `dsh-android-forge-external` — LDPlayer/BlueStacks/Nox/Genymotion/WSA detection and connect.
- **Extensibility**: third-party bundles can register emulator families through `registerExternalComponent` without patching the core. See `docs/EXTENDING.md`.
- Separate English (`README.md`) and Chinese (`README.zh.md`) READMEs.
- `npm install --no-package-lock` sets up workspace links for development.

## 1.0.0 — 2026-12-08

Initial public release with one bundle containing six loader components.
