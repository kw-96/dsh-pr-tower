import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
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
    assert.equal(env.agents.get(created.sessionId), undefined, 'completed Agent is disposed')
    assert.ok(env.agents.sessions.has(created.sessionId), 'persisted Session remains available for resume')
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
    assert.equal(task.fixBranch, null)
    assert.equal(env.agents.created[0].agent.permissionPreset, 'read-only')
    const reviewWorktreeCall = env.git.calls.find(([name]) => name === 'ensureWorktree')
    assert.equal(reviewWorktreeCall[1].branch, null, 'review tasks use a detached worktree without creating a branch')
    const prompt = env.agents.created[0].agent.followups[0].content[0].text
    assert.ok(prompt.includes('仅审查（read-only，禁止修改任何文件、分支或远端）'))
    assert.ok(prompt.includes('禁止 git commit/push'))
    assert.ok(prompt.includes('detached HEAD'))
    assert.ok(!prompt.includes('任务分支：'))
    await assert.rejects(service.saveSettings({ reviewPermissionPreset: 'danger-full-access' }), /仅审查模式强制使用 read-only/)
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
    assert.equal(env.agents.get(firstSession), undefined, 'old Agent is disposed after handoff')
    assert.ok(env.agents.get(task.currentSessionId), 'successor Agent is live')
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
    assert.equal(env.agents.get(task.currentSessionId), undefined, 'blocked task Agent is disposed')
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
    assert.equal(env.agents.get(firstSession), undefined, 'failed Agent is disposed')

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
    assert.equal(env.agents.get(task.sessionIds[1]), undefined, 'cancelled Agent is disposed')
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
    assert.equal(env.agents.get(sessionId), undefined, 'stopping the service releases its Agent handles')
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
    await assert.rejects(service.addWatch({ repo: 'kw-96/other', workspacePath: '/does/not/exist/anywhere' }), /目录不存在/)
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

test('a task left running without a Session (Host crash during preparation) is requeued and completed', async () => {
  const { env, service } = await setup()
  try {
    await addWatch(service, env)
    addPr(env, { number: 21, mergeCommitSha: '2'.repeat(40) })
    await service.pollAll()
    const taskId = Object.keys(service.store.snapshot().tasks)[0]
    await service.store.mutate(draft => {
      const task = draft.tasks[taskId]
      task.status = 'running'
      task.phase = 'preparing'
      task.currentSessionId = null
      task.startedAt = new Date(env.now()).toISOString()
    })
    await service.reconcileAll()
    let task = service.store.snapshot().tasks[taskId]
    assert.equal(task.status, 'queued')
    assert.equal(task.phase, 'queued')
    assert.equal(task.startedAt, null)
    task = await startTask(service, env)
    assert.equal(task.status, 'running')
    assert.ok(task.currentSessionId)
    const agent = env.agents.created[0].agent
    emitAssistant(agent, '继续并完成。\nPR_TOWER_STATUS: DONE\nPR_TOWER_SUMMARY: 恢复后完成')
    await service.reconcileAll()
    assert.equal(service.store.snapshot().tasks[taskId].status, 'done')
  } finally {
    await service.stop()
    await env.cleanup()
  }
})

test('cancelling a task while its Session is being resumed prevents follow-up work and disposes the resumed Agent', async () => {
  const { env, service } = await setup()
  try {
    await addWatch(service, env)
    addPr(env, { number: 22, mergeCommitSha: '3'.repeat(40) })
    await service.pollAll()
    const task = await startTask(service, env)
    const sessionId = task.currentSessionId
    const originalAgent = env.agents.get(sessionId)
    emitAssistant(originalAgent, '中断前。\nPR_TOWER_STATUS: CONTINUE\nPR_TOWER_SUMMARY: 之前一輪')
    env.agents.simulateDrop(sessionId)

    const originalResume = env.agents.resume.bind(env.agents)
    let releaseResume = null
    let markStarted
    const started = new Promise(resolve => { markStarted = resolve })
    let resumedAgent = null
    env.agents.resume = async options => {
      markStarted()
      await new Promise(resolve => { releaseResume = resolve })
      const handle = await originalResume(options)
      resumedAgent = handle.agent
      return handle
    }
    const reconciling = service.reconcileTask(task.id)
    await started
    const cancelled = await service.cancelTask(task.id)
    assert.deepEqual(cancelled, { cancelled: true })
    releaseResume()
    await reconciling
    assert.equal(service.store.snapshot().tasks[task.id].status, 'cancelled')
    assert.ok(env.resumed.includes(sessionId), 'resume was in flight during cancellation')
    assert.ok(resumedAgent, 'resumed Agent was created')
    assert.equal(resumedAgent.followups.length, 0, 'no continuation may be sent to a cancelled task')
    assert.equal(env.agents.get(sessionId), undefined, 'late resumed Agent is disposed')
  } finally {
    env.agents.resume = env.agents.resume.bind(env.agents)
    await service.stop()
    await env.cleanup()
  }
})

