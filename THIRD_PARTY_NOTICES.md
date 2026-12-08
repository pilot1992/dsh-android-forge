# Third-party notices

## scrcpy server

- File: `vendor/scrcpy-server-5.0.1`
- Project: https://github.com/Genymobile/scrcpy
- Version: 5.0.1
- License: Apache License 2.0
- License text: `vendor/LICENSE.scrcpy`
- Copyright notice: `vendor/NOTICE.scrcpy`
- SHA-256: `764eb6f79811d5211fe9df341120882ba9994c7a61b897d7bf3fb662e53bc536`

The plugin pushes this unmodified server to `/data/local/tmp/scrcpy-server.jar` and runs it as the device shell user to inject real motion events when the scrcpy control channel is active. It is not linked into the plugin's JavaScript and is not modified.

## Other tools

The plugin invokes, but does not redistribute, Google Android SDK tools, `adb`, the Android Emulator, JDKs, Gradle, and any installed third-party emulators. Those tools remain under their own licenses.
