/** Durable JSON state for PR Tower. One file per DSH_HOME, atomic writes, serialized mutations. */

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { TowerError, clone, isRecord, nowIso } from './util.js'

export const STATE_VERSION = 1

export const DEFAULT_SETTINGS = Object.freeze({
  enabled: true,
  mode: 'review-fix',
  pollIntervalSeconds: 120,
  provider: '',
  model: '',
  reasoningEffort: '',
  agentPreset: 'standard',
  permissionPreset: 'danger-full-access',
  reviewPermissionPreset: 'read-only',
  autoApprove: true,
  autoMergeFixPr: false,
  cleanupIgnoredArtifacts: false,
  maxRounds: 50,
  maxHandoffs: 2,
  maxConflictRepairs: 2,
  maxConcurrentTasks: 1,
  roundTimeoutMinutes: 30,
  ghCommand: 'gh',
  gitCommand: 'git',
  remote: 'origin',
  fixBranchPrefix: 'pr-tower/fix-',
  skipLabel: 'pr-tower:skip',
  titlePrefix: 'PR 防护塔',
})

const INTEGER_BOUNDS = {
  pollIntervalSeconds: [10, 3600],
  maxRounds: [1, 200],
  maxHandoffs: [0, 10],
  maxConflictRepairs: [0, 10],
  maxConcurrentTasks: [1, 5],
  roundTimeoutMinutes: [1, 240],
}

const STRING_FIELDS = [
  'provider', 'model', 'reasoningEffort', 'agentPreset', 'permissionPreset',
  'reviewPermissionPreset', 'ghCommand', 'gitCommand', 'remote', 'fixBranchPrefix',
  'skipLabel', 'titlePrefix',
]

/** Build a fresh, detached state document. */
export function createDefaultState() {
  return {
    version: STATE_VERSION,
    settings: { ...DEFAULT_SETTINGS },
    watches: [],
    tasks: {},
    workspaceSessions: {},
    dismissed: {},
    cache: {
      repos: { fetchedAt: null, items: [], error: null },
      lastPollAt: null,
      lastPollError: null,
    },
    runtime: {
      lastPollAt: null,
      lastPollError: null,
    },
  }
}

/** @param {Record<string, unknown>} settings @param {Record<string, unknown>} patch */
function applySettingPatch(settings, patch) {
  if (!isRecord(patch)) throw new TowerError('设置补丁必须是对象', 'PRTOWER_INVALID_SETTINGS')
  for (const key of Object.keys(patch)) {
    if (!(key in DEFAULT_SETTINGS)) throw new TowerError(`未知设置项：${key}`, 'PRTOWER_INVALID_SETTINGS')
  }
  const next = { ...settings }
  for (const key of ['enabled', 'autoApprove', 'autoMergeFixPr', 'cleanupIgnoredArtifacts']) {
    if (patch[key] !== undefined) {
      if (typeof patch[key] !== 'boolean') throw new TowerError(`${key} 必须是布尔值`, 'PRTOWER_INVALID_SETTINGS')
      next[key] = patch[key]
    }
  }
  if (patch.mode !== undefined) {
    if (patch.mode !== 'review' && patch.mode !== 'review-fix') {
      throw new TowerError('mode 只能是 review 或 review-fix', 'PRTOWER_INVALID_SETTINGS')
    }
    next.mode = patch.mode
  }
  for (const [key, [min, max]] of Object.entries(INTEGER_BOUNDS)) {
    if (patch[key] === undefined) continue
    const value = Number(patch[key])
    if (!Number.isSafeInteger(value) || value < min || value > max) {
      throw new TowerError(`${key} 必须是 ${min}–${max} 的整数`, 'PRTOWER_INVALID_SETTINGS')
    }
    next[key] = value
  }
  for (const key of STRING_FIELDS) {
    if (patch[key] === undefined) continue
    if (typeof patch[key] !== 'string') throw new TowerError(`${key} 必须是字符串`, 'PRTOWER_INVALID_SETTINGS')
    const value = patch[key].trim()
    if (key === 'fixBranchPrefix') {
      if (!value || value.startsWith('/') || value.includes('..') || /\s/.test(value)) {
        throw new TowerError('fixBranchPrefix 必须是非空、无空白的相对分支前缀', 'PRTOWER_INVALID_SETTINGS')
      }
    }
    if (['agentPreset', 'permissionPreset', 'reviewPermissionPreset', 'ghCommand', 'gitCommand', 'remote'].includes(key) && !value) {
      throw new TowerError(`${key} 不能为空`, 'PRTOWER_INVALID_SETTINGS')
    }
    if (key === 'reviewPermissionPreset' && value !== 'read-only') {
      throw new TowerError('仅审查模式强制使用 read-only 权限预设，不可改为其他值', 'PRTOWER_INVALID_SETTINGS')
    }
    if (key === 'titlePrefix' && !value) {
      throw new TowerError('titlePrefix 不能为空', 'PRTOWER_INVALID_SETTINGS')
    }
    if (key === 'reasoningEffort') {
      next[key] = value
    } else {
      next[key] = value
    }
  }
  if ((next.provider === '') !== (next.model === '')) {
    throw new TowerError('provider 与 model 必须同时为空（跟随 DSH 默认）或同时填写', 'PRTOWER_INVALID_SETTINGS')
  }
  if (!next.model && next.reasoningEffort) {
    throw new TowerError('未指定模型时不能单独设置 reasoningEffort', 'PRTOWER_INVALID_SETTINGS')
  }
  return next
}

