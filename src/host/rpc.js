/** Plugin-owned Host RPC over the authenticated DSH connection fetch route. */

function ok(value) {
  return { ok: true, value: value === undefined ? null : value }
}

function fail(code, message) {
  // DSH's connection RPC client requires every failure to carry a JSON-object `details` field.
  return { ok: false, error: { code: code === 'bad-request' ? 'bad-request' : 'internal', message, details: {} } }
}

/**
 * Register `/api/prtower/<action>` routes consumed by client.js through `connection.rpc.call`.
 * @param {any} ctx
 * @param {import('./tower.js').PrTowerService} service
 */
export function registerPrTowerRpc(ctx, service) {
  const connection = typeof ctx.get === 'function' ? ctx.get('connection') : ctx.connection
  const fetchService = connection && connection.fetch
  if (!fetchService || typeof fetchService.register !== 'function') {
    ctx.logger?.warn?.('dsh-pr-tower: connection.fetch is unavailable; the panel RPC routes are off')
    return false
  }

  const handlers = {
    state: async () => service.getSnapshot(),
    refreshRepos: async () => service.refreshRepos(),
    catalog: async () => service.getCatalog(),
    workspaces: async () => {
      const registry = service.service('workspaceRegistry')
      if (!registry || typeof registry.list !== 'function') return []
      return registry.list().map(workspace => {
        const workspacePath = typeof service.workspaceDirectory === 'function'
          ? service.workspaceDirectory(workspace)
          : (typeof workspace.path === 'string' ? workspace.path : '')
        return {
          id: workspace.id,
          title: workspace.title || workspacePath,
          path: workspacePath,
          status: 'ok',
          sessionCount: Array.isArray(workspace.sessionIds) ? workspace.sessionIds.length : 0,
        }
      })
    },
    saveSettings: async (payload) => {
      const patch = payload && typeof payload.patch === 'object' && payload.patch !== null ? payload.patch : payload
      return service.saveSettings(patch)
    },
    addWatch: async (payload) => service.addWatch(payload),
    updateWatch: async (payload) => service.updateWatch(payload.id, payload.patch),
    removeWatch: async (payload) => service.removeWatch(payload.id),
    pollNow: async () => service.pollAll(),
    cancelTask: async (payload) => service.cancelTask(payload.id),
    retryTask: async (payload) => service.retryTask(payload.id),
    mergeFixPr: async (payload) => service.mergeFixPr(payload.id),
  }

  const disposers = []
  for (const [action, handler] of Object.entries(handlers)) {
    const endpoint = action
    const dispose = fetchService.register({
      path: `/api/prtower/${endpoint}`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async request => {
        let rpcId = 'invalid-request'
        let payload = {}
        try {
          const body = await request.json()
          if (typeof body?.rpcId === 'string') rpcId = body.rpcId
          const raw = body?.payload
          if (raw !== undefined && raw !== null && typeof raw === 'object') {
            payload = raw.args !== undefined && raw.args !== null && typeof raw.args === 'object' ? raw.args : raw
          } else if (body?.args !== undefined && body.args !== null && typeof body.args === 'object') {
            payload = body.args
          }
        } catch {
          return Response.json({ type: 'server-response', rpcId, result: fail('bad-request', '请求体不是合法 JSON') })
        }
        try {
          if (service.ready) await service.ready
          const value = await handler(payload)
          return Response.json({ type: 'server-response', rpcId, result: ok(value) })
        } catch (error) {
          const code = error && error.code === 'PRTOWER_BAD_REQUEST' ? 'bad-request' : 'internal'
          const message = error && typeof error.message === 'string' ? error.message : '内部错误'
          if (code === 'internal') ctx.logger?.warn?.(`dsh-pr-tower: /api/prtower/${endpoint} failed: ${message}`)
          return Response.json({ type: 'server-response', rpcId, result: fail(code, message) })
        }
      },
    })
    if (typeof dispose === 'function') disposers.push(dispose)
  }
  const cleanup = () => {
    for (const dispose of disposers) {
      try { dispose() } catch { /* unload best effort */ }
    }
  }
  if (typeof ctx.effect === 'function') ctx.effect(() => cleanup, 'dsh-pr-tower: rpc routes')
  return true
}
