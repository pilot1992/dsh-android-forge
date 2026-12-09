/**
 * App Studio tools: project registry, candidate run, scene checkpoint/restore
 * and comment drafts. The visual page is a separate client package.
 *
 * @module dsh-android-forge-appstudio/tools
 */

import { oneLine } from 'dsh-android-forge/lib/util.js'

function text(value) {
  return [{ type: 'text', text: String(value ?? '') }]
}

function renderProject(value) {
  if (Array.isArray(value.projects)) {
    if (value.projects.length === 0) return text('还没有 App Studio 项目；用 action=add 添加一个 Android Gradle 目录。')
    return text(['项目：', ...value.projects.map(project => `- ${project.name}（${project.id}）· ${project.framework} · ${project.packageName || '未识别包名'} · ${project.dir}`)].join('\n'))
  }
  if (value.project !== undefined) {
    const project = value.project
    return text([value.message ?? '', `项目：${project.name}（${project.id}）`, `目录：${project.dir}`, `框架：${project.framework}`, `包名：${project.packageName || '未识别'}`].filter(Boolean).join('\n'))
  }
  return text(value.message ?? '项目操作完成。')
}

export function createAppStudioTools({ getService }) {
  return [{
    name: 'appstudio_project',
    description: '管理 App Studio 项目：列出现有工程，添加一个 Android Gradle 工程目录（自动识别 native/Flutter/RN 和 applicationId），移除项目（不删除源目录）。添加后可用 appstudio_run 构建安装，appstudio_scene 读写 debug 场景。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['list', 'add', 'remove'], description: 'list 列表；add 添加；remove 移除。' },
        dir: { type: 'string', description: 'add 的项目目录（绝对路径或相对当前工作目录）。' },
        name: { type: 'string', description: 'add 的显示名。' },
        packageName: { type: 'string', description: 'add 时手动指定 applicationId；省略自动从 Gradle 读取。' },
        project: { type: 'string', description: 'remove 的项目 id/名称。' },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean' }, projects: { type: 'array', items: { type: 'object', additionalProperties: true } }, project: { type: 'object', additionalProperties: true }, message: { type: 'string' } }, required: ['ok'] },
      render(_args, value) { return renderProject(value) },
    },
    presentCall(args) { return { card: 'generic', title: `App Studio 项目：${args?.action ?? 'list'}`, kind: args?.action === 'add' ? 'execute' : 'read' } },
    async execute(args, exec) {
      const action = String(args?.action ?? 'list')
      const service = getService()
      if (service === undefined) return { ok: false, message: 'App Studio 组件还没准备好。' }
      try {
        if (action === 'list') return { ok: true, action, projects: await service.listProjects() }
        if (action === 'add') {
          const cwd = exec?.agent?.session?.header?.cwd ?? process.cwd()
          const dir = typeof args?.dir === 'string' && args.dir.trim() !== '' ? (pathIsAbsolute(args.dir) ? args.dir : pathResolve(cwd, args.dir)) : ''
          return { action, ...(await service.addProject(dir, args?.name, args?.packageName)) }
        }
        if (action === 'remove') return { action, ...(await service.removeProject(args?.project)) }
        return { action, ok: false, message: `不认识的操作「${action}」。` }
      } catch (error) {
        return { action, ok: false, message: oneLine(error?.message ?? error, 500) }
      }
    },
  }, {
    name: 'appstudio_run',
    description: '构建 App Studio 项目并安装到设备：默认构建源目录的 assembleDebug；candidate=true 时先复制到 ~/.dsh/android-forge/appstudio/candidates，再构建 candidate。需要安装 dsh-android-forge-build 组件；构建成功后自动 adb install 并启动应用。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['project', 'serial'],
      properties: {
        project: { type: 'string', description: '项目 id、名称或目录。' },
        serial: { type: 'string', description: '目标设备 serial。' },
        candidate: { type: 'boolean', description: '复制到 candidate 目录后再构建，默认 false。' },
        timeoutMs: { type: 'integer', description: '构建超时毫秒数，默认 600000。' },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean' }, message: { type: 'string' }, apk: { type: 'string' }, candidateDir: { type: 'string' }, project: { type: 'object', additionalProperties: true } }, required: ['ok'] },
      render(_args, value) {
        if (value.ok !== true) return text(value.message ?? '运行失败。')
        return text([value.message ?? '完成。', value.apk ? `APK：${value.apk}` : '', value.candidateDir ? `candidate：${value.candidateDir}` : ''].filter(Boolean).join('\n'))
      },
    },
    presentCall() { return { card: 'generic', title: 'App Studio 构建运行', kind: 'execute' } },
    async execute(args, exec) {
      const service = getService()
      if (service === undefined) return { ok: false, message: 'App Studio 组件还没准备好。' }
      try {
        return await service.buildProject(args?.project, {
          serial: args?.serial,
          candidate: args?.candidate === true,
          timeoutMs: args?.timeoutMs,
          signal: exec?.signal,
        })
      } catch (error) {
        return { ok: false, message: oneLine(error?.message ?? error, 500) }
      }
    },
  }, {
    name: 'appstudio_scene',
    description: '读写 Android 应用的 debug scene checkpoint：export 通过 adb run-as 读取 files/appstudio-scene.json；restore 把场景 JSON 写到 files/appstudio-resume.json，重启应用后再读回验证。应用需要集成 debug scene bridge（导出/恢复导航、滚动、输入等状态），否则会返回可读的缺失提示。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action', 'project', 'serial'],
      properties: {
        action: { type: 'string', enum: ['export', 'restore'], description: 'export 读取；restore 写入并重启验证。' },
        project: { type: 'string', description: '项目 id、名称或目录。' },
        serial: { type: 'string', description: '目标设备 serial。' },
        scene: { type: 'object', additionalProperties: true, description: 'restore 的场景 JSON；省略时尝试用项目最近一次 export 的场景。' },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean' }, scene: { type: 'object', additionalProperties: true }, message: { type: 'string' } }, required: ['ok'] },
      render(_args, value) {
        if (value.ok !== true) return text(value.message ?? '场景操作失败。')
        if (value.scene !== undefined) return text(`场景 JSON（${value.bytes ?? 0} 字节）：\n${JSON.stringify(value.scene, null, 2)}`)
        return text(value.message ?? '场景操作完成。')
      },
    },
    presentCall(args) { return { card: 'generic', title: `App Studio 场景：${args?.action ?? ''}`, kind: args?.action === 'restore' ? 'execute' : 'read' } },
    async execute(args, exec) {
      const service = getService()
      if (service === undefined) return { ok: false, message: 'App Studio 组件还没准备好。' }
      try {
        if (args?.action === 'export') return await service.exportScene(args?.project, args?.serial, exec?.signal)
        if (args?.action === 'restore') {
          let scene = args?.scene
          if (scene === undefined) {
            const exported = await service.exportScene(args?.project, args?.serial, exec?.signal)
            if (exported.ok !== true) return exported
            scene = exported.scene
          }
          return await service.restoreScene(args?.project, scene, args?.serial, exec?.signal)
        }
        return { ok: false, message: 'action 必须是 export 或 restore。' }
      } catch (error) {
        return { ok: false, message: oneLine(error?.message ?? error, 500) }
      }
    },
  }, {
    name: 'appstudio_comment',
    description: '管理 App Studio 评论草稿：在项目上记录归一化坐标 0..1、文字、可选截图路径；list 查看，clear 清空。评论只是本地草稿，不会自动发给 agent。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action', 'project'],
      properties: {
        action: { type: 'string', enum: ['add', 'list', 'clear'], description: 'add 添加；list 列出；clear 清空。' },
        project: { type: 'string', description: '项目 id、名称或目录。' },
        text: { type: 'string', description: 'add 的评论文字。' },
        x: { type: 'number', description: '归一化 X（0..1）。' },
        y: { type: 'number', description: '归一化 Y（0..1）。' },
        screen: { type: 'string', description: '页面/route 标识。' },
        screenshot: { type: 'string', description: '截图文件路径。' },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean' }, comments: { type: 'array', items: { type: 'object', additionalProperties: true } }, message: { type: 'string' } }, required: ['ok'] },
      render(_args, value) {
        if (value.ok !== true) return text(value.message ?? '评论操作失败。')
        if (Array.isArray(value.comments)) return text(value.comments.length === 0 ? '这个项目没有评论草稿。' : value.comments.map(item => `- ${item.id}（${item.x}, ${item.y}）${item.screen ? ` [${item.screen}]` : ''}：${item.text}`).join('\n'))
        return text(value.message ?? '评论已保存。')
      },
    },
    presentCall(args) { return { card: 'generic', title: `App Studio 评论：${args?.action ?? ''}`, kind: args?.action === 'add' ? 'execute' : 'read' } },
    async execute(args, exec) {
      const service = getService()
      if (service === undefined) return { ok: false, message: 'App Studio 组件还没准备好。' }
      try {
        if (args?.action === 'add') return await service.addComment(args?.project, args)
        if (args?.action === 'list') return await service.listComments(args?.project)
        if (args?.action === 'clear') return await service.clearComments(args?.project)
        return { ok: false, message: 'action 必须是 add/list/clear。' }
      } catch (error) {
        return { ok: false, message: oneLine(error?.message ?? error, 500) }
      }
    },
  }, {
    name: 'appstudio_candidate',
    description: '管理 App Studio candidate：list 列出项目的 candidate；validate 把 candidate APK 重新安装/启动到设备并标记验证结果；promote 在源目录未被外部修改时把 candidate 覆盖回源目录（必须 confirm=true，会覆盖源文件）；discard 删除 candidate 目录。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['list', 'validate', 'promote', 'discard'], description: 'list 列表；validate 验证；promote 应用；discard 丢弃。' },
        project: { type: 'string', description: 'list 的项目 id/名称；validate/promote/discard 可省略。' },
        candidate: { type: 'string', description: 'validate/promote/discard 的 candidate id。' },
        serial: { type: 'string', description: 'validate 的目标设备 serial。' },
        confirm: { type: 'boolean', description: 'promote 必须为 true；第一次调用不带 confirm 只会返回提示。' },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean' }, candidates: { type: 'array', items: { type: 'object', additionalProperties: true } }, candidate: { type: 'object', additionalProperties: true }, message: { type: 'string' } }, required: ['ok'] },
      render(_args, value) {
        if (value.ok !== true) return text(value.message ?? 'candidate 操作失败。')
        if (Array.isArray(value.candidates)) return text(value.candidates.length === 0 ? '这个项目没有 candidate。' : value.candidates.map(item => `- ${item.id} · ${item.status} · ${item.apk || '无 APK'}`).join('\n'))
        return text(value.message ?? 'candidate 操作完成。')
      },
    },
    presentCall(args) { return { card: 'generic', title: `App Studio candidate：${args?.action ?? ''}`, kind: args?.action === 'validate' || args?.action === 'promote' ? 'execute' : 'read' } },
    async execute(args, exec) {
      const service = getService()
      if (service === undefined) return { ok: false, message: 'App Studio 组件还没准备好。' }
      try {
        if (args?.action === 'list') return await service.listCandidates(args?.project)
        if (args?.action === 'validate') return await service.validateCandidate(args?.candidate, args?.serial, exec?.signal)
        if (args?.action === 'promote') return await service.promoteCandidate(args?.candidate, { confirm: args?.confirm === true })
        if (args?.action === 'discard') return await service.discardCandidate(args?.candidate)
        return { ok: false, message: 'action 必须是 list/validate/promote/discard。' }
      } catch (error) {
        return { ok: false, message: oneLine(error?.message ?? error, 500) }
      }
    },
  }, {
    name: 'appstudio_iteration',
    description: '生成一份 App Studio 迭代提示：把项目、最新 candidate 和评论草稿写成 markdown 文件，交给 agent 作为修改/构建/验证的上下文。不会自动创建 DSH session 或自动修改源码。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action', 'project'],
      properties: {
        action: { type: 'string', enum: ['prompt'], description: 'prompt 生成迭代提示文件。' },
        project: { type: 'string', description: '项目 id/名称/目录。' },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean' }, prompt: { type: 'string' }, path: { type: 'string' }, message: { type: 'string' } }, required: ['ok'] },
      render(_args, value) {
        if (value.ok !== true) return text(value.message ?? '生成迭代提示失败。')
        return text(`迭代提示已生成：${value.path}\n\n${value.prompt}`)
      },
    },
    presentCall() { return { card: 'generic', title: 'App Studio 迭代提示', kind: 'read' } },
    async execute(args, exec) {
      const service = getService()
      if (service === undefined) return { ok: false, message: 'App Studio 组件还没准备好。' }
      try {
        if (args?.action === 'prompt') return await service.iterationPrompt(args?.project)
        return { ok: false, message: 'action 必须是 prompt。' }
      } catch (error) {
        return { ok: false, message: oneLine(error?.message ?? error, 500) }
      }
    },
  }]
}

/** Kept local so the tool file has no extra imports just for Windows paths. */
function pathIsAbsolute(value) {
  return /^[A-Za-z]:[\\/]/.test(String(value)) || String(value).startsWith('/') || String(value).startsWith('\\\\')
}

function pathResolve(base, value) {
  const parts = `${base}/${value}`.replace(/\\/g, '/').split('/')
  const result = []
  for (const part of parts) {
    if (part === '' || part === '.') continue
    if (part === '..') result.pop()
    else result.push(part)
  }
  return result.join('/')
}
