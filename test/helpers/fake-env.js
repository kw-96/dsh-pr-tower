/** Test doubles for the DSH services PR Tower talks to. No real Host, GitHub, Git, or model is touched. */

import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

class FakeWorkspace {
  constructor(env, id, dir, title, v3 = false) {
    this.env = env
    this.id = id
    this.directory = path.resolve(dir)
    this.title = title || path.basename(this.directory)
    this.v3 = v3
    if (v3) this.defaultEnvironmentId = `env-${id}`
    else this.path = this.directory
    this.sessionIds = []
    this.attached = []
    this.detached = []
  }

  async attachSession(sessionId) {
    const saved = this.env.agents.sessions.get(sessionId)
    const session = saved ? saved.session : this.env.agents.get(sessionId)?.session
    if (!session) throw new Error(`attach: session ${sessionId} missing`)
    if (!this.v3 && session.header.cwd !== this.path) throw new Error(`attach: cwd ${session.header.cwd} does not resolve to ${this.path}`)
    this.sessionIds = [sessionId, ...this.sessionIds.filter(id => id !== sessionId)]
    this.attached.push(sessionId)
  }

  async detachSession(sessionId) {
    this.sessionIds = this.sessionIds.filter(id => id !== sessionId)
    this.detached.push(sessionId)
  }
}

class FakeWorkspaceRegistry {
  constructor(env, options = {}) {
    this.env = env
    this.v3 = options.workspaceV3 === true
    this.byId = new Map()
    this.byPath = new Map()
    this.next = 1
    if (this.v3) {
      this.environments = {
        mainDirectory: id => {
          const workspace = [...this.byId.values()].find(item => item.defaultEnvironmentId === id)
          if (!workspace) throw new Error(`unknown environment ${id}`)
          return workspace.directory
        },
      }
    }
  }

  async create(dir, title) {
    const key = path.resolve(dir)
    if (this.byPath.has(key)) return this.byPath.get(key)
    const workspace = new FakeWorkspace(this.env, `ws-${this.next++}`, key, title, this.v3)
    this.byPath.set(key, workspace)
    this.byId.set(workspace.id, workspace)
    return workspace
  }

  get(id) { return this.byId.get(id) }
  list() { return [...this.byId.values()] }
}

class FakeAgent {
  constructor(env, id, session, options) {
    this.env = env
    this.id = id
    this.session = session
    this.options = options || {}
    this.status = 'idle'
    this.followups = []
    this.cancelCalls = []
    this.mountedPreset = null
    this.permissionPreset = null
    this.approvalPolicy = null
  }

  followup(message) {
    this.followups.push(message)
    this.session.events.push({ type: 'user/message', data: { message } })
    this.status = 'running'
    this.env.sessionEvents.push({ agentId: this.id, type: 'followup', text: message.content?.[0]?.text || '' })
  }

  cancel(cause) {
    this.cancelCalls.push(cause)
    this.status = 'idle'
  }

  inject(message) { this.followups.push(message) }
  steer(message) { this.followups.push(message) }
}

class FakeAgents {
  constructor(env) {
    this.env = env
    this.agents = new Map()
    this.sessions = new Map()
    this.created = []
  }

  async create(options) {
    if (this.agents.has(options.sessionId)) throw new Error('duplicate session')
    if (this.env.onBeforeCreate) await this.env.onBeforeCreate(options)
    const session = {
      id: options.sessionId,
      header: { cwd: options.meta?.cwd, agentPreset: options.meta?.agentPreset },
      events: [],
      title: null,
      snapshotEvents() { return this.events },
    }
    const agentCtx = { mounted: null }
    if (typeof options.setup === 'function') await options.setup(agentCtx)
    const agent = new FakeAgent(this.env, options.sessionId, session, options.agentOptions)
    agent.mountedPreset = agentCtx.mounted
    this.agents.set(session.id, agent)
    this.sessions.set(session.id, { session, agentOptions: options.agentOptions, meta: options.meta })
    this.created.push({ sessionId: session.id, agentOptions: options.agentOptions, meta: options.meta, agent })
    return {
      agent,
      dispose: async () => { this.agents.delete(session.id) },
    }
  }

  get(id) { return this.agents.get(id) }
  list() { return [...this.agents.values()] }

  simulateDrop(id) {
    // Mimic a Host restart: the Agent is no longer live, the durable Session remains.
    this.agents.delete(id)
  }

  async resume(options) {
    const saved = this.sessions.get(options.resumeSessionId)
    if (!saved) throw new Error(`session ${options.resumeSessionId} was not found`)
    const agentCtx = { mounted: null }
    if (typeof options.setup === 'function') await options.setup(agentCtx)
    const agent = new FakeAgent(this.env, options.resumeSessionId, saved.session, options.agentOptions)
    agent.mountedPreset = agentCtx.mounted
    this.agents.set(agent.id, agent)
    this.env.resumed.push(agent.id)
    return { agent, dispose: async () => { this.agents.delete(agent.id) } }
  }
}