test('execution settings are snapshotted on the task and used for its Session and later resume', async () => {
  const { env, service } = await setup()
  try {
    await service.saveSettings({
      mode: 'review-fix', provider: 'deepseek-official', model: 'deepseek-reasoner', reasoningEffort: 'high',
      agentPreset: 'reviewer', permissionPreset: 'workspace-write', reviewPermissionPreset: 'read-only',
      autoApprove: true, roundTimeoutMinutes: 15, maxRounds: 3, maxHandoffs: 1,
    })
    await addWatch(service, env)
    addPr(env, { number: 23, mergeCommitSha: '4'.repeat(40) })
    await service.pollAll()
    // Change every execution-related global setting before the queued task starts.
    await service.saveSettings({
      provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'low', agentPreset: 'standard',
      permissionPreset: 'read-only', autoApprove: false, roundTimeoutMinutes: 1, maxRounds: 9, maxHandoffs: 5,
    })
    const task = await startTask(service, env)
    const created = env.agents.created[0]
    assert.deepEqual(created.agentOptions, { provider: 'deepseek-official', model: 'deepseek-reasoner', reasoningEffort: 'high' })
    assert.equal(created.meta.agentPreset, 'reviewer')
    assert.equal(created.agent.permissionPreset, 'workspace-write')
    assert.equal(created.agent.approvalPolicy, 'never')
    assert.ok(created.agent.followups[0].content[0].text.includes('轮次上限是 3 轮'))

    emitAssistant(created.agent, '继续。\nPR_TOWER_STATUS: CONTINUE\nPR_TOWER_SUMMARY: 阶段一')
    env.agents.simulateDrop(task.currentSessionId)
    await service.reconcileAll()
    const resumedAgent = env.agents.get(task.currentSessionId)
    assert.ok(resumedAgent)
    assert.deepEqual(resumedAgent.options, { provider: 'deepseek-official', model: 'deepseek-reasoner', reasoningEffort: 'high' })
    assert.equal(resumedAgent.mountedPreset, 'reviewer')
    assert.equal(resumedAgent.permissionPreset, 'workspace-write')
    assert.equal(resumedAgent.approvalPolicy, 'never')
    // The timeout still comes from the task snapshot (15 minutes), not the later global value of 1 minute.
    env.advance(2 * 60 * 1000)
    await service.reconcileAll()
    assert.equal(service.store.snapshot().tasks[task.id].status, 'running')
  } finally {
    await service.stop()
    await env.cleanup()
  }
})

test('status parsing ignores assistant messages from earlier rounds when the current round has no new reply', async () => {
  const { env, service } = await setup()
  try {
    await service.saveSettings({ maxRounds: 5 })
    await addWatch(service, env)
    addPr(env, { number: 24, mergeCommitSha: '5'.repeat(40) })
    await service.pollAll()
    const task = await startTask(service, env)
    const agent = env.agents.created[0].agent
    emitAssistant(agent, '第一轮报告。\nPR_TOWER_STATUS: CONTINUE\nPR_TOWER_SUMMARY: 旧摘要不应复用')
    await service.reconcileAll()
    assert.equal(agent.followups.length, 2)
    // Round 2 ends without producing any new assistant text (for example an interrupted/empty turn).
    agent.session.events.push({ type: 'turn/end', data: { turn: 2, reason: { kind: 'interrupted' } } })
    agent.status = 'idle'
    await service.reconcileAll()
    assert.equal(agent.followups.length, 3)
    const thirdPrompt = agent.followups[2].content[0].text
    assert.ok(thirdPrompt.includes('没有找到规定的 PR_TOWER_STATUS'))
    assert.equal(thirdPrompt.includes('旧摘要不应复用'), false)
    assert.equal(service.store.snapshot().tasks[task.id].roundsUsed, 3)
  } finally {
    await service.stop()
    await env.cleanup()
  }
})