/**
 * Merge a patch into settings and validate the result.
 * @param {typeof DEFAULT_SETTINGS} current
 * @param {Record<string, unknown>} patch
 */
export function validateSettingsPatch(current, patch) {
  return applySettingPatch({ ...DEFAULT_SETTINGS, ...current }, patch)
}

/**
 * Normalize a persisted state document. Unknown/missing fields fall back to defaults.
 * @param {unknown} raw
 */
export function normalizeState(raw) {
  const base = createDefaultState()
  if (!isRecord(raw)) return base
  const state = base
  if (isRecord(raw.settings)) {
    try {
      // Older releases do not know fields added by newer ones; ignore unknown keys instead of
      // discarding the user's whole settings block. Invalid values for known keys still recover to defaults.
      const known = Object.fromEntries(Object.entries(raw.settings).filter(([key]) => key in DEFAULT_SETTINGS))
      state.settings = applySettingPatch(state.settings, known)
    } catch {
      // A single corrupt setting must not brick the watcher; recover to defaults and keep state readable.
      state.settings = { ...DEFAULT_SETTINGS }
    }
  }
  if (Array.isArray(raw.watches)) {
    state.watches = raw.watches.filter(isRecord).map(watch => ({
      id: typeof watch.id === 'string' ? watch.id : `watch-${randomUUID()}`,
      repo: typeof watch.repo === 'string' ? watch.repo : '',
      workspaceId: typeof watch.workspaceId === 'string' ? watch.workspaceId : '',
      workspacePath: typeof watch.workspacePath === 'string' ? watch.workspacePath : '',
      workspaceTitle: typeof watch.workspaceTitle === 'string' ? watch.workspaceTitle : '',
      branch: typeof watch.branch === 'string' ? watch.branch : '',
      enabled: watch.enabled !== false,
      since: typeof watch.since === 'string' ? watch.since : nowIso(),
      createdAt: typeof watch.createdAt === 'string' ? watch.createdAt : nowIso(),
      updatedAt: typeof watch.updatedAt === 'string' ? watch.updatedAt : nowIso(),
      lastPolledAt: typeof watch.lastPolledAt === 'string' ? watch.lastPolledAt : null,
      lastError: typeof watch.lastError === 'string' ? watch.lastError : null,
    })).filter(watch => /^[^/\s]+\/[^/\s]+$/.test(watch.repo))
  }
  if (isRecord(raw.tasks)) {
    for (const [id, task] of Object.entries(raw.tasks)) {
      if (!isRecord(task)) continue
      const statuses = new Set(['queued', 'running', 'done', 'blocked', 'error', 'cancelled'])
      const status = typeof task.status === 'string' && statuses.has(task.status) ? task.status : 'error'
      state.tasks[id] = {
        ...task,
        id,
        status,
        sessionIds: Array.isArray(task.sessionIds) ? task.sessionIds.filter(x => typeof x === 'string') : [],
        previousSessionIds: Array.isArray(task.previousSessionIds) ? task.previousSessionIds.filter(x => typeof x === 'string') : [],
        roundsUsed: Number.isFinite(task.roundsUsed) ? task.roundsUsed : 0,
        handoffCount: Number.isFinite(task.handoffCount) ? task.handoffCount : 0,
        retryCount: Number.isFinite(task.retryCount) ? task.retryCount : 0,
        pendingKind: task.pendingKind === 'retry' ? 'retry' : task.pendingKind === 'conflict' ? 'conflict' : 'initial',
        // A task marked running in a previous Host process has no live driver here; resume it on the next tick.
      }
    }
  }
  if (isRecord(raw.workspaceSessions)) {
    for (const [key, record] of Object.entries(raw.workspaceSessions)) {
      if (!isRecord(record) || typeof record.sessionId !== 'string' || !record.sessionId) continue
      if (typeof record.workspacePath !== 'string' || !record.workspacePath) continue
      const maxRounds = Number.isSafeInteger(record.maxRounds) && record.maxRounds > 0 ? record.maxRounds : DEFAULT_SETTINGS.maxRounds
      state.workspaceSessions[key] = {
        key,
        workspaceId: typeof record.workspaceId === 'string' ? record.workspaceId : '',
        workspacePath: record.workspacePath,
        workspaceTitle: typeof record.workspaceTitle === 'string' ? record.workspaceTitle : '',
        sessionId: record.sessionId,
        sequence: Number.isSafeInteger(record.sequence) && record.sequence > 0 ? record.sequence : 1,
        roundsUsed: Number.isFinite(record.roundsUsed) && record.roundsUsed >= 0 ? Math.floor(record.roundsUsed) : 0,
        maxRounds,
        agentPreset: typeof record.agentPreset === 'string' && record.agentPreset ? record.agentPreset : 'standard',
        agentOptions: isRecord(record.agentOptions) ? record.agentOptions : {},
        autoApprove: record.autoApprove !== false,
        title: typeof record.title === 'string' ? record.title : '',
        createdAt: typeof record.createdAt === 'string' ? record.createdAt : nowIso(),
        updatedAt: typeof record.updatedAt === 'string' ? record.updatedAt : nowIso(),
        lastTaskId: typeof record.lastTaskId === 'string' ? record.lastTaskId : null,
      }
    }
  }
  if (isRecord(raw.dismissed)) state.dismissed = raw.dismissed
  if (isRecord(raw.cache)) state.cache = { ...state.cache, ...raw.cache }
  if (isRecord(raw.runtime)) state.runtime = { ...state.runtime, ...raw.runtime }
  return state
}