class FakeGh {
  constructor() {
    this.command = 'gh'
    this.prs = new Map()
    this.listReposResult = [
      { fullName: 'kw-96/demo', description: 'demo repo', private: false, archived: false, url: 'https://github.com/kw-96/demo', language: 'TypeScript', updatedAt: '2026-12-15T12:00:00Z' },
    ]
    this.failSearch = null
    this.failGet = null
    this.auth = { ready: true, version: 'gh test 2.100.0', message: null }
    this.calls = []
    this.failMerge = null
  }

  setPull(repo, pr) {
    const entry = { repo, author: 'tester', labels: [], headBranch: 'feature/x', baseBranch: 'main', baseSha: 'b'.repeat(40), headSha: 'c'.repeat(40), mergeCommitSha: 'a'.repeat(40), merged: true, ...pr }
    if (entry.state === undefined) entry.state = entry.merged ? 'merged' : 'open'
    if (entry.draft === undefined) entry.draft = false
    this.prs.set(`${repo}#${pr.number}`, entry)
  }

  async version() { return this.auth.version || 'gh test' }
  async authStatus() { return this.auth }
  async currentLogin() { return 'kw-96' }
  async listRepos() { return this.listReposResult }
  async searchMergedPullRequests(repo, sinceDate) {
    this.calls.push(['search', repo, sinceDate])
    if (this.failSearch) throw this.failSearch
    return [...this.prs.values()].filter(pr => repo === pr.repo || pr.repo === undefined).map(pr => ({ number: pr.number, title: pr.title || '', url: pr.url || `https://github.com/${pr.repo}/pull/${pr.number}` }))
  }
  async getPullRequest(repo, number) {
    this.calls.push(['get', repo, number])
    if (this.failGet) throw this.failGet
    const pr = this.prs.get(`${repo}#${number}`)
    if (!pr) throw new Error(`missing PR ${repo}#${number}`)
    const state = pr.state || (pr.merged ? 'merged' : 'open')
    const draft = pr.draft === true
    const mergeableState = pr.mergeableState !== undefined ? pr.mergeableState : (draft ? 'draft' : (state === 'open' ? 'clean' : 'dirty'))
    const mergeable = pr.mergeable !== undefined ? pr.mergeable : (mergeableState === 'clean' || mergeableState === 'unstable')
    return { ...pr, state, draft, mergeable, mergeableState, headRepo: pr.headRepo === undefined ? repo : pr.headRepo, url: pr.url || `https://github.com/${pr.repo}/pull/${pr.number}` }
  }
  async markReady(repo, number) {
    this.calls.push(['ready', repo, number])
    const pr = this.prs.get(`${repo}#${number}`)
    if (!pr) throw new Error(`missing PR ${repo}#${number}`)
    if (!pr.draft) throw new Error('Pull request is already ready for review')
    pr.draft = false
    return ''
  }
  async mergePullRequest(repo, number, matchHeadSha) {
    this.calls.push(['merge', repo, number, matchHeadSha])
    const pr = this.prs.get(`${repo}#${number}`)
    if (!pr) throw new Error(`missing PR ${repo}#${number}`)
    if (pr.merged) throw new Error('Pull request is already merged')
    if (pr.state && pr.state !== 'open') throw new Error(`Pull request is ${pr.state}`)
    if (pr.draft) throw new Error('Pull Request is still a draft')
    if (matchHeadSha && pr.headSha !== matchHeadSha) throw new Error('Head commit did not match')
    if (this.failMerge) throw this.failMerge
    pr.merged = true
    pr.state = 'merged'
    pr.draft = false
    pr.mergedAt = '2026-12-15T12:30:00.000Z'
    pr.mergeCommitSha = 'e'.repeat(40)
    return ''
  }
}

class FakeGit {
  constructor() {
    this.calls = []
    this.digestValue = { status: ' M src/a.js', commits: 'deadbee fix finding', diffStat: '1 file changed, 2 insertions(+), 1 deletion(-)' }
    this.cleanupCalls = []
    this.cleanupResult = null
    this.cleanupError = null
    this.cleanupHandler = null
  }
  async topLevel(dir) { this.calls.push(['topLevel', dir]); return dir }
  async ensureWorktree(input) { this.calls.push(['ensureWorktree', input]); return { created: true, path: input.path, branch: input.branch, head: input.mergeSha } }
  async digest(worktreePath, baseSha) { this.calls.push(['digest', worktreePath, baseSha]); return this.digestValue }
  async cleanupMergedWorktree(input) {
    this.calls.push(['cleanupMergedWorktree', input])
    this.cleanupCalls.push(input)
    if (this.cleanupHandler) return this.cleanupHandler(input)
    if (this.cleanupError) throw this.cleanupError
    if (this.cleanupResult) return { ...this.cleanupResult }
    return { cleaned: true, removedWorktree: true, deletedLocalBranch: true, deletedRemoteBranch: true, head: input.expectedHead || 'a'.repeat(40) }
  }
}