test('direct polls advance the scheduler clock and disabled or watch-less settings do not trigger polling', async () => {
  const { env, service } = await setup()
  try {
    let pollCalls = 0
    const realPollAll = service.pollAll.bind(service)
    service.pollAll = async () => { pollCalls += 1; return { watches: 0, newTasks: 0, skippedPullRequests: 0, errors: [] } }
    service.options.manualLoop = false // exercise requestPollIfActive without starting the timer loop

    await service.saveSettings({ enabled: false })
    assert.equal(pollCalls, 0)
    await service.saveSettings({ enabled: true })
    assert.equal(pollCalls, 0, 'no enabled watch yet')
    const watch = await addWatch(service, env)
    assert.equal(pollCalls, 1, 'adding the first watch starts one poll')
    await service.updateWatch(watch.id, { enabled: false })
    assert.equal(pollCalls, 1, 'disabling a watch does not poll')
    await service.updateWatch(watch.id, { enabled: true })
    assert.equal(pollCalls, 2, 'enabling a watch starts one poll')

    service.pollAll = realPollAll
    service.runtime.lastPollAttempt = null
    await service.pollAll()
    const lastAttempt = service.runtime.lastPollAttempt
    assert.ok(Number.isFinite(lastAttempt) && lastAttempt > 0, 'pollAll advances lastPollAttempt')
    const callsAfterPoll = env.gh.calls.length
    await service.tick()
    assert.equal(env.gh.calls.length, callsAfterPoll, 'an immediate tick does not poll again')
  } finally {
    await service.stop()
    await env.cleanup()
  }
})

test('addWatch rejects duplicates and non-Git directories before creating any DSH workspace', async () => {
  const { env, service } = await setup()
  try {
    await addWatch(service, env)
    const workspacesBefore = env.workspaces.list().length
    const otherDir = path.join(env.root, 'other-repo')
    await mkdir(otherDir)
    await assert.rejects(addWatch(service, env, { workspacePath: otherDir }), /已在监控列表/)
    assert.equal(env.workspaces.list().length, workspacesBefore, 'duplicate rejected before workspace creation')
    assert.equal(env.workspaces.list().some(w => w.path === path.resolve(otherDir)), false)

    const notGit = path.join(env.root, 'not-a-git-repo')
    await mkdir(notGit)
    const originalTopLevel = env.git.topLevel.bind(env.git)
    env.git.topLevel = async dir => {
      if (dir === path.resolve(notGit) || dir === notGit) throw new Error('not a git repository')
      return originalTopLevel(dir)
    }
    await assert.rejects(service.addWatch({ repo: 'kw-96/another', workspacePath: notGit }), /不是可用的 Git 仓库/)
    assert.equal(env.workspaces.list().length, workspacesBefore, 'non-Git directory rejected before workspace creation')
    env.git.topLevel = originalTopLevel
  } finally {
    await service.stop()
    await env.cleanup()
  }
})

