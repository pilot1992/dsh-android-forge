# dsh-android-forge-appstudio

Optional App Studio backend component.

## Tools

- `appstudio_project` — list/add/remove Android Gradle projects; detects the framework and `applicationId`.
- `appstudio_run` — build/install/launch a project; `candidate=true` copies the source to `~/.dsh/android-forge/appstudio/candidates/` first.
- `appstudio_scene` — read `files/appstudio-scene.json` through `adb run-as`; `restore` writes `files/appstudio-resume.json`, restarts the app and reads the new checkpoint back.
- `appstudio_comment` — local comment drafts with normalized 0..1 coordinates.
- `appstudio_candidate` — list/validate/promote/discard candidates. Promotion requires `confirm=true` and refuses when the source tree changed since the candidate copy was made.
- `appstudio_iteration` — write a markdown iteration prompt (project + comments + latest candidate) for an agent; it does not create a session or edit source.

State is stored in `~/.dsh/android-forge/appstudio.json` (override with `DSH_ANDROID_FORGE_APPSTUDIO_CONFIG`).

## Requirements

- `dsh-android-forge` core.
- `dsh-android-forge-build` for `appstudio_run` (Gradle `assembleDebug`).
- An Android device visible to adb.
- The app must implement the debug scene bridge for `appstudio_scene`: write a JSON object to `files/appstudio-scene.json` and consume `files/appstudio-resume.json` after a cold start. Without the bridge, export returns a readable “scene file is empty/missing” error.

A small native template is included at `native/AppStudioScene.java` (package `dev.dsh.appstudio`). Copy it into the app's debug source set, call `publish(context, json)` after navigation/selection/scroll changes, and call `consumeResume(context)` once during startup. Do not ship it in release builds.

## Not implemented yet

Automatic agent session creation/editing, Flutter/React Native scene adapters, layout/text generation, multi-device WebRTC/gRPC transport and the full visual scene protocol. `appstudio_candidate`/`appstudio_iteration` provide the explicit candidate promotion and prompt file that those later layers will use.

