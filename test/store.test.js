import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  DEFAULT_SETTINGS, StateStore, createDefaultState, normalizeState, validateSettingsPatch,
} from '../src/host/store.js'

test('default settings include the 50-round handoff contract and safe loop guards', () => {
  assert.equal(DEFAULT_SETTINGS.maxRounds, 50)
  assert.equal(DEFAULT_SETTINGS.maxHandoffs, 2)
  assert.equal(DEFAULT_SETTINGS.maxConflictRepairs, 2)
  assert.equal(DEFAULT_SETTINGS.mode, 'review-fix')
  assert.equal(DEFAULT_SETTINGS.reviewPermissionPreset, 'read-only')
  assert.equal(DEFAULT_SETTINGS.autoMergeFixPr, false)
  assert.equal(DEFAULT_SETTINGS.cleanupIgnoredArtifacts, false)
  assert.equal(DEFAULT_SETTINGS.fixBranchPrefix, 'pr-tower/fix-')
  assert.equal(DEFAULT_SETTINGS.skipLabel, 'pr-tower:skip')
  assert.ok(DEFAULT_SETTINGS.pollIntervalSeconds >= 10)
})

test('validateSettingsPatch accepts valid patches and rejects invalid values', () => {
  const base = { ...DEFAULT_SETTINGS }
  const next = validateSettingsPatch(base, {
    mode: 'review', maxRounds: 80, maxHandoffs: 0, maxConflictRepairs: 4, pollIntervalSeconds: 30,
    provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'high',
  enabled: false, autoApprove: false, autoMergeFixPr: true, cleanupIgnoredArtifacts: true,
  })
  assert.equal(next.mode, 'review')
  assert.equal(next.maxRounds, 80)
  assert.equal(next.maxHandoffs, 0)
  assert.equal(next.maxConflictRepairs, 4)
  assert.equal(next.reasoningEffort, 'high')
  assert.equal(next.enabled, false)
  assert.equal(next.autoApprove, false)
  assert.equal(next.autoMergeFixPr, true)
  assert.equal(next.cleanupIgnoredArtifacts, true)
  for (const patch of [
    { mode: 'bad' }, { maxRounds: 0 }, { maxRounds: 201 }, { maxHandoffs: -1 }, { maxConflictRepairs: -1 }, { maxConflictRepairs: 11 }, { pollIntervalSeconds: 5 },
    { maxConcurrentTasks: 9 }, { provider: 'p' }, { reasoningEffort: 'high' }, { unknownKey: true },
    { fixBranchPrefix: '../evil' }, { ghCommand: '  ' }, { maxRounds: 1.5 },
    { reviewPermissionPreset: 'danger-full-access' }, { reviewPermissionPreset: 'workspace-write' },
  { autoMergeFixPr: 'true' }, { autoMergeFixPr: 1 }, { cleanupIgnoredArtifacts: 'true' }, { cleanupIgnoredArtifacts: 1 },
  ]) {
    assert.throws(() => validateSettingsPatch(base, patch), /PRTOWER|必须|未知|不能为空|只能|未指定|强制/, JSON.stringify(patch))
  }
})

