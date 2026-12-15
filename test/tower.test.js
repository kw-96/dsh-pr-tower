import test from 'node:test'
import assert from 'node:assert/strict'
import { PrTowerService, extractLastAssistantText, makeUserMessage } from '../src/host/tower.js'
import { createFakeEnv, emitAssistant, waitFor } from './helpers/fake-env.js'

async function setup(options = {}) {
  const env = await createFakeEnv()
  const service = new PrTowerService(env.ctx, {
    stateDir: env.stateDir, github: env.gh, git: env.git, now: env.now, manualLoop: true, ...options,
  })
  await service.init()
  return { env, service }
}

async function addWatch(service, env, extra = {}) {
  return service.addWatch({ repo: 'kw-96/demo', workspacePath: env.repoDir, ...extra })
}

function addPr(env, extra = {}) {
  env.gh.setPull('kw-96/demo', {
    number: 8, title: 'fix: cache invalidation', merged: true,
    mergedAt: '2026-12-15T12:01:00Z', mergeCommitSha: 'a'.repeat(40),
    labels: [], ...extra,
  })
}

async function startTask(service, env) {
  await service.startQueued()
  const task = await waitFor(() => {
    const task = Object.values(service.store.snapshot().tasks)[0]
    return task && task.currentSessionId ? task : null
  }, 2000, 'task session')
  await waitFor(() => !service.runtime.activeStarts.has(task.id), 2000, 'task start to settle')
  return service.store.snapshot().tasks[task.id]
}

test('extractLastAssistantText and makeUserMessage are defensive and self-contained', () => {
  const events = [
    { type: 'assistant/message', data: { message: { content: [{ type: 'reasoning', text: 'hidden' }, { type: 'text', text: 'hello' }, { type: 'text', text: 'world' }] } } },
    { type: 'assistant/attempt', data: {} },
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '' }] } } },
  ]
  assert.equal(extractLastAssistantText(events), 'hello\nworld')
  assert.equal(extractLastAssistantText([events[0]]), 'hello\nworld')
  assert.equal(extractLastAssistantText(null), '')
  const message = makeUserMessage('hi')
  assert.equal(message.role, 'user')
  assert.equal(message.content[0].text, 'hi')
  assert.equal(message.source.kind, 'user')
  assert.equal(typeof message.id, 'string')
})

