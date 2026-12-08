/**
 * Detection-only support for the other commercial emulators.
 *
 * LDPlayer, BlueStacks, Nox, Genymotion and WSA are found and offered for adb
 * connection, but this component never guesses a launch/shutdown command line:
 * a wrong guess against a commercial emulator is how a plugin loses somebody's
 * save data. MuMu, which does document its manager CLI, is the separate
 * `android-forge-mumu` component.
 *
 * Packaged as its own loader component (`android-forge-external`) of the same
 * bundle; it shares the settings service from the main component.
 *
 * @module dsh-android-forge/lib/components/external-emulators
 */

import { homedir } from 'node:os'

/** Families that are detection/connect only. */
export const GENERIC_FAMILIES = {
  ldplayer: {
    label: 'LDPlayer',
    processes: ['dnplayer.exe', 'LDPlayer.exe', 'LdVBoxHeadless.exe'],
    managerHints: ['dnplayer.exe', 'ldconsole.exe'],
    roots: ['C:\\LDPlayer\\LDPlayer9', 'D:\\LDPlayer\\LDPlayer9', 'C:\\Program Files\\LDPlayer\\LDPlayer9', 'C:\\LDPlayer', 'D:\\LDPlayer'],
    control: 'external',
    adbPortBase: 5555,
    adbPortStep: 2,
  },
  bluestacks: {
    label: 'BlueStacks',
    processes: ['HD-Player.exe', 'Bluestacks.exe', 'BstkSVC.exe'],
    managerHints: ['HD-Player.exe'],
    roots: ['C:\\Program Files\\BlueStacks_nxt', 'C:\\Program Files\\BlueStacks', 'D:\\Program Files\\BlueStacks_nxt'],
    control: 'external',
    adbPortBase: 5555,
    adbPortStep: 1,
  },
  nox: {
    label: 'Nox',
    processes: ['Nox.exe', 'NoxVMHandle.exe'],
    managerHints: ['Nox.exe'],
    roots: ['C:\\Program Files\\Nox\\bin', 'C:\\Program Files (x86)\\Nox\\bin', 'D:\\Program Files\\Nox\\bin'],
    control: 'external',
    adbPortBase: 62_001,
    adbPortStep: 1,
  },
  genymotion: {
    label: 'Genymotion',
    processes: ['genymotion.exe', 'player.exe'],
    managerHints: ['genymotion.exe'],
    roots: ['C:\\Program Files\\Genymobile\\Genymotion', `${homedir()}\\AppData\\Local\\Genymobile\\Genymotion`],
    control: 'external',
    adbPortBase: 65_555,
    adbPortStep: 1,
  },
  wsa: {
    label: 'Windows Subsystem for Android',
    processes: ['WsaClient.exe', 'Wsahost.exe'],
    managerHints: [],
    roots: [],
    control: 'external',
    adbPortBase: 58_526,
    adbPortStep: 1,
  },
}

/** Default adb port for one instance of a family. */
function defaultAdbPort(family, index = 0) {
  return family.adbPortBase + family.adbPortStep * index
}

/** Build the records for one family from the saved settings and detection. */
export function genericRecords(kind, family, found, processes, settings) {
  const alive = family.processes.some(process => processes.has(process.toLowerCase()))
  const configured = settings.get().external.filter(record => record.kind === kind)
  /** @type {any[]} */
  const out = []
  for (const record of configured) {
    out.push({
      id: record.id || `${kind}:${record.instanceIndex ?? 0}`,
      kind,
      name: record.name || family.label,
      installDir: record.installDir || found?.installDir || '',
      managerPath: record.managerPath || found?.managerPath || '',
      exePath: record.exePath || found?.exePath || '',
      instanceIndex: record.instanceIndex ?? 0,
      adbAddress: record.adbAddress || `127.0.0.1:${defaultAdbPort(family, record.instanceIndex ?? 0)}`,
      running: alive,
      startable: false,
      stoppable: false,
      control: 'external',
      androidVersion: '',
      model: '',
      pid: 0,
      uuid: '',
      detail: alive ? '进程在运行，可以尝试连接' : '已保存的记录',
    })
  }
  if (out.length === 0 && (found !== undefined || alive)) {
    out.push({
      id: `${kind}:0`,
      kind,
      name: family.label,
      installDir: found?.installDir ?? '',
      managerPath: found?.managerPath ?? '',
      exePath: found?.exePath ?? '',
      instanceIndex: 0,
      adbAddress: `127.0.0.1:${defaultAdbPort(family, 0)}`,
      running: alive,
      startable: false,
      stoppable: false,
      control: 'external',
      androidVersion: '',
      model: '',
      pid: 0,
      uuid: '',
      detail: alive ? '进程在运行；端口按常见规则推测，连不上时手动填 host:port' : '只检测到安装',
    })
  }
  return out
}

/**
 * Create one detection-only component.
 * @param {string} kind
 * @param {{ settings: any, isFileLike?: (path: string) => boolean }} deps
 */
export function createGenericExternalComponent(kind, deps) {
  const family = GENERIC_FAMILIES[kind]
  return {
    kind,
    family,
    control: 'external',
    autoConnect: false,
    canStart: false,
    async records(found, processes) {
      return genericRecords(kind, family, found, processes, deps.settings)
    },
    async readState(record) {
      return { running: record?.running === true, state: '', pid: record?.pid ?? 0 }
    },
  }
}
