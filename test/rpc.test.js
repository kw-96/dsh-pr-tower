import test from 'node:test'
import assert from 'node:assert/strict'
import { registerPrTowerRpc } from '../src/host/rpc.js'

function fakeContext() {
  const routes = []
  const effects = []
  const logs = []
  const connection = {
    fetch: {
      register(route) {
        routes.push(route)
        return () => { route.disposed = true }
      },
    },
  }
  const ctx = {
    get(name) { return name === 'connection' ? connection : undefined },
    effect(fn) { effects.push(fn()) },
    logger: { warn(message) { logs.push(String(message)) } },
  }
  return { ctx, routes, effects, logs }
}

function fakeService(overrides = {}) {
  return {
    ready: Promise.resolve(),
    getSnapshot: () => ({ ok: 1 }),
    refreshRepos: async () => ({ items: [] }),
    getCatalog: async () => ({ groups: [] }),
    service: name => name === 'workspaceRegistry' ? { list: () => [{ id: 'w1', title: 'Demo', path: '/demo', sessionIds: [] }] } : undefined,
    saveSettings: async patch => patch,
    addWatch: async payload => ({ id: 'watch-1', ...payload }),
    updateWatch: async (id, patch) => ({ id, ...patch }),
    removeWatch: async id => ({ removed: Boolean(id) }),
    pollAll: async () => ({ watches: 0, newTasks: 0 }),
    cancelTask: async id => ({ cancelled: Boolean(id) }),
    retryTask: async id => ({ retried: Boolean(id) }),
    mergeFixPr: async id => ({ merged: Boolean(id) }),
    ...overrides,
  }
}

async function post(route, payload) {
  const request = new Request('http://127.0.0.1/api/prtower/' + route.path.split('/').pop(), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ rpcId: 'rpc-1', payload }),
  })
  const response = await route.fetch(request)
  return response.json()
}

test('registers every /api/prtower route behind the connection fetch service', () => {
  const { ctx, routes, effects } = fakeContext()
  const registered = registerPrTowerRpc(ctx, fakeService())
  assert.equal(registered, true)
  const paths = routes.map(route => route.path).sort()
  assert.deepEqual(paths, [
    '/api/prtower/addWatch', '/api/prtower/cancelTask', '/api/prtower/catalog', '/api/prtower/mergeFixPr', '/api/prtower/pollNow',
    '/api/prtower/refreshRepos', '/api/prtower/removeWatch', '/api/prtower/retryTask', '/api/prtower/saveSettings',
    '/api/prtower/state', '/api/prtower/updateWatch', '/api/prtower/workspaces',
  ])
  for (const route of routes) {
    assert.deepEqual(route.methods, ['POST'])
    assert.equal(route.requestBody, 'buffered')
  }
  for (const effect of effects) if (typeof effect === 'function') effect()
  assert.ok(routes.every(route => route.disposed === true))
})

test('wraps responses in the DSH server-response envelope and forwards payloads', async () => {
  const seen = []
  const service = fakeService({
    saveSettings: async patch => { seen.push(patch); return { saved: patch } },
    addWatch: async payload => { seen.push(payload); return { watch: payload.repo } },
  })
  const { ctx, routes } = fakeContext()
  registerPrTowerRpc(ctx, service)
  const route = name => routes.find(item => item.path === `/api/prtower/${name}`)

  const state = await post(route('state'), {})
  assert.deepEqual(state, { type: 'server-response', rpcId: 'rpc-1', result: { ok: true, value: { ok: 1 } } })

  const saved = await post(route('saveSettings'), { patch: { maxRounds: 50 } })
  assert.equal(saved.result.ok, true)
  assert.deepEqual(seen[0], { maxRounds: 50 })

  const added = await post(route('addWatch'), { args: { repo: 'kw-96/demo', workspacePath: '/demo' } })
  assert.equal(added.result.value.watch, 'kw-96/demo')
  assert.deepEqual(seen[1], { repo: 'kw-96/demo', workspacePath: '/demo' })

  const workspaces = await post(route('workspaces'), {})
  assert.deepEqual(workspaces.result.value, [{ id: 'w1', title: 'Demo', path: '/demo', status: 'ok', sessionCount: 0 }])
})

test('turns thrown errors and malformed JSON into visible RPC failures', async () => {
  const { ctx, routes, logs } = fakeContext()
  registerPrTowerRpc(ctx, fakeService({
    addWatch: async () => { const error = new Error('duplicate watch'); error.code = 'PRTOWER_DUPLICATE_WATCH'; throw error },
  }))
  const route = routes.find(item => item.path === '/api/prtower/addWatch')
  const failed = await post(route, { repo: 'kw-96/demo' })
  assert.equal(failed.type, 'server-response')
  assert.equal(failed.result.ok, false)
  assert.equal(failed.result.error.message, 'duplicate watch')
  assert.equal(typeof failed.result.error.details, 'object')
  assert.deepEqual(failed.result.error.details, {})
  assert.ok(logs.some(line => line.includes('duplicate watch')))

  const badRequest = await route.fetch(new Request('http://127.0.0.1/api/prtower/addWatch', { method: 'POST', body: '{bad' }))
  const bad = await badRequest.json()
  assert.equal(bad.result.ok, false)
  assert.equal(bad.result.error.code, 'bad-request')
  assert.deepEqual(bad.result.error.details, {})
})

test('reports false without connection.fetch and has no side effects', () => {
  const ctx = { get: () => undefined, logger: { warn() {} } }
  assert.equal(registerPrTowerRpc(ctx, fakeService()), false)
})

test('workspaces RPC resolves the default environment when DSH 0.4 Workspace.path is absent', async () => {
  const workspace = { id: 'w2', title: 'Env Demo', defaultEnvironmentId: 'env-x', sessionIds: ['s1', 's2'] }
  const service = fakeService({
    service: name => name === 'workspaceRegistry' ? { list: () => [workspace] } : undefined,
    workspaceDirectory: item => item.defaultEnvironmentId === 'env-x' ? '/env-demo' : '',
  })
  const { ctx, routes } = fakeContext()
  registerPrTowerRpc(ctx, service)
  const route = routes.find(item => item.path === '/api/prtower/workspaces')
  const result = await post(route, {})
  assert.deepEqual(result.result.value, [{ id: 'w2', title: 'Env Demo', path: '/env-demo', status: 'ok', sessionCount: 2 }])
})
