# Changelog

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