test('polls a merged PR once, starts one isolated Session with chosen model/reasoning, drives rounds to DONE', async () => {
  const { env, service } = await setup()
  try {
    await service.saveSettings({ provider: 'deepseek-official', model: 'deepseek-reasoner', reasoningEffort: 'high', maxRounds: 50 })
    await addWatch(service, env)
    addPr(env)
    const first = await service.pollAll()
    assert.equal(first.watches, 1)
    assert.equal(first.newTasks, 1)
    assert.equal(first.skippedPullRequests, 0)
    const second = await service.pollAll()
    assert.equal(second.newTasks, 0, 'idempotent on the same merged PR')

    const task = await startTask(service, env)
    assert.equal(task.status, 'running')
    assert.equal(task.roundsUsed, 1)
    assert.equal(env.agents.created.length, 1)
    const created = env.agents.created[0]
    assert.deepEqual(created.agentOptions, { provider: 'deepseek-official', model: 'deepseek-reasoner', reasoningEffort: 'high' })
    assert.equal(created.meta.cwd, env.repoDir)
    assert.equal(created.meta.agentPreset, 'standard')
    assert.equal(created.agent.mountedPreset, 'standard')
    assert.equal(created.agent.permissionPreset, 'danger-full-access')
    assert.equal(created.agent.approvalPolicy, 'never')
    assert.equal(created.agent.session.header.workdir, task.worktreePath)
    assert.equal(task.fixBranch, 'pr-tower/fix-8-aaaaaaa')
    assert.ok(env.git.calls.some(([name, input]) => name === 'ensureWorktree' && input.mergeSha === 'a'.repeat(40) && input.branch === 'pr-tower/fix-8-aaaaaaa'))
    const workspace = env.workspaces.list()[0]
    assert.deepEqual(workspace.attached, [created.sessionId])
    assert.equal(env.titles[0].title, 'PR 防护塔 · demo#8')
    assert.equal(created.agent.followups.length, 1)
    const prompt = created.agent.followups[0].content[0].text
    assert.ok(prompt.includes('kw-96/demo'))
    assert.ok(prompt.includes('PR_TOWER_STATUS'))
    assert.ok(prompt.includes('Draft PR'))
    assert.ok(prompt.includes('不可信数据'))

    // Round 1 -> CONTINUE triggers round 2 in the same session.
    const agent = created.agent
    emitAssistant(agent, '进度：已定位根因。\nPR_TOWER_STATUS: CONTINUE\nPR_TOWER_SUMMARY: 已定位根因')
    await service.reconcileAll()
    assert.equal(agent.followups.length, 2)
    let current = service.store.snapshot().tasks[task.id]
    assert.equal(current.roundsUsed, 2)
    assert.equal(current.currentSessionId, created.sessionId)
    assert.ok(agent.followups[1].content[0].text.includes('第 2/50 轮'))
    // Idle reconcile without new events must not spam followups.
    await service.reconcileAll()
    assert.equal(agent.followups.length, 2)

    // Round 2 -> DONE finishes the task.
    emitAssistant(agent, '已修复并运行测试。\nPR_TOWER_STATUS: DONE\nPR_TOWER_SUMMARY: 已修复并通过 12 个测试\nPR_TOWER_FIX_PR: https://github.com/kw-96/demo/pull/99')
    await service.reconcileAll()
    current = service.store.snapshot().tasks[task.id]
    assert.equal(current.status, 'done')
    assert.equal(current.summary, '已修复并通过 12 个测试')
    assert.equal(current.fixPrUrl, 'https://github.com/kw-96/demo/pull/99')
    assert.equal(agent.followups.length, 2)
    assert.deepEqual(await service.cancelTask(task.id), { cancelled: false })
  } finally {
    await service.stop()
    await env.cleanup()
  }
})

test('review mode forces read-only permission and poll skips self-created PRs, labels, branch mismatch and unmerged PRs', async () => {
  const { env, service } = await setup()
  try {
    await service.saveSettings({ mode: 'review', reviewPermissionPreset: 'read-only' })
    await addWatch(service, env, { branch: 'main' })
    const base = { merged: true, mergedAt: '2026-12-15T12:05:00Z', mergeCommitSha: 'a'.repeat(40), baseBranch: 'main' }
    addPr(env, { number: 1, ...base, headBranch: 'pr-tower/fix-1-aaaaaaa' })
    addPr(env, { number: 2, ...base, title: '[PR Tower] auto fix' })
    addPr(env, { number: 3, ...base, labels: ['pr-tower:skip'] })
    addPr(env, { number: 4, ...base, baseBranch: 'develop', mergeCommitSha: 'b'.repeat(40) })
    addPr(env, { number: 5, ...base, merged: false, mergedAt: null, mergeCommitSha: 'c'.repeat(40) })
    addPr(env, { number: 6, ...base, mergedAt: '2026-12-15T11:00:00Z', mergeCommitSha: 'd'.repeat(40) })
    addPr(env, { number: 7, ...base, title: 'real merged PR', mergeCommitSha: 'e'.repeat(40) })
    const result = await service.pollAll()
    assert.equal(result.newTasks, 1)
    assert.equal(result.skippedPullRequests, 6)
    const task = await startTask(service, env)
    assert.equal(task.number, 7)
    assert.equal(task.mode, 'review')
    assert.equal(env.agents.created[0].agent.permissionPreset, 'read-only')
    const prompt = env.agents.created[0].agent.followups[0].content[0].text
    assert.ok(prompt.includes('仅审查（read-only，禁止修改任何文件、分支或远端）'))
    assert.ok(prompt.includes('禁止 git commit/push'))
    // Dismissed PRs stay ignored on subsequent polls.
    const again = await service.pollAll()
    assert.equal(again.newTasks, 0)
    assert.equal(again.skippedPullRequests, 0)
  } finally {
    await service.stop()
    await env.cleanup()
  }
})