export class StateStore {
  /** @param {string} stateDir */
  constructor(stateDir) {
    this.stateDir = stateDir
    this.file = path.join(stateDir, 'state.json')
    this.state = createDefaultState()
    this.queue = Promise.resolve()
    this.loaded = false
  }

  async load() {
    await fs.mkdir(this.stateDir, { recursive: true })
    try {
      const raw = await fs.readFile(this.file, 'utf8')
      this.state = normalizeState(JSON.parse(raw))
    } catch (error) {
      if (error && error.code !== 'ENOENT') {
        try {
          await fs.rename(this.file, `${this.file}.corrupt-${Date.now()}`)
        } catch {
          // Keep the original file in place if the backup rename fails; a fresh default is still usable.
        }
      }
      this.state = createDefaultState()
      await this.write(this.state)
    }
    this.loaded = true
    return this.state
  }

  snapshot() {
    return clone(this.state)
  }

  /** @param {Uint8Array | string} data */
  async atomicWrite(file, data) {
    await fs.mkdir(path.dirname(file), { recursive: true })
    const temp = `${file}.tmp-${process.pid}-${randomUUID()}`
    await fs.writeFile(temp, data)
    try {
      await fs.rename(temp, file)
    } catch (error) {
      await fs.rm(temp, { force: true }).catch(() => {})
      throw error
    }
  }

  async write(state) {
    await this.atomicWrite(this.file, `${JSON.stringify(state, null, 2)}\n`)
  }

  /**
   * Run a mutation against a writable draft and durably commit it before resolving.
   * Mutations are serialized; a failed mutation leaves the last committed state intact.
   * @template T
   * @param {(draft: any) => T | Promise<T>} fn
   * @returns {Promise<T>}
   */
  mutate(fn) {
    const run = this.queue.then(async () => {
      const draft = clone(this.state)
      const result = await fn(draft)
      this.state = normalizeState(draft)
      await this.write(this.state)
      return result
    })
    this.queue = run.then(() => undefined, () => undefined)
    return run
  }

  async flush() {
    await this.queue
  }

  async replaceForTests(state) {
    this.state = normalizeState(state)
    await this.write(this.state)
  }
}
