# References and clean-room notes

`dsh-android-forge` was designed against the public DSH plugin APIs and the Android SDK/adb/emulator documentation. During development we reviewed these community plugins for behavior and packaging ideas:

- [`zhz8888/dsh-android-emulator-helper`](https://github.com/zhz8888/dsh-android-emulator-helper) — DSH Android emulator helper.
- [`nullutz/dsh-plugin-appstudio`](https://github.com/nullutz/dsh-plugin-appstudio) — visual Android app workspace.
- [`ZSeven-W/dsh-android`](https://github.com/ZSeven-W/dsh-android) — adb-driven live Android panel.

## What we took as ideas (implemented independently)

| Idea | Reference | Our implementation |
|---|---|---|
| DSH manifest metadata and compatibility gate | emulator-helper | `manifestVersion`, `engines.dsh`, `dsh.compatibility.dsh` on the single bundle |
| Release tarballs installable with `dsh plugin add` | appstudio, emulator-helper | `release` workflow + one-command install instructions; verified against a temporary DSH profile |
| Gradle build → install → launch in one call | ZSeven `android_build_run` | `android_build action=gradle install=true launch=true`, resolved before the build and implemented through our existing `apps.install`/`apps.launch` layer |
| Tap an element and verify the expected text appeared or disappeared | ZSeven `android_tap_element` | `android_input action=tap_element` accepts `selector.expectText` / `selector.expectGone`, re-reads the hierarchy once and reports the check |
| Per-component boundaries | appstudio, helper | one plugin bundle with component rows; `packages/*` are internal source boundaries, not separate installs |
| WSL2 runtime boundary | App Studio architecture | internal `packages/wsl` component row owns WSL detection/config/start/stop/adb bridge; the core and workbench rows stay separate |
| Project/candidate/scene/comment split | App Studio architecture | internal `packages/appstudio` component row owns project registry, candidate copy/build, debug scene and comments; candidates now carry a source-baseline hash and require explicit confirm to promote; a compact client page is included, but agent iteration/scene semantics per framework remain future work |

## What we deliberately did not copy

- **Full visual live-editing / WSL2 dual-device runtime / automatic scene handoff / comment iterations** from App Studio. We implemented the explicit project/candidate/scene/comment backend and a compact page, but not the full WSL2 dual-device/agent loop.
- **macOS Vision OCR** from ZSeven. It only works on macOS; our Windows-first plugin keeps non-ASCII input through the Android CLI instead.
- **Signed loopback routes and HMAC stream capabilities** from ZSeven. We reviewed the security model; our current routes are local-host routes, and a capability layer is a possible future hardening task rather than something copied in this change.
- **Kotlin/Compose template** from emulator-helper. Its pinned AGP/Gradle combination is not guaranteed to work with the Gradle 9 installation on this machine; adding an unverified template would be worse than not shipping one.

## Clean-room statement

No source files from the reference repositories were copied into this repository. The reference code was read only to understand behavior and packaging constraints; the implementations here are written against the DSH host/client APIs and our existing adb/build layers. The reference repositories' licenses are noted above for provenance; their code is not linked, bundled, or vendored.

When a later change is inspired by another project, add it to this table with the exact behavior taken and the independent implementation location.