test('reaching the round limit creates a successor Session in the same worktree; exhausting handoffs blocks for a human', async () => {
  const { env, service } = await setup()
  try {
    await service.saveSettings({ maxRounds: 2, maxHandoffs: 1 })
    await addWatch(service, env)
    addPr(env)
    await service.pollAll()
    let task = await startTask(service, env)
    const worktree = task.worktreePath
    const firstSession = task.currentSessionId
    const firstAgent = env.agents.created[0].agent

    emitAssistant(firstAgent, '第 1 轮完成部分工作。\nPR_TOWER_STATUS: CONTINUE\nPR_TOWER_SUMMARY: 完成第一步')
    await service.reconcileAll()
    assert.equal(service.store.snapshot().tasks[task.id].roundsUsed, 2)

    emitAssistant(firstAgent, [
      '第 2 轮完成。',
      'PR_TOWER_HANDOFF_BEGIN',
      '已修改 src/cache.js 并添加回归测试；尚未运行全量测试；下一步运行 e2e 并创建 Draft PR。',
      'PR_TOWER_HANDOFF_END',
      'PR_TOWER_STATUS: CONTINUE',
      'PR_TOWER_SUMMARY: 完成核心修复，剩余 e2e',
    ].join('\n'))
    await service.reconcileAll()
    task = service.store.snapshot().tasks[task.id]
    assert.equal(task.handoffCount, 1)
    assert.equal(task.sessionIds.length, 2)
    assert.notEqual(task.currentSessionId, firstSession)
    assert.equal(task.previousSessionIds[0], firstSession)
    assert.equal(task.roundsUsed, 1)
    assert.equal(task.phase, 'running')
    assert.equal(env.agents.created.length, 2)
    const second = env.agents.created[1]
    assert.equal(second.meta.cwd, env.repoDir)
    assert.equal(second.agent.session.header.workdir, worktree, 'successor stays in the same worktree')
    assert.equal(second.agent.permissionPreset, 'danger-full-access')
    const secondPrompt = second.agent.followups[0].content[0].text
    assert.ok(secondPrompt.includes('接力会话'))
    assert.ok(secondPrompt.includes('已修改 src/cache.js 并添加回归测试'))
    assert.ok(secondPrompt.includes('deadbee fix finding'), 'real git log digest is included')
    assert.ok(secondPrompt.includes('第 1/2 轮'))
    assert.equal(env.git.calls.filter(([name]) => name === 'ensureWorktree').length, 1, 'worktree is reused, not recreated')

    emitAssistant(second.agent, '继续中。\nPR_TOWER_STATUS: CONTINUE\nPR_TOWER_SUMMARY: 第 1 轮')
    await service.reconcileAll()
    assert.equal(service.store.snapshot().tasks[task.id].roundsUsed, 2)

    emitAssistant(second.agent, '还没完成。\nPR_TOWER_STATUS: CONTINUE\nPR_TOWER_SUMMARY: 仍然未完成')
    await service.reconcileAll()
    task = service.store.snapshot().tasks[task.id]
    assert.equal(task.status, 'blocked')
    assert.match(task.summary, /最大接力次数/)
    assert.equal(env.agents.created.length, 2, 'no third Session beyond maxHandoffs')
  } finally {
    await service.stop()
    await env.cleanup()
  }
})

test('a missing status marker triggers continuation and is flagged explicitly', async () => {
  const { env, service } = await setup()
  try {
    await service.saveSettings({ maxRounds: 5 })
    await addWatch(service, env)
    addPr(env)
    await service.pollAll()
    const task = await startTask(service, env)
    const agent = env.agents.created[0].agent
    emitAssistant(agent, '我做了一些工作但没有按协议输出。')
    await service.reconcileAll()
    assert.equal(agent.followups.length, 2)
    assert.ok(agent.followups[1].content[0].text.includes('没有找到规定的 PR_TOWER_STATUS'))
    assert.equal(service.store.snapshot().tasks[task.id].roundsUsed, 2)
    emitAssistant(agent, '无法继续，需要写权限。\nPR_TOWER_STATUS: BLOCKED\nPR_TOWER_SUMMARY: 缺凭据')
    await service.reconcileAll()
    const done = service.store.snapshot().tasks[task.id]
    assert.equal(done.status, 'blocked')
    assert.equal(done.summary, '缺凭据')
  } finally {
    await service.stop()
    await env.cleanup()
  }
})