test('mergeFixPr marks a Draft fix PR ready, merges the inspected head commit, and records merged state', async () => {
  const { env, service } = await setup()
  try {
    await addWatch(service, env)
    addPr(env, { number: 30, mergeCommitSha: 'a'.repeat(40) })
    await service.pollAll()
    let task = await startTask(service, env)
    env.gh.setPull('kw-96/demo', {
      number: 31, title: '[PR Tower] fix demo', headBranch: 'pr-tower/fix-30-aaaaaaa', merged: false,
      mergedAt: null, mergeCommitSha: null, headSha: 'd'.repeat(40), draft: true, state: 'open',
    })
    emitAssistant(env.agents.created[0].agent, '已修复并创建 PR。\nPR_TOWER_STATUS: DONE\nPR_TOWER_SUMMARY: 修复完成\nPR_TOWER_FIX_PR: https://github.com/kw-96/demo/pull/31')
    await service.reconcileAll()
    task = service.store.snapshot().tasks[task.id]
    assert.equal(task.status, 'done')
    assert.equal(task.fixPrUrl, 'https://github.com/kw-96/demo/pull/31')
    assert.equal(task.fixPrMergedAt, null)

    const callsBefore = env.gh.calls.length
    const result = await service.mergeFixPr(task.id)
    assert.deepEqual(result, { merged: true, alreadyMerged: false, mergedAt: '2026-12-15T12:30:00.000Z' })
    const mergeCalls = env.gh.calls.slice(callsBefore).map(([name, repo, number, sha]) => ({ name, repo, number, sha }))
    assert.ok(mergeCalls.some(call => call.name === 'ready' && call.repo === 'kw-96/demo' && call.number === 31))
    assert.ok(mergeCalls.some(call => call.name === 'merge' && call.repo === 'kw-96/demo' && call.number === 31 && call.sha === 'd'.repeat(40)))
    assert.ok(mergeCalls.findIndex(call => call.name === 'ready') < mergeCalls.findIndex(call => call.name === 'merge'))
    const pr = env.gh.prs.get('kw-96/demo#31')
    assert.equal(pr.merged, true)
    assert.equal(pr.draft, false)
    const completed = service.store.snapshot().tasks[task.id]
    assert.equal(completed.status, 'done')
    assert.equal(completed.fixPrMergedAt, '2026-12-15T12:30:00.000Z')
    assert.equal(completed.fixPrMergeCommitSha, 'e'.repeat(40))
    assert.equal(service.getSnapshot().tasks.find(item => item.id === task.id).fixPrMergedAt, '2026-12-15T12:30:00.000Z')

    const callsAfterMerge = env.gh.calls.length
    const again = await service.mergeFixPr(task.id)
    assert.equal(again.merged, true)
    assert.equal(again.alreadyMerged, true)
    assert.equal(env.gh.calls.length, callsAfterMerge, 'already merged task does not call gh again')
  } finally {
    await service.stop()
    await env.cleanup()
  }
})

test('mergeFixPr validates task state and fix PR state, skips ready for a non-draft PR, and accepts externally merged PRs', async () => {
  const { env, service } = await setup()
  try {
    await addWatch(service, env)
    addPr(env, { number: 32, mergeCommitSha: 'b'.repeat(40) })
    await service.pollAll()
    let task = await startTask(service, env)
    env.gh.setPull('kw-96/demo', {
      number: 33, title: '[PR Tower] fix 32', headBranch: 'pr-tower/fix-32-bbbbbbb', merged: false,
      mergedAt: null, mergeCommitSha: null, headSha: 'e'.repeat(40), draft: false, state: 'open',
    })
    emitAssistant(env.agents.created[0].agent, '完成。\nPR_TOWER_STATUS: DONE\nPR_TOWER_SUMMARY: 完成\nPR_TOWER_FIX_PR: https://github.com/kw-96/demo/pull/33')
    await service.reconcileAll()
    task = service.store.snapshot().tasks[task.id]

    // A non-Draft open PR merges without calling gh pr ready.
    const before = env.gh.calls.length
    const merged = await service.mergeFixPr(task.id)
    assert.equal(merged.merged, true)
    const calls = env.gh.calls.slice(before).map(([name]) => name)
    assert.equal(calls.includes('ready'), false)
    assert.ok(calls.includes('merge'))

    // A closed fix PR is refused without trying to merge.
    await service.store.mutate(draft => {
      draft.tasks[task.id].fixPrUrl = 'https://github.com/kw-96/demo/pull/34'
      draft.tasks[task.id].fixPrMergedAt = null
    })
    env.gh.setPull('kw-96/demo', {
      number: 34, title: '[PR Tower] closed', headBranch: 'pr-tower/fix-32-closed', merged: false, mergedAt: null,
      mergeCommitSha: null, headSha: 'f'.repeat(40), draft: true, state: 'closed',
    })
    const callsBeforeClosed = env.gh.calls.length
    await assert.rejects(service.mergeFixPr(task.id), /closed|无法合并/)
    assert.ok(env.gh.calls.slice(callsBeforeClosed).every(([name]) => name !== 'merge' && name !== 'ready'))
    assert.equal(service.store.snapshot().tasks[task.id].fixPrState, 'closed')

    // A PR URL outside the watched repository is rejected before any gh call.
    await service.store.mutate(draft => { draft.tasks[task.id].fixPrUrl = 'https://github.com/other/repo/pull/1' })
    await assert.rejects(service.mergeFixPr(task.id), /不属于当前任务/)
    // No fix PR / wrong task status.
    await service.store.mutate(draft => { draft.tasks[task.id].fixPrUrl = null })
    await assert.rejects(service.mergeFixPr(task.id), /没有修复 PR/)
    await service.store.mutate(draft => { draft.tasks[task.id].fixPrUrl = 'https://github.com/kw-96/demo/pull/33'; draft.tasks[task.id].status = 'running' })
    await assert.rejects(service.mergeFixPr(task.id), /只有已完成的修复任务/)

    // If the PR was already merged externally, the task records it without another merge call.
    env.gh.setPull('kw-96/demo', {
      number: 35, title: '[PR Tower] already merged', headBranch: 'pr-tower/fix-32-merged', merged: true,
      mergedAt: '2026-12-15T12:40:00.000Z', mergeCommitSha: '1'.repeat(40), headSha: '2'.repeat(40), draft: false, state: 'closed',
    })
    await service.store.mutate(draft => { draft.tasks[task.id].fixPrUrl = 'https://github.com/kw-96/demo/pull/35'; draft.tasks[task.id].status = 'done'; draft.tasks[task.id].fixPrMergedAt = null })
    const callsBeforeExternal = env.gh.calls.length
    const external = await service.mergeFixPr(task.id)
    assert.equal(external.merged, true)
    assert.equal(external.alreadyMerged, true)
    assert.ok(env.gh.calls.slice(callsBeforeExternal).every(([name]) => name !== 'merge' && name !== 'ready'))
    assert.equal(service.store.snapshot().tasks[task.id].fixPrMergedAt, '2026-12-15T12:40:00.000Z')
  } finally {
    await service.stop()
    await env.cleanup()
  }
})

