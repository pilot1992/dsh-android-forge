# Emulator components

`lib/external.js` is a registry and facade, not a pile of per-emulator
branches. Each drivable third-party emulator family lives in its own file here
and is exposed as a **separate loader component** of the same plugin bundle
(see `cordis.patch.yml`): the main component is `android-forge`, MuMu is
`android-forge-mumu` (`dsh-android-forge/mumu`), detection-only families are
`android-forge-external` (`dsh-android-forge/external`), JDK/Gradle is
`android-forge-toolchain` (`dsh-android-forge/toolchain`), AVD/emulator is
`android-forge-avd` (`dsh-android-forge/avd`), and APK build/signing is
`android-forge-build` (`dsh-android-forge/build`). All rows belong to this one
package; they are not separate plugins.

The emulator entries only register factories in `registry.js`; the toolchain,
AVD and build entries build their services from the host services published by
`runtime.js`. The main component owns the shared adb/settings services, builds
emulator components lazily with them, and calls the other services through
async proxies that degrade to a readable error if the component is disabled.

## Interface

A factory receives shared host services:

```js
{
  runProcess,          // lib/process.js runner
  adb,                 // lib/adb.js service
  logger,
  locate,              // (family, processes, kind) -> { installDir, managerPath, exePath } | undefined
  isFileLike,          // (path) -> boolean
  invalidate,          // drop the external-detection cache
}
```

and returns:

```js
{
  kind: 'mumu',        // record.kind
  family: { ... },     // label, processes, managerHints, roots, control, adbPortBase, adbPortStep
  control: 'mumu',     // record.control
  autoConnect: true,   // detection may re-attach a running guest's adb endpoint
  canStart: true,      // start()/stop() are implemented

  async records(found, processes) -> record[],  // every instance, running or not
  async readState(record) -> { running, started, state, pid },
  async start(record, { connect }) -> { ok, message, serial? },
  async stop(record, { invalidate }) -> { ok, message },
}
```

A record must include at least:

```js
{
  id, kind, name, installDir, managerPath, exePath, instanceIndex,
  adbAddress, running, startable, stoppable, control, androidVersion,
  model, pid, uuid, detail,
}
```

## Rules

- Never guess a commercial emulator's start/stop argv. If the lifecycle is not
  documented and safe, leave `canStart` false; the generic path offers
  "connect only".
- Detection must be stable: a transient manager timeout must not change an
  instance's id (it is used by the user's disabled list). Keep the last known
  identity for a short window.
- A component's `start` returns only after the guest's adb endpoint is usable
  (`connect` budget), because the page treats that as "started".
- `stop` must drop the adb transport so the device list does not keep a ghost.
