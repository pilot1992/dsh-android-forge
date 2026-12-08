# dsh-android-forge-mumu

Adds MuMu instance detection, UUID/adb-port identity and start/stop control to `dsh-android-forge`.

## Install

Install `dsh-android-forge` first, then install this directory as a local bundle in the same DSH profile.

The core package is required; this package declares it as a peer dependency. Disabling this package only removes its capability; devices, adb and the core UI keep working.

Part of [dsh-android-forge](https://github.com/pilot1992/dsh-android-forge).
