/**
 * Browser routes for the App Studio backend. They are same-origin JSON routes;
 * the host webserver owns session/origin protection.
 *
 * @module dsh-android-forge-appstudio/routes
 */

const PREFIX = 'dsh-android-forge-appstudio'

function sendJson(response, status, value) {
  response.statusCode = status
  response.setHeader('content-type', 'application/json; charset=utf-8')
  response.setHeader('cache-control', 'no-store')
  response.end(JSON.stringify(value))
}

async function readJson(request) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > 512 * 1024) throw new Error('request too large')
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    return value !== null && typeof value === 'object' ? value : {}
  } catch {
    throw new Error('invalid JSON')
  }
}

function routeHandler(getService, bodyHandler) {
  return async (request, response) => {
    const service = getService()
    if (service === undefined) {
      sendJson(response, 503, { ok: false, message: 'App Studio 组件还没准备好。' })
      return
    }
    try {
      const body = await readJson(request)
      const result = await bodyHandler(service, body)
      sendJson(response, result.ok === true ? 200 : 400, result)
    } catch (error) {
      sendJson(response, 400, { ok: false, message: String(error?.message ?? error) })
    }
  }
}

/** Build the exact route list the core webserver registers. */
export function createAppStudioRoutes({ getService }) {
  return [
    {
      path: `${PREFIX}/state`,
      handler: async (_request, response) => {
        const service = getService()
        if (service === undefined) {
          sendJson(response, 503, { ok: false, message: 'App Studio 组件还没准备好。' })
          return
        }
        try {
          const projects = await service.listProjects()
          const comments = {}
          const candidates = {}
          for (const project of projects) {
            comments[project.id] = (await service.listComments(project.id)).comments ?? []
            candidates[project.id] = (await service.listCandidates(project.id)).candidates ?? []
          }
          sendJson(response, 200, { ok: true, projects, comments, candidates })
        } catch (error) {
          sendJson(response, 500, { ok: false, message: String(error?.message ?? error) })
        }
      },
    },
    {
      path: `${PREFIX}/project`,
      handler: routeHandler(getService, async (service, body) => {
        if (body.action === 'add') return await service.addProject(body.dir, body.name, body.packageName)
        if (body.action === 'remove') return await service.removeProject(body.project)
        return { ok: true, projects: await service.listProjects() }
      }),
    },
    {
      path: `${PREFIX}/run`,
      handler: routeHandler(getService, async (service, body) => await service.buildProject(body.project, {
        serial: body.serial,
        candidate: body.candidate === true,
        timeoutMs: body.timeoutMs,
      })),
    },
    {
      path: `${PREFIX}/scene`,
      handler: routeHandler(getService, async (service, body) => {
        if (body.action === 'restore') return await service.restoreScene(body.project, body.scene, body.serial)
        return await service.exportScene(body.project, body.serial)
      }),
    },
    {
      path: `${PREFIX}/comment`,
      handler: routeHandler(getService, async (service, body) => {
        if (body.action === 'add') return await service.addComment(body.project, body)
        if (body.action === 'clear') return await service.clearComments(body.project)
        return await service.listComments(body.project)
      }),
    },
    {
      path: `${PREFIX}/candidate`,
      handler: routeHandler(getService, async (service, body) => {
        if (body.action === 'validate') return await service.validateCandidate(body.candidate, body.serial)
        if (body.action === 'promote') return await service.promoteCandidate(body.candidate, { confirm: body.confirm === true })
        if (body.action === 'discard') return await service.discardCandidate(body.candidate)
        return await service.listCandidates(body.project)
      }),
    },
    {
      path: `${PREFIX}/iteration`,
      handler: routeHandler(getService, async (service, body) => await service.iterationPrompt(body.project)),
    },
  ]
}
