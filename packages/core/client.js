/**
 * 安卓工坊 (Android workshop) — browser half.
 *
 * One plugin, two surfaces over the same Host routes:
 *
 * - `main` keyed `android-forge` with a `sidebar.panellist` entry: the page the
 *   user opens to see every Android device this machine knows about (Google
 *   emulators, third-party emulators, adb devices), start/stop/wipe/delete an
 *   AVD, create a new one, connect an emulator that is already installed, look
 *   at a screenshot, install an APK, run an adb command, and watch the tasks
 *   (boot, install, build) with their logs.
 * - `settings.section` id `android-forge` with `settings.section.icon`: the
 *   settings page — toolchain choice, what was detected, path overrides, the
 *   emulator defaults, the external-emulator list, build defaults, and the UI
 *   preferences.
 *
 * Both surfaces read one polled `GET /state` frame, because they describe the
 * same machine: the settings page shows what the page sees. The poller is
 * reference counted, stops while every surface is unmounted, and pauses while
 * the document is hidden. Every action is a POST to a documented route, then
 * one immediate re-read, so a start/stop reconciles with the Host instead of
 * leaving a guessed state on screen.
 *
 * Style rules: host theme tokens only, `<style>` rendered inside the component
 * (unmounting removes it), no `@deepseek-ai/*` imports, no DOM access outside
 * a React portal.
 *
 * @module dsh-android-forge/client
 */

window.__ModuleLoader__.load({
  id: 'dsh-android-forge',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /**
     * `createPortal` is only used by the screenshot lightbox. It is optional:
     * a composition that cannot resolve `react-dom` keeps an inline preview
     * instead of failing to load the whole page.
     */
    let createPortal = null
    try {
      const reactDom = require('react-dom')
      if (reactDom !== undefined && reactDom !== null && typeof reactDom.createPortal === 'function') {
        createPortal = reactDom.createPortal
      }
    } catch {
      createPortal = null
    }

    /** Locale namespace for this plugin's dictionaries. */
    const NS = 'android-forge'
    /** Route prefix, document-relative so it follows whatever mount served the page. */
    const ROUTE = 'dsh-android-forge'
    /** Main-panel key, sidebar entry id and settings section id: one name everywhere. */
    const PANEL_ID = 'android-forge'
    /** Sidebar position among the other panel entries. */
    const PANEL_ORDER = 12
    /** Settings navigation position. */
    const SETTINGS_ORDER = 30
    /** The toolchain page sits directly after the device page in Settings. */
    const TOOLCHAIN_ID = 'android-forge-toolchain'
    const TOOLCHAIN_ORDER = 31
    /** The console page is a second sidebar entry, above the workshop itself. */
    const CONSOLE_ID = 'android-forge-console'
    const CONSOLE_ORDER = 13
    /** Right-sidebar tab: the primary live surface, next to WebGL's workbench. */
    const SIDEBAR_TAB_ID = 'dsh-android-forge'
    const SIDEBAR_TAB_KIND = 'android-forge'
    const SIDEBAR_ACTION_ORDER = 44
    /** The 操控 settings page follows the toolchain page. */
    const CONTROL_ID = 'android-forge-control'
    const CONTROL_ORDER = 32
    /** Install progress poll: fast enough to feel live, cheap enough to leave on. */
    const INSTALL_POLL_MS = 1500

    /** Poll cadence bounds: the Host validates `ui.refreshSeconds` to this range. */
    const POLL_MIN_SECONDS = 2
    const POLL_MAX_SECONDS = 120
    const POLL_FALLBACK_SECONDS = 5
    /** Settings writes coalesce for this long after the last edit. */
    const SAVE_DEBOUNCE_MS = 400
    /** Text shown in a log tail / adb result before it is cut. */
    const TEXT_MAX_CHARS = 4000
    /** Device name rule `lib/avd.js` enforces. */
    const AVD_NAME = /^[A-Za-z0-9._-]{1,64}$/

    /**
     * Route action words for the device card. The Host owns the switch; these
     * are the tokens contract §E calls `action`. Kept in one table so a rename
     * is a one-line change instead of a hunt through the components.
     */
    const DEVICE_ACTION = {
      start: 'start',
      stop: 'stop',
      wipe: 'wipe',
      remove: 'delete',
      install: 'install',
      screenshot: 'screenshot',
      record: 'record',
    }

    /** Control actions of the live viewer (`POST /control`). */
    const DEVICE_CONTROL = {
      tap: 'tap',
      doubleTap: 'double_tap',
      swipe: 'swipe',
      gesture: 'gesture',
      /** Live DOWN/MOVE/UP stream over one persistent adb shell. */
      touch: 'touch',
      scroll: 'scroll',
      longPress: 'long_press',
      key: 'key',
      text: 'text',
    }

    /**
     * Gesture thresholds, in CSS pixels and milliseconds. They describe how a
     * hand on a screenshot becomes one of three intents, so they stay together.
     */
    /** Interaction defaults; the 操控 settings page can override each one. */
    const DEFAULT_LONG_PRESS_MS = 700
    const DEFAULT_TAP_MOVE_PX = 10
    const DEFAULT_SCROLL_SPEED = 0.6
    /** A second tap within this window at the same point is a double tap. */
    const DOUBLE_TAP_MS = 250
    /** Wheel events are throttled so a trackpad flick becomes a few scrolls. */
    const WHEEL_THROTTLE_MS = 60
    /** Drag path sampling for the legacy `gesture` fallback. */
    const GESTURE_SAMPLE_MS = 40
    const GESTURE_MAX_POINTS = 16
    /** One live MOVE per window; the queue keeps only the newest point. */
    const TOUCH_MOVE_MS = 24
    /** At most one refusal notice per window: a burst of taps cannot flood it. */
    const NOTICE_THROTTLE_MS = 2000
    /** Screen recording lengths offered next to the record button. */
    const RECORD_SECONDS = ['5', '10', '30']
    /** Uploads are base64 over JSON: 16 MiB is the ceiling the UI promises. */
    const UPLOAD_MAX_BYTES = 16 * 1024 * 1024
    const TAP_MAX_MS = 400
    const SWIPE_MIN_MS = 120
    /** `/stream-status` cadence while the viewer is open. */
    const VIEWER_STATUS_MS = 2000
    /** How long the press ripple stays on the stage. */
    const RIPPLE_MS = 360

    /** Raw keys the viewer toolbar offers; the Host accepts these names. */
    const VIEWER_KEYS = [
      { key: 'back', label: 'keyBack' },
      { key: 'home', label: 'keyHome' },
      { key: 'recents', label: 'keyRecents' },
      { key: 'enter', label: 'keyEnter' },
      { key: 'delete', label: 'keyDelete' },
      { key: 'power', label: 'keyPower' },
    ]

    /** GPU modes the Host accepts (`GPU_MODES` in lib/settings.js). */
    const GPU_MODES = ['auto', 'host', 'swiftshader_indirect', 'angle_indirect', 'off']    /** Toolchain choices the Host accepts (`TOOLCHAINS`). */
    const TOOLCHAINS = ['auto', 'android-cli', 'classic']

    // ---------------------------------------------------------------- helpers

    /** Fill `{name}` placeholders in one dictionary template. */
    function fill(template, values) {
      if (typeof template !== 'string') return ''
      if (values === undefined || values === null) return template
      return template.replace(/\{(\w+)\}/g, (whole, key) => {
        const value = values[key]
        return value === undefined || value === null ? whole : String(value)
      })
    }

    /** Failure text from a rejection, a Host body, or a bare value. */
    function messageOf(failure) {
      if (failure === undefined || failure === null) return 'unknown'
      if (typeof failure === 'object' && typeof failure.message === 'string' && failure.message !== '') return failure.message
      return String(failure)
    }

    /** First non-empty string among the candidates, else `''`. */
    function firstString(...values) {
      for (const value of values) {
        if (typeof value === 'string' && value !== '') return value
      }
      return ''
    }

    /** Read one JSON response and turn a refusal into an Error with its code. */
    async function readJson(response) {
      let value = null
      try {
        value = await response.json()
      } catch {
        value = null
      }
      if (!response.ok || value === null || typeof value !== 'object' || value.ok !== true) {
        const code = value !== null && typeof value === 'object' && typeof value.code === 'string' ? value.code : undefined
        // Host refusals carry the sentence under `error` on the settings and
        // task routes and under `message` on the device/avd/external routes
        // (which answer 200 with `ok:false`); read both before the status.
        const detail = value !== null && typeof value === 'object' && typeof value.error === 'string' && value.error !== ''
          ? value.error
          : (value !== null && typeof value === 'object' && typeof value.message === 'string' && value.message !== ''
              ? value.message
              : `HTTP ${response.status}`)
        const error = new Error(detail)
        if (code !== undefined) error.code = code
        throw error
      }
      return value
    }

    /** One Host route, resolved against the document so a path-mounted proxy still works. */
    function routeUrl(path) {
      try {
        return new URL(`${ROUTE}/${path}`, document.baseURI).href
      } catch {
        return `/${ROUTE}/${path}`
      }
    }

    /** POST one route body and unwrap the JSON answer. */
    async function postJson(route, body) {
      const response = await fetch(routeUrl(route), {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      return await readJson(response)
    }

    /** Bounded text with a truncation marker, so one log cannot flood the page. */
    function clipText(text, limit) {
      const value = typeof text === 'string' ? text : text === undefined || text === null ? '' : String(text)
      if (value.length <= limit) return value
      return `${value.slice(0, limit)}\n… (${value.length - limit} more characters)`
    }

    /** Local wall clock `HH:mm:ss` for a timestamp. */
    function clockOf(milliseconds) {
      const date = typeof milliseconds === 'number' ? new Date(milliseconds) : null
      if (date === null || Number.isNaN(date.getTime())) return ''
      const pad = value => String(value).padStart(2, '0')
      return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
    }

    /** Compact duration: `8s`, `1m 20s`, `1h 02m`. */
    function durationOf(milliseconds) {
      const total = Number(milliseconds)
      if (!Number.isFinite(total) || total < 0) return ''
      const seconds = Math.round(total / 1000)
      if (seconds < 60) return `${seconds}s`
      const minutes = Math.floor(seconds / 60)
      if (minutes < 60) return `${minutes}m ${String(seconds % 60).padStart(2, '0')}s`
      return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`
    }

    /** A device row is a saved AVD, a third-party emulator, or a plain adb device. */
    function kindKey(device) {
      if (device === null || typeof device !== 'object') return 'deviceKindAdb'
      if (device.kind === 'avd') return 'deviceKindAvd'
      if (device.kind === 'external') return 'deviceKindExternal'
      return 'deviceKindAdb'
    }

    /** Provider badge key; unknown providers fall back to the generic adb label. */
    const PROVIDER_KEYS = {
      sdk: 'providerSdk',
      mumu: 'providerMuMu',
      ldplayer: 'providerLdplayer',
      bluestacks: 'providerBluestacks',
      nox: 'providerNox',
      genymotion: 'providerGenymotion',
      wsa: 'providerWsa',
      usb: 'providerUsb',
      network: 'providerNetwork',
      custom: 'providerCustom',
      adb: 'providerAdb',
    }

    /** Status pill key; an unknown status reads as stopped rather than blank. */
    const STATUS_KEYS = {
      running: 'statusRunning',
      booting: 'statusBooting',
      stopped: 'statusStopped',
      offline: 'statusOffline',
      unauthorized: 'statusUnauthorized',
      error: 'statusError',
    }

    /** Task status key. */
    const TASK_STATUS_KEYS = {
      running: 'taskRunning',
      succeeded: 'taskSucceeded',
      failed: 'taskFailed',
      cancelled: 'taskCancelled',
    }

    // ------------------------------------------------------------------ store

    /**
     * One polled state frame shared by the page and the settings section.
     *
     * The poller starts with the first subscriber and stops with the last, so a
     * closed page never polls. While the document is hidden the timer keeps
     * ticking but skips the request; becoming visible refreshes immediately.
     * The cadence follows `settings.ui.refreshSeconds`, so changing that field
     * in settings retimes the poller on the next tick.
     */
    function createStateStore() {
      let frame = null
      let error = null
      let timer = null
      let inFlight = false
      let queued = false
      /** @type {Set<() => void>} */
      const listeners = new Set()

      function emit() {
        for (const listener of [...listeners]) {
          try {
            listener()
          } catch {
            /* one broken surface must not starve the other */
          }
        }
      }

      function hidden() {
        try {
          return typeof document !== 'undefined' && document.visibilityState === 'hidden'
        } catch {
          return false
        }
      }

      function pollMs() {
        const seconds = Number(frame?.settings?.ui?.refreshSeconds)
        if (!Number.isFinite(seconds)) return POLL_FALLBACK_SECONDS * 1000
        const bounded = Math.min(POLL_MAX_SECONDS, Math.max(POLL_MIN_SECONDS, Math.round(seconds)))
        return bounded * 1000
      }

      /**
       * Read one frame. `force` asks the Host to re-probe the toolchain instead
       * of answering from its 15 s cache — that is the 重新检测 button.
       */
      async function load(force) {
        if (typeof fetch !== 'function') return
        if (inFlight) {
          // Coalesce: one more pass when this one settles, never two in flight.
          queued = true
          return
        }
        inFlight = true
        try {
          const suffix = force === true ? '?refresh=1' : ''
          const response = await fetch(routeUrl(`state${suffix}`), {
            credentials: 'same-origin',
            cache: 'no-store',
            headers: { accept: 'application/json' },
          })
          frame = await readJson(response)
          error = null
        } catch (failure) {
          error = messageOf(failure)
        } finally {
          inFlight = false
          emit()
          if (queued) {
            queued = false
            void load(false)
          }
        }
      }

      function schedule() {
        if (timer !== null) clearTimeout(timer)
        timer = setTimeout(tick, pollMs())
      }

      function tick() {
        timer = null
        if (!hidden()) void load(false)
        // Rescheduled every tick so a cadence change takes effect on the next one.
        schedule()
      }

      function onVisibility() {
        if (!hidden()) void load(false)
      }

      function start() {
        if (timer !== null) return
        void load(false)
        schedule()
        try {
          if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
            document.addEventListener('visibilitychange', onVisibility)
          }
        } catch {
          /* no document: the timer alone is enough */
        }
      }

      function stop() {
        if (timer !== null) {
          clearTimeout(timer)
          timer = null
        }
        try {
          if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
            document.removeEventListener('visibilitychange', onVisibility)
          }
        } catch {
          /* nothing to detach */
        }
      }

      /** One command: POST, then re-read so the surface shows the Host's answer. */
      async function command(route, body) {
        const value = await postJson(route, body)
        await load(false)
        return value
      }

      /** Adopt a settings document the Host just answered with, without a re-poll. */
      function adoptSettings(settings) {
        if (frame === null || settings === null || typeof settings !== 'object') return
        frame = { ...frame, settings }
        error = null
        emit()
      }

      return {
        getFrame: () => frame,
        getError: () => error,
        subscribe(listener) {
          listeners.add(listener)
          if (listeners.size === 1) start()
          // Hand the cached frame to the newcomer instead of waiting for a poll.
          listener()
          return () => {
            listeners.delete(listener)
            if (listeners.size === 0) stop()
          }
        },
        refresh: load,
        /**
         * Toolchain re-probe. `POST /probe` answers with a whole refreshed
         * state frame; `GET /state?refresh=1` is the documented fallback.
         */
        async reprobe() {
          try {
            const value = await postJson('probe', {})
            if (value !== null && typeof value === 'object' && (Array.isArray(value.devices) || value.env !== undefined)) {
              frame = value
              error = null
              emit()
              return value
            }
          } catch {
            /* fall through to the cache-busting read */
          }
          return await load(true)
        },
        /** Device action; `extra` carries per-action options (apk, coldBoot…). */
        device: (id, action, extra) => command('device', { action, id, ...(extra ?? {}) }),
        createAvd: body => command('avd', { action: 'create', ...body }),
        /** Device profiles on demand: the Host caches `avdmanager list device`. */
        async profiles() {
          const value = await postJson('avd', { action: 'profiles' })
          return Array.isArray(value.profiles) ? value.profiles : []
        },
        /** AVD reads that must not reload the whole device list (config, snapshots). */
        avdRead: (action, extra) => postJson('avd', { action, ...(extra ?? {}) }),
        /** AVD writes that change files: refresh the device list afterwards. */
        avdWrite: (action, extra) => command('avd', { action, ...(extra ?? {}) }),
        /** Device file browser: list / mkdir / remove / rename / upload. */
        files: (action, extra) => postJson('files', { action, ...(extra ?? {}) }),
        /** Gradle / am-instrument test runs and report listings. */
        tests: (action, extra) => postJson('tests', { action, ...(extra ?? {}) }),
        /** JDWP debug client: attach / break / resume / step / inspect / crash. */
        debug: (action, extra) => postJson('debug', { action, ...(extra ?? {}) }),
        /** Binary download link for one remote path. */
        fileUrl: (id, path) => routeUrl(`file?id=${encodeURIComponent(id)}&path=${encodeURIComponent(path)}`),
        external: (action, id) => command('external', { action, id }),
        task: (action, id) => command('task', { action, id }),
        adb: (args, serial) => postJson('adb', serial === undefined || serial === '' ? { args } : { args, serial }),
        /**
         * Live screen image for one device. The `<img>` request itself starts
         * the Host's capture pump, so `stamp` only re-arms it on reconnect.
         */
        streamUrl: (id, stamp) => routeUrl(`stream?id=${encodeURIComponent(id)}&t=${stamp === undefined ? Date.now() : stamp}`),
        /** One still frame of the newest capture: the fallback when the stream is gone. */
        frameUrl: id => routeUrl(`frame?id=${encodeURIComponent(id)}&t=${Date.now()}`),
        /**
         * Live-screen health. The route answers JSON even when the stream is
         * refused (`ok:false`, `code`, `error`) or the device is gone (409), so
         * read the body instead of throwing: the viewer renders that sentence.
         */
        async streamStatus(id) {
          const response = await fetch(routeUrl(`stream-status?id=${encodeURIComponent(id)}`), {
            credentials: 'same-origin',
            cache: 'no-store',
            headers: { accept: 'application/json' },
          })
          let value = null
          try {
            value = await response.json()
          } catch {
            value = null
          }
          if (value === null || typeof value !== 'object') {
            const error = new Error(`HTTP ${response.status}`)
            if (response.status === 409) error.code = 'stream/no-device'
            throw error
          }
          return { ...value, atStatus: Date.now() }
        },
        /**
         * One viewer gesture, key press or typed line. Deliberately does not
         * re-read `/state`: taps arrive several per second and nothing in the
         * device list changes.
         */
        control: (id, action, extra) => postJson('control', { id, action, ...(extra ?? {}) }),
        /**
         * Clickable elements of the current screen, in device pixels.
         * `options.tree` asks for the full window tree flattened with stable
         * `path`s and a `nodeCount`; `options.all` widens it past the
         * interactive nodes. The flat response (no options) is unchanged.
         */
        async ui(id, options) {
          const value = await postJson('ui', { id, ...(options ?? {}) })
          return {
            nodes: Array.isArray(value.nodes) ? value.nodes : [],
            width: value.width,
            height: value.height,
            source: value.source,
            tree: value.tree,
            nodeCount: Number.isFinite(value.nodeCount) ? value.nodeCount : undefined,
          }
        },
        /**
         * Release signing: current / generate / describe. `generate` answers
         * with a settings document, which is adopted so the rest of the plugin
         * sees the new keystore immediately.
         */
        async signing(action, extra) {
          const value = await postJson('signing', { action, ...(extra ?? {}) })
          if (value.settings !== undefined) adoptSettings(value.settings)
          return value
        },
        /**
         * Performance page: snapshot / monitor-start / monitor-stop / sessions /
         * report / compare / trace. `report` also answers for a session that is
         * still running (samples so far), and refuses with `ok:false` until the
         * first sample exists — the caller decides whether that is an error.
         */
        perf: (action, extra) => postJson('perf', { action, ...(extra ?? {}) }),
        /**
         * JDK / Gradle management for the toolchain page. `use` answers with a
         * settings document, which is adopted immediately so the page and the
         * rest of the plugin agree on what is in use.
         */
        async toolchain(action, extra) {
          const value = await postJson('toolchain', { action, ...(extra ?? {}) })
          if (value.settings !== undefined) adoptSettings(value.settings)
          return value
        },
        /**
         * Write settings. The Host answers with the whole document, so the
         * surface can adopt it immediately instead of waiting for a poll; a
         * failure leaves the caller's draft untouched.
         */
        async settings(section, patch) {
          const value = await postJson('settings', section === undefined ? { patch } : { section, patch })
          if (value.settings !== undefined) adoptSettings(value.settings)
          return value
        },
        /** Test seams. */
        __setFrame(value) {
          frame = value
          error = null
          emit()
        },
        __running: () => timer !== null,
      }
    }

    /** The one poller both surfaces share. */
    const STORE = createStateStore()

    /** Subscribe to the shared frame. */
    function useFrame() {
      const [, force] = React.useReducer(count => count + 1, 0)
      React.useEffect(() => STORE.subscribe(force), [])
      return { frame: STORE.getFrame(), error: STORE.getError() }
    }

    /** Re-render on an interval while something time-shaped is on screen. */
    function useNow(active, everyMs) {
      const [now, setNow] = React.useState(() => Date.now())
      React.useEffect(() => {
        if (!active) return undefined
        const timer = setInterval(() => setNow(Date.now()), everyMs ?? 1000)
        return () => clearInterval(timer)
      }, [active, everyMs])
      return now
    }

    /** Read one dotted path out of a settings snapshot. */
    function readPath(source, path) {
      let cursor = source
      for (const part of path.split('.')) {
        if (cursor === null || typeof cursor !== 'object') return undefined
        cursor = cursor[part]
      }
      return cursor
    }

    // ------------------------------------------------------------- primitives

    /** A tone-coloured inline notice; `role=alert` for failures. */
    function Notice(props) {
      const { tone, children } = props
      return h('p', {
        className: `daf-notice daf-notice-${tone ?? 'info'}`,
        role: tone === 'error' ? 'alert' : 'status',
      }, children)
    }

    /** Device status pill. */
    function StatusPill(props) {
      const { t, status } = props
      const key = STATUS_KEYS[status] ?? STATUS_KEYS.stopped
      return h('span', {
        className: 'daf-pill',
        'data-status': STATUS_KEYS[status] === undefined ? 'stopped' : status,
      }, t(key))
    }

    /** Task status pill. */
    function TaskPill(props) {
      const { t, status } = props
      const key = TASK_STATUS_KEYS[status] ?? TASK_STATUS_KEYS.succeeded
      return h('span', {
        className: 'daf-pill',
        'data-status': status === 'running' ? 'booting' : status === 'failed' ? 'error' : status === 'cancelled' ? 'stopped' : 'running',
      }, t(key))
    }

    /** Progress bar; `null` percent renders indeterminate-free and empty. */
    function Progress(props) {
      const percent = Number(props.percent)
      const bounded = Number.isFinite(percent) ? Math.max(0, Math.min(100, Math.round(percent))) : 0
      return h('div', {
        className: 'daf-progress',
        role: 'progressbar',
        'aria-valuenow': bounded,
        'aria-valuemin': 0,
        'aria-valuemax': 100,
      }, h('i', { style: { width: `${bounded}%` } }))
    }

    /** The empty-state glyph: a phone outline that reads at any size. */
    function EmptyGlyph() {
      return h('svg', {
        viewBox: '0 0 48 48',
        width: 44,
        height: 44,
        'aria-hidden': 'true',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 2,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        className: 'daf-empty-glyph',
      },
        h('rect', { x: 13, y: 6, width: 22, height: 36, rx: 5 }),
        h('path', { d: 'M20 38.5h8' }),
        h('path', { d: 'M19 15h10M19 21h6' }),
      )
    }

    /** Empty state block: glyph, title, one paragraph, optional extra rows. */
    function EmptyState(props) {
      const { title, body, children } = props
      return h('section', { className: 'daf-empty' },
        EmptyGlyph(),
        h('h2', { className: 'daf-empty-title' }, title),
        body === undefined || body === '' ? null : h('p', { className: 'daf-empty-body' }, body),
        children ?? null,
      )
    }

    /** Plain `label` + `input`, used by the path and adb fields. */
    function TextField(props) {
      const { label, value, placeholder, onChange, onKeyDown, disabled, mono } = props
      return h('label', { className: 'daf-textfield' },
        h('span', { className: 'daf-sr' }, label),
        h('input', {
          className: mono === true ? 'daf-input daf-input-mono' : 'daf-input',
          type: 'text',
          value,
          placeholder,
          'aria-label': label,
          spellCheck: false,
          autoComplete: 'off',
          disabled: disabled === true,
          onChange: event => onChange(event.target.value),
          onKeyDown,
        }),
      )
    }

    // ------------------------------------------------------------------ page

    /** The four tabs the page shows, in order. */
    const TABS = [
      { id: 'devices', label: 'tabDevices' },
      { id: 'create', label: 'tabCreate' },
      { id: 'perf', label: 'tabPerf' },
      { id: 'tests', label: 'tabTests' },
      { id: 'logs', label: 'tabLogs' },
    ]

    /** Problems reported by the Host, worst first, ready to render. */
    function healthProblems(frame) {
      const problems = frame?.env?.health?.problems
      if (!Array.isArray(problems)) return []
      const rank = { error: 0, warn: 1, info: 2 }
      return problems
        .filter(problem => problem !== null && typeof problem === 'object')
        .slice()
        .sort((a, b) => (rank[a.level] ?? 3) - (rank[b.level] ?? 3))
    }

    /** One-line environment summary for the page header. */
    function pageSummary(t, frame) {
      if (frame === null) return t('summaryLoading')
      const devices = Array.isArray(frame.devices) ? frame.devices : []
      const running = devices.filter(device => device?.status === 'running' || device?.status === 'booting').length
      const tasks = Array.isArray(frame.tasks) ? frame.tasks.filter(task => task?.status === 'running') : []
      const parts = [fill(t('summaryDevices'), { count: devices.length, running })]
      if (tasks.length > 0) parts.push(fill(t('summaryTasks'), { count: tasks.length }))
      if (frame?.env?.sdkValid === false) parts.push(t('summaryNoSdk'))
      return parts.join(' · ')
    }

    /**
     * The sidebar page.
     * @param {{ t: Function }} surface
     */
    function createPage(surface) {
      const { t } = surface

      return function AndroidForgePage() {
        const { frame, error } = useFrame()
        const [tab, setTab] = React.useState('devices')
        /** The device a card sent to the perf tab; the tab owns it after mount. */
        const [perfDeviceId, setPerfDeviceId] = React.useState('')
        const devices = Array.isArray(frame?.devices) ? frame.devices : []
        const tasks = Array.isArray(frame?.tasks) ? frame.tasks : []
        const runningTasks = tasks.filter(task => task?.status === 'running').length
        const counts = { devices: devices.length, create: 0, logs: runningTasks }

        const refresh = () => { void STORE.refresh(false) }
        const openPerf = device => {
          setPerfDeviceId(typeof device?.id === 'string' ? device.id : '')
          setTab('perf')
        }

        return h('div', { className: 'daf-page' },
          h('style', { key: 'style' }, STYLE),
          h('header', { className: 'daf-page-head' },
            h('div', { className: 'daf-page-head-text' },
              h('h1', { className: 'daf-page-title' }, t('panelTitle')),
              h('p', { className: 'daf-page-summary' }, pageSummary(t, frame)),
            ),
            h('div', { className: 'daf-page-actions' },
              h('button', {
                type: 'button',
                className: 'daf-button',
                onClick: refresh,
                title: t('refreshHint'),
              }, t('refresh')),
            ),
          ),
          h('nav', { className: 'daf-tabs', role: 'tablist', 'aria-label': t('panelTitle') },
            TABS.map(item => h('button', {
              key: item.id,
              type: 'button',
              role: 'tab',
              'aria-selected': tab === item.id ? 'true' : 'false',
              className: tab === item.id ? 'daf-tab is-active' : 'daf-tab',
              onClick: () => { setTab(item.id) },
            },
              t(item.label),
              item.id === 'devices' && counts.devices > 0 ? h('span', { className: 'daf-tab-count' }, counts.devices) : null,
              item.id === 'logs' && counts.logs > 0 ? h('span', { className: 'daf-tab-count' }, counts.logs) : null,
            )),
          ),
          h('div', { className: 'daf-body' },
            error !== null && frame === null
              ? h('div', { className: 'daf-notice daf-notice-error', role: 'alert' },
                  fill(t('loadFailed'), { message: error }),
                  ' ',
                  h('button', { type: 'button', className: 'daf-link', onClick: refresh }, t('retry')))
              : null,
            error !== null && frame !== null
              ? h('div', { className: 'daf-notice daf-notice-warn', role: 'status' },
                  fill(t('staleData'), { message: error }),
                  ' ',
                  h('button', { type: 'button', className: 'daf-link', onClick: refresh }, t('retry')))
              : null,
            tab === 'devices' ? h(DeviceTab, { t, frame, error, onPerf: openPerf }) : null,
            tab === 'create' ? h(CreateTab, { t, frame }) : null,
            tab === 'perf' ? h(PerfTab, { t, frame, initialDeviceId: perfDeviceId }) : null,
            tab === 'tests' ? h(TestsTab, { t, frame }) : null,
            tab === 'logs' ? h(LogsTab, { t, frame }) : null,
          ),
        )
      }
    }

    // ------------------------------------------------------------ device tab

    /**
     * Every device this machine can reach, with its actions.
     * @param {{ t: Function, frame: any }} props
     */
    function DeviceTab(props) {
      const { t, frame, onPerf } = props
      const devices = Array.isArray(frame?.devices) ? frame.devices : []
      const tasks = Array.isArray(frame?.tasks) ? frame.tasks : []
      const problems = healthProblems(frame)
      const sdkValid = frame?.env?.sdkValid !== false
      // Trust the Host's own verdict about the emulator package instead of
      // re-deriving it from whichever report field this frame happens to carry.
      const emulatorProblem = problems.find(problem => problem.code === 'emulator-missing')
      const preview = frame?.settings?.ui?.preview !== false
      const shots = frame?.shots !== null && typeof frame?.shots === 'object' ? frame.shots : {}

      if (frame === null) return h('p', { className: 'daf-muted' }, t('loading'))

      const blocked = problems.filter(problem => problem.level === 'error')
      const warnings = problems.filter(problem => problem.level !== 'error')

      return h(React.Fragment, null,
        blocked.length === 0 && warnings.length === 0
          ? null
          : h('section', { className: `daf-health${blocked.length > 0 ? ' is-error' : ''}`, 'aria-label': t('healthTitle') },
              h('h2', { className: 'daf-health-title' }, sdkValid ? t('healthTitle') : t('sdkMissingTitle')),
              h('ul', { className: 'daf-health-list' },
                problems.map((problem, index) => h('li', { key: `p${index}`, className: 'daf-health-item', 'data-level': problem.level ?? 'warn' },
                  h('span', { className: 'daf-health-message' }, problem.message ?? ''),
                  problem.fix === undefined || problem.fix === '' ? null : h('span', { className: 'daf-health-fix' }, fill(t('healthFix'), { fix: problem.fix })),
                )),
              ),
              h('p', { className: 'daf-health-hint' }, t('settingsHint')),
            ),
        devices.length === 0
          ? h(EmptyState, {
              title: sdkValid
                ? (emulatorProblem === undefined ? t('noDevicesTitle') : t('noEmulatorTitle'))
                : t('sdkMissingTitle'),
              body: sdkValid
                ? (emulatorProblem === undefined
                    ? t('noDevicesBody')
                    : fill(t('noEmulatorBody'), { fix: emulatorProblem.fix ?? t('settingsHint') }))
                : t('sdkMissingBody'),
            })
          : h('ul', { className: 'daf-devices' },
              devices.map(device => h(DeviceCard, {
                key: device.id ?? device.serial ?? device.name,
                t,
                device,
                shot: shots[device.id],
                task: tasks.find(candidate => candidate.id === device.taskId),
                preview,
                onPerf,
              })),
            ),
      )
    }

    /**
     * One device card: identity, state, actions, and the inline tool drawers.
     * @param {{ t: Function, device: any, shot: any, task: any, preview: boolean, onPerf: Function }} props
     */
    function DeviceCard(props) {
      const { t, device, shot, task, preview, onPerf } = props
      const [pending, setPending] = React.useState(null)
      const [confirming, setConfirming] = React.useState(null)
      const [drawer, setDrawer] = React.useState(null)
      const [notice, setNotice] = React.useState(null)
      const [apk, setApk] = React.useState('')
      const [modal, setModal] = React.useState(null)
      const [adbArgs, setAdbArgs] = React.useState('')
      const [adbResult, setAdbResult] = React.useState(null)
      const [adbBusy, setAdbBusy] = React.useState(false)
      const [showShot, setShowShot] = React.useState(false)
      const [lightbox, setLightbox] = React.useState(false)
      const [shotBroken, setShotBroken] = React.useState(false)
      const [viewerOpen, setViewerOpen] = React.useState(false)

      const busy = pending !== null
      const status = typeof device.status === 'string' ? device.status : 'stopped'
      const blockedReason = typeof device.actionsDisabledReason === 'string' && device.actionsDisabledReason !== ''
        ? device.actionsDisabledReason
        : ''
      const startable = device.startable !== false
      const stoppable = device.stoppable !== false
      const wipeable = device.wipeable !== false
      const removable = device.removable !== false

      /** Run one device action, then let the poll reconcile the card. */
      const run = async (action, extra) => {
        setPending(action)
        setNotice(null)
        try {
          const value = await STORE.device(device.id, action, extra)
          const message = typeof value?.message === 'string' && value.message !== '' ? value.message : t('actionDone')
          setNotice({ tone: 'ok', text: message })
          if (action === DEVICE_ACTION.screenshot) {
            setShowShot(true)
            setShotBroken(false)
          }
        } catch (failure) {
          setNotice({ tone: 'error', text: fill(t('actionFailed'), { message: messageOf(failure) }) })
        } finally {
          setPending(null)
        }
      }

      /** First click arms the destructive action, second one runs it. */
      const destructive = (action) => {
        if (confirming !== action) {
          setConfirming(action)
          setNotice(null)
          return
        }
        setConfirming(null)
        void run(action)
      }

      const install = async () => {
        const target = apk.trim()
        if (target === '') {
          setNotice({ tone: 'error', text: t('apkRequired') })
          return
        }
        setPending(DEVICE_ACTION.install)
        setNotice(null)
        try {
          const value = await STORE.device(device.id, DEVICE_ACTION.install, { apk: target })
          setNotice({ tone: 'ok', text: typeof value?.message === 'string' && value.message !== '' ? value.message : t('installStarted') })
          setApk('')
        } catch (failure) {
          setNotice({ tone: 'error', text: fill(t('actionFailed'), { message: messageOf(failure) }) })
        } finally {
          setPending(null)
        }
      }

      /** argv for the adb console: whitespace split, double quotes group words. */
      const parseArgs = text => {
        const parts = []
        const pattern = /"([^"]*)"|(\S+)/g
        let match = pattern.exec(text)
        while (match !== null) {
          parts.push(match[1] !== undefined ? match[1] : match[2])
          match = pattern.exec(text)
        }
        return parts
      }

      const adbRun = async () => {
        const args = parseArgs(adbArgs)
        if (args.length === 0) {
          setNotice({ tone: 'error', text: t('adbRequired') })
          return
        }
        setAdbBusy(true)
        setNotice(null)
        try {
          const value = await STORE.adb(args, typeof device.serial === 'string' ? device.serial : '')
          setAdbResult({
            stdout: typeof value?.stdout === 'string' ? value.stdout : '',
            stderr: typeof value?.stderr === 'string' ? value.stderr : '',
            code: Number.isFinite(value?.code) ? value.code : 0,
          })
        } catch (failure) {
          setAdbResult({ error: messageOf(failure) })
        } finally {
          setAdbBusy(false)
        }
      }

      const meta = []
      if (Number.isFinite(device.apiLevel)) meta.push(fill(t('metaApi'), { level: device.apiLevel }))
      if (typeof device.abi === 'string' && device.abi !== '') meta.push(device.abi)
      if (typeof device.resolution === 'string' && device.resolution !== '') meta.push(device.resolution)
      if (typeof device.serial === 'string' && device.serial !== '') meta.push(device.serial)

      const detail = []
      if (typeof device.model === 'string' && device.model !== '') detail.push(device.model)
      if (typeof device.androidVersion === 'string' && device.androidVersion !== '') detail.push(`Android ${device.androidVersion}`)
      if (typeof device.avdName === 'string' && device.avdName !== '' && device.avdName !== device.name) detail.push(device.avdName)
      if (typeof device.image === 'string' && device.image !== '') detail.push(device.image)

      const taskRunning = task !== null && task !== undefined && task.status === 'running'
      const shotUrl = shot !== undefined && shot !== null && Number.isFinite(shot.at)
        ? routeUrl(`shot?id=${encodeURIComponent(String(device.id ?? device.serial ?? ''))}&t=${shot.at}`)
        : ''
      const showPreview = preview && shotUrl !== '' && !shotBroken

      return h('li', { className: 'daf-device', 'data-status': status },
        h('div', { className: 'daf-dev-head' },
          h('div', { className: 'daf-dev-id' },
            h('span', { className: 'daf-dev-name', title: typeof device.id === 'string' ? device.id : undefined }, device.name ?? device.serial ?? t('unknownDevice')),
            h('span', { className: 'daf-badge', 'data-provider': device.provider ?? 'adb' }, t(PROVIDER_KEYS[device.provider] ?? PROVIDER_KEYS.adb)),
          ),
          h('div', { className: 'daf-dev-state' },
            h(StatusPill, { t, status }),
            h('span', { className: 'daf-kind' }, t(kindKey(device))),
          ),
        ),
        meta.length === 0 ? null : h('p', { className: 'daf-dev-meta' }, meta.join(' · ')),
        detail.length === 0 ? null : h('p', { className: 'daf-dev-detail' }, detail.join(' · ')),
        taskRunning
          ? h('div', { className: 'daf-dev-task' },
              h('span', { className: 'daf-dev-task-text' }, task.message ?? task.title ?? t('taskRunning')),
              h(Progress, { percent: task.percent }),
            )
          : null,
        blockedReason === '' ? null : h('p', { className: 'daf-reason' }, fill(t('blockedSuffix'), { reason: blockedReason })),
        h('div', { className: 'daf-dev-actions' },
          // The live viewer is the card's primary action; everything else is a
          // maintenance task on the device itself.
          h('button', {
            type: 'button',
            className: 'daf-action daf-action-strong',
            disabled: busy || status !== 'running',
            title: status === 'running' ? t('controlHint') : (blockedReason !== '' ? blockedReason : t('viewerNeedsRunning')),
            onClick: () => { setViewerOpen(true) },
          }, t('actionControl')),
          h('button', {
            type: 'button',
            className: 'daf-action',
            disabled: busy || status !== 'running',
            title: status === 'running' ? t('perfActionHint') : (blockedReason !== '' ? blockedReason : t('viewerNeedsRunning')),
            onClick: () => { if (typeof onPerf === 'function') onPerf(device) },
          }, t('perfAction')),
          h('button', {
            type: 'button',
            className: 'daf-action',
            disabled: busy || status !== 'running',
            title: status === 'running' ? t('debugHint') : (blockedReason !== '' ? blockedReason : t('viewerNeedsRunning')),
            onClick: () => { setModal('debug') },
          }, t('debugAction')),
          h('button', {
            type: 'button',
            className: 'daf-action',
            disabled: busy || !startable,
            title: startable ? t('startHint') : blockedReason,
            onClick: () => { void run(DEVICE_ACTION.start) },
          }, pending === DEVICE_ACTION.start ? t('starting') : t('actionStart')),
          h('button', {
            type: 'button',
            className: 'daf-action',
            disabled: busy || !stoppable || status === 'stopped',
            title: stoppable ? t('stopHint') : blockedReason,
            onClick: () => { void run(DEVICE_ACTION.stop) },
          }, pending === DEVICE_ACTION.stop ? t('stopping') : t('actionStop')),
          h('button', {
            type: 'button',
            className: 'daf-action',
            disabled: busy || !startable,
            title: startable ? t('coldBootHint') : blockedReason,
            onClick: () => { void run(DEVICE_ACTION.start, { coldBoot: true }) },
          }, t('actionColdBoot')),
          h('button', {
            type: 'button',
            className: confirming === DEVICE_ACTION.wipe ? 'daf-action daf-danger' : 'daf-action',
            disabled: busy || !wipeable || status === 'running' || status === 'booting',
            title: wipeable ? t('wipeHint') : blockedReason,
            onClick: () => { destructive(DEVICE_ACTION.wipe) },
          }, confirming === DEVICE_ACTION.wipe ? t('confirmWipe') : t('actionWipe')),
          h('button', {
            type: 'button',
            className: confirming === DEVICE_ACTION.remove ? 'daf-action daf-danger' : 'daf-action daf-danger-quiet',
            disabled: busy || !removable,
            title: removable ? t('deleteHint') : blockedReason,
            onClick: () => { destructive(DEVICE_ACTION.remove) },
          }, confirming === DEVICE_ACTION.remove ? t('confirmDelete') : t('actionDelete')),
          confirming === null
            ? null
            : h('button', {
                type: 'button',
                className: 'daf-action',
                onClick: () => { setConfirming(null) },
              }, t('cancel')),
          h('button', {
            type: 'button',
            className: 'daf-action daf-action-quiet',
            disabled: busy,
            title: t('shotHint'),
            onClick: () => {
              setShowShot(true)
              setShotBroken(false)
              void run(DEVICE_ACTION.screenshot)
            },
          }, pending === DEVICE_ACTION.screenshot ? t('capturing') : t('actionShot')),
          device.kind === 'avd'
            ? h('button', {
                type: 'button',
                className: 'daf-action',
                disabled: busy || typeof device.avdName !== 'string' || device.avdName === '',
                title: t('avdConfigHint'),
                onClick: () => { setModal('config') },
              }, t('avdConfigAction'))
            : null,
          device.kind === 'avd'
            ? h('button', {
                type: 'button',
                className: 'daf-action',
                disabled: busy || typeof device.avdName !== 'string' || device.avdName === '',
                title: t('avdSnapshotsHint'),
                onClick: () => { setModal('snapshots') },
              }, t('avdSnapshotsAction'))
            : null,
          h('button', {
            type: 'button',
            className: 'daf-action',
            disabled: busy || typeof device.serial !== 'string' || device.serial === '',
            title: typeof device.serial === 'string' && device.serial !== '' ? t('filesHint') : t('adbNeedsSerial'),
            onClick: () => { setModal('files') },
          }, t('filesAction')),
          h('button', {
            type: 'button',
            className: drawer === 'install' ? 'daf-action is-open' : 'daf-action',
            'aria-expanded': drawer === 'install' ? 'true' : 'false',
            onClick: () => { setDrawer(drawer === 'install' ? null : 'install'); setAdbResult(null) },
          }, t('actionInstall')),
          h('button', {
            type: 'button',
            className: drawer === 'adb' ? 'daf-action is-open' : 'daf-action',
            'aria-expanded': drawer === 'adb' ? 'true' : 'false',
            disabled: typeof device.serial !== 'string' || device.serial === '',
            title: typeof device.serial === 'string' && device.serial !== '' ? t('adbHint') : t('adbNeedsSerial'),
            onClick: () => { setDrawer(drawer === 'adb' ? null : 'adb'); setAdbResult(null) },
          }, t('actionAdb')),
        ),
        confirming === DEVICE_ACTION.wipe ? h('p', { className: 'daf-warn' }, t('wipeWarning')) : null,
        confirming === DEVICE_ACTION.remove ? h('p', { className: 'daf-warn' }, t('deleteWarning')) : null,
        drawer === 'install'
          ? h('div', { className: 'daf-drawer' },
              h(TextField, {
                label: t('apkLabel'),
                value: apk,
                placeholder: t('apkPlaceholder'),
                mono: true,
                disabled: busy,
                onChange: setApk,
                onKeyDown: event => {
                  if (event.key !== 'Enter') return
                  event.preventDefault()
                  void install()
                },
              }),
              h('button', { type: 'button', className: 'daf-button daf-button-primary', disabled: busy, onClick: () => { void install() } },
                pending === DEVICE_ACTION.install ? t('installing') : t('installButton')),
            )
          : null,
        drawer === 'adb'
          ? h('div', { className: 'daf-drawer daf-drawer-column' },
              h('div', { className: 'daf-drawer-row' },
                h(TextField, {
                  label: t('adbLabel'),
                  value: adbArgs,
                  placeholder: t('adbPlaceholder'),
                  mono: true,
                  disabled: adbBusy,
                  onChange: setAdbArgs,
                  onKeyDown: event => {
                    if (event.key !== 'Enter') return
                    event.preventDefault()
                    void adbRun()
                  },
                }),
                h('button', { type: 'button', className: 'daf-button daf-button-primary', disabled: adbBusy, onClick: () => { void adbRun() } },
                  adbBusy ? t('adbRunning') : t('adbRun')),
              ),
              adbResult === null
                ? null
                : h('pre', { className: 'daf-log' },
                    adbResult.error !== undefined
                      ? adbResult.error
                      : clipText([adbResult.stdout, adbResult.stderr].filter(part => part !== '').join('\n') || t('adbEmpty'), TEXT_MAX_CHARS)
                        + (adbResult.error === undefined ? `\n[exit ${adbResult.code}]` : '')),
            )
          : null,
        notice === null ? null : h(Notice, { tone: notice.tone }, notice.text),
        modal === 'config'
          ? h(AvdConfigModal, { t, device, onClose: () => { setModal(null) } })
          : null,
        modal === 'snapshots'
          ? h(AvdSnapshotModal, {
              t,
              device,
              onClose: () => { setModal(null) },
              onChanged: () => { void STORE.refresh(false) },
            })
          : null,
        modal === 'files'
          ? h(FileBrowserModal, { t, device, onClose: () => { setModal(null) } })
          : null,
        modal === 'debug'
          ? h(DebugModal, { t, device, onClose: () => { setModal(null) } })
          : null,
        // The preview is a plain block: the image opens the lightbox, and the
        // block keeps its seat while a 404 (no capture yet) resolves.
        showPreview || showShot
          ? h('div', { className: 'daf-shot' },
              shotUrl === '' || shotBroken
                ? h('span', { className: 'daf-muted' }, shotBroken ? t('shotUnavailable') : t('shotPending'))
                : h('img', {
                    className: 'daf-shot-image',
                    src: shotUrl,
                    alt: t('shotAlt'),
                    title: t('shotZoom'),
                    onClick: () => { setLightbox(true) },
                    onError: () => { setShotBroken(true) },
                  }),
            )
          : null,
        lightbox && shotUrl !== '' && createPortal !== null
          ? createPortal(h('div', {
              className: 'daf-lightbox',
              role: 'dialog',
              'aria-label': t('shotAlt'),
              onClick: () => { setLightbox(false) },
            },
              h('img', { className: 'daf-lightbox-image', src: shotUrl, alt: t('shotAlt') }),
              h('button', {
                type: 'button',
                className: 'daf-lightbox-close',
                onClick: () => { setLightbox(false) },
                'aria-label': t('close'),
              }, '×'),
            ), document.body)
          : null,
        // The viewer is portaled to the body so it covers the shell; without
        // react-dom the fixed layer is rendered in place and still covers it.
        viewerOpen
          ? (() => {
              const viewer = h(DeviceViewer, { t, device, onClose: () => { setViewerOpen(false) } })
              return createPortal !== null ? createPortal(viewer, document.body) : viewer
            })()
          : null,
      )
    }

    // ---------------------------------------------------------- live viewer

    /** `android.widget.Button` → `Button`; empty stays empty. */
    function shortClass(value) {
      const text = String(value ?? '')
      if (text === '') return ''
      return text.split('.').pop()
    }

    /**
     * Split `text` around case-insensitive `needle` matches so the search
     * results can mark them. Returns a mixed list of strings and `{mark}`.
     */
    function highlightParts(text, needle) {
      const value = String(text ?? '')
      if (needle === '' || value === '') return value
      const lower = value.toLowerCase()
      const parts = []
      let index = 0
      let match = lower.indexOf(needle, index)
      while (match >= 0) {
        if (match > index) parts.push(value.slice(index, match))
        parts.push({ mark: value.slice(match, match + needle.length), at: match })
        index = match + needle.length
        match = lower.indexOf(needle, index)
      }
      if (index < value.length) parts.push(value.slice(index))
      return parts
    }

    /** Render a highlightParts() result. */
    function highlighted(parts) {
      if (typeof parts === 'string') return parts
      return parts.map((part, index) => (typeof part === 'string'
        ? part
        : h('mark', { key: `mark-${part.at}-${index}`, className: 'daf-mark' }, part.mark)))
    }

    /** The node's most useful copyable text. */
    function nodeCopyText(node) {
      return firstString(node?.text, node?.desc, node?.id)
    }

    /**
     * The picture and everything that touches it: the `<img>` of the Host's
     * stream, pointer gestures → device input, the raw keys, text entry, the
     * element overlay / layout inspector, a screenshot, and the failure ladder
     * (retry the stream, or fall back to one still frame).
     *
     * The modal viewer and the console page both render this component, so
     * there is exactly one input path — pointer, wheel, drag and tap all live
     * here and not in the shells around it.
     *
     * The `<img>` request is what keeps the Host's capture pump alive, so
     * unmounting this component is also the signal that ends the stream; there
     * is no separate stop call to forget.
     *
     * @param {{ t: Function, device: any, onClose?: () => void }} props
     */
    function ControlSurface(props) {
      const { t, device, onClose } = props
      const { frame } = useFrame()
      const [streamToken, setStreamToken] = React.useState(() => Date.now())
      const [status, setStatus] = React.useState(null)
      const [imgBroken, setImgBroken] = React.useState(false)
      const [staticOnly, setStaticOnly] = React.useState(false)
      const [geometry, setGeometry] = React.useState(null)
      /** Overlay mode: 'off' | 'elements' (tap the box) | 'inspect' (select it). */
      const [overlayMode, setOverlayMode] = React.useState('off')
      const [clickableOnly, setClickableOnly] = React.useState(false)
      const [nodes, setNodes] = React.useState(null)
      const [nodeCount, setNodeCount] = React.useState(0)
      const [selectedKey, setSelectedKey] = React.useState(null)
      const [query, setQuery] = React.useState('')
      const [sheetOpen, setSheetOpen] = React.useState(true)
      const [overlayBusy, setOverlayBusy] = React.useState(false)
      const [overlayError, setOverlayError] = React.useState(null)
      const [pointer, setPointer] = React.useState(null)
      const [ripple, setRipple] = React.useState(null)
      const [text, setText] = React.useState('')
      const [textBusy, setTextBusy] = React.useState(false)
      const [shotBusy, setShotBusy] = React.useState(false)
      const [recordSeconds, setRecordSeconds] = React.useState('10')
      const [recordBusy, setRecordBusy] = React.useState(false)
      const [recordAt, setRecordAt] = React.useState(0)
      const [notice, setNotice] = React.useState(null)
      const recordClock = useNow(recordBusy, 1000)
      const imgRef = React.useRef(null)
      /** The gesture in flight: press point, timing, and its hold timer. */
      const gesture = React.useRef(null)
      const alive = React.useRef(true)

      React.useEffect(() => {
        alive.current = true
        return () => { alive.current = false }
      }, [])

      /**
       * The picture's intrinsic size, in *image* pixels. Frames may be passed
       * through at device resolution (PNG) or downscaled before encoding
       * (JPEG), so this is not the same space as `/control` coordinates.
       */
      const naturalSize = () => {
        const img = imgRef.current
        const width = Number(img?.naturalWidth) || 0
        const height = Number(img?.naturalHeight) || 0
        return { width, height }
      }

      /**
       * The device's own resolution, in the coordinate space `/control` and
       * `/ui` speak. `/stream-status` and `/state.device.stream` both report it
       * in device pixels, whatever the encoded frame's size is.
       */
      const deviceSize = () => {
        const image = naturalSize()
        const parsed = parseResolution(device?.resolution)
        return {
          width: Number(status?.width) || Number(device?.stream?.width) || parsed.width || image.width,
          height: Number(status?.height) || Number(device?.stream?.height) || parsed.height || image.height,
        }
      }

      /** `"1080x2400"` → `{width, height}`; an unknown shape yields zeros. */
      function parseResolution(text) {
        const match = /^(\d+)\s*[x×]\s*(\d+)$/.exec(String(text ?? '').trim())
        return match === null ? { width: 0, height: 0 } : { width: Number(match[1]), height: Number(match[2]) }
      }

      /**
       * Input is only meaningful once the picture can be mapped: it needs a
       * known device size and a stream that is not reported as stopped. A
       * `null` status (the first poll has not answered yet) is allowed when the
       * image has already decoded — the picture on screen is the proof.
       */
      const pictureReady = () => {
        const size = deviceSize()
        if (!(size.width > 0) || !(size.height > 0)) return false
        if (status !== null && status.active === false) return false
        return true
      }

      /**
       * Letterbox geometry: `object-fit: contain` centres the picture in the
       * box, so the drawn area is scaled by one ratio and offset on the short
       * axis. `image` is the encoded frame's size, `device` the touch space it
       * represents; both transforms below are derived from this one object,
       * which is why the element boxes cannot drift from the pointer mapping.
       */
      const measure = () => {
        const img = imgRef.current
        if (img === null || img === undefined || typeof img.getBoundingClientRect !== 'function') return null
        const rect = img.getBoundingClientRect()
        let image = naturalSize()
        const device = deviceSize()
        // Before the picture decodes there is no image size; assume the frame
        // is 1:1 with the device so the overlay still has usable numbers.
        if (!(image.width > 0) || !(image.height > 0)) image = device
        if (!(rect.width > 0) || !(rect.height > 0) || !(image.width > 0) || !(image.height > 0)) return null
        const scale = Math.min(rect.width / image.width, rect.height / image.height)
        return {
          rect,
          image,
          device,
          scale,
          offsetX: (rect.width - image.width * scale) / 2,
          offsetY: (rect.height - image.height * scale) / 2,
        }
      }

      /** Client point → device pixels; null when the point is on the letterbox. */
      const devicePoint = (clientX, clientY) => {
        const box = measure()
        if (box === null) return null
        const imageX = (clientX - box.rect.left - box.offsetX) / box.scale
        const imageY = (clientY - box.rect.top - box.offsetY) / box.scale
        if (!Number.isFinite(imageX) || !Number.isFinite(imageY)) return null
        if (imageX < 0 || imageY < 0 || imageX > box.image.width || imageY > box.image.height) return null
        // A downscaled frame maps back to the touch space by ratio, never 1:1.
        const ratioX = box.image.width > 0 ? box.device.width / box.image.width : 1
        const ratioY = box.image.height > 0 ? box.device.height / box.image.height : 1
        return { x: Math.round(imageX * ratioX), y: Math.round(imageY * ratioY) }
      }

      /** Last refusal shown, so a burst of taps cannot flood the notice line. */
      const lastRefusal = React.useRef(0)
      const refuse = message => {
        const now = Date.now()
        if (!alive.current || now - lastRefusal.current < NOTICE_THROTTLE_MS) return
        lastRefusal.current = now
        setNotice({ tone: 'error', text: message })
      }

      /**
       * Send one control action. The Host reports a refused action as HTTP 200
       * with `{ok:false, message}`, so a 200 alone is not success — that is how
       * refused taps used to disappear without a word.
       */
      const send = async (action, extra, options) => {
        const quiet = options?.quiet === true
        try {
          const value = await STORE.control(device.id, action, extra)
          // Belt and braces: `readJson` throws on `{ok:false}`, but a future
          // loose reader must not turn a refusal into a silent no-op.
          if (value !== null && typeof value === 'object' && value.ok === false) {
            if (!quiet) refuse(firstString(value.message, value.error) || t('viewerActionRefused'))
            return null
          }
          const message = typeof value?.message === 'string' && value.message !== '' ? value.message : ''
          if (action === DEVICE_CONTROL.text && message !== '' && alive.current) {
            setNotice({ tone: 'ok', text: message })
          }
          return value
        } catch (failure) {
          if (!quiet) refuse(fill(t('viewerActionFailed'), { message: messageOf(failure) }))
          return null
        }
      }

      // Stream health: the fps/resolution badge, the reconnect path, and the
      // error card all read this. Polling stops with the component.
      React.useEffect(() => {
        if (staticOnly) return undefined
        let cancelled = false
        const tick = async () => {
          try {
            const next = await STORE.streamStatus(device.id)
            if (!cancelled) setStatus(next)
          } catch (failure) {
            if (!cancelled) setStatus({ ok: false, error: messageOf(failure), code: failure?.code })
          }
        }
        void tick()
        const timer = setInterval(() => { void tick() }, VIEWER_STATUS_MS)
        return () => {
          cancelled = true
          clearInterval(timer)
        }
      }, [device.id, streamToken, staticOnly])

      // Warm the low-latency touch backend while the user is looking at the
      // picture, so the first drag already goes through scrcpy instead of adb.
      React.useEffect(() => {
        if (!pictureReady()) return undefined
        void STORE.control(device.id, DEVICE_CONTROL.touch, { phase: 'warm' }).catch(() => undefined)
        return undefined
      }, [device.id])

      const overlayOn = overlayMode !== 'off'

      // Overlay boxes follow layout: measure on open, on a new stream, and on resize.
      React.useEffect(() => {
        if (!overlayOn) {
          setGeometry(null)
          return undefined
        }
        // Prefer the fresh measurement — the stage narrows when the inspector
        // panel opens — but keep the previous one when the picture node cannot
        // be measured yet (a render before layout).
        setGeometry(previous => measure() ?? previous)
        if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined
        const onResize = () => setGeometry(measure())
        window.addEventListener('resize', onResize)
        return () => window.removeEventListener('resize', onResize)
      }, [overlayOn, overlayMode, streamToken, staticOnly])

      // Never leave a finger pressed on the device: closing the viewer, hiding
      // the document or losing window focus releases with ACTION_CANCEL (UP
      // would synthesize a click the user never made).
      React.useEffect(() => {
        const release = () => {
          const session = gesture.current
          if (session === null || session === undefined) return
          gesture.current = null
          cancelHold(session)
          setPointer(null)
          const last = session.last ?? session.start
          pushTouch({ phase: 'cancel', x: last.x, y: last.y })
        }
        const onVisibility = () => {
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') release()
        }
        if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
          document.addEventListener('visibilitychange', onVisibility)
        }
        if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
          window.addEventListener('blur', release)
        }
        return () => {
          if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
            document.removeEventListener('visibilitychange', onVisibility)
          }
          if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
            window.removeEventListener('blur', release)
          }
          release()
        }
      }, [])

      // Escape closes, like every other host modal.
      React.useEffect(() => {
        if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return undefined
        if (typeof onClose !== 'function') return undefined
        const onKey = event => { if (event.key === 'Escape') onClose() }
        document.addEventListener('keydown', onKey)
        return () => document.removeEventListener('keydown', onKey)
      }, [onClose])

      React.useEffect(() => {
        if (ripple === null) return undefined
        const timer = setTimeout(() => { setRipple(null) }, RIPPLE_MS)
        return () => clearTimeout(timer)
      }, [ripple])

      // ---- input behaviour, straight from the 操控 settings page ----
      const controlSettings = frame?.settings?.control ?? {}
      const longPressMs = Math.min(2000, Math.max(200, Number(controlSettings.longPressMs) || DEFAULT_LONG_PRESS_MS))
      const tapMovePx = Math.min(40, Math.max(2, Number(controlSettings.tapMovePx) || DEFAULT_TAP_MOVE_PX))
      const wheelScroll = controlSettings.wheelScroll !== false
      const scrollSpeed = Math.min(1, Math.max(0.05, Number(controlSettings.scrollSpeed) || DEFAULT_SCROLL_SPEED))
      const dragMode = controlSettings.dragMode === 'swipe' ? 'swipe' : 'gesture'
      const showRipple = controlSettings.showRipple !== false
      const lastTap = React.useRef(null)
      /** Wheel deltas accumulate; one scroll gesture is sent per window. */
      const wheel = React.useRef({ x: 0, y: 0, timer: null })

      /**
       * Touch jobs are serialized per surface: DOWN, MOVEs and UP must reach
       * the device in that order or a quick double tap would interleave two
       * gestures. Moves coalesce to the newest point while one is queued.
       */
      const touchQueue = React.useRef({ jobs: [], busy: false })

      const flushTouch = () => {
        const queue = touchQueue.current
        if (queue.busy) return
        queue.busy = true
        void (async () => {
          while (queue.jobs.length > 0) {
            const job = queue.jobs.shift()
            let ok = false
            try {
              const value = await STORE.control(device.id, DEVICE_CONTROL.touch, job.body)
              ok = value?.ok === true
            } catch {
              ok = false
            }
            if (typeof job.done === 'function') job.done(ok)
          }
          queue.busy = false
        })()
      }

      const pushTouch = (body, done) => {
        const queue = touchQueue.current
        const last = queue.jobs[queue.jobs.length - 1]
        if (body.phase === 'move' && last?.body.phase === 'move') {
          queue.jobs[queue.jobs.length - 1] = { body, done }
        } else {
          queue.jobs.push({ body, done })
        }
        flushTouch()
      }

      /** Arm the legacy long-press timer when the live channel is unavailable. */
      const startHold = session => {
        cancelHold(session)
        const remaining = Math.max(0, longPressMs - (Date.now() - session.at))
        session.timer = setTimeout(() => {
          if (gesture.current !== session || session.moved) return
          session.fired = true
          rippleAt(session.originX, session.originY)
          void send(DEVICE_CONTROL.longPress, { x: session.start.x, y: session.start.y, durationMs: longPressMs })
        }, remaining)
      }

      /** Press feedback at a stage point, honouring the ripple setting. */
      const rippleAt = (x, y) => { if (showRipple) setRipple({ x, y }) }

      const cancelHold = session => {
        if (session.timer !== null) {
          clearTimeout(session.timer)
          session.timer = null
        }
      }

      const onPointerDown = event => {
        if (typeof event.button === 'number' && event.button !== 0) return
        // Refusing early is the point: a click before the picture exists used to
        // vanish with no explanation.
        if (!pictureReady()) {
          setNotice({ tone: 'warn', text: t('viewerNotReady') })
          return
        }
        const point = devicePoint(event.clientX, event.clientY)
        const box = measure()
        if (point === null || box === null) return
        const session = {
          start: point,
          originX: event.clientX - box.rect.left,
          originY: event.clientY - box.rect.top,
          clientX: event.clientX,
          clientY: event.clientY,
          at: Date.now(),
          moved: false,
          fired: false,
          timer: null,
          points: [{ x: point.x, y: point.y }],
          lastSample: 0,
          lastSent: 0,
          last: point,
          streaming: undefined,
        }
        gesture.current = session
        setPointer({ x: session.originX, y: session.originY, x2: session.originX, y2: session.originY, dragging: false })
        // The device gets DOWN immediately; a hold therefore becomes a real
        // native long-press, and a drag is streamed instead of replayed later.
        pushTouch({ phase: 'begin', x: point.x, y: point.y }, ok => {
          session.streaming = ok
          if (!ok && gesture.current === session) {
            // Old Host (or no touch service): the release replays the path.
            startHold(session)
          }
        })
        try {
          if (typeof event.currentTarget?.setPointerCapture === 'function') event.currentTarget.setPointerCapture(event.pointerId)
        } catch {
          /* capture is an optimisation; the handlers work without it */
        }
      }

      const onPointerMove = event => {
        const session = gesture.current
        if (session === null || session === undefined) return
        const dx = event.clientX - session.clientX
        const dy = event.clientY - session.clientY
        // A deliberate click wobbles; only real movement counts as a drag and
        // cancels the hold timer.
        if (!session.moved && Math.hypot(dx, dy) > tapMovePx) {
          session.moved = true
          cancelHold(session)
        }
        if (!session.moved) return
        const box = measure()
        if (box === null) return
        const point = devicePoint(event.clientX, event.clientY)
        if (point !== null) session.last = point
        const now = Date.now()
        if (point !== null && now - session.lastSample >= GESTURE_SAMPLE_MS && session.points.length < GESTURE_MAX_POINTS - 1) {
          session.points.push({ x: point.x, y: point.y })
          session.lastSample = now
        }
        // The live channel gets one point per window, always the newest one.
        if (point !== null && now - session.lastSent >= TOUCH_MOVE_MS) {
          session.lastSent = now
          pushTouch({ phase: 'move', x: point.x, y: point.y })
        }
        setPointer({
          x: session.originX,
          y: session.originY,
          x2: event.clientX - box.rect.left,
          y2: event.clientY - box.rect.top,
          dragging: true,
        })
      }

      /**
       * Legacy path: replay the sampled path after the release. Used only when
       * the Host has no live touch channel (older build or adb unavailable).
       */
      const replayGesture = (session, event, cancelled) => {
        // A long press already fired on its timer: releasing must not also tap.
        if (session.fired) return
        const elapsed = Date.now() - session.at
        const point = event === undefined || event === null
          ? (session.last ?? session.start)
          : (devicePoint(event.clientX, event.clientY) ?? session.last ?? session.start)
        if (session.moved) {
          if (point.x === session.start.x && point.y === session.start.y) return
          const points = session.points.slice()
          const tail = points[points.length - 1]
          if (tail === undefined || tail.x !== point.x || tail.y !== point.y) {
            if (points.length >= GESTURE_MAX_POINTS) points[points.length - 1] = { x: point.x, y: point.y }
            else points.push({ x: point.x, y: point.y })
          }
          const durationMs = Math.max(SWIPE_MIN_MS, elapsed)
          if (dragMode === 'gesture' && points.length >= 2) {
            // An older Host only knows `swipe`: retry once, and only report the
            // outcome of the retry so the user sees one message, not two.
            void send(DEVICE_CONTROL.gesture, { points, durationMs }, { quiet: true }).then(value => {
              if (value === null) {
                void send(DEVICE_CONTROL.swipe, {
                  x: session.start.x,
                  y: session.start.y,
                  x2: point.x,
                  y2: point.y,
                  durationMs,
                })
              }
            })
          } else {
            void send(DEVICE_CONTROL.swipe, {
              x: session.start.x,
              y: session.start.y,
              x2: point.x,
              y2: point.y,
              durationMs,
            })
          }
          return
        }
        if (cancelled) return
        // Held past the long-press threshold without the timer getting a turn
        // (a blocked event loop): treat it as a hold, not a tap.
        if (elapsed > longPressMs) return
        const now = Date.now()
        const previous = lastTap.current
        lastTap.current = { x: session.start.x, y: session.start.y, at: now }
        if (previous !== null
          && now - previous.at <= DOUBLE_TAP_MS
          && Math.abs(previous.x - session.start.x) <= tapMovePx
          && Math.abs(previous.y - session.start.y) <= tapMovePx) {
          lastTap.current = null
          rippleAt(session.originX, session.originY)
          void send(DEVICE_CONTROL.doubleTap, { x: session.start.x, y: session.start.y })
          return
        }
        rippleAt(session.originX, session.originY)
        void send(DEVICE_CONTROL.tap, { x: session.start.x, y: session.start.y })
      }

      /**
       * Finish whatever is in flight. The live channel only needs UP; when it
       * never opened, the legacy replay takes over. `cancelled` still releases
       * the device so a lost pointer cannot leave a finger pressed forever.
       */
      const finishGesture = (event, cancelled) => {
        const session = gesture.current
        if (session === null || session === undefined) return
        gesture.current = null
        cancelHold(session)
        setPointer(null)
        const point = event === undefined || event === null
          ? (session.last ?? session.start)
          : (devicePoint(event.clientX, event.clientY) ?? session.last ?? session.start)
        pushTouch({ phase: cancelled ? 'cancel' : 'end', x: point.x, y: point.y }, ok => {
          if (ok) {
            if (!session.moved && !cancelled) rippleAt(session.originX, session.originY)
            return
          }
          // The live channel never worked (or died mid-gesture): replay the
          // sampled path once, exactly as an older Host expects.
          replayGesture(session, event, cancelled)
        })
      }

      const onPointerUp = event => { finishGesture(event, false) }
      const onPointerCancel = event => { finishGesture(event, true) }
      const onPointerLeave = event => { finishGesture(event, true) }

      /**
       * Mouse wheel / trackpad → a bounded scroll. One wheel notch used to ask
       * for 60% of the screen, so a single flick jumped several screens; now
       * deltas accumulate for a window and map to a short swipe.
       */
      const flushWheel = () => {
        const state = wheel.current
        const dx = state.x
        const dy = state.y
        state.x = 0
        state.y = 0
        const horizontal = Math.abs(dx) > Math.abs(dy)
        const delta = horizontal ? dx : dy
        if (delta === 0) return
        const direction = horizontal ? (delta > 0 ? 'right' : 'left') : (delta > 0 ? 'down' : 'up')
        const width = Number(device?.width) || 1080
        const height = Number(device?.height) || 2400
        const span = horizontal ? width : height
        // A typical wheel notch is ~100px of intent; keep it readable on a
        // large phone screen and let scrollSpeed scale it.
        const distance = Math.min(span * 0.45, Math.max(40, Math.abs(delta) * 1.1 * scrollSpeed))
        const amount = Math.min(0.6, Math.max(0.04, distance / (span * 0.6)))
        void send(DEVICE_CONTROL.scroll, { direction, amount, durationMs: 120 })
      }

      const onWheel = event => {
        if (!wheelScroll) return
        if (typeof event.preventDefault === 'function') event.preventDefault()
        const state = wheel.current
        state.x += Number(event.deltaX) || 0
        state.y += Number(event.deltaY) || 0
        if (state.timer !== null) return
        state.timer = setTimeout(() => {
          state.timer = null
          flushWheel()
        }, WHEEL_THROTTLE_MS)
      }

      const pressKey = key => { void send(DEVICE_CONTROL.key, { key }) }

      const sendText = async () => {
        const value = text.trim()
        if (value === '') {
          setNotice({ tone: 'error', text: t('viewerTextEmpty') })
          return
        }
        setTextBusy(true)
        setNotice(null)
        try {
          await STORE.control(device.id, DEVICE_CONTROL.text, { text: value })
          if (!alive.current) return
          // Cleared only after the Host accepted it: a refusal keeps the draft.
          setText('')
          setNotice({ tone: 'ok', text: t('viewerTextSent') })
        } catch (failure) {
          if (alive.current) setNotice({ tone: 'error', text: fill(t('viewerActionFailed'), { message: messageOf(failure) }) })
        } finally {
          if (alive.current) setTextBusy(false)
        }
      }

      const loadNodes = async (modeArg, onlyArg) => {
        const nextMode = modeArg ?? overlayMode
        const only = onlyArg ?? clickableOnly
        setOverlayBusy(true)
        setOverlayError(null)
        try {
          // The inspector asks for the whole tree (stable `path`s, nodeCount);
          // the element overlay keeps the Host's default interactive subset.
          const value = nextMode === 'inspect'
            ? await STORE.ui(device.id, { tree: true, all: !only })
            : await STORE.ui(device.id)
          if (!alive.current) return
          setNodes(value.nodes)
          setNodeCount(value.nodeCount ?? value.nodes.length)
          setSelectedKey(null)
        } catch (failure) {
          if (!alive.current) return
          setOverlayError(messageOf(failure))
        } finally {
          if (alive.current) setOverlayBusy(false)
        }
      }

      /** Switch the overlay mode; clicking the active one turns it off. */
      const setOverlay = mode => {
        if (overlayMode === mode) {
          setOverlayMode('off')
          setNodes([])
          setSelectedKey(null)
          setQuery('')
          setOverlayError(null)
          return
        }
        setOverlayMode(mode)
        setSelectedKey(null)
        setQuery('')
        setOverlayError(null)
        // Measure now, while the picture node is still the one on screen:
        // waiting for the effect would land on a freshly created element.
        setGeometry(measure())
        void loadNodes(mode)
      }

      const toggleClickableOnly = () => {
        const next = !clickableOnly
        setClickableOnly(next)
        void loadNodes('inspect', next)
      }

      /** Restart the picture without leaving the viewer. */
      const reconnect = () => {
        setStaticOnly(false)
        setImgBroken(false)
        setStatus(null)
        setStreamToken(Date.now())
        setNotice(null)
        if (overlayMode !== 'off') void loadNodes()
      }

      const takeShot = async () => {
        setShotBusy(true)
        setNotice(null)
        try {
          const value = await STORE.device(device.id, DEVICE_ACTION.screenshot)
          const path = typeof value?.path === 'string' && value.path !== '' ? value.path : ''
          if (!alive.current) return
          setNotice({ tone: 'ok', text: path === '' ? t('viewerShotTaken') : fill(t('viewerShotSaved'), { path }) })
        } catch (failure) {
          if (alive.current) setNotice({ tone: 'error', text: fill(t('viewerActionFailed'), { message: messageOf(failure) }) })
        } finally {
          if (alive.current) setShotBusy(false)
        }
      }

      /**
       * Record the screen to an MP4. The Host blocks for the whole duration
       * (device-side `screenrecord`), so the button stays disabled and counts
       * the seconds out while it waits.
       */
      const startRecording = async () => {
        setRecordBusy(true)
        setRecordAt(Date.now())
        setNotice(null)
        try {
          const value = await STORE.device(device.id, DEVICE_ACTION.record, { seconds: Number(recordSeconds) })
          if (!alive.current) return
          const path = firstString(value?.path)
          setNotice({ tone: 'ok', text: path === '' ? t('recordDone') : fill(t('recordSaved'), { path }) })
        } catch (failure) {
          if (alive.current) setNotice({ tone: 'error', text: fill(t('recordFailed'), { message: messageOf(failure) }) })
        } finally {
          if (alive.current) setRecordBusy(false)
        }
      }

      const recordElapsed = recordBusy && recordAt > 0 ? Math.max(0, Math.round((recordClock - recordAt) / 1000)) : 0
      const statusError = status !== null && status.ok === false && typeof status.error === 'string' ? status.error : ''
      const notRunning = status?.code === 'stream/no-device'
      const failed = staticOnly ? imgBroken : (imgBroken || statusError !== '')
      const streamActive = status?.ok === true && status.active === true

      const meta = []
      if (typeof device.serial === 'string' && device.serial !== '') meta.push(device.serial)
      const sizeWidth = Number(status?.width) || Number(device?.stream?.width) || 0
      const sizeHeight = Number(status?.height) || Number(device?.stream?.height) || 0
      if (sizeWidth > 0 && sizeHeight > 0) meta.push(`${sizeWidth}×${sizeHeight}`)
      else if (typeof device.resolution === 'string' && device.resolution !== '') meta.push(device.resolution)
      const fps = Number(status?.fps) > 0 ? Number(status.fps) : (Number(device?.stream?.fps) > 0 ? Number(device.stream.fps) : 0)
      if (fps > 0) meta.push(fill(t('viewerFps'), { fps }))
      if (staticOnly) meta.push(t('viewerStaticOnly'))

      // Element boxes: absolute positions inside the stage, derived from the
      // same letterbox geometry as the pointer mapping.
      const nodeKey = (node, index) => `${firstString(node?.path, node?.id, node?.class, 'node')}-${index}`
      const boxes = geometry === null || !Array.isArray(nodes) ? [] : nodes.map((node, index) => {
        const bounds = node?.bounds
        if (bounds === null || bounds === undefined) return null
        const x1 = Number(bounds.x1)
        const y1 = Number(bounds.y1)
        const x2 = Number(bounds.x2)
        const y2 = Number(bounds.y2)
        if (!Number.isFinite(x1) || !Number.isFinite(y1) || !Number.isFinite(x2) || !Number.isFinite(y2)) return null
        if (x2 <= x1 || y2 <= y1) return null
        const key = nodeKey(node, index)
        const label = firstString(node.label, node.text, node.desc, node.id, node.class) || `${Math.round(node.x)},${Math.round(node.y)}`
        const targetX = Number.isFinite(node.x) ? node.x : Math.round((x1 + x2) / 2)
        const targetY = Number.isFinite(node.y) ? node.y : Math.round((y1 + y2) / 2)
        // Node bounds are device pixels; the frame may be smaller, so go
        // device → image → stage. Rounded so the inline style stays readable.
        const toImageX = geometry.device.width > 0 ? geometry.image.width / geometry.device.width : 1
        const toImageY = geometry.device.height > 0 ? geometry.image.height / geometry.device.height : 1
        const px = value => `${Math.round(value * 100) / 100}px`
        const selected = overlayMode === 'inspect' && selectedKey === key
        return h('button', {
          key,
          type: 'button',
          className: selected ? 'daf-viewer-box is-selected' : 'daf-viewer-box',
          'data-key': key,
          style: {
            left: px(geometry.offsetX + x1 * toImageX * geometry.scale),
            top: px(geometry.offsetY + y1 * toImageY * geometry.scale),
            width: px((x2 - x1) * toImageX * geometry.scale),
            height: px((y2 - y1) * toImageY * geometry.scale),
          },
          title: label,
          'aria-label': label,
          'aria-pressed': selected ? 'true' : 'false',
          onClick: () => {
            // 元素 taps the device; 检查 selects the node for the panel.
            if (overlayMode === 'inspect') {
              setSelectedKey(key)
              setSheetOpen(true)
              return
            }
            void send(DEVICE_CONTROL.tap, { x: targetX, y: targetY })
          },
        })
      }).filter(box => box !== null)

      // ---- layout inspector (检查) ----
      const nodeList = Array.isArray(nodes) ? nodes : []
      const selectedFound = overlayMode === 'inspect' && selectedKey !== null
        ? nodeList.map((node, index) => ({ node, key: nodeKey(node, index) })).find(entry => entry.key === selectedKey)
        : undefined
      const selected = selectedFound === undefined ? null : selectedFound.node
      const needle = query.trim().toLowerCase()
      const searchResults = overlayMode !== 'inspect' || needle === ''
        ? []
        : nodeList
            .map((node, index) => ({ node, key: nodeKey(node, index) }))
            .filter(entry => [entry.node.text, entry.node.desc, entry.node.id, entry.node.class]
              .some(value => String(value ?? '').toLowerCase().includes(needle)))
            .slice(0, 20)

      /** Copy the node's text (or id/desc) to the clipboard, reporting inline. */
      const copyNode = node => {
        const value = nodeCopyText(node)
        if (value === '') {
          setNotice({ tone: 'error', text: t('inspectCopyEmpty') })
          return
        }
        try {
          if (navigator !== undefined && navigator.clipboard !== undefined && typeof navigator.clipboard.writeText === 'function') {
            void navigator.clipboard.writeText(value).then(
              () => { if (alive.current) setNotice({ tone: 'ok', text: t('inspectCopied') }) },
              () => { if (alive.current) setNotice({ tone: 'error', text: t('inspectCopyFailed') }) },
            )
            return
          }
        } catch {
          /* fall through to the failure notice */
        }
        setNotice({ tone: 'error', text: t('inspectCopyFailed') })
      }

      const inspectFlags = selected === null ? [] : [
        { key: 'clickable', label: t('inspectFlagClickable') },
        { key: 'scrollable', label: t('inspectFlagScrollable') },
        { key: 'editable', label: t('inspectFlagEditable') },
        { key: 'focusable', label: t('inspectFlagFocusable') },
        { key: 'enabled', label: t('inspectFlagEnabled') },
      ]

      const bounds = selected?.bounds ?? null
      const inspectRows = selected === null || bounds === null ? [] : [
        [t('inspectClass'), shortClass(selected.class) || '—'],
        [t('inspectId'), firstString(selected.id, '—')],
        [t('inspectText'), firstString(selected.text, '—')],
        [t('inspectDesc'), firstString(selected.desc, '—')],
        [t('inspectPath'), firstString(selected.path, '—')],
        [t('inspectBounds'), `${Math.round(Number(bounds.x1))},${Math.round(Number(bounds.y1))} – ${Math.round(Number(bounds.x2))},${Math.round(Number(bounds.y2))}`],
        [t('inspectSize'), `${Math.round(Number(bounds.x2) - Number(bounds.x1))} × ${Math.round(Number(bounds.y2) - Number(bounds.y1))}`],
        [t('inspectCenter'), `${Math.round(Number(selected.x))}, ${Math.round(Number(selected.y))}`],
      ]

      const inspector = overlayMode !== 'inspect' ? null : h('aside', {
        className: 'daf-viewer-panel',
        'aria-label': t('inspectTitle'),
        'data-open': sheetOpen ? 'true' : 'false',
      },
        h('div', { className: 'daf-viewer-panel-head' },
          h('span', { className: 'daf-viewer-panel-title' }, t('inspectTitle')),
          h('span', { className: 'daf-viewer-panel-count' }, fill(t('inspectCount'), { count: nodeCount || nodeList.length })),
          h('button', { type: 'button', className: 'daf-button daf-button-small', disabled: overlayBusy, onClick: () => { void loadNodes('inspect') } }, t('refresh')),
          h('button', {
            type: 'button',
            className: 'daf-viewer-panel-toggle',
            'aria-expanded': sheetOpen ? 'true' : 'false',
            onClick: () => { setSheetOpen(value => !value) },
          }, sheetOpen ? t('inspectCollapse') : t('inspectExpand')),
        ),
        sheetOpen
          ? h(React.Fragment, null,
              h('div', { className: 'daf-viewer-panel-filters' },
                h('input', {
                  className: 'daf-input',
                  type: 'search',
                  value: query,
                  placeholder: t('inspectSearch'),
                  'aria-label': t('inspectSearch'),
                  spellCheck: false,
                  onChange: event => { setQuery(event.target.value) },
                }),
                h('button', {
                  type: 'button',
                  role: 'switch',
                  className: 'daf-switch',
                  'aria-checked': clickableOnly ? 'true' : 'false',
                  'aria-label': t('inspectClickableOnly'),
                  title: t('inspectClickableOnly'),
                  onClick: toggleClickableOnly,
                }, h('i', { 'aria-hidden': 'true' })),
                h('span', { className: 'daf-viewer-panel-caption' }, t('inspectClickableOnly')),
              ),
              searchResults.length === 0
                ? (needle === '' ? null : h('p', { className: 'daf-muted' }, t('inspectNoMatch')))
                : h('ul', { className: 'daf-inspect-results' },
                    searchResults.map(entry => h('li', { key: `r-${entry.key}` },
                      h('button', {
                        type: 'button',
                        className: entry.key === selectedKey ? 'daf-inspect-result is-selected' : 'daf-inspect-result',
                        onClick: () => {
                          setSelectedKey(entry.key)
                          setSheetOpen(true)
                        },
                      },
                        h('span', { className: 'daf-inspect-result-class' }, shortClass(entry.node.class) || t('inspectNode')),
                        h('span', { className: 'daf-inspect-result-text' },
                          highlighted(highlightParts(firstString(entry.node.text, entry.node.desc, entry.node.id, entry.node.class), needle))),
                      ),
                    )),
                  ),
              selected === null
                ? h('p', { className: 'daf-muted' }, t('inspectPick'))
                : h('div', { className: 'daf-viewer-panel-detail' },
                    h('div', { className: 'daf-inspect-flags' },
                      inspectFlags.map(flag => h('span', {
                        key: flag.key,
                        className: 'daf-tc-tag',
                        'data-tone': selected[flag.key] === true ? 'ok' : 'plain',
                      }, flag.label)),
                    ),
                    h('dl', { className: 'daf-inspect-dl' },
                      inspectRows.map(row => h('div', { key: `row-${row[0]}`, className: 'daf-inspect-row' },
                        h('dt', null, row[0]),
                        h('dd', { title: row[1] }, row[1]),
                      )),
                    ),
                    h('div', { className: 'daf-inspect-actions' },
                      h('button', {
                        type: 'button',
                        className: 'daf-button daf-button-primary',
                        disabled: !Number.isFinite(Number(selected.x)) || !Number.isFinite(Number(selected.y)),
                        onClick: () => { void send(DEVICE_CONTROL.tap, { x: Number(selected.x), y: Number(selected.y) }) },
                      }, t('inspectTapIt')),
                      h('button', {
                        type: 'button',
                        className: 'daf-button',
                        onClick: () => { copyNode(selected) },
                      }, t('inspectCopy')),
                    ),
                  ),
            )
          : null,
      )

      const stageSrc = staticOnly ? STORE.frameUrl(device.id) : STORE.streamUrl(device.id, streamToken)

      return h('div', { className: 'daf-cs' },
        h('style', { key: 'style' }, STYLE),
        h('div', { className: 'daf-cs-head' },
          h('span', { className: 'daf-viewer-meta' }, meta.join(' · ')),
          h('span', { className: streamActive ? 'daf-viewer-live is-on' : 'daf-viewer-live' }, streamActive ? t('viewerLive') : t('viewerIdle')),
        ),
          h('div', { className: 'daf-viewer-main' },
          h('div', { className: 'daf-viewer-stage', onWheel },
            h('img', {
              ref: imgRef,
              className: imgBroken && !staticOnly ? 'daf-viewer-img is-hidden' : 'daf-viewer-img',
              src: stageSrc,
              alt: t('viewerAlt'),
              draggable: false,
              onLoad: () => setGeometry(overlayOn ? measure() : null),
              onError: () => setImgBroken(true),
              onPointerDown,
              onPointerMove,
              onPointerUp,
              onPointerCancel,
              onPointerLeave,
              onLostPointerCapture: onPointerCancel,
            }),
            boxes,
            pointer === null || pointer.dragging !== true
              ? null
              : h('svg', { className: 'daf-viewer-drag', 'aria-hidden': 'true' },
                  h('line', { x1: pointer.x, y1: pointer.y, x2: pointer.x2, y2: pointer.y2 }),
                ),
            ripple === null
              ? null
              : h('span', { className: 'daf-viewer-ripple', 'aria-hidden': 'true', style: { left: `${ripple.x}px`, top: `${ripple.y}px` } }),
            failed
              ? h('div', { className: 'daf-viewer-error', role: 'alert' },
                  h('p', { className: 'daf-viewer-error-title' }, notRunning ? t('viewerNotRunning') : t('viewerStreamFailedTitle')),
                  h('p', { className: 'daf-viewer-error-body' },
                    notRunning
                      ? t('viewerNotRunningBody')
                      : fill(t('viewerStreamFailed'), { message: statusError === '' ? t('viewerStreamErrorHint') : statusError })),
                  h('div', { className: 'daf-viewer-error-actions' },
                    h('button', { type: 'button', className: 'daf-button daf-button-primary', onClick: reconnect }, t('viewerRetry')),
                    h('button', {
                      type: 'button',
                      className: 'daf-button',
                      onClick: () => {
                        setStaticOnly(true)
                        setImgBroken(false)
                        setNotice(null)
                      },
                    }, t('viewerStatic')),
                  ),
                )
              : null,
          ),
          inspector,
          ),
          h('div', { className: 'daf-viewer-tools' },
            h('div', { className: 'daf-viewer-tools-row' },
              h('div', { className: 'daf-viewer-keys', role: 'group', 'aria-label': t('viewerKeys') },
                VIEWER_KEYS.map(item => h('button', {
                  key: item.key,
                  type: 'button',
                  className: 'daf-viewer-key',
                  title: t(item.label),
                  onClick: () => { pressKey(item.key) },
                }, t(item.label))),
              ),
            ),
            h('div', { className: 'daf-viewer-tools-row' },
              h(TextField, {
                label: t('viewerTextLabel'),
                value: text,
                placeholder: t('viewerTextPlaceholder'),
                disabled: textBusy,
                onChange: setText,
                onKeyDown: event => {
                  if (event.key !== 'Enter') return
                  event.preventDefault()
                  void sendText()
                },
              }),
              h('button', {
                type: 'button',
                className: 'daf-button daf-button-primary',
                disabled: textBusy,
                onClick: () => { void sendText() },
              }, textBusy ? t('viewerSending') : t('viewerSend')),
            ),
            h('div', { className: 'daf-viewer-tools-row' },
              h('div', { className: 'daf-viewer-seg', role: 'group', 'aria-label': t('viewerOverlay') },
                h('button', {
                  type: 'button',
                  className: overlayMode === 'elements' ? 'daf-viewer-seg-btn is-active' : 'daf-viewer-seg-btn',
                  'aria-pressed': overlayMode === 'elements' ? 'true' : 'false',
                  title: t('viewerElementsHint'),
                  onClick: () => { setOverlay('elements') },
                }, overlayMode === 'elements' && nodes !== null ? `${t('viewerElements')} · ${boxes.length}` : t('viewerElements')),
                h('button', {
                  type: 'button',
                  className: overlayMode === 'inspect' ? 'daf-viewer-seg-btn is-active' : 'daf-viewer-seg-btn',
                  'aria-pressed': overlayMode === 'inspect' ? 'true' : 'false',
                  title: t('inspectHint'),
                  onClick: () => { setOverlay('inspect') },
                }, t('viewerInspect')),
              ),
              h('button', {
                type: 'button',
                className: 'daf-button',
                disabled: shotBusy,
                title: t('viewerShotHint'),
                onClick: () => { void takeShot() },
              }, shotBusy ? t('viewerShotBusy') : t('viewerShot')),
              h('div', { className: 'daf-record' },
                h('select', {
                  className: 'daf-select daf-select-compact',
                  value: recordSeconds,
                  'aria-label': t('recordSeconds'),
                  disabled: recordBusy,
                  onChange: event => { setRecordSeconds(event.target.value) },
                }, RECORD_SECONDS.map(seconds => h('option', { key: seconds, value: seconds }, `${seconds} s`))),
                h('button', {
                  type: 'button',
                  className: 'daf-button',
                  disabled: recordBusy,
                  title: t('recordHint'),
                  onClick: () => { void startRecording() },
                }, recordBusy ? fill(t('recording'), { seconds: recordElapsed }) : t('record')),
              ),
              h('button', { type: 'button', className: 'daf-button', onClick: reconnect }, t('viewerReconnect')),
              typeof onClose === 'function'
                ? h('button', { type: 'button', className: 'daf-button', onClick: onClose }, t('viewerClose'))
                : null,
            ),
            overlayBusy ? h('p', { className: 'daf-muted' }, t('viewerElementsLoading')) : null,
            overlayError === null ? null : h(Notice, { tone: 'error' }, fill(t('viewerElementsFailed'), { message: overlayError })),
            overlayOn && !overlayBusy && overlayError === null && nodes !== null && boxes.length === 0
              ? h('p', { className: 'daf-muted' }, t('viewerElementsEmpty'))
              : null,
            notice === null ? null : h(Notice, { tone: notice.tone }, notice.text),
          ),
      )
    }

    /** The modal viewer: dialog chrome around one shared control surface. */
    function DeviceViewer(props) {
      const { t, device, onClose } = props
      return h('div', {
        className: 'daf-viewer',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': fill(t('viewerTitle'), { name: device?.name ?? device?.serial ?? t('unknownDevice') }),
      },
        h('div', { className: 'daf-viewer-frame' },
          h('header', { className: 'daf-viewer-head' },
            h('div', { className: 'daf-viewer-head-text' },
              h('span', { className: 'daf-viewer-title' }, device?.name ?? device?.serial ?? t('unknownDevice')),
            ),
            h('button', {
              type: 'button',
              className: 'daf-viewer-close',
              title: t('viewerClose'),
              'aria-label': t('viewerClose'),
              onClick: onClose,
            }, '×'),
          ),
          h(ControlSurface, { t, device, onClose }),
        ),
      )
    }

    // ------------------------------------------------------------ create tab

    /**
     * Create an AVD, and connect an emulator that is already installed.
     * @param {{ t: Function, frame: any }} props
     */
    function CreateTab(props) {
      const { t, frame } = props
      const images = Array.isArray(frame?.env?.sdk?.systemImages) ? frame.env.sdk.systemImages : []
      const external = Array.isArray(frame?.external) ? frame.external : []
      const [imageId, setImageId] = React.useState('')
      const [profileId, setProfileId] = React.useState('')
      const [profiles, setProfiles] = React.useState(null)
      const [profilesError, setProfilesError] = React.useState(null)
      const [name, setName] = React.useState('')
      const [ramMb, setRamMb] = React.useState('')
      const [cores, setCores] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [notice, setNotice] = React.useState(null)
      const [manual, setManual] = React.useState('')
      const [manualBusy, setManualBusy] = React.useState(false)
      const [manualResult, setManualResult] = React.useState(null)
      const [externalBusy, setExternalBusy] = React.useState(null)

      const resolvedImage = imageId !== '' ? imageId : (images[0] !== undefined ? (images[0].packageId ?? images[0].id) : '')
      const nameTrimmed = name.trim()
      const nameValid = AVD_NAME.test(nameTrimmed)

      // Device profiles cost an `avdmanager` call, so the Host serves them on
      // demand instead of on every state poll: ask once, the first time this
      // tab is opened, and fall back to a free-text profile field on failure.
      React.useEffect(() => {
        if (profiles !== null) return undefined
        let cancelled = false
        void (async () => {
          try {
            const list = await STORE.profiles()
            if (!cancelled) setProfiles(list)
          } catch (failure) {
            if (!cancelled) {
              setProfiles([])
              setProfilesError(messageOf(failure))
            }
          }
        })()
        return () => { cancelled = true }
      }, [profiles])

      const create = async () => {
        if (resolvedImage === '') {
          setNotice({ tone: 'error', text: t('imageRequired') })
          return
        }
        if (!nameValid) {
          setNotice({ tone: 'error', text: t('nameInvalid') })
          return
        }
        setBusy(true)
        setNotice(null)
        try {
          const value = await STORE.createAvd({
            name: nameTrimmed,
            image: resolvedImage,
            ...(profileId === '' ? {} : { device: profileId }),
            ...(ramMb === '' ? {} : { ramMb: Number(ramMb) }),
            ...(cores === '' ? {} : { cores: Number(cores) }),
          })
          setNotice({
            tone: 'ok',
            text: typeof value?.message === 'string' && value.message !== '' ? value.message : fill(t('createDone'), { name: nameTrimmed }),
          })
          setName('')
        } catch (failure) {
          setNotice({ tone: 'error', text: fill(t('createFailed'), { message: messageOf(failure) }) })
        } finally {
          setBusy(false)
        }
      }

      const connectManual = async () => {
        const address = manual.trim()
        if (!/^[^\s:]+:\d{2,5}$/.test(address)) {
          setNotice({ tone: 'error', text: t('manualInvalid') })
          return
        }
        setManualBusy(true)
        setManualResult(null)
        try {
          const value = await STORE.adb(['connect', address])
          const output = `${value?.stdout ?? ''}${value?.stderr ?? ''}`.trim()
          // `adb connect` exits 0 even when it cannot connect; the sentence is
          // the only signal, so a failure must not be painted green.
          const refused = /cannot connect|failed to connect|unable to connect|refused|拒绝/i.test(output)
          if (Number(value?.code) !== 0 || refused) {
            setManualResult({ tone: 'error', text: fill(t('connectFailed'), { message: output || `HTTP ${value?.code ?? '?'}` }) })
          } else {
            setManualResult({ tone: 'ok', text: output || t('manualConnected') })
            await STORE.refresh(false)
          }
        } catch (failure) {
          setManualResult({ tone: 'error', text: fill(t('connectFailed'), { message: messageOf(failure) }) })
        } finally {
          setManualBusy(false)
        }
      }

      const externalAction = async (action, record) => {
        setExternalBusy(`${action}:${record.id}`)
        setNotice(null)
        try {
          const value = await STORE.external(action, record.id)
          setNotice({ tone: 'ok', text: typeof value?.message === 'string' && value.message !== '' ? value.message : t('actionDone') })
        } catch (failure) {
          // Not necessarily a connect problem: start/stop share this handler.
          setNotice({ tone: 'error', text: fill(t('externalActionFailed'), { message: messageOf(failure) }) })
        } finally {
          setExternalBusy(null)
        }
      }

      const toggleExternal = async record => {
        const current = Array.isArray(frame?.settings?.disabledExternal) ? frame.settings.disabledExternal : []
        const next = record.enabled === false
          ? current.filter(id => id !== record.id)
          : [...new Set([...current, record.id])]
        setExternalBusy(`toggle:${record.id}`)
        setNotice(null)
        try {
          await STORE.settings(undefined, { disabledExternal: next })
        } catch (failure) {
          setNotice({ tone: 'error', text: fill(t('saveFailed'), { message: messageOf(failure) }) })
        } finally {
          setExternalBusy(null)
        }
      }

      const profileOptions = profiles === null ? null : profiles
      const profileEditable = profileOptions !== null && profileOptions.length === 0

      return h(React.Fragment, null,
        h('section', { className: 'daf-card', 'aria-label': t('createTitle') },
          h('h2', { className: 'daf-card-title' }, t('createTitle')),
          h('p', { className: 'daf-card-hint' }, t('createHint')),
          images.length === 0
            ? h('p', { className: 'daf-reason' }, frame?.env?.sdkValid === false ? t('sdkMissingBody') : t('noImagesBody'))
            : h('div', { className: 'daf-form' },
                h('label', { className: 'daf-field' },
                  h('span', { className: 'daf-field-title' }, t('formImage')),
                  h('select', {
                    className: 'daf-select',
                    value: resolvedImage,
                    onChange: event => { setImageId(event.target.value) },
                  }, images.map(image => h('option', {
                    key: image.id ?? image.packageId,
                    value: image.packageId ?? image.id,
                  }, imageLabel(image)))),
                ),
                profileEditable
                  ? h('label', { className: 'daf-field' },
                      h('span', { className: 'daf-field-title' }, t('formProfile')),
                      h('input', {
                        className: 'daf-input',
                        type: 'text',
                        value: profileId,
                        placeholder: t('profilePlaceholder'),
                        'aria-label': t('formProfile'),
                        onChange: event => { setProfileId(event.target.value) },
                      }),
                      profilesError === null ? null : h('span', { className: 'daf-field-hint' }, fill(t('profilesFallback'), { message: profilesError })),
                    )
                  : h('label', { className: 'daf-field' },
                      h('span', { className: 'daf-field-title' }, t('formProfile')),
                      h('select', {
                        className: 'daf-select',
                        value: profileId,
                        onChange: event => { setProfileId(event.target.value) },
                      },
                        h('option', { value: '' }, t('profileAny')),
                        (profileOptions ?? []).map(profile => h('option', { key: profile.id, value: profile.id },
                          profile.oem === undefined || profile.oem === '' ? profile.name : `${profile.name} · ${profile.oem}`)),
                      ),
                    ),
                h('label', { className: 'daf-field' },
                  h('span', { className: 'daf-field-title' }, t('formName')),
                  h('input', {
                    className: nameTrimmed === '' || nameValid ? 'daf-input' : 'daf-input is-invalid',
                    type: 'text',
                    value: name,
                    placeholder: t('namePlaceholder'),
                    'aria-label': t('formName'),
                    spellCheck: false,
                    onChange: event => { setName(event.target.value) },
                  }),
                  nameTrimmed !== '' && !nameValid ? h('span', { className: 'daf-field-error' }, t('nameInvalid')) : null,
                ),
                h('label', { className: 'daf-field daf-field-narrow' },
                  h('span', { className: 'daf-field-title' }, t('formRam')),
                  h('select', {
                    className: 'daf-select',
                    value: ramMb,
                    onChange: event => { setRamMb(event.target.value) },
                  },
                    h('option', { value: '' }, t('formDefault')),
                    [1024, 2048, 3072, 4096, 6144, 8192].map(value => h('option', { key: value, value: String(value) }, `${value} MB`)),
                  ),
                ),
                h('label', { className: 'daf-field daf-field-narrow' },
                  h('span', { className: 'daf-field-title' }, t('formCores')),
                  h('select', {
                    className: 'daf-select',
                    value: cores,
                    onChange: event => { setCores(event.target.value) },
                  },
                    h('option', { value: '' }, t('formDefault')),
                    [1, 2, 4, 6, 8].map(value => h('option', { key: value, value: String(value) }, String(value))),
                  ),
                ),
              ),
          notice === null ? null : h(Notice, { tone: notice.tone }, notice.text),
          h('div', { className: 'daf-form-actions' },
            h('button', {
              type: 'button',
              className: 'daf-button daf-button-primary',
              disabled: busy || images.length === 0 || !nameValid || resolvedImage === '',
              title: images.length === 0 ? t('imageRequired') : (!nameValid ? t('nameInvalid') : undefined),
              onClick: () => { void create() },
            }, busy ? t('creating') : t('createButton')),
          ),
        ),
        h('section', { className: 'daf-card', 'aria-label': t('externalTitle') },
          h('h2', { className: 'daf-card-title' }, t('externalTitle')),
          h('p', { className: 'daf-card-hint' }, t('externalHint')),
          external.length === 0
            ? h('p', { className: 'daf-muted' }, t('externalEmpty'))
            : h('ul', { className: 'daf-external-list' },
                external.map(record => h('li', { key: record.id, className: 'daf-external' },
                  h('div', { className: 'daf-external-main' },
                    h('span', { className: 'daf-external-name' }, record.name ?? record.id),
                    h('span', { className: 'daf-badge', 'data-provider': record.kind ?? 'custom' }, t(PROVIDER_KEYS[record.kind] ?? PROVIDER_KEYS.custom)),
                    record.adbAddress === undefined || record.adbAddress === '' ? null : h('span', { className: 'daf-external-addr' }, record.adbAddress),
                    h('span', { className: 'daf-kind' }, record.running === true ? t('externalRunning') : t('externalStopped')),
                  ),
                  h('div', { className: 'daf-external-actions' },
                    h('button', {
                      type: 'button',
                      className: 'daf-action',
                      disabled: externalBusy !== null,
                      title: record.enabled === true ? t('externalDisable') : t('externalEnable'),
                      'aria-pressed': record.enabled === true ? 'true' : 'false',
                      onClick: () => { void toggleExternal(record) },
                    }, record.enabled === true ? t('externalEnabled') : t('externalDisabled')),
                    h('button', {
                      type: 'button',
                      className: 'daf-action',
                      disabled: externalBusy !== null || record.enabled === false,
                      onClick: () => { void externalAction('connect', record) },
                    }, externalBusy === `connect:${record.id}` ? t('connecting') : t('externalConnect')),
                    record.running === true
                      ? h('button', {
                          type: 'button',
                          className: 'daf-action',
                          disabled: externalBusy !== null || record.enabled === false,
                          onClick: () => { void externalAction('stop', record) },
                        }, t('externalStop'))
                      : h('button', {
                          type: 'button',
                          className: 'daf-action',
                          disabled: externalBusy !== null || record.enabled === false,
                          onClick: () => { void externalAction('start', record) },
                        }, t('externalStart')),
                  ),
                )),
              ),
          h('div', { className: 'daf-form daf-form-inline' },
            h(TextField, {
              label: t('manualLabel'),
              value: manual,
              placeholder: t('manualPlaceholder'),
              mono: true,
              disabled: manualBusy,
              onChange: value => { setManual(value); setManualResult(null) },
              onKeyDown: event => {
                if (event.key !== 'Enter') return
                event.preventDefault()
                void connectManual()
              },
            }),
            h('button', { type: 'button', className: 'daf-button', disabled: manualBusy, onClick: () => { void connectManual() } },
              manualBusy ? t('connecting') : t('manualConnect')),
          ),
          manualResult === null ? null : h(Notice, { tone: manualResult.tone }, manualResult.text),
        ),
      )
    }

    /** `Android 15 · Google APIs · x86_64` for one system image. */
    function imageLabel(image) {
      const parts = []
      if (Number.isFinite(image.apiLevel)) parts.push(`API ${image.apiLevel}`)
      else if (typeof image.id === 'string') parts.push(image.id)
      if (typeof image.tag === 'string' && image.tag !== '') parts.push(image.tag)
      if (typeof image.abi === 'string' && image.abi !== '') parts.push(image.abi)
      return parts.join(' · ')
    }

    // -------------------------------------------------------------- logs tab

    /**
     * Every task the Host knows about: boot, install, build.
     * @param {{ t: Function, frame: any }} props
     */
    function LogsTab(props) {
      const { t, frame } = props
      const tasks = Array.isArray(frame?.tasks) ? frame.tasks : []
      const [expanded, setExpanded] = React.useState(null)
      const [cancelAsk, setCancelAsk] = React.useState(null)
      const [busy, setBusy] = React.useState(null)
      const [notice, setNotice] = React.useState(null)
      const now = useNow(tasks.some(task => task?.status === 'running'), 1000)

      if (frame === null) return h('p', { className: 'daf-muted' }, t('loading'))
      if (tasks.length === 0) {
        return h(EmptyState, { title: t('logsEmptyTitle'), body: t('logsEmptyBody') })
      }

      const cancel = async id => {
        setBusy(id)
        setNotice(null)
        try {
          await STORE.task('cancel', id)
          setNotice({ tone: 'ok', text: t('logCancelDone') })
        } catch (failure) {
          // A task that finished between the click and the request is not a
          // crash, but the user still needs to be told the cancel did nothing.
          setNotice({ tone: 'error', text: fill(t('logCancelFailed'), { message: messageOf(failure) }) })
        } finally {
          setBusy(null)
          setCancelAsk(null)
        }
      }

      return h(React.Fragment, null,
        notice === null ? null : h(Notice, { tone: notice.tone }, notice.text),
        h('ul', { className: 'daf-tasks' },
        tasks.map(task => {
          const running = task.status === 'running'
          const elapsed = Number.isFinite(task.durationMs)
            ? task.durationMs
            : (Number.isFinite(task.startedAt) ? now - task.startedAt : 0)
          const logs = Array.isArray(task.logs) ? task.logs : []
          const open = expanded === task.id
          return h('li', { key: task.id, className: 'daf-task', 'data-status': task.status ?? 'succeeded' },
            h('div', { className: 'daf-task-head' },
              h('div', { className: 'daf-task-id' },
                h('span', { className: 'daf-task-title' }, task.title ?? task.kind ?? task.id),
                h('span', { className: 'daf-kind' }, task.kind ?? ''),
              ),
              h('div', { className: 'daf-task-state' },
                h(TaskPill, { t, status: task.status }),
                h('span', { className: 'daf-task-time' }, running ? durationOf(elapsed) : durationOf(elapsed)),
                running
                  ? (cancelAsk === task.id
                      ? h('button', { type: 'button', className: 'daf-action daf-danger', disabled: busy === task.id, onClick: () => { void cancel(task.id) } }, t('logCancelConfirm'))
                      : h('button', { type: 'button', className: 'daf-action', onClick: () => { setCancelAsk(task.id) } }, t('logCancel')))
                  : null,
                cancelAsk === task.id && running
                  ? h('button', { type: 'button', className: 'daf-action', onClick: () => { setCancelAsk(null) } }, t('cancel'))
                  : null,
                h('button', {
                  type: 'button',
                  className: 'daf-action',
                  'aria-expanded': open ? 'true' : 'false',
                  onClick: () => { setExpanded(open ? null : task.id) },
                }, open ? t('logCollapse') : t('logExpand')),
              ),
            ),
            running || task.percent > 0
              ? h(Progress, { percent: task.percent })
              : null,
            task.message === undefined || task.message === '' ? null : h('p', { className: 'daf-task-message' }, task.message),
            task.error === undefined || task.error === '' ? null : h('p', { className: 'daf-task-error' }, task.error),
            open
              ? h('pre', { className: 'daf-log' }, logs.length === 0 ? t('logNoLines') : clipText(logs.join('\n'), TEXT_MAX_CHARS))
              : null,
          )
        }),
        ),
      )
    }

    // -------------------------------------------------------------- settings

    /** One settings group: a heading plus a stack of rows. */
    function SettingsGroup(props) {
      const { title, hint, action, children } = props
      return h('section', { className: 'daf-group' },
        h('div', { className: 'daf-group-head' },
          h('h3', { className: 'daf-group-title' }, title),
          action ?? null,
        ),
        hint === undefined || hint === '' ? null : h('p', { className: 'daf-group-hint' }, hint),
        children,
      )
    }

    /** One settings row: label and explanation left, control right. */
    function SettingsRow(props) {
      const { title, description, control, stacked, children } = props
      return h('div', { className: stacked === true ? 'daf-row daf-row-stacked' : 'daf-row' },
        h('div', { className: 'daf-row-text' },
          h('span', { className: 'daf-row-title' }, title),
          description === undefined || description === '' ? null : h('span', { className: 'daf-row-desc' }, description),
        ),
        children === undefined ? control : children,
      )
    }

    /** A read-only value row for the detection report. */
    function ToolRow(props) {
      const { t, label, value, ok, detail } = props
      const missing = ok === false
      return h('div', { className: 'daf-row' },
        h('div', { className: 'daf-row-text' },
          h('span', { className: 'daf-row-title' }, label),
          detail === undefined || detail === '' ? null : h('span', { className: 'daf-row-desc' }, detail),
        ),
        h('span', {
          className: missing ? 'daf-tool-value is-missing' : 'daf-tool-value',
          title: typeof value === 'string' ? value : undefined,
        }, missing ? t('notDetected') : (value === '' || value === undefined ? t('detected') : value)),
      )
    }

    /** A native-looking switch; `aria-checked` carries the state for a11y. */
    function SwitchControl(props) {
      const { label, checked, disabled, onChange } = props
      return h('button', {
        type: 'button',
        role: 'switch',
        className: 'daf-switch',
        'aria-checked': checked === true ? 'true' : 'false',
        'aria-label': label,
        disabled: disabled === true,
        onClick: () => { onChange(checked !== true) },
      }, h('i', { 'aria-hidden': 'true' }))
    }

    /**
     * Drafts over the polled settings snapshot.
     *
     * A field keeps the text the user typed until the Host echoes the same
     * value back, so a poll landing mid-edit cannot overwrite the field and a
     * refused write keeps the draft on screen. Writes are grouped per settings
     * section and flushed `SAVE_DEBOUNCE_MS` after the last edit.
     *
     * @param {{ t: Function }} surface
     * @param {any} frame - the shared polled frame.
     */
    function useSettingsDrafts(surface, frame) {
      const { t } = surface
      const [drafts, setDrafts] = React.useState({})
      const [notice, setNotice] = React.useState(null)
      const [saving, setSaving] = React.useState(null)
      const timers = React.useRef({})
      const queues = React.useRef({})

      // Drop a draft once the Host reports the value the user typed.
      React.useEffect(() => {
        if (frame === null) return
        setDrafts(previous => {
          const keys = Object.keys(previous)
          if (keys.length === 0) return previous
          const next = { ...previous }
          let changed = false
          for (const key of keys) {
            const incoming = readPath(frame.settings, key)
            if (incoming === undefined || incoming === null) continue
            if (String(incoming) === String(previous[key])) {
              delete next[key]
              changed = true
            }
          }
          return changed ? next : previous
        })
      }, [frame])

      const flush = async section => {
        const patch = queues.current[section]
        queues.current[section] = undefined
        if (timers.current[section] !== undefined) {
          clearTimeout(timers.current[section])
          timers.current[section] = undefined
        }
        if (patch === undefined) return
        setSaving(section)
        try {
          await STORE.settings(section === '' ? undefined : section, patch)
          setNotice({ tone: 'ok', text: t('saved') })
        } catch (failure) {
          // The draft stays: nothing the user typed is lost to a refused write.
          setNotice({ tone: 'error', text: fill(t('saveFailed'), { message: messageOf(failure) }) })
        } finally {
          setSaving(null)
        }
      }

      /** Read the value to render: the draft first, the Host's document second. */
      const valueOf = key => {
        if (Object.prototype.hasOwnProperty.call(drafts, key)) return drafts[key]
        return readPath(frame?.settings, key)
      }

      /**
       * Record one edit. `patch === null` keeps the draft without scheduling a
       * write (used while a numeric field is momentarily empty).
       */
      const edit = (key, section, value, patch) => {
        setDrafts(previous => ({ ...previous, [key]: value }))
        if (patch === null) return
        const group = section === undefined ? '' : section
        queues.current[group] = { ...(queues.current[group] ?? {}), ...patch }
        if (timers.current[group] !== undefined) clearTimeout(timers.current[group])
        timers.current[group] = setTimeout(() => { void flush(group) }, SAVE_DEBOUNCE_MS)
        setNotice(null)
      }

      /** Flush immediately (a switch or a radio should not feel laggy). */
      const editNow = (key, section, value, patch) => {
        edit(key, section, value, patch)
        const group = section === undefined ? '' : section
        void flush(group)
      }

      return { valueOf, edit, editNow, notice, saving }
    }

    /** `<option>` list for a select control. */
    function optionsOf(t, pairs) {
      return pairs.map(([value, labelKey]) => h('option', { key: value, value }, t(labelKey)))
    }

    /**
     * The settings page: toolchain, detection report, path overrides, emulator
     * defaults, external emulators, build defaults, and the UI preferences.
     * @param {{ t: Function }} surface
     */
    function createSettings(surface) {
      const { t } = surface

      return function AndroidForgeSettings() {
        const { frame, error } = useFrame()
        const { valueOf, edit, editNow, notice, saving } = useSettingsDrafts(surface, frame)
        const settings = frame?.settings ?? null
        const env = frame?.env ?? {}
        const sdk = env.sdk ?? {}
        // `/state.env` carries the emulator report at the top level; older
        // frames nested it under `sdk`, so read both.
        const emulatorReport = env.emulator ?? sdk.emulator ?? {}
        const tools = env.tools ?? {}
        const external = Array.isArray(env.external) ? env.external : (Array.isArray(frame?.external) ? frame.external : [])
        const [manualAddress, setManualAddress] = React.useState('')
        const [manualNotice, setManualNotice] = React.useState(null)
        const [scanning, setScanning] = React.useState(false)

        // A text/number input bound to one settings key.
        const textControl = (key, section, labelKey, options) => {
          const numeric = options?.numeric === true
          const raw = valueOf(key)
          const text = raw === undefined || raw === null ? '' : String(raw)
          return h('input', {
            className: 'daf-input daf-input-field',
            type: numeric ? 'number' : 'text',
            value: text,
            min: options?.min,
            max: options?.max,
            step: options?.step,
            placeholder: t('autoDetect'),
            'aria-label': t(labelKey),
            spellCheck: false,
            disabled: options?.disabled === true,
            onChange: event => {
              const next = event.target.value
              if (numeric) {
                // An empty numeric field keeps its draft but writes nothing.
                edit(key, section, next, next === '' ? null : { [options.patchKey]: Number(next) })
                return
              }
              edit(key, section, next, { [options.patchKey]: next })
            },
          })
        }

        // A select bound to one settings key.
        const selectControl = (key, section, labelKey, pairs, options) => h('select', {
          className: 'daf-select daf-select-field',
          value: valueOf(key) === undefined ? '' : String(valueOf(key)),
          'aria-label': t(labelKey),
          disabled: options?.disabled === true,
          onChange: event => {
            editNow(key, section, event.target.value, { [options?.patchKey ?? key.split('.').pop()]: event.target.value })
          },
        },
          options?.allowEmpty === true ? h('option', { value: '' }, t('formDefault')) : null,
          optionsOf(t, pairs),
        )

        const toggleControl = (key, section, labelKey, patchKey) => h(SwitchControl, {
          label: t(labelKey),
          checked: valueOf(key) === true,
          onChange: next => { editNow(key, section, next, { [patchKey]: next }) },
        })

        const detecting = scanning
        const reprobe = () => {
          setScanning(true)
          void STORE.reprobe().finally(() => { setScanning(false) })
        }

        return h('div', { className: 'daf-settings' },
          h('style', { key: 'style' }, STYLE),
          h('h2', { className: 'daf-settings-title' }, t('settingsNav')),
          error !== null && frame === null
            ? h('div', { className: 'daf-notice daf-notice-error', role: 'alert' },
                fill(t('loadFailed'), { message: error }),
                ' ',
                h('button', { type: 'button', className: 'daf-link', onClick: reprobe }, t('retry')))
            : null,
          error !== null && frame !== null
            ? h('div', { className: 'daf-notice daf-notice-warn', role: 'status' },
                fill(t('staleData'), { message: error }),
                ' ',
                h('button', { type: 'button', className: 'daf-link', onClick: reprobe }, t('retry')))
            : null,
          notice === null
            ? (saving === null ? null : h('p', { className: 'daf-muted' }, t('savingNow')))
            : h(Notice, { tone: notice.tone }, notice.text),

          h(SettingsGroup, { title: t('setToolchain'), hint: t('setToolchainHint') },
            h('div', { className: 'daf-radios', role: 'radiogroup', 'aria-label': t('setToolchain') },
              TOOLCHAINS.map(choice => h('button', {
                key: choice,
                type: 'button',
                role: 'radio',
                'aria-checked': String(valueOf('toolchain') ?? 'auto') === choice ? 'true' : 'false',
                className: String(valueOf('toolchain') ?? 'auto') === choice ? 'daf-radio is-active' : 'daf-radio',
                onClick: () => { editNow('toolchain', undefined, choice, { toolchain: choice }) },
              }, t(`toolchain_${choice}`))),
            ),
            // The JDK/Gradle versions, paths and downloads live on the second page.
            h('p', { className: 'daf-group-hint' }, t('setToolchainPageHint')),
          ),

          h(SettingsGroup, {
            title: t('setDetected'),
            action: h('button', {
              type: 'button',
              className: 'daf-button daf-button-small',
              onClick: reprobe,
              disabled: detecting,
            }, detecting ? t('setScanning') : t('setRescan')),
          },
            h(ToolRow, {
              t,
              label: t('setSdkDir'),
              value: env.sdkDir ?? '',
              ok: env.sdkValid !== false && typeof env.sdkDir === 'string' && env.sdkDir !== '',
              detail: typeof env.sdkSource === 'string' && env.sdkSource !== '' ? fill(t('setFrom'), { source: env.sdkSource }) : undefined,
            }),
            h(ToolRow, {
              t,
              label: t('setAdb'),
              value: tools.adb ?? sdk.platformTools?.adb ?? '',
              ok: typeof (tools.adb ?? sdk.platformTools?.adb) === 'string' && (tools.adb ?? sdk.platformTools?.adb) !== '',
              detail: sdk.platformTools?.version ?? (typeof tools.adb === 'string' && tools.adb !== '' ? '' : undefined),
            }),
            h(ToolRow, {
              t,
              label: t('setEmulator'),
              value: tools.emulator ?? emulatorReport.path ?? '',
              ok: emulatorReport.installed !== false && typeof (tools.emulator ?? emulatorReport.path) === 'string' && (tools.emulator ?? emulatorReport.path) !== '',
              detail: [emulatorReport.version, fill(t('setAcceleration'), {
                state: emulatorReport.acceleration?.available === true
                  ? t('setAvailable')
                  : emulatorReport.acceleration?.available === false ? t('setUnavailable') : t('setUnknown'),
              })].filter(part => typeof part === 'string' && part !== '').join(' · '),
            }),
            h(ToolRow, {
              t,
              label: t('setAndroidCli'),
              value: tools.androidCli ?? env.androidCli?.path ?? '',
              ok: env.androidCli?.available !== false && typeof (tools.androidCli ?? env.androidCli?.path) === 'string' && (tools.androidCli ?? env.androidCli?.path) !== '',
              detail: env.androidCli?.version,
            }),
            h(ToolRow, {
              t,
              label: t('setJava'),
              value: tools.javac ?? env.java?.home ?? '',
              ok: env.java?.valid !== false && typeof (tools.javac ?? env.java?.home) === 'string' && (tools.javac ?? env.java?.home) !== '',
              detail: env.java?.version,
            }),
            h(ToolRow, {
              t,
              label: t('setGradle'),
              value: tools.gradle ?? env.gradle?.path ?? '',
              ok: env.gradle?.available !== false && typeof (tools.gradle ?? env.gradle?.path) === 'string' && (tools.gradle ?? env.gradle?.path) !== '',
              detail: [env.gradle?.kind, env.gradle?.version].filter(part => typeof part === 'string' && part !== '').join(' · '),
            }),
          ),

          h(SettingsGroup, { title: t('setPaths'), hint: t('setPathsHint') },
            PATH_FIELDS.map(field => h(SettingsRow, {
              key: field.key,
              title: t(field.label),
              description: field.hint === undefined ? undefined : t(field.hint),
            }, h('div', { className: 'daf-row-control' }, textControl(`paths.${field.key}`, 'paths', field.label, { patchKey: field.key })))),
          ),

          h(SettingsGroup, { title: t('setEmulatorGroup') },
            h(SettingsRow, { title: t('setGpu') }, h('div', { className: 'daf-row-control' },
              selectControl('emulator.gpu', 'emulator', 'setGpu', GPU_MODES.map(mode => [mode, `gpu_${mode}`]), { patchKey: 'gpu' }),
            )),
            h(SettingsRow, { title: t('setHeadless'), description: t('setHeadlessHint') }, h('div', { className: 'daf-row-control' },
              toggleControl('emulator.headless', 'emulator', 'setHeadless', 'headless'),
            )),
            h(SettingsRow, { title: t('setPortStart'), description: t('setPortHint') }, h('div', { className: 'daf-row-control' },
              textControl('emulator.portStart', 'emulator', 'setPortStart', { numeric: true, patchKey: 'portStart', min: 5554, max: 5680 }),
            )),
            h(SettingsRow, { title: t('setRamMb') }, h('div', { className: 'daf-row-control' },
              textControl('emulator.ramMb', 'emulator', 'setRamMb', { numeric: true, patchKey: 'ramMb', min: 0, max: 64000, step: 256 }),
            )),
            h(SettingsRow, { title: t('setCores') }, h('div', { className: 'daf-row-control' },
              textControl('emulator.cores', 'emulator', 'setCores', { numeric: true, patchKey: 'cores', min: 0, max: 32 }),
            )),
            h(SettingsRow, { title: t('setBootTimeout'), description: t('setBootTimeoutHint') }, h('div', { className: 'daf-row-control' },
              textControl('emulator.bootTimeoutMs', 'emulator', 'setBootTimeout', { numeric: true, patchKey: 'bootTimeoutMs', min: 30000, max: 1800000, step: 1000 }),
            )),
          ),

          h(SettingsGroup, { title: t('setExternal'), hint: t('setExternalHint') },
            external.length === 0
              ? h('p', { className: 'daf-muted' }, t('externalEmpty'))
              : h('ul', { className: 'daf-external-list' },
                  external.map(record => h('li', { key: record.id, className: 'daf-external' },
                    h('div', { className: 'daf-external-main' },
                      h('span', { className: 'daf-external-name' }, record.name ?? record.id),
                      h('span', { className: 'daf-badge', 'data-provider': record.kind ?? 'custom' }, t(PROVIDER_KEYS[record.kind] ?? PROVIDER_KEYS.custom)),
                      typeof record.adbAddress === 'string' && record.adbAddress !== ''
                        ? h('span', { className: 'daf-external-addr' }, record.adbAddress)
                        : null,
                    ),
                    h(SwitchControl, {
                      label: t('externalEnable'),
                      checked: record.enabled !== false,
                      onChange: next => {
                        const current = Array.isArray(settings?.disabledExternal) ? settings.disabledExternal : []
                        const updated = next
                          ? current.filter(id => id !== record.id)
                          : [...new Set([...current, record.id])]
                        editNow('disabledExternal', '', updated, { disabledExternal: updated })
                      },
                    }),
                  )),
                ),
            h('div', { className: 'daf-form daf-form-inline' },
              h('input', {
                className: 'daf-input daf-input-mono daf-grow',
                type: 'text',
                value: manualAddress,
                placeholder: t('manualPlaceholder'),
                'aria-label': t('externalAddLabel'),
                spellCheck: false,
                onChange: event => { setManualAddress(event.target.value) },
              }),
              h('button', {
                type: 'button',
                className: 'daf-button',
                onClick: () => {
                  const address = manualAddress.trim()
                  if (!/^[^\s:]+:\d{2,5}$/.test(address)) {
                    setManualNotice({ tone: 'error', text: t('manualInvalid') })
                    return
                  }
                  const record = {
                    id: `custom-${address.replace(/[^A-Za-z0-9]+/g, '-')}`,
                    kind: 'custom',
                    name: address,
                    enabled: true,
                    adbAddress: address,
                  }
                  const current = Array.isArray(settings?.external) ? settings.external : []
                  const updated = [...current.filter(entry => entry.id !== record.id), record]
                  editNow('external', '', updated, { external: updated })
                  setManualAddress('')
                  setManualNotice({ tone: 'ok', text: t('externalAdded') })
                },
              }, t('externalAdd')),
            ),
            manualNotice === null ? null : h(Notice, { tone: manualNotice.tone }, manualNotice.text),
          ),

          h(SettingsGroup, { title: t('setBuild') },
            h(SettingsRow, { title: t('setBuildTasks'), description: t('setBuildTasksHint') }, h('div', { className: 'daf-row-control' },
              textControl('build.gradleTasks', 'build', 'setBuildTasks', { patchKey: 'gradleTasks' }),
            )),
            h(SettingsRow, { title: t('setMinSdk') }, h('div', { className: 'daf-row-control' },
              textControl('build.minSdk', 'build', 'setMinSdk', { numeric: true, patchKey: 'minSdk', min: 1, max: 40 }),
            )),
            h(SettingsRow, { title: t('setTargetSdk') }, h('div', { className: 'daf-row-control' },
              textControl('build.targetSdk', 'build', 'setTargetSdk', { numeric: true, patchKey: 'targetSdk', min: 1, max: 40 }),
            )),
            h(SettingsRow, { title: t('setBuildTimeout'), description: t('setBuildTimeoutHint') }, h('div', { className: 'daf-row-control' },
              textControl('build.timeoutMs', 'build', 'setBuildTimeout', { numeric: true, patchKey: 'timeoutMs', min: 30000, max: 3600000, step: 10000 }),
            )),
            h(SettingsRow, { title: t('setGradleUserHome'), description: t('setGradleUserHomeHint') }, h('div', { className: 'daf-row-control' },
              textControl('build.gradleUserHome', 'build', 'setGradleUserHome', { patchKey: 'gradleUserHome' }),
            )),
          ),

          h(SettingsGroup, { title: t('setUi') },
            h(SettingsRow, { title: t('setRefresh'), description: t('setRefreshHint') }, h('div', { className: 'daf-row-control' },
              textControl('ui.refreshSeconds', 'ui', 'setRefresh', { numeric: true, patchKey: 'refreshSeconds', min: 2, max: 120 }),
            )),
            h(SettingsRow, { title: t('setPreview'), description: t('setPreviewHint') }, h('div', { className: 'daf-row-control' },
              toggleControl('ui.preview', 'ui', 'setPreview', 'preview'),
            )),
          ),

          h(SettingsGroup, { title: t('setStream'), hint: t('setStreamHint') },
            h(SettingsRow, { title: t('setFps'), description: t('setFpsHint') }, h('div', { className: 'daf-row-control' },
              textControl('stream.fps', 'stream', 'setFps', { numeric: true, patchKey: 'fps', min: 2, max: 15 }),
            )),
            h(SettingsRow, { title: t('setIdleSeconds'), description: t('setIdleSecondsHint') }, h('div', { className: 'daf-row-control' },
              textControl('stream.idleSeconds', 'stream', 'setIdleSeconds', { numeric: true, patchKey: 'idleSeconds', min: 5, max: 300 }),
            )),
            h(SettingsRow, { title: t('setMaxWidth'), description: t('setMaxWidthHint') }, h('div', { className: 'daf-row-control' },
              textControl('stream.maxWidth', 'stream', 'setMaxWidth', { numeric: true, patchKey: 'maxWidth', min: 240, max: 2400, step: 10 }),
            )),
          ),

          typeof frame?.storage?.settingsPath === 'string' && frame.storage.settingsPath !== ''
            ? h('p', { className: 'daf-footer' }, fill(t('settingsPath'), { path: frame.storage.settingsPath }))
            : null,
        )
      }
    }

    // ------------------------------------------------------------- modals

    /**
     * Generic modal: overlay, panel, title, close. Portalled to the body so it
     * covers the shell; without react-dom it renders in place and still works.
     * @param {{ t: Function, title: string, onClose: Function, wide?: boolean, children?: any }} props
     */
    function Modal(props) {
      const { t, title, onClose, wide, children } = props
      React.useEffect(() => {
        if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return undefined
        const onKey = event => { if (event.key === 'Escape') onClose() }
        document.addEventListener('keydown', onKey)
        return () => document.removeEventListener('keydown', onKey)
      }, [onClose])
      const layer = h('div', {
        className: 'daf-modal-layer',
        onClick: event => { if (event.target === event.currentTarget) onClose() },
      },
        h('div', {
          className: wide === true ? 'daf-modal is-wide' : 'daf-modal',
          role: 'dialog',
          'aria-modal': 'true',
          'aria-label': title,
        },
          h('header', { className: 'daf-modal-head' },
            h('h2', { className: 'daf-modal-title' }, title),
            h('button', {
              type: 'button',
              className: 'daf-viewer-close',
              title: t('close'),
              'aria-label': t('close'),
              onClick: onClose,
            }, '×'),
          ),
          h('div', { className: 'daf-modal-body' }, children),
        ),
      )
      if (createPortal !== null && typeof document !== 'undefined' && document.body !== undefined) {
        return createPortal(layer, document.body)
      }
      return layer
    }

    /** `20261207-1732`: the default snapshot name, sortable and readable. */
    function defaultSnapshotName() {
      const now = new Date()
      const pad = value => String(value).padStart(2, '0')
      return `snap-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`
    }

    /** Join a remote directory and a name without doubling the slash. */
    function joinRemote(dir, name) {
      const base = String(dir ?? '/').replace(/\/+$/, '')
      return `${base === '' ? '' : base}/${String(name ?? '').replace(/^\/+/, '')}`
    }

    /** `/sdcard/Download` → [{label:'/', path:'/'}, {label:'sdcard', path:'/sdcard'}, …] */
    function breadcrumbOf(path) {
      const parts = String(path ?? '/').split('/').filter(part => part !== '')
      const crumbs = [{ label: '/', path: '/' }]
      let cursor = ''
      for (const part of parts) {
        cursor += `/${part}`
        crumbs.push({ label: part, path: cursor })
      }
      return crumbs
    }

    /**
     * AVD hardware parameters: prefilled from `avd config`, saved as a
     * `config-set` with only the keys the user actually changed.
     */
    function AvdConfigModal(props) {
      const { t, device, onClose } = props
      const avd = device?.avdName ?? ''
      const [data, setData] = React.useState(null)
      const [loadError, setLoadError] = React.useState(null)
      const [drafts, setDrafts] = React.useState({})
      const [busy, setBusy] = React.useState(false)
      const [notice, setNotice] = React.useState(null)
      const alive = React.useRef(true)

      React.useEffect(() => {
        alive.current = true
        const first = async () => {
          try {
            const value = await STORE.avdRead('config', { avd })
            if (!alive.current) return
            setData(value)
            setLoadError(null)
          } catch (failure) {
            if (alive.current) setLoadError(messageOf(failure))
          }
        }
        void first()
        return () => { alive.current = false }
      }, [])

      const values = data?.values !== null && typeof data?.values === 'object' ? data.values : {}
      const fields = Array.isArray(data?.editable) ? data.editable : []
      const valueOf = key => (key in drafts ? drafts[key] : values[key])
      const changed = Object.keys(drafts).filter(key => String(drafts[key]) !== String(values[key] ?? ''))

      const setDraft = (key, value) => { setDrafts(previous => ({ ...previous, [key]: value })) }

      const save = async () => {
        if (changed.length === 0) {
          setNotice({ tone: 'ok', text: t('avdConfigUnchanged') })
          return
        }
        setBusy(true)
        setNotice(null)
        const config = {}
        for (const key of changed) config[key] = drafts[key]
        try {
          const value = await STORE.avdWrite('config-set', { avd, config })
          if (!alive.current) return
          const applied = Number.isFinite(value?.applied) ? value.applied : changed.length
          const message = firstString(value?.message)
          setNotice({
            tone: 'ok',
            text: message === '' ? fill(t('avdConfigSaved'), { count: applied }) : `${fill(t('avdConfigSaved'), { count: applied })} ${message}`,
          })
          setData(previous => (previous === null
            ? previous
            : { ...previous, values: { ...previous.values, ...config } }))
          setDrafts({})
        } catch (failure) {
          if (alive.current) setNotice({ tone: 'error', text: fill(t('avdConfigFailed'), { message: messageOf(failure) }) })
        } finally {
          if (alive.current) setBusy(false)
        }
      }

      const field = entry => {
        const key = entry.key
        const current = valueOf(key)
        const id = `avd-cfg-${key}`
        if (entry.kind === 'boolean') {
          return h('button', {
            key,
            id,
            type: 'button',
            role: 'switch',
            className: 'daf-switch',
            'aria-checked': current === true ? 'true' : 'false',
            'aria-label': entry.label ?? key,
            onClick: () => { setDraft(key, current !== true) },
          }, h('i', { 'aria-hidden': 'true' }))
        }
        if (entry.kind === 'enum') {
          const options = Array.isArray(entry.values) ? entry.values : []
          return h('select', {
            key,
            id,
            className: 'daf-select daf-select-field',
            value: current === undefined || current === null ? '' : String(current),
            'aria-label': entry.label ?? key,
            onChange: event => { setDraft(key, event.target.value) },
          }, options.map(option => h('option', { key: String(option), value: String(option) }, String(option))))
        }
        const numeric = entry.kind === 'number'
        return h('input', {
          key,
          id,
          className: numeric ? 'daf-input daf-input-num' : 'daf-input daf-input-field',
          type: numeric ? 'number' : 'text',
          min: numeric ? entry.min : undefined,
          max: numeric ? entry.max : undefined,
          value: current === undefined || current === null ? '' : String(current),
          placeholder: entry.kind === 'size' ? firstString(entry.unit, t('avdSizePlaceholder')) : '',
          'aria-label': entry.label ?? key,
          spellCheck: false,
          onChange: event => {
            const next = event.target.value
            setDraft(key, numeric && next !== '' ? Number(next) : next)
          },
        })
      }

      return h(Modal, { t, title: fill(t('avdConfigTitle'), { name: avd }), onClose },
        loadError === null ? null : h(Notice, { tone: 'error' }, fill(t('avdConfigLoadFailed'), { message: loadError })),
        data === null && loadError === null ? h('p', { className: 'daf-muted' }, t('loading')) : null,
        device?.status === 'running'
          ? h('p', { className: 'daf-warn' }, t('avdConfigRunningHint'))
          : null,
        fields.length === 0
          ? (data === null ? null : h('p', { className: 'daf-muted' }, t('avdConfigEmpty')))
          : h('div', { className: 'daf-mform' },
              fields.map(entry => h('div', { key: entry.key, className: 'daf-mform-row' },
                h('div', { className: 'daf-mform-text' },
                  h('label', { className: 'daf-mform-label', htmlFor: `avd-cfg-${entry.key}` }, entry.label ?? entry.key),
                  entry.description ? h('p', { className: 'daf-mform-hint' }, entry.description) : null,
                ),
                h('div', { className: 'daf-mform-control' },
                  field(entry),
                  entry.unit && entry.kind !== 'size' ? h('span', { className: 'daf-mform-unit' }, String(entry.unit)) : null,
                ),
              )),
            ),
        notice === null ? null : h(Notice, { tone: notice.tone }, notice.text),
        h('div', { className: 'daf-modal-actions' },
          h('button', { type: 'button', className: 'daf-button', onClick: onClose }, t('close')),
          h('button', {
            type: 'button',
            className: 'daf-button daf-button-primary',
            disabled: busy || fields.length === 0,
            onClick: () => { void save() },
          }, busy ? t('savingNow') : t('save')),
        ),
      )
    }

    /**
     * AVD snapshots: save the running state, load one, delete one (with a
     * confirmation), or start a stopped AVD straight from a snapshot.
     */
    function AvdSnapshotModal(props) {
      const { t, device, onClose, onChanged } = props
      const avd = device?.avdName ?? ''
      const running = device?.status === 'running'
      const [data, setData] = React.useState(null)
      const [loadError, setLoadError] = React.useState(null)
      const [busy, setBusy] = React.useState(null)
      const [confirming, setConfirming] = React.useState(null)
      const [name, setName] = React.useState(() => defaultSnapshotName())
      const [notice, setNotice] = React.useState(null)
      const alive = React.useRef(true)

      const load = async () => {
        try {
          const value = await STORE.avdRead('snapshots', { avd })
          if (!alive.current) return
          setData(value)
          setLoadError(null)
        } catch (failure) {
          if (alive.current) setLoadError(messageOf(failure))
        }
      }

      React.useEffect(() => {
        alive.current = true
        void load()
        return () => { alive.current = false }
      }, [])

      const items = Array.isArray(data?.items) ? data.items : []

      const run = async (key, action, body) => {
        setBusy(key)
        setNotice(null)
        try {
          const value = await STORE.avdWrite(action, { avd, ...body })
          if (!alive.current) return
          const message = firstString(value?.message)
          const booted = value?.booted === true ? ` ${t('avdSnapshotBooted')}` : ''
          setNotice({ tone: 'ok', text: `${message === '' ? t('avdSnapshotDone') : message}${booted}`.trim() })
          await load()
          if (typeof onChanged === 'function') onChanged()
        } catch (failure) {
          if (alive.current) setNotice({ tone: 'error', text: fill(t('avdSnapshotFailed'), { message: messageOf(failure) }) })
        } finally {
          if (alive.current) setBusy(null)
        }
      }

      const startFromSnapshot = async snapshot => {
        setBusy(`start:${snapshot}`)
        setNotice(null)
        try {
          const value = await STORE.device(device.id, DEVICE_ACTION.start, { snapshot })
          if (!alive.current) return
          setNotice({ tone: 'ok', text: firstString(value?.message, fill(t('avdSnapshotStarting'), { name: snapshot })) })
          if (typeof onChanged === 'function') onChanged()
        } catch (failure) {
          if (alive.current) setNotice({ tone: 'error', text: fill(t('avdSnapshotFailed'), { message: messageOf(failure) }) })
        } finally {
          if (alive.current) setBusy(null)
        }
      }

      return h(Modal, { t, wide: true, title: fill(t('avdSnapshotsTitle'), { name: avd }), onClose },
        loadError === null ? null : h(Notice, { tone: 'error' }, fill(t('avdSnapshotsLoadFailed'), { message: loadError })),
        h('p', { className: 'daf-field-hint' }, t('avdSnapshotsNote')),
        h('div', { className: 'daf-inline-form' },
          h('input', {
            className: 'daf-input daf-input-mono daf-grow',
            type: 'text',
            value: name,
            'aria-label': t('avdSnapshotName'),
            spellCheck: false,
            onChange: event => { setName(event.target.value) },
          }),
          h('button', {
            type: 'button',
            className: 'daf-button daf-button-primary',
            disabled: busy !== null || !running || name.trim() === '',
            title: running ? t('avdSnapshotSaveHint') : t('avdSnapshotNeedsRunning'),
            onClick: () => { void run('save', 'snapshot-save', { snapshot: name.trim() }) },
          }, busy === 'save' ? t('savingNow') : t('avdSnapshotSave')),
        ),
        h('div', { className: 'daf-snap-list' },
          items.length === 0
            ? h('p', { className: 'daf-muted' }, data === null ? t('loading') : t('avdSnapshotsEmpty'))
            : items.map(entry => {
                const key = String(entry.name)
                const asking = confirming === key
                return h('div', { key, className: entry.current === true ? 'daf-snap-item is-current' : 'daf-snap-item' },
                  h('div', { className: 'daf-snap-main' },
                    h('div', { className: 'daf-snap-head' },
                      h('span', { className: 'daf-snap-name' }, key),
                      entry.current === true ? h(TcTag, { tone: 'ok' }, t('avdSnapshotCurrent')) : null,
                      h(TcTag, { tone: 'plain' }, bytesText(entry.bytes)),
                      Number.isFinite(entry.mtimeMs) ? h(TcTag, { tone: 'plain' }, clockOf(entry.mtimeMs)) : null,
                    ),
                    asking ? h('p', { className: 'daf-warn' }, t('avdSnapshotDeleteWarning')) : null,
                  ),
                  h('div', { className: 'daf-snap-actions' },
                    asking ? h('button', { type: 'button', className: 'daf-button', onClick: () => { setConfirming(null) } }, t('cancel')) : null,
                    h('button', {
                      type: 'button',
                      className: asking ? 'daf-button daf-danger' : 'daf-button',
                      disabled: busy !== null,
                      onClick: () => {
                        if (asking) {
                          setConfirming(null)
                          void run(`delete:${key}`, 'snapshot-delete', { snapshot: key })
                          return
                        }
                        setConfirming(key)
                      },
                    }, asking ? t('avdSnapshotDeleteConfirm') : t('avdSnapshotDelete')),
                    running
                      ? h('button', {
                          type: 'button',
                          className: 'daf-button',
                          disabled: busy !== null,
                          onClick: () => { void run(`load:${key}`, 'snapshot-load', { snapshot: key }) },
                        }, busy === `load:${key}` ? t('avdSnapshotLoading') : t('avdSnapshotLoad'))
                      : h('button', {
                          type: 'button',
                          className: 'daf-button',
                          disabled: busy !== null,
                          title: t('avdSnapshotStartHint'),
                          onClick: () => { void startFromSnapshot(key) },
                        }, busy === `start:${key}` ? t('starting') : t('avdSnapshotStart')),
                  ),
                )
              }),
        ),
        Number.isFinite(data?.totalBytes) && data.totalBytes > 0
          ? h('p', { className: 'daf-field-hint' }, `${t('avdSnapshotsTotal')}: ${bytesText(data.totalBytes)}`)
          : null,
        notice === null ? null : h(Notice, { tone: notice.tone }, notice.text),
        h('div', { className: 'daf-modal-actions' },
          h('button', { type: 'button', className: 'daf-button', onClick: onClose }, t('close')),
        ),
      )
    }

    /** Read a File as base64 (the data URL prefix is stripped by the caller). */
    function readFileBase64(file) {
      return new Promise((resolve, reject) => {
        if (typeof FileReader !== 'function') {
          reject(new Error('FileReader is not available'))
          return
        }
        const reader = new FileReader()
        reader.onload = () => resolve(String(reader.result ?? ''))
        reader.onerror = () => reject(reader.error ?? new Error('read failed'))
        reader.readAsDataURL(file)
      })
    }

    /**
     * The device file browser: browse, create, rename, delete, upload and
     * download under one remote directory tree.
     */
    function FileBrowserModal(props) {
      const { t, device, onClose } = props
      const [path, setPath] = React.useState('/sdcard')
      const [data, setData] = React.useState(null)
      const [loadError, setLoadError] = React.useState(null)
      const [busy, setBusy] = React.useState(null)
      const [notice, setNotice] = React.useState(null)
      const [mkdirName, setMkdirName] = React.useState('')
      const [renaming, setRenaming] = React.useState(null)
      const [renameValue, setRenameValue] = React.useState('')
      const [confirming, setConfirming] = React.useState(null)
      const [uploadNote, setUploadNote] = React.useState('')
      const alive = React.useRef(true)
      const fileRef = React.useRef(null)

      const open = async nextPath => {
        setBusy('list')
        try {
          const value = await STORE.files('list', { id: device.id, path: nextPath })
          if (!alive.current) return
          if (value?.ok !== true) {
            // HTTP 200 + ok:false is a refusal, not an empty folder.
            setLoadError(firstString(value?.message, t('filesLoadFailed')))
            return
          }
          setPath(firstString(value?.path, nextPath))
          setData(value)
          setLoadError(null)
        } catch (failure) {
          if (alive.current) setLoadError(messageOf(failure))
        } finally {
          if (alive.current) setBusy(null)
        }
      }

      React.useEffect(() => {
        alive.current = true
        void open('/sdcard')
        return () => { alive.current = false }
      }, [])

      const entries = Array.isArray(data?.entries) ? data.entries : []
      const sorted = entries.slice().sort((a, b) => {
        const aDir = a?.type === 'dir' ? 0 : 1
        const bDir = b?.type === 'dir' ? 0 : 1
        if (aDir !== bDir) return aDir - bDir
        return String(a?.name ?? '').localeCompare(String(b?.name ?? ''))
      })

      const act = async (key, action, body, successKey) => {
        setBusy(key)
        setNotice(null)
        try {
          const value = await STORE.files(action, { id: device.id, ...body })
          if (!alive.current) return
          if (value?.ok !== true) throw new Error(firstString(value?.message, t('filesActionFailed')))
          // Host messages carry useful detail ("directory already exists"),
          // so prefer them over the generic success sentence.
          setNotice({ tone: 'ok', text: firstString(value?.message, successKey === undefined ? '' : t(successKey)) })
          await open(path)
        } catch (failure) {
          if (alive.current) setNotice({ tone: 'error', text: fill(t('filesActionFailed'), { message: messageOf(failure) }) })
        } finally {
          if (alive.current) setBusy(null)
        }
      }

      const upload = async file => {
        if (file === undefined || file === null) return
        setNotice(null)
        if (Number(file.size) > UPLOAD_MAX_BYTES) {
          setNotice({ tone: 'error', text: fill(t('filesTooBig'), { limit: '16 MB' }) })
          return
        }
        setUploadNote(fill(t('filesUploading'), { name: file.name }))
        setBusy('upload')
        try {
          const raw = await readFileBase64(file)
          const comma = raw.indexOf(',')
          const dataBase64 = comma >= 0 ? raw.slice(comma + 1) : raw
          const value = await STORE.files('upload', { id: device.id, path, name: file.name, dataBase64 })
          if (!alive.current) return
          if (value?.ok !== true) throw new Error(firstString(value?.message, t('filesActionFailed')))
          setNotice({ tone: 'ok', text: fill(t('filesUploaded'), { name: file.name }) })
          await open(path)
        } catch (failure) {
          if (alive.current) setNotice({ tone: 'error', text: fill(t('filesActionFailed'), { message: messageOf(failure) }) })
        } finally {
          if (alive.current) {
            setBusy(null)
            setUploadNote('')
          }
        }
      }

      /**
       * Download through fetch so a refusal is shown as a message instead of
       * being saved as a JSON file by a bare `<a download>`.
       */
      const download = async entry => {
        const declared = Number(entry.bytes ?? entry.size ?? 0)
        if (Number.isFinite(declared) && declared > 64 * 1024 * 1024) {
          // A blob would hold the whole file twice; let the browser stream it.
          window.location.href = STORE.fileUrl(device.id, entry.path)
          return
        }
        setBusy(`download:${entry.path}`)
        setNotice(null)
        try {
          const response = await fetch(STORE.fileUrl(device.id, entry.path))
          if (response.ok !== true) {
            let reason = `HTTP ${response.status}`
            try {
              const body = await response.json()
              reason = firstString(body?.error, body?.message, reason)
            } catch {
              /* the server answered with something that is not JSON */
            }
            throw new Error(reason)
          }
          const blob = await response.blob()
          if (typeof URL?.createObjectURL !== 'function' || typeof document === 'undefined') {
            window.location.href = STORE.fileUrl(device.id, entry.path)
            return
          }
          const url = URL.createObjectURL(blob)
          const anchor = document.createElement('a')
          anchor.href = url
          anchor.download = String(entry.name ?? 'download')
          anchor.click()
          setTimeout(() => URL.revokeObjectURL(url), 10_000)
          if (alive.current) setNotice({ tone: 'ok', text: fill(t('filesDownloaded'), { name: String(entry.name ?? '') }) })
        } catch (failure) {
          if (alive.current) setNotice({ tone: 'error', text: fill(t('filesActionFailed'), { message: messageOf(failure) }) })
        } finally {
          if (alive.current) setBusy(null)
        }
      }

      const parent = firstString(data?.parent)
      const crumbs = breadcrumbOf(path)
      const space = data?.space

      return h(Modal, {
        t,
        wide: true,
        title: fill(t('filesTitle'), { name: device?.name ?? device?.serial ?? t('unknownDevice') }),
        onClose,
      },
        h('div', { className: 'daf-files-toolbar' },
          h('button', {
            type: 'button',
            className: 'daf-button',
            disabled: busy !== null || parent === '' || parent === path,
            onClick: () => { void open(parent === '' ? path : parent) },
          }, t('filesUp')),
          h('button', { type: 'button', className: 'daf-button', disabled: busy !== null, onClick: () => { void open(path) } }, t('refresh')),
          h('button', {
            type: 'button',
            className: mkdirName === '' ? 'daf-button' : 'daf-button daf-button-primary',
            disabled: busy !== null,
            onClick: () => { void act('mkdir', 'mkdir', { path: joinRemote(path, mkdirName.trim()) }, 'filesMkdirDone') },
          }, t('filesMkdir')),
          h('input', {
            className: 'daf-input daf-input-field',
            type: 'text',
            value: mkdirName,
            placeholder: t('filesNewFolder'),
            'aria-label': t('filesNewFolder'),
            spellCheck: false,
            onChange: event => { setMkdirName(event.target.value) },
          }),
          h('button', {
            type: 'button',
            className: 'daf-button',
            disabled: busy !== null,
            onClick: () => {
              setUploadNote('')
              if (fileRef.current !== null && typeof fileRef.current.click === 'function') fileRef.current.click()
            },
          }, t('filesUpload')),
          h('input', {
            ref: fileRef,
            className: 'daf-files-input',
            type: 'file',
            'aria-label': t('filesUpload'),
            onChange: event => {
              const file = event.target.files !== undefined && event.target.files !== null ? event.target.files[0] : undefined
              void upload(file)
            },
          }),
          uploadNote === '' ? null : h('span', { className: 'daf-field-hint' }, uploadNote),
        ),
        h('nav', { className: 'daf-crumbs', 'aria-label': t('filesPath') },
          crumbs.map((crumb, index) => h('button', {
            key: crumb.path,
            type: 'button',
            className: index === crumbs.length - 1 ? 'daf-crumb is-current' : 'daf-crumb',
            onClick: () => { void open(crumb.path) },
          }, crumb.label)),
        ),
        loadError === null ? null : h(Notice, { tone: 'error' }, fill(t('filesLoadFailed'), { message: loadError })),
        notice === null ? null : h(Notice, { tone: notice.tone }, notice.text),
        space === undefined || space === null
          ? null
          : h('p', { className: 'daf-field-hint' },
              `${t('filesSpace')}: ${bytesText(Number(space.totalKb) * 1024)} / ${t('filesFree')} ${bytesText(Number(space.freeKb) * 1024)}`),
        h('div', { className: 'daf-files-list' },
          loadError !== null
            ? null
            : data === null
              ? h('p', { className: 'daf-muted' }, t('loading'))
              : (sorted.length === 0
                  ? h('p', { className: 'daf-muted' }, t('filesEmpty'))
                  : sorted.map(entry => {
                    const key = String(entry.path ?? entry.name)
                    const isDir = entry.type === 'dir'
                    const asking = confirming === key
                    const editing = renaming === key
                    return h('div', { key, className: 'daf-file', 'data-type': entry.type ?? 'other' },
                      h('button', {
                        type: 'button',
                        className: 'daf-file-main',
                        title: entry.path ?? entry.name,
                        onClick: () => {
                          if (isDir) void open(entry.path)
                        },
                      },
                        h('span', { className: 'daf-file-icon', 'aria-hidden': 'true' }, isDir ? '📁' : '📄'),
                        h('span', { className: 'daf-file-name' }, String(entry.name ?? '')),
                        h('span', { className: 'daf-file-size' }, isDir ? t('filesDir') : bytesText(entry.bytes)),
                        firstString(entry.mtime) !== ''
                          ? h('span', { className: 'daf-file-date' }, firstString(entry.mtime))
                          : (Number.isFinite(entry.mtimeMs) ? h('span', { className: 'daf-file-date' }, clockOf(entry.mtimeMs)) : null),
                      ),
                      editing
                        ? h('div', { className: 'daf-file-inline' },
                            h('input', {
                              className: 'daf-input daf-input-mono',
                              type: 'text',
                              value: renameValue,
                              'aria-label': t('filesRename'),
                              spellCheck: false,
                              onChange: event => { setRenameValue(event.target.value) },
                              onKeyDown: event => {
                                if (event.key !== 'Enter') return
                                event.preventDefault()
                                const next = renameValue.trim()
                                if (next === '') return
                                setRenaming(null)
                                void act(`rename:${key}`, 'rename', { from: entry.path, to: joinRemote(path, next) }, 'filesRenameDone')
                              },
                            }),
                            h('button', {
                              type: 'button',
                              className: 'daf-button',
                              disabled: renameValue.trim() === '' || busy !== null,
                              onClick: () => {
                                const next = renameValue.trim()
                                if (next === '') return
                                setRenaming(null)
                                void act(`rename:${key}`, 'rename', { from: entry.path, to: joinRemote(path, next) }, 'filesRenameDone')
                              },
                            }, t('filesConfirm')),
                            h('button', { type: 'button', className: 'daf-button', onClick: () => { setRenaming(null) } }, t('cancel')),
                          )
                        : h('div', { className: 'daf-file-actions' },
                            isDir
                              ? null
                              : h('button', {
                                  type: 'button',
                                  className: 'daf-button daf-file-download',
                                  title: t('filesDownload'),
                                  disabled: busy !== null,
                                  onClick: () => { void download(entry) },
                                }, busy === `download:${entry.path}` ? t('filesDownloading') : t('filesDownload')),
                            h('button', {
                              type: 'button',
                              className: 'daf-button',
                              disabled: busy !== null,
                              onClick: () => {
                                setRenaming(key)
                                setRenameValue(String(entry.name ?? ''))
                              },
                            }, t('filesRename')),
                            asking
                              ? h('button', { type: 'button', className: 'daf-button', onClick: () => { setConfirming(null) } }, t('cancel'))
                              : null,
                            h('button', {
                              type: 'button',
                              className: asking ? 'daf-button daf-danger' : 'daf-button daf-danger-quiet',
                              disabled: busy !== null,
                              onClick: () => {
                                if (!asking) {
                                  setConfirming(key)
                                  return
                                }
                                setConfirming(null)
                                void act(`remove:${key}`, 'remove', { path: entry.path, recursive: isDir }, 'filesRemoveDone')
                              },
                            }, asking ? t('filesRemoveConfirm') : t('filesRemove')),
                          ),
                      asking ? h('p', { className: 'daf-warn' }, t('filesRemoveWarning')) : null,
                    )
                  })),
        ),
        h('div', { className: 'daf-modal-actions' },
          h('button', { type: 'button', className: 'daf-button', onClick: onClose }, t('close')),
        ),
      )
    }

    /**
     * The JDWP debug panel: attach to a debuggable app on a running device,
     * break / step / inspect through `jdb`, and read the crash buffer. Output is
     * a rolling log of the last 200 lines.
     * @param {{ t: Function, device: any, onClose: Function }} props
     */
    function DebugModal(props) {
      const { t, device, onClose } = props
      const serial = typeof device?.serial === 'string' ? device.serial : ''
      const [pkg, setPkg] = React.useState('')
      const [currentBusy, setCurrentBusy] = React.useState(false)
      const [sessions, setSessions] = React.useState([])
      const [session, setSession] = React.useState(null)
      const [busy, setBusy] = React.useState(null)
      const [lines, setLines] = React.useState([])
      const [notice, setNotice] = React.useState(null)
      const [location, setLocation] = React.useState('')
      const [expression, setExpression] = React.useState('')
      const [frameInfo, setFrameInfo] = React.useState(null)
      const [crash, setCrash] = React.useState(null)
      const alive = React.useRef(true)
      const outputRef = React.useRef(null)

      const append = text => {
        const value = String(text ?? '')
        if (value === '') return
        setLines(previous => [...previous, ...value.split('\n')].slice(-200))
      }

      React.useEffect(() => {
        alive.current = true
        const first = async () => {
          try {
            const value = await STORE.debug('list', {})
            if (alive.current) setSessions(Array.isArray(value?.sessions) ? value.sessions : [])
          } catch (failure) {
            // An empty list would look like "no sessions" even though the Host
            // could not answer at all.
            if (alive.current) setNotice({ tone: 'error', text: fill(t('debugListFailed'), { message: messageOf(failure) }) })
          }
        }
        void first()
        return () => { alive.current = false }
      }, [])

      // Keep the newest output in view.
      React.useEffect(() => {
        const node = outputRef.current
        if (node !== null && typeof node.scrollTop === 'number') node.scrollTop = node.scrollHeight
      }, [lines])

      const refreshList = async () => {
        try {
          const value = await STORE.debug('list', {})
          if (alive.current) setSessions(Array.isArray(value?.sessions) ? value.sessions : [])
        } catch (failure) {
          if (alive.current) setNotice({ tone: 'error', text: fill(t('debugListFailed'), { message: messageOf(failure) }) })
        }
      }

      const fillCurrentApp = async () => {
        setCurrentBusy(true)
        setNotice(null)
        try {
          const value = await STORE.device(device.id, 'current')
          if (!alive.current) return
          const focus = firstString(value?.focus, value?.package)
          const name = firstString(focus, value?.component)
          const head = name.split('/')[0]
          if (head === '') setNotice({ tone: 'error', text: t('debugCurrentNone') })
          else setPkg(head)
        } catch (failure) {
          if (alive.current) setNotice({ tone: 'error', text: fill(t('debugCommandFailed'), { message: messageOf(failure) }) })
        } finally {
          if (alive.current) setCurrentBusy(false)
        }
      }

      const attach = async () => {
        if (pkg.trim() === '' || serial === '') return
        setBusy('attach')
        setNotice(null)
        try {
          const value = await STORE.debug('attach', { serial, package: pkg.trim() })
          if (!alive.current) return
          setSession({
            sessionId: firstString(value?.sessionId),
            pid: value?.pid,
            port: value?.port,
            package: pkg.trim(),
          })
          append(firstString(value?.message, fill(t('debugAttached'), { pkg: pkg.trim() })))
          await refreshList()
        } catch (failure) {
          if (alive.current) setNotice({ tone: 'error', text: fill(t('debugAttachFailed'), { message: messageOf(failure) }) })
        } finally {
          if (alive.current) setBusy(null)
        }
      }

      const detach = async () => {
        if (session === null) return
        setBusy('stop')
        setNotice(null)
        try {
          const value = await STORE.debug('stop', { sessionId: session.sessionId })
          if (!alive.current) return
          append(firstString(value?.message, t('debugDetached')))
          setSession(null)
          setFrameInfo(null)
          await refreshList()
        } catch (failure) {
          if (alive.current) setNotice({ tone: 'error', text: fill(t('debugCommandFailed'), { message: messageOf(failure) }) })
        } finally {
          if (alive.current) setBusy(null)
        }
      }

      const runCommand = async (action, extra) => {
        if (session === null) {
          setNotice({ tone: 'error', text: t('debugNeedsSession') })
          return
        }
        setBusy(action)
        setNotice(null)
        try {
          const value = await STORE.debug(action, { sessionId: session.sessionId, ...(extra ?? {}) })
          if (!alive.current) return
          const output = typeof value?.output === 'string' ? value.output.trim() : ''
          if (output !== '') append(output)
          else if (firstString(value?.message) !== '') append(firstString(value.message))
          if (value?.error !== undefined && firstString(value.error) !== '') {
            setNotice({ tone: 'error', text: firstString(value.error) })
          }
          setFrameInfo({
            suspended: value?.suspended === true,
            thread: firstString(value?.thread),
            command: firstString(value?.command, action),
      })
        } catch (failure) {
          if (alive.current) setNotice({ tone: 'error', text: fill(t('debugCommandFailed'), { message: messageOf(failure) }) })
        } finally {
          if (alive.current) setBusy(null)
        }
      }

      const readCrash = async () => {
        setBusy('crash')
        setNotice(null)
        try {
          const body = { serial, lines: 200 }
          if (pkg.trim() !== '') body.package = pkg.trim()
          const value = await STORE.debug('crash', body)
          if (!alive.current) return
          setCrash(value)
          const entries = Array.isArray(value?.entries) ? value.entries : []
          if (entries.length > 0) {
            append(entries.map(entry => `${entry.level ?? '?'} ${entry.tag ?? ''} ${entry.message ?? ''}`.trim()).join('\n'))
          } else if (firstString(value?.text) !== '') {
            append(value.text)
          }
        } catch (failure) {
          if (alive.current) setNotice({ tone: 'error', text: fill(t('debugCrashFailed'), { message: messageOf(failure) }) })
        } finally {
          if (alive.current) setBusy(null)
        }
      }

      const pickSession = entry => {
        setSession({
          sessionId: firstString(entry.sessionId),
          pid: entry.pid,
          port: entry.port,
          package: firstString(entry.package),
        })
        setNotice(null)
      }

      const sessionLabel = session === null
        ? t('debugNoSession')
        : [session.sessionId, Number.isFinite(session.pid) ? `pid ${session.pid}` : '', Number.isFinite(session.port) ? `:${session.port}` : '']
            .filter(part => part !== '').join(' · ')

      return h(Modal, { t, wide: true, title: fill(t('debugTitle'), { name: device?.name ?? device?.serial ?? t('unknownDevice') }), onClose },
        h('div', { className: 'daf-debug-attach' },
          h('input', {
            className: 'daf-input daf-input-mono daf-grow',
            type: 'text',
            value: pkg,
            placeholder: 'com.example.app',
            'aria-label': t('debugPackage'),
            spellCheck: false,
            onChange: event => { setPkg(event.target.value) },
          }),
          h('button', {
            type: 'button',
            className: 'daf-button',
            disabled: currentBusy,
            title: t('perfCurrentAppHint'),
            onClick: () => { void fillCurrentApp() },
          }, currentBusy ? t('perfCurrentAppBusy') : t('perfCurrentApp')),
          session === null
            ? h('button', {
                type: 'button',
                className: 'daf-button daf-button-primary',
                disabled: busy !== null || pkg.trim() === '' || serial === '',
                title: serial === '' ? t('debugNeedsSerial') : t('debugAttachHint'),
                onClick: () => { void attach() },
              }, busy === 'attach' ? t('debugAttaching') : t('debugAttach'))
            : h('button', { type: 'button', className: 'daf-button', disabled: busy !== null, onClick: () => { void detach() } }, t('debugDetach')),
        ),
        h('p', { className: 'daf-debug-state' },
          h('span', { className: session === null ? 'daf-tc-tag' : 'daf-tc-tag', 'data-tone': session === null ? 'plain' : 'in-use' }, sessionLabel),
          frameInfo === null
            ? null
            : h('span', { className: 'daf-tc-tag', 'data-tone': frameInfo.suspended === true ? 'ok' : 'plain' },
                frameInfo.suspended === true ? t('debugSuspended') : t('debugRunning')),
          frameInfo === null || frameInfo.thread === '' ? null : h('span', { className: 'daf-muted' }, frameInfo.thread),
        ),
        notice === null ? null : h(Notice, { tone: notice.tone }, notice.text),

        sessions.length === 0
          ? null
          : h('div', { className: 'daf-debug-sessions' },
              sessions.map(entry => h('button', {
                key: firstString(entry.sessionId, String(Math.random())),
                type: 'button',
                className: session !== null && session.sessionId === entry.sessionId ? 'daf-debug-session is-active' : 'daf-debug-session',
                onClick: () => { pickSession(entry) },
              },
                h('span', { className: 'daf-debug-session-name' }, `${firstString(entry.package, '?')}${Number.isFinite(entry.port) ? ` @${entry.port}` : ''}`),
                h('span', { className: 'daf-muted' }, [
                  firstString(entry.state),
                  Number.isFinite(entry.commands) ? fill(t('debugCommands'), { count: entry.commands }) : '',
                ].filter(part => part !== '').join(' · ')),
              )),
            ),

        h('div', { className: 'daf-debug-bar' },
          h('input', {
            className: 'daf-input daf-input-mono',
            type: 'text',
            value: location,
            placeholder: 'com.example.MainActivity:42',
            'aria-label': t('debugLocation'),
            spellCheck: false,
            onChange: event => { setLocation(event.target.value) },
          }),
          h('button', {
            type: 'button',
            className: 'daf-button',
            disabled: busy !== null || session === null || location.trim() === '',
            onClick: () => { void runCommand('break', { location: location.trim() }) },
          }, busy === 'break' ? '…' : t('debugBreak')),
          h('button', { type: 'button', className: 'daf-button', disabled: busy !== null || session === null, onClick: () => { void runCommand('resume') } }, t('debugResume')),
          h('button', { type: 'button', className: 'daf-button', disabled: busy !== null || session === null, onClick: () => { void runCommand('step-over') } }, t('debugStepOver')),
          h('button', { type: 'button', className: 'daf-button', disabled: busy !== null || session === null, onClick: () => { void runCommand('step-into') } }, t('debugStepInto')),
          h('button', { type: 'button', className: 'daf-button', disabled: busy !== null || session === null, onClick: () => { void runCommand('step-out') } }, t('debugStepOut')),
          h('button', { type: 'button', className: 'daf-button', disabled: busy !== null || session === null, onClick: () => { void runCommand('locals') } }, t('debugLocals')),
          h('button', { type: 'button', className: 'daf-button', disabled: busy !== null || session === null, onClick: () => { void runCommand('stack') } }, t('debugStack')),
          h('button', { type: 'button', className: 'daf-button', disabled: busy !== null || session === null, onClick: () => { void runCommand('threads') } }, t('debugThreads')),
          h('button', { type: 'button', className: 'daf-button', disabled: busy !== null || session === null, onClick: () => { void runCommand('where') } }, t('debugWhere')),
          h('input', {
            className: 'daf-input daf-input-mono',
            type: 'text',
            value: expression,
            placeholder: t('debugExpressionPlaceholder'),
            'aria-label': t('debugExpression'),
            spellCheck: false,
            onChange: event => { setExpression(event.target.value) },
          }),
          h('button', {
            type: 'button',
            className: 'daf-button',
            disabled: busy !== null || session === null || expression.trim() === '',
            onClick: () => { void runCommand('print', { expression: expression.trim() }) },
          }, t('debugPrint')),
          h('button', {
            type: 'button',
            className: 'daf-button',
            disabled: busy !== null || serial === '',
            onClick: () => { void readCrash() },
          }, busy === 'crash' ? t('debugCrashBusy') : t('debugCrash')),
        ),

        h('pre', { ref: outputRef, className: 'daf-debug-output', 'aria-label': t('debugOutput') },
          lines.length === 0 ? h('span', { className: 'daf-muted' }, t('debugOutputEmpty')) : lines.join('\n')),

        crash === null || !Array.isArray(crash.entries) || crash.entries.length === 0
          ? null
          : h('ul', { className: 'daf-debug-crash' },
              crash.entries.map((entry, index) => h('li', { key: `crash-${index}`, className: 'daf-debug-crash-row', 'data-level': entry.level ?? 'I' },
                h('span', { className: 'daf-debug-crash-level' }, String(entry.level ?? '?')),
                h('span', { className: 'daf-debug-crash-tag' }, String(entry.tag ?? '')),
                h('span', { className: 'daf-debug-crash-message' }, String(entry.message ?? '')),
              )),
            ),

        h('div', { className: 'daf-modal-actions' },
          h('button', { type: 'button', className: 'daf-button', onClick: onClose }, t('close')),
        ),
      )
    }

    // -------------------------------------------------------------- console

    /**
     * The console page: the same control surface as the modal viewer, on a page
     * of its own so the device list and the task log stay out of the way.
     * @param {{ t: Function }} surface
     */
    function createConsolePage(surface) {
      const { t } = surface

      return function AndroidForgeConsole() {
        const { frame, error } = useFrame()
        const [deviceId, setDeviceId] = React.useState('')
        const devices = Array.isArray(frame?.devices)
          ? frame.devices.filter(device => device?.status === 'running')
          : []
        const device = devices.find(candidate => candidate.id === deviceId) ?? devices[0] ?? null
        const label = entry => `${entry.name ?? entry.serial ?? entry.id}${entry.serial ? ` · ${entry.serial}` : ''}`

        const head = h('header', { className: 'daf-console-head' },
          h('h1', { className: 'daf-console-title' }, t('consoleTrigger')),
          devices.length === 0
            ? null
            : h('label', { className: 'daf-console-picker' },
                h('span', { className: 'daf-field-title' }, t('consoleDevice')),
                h('select', {
                  className: 'daf-select',
                  value: device?.id ?? '',
                  'aria-label': t('consoleDevice'),
                  onChange: event => { setDeviceId(event.target.value) },
                },
                  devices.map(entry => h('option', { key: entry.id, value: entry.id }, label(entry))),
                ),
              ),
          h('span', { className: 'daf-console-hint' }, t('consoleHint')),
        )

        if (frame === null) {
          return h('div', { className: 'daf-console' },
            h('style', { key: 'style' }, STYLE),
            head,
            h('p', { className: 'daf-muted' }, error === null ? t('loading') : fill(t('loadFailed'), { message: error })),
          )
        }

        return h('div', { className: 'daf-console' },
          h('style', { key: 'style' }, STYLE),
          head,
          error === null ? null : h('p', { className: 'daf-muted' }, fill(t('staleData'), { message: error })),
          device === null
            ? h(EmptyState, { title: t('consoleNoDevice'), body: t('consoleNoDeviceBody') })
            : h('div', { className: 'daf-console-surface' },
                h(ControlSurface, { key: device.id, t, device }),
              ),
        )
      }
    }

    /**
     * Right-sidebar tab: one compact pane that lists running devices and puts
     * the shared control surface (live picture, taps, keys, text) in the
     * sidebar itself, the way the WebGL workbench lives there.
     * @param {{ t: Function }} surface
     */
    function createSidebarPanel(surface) {
      const { t } = surface

      return function AndroidForgeSidebar() {
        const { frame, error } = useFrame()
        const [deviceId, setDeviceId] = React.useState('')
        const [busy, setBusy] = React.useState('')
        const [notice, setNotice] = React.useState(null)
        const devices = Array.isArray(frame?.devices) ? frame.devices : []
        const running = devices.filter(entry => entry !== null && typeof entry === 'object' && entry.status === 'running')
        const stopped = devices.filter(entry => entry !== null && typeof entry === 'object' && entry.status === 'stopped')
        const chosen = running.find(entry => entry.id === deviceId) ?? running[0] ?? null
        const label = entry => `${entry.name ?? entry.serial ?? entry.id}${entry.serial ? ` · ${entry.serial}` : ''}`

        const refresh = async () => {
          setBusy('refresh')
          setNotice(null)
          try {
            await STORE.refresh(true)
          } catch (failure) {
            setNotice({ tone: 'error', text: fill(t('sidebarRefreshFailed'), { message: messageOf(failure) }) })
          } finally {
            setBusy('')
          }
        }

        const startDevice = async entry => {
          setBusy(entry.id)
          setNotice(null)
          try {
            await STORE.device(entry.id, 'start')
            await STORE.refresh(false)
          } catch (failure) {
            setNotice({ tone: 'error', text: fill(t('sidebarStartFailed'), { message: messageOf(failure) }) })
          } finally {
            setBusy('')
          }
        }

        if (frame === null) {
          return h('div', { className: 'daf-rightpane' },
            h('style', { key: 'style' }, STYLE + RIGHT_PANE_CSS),
            h('p', { className: 'daf-muted' }, error === null ? t('loading') : fill(t('loadFailed'), { message: error })),
          )
        }

        return h('div', { className: 'daf-rightpane' },
          h('style', { key: 'style' }, STYLE + RIGHT_PANE_CSS),
          h('header', { className: 'daf-rightpane-head' },
            h('span', { className: 'daf-rightpane-title' }, t('sidebarTitle')),
            running.length === 0
              ? null
              : h('select', {
                  className: 'daf-select daf-rightpane-pick',
                  value: chosen === null ? '' : chosen.id,
                  'aria-label': t('consoleDevice'),
                  onChange: event => { setDeviceId(event.target.value) },
                },
                  running.map(entry => h('option', { key: entry.id, value: entry.id }, label(entry))),
                ),
            h('button', {
              type: 'button',
              className: 'daf-button',
              disabled: busy === 'refresh',
              onClick: () => { void refresh() },
            }, busy === 'refresh' ? t('refreshing') : t('refresh')),
          ),
          notice === null ? null : h(Notice, { tone: notice.tone }, notice.text),
          chosen === null
            ? h('div', { className: 'daf-rightpane-empty' },
                h('p', { className: 'daf-rightpane-empty-title' }, t('sidebarNoDevice')),
                h('p', { className: 'daf-muted' }, t('sidebarNoDeviceHint')),
                stopped.length === 0
                  ? null
                  : h('ul', { className: 'daf-rightpane-list' },
                      stopped.slice(0, 8).map(entry => h('li', { key: entry.id },
                        h('span', { className: 'daf-rightpane-device' }, label(entry)),
                        h('button', {
                          type: 'button',
                          className: 'daf-button',
                          disabled: busy === entry.id,
                          onClick: () => { void startDevice(entry) },
                        }, busy === entry.id ? t('connecting') : t('sidebarStart')),
                      )),
                    ),
              )
            : h(ControlSurface, { key: chosen.id, t, device: chosen }),
        )
      }
    }

    /** Session-header button that opens the Android sidebar tab. */
    function SidebarOpenButton(props) {
      const { t, open } = props
      const label = typeof t === 'function' ? t('headerAction') : 'Android'
      const hint = typeof t === 'function' ? t('headerActionHint') : 'Open the Android sidebar'
      return h('button', {
        type: 'button',
        title: hint,
        'aria-label': hint,
        onClick: () => { if (typeof open === 'function') open() },
        style: {
          display: 'inline-flex', alignItems: 'center', gap: 6,
          padding: '4px 8px', borderRadius: 6,
          border: '0.5px solid var(--dsw-alias-border-2, rgba(127,127,127,.35))',
          background: 'transparent', color: 'inherit', cursor: 'pointer',
          font: 'inherit', fontSize: 12,
        },
      },
        h('svg', {
          key: 'icon', width: 13, height: 13, viewBox: '0 0 16 16',
          fill: 'none', stroke: 'currentColor', strokeWidth: 1.3, 'aria-hidden': 'true',
        },
          h('rect', { x: 3.4, y: 1.9, width: 9.2, height: 12.2, rx: 2.4 }),
          h('path', { d: 'M6.6 12.2h2.8' }),
        ),
        h('span', { key: 'text' }, label),
      )
    }

    // --------------------------------------------------------- control settings

    /**
     * The 操控 settings page: how the picture reacts to the mouse and touch, plus
     * the stream shortcuts. Values live in `settings.control` / `settings.stream`
     * and save through the same debounced settings route as every other page.
     * @param {{ t: Function }} surface
     */
    function createControlSettings(surface) {
      const { t } = surface

      return function AndroidForgeControlSettings() {
        const { frame } = useFrame()
        const { valueOf, edit, notice } = useSettingsDrafts(surface, frame)

        const numberField = (key, section, labelKey, min, max, step) => {
          const raw = valueOf(key)
          return h('input', {
            className: 'daf-input daf-input-num',
            type: 'number',
            min,
            max,
            step: step ?? 1,
            value: raw === undefined || raw === null ? '' : String(raw),
            'aria-label': t(labelKey),
            onChange: event => {
              const next = event.target.value
              // An empty field keeps its draft but writes nothing.
              edit(key, section, next, next === '' ? null : { [key.split('.').pop()]: Number(next) })
            },
          })
        }

        const switchControl = (key, section, labelKey) => h('button', {
          type: 'button',
          role: 'switch',
          className: 'daf-switch',
          'aria-checked': valueOf(key) === true ? 'true' : 'false',
          'aria-label': t(labelKey),
          onClick: () => { edit(key, section, valueOf(key) !== true, { [key.split('.').pop()]: valueOf(key) !== true }) },
        }, h('i', { 'aria-hidden': 'true' }))

        const dragChoice = choice => h('button', {
          key: choice,
          type: 'button',
          role: 'radio',
          'aria-checked': (valueOf('control.dragMode') ?? 'gesture') === choice ? 'true' : 'false',
          className: (valueOf('control.dragMode') ?? 'gesture') === choice ? 'daf-radio is-active' : 'daf-radio',
          onClick: () => { edit('control.dragMode', 'control', choice, { dragMode: choice }) },
        }, t(choice === 'gesture' ? 'setDragGesture' : 'setDragSwipe'))

        return h('div', { className: 'daf-settings' },
          h('style', { key: 'style' }, STYLE),
          h('h2', { className: 'daf-settings-title' }, t('controlNav')),
          notice === null ? null : h(Notice, { tone: notice.tone }, notice.text),

          h(SettingsGroup, { title: t('controlInteraction'), hint: t('controlInteractionHint') },
            h(SettingsRow, { title: t('setLongPress'), description: t('setLongPressHint') },
              h('div', { className: 'daf-row-control' }, numberField('control.longPressMs', 'control', 'setLongPress', 300, 2000))),
            h(SettingsRow, { title: t('setTapMove'), description: t('setTapMoveHint') },
              h('div', { className: 'daf-row-control' }, numberField('control.tapMovePx', 'control', 'setTapMove', 4, 40))),
            h(SettingsRow, { title: t('setShowRipple'), description: t('setShowRippleHint') },
              h('div', { className: 'daf-row-control' }, switchControl('control.showRipple', 'control', 'setShowRipple'))),
            h(SettingsRow, { title: t('setDragMode'), description: t('setDragModeHint') },
              h('div', { className: 'daf-radios', role: 'radiogroup', 'aria-label': t('setDragMode') },
                dragChoice('gesture'),
                dragChoice('swipe'),
              )),
            h(SettingsRow, { title: t('setWheel'), description: t('setWheelHint') },
              h('div', { className: 'daf-row-control' }, switchControl('control.wheelScroll', 'control', 'setWheel'))),
            h(SettingsRow, { title: t('setScrollSpeed'), description: t('setScrollSpeedHint') },
              h('div', { className: 'daf-row-control' }, numberField('control.scrollSpeed', 'control', 'setScrollSpeed', 0.1, 1, 0.1))),
          ),

          h(SettingsGroup, { title: t('controlStream'), hint: t('controlStreamHint') },
            h(SettingsRow, { title: t('setFps'), description: t('setFpsHint') },
              h('div', { className: 'daf-row-control' }, numberField('stream.fps', 'stream', 'setFps', 2, 15))),
            h(SettingsRow, { title: t('setMaxWidth'), description: t('setMaxWidthHint') },
              h('div', { className: 'daf-row-control' }, numberField('stream.maxWidth', 'stream', 'setMaxWidth', 240, 2400, 10))),
            h(SettingsRow, { title: t('setIdleSeconds'), description: t('setIdleSecondsHint') },
              h('div', { className: 'daf-row-control' }, numberField('stream.idleSeconds', 'stream', 'setIdleSeconds', 5, 300))),
          ),
        )
      }
    }

    // -------------------------------------------------------------- tests tab

    /** A count pill: label + number, toned by outcome. */
    function CountPill(props) {
      const { label, value, tone } = props
      return h('div', { className: 'daf-pill', 'data-tone': tone ?? 'plain' },
        h('span', { className: 'daf-pill-value' }, String(value ?? 0)),
        h('span', { className: 'daf-pill-label' }, label),
      )
    }

    /** Status dot + colour for one test case outcome. */
    function caseTone(status) {
      if (status === 'failed') return 'bad'
      if (status === 'skipped') return 'warn'
      if (status === 'passed') return 'ok'
      return 'plain'
    }

    /**
     * Gradle unit/instrumented runs, the `am instrument` panel, and the report
     * files. The run blocks on Gradle, so the button stays disabled until the
     * Host answers.
     * @param {{ t: Function, frame: any }} props
     */
    function TestsTab(props) {
      const { t, frame } = props
      const devices = Array.isArray(frame?.devices) ? frame.devices.filter(device => device?.status === 'running') : []
      const [projectDir, setProjectDir] = React.useState('')
      const [mode, setMode] = React.useState('unit')
      const [filter, setFilter] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [result, setResult] = React.useState(null)
      const [notice, setNotice] = React.useState(null)
      const [openCase, setOpenCase] = React.useState(-1)
      const [showOutput, setShowOutput] = React.useState(false)
      const [reports, setReports] = React.useState(null)
      const [amDeviceId, setAmDeviceId] = React.useState('')
      const [amPkg, setAmPkg] = React.useState('')
      const [amRunner, setAmRunner] = React.useState('androidx.test.runner.AndroidJUnitRunner')
      const [amBusy, setAmBusy] = React.useState(false)
      const [amResult, setAmResult] = React.useState(null)
      const [amNotice, setAmNotice] = React.useState(null)

      const amDevice = devices.find(device => device.id === amDeviceId) ?? devices[0] ?? null
      const amSerial = typeof amDevice?.serial === 'string' ? amDevice.serial : ''

      const run = async () => {
        setBusy(true)
        setNotice(null)
        setOpenCase(-1)
        setShowOutput(false)
        setReports(null)
        try {
          const body = { projectDir: projectDir.trim(), mode }
          if (filter.trim() !== '') body.filter = filter.trim()
          const value = await STORE.tests('run', body)
          if (value?.ok !== true) {
            // A build that never produced a report is a failure, not "0 tests".
            setResult(null)
            setNotice({ tone: 'error', text: fill(t('testsRunFailed'), { message: firstString(value?.message, '测试没有跑起来。') }) })
            return
          }
          setResult(value)
        } catch (failure) {
          setNotice({ tone: 'error', text: fill(t('testsRunFailed'), { message: messageOf(failure) }) })
        } finally {
          setBusy(false)
        }
      }

      const loadReports = async () => {
        setNotice(null)
        try {
          const value = await STORE.tests('results', { projectDir: projectDir.trim() })
          if (value?.ok !== true) {
            setReports(null)
            setNotice({ tone: 'error', text: fill(t('testsResultsFailed'), { message: firstString(value?.message, '读取报告失败。') }) })
            return
          }
          setReports(Array.isArray(value.files) ? value.files : [])
        } catch (failure) {
          setNotice({ tone: 'error', text: fill(t('testsResultsFailed'), { message: messageOf(failure) }) })
        }
      }

      const runAm = async () => {
        if (amSerial === '' || amPkg.trim() === '') return
        setAmBusy(true)
        setAmNotice(null)
        try {
          const body = { serial: amSerial, package: amPkg.trim() }
          if (amRunner.trim() !== '') body.runner = amRunner.trim()
          if (filter.trim() !== '') body.filter = filter.trim()
          const value = await STORE.tests('am', body)
          if (value?.ok !== true) {
            setAmResult(null)
            setAmNotice({ tone: 'error', text: fill(t('testsAmFailed'), { message: firstString(value?.message, '仪器测试没有跑起来。') }) })
            return
          }
          setAmResult(value)
        } catch (failure) {
          setAmNotice({ tone: 'error', text: fill(t('testsAmFailed'), { message: messageOf(failure) }) })
        } finally {
          setAmBusy(false)
        }
      }

      const summary = result?.summary ?? null
      const cases = Array.isArray(result?.results) ? result.results : []
      const files = Array.isArray(result?.files) ? result.files : (reports ?? [])
      const duration = Number.isFinite(summary?.durationMs) ? summary.durationMs : Number(result?.durationMs)
      const outputText = typeof result?.output === 'string' ? result.output : ''
      const outputTail = outputText === ''
        ? ''
        : outputText.split('\n').slice(-40).join('\n')

      return h('div', { className: 'daf-tests' },
        h('section', { className: 'daf-card daf-tests-run' },
          h('div', { className: 'daf-tests-controls' },
            h('label', { className: 'daf-field daf-grow' },
              h('span', { className: 'daf-field-title' }, t('testsProject')),
              h('input', {
                className: 'daf-input daf-input-mono',
                type: 'text',
                value: projectDir,
                placeholder: t('testsProjectPlaceholder'),
                'aria-label': t('testsProject'),
                spellCheck: false,
                onChange: event => { setProjectDir(event.target.value) },
              }),
            ),
            h('label', { className: 'daf-field daf-field-narrow' },
              h('span', { className: 'daf-field-title' }, t('testsMode')),
              h('select', {
                className: 'daf-select',
                value: mode,
                'aria-label': t('testsMode'),
                disabled: busy,
                onChange: event => { setMode(event.target.value) },
              },
                h('option', { value: 'unit' }, t('testsUnit')),
                h('option', { value: 'instrumented' }, t('testsInstrumented')),
              ),
            ),
            h('label', { className: 'daf-field daf-grow' },
              h('span', { className: 'daf-field-title' }, t('testsFilter')),
              h('input', {
                className: 'daf-input daf-input-mono',
                type: 'text',
                value: filter,
                placeholder: 'com.example.CalcTest.adds',
                'aria-label': t('testsFilter'),
                spellCheck: false,
                onChange: event => { setFilter(event.target.value) },
              }),
            ),
            h('button', {
              type: 'button',
              className: 'daf-button daf-button-primary',
              disabled: busy,
              onClick: () => { void run() },
            }, busy ? t('testsRunning') : t('testsRun')),
            h('button', {
              type: 'button',
              className: 'daf-button',
              disabled: busy,
              title: t('testsReportsHint'),
              onClick: () => { void loadReports() },
            }, t('testsReports')),
          ),
          h('p', { className: 'daf-field-hint' }, t('testsHint')),
          notice === null ? null : h(Notice, { tone: notice.tone }, notice.text),
        ),

        result === null && reports === null
          ? h(EmptyState, { title: t('testsEmptyTitle'), body: t('testsEmptyBody') })
          : null,

        result === null ? null : h('section', { className: 'daf-card daf-tests-result' },
          h('div', { className: 'daf-pills' },
            h(CountPill, { label: t('testsTotal'), value: summary?.total ?? 0 }),
            h(CountPill, { label: t('testsPassed'), value: summary?.passed ?? 0, tone: 'ok' }),
            h(CountPill, { label: t('testsFailed'), value: summary?.failed ?? 0, tone: 'bad' }),
            h(CountPill, { label: t('testsSkipped'), value: summary?.skipped ?? 0, tone: 'warn' }),
            Number.isFinite(duration)
              ? h('span', { className: 'daf-tests-duration' }, fill(t('testsDuration'), { seconds: (duration / 1000).toFixed(1) }))
              : null,
            h('span', { className: 'daf-tests-mode' }, mode === 'unit' ? t('testsUnit') : t('testsInstrumented')),
          ),
          typeof result.message === 'string' && result.message !== ''
            ? h('p', { className: 'daf-muted' }, result.message)
            : null,
          cases.length === 0
            ? h('p', { className: 'daf-muted' }, t('testsNoCases'))
            : h('ul', { className: 'daf-cases' },
                cases.map((entry, index) => {
                  const failed = entry.status === 'failed'
                  const open = openCase === index
                  return h('li', { key: `${entry.classname ?? ''}.${entry.name ?? index}-${index}`, className: 'daf-case', 'data-tone': caseTone(entry.status) },
                    h('button', {
                      type: 'button',
                      className: 'daf-case-main',
                      'aria-expanded': open ? 'true' : 'false',
                      disabled: !failed,
                      onClick: () => { setOpenCase(open ? -1 : index) },
                    },
                      h('span', { className: 'daf-case-dot', 'aria-hidden': 'true' }),
                      h('span', { className: 'daf-case-name' }, entry.name ?? '(unnamed)'),
                      h('span', { className: 'daf-case-class' }, entry.classname ?? entry.suite ?? ''),
                      h('span', { className: 'daf-case-time' }, Number.isFinite(entry.timeSec) ? `${Number(entry.timeSec).toFixed(2)} s` : ''),
                      failed ? h('span', { className: 'daf-case-chevron', 'aria-hidden': 'true' }, open ? '▾' : '▸') : null,
                    ),
                    open
                      ? h('div', { className: 'daf-case-detail' },
                          h('p', { className: 'daf-case-message' }, entry.failureMessage ?? t('testsNoMessage')),
                          entry.file
                            ? h('p', { className: 'daf-case-where' }, `${entry.file}${Number.isFinite(entry.line) ? `:${entry.line}` : ''}`)
                            : null,
                        )
                      : null,
                  )
                }),
              ),
          outputText === ''
            ? null
            : h('div', { className: 'daf-tests-output' },
                h('button', {
                  type: 'button',
                  className: 'daf-link',
                  'aria-expanded': showOutput ? 'true' : 'false',
                  onClick: () => { setShowOutput(value => !value) },
                }, showOutput ? t('testsHideOutput') : fill(t('testsShowOutput'), { lines: Math.min(40, outputText.split('\n').length) })),
                showOutput ? h('pre', { className: 'daf-log' }, clipText(outputTail, TEXT_MAX_CHARS)) : null,
              ),
          files.length === 0
            ? h('p', { className: 'daf-muted' }, t('testsNoReports'))
            : h('ul', { className: 'daf-reports' },
                files.map(entry => h('li', { key: entry.relative ?? entry.name ?? String(Math.random()), className: 'daf-report' },
                  h('span', { className: 'daf-report-name' }, entry.relative ?? entry.name ?? ''),
                  entry.kind ? h('span', { className: 'daf-tc-tag', 'data-tone': 'plain' }, entry.kind) : null,
                  Number.isFinite(entry.cases) ? h('span', { className: 'daf-tc-tag', 'data-tone': 'plain' }, fill(t('testsCaseCount'), { count: entry.cases })) : null,
                  bytesText(entry.bytes) === '' ? null : h('span', { className: 'daf-muted' }, bytesText(entry.bytes)),
                )),
              ),
        ),

        h('section', { className: 'daf-card daf-tests-am' },
          h('h2', { className: 'daf-card-title' }, t('testsAm')),
          h('p', { className: 'daf-field-hint' }, t('testsAmHint')),
          h('div', { className: 'daf-tests-controls' },
            h('label', { className: 'daf-field' },
              h('span', { className: 'daf-field-title' }, t('perfDevice')),
              h('select', {
                className: 'daf-select',
                value: amDevice?.id ?? '',
                'aria-label': t('testsAmDevice'),
                onChange: event => { setAmDeviceId(event.target.value) },
              },
                devices.map(entry => h('option', { key: entry.id, value: entry.id }, `${entry.name ?? entry.serial ?? entry.id}${entry.serial ? ` · ${entry.serial}` : ''}`)),
              ),
            ),
            h('label', { className: 'daf-field daf-grow' },
              h('span', { className: 'daf-field-title' }, t('testsPackage')),
              h('input', {
                className: 'daf-input daf-input-mono',
                type: 'text',
                value: amPkg,
                placeholder: 'com.example.app.test',
                'aria-label': t('testsPackage'),
                spellCheck: false,
                onChange: event => { setAmPkg(event.target.value) },
              }),
            ),
            h('label', { className: 'daf-field daf-grow' },
              h('span', { className: 'daf-field-title' }, t('testsRunner')),
              h('input', {
                className: 'daf-input daf-input-mono',
                type: 'text',
                value: amRunner,
                'aria-label': t('testsRunner'),
                spellCheck: false,
                onChange: event => { setAmRunner(event.target.value) },
              }),
            ),
            h('button', {
              type: 'button',
              className: 'daf-button daf-button-primary',
              disabled: amBusy || amSerial === '' || amPkg.trim() === '',
              title: amSerial === '' ? t('perfNoDeviceBody') : t('testsAmRun'),
              onClick: () => { void runAm() },
            }, amBusy ? t('testsRunning') : t('testsAmRun')),
          ),
          amNotice === null ? null : h(Notice, { tone: amNotice.tone }, amNotice.text),
          amResult === null
            ? h('p', { className: 'daf-muted' }, t('testsAmEmpty'))
            : h('div', { className: 'daf-am-result' },
                h('div', { className: 'daf-pills' },
                  h(CountPill, { label: t('testsTotal'), value: amResult.tests ?? 0 }),
                  h(CountPill, { label: t('testsFailed'), value: amResult.failures ?? 0, tone: 'bad' }),
                  h(CountPill, { label: t('testsSkipped'), value: amResult.ignored ?? 0, tone: 'warn' }),
                ),
                typeof amResult.message === 'string' && amResult.message !== ''
                  ? h('p', { className: 'daf-muted' }, amResult.message)
                  : null,
                typeof amResult.output === 'string' && amResult.output !== ''
                  ? h('pre', { className: 'daf-log' }, clipText(amResult.output, TEXT_MAX_CHARS))
                  : null,
              ),
        ),
      )
    }

    // -------------------------------------------------------------- perf tab

    /** `12.3%`, or an em dash when the Host had nothing to report. */
    const fmtPercent = value => (Number.isFinite(Number(value)) && value !== null ? `${Number(value).toFixed(1)}%` : '—')
    /** KB → `123.4 MB`. */
    const fmtMb = kb => (Number.isFinite(Number(kb)) && kb !== null ? `${(Number(kb) / 1024).toFixed(1)} MB` : '—')
    /** Frame rate keeps no decimals. */
    const fmtFps = value => (Number.isFinite(Number(value)) && value !== null ? String(Math.round(Number(value))) : '—')
    /** Milliseconds for jank percentiles. */
    const fmtMs = value => (Number.isFinite(Number(value)) && value !== null ? `${Math.round(Number(value))} ms` : '—')
    /** The three load averages, two decimals each. */
    const fmtLoad = list => (Array.isArray(list) && list.length > 0
      ? list.slice(0, 3).map(value => (Number.isFinite(Number(value)) ? Number(value).toFixed(2) : '—')).join(' / ')
      : '—')

    /**
     * One inline sparkline: a polyline over a soft area, scaled to the tile by
     * `preserveAspectRatio="none"`. The padded range keeps a flat series visible
     * instead of collapsing it onto the bottom edge.
     */
    function Sparkline(props) {
      const { title, values, format, emptyLabel, labels } = props
      const list = Array.isArray(values) ? values.map(Number).filter(Number.isFinite) : []
      const head = h('div', { className: 'daf-spark-head' },
        h('span', { className: 'daf-spark-title' }, title),
        list.length === 0 ? null : h('span', { className: 'daf-spark-range' }, `${format(Math.min(...list))} – ${format(Math.max(...list))}`),
      )
      if (list.length === 0) {
        return h('div', { className: 'daf-spark' }, head, h('p', { className: 'daf-spark-empty' }, emptyLabel))
      }
      const low = Math.min(...list)
      const high = Math.max(...list)
      const pad = (high - low) * 0.15 || Math.max(1, Math.abs(high) * 0.1)
      const floor = low - pad
      const ceiling = high + pad
      const width = 100
      const height = 32
      const x = index => (list.length === 1 ? width / 2 : (index / (list.length - 1)) * width)
      const y = value => height - ((value - floor) / (ceiling - floor)) * height
      const line = list.map((value, index) => `${x(index).toFixed(2)},${y(value).toFixed(2)}`).join(' ')
      const average = list.reduce((sum, value) => sum + value, 0) / list.length
      return h('div', { className: 'daf-spark' },
        head,
        h('svg', {
          className: 'daf-spark-svg',
          viewBox: `0 0 ${width} ${height}`,
          preserveAspectRatio: 'none',
          role: 'img',
          'aria-label': title,
        },
          h('polygon', { className: 'daf-spark-area', points: `0,${height} ${line} ${width},${height}` }),
          h('polyline', { className: 'daf-spark-line', points: line }),
        ),
        h('div', { className: 'daf-spark-foot' },
          h('span', null, `${labels.min} ${format(low)}`),
          h('span', null, `${labels.avg} ${format(average)}`),
          h('span', null, `${labels.max} ${format(high)}`),
        ),
      )
    }

    /** Spreadsheet-style table used by the summary and the comparison. */
    function PerfTable(props) {
      const { head, rows } = props
      return h('div', { className: 'daf-table-wrap' },
        h('table', { className: 'daf-table' },
          h('thead', null, h('tr', null, head.map(cell => h('th', { key: cell }, cell)))),
          h('tbody', null, rows.map((row, index) => h('tr', { key: `row-${index}` },
            row.map((cell, column) => h(column === 0 ? 'th' : 'td', { key: `cell-${column}`, scope: column === 0 ? 'row' : undefined }, cell)),
          ))),
        ),
      )
    }

    /**
     * The performance tab: snapshot, continuous monitoring with live curves,
     * session history with comparison, and a Perfetto trace.
     * @param {{ t: Function, frame: any, initialDeviceId?: string }} props
     */
    function PerfTab(props) {
      const { t, frame, initialDeviceId } = props
      const devices = Array.isArray(frame?.devices) ? frame.devices : []
      const runningDevices = devices.filter(device => device.status === 'running')
      const [deviceId, setDeviceId] = React.useState(typeof initialDeviceId === 'string' ? initialDeviceId : '')
      const [pkg, setPkg] = React.useState('')
      const [snapshot, setSnapshot] = React.useState(null)
      const [snapshotBusy, setSnapshotBusy] = React.useState(false)
      const [snapshotError, setSnapshotError] = React.useState(null)
      const [intervalMs, setIntervalMs] = React.useState('1000')
      const [durationMs, setDurationMs] = React.useState('0')
      const [session, setSession] = React.useState(null)
      const [live, setLive] = React.useState(null)
      const [summary, setSummary] = React.useState(null)
      const [monitorBusy, setMonitorBusy] = React.useState(false)
      const [monitorError, setMonitorError] = React.useState(null)
      const [sessions, setSessions] = React.useState(null)
      const [sessionsError, setSessionsError] = React.useState(null)
      const [reportId, setReportId] = React.useState(null)
      const [report, setReport] = React.useState(null)
      const [reportBusy, setReportBusy] = React.useState(null)
      const [baseId, setBaseId] = React.useState('')
      const [targetId, setTargetId] = React.useState('')
      const [comparison, setComparison] = React.useState(null)
      const [compareBusy, setCompareBusy] = React.useState(false)
      const [traceSeconds, setTraceSeconds] = React.useState('10')
      const [trace, setTrace] = React.useState(null)
      const [traceBusy, setTraceBusy] = React.useState(false)
      const [notice, setNotice] = React.useState(null)
      const [currentBusy, setCurrentBusy] = React.useState(false)
      const alive = React.useRef(true)

      React.useEffect(() => {
        alive.current = true
        return () => { alive.current = false }
      }, [])

      // Default to the first running device until the user picks another one.
      const effectiveDeviceId = runningDevices.some(device => device.id === deviceId)
        ? deviceId
        : (runningDevices[0]?.id ?? '')
      const device = runningDevices.find(candidate => candidate.id === effectiveDeviceId) ?? null
      const serial = typeof device?.serial === 'string' ? device.serial : ''

      const loadSessions = async () => {
        try {
          const value = await STORE.perf('sessions')
          if (alive.current) {
            setSessions(Array.isArray(value.sessions) ? value.sessions : [])
            setSessionsError(null)
          }
        } catch (failure) {
          if (alive.current) setSessionsError(messageOf(failure))
        }
      }

      React.useEffect(() => {
        void loadSessions()
      }, [])

      // Live curves: poll the partial report while a session is open. Failures
      // before the first sample are expected and stay silent.
      React.useEffect(() => {
        if (session === null) return undefined
        let cancelled = false
        const tick = async () => {
          try {
            const value = await STORE.perf('report', { sessionId: session.sessionId })
            if (cancelled) return
            setLive(value)
            setMonitorError(null)
          } catch (failure) {
            if (cancelled) return
            if (live !== null) setMonitorError(messageOf(failure))
          }
        }
        void tick()
        const timer = setInterval(() => { void tick() }, 1500)
        return () => {
          cancelled = true
          clearInterval(timer)
        }
      }, [session])

      const now = useNow(session !== null, 1000)

      const runSnapshot = async () => {
        if (device === null) return
        setSnapshotBusy(true)
        setSnapshotError(null)
        try {
          const value = await STORE.perf('snapshot', {
            serial,
            ...(pkg.trim() === '' ? {} : { package: pkg.trim() }),
          })
          if (alive.current) setSnapshot(value)
        } catch (failure) {
          if (alive.current) setSnapshotError(messageOf(failure))
        } finally {
          if (alive.current) setSnapshotBusy(false)
        }
      }

      const fillCurrentApp = async () => {
        if (device === null) return
        setCurrentBusy(true)
        setNotice(null)
        try {
          const value = await STORE.device(device.id, 'current')
          const name = firstString(value?.package, firstString(value?.focus).split('/')[0])
          if (!alive.current) return
          if (name === '') setNotice({ tone: 'error', text: t('perfCurrentAppNone') })
          else setPkg(name)
        } catch (failure) {
          if (alive.current) setNotice({ tone: 'error', text: fill(t('perfActionFailed'), { message: messageOf(failure) }) })
        } finally {
          if (alive.current) setCurrentBusy(false)
        }
      }

      const startMonitor = async () => {
        if (device === null) return
        setMonitorBusy(true)
        setMonitorError(null)
        setSummary(null)
        setLive(null)
        try {
          const value = await STORE.perf('monitor-start', {
            serial,
            ...(pkg.trim() === '' ? {} : { package: pkg.trim() }),
            intervalMs: Number(intervalMs),
            durationMs: Number(durationMs),
          })
          if (!alive.current) return
          setSession({
            sessionId: typeof value?.sessionId === 'string' ? value.sessionId : '',
            taskId: value?.taskId,
            startedAt: Date.now(),
          })
          setNotice({
            tone: 'ok',
            text: typeof value?.message === 'string' && value.message !== '' ? value.message : t('perfMonitorStarted'),
          })
          void loadSessions()
        } catch (failure) {
          if (alive.current) setMonitorError(messageOf(failure))
        } finally {
          if (alive.current) setMonitorBusy(false)
        }
      }

      const stopMonitor = async () => {
        if (session === null) return
        setMonitorBusy(true)
        setMonitorError(null)
        try {
          const value = await STORE.perf('monitor-stop', { sessionId: session.sessionId })
          let result = null
          try {
            result = await STORE.perf('report', { sessionId: session.sessionId })
          } catch {
            result = null
          }
          if (!alive.current) return
          setSession(null)
          // Keep the last report: the curves stay on screen as the record of
          // the run, with the summary table underneath.
          setSummary(result)
          setNotice({
            tone: 'ok',
            text: fill(t('perfStopped'), { count: Number(value?.sampleCount) || Number(result?.summary?.count) || 0 }),
          })
          void loadSessions()
        } catch (failure) {
          if (alive.current) setMonitorError(messageOf(failure))
        } finally {
          if (alive.current) setMonitorBusy(false)
        }
      }

      const loadReport = async entry => {
        setReportId(entry.id)
        setReport(null)
        setReportBusy(entry.id)
        setNotice(null)
        try {
          const value = await STORE.perf('report', { sessionId: entry.id })
          if (alive.current) setReport(value)
        } catch (failure) {
          if (alive.current) setNotice({ tone: 'error', text: fill(t('perfReportFailed'), { message: messageOf(failure) }) })
        } finally {
          if (alive.current) setReportBusy(null)
        }
      }

      const stopSession = async entry => {
        setNotice(null)
        try {
          await STORE.perf('monitor-stop', { sessionId: entry.id })
          await loadSessions()
          if (alive.current) setNotice({ tone: 'ok', text: t('perfSessionStopped') })
        } catch (failure) {
          if (alive.current) setNotice({ tone: 'error', text: fill(t('perfActionFailed'), { message: messageOf(failure) }) })
        }
      }

      const compare = async () => {
        if (baseId === '' || targetId === '' || baseId === targetId) return
        setCompareBusy(true)
        setComparison(null)
        setNotice(null)
        try {
          const value = await STORE.perf('compare', { baseId, targetId })
          if (alive.current) setComparison(value)
        } catch (failure) {
          if (alive.current) setNotice({ tone: 'error', text: fill(t('perfCompareFailed'), { message: messageOf(failure) }) })
        } finally {
          if (alive.current) setCompareBusy(false)
        }
      }

      const runTrace = async () => {
        if (device === null) return
        setTraceBusy(true)
        setTrace(null)
        setNotice(null)
        try {
          const value = await STORE.perf('trace', {
            serial,
            seconds: Number(traceSeconds),
            ...(pkg.trim() === '' ? {} : { package: pkg.trim() }),
          })
          if (alive.current) setTrace(value)
        } catch (failure) {
          if (alive.current) setNotice({ tone: 'error', text: fill(t('perfTraceFailed'), { message: messageOf(failure) }) })
        } finally {
          if (alive.current) setTraceBusy(false)
        }
      }

      const tile = (label, value, hint) => h('div', { className: 'daf-tile' },
        h('span', { className: 'daf-tile-label' }, label),
        h('span', { className: 'daf-tile-value' }, value),
        hint === undefined || hint === null || hint === '' ? null : h('span', { className: 'daf-tile-hint' }, hint),
      )

      const deviceLabel = entry => `${entry.name ?? entry.serial ?? entry.id}${entry.serial ? ` · ${entry.serial}` : ''}`

      // `report` carries the samples as a sibling of the summary.
      const liveSamples = Array.isArray(live?.samples) ? live.samples : []
      const cpuSeries = liveSamples.map(sample => Number(sample.cpuPercentApp))
      const pssSeries = liveSamples.map(sample => Number(sample.pssKbApp) / 1024)
      const fpsSeries = liveSamples.map(sample => Number(sample.recentFps))
      const sparkLabels = { min: t('perfMin'), avg: t('perfAvg'), max: t('perfMax') }
      const elapsedMs = session === null ? 0 : Math.max(0, now - (session.startedAt ?? now))
      const liveCount = Number(live?.summary?.count) || liveSamples.length

      const header = h(React.Fragment, null,
        h('div', { className: 'daf-perf-block' },
          h('h2', { className: 'daf-card-title' }, t('perfDeviceApp')),
          h('div', { className: 'daf-perf-device' },
            h('label', { className: 'daf-field' },
              h('span', { className: 'daf-field-title' }, t('perfDevice')),
              h('select', {
                className: 'daf-select',
                value: effectiveDeviceId,
                'aria-label': t('perfDevice'),
                onChange: event => { setDeviceId(event.target.value) },
              },
                runningDevices.map(entry => h('option', { key: entry.id, value: entry.id }, deviceLabel(entry))),
              ),
            ),
            h('label', { className: 'daf-field' },
              h('span', { className: 'daf-field-title' }, t('perfPackage')),
              h('div', { className: 'daf-perf-pkgrow' },
                h('input', {
                  className: 'daf-input daf-input-mono',
                  type: 'text',
                  value: pkg,
                  placeholder: t('perfPackagePlaceholder'),
                  'aria-label': t('perfPackage'),
                  spellCheck: false,
                  onChange: event => { setPkg(event.target.value) },
                }),
                h('button', {
                  type: 'button',
                  className: 'daf-button',
                  disabled: currentBusy,
                  title: t('perfCurrentAppHint'),
                  onClick: () => { void fillCurrentApp() },
                }, currentBusy ? t('perfCurrentAppBusy') : t('perfCurrentApp')),
                h('button', {
                  type: 'button',
                  className: 'daf-button',
                  disabled: pkg === '',
                  onClick: () => { setPkg('') },
                }, t('perfClear')),
              ),
            ),
          ),
          pkg.trim() === '' ? h('p', { className: 'daf-field-hint' }, t('perfNoPackageHint')) : null,
        ),
      )

      if (runningDevices.length === 0) {
        return h('div', { className: 'daf-perf' },
          h(EmptyState, { title: t('perfNoDeviceTitle'), body: t('perfNoDeviceBody') }),
        )
      }

      return h('div', { className: 'daf-perf' },
        header,
        notice === null ? null : h(Notice, { tone: notice.tone }, notice.text),

        // 1. snapshot
        h('section', { className: 'daf-perf-block', 'aria-label': t('perfSnapshot') },
          h('div', { className: 'daf-perf-block-head' },
            h('h2', { className: 'daf-card-title' }, t('perfSnapshot')),
            h('button', {
              type: 'button',
              className: 'daf-button daf-button-primary',
              disabled: snapshotBusy,
              onClick: () => { void runSnapshot() },
            }, snapshotBusy ? t('perfSnapshotBusy') : t('perfSnapshotButton')),
          ),
          snapshotError === null ? null : h(Notice, { tone: 'error' }, fill(t('perfSnapshotFailed'), { message: snapshotError })),
          snapshot === null
            ? h('p', { className: 'daf-muted' }, t('perfSnapshotHint'))
            : h(React.Fragment, null,
                h('p', { className: 'daf-perf-meta' },
                  [
                    snapshot.package ? `${t('perfPackage')}: ${snapshot.package}` : t('perfSystemOnly'),
                    Number.isFinite(snapshot.pid) ? `pid ${snapshot.pid}` : '',
                    Number.isFinite(snapshot.at) ? clockOf(snapshot.at) : '',
                  ].filter(part => part !== '').join(' · ')),
                h('div', { className: 'daf-tiles' },
                  tile(t('perfCpu'), fmtPercent(snapshot.app?.cpuPercent)),
                  tile(t('perfPss'), fmtMb(snapshot.app?.pssKb)),
                  tile(t('perfRss'), fmtMb(snapshot.app?.rssKb)),
                  tile(t('perfJavaHeap'), fmtMb(snapshot.app?.javaHeapKb)),
                  tile(t('perfNativeHeap'), fmtMb(snapshot.app?.nativeHeapKb)),
                  tile(t('perfJank'), fmtPercent(snapshot.gfx?.jankPercent),
                    Number.isFinite(snapshot.gfx?.p50)
                      ? `p50 ${fmtMs(snapshot.gfx.p50)} · p90 ${fmtMs(snapshot.gfx.p90)} · p95 ${fmtMs(snapshot.gfx.p95)} · p99 ${fmtMs(snapshot.gfx.p99)}`
                      : ''),
                  tile(t('perfFps'), fmtFps(snapshot.fps?.recentFps),
                    Number.isFinite(snapshot.fps?.frameCount) ? `${snapshot.fps.frameCount} / ${Math.round((snapshot.fps.spanMs ?? 0) / 1000)} s` : ''),
                  tile(t('perfLoad'), fmtLoad(snapshot.system?.loadAvg)),
                  tile(t('perfFreeMem'), fmtMb(snapshot.system?.freeMemKb),
                    Number.isFinite(snapshot.system?.totalMemKb) ? `/ ${fmtMb(snapshot.system.totalMemKb)}` : ''),
                  tile(t('perfThermal'), snapshot.thermalAvailable === false
                    ? t('perfUnavailable')
                    : firstString(snapshot.thermal?.statusLabel, snapshot.thermal?.status) || '—'),
                  tile(t('perfBattery'), Number.isFinite(snapshot.battery?.level) ? `${snapshot.battery.level}%` : '—',
                    [
                      Number.isFinite(snapshot.battery?.temperatureC) ? `${snapshot.battery.temperatureC.toFixed(1)} °C` : '',
                      snapshot.battery?.charging === true ? t('perfCharging') : (snapshot.battery?.charging === false ? t('perfDischarging') : ''),
                    ].filter(part => part !== '').join(' · ')),
                  tile(t('perfDataFree'), fmtMb(snapshot.system?.dataFreeKb),
                    Number.isFinite(snapshot.system?.dataTotalKb) ? `/ ${fmtMb(snapshot.system.dataTotalKb)}` : ''),
                ),
                Array.isArray(snapshot.notes) && snapshot.notes.length > 0
                  ? h('ul', { className: 'daf-perf-notes' },
                      snapshot.notes.map((note, index) => h('li', { key: `note-${index}` }, String(note))),
                    )
                  : null,
              ),
        ),

        // 2. continuous monitoring
        h('section', { className: 'daf-perf-block', 'aria-label': t('perfMonitor') },
          h('div', { className: 'daf-perf-block-head' },
            h('h2', { className: 'daf-card-title' }, t('perfMonitor')),
            session === null
              ? h('button', {
                  type: 'button',
                  className: 'daf-button daf-button-primary',
                  disabled: monitorBusy,
                  onClick: () => { void startMonitor() },
                }, monitorBusy ? t('perfStarting') : t('perfStart'))
              : h('button', {
                  type: 'button',
                  className: 'daf-button daf-button-primary',
                  disabled: monitorBusy,
                  onClick: () => { void stopMonitor() },
                }, monitorBusy ? t('perfStopping') : t('perfStop')),
          ),
          h('div', { className: 'daf-perf-controls' },
            h('label', { className: 'daf-field daf-field-narrow' },
              h('span', { className: 'daf-field-title' }, t('perfInterval')),
              h('select', {
                className: 'daf-select',
                value: intervalMs,
                'aria-label': t('perfInterval'),
                disabled: session !== null,
                onChange: event => { setIntervalMs(event.target.value) },
              },
                h('option', { value: '500' }, '500 ms'),
                h('option', { value: '1000' }, '1 s'),
                h('option', { value: '2000' }, '2 s'),
              ),
            ),
            h('label', { className: 'daf-field daf-field-narrow' },
              h('span', { className: 'daf-field-title' }, t('perfDuration')),
              h('select', {
                className: 'daf-select',
                value: durationMs,
                'aria-label': t('perfDuration'),
                disabled: session !== null,
                onChange: event => { setDurationMs(event.target.value) },
              },
                h('option', { value: '0' }, t('perfManual')),
                h('option', { value: '30000' }, t('perf30s')),
                h('option', { value: '60000' }, t('perf1m')),
                h('option', { value: '300000' }, t('perf5m')),
              ),
            ),
            session === null
              ? null
              : h('p', { className: 'daf-perf-live' },
                  `${t('perfLive')} · ${fill(t('perfSamples'), { count: liveCount })} · ${Math.round(elapsedMs / 1000)} s`),
          ),
          monitorError === null ? null : h(Notice, { tone: 'error' }, fill(t('perfMonitorFailed'), { message: monitorError })),
          liveSamples.length === 0
            ? (session === null ? null : h('p', { className: 'daf-muted' }, t('perfWaitingSample')))
            : h('div', { className: 'daf-sparks' },
                h(Sparkline, { title: t('perfCpu'), values: cpuSeries, format: fmtPercent, emptyLabel: t('perfWaitingSample'), labels: sparkLabels }),
                h(Sparkline, { title: t('perfPss'), values: pssSeries, format: value => `${value.toFixed(1)} MB`, emptyLabel: t('perfWaitingSample'), labels: sparkLabels }),
                h(Sparkline, { title: t('perfFps'), values: fpsSeries, format: fmtFps, emptyLabel: t('perfWaitingSample'), labels: sparkLabels }),
              ),
          summary === null ? null : summaryView(t, summary),
        ),

        // 3. sessions + compare
        h('section', { className: 'daf-perf-block', 'aria-label': t('perfSessions') },
          h('div', { className: 'daf-perf-block-head' },
            h('h2', { className: 'daf-card-title' }, t('perfSessions')),
            h('button', { type: 'button', className: 'daf-button', onClick: () => { void loadSessions() } }, t('refresh')),
          ),
          sessionsError === null ? null : h(Notice, { tone: 'error' }, fill(t('perfSessionsFailed'), { message: sessionsError })),
          sessions === null
            ? h('p', { className: 'daf-muted' }, t('loading'))
            : (sessions.length === 0
                ? h('p', { className: 'daf-muted' }, t('perfNoSessions'))
                : h('ul', { className: 'daf-perf-sessions' },
                    sessions.map(entry => h('li', { key: entry.id, className: 'daf-perf-session' },
                      h('div', { className: 'daf-perf-session-main' },
                        h('div', { className: 'daf-perf-session-head' },
                          h('span', { className: 'daf-perf-session-title' }, entry.title ?? entry.id),
                          h('span', {
                            className: 'daf-tc-tag',
                            'data-tone': entry.status === 'running' ? 'in-use' : 'plain',
                          }, entry.status === 'running' ? t('perfRunning') : t('perfStoppedTag')),
                          h('span', { className: 'daf-tc-tag', 'data-tone': 'plain' }, fill(t('perfSamples'), { count: entry.sampleCount ?? 0 })),
                        ),
                        h('p', { className: 'daf-tc-path', title: entry.package ?? '' },
                          [entry.package ?? t('perfSystemOnly'), Number.isFinite(entry.startedAt) ? clockOf(entry.startedAt) : '']
                            .filter(part => part !== '').join(' · ')),
                      ),
                      h('div', { className: 'daf-perf-session-actions' },
                        h('button', {
                          type: 'button',
                          className: 'daf-button',
                          disabled: reportBusy === entry.id,
                          onClick: () => { void loadReport(entry) },
                        }, reportBusy === entry.id ? t('loading') : t('perfReport')),
                        entry.status === 'running'
                          ? h('button', { type: 'button', className: 'daf-button', onClick: () => { void stopSession(entry) } }, t('perfStop'))
                          : null,
                      ),
                      reportId === entry.id && report !== null
                        ? h('div', { className: 'daf-perf-report' }, summaryView(t, report))
                        : null,
                    )),
                  )),
          h('div', { className: 'daf-perf-compare' },
            h('h3', { className: 'daf-perf-subtitle' }, t('perfCompare')),
            h('div', { className: 'daf-perf-compare-row' },
              h('label', { className: 'daf-field' },
                h('span', { className: 'daf-field-title' }, t('perfBase')),
                h('select', {
                  className: 'daf-select',
                  value: baseId,
                  'aria-label': t('perfBase'),
                  onChange: event => { setBaseId(event.target.value) },
                },
                  h('option', { value: '' }, t('perfPickSession')),
                  (sessions ?? []).map(entry => h('option', { key: entry.id, value: entry.id }, entry.title ?? entry.id)),
                ),
              ),
              h('label', { className: 'daf-field' },
                h('span', { className: 'daf-field-title' }, t('perfTarget')),
                h('select', {
                  className: 'daf-select',
                  value: targetId,
                  'aria-label': t('perfTarget'),
                  onChange: event => { setTargetId(event.target.value) },
                },
                  h('option', { value: '' }, t('perfPickSession')),
                  (sessions ?? []).map(entry => h('option', { key: entry.id, value: entry.id }, entry.title ?? entry.id)),
                ),
              ),
              h('button', {
                type: 'button',
                className: 'daf-button',
                disabled: compareBusy || baseId === '' || targetId === '' || baseId === targetId,
                title: baseId === targetId ? t('perfCompareNeedsTwo') : undefined,
                onClick: () => { void compare() },
              }, compareBusy ? t('loading') : t('perfCompareRun')),
            ),
            comparison === null ? null : comparisonView(t, comparison),
          ),
        ),

        // 4. Perfetto
        h('section', { className: 'daf-perf-block', 'aria-label': t('perfTrace') },
          h('div', { className: 'daf-perf-block-head' },
            h('h2', { className: 'daf-card-title' }, t('perfTrace')),
            h('button', {
              type: 'button',
              className: 'daf-button daf-button-primary',
              disabled: traceBusy,
              onClick: () => { void runTrace() },
            }, traceBusy ? t('perfTraceBusy') : t('perfTraceButton')),
          ),
          h('div', { className: 'daf-perf-controls' },
            h('label', { className: 'daf-field daf-field-narrow' },
              h('span', { className: 'daf-field-title' }, t('perfSeconds')),
              h('select', {
                className: 'daf-select',
                value: traceSeconds,
                'aria-label': t('perfSeconds'),
                onChange: event => { setTraceSeconds(event.target.value) },
              },
                h('option', { value: '3' }, '3 s'),
                h('option', { value: '10' }, '10 s'),
                h('option', { value: '30' }, '30 s'),
              ),
            ),
          ),
          trace === null
            ? h('p', { className: 'daf-muted' }, t('perfTraceHint'))
            : h('div', { className: 'daf-perf-trace' },
                h('code', { className: 'daf-perf-csv-path', title: trace.path ?? '' }, trace.path ?? ''),
                h('span', { className: 'daf-muted' }, bytesText(trace.bytes)),
                h('p', { className: 'daf-muted' }, t('perfTraceOpen')),
              ),
          h('p', { className: 'daf-field-hint' }, t('perfTraceSaved')),
        ),
      )
    }

    /** Summary block shared by the monitor result and a session report. */
    function summaryView(t, report) {
      // `report` answers `{summary, csvPath, …}`; `compare` hands over the two
      // summaries directly, so accept both shapes.
      const summary = report?.summary
        ?? (report !== null && typeof report === 'object' && (report.cpu !== undefined || report.count !== undefined) ? report : null)
      if (summary === null) return null
      const rows = [
        [t('perfCpu'), fmtPercent(summary.cpu?.avg), fmtPercent(summary.cpu?.p95), fmtPercent(summary.cpu?.max)],
        [t('perfPss'), fmtMb(summary.pss?.avg), fmtMb(summary.pss?.p95), fmtMb(summary.pss?.max)],
        [t('perfFps'), fmtFps(summary.fps?.avg), '—', `${fmtFps(summary.fps?.min)} (${t('perfMin')})`],
        [t('perfJank'), fmtPercent(summary.jank?.avg), '—', fmtPercent(summary.jank?.max)],
        [t('perfThermalChanges'), String(summary.thermalChanges ?? 0), '—', '—'],
      ]
      return h(React.Fragment, null,
        h(PerfTable, { head: [t('perfMetric'), t('perfAvg'), t('perfP95'), t('perfMax')], rows }),
        h('p', { className: 'daf-perf-meta' },
          [
            fill(t('perfSamples'), { count: summary.count ?? 0 }),
            Number.isFinite(summary.durationSec) ? `${summary.durationSec} s` : '',
          ].filter(part => part !== '').join(' · ')),
        report?.csvPath
          ? h('div', { className: 'daf-perf-csv' },
              h('span', { className: 'daf-perf-csv-label' }, t('perfCsv')),
              h('code', { className: 'daf-perf-csv-path', title: report.csvPath }, report.csvPath),
              h('span', { className: 'daf-muted' }, bytesText(report.csvBytes)),
            )
          : null,
      )
    }

    /** Verdict sentence, four delta chips and the two summaries side by side. */
    function comparisonView(t, comparison) {
      const delta = comparison?.delta ?? {}
      const chip = (label, value, lowerIsBetter, format) => {
        const number = Number(value)
        if (!Number.isFinite(number)) {
          return h('span', { key: label, className: 'daf-delta', 'data-tone': 'plain' }, `${label} —`)
        }
        const arrow = number === 0 ? '→' : (number > 0 ? '↑' : '↓')
        const good = number === 0 ? null : (lowerIsBetter ? number < 0 : number > 0)
        return h('span', {
          key: label,
          className: 'daf-delta',
          'data-tone': good === null ? 'plain' : (good ? 'good' : 'bad'),
        }, `${label} ${arrow} ${format(Math.abs(number))}`)
      }
      return h('div', { className: 'daf-perf-verdict' },
        comparison?.verdict ? h('p', { className: 'daf-perf-verdict-text' }, String(comparison.verdict)) : null,
        h('div', { className: 'daf-deltas' },
          chip(t('perfCpu'), delta.cpuAvg, true, fmtPercent),
          chip(t('perfPss'), delta.pssAvg, true, fmtMb),
          chip(t('perfFps'), delta.fpsAvg, false, fmtFps),
          chip(t('perfJank'), delta.jankAvg, true, fmtPercent),
        ),
        h('div', { className: 'daf-perf-compare-cols' },
          h('div', { className: 'daf-perf-compare-col' },
            h('h4', { className: 'daf-perf-subtitle' }, t('perfBase')),
            summaryView(t, comparison?.base),
          ),
          h('div', { className: 'daf-perf-compare-col' },
            h('h4', { className: 'daf-perf-subtitle' }, t('perfTarget')),
            summaryView(t, comparison?.target),
          ),
        ),
      )
    }

    // ------------------------------------------------------ toolchain page
    /** Human-readable byte count for download sizes; `''` when unknown. */
    function bytesText(bytes) {
      const value = Number(bytes)
      if (!Number.isFinite(value) || value <= 0) return ''
      const units = ['B', 'KB', 'MB', 'GB']
      let size = value
      let unit = 0
      while (size >= 1024 && unit < units.length - 1) {
        size /= 1024
        unit += 1
      }
      const rounded = size >= 100 || unit === 0 ? Math.round(size) : Math.round(size * 10) / 10
      return `${rounded} ${units[unit]}`
    }

    /**
     * `gradleCompatible` → a badge key. The Host may also publish the reason
     * explicitly (`compat`), which distinguishes too-new from too-old; without
     * it a refusal still reads as "not compatible" and the entry's `note`
     * carries the explanation.
     */
    function compatKey(entry) {
      const explicit = entry?.compat ?? entry?.compatibility
      if (explicit === 'too-new') return 'tcCompatTooNew'
      if (explicit === 'too-old') return 'tcCompatTooOld'
      if (explicit === 'ok') return 'tcCompatOk'
      if (explicit === 'unknown') return 'tcCompatUnknown'
      if (entry?.gradleCompatible === true) return 'tcCompatOk'
      if (entry?.gradleCompatible === false) return 'tcCompatNo'
      return 'tcCompatUnknown'
    }

    /** A JDK entry's `javac` is a path in some reports and a boolean in others. */
    function javacOf(entry) {
      const value = entry?.javac
      if (typeof value === 'string') return { path: value, missing: value === '' }
      return { path: '', missing: value !== true && value !== undefined && value !== null }
    }

    /** Toolchain page block: heading, optional hint, optional head action. */
    function TcBlock(props) {
      const { title, hint, action, children } = props
      return h('section', { className: 'daf-tc-block' },
        h('div', { className: 'daf-tc-block-head' },
          h('h3', { className: 'daf-tc-block-title' }, title),
          action ?? null,
        ),
        hint === undefined || hint === null || hint === '' ? null : h('p', { className: 'daf-tc-hint' }, hint),
        children,
      )
    }

    /** One "currently in use" card. */
    function TcCard(props) {
      const { title, badge, tone, children } = props
      return h('div', { className: 'daf-tc-card', 'data-tone': tone ?? 'plain' },
        h('div', { className: 'daf-tc-card-head' },
          h('span', { className: 'daf-tc-card-title' }, title),
          badge ?? null,
        ),
        children,
      )
    }

    /** Tag used for source / compatibility / kind / in-use marks. */
    function TcTag(props) {
      const { tone, children } = props
      return h('span', { className: 'daf-tc-tag', 'data-tone': tone ?? 'plain' }, children)
    }

    /** One detected JDK or Gradle, with its badges and its 使用 button. */
    function TcEntry(props) {
      const { t, kind, entry, busy, onUse } = props
      const path = kind === 'jdk' ? (entry.home ?? '') : (entry.path ?? '')
      const inUse = entry.inUse === true
      const badges = []
      if (kind === 'jdk') {
        if (Number.isFinite(entry.major)) badges.push(h(TcTag, { key: 'major', tone: 'plain' }, `JDK ${entry.major}`))
        if (typeof entry.vendor === 'string' && entry.vendor !== '') badges.push(h(TcTag, { key: 'vendor', tone: 'plain' }, entry.vendor))
        if (typeof entry.source === 'string' && entry.source !== '') badges.push(h(TcTag, { key: 'source', tone: 'source' }, t(`tcSource_${entry.source}`)))
        badges.push(h(TcTag, { key: 'compat', tone: entry.gradleCompatible === false ? 'warn' : entry.gradleCompatible === true ? 'ok' : 'plain' }, t(compatKey(entry))))
        const javac = javacOf(entry)
        if (javac.missing) badges.push(h(TcTag, { key: 'javac', tone: 'warn' }, t('tcJavacMissing')))
      } else {
        if (typeof entry.kind === 'string' && entry.kind !== '') badges.push(h(TcTag, { key: 'kind', tone: 'source' }, t(`tcGradleKind_${entry.kind}`)))
      }
      const javac = kind === 'jdk' ? javacOf(entry) : { path: '' }
      return h('li', { className: inUse ? 'daf-tc-entry is-in-use' : 'daf-tc-entry' },
        h('div', { className: 'daf-tc-entry-main' },
          h('div', { className: 'daf-tc-entry-head' },
            h('span', { className: 'daf-tc-entry-title' }, kind === 'jdk'
              ? `JDK ${entry.version ?? entry.major ?? ''}`.trim()
              : `Gradle ${entry.version ?? ''}`.trim()),
            inUse ? h(TcTag, { key: 'inuse', tone: 'in-use' }, t('tcInUse')) : null,
            ...badges,
          ),
          h('p', { className: 'daf-tc-path', title: path }, path === '' ? '—' : path),
          javac.path === '' ? null : h('p', { className: 'daf-tc-note' }, `javac: ${javac.path}`),
          typeof entry.note === 'string' && entry.note !== '' ? h('p', { className: 'daf-tc-note' }, entry.note) : null,
        ),
        h('button', {
          type: 'button',
          className: inUse ? 'daf-button' : 'daf-button daf-button-primary',
          disabled: inUse || busy === true,
          title: inUse ? t('tcAlreadyInUse') : t('tcInUseHint'),
          onClick: () => { onUse(entry, path) },
        }, inUse ? t('tcInUse') : t('tcUse')),
      )
    }

    /**
     * The toolchain page: which JDK and Gradle the plugin uses, what else is
     * installed, one-click download of the versions the Host offers, and the
     * directory installs land in.
     *
     * Install progress comes from `state.running`; while one of those tasks is
     * in flight the page polls it every 1.5 s and stops as soon as it is gone.
     *
     * @param {{ t: Function }} surface
     */
    function createToolchainPage(surface) {
      const { t } = surface

      return function AndroidForgeToolchain() {
        const [data, setData] = React.useState(null)
        const [error, setError] = React.useState(null)
        const [versions, setVersions] = React.useState(null)
        const [versionsError, setVersionsError] = React.useState(null)
        const [notice, setNotice] = React.useState(null)
        const [busy, setBusy] = React.useState(null)
        const [picks, setPicks] = React.useState({})
        const [watching, setWatching] = React.useState(null)
        const [confirming, setConfirming] = React.useState(null)
        const [dirDraft, setDirDraft] = React.useState(null)
        const [dirBusy, setDirBusy] = React.useState(false)
        // ---- release signing ----
        const { frame } = useFrame()
        const { valueOf: valueOfSetting, edit: editSetting, notice: settingsNotice } = useSettingsDrafts(surface, frame)
        const [signing, setSigning] = React.useState(null)
        const [signingError, setSigningError] = React.useState(null)
        const [signingNotice, setSigningNotice] = React.useState(null)
        const [secretDrafts, setSecretDrafts] = React.useState({})
        const [genOpen, setGenOpen] = React.useState(false)
        const [gen, setGen] = React.useState({ keystore: '', alias: '', storePassword: '', keyPassword: '', validityDays: '10000', dname: '' })
        const [genBusy, setGenBusy] = React.useState(false)
        const [genResult, setGenResult] = React.useState(null)
        const [verifyBusy, setVerifyBusy] = React.useState(false)
        const [aliases, setAliases] = React.useState(null)
        const secretTimers = React.useRef({})
        const alive = React.useRef(true)

        React.useEffect(() => {
          alive.current = true
          return () => {
            alive.current = false
            for (const timer of Object.values(secretTimers.current)) clearTimeout(timer)
          }
        }, [])

        const loadSigning = async () => {
          try {
            const value = await STORE.signing('current')
            if (alive.current) {
              setSigning(value)
              setSigningError(null)
            }
            return value
          } catch (failure) {
            if (alive.current) setSigningError(messageOf(failure))
            return null
          }
        }

        // Passwords: the field starts empty and shows the masked value as its
        // placeholder, and only what the user typed is ever sent — saving the
        // path or alias must never clear a stored password.
        const editSecret = (key, text) => {
          setSecretDrafts(previous => ({ ...previous, [key]: text }))
          if (secretTimers.current[key] !== undefined) clearTimeout(secretTimers.current[key])
          secretTimers.current[key] = setTimeout(() => { void flushSecret(key, text) }, SAVE_DEBOUNCE_MS)
        }

        const flushSecret = async (key, text) => {
          if (text === '') return
          try {
            await STORE.settings('signing', { [key]: text })
            if (!alive.current) return
            setSecretDrafts(previous => (previous[key] === text ? { ...previous, [key]: '' } : previous))
            setSigningNotice({ tone: 'ok', text: t('saved') })
            await loadSigning()
          } catch (failure) {
            if (alive.current) setSigningNotice({ tone: 'error', text: fill(t('saveFailed'), { message: messageOf(failure) }) })
          }
        }

        /** Password source badge: env name, settings file, or nothing yet. */
        const sourceLabel = (source, envName) => {
          const text = String(source ?? '')
          if (text.includes(':')) return text
          if (text === 'env') return `env:${firstString(envName, '…')}`
          if (text === 'settings' || text === 'file') return t('signSourceSettings')
          const env = firstString(envName)
          if (env !== '') return `env:${env}`
          return t('signSourceNone')
        }

        const generate = async () => {
          const storePassword = gen.storePassword.trim()
          if (storePassword === '') {
            setSigningNotice({ tone: 'error', text: t('signPasswordRequired') })
            return
          }
          setGenBusy(true)
          setSigningNotice(null)
          setGenResult(null)
          try {
            const value = await STORE.signing('generate', {
              keystore: gen.keystore.trim() || undefined,
              alias: gen.alias.trim() || undefined,
              storePassword,
              keyPassword: gen.keyPassword.trim() || undefined,
              validityDays: Number(gen.validityDays) > 0 ? Number(gen.validityDays) : undefined,
              dname: gen.dname.trim() || undefined,
            })
            if (!alive.current) return
            setGenResult(value)
            setSigningNotice({ tone: 'ok', text: fill(t('signGenerated'), { path: firstString(value?.path, '—') }) })
            setGen(previous => ({ ...previous, storePassword: '', keyPassword: '' }))
            await loadSigning()
          } catch (failure) {
            if (alive.current) setSigningNotice({ tone: 'error', text: fill(t('signGenerateFailed'), { message: messageOf(failure) }) })
          } finally {
            if (alive.current) setGenBusy(false)
          }
        }

        const verify = async () => {
          setVerifyBusy(true)
          setAliases(null)
          setSigningNotice(null)
          try {
            const value = await STORE.signing('describe', {
              keystore: firstString(signing?.keystore) || undefined,
              storePassword: firstString(secretDrafts.storePassword) || undefined,
            })
            if (!alive.current) return
            const list = Array.isArray(value?.aliases) ? value.aliases : []
            setAliases(list)
            setSigningNotice({ tone: 'ok', text: fill(t('signVerifyOk'), { count: list.length }) })
          } catch (failure) {
            if (alive.current) setSigningNotice({ tone: 'error', text: fill(t('signVerifyFailed'), { message: messageOf(failure) }) })
          } finally {
            if (alive.current) setVerifyBusy(false)
          }
        }

        const secretField = (key, labelKey) => {
          const masked = key === 'storePassword' ? signing?.storePasswordMasked : signing?.keyPasswordMasked
          return h('label', { className: 'daf-field' },
            h('span', { className: 'daf-field-title' }, t(labelKey)),
            h('input', {
              className: 'daf-input daf-input-mono',
              type: 'password',
              value: secretDrafts[key] ?? '',
              placeholder: firstString(masked) || t('signSourceNone'),
              'aria-label': t(labelKey),
              autoComplete: 'new-password',
              spellCheck: false,
              onChange: event => { editSecret(key, event.target.value) },
            }),
          )
        }

        const signField = (key, labelKey) => {
          const value = valueOfSetting(key)
          const text = value === undefined || value === null ? '' : String(value)
          return h('label', { className: 'daf-field' },
            h('span', { className: 'daf-field-title' }, t(labelKey)),
            h('input', {
              className: 'daf-input daf-input-mono',
              type: 'text',
              value: text,
              placeholder: t('signUnset'),
              'aria-label': t(labelKey),
              spellCheck: false,
              onChange: event => {
                const next = event.target.value
                editSetting(key, 'signing', next, { [key.split('.').pop()]: next })
              },
            }),
          )
        }

        // First read: the report and the catalogue, side by side.
        React.useEffect(() => {
          let cancelled = false
          const first = async () => {
            try {
              const value = await STORE.toolchain('state')
              if (!cancelled) {
                setData(value)
                setError(null)
              }
            } catch (failure) {
              if (!cancelled) setError(messageOf(failure))
            }
            try {
              const value = await STORE.toolchain('versions')
              if (!cancelled) setVersions(value)
            } catch (failure) {
              if (!cancelled) setVersionsError(messageOf(failure))
            }
            try {
              const value = await STORE.signing('current')
              if (!cancelled) setSigning(value)
            } catch (failure) {
              if (!cancelled) setSigningError(messageOf(failure))
            }
          }
          void first()
          return () => { cancelled = true }
        }, [])

        const refresh = async () => {
          try {
            const value = await STORE.toolchain('state')
            if (alive.current) {
              setData(value)
              setError(null)
            }
            return value
          } catch (failure) {
            if (alive.current) setError(messageOf(failure))
            return null
          }
        }

        // Install progress: poll only while a watched task is in `running`.
        React.useEffect(() => {
          if (watching === null) return undefined
          let cancelled = false
          const tick = async () => {
            let value = null
            try {
              value = await STORE.toolchain('state')
            } catch (failure) {
              if (!cancelled) setError(messageOf(failure))
              return
            }
            if (cancelled) return
            setData(value)
            setError(null)
            const running = Array.isArray(value?.running) ? value.running : []
            if (running.some(entry => entry.taskId === watching.taskId)) return
            setWatching(null)
            const list = watching.kind === 'jdk' ? (value?.jdks ?? []) : (value?.gradles ?? [])
            // An installed JDK reports its real version (21.0.13.1) while the
            // catalogue key is `21`/`21-ms`: match the directory or the major.
            const landed = list.some(entry => {
              if (watching.kind === 'jdk') {
                const base = String(entry.home ?? '').split(/[\\/]/).filter(Boolean).pop() ?? ''
                const major = String(watching.version).replace(/-ms$/, '')
                return base === `jdk-${watching.version}`
                  || (entry.inUse === true && String(entry.version ?? '').startsWith(`${major}.`))
              }
              return String(entry.version) === String(watching.version)
                || (entry.inUse === true && String(entry.path ?? '').includes(`gradle-${watching.version}`))
            })
            setNotice({
              tone: landed ? 'ok' : 'error',
              text: landed
                ? fill(t('tcInstallDone'), { name: `${watching.kind === 'jdk' ? 'JDK' : 'Gradle'} ${watching.version}` })
                : fill(t('tcInstallFailed'), { message: t('tcInstallNoResult') }),
            })
          }
          void tick()
          const timer = setInterval(() => { void tick() }, INSTALL_POLL_MS)
          return () => {
            cancelled = true
            clearInterval(timer)
          }
        }, [watching])

        const useEntry = async (kind, path) => {
          setBusy(`use:${path}`)
          setNotice(null)
          try {
            const value = await STORE.toolchain('use', { kind, path })
            const message = typeof value?.message === 'string' && value.message !== '' ? value.message : t('tcUseDone')
            await refresh()
            if (alive.current) setNotice({ tone: 'ok', text: message })
          } catch (failure) {
            if (alive.current) setNotice({ tone: 'error', text: fill(t('tcActionFailed'), { message: messageOf(failure) }) })
          } finally {
            if (alive.current) setBusy(null)
          }
        }

        const install = async (kind, version) => {
          if (version === '') {
            setNotice({ tone: 'error', text: t('tcPickVersion') })
            return
          }
          setBusy(`install:${kind}`)
          setNotice(null)
          try {
            const value = await STORE.toolchain('install', { kind, version })
            const taskId = typeof value?.taskId === 'string' ? value.taskId : ''
            if (alive.current) {
              setNotice({
                tone: 'ok',
                text: typeof value?.message === 'string' && value.message !== '' ? value.message : t('tcInstallStarted'),
              })
            }
            await refresh()
            if (alive.current && taskId !== '') setWatching({ taskId, kind, version })
          } catch (failure) {
            if (alive.current) setNotice({ tone: 'error', text: fill(t('tcInstallFailed'), { message: messageOf(failure) }) })
          } finally {
            if (alive.current) setBusy(null)
          }
        }

        const cancelInstall = async taskId => {
          setBusy(`cancel:${taskId}`)
          setNotice(null)
          try {
            await STORE.toolchain('cancel', { taskId })
            // Stop watching before the next poll: a cancelled task must not
            // finish with an "installed" notice.
            setWatching(null)
            await refresh()
            if (alive.current) setNotice({ tone: 'ok', text: t('tcCancelled') })
          } catch (failure) {
            if (alive.current) setNotice({ tone: 'error', text: fill(t('tcActionFailed'), { message: messageOf(failure) }) })
          } finally {
            if (alive.current) setBusy(null)
          }
        }

        const removeInstall = async entry => {
          const key = `${entry.kind}:${entry.path ?? entry.version}`
          if (confirming !== key) {
            setConfirming(key)
            setNotice(null)
            return
          }
          setConfirming(null)
          setBusy(`remove:${key}`)
          setNotice(null)
          try {
            const value = await STORE.toolchain('remove', { kind: entry.kind, version: entry.version, path: entry.path })
            await refresh()
            if (alive.current) {
              setNotice({
                tone: 'ok',
                text: typeof value?.message === 'string' && value.message !== '' ? value.message : t('tcRemoveDone'),
              })
            }
          } catch (failure) {
            if (alive.current) setNotice({ tone: 'error', text: fill(t('tcActionFailed'), { message: messageOf(failure) }) })
          } finally {
            if (alive.current) setBusy(null)
          }
        }

        const saveDir = async () => {
          const value = String(dirDraft ?? data?.dirs?.root ?? '').trim()
          setDirBusy(true)
          setNotice(null)
          try {
            await STORE.settings('toolchains', { dir: value })
            await refresh()
            if (alive.current) {
              setDirDraft(null)
              setNotice({ tone: 'ok', text: t('saved') })
            }
          } catch (failure) {
            // The draft stays: a refused directory is not lost to a re-read.
            if (alive.current) setNotice({ tone: 'error', text: fill(t('saveFailed'), { message: messageOf(failure) }) })
          } finally {
            if (alive.current) setDirBusy(false)
          }
        }

        const jdks = Array.isArray(data?.jdks) ? data.jdks : []
        const gradles = Array.isArray(data?.gradles) ? data.gradles : []
        const installs = Array.isArray(data?.installs) ? data.installs : []
        const running = Array.isArray(data?.running) ? data.running : []
        const dirs = data?.dirs ?? {}
        const inUse = data?.inUse ?? {}
        const currentJdk = jdks.find(entry => entry.inUse === true) ?? null
        const currentGradle = gradles.find(entry => entry.inUse === true) ?? null
        const currentJdkCompat = currentJdk === null ? true : currentJdk.gradleCompatible !== false

        const versionList = kind => {
          if (versions === null) return []
          const list = kind === 'jdk' ? versions.jdks : versions.gradles
          return Array.isArray(list) ? list : []
        }
        const pickOf = kind => {
          const chosen = picks[kind]
          if (typeof chosen === 'string' && chosen !== '') return chosen
          const list = versionList(kind)
          return list.length === 0 ? '' : String(list[0].version)
        }
        const progressOf = kind => {
          const entry = running.find(candidate => candidate.kind === kind)
          if (entry !== undefined) {
            return {
              taskId: entry.taskId,
              percent: Number.isFinite(entry.percent) ? entry.percent : 0,
              message: typeof entry.message === 'string' ? entry.message : '',
            }
          }
          if (watching !== null && watching.kind === kind) {
            return { taskId: watching.taskId, percent: 0, message: t('tcInstallWaiting') }
          }
          return null
        }

        const optionLabel = (kind, option) => {
          const base = kind === 'jdk'
            ? (typeof option.label === 'string' && option.label !== '' ? option.label : `JDK ${option.version}`)
            : `Gradle ${option.version}`
          // Some catalogue labels already carry the vendor; do not repeat it.
          const vendor = typeof option.vendor === 'string' && option.vendor !== ''
            && !base.toLowerCase().includes(option.vendor.toLowerCase())
            ? option.vendor
            : ''
          const label = [base, vendor].filter(part => part !== '').join(' · ')
          const size = bytesText(option.bytes)
          return size === '' ? label : `${label} · ${size}`
        }

        const installPanel = kind => {
          const list = versionList(kind)
          const progress = progressOf(kind)
          const value = pickOf(kind)
          return h('div', { className: 'daf-tc-panel' },
            h('h4', { className: 'daf-tc-panel-title' }, kind === 'jdk' ? t('tcInstallJdk') : t('tcInstallGradle')),
            list.length === 0
              ? h('p', { className: 'daf-muted' }, versionsError === null ? t('tcNoVersions') : fill(t('tcVersionsFailed'), { message: versionsError }))
              : h('div', { className: 'daf-tc-panel-form' },
                  h('select', {
                    className: 'daf-select',
                    value,
                    'aria-label': kind === 'jdk' ? t('tcInstallJdk') : t('tcInstallGradle'),
                    onChange: event => { setPicks(previous => ({ ...previous, [kind]: event.target.value })) },
                  },
                    h('option', { value: '' }, t('tcPickVersion')),
                    list.map(option => h('option', { key: String(option.version), value: String(option.version) }, optionLabel(kind, option))),
                  ),
                  h('button', {
                    type: 'button',
                    className: 'daf-button daf-button-primary',
                    disabled: busy !== null || progress !== null || value === '',
                    onClick: () => { void install(kind, value) },
                  }, progress === null ? t('tcInstallButton') : t('tcInstalling')),
                ),
            progress === null
              ? null
              : h('div', { className: 'daf-tc-progress' },
                  h(Progress, { percent: progress.percent }),
                  h('div', { className: 'daf-tc-progress-row' },
                    h('span', { className: 'daf-tc-progress-text' },
                      progress.message === '' ? fill(t('tcProgress'), { percent: Math.round(progress.percent) }) : progress.message),
                    h('button', {
                      type: 'button',
                      className: 'daf-action',
                      disabled: busy === `cancel:${progress.taskId}`,
                      onClick: () => { void cancelInstall(progress.taskId) },
                    }, t('tcCancel')),
                  ),
                ),
          )
        }

        return h('div', { className: 'daf-settings daf-tc' },
          h('style', { key: 'style' }, STYLE),
          h('h2', { className: 'daf-settings-title' }, t('toolchainNav')),
          error !== null && data === null
            ? h('div', { className: 'daf-notice daf-notice-error', role: 'alert' },
                fill(t('loadFailed'), { message: error }),
                ' ',
                h('button', { type: 'button', className: 'daf-link', onClick: () => { void refresh() } }, t('retry')))
            : null,
          error !== null && data !== null
            ? h(Notice, { tone: 'error' }, fill(t('loadFailed'), { message: error }))
            : null,
          notice === null ? null : h(Notice, { tone: notice.tone }, notice.text),

          h(TcBlock, { title: t('tcCurrent'), hint: t('tcCurrentHint') },
            h('div', { className: 'daf-tc-cards' },
              h(TcCard, {
                title: 'JDK',
                badge: currentJdk === null
                  ? h(TcTag, { tone: 'warn' }, t('tcNoneInUse'))
                  : h(TcTag, { tone: 'in-use' }, t('tcInUse')),
                tone: currentJdk !== null && !currentJdkCompat ? 'warn' : 'plain',
              },
                currentJdk === null
                  ? h('p', { className: 'daf-muted' }, t('tcNoJdkShort'))
                  : h(React.Fragment, null,
                      h('p', { className: 'daf-tc-current-line' },
                        `JDK ${currentJdk.version ?? currentJdk.major ?? ''}`.trim(),
                        typeof currentJdk.vendor === 'string' && currentJdk.vendor !== '' ? ` · ${currentJdk.vendor}` : ''),
                      h('p', { className: 'daf-tc-path', title: currentJdk.home ?? '' }, currentJdk.home ?? '—'),
                      javacOf(currentJdk).missing ? h('p', { className: 'daf-tc-warn' }, t('tcJavacMissing')) : null,
                      currentJdkCompat ? null : h('div', { className: 'daf-tc-warnbox' },
                        h('p', { className: 'daf-tc-warn' }, currentJdk.note ?? t('tcCompatNoHint')),
                        h('button', {
                          type: 'button',
                          className: 'daf-button',
                          disabled: busy !== null,
                          onClick: () => { void install('jdk', '21-ms') },
                        }, t('tcInstallJdk21')),
                      ),
                    ),
              ),
              h(TcCard, {
                title: 'Gradle',
                badge: currentGradle === null
                  ? h(TcTag, { tone: 'warn' }, t('tcNoneInUse'))
                  : h(TcTag, { tone: 'in-use' }, t('tcInUse')),
              },
                currentGradle === null
                  ? h('p', { className: 'daf-muted' }, t('tcNoGradleShort'))
                  : h(React.Fragment, null,
                      h('p', { className: 'daf-tc-current-line' }, `Gradle ${currentGradle.version ?? ''}`.trim()),
                      h('p', { className: 'daf-tc-path', title: currentGradle.path ?? '' }, currentGradle.path ?? '—'),
                      typeof currentGradle.kind === 'string' && currentGradle.kind !== ''
                        ? h('p', { className: 'daf-tc-note' }, t(`tcGradleKind_${currentGradle.kind}`))
                        : null,
                    ),
              ),
            ),
          ),

          h(TcBlock, { title: t('tcJdks'), hint: t('tcJdksHint') },
            jdks.length === 0
              ? h('div', { className: 'daf-tc-empty' },
                  h('p', { className: 'daf-tc-empty-title' }, t('tcNoJdkTitle')),
                  h('p', { className: 'daf-muted' }, t('tcNoJdkBody')),
                )
              : h('ul', { className: 'daf-tc-list' },
                  jdks.map(entry => h(TcEntry, {
                    key: entry.id ?? entry.home ?? entry.version,
                    t,
                    kind: 'jdk',
                    entry,
                    busy: busy !== null,
                    onUse: (row, path) => { void useEntry('jdk', path) },
                  })),
                ),
          ),

          h(TcBlock, { title: t('tcGradles'), hint: t('tcGradlesHint') },
            gradles.length === 0
              ? h('div', { className: 'daf-tc-empty' },
                  h('p', { className: 'daf-tc-empty-title' }, t('tcNoGradleTitle')),
                  h('p', { className: 'daf-muted' }, t('tcNoGradleBody')),
                )
              : h('ul', { className: 'daf-tc-list' },
                  gradles.map(entry => h(TcEntry, {
                    key: entry.id ?? entry.path ?? entry.version,
                    t,
                    kind: 'gradle',
                    entry,
                    busy: busy !== null,
                    onUse: (row, path) => { void useEntry('gradle', path) },
                  })),
                ),
          ),

          h(TcBlock, {
            title: t('tcInstall'),
            hint: versions !== null && versions.source === 'fallback' ? t('tcFallback') : t('tcInstallHint'),
          },
            h('div', { className: 'daf-tc-panels' },
              installPanel('jdk'),
              installPanel('gradle'),
            ),
          ),

          h(TcBlock, { title: t('tcDirs'), hint: t('tcDirsHint') },
            h('div', { className: 'daf-tc-dirrow' },
              h('input', {
                className: 'daf-input daf-input-mono daf-grow',
                type: 'text',
                value: dirDraft ?? dirs.root ?? '',
                placeholder: t('tcDirPlaceholder'),
                'aria-label': t('tcDirLabel'),
                spellCheck: false,
                disabled: dirBusy,
                onChange: event => { setDirDraft(event.target.value) },
                onKeyDown: event => {
                  if (event.key !== 'Enter') return
                  event.preventDefault()
                  void saveDir()
                },
              }),
              h('button', {
                type: 'button',
                className: 'daf-button',
                disabled: dirBusy || (dirDraft ?? dirs.root ?? '') === (dirs.root ?? ''),
                onClick: () => { void saveDir() },
              }, dirBusy ? t('savingNow') : t('tcDirSave')),
            ),
            h('p', { className: 'daf-tc-note' },
              `${t('tcDirJdks')}: ${dirs.jdks ?? '—'} · ${t('tcDirGradles')}: ${dirs.gradles ?? '—'}`),
            inUse.javaHome === undefined && inUse.gradle === undefined
              ? null
              : h('p', { className: 'daf-tc-note' },
                  [inUse.javaHome ? `${t('tcInUseJdk')}: ${inUse.javaHome}` : '', inUse.gradle ? `${t('tcInUseGradle')}: ${inUse.gradle}` : '']
                    .filter(part => part !== '').join(' · ')),
            installs.length === 0
              ? h('p', { className: 'daf-muted' }, t('tcNoInstalls'))
              : h('ul', { className: 'daf-tc-list' },
                  installs.map(entry => {
                    const key = `${entry.kind}:${entry.path ?? entry.version}`
                    const asking = confirming === key
                    return h('li', { key, className: 'daf-tc-entry' },
                      h('div', { className: 'daf-tc-entry-main' },
                        h('div', { className: 'daf-tc-entry-head' },
                          h('span', { className: 'daf-tc-entry-title' }, `${entry.kind === 'jdk' ? 'JDK' : 'Gradle'} ${entry.version}`),
                          h(TcTag, { tone: 'source' }, t('tcInstalledByPlugin')),
                          bytesText(entry.bytes) === '' ? null : h(TcTag, { tone: 'plain' }, bytesText(entry.bytes)),
                        ),
                        h('p', { className: 'daf-tc-path', title: entry.path ?? '' }, entry.path ?? '—'),
                        asking ? h('p', { className: 'daf-tc-warn' }, t('tcRemoveWarning')) : null,
                      ),
                      h('div', { className: 'daf-tc-entry-actions' },
                        asking
                          ? h('button', {
                              type: 'button',
                              className: 'daf-button',
                              onClick: () => { setConfirming(null) },
                            }, t('cancel'))
                          : null,
                        h('button', {
                          type: 'button',
                          className: asking ? 'daf-button daf-danger' : 'daf-button daf-danger-quiet',
                          disabled: busy === `remove:${key}`,
                          onClick: () => { void removeInstall(entry) },
                        }, asking ? t('tcRemoveConfirm') : t('tcRemove')),
                      ),
                    )
                  }),
                ),
          ),

          // ---- release signing ----
          h(TcBlock, { title: t('signTitle'), hint: t('signHint') },
            signingError === null ? null : h(Notice, { tone: 'error' }, fill(t('signLoadFailed'), { message: signingError })),
            signingNotice === null ? null : h(Notice, { tone: signingNotice.tone }, signingNotice.text),
            settingsNotice === null ? null : h(Notice, { tone: settingsNotice.tone }, settingsNotice.text),

            // 1. status
            signing === null
              ? h('p', { className: 'daf-muted' }, signingError === null ? t('loading') : '')
              : h(React.Fragment, null,
                  h('div', { className: 'daf-sign-status', 'data-tone': signing.ready === true ? 'ok' : 'warn' },
                    h('span', { className: 'daf-sign-dot', 'aria-hidden': 'true' }),
                    h('span', { className: 'daf-sign-status-text' },
                      signing.ready === true ? t('signReady') : firstString(signing.message, t('signNotReady'))),
                  ),
                  h('div', { className: 'daf-sign-grid' },
                    h('div', { className: 'daf-sign-cell' },
                      h('span', { className: 'daf-sign-label' }, t('signKeystore')),
                      h('p', { className: 'daf-tc-path', title: firstString(signing.keystore) }, firstString(signing.keystore, '—')),
                      h(TcTag, { tone: signing.keystoreExists === true ? 'ok' : 'warn' },
                        signing.keystoreExists === true ? t('signExists') : t('signMissing')),
                    ),
                    h('div', { className: 'daf-sign-cell' },
                      h('span', { className: 'daf-sign-label' }, t('signAlias')),
                      h('p', { className: 'daf-tc-path' }, firstString(signing.alias, '—')),
                    ),
                    h('div', { className: 'daf-sign-cell' },
                      h('span', { className: 'daf-sign-label' }, t('signStorePasswordSource')),
                      h('span', { className: 'daf-sign-sources' },
                        h(TcTag, { tone: 'source' }, sourceLabel(signing.storePasswordSource, valueOfSetting('signing.storePasswordEnv'))),
                        h(TcTag, { tone: 'plain' }, firstString(signing.storePasswordMasked, t('signSourceNone'))),
                      ),
                    ),
                    h('div', { className: 'daf-sign-cell' },
                      h('span', { className: 'daf-sign-label' }, t('signKeyPasswordSource')),
                      h('span', { className: 'daf-sign-sources' },
                        h(TcTag, { tone: 'source' }, sourceLabel(signing.keyPasswordSource, valueOfSetting('signing.keyPasswordEnv'))),
                        h(TcTag, { tone: 'plain' }, firstString(signing.keyPasswordMasked, t('signSourceNone'))),
                      ),
                    ),
                  ),
                ),

            // 2. editable settings (debounced through the settings route)
            h('div', { className: 'daf-sign-form' },
              signField('signing.keystore', 'signKeystore'),
              signField('signing.alias', 'signAlias'),
              secretField('storePassword', 'signStorePassword'),
              secretField('keyPassword', 'signKeyPassword'),
              signField('signing.storePasswordEnv', 'signStorePasswordEnv'),
              signField('signing.keyPasswordEnv', 'signKeyPasswordEnv'),
            ),
            h('p', { className: 'daf-tc-warn' }, t('signPlaintextWarning')),

            // 3. generate
            h('div', { className: 'daf-sign-actions' },
              h('button', {
                type: 'button',
                className: 'daf-button',
                'aria-expanded': genOpen ? 'true' : 'false',
                onClick: () => { setGenOpen(value => !value) },
              }, genOpen ? t('signGenerateClose') : t('signGenerateOpen')),
              h('button', {
                type: 'button',
                className: 'daf-button',
                disabled: verifyBusy,
                title: t('signVerifyHint'),
                onClick: () => { void verify() },
              }, verifyBusy ? t('signVerifying') : t('signVerify')),
            ),
            aliases === null
              ? null
              : (aliases.length === 0
                  ? h('p', { className: 'daf-muted' }, t('signNoAliases'))
                  : h('div', { className: 'daf-sign-sources' },
                      aliases.map(alias => h(TcTag, { key: String(alias), tone: 'ok' }, String(alias))),
                    )),
            genOpen
              ? h('div', { className: 'daf-sign-generate' },
                  h('div', { className: 'daf-sign-form' },
                    h('label', { className: 'daf-field' },
                      h('span', { className: 'daf-field-title' }, t('signNewKeystore')),
                      h('input', {
                        className: 'daf-input daf-input-mono',
                        type: 'text',
                        value: gen.keystore,
                        placeholder: firstString(signing?.keystore, '…\\android-forge\\release.keystore'),
                        'aria-label': t('signNewKeystore'),
                        spellCheck: false,
                        onChange: event => { setGen(previous => ({ ...previous, keystore: event.target.value })) },
                      }),
                    ),
                    h('label', { className: 'daf-field' },
                      h('span', { className: 'daf-field-title' }, t('signNewAlias')),
                      h('input', {
                        className: 'daf-input',
                        type: 'text',
                        value: gen.alias,
                        placeholder: 'release',
                        'aria-label': t('signNewAlias'),
                        spellCheck: false,
                        onChange: event => { setGen(previous => ({ ...previous, alias: event.target.value })) },
                      }),
                    ),
                    h('label', { className: 'daf-field' },
                      h('span', { className: 'daf-field-title' }, t('signNewStorePassword')),
                      h('input', {
                        className: 'daf-input daf-input-mono',
                        type: 'password',
                        value: gen.storePassword,
                        autoComplete: 'new-password',
                        'aria-label': t('signNewStorePassword'),
                        onChange: event => { setGen(previous => ({ ...previous, storePassword: event.target.value })) },
                      }),
                    ),
                    h('label', { className: 'daf-field' },
                      h('span', { className: 'daf-field-title' }, t('signNewKeyPassword')),
                      h('input', {
                        className: 'daf-input daf-input-mono',
                        type: 'password',
                        value: gen.keyPassword,
                        placeholder: t('signSameAsStore'),
                        autoComplete: 'new-password',
                        'aria-label': t('signNewKeyPassword'),
                        onChange: event => { setGen(previous => ({ ...previous, keyPassword: event.target.value })) },
                      }),
                    ),
                    h('label', { className: 'daf-field daf-field-narrow' },
                      h('span', { className: 'daf-field-title' }, t('signValidity')),
                      h('input', {
                        className: 'daf-input',
                        type: 'number',
                        min: 1,
                        max: 36500,
                        value: gen.validityDays,
                        'aria-label': t('signValidity'),
                        onChange: event => { setGen(previous => ({ ...previous, validityDays: event.target.value })) },
                      }),
                    ),
                    h('label', { className: 'daf-field' },
                      h('span', { className: 'daf-field-title' }, t('signDname')),
                      h('input', {
                        className: 'daf-input daf-input-mono',
                        type: 'text',
                        value: gen.dname,
                        placeholder: 'CN=Android Forge, O=Android, C=US',
                        'aria-label': t('signDname'),
                        spellCheck: false,
                        onChange: event => { setGen(previous => ({ ...previous, dname: event.target.value })) },
                      }),
                    ),
                  ),
                  h('div', { className: 'daf-sign-actions' },
                    h('button', {
                      type: 'button',
                      className: 'daf-button daf-button-primary',
                      disabled: genBusy,
                      onClick: () => { void generate() },
                    }, genBusy ? t('signGenerating') : t('signGenerate')),
                  ),
                  genResult === null
                    ? null
                    : h('div', { className: 'daf-sign-result' },
                        h('p', { className: 'daf-tc-note' }, fill(t('signGenerated'), { path: firstString(genResult.path, '—') })),
                        h('p', { className: 'daf-tc-note' },
                          [
                            firstString(genResult.alias),
                            Number.isFinite(genResult.validityDays) ? `${genResult.validityDays} d` : '',
                            Number.isFinite(genResult.keySize) ? `${genResult.keySize} bit` : '',
                          ].filter(part => part !== '').join(' · ')),
                      ),
                )
              : null,

            h('p', { className: 'daf-field-hint' }, t('signBuildHint')),
          ),
        )
      }
    }

    /** The eight path overrides, in the order the settings page lists them. */
    const PATH_FIELDS = [
      { key: 'sdkDir', label: 'pathSdkDir' },
      { key: 'javaHome', label: 'pathJavaHome' },
      { key: 'adb', label: 'pathAdb' },
      { key: 'emulator', label: 'pathEmulator' },
      { key: 'avdmanager', label: 'pathAvdmanager' },
      { key: 'sdkmanager', label: 'pathSdkmanager' },
      { key: 'androidCli', label: 'pathAndroidCli' },
      { key: 'gradle', label: 'pathGradle' },
    ]

    // ---------------------------------------------------------------- icons

    /** Sidebar / settings glyph: a phone with a plus, drawn in `currentColor`. */
    function ForgeIcon(props) {
      const edge = typeof props?.size === 'number' && props.size > 0 ? props.size : 16
      const active = props?.active === true
      return h('svg', {
        viewBox: '0 0 16 16',
        width: edge,
        height: edge,
        'aria-hidden': 'true',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: active ? 1.5 : 1.3,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        style: { display: 'block' },
      },
        h('rect', { x: 3.4, y: 1.9, width: 9.2, height: 12.2, rx: 2.4 }),
        h('path', { d: 'M6.6 12.2h2.8' }),
        h('path', { d: 'M8 4.9v3.4M6.3 6.6h3.4' }),
      )
    }

    /** Toolchain page glyph: two linked rings (a chain), in `currentColor`. */
    function ToolchainIcon(props) {
      const edge = typeof props?.size === 'number' && props.size > 0 ? props.size : 16
      const active = props?.active === true
      return h('svg', {
        viewBox: '0 0 16 16',
        width: edge,
        height: edge,
        'aria-hidden': 'true',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: active ? 1.5 : 1.3,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        style: { display: 'block' },
      },
        h('ellipse', { cx: 6.1, cy: 9.9, rx: 3.5, ry: 2.6, transform: 'rotate(-45 6.1 9.9)' }),
        h('ellipse', { cx: 9.9, cy: 6.1, rx: 3.5, ry: 2.6, transform: 'rotate(-45 9.9 6.1)' }),
      )
    }

    /** Console glyph: a pointer arrow (the mouse you drive the device with). */
    function ConsoleIcon(props) {
      const edge = typeof props?.size === 'number' && props.size > 0 ? props.size : 16
      const active = props?.active === true
      return h('svg', {
        viewBox: '0 0 16 16',
        width: edge,
        height: edge,
        'aria-hidden': 'true',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: active ? 1.5 : 1.3,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        style: { display: 'block' },
      },
        h('path', { d: 'M3.6 2.2 12.2 8.2l-3.9 0.9 2 4.2-1.7 0.8-2-4.3-2.7 1.8z' }),
      )
    }

    /** Settings glyph for 操控: two sliders with their knobs. */
    function ControlIcon(props) {
      const edge = typeof props?.size === 'number' && props.size > 0 ? props.size : 16
      const active = props?.active === true
      return h('svg', {
        viewBox: '0 0 16 16',
        width: edge,
        height: edge,
        'aria-hidden': 'true',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: active ? 1.5 : 1.3,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        style: { display: 'block' },
      },
        h('path', { d: 'M2.6 5.4h10.8M2.6 10.6h10.8' }),
        h('circle', { cx: 6.2, cy: 5.4, r: 1.9, fill: 'var(--dsw-alias-bg-layer-1)' }),
        h('circle', { cx: 10.2, cy: 10.6, r: 1.9, fill: 'var(--dsw-alias-bg-layer-1)' }),
      )
    }

    // ------------------------------------------------------------ dictionary

    /** English dictionary; also the fallback when the locale service is absent. */
    const en = {
      trigger: 'Android workshop',
      triggerTitle: 'Android devices, emulators, and tasks',
      panelTitle: 'Android workshop',
      settingsNav: 'Android workshop',
      tabDevices: 'Devices',
      tabCreate: 'New',
      tabLogs: 'Logs',
      summaryDevices: '{count} devices · {running} running',
      summaryTasks: '{count} tasks running',
      summaryLoading: 'Loading…',
      summaryNoSdk: 'SDK not found',
      refresh: 'Refresh',
      refreshing: 'Refreshing…',
      refreshHint: 'Re-read devices and the toolchain',
      retry: 'Retry',
      loading: 'Loading…',
      loadFailed: 'Could not load: {message}',
      staleData: 'Refresh failed; showing the last data. {message}',
      healthTitle: 'Needs attention',
      healthFix: 'Fix: {fix}',
      settingsHint: 'Check Settings → Android workshop for the toolchain and paths.',
      sdkMissingTitle: 'Android SDK not found',
      sdkMissingBody: 'This machine has no Android SDK the workshop can use. Point it at the SDK directory under Settings → Android workshop, or install one with Android Studio.',
      noEmulatorTitle: 'The emulator package is not installed',
      noEmulatorBody: 'adb devices can still be managed, but starting an AVD needs the emulator package. {fix}',
      noDevicesTitle: 'No devices yet',
      noDevicesBody: 'Start an AVD below, or create one on the New tab. Third-party emulators appear here once they are connected.',
      noImagesBody: 'No system image is installed. Install one with the SDK manager before creating an AVD.',
      statusRunning: 'Running',
      statusBooting: 'Booting',
      statusStopped: 'Stopped',
      statusOffline: 'Offline',
      statusUnauthorized: 'Unauthorized',
      statusError: 'Error',
      taskRunning: 'Running',
      taskSucceeded: 'Done',
      taskFailed: 'Failed',
      taskCancelled: 'Cancelled',
      deviceKindAvd: 'AVD',
      deviceKindExternal: 'External emulator',
      deviceKindAdb: 'adb device',
      providerSdk: 'SDK',
      providerMuMu: 'MuMu',
      providerLdplayer: 'LDPlayer',
      providerBluestacks: 'BlueStacks',
      providerNox: 'Nox',
      providerGenymotion: 'Genymotion',
      providerWsa: 'WSA',
      providerUsb: 'USB',
      providerNetwork: 'Network',
      providerCustom: 'Custom',
      providerAdb: 'adb',
      metaApi: 'API {level}',
      unknownDevice: 'Unknown device',
      actionDone: 'Done.',
      actionFailed: 'Failed: {message}',
      blockedSuffix: 'Unavailable: {reason}',
      actionStart: 'Start',
      starting: 'Starting…',
      startHint: 'Start this device',
      actionStop: 'Stop',
      stopping: 'Stopping…',
      stopHint: 'Stop this device',
      actionColdBoot: 'Cold boot',
      coldBootHint: 'Start without the saved snapshot',
      actionWipe: 'Wipe data',
      confirmWipe: 'Confirm wipe',
      wipeHint: 'Erase this AVD user data',
      wipeWarning: 'Erases the AVD user data. The device has to be stopped first. This cannot be undone.',
      actionDelete: 'Delete',
      confirmDelete: 'Confirm delete',
      deleteHint: 'Delete this AVD',
      deleteWarning: 'Deletes the AVD and its disk images. This cannot be undone.',
      cancel: 'Cancel',
      actionShot: 'Screenshot',
      capturing: 'Capturing…',
      shotHint: 'Capture the current screen',
      shotAlt: 'Device screenshot',
      shotZoom: 'Click to enlarge',
      shotPending: 'No screenshot yet.',
      shotUnavailable: 'Screenshot unavailable. Capture it again.',
      actionInstall: 'Install APK',
      apkLabel: 'APK path',
      apkPlaceholder: 'D:\\build\\app-debug.apk',
      apkRequired: 'Enter the APK path first.',
      installButton: 'Install',
      installing: 'Installing…',
      installStarted: 'Install started — follow it on the Logs tab.',
      actionAdb: 'adb command',
      adbHint: 'Run an adb command on this device',
      adbNeedsSerial: 'This device has no serial yet, so adb cannot target it.',
      adbLabel: 'adb arguments',
      adbPlaceholder: 'shell getprop ro.product.model',
      adbRun: 'Run',
      adbRunning: 'Running…',
      adbRequired: 'Enter adb arguments first.',
      adbEmpty: '(no output)',
      close: 'Close',
      createTitle: 'New emulator',
      createHint: 'Creates an AVD from an installed system image. The name is the AVD identifier and follows the Android naming rule.',
      formImage: 'System image',
      imageRequired: 'Install a system image first.',
      formProfile: 'Device profile',
      profileAny: 'Any (default profile)',
      profilePlaceholder: 'Device profile id, for example pixel_7',
      profilesFallback: 'Could not read the device profile list ({message}); type a profile id instead.',
      formName: 'Name',
      namePlaceholder: 'Pixel_9_API_35',
      nameInvalid: 'Use 1–64 letters, digits, dots, underscores or hyphens.',
      formRam: 'Memory',
      formCores: 'CPU cores',
      formDefault: 'Default',
      createButton: 'Create',
      creating: 'Creating…',
      createDone: 'Created {name}.',
      createFailed: 'Could not create it: {message}',
      externalTitle: 'Connect an external emulator',
      externalHint: 'Emulators already installed on this machine. Connect one and it behaves like any other adb device.',
      externalEmpty: 'No third-party emulator was detected.',
      externalRunning: 'running',
      externalStopped: 'stopped',
      externalConnect: 'Connect',
      connecting: 'Connecting…',
      connectFailed: 'Could not connect: {message}',
      externalActionFailed: 'The emulator action failed: {message}',
      externalStart: 'Start',
      externalStop: 'Stop',
      externalEnable: 'Enable this emulator',
      externalDisable: 'Switch this emulator off',
      externalEnabled: 'On',
      externalDisabled: 'Off',
      externalAddLabel: 'Add host:port',
      externalAdd: 'Add',
      externalAdded: 'Added. Connect it from the device list or with Manual connect.',
      manualLabel: 'Manual connect',
      manualPlaceholder: 'host:port, for example 127.0.0.1:7555',
      manualConnect: 'Connect',
      manualInvalid: 'Enter host:port, for example 127.0.0.1:7555.',
      manualConnected: 'Connected.',
      logsEmptyTitle: 'No tasks yet',
      logsEmptyBody: 'Starting an emulator, installing an APK, or building a project shows up here with its progress and the tail of its log.',
      logCancel: 'Cancel',
      logCancelConfirm: 'Confirm cancel',
      logCancelDone: 'Cancel requested.',
      logCancelFailed: 'Could not cancel the task: {message}',
      logExpand: 'Logs',
      logCollapse: 'Hide logs',
      logNoLines: 'No log lines yet.',
      setToolchain: 'Toolchain',
      setToolchainHint: 'Which Android tool family the Host drives. Auto prefers the new `android` CLI and falls back to the classic SDK tools.',
      toolchain_auto: 'Auto',
      'toolchain_android-cli': 'Android CLI',
      toolchain_classic: 'Classic SDK tools',
      setDetected: 'Detected tools',
      setRescan: 'Re-detect',
      setScanning: 'Detecting…',
      setSdkDir: 'SDK directory',
      setFrom: 'from {source}',
      setAdb: 'adb',
      setEmulator: 'Emulator',
      setAcceleration: 'acceleration {state}',
      setAvailable: 'available',
      setUnavailable: 'unavailable',
      setUnknown: 'unknown',
      setAndroidCli: 'Android CLI',
      setJava: 'JDK',
      setGradle: 'Gradle',
      notDetected: 'Not found',
      detected: 'Found',
      setPaths: 'Path overrides',
      setPathsHint: 'Leave a field empty to auto-detect it.',
      pathSdkDir: 'SDK directory',
      pathJavaHome: 'JAVA_HOME',
      pathAdb: 'adb',
      pathEmulator: 'emulator',
      pathAvdmanager: 'avdmanager',
      pathSdkmanager: 'sdkmanager',
      pathAndroidCli: 'android CLI',
      pathGradle: 'gradle',
      setEmulatorGroup: 'Emulator defaults',
      setGpu: 'Graphics',
      gpu_auto: 'Auto',
      gpu_host: 'Host GPU',
      gpu_swiftshader_indirect: 'SwiftShader',
      gpu_angle_indirect: 'ANGLE',
      gpu_off: 'Off',
      setHeadless: 'Launch without a window',
      setHeadlessHint: 'Useful for automation; the device still shows up in adb.',
      setPortStart: 'First console port',
      setPortHint: 'Ports are allocated from here in pairs (5554/5555, 5556/5557…).',
      setRamMb: 'Memory (MB)',
      setCores: 'CPU cores',
      setBootTimeout: 'Boot timeout (ms)',
      setBootTimeoutHint: 'How long a start waits for `sys.boot_completed`.',
      setExternal: 'External emulators',
      setExternalHint: 'Switching one off hides it from the device list; nothing is uninstalled.',
      setBuild: 'Build defaults',
      setBuildTasks: 'Gradle tasks',
      setBuildTasksHint: 'Space separated, for example `assembleDebug`.',
      setMinSdk: 'minSdk',
      setTargetSdk: 'targetSdk',
      setBuildTimeout: 'Build timeout (ms)',
      setBuildTimeoutHint: 'A longer build is killed.',
      setGradleUserHome: 'Gradle user home',
      setGradleUserHomeHint: 'Leave empty for the default (~/.gradle). In restricted environments Gradle cannot load its native libraries; point this at a writable directory (for example D:\\\\gradle-home).',
      setUi: 'Interface',
      setRefresh: 'Refresh every (seconds)',
      setRefreshHint: 'How often the page re-reads device and task state.',
      setPreview: 'Screenshot preview',
      setPreviewHint: 'Show the most recent capture on each device card.',
      savingNow: 'Saving…',
      saved: 'Saved.',
      saveFailed: 'Could not save: {message}',
      autoDetect: 'Auto',
      settingsPath: 'Settings file: {path}',
      actionControl: 'Control',
      controlHint: 'Open the live screen and control the device',
      viewerNeedsRunning: 'Start the device before controlling it.',
      viewerTitle: '{name} — live screen',
      viewerAlt: 'Live device screen',
      viewerLive: 'live',
      viewerIdle: 'offline',
      viewerFps: '{fps} fps',
      viewerKeys: 'Keys',
      keyBack: 'Back',
      keyHome: 'Home',
      keyRecents: 'Recents',
      keyEnter: 'Enter',
      keyDelete: 'Delete',
      keyPower: 'Power',
      viewerTextLabel: 'Text to type',
      viewerTextPlaceholder: 'Text for the focused field',
      viewerSend: 'Send',
      viewerSending: 'Sending…',
      viewerTextSent: 'Text sent.',
      viewerTextEmpty: 'Type something first.',
      viewerElements: 'Elements',
      viewerElementsHint: 'Outline every clickable element and tap it from there',
      viewerElementsLoading: 'Reading the screen…',
      viewerElementsEmpty: 'No clickable element on this screen.',
      viewerElementsFailed: 'Could not read the screen: {message}',
      viewerShot: 'Screenshot',
      viewerShotHint: 'Capture this screen and show the saved file path',
      viewerShotBusy: 'Capturing…',
      viewerShotTaken: 'Screenshot captured.',
      viewerShotSaved: 'Saved to {path}',
      viewerReconnect: 'Reconnect',
      viewerClose: 'Close',
      viewerRetry: 'Retry',
      viewerStatic: 'Static screenshot',
      viewerStaticOnly: 'static frame',
      viewerNotRunning: 'The device is not running',
      viewerNotRunningBody: 'Start it from the device card, then open Control again.',
      viewerStreamFailedTitle: 'Live screen failed',
      viewerStreamFailed: '{message}',
      viewerStreamErrorHint: 'The stream stopped. Reconnect to start it again.',
      viewerActionFailed: 'Action failed: {message}',
      setStream: 'Live screen',
      setStreamHint: 'Used by the Control viewer only; the rest of the page is unaffected.',
      setFps: 'Frames per second',
      setFpsHint: '2–15. Higher follows motion more closely and costs more CPU.',
      setIdleSeconds: 'Keep the stream for (seconds)',
      setIdleSecondsHint: 'How long the device keeps capturing after the last viewer closes.',
      setMaxWidth: 'Frame width (px)',
      setMaxWidthHint: '240–2400. Wider frames are sharper; narrower ones keep big screens under 50 KB as JPEG.',
      setToolchainPageHint: 'JDK and Gradle versions, paths and one-click install live on the Toolchain page.',
      toolchainNav: 'Toolchain',
      tcCurrent: 'In use',
      tcCurrentHint: 'What the plugin would use right now, after settings and environment detection.',
      tcNoneInUse: 'None',
      tcInUse: 'in use',
      tcInUseHint: 'Use this one',
      tcAlreadyInUse: 'Already in use',
      tcUse: 'Use',
      tcUseDone: 'Switched.',
      tcActionFailed: 'Failed: {message}',
      tcNoJdkShort: 'No JDK is in use. Install one below, or point JAVA_HOME at a JDK.',
      tcNoGradleShort: 'No Gradle is in use. Install one below, or build with the quick pipeline.',
      tcJavacMissing: 'javac missing',
      tcCompatOk: 'works with Gradle',
      tcCompatNo: 'not for this Gradle',
      tcCompatTooNew: 'too new for Gradle',
      tcCompatTooOld: 'too old for Gradle',
      tcCompatUnknown: 'unknown',
      tcCompatNoHint: 'This JDK cannot run the detected Gradle.',
      tcInstallJdk21: 'Install JDK 21',
      tcSource_settings: 'from settings',
      tcSource_JAVA_HOME: 'JAVA_HOME',
      tcSource_registry: 'registry',
      'tcSource_common-dir': 'common folder',
      tcSource_toolchains: 'toolchains dir',
      'tcSource_android-studio': 'Android Studio',
      tcGradleKind_settings: 'from settings',
      tcGradleKind_path: 'on PATH',
      'tcGradleKind_wrapper-cache': 'wrapper cache',
      tcGradleKind_toolchains: 'toolchains dir',
      tcJdks: 'Detected JDKs',
      tcJdksHint: 'Every JDK this machine offers. The plugin builds with the one marked in use.',
      tcGradles: 'Detected Gradle',
      tcGradlesHint: 'The wrapper of a project wins when it has one; this is the fallback.',
      tcNoJdkTitle: 'No JDK found',
      tcNoJdkBody: 'Set JAVA_HOME, or install one with the download panel below — that needs no separate setup.',
      tcNoGradleTitle: 'No Gradle found',
      tcNoGradleBody: 'Install one below, or let a project use its own wrapper. The quick build pipeline needs neither.',
      tcInstall: 'Download and install',
      tcInstallHint: 'The Host downloads, unpacks under the install directory, and points the settings at the result.',
      tcFallback: 'Version list comes from the built-in catalogue (network unavailable).',
      tcInstallJdk: 'JDK',
      tcInstallGradle: 'Gradle',
      tcNoVersions: 'No version could be listed.',
      tcVersionsFailed: 'Could not read the version list: {message}',
      tcPickVersion: 'Choose a version',
      tcInstallButton: 'Download and install',
      tcInstalling: 'Installing…',
      tcInstallStarted: 'Download started.',
      tcInstallWaiting: 'Waiting for the Host to report progress…',
      tcProgress: '{percent}%',
      tcCancel: 'Cancel',
      tcCancelled: 'Install cancelled.',
      tcInstallDone: 'Installed {name}; it is now in use.',
      tcInstallFailed: 'Install failed: {message}',
      tcInstallNoResult: 'the install finished but the tool is not in the list',
      tcDirs: 'Install directory',
      tcDirsHint: 'Downloads and unpacked tools live under this directory. Change it before installing.',
      tcDirLabel: 'Install directory',
      tcDirPlaceholder: 'Directory for downloaded JDKs and Gradle',
      tcDirSave: 'Save',
      tcDirJdks: 'JDKs',
      tcDirGradles: 'Gradle',
      tcInUseJdk: 'JDK in use',
      tcInUseGradle: 'Gradle in use',
      tcNoInstalls: 'Nothing has been installed by the plugin yet.',
      tcInstalledByPlugin: 'installed here',
      tcRemove: 'Delete',
      tcRemoveConfirm: 'Confirm delete',
      tcRemoveWarning: 'Deletes the downloaded files from disk. This cannot be undone.',
      tcRemoveDone: 'Removed.',
      tabPerf: 'Perf',
      perfAction: 'Perf',
      perfActionHint: 'Open the performance tab for this device',
      perfDeviceApp: 'Device and app',
      perfDevice: 'Device',
      perfPackage: 'Package',
      perfPackagePlaceholder: 'com.example.app (leave empty for system metrics only)',
      perfCurrentApp: 'Current app',
      perfCurrentAppBusy: 'Reading…',
      perfCurrentAppHint: 'Read the foreground package from the device',
      perfCurrentAppNone: 'The device did not report a foreground app.',
      perfClear: 'Clear',
      perfNoPackageHint: 'No package: the snapshot and the monitor cover the system only; app metrics stay empty.',
      perfSystemOnly: 'system only',
      perfNoDeviceTitle: 'No device is running',
      perfNoDeviceBody: 'Performance sampling needs a running device. Start one from the Devices tab, or create an AVD on the New tab.',
      perfSnapshot: 'Snapshot',
      perfSnapshotButton: 'Take snapshot',
      perfSnapshotBusy: 'Sampling…',
      perfSnapshotHint: 'Captures CPU, memory, jank, fps, thermal and battery once.',
      perfSnapshotFailed: 'Snapshot failed: {message}',
      perfCpu: 'App CPU',
      perfPss: 'PSS',
      perfRss: 'RSS',
      perfJavaHeap: 'Java heap',
      perfNativeHeap: 'Native heap',
      perfJank: 'Jank',
      perfFps: 'Recent FPS',
      perfLoad: 'Load average',
      perfFreeMem: 'Free memory',
      perfThermal: 'Thermal',
      perfBattery: 'Battery',
      perfDataFree: '/data free',
      perfUnavailable: 'not available',
      perfCharging: 'charging',
      perfDischarging: 'on battery',
      perfMonitor: 'Continuous monitoring',
      perfInterval: 'Interval',
      perfDuration: 'Duration',
      perfManual: 'Until stopped',
      perf30s: '30 seconds',
      perf1m: '1 minute',
      perf5m: '5 minutes',
      perfStart: 'Start monitoring',
      perfStop: 'Stop',
      perfStarting: 'Starting…',
      perfStopping: 'Stopping…',
      perfLive: 'recording',
      perfSamples: '{count} samples',
      perfWaitingSample: 'Waiting for the first sample…',
      perfMonitorStarted: 'Monitoring started.',
      perfMonitorFailed: 'Monitoring failed: {message}',
      perfStopped: 'Stopped; {count} samples collected.',
      perfMetric: 'Metric',
      perfAvg: 'avg',
      perfP95: 'p95',
      perfMax: 'peak',
      perfMin: 'lowest',
      perfThermalChanges: 'Thermal changes',
      perfCsv: 'CSV',
      perfSessions: 'Sessions',
      perfRunning: 'recording',
      perfStoppedTag: 'stopped',
      perfReport: 'Report',
      perfReportFailed: 'Could not read the report: {message}',
      perfSessionsFailed: 'Could not read the sessions: {message}',
      perfSessionStopped: 'Session stopped.',
      perfNoSessions: 'No monitoring session yet.',
      perfPickSession: 'Choose a session',
      perfBase: 'Baseline',
      perfTarget: 'Target',
      perfCompare: 'Compare',
      perfCompareRun: 'Compare',
      perfCompareFailed: 'Could not compare: {message}',
      perfCompareNeedsTwo: 'Pick two different sessions.',
      perfTrace: 'Perfetto trace',
      perfSeconds: 'Seconds',
      perfTraceButton: 'Capture trace',
      perfTraceBusy: 'Capturing…',
      perfTraceHint: 'Records a system trace for the selected window.',
      perfTraceOpen: 'Open it at ui.perfetto.dev (Open trace file) to inspect the timeline.',
      perfTraceSaved: 'The trace is saved under android-forge/perf/ in the session working directory.',
      perfTraceFailed: 'Trace failed: {message}',
      perfActionFailed: 'Action failed: {message}',
      viewerOverlay: 'Element overlay',
      viewerInspect: 'Inspect',
      inspectHint: 'Inspect the layout: pick an element to read its details',
      inspectTitle: 'Layout inspector',
      inspectCount: '{count} nodes',
      inspectSearch: 'Search text, id or class',
      inspectClickableOnly: 'Clickable only',
      inspectPick: 'Click an element on the screen to read its details.',
      inspectNoMatch: 'No node matches.',
      inspectClass: 'Class',
      inspectId: 'id',
      inspectText: 'Text',
      inspectDesc: 'Description',
      inspectPath: 'Path',
      inspectBounds: 'Bounds',
      inspectSize: 'Size',
      inspectCenter: 'Center',
      inspectFlagClickable: 'clickable',
      inspectFlagScrollable: 'scrollable',
      inspectFlagEditable: 'editable',
      inspectFlagFocusable: 'focusable',
      inspectFlagEnabled: 'enabled',
      inspectTapIt: 'Tap it',
      inspectCopy: 'Copy text',
      inspectCopied: 'Copied.',
      inspectCopyFailed: 'Could not copy.',
      inspectCopyEmpty: 'This node has no text to copy.',
      inspectNode: 'node',
      inspectCollapse: 'Collapse',
      inspectExpand: 'Expand',
      viewerActionRefused: 'The device refused that action.',
      viewerNotReady: 'The picture is not ready yet — wait for the preview, then try again.',
      consoleTrigger: 'Control desk',
      consoleHint: 'Click = tap · wheel = scroll · double click = double tap · press and hold = long press · drag = finger path',
      sidebarTitle: 'Android',
      sidebarGuideTitle: 'Android workshop',
      sidebarGuideDescription: 'Devices, the live screen, and direct control in the right sidebar.',
      sidebarNoDevice: 'No running Android device',
      sidebarNoDeviceHint: 'Start one below, or open the Android workshop page to create or boot an AVD.',
      sidebarStart: 'Start',
      sidebarStartFailed: 'Could not start the device: {message}',
      sidebarRefreshFailed: 'Could not refresh the device list: {message}',
      headerAction: 'Android',
      headerActionHint: 'Open the Android sidebar',
      consoleNoDevice: 'No device is running — start one in Android workshop.',
      consoleNoDeviceBody: 'Open the Android workshop sidebar page, press Start on a device card, then come back here.',
      consoleDevice: 'Device',
      consoleLive: 'Live picture',
      controlNav: 'Controls',
      controlHint: 'How the picture reacts to the mouse and touch.',
      controlInteraction: 'Interaction',
      controlInteractionHint: 'Applies to the modal viewer and the control desk.',
      setLongPress: 'Long-press threshold (ms)',
      setLongPressHint: '300–2000. How long a press must last before it becomes a long press.',
      setTapMove: 'Tap tolerance (px)',
      setTapMoveHint: '4–40. Movement above this becomes a drag instead of a tap.',
      setShowRipple: 'Press ripple',
      setShowRippleHint: 'Draw a small ripple where you press.',
      setDragMode: 'Drag',
      setDragModeHint: 'Finger path sends the sampled path; swipe sends only the endpoints.',
      setDragGesture: 'Finger path',
      setDragSwipe: 'Swipe',
      setWheel: 'Wheel scroll',
      setWheelHint: 'Turn the wheel into a scroll on the device (Shift = horizontal).',
      setScrollSpeed: 'Scroll amount',
      setScrollSpeedHint: '0.1–1. How far one wheel step scrolls.',
      controlStream: 'Picture stream',
      controlStreamHint: 'The same values as on the Android workshop page.',
      save: 'Save',
      record: 'Record',
      recording: 'Recording… {seconds}s',
      recordSeconds: 'Recording length',
      recordHint: 'Record the screen to an MP4 under android-forge/shots',
      recordSaved: 'Recording saved: {path}',
      recordDone: 'Recording saved.',
      recordFailed: 'Recording failed: {message}',
      avdConfigAction: 'Config',
      avdConfigHint: 'Hardware parameters of this AVD',
      avdConfigTitle: 'Hardware of {name}',
      avdConfigLoadFailed: 'Could not read the config: {message}',
      avdConfigSaved: 'Applied {count} change(s).',
      avdConfigFailed: 'Could not save: {message}',
      avdConfigUnchanged: 'Nothing changed.',
      avdConfigEmpty: 'This AVD exposes no editable parameters.',
      avdConfigRunningHint: 'The AVD is running: changes take effect after a restart.',
      avdSizePlaceholder: 'e.g. 2048 or 512M',
      avdSnapshotsAction: 'Snapshots',
      avdSnapshotsHint: 'Snapshot manager of this AVD',
      avdSnapshotsTitle: 'Snapshots of {name}',
      avdSnapshotsNote: 'Starting from a snapshot boots in seconds instead of a cold boot (the emulator is launched with -snapshot <name>).',
      avdSnapshotsLoadFailed: 'Could not read the snapshots: {message}',
      avdSnapshotsEmpty: 'No snapshot yet.',
      avdSnapshotsTotal: 'Total size',
      avdSnapshotName: 'Snapshot name',
      avdSnapshotSave: 'Save the current state',
      avdSnapshotSaveHint: 'Only a running AVD can be saved',
      avdSnapshotNeedsRunning: 'Start the AVD before saving a snapshot',
      avdSnapshotCurrent: 'current',
      avdSnapshotDelete: 'Delete',
      avdSnapshotDeleteConfirm: 'Confirm delete',
      avdSnapshotDeleteWarning: 'Deletes the snapshot files from disk. This cannot be undone.',
      avdSnapshotLoad: 'Load',
      avdSnapshotLoading: 'Loading…',
      avdSnapshotStart: 'Start from this',
      avdSnapshotStartHint: 'Boot the AVD from this snapshot',
      avdSnapshotBooted: 'The device is booting from the snapshot.',
      avdSnapshotDone: 'Done.',
      avdSnapshotFailed: 'Snapshot action failed: {message}',
      avdSnapshotStarting: 'Starting from {name}…',
      filesAction: 'Files',
      filesHint: 'Browse the device file system',
      filesTitle: 'Files of {name}',
      filesUp: 'Up',
      filesMkdir: 'New folder',
      filesNewFolder: 'Folder name',
      filesMkdirDone: 'Folder created.',
      filesUpload: 'Upload',
      filesUploading: 'Uploading {name}…',
      filesUploaded: 'Uploaded {name}.',
      filesTooBig: 'That file is larger than {limit}: upload it with adb push instead.',
      filesEmpty: 'This folder is empty.',
      filesLoadFailed: 'Could not list this folder: {message}',
      filesActionFailed: 'File action failed: {message}',
      filesPath: 'Path',
      filesSpace: 'Storage',
      filesFree: 'free',
      filesDir: 'folder',
      filesDownload: 'Download',
      filesDownloading: 'Downloading…',
      filesDownloaded: 'Downloaded {name}.',
      filesRename: 'Rename',
      filesRenameDone: 'Renamed.',
      filesConfirm: 'OK',
      filesRemove: 'Delete',
      filesRemoveConfirm: 'Confirm delete',
      filesRemoveWarning: 'Deletes it from the device. This cannot be undone.',
      filesRemoveDone: 'Deleted.',
      tabTests: 'Tests',
      testsProject: 'Project directory',
      testsProjectPlaceholder: 'Project directory (defaults to the session directory)',
      testsMode: 'Mode',
      testsUnit: 'Unit tests',
      testsInstrumented: 'Instrumented tests',
      testsFilter: 'Filter (--tests)',
      testsRun: 'Run',
      testsRunning: 'Running…',
      testsRunFailed: 'The test run failed: {message}',
      testsReports: 'List reports',
      testsReportsHint: 'List the JUnit reports already on disk without running anything',
      testsResultsFailed: 'Could not list the reports: {message}',
      testsHint: 'Unit tests run plain Gradle testDebugUnitTest; instrumented tests need a booted device.',
      testsEmptyTitle: 'No test run yet',
      testsEmptyBody: 'Point at a Gradle project, pick a mode and press Run — or list the reports already on disk.',
      testsTotal: 'total',
      testsPassed: 'passed',
      testsFailed: 'failed',
      testsSkipped: 'skipped',
      testsDuration: '{seconds} s',
      testsNoCases: 'No individual test cases in the report.',
      testsNoMessage: 'The report carries no failure message.',
      testsShowOutput: 'Show output ({lines} lines)',
      testsHideOutput: 'Hide output',
      testsNoReports: 'No report file on disk for this project.',
      testsCaseCount: '{count} cases',
      testsAm: 'Instrumented run (am instrument)',
      testsAmHint: 'Run a prebuilt test APK on a device — no Gradle involved.',
      testsPackage: 'Test package',
      testsRunner: 'Runner',
      testsAmRun: 'Run',
      testsAmEmpty: 'Nothing has run yet.',
      testsAmFailed: 'am instrument failed: {message}',
      testsAmDevice: 'Device',
      debugAction: 'Debug',
      debugHint: 'Attach the JDWP debugger to this device',
      debugTitle: 'Debug {name}',
      debugPackage: 'Package',
      debugNeedsSerial: 'This device has no serial to debug',
      debugAttach: 'Attach',
      debugAttaching: 'Attaching…',
      debugAttachHint: 'Attach jdb to the app process',
      debugAttachFailed: 'Attach failed: {message}',
      debugAttached: 'Attached to {pkg}.',
      debugDetach: 'Detach',
      debugDetached: 'Detached.',
      debugNoSession: 'not attached',
      debugNeedsSession: 'Attach to an app first.',
      debugSuspended: 'suspended',
      debugRunning: 'running',
      debugCommands: '{count} cmds',
      debugLocation: 'Location',
      debugBreak: 'Break',
      debugResume: 'Continue',
      debugStepOver: 'Step over',
      debugStepInto: 'Step into',
      debugStepOut: 'Step out',
      debugLocals: 'Variables',
      debugStack: 'Stack',
      debugThreads: 'Threads',
      debugWhere: 'Where',
      debugExpression: 'Expression',
      debugExpressionPlaceholder: 'e.g. this.count',
      debugPrint: 'Evaluate',
      debugCrash: 'Crash log',
      debugCrashBusy: 'Reading…',
      debugCrashFailed: 'Could not read the crash log: {message}',
      debugCurrentNone: 'The device did not report a foreground app.',
      debugCommandFailed: 'Command failed: {message}',
      debugListFailed: 'Could not read the debug sessions: {message}',
      debugOutput: 'Debug output',
      debugOutputEmpty: 'Attach, then set a breakpoint and press Continue — output shows up here.',
      signTitle: 'Release signing',
      signHint: 'The keystore release builds are signed with — quick and Gradle mode=release both use it.',
      signLoadFailed: 'Could not read the signing state: {message}',
      signReady: 'Release signing is ready.',
      signNotReady: 'Release signing is not ready yet.',
      signKeystore: 'Keystore',
      signExists: 'exists',
      signMissing: 'missing',
      signAlias: 'Alias',
      signStorePasswordSource: 'Store password',
      signKeyPasswordSource: 'Key password',
      signStorePassword: 'Store password (write to change)',
      signKeyPassword: 'Key password (write to change)',
      signStorePasswordEnv: 'Store password env var',
      signKeyPasswordEnv: 'Key password env var',
      signSourceSettings: 'settings file',
      signSourceNone: 'not set',
      signUnset: 'Not set',
      signPlaintextWarning: 'Passwords kept in the settings file are plain text; prefer environment variables.',
      signGenerateOpen: 'Generate a keystore',
      signGenerateClose: 'Hide the generator',
      signGenerate: 'Generate',
      signGenerating: 'Generating…',
      signGenerated: 'Generated {path} and set it as the release keystore.',
      signGenerateFailed: 'Could not generate: {message}',
      signNewKeystore: 'Path',
      signNewAlias: 'Alias',
      signNewStorePassword: 'Store password',
      signNewKeyPassword: 'Key password',
      signSameAsStore: 'Empty = same as the store password',
      signValidity: 'Validity (days)',
      signDname: 'Distinguished name',
      signPasswordRequired: 'A store password is required.',
      signVerify: 'Verify',
      signVerifying: 'Verifying…',
      signVerifyOk: 'Keystore read; {count} alias(es).',
      signVerifyFailed: 'Could not read the keystore: {message}',
      signNoAliases: 'The keystore has no entries.',
      signVerifyHint: 'Read the keystore back and list its aliases',
      signBuildHint: 'Release builds use this keystore: android_build action=quick mode=release signs directly, action=gradle mode=release is passed as signing properties.',
    }

    /** Chinese dictionary, matching the language of the tool descriptions. */
    const zh = {
      trigger: '安卓工坊',
      triggerTitle: '安卓设备、模拟器与任务',
      panelTitle: '安卓工坊',
      settingsNav: '安卓工坊',
      tabDevices: '设备',
      tabCreate: '新建',
      tabLogs: '日志',
      summaryDevices: '{count} 台设备 · {running} 台运行中',
      summaryTasks: '{count} 个任务进行中',
      summaryLoading: '加载中…',
      summaryNoSdk: '未找到 SDK',
      refresh: '刷新',
      refreshing: '刷新中…',
      refreshHint: '重新读取设备与工具链',
      retry: '重试',
      loading: '加载中…',
      loadFailed: '读取失败：{message}',
      staleData: '刷新失败，显示的是上次的数据。{message}',
      healthTitle: '需要处理',
      healthFix: '处理办法：{fix}',
      settingsHint: '在「设置 → 安卓工坊」里检查工具链和路径。',
      sdkMissingTitle: '没有找到 Android SDK',
      sdkMissingBody: '这台机器上没有可用的 Android SDK。在「设置 → 安卓工坊」里指定 SDK 目录，或者用 Android Studio 装一份。',
      noEmulatorTitle: '没有安装模拟器包',
      noEmulatorBody: 'adb 设备仍然可以管理，但启动 AVD 需要模拟器包。{fix}',
      noDevicesTitle: '还没有设备',
      noDevicesBody: '在下面启动一个 AVD，或者到「新建」标签创建一个。第三方模拟器连上后会出现在这里。',
      noImagesBody: '还没有安装系统镜像。先用 SDK 管理器装一个，再来创建 AVD。',
      statusRunning: '运行中',
      statusBooting: '启动中',
      statusStopped: '已停止',
      statusOffline: '离线',
      statusUnauthorized: '未授权',
      statusError: '异常',
      taskRunning: '进行中',
      taskSucceeded: '已完成',
      taskFailed: '失败',
      taskCancelled: '已取消',
      deviceKindAvd: 'AVD',
      deviceKindExternal: '外部模拟器',
      deviceKindAdb: 'adb 设备',
      providerSdk: 'SDK',
      providerMuMu: 'MuMu',
      providerLdplayer: '雷电',
      providerBluestacks: '蓝叠',
      providerNox: '夜神',
      providerGenymotion: 'Genymotion',
      providerWsa: 'Windows 子系统',
      providerUsb: 'USB 设备',
      providerNetwork: '网络设备',
      providerCustom: '自定义',
      providerAdb: 'adb',
      metaApi: 'API {level}',
      unknownDevice: '未知设备',
      actionDone: '已完成。',
      actionFailed: '操作失败：{message}',
      blockedSuffix: '不可操作：{reason}',
      actionStart: '启动',
      starting: '启动中…',
      startHint: '启动这台设备',
      actionStop: '停止',
      stopping: '停止中…',
      stopHint: '停止这台设备',
      actionColdBoot: '冷启动',
      coldBootHint: '不带快照重新启动',
      actionWipe: '清除数据',
      confirmWipe: '确认清除',
      wipeHint: '清空这个 AVD 的用户数据',
      wipeWarning: '会清空这个 AVD 的用户数据，设备必须先停止。此操作无法撤销。',
      actionDelete: '删除',
      confirmDelete: '确认删除',
      deleteHint: '删除这个 AVD',
      deleteWarning: '会删除这个 AVD 及其磁盘镜像，无法撤销。',
      cancel: '取消',
      actionShot: '截图预览',
      capturing: '截图中…',
      shotHint: '截取当前屏幕',
      shotAlt: '设备截图',
      shotZoom: '点击放大',
      shotPending: '还没有截图。',
      shotUnavailable: '截图不可用，重新截一次。',
      actionInstall: '安装 APK',
      apkLabel: 'APK 路径',
      apkPlaceholder: 'D:\\build\\app-debug.apk',
      apkRequired: '请先填写 APK 路径。',
      installButton: '安装',
      installing: '安装中…',
      installStarted: '已开始安装，可以在「日志」标签里看进度。',
      actionAdb: 'adb 命令',
      adbHint: '在这台设备上执行 adb 命令',
      adbNeedsSerial: '这台设备还没有序列号，adb 指不到它。',
      adbLabel: 'adb 参数',
      adbPlaceholder: 'shell getprop ro.product.model',
      adbRun: '执行',
      adbRunning: '执行中…',
      adbRequired: '请先填写 adb 参数。',
      adbEmpty: '（没有输出）',
      close: '关闭',
      createTitle: '新建模拟器',
      createHint: '用已安装的系统镜像创建一个 AVD。名称就是 AVD 标识，按 Android 的命名规则。',
      formImage: '系统镜像',
      imageRequired: '请先安装系统镜像。',
      formProfile: '设备型号',
      profileAny: '任意（默认机型）',
      profilePlaceholder: '设备型号 id，例如 pixel_7',
      profilesFallback: '读不到设备型号列表（{message}），可以直接填 profile id。',
      formName: '名称',
      namePlaceholder: 'Pixel_9_API_35',
      nameInvalid: '名称只能用 1–64 个字母、数字、点、下划线或连字符。',
      formRam: '内存',
      formCores: 'CPU 核心',
      formDefault: '默认',
      createButton: '创建',
      creating: '创建中…',
      createDone: '已创建 {name}。',
      createFailed: '创建失败：{message}',
      externalTitle: '连接外部模拟器',
      externalHint: '这台机器上已安装的模拟器。连上之后就是普通的 adb 设备。',
      externalEmpty: '没有检测到第三方模拟器。',
      externalRunning: '运行中',
      externalStopped: '未运行',
      externalConnect: '连接',
      connecting: '连接中…',
      connectFailed: '连接失败：{message}',
      externalActionFailed: '模拟器操作失败：{message}',
      externalStart: '启动',
      externalStop: '停止',
      externalEnable: '启用这个模拟器',
      externalDisable: '停用这个模拟器',
      externalEnabled: '已启用',
      externalDisabled: '已停用',
      externalAddLabel: '添加 host:port',
      externalAdd: '添加',
      externalAdded: '已添加。可以在设备列表或「手动连接」里连它。',
      manualLabel: '手动连接',
      manualPlaceholder: 'host:port，例如 127.0.0.1:7555',
      manualConnect: '连接',
      manualInvalid: '请填写 host:port，例如 127.0.0.1:7555。',
      manualConnected: '已连接。',
      logsEmptyTitle: '还没有任务',
      logsEmptyBody: '启动模拟器、安装 APK、构建项目都会出现在这里，带进度和日志尾巴。',
      logCancel: '取消',
      logCancelConfirm: '确认取消',
      logCancelDone: '已请求取消。',
      logCancelFailed: '取消任务失败：{message}',
      logExpand: '日志',
      logCollapse: '收起日志',
      logNoLines: '还没有日志。',
      setToolchain: '工具链',
      setToolchainHint: 'Host 用哪一套 Android 工具。自动会优先用新的 `android` CLI，没有就退回经典 SDK 工具。',
      toolchain_auto: '自动',
      'toolchain_android-cli': 'Android CLI',
      toolchain_classic: '经典 SDK 工具',
      setDetected: '检测到的工具',
      setRescan: '重新检测',
      setScanning: '检测中…',
      setSdkDir: 'SDK 目录',
      setFrom: '来自 {source}',
      setAdb: 'adb',
      setEmulator: '模拟器',
      setAcceleration: '硬件加速 {state}',
      setAvailable: '可用',
      setUnavailable: '不可用',
      setUnknown: '未知',
      setAndroidCli: 'Android CLI',
      setJava: 'JDK',
      setGradle: 'Gradle',
      notDetected: '未检测到',
      detected: '已找到',
      setPaths: '路径覆盖',
      setPathsHint: '留空表示自动检测。',
      pathSdkDir: 'SDK 目录',
      pathJavaHome: 'JAVA_HOME',
      pathAdb: 'adb',
      pathEmulator: '模拟器',
      pathAvdmanager: 'avdmanager',
      pathSdkmanager: 'sdkmanager',
      pathAndroidCli: 'android CLI',
      pathGradle: 'gradle',
      setEmulatorGroup: '模拟器默认参数',
      setGpu: '图形加速',
      gpu_auto: '自动',
      gpu_host: '本机 GPU',
      gpu_swiftshader_indirect: '软件渲染',
      gpu_angle_indirect: 'ANGLE',
      gpu_off: '关闭',
      setHeadless: '无窗口启动',
      setHeadlessHint: '适合自动化；设备仍然会出现在 adb 里。',
      setPortStart: '起始控制台端口',
      setPortHint: '从这里按对分配端口（5554/5555、5556/5557…）。',
      setRamMb: '内存（MB）',
      setCores: 'CPU 核心',
      setBootTimeout: '启动超时（毫秒）',
      setBootTimeoutHint: '启动时等 `sys.boot_completed` 的最长时间。',
      setExternal: '外部模拟器',
      setExternalHint: '关掉只是从设备列表里隐藏，不会卸载任何东西。',
      setBuild: '构建默认值',
      setBuildTasks: 'Gradle 任务',
      setBuildTasksHint: '空格分隔，例如 `assembleDebug`。',
      setMinSdk: 'minSdk',
      setTargetSdk: 'targetSdk',
      setBuildTimeout: '构建超时（毫秒）',
      setBuildTimeoutHint: '超过这个时间的构建会被结束。',
      setGradleUserHome: 'Gradle 用户目录',
      setGradleUserHomeHint: '留空用系统默认（~/.gradle）。某些受限环境里 Gradle 的原生库加载不了，填一个可写目录（例如 D:\\\\gradle-home）即可。',
      setUi: '界面',
      setRefresh: '刷新间隔（秒）',
      setRefreshHint: '页面多久重新读一次设备和任务状态。',
      setPreview: '截图预览',
      setPreviewHint: '在设备卡片上显示最近一次截图。',
      savingNow: '保存中…',
      saved: '已保存。',
      saveFailed: '保存失败：{message}',
      autoDetect: '自动',
      settingsPath: '设置文件：{path}',
      actionControl: '操控',
      controlHint: '打开实时画面并操控这台设备',
      viewerNeedsRunning: '设备启动后才能操控。',
      viewerTitle: '{name} · 实时画面',
      viewerAlt: '设备实时画面',
      viewerLive: '实时',
      viewerIdle: '未连接',
      viewerFps: '{fps} fps',
      viewerKeys: '按键',
      keyBack: '返回',
      keyHome: '主页',
      keyRecents: '多任务',
      keyEnter: '回车',
      keyDelete: '删除',
      keyPower: '电源',
      viewerTextLabel: '要输入的文字',
      viewerTextPlaceholder: '输入到当前焦点输入框的文字',
      viewerSend: '发送',
      viewerSending: '发送中…',
      viewerTextSent: '文字已发送。',
      viewerTextEmpty: '请先输入内容。',
      viewerElements: '元素',
      viewerElementsHint: '框出所有可点元素，直接点框就能点设备',
      viewerElementsLoading: '正在读取界面…',
      viewerElementsEmpty: '这个界面没有可点元素。',
      viewerElementsFailed: '读取界面失败：{message}',
      viewerShot: '截图',
      viewerShotHint: '截取当前画面，并给出保存路径',
      viewerShotBusy: '截图中…',
      viewerShotTaken: '已截图。',
      viewerShotSaved: '已保存到 {path}',
      viewerReconnect: '重连',
      viewerClose: '关闭',
      viewerRetry: '重试',
      viewerStatic: '查看静态截图',
      viewerStaticOnly: '静态帧',
      viewerNotRunning: '设备没有在运行',
      viewerNotRunningBody: '先在设备卡片上启动它，再打开「操控」。',
      viewerStreamFailedTitle: '实时画面失败',
      viewerStreamFailed: '{message}',
      viewerStreamErrorHint: '画面流已断开，重连可以重新开始。',
      viewerActionFailed: '操作失败：{message}',
      setStream: '画面流',
      setStreamHint: '只影响「操控」里的实时画面，页面其它部分不受影响。',
      setFps: '帧率（fps）',
      setFpsHint: '2–15。越高越跟手，也更费 CPU。',
      setIdleSeconds: '画面保留（秒）',
      setIdleSecondsHint: '最后一个查看器关闭后，设备端继续截屏多久再停。',
      setMaxWidth: '画面宽度（像素）',
      setMaxWidthHint: '240–2400。越宽越清楚；调小可以让大屏画面压到 50 KB 以内的 JPEG。',
      setToolchainPageHint: 'JDK 与 Gradle 的版本、路径和一键安装都在「工具链」页面。',
      toolchainNav: '工具链',
      tcCurrent: '当前使用',
      tcCurrentHint: '按设置与环境探测的结果，插件现在会用的就是这两个。',
      tcNoneInUse: '未设置',
      tcInUse: '使用中',
      tcInUseHint: '改用这一个',
      tcAlreadyInUse: '已经是当前使用的版本',
      tcUse: '使用',
      tcUseDone: '已切换。',
      tcActionFailed: '操作失败：{message}',
      tcNoJdkShort: '还没有在用的 JDK。在下面装一个，或者把 JAVA_HOME 指向一个 JDK。',
      tcNoGradleShort: '还没有在用的 Gradle。在下面装一个，或者用快速构建（不需要 Gradle）。',
      tcJavacMissing: '缺少 javac',
      tcCompatOk: '可用于 Gradle',
      tcCompatNo: '与当前 Gradle 不兼容',
      tcCompatTooNew: '版本太新',
      tcCompatTooOld: '版本太旧',
      tcCompatUnknown: '无法判断',
      tcCompatNoHint: '这个 JDK 跑不了检测到的 Gradle。',
      tcInstallJdk21: '安装 JDK 21',
      tcSource_settings: '来自设置',
      tcSource_JAVA_HOME: 'JAVA_HOME',
      tcSource_registry: '注册表',
      'tcSource_common-dir': '常见目录',
      tcSource_toolchains: 'toolchains 目录',
      'tcSource_android-studio': 'Android Studio',
      tcGradleKind_settings: '来自设置',
      tcGradleKind_path: 'PATH 上',
      'tcGradleKind_wrapper-cache': 'wrapper 缓存',
      tcGradleKind_toolchains: 'toolchains 目录',
      tcJdks: '检测到的 JDK',
      tcJdksHint: '这台机器上能找到的 JDK。插件用标着「使用中」的那个构建。',
      tcGradles: '检测到的 Gradle',
      tcGradlesHint: '项目自带 wrapper 时优先用 wrapper；这里是兜底的那个。',
      tcNoJdkTitle: '没有找到 JDK',
      tcNoJdkBody: '设置 JAVA_HOME，或者用下面的下载面板装一个 —— 装完不需要再手动配。',
      tcNoGradleTitle: '没有找到 Gradle',
      tcNoGradleBody: '在下面装一个，或者让项目用它自己的 wrapper。快速构建两条都不需要。',
      tcInstall: '下载并安装',
      tcInstallHint: 'Host 负责下载、解压到安装目录，并把设置指向装好的结果。',
      tcFallback: '版本列表来自内置清单（网络不可用）。',
      tcInstallJdk: 'JDK',
      tcInstallGradle: 'Gradle',
      tcNoVersions: '没有取到可安装的版本。',
      tcVersionsFailed: '读取版本列表失败：{message}',
      tcPickVersion: '选择版本',
      tcInstallButton: '下载并安装',
      tcInstalling: '安装中…',
      tcInstallStarted: '已开始下载。',
      tcInstallWaiting: '等待 Host 回报进度…',
      tcProgress: '{percent}%',
      tcCancel: '取消',
      tcCancelled: '已取消安装。',
      tcInstallDone: '已安装 {name}，并且已设为当前使用。',
      tcInstallFailed: '安装失败：{message}',
      tcInstallNoResult: '安装结束了，但列表里没有这个工具',
      tcDirs: '安装目录',
      tcDirsHint: '下载和解压出来的工具都放在这个目录下；要换目录请先改再装。',
      tcDirLabel: '安装目录',
      tcDirPlaceholder: '下载的 JDK 与 Gradle 放在哪里',
      tcDirSave: '保存',
      tcDirJdks: 'JDK',
      tcDirGradles: 'Gradle',
      tcInUseJdk: '在用的 JDK',
      tcInUseGradle: '在用的 Gradle',
      tcNoInstalls: '插件还没有装过任何东西。',
      tcInstalledByPlugin: '由插件安装',
      tcRemove: '删除',
      tcRemoveConfirm: '确认删除',
      tcRemoveWarning: '会从磁盘删掉这些下载文件，无法撤销。',
      tcRemoveDone: '已删除。',
      tabPerf: '性能',
      perfAction: '性能',
      perfActionHint: '打开这台设备的性能页',
      perfDeviceApp: '设备与应用',
      perfDevice: '设备',
      perfPackage: '包名',
      perfPackagePlaceholder: 'com.example.app（留空只采系统指标）',
      perfCurrentApp: '当前应用',
      perfCurrentAppBusy: '读取中…',
      perfCurrentAppHint: '从设备上读当前前台包名',
      perfCurrentAppNone: '设备没有报告前台应用。',
      perfClear: '清空',
      perfNoPackageHint: '没有填包名：快照和监测只覆盖系统指标，应用相关的格子会是空的。',
      perfSystemOnly: '仅系统',
      perfNoDeviceTitle: '没有运行中的设备',
      perfNoDeviceBody: '性能采样需要一台运行中的设备。去「设备」标签启动一台，或者到「新建」标签创建一个 AVD。',
      perfSnapshot: '快照',
      perfSnapshotButton: '拍快照',
      perfSnapshotBusy: '采样中…',
      perfSnapshotHint: '抓一次 CPU、内存、掉帧、帧率、温度与电池。',
      perfSnapshotFailed: '快照失败：{message}',
      perfCpu: '应用 CPU',
      perfPss: 'PSS',
      perfRss: 'RSS',
      perfJavaHeap: 'Java 堆',
      perfNativeHeap: 'Native 堆',
      perfJank: '掉帧率',
      perfFps: '最近帧率',
      perfLoad: '系统负载',
      perfFreeMem: '空闲内存',
      perfThermal: '温度状态',
      perfBattery: '电池',
      perfDataFree: '/data 剩余',
      perfUnavailable: '不可用',
      perfCharging: '充电中',
      perfDischarging: '未充电',
      perfMonitor: '连续监测',
      perfInterval: '采样间隔',
      perfDuration: '时长',
      perfManual: '手动停止',
      perf30s: '30 秒',
      perf1m: '1 分钟',
      perf5m: '5 分钟',
      perfStart: '开始监测',
      perfStop: '停止',
      perfStarting: '启动中…',
      perfStopping: '停止中…',
      perfLive: '采集中',
      perfSamples: '{count} 个采样',
      perfWaitingSample: '等待第一个采样…',
      perfMonitorStarted: '已开始监测。',
      perfMonitorFailed: '监测失败：{message}',
      perfStopped: '已停止，共 {count} 个采样。',
      perfMetric: '指标',
      perfAvg: '均值',
      perfP95: 'p95',
      perfMax: '峰值',
      perfMin: '最低',
      perfThermalChanges: '温度变化',
      perfCsv: 'CSV',
      perfSessions: '会话',
      perfRunning: '采集中',
      perfStoppedTag: '已结束',
      perfReport: '报告',
      perfReportFailed: '读取报告失败：{message}',
      perfSessionsFailed: '读取会话失败：{message}',
      perfSessionStopped: '会话已停止。',
      perfNoSessions: '还没有监测会话。',
      perfPickSession: '选择会话',
      perfBase: '基准',
      perfTarget: '目标',
      perfCompare: '对比',
      perfCompareRun: '对比',
      perfCompareFailed: '对比失败：{message}',
      perfCompareNeedsTwo: '请选择两个不同的会话。',
      perfTrace: 'Perfetto trace',
      perfSeconds: '秒数',
      perfTraceButton: '抓取 trace',
      perfTraceBusy: '抓取中…',
      perfTraceHint: '在选中时长内记录一段系统 trace。',
      perfTraceOpen: '用 ui.perfetto.dev（Open trace file）打开查看时间线。',
      perfTraceSaved: 'trace 保存在会话工作目录的 android-forge/perf/ 下。',
      perfTraceFailed: '抓取失败：{message}',
      perfActionFailed: '操作失败：{message}',
      viewerOverlay: '元素层',
      viewerInspect: '检查',
      inspectHint: '检查布局：点一个元素看它的详情',
      inspectTitle: '布局检查器',
      inspectCount: '{count} 个节点',
      inspectSearch: '搜索文本、id 或 class',
      inspectClickableOnly: '只看可点',
      inspectPick: '在画面上点一个元素，这里显示它的详情。',
      inspectNoMatch: '没有匹配的节点。',
      inspectClass: 'Class',
      inspectId: 'id',
      inspectText: '文本',
      inspectDesc: '描述',
      inspectPath: '路径',
      inspectBounds: '边界',
      inspectSize: '尺寸',
      inspectCenter: '中心',
      inspectFlagClickable: '可点',
      inspectFlagScrollable: '可滚动',
      inspectFlagEditable: '可编辑',
      inspectFlagFocusable: '可聚焦',
      inspectFlagEnabled: '可用',
      inspectTapIt: '点它',
      inspectCopy: '复制文本',
      inspectCopied: '已复制。',
      inspectCopyFailed: '复制失败。',
      inspectCopyEmpty: '这个节点没有可复制的文本。',
      inspectNode: '节点',
      inspectCollapse: '收起',
      inspectExpand: '展开',
      viewerActionRefused: '设备拒绝了这个操作。',
      viewerNotReady: '画面还没就绪，等预览出来再点。',
      consoleTrigger: '操控台',
      consoleHint: '单击 = 点按 · 滚轮 = 滚动 · 双击 = 双击 · 按住 = 长按 · 拖动 = 手指轨迹',
      sidebarTitle: '安卓',
      sidebarGuideTitle: '安卓工坊',
      sidebarGuideDescription: '在右侧边栏里看设备、实时画面并直接操控。',
      sidebarNoDevice: '没有运行中的安卓设备',
      sidebarNoDeviceHint: '在下面点「启动」，或打开安卓工坊页面创建 / 启动一台 AVD。',
      sidebarStart: '启动',
      sidebarStartFailed: '启动失败：{message}',
      sidebarRefreshFailed: '刷新设备列表失败：{message}',
      headerAction: '安卓',
      headerActionHint: '打开安卓侧边栏',
      consoleNoDevice: '没有运行中的设备，去「安卓工坊」启动一台。',
      consoleNoDeviceBody: '打开侧边栏的「安卓工坊」页面，在设备卡片上点「启动」，再回到这里。',
      consoleDevice: '设备',
      consoleLive: '实时画面',
      controlNav: '操控',
      controlHint: '画面如何响应鼠标和触控。',
      controlInteraction: '交互',
      controlInteractionHint: '对弹窗查看器和操控台都生效。',
      setLongPress: '长按阈值（毫秒）',
      setLongPressHint: '300–2000。按住多久算长按。',
      setTapMove: '点击容差（像素）',
      setTapMoveHint: '4–40。移动超过这个距离就当成拖动而不是点击。',
      setShowRipple: '按下涟漪',
      setShowRippleHint: '按下时在落点画一个小涟漪。',
      setDragMode: '拖动方式',
      setDragModeHint: '手指轨迹会上报采样路径；滑动只上报两端。',
      setDragGesture: '手指轨迹',
      setDragSwipe: '滑动',
      setWheel: '滚轮滚动',
      setWheelHint: '把滚轮变成设备上的滚动（Shift = 横向）。',
      setScrollSpeed: '滚动幅度',
      setScrollSpeedHint: '0.1–1。一格滚轮滚多远。',
      controlStream: '画面流',
      controlStreamHint: '和「安卓工坊」页面上的是同一组值。',
      save: '保存',
      record: '录制',
      recording: '录制中… {seconds} 秒',
      recordSeconds: '录制时长',
      recordHint: '把屏幕录成 MP4，存到 android-forge/shots',
      recordSaved: '录制已保存：{path}',
      recordDone: '录制已保存。',
      recordFailed: '录制失败：{message}',
      avdConfigAction: '配置',
      avdConfigHint: '这台 AVD 的硬件参数',
      avdConfigTitle: '{name} 的硬件参数',
      avdConfigLoadFailed: '读取配置失败：{message}',
      avdConfigSaved: '已应用 {count} 项。',
      avdConfigFailed: '保存失败：{message}',
      avdConfigUnchanged: '没有改动。',
      avdConfigEmpty: '这台 AVD 没有可改的参数。',
      avdConfigRunningHint: '设备正在运行：改动要重启后才生效。',
      avdSizePlaceholder: '例如 2048 或 512M',
      avdSnapshotsAction: '快照',
      avdSnapshotsHint: '这台 AVD 的快照管理',
      avdSnapshotsTitle: '{name} 的快照',
      avdSnapshotsNote: '从快照启动只要几秒，不用冷启动（启动时带 -snapshot <name>）。',
      avdSnapshotsLoadFailed: '读取快照失败：{message}',
      avdSnapshotsEmpty: '还没有快照。',
      avdSnapshotsTotal: '占用空间',
      avdSnapshotName: '快照名',
      avdSnapshotSave: '保存当前状态',
      avdSnapshotSaveHint: '只有运行中的 AVD 才能保存',
      avdSnapshotNeedsRunning: '启动后再保存快照',
      avdSnapshotCurrent: '当前',
      avdSnapshotDelete: '删除',
      avdSnapshotDeleteConfirm: '确认删除',
      avdSnapshotDeleteWarning: '会从磁盘删掉快照文件，无法撤销。',
      avdSnapshotLoad: '加载',
      avdSnapshotLoading: '加载中…',
      avdSnapshotStart: '从这里启动',
      avdSnapshotStartHint: '用这个快照启动 AVD',
      avdSnapshotBooted: '设备正在从快照启动。',
      avdSnapshotDone: '完成。',
      avdSnapshotFailed: '快照操作失败：{message}',
      avdSnapshotStarting: '正在从 {name} 启动…',
      filesAction: '文件',
      filesHint: '浏览设备文件系统',
      filesTitle: '{name} 的文件',
      filesUp: '上一级',
      filesMkdir: '新建文件夹',
      filesNewFolder: '文件夹名',
      filesMkdirDone: '已新建文件夹。',
      filesUpload: '上传',
      filesUploading: '正在上传 {name}…',
      filesUploaded: '已上传 {name}。',
      filesTooBig: '文件超过 {limit}：请改用 adb push 传。',
      filesEmpty: '这个文件夹是空的。',
      filesLoadFailed: '读取文件夹失败：{message}',
      filesActionFailed: '文件操作失败：{message}',
      filesPath: '路径',
      filesSpace: '存储',
      filesFree: '剩余',
      filesDir: '文件夹',
      filesDownload: '下载',
      filesDownloading: '下载中…',
      filesDownloaded: '已下载 {name}。',
      filesRename: '重命名',
      filesRenameDone: '已重命名。',
      filesConfirm: '确定',
      filesRemove: '删除',
      filesRemoveConfirm: '确认删除',
      filesRemoveWarning: '会从设备上删除，无法撤销。',
      filesRemoveDone: '已删除。',
      tabTests: '测试',
      testsProject: '项目目录',
      testsProjectPlaceholder: '项目目录（默认当前会话目录）',
      testsMode: '模式',
      testsUnit: '单元测试',
      testsInstrumented: '仪器测试',
      testsFilter: '过滤（--tests）',
      testsRun: '运行',
      testsRunning: '运行中…',
      testsRunFailed: '测试运行失败：{message}',
      testsReports: '列出报告',
      testsReportsHint: '只列磁盘上已有的 JUnit 报告，不跑任何东西',
      testsResultsFailed: '读取报告失败：{message}',
      testsHint: '单元测试跑 Gradle testDebugUnitTest；仪器测试需要一台已启动的设备。',
      testsEmptyTitle: '还没有跑过测试',
      testsEmptyBody: '选一个 Gradle 项目目录、挑好模式，点「运行」；也可以先列出磁盘上已有的报告。',
      testsTotal: '总数',
      testsPassed: '通过',
      testsFailed: '失败',
      testsSkipped: '跳过',
      testsDuration: '{seconds} 秒',
      testsNoCases: '报告里没有单个用例。',
      testsNoMessage: '报告里没有失败信息。',
      testsShowOutput: '显示输出（{lines} 行）',
      testsHideOutput: '收起输出',
      testsNoReports: '这个项目在磁盘上没有报告文件。',
      testsCaseCount: '{count} 个用例',
      testsAm: '仪器测试（am instrument）',
      testsAmHint: '把现成的测试 APK 跑到设备上 —— 不走 Gradle。',
      testsPackage: '测试包名',
      testsRunner: 'Runner',
      testsAmRun: '运行',
      testsAmEmpty: '还没有跑过。',
      testsAmFailed: 'am instrument 失败：{message}',
      testsAmDevice: '设备',
      debugAction: '调试',
      debugHint: '给这台设备挂 JDWP 调试器',
      debugTitle: '调试 {name}',
      debugPackage: '包名',
      debugNeedsSerial: '这台设备没有 serial，无法调试',
      debugAttach: '附加',
      debugAttaching: '附加中…',
      debugAttachHint: '把 jdb 挂到应用进程上',
      debugAttachFailed: '附加失败：{message}',
      debugAttached: '已附加到 {pkg}。',
      debugDetach: '断开',
      debugDetached: '已断开。',
      debugNoSession: '未附加',
      debugNeedsSession: '先附加一个应用。',
      debugSuspended: '已暂停',
      debugRunning: '运行中',
      debugCommands: '{count} 条命令',
      debugLocation: '位置',
      debugBreak: '设断点',
      debugResume: '继续',
      debugStepOver: '单步跳过',
      debugStepInto: '单步进入',
      debugStepOut: '单步离开',
      debugLocals: '变量',
      debugStack: '调用栈',
      debugThreads: '线程',
      debugWhere: '位置',
      debugExpression: '表达式',
      debugExpressionPlaceholder: '例如 this.count',
      debugPrint: '求值',
      debugCrash: '崩溃日志',
      debugCrashBusy: '读取中…',
      debugCrashFailed: '读取崩溃日志失败：{message}',
      debugCurrentNone: '设备没有报告前台应用。',
      debugCommandFailed: '命令失败：{message}',
      debugListFailed: '读取调试会话失败：{message}',
      debugOutput: '调试输出',
      debugOutputEmpty: '附加之后先设断点，再点「继续」—— 输出会显示在这里。',
      signTitle: '发布签名',
      signHint: '发布构建用的 keystore —— 快速构建和 Gradle mode=release 都用它。',
      signLoadFailed: '读取签名状态失败：{message}',
      signReady: '发布签名已就绪。',
      signNotReady: '发布签名还没有配好。',
      signKeystore: 'Keystore',
      signExists: '已存在',
      signMissing: '不存在',
      signAlias: '别名',
      signStorePasswordSource: 'store 密码',
      signKeyPasswordSource: 'key 密码',
      signStorePassword: 'store 密码（输入以修改）',
      signKeyPassword: 'key 密码（输入以修改）',
      signStorePasswordEnv: 'store 密码环境变量',
      signKeyPasswordEnv: 'key 密码环境变量',
      signSourceSettings: '设置文件',
      signSourceNone: '未设置',
      signUnset: '未设置',
      signPlaintextWarning: '密码存在设置文件里是明文，建议改用环境变量。',
      signGenerateOpen: '生成 keystore',
      signGenerateClose: '收起生成器',
      signGenerate: '生成',
      signGenerating: '生成中…',
      signGenerated: '已生成 {path}，并设为发布签名。',
      signGenerateFailed: '生成失败：{message}',
      signNewKeystore: '路径',
      signNewAlias: '别名',
      signNewStorePassword: 'store 密码',
      signNewKeyPassword: 'key 密码',
      signSameAsStore: '留空 = 与 store 密码相同',
      signValidity: '有效期（天）',
      signDname: '证书主题（DN）',
      signPasswordRequired: '请填写 store 密码。',
      signVerify: '校验',
      signVerifying: '校验中…',
      signVerifyOk: '已读取 keystore，{count} 个别名。',
      signVerifyFailed: '读取 keystore 失败：{message}',
      signNoAliases: 'keystore 里没有任何条目。',
      signVerifyHint: '重新读取 keystore 并列出别名',
      signBuildHint: '发布构建使用这个 keystore：android_build action=quick mode=release 直接签名，action=gradle mode=release 会以签名属性注入。',
    }

    /** Dictionaries keyed by locale id. */
    const DICTIONARY = { en, zh }

    // ----------------------------------------------------------------- style

    /**
     * Every style both surfaces need, scoped under `daf-`.
     *
     * Deliberately NOT named `CSS`: a module-level binding with that name
     * shadows the global `CSS` object and makes the whole client module fail
     * to initialise. Spacing and type sizes follow the host's settings rows
     * and plugin lists (16px row padding, 14/20 titles, 12/18 descriptions,
     * 36px control height, 0.5px borders).
     */
    const STYLE = `
      /* ---- shared ---- */
      .daf-page, .daf-settings {
        box-sizing: border-box;
        color: var(--dsw-alias-label-primary);
        font-family: inherit;
      }
      .daf-sr {
        position: absolute;
        width: 1px;
        height: 1px;
        margin: -1px;
        padding: 0;
        overflow: hidden;
        clip-path: inset(50%);
        white-space: nowrap;
        border: 0;
      }
      .daf-muted { margin: 0; color: var(--dsw-alias-label-secondary); font-size: 13px; line-height: 20px; }
      .daf-footer { margin: 4px 0 0; color: var(--dsw-alias-label-tertiary); font-size: 11px; line-height: 17px; overflow-wrap: anywhere; }

      /* ---- buttons ---- */
      .daf-button {
        box-sizing: border-box;
        flex: none;
        height: 28px;
        padding: 0 12px;
        border: 0.5px solid var(--dsw-alias-border-l3);
        border-radius: var(--dsw-radius-sm);
        background: transparent;
        color: var(--dsw-alias-label-primary);
        font: inherit;
        font-size: 12px;
        line-height: 1;
        white-space: nowrap;
        cursor: pointer;
      }
      .daf-button:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
      .daf-button:active:not(:disabled) { background: var(--dsw-alias-interactive-bg-active); }
      .daf-button:disabled { opacity: 0.5; cursor: default; }
      .daf-button:focus-visible,
      .daf-action:focus-visible,
      .daf-tab:focus-visible,
      .daf-radio:focus-visible,
      .daf-switch:focus-visible,
      .daf-link:focus-visible,
      .daf-input:focus-visible,
      .daf-select:focus-visible {
        outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
        outline-offset: 1px;
      }
      .daf-button-primary {
        border-color: transparent;
        background: var(--dsw-alias-brand-primary);
        color: var(--dsw-alias-label-primary-foreground, #ffffff);
      }
      .daf-button-primary:hover:not(:disabled) { background: var(--dsw-alias-button-primary-hover, var(--dsw-alias-brand-primary)); }
      .daf-button-small { height: 26px; padding: 0 10px; }
      .daf-action {
        box-sizing: border-box;
        height: 24px;
        padding: 0 8px;
        border: none;
        border-radius: var(--dsw-radius-sm);
        background: transparent;
        color: var(--dsw-alias-label-secondary);
        font: inherit;
        font-size: 12px;
        line-height: 1;
        white-space: nowrap;
        cursor: pointer;
      }
      .daf-action:hover:not(:disabled) {
        background: var(--dsw-alias-interactive-bg-hover);
        color: var(--dsw-alias-label-primary);
      }
      .daf-action:disabled { opacity: 0.45; cursor: default; }
      .daf-action.is-open { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
      .daf-action-quiet { color: var(--dsw-alias-label-secondary); }
      .daf-action-strong {
        background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 12%, transparent);
        color: var(--dsw-alias-state-business-primary);
        font-weight: 600;
      }
      .daf-action-strong:hover:not(:disabled) {
        background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 20%, transparent);
        color: var(--dsw-alias-state-business-primary);
      }
      .daf-danger { color: var(--dsw-alias-state-error-primary); }
      .daf-danger-quiet { color: var(--dsw-alias-state-error-primary); }
      .daf-link {
        border: 0;
        padding: 0;
        background: transparent;
        color: var(--dsw-alias-state-business-primary);
        font: inherit;
        font-size: 12px;
        line-height: 18px;
        cursor: pointer;
      }
      .daf-link:hover { text-decoration: underline; }

      /* ---- notices ---- */
      .daf-notice {
        margin: 0;
        padding: 8px 10px;
        border-radius: var(--dsw-radius-lg);
        background: var(--dsw-alias-bg-layer-1);
        font-size: 12px;
        line-height: 18px;
        overflow-wrap: anywhere;
      }
      .daf-notice-ok { color: var(--dsw-alias-state-success-primary); }
      .daf-notice-info { color: var(--dsw-alias-label-secondary); }
      .daf-notice-warn {
        color: var(--dsw-alias-state-warn-primary);
        background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 8%, transparent);
      }
      .daf-notice-error {
        color: var(--dsw-alias-state-error-primary);
        background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 8%, transparent);
      }

      /* ---- pills, badges, chips ---- */
      .daf-pill {
        flex: none;
        padding: 0 7px;
        border-radius: 999px;
        background: var(--dsw-alias-bg-module-platform);
        color: var(--dsw-alias-label-secondary);
        font-size: 11px;
        line-height: 17px;
        font-weight: 600;
        white-space: nowrap;
      }
      .daf-pill[data-status='running'] { background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 14%, transparent); color: var(--dsw-alias-state-success-primary); }
      .daf-pill[data-status='booting'] { background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 14%, transparent); color: var(--dsw-alias-state-business-primary); }
      .daf-pill[data-status='offline'],
      .daf-pill[data-status='unauthorized'] { background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 14%, transparent); color: var(--dsw-alias-state-warn-primary); }
      .daf-pill[data-status='error'] { background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 12%, transparent); color: var(--dsw-alias-state-error-primary); }
      .daf-badge {
        flex: none;
        padding: 0 5px;
        border-radius: var(--dsw-radius-xs);
        background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 12%, transparent);
        color: var(--dsw-alias-state-business-primary);
        font-size: 11px;
        line-height: 16px;
        font-weight: 600;
        white-space: nowrap;
      }
      .daf-badge[data-provider='sdk'] { background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 12%, transparent); color: var(--dsw-alias-state-business-primary); }
      .daf-badge[data-provider='mumu'],
      .daf-badge[data-provider='ldplayer'],
      .daf-badge[data-provider='bluestacks'],
      .daf-badge[data-provider='nox'],
      .daf-badge[data-provider='genymotion'],
      .daf-badge[data-provider='wsa'] { background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 14%, transparent); color: var(--dsw-alias-state-warn-primary); }
      .daf-badge[data-provider='usb'],
      .daf-badge[data-provider='network'] { background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 14%, transparent); color: var(--dsw-alias-state-success-primary); }
      .daf-badge[data-provider='custom'],
      .daf-badge[data-provider='adb'] { background: var(--dsw-alias-bg-module-platform); color: var(--dsw-alias-label-secondary); }
      .daf-kind { flex: none; color: var(--dsw-alias-label-tertiary); font-size: 11px; line-height: 17px; white-space: nowrap; }

      /* ---- page shell ---- */
      .daf-page {
        --daf-inset: clamp(24px, 4vw, 48px);
        display: flex;
        flex-direction: column;
        height: 100%;
        padding: 0 var(--daf-inset);
      }
      .daf-page-head {
        flex: none;
        display: flex;
        align-items: flex-end;
        justify-content: space-between;
        gap: 12px;
        width: 100%;
        max-width: 1040px;
        margin: 0 auto;
        padding: 28px 0 10px;
      }
      .daf-page-head-text { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
      .daf-page-title { margin: 0; font-size: 22px; line-height: 30px; font-weight: 600; }
      .daf-page-summary { margin: 0; color: var(--dsw-alias-label-secondary); font-size: 13px; line-height: 20px; }
      .daf-page-actions { display: flex; align-items: center; gap: 8px; flex: none; }
      .daf-tabs {
        flex: none;
        display: flex;
        gap: 2px;
        width: 100%;
        max-width: 1040px;
        margin: 0 auto;
        border-bottom: 0.5px solid var(--dsw-alias-border-l1);
        overflow-x: auto;
        overflow-y: hidden;
        scrollbar-width: none;
      }
      .daf-tabs::-webkit-scrollbar { display: none; }
      .daf-tab {
        display: inline-flex;
        flex: none;
        align-items: center;
        gap: 6px;
        padding: 8px 10px 9px;
        border: 0;
        border-bottom: 2px solid transparent;
        background: transparent;
        color: var(--dsw-alias-label-secondary);
        font: inherit;
        font-size: 13px;
        line-height: 20px;
        cursor: pointer;
      }
      .daf-tab:hover { color: var(--dsw-alias-label-primary); }
      .daf-tab.is-active { color: var(--dsw-alias-label-primary); border-bottom-color: var(--dsw-alias-state-business-primary); }
      .daf-tab-count {
        min-width: 18px;
        padding: 0 5px;
        border-radius: 999px;
        background: var(--dsw-alias-bg-module-platform);
        color: var(--dsw-alias-label-secondary);
        font-size: 11px;
        line-height: 16px;
        text-align: center;
        font-variant-numeric: tabular-nums;
      }
      .daf-body {
        flex: 1 1 auto;
        min-height: 0;
        display: flex;
        flex-direction: column;
        gap: 12px;
        width: 100%;
        max-width: 1040px;
        margin: 0 auto;
        padding: 16px 0 40px;
        overflow-x: hidden;
        overflow-y: auto;
      }

      /* ---- health banner / empty state ---- */
      .daf-health {
        display: flex;
        flex-direction: column;
        gap: 6px;
        padding: 12px 14px;
        border: 0.5px solid var(--dsw-alias-border-l1);
        border-radius: var(--dsw-radius-xl);
        background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 7%, transparent);
      }
      .daf-health.is-error { background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 7%, transparent); }
      .daf-health-title { margin: 0; font-size: 13px; line-height: 20px; font-weight: 600; }
      .daf-health-list { display: flex; flex-direction: column; gap: 6px; margin: 0; padding: 0; list-style: none; }
      .daf-health-item { display: flex; flex-direction: column; gap: 1px; font-size: 12.5px; line-height: 19px; overflow-wrap: anywhere; }
      .daf-health-message { color: var(--dsw-alias-label-primary); }
      .daf-health-item[data-level='warn'] .daf-health-message { color: var(--dsw-alias-state-warn-primary); }
      .daf-health-item[data-level='error'] .daf-health-message { color: var(--dsw-alias-state-error-primary); }
      .daf-health-fix { color: var(--dsw-alias-label-secondary); }
      .daf-health-hint { margin: 2px 0 0; color: var(--dsw-alias-label-tertiary); font-size: 12px; line-height: 18px; }
      .daf-empty {
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: 6px;
        padding: 48px 16px 40px;
        border: 0.5px solid var(--dsw-alias-border-l1);
        border-radius: var(--dsw-radius-xl);
        background: var(--dsw-alias-bg-layer-1);
        text-align: center;
      }
      .daf-empty-glyph { color: var(--dsw-alias-label-tertiary); opacity: 0.85; }
      .daf-empty-title { margin: 4px 0 0; font-size: 16px; line-height: 24px; font-weight: 600; }
      .daf-empty-body { margin: 0; max-width: 520px; color: var(--dsw-alias-label-secondary); font-size: 13px; line-height: 21px; }

      /* ---- device list ---- */
      .daf-devices {
        display: grid;
        grid-template-columns: repeat(auto-fill, minmax(320px, 1fr));
        align-items: start;
        gap: 12px;
        margin: 0;
        padding: 0;
        list-style: none;
      }
      .daf-device {
        display: flex;
        flex-direction: column;
        gap: 6px;
        min-width: 0;
        padding: 12px 14px 14px;
        border: 0.5px solid var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l1));
        border-radius: var(--dsw-radius-xl);
        background: var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-1));
      }
      .daf-dev-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; min-width: 0; }
      .daf-dev-id { display: flex; align-items: center; gap: 6px; min-width: 0; flex-wrap: wrap; }
      .daf-dev-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 14px; line-height: 20px; font-weight: 500; }
      .daf-dev-state { display: flex; align-items: center; gap: 6px; flex: none; }
      .daf-dev-meta { margin: 0; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
      .daf-dev-detail { margin: 0; color: var(--dsw-alias-label-tertiary); font-size: 11.5px; line-height: 17px; overflow-wrap: anywhere; }
      .daf-dev-task { display: flex; flex-direction: column; gap: 4px; }
      .daf-dev-task-text { color: var(--dsw-alias-label-secondary); font-size: 11.5px; line-height: 17px; overflow-wrap: anywhere; }
      .daf-dev-actions { display: flex; align-items: center; gap: 2px; flex-wrap: wrap; margin-top: 2px; }
      .daf-reason { margin: 0; color: var(--dsw-alias-label-tertiary); font-size: 11.5px; line-height: 17px; overflow-wrap: anywhere; }
      .daf-warn { margin: 0; color: var(--dsw-alias-state-error-primary); font-size: 12px; line-height: 18px; }
      .daf-progress {
        height: 4px;
        border-radius: 999px;
        background: var(--dsw-alias-bg-module-platform, var(--dsw-alias-border-l1));
        overflow: hidden;
      }
      .daf-progress > i { display: block; height: 100%; border-radius: 999px; background: var(--dsw-alias-state-business-primary); transition: width 200ms ease-out; }

      /* ---- inputs / drawers ---- */
      .daf-input, .daf-select {
        box-sizing: border-box;
        height: 32px;
        padding: 0 10px;
        border: 0.5px solid var(--dsw-alias-border-l4);
        border-radius: var(--dsw-radius-md);
        background: var(--dsw-alias-bg-layer-1);
        color: var(--dsw-alias-label-primary);
        font: inherit;
        font-size: 12.5px;
        outline: none;
        min-width: 0;
      }
      .daf-input::placeholder { color: var(--dsw-alias-label-tertiary); }
      .daf-input:focus-visible, .daf-select:focus-visible { border-color: var(--dsw-alias-state-business-primary); }
      .daf-input.is-invalid { border-color: var(--dsw-alias-state-error-primary); }
      .daf-input-mono { font-family: var(--ds-font-family-code, ui-monospace, Consolas, monospace); font-size: 12px; }
      .daf-grow { flex: 1 1 240px; min-width: 200px; }
      .daf-input-field { width: 100%; max-width: 260px; }
      .daf-select-field { min-width: 120px; }
      .daf-textfield { display: flex; flex: 1 1 220px; min-width: 0; }
      .daf-textfield > .daf-input { width: 100%; }
      .daf-drawer { display: flex; align-items: center; gap: 8px; margin-top: 4px; }
      .daf-drawer-column { flex-direction: column; align-items: stretch; }
      .daf-drawer-row { display: flex; align-items: center; gap: 8px; }
      .daf-log {
        max-height: 180px;
        margin: 0;
        padding: 8px 10px;
        border-radius: var(--dsw-radius-md);
        background: var(--dsw-alias-bg-module-platform, var(--dsw-alias-bg-layer-2));
        color: var(--dsw-alias-label-secondary);
        font-family: var(--ds-font-family-code, ui-monospace, Consolas, monospace);
        font-size: 11.5px;
        line-height: 17px;
        white-space: pre-wrap;
        overflow: auto;
        overflow-wrap: anywhere;
      }

      /* ---- screenshot ---- */
      .daf-shot { display: flex; justify-content: center; margin-top: 6px; }
      .daf-shot-image {
        display: block;
        max-width: 100%;
        max-height: 200px;
        border-radius: var(--dsw-radius-md);
        background: var(--dsw-alias-bg-module-platform);
        cursor: zoom-in;
      }
      .daf-lightbox {
        position: fixed;
        inset: 0;
        z-index: 1100;
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 32px;
        background: var(--dsw-alias-bg-mask-1, rgba(0, 0, 0, 0.42));
      }
      .daf-lightbox-image {
        max-width: min(92vw, 560px);
        max-height: 86vh;
        border-radius: var(--dsw-radius-lg);
        background: var(--dsw-alias-bg-layer-2);
        box-shadow: var(--dsw-elevation-prominent, 0 16px 48px rgba(0, 0, 0, 0.35));
      }
      .daf-lightbox-close {
        position: absolute;
        top: 16px;
        right: 16px;
        width: 32px;
        height: 32px;
        border: none;
        border-radius: 999px;
        background: var(--dsw-alias-bg-layer-2);
        color: var(--dsw-alias-label-primary);
        font-size: 18px;
        line-height: 1;
        cursor: pointer;
      }

      /* ---- create tab ---- */
      .daf-card {
        display: flex;
        flex-direction: column;
        gap: 10px;
        padding: 14px 16px 16px;
        border: 0.5px solid var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l1));
        border-radius: var(--dsw-radius-xl);
        background: var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-1));
      }
      .daf-card-title { margin: 0; font-size: 14px; line-height: 20px; font-weight: 600; }
      .daf-card-hint { margin: 0; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px; }
      .daf-form {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
        gap: 10px 12px;
        align-items: end;
      }
      .daf-form-inline { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
      .daf-form-actions { display: flex; justify-content: flex-end; gap: 8px; }
      .daf-field { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
      .daf-field-title { color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px; }
      .daf-field-hint { color: var(--dsw-alias-label-tertiary); font-size: 11px; line-height: 16px; }
      .daf-field-error { color: var(--dsw-alias-state-error-primary); font-size: 11px; line-height: 16px; }
      .daf-field-narrow { max-width: 140px; }
      .daf-select { width: 100%; }
      .daf-external-list { display: flex; flex-direction: column; gap: 2px; margin: 0; padding: 0; list-style: none; }
      .daf-external { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 7px 0; border-top: 0.5px solid var(--dsw-alias-border-l1); }
      .daf-external:first-child { border-top: none; }
      .daf-external-main { display: flex; align-items: center; gap: 6px; min-width: 0; flex-wrap: wrap; }
      .daf-external-name { font-size: 13px; line-height: 20px; }
      .daf-external-addr { color: var(--dsw-alias-label-secondary); font-family: var(--ds-font-family-code, ui-monospace, Consolas, monospace); font-size: 11.5px; }
      .daf-external-actions { display: flex; align-items: center; gap: 2px; flex: none; }

      /* ---- task list ---- */
      .daf-tasks { display: flex; flex-direction: column; gap: 10px; margin: 0; padding: 0; list-style: none; }
      .daf-task {
        display: flex;
        flex-direction: column;
        gap: 6px;
        padding: 12px 14px;
        border: 0.5px solid var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l1));
        border-radius: var(--dsw-radius-xl);
        background: var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-1));
      }
      .daf-task-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; min-width: 0; flex-wrap: wrap; }
      .daf-task-id { display: flex; align-items: center; gap: 6px; min-width: 0; }
      .daf-task-title { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13.5px; line-height: 20px; font-weight: 500; }
      .daf-task-state { display: flex; align-items: center; gap: 6px; flex: none; }
      .daf-task-time { color: var(--dsw-alias-label-tertiary); font-size: 11.5px; line-height: 17px; font-variant-numeric: tabular-nums; }
      .daf-task-message { margin: 0; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px; overflow-wrap: anywhere; }
      .daf-task-error { margin: 0; color: var(--dsw-alias-state-error-primary); font-size: 12px; line-height: 18px; overflow-wrap: anywhere; }

      /* ---- settings section (host rows: 16px padding, 0.5px separators) ---- */
      .daf-settings { display: flex; flex-direction: column; gap: 0; width: 100%; max-width: 760px; }
      .daf-settings-title { margin: 4px 0 0; padding-bottom: 4px; font-size: 16px; line-height: 24px; font-weight: 600; }
      .daf-group { display: flex; flex-direction: column; width: 100%; }
      .daf-group + .daf-group { margin-top: 8px; padding-top: 12px; border-top: 0.5px solid var(--dsw-alias-border-l2); }
      .daf-group-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-height: 24px; padding: 8px 0 2px; }
      .daf-group-title { margin: 0; font-size: 14px; line-height: 22px; font-weight: 600; }
      .daf-group-hint { margin: 0 0 2px; color: var(--dsw-alias-label-tertiary); font-size: 12px; line-height: 18px; }
      .daf-row { display: flex; align-items: center; justify-content: space-between; gap: 24px; padding: 12px 0; border-bottom: 0.5px solid var(--dsw-alias-border-l2); }
      .daf-group > .daf-row:last-child { border-bottom: none; }
      .daf-row-text { display: flex; flex: 1 1 auto; flex-direction: column; gap: 3px; min-width: 0; padding-right: 12px; }
      .daf-row-title { font-size: 14px; line-height: 20px; }
      .daf-row-desc { color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px; overflow-wrap: anywhere; }
      .daf-row-control { display: flex; flex: none; justify-content: flex-end; min-width: 0; }
      .daf-tool-value {
        flex: 0 1 auto;
        min-width: 0;
        max-width: 58%;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        text-align: right;
        color: var(--dsw-alias-label-secondary);
        font-family: var(--ds-font-family-code, ui-monospace, Consolas, monospace);
        font-size: 12px;
      }
      .daf-tool-value.is-missing { color: var(--dsw-alias-state-warn-primary); }
      .daf-switch {
        position: relative;
        flex: none;
        box-sizing: border-box;
        width: 38px;
        height: 22px;
        padding: 0;
        border: none;
        border-radius: 999px;
        background: var(--dsw-alias-border-l3);
        cursor: pointer;
        transition: background 160ms var(--ds-ease-in-out, ease);
      }
      .daf-switch[aria-checked='true'] { background: var(--dsw-alias-state-business-primary); }
      .daf-switch > i {
        position: absolute;
        top: 2px;
        left: 2px;
        width: 18px;
        height: 18px;
        border-radius: 999px;
        background: var(--dsw-alias-bg-layer-2, #ffffff);
        box-shadow: 0 1px 2px rgba(0, 0, 0, 0.2);
        transition: transform 160ms var(--ds-ease-in-out, ease);
      }
      .daf-switch[aria-checked='true'] > i { transform: translateX(16px); }
      .daf-radios { display: flex; flex-wrap: wrap; gap: 6px; padding: 6px 0 4px; }
      .daf-radio {
        box-sizing: border-box;
        height: 30px;
        padding: 0 12px;
        border: 0.5px solid var(--dsw-alias-border-l3);
        border-radius: var(--dsw-radius-md);
        background: transparent;
        color: var(--dsw-alias-label-secondary);
        font: inherit;
        font-size: 13px;
        line-height: 1;
        cursor: pointer;
      }
      .daf-radio:hover { background: var(--dsw-alias-interactive-bg-hover); }
      .daf-radio.is-active {
        border-color: var(--dsw-alias-state-business-primary);
        background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 12%, transparent);
        color: var(--dsw-alias-label-primary);
      }
      @media (prefers-reduced-motion: reduce) {
        .daf-switch, .daf-switch > i, .daf-progress > i { transition: none; }
      }

      /* ---- live viewer ---- */
      .daf-viewer {
        position: fixed;
        inset: 0;
        z-index: 1200;
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 16px;
        background: var(--dsw-alias-bg-mask-1, rgba(0, 0, 0, 0.42));
      }
      .daf-viewer-frame {
        display: flex;
        flex-direction: column;
        width: min(1100px, 100%);
        height: min(920px, 100%);
        min-height: 0;
        overflow: hidden;
        border: 0.5px solid var(--dsw-alias-border-l2);
        border-radius: var(--dsw-radius-panel);
        background: var(--dsw-alias-bg-layer-2);
        box-shadow: var(--dsw-elevation-prominent, 0 24px 60px rgba(0, 0, 0, 0.32));
      }
      .daf-viewer-head {
        flex: none;
        display: flex;
        align-items: center;
        gap: 10px;
        padding: 10px 10px 10px 16px;
        border-bottom: 0.5px solid var(--dsw-alias-border-l1);
      }
      .daf-viewer-head-text { display: flex; flex: 1 1 auto; flex-direction: column; gap: 1px; min-width: 0; }
      .daf-viewer-title {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        font-size: 14px;
        line-height: 20px;
        font-weight: 600;
      }
      .daf-viewer-meta {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        color: var(--dsw-alias-label-secondary);
        font-size: 11.5px;
        line-height: 17px;
        font-variant-numeric: tabular-nums;
      }
      .daf-viewer-live {
        flex: none;
        padding: 0 7px;
        border-radius: 999px;
        background: var(--dsw-alias-bg-module-platform);
        color: var(--dsw-alias-label-tertiary);
        font-size: 11px;
        line-height: 17px;
      }
      .daf-viewer-live.is-on {
        background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 14%, transparent);
        color: var(--dsw-alias-state-success-primary);
      }
      .daf-viewer-close {
        flex: none;
        width: 28px;
        height: 28px;
        padding: 0;
        border: none;
        border-radius: var(--dsw-radius-sm);
        background: transparent;
        color: var(--dsw-alias-label-secondary);
        font-size: 18px;
        line-height: 1;
        cursor: pointer;
      }
      .daf-viewer-close:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
      /* Dark letterbox in both themes: the picture is the only bright thing. */
      .daf-viewer-stage {
        position: relative;
        flex: 1 1 auto;
        min-height: 0;
        overflow: hidden;
        background: color-mix(in srgb, var(--dsw-static-neutral-1000, #000) 92%, transparent);
        touch-action: none;
        user-select: none;
      }
      .daf-viewer-img {
        position: absolute;
        inset: 0;
        width: 100%;
        height: 100%;
        object-fit: contain;
        image-rendering: auto;
        cursor: crosshair;
        user-select: none;
        -webkit-user-drag: none;
        -webkit-user-select: none;
        touch-action: none;
      }
      .daf-viewer-img.is-hidden { display: none; }
      .daf-viewer-box {
        position: absolute;
        padding: 0;
        border: 1px solid color-mix(in srgb, var(--dsw-alias-state-business-primary) 55%, transparent);
        border-radius: 2px;
        background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 8%, transparent);
        cursor: pointer;
      }
      .daf-viewer-box:hover {
        border-color: var(--dsw-alias-state-business-primary);
        background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 20%, transparent);
      }
      .daf-viewer-ripple {
        position: absolute;
        width: 26px;
        height: 26px;
        margin: -13px 0 0 -13px;
        border-radius: 999px;
        border: 2px solid var(--dsw-alias-label-primary-foreground, #ffffff);
        opacity: 0.9;
        pointer-events: none;
        animation: daf-viewer-ripple 360ms ease-out forwards;
      }
      @keyframes daf-viewer-ripple {
        from { transform: scale(0.4); opacity: 0.9; }
        to { transform: scale(1.7); opacity: 0; }
      }
      .daf-viewer-drag { position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; }
      .daf-viewer-drag line {
        stroke: var(--dsw-alias-label-primary-foreground, #ffffff);
        stroke-width: 2;
        stroke-dasharray: 4 4;
        opacity: 0.9;
      }
      .daf-viewer-error {
        position: absolute;
        left: 50%;
        top: 50%;
        transform: translate(-50%, -50%);
        display: flex;
        flex-direction: column;
        gap: 8px;
        width: min(420px, calc(100% - 32px));
        padding: 16px;
        border-radius: var(--dsw-radius-xl);
        background: var(--dsw-alias-bg-layer-2);
        box-shadow: var(--dsw-elevation-prominent, 0 16px 40px rgba(0, 0, 0, 0.3));
        text-align: center;
      }
      .daf-viewer-error-title { margin: 0; font-size: 14px; line-height: 20px; font-weight: 600; }
      .daf-viewer-error-body { margin: 0; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px; overflow-wrap: anywhere; }
      .daf-viewer-error-actions { display: flex; flex-wrap: wrap; justify-content: center; gap: 8px; }
      .daf-viewer-tools {
        flex: none;
        display: flex;
        flex-direction: column;
        gap: 8px;
        max-height: 42%;
        overflow-y: auto;
        padding: 10px 12px 12px;
        border-top: 0.5px solid var(--dsw-alias-border-l1);
      }
      .daf-viewer-tools-row { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
      .daf-viewer-keys { display: flex; flex: 1 1 auto; flex-wrap: wrap; gap: 4px; }
      .daf-viewer-key {
        box-sizing: border-box;
        height: 28px;
        padding: 0 10px;
        border: 0.5px solid var(--dsw-alias-border-l3);
        border-radius: var(--dsw-radius-sm);
        background: transparent;
        color: var(--dsw-alias-label-primary);
        font: inherit;
        font-size: 12px;
        line-height: 1;
        white-space: nowrap;
        cursor: pointer;
      }
      .daf-viewer-key:hover { background: var(--dsw-alias-interactive-bg-hover); }
      .daf-viewer-tools .daf-textfield { flex: 1 1 200px; }
      /* ---- shared control surface (modal viewer + console page) ---- */
      .daf-cs { display: flex; flex: 1 1 auto; flex-direction: column; min-width: 0; min-height: 0; }
      .daf-cs-head { display: flex; align-items: center; gap: 8px; padding: 0 14px 6px; }
      .daf-cs-head .daf-viewer-meta { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .daf-viewer-stage { cursor: crosshair; }
      /* ---- layout inspector (viewer panel) ---- */
      .daf-viewer-main { display: flex; flex: 1 1 auto; min-height: 0; min-width: 0; }
      .daf-viewer-main > .daf-viewer-stage { flex: 1 1 auto; }
      .daf-viewer-seg {
        display: inline-flex;
        gap: 2px;
        padding: 2px;
        border: 0.5px solid var(--dsw-alias-border-l3);
        border-radius: var(--dsw-radius-sm);
      }
      .daf-viewer-seg-btn {
        box-sizing: border-box;
        height: 24px;
        padding: 0 10px;
        border: none;
        border-radius: calc(var(--dsw-radius-sm) - 2px);
        background: transparent;
        color: var(--dsw-alias-label-secondary);
        font: inherit;
        font-size: 12px;
        line-height: 1;
        white-space: nowrap;
        cursor: pointer;
      }
      .daf-viewer-seg-btn:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
      .daf-viewer-seg-btn.is-active {
        background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 14%, transparent);
        color: var(--dsw-alias-state-business-primary);
        font-weight: 600;
      }
      .daf-viewer-panel {
        display: flex;
        flex: 0 0 300px;
        flex-direction: column;
        gap: 8px;
        min-width: 0;
        min-height: 0;
        overflow-y: auto;
        padding: 10px 12px 12px;
        border-left: 0.5px solid var(--dsw-alias-border-l1);
        background: var(--dsw-alias-bg-layer-2);
      }
      .daf-viewer-panel-head { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
      .daf-viewer-panel-title { font-size: 12.5px; line-height: 18px; font-weight: 600; }
      .daf-viewer-panel-count { flex: 1 1 auto; color: var(--dsw-alias-label-tertiary); font-size: 11px; font-variant-numeric: tabular-nums; }
      .daf-viewer-panel-toggle {
        border: none;
        background: transparent;
        padding: 0 2px;
        color: var(--dsw-alias-state-business-primary);
        font: inherit;
        font-size: 11.5px;
        cursor: pointer;
      }
      .daf-viewer-panel-filters { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
      .daf-viewer-panel-filters .daf-input { flex: 1 1 140px; min-width: 0; height: 28px; }
      .daf-viewer-panel-caption { color: var(--dsw-alias-label-tertiary); font-size: 11px; line-height: 16px; }
      .daf-inspect-results { display: flex; flex-direction: column; gap: 2px; margin: 0; padding: 0; list-style: none; }
      .daf-inspect-result {
        display: flex;
        align-items: baseline;
        gap: 6px;
        width: 100%;
        min-width: 0;
        padding: 4px 6px;
        border: none;
        border-radius: var(--dsw-radius-sm);
        background: transparent;
        color: var(--dsw-alias-label-primary);
        font: inherit;
        font-size: 11.5px;
        line-height: 17px;
        text-align: left;
        cursor: pointer;
      }
      .daf-inspect-result:hover { background: var(--dsw-alias-interactive-bg-hover); }
      .daf-inspect-result.is-selected { background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 12%, transparent); }
      .daf-inspect-result-class { flex: none; color: var(--dsw-alias-state-business-primary); font-family: var(--ds-font-family-code, ui-monospace, Consolas, monospace); font-size: 10.5px; }
      .daf-inspect-result-text { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .daf-viewer-panel-detail { display: flex; flex-direction: column; gap: 8px; }
      .daf-inspect-flags { display: flex; flex-wrap: wrap; gap: 4px; }
      .daf-inspect-dl { display: flex; flex-direction: column; gap: 3px; margin: 0; }
      .daf-inspect-row { display: grid; grid-template-columns: 64px minmax(0, 1fr); gap: 6px; align-items: baseline; }
      .daf-inspect-row dt { color: var(--dsw-alias-label-tertiary); font-size: 10.5px; line-height: 16px; }
      .daf-inspect-row dd {
        margin: 0;
        min-width: 0;
        overflow-wrap: anywhere;
        color: var(--dsw-alias-label-secondary);
        font-family: var(--ds-font-family-code, ui-monospace, Consolas, monospace);
        font-size: 11px;
        line-height: 16px;
      }
      .daf-inspect-actions { display: flex; gap: 6px; flex-wrap: wrap; }
      .daf-mark {
        border-radius: 2px;
        background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 28%, transparent);
        color: inherit;
      }
      .daf-viewer-box.is-selected {
        border-color: var(--dsw-alias-state-business-primary);
        border-width: 2px;
        background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 22%, transparent);
      }
      @media (max-width: 700px) {
        .daf-viewer-main { flex-direction: column; }
        .daf-viewer-panel {
          flex: 0 0 auto;
          max-height: 46%;
          border-left: 0;
          border-top: 0.5px solid var(--dsw-alias-border-l1);
        }
      }
      .daf-button.is-on {
        border-color: var(--dsw-alias-state-business-primary);
        background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 12%, transparent);
      }
      @media (prefers-reduced-motion: reduce) {
        .daf-viewer-ripple { animation: none; }
      }
      @media (max-width: 700px) {
        .daf-viewer { padding: 0; }
        .daf-viewer-frame { width: 100%; height: 100%; border: 0; border-radius: 0; }
        .daf-viewer-tools { max-height: 46%; }
        .daf-viewer-head { padding: 8px 8px 8px 12px; }
      }

      /* ---- toolchain page ---- */
      .daf-tc-block { display: flex; flex-direction: column; gap: 8px; width: 100%; padding: 12px 0 4px; }
      .daf-tc-block + .daf-tc-block { margin-top: 4px; padding-top: 14px; border-top: 0.5px solid var(--dsw-alias-border-l2); }
      .daf-tc-block-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-height: 22px; }
      .daf-tc-block-title { margin: 0; font-size: 14px; line-height: 22px; font-weight: 600; }
      .daf-tc-hint { margin: 0; color: var(--dsw-alias-label-tertiary); font-size: 12px; line-height: 18px; }
      .daf-tc-cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); align-items: start; gap: 10px; }
      .daf-tc-card {
        display: flex;
        flex-direction: column;
        gap: 4px;
        min-width: 0;
        padding: 10px 12px 12px;
        border: 0.5px solid var(--dsw-alias-border-l1);
        border-radius: var(--dsw-radius-xl);
        background: var(--dsw-alias-bg-layer-1);
      }
      .daf-tc-card[data-tone='warn'] { border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 45%, transparent); }
      .daf-tc-card-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
      .daf-tc-card-title {
        color: var(--dsw-alias-label-secondary);
        font-size: 11.5px;
        line-height: 17px;
        font-weight: 600;
        letter-spacing: 0.04em;
        text-transform: uppercase;
      }
      .daf-tc-current-line { margin: 0; font-size: 14px; line-height: 20px; }
      .daf-tc-tag {
        flex: none;
        padding: 0 6px;
        border-radius: 999px;
        background: var(--dsw-alias-bg-module-platform);
        color: var(--dsw-alias-label-secondary);
        font-size: 11px;
        line-height: 17px;
        white-space: nowrap;
      }
      .daf-tc-tag[data-tone='ok'] {
        background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 14%, transparent);
        color: var(--dsw-alias-state-success-primary);
      }
      .daf-tc-tag[data-tone='warn'] {
        background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 14%, transparent);
        color: var(--dsw-alias-state-warn-primary);
      }
      .daf-tc-tag[data-tone='source'] {
        background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 12%, transparent);
        color: var(--dsw-alias-state-business-primary);
      }
      .daf-tc-tag[data-tone='in-use'] {
        background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 16%, transparent);
        color: var(--dsw-alias-state-success-primary);
        font-weight: 600;
      }
      .daf-tc-list { display: flex; flex-direction: column; gap: 6px; margin: 0; padding: 0; list-style: none; }
      .daf-tc-entry {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        padding: 9px 12px;
        border: 0.5px solid var(--dsw-alias-border-l1);
        border-radius: var(--dsw-radius-lg);
        background: var(--dsw-alias-bg-layer-1);
      }
      .daf-tc-entry.is-in-use {
        border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary) 45%, transparent);
        background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 6%, var(--dsw-alias-bg-layer-1));
      }
      .daf-tc-entry-main { display: flex; flex: 1 1 auto; flex-direction: column; gap: 2px; min-width: 0; }
      .daf-tc-entry-head { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; min-width: 0; }
      .daf-tc-entry-title { font-size: 13px; line-height: 20px; font-weight: 500; }
      .daf-tc-entry-actions { display: flex; flex: none; align-items: center; gap: 6px; }
      .daf-tc-path {
        margin: 0;
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        color: var(--dsw-alias-label-secondary);
        font-family: var(--ds-font-family-code, ui-monospace, Consolas, monospace);
        font-size: 11.5px;
        line-height: 17px;
      }
      .daf-tc-note { margin: 0; color: var(--dsw-alias-label-tertiary); font-size: 11.5px; line-height: 17px; overflow-wrap: anywhere; }
      .daf-tc-warn { margin: 0; color: var(--dsw-alias-state-warn-primary); font-size: 11.5px; line-height: 17px; overflow-wrap: anywhere; }
      .daf-tc-warnbox {
        display: flex;
        flex-direction: column;
        align-items: flex-start;
        gap: 6px;
        margin-top: 2px;
        padding: 8px 10px;
        border-radius: var(--dsw-radius-md);
        background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 8%, transparent);
      }
      .daf-tc-empty {
        display: flex;
        flex-direction: column;
        gap: 2px;
        padding: 10px 12px;
        border: 0.5px dashed var(--dsw-alias-border-l2);
        border-radius: var(--dsw-radius-lg);
      }
      .daf-tc-empty-title { margin: 0; font-size: 13px; line-height: 20px; font-weight: 600; }
      .daf-tc-panels { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 10px; }
      .daf-tc-panel {
        display: flex;
        flex-direction: column;
        gap: 8px;
        padding: 10px 12px 12px;
        border: 0.5px solid var(--dsw-alias-border-l1);
        border-radius: var(--dsw-radius-lg);
        background: var(--dsw-alias-bg-layer-1);
      }
      .daf-tc-panel-title {
        margin: 0;
        color: var(--dsw-alias-label-secondary);
        font-size: 11.5px;
        line-height: 17px;
        font-weight: 600;
        letter-spacing: 0.04em;
        text-transform: uppercase;
      }
      .daf-tc-panel-form { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
      .daf-tc-panel-form .daf-select { flex: 1 1 160px; min-width: 0; }
      .daf-tc-progress { display: flex; flex-direction: column; gap: 6px; }
      .daf-tc-progress-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
      .daf-tc-progress-text {
        min-width: 0;
        overflow-wrap: anywhere;
        color: var(--dsw-alias-label-secondary);
        font-size: 11.5px;
        line-height: 17px;
      }
      .daf-tc-dirrow { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
      @media (max-width: 700px) {
        .daf-tc-entry { flex-direction: column; align-items: stretch; }
        .daf-tc-entry-actions { justify-content: flex-end; }
        .daf-tc-path { white-space: normal; overflow-wrap: anywhere; }
      }

      /* ---- performance tab ---- */
      .daf-perf { display: flex; flex-direction: column; gap: 12px; width: 100%; }
      .daf-perf-block {
        display: flex;
        flex-direction: column;
        gap: 8px;
        padding: 12px 14px 14px;
        border: 0.5px solid var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l1));
        border-radius: var(--dsw-radius-xl);
        background: var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-1));
      }
      .daf-perf-block-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
      .daf-perf-meta {
        margin: 0;
        overflow-wrap: anywhere;
        color: var(--dsw-alias-label-tertiary);
        font-size: 11.5px;
        line-height: 17px;
        font-variant-numeric: tabular-nums;
      }
      .daf-perf-notes {
        display: flex;
        flex-direction: column;
        gap: 2px;
        margin: 0;
        padding-left: 18px;
        color: var(--dsw-alias-label-tertiary);
        font-size: 11.5px;
        line-height: 17px;
      }
      .daf-perf-device {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
        align-items: end;
        gap: 8px 12px;
      }
      .daf-perf-pkgrow { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
      .daf-perf-pkgrow .daf-input { flex: 1 1 180px; min-width: 0; }
      .daf-tiles { display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: 8px; }
      .daf-tile {
        display: flex;
        flex-direction: column;
        gap: 2px;
        min-width: 0;
        padding: 8px 10px;
        border: 0.5px solid var(--dsw-alias-border-l1);
        border-radius: var(--dsw-radius-lg);
        background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1));
      }
      .daf-tile-label { color: var(--dsw-alias-label-secondary); font-size: 11px; line-height: 16px; }
      .daf-tile-value { font-size: 16px; line-height: 22px; font-weight: 600; font-variant-numeric: tabular-nums; }
      .daf-tile-hint {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        color: var(--dsw-alias-label-tertiary);
        font-size: 10.5px;
        line-height: 15px;
        font-variant-numeric: tabular-nums;
      }
      .daf-perf-controls { display: flex; align-items: flex-end; gap: 10px; flex-wrap: wrap; }
      .daf-perf-live {
        margin: 0;
        color: var(--dsw-alias-label-secondary);
        font-size: 12px;
        line-height: 18px;
        font-variant-numeric: tabular-nums;
      }
      .daf-sparks { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 10px; }
      .daf-spark {
        display: flex;
        flex-direction: column;
        gap: 4px;
        min-width: 0;
        padding: 8px 10px;
        border: 0.5px solid var(--dsw-alias-border-l1);
        border-radius: var(--dsw-radius-lg);
        background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1));
        color: var(--dsw-alias-state-business-primary);
      }
      .daf-spark-head { display: flex; align-items: baseline; justify-content: space-between; gap: 6px; }
      .daf-spark-title { color: var(--dsw-alias-label-primary); font-size: 12px; line-height: 18px; font-weight: 500; }
      .daf-spark-range { color: var(--dsw-alias-label-tertiary); font-size: 10.5px; font-variant-numeric: tabular-nums; }
      .daf-spark-svg { display: block; width: 100%; height: 40px; }
      .daf-spark-area { fill: currentColor; opacity: 0.14; }
      .daf-spark-line {
        fill: none;
        stroke: currentColor;
        stroke-width: 1.4;
        stroke-linecap: round;
        stroke-linejoin: round;
        vector-effect: non-scaling-stroke;
      }
      .daf-spark-foot {
        display: flex;
        justify-content: space-between;
        gap: 6px;
        color: var(--dsw-alias-label-tertiary);
        font-size: 10.5px;
        line-height: 15px;
        font-variant-numeric: tabular-nums;
      }
      .daf-spark-empty { margin: 0; color: var(--dsw-alias-label-tertiary); font-size: 11.5px; line-height: 40px; text-align: center; }
      .daf-table-wrap { overflow-x: auto; }
      .daf-table { width: 100%; border-collapse: collapse; font-size: 11.5px; font-variant-numeric: tabular-nums; }
      .daf-table th,
      .daf-table td {
        padding: 5px 8px;
        border-bottom: 0.5px solid var(--dsw-alias-border-l1);
        text-align: right;
        white-space: nowrap;
      }
      .daf-table thead th { color: var(--dsw-alias-label-tertiary); font-size: 10.5px; font-weight: 500; }
      .daf-table tbody th { color: var(--dsw-alias-label-secondary); font-weight: 500; text-align: left; }
      .daf-perf-sessions { display: flex; flex-direction: column; gap: 6px; margin: 0; padding: 0; list-style: none; }
      .daf-perf-session {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 8px 10px;
        border: 0.5px solid var(--dsw-alias-border-l1);
        border-radius: var(--dsw-radius-lg);
        background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1));
      }
      .daf-perf-session-main { display: flex; flex: 1 1 220px; flex-direction: column; gap: 2px; min-width: 0; }
      .daf-perf-session-head { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; min-width: 0; }
      .daf-perf-session-title { font-size: 13px; line-height: 20px; font-weight: 500; }
      .daf-perf-session-actions { display: flex; flex: none; gap: 6px; }
      .daf-perf-report { flex: 1 1 100%; padding-top: 8px; border-top: 0.5px solid var(--dsw-alias-border-l1); }
      .daf-perf-compare {
        display: flex;
        flex-direction: column;
        gap: 8px;
        margin-top: 4px;
        padding-top: 12px;
        border-top: 0.5px solid var(--dsw-alias-border-l2);
      }
      .daf-perf-subtitle { margin: 0; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px; font-weight: 600; }
      .daf-perf-compare-row { display: flex; align-items: flex-end; gap: 8px; flex-wrap: wrap; }
      .daf-perf-compare-row .daf-field { flex: 1 1 200px; min-width: 0; }
      .daf-perf-verdict { display: flex; flex-direction: column; gap: 8px; }
      .daf-perf-verdict-text { margin: 0; font-size: 13px; line-height: 20px; }
      .daf-deltas { display: flex; gap: 6px; flex-wrap: wrap; }
      .daf-delta {
        padding: 2px 8px;
        border-radius: 999px;
        background: var(--dsw-alias-bg-module-platform);
        color: var(--dsw-alias-label-secondary);
        font-size: 11.5px;
        line-height: 18px;
        font-variant-numeric: tabular-nums;
      }
      .daf-delta[data-tone='good'] {
        background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 14%, transparent);
        color: var(--dsw-alias-state-success-primary);
      }
      .daf-delta[data-tone='bad'] {
        background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 12%, transparent);
        color: var(--dsw-alias-state-error-primary);
      }
      .daf-perf-compare-cols { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 12px; }
      .daf-perf-compare-col { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
      .daf-perf-csv { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
      .daf-perf-csv-label { color: var(--dsw-alias-label-secondary); font-size: 11.5px; }
      .daf-perf-csv-path {
        min-width: 0;
        overflow-wrap: anywhere;
        color: var(--dsw-alias-label-primary);
        font-family: var(--ds-font-family-code, ui-monospace, Consolas, monospace);
        font-size: 11.5px;
        user-select: all;
      }
      .daf-perf-trace { display: flex; flex-direction: column; gap: 4px; }
      @media (max-width: 700px) {
        .daf-perf-session { flex-direction: column; align-items: stretch; }
        .daf-perf-session-actions { justify-content: flex-end; }
        .daf-spark-svg { height: 34px; }
        .daf-tile-hint { white-space: normal; }
      }

      /* ---- tests tab ---- */
      .daf-tests { display: flex; flex-direction: column; gap: 12px; width: 100%; }
      .daf-tests-controls { display: flex; align-items: flex-end; gap: 8px; flex-wrap: wrap; }
      .daf-tests-controls .daf-grow { flex: 1 1 220px; min-width: 0; }
      .daf-pills { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
      .daf-pill {
        display: flex;
        align-items: baseline;
        gap: 6px;
        padding: 4px 10px;
        border: 0.5px solid var(--dsw-alias-border-l1);
        border-radius: 999px;
        background: var(--dsw-alias-bg-layer-1);
      }
      .daf-pill-value { font-size: 15px; line-height: 22px; font-weight: 600; font-variant-numeric: tabular-nums; }
      .daf-pill-label { color: var(--dsw-alias-label-tertiary); font-size: 11px; }
      .daf-pill[data-tone='ok'] .daf-pill-value { color: var(--dsw-alias-state-success-primary); }
      .daf-pill[data-tone='bad'] .daf-pill-value { color: var(--dsw-alias-state-error-primary); }
      .daf-pill[data-tone='warn'] .daf-pill-value { color: var(--dsw-alias-state-warn-primary); }
      .daf-tests-duration,
      .daf-tests-mode { color: var(--dsw-alias-label-tertiary); font-size: 11.5px; font-variant-numeric: tabular-nums; }
      .daf-cases { display: flex; flex-direction: column; gap: 2px; margin: 0; padding: 0; list-style: none; }
      .daf-case { border-radius: var(--dsw-radius-md); }
      .daf-case:hover { background: var(--dsw-alias-interactive-bg-hover); }
      .daf-case-main {
        display: flex;
        align-items: center;
        gap: 8px;
        width: 100%;
        min-width: 0;
        padding: 5px 6px;
        border: none;
        background: transparent;
        color: inherit;
        font: inherit;
        font-size: 12px;
        text-align: left;
        cursor: pointer;
      }
      .daf-case-main:disabled { cursor: default; }
      .daf-case-dot { flex: none; width: 7px; height: 7px; border-radius: 999px; background: var(--dsw-alias-label-tertiary); }
      .daf-case[data-tone='ok'] .daf-case-dot { background: var(--dsw-alias-state-success-primary); }
      .daf-case[data-tone='bad'] .daf-case-dot { background: var(--dsw-alias-state-error-primary); }
      .daf-case[data-tone='warn'] .daf-case-dot { background: var(--dsw-alias-state-warn-primary); }
      .daf-case-name { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .daf-case-class { flex: none; color: var(--dsw-alias-label-tertiary); font-family: var(--ds-font-family-code, ui-monospace, Consolas, monospace); font-size: 10.5px; }
      .daf-case-time { flex: none; color: var(--dsw-alias-label-tertiary); font-size: 11px; font-variant-numeric: tabular-nums; }
      .daf-case-chevron { flex: none; color: var(--dsw-alias-label-tertiary); font-size: 10px; }
      .daf-case-detail { padding: 4px 10px 8px 24px; }
      .daf-case-message {
        margin: 0;
        overflow-wrap: anywhere;
        color: var(--dsw-alias-state-error-primary);
        font-family: var(--ds-font-family-code, ui-monospace, Consolas, monospace);
        font-size: 11px;
        line-height: 16px;
        white-space: pre-wrap;
      }
      .daf-case-where { margin: 2px 0 0; color: var(--dsw-alias-label-tertiary); font-family: var(--ds-font-family-code, ui-monospace, Consolas, monospace); font-size: 11px; }
      .daf-tests-output { display: flex; flex-direction: column; gap: 6px; }
      .daf-reports { display: flex; flex-direction: column; gap: 3px; margin: 0; padding: 0; list-style: none; }
      .daf-report { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-size: 11.5px; }
      .daf-report-name { min-width: 0; overflow-wrap: anywhere; font-family: var(--ds-font-family-code, ui-monospace, Consolas, monospace); font-size: 11px; }
      .daf-am-result { display: flex; flex-direction: column; gap: 8px; }
      /* ---- debug panel ---- */
      .daf-debug-attach { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
      .daf-debug-attach .daf-grow { flex: 1 1 200px; min-width: 0; }
      .daf-debug-state { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; margin: 0; }
      .daf-debug-sessions { display: flex; flex-direction: column; gap: 3px; }
      .daf-debug-session {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 4px 8px;
        border: 0.5px solid var(--dsw-alias-border-l1);
        border-radius: var(--dsw-radius-md);
        background: var(--dsw-alias-bg-layer-1);
        color: inherit;
        font: inherit;
        font-size: 11.5px;
        text-align: left;
        cursor: pointer;
      }
      .daf-debug-session.is-active { border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary) 45%, transparent); }
      .daf-debug-session-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: var(--ds-font-family-code, ui-monospace, Consolas, monospace); }
      .daf-debug-bar { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
      .daf-debug-bar .daf-input { flex: 1 1 160px; min-width: 0; height: 28px; }
      .daf-debug-output {
        margin: 0;
        min-height: 160px;
        max-height: 320px;
        overflow: auto;
        padding: 8px 10px;
        border: 0.5px solid var(--dsw-alias-border-l1);
        border-radius: var(--dsw-radius-lg);
        background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1));
        color: var(--dsw-alias-label-secondary);
        font-family: var(--ds-font-family-code, ui-monospace, Consolas, monospace);
        font-size: 11px;
        line-height: 16px;
        white-space: pre-wrap;
        overflow-wrap: anywhere;
      }
      .daf-debug-crash { display: flex; flex-direction: column; gap: 2px; margin: 0; padding: 0; list-style: none; max-height: 180px; overflow: auto; }
      .daf-debug-crash-row { display: flex; gap: 6px; font-size: 11px; line-height: 16px; }
      .daf-debug-crash-level { flex: none; width: 12px; color: var(--dsw-alias-label-tertiary); }
      .daf-debug-crash-row[data-level='E'] .daf-debug-crash-level { color: var(--dsw-alias-state-error-primary); }
      .daf-debug-crash-tag { flex: none; color: var(--dsw-alias-state-business-primary); font-family: var(--ds-font-family-code, ui-monospace, Consolas, monospace); }
      .daf-debug-crash-message { min-width: 0; overflow-wrap: anywhere; font-family: var(--ds-font-family-code, ui-monospace, Consolas, monospace); }
      @media (max-width: 700px) {
        .daf-tests-controls { flex-direction: column; align-items: stretch; }
        .daf-debug-bar .daf-button { flex: 1 1 auto; }
        .daf-debug-output { min-height: 160px; }
      }
      /* ---- modals (AVD config, snapshots, file browser) ---- */
      .daf-modal-layer {
        position: fixed;
        inset: 0;
        z-index: 1200;
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 24px;
        background: color-mix(in srgb, var(--dsw-static-neutral-1000) 42%, transparent);
      }
      .daf-modal {
        display: flex;
        flex-direction: column;
        width: min(560px, 100%);
        max-height: min(82vh, 760px);
        overflow: hidden;
        border: 0.5px solid var(--dsw-alias-border-l1);
        border-radius: var(--dsw-radius-xl);
        background: var(--dsw-alias-bg-module-platform);
        box-shadow: var(--dsw-shadow-lg, 0 12px 40px color-mix(in srgb, var(--dsw-static-neutral-1000) 24%, transparent));
      }
      .daf-modal.is-wide { width: min(760px, 100%); }
      .daf-modal-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 14px 16px 10px; }
      .daf-modal-title { margin: 0; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 15px; line-height: 22px; font-weight: 600; }
      .daf-modal-body { display: flex; flex: 1 1 auto; flex-direction: column; gap: 10px; min-height: 0; overflow-y: auto; padding: 0 16px 8px; }
      .daf-modal-actions { display: flex; justify-content: flex-end; gap: 8px; padding: 10px 16px 14px; }
      .daf-mform { display: flex; flex-direction: column; gap: 2px; }
      .daf-mform-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 8px 0; border-bottom: 0.5px solid var(--dsw-alias-border-l2); }
      .daf-mform-text { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
      .daf-mform-label { font-size: 13px; line-height: 20px; font-weight: 500; }
      .daf-mform-hint { margin: 0; color: var(--dsw-alias-label-tertiary); font-size: 11px; line-height: 16px; }
      .daf-mform-control { display: flex; flex: none; align-items: center; gap: 6px; }
      .daf-mform-unit { color: var(--dsw-alias-label-tertiary); font-size: 11.5px; }
      .daf-inline-form { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
      .daf-snap-list { display: flex; flex-direction: column; gap: 6px; }
      .daf-snap-item {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        padding: 8px 10px;
        border: 0.5px solid var(--dsw-alias-border-l1);
        border-radius: var(--dsw-radius-lg);
        background: var(--dsw-alias-bg-layer-1);
      }
      .daf-snap-item.is-current { border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary) 45%, transparent); }
      .daf-snap-main { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
      .daf-snap-head { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; min-width: 0; }
      .daf-snap-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: var(--ds-font-family-code, ui-monospace, Consolas, monospace); font-size: 12.5px; }
      .daf-snap-actions { display: flex; flex: none; align-items: center; gap: 6px; flex-wrap: wrap; }
      .daf-files-toolbar { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
      .daf-files-toolbar .daf-input-field { flex: 1 1 140px; min-width: 0; }
      .daf-files-input { display: none; }
      .daf-crumbs { display: flex; align-items: center; gap: 2px; flex-wrap: wrap; }
      .daf-crumb {
        padding: 2px 6px;
        border: none;
        border-radius: var(--dsw-radius-sm);
        background: transparent;
        color: var(--dsw-alias-state-business-primary);
        font: inherit;
        font-size: 12px;
        cursor: pointer;
      }
      .daf-crumb:hover { background: var(--dsw-alias-interactive-bg-hover); }
      .daf-crumb.is-current { color: var(--dsw-alias-label-primary); font-weight: 600; cursor: default; }
      .daf-files-list { display: flex; flex-direction: column; gap: 2px; }
      .daf-file {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 4px 6px;
        border-radius: var(--dsw-radius-md);
        flex-wrap: wrap;
      }
      .daf-file:hover { background: var(--dsw-alias-interactive-bg-hover); }
      .daf-file-main {
        display: flex;
        flex: 1 1 220px;
        align-items: center;
        gap: 8px;
        min-width: 0;
        padding: 2px 0;
        border: none;
        background: transparent;
        color: inherit;
        font: inherit;
        text-align: left;
        cursor: pointer;
      }
      .daf-file-icon { flex: none; font-size: 13px; line-height: 18px; }
      .daf-file-name { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12.5px; }
      .daf-file-size,
      .daf-file-date { flex: none; color: var(--dsw-alias-label-tertiary); font-size: 11px; font-variant-numeric: tabular-nums; }
      .daf-file-inline { display: flex; flex: 1 1 240px; align-items: center; gap: 6px; min-width: 0; }
      .daf-file-actions { display: flex; flex: none; align-items: center; gap: 6px; }
      .daf-file-download { text-decoration: none; }
      .daf-record { display: inline-flex; align-items: center; gap: 4px; }
      .daf-select-compact { height: 28px; padding: 0 6px; font-size: 11.5px; }
      @media (max-width: 700px) {
        .daf-modal-layer { padding: 10px; }
        .daf-modal, .daf-modal.is-wide { width: 100%; max-height: 92vh; }
        .daf-mform-row { flex-direction: column; align-items: stretch; }
        .daf-mform-control { justify-content: flex-start; }
        .daf-file-actions { flex-wrap: wrap; }
      }
      /* ---- console page ---- */
      .daf-console {
        display: flex;
        flex-direction: column;
        gap: 8px;
        height: 100%;
        min-height: 0;
        padding: 14px 16px 16px;
      }
      .daf-console-head { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
      .daf-console-title { margin: 0; font-size: 16px; line-height: 24px; font-weight: 600; }
      .daf-console-picker { display: flex; align-items: center; gap: 6px; min-width: 0; }
      .daf-console-picker .daf-select { min-width: 180px; }
      .daf-console-picker .daf-field-title { white-space: nowrap; }
      .daf-console-hint {
        flex: 1 1 240px;
        min-width: 0;
        color: var(--dsw-alias-label-tertiary);
        font-size: 11.5px;
        line-height: 17px;
      }
      .daf-console-surface {
        display: flex;
        flex: 1 1 auto;
        flex-direction: column;
        min-height: 0;
        overflow: hidden;
        border: 0.5px solid var(--dsw-alias-border-l1);
        border-radius: var(--dsw-radius-xl);
        background: var(--dsw-alias-bg-layer-1);
      }
      .daf-console .daf-viewer-stage { min-height: 300px; }
      .daf-console .daf-cs-head { padding: 8px 12px 4px; }
      .daf-console .daf-viewer-tools { padding: 4px 12px 10px; }
      .daf-input-num { width: 92px; text-align: right; }
      @media (max-width: 700px) {
        .daf-console { padding: 12px; }
        .daf-console-picker { flex: 1 1 100%; }
        .daf-console-picker .daf-select { min-width: 0; flex: 1 1 auto; }
        .daf-console .daf-viewer-stage { min-height: 240px; }
      }
      /* ---- release signing ---- */
      .daf-sign-status {
        display: flex;
        align-items: center;
        gap: 8px;
        padding: 8px 10px;
        border-radius: var(--dsw-radius-md);
        background: var(--dsw-alias-bg-module-platform);
      }
      .daf-sign-status[data-tone='ok'] { background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 12%, transparent); }
      .daf-sign-status[data-tone='warn'] { background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 12%, transparent); }
      .daf-sign-dot { flex: none; width: 8px; height: 8px; border-radius: 999px; background: var(--dsw-alias-state-warn-primary); }
      .daf-sign-status[data-tone='ok'] .daf-sign-dot { background: var(--dsw-alias-state-success-primary); }
      .daf-sign-status-text { font-size: 12.5px; line-height: 19px; overflow-wrap: anywhere; }
      .daf-sign-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 8px; }
      .daf-sign-cell { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
      .daf-sign-label { color: var(--dsw-alias-label-tertiary); font-size: 10.5px; line-height: 16px; }
      .daf-sign-sources { display: flex; align-items: center; gap: 4px; flex-wrap: wrap; }
      .daf-sign-form { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); align-items: end; gap: 8px 12px; }
      .daf-sign-actions { display: flex; gap: 8px; flex-wrap: wrap; }
      .daf-sign-generate {
        display: flex;
        flex-direction: column;
        gap: 8px;
        padding: 10px 12px;
        border: 0.5px dashed var(--dsw-alias-border-l2);
        border-radius: var(--dsw-radius-lg);
      }
      .daf-sign-result { display: flex; flex-direction: column; gap: 2px; }
      @media (max-width: 700px) {
        .daf-sign-form { grid-template-columns: minmax(0, 1fr); }
      }
      /* ---- narrow: sidebar-adjacent and phone widths ---- */
      @media (max-width: 700px) {        .daf-page { --daf-inset: 16px; }
        .daf-page-head { flex-direction: column; align-items: stretch; }
        .daf-page-actions { justify-content: flex-start; }
        .daf-devices { grid-template-columns: minmax(0, 1fr); }
        .daf-row { flex-direction: column; align-items: stretch; gap: 6px; }
        .daf-row-text { padding-right: 0; }
        .daf-row-control { justify-content: flex-start; }
        .daf-input-field { max-width: none; }
        .daf-tool-value { max-width: 100%; direction: ltr; }
      }
    `

    /** Right-sidebar tab layout: the control surface squeezed into a narrow pane. */
    const RIGHT_PANE_CSS = `
      .daf-rightpane {
        display: flex;
        flex-direction: column;
        box-sizing: border-box;
        height: 100%;
        min-height: 0;
        padding: 8px;
        gap: 6px;
        background: var(--dsw-alias-bg-base);
        color: var(--dsw-alias-label-primary);
      }
      .daf-rightpane-head {
        display: flex;
        align-items: center;
        gap: 6px;
        flex-wrap: wrap;
      }
      .daf-rightpane-title {
        font-size: 12px;
        font-weight: 600;
      }
      .daf-rightpane-pick { flex: 1 1 110px; min-width: 0; }
      .daf-rightpane .daf-cs { flex: 1 1 auto; min-height: 0; }
      .daf-rightpane .daf-cs-head { padding: 0 2px 4px; }
      .daf-rightpane .daf-viewer-main { flex-direction: column; }
      .daf-rightpane .daf-viewer-stage { flex: 1 1 auto; min-height: 140px; }
      .daf-rightpane .daf-viewer-tools { padding: 4px 2px 0; }
      .daf-rightpane .daf-viewer-tools-row { flex-wrap: wrap; gap: 4px; }
      .daf-rightpane-empty { padding: 10px 2px; }
      .daf-rightpane-empty-title { margin: 0 0 4px; font-size: 12px; font-weight: 600; }
      .daf-rightpane-list { display: flex; flex-direction: column; gap: 6px; margin: 10px 0 0; padding: 0; list-style: none; }
      .daf-rightpane-list li { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 12px; }
      .daf-rightpane-device { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    `

    // ----------------------------------------------------------------- apply

    /**
     * App Studio's compact workbench, kept in the same client bundle as the
     * core so one plugin row set provides one UI. The host work is still owned
     * by the `android-forge-appstudio` component; this page only calls its
     * routes and hides behind a readable error when that row is disabled.
     */
    function createAppStudioPage() {
      const APP_ROUTE = 'dsh-android-forge-appstudio'

      function appUrl(path) {
        try {
          return new URL(`${APP_ROUTE}/${path}`, document.baseURI).href
        } catch {
          return `/${APP_ROUTE}/${path}`
        }
      }

      async function appJson(path, body) {
        const response = await fetch(appUrl(path), {
          method: body === undefined ? 'GET' : 'POST',
          credentials: 'same-origin',
          cache: 'no-store',
          ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
        })
        const value = await response.json().catch(() => null)
        if (value === null || typeof value !== 'object' || value.ok !== true) {
          throw new Error(value?.message ?? value?.error ?? `HTTP ${response.status}`)
        }
        return value
      }

      function AppStudioIcon() {
        return h('svg', { viewBox: '0 0 24 24', width: 18, height: 18, 'aria-hidden': 'true' },
          h('path', { fill: 'currentColor', d: 'M4 4h7v7H4zM13 4h7v4h-7zM13 10h7v10h-7zM4 13h7v7H4z' }))
      }

      function AppStudioPage() {
        const { frame } = useFrame()
        const [projects, setProjects] = React.useState([])
        const [comments, setComments] = React.useState({})
        const [candidates, setCandidates] = React.useState({})
        const [selected, setSelected] = React.useState('')
        const [serial, setSerial] = React.useState('')
        const [dir, setDir] = React.useState('')
        const [comment, setComment] = React.useState('')
        const [message, setMessage] = React.useState('')
        const [busy, setBusy] = React.useState(false)

        const refresh = React.useCallback(async () => {
          try {
            const value = await appJson('state')
            setProjects(value.projects ?? [])
            setComments(value.comments ?? {})
            setCandidates(value.candidates ?? {})
          } catch (error) {
            setMessage(String(error?.message ?? error))
          }
        }, [])

        React.useEffect(() => {
          void refresh()
          const timer = setInterval(() => { void refresh() }, 5000)
          return () => clearInterval(timer)
        }, [refresh])

        const devices = Array.isArray(frame?.devices) ? frame.devices.filter(device => device.serial) : []
        const project = projects.find(item => item.id === selected) ?? projects[0]
        const device = devices.find(item => item.serial === serial) ?? devices[0]
        const projectComments = project ? (comments[project.id] ?? []) : []
        const projectCandidates = project ? (candidates[project.id] ?? []) : []
        const latestCandidate = projectCandidates[projectCandidates.length - 1]

        async function act(label, body) {
          setBusy(true)
          setMessage('')
          try {
            const result = await body()
            setMessage(result.message ?? `${label}完成。`)
            await refresh()
          } catch (error) {
            setMessage(String(error?.message ?? error))
          } finally {
            setBusy(false)
          }
        }

        function clickLive(event) {
          if (project === undefined || comment.trim() === '') {
            setMessage('先在评论框输入文字，再点画面上的位置。')
            return
          }
          const rect = event.currentTarget.getBoundingClientRect()
          const x = (event.clientX - rect.left) / rect.width
          const y = (event.clientY - rect.top) / rect.height
          void act('评论', () => appJson('comment', { action: 'add', project: project.id, text: comment, x, y }))
          setComment('')
        }

        const panel = { background: 'var(--dsh-surface, #fff)', border: '1px solid var(--dsh-border, #d8dee8)', borderRadius: 10, padding: 12, marginBottom: 12 }
        const button = { border: '1px solid var(--dsh-border, #cbd5e1)', background: 'var(--dsh-surface, #fff)', borderRadius: 7, padding: '5px 9px', cursor: 'pointer', marginRight: 6 }
        const input = { border: '1px solid var(--dsh-border, #cbd5e1)', borderRadius: 7, padding: '6px 8px', minWidth: 160 }
        return h('div', { style: { padding: 16, overflow: 'auto', height: '100%' } },
          h('h2', { style: { marginTop: 0 } }, 'App Studio'),
          h('p', { style: { color: 'var(--dsh-muted, #64748b)' } }, '项目 → 构建/安装 → 实时画面 → 点击评论 → 场景检查点。场景读写需要应用集成 debug scene bridge。'),
          message ? h('div', { style: { ...panel, whiteSpace: 'pre-wrap' } }, message) : null,
          h('div', { style: panel },
            h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' } },
              h('select', { value: project?.id ?? '', onChange: event => setSelected(event.target.value), style: input },
                projects.length === 0 ? h('option', { value: '' }, '还没有项目') : projects.map(item => h('option', { key: item.id, value: item.id }, `${item.name} · ${item.framework}`))),
              h('input', { value: dir, onChange: event => setDir(event.target.value), placeholder: 'Android Gradle 项目目录', style: { ...input, flex: '1 1 320px' } }),
              h('button', { style: button, disabled: busy, onClick: () => act('添加项目', () => appJson('project', { action: 'add', dir })) }, '添加项目')),
            project ? h('div', { style: { marginTop: 8, color: 'var(--dsh-muted, #64748b)' } }, `${project.dir} · ${project.packageName || '未识别包名'} · ${projectComments.length} 条评论`) : null),
          project ? h('div', { style: panel },
            h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' } },
              h('select', { value: serial, onChange: event => setSerial(event.target.value), style: input },
                devices.length === 0 ? h('option', { value: '' }, '没有在线设备') : devices.map(item => h('option', { key: item.serial, value: item.serial }, `${item.name ?? item.serial} · ${item.serial}`))),
              h('button', { style: button, disabled: busy || serial === '', onClick: () => act('构建运行', () => appJson('run', { project: project.id, serial })) }, '构建并运行'),
              h('button', { style: button, disabled: busy || serial === '', onClick: () => act('candidate', () => appJson('run', { project: project.id, serial, candidate: true })) }, '构建 candidate'),
              h('button', { style: button, disabled: busy || serial === '', onClick: () => act('导出场景', () => appJson('scene', { action: 'export', project: project.id, serial })) }, '导出场景'),
              h('button', { style: button, disabled: busy || serial === '', onClick: () => act('恢复场景', () => appJson('scene', { action: 'restore', project: project.id, serial })) }, '恢复最近场景')),
            device ? h('div', { style: { marginTop: 10, position: 'relative', display: 'inline-block', maxWidth: '100%' } },
              h('img', { src: STORE.streamUrl(device.id), alt: 'live', onClick: clickLive, style: { display: 'block', maxWidth: '100%', maxHeight: '58vh', borderRadius: 10, cursor: 'crosshair', background: '#111' } }),
              h('div', { style: { position: 'absolute', left: 8, top: 8, background: 'rgba(0,0,0,.65)', color: '#fff', padding: '2px 7px', borderRadius: 6, fontSize: 12 } }, '点击画面添加评论')) : h('div', { style: { marginTop: 10, color: 'var(--dsh-muted, #64748b)' } }, '没有可显示的画面；先启用设备。'),
            h('div', { style: { display: 'flex', gap: 8, marginTop: 8 } },
              h('input', { value: comment, onChange: event => setComment(event.target.value), placeholder: '评论内容（点画面上的位置）', style: { ...input, flex: 1 } }),
              h('button', { style: button, disabled: busy || comment.trim() === '', onClick: () => act('评论', () => appJson('comment', { action: 'add', project: project.id, text: comment, x: 0.5, y: 0.5 })) }, '添加到中心')),
            projectComments.length > 0 ? h('div', { style: { marginTop: 8 } },
              h('div', { style: { fontWeight: 600 } }, '评论草稿'),
              projectComments.map(item => h('div', { key: item.id, style: { fontSize: 13, padding: '3px 0' } }, `(${item.x.toFixed(2)}, ${item.y.toFixed(2)}) ${item.text}`)),
              h('button', { style: button, disabled: busy, onClick: () => act('清空评论', () => appJson('comment', { action: 'clear', project: project.id })) }, '清空评论')) : null,
            latestCandidate ? h('div', { style: { marginTop: 8 } },
              h('div', { style: { fontWeight: 600 } }, `Candidate ${latestCandidate.status}`),
              h('div', { style: { fontSize: 13, color: 'var(--dsh-muted, #64748b)' } }, `${latestCandidate.id} · ${latestCandidate.apk || '无 APK'}`),
              h('div', { style: { marginTop: 6 } },
                h('button', { style: button, disabled: busy || !latestCandidate.apk || serial === '', onClick: () => act('验证 candidate', () => appJson('candidate', { action: 'validate', candidate: latestCandidate.id, serial })) }, '验证'),
                h('button', { style: button, disabled: busy, onClick: () => act('应用 candidate', () => {
                  if (typeof window.confirm === 'function' && !window.confirm('应用 candidate 会覆盖源目录，确定？')) return Promise.resolve({ ok: false, message: '已取消。' })
                  return appJson('candidate', { action: 'promote', candidate: latestCandidate.id, confirm: true })
                }) }, '应用'),
                h('button', { style: button, disabled: busy, onClick: () => act('丢弃 candidate', () => appJson('candidate', { action: 'discard', candidate: latestCandidate.id })) }, '丢弃'),
                h('button', { style: button, disabled: busy, onClick: () => act('迭代提示', () => appJson('iteration', { project: project.id })) }, '迭代提示'))) : null) : null)
      }

      return { Page: AppStudioPage, Icon: AppStudioIcon }
    }

    /**
     * Browser plugin: dictionaries, the sidebar page, the settings section, and
     * the two navigational icons.
     * @param {any} ctx - the browser plugin context.
     */
    function apply(ctx) {
      const locale = ctx.get('locale')
      let translate = (key, values) => fill(DICTIONARY.en[key] ?? key, values)
      if (locale !== undefined && typeof locale.register === 'function' && typeof locale.bind === 'function') {
        ctx.effect(() => {
          const disposers = []
          for (const [localeId, dict] of Object.entries(DICTIONARY)) {
            try {
              const dispose = locale.register(NS, localeId, dict)
              if (typeof dispose === 'function') disposers.push(dispose)
            } catch {
              /* keep the built-in dictionary; a locale failure must not kill the page */
            }
          }
          return () => { for (const dispose of disposers) { try { dispose() } catch { /* already gone */ } } }
        }, 'android-forge: dictionaries')
        translate = (key, values) => {
          let bound
          try {
            bound = locale.bind(NS)(key)
          } catch {
            bound = undefined
          }
          const template = typeof bound === 'string' && bound !== '' && bound !== key ? bound : (DICTIONARY.en[key] ?? key)
          return fill(template, values)
        }
      }

      const Page = createPage({ t: translate })
      const Console = createConsolePage({ t: translate })
      const Settings = createSettings({ t: translate })
      const Toolchain = createToolchainPage({ t: translate })
      const Controls = createControlSettings({ t: translate })
      const SidebarPanel = createSidebarPanel({ t: translate })
      const AppStudio = createAppStudioPage()

      ctx.effect(() => ctx.slots.inject('main', () => ctx.slots.register({
        name: 'main',
        key: PANEL_ID,
        locale: NS,
      }, Page)), 'android-forge: page')

      ctx.effect(() => ctx.slots.inject('main', () => ctx.slots.register({
        name: 'main',
        key: CONSOLE_ID,
        locale: NS,
      }, Console)), 'android-forge: console page')

      ctx.effect(() => ctx.slots.inject('main', () => ctx.slots.register({
        name: 'main',
        key: 'appstudio',
        locale: NS,
      }, AppStudio.Page)), 'android-forge: app studio page')

      ctx.effect(() => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
        name: 'sidebar.panellist',
        id: 'appstudio',
        order: 14,
        label: () => 'App Studio',
        locale: NS,
      }, AppStudio.Icon)), 'android-forge: app studio sidebar')

      // The right sidebar is the primary live surface: a tab type plus its
      // body, exactly how the WebGL workbench is mounted.
      ctx.effect(() => ctx.sidebarRightTabs.register({
        id: SIDEBAR_TAB_ID,
        kind: SIDEBAR_TAB_KIND,
        title: () => translate('sidebarTitle'),
        guide: [{
          id: 'android-forge',
          order: 40,
          title: () => translate('sidebarGuideTitle'),
          description: () => translate('sidebarGuideDescription'),
        }],
      }), 'android-forge: sidebar tab type')

      ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
        name: 'sidebar.right.pane.tab',
        key: SIDEBAR_TAB_ID,
        locale: NS,
      }, SidebarPanel)), 'android-forge: sidebar tab body')

      ctx.effect(() => ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
        name: 'conversation.session.header.actions',
        id: 'android-forge-open',
        order: SIDEBAR_ACTION_ORDER,
        locale: NS,
        inject: () => ({
          open: () => {
            try {
              ctx.sidebarRight.openTab(SIDEBAR_TAB_KIND)
            } catch {
              /* no mounted Session surface: nothing to open into */
            }
          },
        }),
      }, SidebarOpenButton)), 'android-forge: header action')

      ctx.effect(() => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
        name: 'sidebar.panellist',
        id: PANEL_ID,
        order: PANEL_ORDER,
        label: () => translate('trigger'),
        locale: NS,
      }, ForgeIcon)), 'android-forge: sidebar entry')

      ctx.effect(() => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
        name: 'sidebar.panellist',
        id: CONSOLE_ID,
        order: CONSOLE_ORDER,
        label: () => translate('consoleTrigger'),
        locale: NS,
      }, ConsoleIcon)), 'android-forge: console sidebar entry')

      ctx.effect(() => ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: PANEL_ID,
        order: SETTINGS_ORDER,
        label: () => translate('settingsNav'),
        locale: NS,
      }, Settings)), 'android-forge: settings section')

      ctx.effect(() => ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
        name: 'settings.section.icon',
        id: PANEL_ID,
        order: SETTINGS_ORDER,
        locale: NS,
      }, ForgeIcon)), 'android-forge: settings icon')

      // Second settings page: the JDK / Gradle toolchain, next to the device page.
      ctx.effect(() => ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: TOOLCHAIN_ID,
        order: TOOLCHAIN_ORDER,
        label: () => translate('toolchainNav'),
        locale: NS,
      }, Toolchain)), 'android-forge: toolchain page')

      ctx.effect(() => ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
        name: 'settings.section.icon',
        id: TOOLCHAIN_ID,
        order: TOOLCHAIN_ORDER,
        locale: NS,
      }, ToolchainIcon)), 'android-forge: toolchain icon')

      ctx.effect(() => ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: CONTROL_ID,
        order: CONTROL_ORDER,
        label: () => translate('controlNav'),
        locale: NS,
      }, Controls)), 'android-forge: control page')

      ctx.effect(() => ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
        name: 'settings.section.icon',
        id: CONTROL_ID,
        order: CONTROL_ORDER,
        locale: NS,
      }, ControlIcon)), 'android-forge: control icon')
    }

    return {
      inject: ['slots', 'locale', 'sidebarRight', 'sidebarRightTabs'],
      apply,
      /** Test seams: the shared store, the factories, the style, the dictionaries. */
      __store: STORE,
      __factories: { createPage, createSettings, createToolchainPage, createConsolePage, createControlSettings },
      __style: STYLE,
      __dictionary: DICTIONARY,
      __deviceAction: DEVICE_ACTION,
    }
  },
})







