# Writing an extension

The core exposes a small extension API so another DSH bundle can add an emulator family without patching `dsh-android-forge`.

## Contract

```js
import { registerExternalComponent } from 'dsh-android-forge/extension'

const family = {
  label: 'My emulator',
  processes: ['my-emu.exe'],
  managerHints: ['my-emu.exe'],
  roots: ['C:\\Program Files\\MyEmu'],
  control: 'external',
  adbPortBase: 5555,
  adbPortStep: 1,
}

export function apply(ctx) {
  ctx.effect(() => registerExternalComponent({
    kind: 'my-emulator',
    family,
    factory: deps => createComponent(deps, family),
  }), 'my-emulator: register')
}
```

The call returns a disposer. Register inside `ctx.effect` so the family disappears when your plugin unloads:

```js
export function apply(ctx) {
  ctx.effect(() => registerExternalComponent({ /* ... */ }), 'my-emulator: register')
}
```

### Family descriptor

```js
{
  label: 'My emulator',             // shown in device records
  processes: ['my-emu.exe'],        // process names used for detection
  managerHints: ['my-emu.exe'],     // files used to locate the install
  roots: ['C:\\Program Files\\MyEmu'], // candidate install roots (Windows)
  control: 'external',              // 'mumu' if you implement full lifecycle
  adbPortBase: 5555,                // first instance's adb port
  adbPortStep: 1,                   // increment per instance
}
```

The core uses `processes`, `managerHints` and `roots` when it builds `found`/`processes` for `records()`. `adbPortBase`/`adbPortStep` are used for saved records without an explicit address.

### Factory and component

The factory receives the core's services:

```js
{
  runProcess,  // launch a process with timeout/output limits
  adb,         // { devices(), connect(), disconnect(), run() }
  settings,    // { get() } read-only settings document
  logger,      // { debug?, warn? }
  locate,      // helper used by the core's own detection
  isFileLike,  // conservative file existence check
  invalidate,  // ask the core to drop its detection cache
}
```

Return an object:

```js
{
  kind: 'my-emulator',
  family,                    // the same descriptor
  control: 'external',
  autoConnect: false,        // true only if readState/start can drive it
  canStart: false,           // true only if start() is implemented safely
  async records(found, processes) {
    // found: { installDir, managerPath, exePath } | undefined
    // processes: Set<string> of lower-cased running process names
    return [{
      id: 'my-emulator:0',
      kind: 'my-emulator',
      name: 'My emulator',
      installDir: found?.installDir ?? '',
      managerPath: found?.managerPath ?? '',
      exePath: found?.exePath ?? '',
      instanceIndex: 0,
      adbAddress: '127.0.0.1:5555',
      running: true,
      startable: false,
      stoppable: false,
      control: 'external',
      androidVersion: '',
      model: '',
      pid: 0,
      uuid: '',
      detail: '',
    }]
  },
  async readState(record) {
    return { running: record?.running === true, state: '', pid: record?.pid ?? 0 }
  },
  // Optional only when canStart === true:
  // async start(record) { return { ok: true, message: '' } },
  // async stop(record) { return { ok: true, message: '' } },
}
```

- `records()` is called on every device refresh; return only families the user can actually use.
- `readState()` must never throw; return `running: false` when unknown.
- `start()`/`stop()` are for documented CLIs only. **Do not guess launch commands for commercial emulators** — a wrong command can corrupt a user's data. Detection + `adb connect` is a valid extension on its own.
- `control: 'external'` keeps start/stop disabled; `canStart` must match the methods you actually implement.
- The record `id` must be stable across restarts. Prefer an instance UUID when the emulator exposes one; an index alone can point at a different instance after a restart.

## Packaging

A minimal extension bundle:

```text
my-emulator/
  package.json
  cordis.patch.yml
  index.js
  locale/en.json
  locale/zh.json
  icon.svg
```

`package.json`:

```json
{
  "name": "dsh-my-emulator",
  "version": "1.0.0",
  "type": "module",
  "main": "./index.js",
  "exports": {
    ".": "./index.js",
    "./locale/*.json": "./locale/*.json",
    "./icon": "./icon.svg"
  },
  "peerDependencies": {
    "dsh-android-forge": "^2.5.2"
  },
  "dsh": {
    "bundle": { "patch": "./cordis.patch.yml" }
  },
  "files": ["index.js", "cordis.patch.yml", "locale", "icon.svg"]
}
```

`cordis.patch.yml`:

```yaml
- insert:
    - id: dsh-my-emulator
      name: dsh-my-emulator
```

`locale/en.json`:

```json
{
  "meta": {
    "title": "My emulator support",
    "description": "Adds detection and adb connection for My emulator to dsh-android-forge."
  }
}
```

`docs/EXTENDING` example is intentionally vendor-neutral. Install the core first, then install the extension directory as a local bundle in the same DSH profile. Verify:

1. `android_devices` includes your family when the emulator is installed/running.
2. Disabling the extension removes the records without errors in the core.
3. Reloading the core does not leave duplicate families or stale services.

## Compatibility

- `EXTENSION_API_VERSION` is exported from `dsh-android-forge/extension`; check it if your package depends on a specific contract.
- `dsh-android-forge/lib/*` is exported for official packages and advanced extensions. Prefer the extension API for emulators; internal modules can change between minor releases.
- The registry is a module-level singleton. The extension package and the core must resolve the **same installed core instance** in the DSH profile; don't bundle a second copy of `dsh-android-forge` inside your extension.







