# dsh-android-forge-wsl

Optional WSL2 runtime component for `dsh-android-forge`.

It provides the `android_wsl` tool:

| Action | Purpose |
|---|---|
| `status` | detect WSL, distributions, `/dev/kvm`, Linux `adb`/`emulator`, SDK path and AVDs |
| `configure` | save `distro`, `user`, `sdkPath`, `avd`, `adbHost`, `adbPort`, `serial`, `autoConnect`, boot timeout, emulator arguments and log path |
| `start` | start the configured AVD inside WSL in the background and optionally `adb connect` it |
| `stop` | stop the device through `adb emu kill` (fallback: `pkill emulator`) |
| `connect` | connect host adb and wait for a `device` state |
| `exec` | run an explicit bash command inside WSL |
| `logs` | tail the WSL emulator log |

## Requirements

The component does **not** install WSL2, an Android SDK, an emulator or an AVD for you. The machine/user must provide:

- Windows 11 with WSL2 installed and a distribution (for example `wsl --install -d Ubuntu-24.04`), after a reboot.
- Nested virtualization / `/dev/kvm` inside WSL for usable emulator speed.
- Android command-line tools, Linux `emulator`, `platform-tools`, a system image and at least one AVD inside the distribution.
- A reachable adb endpoint from Windows. WSL2 mirrored networking lets `127.0.0.1:5555` work; with NAT you need a port proxy or an address that Windows can reach. Set `adbHost`/`adbPort` accordingly.

## Install

Install the core first:

```powershell
dsh plugin --profile desktop add https://github.com/pilot1992/dsh-android-forge/releases/download/v2.4.0/dsh-android-forge-2.4.0.tgz --ignore-scripts
dsh plugin --profile desktop add https://github.com/pilot1992/dsh-android-forge/releases/download/v2.4.0/dsh-android-forge-wsl-2.4.0.tgz --ignore-scripts
```

Then:

```text
android_wsl action=status
android_wsl action=configure config={"distro":"Ubuntu-24.04","sdkPath":"$HOME/Android/Sdk","avd":"Pixel_9"}
android_wsl action=start
```

Configuration is stored in `~/.dsh/android-forge/wsl.json` (override with `DSH_ANDROID_FORGE_WSL_CONFIG`).

## Not implemented yet

This is the runtime foundation. It does **not** include App Studio's visual comment workbench, scene checkpoint/restore, candidate handoff, Flutter/React Native adapters or the WebRTC/gRPC gateway. Those are separate optional packages on the roadmap; this package only runs a WSL emulator and makes it visible to the existing core device/stream/touch tools.