test('normalizeState recovers from corrupt state and preserves valid tasks/watches', () => {
  const fallback = normalizeState(null)
  assert.equal(fallback.version, 1)
  assert.deepEqual(fallback.watches, [])
  assert.deepEqual(fallback.tasks, {})
  const raw = createDefaultState()
  raw.settings.maxRounds = 12
  raw.settings.autoMergeFixPr = true
  raw.watches.push({ id: 'w1', repo: 'kw-96/demo', since: '2026-01-01T00:00:00Z', workspacePath: '/tmp/demo' }, { id: 'bad', repo: 'not-a-repo' })
  raw.tasks.one = { status: 'running', sessionIds: ['s1'], roundsUsed: 3, handoffCount: 1 }
  raw.tasks.two = { status: 'weird' }
  raw.tasks.conflict = { status: 'queued', pendingKind: 'conflict', conflictRepairCount: 1 }
  raw.workspaceSessions = {
    'id:ws-1': {
      workspaceId: 'ws-1', workspacePath: '/tmp/demo', workspaceTitle: 'demo', sessionId: 'prtower-shared-1',
      sequence: 2, roundsUsed: 7, maxRounds: 50, agentPreset: 'standard',
      agentOptions: { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'medium' },
      autoApprove: true, title: 'PR 防护塔 · demo · 会话 2', lastTaskId: 'task-1',
    },
    'id:ws-bad': { workspaceId: 'ws-bad', workspacePath: '/tmp/bad' },
  }
  const state = normalizeState(raw)
  assert.equal(state.settings.maxRounds, 12)
  assert.equal(state.settings.autoMergeFixPr, true)
  assert.equal(state.watches.length, 1)
  assert.equal(state.watches[0].enabled, true)
  assert.equal(state.tasks.one.roundsUsed, 3)
  assert.equal(state.tasks.one.handoffCount, 1)
  assert.equal(state.tasks.two.status, 'error')
  assert.equal(state.tasks.two.pendingKind, 'initial')
  assert.equal(state.tasks.conflict.pendingKind, 'conflict')
  assert.equal(state.tasks.conflict.conflictRepairCount, 1)
  assert.equal(state.workspaceSessions['id:ws-1'].sessionId, 'prtower-shared-1')
  assert.equal(state.workspaceSessions['id:ws-1'].sequence, 2)
  assert.equal(state.workspaceSessions['id:ws-1'].roundsUsed, 7)
  assert.equal(state.workspaceSessions['id:ws-bad'], undefined)
  assert.deepEqual(createDefaultState().workspaceSessions, {})
  const legacy = createDefaultState()
  delete legacy.settings.autoMergeFixPr
  assert.equal(normalizeState(legacy).settings.autoMergeFixPr, false)
  assert.equal(normalizeState(legacy).settings.maxConflictRepairs, 2)
})

test('normalizeState ignores unknown settings keys from newer versions and keeps the remaining settings', () => {
  const raw = createDefaultState()
  raw.settings.autoApprove = false
  raw.settings.permissionPreset = 'workspace-write'
  raw.settings.autoMergeFixPr = true
  raw.settings.futureSettingFromNewerVersion = 'kept-out'
  const state = normalizeState(raw)
  assert.equal(state.settings.autoApprove, false)
  assert.equal(state.settings.permissionPreset, 'workspace-write')
  assert.equal(state.settings.autoMergeFixPr, true)
  assert.equal('futureSettingFromNewerVersion' in state.settings, false)
})

test('StateStore serializes mutations, writes atomically, and recovers a corrupt JSON file', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'prtower-store-'))
  try {
    const store = new StateStore(dir)
    await store.load()
    await Promise.all([
      store.mutate(draft => { draft.settings.titlePrefix = 'A' }),
      store.mutate(draft => { draft.settings.maxRounds = 7 }),
    ])
    const persisted = JSON.parse(await readFile(path.join(dir, 'state.json'), 'utf8'))
    assert.equal(persisted.settings.titlePrefix, 'A')
    assert.equal(persisted.settings.maxRounds, 7)
    const files = await readdir(dir)
    assert.ok(files.includes('state.json'))
    assert.equal(files.some(file => file.includes('.tmp-')), false)

    // A failed mutation must not poison the queue or overwrite committed state.
    await assert.rejects(store.mutate(() => { throw new Error('boom') }), /boom/)
    await store.mutate(draft => { draft.settings.maxRounds = 9 })
    assert.equal(store.snapshot().settings.maxRounds, 9)

    // Corrupt JSON is quarantined and replaced by a default state.
    await writeFile(path.join(dir, 'state.json'), '{not json')
    const recovered = new StateStore(dir)
    await recovered.load()
    assert.equal(recovered.snapshot().settings.maxRounds, 50)
    const after = await readdir(dir)
    assert.ok(after.some(file => file.startsWith('state.json.corrupt-')))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
