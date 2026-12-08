# Security

## Scope

This plugin deliberately runs local developer tools on your machine:

- `adb` commands, including `adb shell` passthrough;
- a bundled scrcpy server, pushed to `/data/local/tmp/scrcpy-server.jar` and run as the shell user, which injects touch/key events through Android's `InputManager`;
- Android SDK/AVD commands, JDK/Gradle downloads, APK builds and signing;
- destructive AVD/app operations (delete, wipe, uninstall, clear data).

Only enable it for devices and projects you trust. Tool calls have no confirmation dialog; an agent should confirm destructive operations with you first.

## Reporting

Please report security issues privately via GitHub Security Advisories on the repository:

https://github.com/pilot1992/dsh-android-forge/security/advisories/new

Do not open a public issue for a vulnerability involving credential exposure, arbitrary command execution, or a way to escape the intended local-tool scope.

## Credentials

- Settings live in `<DSH_HOME>/android-forge/settings.json`; signing passwords may be stored there in plain text unless you use the environment-variable fields.
- Do not commit a filled `settings.json`, keystore, `*.hprof`, `*.trace`, or device logs. The repository `.gitignore` excludes the common ones, but check `git status` before pushing.
- The bundled scrcpy binary is third-party code; its license and provenance are in `THIRD_PARTY_NOTICES.md`.