test('pollAll syncs fix PR lifecycle so closed PRs hide their merge action and merged PRs record themselves', async () => {
  const { env, service } = await setup()
  try {
    await addWatch(service, env)
    addPr(env, { number: 40, mergeCommitSha: 'c'.repeat(40) })
    await service.pollAll()
    let task = await startTask(service, env)
    env.gh.setPull('kw-96/demo', {
      number: 41, title: '[PR Tower] fix 40', headBranch: 'pr-tower/fix-40-ccccccc', merged: false,
      mergedAt: null, mergeCommitSha: null, headSha: 'd'.repeat(40), draft: true, state: 'open',
    })
    emitAssistant(env.agents.created[0].agent, '完成。\nPR_TOWER_STATUS: DONE\nPR_TOWER_SUMMARY: 完成\nPR_TOWER_FIX_PR: https://github.com/kw-96/demo/pull/41')
    await service.reconcileAll()
    task = service.store.snapshot().tasks[task.id]
    assert.equal(task.fixPrState, null)

    await service.pollAll()
    task = service.store.snapshot().tasks[task.id]
    assert.equal(task.fixPrState, 'open')
    assert.equal(task.fixPrDraft, true)
    assert.equal(task.fixPrMergedAt, null)
    assert.equal(service.getSnapshot().tasks.find(item => item.id === task.id).fixPrState, 'open')

    const pr = env.gh.prs.get('kw-96/demo#41')
    pr.draft = false
    await service.pollAll()
    assert.equal(service.store.snapshot().tasks[task.id].fixPrDraft, false)

    pr.state = 'closed'
    await service.pollAll()
    task = service.store.snapshot().tasks[task.id]
    assert.equal(task.fixPrState, 'closed')
    assert.equal(task.fixPrMergedAt, null)
    assert.equal(task.fixPrDraft, false)
    assert.equal(service.getSnapshot().tasks.find(item => item.id === task.id).fixPrState, 'closed')
    assert.ok(!env.gh.calls.some(([name]) => name === 'merge' || name === 'ready'), 'syncing state never calls merge or ready')

    // A PR merged on GitHub reports state=closed with merged=true; merged must win over closed.
    pr.merged = true
    pr.mergedAt = '2026-12-16T03:00:00.000Z'
    pr.mergeCommitSha = '9'.repeat(40)
    // Re-open the local state so the merged transition is observed by the next sync.
    await service.store.mutate(draft => { draft.tasks[task.id].fixPrState = 'open'; draft.tasks[task.id].fixPrMergedAt = null })
    await service.pollAll()
    task = service.store.snapshot().tasks[task.id]
    assert.equal(task.fixPrState, 'merged')
    assert.equal(task.fixPrMergedAt, '2026-12-16T03:00:00.000Z')
    assert.equal(task.fixPrMergeCommitSha, '9'.repeat(40))
  } finally {
    await service.stop()
    await env.cleanup()
  }
})