/** @param {{ root?: string }} [options] */
export async function createFakeEnv(options = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'prtower-test-'))
  const stateDir = path.join(root, 'state')
  const repoDir = path.join(root, 'repo')
  await mkdir(repoDir, { recursive: true })

  const env = {
    root,
    stateDir,
    repoDir,
    nowMs: Date.parse('2026-12-15T12:00:00.000Z'),
    logs: { info: [], warn: [] },
    sessionEvents: [],
    resumed: [],
    agentPresets: [],
    permissionPresets: [],
    approvalPolicies: [],
    workspaceSelections: [],
    titles: [],
    onBeforeCreate: null,
  }
  env.now = () => env.nowMs
  env.advance = ms => { env.nowMs += ms }
  env.cleanup = async () => { await rm(root, { recursive: true, force: true }) }

  env.agents = new FakeAgents(env)
  env.gh = new FakeGh()
  env.git = new FakeGit()
  env.workspaces = new FakeWorkspaceRegistry(env, options)
  env.presets = {
    async resolve(id) {
      if (id === 'missing') throw new Error(`unknown agent preset ${id}`)
      return { id }
    },
    async acquireScope(id) {
      return { [Symbol.asyncDispose]: async () => {} }
    },
    async mount(agentCtx, id) { agentCtx.mounted = id },
    async list() { return [{ id: 'standard', name: 'Standard' }, { id: 'reviewer', name: 'Reviewer' }] },
  }
  env.permissions = {
    resolve(name) {
      if (!['read-only', 'workspace-write', 'danger-full-access'].includes(name)) throw new Error(`unknown permission preset ${name}`)
      return { name }
    },
    set(session, name) {
      env.permissionPresets.push({ sessionId: session.id, name })
      const agent = env.agents.get(session.id) || [...env.agents.agents.values()].find(a => a.session === session)
      if (agent) agent.permissionPreset = name
    },
    catalog() {
      return {
        defaultPreset: 'workspace-write',
        options: [
          { value: 'read-only', name: 'Read only' },
          { value: 'workspace-write', name: 'Workspace write' },
          { value: 'danger-full-access', name: 'Full access' },
        ],
      }
    },
  }
  env.approval = {
    setPolicy(agent, policy) { env.approvalPolicies.push({ agentId: agent.id, policy }); agent.approvalPolicy = policy },
  }
  env.workingDirectory = {
    async set(agent, dir) {
      env.workspaceSelections.push({ agentId: agent.id, dir })
      agent.session.header.currentCwd = dir
      agent.session.header.workdir = dir
    },
  }
  env.debug = {
    rename(session, title) {
      const normalized = String(title).replace(/\s+/gu, ' ').trim().slice(0, 120)
      env.titles.push({ sessionId: session.id, title: normalized })
      return { title: normalized }
    },
    get(session) {
      const latest = [...env.titles].reverse().find(entry => entry.sessionId === session.id)
      return latest ? { title: latest.title } : undefined
    },
  }
  env.modelController = {
    async catalog() {
      return {
        default: { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'medium' },
        groups: [{
          id: 'deepseek-official',
          name: 'DeepSeek',
          models: [
            { id: 'deepseek-flash', name: 'DeepSeek Flash', reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' }], defaultEffort: 'medium' } },
            { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner', reasoning: { efforts: [{ id: 'high', name: 'High' }] } },
          ],
        }],
      }
    },
  }
  env.agentDefault = { currentSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'medium' }) }

  const services = {
    agents: env.agents,
    workspaceRegistry: env.workspaces,
    agentPresets: env.presets,
    permissionPresets: env.permissions,
    approval: env.approval,
    workingDirectory: env.workingDirectory,
    sessionTitle: env.debug,
    modelController: env.modelController,
    agentDefaultModel: env.agentDefault,
  }
  env.services = services
  env.ctx = {
    get(name) { return services[name] },
    logger: {
      info(message) { env.logs.info.push(String(message)) },
      warn(message) { env.logs.warn.push(String(message)) },
    },
    effect() {},
    inject() {},
  }
  return env
}

/** Append a finalized assistant message and mark the agent idle. */
export function emitAssistant(agent, text) {
  agent.session.events.push({
    type: 'assistant/message',
    data: { message: { role: 'assistant', content: [{ type: 'text', text }] } },
  })
  agent.status = 'idle'
}

/** Wait until fn() returns truthy (or reject after timeout). */
export async function waitFor(fn, timeoutMs = 2000, label = 'condition') {
  const started = Date.now()
  for (;;) {
    const value = await fn()
    if (value) return value
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`)
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}
