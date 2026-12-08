# Extension points

The core plugin keeps only shared infrastructure here:

- `runtime.js` — publishes host services (`env`, `settings`, `tasks`, `logger`, `adb`) and named services (`toolchain`, `avd`, `emulator`, `build`). Optional packages publish their services; the core keeps async proxies.
- `registry.js` — external emulator family registry. A package calls `registerExternalComponent({ kind, family, factory })`; the core merges the family into `EXTERNAL_FAMILIES` and invalidates detection.
- `extension.js` (package root export `dsh-android-forge/extension`) — public entry for third-party extensions. It re-exports the registry and runtime plus `EXTENSION_API_VERSION`.

Official optional packages live in `packages/`:

- `packages/mumu` — MuMu lifecycle
- `packages/external` — LDPlayer / BlueStacks / Nox / Genymotion / WSA detection
- `packages/toolchain` — JDK/Gradle
- `packages/avd` — AVD and emulator
- `packages/build` — Gradle / quick / scaffold / signing

Each is its own DSH bundle with a `cordis.patch.yml`; install the core first. See [`docs/EXTENDING.md`](../../docs/EXTENDING.md) for a third-party emulator example and the component/record contract.
