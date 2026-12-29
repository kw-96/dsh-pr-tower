import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, symlink, unlink } from 'node:fs/promises'
import path from 'node:path'
import { PrTowerService, extractLastAssistantText, makeUserMessage } from '../src/host/tower.js'
import { createFakeEnv, emitAssistant, waitFor } from './helpers/fake-env.js'

async function setup(options = {}) {
  const env = await createFakeEnv(options)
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
    assert.equal(env.titles[0].title, 'PR 防护塔 · repo · 会话 1')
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

test('round timeout cancels the Agent and marks error; retry reuses the shared workspace Session in the same worktree; cancel works', async () => {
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
      return t.currentSessionId === firstSession && t.status === 'running' && env.agents.get(firstSession) ? t : null
    }, 2000, 'retry session')
    task = service.store.snapshot().tasks[task.id]
    assert.equal(task.status, 'running')
    assert.equal(task.currentSessionId, firstSession, 'retry reuses the active workspace Session')
    assert.equal(task.roundsUsed, 2, 'cumulative shared-session round count increases')
    assert.deepEqual(task.sessionIds, [firstSession], 'reused Session is not duplicated in sessionIds')
    assert.equal(task.worktreePath, worktree)
    assert.equal(env.agents.created.length, 1, 'no new DSH Session is created for retry')
    const retryAgent = env.agents.get(firstSession)
    assert.equal(retryAgent.session.header.workdir, task.worktreePath)
    const retryPrompt = retryAgent.followups[0].content[0].text
    assert.ok(retryPrompt.includes('中断或失败'))
    assert.ok(retryPrompt.includes('同一 DSH 工作区共享会话'))
    assert.ok(retryPrompt.includes('第 2/5 轮'))
    assert.ok(retryPrompt.includes('共享会话说明'))
    assert.ok(retryPrompt.includes('其他 PR'))
    assert.equal(env.git.calls.filter(([name]) => name === 'ensureWorktree').length, 2)

    assert.deepEqual(await service.cancelTask(task.id), { cancelled: true })
    task = service.store.snapshot().tasks[task.id]
    assert.equal(task.status, 'cancelled')
    assert.equal(retryAgent.cancelCalls[0].kind, 'user')
    assert.equal(env.agents.get(firstSession), undefined, 'cancelled Agent is disposed')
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

test('autoMergeFixPr merges a completed fix PR automatically, records state, and never merges it twice', async () => {
  const { env, service } = await setup()
  try {
    await service.saveSettings({ autoMergeFixPr: true })
    await addWatch(service, env)
    addPr(env, { number: 50, mergeCommitSha: 'a'.repeat(40) })
    await service.pollAll()
    let task = await startTask(service, env)
    env.gh.setPull('kw-96/demo', {
      number: 51, title: '[PR Tower] fix 50', headBranch: task.fixBranch, baseBranch: 'main',
      merged: false, mergedAt: null, mergeCommitSha: null, headSha: 'd'.repeat(40), draft: true, state: 'open',
    })
    emitAssistant(env.agents.created[0].agent, '已修复并创建 PR。\nPR_TOWER_STATUS: DONE\nPR_TOWER_SUMMARY: 修复完成\nPR_TOWER_FIX_PR: https://github.com/kw-96/demo/pull/51')
    await service.reconcileAll()
    await service.kickAutoMerge()

    task = service.store.snapshot().tasks[task.id]
    assert.equal(task.status, 'done')
    assert.equal(task.autoMergeRequestedAt, '2026-12-15T12:00:00.000Z')
    assert.equal(task.autoMergeAttempts, 1)
    assert.equal(task.autoMergeError, null)
    assert.equal(task.fixPrMergedAt, '2026-12-15T12:30:00.000Z')
    assert.equal(task.fixPrMergeCommitSha, 'e'.repeat(40))
    assert.equal(task.fixPrState, 'merged')
    const calls = env.gh.calls.map(([name, repo, number, sha]) => ({ name, repo, number, sha }))
    const readyIndex = calls.findIndex(call => call.name === 'ready' && call.repo === 'kw-96/demo' && call.number === 51)
    const mergeIndex = calls.findIndex(call => call.name === 'merge' && call.repo === 'kw-96/demo' && call.number === 51 && call.sha === 'd'.repeat(40))
    assert.ok(readyIndex >= 0, 'Draft fix PR is marked ready automatically')
    assert.ok(mergeIndex > readyIndex, 'merge runs after ready and pins the inspected head')
    assert.equal(env.gh.prs.get('kw-96/demo#51').merged, true)
    const publicTask = service.getSnapshot().tasks.find(item => item.id === task.id)
    assert.equal(publicTask.autoMergeAttempts, 1)
    assert.equal(publicTask.autoMergeError, null)
    assert.equal(publicTask.fixPrMerging, false)

    await service.reconcileAll()
    await service.pollAll()
    assert.equal(env.gh.calls.filter(([name]) => name === 'merge').length, 1, 'merged task is not merged again')
    assert.equal(service.store.snapshot().tasks[task.id].autoMergeAttempts, 1)
  } finally {
    await service.stop()
    await env.cleanup()
  }
})

test('autoMergeFixPr does not retroactively merge tasks that completed while the switch was off', async () => {
  const { env, service } = await setup()
  try {
    await addWatch(service, env)
    addPr(env, { number: 60, mergeCommitSha: 'a'.repeat(40) })
    await service.pollAll()
    let task = await startTask(service, env)
    env.gh.setPull('kw-96/demo', {
      number: 61, title: '[PR Tower] fix 60', headBranch: task.fixBranch, baseBranch: 'main',
      merged: false, mergedAt: null, mergeCommitSha: null, headSha: 'd'.repeat(40), draft: true, state: 'open',
    })
    emitAssistant(env.agents.created[0].agent, '完成。\nPR_TOWER_STATUS: DONE\nPR_TOWER_SUMMARY: 完成\nPR_TOWER_FIX_PR: https://github.com/kw-96/demo/pull/61')
    await service.reconcileAll()
    task = service.store.snapshot().tasks[task.id]
    assert.equal(task.status, 'done')
    assert.equal(task.autoMergeRequestedAt, null)
    assert.equal(task.fixPrMergedAt, null)
    assert.equal(env.gh.calls.some(([name]) => name === 'merge' || name === 'ready'), false)

    await service.saveSettings({ autoMergeFixPr: true })
    await service.kickAutoMerge({ retryFailed: true })
    await service.reconcileAll()
    await service.pollAll()
    task = service.store.snapshot().tasks[task.id]
    assert.equal(task.autoMergeRequestedAt, null)
    assert.equal(task.fixPrMergedAt, null)
    assert.equal(env.gh.prs.get('kw-96/demo#61').merged, false)
    assert.equal(env.gh.calls.some(([name]) => name === 'merge' || name === 'ready'), false)
  } finally {
    await service.stop()
    await env.cleanup()
  }
})

test('autoMergeFixPr records failures, retries on later polls, and stops while the switch is off', async () => {
  const { env, service } = await setup()
  try {
    await service.saveSettings({ autoMergeFixPr: true })
    await addWatch(service, env)
    addPr(env, { number: 70, mergeCommitSha: 'a'.repeat(40) })
    await service.pollAll()
    let task = await startTask(service, env)
    env.gh.setPull('kw-96/demo', {
      number: 71, title: '[PR Tower] fix 70', headBranch: task.fixBranch, baseBranch: 'main',
      merged: false, mergedAt: null, mergeCommitSha: null, headSha: 'd'.repeat(40), draft: true, state: 'open',
    })
    env.gh.failMerge = new Error('Required status check "ci" is expected')
    emitAssistant(env.agents.created[0].agent, '完成。\nPR_TOWER_STATUS: DONE\nPR_TOWER_SUMMARY: 完成\nPR_TOWER_FIX_PR: https://github.com/kw-96/demo/pull/71')
    await service.reconcileAll()
    await service.kickAutoMerge()
    task = service.store.snapshot().tasks[task.id]
    assert.equal(task.status, 'done')
    assert.equal(task.fixPrMergedAt, null)
    assert.match(task.autoMergeError, /分支保护|必需检查|必需审核/)
    assert.equal(task.autoMergeErrorCode, 'PRTOWER_PR_BLOCKED')
    assert.equal(task.autoMergeTerminal, false)
    assert.equal(task.autoMergeAttempts, 1)
    assert.equal(task.fixPrState, 'open')
    assert.equal(task.fixPrDraft, false)
    assert.equal(env.gh.calls.filter(([name]) => name === 'merge').length, 1)

    await service.saveSettings({ autoMergeFixPr: false })
    env.gh.failMerge = null
    await service.pollAll()
    await service.reconcileAll()
    task = service.store.snapshot().tasks[task.id]
    assert.equal(task.fixPrMergedAt, null)
    assert.equal(task.autoMergeAttempts, 1)
    assert.match(task.autoMergeError, /分支保护|必需检查|必需审核/)
    assert.equal(env.gh.calls.filter(([name]) => name === 'merge').length, 1, 'switch off prevents automatic retries')

    await service.saveSettings({ autoMergeFixPr: true })
    await service.kickAutoMerge({ retryFailed: true })
    task = service.store.snapshot().tasks[task.id]
    assert.equal(task.fixPrMergedAt, '2026-12-15T12:30:00.000Z')
    assert.equal(task.fixPrState, 'merged')
    assert.equal(task.autoMergeError, null)
    assert.equal(task.autoMergeAttempts, 2)
    assert.equal(env.gh.calls.filter(([name]) => name === 'merge').length, 2)
  } finally {
    await service.stop()
    await env.cleanup()
  }
})

test('auto merge refuses a fix PR URL that is not from the task fix branch and never touches the PR', async () => {
  const { env, service } = await setup()
  try {
    await service.saveSettings({ autoMergeFixPr: true })
    await addWatch(service, env)
    addPr(env, { number: 80, mergeCommitSha: 'a'.repeat(40) })
    await service.pollAll()
    let task = await startTask(service, env)
    env.gh.setPull('kw-96/demo', {
      number: 81, title: 'feat: unrelated human PR', headBranch: 'someone/else', baseBranch: 'main',
      merged: false, mergedAt: null, mergeCommitSha: null, headSha: 'd'.repeat(40), draft: true, state: 'open',
    })
    emitAssistant(env.agents.created[0].agent, '完成。\nPR_TOWER_STATUS: DONE\nPR_TOWER_SUMMARY: 完成\nPR_TOWER_FIX_PR: https://github.com/kw-96/demo/pull/81')
    await service.reconcileAll()
    await service.kickAutoMerge()
    task = service.store.snapshot().tasks[task.id]
    assert.equal(task.status, 'done')
    assert.equal(task.fixPrMergedAt, null)
    assert.equal(task.autoMergeAttempts, 1)
    assert.match(task.autoMergeError, /源分支.*不一致|拒绝自动合并/)
    const pr = env.gh.prs.get('kw-96/demo#81')
    assert.equal(pr.merged, false)
    assert.equal(pr.draft, true)
    assert.equal(env.gh.calls.some(([name]) => name === 'ready' || name === 'merge'), false)
  } finally {
    await service.stop()
    await env.cleanup()
  }
})

test('review-only tasks are never auto-merged even when they report a fix PR URL', async () => {
  const { env, service } = await setup()
  try {
    await service.saveSettings({ mode: 'review', autoMergeFixPr: true })
    await addWatch(service, env)
    addPr(env, { number: 90, mergeCommitSha: 'a'.repeat(40) })
    await service.pollAll()
    let task = await startTask(service, env)
    env.gh.setPull('kw-96/demo', {
      number: 91, title: '[PR Tower] fix 90', headBranch: 'pr-tower/fix-90-aaaaaaa', baseBranch: 'main',
      merged: false, mergedAt: null, mergeCommitSha: null, headSha: 'd'.repeat(40), draft: true, state: 'open',
    })
    emitAssistant(env.agents.created[0].agent, '完成。\nPR_TOWER_STATUS: DONE\nPR_TOWER_SUMMARY: 完成\nPR_TOWER_FIX_PR: https://github.com/kw-96/demo/pull/91')
    await service.reconcileAll()
    await service.kickAutoMerge()
    task = service.store.snapshot().tasks[task.id]
    assert.equal(task.mode, 'review')
    assert.equal(task.status, 'done')
    assert.equal(task.autoMergeRequestedAt, null)
    assert.equal(task.fixPrMergedAt, null)
    assert.equal(env.gh.calls.some(([name]) => name === 'ready' || name === 'merge'), false)
  } finally {
    await service.stop()
    await env.cleanup()
  }
})

test('a persisted automatic merge request resumes after a Host restart', async () => {
  const { env, service } = await setup()
  let restarted = null
  try {
    await service.saveSettings({ autoMergeFixPr: true })
    await addWatch(service, env)
    addPr(env, { number: 100, mergeCommitSha: 'a'.repeat(40) })
    await service.pollAll()
    let task = await startTask(service, env)
    env.gh.setPull('kw-96/demo', {
      number: 101, title: '[PR Tower] fix 100', headBranch: task.fixBranch, baseBranch: 'main',
      merged: false, mergedAt: null, mergeCommitSha: null, headSha: 'd'.repeat(40), draft: true, state: 'open',
    })
    // Simulate the Host stopping after DONE persisted the auto-merge request but before any merge attempt.
    await service.store.mutate(draft => {
      const current = draft.tasks[task.id]
      current.status = 'done'
      current.phase = 'done'
      current.finishedAt = '2026-12-15T12:00:00.000Z'
      current.fixPrUrl = 'https://github.com/kw-96/demo/pull/101'
      current.autoMergeRequestedAt = '2026-12-15T12:00:00.000Z'
    })
    await service.stop()

    restarted = new PrTowerService(env.ctx, {
      stateDir: env.stateDir, github: env.gh, git: env.git, now: env.now, manualLoop: true,
    })
    await restarted.init()
    await restarted.reconcileAll()
    await restarted.kickAutoMerge()
    task = restarted.store.snapshot().tasks[task.id]
    assert.equal(task.status, 'done')
    assert.equal(task.fixPrMergedAt, '2026-12-15T12:30:00.000Z')
    assert.equal(task.fixPrState, 'merged')
    assert.equal(task.autoMergeAttempts, 1)
    assert.equal(task.autoMergeError, null)
    assert.ok(env.gh.calls.some(([name, repo, number]) => name === 'merge' && repo === 'kw-96/demo' && number === 101))
  } finally {
    if (restarted) await restarted.stop()
    await service.stop()
    await env.cleanup()
  }
})

test('auto merge stops on a closed fix PR, records closed state, and does not keep retrying', async () => {
  const { env, service } = await setup()
  try {
    await service.saveSettings({ autoMergeFixPr: true })
    await addWatch(service, env)
    addPr(env, { number: 110, mergeCommitSha: 'a'.repeat(40) })
    await service.pollAll()
    let task = await startTask(service, env)
    env.gh.setPull('kw-96/demo', {
      number: 111, title: '[PR Tower] fix 110', headBranch: task.fixBranch, baseBranch: 'main',
      merged: false, mergedAt: null, mergeCommitSha: null, headSha: 'd'.repeat(40), draft: true, state: 'closed',
    })
    emitAssistant(env.agents.created[0].agent, '完成。\nPR_TOWER_STATUS: DONE\nPR_TOWER_SUMMARY: 完成\nPR_TOWER_FIX_PR: https://github.com/kw-96/demo/pull/111')
    await service.reconcileAll()
    await service.kickAutoMerge()
    task = service.store.snapshot().tasks[task.id]
    assert.equal(task.status, 'done')
    assert.equal(task.fixPrState, 'closed')
    assert.equal(task.fixPrMergedAt, null)
    assert.equal(task.autoMergeError, null)
    assert.equal(task.autoMergeAttempts, 1)
    assert.equal(env.gh.calls.some(([name]) => name === 'ready' || name === 'merge'), false)

    await service.pollAll()
    await service.reconcileAll()
    task = service.store.snapshot().tasks[task.id]
    assert.equal(task.autoMergeAttempts, 1)
    assert.equal(env.gh.calls.some(([name]) => name === 'ready' || name === 'merge'), false)
  } finally {
    await service.stop()
    await env.cleanup()
  }
})

test('auto merge rejects a fork PR with the same branch name as terminal and does not retry it', async () => {
  const { env, service } = await setup()
  try {
    await service.saveSettings({ autoMergeFixPr: true })
    await addWatch(service, env)
    addPr(env, { number: 120, mergeCommitSha: 'a'.repeat(40) })
    await service.pollAll()
    let task = await startTask(service, env)
    env.gh.setPull('kw-96/demo', {
      number: 121, title: '[PR Tower] fork impersonation', headRepo: 'attacker/demo', headBranch: task.fixBranch,
      baseBranch: 'main', merged: false, mergedAt: null, mergeCommitSha: null, headSha: 'd'.repeat(40), draft: true, state: 'open',
    })
    emitAssistant(env.agents.created[0].agent, '完成。\nPR_TOWER_STATUS: DONE\nPR_TOWER_SUMMARY: 完成\nPR_TOWER_FIX_PR: https://github.com/kw-96/demo/pull/121')
    await service.reconcileAll()
    await service.kickAutoMerge()
    task = service.store.snapshot().tasks[task.id]
    assert.equal(task.status, 'done')
    assert.equal(task.fixPrMergedAt, null)
    assert.equal(task.autoMergeAttempts, 1)
    assert.equal(task.autoMergeTerminal, true)
    assert.match(task.autoMergeError, /源仓库.*不是当前任务仓库|拒绝自动合并/)
    assert.equal(env.gh.prs.get('kw-96/demo#121').merged, false)
    assert.equal(env.gh.calls.some(([name]) => name === 'ready' || name === 'merge'), false)

    await service.pollAll()
    await service.kickAutoMerge({ retryFailed: true })
    assert.equal(service.store.snapshot().tasks[task.id].autoMergeAttempts, 1, 'fork mismatch is terminal and not auto-retried')
  } finally {
    await service.stop()
    await env.cleanup()
  }
})

test('auto merge requires a non-empty task and PR target branch that both match', async () => {
  const { env, service } = await setup()
  try {
    await service.saveSettings({ autoMergeFixPr: true })
    await addWatch(service, env)
    addPr(env, { number: 130, mergeCommitSha: 'a'.repeat(40) })
    await service.pollAll()
    let task = await startTask(service, env)
    const pr = {
      number: 131, title: '[PR Tower] fix 130', headBranch: task.fixBranch, baseBranch: 'release',
      merged: false, mergedAt: null, mergeCommitSha: null, headSha: 'd'.repeat(40), draft: true, state: 'open',
    }
    env.gh.setPull('kw-96/demo', pr)
    emitAssistant(env.agents.created[0].agent, '完成。\nPR_TOWER_STATUS: DONE\nPR_TOWER_SUMMARY: 完成\nPR_TOWER_FIX_PR: https://github.com/kw-96/demo/pull/131')
    await service.reconcileAll()
    await service.kickAutoMerge()
    task = service.store.snapshot().tasks[task.id]
    assert.equal(task.status, 'done')
    assert.equal(task.autoMergeTerminal, true)
    assert.equal(task.autoMergeAttempts, 1)
    assert.match(task.autoMergeError, /目标分支.*不一致|拒绝自动合并/)
    assert.equal(env.gh.prs.get('kw-96/demo#131').merged, false)
    assert.equal(env.gh.calls.some(([name]) => name === 'ready' || name === 'merge'), false)

    // A PR without a target branch must fail closed too.
    env.gh.prs.get('kw-96/demo#131').baseBranch = ''
    await service.saveSettings({ autoMergeFixPr: false })
    await service.saveSettings({ autoMergeFixPr: true })
    await service.kickAutoMerge({ retryFailed: true })
    task = service.store.snapshot().tasks[task.id]
    assert.equal(task.autoMergeAttempts, 2)
    assert.equal(task.autoMergeTerminal, true)
    assert.match(task.autoMergeError, /目标分支.*不一致|拒绝自动合并/)
    assert.equal(env.gh.prs.get('kw-96/demo#131').merged, false)
    assert.equal(env.gh.calls.some(([name]) => name === 'ready' || name === 'merge'), false)

    // A task without a recorded target branch is rejected before any GitHub call.
    env.gh.prs.get('kw-96/demo#131').baseBranch = 'main'
    await service.saveSettings({ autoMergeFixPr: false })
    await service.store.mutate(draft => { draft.tasks[task.id].baseBranch = '' })
    await service.saveSettings({ autoMergeFixPr: true })
    await service.kickAutoMerge({ retryFailed: true })
    task = service.store.snapshot().tasks[task.id]
    assert.equal(task.autoMergeAttempts, 2)
    assert.equal(task.autoMergeTerminal, true)
    assert.match(task.autoMergeError, /缺少目标分支/)
    assert.equal(env.gh.prs.get('kw-96/demo#131').merged, false)
    assert.equal(env.gh.calls.some(([name]) => name === 'ready' || name === 'merge'), false)
  } finally {
    await service.stop()
    await env.cleanup()
  }
})

test('auto merge runs in the background and does not block the scheduler while GitHub is slow', async () => {
  const { env, service } = await setup()
  let releaseGate = null
  let released = false
  const release = () => {
    if (!released && releaseGate) {
      released = true
      releaseGate()
    }
  }
  try {
    await service.saveSettings({ autoMergeFixPr: true })
    await addWatch(service, env)
    addPr(env, { number: 150, mergeCommitSha: 'a'.repeat(40) })
    addPr(env, { number: 152, mergeCommitSha: 'b'.repeat(40) })
    await service.pollAll()
    await service.startQueued()
    const first = await waitFor(() => Object.values(service.store.snapshot().tasks).find(t => t.status === 'running' && t.currentSessionId), 2000, 'first task')
    await waitFor(() => !service.runtime.activeStarts.has(first.id), 2000, 'first task start to settle')
    const queued = Object.values(service.store.snapshot().tasks).find(t => t.id !== first.id)
    assert.equal(queued.status, 'queued')
    assert.equal(env.agents.created.length, 1)
    env.gh.setPull('kw-96/demo', {
      number: 151, title: '[PR Tower] slow merge', headBranch: first.fixBranch, baseBranch: 'main',
      merged: false, mergedAt: null, mergeCommitSha: null, headSha: 'd'.repeat(40), draft: true, state: 'open',
    })
    const gate = new Promise(resolve => { releaseGate = resolve })
    let enteredGate = false
    const originalGet = env.gh.getPullRequest.bind(env.gh)
    env.gh.getPullRequest = async (repo, number, ...rest) => {
      if (number === 151) {
        enteredGate = true
        await gate
      }
      return originalGet(repo, number, ...rest)
    }
    emitAssistant(env.agents.created[0].agent, '完成。\nPR_TOWER_STATUS: DONE\nPR_TOWER_SUMMARY: 完成\nPR_TOWER_FIX_PR: https://github.com/kw-96/demo/pull/151')
    const reconcileResult = await Promise.race([
      service.reconcileAll().then(() => 'resolved'),
      new Promise(resolve => setTimeout(() => resolve('blocked'), 1000)),
    ])
    assert.equal(reconcileResult, 'resolved', 'reconcileAll does not await slow auto merge I/O')
    await waitFor(() => enteredGate, 2000, 'auto merge to enter the slow GitHub call')
    const tickResult = await Promise.race([
      service.tick().then(() => 'resolved'),
      new Promise(resolve => setTimeout(() => resolve('blocked'), 1000)),
    ])
    assert.equal(tickResult, 'resolved', 'tick does not await slow auto merge I/O')
    const second = await waitFor(() => Object.values(service.store.snapshot().tasks).find(t => t.id === queued.id && t.status === 'running' && t.currentSessionId), 2000, 'queued task to start while the merge is slow')
    assert.equal(second.status, 'running')
    assert.equal(second.currentSessionId, first.currentSessionId, 'second task reuses the workspace shared Session')
    assert.equal(second.roundsUsed, 2)
    assert.equal(env.agents.created.length, 1, 'no second Session is created in the same workspace')
    assert.ok(env.resumed.includes(first.currentSessionId))
    release()
    await service.kickAutoMerge()
    const mergedFirst = service.store.snapshot().tasks[first.id]
    assert.equal(mergedFirst.fixPrMergedAt, '2026-12-15T12:30:00.000Z')
    assert.equal(mergedFirst.fixPrState, 'merged')
  } finally {
    release()
    await service.stop()
    await env.cleanup()
  }
})

test('stop aborts and waits for an in-flight automatic merge before returning', async () => {
  const { env, service } = await setup()
  let releaseGate = null
  let released = false
  const release = () => {
    if (!released && releaseGate) {
      released = true
      releaseGate()
    }
  }
  try {
    await service.saveSettings({ autoMergeFixPr: true })
    await addWatch(service, env)
    addPr(env, { number: 160, mergeCommitSha: 'a'.repeat(40) })
    await service.pollAll()
    const task = await startTask(service, env)
    env.gh.setPull('kw-96/demo', {
      number: 161, title: '[PR Tower] fix 160', headBranch: task.fixBranch, baseBranch: 'main',
      merged: false, mergedAt: null, mergeCommitSha: null, headSha: 'd'.repeat(40), draft: true, state: 'open',
    })
    const gate = new Promise(resolve => { releaseGate = resolve })
    let enteredGate = false
    const originalGet = env.gh.getPullRequest.bind(env.gh)
    env.gh.getPullRequest = async (repo, number, ...rest) => {
      if (number === 161) {
        enteredGate = true
        await gate
      }
      return originalGet(repo, number, ...rest)
    }
    emitAssistant(env.agents.created[0].agent, '完成。\nPR_TOWER_STATUS: DONE\nPR_TOWER_SUMMARY: 完成\nPR_TOWER_FIX_PR: https://github.com/kw-96/demo/pull/161')
    await service.reconcileAll()
    await waitFor(() => enteredGate, 2000, 'slow getPullRequest to start')
    let stopSettled = false
    const stopping = service.stop().then(() => { stopSettled = true })
    await new Promise(resolve => setTimeout(resolve, 60))
    assert.equal(stopSettled, false, 'stop waits for the in-flight auto merge sweep')
    release()
    await stopping
    assert.equal(stopSettled, true)
    assert.equal(env.gh.calls.some(([name]) => name === 'ready' || name === 'merge'), false, 'stop prevents GitHub writes after the in-flight read')
    const after = service.store.snapshot().tasks[task.id]
    assert.equal(after.fixPrMergedAt, null)
    assert.equal(after.autoMergeError, null)
    assert.equal(env.gh.prs.get('kw-96/demo#161').merged, false)
    assert.equal(env.gh.prs.get('kw-96/demo#161').draft, true)
  } finally {
    release()
    await service.stop()
    await env.cleanup()
  }
})

test('turning autoMergeFixPr off during an in-flight merge prevents writes, and re-enabling resumes it', async () => {
  const { env, service } = await setup()
  let releaseGate = null
  let released = false
  const release = () => {
    if (!released && releaseGate) {
      released = true
      releaseGate()
    }
  }
  try {
    await service.saveSettings({ autoMergeFixPr: true })
    await addWatch(service, env)
    addPr(env, { number: 170, mergeCommitSha: 'a'.repeat(40) })
    await service.pollAll()
    const task = await startTask(service, env)
    env.gh.setPull('kw-96/demo', {
      number: 171, title: '[PR Tower] fix 170', headBranch: task.fixBranch, baseBranch: 'main',
      merged: false, mergedAt: null, mergeCommitSha: null, headSha: 'd'.repeat(40), draft: true, state: 'open',
    })
    const gate = new Promise(resolve => { releaseGate = resolve })
    let enteredGate = false
    const originalGet = env.gh.getPullRequest.bind(env.gh)
    env.gh.getPullRequest = async (repo, number, ...rest) => {
      if (number === 171) {
        enteredGate = true
        await gate
      }
      return originalGet(repo, number, ...rest)
    }
    emitAssistant(env.agents.created[0].agent, '完成。\nPR_TOWER_STATUS: DONE\nPR_TOWER_SUMMARY: 完成\nPR_TOWER_FIX_PR: https://github.com/kw-96/demo/pull/171')
    await service.reconcileAll()
    await waitFor(() => enteredGate, 2000, 'slow getPullRequest to start')
    await service.saveSettings({ autoMergeFixPr: false })
    release()
    await service.kickAutoMerge()
    let after = service.store.snapshot().tasks[task.id]
    assert.equal(after.fixPrMergedAt, null)
    assert.equal(after.autoMergeError, null)
    assert.equal(after.autoMergeAttempts, 1)
    assert.equal(env.gh.prs.get('kw-96/demo#171').merged, false)
    assert.equal(env.gh.prs.get('kw-96/demo#171').draft, true)
    assert.equal(env.gh.calls.some(([name]) => name === 'ready' || name === 'merge'), false)

    await service.saveSettings({ autoMergeFixPr: true })
    await service.kickAutoMerge({ retryFailed: true })
    after = service.store.snapshot().tasks[task.id]
    assert.equal(after.fixPrMergedAt, '2026-12-15T12:30:00.000Z')
    assert.equal(after.fixPrState, 'merged')
    assert.equal(after.autoMergeAttempts, 2)
    assert.equal(after.autoMergeError, null)
    assert.equal(env.gh.prs.get('kw-96/demo#171').merged, true)
  } finally {
    release()
    await service.stop()
    await env.cleanup()
  }
})

test('stop aborts slow post-merge confirmation reads instead of blocking shutdown', async () => {
  const { env, service } = await setup()
  try {
    await service.saveSettings({ autoMergeFixPr: true })
    await addWatch(service, env)
    addPr(env, { number: 180, mergeCommitSha: 'a'.repeat(40) })
    await service.pollAll()
    const task = await startTask(service, env)
    env.gh.setPull('kw-96/demo', {
      number: 181, title: '[PR Tower] fix 180', headBranch: task.fixBranch, baseBranch: 'main',
      merged: false, mergedAt: null, mergeCommitSha: null, headSha: 'd'.repeat(40), draft: false, state: 'open',
    })
    let reads = 0
    let enteredConfirmation = false
    const originalGet = env.gh.getPullRequest.bind(env.gh)
    env.gh.getPullRequest = async (repo, number, options = {}) => {
      if (number === 181) {
        reads += 1
        if (reads >= 2) {
          enteredConfirmation = true
          await new Promise((resolve, reject) => {
            const abortError = () => Object.assign(new Error('aborted'), { code: 'GH_ABORTED' })
            if (options.signal?.aborted) { reject(abortError()); return }
            const timer = setTimeout(resolve, 5000)
            options.signal?.addEventListener('abort', () => { clearTimeout(timer); reject(abortError()) }, { once: true })
          })
        }
      }
      return originalGet(repo, number, options)
    }
    emitAssistant(env.agents.created[0].agent, '完成。\nPR_TOWER_STATUS: DONE\nPR_TOWER_SUMMARY: 完成\nPR_TOWER_FIX_PR: https://github.com/kw-96/demo/pull/181')
    await service.reconcileAll()
    await waitFor(() => enteredConfirmation, 2000, 'post-merge confirmation read to start')
    assert.equal(env.gh.prs.get('kw-96/demo#181').merged, true, 'merge command has already been issued')
    let stopSettled = false
    const stopping = service.stop().then(() => { stopSettled = true })
    await waitFor(() => stopSettled, 500, 'stop to abort the slow confirmation read')
    await stopping
    const after = service.store.snapshot().tasks[task.id]
    assert.equal(after.fixPrMergedAt, null, 'aborted confirmation leaves the merged state for a later sync')
    assert.equal(after.autoMergeError, null)
    assert.equal(env.gh.calls.filter(([name]) => name === 'merge').length, 1)
  } finally {
    await service.stop()
    await env.cleanup()
  }
})

test('stop aborts a slow Ready-failure recheck without issuing a merge', async () => {
  const { env, service } = await setup()
  try {
    await service.saveSettings({ autoMergeFixPr: true })
    await addWatch(service, env)
    addPr(env, { number: 190, mergeCommitSha: 'a'.repeat(40) })
    await service.pollAll()
    const task = await startTask(service, env)
    env.gh.setPull('kw-96/demo', {
      number: 191, title: '[PR Tower] fix 190', headBranch: task.fixBranch, baseBranch: 'main',
      merged: false, mergedAt: null, mergeCommitSha: null, headSha: 'd'.repeat(40), draft: true, state: 'open',
    })
    let reads = 0
    let enteredRecheck = false
    const originalGet = env.gh.getPullRequest.bind(env.gh)
    env.gh.getPullRequest = async (repo, number, options = {}) => {
      if (number === 191) {
        reads += 1
        if (reads >= 2) {
          enteredRecheck = true
          await new Promise((resolve, reject) => {
            const abortError = () => Object.assign(new Error('aborted'), { code: 'GH_ABORTED' })
            if (options.signal?.aborted) { reject(abortError()); return }
            const timer = setTimeout(resolve, 5000)
            options.signal?.addEventListener('abort', () => { clearTimeout(timer); reject(abortError()) }, { once: true })
          })
        }
      }
      return originalGet(repo, number, options)
    }
    env.gh.markReady = async (repo, number) => {
      env.gh.calls.push(['ready', repo, number])
      throw new Error('transient ready failure')
    }
    emitAssistant(env.agents.created[0].agent, '完成。\nPR_TOWER_STATUS: DONE\nPR_TOWER_SUMMARY: 完成\nPR_TOWER_FIX_PR: https://github.com/kw-96/demo/pull/191')
    await service.reconcileAll()
    await waitFor(() => enteredRecheck, 2000, 'Ready-failure recheck to start')
    let stopSettled = false
    const stopping = service.stop().then(() => { stopSettled = true })
    await waitFor(() => stopSettled, 500, 'stop to abort the slow recheck')
    await stopping
    const after = service.store.snapshot().tasks[task.id]
    assert.equal(after.fixPrMergedAt, null)
    assert.equal(after.autoMergeError, null)
    assert.equal(env.gh.calls.some(([name]) => name === 'merge'), false)
    assert.equal(env.gh.prs.get('kw-96/demo#191').merged, false)
  } finally {
    await service.stop()
    await env.cleanup()
  }
})

test('manual merge reports a conflict clearly, persists it on the task, and clears it after the PR head changes', async () => {
  const { env, service } = await setup()
  try {
    await addWatch(service, env)
    addPr(env, { number: 300, mergeCommitSha: 'a'.repeat(40) })
    await service.pollAll()
    let task = await startTask(service, env)
    env.gh.setPull('kw-96/demo', {
      number: 301, title: '[PR Tower] fix 300', headBranch: task.fixBranch, baseBranch: 'main',
      merged: false, mergedAt: null, mergeCommitSha: null, headSha: 'd'.repeat(40), draft: false, state: 'open',
      mergeable: false, mergeableState: 'dirty',
    })
    emitAssistant(env.agents.created[0].agent, '完成。\nPR_TOWER_STATUS: DONE\nPR_TOWER_SUMMARY: 完成\nPR_TOWER_FIX_PR: https://github.com/kw-96/demo/pull/301')
    await service.reconcileAll()
    task = service.store.snapshot().tasks[task.id]
    const callsBefore = env.gh.calls.length
    await assert.rejects(service.mergeFixPr(task.id), error => error.code === 'PRTOWER_PR_CONFLICT' && /合并冲突/.test(error.message))
    const mergeAttemptCalls = env.gh.calls.slice(callsBefore).map(([name]) => name)
    assert.equal(mergeAttemptCalls.includes('merge'), false, 'preflight conflict never calls gh pr merge')
    assert.equal(mergeAttemptCalls.includes('ready'), false)
    task = service.store.snapshot().tasks[task.id]
    assert.equal(task.fixPrState, 'open')
    assert.equal(task.fixPrMergedAt, null)
    assert.equal(task.fixPrMergeErrorCode, 'PRTOWER_PR_CONFLICT')
    assert.match(task.fixPrMergeError, /合并冲突/)
    assert.equal(task.fixPrHeadSha, 'd'.repeat(40))
    const publicTask = service.getSnapshot().tasks.find(item => item.id === task.id)
    assert.match(publicTask.fixPrMergeError, /合并冲突/)
    assert.equal(publicTask.fixPrMergeErrorCode, 'PRTOWER_PR_CONFLICT')
    assert.equal(env.gh.prs.get('kw-96/demo#301').merged, false)

    // Pushing a new head after resolving the conflict clears the stale error during state sync.
    const pr = env.gh.prs.get('kw-96/demo#301')
    pr.headSha = 'f'.repeat(40)
    pr.mergeable = true
    pr.mergeableState = 'clean'
    await service.pollAll()
    task = service.store.snapshot().tasks[task.id]
    assert.equal(task.fixPrHeadSha, 'f'.repeat(40))
    assert.equal(task.fixPrMergeError, null)
    assert.equal(task.fixPrMergeErrorCode, null)

    const result = await service.mergeFixPr(task.id)
    assert.equal(result.merged, true)
    task = service.store.snapshot().tasks[task.id]
    assert.equal(task.fixPrMergedAt, '2026-12-15T12:30:00.000Z')
    assert.equal(task.fixPrState, 'merged')
    assert.equal(task.fixPrMergeError, null)
    assert.equal(task.fixPrMergeErrorCode, null)
  } finally {
    await service.stop()
    await env.cleanup()
  }
})

test('manual merge reports behind, blocked, unknown, and still-draft states without calling gh pr merge', async () => {
  const { env, service } = await setup()
  try {
    await addWatch(service, env)
    addPr(env, { number: 330, mergeCommitSha: 'a'.repeat(40) })
    await service.pollAll()
    let task = await startTask(service, env)
    env.gh.setPull('kw-96/demo', {
      number: 331, title: '[PR Tower] fix 330', headBranch: task.fixBranch, baseBranch: 'main',
      merged: false, mergedAt: null, mergeCommitSha: null, headSha: 'd'.repeat(40), draft: false, state: 'open',
      mergeable: true, mergeableState: 'behind',
    })
    emitAssistant(env.agents.created[0].agent, '完成。\nPR_TOWER_STATUS: DONE\nPR_TOWER_SUMMARY: 完成\nPR_TOWER_FIX_PR: https://github.com/kw-96/demo/pull/331')
    await service.reconcileAll()
    const pr = env.gh.prs.get('kw-96/demo#331')
    const expectBlocker = async (mergeableState, mergeable, code, pattern) => {
      pr.mergeableState = mergeableState
      pr.mergeable = mergeable
      await assert.rejects(service.mergeFixPr(task.id), error => error.code === code && pattern.test(error.message))
      const current = service.store.snapshot().tasks[task.id]
      assert.equal(current.fixPrMergeErrorCode, code)
      assert.match(current.fixPrMergeError, pattern)
      assert.equal(current.fixPrMergedAt, null)
    }
    await expectBlocker('behind', false, 'PRTOWER_PR_BEHIND', /保持最新|落后于目标分支/)
    await expectBlocker('blocked', true, 'PRTOWER_PR_BLOCKED', /分支保护|必需检查|必需审核/)
    await expectBlocker('unknown', null, 'PRTOWER_PR_STATE_UNKNOWN', /可合并状态|稍后重试/)
    assert.equal(env.gh.calls.some(([name]) => name === 'merge'), false)

    // Once GitHub reports clean again, stale manual errors disappear during sync.
    pr.mergeableState = 'clean'
    pr.mergeable = true
    await service.pollAll()
    task = service.store.snapshot().tasks[task.id]
    assert.equal(task.fixPrMergeError, null)
    assert.equal(task.fixPrMergeErrorCode, null)

    // A Draft that still reports draft after gh pr ready is refused before any merge attempt.
    pr.draft = true
    pr.mergeableState = 'draft'
    pr.mergeable = false
    env.gh.markReady = async (repo, number) => { env.gh.calls.push(['ready', repo, number]) }
    await assert.rejects(service.mergeFixPr(task.id), error => error.code === 'PRTOWER_PR_DRAFT' && /仍为 Draft/.test(error.message))
    assert.equal(env.gh.calls.some(([name]) => name === 'merge'), false)
    task = service.store.snapshot().tasks[task.id]
    assert.equal(task.fixPrMergeErrorCode, 'PRTOWER_PR_DRAFT')
  } finally {
    await service.stop()
    await env.cleanup()
  }
})

test('auto merge conflict queues an automatic agent repair in the shared Session and merges after DONE', async () => {
  const { env, service } = await setup()
  try {
    await service.saveSettings({ autoMergeFixPr: true, maxConflictRepairs: 2 })
    await addWatch(service, env)
    addPr(env, { number: 310, mergeCommitSha: 'a'.repeat(40) })
    await service.pollAll()
    const task = await startTask(service, env)
    const sessionId = task.currentSessionId
    env.gh.setPull('kw-96/demo', {
      number: 311, title: '[PR Tower] fix 310', headBranch: task.fixBranch, baseBranch: 'main',
      merged: false, mergedAt: null, mergeCommitSha: null, headSha: 'd'.repeat(40), draft: false, state: 'open',
      mergeable: false, mergeableState: 'dirty',
    })
    emitAssistant(env.agents.created[0].agent, '完成。\nPR_TOWER_STATUS: DONE\nPR_TOWER_SUMMARY: 完成\nPR_TOWER_FIX_PR: https://github.com/kw-96/demo/pull/311')
    await service.reconcileAll()
    await service.kickAutoMerge()

    const repairing = await waitFor(() => {
      const current = service.store.snapshot().tasks[task.id]
      return current.status === 'running' && current.phase === 'resolving-conflicts' && current.currentSessionId ? current : null
    }, 2000, 'automatic conflict repair to start')
    await waitFor(() => !service.runtime.activeStarts.has(repairing.id), 2000, 'conflict repair start to settle')
    assert.equal(repairing.conflictRepairCount, 1)
    assert.equal(repairing.pendingKind, 'conflict')
    assert.equal(repairing.currentSessionId, sessionId, 'conflict repair reuses the workspace shared Session')
    assert.equal(repairing.roundsUsed, 2, 'conflict repair consumes the next shared-session round')
    assert.equal(repairing.fixPrMergedAt, null)
    assert.equal(repairing.autoMergeAttempts, 1)
    assert.equal(repairing.autoMergeTerminal, false)
    assert.equal(repairing.autoMergeError, null)
    assert.equal(repairing.fixPrState, 'open')
    assert.equal(env.gh.calls.some(([name]) => name === 'ready' || name === 'merge'), false)
    const repairAgent = env.agents.get(sessionId)
    assert.ok(repairAgent)
    const conflictPrompt = repairAgent.followups[0].content[0].text
    assert.ok(conflictPrompt.includes('自动冲突修复'))
    assert.ok(conflictPrompt.includes(task.fixBranch))
    assert.ok(conflictPrompt.includes(task.baseBranch))
    assert.ok(conflictPrompt.includes('git merge'))
    assert.ok(conflictPrompt.includes('git push'))
    assert.ok(conflictPrompt.includes('禁止 force push'))
    assert.ok(conflictPrompt.includes('PR_TOWER_STATUS'))
    assert.ok(conflictPrompt.includes('累计第 2/50 轮'))

    // Simulate the agent integrating the target branch, resolving conflicts, verifying and pushing.
    const pr = env.gh.prs.get('kw-96/demo#311')
    pr.headSha = 'f'.repeat(40)
    pr.mergeable = true
    pr.mergeableState = 'clean'
    emitAssistant(repairAgent, '已合并目标分支并解决冲突，推送更新。\nPR_TOWER_STATUS: DONE\nPR_TOWER_SUMMARY: 冲突已解决并通过测试\nPR_TOWER_FIX_PR: https://github.com/kw-96/demo/pull/311')
    await service.reconcileAll()
    await service.kickAutoMerge()
    await service.kickCleanup()
    const current = service.store.snapshot().tasks[task.id]
    assert.equal(current.status, 'done')
    assert.equal(current.fixPrMergedAt, '2026-12-15T12:30:00.000Z')
    assert.equal(current.fixPrState, 'merged')
    assert.equal(current.conflictRepairCount, 1)
    assert.equal(current.autoMergeAttempts, 2)
    assert.equal(current.autoMergeError, null)
    assert.equal(current.autoMergeErrorCode, null)
    assert.equal(current.autoMergeTerminal, false)
    assert.equal(current.autoMergeTerminalHeadSha, null)
    assert.equal(env.gh.calls.filter(([name]) => name === 'merge').length, 1)
    assert.equal(env.agents.created.length, 1, 'no new DSH Session is created for conflict repair')
  } finally {
    await service.stop()
    await env.cleanup()
  }
})

test('auto merge treats blocked and unknown states as retryable and merges once GitHub reports clean', async () => {
  const { env, service } = await setup()
  try {
    await service.saveSettings({ autoMergeFixPr: true })
    await addWatch(service, env)
    addPr(env, { number: 320, mergeCommitSha: 'a'.repeat(40) })
    await service.pollAll()
    const task = await startTask(service, env)
    env.gh.setPull('kw-96/demo', {
      number: 321, title: '[PR Tower] fix 320', headBranch: task.fixBranch, baseBranch: 'main',
      merged: false, mergedAt: null, mergeCommitSha: null, headSha: 'd'.repeat(40), draft: false, state: 'open',
      mergeable: false, mergeableState: 'blocked',
    })
    emitAssistant(env.agents.created[0].agent, '完成。\nPR_TOWER_STATUS: DONE\nPR_TOWER_SUMMARY: 完成\nPR_TOWER_FIX_PR: https://github.com/kw-96/demo/pull/321')
    await service.reconcileAll()
    await service.kickAutoMerge()
    let current = service.store.snapshot().tasks[task.id]
    assert.equal(current.autoMergeAttempts, 1)
    assert.equal(current.autoMergeTerminal, false)
    assert.match(current.autoMergeError, /分支保护|必需检查|必需审核/)
    assert.equal(env.gh.calls.some(([name]) => name === 'merge'), false)

    const pr = env.gh.prs.get('kw-96/demo#321')
    pr.mergeableState = 'unknown'
    pr.mergeable = null
    await service.pollAll()
    await service.kickAutoMerge()
    current = service.store.snapshot().tasks[task.id]
    assert.equal(current.autoMergeAttempts, 2)
    assert.equal(current.autoMergeTerminal, false)
    assert.match(current.autoMergeError, /可合并状态|稍后重试/)
    assert.equal(env.gh.calls.some(([name]) => name === 'merge'), false)

    pr.mergeableState = 'clean'
    pr.mergeable = true
    await service.pollAll()
    await service.kickAutoMerge()
    current = service.store.snapshot().tasks[task.id]
    assert.equal(current.fixPrMergedAt, '2026-12-15T12:30:00.000Z')
    assert.equal(current.fixPrState, 'merged')
    assert.equal(current.autoMergeAttempts, 3)
    assert.equal(current.autoMergeError, null)
    assert.equal(env.gh.calls.filter(([name]) => name === 'merge').length, 1)
  } finally {
    await service.stop()
    await env.cleanup()
  }
})

test('after marking a Draft fix PR ready, auto merge re-reads mergeability and detects a conflict', async () => {
  const { env, service } = await setup()
  try {
    await service.saveSettings({ autoMergeFixPr: true, maxConflictRepairs: 0 })
    await addWatch(service, env)
    addPr(env, { number: 340, mergeCommitSha: 'a'.repeat(40) })
    await service.pollAll()
    const task = await startTask(service, env)
    env.gh.setPull('kw-96/demo', {
      number: 341, title: '[PR Tower] fix 340', headBranch: task.fixBranch, baseBranch: 'main',
      merged: false, mergedAt: null, mergeCommitSha: null, headSha: 'd'.repeat(40), draft: true, state: 'open',
    })
    env.gh.markReady = async (repo, number) => {
      env.gh.calls.push(['ready', repo, number])
      const pr = env.gh.prs.get(`${repo}#${number}`)
      pr.draft = false
      pr.mergeable = false
      pr.mergeableState = 'dirty'
    }
    emitAssistant(env.agents.created[0].agent, '完成。\nPR_TOWER_STATUS: DONE\nPR_TOWER_SUMMARY: 完成\nPR_TOWER_FIX_PR: https://github.com/kw-96/demo/pull/341')
    await service.reconcileAll()
    await service.kickAutoMerge()
    const current = service.store.snapshot().tasks[task.id]
    assert.equal(current.status, 'done')
    assert.equal(current.fixPrDraft, false)
    assert.equal(current.autoMergeAttempts, 1)
    assert.equal(current.autoMergeTerminal, true)
    assert.match(current.autoMergeError, /合并冲突/)
    assert.equal(current.autoMergeTerminalHeadSha, 'd'.repeat(40))
    assert.equal(env.gh.calls.filter(([name]) => name === 'ready').length, 1)
    assert.equal(env.gh.calls.some(([name]) => name === 'merge'), false)
  } finally {
    await service.stop()
    await env.cleanup()
  }
})

test('auto merge treats a still-Draft re-read as retryable and merges after GitHub reports the PR ready', async () => {
  const { env, service } = await setup()
  try {
    await service.saveSettings({ autoMergeFixPr: true })
    await addWatch(service, env)
    addPr(env, { number: 345, mergeCommitSha: 'a'.repeat(40) })
    await service.pollAll()
    const task = await startTask(service, env)
    env.gh.setPull('kw-96/demo', {
      number: 346, title: '[PR Tower] fix 345', headBranch: task.fixBranch, baseBranch: 'main',
      merged: false, mergedAt: null, mergeCommitSha: null, headSha: 'd'.repeat(40), draft: true, state: 'open',
    })
    // Simulate GitHub acknowledging `gh pr ready` yet still reporting the PR as Draft on the immediate re-read.
    env.gh.markReady = async (repo, number) => { env.gh.calls.push(['ready', repo, number]) }
    emitAssistant(env.agents.created[0].agent, '完成。\nPR_TOWER_STATUS: DONE\nPR_TOWER_SUMMARY: 完成\nPR_TOWER_FIX_PR: https://github.com/kw-96/demo/pull/346')
    await service.reconcileAll()
    await service.kickAutoMerge()
    let current = service.store.snapshot().tasks[task.id]
    assert.equal(current.fixPrMergedAt, null)
    assert.equal(current.autoMergeTerminal, false)
    assert.equal(current.autoMergeErrorCode, 'PRTOWER_PR_DRAFT')
    assert.match(current.autoMergeError, /仍为 Draft/)
    assert.equal(current.autoMergeAttempts, 1)
    assert.equal(env.gh.calls.filter(([name]) => name === 'ready').length, 1)
    assert.equal(env.gh.calls.some(([name]) => name === 'merge'), false)

    // Once GitHub reports the PR as ready and mergeable, the next poll retries and merges it.
    const pr = env.gh.prs.get('kw-96/demo#346')
    pr.draft = false
    pr.mergeable = true
    pr.mergeableState = 'clean'
    await service.pollAll()
    await service.kickAutoMerge()
    current = service.store.snapshot().tasks[task.id]
    assert.equal(current.fixPrMergedAt, '2026-12-15T12:30:00.000Z')
    assert.equal(current.fixPrState, 'merged')
    assert.equal(current.autoMergeAttempts, 2)
    assert.equal(current.autoMergeError, null)
    assert.equal(env.gh.calls.filter(([name]) => name === 'merge').length, 1)
  } finally {
    await service.stop()
    await env.cleanup()
  }
})

test('auto merge retries with the new head when the fix PR changes during the merge command', async () => {
  const { env, service } = await setup()
  try {
    await service.saveSettings({ autoMergeFixPr: true })
    await addWatch(service, env)
    addPr(env, { number: 350, mergeCommitSha: 'a'.repeat(40) })
    await service.pollAll()
    const task = await startTask(service, env)
    env.gh.setPull('kw-96/demo', {
      number: 351, title: '[PR Tower] fix 350', headBranch: task.fixBranch, baseBranch: 'main',
      merged: false, mergedAt: null, mergeCommitSha: null, headSha: 'd'.repeat(40), draft: false, state: 'open',
      mergeable: true, mergeableState: 'clean',
    })
    const originalMerge = env.gh.mergePullRequest.bind(env.gh)
    let mergeAttempts = 0
    env.gh.mergePullRequest = async (repo, number, sha) => {
      mergeAttempts += 1
      if (mergeAttempts === 1) {
        env.gh.prs.get(`${repo}#${number}`).headSha = 'f'.repeat(40)
        throw new Error('Head branch was modified. Review and try again.')
      }
      return originalMerge(repo, number, sha)
    }
    emitAssistant(env.agents.created[0].agent, '完成。\nPR_TOWER_STATUS: DONE\nPR_TOWER_SUMMARY: 完成\nPR_TOWER_FIX_PR: https://github.com/kw-96/demo/pull/351')
    await service.reconcileAll()
    await service.kickAutoMerge()
    let current = service.store.snapshot().tasks[task.id]
    assert.equal(current.fixPrMergedAt, null)
    assert.equal(current.autoMergeAttempts, 1)
    assert.equal(current.autoMergeTerminal, false)
    assert.match(current.autoMergeError, /head 提交在合并期间发生变化/)
    assert.equal(current.fixPrHeadSha, 'f'.repeat(40))

    await service.pollAll()
    await service.kickAutoMerge({ retryFailed: true })
    current = service.store.snapshot().tasks[task.id]
    assert.equal(mergeAttempts, 2)
    assert.equal(current.fixPrMergedAt, '2026-12-15T12:30:00.000Z')
    assert.equal(current.fixPrState, 'merged')
    assert.equal(current.autoMergeAttempts, 2)
    assert.equal(current.autoMergeError, null)
    assert.ok(env.gh.calls.some(([name, repo, number, sha]) => name === 'merge' && repo === 'kw-96/demo' && number === 351 && sha === 'f'.repeat(40)))
  } finally {
    await service.stop()
    await env.cleanup()
  }
})

test('manual merge lets GitHub decide for a behind branch that is still mergeable and succeeds when protections allow', async () => {
  const { env, service } = await setup()
  try {
    await addWatch(service, env)
    addPr(env, { number: 360, mergeCommitSha: 'a'.repeat(40) })
    await service.pollAll()
    let task = await startTask(service, env)
    env.gh.setPull('kw-96/demo', {
      number: 361, title: '[PR Tower] fix 360', headBranch: task.fixBranch, baseBranch: 'main',
      merged: false, mergedAt: null, mergeCommitSha: null, headSha: 'd'.repeat(40), draft: false, state: 'open',
      mergeable: true, mergeableState: 'behind',
    })
    emitAssistant(env.agents.created[0].agent, '完成。\nPR_TOWER_STATUS: DONE\nPR_TOWER_SUMMARY: 完成\nPR_TOWER_FIX_PR: https://github.com/kw-96/demo/pull/361')
    await service.reconcileAll()
    const result = await service.mergeFixPr(task.id)
    assert.equal(result.merged, true)
    task = service.store.snapshot().tasks[task.id]
    assert.equal(task.fixPrMergedAt, '2026-12-15T12:30:00.000Z')
    assert.equal(task.fixPrState, 'merged')
    assert.equal(task.fixPrMergeError, null)
    assert.ok(env.gh.calls.some(([name, repo, number]) => name === 'merge' && repo === 'kw-96/demo' && number === 361), 'behind+mergeable PR is passed to gh pr merge')
  } finally {
    await service.stop()
    await env.cleanup()
  }
})

test('auto merge classifies an up-to-date branch protection refusal as behind and recovers after mergeability clears', async () => {
  const { env, service } = await setup()
  try {
    await service.saveSettings({ autoMergeFixPr: true, maxConflictRepairs: 0 })
    await addWatch(service, env)
    addPr(env, { number: 370, mergeCommitSha: 'a'.repeat(40) })
    await service.pollAll()
    const task = await startTask(service, env)
    env.gh.setPull('kw-96/demo', {
      number: 371, title: '[PR Tower] fix 370', headBranch: task.fixBranch, baseBranch: 'main',
      merged: false, mergedAt: null, mergeCommitSha: null, headSha: 'd'.repeat(40), draft: false, state: 'open',
      mergeable: true, mergeableState: 'behind',
    })
    env.gh.failMerge = new Error('X Pull request kw-96/demo#371 is not mergeable: the head branch is not up to date with the base branch.\nTo have the pull request merged after all the requirements have been met, add the `--auto` flag.\n')
    emitAssistant(env.agents.created[0].agent, '完成。\nPR_TOWER_STATUS: DONE\nPR_TOWER_SUMMARY: 完成\nPR_TOWER_FIX_PR: https://github.com/kw-96/demo/pull/371')
    await service.reconcileAll()
    await service.kickAutoMerge()
    let current = service.store.snapshot().tasks[task.id]
    assert.equal(current.fixPrMergedAt, null)
    assert.equal(current.autoMergeAttempts, 1)
    assert.equal(current.autoMergeTerminal, true)
    assert.equal(current.autoMergeErrorCode, 'PRTOWER_PR_BEHIND')
    assert.equal(current.autoMergeTerminalHeadSha, 'd'.repeat(40))
    assert.match(current.autoMergeError, /保持最新|落后于目标分支/)
    assert.equal(env.gh.calls.filter(([name]) => name === 'merge').length, 1)

    // Same behind state across a poll: terminal failure is not retried automatically.
    await service.pollAll()
    await service.kickAutoMerge({ retryFailed: true })
    current = service.store.snapshot().tasks[task.id]
    assert.equal(current.autoMergeAttempts, 1)
    assert.equal(current.autoMergeTerminal, true)
    assert.equal(env.gh.calls.filter(([name]) => name === 'merge').length, 1)

    // Once GitHub reports the PR mergeable (even with the same head), the next poll resumes the worker.
    env.gh.failMerge = null
    const pr = env.gh.prs.get('kw-96/demo#371')
    pr.mergeable = true
    pr.mergeableState = 'clean'
    await service.pollAll()
    await service.kickAutoMerge()
    current = service.store.snapshot().tasks[task.id]
    assert.equal(current.fixPrMergedAt, '2026-12-15T12:30:00.000Z')
    assert.equal(current.fixPrState, 'merged')
    assert.equal(current.autoMergeAttempts, 2)
    assert.equal(current.autoMergeError, null)
    assert.equal(current.autoMergeErrorCode, null)
    assert.equal(current.autoMergeTerminal, false)
    assert.equal(current.autoMergeTerminalHeadSha, null)
  } finally {
    await service.stop()
    await env.cleanup()
  }
})

test('manual merge errors survive unknown and unstable states until GitHub confirms clean', async () => {
  const { env, service } = await setup()
  try {
    await addWatch(service, env)
    addPr(env, { number: 380, mergeCommitSha: 'a'.repeat(40) })
    await service.pollAll()
    let task = await startTask(service, env)
    env.gh.setPull('kw-96/demo', {
      number: 381, title: '[PR Tower] fix 380', headBranch: task.fixBranch, baseBranch: 'main',
      merged: false, mergedAt: null, mergeCommitSha: null, headSha: 'd'.repeat(40), draft: false, state: 'open',
      mergeable: false, mergeableState: 'dirty',
    })
    emitAssistant(env.agents.created[0].agent, '完成。\nPR_TOWER_STATUS: DONE\nPR_TOWER_SUMMARY: 完成\nPR_TOWER_FIX_PR: https://github.com/kw-96/demo/pull/381')
    await service.reconcileAll()
    await assert.rejects(service.mergeFixPr(task.id), error => error.code === 'PRTOWER_PR_CONFLICT')
    task = service.store.snapshot().tasks[task.id]
    assert.equal(task.fixPrMergeErrorCode, 'PRTOWER_PR_CONFLICT')

    // dirty -> unknown at the same head must keep an error, not clear it as if merged state recovered.
    const pr = env.gh.prs.get('kw-96/demo#381')
    pr.mergeableState = 'unknown'
    pr.mergeable = null
    await service.pollAll()
    task = service.store.snapshot().tasks[task.id]
    assert.equal(task.fixPrMergeErrorCode, 'PRTOWER_PR_STATE_UNKNOWN')
    assert.match(task.fixPrMergeError, /可合并状态|稍后重试/)

    // Explicit clean+mergeable clears the stale manual error.
    pr.mergeableState = 'clean'
    pr.mergeable = true
    await service.pollAll()
    task = service.store.snapshot().tasks[task.id]
    assert.equal(task.fixPrMergeError, null)
    assert.equal(task.fixPrMergeErrorCode, null)

    // A gh refusal mapped to a blocker must remain visible while GitHub still reports unstable, then clear on clean.
    pr.mergeableState = 'unstable'
    pr.mergeable = true
    env.gh.failMerge = new Error('Required status check "ci" is expected')
    await assert.rejects(service.mergeFixPr(task.id), error => error.code === 'PRTOWER_PR_BLOCKED' && /分支保护|必需检查|必需审核/.test(error.message))
    task = service.store.snapshot().tasks[task.id]
    assert.match(task.fixPrMergeError, /分支保护|必需检查|必需审核/)
    assert.equal(task.fixPrMergeErrorCode, 'PRTOWER_PR_BLOCKED')
    await service.pollAll()
    task = service.store.snapshot().tasks[task.id]
    assert.match(task.fixPrMergeError, /分支保护|必需检查|必需审核/)
    assert.equal(task.fixPrMergeErrorCode, 'PRTOWER_PR_BLOCKED')

    env.gh.failMerge = null
    pr.mergeableState = 'clean'
    await service.pollAll()
    task = service.store.snapshot().tasks[task.id]
    assert.equal(task.fixPrMergeError, null)
    assert.equal(task.fixPrMergeErrorCode, null)
    const result = await service.mergeFixPr(task.id)
    assert.equal(result.merged, true)
  } finally {
    await service.stop()
    await env.cleanup()
  }
})

test('auto merge resumes when a terminated conflict clears without changing the PR head', async () => {
  const { env, service } = await setup()
  try {
    await service.saveSettings({ autoMergeFixPr: true, maxConflictRepairs: 0 })
    await addWatch(service, env)
    addPr(env, { number: 390, mergeCommitSha: 'a'.repeat(40) })
    await service.pollAll()
    const task = await startTask(service, env)
    env.gh.setPull('kw-96/demo', {
      number: 391, title: '[PR Tower] fix 390', headBranch: task.fixBranch, baseBranch: 'main',
      merged: false, mergedAt: null, mergeCommitSha: null, headSha: 'd'.repeat(40), draft: false, state: 'open',
      mergeable: false, mergeableState: 'dirty',
    })
    emitAssistant(env.agents.created[0].agent, '完成。\nPR_TOWER_STATUS: DONE\nPR_TOWER_SUMMARY: 完成\nPR_TOWER_FIX_PR: https://github.com/kw-96/demo/pull/391')
    await service.reconcileAll()
    await service.kickAutoMerge()
    let current = service.store.snapshot().tasks[task.id]
    assert.equal(current.autoMergeAttempts, 1)
    assert.equal(current.autoMergeTerminal, true)
    assert.equal(current.autoMergeErrorCode, 'PRTOWER_PR_CONFLICT')
    assert.equal(current.autoMergeTerminalHeadSha, 'd'.repeat(40))

    // The same head becomes clean (for example after the base branch moves to remove the conflict).
    const pr = env.gh.prs.get('kw-96/demo#391')
    pr.mergeable = true
    pr.mergeableState = 'clean'
    await service.pollAll()
    await service.kickAutoMerge()
    current = service.store.snapshot().tasks[task.id]
    assert.equal(current.fixPrMergedAt, '2026-12-15T12:30:00.000Z')
    assert.equal(current.fixPrState, 'merged')
    assert.equal(current.autoMergeAttempts, 2)
    assert.equal(current.autoMergeError, null)
    assert.equal(current.autoMergeErrorCode, null)
    assert.equal(current.autoMergeTerminal, false)
    assert.equal(current.autoMergeTerminalHeadSha, null)
    assert.equal(env.gh.calls.filter(([name]) => name === 'merge').length, 1)
  } finally {
    await service.stop()
    await env.cleanup()
  }
})

test('auto merge treats a missing fix PR (GH_NOT_FOUND) as terminal and never retries it', async () => {
  const { env, service } = await setup()
  try {
    await service.saveSettings({ autoMergeFixPr: true })
    await addWatch(service, env)
    addPr(env, { number: 200, mergeCommitSha: 'a'.repeat(40) })
    await service.pollAll()
    const task = await startTask(service, env)
    const originalGet = env.gh.getPullRequest.bind(env.gh)
    env.gh.getPullRequest = async (repo, number, ...rest) => {
      if (number === 201) throw Object.assign(new Error('HTTP 404: Not Found'), { code: 'GH_NOT_FOUND' })
      return originalGet(repo, number, ...rest)
    }
    emitAssistant(env.agents.created[0].agent, '完成。\nPR_TOWER_STATUS: DONE\nPR_TOWER_SUMMARY: 完成\nPR_TOWER_FIX_PR: https://github.com/kw-96/demo/pull/201')
    await service.reconcileAll()
    await service.kickAutoMerge()
    let current = service.store.snapshot().tasks[task.id]
    assert.equal(current.status, 'done')
    assert.equal(current.fixPrMergedAt, null)
    assert.equal(current.autoMergeAttempts, 1)
    assert.equal(current.autoMergeTerminal, true)
    assert.match(current.autoMergeError, /404|Not Found/)
    assert.equal(env.gh.calls.some(([name]) => name === 'ready' || name === 'merge'), false)

    await service.pollAll()
    await service.kickAutoMerge({ retryFailed: true })
    current = service.store.snapshot().tasks[task.id]
    assert.equal(current.autoMergeAttempts, 1, 'missing PR is terminal and not retried on later polls')
    assert.equal(current.autoMergeTerminal, true)
  } finally {
    await service.stop()
    await env.cleanup()
  }
})

test('auto merge records a PR closed before a Ready-failure recheck and never issues a merge', async () => {
  const { env, service } = await setup()
  try {
    await service.saveSettings({ autoMergeFixPr: true })
    await addWatch(service, env)
    addPr(env, { number: 210, mergeCommitSha: 'a'.repeat(40) })
    await service.pollAll()
    const task = await startTask(service, env)
    env.gh.setPull('kw-96/demo', {
      number: 211, title: '[PR Tower] fix 210', headBranch: task.fixBranch, baseBranch: 'main',
      merged: false, mergedAt: null, mergeCommitSha: null, headSha: 'd'.repeat(40), draft: true, state: 'open',
    })
    const originalGet = env.gh.getPullRequest.bind(env.gh)
    let reads = 0
    env.gh.getPullRequest = async (repo, number, ...rest) => {
      if (number === 211) {
        reads += 1
        if (reads === 2) {
          const pr = env.gh.prs.get('kw-96/demo#211')
          pr.state = 'closed'
          pr.draft = false
        }
      }
      return originalGet(repo, number, ...rest)
    }
    env.gh.markReady = async () => { throw new Error('head branch was deleted') }
    emitAssistant(env.agents.created[0].agent, '完成。\nPR_TOWER_STATUS: DONE\nPR_TOWER_SUMMARY: 完成\nPR_TOWER_FIX_PR: https://github.com/kw-96/demo/pull/211')
    await service.reconcileAll()
    await service.kickAutoMerge()
    const after = service.store.snapshot().tasks[task.id]
    assert.equal(after.fixPrState, 'closed')
    assert.equal(after.fixPrDraft, false)
    assert.equal(after.fixPrMergedAt, null)
    assert.equal(after.autoMergeError, null)
    assert.equal(after.autoMergeAttempts, 1)
    assert.equal(env.gh.calls.some(([name]) => name === 'merge'), false, 'a closed PR is never sent to merge')
    await service.pollAll()
    await service.reconcileAll()
    assert.equal(env.gh.calls.some(([name]) => name === 'merge'), false)
  } finally {
    await service.stop()
    await env.cleanup()
  }
})

test('turning autoMergeFixPr off aborts an in-flight Ready command and re-enabling uses a fresh signal', async () => {
  const { env, service } = await setup()
  try {
    await service.saveSettings({ autoMergeFixPr: true })
    await addWatch(service, env)
    addPr(env, { number: 220, mergeCommitSha: 'a'.repeat(40) })
    await service.pollAll()
    const task = await startTask(service, env)
    env.gh.setPull('kw-96/demo', {
      number: 221, title: '[PR Tower] fix 220', headBranch: task.fixBranch, baseBranch: 'main',
      merged: false, mergedAt: null, mergeCommitSha: null, headSha: 'd'.repeat(40), draft: true, state: 'open',
    })
    let firstSignal = null
    let enteredReady = false
    const originalReady = env.gh.markReady.bind(env.gh)
    env.gh.markReady = async (repo, number, options = {}) => {
      if (number !== 221) return originalReady(repo, number, options)
      firstSignal = options.signal
      enteredReady = true
      await new Promise((resolve, reject) => {
        const abortError = () => Object.assign(new Error('aborted'), { code: 'GH_ABORTED' })
        if (options.signal?.aborted) { reject(abortError()); return }
        options.signal?.addEventListener('abort', () => reject(abortError()), { once: true })
      })
      return originalReady(repo, number, options)
    }
    emitAssistant(env.agents.created[0].agent, '完成。\nPR_TOWER_STATUS: DONE\nPR_TOWER_SUMMARY: 完成\nPR_TOWER_FIX_PR: https://github.com/kw-96/demo/pull/221')
    await service.reconcileAll()
    await waitFor(() => enteredReady, 2000, 'Ready command to start')
    assert.ok(firstSignal, 'automatic Ready forwards an AbortSignal')
    await service.saveSettings({ autoMergeFixPr: false })
    assert.equal(firstSignal.aborted, true, 'turning the switch off aborts the in-flight Ready command')
    await service.kickAutoMerge()
    let after = service.store.snapshot().tasks[task.id]
    assert.equal(after.autoMergeAttempts, 1)
    assert.equal(after.autoMergeError, null)
    assert.equal(after.autoMergeTerminal, false)
    assert.equal(env.gh.prs.get('kw-96/demo#221').merged, false)
    assert.equal(env.gh.prs.get('kw-96/demo#221').draft, true)
    assert.equal(env.gh.calls.some(([name]) => name === 'merge'), false)
    assert.equal(service.getSnapshot().tasks.find(item => item.id === task.id).fixPrMerging, false)

    let secondSignal = null
    env.gh.markReady = async (repo, number, options = {}) => {
      if (number === 221) secondSignal = options.signal
      return originalReady(repo, number, options)
    }
    await service.saveSettings({ autoMergeFixPr: true })
    await service.kickAutoMerge({ retryFailed: true })
    after = service.store.snapshot().tasks[task.id]
    assert.ok(secondSignal, 're-enabled automatic Ready passes a signal')
    assert.notEqual(secondSignal, firstSignal, 'a later enable uses a fresh AbortController')
    assert.equal(secondSignal.aborted, false)
    assert.equal(after.fixPrMergedAt, '2026-12-15T12:30:00.000Z')
    assert.equal(after.fixPrState, 'merged')
    assert.equal(after.autoMergeAttempts, 2)
  } finally {
    await service.stop()
    await env.cleanup()
  }
})

test('same workspace reuses one shared Session across PRs, switching worktrees and accumulating rounds', async () => {
  const { env, service } = await setup()
  try {
    await service.saveSettings({ maxConcurrentTasks: 2 })
    await addWatch(service, env)
    addPr(env, { number: 40, title: 'feat: first', mergeCommitSha: 'a'.repeat(40) })
    addPr(env, { number: 41, title: 'feat: second', mergeCommitSha: 'b'.repeat(40) })
    await service.pollAll()
    await service.startQueued()
    const first = await waitFor(() => Object.values(service.store.snapshot().tasks).find(t => t.status === 'running' && t.currentSessionId), 2000, 'first shared task')
    await waitFor(() => !service.runtime.activeStarts.has(first.id), 2000, 'first shared task start to settle')
    const queued = Object.values(service.store.snapshot().tasks).find(t => t.id !== first.id)
    assert.equal(queued.status, 'queued', 'same-workspace tasks are serialized even when maxConcurrentTasks allows more')
    assert.equal(first.roundsUsed, 1)
    assert.equal(env.agents.created.length, 1)
    const sessionId = first.currentSessionId
    const firstAgent = env.agents.created[0].agent
    assert.equal(env.titles[0].title, 'PR 防护塔 · repo · 会话 1')
    assert.ok(firstAgent.followups[0].content[0].text.includes('累计第 1/50 轮'))
    assert.equal(firstAgent.followups[0].content[0].text.includes('共享会话说明'), false)

    emitAssistant(firstAgent, '继续。\nPR_TOWER_STATUS: CONTINUE\nPR_TOWER_SUMMARY: 第一步')
    await service.reconcileAll()
    assert.equal(service.store.snapshot().tasks[first.id].roundsUsed, 2)
    assert.ok(firstAgent.followups[1].content[0].text.includes('第 2/50 轮'))
    emitAssistant(firstAgent, '完成。\nPR_TOWER_STATUS: DONE\nPR_TOWER_SUMMARY: 完成第一个')
    await service.reconcileAll()
    let current = service.store.snapshot().tasks[first.id]
    assert.equal(current.status, 'done')
    assert.equal(current.roundsUsed, 2)
    assert.equal(env.agents.get(sessionId), undefined, 'Agent handle is disposed after completion but the Session stays resumable')
    const key = `id:${first.workspaceId}`
    assert.equal(service.store.snapshot().workspaceSessions[key].sessionId, sessionId)
    assert.equal(service.store.snapshot().workspaceSessions[key].roundsUsed, 2)

    await service.startQueued()
    const second = await waitFor(() => {
      const candidate = service.store.snapshot().tasks[queued.id]
      return candidate.status === 'running' && candidate.currentSessionId ? candidate : null
    }, 2000, 'second shared task to reuse the Session')
    await waitFor(() => !service.runtime.activeStarts.has(second.id), 2000, 'second shared task start to settle')
    assert.equal(second.currentSessionId, sessionId, 'second PR reuses the same DSH Session')
    assert.deepEqual(second.sessionIds, [sessionId])
    assert.equal(second.roundsUsed, 3, 'round count accumulates across PR tasks in one Session')
    assert.notEqual(second.worktreePath, first.worktreePath, 'each PR still gets its own isolated worktree')
    assert.notEqual(second.fixBranch, first.fixBranch)
    assert.equal(env.agents.created.length, 1, 'no new DSH Session is created for the second PR')
    assert.ok(env.resumed.includes(sessionId))
    const resumed = env.agents.get(sessionId)
    assert.equal(resumed.session.header.workdir, second.worktreePath, 'shared Session switches to the new task worktree')
    assert.equal(resumed.permissionPreset, 'danger-full-access')
    assert.equal(resumed.followups.length, 1)
    const secondPrompt = resumed.followups[0].content[0].text
    assert.ok(secondPrompt.includes('PR：#41'))
    assert.ok(secondPrompt.includes('累计第 3/50 轮'))
    assert.ok(secondPrompt.includes('共享会话说明'))
    assert.ok(secondPrompt.includes('当前工作目录与最新工具结果为准'))
    assert.equal(service.store.snapshot().workspaceSessions[key].roundsUsed, 3)
    assert.equal(service.store.snapshot().workspaceSessions[key].lastTaskId, second.id)
    emitAssistant(resumed, '完成。\nPR_TOWER_STATUS: DONE\nPR_TOWER_SUMMARY: 完成第二个')
    await service.reconcileAll()
    current = service.store.snapshot().tasks[second.id]
    assert.equal(current.status, 'done')
    assert.equal(current.roundsUsed, 3)
  } finally {
    await service.stop()
    await env.cleanup()
  }
})

test('reconciling a shared Session reads its title through sessionTitle without appending duplicate renames', async () => {
  const { env, service } = await setup()
  try {
    await addWatch(service, env)
    addPr(env, { number: 45, mergeCommitSha: 'e'.repeat(40) })
    await service.pollAll()
    const task = await startTask(service, env)
    const sessionId = task.currentSessionId
    assert.equal(env.titles.length, 1)
    await service.reconcileAll()
    await service.reconcileAll()
    assert.equal(env.titles.length, 1, '已设置标题后，重复协调不应反复写入 session/title')

    // 外部修改标题后只恢复一次，后续协调回归只读。
    env.titles.push({ sessionId, title: '外部标题' })
    await service.reconcileAll()
    assert.equal(env.titles.length, 3)
    assert.deepEqual(env.debug.get(env.agents.get(sessionId).session), { title: 'PR 防护塔 · repo · 会话 1' })
    await service.reconcileAll()
    assert.equal(env.titles.length, 3)
  } finally {
    await service.stop()
    await env.cleanup()
  }
})

test('a normalized shared Session title is stored as accepted and does not cause repeated rename writes', async () => {
  const { env, service } = await setup()
  try {
    await service.saveSettings({ titlePrefix: 'PR  防护塔' })
    await addWatch(service, env)
    addPr(env, { number: 46, mergeCommitSha: 'f'.repeat(40) })
    await service.pollAll()
    const task = await startTask(service, env)
    assert.equal(env.titles.length, 1)
    assert.equal(env.titles[0].title, 'PR 防护塔 · repo · 会话 1')
    const key = `id:${task.workspaceId}`
    assert.equal(service.store.snapshot().workspaceSessions[key].title, 'PR 防护塔 · repo · 会话 1')
    await service.reconcileAll()
    await service.reconcileAll()
    assert.equal(env.titles.length, 1, '规范化后的标题已持久化，不应重复重命名')
  } finally {
    await service.stop()
    await env.cleanup()
  }
})

test('workspace Session rotates after cumulative rounds reach maxRounds across PRs and hands off an unfinished task', async () => {
  const { env, service } = await setup()
  try {
    await service.saveSettings({ maxRounds: 3, maxHandoffs: 2, maxConcurrentTasks: 1 })
    await addWatch(service, env)
    for (const [number, sha] of [[50, 'a'], [51, 'b'], [52, 'c'], [53, 'd']]) {
      addPr(env, { number, title: `feat: task ${number}`, mergeCommitSha: sha.repeat(40) })
    }
    await service.pollAll()
    const task = number => Object.values(service.store.snapshot().tasks).find(t => t.number === number)
    const startNext = async number => {
      await service.startQueued()
      const running = await waitFor(() => {
        const candidate = task(number)
        return candidate && candidate.status === 'running' && candidate.currentSessionId ? candidate : null
      }, 2000, `task #${number} to start`)
      await waitFor(() => !service.runtime.activeStarts.has(running.id), 2000, `task #${number} start to settle`)
      return service.store.snapshot().tasks[running.id]
    }

    const first = await startNext(50)
    const session1 = first.currentSessionId
    emitAssistant(env.agents.get(session1), '完成。\nPR_TOWER_STATUS: DONE\nPR_TOWER_SUMMARY: 完成 50')
    await service.reconcileAll()
    assert.equal(task(50).roundsUsed, 1)

    const second = await startNext(51)
    assert.equal(second.currentSessionId, session1)
    assert.equal(second.roundsUsed, 2)
    emitAssistant(env.agents.get(session1), '完成。\nPR_TOWER_STATUS: DONE\nPR_TOWER_SUMMARY: 完成 51')
    await service.reconcileAll()

    const third = await startNext(52)
    assert.equal(third.currentSessionId, session1)
    assert.equal(third.roundsUsed, 3)
    const worktree = third.worktreePath
    emitAssistant(env.agents.get(session1), [
      '第三轮完成部分工作。',
      'PR_TOWER_HANDOFF_BEGIN',
      '已完成缓存修复的第一步，尚未完成验证。',
      'PR_TOWER_HANDOFF_END',
      'PR_TOWER_STATUS: CONTINUE',
      'PR_TOWER_SUMMARY: 已到共享会话上限但任务未完成',
    ].join('\n'))
    await service.reconcileAll()
    let handedOff = task(52)
    assert.equal(handedOff.handoffCount, 1)
    assert.equal(handedOff.sessionIds.length, 2)
    assert.notEqual(handedOff.currentSessionId, session1, 'a full shared Session is replaced by a new one')
    assert.equal(handedOff.previousSessionIds[0], session1)
    assert.equal(handedOff.roundsUsed, 1)
    assert.equal(handedOff.worktreePath, worktree, 'the successor Session continues in the same task worktree')
    const session2 = handedOff.currentSessionId
    assert.equal(env.agents.created.length, 2)
    assert.equal(env.agents.get(session1), undefined, 'old shared Session Agent is disposed after rotation')
    assert.equal(env.titles[1].title, 'PR 防护塔 · repo · 会话 2')
    const key = `id:${first.workspaceId}`
    let record = service.store.snapshot().workspaceSessions[key]
    assert.equal(record.sessionId, session2)
    assert.equal(record.sequence, 2)
    assert.equal(record.roundsUsed, 1)
    assert.equal(record.maxRounds, 3)
    assert.equal(record.lastTaskId, handedOff.id)
    const secondAgent = env.agents.get(session2)
    assert.equal(secondAgent.session.header.workdir, worktree)
    const successorPrompt = secondAgent.followups[0].content[0].text
    assert.ok(successorPrompt.includes('接力会话'))
    assert.ok(successorPrompt.includes('已完成缓存修复的第一步'))
    assert.ok(successorPrompt.includes('第 1/3 轮'))
    emitAssistant(secondAgent, '完成。\nPR_TOWER_STATUS: DONE\nPR_TOWER_SUMMARY: 接力完成 52')
    await service.reconcileAll()
    assert.equal(task(52).status, 'done')
    assert.equal(task(52).roundsUsed, 1)
    record = service.store.snapshot().workspaceSessions[key]
    assert.equal(record.roundsUsed, 1)

    const fourth = await startNext(53)
    assert.equal(fourth.currentSessionId, session2, 'later PRs reuse the rotated workspace Session')
    assert.equal(fourth.roundsUsed, 2)
    assert.equal(env.agents.created.length, 2)
    const fourthAgent = env.agents.get(session2)
    assert.equal(fourthAgent.session.header.workdir, fourth.worktreePath)
    assert.ok(fourthAgent.followups[0].content[0].text.includes('累计第 2/3 轮'))
    assert.ok(fourthAgent.followups[0].content[0].text.includes('共享会话说明'))
    assert.equal(service.store.snapshot().workspaceSessions[key].roundsUsed, 2)
  } finally {
    await service.stop()
    await env.cleanup()
  }
})

test('workspace Session rotates when execution identity settings change for a later PR', async () => {
  const { env, service } = await setup()
  try {
    await addWatch(service, env)
    addPr(env, { number: 60, mergeCommitSha: 'a'.repeat(40) })
    await service.pollAll()
    await service.startQueued()
    let first = await waitFor(() => {
      const candidate = Object.values(service.store.snapshot().tasks).find(t => t.number === 60)
      return candidate && candidate.status === 'running' && candidate.currentSessionId ? candidate : null
    }, 2000, 'task 60')
    await waitFor(() => !service.runtime.activeStarts.has(first.id), 2000, 'task 60 start to settle')
    const session1 = first.currentSessionId
    emitAssistant(env.agents.get(session1), '完成。\nPR_TOWER_STATUS: DONE\nPR_TOWER_SUMMARY: 完成 60')
    await service.reconcileAll()

    await service.saveSettings({ provider: 'deepseek-official', model: 'deepseek-reasoner', reasoningEffort: 'high' })
    addPr(env, { number: 61, mergeCommitSha: 'b'.repeat(40) })
    await service.pollAll()
    await service.startQueued()
    const second = await waitFor(() => {
      const candidate = Object.values(service.store.snapshot().tasks).find(t => t.number === 61)
      return candidate && candidate.status === 'running' && candidate.currentSessionId ? candidate : null
    }, 2000, 'task 61')
    await waitFor(() => !service.runtime.activeStarts.has(second.id), 2000, 'task 61 start to settle')
    assert.notEqual(second.currentSessionId, session1, 'different model identity starts a new workspace Session')
    assert.equal(second.roundsUsed, 1)
    assert.equal(env.agents.created.length, 2)
    assert.deepEqual(env.agents.created[1].agentOptions, { provider: 'deepseek-official', model: 'deepseek-reasoner', reasoningEffort: 'high' })
    assert.equal(env.titles[1].title, 'PR 防护塔 · repo · 会话 2')
    const record = service.store.snapshot().workspaceSessions[`id:${first.workspaceId}`]
    assert.equal(record.sessionId, second.currentSessionId)
    assert.equal(record.sequence, 2)
    assert.equal(record.roundsUsed, 1)
    assert.deepEqual(record.agentOptions, { provider: 'deepseek-official', model: 'deepseek-reasoner', reasoningEffort: 'high' })
  } finally {
    await service.stop()
    await env.cleanup()
  }
})

test('different workspaces run separate shared Sessions concurrently while same-workspace tasks wait', async () => {
  const { env, service } = await setup()
  try {
    const repo2Dir = path.join(env.root, 'repo2')
    await mkdir(repo2Dir, { recursive: true })
    await service.saveSettings({ maxConcurrentTasks: 2 })
    await addWatch(service, env)
    await service.addWatch({ repo: 'kw-96/demo2', workspacePath: repo2Dir })
    env.gh.setPull('kw-96/demo', { number: 70, title: 'first demo', merged: true, mergedAt: '2026-12-15T12:01:00Z', mergeCommitSha: 'a'.repeat(40), labels: [] })
    env.gh.setPull('kw-96/demo', { number: 72, title: 'second demo', merged: true, mergedAt: '2026-12-15T12:01:00Z', mergeCommitSha: 'b'.repeat(40), labels: [] })
    env.gh.setPull('kw-96/demo2', { number: 71, title: 'demo2 task', merged: true, mergedAt: '2026-12-15T12:01:00Z', mergeCommitSha: 'c'.repeat(40), labels: [] })
    await service.pollAll()
    await service.startQueued()
    await waitFor(() => Object.values(service.store.snapshot().tasks).filter(t => t.status === 'running' && t.currentSessionId).length === 2, 2000, 'two workspace tasks running concurrently')
    await waitFor(() => service.runtime.activeStarts.size === 0, 2000, 'active starts settle')
    const task = number => Object.values(service.store.snapshot().tasks).find(t => t.number === number)
    const t70 = task(70)
    const t71 = task(71)
    const t72 = task(72)
    assert.equal(t70.status, 'running')
    assert.equal(t71.status, 'running')
    assert.equal(t72.status, 'queued', 'second task in the same workspace waits for its shared Session')
    assert.notEqual(t70.currentSessionId, t71.currentSessionId)
    assert.equal(env.agents.created.length, 2)
    assert.equal(env.workspaces.list().length, 2)
    emitAssistant(env.agents.get(t70.currentSessionId), '完成。\nPR_TOWER_STATUS: DONE\nPR_TOWER_SUMMARY: 完成 70')
    emitAssistant(env.agents.get(t71.currentSessionId), '完成。\nPR_TOWER_STATUS: DONE\nPR_TOWER_SUMMARY: 完成 71')
    await service.reconcileAll()
    assert.equal(task(70).status, 'done')
    assert.equal(task(71).status, 'done')
    await service.startQueued()
    const t72After = await waitFor(() => {
      const candidate = task(72)
      return candidate.status === 'running' && candidate.currentSessionId ? candidate : null
    }, 2000, 'queued same-workspace task to start')
    await waitFor(() => !service.runtime.activeStarts.has(t72After.id), 2000, 'task 72 start to settle')
    assert.equal(t72After.currentSessionId, t70.currentSessionId, 'demo workspace reuses its shared Session')
    assert.equal(t72After.roundsUsed, 2)
    assert.notEqual(t72After.currentSessionId, t71.currentSessionId, 'other workspace keeps its own Session')
    assert.equal(env.agents.created.length, 2)
    assert.ok(env.resumed.includes(t70.currentSessionId))
  } finally {
    await service.stop()
    await env.cleanup()
  }
})

test('running tasks from a legacy state are adopted into workspaceSessions and later PRs reuse their Session', async () => {
  const { env, service } = await setup()
  try {
    await addWatch(service, env)
    addPr(env, { number: 80, mergeCommitSha: 'a'.repeat(40) })
    addPr(env, { number: 81, mergeCommitSha: 'b'.repeat(40) })
    await service.pollAll()
    await service.startQueued()
    const first = await waitFor(() => Object.values(service.store.snapshot().tasks).find(t => t.number === 80 && t.status === 'running' && t.currentSessionId), 2000, 'task 80')
    await waitFor(() => !service.runtime.activeStarts.has(first.id), 2000, 'task 80 start to settle')
    const sessionId = first.currentSessionId
    const key = `id:${first.workspaceId}`
    // Simulate a state written by 0.1.8 (no workspaceSessions record for the live task).
    await service.store.mutate(draft => { delete draft.workspaceSessions[key] })
    emitAssistant(env.agents.get(sessionId), '完成。\nPR_TOWER_STATUS: DONE\nPR_TOWER_SUMMARY: 完成 80')
    await service.reconcileAll()
    let record = service.store.snapshot().workspaceSessions[key]
    assert.ok(record, 'running task Session is adopted into workspaceSessions')
    assert.equal(record.sessionId, sessionId)
    assert.equal(record.roundsUsed, 1)
    await service.startQueued()
    const second = await waitFor(() => {
      const candidate = Object.values(service.store.snapshot().tasks).find(t => t.number === 81)
      return candidate && candidate.status === 'running' && candidate.currentSessionId ? candidate : null
    }, 2000, 'task 81 to reuse adopted Session')
    await waitFor(() => !service.runtime.activeStarts.has(second.id), 2000, 'task 81 start to settle')
    assert.equal(second.currentSessionId, sessionId)
    assert.equal(second.roundsUsed, 2)
    assert.equal(env.agents.created.length, 1)
    record = service.store.snapshot().workspaceSessions[key]
    assert.equal(record.roundsUsed, 2)
  } finally {
    await service.stop()
    await env.cleanup()
  }
})

test('reusing a shared workspace Session re-applies the new task worktree and review-only permissions', async () => {
  const { env, service } = await setup()
  try {
    await addWatch(service, env)
    addPr(env, { number: 90, mergeCommitSha: 'a'.repeat(40) })
    await service.pollAll()
    await service.startQueued()
    const first = await waitFor(() => Object.values(service.store.snapshot().tasks).find(t => t.number === 90 && t.status === 'running' && t.currentSessionId), 2000, 'task 90')
    await waitFor(() => !service.runtime.activeStarts.has(first.id), 2000, 'task 90 start to settle')
    const sessionId = first.currentSessionId
    assert.equal(env.agents.get(sessionId).permissionPreset, 'danger-full-access')
    emitAssistant(env.agents.get(sessionId), '完成。\nPR_TOWER_STATUS: DONE\nPR_TOWER_SUMMARY: 完成 90')
    await service.reconcileAll()

    await service.saveSettings({ mode: 'review', reviewPermissionPreset: 'read-only' })
    addPr(env, { number: 91, mergeCommitSha: 'b'.repeat(40) })
    await service.pollAll()
    await service.startQueued()
    const second = await waitFor(() => Object.values(service.store.snapshot().tasks).find(t => t.number === 91 && t.status === 'running' && t.currentSessionId), 2000, 'task 91')
    await waitFor(() => !service.runtime.activeStarts.has(second.id), 2000, 'task 91 start to settle')
    assert.equal(second.mode, 'review')
    assert.equal(second.currentSessionId, sessionId)
    assert.equal(second.fixBranch, null)
    assert.equal(second.currentSessionId, sessionId)
    const agent = env.agents.get(sessionId)
    assert.equal(agent.permissionPreset, 'read-only', 'reused Session drops write permissions for a review-only task')
    assert.equal(agent.session.header.workdir, second.worktreePath, 'reused Session switches to the detached review worktree')
    assert.notEqual(second.worktreePath, first.worktreePath)
    assert.ok(agent.followups[0].content[0].text.includes('仅审查'))
    assert.equal(env.agents.created.length, 1)
  } finally {
    await service.stop()
    await env.cleanup()
  }
})

test('a broken shared workspace Session is replaced with a fresh one when the next PR cannot resume it', async () => {
  const { env, service } = await setup()
  try {
    await addWatch(service, env)
    addPr(env, { number: 100, mergeCommitSha: 'a'.repeat(40) })
    await service.pollAll()
    await service.startQueued()
    const first = await waitFor(() => Object.values(service.store.snapshot().tasks).find(t => t.number === 100 && t.status === 'running' && t.currentSessionId), 2000, 'task 100')
    await waitFor(() => !service.runtime.activeStarts.has(first.id), 2000, 'task 100 start to settle')
    const brokenSession = first.currentSessionId
    emitAssistant(env.agents.get(brokenSession), '完成。\nPR_TOWER_STATUS: DONE\nPR_TOWER_SUMMARY: 完成 100')
    await service.reconcileAll()

    addPr(env, { number: 101, mergeCommitSha: 'b'.repeat(40) })
    await service.pollAll()
    const originalResume = env.agents.resume.bind(env.agents)
    env.agents.resume = async options => {
      if (options.resumeSessionId === brokenSession) throw new Error('persisted session is gone')
      return originalResume(options)
    }
    await service.startQueued()
    const second = await waitFor(() => Object.values(service.store.snapshot().tasks).find(t => t.number === 101 && t.status === 'running' && t.currentSessionId), 2000, 'task 101')
    await waitFor(() => !service.runtime.activeStarts.has(second.id), 2000, 'task 101 start to settle')
    assert.notEqual(second.currentSessionId, brokenSession)
    assert.equal(second.roundsUsed, 1)
    assert.equal(env.agents.created.length, 2)
    assert.equal(env.titles[1].title, 'PR 防护塔 · repo · 会话 2')
    const record = service.store.snapshot().workspaceSessions[`id:${first.workspaceId}`]
    assert.equal(record.sessionId, second.currentSessionId)
    assert.equal(record.sequence, 2)
    assert.equal(record.roundsUsed, 1)
    assert.ok(env.logs.warn.some(line => line.includes('could not reuse workspace session')))
  } finally {
    await service.stop()
    await env.cleanup()
  }
})

test('legacy state with two running tasks in one workspace keeps both Agents alive until they converge', async () => {
  const { env, service } = await setup()
  try {
    await addWatch(service, env)
    addPr(env, { number: 110, mergeCommitSha: 'a'.repeat(40) })
    addPr(env, { number: 111, mergeCommitSha: 'b'.repeat(40) })
    addPr(env, { number: 112, mergeCommitSha: 'c'.repeat(40) })
    await service.pollAll()
    const tasks = Object.values(service.store.snapshot().tasks).sort((a, b) => a.number - b.number)
    const [taskA, taskB, taskC] = tasks
    const createLegacy = async sessionId => {
      const handle = await env.agents.create({
        sessionId,
        meta: { cwd: env.repoDir, agentPreset: 'standard' },
        agentOptions: {},
        setup: async agentCtx => { agentCtx.mounted = 'standard' },
      })
      service.runtime.handles.set(sessionId, handle)
      return handle.agent
    }
    const agentA = await createLegacy('prtower-legacy-a')
    const agentB = await createLegacy('prtower-legacy-b')
    const at = new Date(env.now()).toISOString()
    await service.store.mutate(draft => {
      for (const [task, sessionId] of [[taskA, 'prtower-legacy-a'], [taskB, 'prtower-legacy-b']]) {
        const current = draft.tasks[task.id]
        current.status = 'running'
        current.phase = 'running'
        current.currentSessionId = sessionId
        current.sessionIds = [sessionId]
        current.roundsUsed = 1
        current.roundStartedAt = at
        current.roundStartedEventCount = 0
        current.lastStatus = 'running'
      }
    })
    emitAssistant(agentA, '继续 A。\nPR_TOWER_STATUS: CONTINUE\nPR_TOWER_SUMMARY: A 未完成')
    emitAssistant(agentB, '继续 B。\nPR_TOWER_STATUS: CONTINUE\nPR_TOWER_SUMMARY: B 未完成')
    await service.reconcileAll()
    const key = `id:${taskA.workspaceId}`
    assert.ok(env.agents.get('prtower-legacy-a'), 'first legacy Agent stays alive')
    assert.ok(env.agents.get('prtower-legacy-b'), 'second legacy Agent stays alive')
    assert.equal(service.store.snapshot().workspaceSessions[key].sessionId, 'prtower-legacy-a')
    assert.equal(service.store.snapshot().tasks[taskA.id].roundsUsed, 2)
    assert.equal(service.store.snapshot().tasks[taskB.id].roundsUsed, 2)
    assert.equal(agentA.followups.length, 1)
    assert.equal(agentB.followups.length, 1)

    // A second pass without a new assistant reply must not steal or dispose either live Agent.
    await service.reconcileAll()
    assert.ok(env.agents.get('prtower-legacy-a'))
    assert.ok(env.agents.get('prtower-legacy-b'))
    assert.equal(agentA.followups.length, 1)
    assert.equal(agentB.followups.length, 1)

    emitAssistant(agentA, '完成 A。\nPR_TOWER_STATUS: DONE\nPR_TOWER_SUMMARY: 完成 A')
    await service.reconcileAll()
    assert.equal(service.store.snapshot().tasks[taskA.id].status, 'done')
    assert.equal(env.agents.get('prtower-legacy-a'), undefined, 'finished legacy Agent is released')
    assert.ok(env.agents.get('prtower-legacy-b'), 'other legacy Agent is still running')
    assert.equal(service.store.snapshot().workspaceSessions[key].sessionId, 'prtower-legacy-b', 'sole remaining running task is adopted')

    emitAssistant(agentB, '完成 B。\nPR_TOWER_STATUS: DONE\nPR_TOWER_SUMMARY: 完成 B')
    await service.reconcileAll()
    assert.equal(service.store.snapshot().tasks[taskB.id].status, 'done')
    assert.equal(env.agents.get('prtower-legacy-b'), undefined)
    assert.equal(service.store.snapshot().workspaceSessions[key].sessionId, 'prtower-legacy-b')

    await service.startQueued()
    const third = await waitFor(() => {
      const candidate = service.store.snapshot().tasks[taskC.id]
      return candidate.status === 'running' && candidate.currentSessionId ? candidate : null
    }, 2000, 'task 112 to reuse adopted legacy Session')
    await waitFor(() => !service.runtime.activeStarts.has(third.id), 2000, 'task 112 start to settle')
    assert.equal(third.currentSessionId, 'prtower-legacy-b')
    assert.equal(third.roundsUsed, 3)
    assert.equal(env.agents.created.length, 2, 'no additional DSH Session is created for task 112')
    assert.ok(env.resumed.includes('prtower-legacy-b'))
  } finally {
    await service.stop()
    await env.cleanup()
  }
})

test('cancel keeps the workspace busy until the old Agent handle finishes disposing before reuse', async () => {
  const { env, service } = await setup()
  try {
    await addWatch(service, env)
    addPr(env, { number: 120, mergeCommitSha: 'a'.repeat(40) })
    addPr(env, { number: 121, mergeCommitSha: 'b'.repeat(40) })
    await service.pollAll()
    await service.startQueued()
    const first = await waitFor(() => Object.values(service.store.snapshot().tasks).find(t => t.number === 120 && t.status === 'running' && t.currentSessionId), 2000, 'task 120')
    await waitFor(() => !service.runtime.activeStarts.has(first.id), 2000, 'task 120 start to settle')
    const second = Object.values(service.store.snapshot().tasks).find(t => t.number === 121)
    const sessionId = first.currentSessionId
    const handle = service.runtime.handles.get(sessionId)
    const originalDispose = handle.dispose
    let releaseDispose
    const gate = new Promise(resolve => { releaseDispose = resolve })
    let disposeStarted = false
    handle.dispose = async () => {
      disposeStarted = true
      await gate
      await originalDispose()
    }
    const cancelling = service.cancelTask(first.id)
    await waitFor(() => service.store.snapshot().tasks[first.id].status === 'cancelled' && disposeStarted, 2000, 'cancel to enter slow dispose')
    await service.startQueued()
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(service.store.snapshot().tasks[second.id].status, 'queued', 'next task must wait while the old Agent handle is disposing')
    assert.ok(env.agents.get(sessionId), 'old Agent still exists until its dispose completes')
    releaseDispose()
    await cancelling
    assert.equal(env.agents.get(sessionId), undefined)
    await service.startQueued()
    const resumedTask = await waitFor(() => {
      const candidate = service.store.snapshot().tasks[second.id]
      return candidate.status === 'running' && candidate.currentSessionId ? candidate : null
    }, 2000, 'task 121 after dispose')
    await waitFor(() => !service.runtime.activeStarts.has(resumedTask.id), 2000, 'task 121 start to settle')
    assert.equal(resumedTask.currentSessionId, sessionId)
    assert.equal(resumedTask.roundsUsed, 2)
    assert.equal(env.agents.created.length, 1)
    assert.equal(env.agents.get(sessionId).followups.length, 1)
  } finally {
    await service.stop()
    await env.cleanup()
  }
})

test('finishing a task keeps the workspace busy until its Agent handle is disposed before the next reuse', async () => {
  const { env, service } = await setup()
  try {
    await addWatch(service, env)
    addPr(env, { number: 130, mergeCommitSha: 'a'.repeat(40) })
    addPr(env, { number: 131, mergeCommitSha: 'b'.repeat(40) })
    await service.pollAll()
    await service.startQueued()
    const first = await waitFor(() => Object.values(service.store.snapshot().tasks).find(t => t.number === 130 && t.status === 'running' && t.currentSessionId), 2000, 'task 130')
    await waitFor(() => !service.runtime.activeStarts.has(first.id), 2000, 'task 130 start to settle')
    const second = Object.values(service.store.snapshot().tasks).find(t => t.number === 131)
    const sessionId = first.currentSessionId
    const handle = service.runtime.handles.get(sessionId)
    const originalDispose = handle.dispose
    let releaseDispose
    const gate = new Promise(resolve => { releaseDispose = resolve })
    let disposeStarted = false
    handle.dispose = async () => {
      disposeStarted = true
      await gate
      await originalDispose()
    }
    emitAssistant(env.agents.get(sessionId), '完成。\nPR_TOWER_STATUS: DONE\nPR_TOWER_SUMMARY: 完成 130')
    const finishing = service.reconcileAll()
    await waitFor(() => service.store.snapshot().tasks[first.id].status === 'done' && disposeStarted, 2000, 'finish to enter slow dispose')
    await service.startQueued()
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(service.store.snapshot().tasks[second.id].status, 'queued', 'next task must wait for completed task Agent disposal')
    releaseDispose()
    await finishing
    await service.startQueued()
    const next = await waitFor(() => {
      const candidate = service.store.snapshot().tasks[second.id]
      return candidate.status === 'running' && candidate.currentSessionId ? candidate : null
    }, 2000, 'task 131 after finish dispose')
    await waitFor(() => !service.runtime.activeStarts.has(next.id), 2000, 'task 131 start to settle')
    assert.equal(next.currentSessionId, sessionId)
    assert.equal(next.roundsUsed, 2)
    assert.equal(env.agents.created.length, 1)
  } finally {
    await service.stop()
    await env.cleanup()
  }
})

test('retry waits for delayed old Agent disposal before the retried task reuses the shared Session', async () => {
  const { env, service } = await setup()
  try {
    await addWatch(service, env)
    addPr(env, { number: 140, mergeCommitSha: 'a'.repeat(40) })
    await service.pollAll()
    await service.startQueued()
    const first = await waitFor(() => Object.values(service.store.snapshot().tasks).find(t => t.number === 140 && t.status === 'running' && t.currentSessionId), 2000, 'task 140')
    await waitFor(() => !service.runtime.activeStarts.has(first.id), 2000, 'task 140 start to settle')
    const sessionId = first.currentSessionId
    const handle = service.runtime.handles.get(sessionId)
    const originalDispose = handle.dispose
    let releaseDispose
    const gate = new Promise(resolve => { releaseDispose = resolve })
    let disposeStarted = false
    handle.dispose = async () => {
      disposeStarted = true
      await gate
      await originalDispose()
    }
    // Simulate a failed task whose old Agent handle is still live when retry is requested.
    await service.store.mutate(draft => {
      const current = draft.tasks[first.id]
      current.status = 'error'
      current.phase = 'error'
      current.error = 'simulated failure'
    })
    const retrying = service.retryTask(first.id)
    await waitFor(() => service.store.snapshot().tasks[first.id].status === 'queued' && disposeStarted, 2000, 'retry to enter slow dispose')
    await service.startQueued()
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(service.store.snapshot().tasks[first.id].status, 'queued', 'retry task must not start before old handle disposal completes')
    assert.equal(env.agents.get(sessionId) !== undefined, true)
    releaseDispose()
    await retrying
    assert.equal(env.agents.get(sessionId), undefined)
    await service.startQueued()
    const retried = await waitFor(() => {
      const candidate = service.store.snapshot().tasks[first.id]
      return candidate.status === 'running' && candidate.currentSessionId ? candidate : null
    }, 2000, 'retried task')
    await waitFor(() => !service.runtime.activeStarts.has(retried.id), 2000, 'retried task start to settle')
    assert.equal(retried.currentSessionId, sessionId)
    assert.equal(retried.roundsUsed, 2)
    assert.equal(env.agents.created.length, 1)
  } finally {
    await service.stop()
    await env.cleanup()
  }
})

test('retrying an old task after other PRs used the shared Session uses the cumulative round and history warning', async () => {
  const { env, service } = await setup()
  try {
    await service.saveSettings({ maxRounds: 5 })
    await addWatch(service, env)
    addPr(env, { number: 150, mergeCommitSha: 'a'.repeat(40) })
    await service.pollAll()
    await service.startQueued()
    const first = await waitFor(() => Object.values(service.store.snapshot().tasks).find(t => t.number === 150 && t.status === 'running' && t.currentSessionId), 2000, 'task 150')
    await waitFor(() => !service.runtime.activeStarts.has(first.id), 2000, 'task 150 start to settle')
    const sessionId = first.currentSessionId
    await service.cancelTask(first.id)

    addPr(env, { number: 151, mergeCommitSha: 'b'.repeat(40) })
    await service.pollAll()
    await service.startQueued()
    const second = await waitFor(() => Object.values(service.store.snapshot().tasks).find(t => t.number === 151 && t.status === 'running' && t.currentSessionId), 2000, 'task 151')
    await waitFor(() => !service.runtime.activeStarts.has(second.id), 2000, 'task 151 start to settle')
    assert.equal(second.currentSessionId, sessionId)
    assert.equal(second.roundsUsed, 2)
    emitAssistant(env.agents.get(sessionId), '完成 151。\nPR_TOWER_STATUS: DONE\nPR_TOWER_SUMMARY: 完成 151')
    await service.reconcileAll()

    await service.retryTask(first.id)
    await service.startQueued()
    const retried = await waitFor(() => {
      const candidate = service.store.snapshot().tasks[first.id]
      return candidate.status === 'running' && candidate.currentSessionId ? candidate : null
    }, 2000, 'retried task 150')
    await waitFor(() => !service.runtime.activeStarts.has(retried.id), 2000, 'retried task start to settle')
    assert.equal(retried.currentSessionId, sessionId)
    assert.equal(retried.roundsUsed, 3)
    assert.equal(env.agents.created.length, 1)
    const prompt = env.agents.get(sessionId).followups[0].content[0].text
    assert.ok(prompt.includes('第 3/5 轮'))
    assert.ok(prompt.includes('共享会话说明'))
    assert.ok(prompt.includes('其他 PR'))
    assert.ok(prompt.includes('只作为历史上下文'))
    assert.ok(prompt.includes('此前执行摘要'))
  } finally {
    await service.stop()
    await env.cleanup()
  }
})

test('workspace Session rotates for agent preset, auto-approve, round-budget and resolved default model changes', async () => {
  const { env, service } = await setup()
  try {
    await addWatch(service, env)
    const startAndFinish = async number => {
      await service.startQueued()
      const task = await waitFor(() => {
        const candidate = Object.values(service.store.snapshot().tasks).find(t => t.number === number)
        return candidate && candidate.status === 'running' && candidate.currentSessionId ? candidate : null
      }, 2000, `task ${number} to start`)
      await waitFor(() => !service.runtime.activeStarts.has(task.id), 2000, `task ${number} start to settle`)
      return task
    }
    const finish = async task => {
      emitAssistant(env.agents.get(task.currentSessionId), `完成 ${task.number}。\nPR_TOWER_STATUS: DONE\nPR_TOWER_SUMMARY: 完成 ${task.number}`)
      await service.reconcileAll()
    }
    addPr(env, { number: 160, mergeCommitSha: 'a'.repeat(40) })
    await service.pollAll()
    const first = await startAndFinish(160)
    await finish(first)

    await service.saveSettings({ agentPreset: 'reviewer' })
    addPr(env, { number: 161, mergeCommitSha: 'b'.repeat(40) })
    await service.pollAll()
    const byPreset = await startAndFinish(161)
    assert.notEqual(byPreset.currentSessionId, first.currentSessionId)
    assert.equal(env.agents.created.length, 2)
    assert.equal(env.agents.created[1].meta.agentPreset, 'reviewer')
    assert.equal(env.agents.created[1].agent.mountedPreset, 'reviewer')
    assert.equal(service.store.snapshot().workspaceSessions[`id:${first.workspaceId}`].agentPreset, 'reviewer')
    await finish(byPreset)

    await service.saveSettings({ autoApprove: false })
    addPr(env, { number: 162, mergeCommitSha: 'c'.repeat(40) })
    await service.pollAll()
    const byApproval = await startAndFinish(162)
    assert.notEqual(byApproval.currentSessionId, byPreset.currentSessionId)
    assert.equal(env.agents.created.length, 3)
    assert.notEqual(env.agents.created[2].agent.approvalPolicy, 'never')
    assert.equal(service.store.snapshot().workspaceSessions[`id:${first.workspaceId}`].autoApprove, false)
    await finish(byApproval)

    await service.saveSettings({ maxRounds: 7 })
    addPr(env, { number: 163, mergeCommitSha: 'd'.repeat(40) })
    await service.pollAll()
    const byRounds = await startAndFinish(163)
    assert.notEqual(byRounds.currentSessionId, byApproval.currentSessionId)
    assert.equal(env.agents.created.length, 4)
    assert.equal(service.store.snapshot().workspaceSessions[`id:${first.workspaceId}`].maxRounds, 7)
    assert.ok(env.agents.created[3].agent.followups[0].content[0].text.includes('第 1/7 轮'))
    await finish(byRounds)

    env.agentDefault.currentSelection = () => ({ provider: 'deepseek-official', model: 'deepseek-reasoner', reasoningEffort: 'high' })
    addPr(env, { number: 164, mergeCommitSha: 'e'.repeat(40) })
    await service.pollAll()
    const byDefaultModel = await startAndFinish(164)
    assert.notEqual(byDefaultModel.currentSessionId, byRounds.currentSessionId)
    assert.equal(env.agents.created.length, 5)
    assert.deepEqual(env.agents.created[4].agentOptions, { provider: 'deepseek-official', model: 'deepseek-reasoner', reasoningEffort: 'high' })
    assert.deepEqual(service.store.snapshot().workspaceSessions[`id:${first.workspaceId}`].agentOptions, { provider: 'deepseek-official', model: 'deepseek-reasoner', reasoningEffort: 'high' })
    await finish(byDefaultModel)

    addPr(env, { number: 165, mergeCommitSha: 'f'.repeat(40) })
    await service.pollAll()
    const reused = await startAndFinish(165)
    assert.equal(reused.currentSessionId, byDefaultModel.currentSessionId)
    assert.equal(reused.roundsUsed, 2)
    assert.equal(env.agents.created.length, 5)
  } finally {
    await service.stop()
    await env.cleanup()
  }
})

test('retrying an old task never disposes a shared Agent currently owned by another running task', async () => {
  const { env, service } = await setup()
  try {
    await service.saveSettings({ maxRounds: 5 })
    await addWatch(service, env)
    addPr(env, { number: 170, mergeCommitSha: 'a'.repeat(40) })
    await service.pollAll()
    await service.startQueued()
    const first = await waitFor(() => Object.values(service.store.snapshot().tasks).find(t => t.number === 170 && t.status === 'running' && t.currentSessionId), 2000, 'task 170')
    await waitFor(() => !service.runtime.activeStarts.has(first.id), 2000, 'task 170 start to settle')
    const sessionId = first.currentSessionId
    await service.cancelTask(first.id)

    addPr(env, { number: 171, mergeCommitSha: 'b'.repeat(40) })
    await service.pollAll()
    await service.startQueued()
    let ownerTask = await waitFor(() => Object.values(service.store.snapshot().tasks).find(t => t.number === 171 && t.status === 'running' && t.currentSessionId), 2000, 'task 171')
    await waitFor(() => !service.runtime.activeStarts.has(ownerTask.id), 2000, 'task 171 start to settle')
    assert.equal(ownerTask.currentSessionId, sessionId)
    assert.equal(ownerTask.roundsUsed, 2)
    const ownerAgent = env.agents.get(sessionId)
    assert.ok(ownerAgent)

    await service.retryTask(first.id)
    assert.equal(service.store.snapshot().tasks[first.id].status, 'queued')
    ownerTask = service.store.snapshot().tasks[ownerTask.id]
    assert.equal(ownerTask.status, 'running')
    assert.equal(env.agents.get(sessionId), ownerAgent, 'running task Agent must not be disposed by retrying an older task')
    assert.equal(service.runtime.handles.has(sessionId), true)
    assert.equal(ownerAgent.followups.length, 1)
    assert.equal(ownerTask.roundsUsed, 2)
    await service.startQueued()
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(service.store.snapshot().tasks[first.id].status, 'queued', 'older retry waits for the running task in the same workspace')
    assert.equal(service.store.snapshot().tasks[ownerTask.id].roundsUsed, 2)

    emitAssistant(ownerAgent, '完成 171。\nPR_TOWER_STATUS: DONE\nPR_TOWER_SUMMARY: 完成 171')
    await service.reconcileAll()
    assert.equal(service.store.snapshot().tasks[ownerTask.id].status, 'done')
    assert.equal(env.agents.get(sessionId), undefined)

    await service.startQueued()
    const retried = await waitFor(() => {
      const candidate = service.store.snapshot().tasks[first.id]
      return candidate.status === 'running' && candidate.currentSessionId ? candidate : null
    }, 2000, 'task 170 retry after owner finished')
    await waitFor(() => !service.runtime.activeStarts.has(retried.id), 2000, 'task 170 retry start to settle')
    assert.equal(retried.currentSessionId, sessionId)
    assert.equal(retried.roundsUsed, 3)
    assert.equal(env.agents.created.length, 1)
    assert.ok(env.agents.get(sessionId).followups[0].content[0].text.includes('第 3/5 轮'))
  } finally {
    await service.stop()
    await env.cleanup()
  }
})

test('merging a fix PR automatically cleans its merged worktree and local/remote branches', async () => {
  const { env, service } = await setup()
  try {
    await addWatch(service, env)
    addPr(env, { number: 31, mergeCommitSha: 'a'.repeat(40) })
    await service.pollAll()
    let task = await startTask(service, env)
    env.gh.setPull('kw-96/demo', {
      number: 32, title: '[PR Tower] fix demo', headBranch: task.fixBranch, baseBranch: task.baseBranch,
      merged: false, mergedAt: null, mergeCommitSha: null, headSha: 'd'.repeat(40), draft: true, state: 'open',
    })
    emitAssistant(env.agents.created[0].agent, '已修复并创建 PR。\nPR_TOWER_STATUS: DONE\nPR_TOWER_SUMMARY: 修复完成\nPR_TOWER_FIX_PR: https://github.com/kw-96/demo/pull/32')
    await service.reconcileAll()
    task = service.store.snapshot().tasks[task.id]
    assert.equal(task.cleanupState, undefined, 'open fix PR does not trigger cleanup')
    assert.equal(env.git.cleanupCalls.length, 0)

    const result = await service.mergeFixPr(task.id)
    assert.deepEqual(result, { merged: true, alreadyMerged: false, mergedAt: '2026-12-15T12:30:00.000Z' })
    await service.kickCleanup()
    const merged = service.store.snapshot().tasks[task.id]
    assert.equal(merged.status, 'done')
    assert.equal(merged.fixPrState, 'merged')
    assert.equal(merged.cleanupState, 'done')
    assert.ok(merged.cleanupAt)
    assert.equal(merged.cleanupReason, null)
    assert.equal(env.git.cleanupCalls.length, 1)
    const input = env.git.cleanupCalls[0]
    assert.equal(input.root, env.repoDir)
    assert.equal(input.worktreePath, task.worktreePath)
    assert.equal(input.branch, task.fixBranch)
    assert.equal(input.expectedHead, 'd'.repeat(40))
    assert.equal(input.baseBranch, 'main')
    assert.equal(input.remote, 'origin')
    const published = service.getSnapshot().tasks.find(item => item.id === task.id)
    assert.equal(published.cleanupState, 'done')
    assert.equal(published.cleanupAt, merged.cleanupAt)
    assert.equal(published.worktreePath, task.worktreePath, 'historical worktree path remains visible with cleanup status')

    const again = await service.mergeFixPr(task.id)
    assert.equal(again.alreadyMerged, true)
    assert.equal(env.git.cleanupCalls.length, 1, 'already merged task is not cleaned twice')
  } finally {
    await service.stop()
    await env.cleanup()
  }
})

test('polling cleans externally merged fix PRs and sweeps legacy merged tasks lacking cleanup state', async () => {
  const { env, service } = await setup()
  try {
    await addWatch(service, env)
    addPr(env, { number: 40, mergeCommitSha: 'a'.repeat(40) })
    await service.pollAll()
    const task = await startTask(service, env)
    env.gh.setPull('kw-96/demo', {
      number: 41, title: '[PR Tower] external merge', headBranch: task.fixBranch, baseBranch: task.baseBranch,
      merged: false, mergedAt: null, mergeCommitSha: null, headSha: 'd'.repeat(40), draft: false, state: 'open',
    })
    emitAssistant(env.agents.created[0].agent, '完成。\nPR_TOWER_STATUS: DONE\nPR_TOWER_SUMMARY: 完成\nPR_TOWER_FIX_PR: https://github.com/kw-96/demo/pull/41')
    await service.reconcileAll()
    assert.equal(env.git.cleanupCalls.length, 0)
    env.gh.setPull('kw-96/demo', {
      number: 41, title: '[PR Tower] external merge', headBranch: task.fixBranch, baseBranch: task.baseBranch,
      merged: true, mergedAt: '2026-12-16T03:00:00.000Z', mergeCommitSha: 'e'.repeat(40), headSha: 'd'.repeat(40), draft: false, state: 'merged',
    })
    await service.pollAll()
    await service.kickCleanup()
    const externallyMerged = service.store.snapshot().tasks[task.id]
    assert.equal(externallyMerged.fixPrState, 'merged')
    assert.equal(externallyMerged.cleanupState, 'done')
    assert.equal(env.git.cleanupCalls.length, 1)
    assert.equal(env.git.cleanupCalls[0].expectedHead, 'd'.repeat(40))

    // Simulate a merged task migrated from an older version: no cleanup fields, no fixPrHeadSha.
    addPr(env, { number: 42, mergeCommitSha: 'b'.repeat(40) })
    await service.pollAll()
    const legacy = Object.values(service.store.snapshot().tasks).find(item => item.number === 42)
    assert.equal(legacy.cleanupState, undefined)
    await service.store.mutate(draft => {
      const current = draft.tasks[legacy.id]
      current.status = 'done'
      current.phase = 'done'
      current.fixPrUrl = 'https://github.com/kw-96/demo/pull/43'
      current.fixPrState = 'merged'
      current.fixPrMergedAt = '2026-12-17T02:00:00.000Z'
      delete current.cleanupState
      delete current.cleanupAt
      delete current.cleanupReason
    })
    const callsBefore = env.git.cleanupCalls.length
    await service.pollAll()
    await service.kickCleanup()
    const swept = service.store.snapshot().tasks[legacy.id]
    assert.equal(swept.cleanupState, 'done')
    assert.equal(env.git.cleanupCalls.length, callsBefore + 1, 'merged task without cleanup state is swept')
    assert.equal(env.git.cleanupCalls.at(-1).worktreePath, legacy.worktreePath)
    assert.equal(env.git.cleanupCalls.at(-1).expectedHead, null, 'legacy task without fixPrHeadSha lets GitClient prove head or skip')
  } finally {
    await service.stop()
    await env.cleanup()
  }
})

test('cleanup keeps unsafe worktrees, retries transient errors, and rejects paths outside the plugin root', async () => {
  const { env, service } = await setup()
  try {
    await addWatch(service, env)
    addPr(env, { number: 50, mergeCommitSha: 'a'.repeat(40) })
    await service.pollAll()
    const task = await startTask(service, env)
    env.gh.setPull('kw-96/demo', {
      number: 51, title: '[PR Tower] cleanup states', headBranch: task.fixBranch, baseBranch: task.baseBranch,
      merged: false, mergedAt: null, mergeCommitSha: null, headSha: 'd'.repeat(40), draft: false, state: 'open',
    })
    emitAssistant(env.agents.created[0].agent, '完成。\nPR_TOWER_STATUS: DONE\nPR_TOWER_SUMMARY: 完成\nPR_TOWER_FIX_PR: https://github.com/kw-96/demo/pull/51')
    await service.reconcileAll()
    env.git.cleanupHandler = async () => ({ cleaned: false, skipped: '隔离工作区有未提交或未跟踪的改动，已保留：?? notes.txt' })
    await service.mergeFixPr(task.id)
    await service.kickCleanup()
    let current = service.store.snapshot().tasks[task.id]
    assert.equal(current.status, 'done')
    assert.equal(current.fixPrState, 'merged')
    assert.equal(current.cleanupState, 'skipped')
    assert.match(current.cleanupReason, /未提交或未跟踪/)
    assert.equal(current.cleanupAt, null)
    assert.equal(env.git.cleanupCalls.length, 1)
    await service.pollAll()
    await service.kickCleanup()
    assert.equal(env.git.cleanupCalls.length, 1, 'explicitly skipped worktrees are not retried on every poll')
    assert.equal(service.getSnapshot().tasks.find(item => item.id === task.id).cleanupReason, current.cleanupReason)

    // Transient cleanup failures are recorded but do not undo the merged state, and are retried later.
    await service.store.mutate(draft => {
      const target = draft.tasks[task.id]
      target.cleanupState = null
      target.cleanupReason = null
    })
    env.git.cleanupHandler = null
    env.git.cleanupError = new Error('remote push failed')
    await service.pollAll()
    await service.kickCleanup()
    current = service.store.snapshot().tasks[task.id]
    assert.equal(current.status, 'done')
    assert.equal(current.fixPrState, 'merged')
    assert.equal(current.cleanupState, 'error')
    assert.match(current.cleanupReason, /remote push failed/)
    assert.equal(current.cleanupAt, null)
    assert.equal(env.git.cleanupCalls.length, 2)
    env.git.cleanupError = null
    await service.pollAll()
    await service.kickCleanup()
    current = service.store.snapshot().tasks[task.id]
    assert.equal(current.cleanupState, 'done')
    assert.ok(current.cleanupAt)
    assert.equal(current.cleanupReason, null)
    assert.equal(env.git.cleanupCalls.length, 3)

    // A task whose worktree path is outside the plugin's own worktree root never reaches Git cleanup.
    addPr(env, { number: 52, mergeCommitSha: 'b'.repeat(40) })
    await service.pollAll()
    const outside = Object.values(service.store.snapshot().tasks).find(item => item.number === 52)
    await service.store.mutate(draft => {
      const target = draft.tasks[outside.id]
      target.status = 'done'
      target.phase = 'done'
      target.worktreePath = path.join(env.root, 'outside-worktree')
      target.fixPrState = 'merged'
      target.fixPrMergedAt = '2026-12-17T02:00:00.000Z'
    })
    const callsBefore = env.git.cleanupCalls.length
    await service.pollAll()
    await service.kickCleanup()
    const guarded = service.store.snapshot().tasks[outside.id]
    assert.equal(guarded.cleanupState, 'skipped')
    assert.match(guarded.cleanupReason, /不在 PR 防护塔管理目录内/)
    assert.equal(env.git.cleanupCalls.length, callsBefore, 'unsafe outside path is never passed to Git cleanup')
  } finally {
    await service.stop()
    await env.cleanup()
  }
})

test('ignored files keep merged worktrees by default and are removed after explicit cleanupIgnoredArtifacts opt-in', async () => {
  const { env, service } = await setup()
  try {
    await addWatch(service, env)
    addPr(env, { number: 60, mergeCommitSha: 'a'.repeat(40) })
    await service.pollAll()
    const task = await startTask(service, env)
    env.gh.setPull('kw-96/demo', {
      number: 61, title: '[PR Tower] ignored artifacts', headBranch: task.fixBranch, baseBranch: task.baseBranch,
      merged: false, mergedAt: null, mergeCommitSha: null, headSha: 'd'.repeat(40), draft: false, state: 'open',
    })
    emitAssistant(env.agents.created[0].agent, '完成。\nPR_TOWER_STATUS: DONE\nPR_TOWER_SUMMARY: 完成\nPR_TOWER_FIX_PR: https://github.com/kw-96/demo/pull/61')
    await service.reconcileAll()
    env.git.cleanupHandler = async input => {
      if (input.includeIgnored !== true) return { cleaned: false, code: 'ignored-files', skipped: '隔离工作区存在被 .gitignore 忽略的本地文件/目录，已保留：!! .env' }
      return { cleaned: true, removedWorktree: true, deletedLocalBranch: true, deletedRemoteBranch: true, head: input.expectedHead }
    }
    await service.mergeFixPr(task.id)
    await service.kickCleanup()
    let current = service.store.snapshot().tasks[task.id]
    assert.equal(current.cleanupState, 'skipped')
    assert.equal(current.cleanupCode, 'ignored-files')
    assert.match(current.cleanupReason, /\.env/)
    assert.equal(env.git.cleanupCalls.length, 1)
    assert.equal(env.git.cleanupCalls[0].includeIgnored, false, 'ignored files are protected by default')
    await service.pollAll()
    await service.kickCleanup()
    assert.equal(env.git.cleanupCalls.length, 1, 'ignored skip is not retried while the setting stays off')

    await service.saveSettings({ cleanupIgnoredArtifacts: true })
    await service.kickCleanup()
    current = service.store.snapshot().tasks[task.id]
    assert.equal(current.cleanupState, 'done')
    assert.equal(current.cleanupCode, null)
    assert.equal(current.cleanupReason, null)
    assert.equal(env.git.cleanupCalls.length, 2, 'opt-in triggers cleanup of previously ignored-only merged worktrees')
    assert.equal(env.git.cleanupCalls[1].includeIgnored, true)
  } finally {
    await service.stop()
    await env.cleanup()
  }
})

test('cleanup runs in a background single-flight worker and does not block merge RPCs or polling', async () => {
  const { env, service } = await setup()
  let releaseMergeCleanup
  let releasePollCleanup
  try {
    await addWatch(service, env)
    addPr(env, { number: 70, mergeCommitSha: 'a'.repeat(40) })
    await service.pollAll()
    const task = await startTask(service, env)
    env.gh.setPull('kw-96/demo', {
      number: 71, title: '[PR Tower] slow cleanup', headBranch: task.fixBranch, baseBranch: task.baseBranch,
      merged: false, mergedAt: null, mergeCommitSha: null, headSha: 'd'.repeat(40), draft: false, state: 'open',
    })
    emitAssistant(env.agents.created[0].agent, '完成。\nPR_TOWER_STATUS: DONE\nPR_TOWER_SUMMARY: 完成\nPR_TOWER_FIX_PR: https://github.com/kw-96/demo/pull/71')
    await service.reconcileAll()
    const mergeGate = new Promise(resolve => { releaseMergeCleanup = resolve })
    let mergeCleanupStarted = false
    env.git.cleanupHandler = async () => {
      mergeCleanupStarted = true
      await mergeGate
      return { cleaned: true, removedWorktree: true, deletedLocalBranch: true, deletedRemoteBranch: true }
    }
    const mergeOutcome = await Promise.race([
      service.mergeFixPr(task.id).then(() => 'resolved'),
      new Promise(resolve => setTimeout(() => resolve('blocked'), 250)),
    ])
    assert.equal(mergeOutcome, 'resolved', 'merge RPC returns without waiting for slow cleanup')
    await waitFor(() => mergeCleanupStarted, 2000, 'background cleanup starts')
    assert.equal(service.store.snapshot().tasks[task.id].fixPrState, 'merged')
    assert.notEqual(service.store.snapshot().tasks[task.id].cleanupState, 'done')
    assert.ok(service.runtime.cleanupSweep, 'cleanup worker is running in background')
    releaseMergeCleanup()
    await service.kickCleanup()
    assert.equal(service.store.snapshot().tasks[task.id].cleanupState, 'done')

    // A slow cleanup sweep for a legacy merged task must not keep pollAll/polling occupied.
    addPr(env, { number: 72, mergeCommitSha: 'b'.repeat(40) })
    await service.pollAll()
    const legacy = Object.values(service.store.snapshot().tasks).find(item => item.number === 72)
    await service.store.mutate(draft => {
      const target = draft.tasks[legacy.id]
      target.status = 'done'
      target.phase = 'done'
      target.fixPrState = 'merged'
      target.fixPrMergedAt = '2026-12-17T02:00:00.000Z'
    })
    const pollGate = new Promise(resolve => { releasePollCleanup = resolve })
    let pollCleanupStarted = false
    env.git.cleanupHandler = async () => {
      pollCleanupStarted = true
      await pollGate
      return { cleaned: true, removedWorktree: true, deletedLocalBranch: true, deletedRemoteBranch: true }
    }
    const pollOutcome = await Promise.race([
      service.pollAll().then(() => 'resolved'),
      new Promise(resolve => setTimeout(() => resolve('blocked'), 250)),
    ])
    assert.equal(pollOutcome, 'resolved', 'pollAll returns without waiting for slow cleanup')
    assert.equal(service.runtime.polling, false, 'polling lock is released while cleanup continues in background')
    await waitFor(() => pollCleanupStarted, 2000, 'legacy cleanup starts in background')
    assert.notEqual(service.store.snapshot().tasks[legacy.id].cleanupState, 'done')
    releasePollCleanup()
    await service.kickCleanup()
    assert.equal(service.store.snapshot().tasks[legacy.id].cleanupState, 'done')
  } finally {
    if (releaseMergeCleanup) releaseMergeCleanup()
    if (releasePollCleanup) releasePollCleanup()
    await service.stop()
    await env.cleanup()
  }
})

test('legacy terminal conflict tasks are queued for automatic repair, continue with the conflict prompt, and merge after push', async () => {
  const { env, service } = await setup()
  try {
    await service.saveSettings({ autoMergeFixPr: false, maxConflictRepairs: 2 })
    await addWatch(service, env)
    addPr(env, { number: 400, mergeCommitSha: 'a'.repeat(40) })
    await service.pollAll()
    const task = await startTask(service, env)
    const sessionId = task.currentSessionId
    env.gh.setPull('kw-96/demo', {
      number: 401, title: '[PR Tower] legacy conflict', headBranch: task.fixBranch, baseBranch: task.baseBranch,
      merged: false, mergedAt: null, mergeCommitSha: null, headSha: 'd'.repeat(40), draft: false, state: 'open',
      mergeable: false, mergeableState: 'dirty',
    })
    emitAssistant(env.agents.created[0].agent, '完成。\nPR_TOWER_STATUS: DONE\nPR_TOWER_SUMMARY: 完成\nPR_TOWER_FIX_PR: https://github.com/kw-96/demo/pull/401')
    await service.reconcileAll()
    assert.equal(service.store.snapshot().tasks[task.id].autoMergeRequestedAt, null)
    // Simulate a state left by 0.2.2 after auto merge hit a terminal conflict.
    await service.store.mutate(draft => {
      draft.settings.autoMergeFixPr = true
      const current = draft.tasks[task.id]
      current.autoMergeRequestedAt = '2026-12-17T03:00:00.000Z'
      current.autoMergeAttempts = 1
      current.autoMergeError = '修复 PR 与目标分支存在合并冲突，无法合并；请更新修复分支并解决冲突后重试。'
      current.autoMergeErrorCode = 'PRTOWER_PR_CONFLICT'
      current.autoMergeTerminal = true
      current.autoMergeTerminalHeadSha = 'd'.repeat(40)
      current.fixPrState = 'open'
    })
    await service.kickAutoMerge()
    const repairing = await waitFor(() => {
      const current = service.store.snapshot().tasks[task.id]
      return current.status === 'running' && current.phase === 'resolving-conflicts' && current.currentSessionId ? current : null
    }, 2000, 'legacy terminal conflict to queue repair')
    await waitFor(() => !service.runtime.activeStarts.has(repairing.id), 2000, 'legacy conflict repair to settle')
    assert.equal(repairing.conflictRepairCount, 1)
    assert.equal(repairing.currentSessionId, sessionId)
    assert.equal(repairing.roundsUsed, 2)
    assert.equal(repairing.autoMergeTerminal, false)
    assert.equal(repairing.autoMergeError, null)
    assert.equal(repairing.autoMergeAttempts, 1, 'legacy scan queues repair without a redundant merge attempt')
    const repairAgent = env.agents.get(sessionId)
    assert.ok(repairAgent.followups[0].content[0].text.includes('自动冲突修复'))

    emitAssistant(repairAgent, '已解决部分冲突，继续验证。\nPR_TOWER_STATUS: CONTINUE\nPR_TOWER_SUMMARY: 已合并目标分支，剩余测试调整')
    await service.reconcileAll()
    const continuing = service.store.snapshot().tasks[task.id]
    assert.equal(continuing.status, 'running')
    assert.equal(continuing.roundsUsed, 3)
    assert.equal(repairAgent.followups.length, 2)
    const continuation = repairAgent.followups[1].content[0].text
    assert.ok(continuation.includes('继续上一轮冲突修复工作'))
    assert.ok(continuation.includes('自动冲突修复'))
    assert.ok(continuation.includes('剩余测试调整'))
    assert.ok(continuation.includes('累计第 3/50 轮'))
    assert.equal(env.gh.calls.some(([name]) => name === 'merge'), false)

    const pr = env.gh.prs.get('kw-96/demo#401')
    pr.headSha = 'e'.repeat(40)
    pr.mergeable = true
    pr.mergeableState = 'clean'
    emitAssistant(repairAgent, '冲突已解决并验证推送。\nPR_TOWER_STATUS: DONE\nPR_TOWER_SUMMARY: 冲突修复完成\nPR_TOWER_FIX_PR: https://github.com/kw-96/demo/pull/401')
    await service.reconcileAll()
    await service.kickAutoMerge()
    const merged = service.store.snapshot().tasks[task.id]
    assert.equal(merged.status, 'done')
    assert.equal(merged.fixPrMergedAt, '2026-12-15T12:30:00.000Z')
    assert.equal(merged.fixPrState, 'merged')
    assert.equal(merged.conflictRepairCount, 1)
    assert.equal(merged.autoMergeAttempts, 2)
    assert.equal(env.gh.calls.filter(([name]) => name === 'merge').length, 1)
  } finally {
    await service.stop()
    await env.cleanup()
  }
})

test('automatic conflict repair respects maxConflictRepairs and returns a persistent conflict to manual attention', async () => {
  const { env, service } = await setup()
  try {
    await service.saveSettings({ autoMergeFixPr: true, maxConflictRepairs: 1 })
    await addWatch(service, env)
    addPr(env, { number: 410, mergeCommitSha: 'a'.repeat(40) })
    await service.pollAll()
    const task = await startTask(service, env)
    env.gh.setPull('kw-96/demo', {
      number: 411, title: '[PR Tower] repeated conflict', headBranch: task.fixBranch, baseBranch: task.baseBranch,
      merged: false, mergedAt: null, mergeCommitSha: null, headSha: 'd'.repeat(40), draft: false, state: 'open',
      mergeable: false, mergeableState: 'dirty',
    })
    emitAssistant(env.agents.created[0].agent, '完成。\nPR_TOWER_STATUS: DONE\nPR_TOWER_SUMMARY: 完成\nPR_TOWER_FIX_PR: https://github.com/kw-96/demo/pull/411')
    await service.reconcileAll()
    await service.kickAutoMerge()
    const repairing = await waitFor(() => {
      const current = service.store.snapshot().tasks[task.id]
      return current.status === 'running' && current.phase === 'resolving-conflicts' && current.currentSessionId ? current : null
    }, 2000, 'first conflict repair')
    await waitFor(() => !service.runtime.activeStarts.has(repairing.id), 2000, 'first conflict repair to settle')
    const repairAgent = env.agents.get(repairing.currentSessionId)
    assert.ok(repairAgent)
    // Agent reports DONE but the PR is still conflicting: auto merge retries once, then budget is exhausted.
    emitAssistant(repairAgent, '已处理但仍有冲突。\nPR_TOWER_STATUS: DONE\nPR_TOWER_SUMMARY: 仍需进一步解决\nPR_TOWER_FIX_PR: https://github.com/kw-96/demo/pull/411')
    await service.reconcileAll()
    await service.kickAutoMerge()
    const current = service.store.snapshot().tasks[task.id]
    assert.equal(current.status, 'done')
    assert.equal(current.conflictRepairCount, 1)
    assert.equal(current.fixPrMergedAt, null)
    assert.equal(current.autoMergeAttempts, 2)
    assert.equal(current.autoMergeTerminal, true)
    assert.equal(current.autoMergeErrorCode, 'PRTOWER_PR_CONFLICT')
    assert.match(current.autoMergeError, /合并冲突/)
    assert.equal(env.agents.created.length, 1)
    assert.equal(env.gh.calls.filter(([name]) => name === 'merge').length, 0)
    await service.kickAutoMerge({ retryFailed: true })
    await service.pollAll()
    await service.kickAutoMerge({ retryFailed: true })
    const after = service.store.snapshot().tasks[task.id]
    assert.equal(after.conflictRepairCount, 1, 'exhausted budget does not queue another repair')
    assert.equal(after.status, 'done')
    assert.equal(after.autoMergeTerminal, true)
  } finally {
    await service.stop()
    await env.cleanup()
  }
})

test('concurrent startQueued calls serialize promotions and never start two tasks in the same workspace', async () => {
  const { env, service } = await setup()
  try {
    await service.saveSettings({ maxConcurrentTasks: 2 })
    await addWatch(service, env)
    addPr(env, { number: 420, mergeCommitSha: 'a'.repeat(40) })
    addPr(env, { number: 421, mergeCommitSha: 'b'.repeat(40) })
    await service.pollAll()
    await Promise.all([service.startQueued(), service.startQueued(), service.startQueued()])
    await waitFor(() => {
      const tasks = Object.values(service.store.snapshot().tasks)
      return tasks.some(t => t.status === 'running' && t.currentSessionId) && service.runtime.activeStarts.size === 0
    }, 2000, 'first queued task to start')
    await new Promise(resolve => setTimeout(resolve, 80))
    let tasks = Object.values(service.store.snapshot().tasks)
    assert.equal(tasks.filter(t => t.status === 'running').length, 1, 'only one same-workspace task is promoted')
    assert.equal(tasks.filter(t => t.status === 'queued').length, 1)
    assert.equal(env.agents.created.length, 1)
    await service.startQueued()
    await new Promise(resolve => setTimeout(resolve, 40))
    tasks = Object.values(service.store.snapshot().tasks)
    assert.equal(tasks.filter(t => t.status === 'running').length, 1, 'second task still waits while the first is running')
    assert.equal(tasks.filter(t => t.status === 'queued').length, 1)
  } finally {
    await service.stop()
    await env.cleanup()
  }
})

test('stop wins over an in-flight promotion pass and leaves queued tasks for the next Host start', async () => {
  const { env, service } = await setup()
  try {
    await addWatch(service, env)
    addPr(env, { number: 425, mergeCommitSha: 'a'.repeat(40) })
    await service.pollAll()
    const sweep = service.startQueued()
    await service.stop()
    await sweep
    await new Promise(resolve => setTimeout(resolve, 40))
    const task = Object.values(service.store.snapshot().tasks)[0]
    assert.equal(task.status, 'queued')
    assert.equal(task.phase, 'queued')
    assert.equal(task.currentSessionId, null)
    assert.equal(env.agents.created.length, 0, 'no Agent or Session starts after stop')
    assert.equal(service.runtime.handles.size, 0)
    assert.equal(service.runtime.startPromises.size, 0)
  } finally {
    await service.stop()
    await env.cleanup()
  }
})

test('stop waits for an in-flight task start and does not create a session after shutdown begins', async () => {
  const { env, service } = await setup()
  let releasePrepare = null
  let prepareEntered = false
  try {
    await addWatch(service, env)
    addPr(env, { number: 426, mergeCommitSha: 'b'.repeat(40) })
    await service.pollAll()
    const originalEnsure = env.git.ensureWorktree.bind(env.git)
    env.git.ensureWorktree = async input => {
      prepareEntered = true
      await new Promise(resolve => { releasePrepare = resolve })
      return originalEnsure(input)
    }
    const sweep = service.startQueued()
    await waitFor(() => prepareEntered, 2000, 'worktree preparation to start')
    let stopSettled = false
    const stopping = service.stop().then(() => { stopSettled = true })
    await new Promise(resolve => setTimeout(resolve, 40))
    assert.equal(stopSettled, false, 'stop waits for the in-flight task start')
    releasePrepare()
    await stopping
    await sweep
    const task = Object.values(service.store.snapshot().tasks)[0]
    assert.equal(task.status, 'queued', 'the interrupted promotion is returned to the queue')
    assert.equal(task.phase, 'queued')
    assert.equal(task.currentSessionId, null)
    assert.equal(env.agents.created.length, 0, 'no Session is created after stop was requested')
    assert.equal(service.runtime.handles.size, 0)
  } finally {
    if (releasePrepare) releasePrepare()
    await service.stop()
    await env.cleanup()
  }
})

test('conflict repair handoff at maxRounds keeps conflict instructions and succeeds in the successor shared Session', async () => {
  const { env, service } = await setup()
  try {
    await service.saveSettings({ autoMergeFixPr: true, maxConflictRepairs: 2, maxRounds: 2, maxHandoffs: 2 })
    await addWatch(service, env)
    addPr(env, { number: 430, mergeCommitSha: 'a'.repeat(40) })
    await service.pollAll()
    const task = await startTask(service, env)
    const originalSession = task.currentSessionId
    env.gh.setPull('kw-96/demo', {
      number: 431, title: '[PR Tower] conflict handoff', headBranch: task.fixBranch, baseBranch: task.baseBranch,
      merged: false, mergedAt: null, mergeCommitSha: null, headSha: 'd'.repeat(40), draft: false, state: 'open',
      mergeable: false, mergeableState: 'dirty',
    })
    emitAssistant(env.agents.created[0].agent, '完成。\nPR_TOWER_STATUS: DONE\nPR_TOWER_SUMMARY: 完成\nPR_TOWER_FIX_PR: https://github.com/kw-96/demo/pull/431')
    await service.reconcileAll()
    await service.kickAutoMerge()
    const repairing = await waitFor(() => {
      const current = service.store.snapshot().tasks[task.id]
      return current.status === 'running' && current.phase === 'resolving-conflicts' && current.currentSessionId ? current : null
    }, 2000, 'conflict repair round 2')
    await waitFor(() => !service.runtime.activeStarts.has(repairing.id), 2000, 'conflict repair round 2 to settle')
    assert.equal(repairing.currentSessionId, originalSession)
    assert.equal(repairing.roundsUsed, 2)
    const repairAgent = env.agents.get(originalSession)
    emitAssistant(repairAgent, [
      '已解决一半冲突，还需继续。',
      'PR_TOWER_HANDOFF_BEGIN',
      '已合并目标分支并解决路由冲突，剩余测试断言待调整。',
      'PR_TOWER_HANDOFF_END',
      'PR_TOWER_STATUS: CONTINUE',
      'PR_TOWER_SUMMARY: 部分冲突已解决',
    ].join('\n'))
    await service.reconcileAll()
    const handedOff = service.store.snapshot().tasks[task.id]
    assert.equal(handedOff.status, 'running')
    assert.equal(handedOff.phase, 'resolving-conflicts')
    assert.equal(handedOff.pendingKind, 'conflict', 'handoff keeps conflict repair mode')
    assert.equal(handedOff.handoffCount, 1)
    assert.equal(handedOff.conflictRepairCount, 1)
    assert.notEqual(handedOff.currentSessionId, originalSession)
    assert.equal(handedOff.roundsUsed, 1, 'successor shared Session starts at round 1 of its own budget')
    assert.equal(env.agents.created.length, 2)
    assert.equal(env.agents.get(originalSession), undefined, 'old conflict Session Agent is disposed after handoff')
    const successorAgent = env.agents.get(handedOff.currentSessionId)
    assert.ok(successorAgent)
    const prompt = successorAgent.followups[0].content[0].text
    for (const needle of [
      '自动冲突修复执行器', '新建本会话继续本次冲突修复', '已合并目标分支并解决路由冲突', 'deadbee fix finding',
      'git merge --no-edit FETCH_HEAD', 'git push origin ' + task.fixBranch, '禁止 force push', '不要创建新 PR', '不要合并任何 PR',
      '第 1/2 轮',
    ]) assert.ok(prompt.includes(needle), `conflict handoff prompt missing ${needle}`)
    assert.equal(prompt.includes('接力会话（第 2 个会话）'), false, 'successor uses conflict repair prompt rather than generic review prompt')

    const pr = env.gh.prs.get('kw-96/demo#431')
    pr.headSha = 'f'.repeat(40)
    pr.mergeable = true
    pr.mergeableState = 'clean'
    emitAssistant(successorAgent, '冲突全部解决并推送。\nPR_TOWER_STATUS: DONE\nPR_TOWER_SUMMARY: 冲突修复完成\nPR_TOWER_FIX_PR: https://github.com/kw-96/demo/pull/431')
    await service.reconcileAll()
    await service.kickAutoMerge()
    const merged = service.store.snapshot().tasks[task.id]
    assert.equal(merged.status, 'done')
    assert.equal(merged.fixPrState, 'merged')
    assert.equal(merged.fixPrMergedAt, '2026-12-15T12:30:00.000Z')
    assert.equal(merged.conflictRepairCount, 1)
    assert.equal(merged.handoffCount, 1)
    assert.equal(env.gh.calls.filter(([name]) => name === 'merge').length, 1)
  } finally {
    await service.stop()
    await env.cleanup()
  }
})

test('manually retrying a failed conflict repair keeps conflict instructions and the same fix PR', async () => {
  const { env, service } = await setup()
  try {
    await service.saveSettings({ autoMergeFixPr: true, maxConflictRepairs: 2 })
    await addWatch(service, env)
    addPr(env, { number: 440, mergeCommitSha: 'a'.repeat(40) })
    await service.pollAll()
    const task = await startTask(service, env)
    env.gh.setPull('kw-96/demo', {
      number: 441, title: '[PR Tower] retry conflict repair', headBranch: task.fixBranch, baseBranch: task.baseBranch,
      merged: false, mergedAt: null, mergeCommitSha: null, headSha: 'd'.repeat(40), draft: false, state: 'open',
      mergeable: false, mergeableState: 'dirty',
    })
    emitAssistant(env.agents.created[0].agent, '完成。\nPR_TOWER_STATUS: DONE\nPR_TOWER_SUMMARY: 完成\nPR_TOWER_FIX_PR: https://github.com/kw-96/demo/pull/441')
    await service.reconcileAll()
    await service.kickAutoMerge()
    const repairing = await waitFor(() => {
      const current = service.store.snapshot().tasks[task.id]
      return current.status === 'running' && current.phase === 'resolving-conflicts' && current.currentSessionId ? current : null
    }, 2000, 'conflict repair before failure')
    await waitFor(() => !service.runtime.activeStarts.has(repairing.id), 2000, 'conflict repair to settle')
    const sessionId = repairing.currentSessionId
    await service.failTask(task.id, 'conflict repair timed out')
    let failed = service.store.snapshot().tasks[task.id]
    assert.equal(failed.status, 'error')
    assert.equal(failed.pendingKind, 'conflict')
    assert.deepEqual(await service.retryTask(task.id), { retried: true })
    let retried = service.store.snapshot().tasks[task.id]
    assert.equal(retried.pendingKind, 'conflict')
    await service.startQueued()
    retried = await waitFor(() => {
      const current = service.store.snapshot().tasks[task.id]
      return current.status === 'running' && current.phase === 'resolving-conflicts' && current.currentSessionId ? current : null
    }, 2000, 'retried conflict repair')
    await waitFor(() => !service.runtime.activeStarts.has(retried.id), 2000, 'retried conflict repair to settle')
    assert.equal(retried.currentSessionId, sessionId)
    assert.equal(retried.conflictRepairCount, 1)
    assert.equal(retried.roundsUsed, 3)
    const prompt = env.agents.get(sessionId).followups[0].content[0].text
    assert.ok(prompt.includes('自动冲突修复'))
    assert.ok(prompt.includes('git merge --no-edit FETCH_HEAD'))
    assert.ok(prompt.includes('不要创建新 PR'))
    assert.equal(env.agents.created.length, 1)
  } finally {
    await service.stop()
    await env.cleanup()
  }
})

test('legacy DSH without workingDirectory creates a dedicated Session in each task worktree instead of reusing a fixed-cwd Session', async () => {
  const { env, service } = await setup()
  try {
    delete env.services.workingDirectory
    await service.saveSettings({ maxConcurrentTasks: 2 })
    await addWatch(service, env)
    addPr(env, { number: 460, title: 'legacy first', mergeCommitSha: 'a'.repeat(40) })
    addPr(env, { number: 461, title: 'legacy second', mergeCommitSha: 'b'.repeat(40) })
    await service.pollAll()
    await service.startQueued()
    const first = await waitFor(() => Object.values(service.store.snapshot().tasks).find(t => t.status === 'running' && t.currentSessionId), 2000, 'first legacy task')
    await waitFor(() => !service.runtime.activeStarts.has(first.id), 2000, 'first legacy task start to settle')
    assert.equal(first.roundsUsed, 1)
    assert.equal(env.agents.created.length, 1)
    assert.equal(env.agents.created[0].meta.cwd, first.worktreePath, 'legacy Session is created directly in the task worktree')
    assert.notEqual(first.worktreePath, first.workspacePath)
    assert.equal(env.workspaceSelections.length, 0)
    const workspace = env.workspaces.list()[0]
    assert.equal(workspace.attached.length, 0, 'legacy workspace registry is not asked to attach a worktree-cwd Session')
    assert.equal(workspace.sessionIds.includes(first.currentSessionId), false)
    const firstAgent = env.agents.created[0].agent
    const firstPrompt = firstAgent.followups[0].content[0].text
    assert.ok(firstPrompt.includes('PR：#460'))
    assert.equal(firstPrompt.includes('共享会话说明'), false)
    assert.ok(env.permissionPresets.some(entry => entry.sessionId === first.currentSessionId && entry.name === 'danger-full-access'))
    assert.ok(env.approvalPolicies.some(entry => entry.agentId === first.currentSessionId && entry.policy === 'never'))
    emitAssistant(firstAgent, '无需修改。\nPR_TOWER_STATUS: DONE\nPR_TOWER_SUMMARY: 完成第一个')
    await service.reconcileAll()
    const secondQueued = Object.values(service.store.snapshot().tasks).find(t => t.id !== first.id)
    assert.equal(secondQueued.status, 'queued')
    await service.startQueued()
    const second = await waitFor(() => {
      const current = service.store.snapshot().tasks[secondQueued.id]
      return current.status === 'running' && current.currentSessionId ? current : null
    }, 2000, 'second legacy task')
    await waitFor(() => !service.runtime.activeStarts.has(second.id), 2000, 'second legacy task start to settle')
    assert.notEqual(second.currentSessionId, first.currentSessionId, 'legacy mode never reuses a Session whose cwd cannot be switched')
    assert.equal(env.agents.created.length, 2)
    assert.equal(env.agents.created[1].meta.cwd, second.worktreePath)
    assert.equal(second.roundsUsed, 1)
    const secondAgent = env.agents.created[1].agent
    const secondPrompt = secondAgent.followups[0].content[0].text
    assert.ok(secondPrompt.includes('PR：#461'))
    assert.equal(secondPrompt.includes('共享会话说明'), false)
    assert.equal(workspace.attached.length, 0)
    const key = `id:${second.workspaceId}`
    const record = service.store.snapshot().workspaceSessions[key]
    assert.equal(record.sessionId, second.currentSessionId)
    assert.equal(record.sequence, 2)
    assert.equal(record.roundsUsed, 1)
    assert.ok(env.permissionPresets.some(entry => entry.sessionId === second.currentSessionId && entry.name === 'danger-full-access'))
  } finally {
    await service.stop()
    await env.cleanup()
  }
})

test('a running task carried over from a workspace-root Session is handed off to a dedicated Session in its legacy worktree', async () => {
  const { env, service } = await setup()
  try {
    await addWatch(service, env)
    addPr(env, { number: 470, title: 'legacy running upgrade', mergeCommitSha: 'a'.repeat(40) })
    await service.pollAll()
    await service.startQueued()
    const task = await waitFor(() => Object.values(service.store.snapshot().tasks).find(t => t.status === 'running' && t.currentSessionId), 2000, 'running task before legacy upgrade')
    await waitFor(() => !service.runtime.activeStarts.has(task.id), 2000, 'running task start to settle')
    const oldAgent = env.agents.get(task.currentSessionId)
    const oldSessionId = task.currentSessionId
    assert.ok(oldAgent)
    assert.notEqual(oldAgent.session.header.cwd, task.worktreePath, 'old Session was created in the workspace root')

    // Simulate the Host being upgraded from a plugin that ran on a legacy DSH without workingDirectory.
    delete env.services.workingDirectory
    await service.reconcileAll()
    const migrated = service.store.snapshot().tasks[task.id]
    assert.equal(migrated.status, 'running')
    assert.notEqual(migrated.currentSessionId, oldSessionId)
    assert.equal(migrated.handoffCount, 1)
    assert.equal(migrated.roundsUsed, 1)
    assert.equal(env.agents.get(oldSessionId), undefined, 'the workspace-root Agent is disposed')
    assert.equal(env.agents.created.length, 2)
    assert.equal(env.agents.created[1].meta.cwd, task.worktreePath)
    const newAgent = env.agents.get(migrated.currentSessionId)
    assert.ok(newAgent)
    const prompt = newAgent.followups[0].content[0].text
    assert.ok(prompt.includes('旧版 DSH 不支持切换工作目录'))
    assert.ok(prompt.includes(task.worktreePath))
    assert.ok(prompt.includes('会话恢复失败'))
    assert.equal(service.store.snapshot().workspaceSessions[`id:${task.workspaceId}`].sessionId, migrated.currentSessionId)
    const workspace = env.workspaces.list()[0]
    assert.equal(workspace.attached.includes(migrated.currentSessionId), false, 'legacy replacement Session is not attached to the root workspace')
  } finally {
    await service.stop()
    await env.cleanup()
  }
})

test('legacy workspace-root Session migration is not blocked by the task handoff budget', async () => {
  const { env, service } = await setup()
  try {
    await service.saveSettings({ maxRounds: 1, maxHandoffs: 0 })
    await addWatch(service, env)
    addPr(env, { number: 471, title: 'legacy running upgrade without handoff budget', mergeCommitSha: 'a'.repeat(40) })
    await service.pollAll()
    await service.startQueued()
    const task = await waitFor(() => Object.values(service.store.snapshot().tasks).find(t => t.status === 'running' && t.currentSessionId), 2000, 'running task before legacy upgrade')
    await waitFor(() => !service.runtime.activeStarts.has(task.id), 2000, 'running task start to settle')
    const oldSessionId = task.currentSessionId
    assert.ok(env.agents.get(oldSessionId))
    assert.equal(task.handoffCount, 0)
    assert.equal(task.maxHandoffs, 0, 'the task snapshot froze a zero handoff budget')

    // Simulate the Host being upgraded while the old workspace-root Session is still running.
    delete env.services.workingDirectory
    await service.reconcileAll()
    const migrated = service.store.snapshot().tasks[task.id]
    assert.equal(migrated.status, 'running', 'safety migration must proceed even when no ordinary relay is allowed')
    assert.equal(migrated.error, null)
    assert.notEqual(migrated.currentSessionId, oldSessionId)
    assert.equal(migrated.handoffCount, 1)
    assert.equal(migrated.roundsUsed, 1)
    assert.equal(env.agents.get(oldSessionId), undefined, 'the workspace-root Agent is disposed')
    assert.equal(env.agents.created.length, 2)
    assert.equal(env.agents.created[1].meta.cwd, task.worktreePath)
    const newAgent = env.agents.get(migrated.currentSessionId)
    assert.ok(newAgent)
    assert.ok(newAgent.followups[0].content[0].text.includes(task.worktreePath))

    // The bypass is scoped to the migration: an ordinary round-limit relay still respects maxHandoffs=0.
    emitAssistant(newAgent, '本轮未完成。\nPR_TOWER_STATUS: CONTINUE\nPR_TOWER_SUMMARY: 尚未完成')
    await service.reconcileAll()
    const blocked = service.store.snapshot().tasks[task.id]
    assert.equal(blocked.status, 'blocked')
    assert.equal(blocked.handoffCount, 1)
    assert.ok(blocked.summary.includes('已达到最大接力次数'))
    assert.equal(env.agents.created.length, 2, 'no ordinary successor Session is created beyond the budget')
  } finally {
    await service.stop()
    await env.cleanup()
  }
})

test('cleanup rejects linked worktree paths that resolve outside the managed root or redirect to another worktree', async () => {
  const { env, service } = await setup()
  const links = []
  try {
    await addWatch(service, env)
    addPr(env, { number: 80, mergeCommitSha: 'c'.repeat(40) })
    await service.pollAll()
    const task = Object.values(service.store.snapshot().tasks).find(item => item.number === 80)
    const worktreeRoot = service.worktreeRoot
    const outside = path.join(env.root, 'outside-user-worktree')
    const sibling = path.join(worktreeRoot, 'other-task-worktree')
    await mkdir(worktreeRoot, { recursive: true })
    await mkdir(outside)
    await mkdir(sibling)
    await mkdir(path.join(outside, 'nested'))
    const linkType = process.platform === 'win32' ? 'junction' : 'dir'
    const outsideLink = path.join(worktreeRoot, 'linked-outside')
    const siblingLink = path.join(worktreeRoot, 'linked-sibling')
    await symlink(outside, outsideLink, linkType)
    links.push(outsideLink)
    await symlink(sibling, siblingLink, linkType)
    links.push(siblingLink)
    await service.store.mutate(draft => {
      const current = draft.tasks[task.id]
      current.status = 'done'
      current.phase = 'done'
      current.fixPrUrl = 'https://github.com/kw-96/demo/pull/81'
      current.fixPrState = 'merged'
      current.fixPrMergedAt = '2026-12-17T02:00:00.000Z'
      current.fixPrHeadSha = 'd'.repeat(40)
      current.worktreePath = outsideLink
    })
    await service.kickCleanup()
    let current = service.store.snapshot().tasks[task.id]
    assert.equal(current.cleanupState, 'skipped')
    assert.equal(current.cleanupCode, 'unsafe-path')
    assert.match(current.cleanupReason, /符号链接/)
    assert.equal(env.git.cleanupCalls.length, 0, 'a link escaping the managed root never reaches Git cleanup')

    // A link to another worktree inside the same managed root must not redirect deletion either.
    await service.store.mutate(draft => {
      const target = draft.tasks[task.id]
      target.worktreePath = siblingLink
      target.cleanupState = null
      target.cleanupReason = null
      target.cleanupCode = null
      target.cleanupAt = null
    })
    await service.kickCleanup()
    current = service.store.snapshot().tasks[task.id]
    assert.equal(current.cleanupState, 'skipped')
    assert.equal(current.cleanupCode, 'unsafe-path')
    assert.match(current.cleanupReason, /符号链接/)
    assert.equal(env.git.cleanupCalls.length, 0)

    // An intermediate link is caught by comparing the resolved target with the expected managed path.
    await service.store.mutate(draft => {
      const target = draft.tasks[task.id]
      target.worktreePath = path.join(outsideLink, 'nested')
      target.cleanupState = null
      target.cleanupReason = null
      target.cleanupCode = null
      target.cleanupAt = null
    })
    await service.kickCleanup()
    current = service.store.snapshot().tasks[task.id]
    assert.equal(current.cleanupState, 'skipped')
    assert.equal(current.cleanupCode, 'unsafe-path')
    assert.match(current.cleanupReason, /解析后不在/)
    assert.equal(env.git.cleanupCalls.length, 0)
  } finally {
    for (const link of links) await unlink(link).catch(() => {})
    await service.stop()
    await env.cleanup()
  }
})

test('DSH 0.4 workspace environments without Workspace.path resolve directories for watches and Sessions', async () => {
  const { env, service } = await setup({ workspaceV3: true })
  try {
    const watch = await addWatch(service, env)
    const workspace = env.workspaces.list()[0]
    assert.equal(Object.prototype.hasOwnProperty.call(workspace, 'path'), false, 'DSH 0.4 Workspace has no path property')
    assert.equal(workspace.defaultEnvironmentId, 'env-ws-1')
    assert.equal(service.workspaceDirectory(workspace), env.repoDir)
    assert.equal(watch.workspacePath, env.repoDir)
    assert.equal(watch.workspaceTitle, path.basename(env.repoDir))

    addPr(env, { number: 480, title: 'DSH 0.4 workspace environment', mergeCommitSha: 'a'.repeat(40) })
    await service.pollAll()
    const task = await startTask(service, env)
    assert.equal(task.workspacePath, env.repoDir)
    assert.equal(env.agents.created[0].meta.cwd, env.repoDir)
    assert.ok(workspace.attached.includes(task.currentSessionId), 'modern sessions attach to the workspace')
    const record = service.store.snapshot().workspaceSessions[`id:${workspace.id}`]
    assert.equal(record.workspacePath, env.repoDir)
    assert.equal(record.title, `PR 防护塔 · ${path.basename(env.repoDir)} · 会话 1`)

    const watchById = await service.addWatch({ repo: 'kw-96/other', workspaceId: workspace.id })
    assert.equal(watchById.workspacePath, env.repoDir)
    assert.equal(watchById.workspaceTitle, workspace.title)
  } finally {
    await service.stop()
    await env.cleanup()
  }
})