test('round timeout cancels the Agent and marks error; retry creates a new Session in the same worktree; cancel works', async () => {
  const { env, service } = await setup()
  try {
    await service.saveSettings({ maxRounds: 5, roundTimeoutMinutes: 1 })
    await addWatch(service, env)
    addPr(env)
    await service.pollAll()
    let task = await startTask(service, env)
    const firstSession = task.currentSessionId
    const firstAgent = env.agents.created[0].agent
    const worktree = task.worktreePath
    env.advance(60 * 1000 + 1)
    await service.reconcileAll()
    task = service.store.snapshot().tasks[task.id]
    assert.equal(task.status, 'error')
    assert.match(task.error, /超过 1 分钟未完成/)
    assert.equal(firstAgent.cancelCalls.length, 1)
    assert.equal(firstAgent.cancelCalls[0].kind, 'hook')

    assert.deepEqual(await service.retryTask(task.id), { retried: true })
    task = service.store.snapshot().tasks[task.id]
    assert.equal(task.status, 'queued')
    assert.equal(task.pendingKind, 'retry')
    assert.equal(task.retryCount, 1)
    await service.startQueued()
    await waitFor(() => {
      const t = service.store.snapshot().tasks[task.id]
      return t.currentSessionId && t.currentSessionId !== firstSession && env.agents.created.length === 2 ? t : null
    }, 2000, 'retry session')
    task = service.store.snapshot().tasks[task.id]
    assert.equal(task.status, 'running')
    assert.equal(task.roundsUsed, 1)
    assert.equal(task.worktreePath, worktree)
    assert.equal(env.agents.created[1].agent.session.header.workdir, task.worktreePath)
    const retryPrompt = env.agents.created[1].agent.followups[0].content[0].text
    assert.ok(retryPrompt.includes('中断或失败'))
    assert.equal(env.git.calls.filter(([name]) => name === 'ensureWorktree').length, 2)

    assert.deepEqual(await service.cancelTask(task.id), { cancelled: true })
    task = service.store.snapshot().tasks[task.id]
    assert.equal(task.status, 'cancelled')
    assert.equal(env.agents.created[1].agent.cancelCalls[0].kind, 'user')
    assert.deepEqual(await service.cancelTask(task.id), { cancelled: false })
    await assert.rejects(service.retryTask('missing-task'), /不存在/)
  } finally {
    await service.stop()
    await env.cleanup()
  }
})

test('a new Host/service instance resumes an interrupted Session, re-applies policy, and continues from persisted events', async () => {
  const { env, service } = await setup()
  try {
    await service.saveSettings({ provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'medium' })
    await addWatch(service, env)
    addPr(env)
    await service.pollAll()
    const task = await startTask(service, env)
    const sessionId = task.currentSessionId
    const firstAgent = env.agents.created[0].agent
    // The Agent went idle with a CONTINUE message, but the Host died before reconciling it.
    emitAssistant(firstAgent, '中断前完成一部分。\nPR_TOWER_STATUS: CONTINUE\nPR_TOWER_SUMMARY: 中断前摘要')
    env.agents.simulateDrop(sessionId)
    await service.stop()

    const restarted = new PrTowerService(env.ctx, {
      stateDir: env.stateDir, github: env.gh, git: env.git, now: env.now, manualLoop: true,
    })
    await restarted.init()
    await restarted.reconcileAll()
    assert.ok(env.resumed.includes(sessionId), 'the old Session was resumed')
    const resumedAgent = env.agents.get(sessionId)
    assert.ok(resumedAgent, 'resumed Agent is live')
    assert.equal(resumedAgent.permissionPreset, 'danger-full-access')
    assert.equal(resumedAgent.approvalPolicy, 'never')
    assert.equal(resumedAgent.session.header.workdir, task.worktreePath)
    const updated = restarted.store.snapshot().tasks[task.id]
    assert.equal(updated.roundsUsed, 2)
    assert.equal(updated.currentSessionId, sessionId, 'resume keeps the same Session')
    assert.equal(resumedAgent.followups.length, 1)
    assert.ok(resumedAgent.followups[0].content[0].text.includes('第 2/50 轮'))
    await restarted.stop()
  } finally {
    await env.cleanup()
  }
})

