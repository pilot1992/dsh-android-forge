/**
 * App Studio browser page: projects, candidate runs, live screen, click
 * comments and scene checkpoint actions. It uses the same core HTTP routes as
 * the Android tab for the live screen and its own backend routes for state.
 *
 * @module dsh-android-forge-appstudio/client
 */

window.__ModuleLoader__.load({
  id: 'dsh-android-forge-appstudio',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const NS = 'android-forge-appstudio'
    const APP_ROUTE = 'dsh-android-forge-appstudio'
    const CORE_ROUTE = 'dsh-android-forge'

    function url(path) {
      try {
        return new URL(`${APP_ROUTE}/${path}`, document.baseURI).href
      } catch {
        return `/${APP_ROUTE}/${path}`
      }
    }

    async function read(response) {
      const value = await response.json().catch(() => null)
      if (value === null || typeof value !== 'object' || value.ok !== true) {
        throw new Error(value?.message ?? value?.error ?? `HTTP ${response.status}`)
      }
      return value
    }

    async function getJson(path) {
      return await read(await fetch(url(path), { credentials: 'same-origin', cache: 'no-store' }))
    }

    async function postJson(path, body) {
      return await read(await fetch(url(path), {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }))
    }

    function streamUrl(id) {
      try {
        return new URL(`${CORE_ROUTE}/stream?id=${encodeURIComponent(id)}&t=${Date.now()}`, document.baseURI).href
      } catch {
        return `/${CORE_ROUTE}/stream?id=${encodeURIComponent(id)}`
      }
    }

    function Icon() {
      return h('svg', { viewBox: '0 0 24 24', width: 18, height: 18, 'aria-hidden': 'true' },
        h('path', { fill: 'currentColor', d: 'M4 4h7v7H4zM13 4h7v4h-7zM13 10h7v10h-7zM4 13h7v7H4z' }))
    }

    function AppStudioPage() {
      const [projects, setProjects] = React.useState([])
      const [comments, setComments] = React.useState({})
      const [candidates, setCandidates] = React.useState({})
      const [devices, setDevices] = React.useState([])
      const [selected, setSelected] = React.useState('')
      const [serial, setSerial] = React.useState('')
      const [dir, setDir] = React.useState('')
      const [comment, setComment] = React.useState('')
      const [message, setMessage] = React.useState('')
      const [busy, setBusy] = React.useState(false)

      const refresh = React.useCallback(async () => {
        try {
          const [app, core] = await Promise.all([
            getJson('state'),
            fetch(`/${CORE_ROUTE}/state`, { credentials: 'same-origin', cache: 'no-store' }).then(read).catch(() => ({ devices: [] })),
          ])
          setProjects(app.projects ?? [])
          setComments(app.comments ?? {})
          setCandidates(app.candidates ?? {})
          const running = (core.devices ?? []).filter(device => device.serial)
          setDevices(running)
          setSelected(current => current || running[0]?.id || '')
          setSerial(current => current || running[0]?.serial || '')
        } catch (error) {
          setMessage(String(error?.message ?? error))
        }
      }, [])

      React.useEffect(() => {
        void refresh()
        const timer = setInterval(() => { void refresh() }, 5000)
        return () => clearInterval(timer)
      }, [refresh])

      const project = projects.find(item => item.id === selected) ?? projects[0]
      const device = devices.find(item => item.serial === serial) ?? devices[0]
      const stream = device ? streamUrl(device.id) : ''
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
        void act('评论', () => postJson('comment', { action: 'add', project: project.id, text: comment, x, y }))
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
            h('button', { style: button, disabled: busy, onClick: () => act('添加项目', () => postJson('project', { action: 'add', dir })) }, '添加项目')),
          project ? h('div', { style: { marginTop: 8, color: 'var(--dsh-muted, #64748b)' } }, `${project.dir} · ${project.packageName || '未识别包名'} · ${comments[project.id]?.length ?? 0} 条评论`) : null),
        project ? h('div', { style: panel },
          h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' } },
            h('select', { value: serial, onChange: event => setSerial(event.target.value), style: input },
              devices.length === 0 ? h('option', { value: '' }, '没有在线设备') : devices.map(item => h('option', { key: item.serial, value: item.serial }, `${item.name ?? item.serial} · ${item.serial}`))),
            h('button', { style: button, disabled: busy || serial === '', onClick: () => act('构建运行', () => postJson('run', { project: project.id, serial })) }, '构建并运行'),
            h('button', { style: button, disabled: busy || serial === '', onClick: () => act('candidate', () => postJson('run', { project: project.id, serial, candidate: true })) }, '构建 candidate'),
            h('button', { style: button, disabled: busy || serial === '', onClick: () => act('导出场景', () => postJson('scene', { action: 'export', project: project.id, serial })) }, '导出场景'),
            h('button', { style: button, disabled: busy || serial === '', onClick: () => act('恢复场景', () => postJson('scene', { action: 'restore', project: project.id, serial })) }, '恢复最近场景')),
          stream ? h('div', { style: { marginTop: 10, position: 'relative', display: 'inline-block', maxWidth: '100%' } },
            h('img', { src: stream, alt: 'live', onClick: clickLive, style: { display: 'block', maxWidth: '100%', maxHeight: '58vh', borderRadius: 10, cursor: 'crosshair', background: '#111' } }),
            h('div', { style: { position: 'absolute', left: 8, top: 8, background: 'rgba(0,0,0,.65)', color: '#fff', padding: '2px 7px', borderRadius: 6, fontSize: 12 } }, '点击画面添加评论')) : h('div', { style: { marginTop: 10, color: 'var(--dsh-muted, #64748b)' } }, '没有可显示的画面；先在 Android 页签启动设备。'),
          h('div', { style: { display: 'flex', gap: 8, marginTop: 8 } },
            h('input', { value: comment, onChange: event => setComment(event.target.value), placeholder: '评论内容（点画面上的位置）', style: { ...input, flex: 1 } }),
            h('button', { style: button, disabled: busy || comment.trim() === '', onClick: () => act('评论', () => postJson('comment', { action: 'add', project: project.id, text: comment, x: 0.5, y: 0.5 })) }, '添加到中心')),
          (comments[project.id] ?? []).length > 0 ? h('div', { style: { marginTop: 8 } },
            h('div', { style: { fontWeight: 600 } }, '评论草稿'),
            (comments[project.id] ?? []).map(item => h('div', { key: item.id, style: { fontSize: 13, padding: '3px 0' } }, `(${item.x.toFixed(2)}, ${item.y.toFixed(2)}) ${item.text}`)),
            h('button', { style: button, disabled: busy, onClick: () => act('清空评论', () => postJson('comment', { action: 'clear', project: project.id })) }, '清空评论')) : null,
          latestCandidate ? h('div', { style: { marginTop: 8 } },
            h('div', { style: { fontWeight: 600 } }, `Candidate ${latestCandidate.status}`),
            h('div', { style: { fontSize: 13, color: 'var(--dsh-muted, #64748b)' } }, `${latestCandidate.id} · ${latestCandidate.apk || '无 APK'}`),
            h('div', { style: { marginTop: 6 } },
              h('button', { style: button, disabled: busy || !latestCandidate.apk || serial === '', onClick: () => act('验证 candidate', () => postJson('candidate', { action: 'validate', candidate: latestCandidate.id, serial })) }, '验证'),
              h('button', { style: button, disabled: busy, onClick: () => act('应用 candidate', () => {
                if (!window.confirm('应用 candidate 会覆盖源目录，确定？')) return Promise.resolve({ ok: false, message: '已取消。' })
                return postJson('candidate', { action: 'promote', candidate: latestCandidate.id, confirm: true })
              }) }, '应用'),
              h('button', { style: button, disabled: busy, onClick: () => act('丢弃 candidate', () => postJson('candidate', { action: 'discard', candidate: latestCandidate.id })) }, '丢弃'),
              h('button', { style: button, disabled: busy, onClick: () => act('生成迭代提示', () => postJson('iteration', { project: project.id })) }, '迭代提示'))) : null) : null)
    }

    function apply(ctx) {
      ctx.effect(() => ctx.slots.inject('main', () => ctx.slots.register({
        name: 'main',
        key: 'appstudio',
        locale: NS,
      }, AppStudioPage)), 'android-forge-appstudio: page')

      ctx.effect(() => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
        name: 'sidebar.panellist',
        id: 'appstudio',
        order: 14,
        label: () => 'App Studio',
        locale: NS,
      }, Icon)), 'android-forge-appstudio: sidebar')
    }

    return { inject: ['slots'], apply, __page: AppStudioPage }
  },
})
