# Contributing

Thanks for trying the Android workshop. This is a Windows-first DSH bundle; the Host side is plain ESM, the client side is a single browser module.

## Development setup

1. Clone the repository and install it as a local bundle in a DSH profile.
2. Run syntax checks and the unit suite:

```powershell
pwsh -File test/all.ps1
```

or one file at a time:

```powershell
node test/core.test.mjs
```

3. Real-device tests are opt-in through the `FORGE_*` environment variables listed in the README. Keep the default suite runnable without a device.

## Architecture

- `packages/core/index.js` — Host entry: shared services, tool registration, routes, guidance.
- `packages/core/lib/actions.js` — the single operations layer shared by tools and HTTP routes.
- `packages/core/lib/components/` — the core extension points. `registry.js` registers external emulator families; `runtime.js` publishes host services and named services. Official optional packages live in `packages/`; a new emulator family is a separate bundle that calls `registerExternalComponent` — not a branch in `packages/core/lib/external.js`.
- `packages/core/client.js` — right-sidebar Android tab, left workshop page, settings pages.
- `vendor/` — pinned third-party binaries; do not edit them in place.

## Pull requests

- Keep changes focused and include a test when behavior changes.
- Run `pwsh -File test/all.ps1` before opening a PR.
- Do not commit credentials, keystores, generated APKs, hprof/trace files, or `settings.json`.
- Update `docs/COMPONENTS.md` when component boundaries or behavior change.
- Match the existing code style: plain ESM, no runtime dependencies, comments explain non-obvious Android behavior.

## Reporting bugs

Include DSH version, Windows version, Android SDK/build-tools versions, device/emulator type, the exact tool call, and the error/logcat output. Redact tokens and device identifiers.