test('catalog, workspaces, settings validation, watch updates/removal and repo refresh work over the service API', async () => {
  const { env, service } = await setup()
  try {
    const catalog = await service.getCatalog()
    assert.equal(catalog.groups.length, 1)
    assert.equal(catalog.defaultModel.model, 'deepseek-flash')
    assert.equal(catalog.permissionPresets.length, 3)
    assert.equal(catalog.agentPresets.length, 2)
    const repos = await service.refreshRepos()
    assert.equal(repos.items.length, 1)
    assert.equal(repos.error, null)
    const watch = await addWatch(service, env)
    await assert.rejects(addWatch(service, env), /已在监控列表/)
    await assert.rejects(service.addWatch({ repo: 'kw-96/demo', workspacePath: '/does/not/exist/anywhere' }), /目录不存在/)
    await assert.rejects(service.addWatch({ repo: 'bad' }), /owner\/name/)
    await service.updateWatch(watch.id, { enabled: false, branch: 'main' })
    let snap = service.getSnapshot()
    assert.equal(snap.watches[0].enabled, false)
    assert.equal(snap.watches[0].branch, 'main')
    await service.removeWatch(watch.id)
    snap = service.getSnapshot()
    assert.equal(snap.watches.length, 0)
    await assert.rejects(service.removeWatch('missing'), /不存在/)
    await assert.rejects(service.saveSettings({ maxRounds: 0 }), /maxRounds/)
    await assert.rejects(service.saveSettings({ provider: 'only-provider' }), /provider 与 model/)
    const saved = await service.saveSettings({ maxRounds: 50, mode: 'review-fix' })
    assert.equal(saved.maxRounds, 50)
    const ws = service.service('workspaceRegistry').list()[0]
    assert.equal((await service.getCatalog()).defaultModel.provider, 'deepseek-official')
    assert.ok(ws)
  } finally {
    await service.stop()
    await env.cleanup()
  }
})

test('tasks snapshot their round and handoff budgets at creation, and the catalog falls back to the live LLM registry', async () => {
  const { env, service } = await setup()
  try {
    await service.saveSettings({ maxRounds: 3, maxHandoffs: 1 })
    await addWatch(service, env)
    addPr(env)
    await service.pollAll()
    await service.saveSettings({ maxRounds: 9, maxHandoffs: 5 })
    const task = await startTask(service, env)
    assert.equal(task.maxRounds, 3)
    assert.equal(task.maxHandoffs, 1)
    const prompt = env.agents.created[0].agent.followups[0].content[0].text
    assert.ok(prompt.includes('轮次上限是 3 轮'))
    assert.equal(service.getSnapshot().tasks.find(item => item.id === task.id).maxRounds, 3)

    // Real Web compositions without modelController expose the LLM registry directly.
    delete env.services.modelController
    env.services.llm = {
      listProviders: () => [{ id: 'deepseek-official', name: 'DeepSeek API' }],
      listModels: async () => [{ id: 'deepseek-flash', name: 'DeepSeek Flash' }],
      resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'low', name: 'Low' }], defaultEffort: 'low' } }),
    }
    const catalog = await service.getCatalog()
    assert.equal(catalog.groups.length, 1)
    assert.equal(catalog.groups[0].models[0].id, 'deepseek-flash')
    assert.deepEqual(catalog.groups[0].models[0].reasoning.efforts, [{ id: 'low', name: 'Low' }])
  } finally {
    await service.stop()
    await env.cleanup()
  }
})
