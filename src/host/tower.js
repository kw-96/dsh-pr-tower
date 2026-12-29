/** PR Tower Host orchestration: poll merged PRs, drive isolated DSH sessions, hand off at the round limit. */

import { randomUUID } from 'node:crypto'
import { promises as fs, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { GhClient } from './github.js'
import { GitClient } from './git.js'
import { parseAssistantStatus } from './prompt.js'
import { buildInitialPrompt, buildContinuationPrompt, buildSuccessorPrompt, buildConflictResolutionPrompt } from './prompt.js'
import { StateStore, validateSettingsPatch } from './store.js'
import {
  TowerError, clone, errorMessage, newId, normalizeRepo, nowIso, parsePullRequestUrl, repoSlug, safeMessage, truncate,
} from './util.js'

const FINISHED = new Set(['done', 'blocked', 'error', 'cancelled'])
const RETRYABLE = new Set(['error', 'blocked', 'cancelled'])
const AUTO_MERGE_TERMINAL_CODES = new Set([
  'PRTOWER_TASK_MISSING', 'PRTOWER_NO_FIX_PR', 'PRTOWER_NOT_MERGEABLE', 'PRTOWER_FIX_PR_MISMATCH',
  'PRTOWER_FIX_PR_HEAD_REPO_MISMATCH', 'PRTOWER_FIX_PR_BRANCH_MISMATCH', 'PRTOWER_FIX_PR_BASE_MISMATCH',
  'PRTOWER_PR_HEAD_MISSING', 'PRTOWER_PR_NOT_OPEN', 'PRTOWER_PR_CONFLICT', 'PRTOWER_PR_BEHIND', 'GH_NOT_FOUND',
])
const RECOVERABLE_AUTO_MERGE_CODES = new Set(['PRTOWER_PR_CONFLICT', 'PRTOWER_PR_BEHIND'])

/** @param {any} resource */
async function disposeAsync(resource) {
  if (!resource) return
  try {
    if (typeof resource[Symbol.asyncDispose] === 'function') await resource[Symbol.asyncDispose]()
    else if (typeof resource.dispose === 'function') await resource.dispose()
  } catch {
    // Releasing a preset scope is best-effort; the agent already owns its mounted context.
  }
}

/** Compare absolute filesystem paths, resolving symlinks/junctions when both exist and tolerating Windows case differences. */
async function sameFsPath(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string' || !left || !right) return false
  const a = path.resolve(left)
  const b = path.resolve(right)
  const same = (one, two) => process.platform === 'win32' ? one.toLowerCase() === two.toLowerCase() : one === two
  if (same(a, b)) return true
  try {
    const [realA, realB] = await Promise.all([fs.realpath(a), fs.realpath(b)])
    return same(realA, realB)
  } catch {
    return false
  }
}

/** Build a plain user-role message without importing DSH internals. */
export function makeUserMessage(text) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  }
}

/** Read the latest assistant text from a Session event list. */
export function extractLastAssistantText(events) {
  if (!Array.isArray(events)) return ''
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (!event || event.type !== 'assistant/message') continue
    const content = event.data && event.data.message && event.data.message.content
    if (!Array.isArray(content)) return ''
    const text = content
      .filter(block => block && block.type === 'text' && typeof block.text === 'string')
      .map(block => block.text)
      .join('\n')
    if (text.trim()) return text
  }
  return ''
}

/** Turn GitHub's mergeability fields into an actionable error; null means the merge may proceed. */
function mergeBlockerFor(pr) {
  const state = pr && typeof pr.mergeableState === 'string' ? pr.mergeableState.toLowerCase() : ''
  const mergeable = pr ? pr.mergeable : null
  if (state === 'dirty' || (mergeable === false && !state)) {
    return new TowerError('修复 PR 与目标分支存在合并冲突，无法合并；请更新修复分支并解决冲突后重试。', 'PRTOWER_PR_CONFLICT')
  }
  if (state === 'behind' && mergeable === false) {
    return new TowerError('修复分支落后于目标分支，且仓库要求分支保持最新，无法合并；请在 GitHub 更新修复分支后重试。', 'PRTOWER_PR_BEHIND')
  }
  if (state === 'blocked') {
    return new TowerError('修复 PR 暂不可合并：分支保护、必需检查或必需审核尚未满足。', 'PRTOWER_PR_BLOCKED')
  }
  if (state === 'draft') {
    return new TowerError('修复 PR 仍为 Draft，无法合并；请先标记为 Ready。', 'PRTOWER_PR_DRAFT')
  }
  if (state === 'unknown') {
    return new TowerError('GitHub 尚在计算修复 PR 的可合并状态，请稍后重试。', 'PRTOWER_PR_STATE_UNKNOWN')
  }
  return null
}

/** Map raw gh merge refusal messages to actionable blockers when refreshed PR state is inconclusive. */
function classifyGhMergeMessage(error) {
  const text = safeMessage(error, 1200).toLowerCase()
  if (!text) return null
  if (/(not up[ -]?to[ -]?date|must be up[ -]?to[ -]?date|out of date|head branch.*behind|behind the base)/.test(text)) {
    return new TowerError('修复分支落后于目标分支，且仓库要求分支保持最新，无法合并；请在 GitHub 更新修复分支后重试。', 'PRTOWER_PR_BEHIND')
  }
  if (/(merge commit cannot be cleanly created|merge conflict|conflicts? (?:with|in) the base)/.test(text)) {
    return new TowerError('修复 PR 与目标分支存在合并冲突，无法合并；请更新修复分支并解决冲突后重试。', 'PRTOWER_PR_CONFLICT')
  }
  if (/(base branch policy prohibits|required status check|required checks|approving review|review is required|branch protection|protected branch)/.test(text)) {
    return new TowerError('修复 PR 暂不可合并：分支保护、必需检查或必需审核尚未满足。', 'PRTOWER_PR_BLOCKED')
  }
  return null
}

/** Stable key for the DSH workspace that owns the shared Session. */
function workspaceKeyFor(task) {
  if (task && task.workspaceId) return `id:${task.workspaceId}`
  const resolved = path.resolve(task?.workspacePath || '')
  return `path:${process.platform === 'win32' ? resolved.toLowerCase() : resolved}`
}

function sameAgentOptions(left, right) {
  const a = left && typeof left === 'object' ? left : {}
  const b = right && typeof right === 'object' ? right : {}
  return ['provider', 'model', 'reasoningEffort'].every(key => String(a[key] || '') === String(b[key] || ''))
}

function publicTask(task) {
  return {
    id: task.id,
    repo: task.repo,
    number: task.number,
    title: task.title,
    url: task.url,
    author: task.author,
    mergeCommitSha: task.mergeCommitSha,
    baseBranch: task.baseBranch,
    headBranch: task.headBranch,
    mergedAt: task.mergedAt,
    status: task.status,
    phase: task.phase,
    mode: task.mode,
    workspaceId: task.workspaceId,
    workspacePath: task.workspacePath,
    worktreePath: task.worktreePath,
    cleanupState: task.cleanupState || null,
    cleanupAt: task.cleanupAt || null,
    cleanupReason: task.cleanupReason || null,
    cleanupCode: task.cleanupCode || null,
    fixBranch: task.fixBranch,
    fixPrUrl: task.fixPrUrl || null,
    fixPrMergedAt: task.fixPrMergedAt || null,
    fixPrMergeCommitSha: task.fixPrMergeCommitSha || null,
    fixPrState: task.fixPrState || null,
    fixPrDraft: task.fixPrDraft === undefined ? null : task.fixPrDraft,
    fixPrMergeError: task.fixPrMergeError || null,
    fixPrMergeErrorCode: task.fixPrMergeErrorCode || null,
    autoMergeRequestedAt: task.autoMergeRequestedAt || null,
    autoMergeAttemptedAt: task.autoMergeAttemptedAt || null,
    autoMergeAttempts: task.autoMergeAttempts || 0,
    autoMergeError: task.autoMergeError || null,
    autoMergeErrorCode: task.autoMergeErrorCode || null,
    autoMergeTerminal: task.autoMergeTerminal === true,
    sessionIds: task.sessionIds || [],
    currentSessionId: task.currentSessionId || null,
    previousSessionIds: task.previousSessionIds || [],
    roundsUsed: task.roundsUsed || 0,
    handoffCount: task.handoffCount || 0,
    maxRounds: task.maxRounds || null,
    maxHandoffs: Number.isFinite(task.maxHandoffs) ? task.maxHandoffs : null,
    retryCount: task.retryCount || 0,
    pendingKind: task.pendingKind || 'initial',
    conflictRepairCount: task.conflictRepairCount || 0,
    conflictRepairCode: task.conflictRepairCode || null,
    conflictRepairReason: task.conflictRepairReason || null,
    maxConflictRepairs: Number.isFinite(task.maxConflictRepairs) ? task.maxConflictRepairs : null,
    lastStatus: task.lastStatus || null,
    lastSummary: task.lastSummary || '',
    summary: task.summary || '',
    error: task.error || null,
    handoff: task.handoff ? {
      fromSessionId: task.handoff.fromSessionId,
      text: truncate(task.handoff.text || '', 6000),
      at: task.handoff.at,
      structured: task.handoff.structured === true,
    } : null,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    startedAt: task.startedAt || null,
    finishedAt: task.finishedAt || null,
    roundStartedAt: task.roundStartedAt || null,
  }
}

export class PrTowerService {
  /**
   * @param {any} ctx - DSH Host context.
   * @param {{ config?: Record<string, any>, stateDir?: string, github?: any, git?: any, now?: () => number, manualLoop?: boolean, repoLimit?: number }} [options]
   */
  constructor(ctx, options = {}) {
    this.ctx = ctx
    this.options = options
    const config = options.config || {}
    this.now = options.now || (() => Date.now())
    this.stateDir = path.resolve(
      options.stateDir || config.stateDir || path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'pr-tower'),
    )
    this.worktreeRoot = path.join(this.stateDir, 'worktrees')
    this.store = new StateStore(this.stateDir)
    this.github = options.github || new GhClient({ command: config.ghCommand || 'gh' })
    this.git = options.git || new GitClient({ command: config.gitCommand || 'git' })
    this.runtime = {
      stopped: false,
      tickTimer: null,
      ticking: false,
      polling: false,
      lastPollAttempt: null,
      lastTickAt: null,
      githubAuth: null,
      activeStarts: new Set(),
      startPromises: new Map(),
      processedIdle: new Map(),
      handles: new Map(),
      handleOwners: new Map(),
      mergingTasks: new Set(),
      cleaningTasks: new Set(),
      busyWorkspaces: new Map(),
      startQueuedSweep: null,
      startQueuedRequested: false,
      autoMergeSweep: null,
      autoMergeRetryRequested: false,
      autoMergeAbort: new AbortController(),
      cleanupSweep: null,
      cleanupRequested: false,
    }
    this.ready = null
  }

  /** @param {string} name */
  service(name) {
    const ctx = this.ctx
    try {
      if (typeof ctx.get === 'function') {
        const value = ctx.get(name)
        if (value !== undefined) return value
      }
    } catch {
      // Optional services can be absent in a reduced composition.
    }
    try {
      return ctx[name]
    } catch {
      return undefined
    }
  }

  /** @param {string} message */
  info(message) {
    try { this.ctx.logger?.info?.(`dsh-pr-tower: ${message}`) } catch { /* logging must not fail the watcher */ }
  }

  /** @param {string} message */
  warn(message) {
    try { this.ctx.logger?.warn?.(`dsh-pr-tower: ${message}`) } catch { /* logging must not fail the watcher */ }
  }

  /** Load state and start the background loop. Idempotent. */
  init() {
    if (this.ready) return this.ready
    this.ready = (async () => {
      await this.store.load()
      this.syncCliCommands(this.store.state.settings)
      if (!this.options.manualLoop) this.scheduleTick(1000)
      return this
    })()
    return this.ready
  }

  async stop() {
    this.runtime.stopped = true
    if (this.runtime.tickTimer) {
      clearTimeout(this.runtime.tickTimer)
      this.runtime.tickTimer = null
    }
    this.abortInFlightAutoMerge()
    if (this.runtime.autoMergeSweep) {
      try {
        await this.runtime.autoMergeSweep
      } catch (error) {
        this.warn(`auto merge sweep stopped with an error: ${safeMessage(error)}`)
      }
    }
    if (this.runtime.startQueuedSweep) {
      try {
        await this.runtime.startQueuedSweep
      } catch (error) {
        this.warn(`queued task sweep stopped with an error: ${safeMessage(error)}`)
      }
    }
    if (this.runtime.startPromises.size > 0) {
      await Promise.allSettled([...this.runtime.startPromises.values()])
    }
    if (this.runtime.cleanupSweep) {
      try {
        await this.runtime.cleanupSweep
      } catch (error) {
        this.warn(`cleanup sweep stopped with an error: ${safeMessage(error)}`)
      }
    }
    for (const sessionId of [...this.runtime.handles.keys()]) await this.disposeAgent(sessionId)
    try { await this.store.flush() } catch { /* shutdown is best effort */ }
  }

  /** @param {any} settings */
  syncCliCommands(settings) {
    if (settings.ghCommand) this.github.command = settings.ghCommand
    if (settings.gitCommand) this.git.command = settings.gitCommand
  }

  /** Release the live Agent handle for one Session; persisted Session data remains readable and resumable. */
  async disposeAgent(sessionId, ownerTaskId = null) {
    if (!sessionId) return false
    if (ownerTaskId) {
      const owner = this.runtime.handleOwners.get(sessionId)
      if (owner && owner !== ownerTaskId) {
        this.warn(`skip disposing session ${sessionId}: Agent belongs to task ${owner}, not ${ownerTaskId}`)
        return false
      }
      const usedByOther = Object.values(this.store.snapshot().tasks).some(task => task.id !== ownerTaskId && task.status === 'running' && task.currentSessionId === sessionId)
      if (usedByOther) {
        this.warn(`skip disposing session ${sessionId}: still used by another running task`)
        return false
      }
    }
    const handle = this.runtime.handles.get(sessionId)
    this.runtime.handles.delete(sessionId)
    this.runtime.handleOwners.delete(sessionId)
    if (!handle) return false
    try {
      await handle.dispose?.()
    } catch (error) {
      this.warn(`dispose session ${sessionId} failed: ${safeMessage(error, 200)}`)
    }
    return true
  }

  /** Keep a workspace busy (blocking new task promotion) until its current Agent handle is fully released. */
  holdWorkspace(task) {
    const key = task ? workspaceKeyFor(task) : null
    if (!key) return () => {}
    this.runtime.busyWorkspaces.set(key, (this.runtime.busyWorkspaces.get(key) || 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const remaining = (this.runtime.busyWorkspaces.get(key) || 1) - 1
      if (remaining <= 0) this.runtime.busyWorkspaces.delete(key)
      else this.runtime.busyWorkspaces.set(key, remaining)
    }
  }

  /** Freeze execution-related settings at task creation so later global edits cannot change an in-flight task. */
  taskSettingsSnapshot(settings) {
    return {
      agentPreset: settings.agentPreset,
      permissionPreset: settings.permissionPreset,
      reviewPermissionPreset: 'read-only',
      provider: settings.provider,
      model: settings.model,
      reasoningEffort: settings.reasoningEffort,
      autoApprove: settings.autoApprove,
      roundTimeoutMinutes: settings.roundTimeoutMinutes,
      maxRounds: settings.maxRounds,
      maxHandoffs: settings.maxHandoffs,
      maxConflictRepairs: settings.maxConflictRepairs,
    }
  }

  /** Effective settings for one task: its snapshot wins over current global settings. */
  effectiveSettings(task, settings) {
    const merged = { ...settings, ...(task?.agentPreset !== undefined ? { agentPreset: task.agentPreset } : {}) }
    if (task?.permissionPreset !== undefined) merged.permissionPreset = task.permissionPreset
    merged.reviewPermissionPreset = 'read-only'
    for (const key of ['provider', 'model', 'reasoningEffort', 'autoApprove', 'roundTimeoutMinutes', 'maxRounds', 'maxHandoffs', 'maxConflictRepairs']) {
      if (task?.[key] !== undefined) merged[key] = task[key]
    }
    return merged
  }

  /** Poll only when globally enabled, at least one watch is enabled, and the timer loop is active. */
  requestPollIfActive() {
    if (this.options.manualLoop) return
    const state = this.store.snapshot()
    if (!state.settings.enabled || !state.watches.some(watch => watch.enabled)) return
    this.runtime.lastPollAttempt = this.now()
    void this.pollAll().catch(error => this.warn(`poll failed: ${safeMessage(error)}`))
  }

  /** @param {number} delay */
  scheduleTick(delay = 2000) {
    if (this.runtime.stopped || this.options.manualLoop) return
    if (this.runtime.tickTimer) clearTimeout(this.runtime.tickTimer)
    this.runtime.tickTimer = setTimeout(() => {
      this.runtime.tickTimer = null
      void this.tick().catch(error => this.warn(`tick failed: ${safeMessage(error)}`)).finally(() => this.scheduleTick(2000))
    }, delay)
    if (typeof this.runtime.tickTimer.unref === 'function') this.runtime.tickTimer.unref()
  }

  /** One scheduler pass: due poll (not awaited), reconcile active sessions, start queued tasks. */
  async tick() {
    if (this.runtime.ticking || this.runtime.stopped) return
    this.runtime.ticking = true
    try {
      const state = this.store.snapshot()
      const settings = state.settings
      this.syncCliCommands(settings)
      const now = this.now()
      const due = this.runtime.lastPollAttempt === null
        || now - this.runtime.lastPollAttempt >= settings.pollIntervalSeconds * 1000
      if (settings.enabled && due) {
        void this.pollAll().catch(error => this.warn(`poll failed: ${safeMessage(error)}`))
      }
      await this.reconcileAll()
      await this.startQueued()
    } finally {
      this.runtime.lastTickAt = nowIso(this.now())
      this.runtime.ticking = false
    }
  }

  async recordWatchError(watchId, message) {
    const at = nowIso(this.now())
    await this.store.mutate(draft => {
      const watch = draft.watches.find(w => w.id === watchId)
      if (watch) {
        watch.lastError = message
        watch.lastPolledAt = at
        watch.updatedAt = at
      }
    })
  }

  async recordPollFinished(errorMessageText) {
    const at = nowIso(this.now())
    await this.store.mutate(draft => {
      draft.cache.lastPollAt = at
      draft.cache.lastPollError = errorMessageText || null
      draft.runtime.lastPollAt = at
      draft.runtime.lastPollError = errorMessageText || null
    })
  }

  /** Run one poll across every enabled watch. Never throws for per-watch failures. */
  async pollAll() {
    if (this.runtime.polling) return { skipped: true, watches: 0, newTasks: 0, skippedPullRequests: 0, errors: [] }
    this.runtime.polling = true
    this.runtime.lastPollAttempt = this.now()
    const summary = { watches: 0, newTasks: 0, skippedPullRequests: 0, errors: [] }
    try {
      const state = this.store.snapshot()
      const settings = state.settings
      this.syncCliCommands(settings)
      if (!settings.enabled) return summary
      const auth = await this.github.authStatus()
      this.runtime.githubAuth = auth
      if (!auth.ready) {
        const message = `GitHub CLI 未就绪：${auth.message || auth.code || 'unknown'}`
        summary.errors.push({ repo: '*', message })
        await this.recordPollFinished(message)
        return summary
      }
      const watches = state.watches.filter(w => w.enabled)
      for (const watch of watches) {
        summary.watches += 1
        try {
          const result = await this.pollWatch(watch.id)
          summary.newTasks += result.created
          summary.skippedPullRequests += result.skipped
        } catch (error) {
          const message = safeMessage(error, 600)
          summary.errors.push({ repo: watch.repo, watchId: watch.id, message })
          this.warn(`poll ${watch.repo} failed: ${message}`)
          await this.recordWatchError(watch.id, message)
        }
      }
      // Fix PRs are created outside the watcher; refresh their real GitHub state so closed/merged
      // PRs never keep showing a misleading merge button in the task list.
      await this.syncFixPrStates()
      this.requestCleanup()
      this.requestAutoMerge({ retryFailed: true })
      const firstError = summary.errors.length ? `${summary.errors.length} 个仓库轮询失败：${summary.errors[0].message}` : null
      await this.recordPollFinished(firstError)
      return summary
    } finally {
      this.runtime.polling = false
    }
  }

  /** Poll one enabled watch and persist discovered tasks and dismissals. */
  async pollWatch(watchId) {
    const state = this.store.snapshot()
    const watch = state.watches.find(w => w.id === watchId && w.enabled)
    if (!watch) return { created: 0, skipped: 0 }
    const settings = state.settings
    this.syncCliCommands(settings)
    const sinceDate = new Date(Date.parse(watch.since) - 2 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
    const candidates = await this.github.searchMergedPullRequests(watch.repo, sinceDate)
    const newTasks = []
    const dismissed = {}
    let created = 0
    let skipped = 0
    let softError = null
    for (const candidate of candidates) {
      const current = this.store.snapshot()
      const known = Object.values(current.tasks).some(t => t.repo.toLowerCase() === watch.repo.toLowerCase() && t.number === candidate.number)
      if (known) continue
      if (Object.keys(current.dismissed).some(key => key.startsWith(`${watch.repo}#${candidate.number}@`))) continue
      let pr
      try {
        pr = await this.github.getPullRequest(watch.repo, candidate.number)
      } catch (error) {
        if (error && (error.code === 'GH_AUTH' || error.code === 'GH_RATE_LIMIT')) throw error
        softError = `读取 ${watch.repo}#${candidate.number} 失败：${safeMessage(error, 300)}`
        this.warn(softError)
        continue
      }
      const mergedAtMs = Date.parse(pr.mergedAt || '')
      if (!pr.merged || !pr.mergedAt || !Number.isFinite(mergedAtMs)) {
        const key = `${watch.repo}#${pr.number}@${pr.mergeCommitSha || pr.headSha || 'unmerged'}`
        dismissed[key] = { reason: 'not-merged', at: nowIso(this.now()) }
        skipped += 1
        continue
      }
      if (mergedAtMs < Date.parse(watch.since)) {
        const key = `${watch.repo}#${pr.number}@${pr.mergeCommitSha || pr.headSha}`
        dismissed[key] = { reason: 'before-watch-start', at: nowIso(this.now()) }
        skipped += 1
        continue
      }
      const sha = pr.mergeCommitSha || pr.headSha
      if (!sha) {
        softError = `${watch.repo}#${pr.number} 缺少合入提交`;
        continue
      }
      const key = `${watch.repo}#${pr.number}@${sha}`
      let skipReason = null
      if (watch.branch && pr.baseBranch !== watch.branch) skipReason = 'other-base-branch'
      else if (settings.fixBranchPrefix && pr.headBranch.startsWith(settings.fixBranchPrefix)) skipReason = 'self-fix-branch'
      else if (pr.title.startsWith('[PR Tower]')) skipReason = 'self-title'
      else if (settings.skipLabel && pr.labels.includes(settings.skipLabel)) skipReason = 'skip-label'
      else if (Object.values(current.tasks).some(t => t.fixPrUrl && t.fixPrUrl === pr.url)) skipReason = 'self-fix-pr'
      if (skipReason) {
        dismissed[key] = { reason: skipReason, at: nowIso(this.now()) }
        skipped += 1
        continue
      }
      const shortSha = sha.slice(0, 7)
      const createdAt = nowIso(this.now())
      const task = {
        id: `task-${repoSlug(watch.repo)}-${pr.number}-${sha.slice(0, 8)}`,
        key,
        watchId: watch.id,
        repo: watch.repo,
        number: pr.number,
        title: pr.title,
        url: pr.url,
        author: pr.author,
        mergeCommitSha: sha,
        baseBranch: pr.baseBranch,
        baseSha: pr.baseSha,
        headBranch: pr.headBranch,
        headSha: pr.headSha,
        mergedAt: pr.mergedAt,
        labels: pr.labels,
        changedFiles: pr.changedFiles,
        additions: pr.additions,
        deletions: pr.deletions,
        mode: settings.mode,
        ...this.taskSettingsSnapshot(settings),
        workspaceId: watch.workspaceId,
        workspacePath: watch.workspacePath,
        worktreePath: path.join(this.worktreeRoot, `${repoSlug(watch.repo)}-${pr.number}-${shortSha}`),
        fixBranch: settings.mode === 'review' ? null : `${settings.fixBranchPrefix}${pr.number}-${shortSha}`,
        status: 'queued',
        phase: 'queued',
        sessionIds: [],
        previousSessionIds: [],
        currentSessionId: null,
        roundsUsed: 0,
        handoffCount: 0,
        retryCount: 0,
        pendingKind: 'initial',
        roundStartedAt: null,
        lastStatus: null,
        lastSummary: '',
        summary: '',
        error: null,
        handoff: null,
        fixPrUrl: null,
        fixPrMergedAt: null,
        fixPrMergeCommitSha: null,
        fixPrState: null,
        fixPrDraft: null,
        fixPrHeadSha: null,
        fixPrMergeError: null,
        fixPrMergeErrorCode: null,
        autoMergeRequestedAt: null,
        autoMergeAttemptedAt: null,
        autoMergeAttempts: 0,
        autoMergeError: null,
        autoMergeErrorCode: null,
        autoMergeTerminal: false,
        autoMergeTerminalHeadSha: null,
        createdAt,
        updatedAt: createdAt,
        startedAt: null,
        finishedAt: null,
      }
      newTasks.push(task)
      created += 1
    }
    const polledAt = nowIso(this.now())
    await this.store.mutate(draft => {
      const live = draft.watches.find(w => w.id === watchId)
      if (!live || !live.enabled) return
      for (const [key, entry] of Object.entries(dismissed)) draft.dismissed[key] = entry
      for (const task of newTasks) {
        const duplicate = Object.values(draft.tasks).some(t => t.repo === task.repo && t.number === task.number)
        if (duplicate || draft.dismissed[task.key]) continue
        draft.tasks[task.id] = task
      }
      live.lastPolledAt = polledAt
      live.lastError = softError
      live.updatedAt = polledAt
    })
    return { created, skipped }
  }

  /** Resolve an existing workspace by id or reuse/create it from an absolute directory. */
  async resolveWorkspace(workspaceId, workspacePath) {
    const registry = this.service('workspaceRegistry')
    if (!registry) throw new TowerError('DSH workspaceRegistry 服务不可用', 'PRTOWER_NO_WORKSPACE_REGISTRY')
    if (workspaceId) {
      const workspace = registry.get(workspaceId)
      if (!workspace) throw new TowerError(`工作区 ${workspaceId} 不存在或已被删除`, 'PRTOWER_WORKSPACE_MISSING')
      return workspace
    }
    if (!workspacePath || !path.isAbsolute(workspacePath)) {
      throw new TowerError('工作区目录必须是绝对路径', 'PRTOWER_WORKSPACE_INVALID')
    }
    try {
      if (!statSync(workspacePath).isDirectory()) throw new Error('not a directory')
    } catch {
      throw new TowerError(`目录不存在或不是文件夹：${workspacePath}`, 'PRTOWER_WORKSPACE_INVALID')
    }
    return await registry.create(workspacePath)
  }

  /**
   * Resolve a workspace's default directory across DSH versions.
   * DSH 0.4 removed Workspace.path; the default environment's main directory replaces it.
   * @param {any} workspace
   * @returns {string}
   */
  workspaceDirectory(workspace) {
    if (!workspace) return ''
    if (typeof workspace.path === 'string' && workspace.path) return workspace.path
    const registry = this.service('workspaceRegistry')
    const environments = registry && registry.environments
    const id = workspace.defaultEnvironmentId
    if (!id || !environments || typeof environments.mainDirectory !== 'function') return ''
    try {
      const directory = environments.mainDirectory(id)
      return typeof directory === 'string' ? directory : ''
    } catch {
      return ''
    }
  }

  /** Resolve initial model options: explicit selection wins, otherwise DSH's deployment default applies. */
  resolveAgentOptions(settings) {
    const options = {}
    if (settings.provider && settings.model) {
      options.provider = settings.provider
      options.model = settings.model
      if (settings.reasoningEffort) options.reasoningEffort = settings.reasoningEffort
    } else {
      const defaults = this.service('agentDefaultModel')
      try {
        const selection = defaults && typeof defaults.currentSelection === 'function' ? defaults.currentSelection() : null
        if (selection && selection.provider && selection.model) {
          options.provider = selection.provider
          options.model = selection.model
          if (selection.reasoningEffort) options.reasoningEffort = selection.reasoningEffort
        }
      } catch {
        // Let the Agent factory supply its own default when currentSelection is unavailable.
      }
    }
    return options
  }

  /** @param {any} task @param {any} settings @param {string} workspaceTitle @param {number} sequence */
  sessionTitleFor(task, settings, workspaceTitle, sequence) {
    const label = workspaceTitle || path.basename(task.workspacePath || '') || String(task.repo || '').split('/').pop() || '工作区'
    return `${settings.titlePrefix || 'PR 防护塔'} · ${label} · 会话 ${sequence}`
  }

  /**
   * Whether an active workspace Session can serve the next task. Execution-identity settings
   * (preset, resolved model/reasoning, auto-approve) and the round budget must match.
   * Permissions and working directory are re-applied per task.
   */
  sessionMatchesTask(record, task, effective) {
    if (!record || typeof record.sessionId !== 'string' || !record.sessionId) return false
    const roundsUsed = Number(record.roundsUsed) || 0
    const maxRounds = Number.isFinite(record.maxRounds) ? record.maxRounds : effective.maxRounds
    if (roundsUsed >= maxRounds) return false
    if (record.maxRounds !== effective.maxRounds) return false
    if ((record.agentPreset || 'standard') !== (effective.agentPreset || 'standard')) return false
    if ((record.autoApprove !== false) !== (effective.autoApprove !== false)) return false
    return sameAgentOptions(record.agentOptions, this.resolveAgentOptions(effective))
  }

  /**
   * Apply sandbox/permission knobs to a session. Review-only tasks always get the read-only preset.
   * @param {any} agent @param {any} task @param {any} settings
   */
  async applyRuntimePolicy(agent, task, settings) {
    const workingDirectory = this.service('workingDirectory')
    if (workingDirectory && typeof workingDirectory.set === 'function' && task.worktreePath) {
      await workingDirectory.set(agent, task.worktreePath)
    }
    // Review-only tasks are always read-only, regardless of any stored or patched preset value.
    const presetName = task.mode === 'review' ? 'read-only' : settings.permissionPreset
    const permissions = this.service('permissionPresets')
    if (permissions && typeof permissions.set === 'function') {
      if (typeof permissions.resolve === 'function') permissions.resolve(presetName)
      permissions.set(agent.session, presetName)
    }
    const approval = this.service('approval')
    if (settings.autoApprove && approval && typeof approval.setPolicy === 'function') {
      try {
        approval.setPolicy(agent, 'never')
      } catch (error) {
        this.warn(`could not set approval policy to never: ${safeMessage(error, 200)}`)
      }
    }
  }

  /**
   * Create or reuse the DSH Session shared by a workspace. Each task still gets its own isolated
   * worktree/branch; before starting a task the shared session is switched to that worktree.
   * Sessions are reused until their cumulative rounds reach maxRounds, or when identity settings change.
   */
  async createSession(taskId, options = {}) {
    const task = this.store.snapshot().tasks[taskId]
    if (!task || task.status !== 'running') return null
    const releaseWorkspace = this.holdWorkspace(task)
    try {
      return await this.createSessionInternal(taskId, options)
    } finally {
      releaseWorkspace()
    }
  }

  async createSessionInternal(taskId, { kind = 'initial', handoffText = null, digest = null, reason, forceNew = false } = {}) {
    const state = this.store.snapshot()
    const task = state.tasks[taskId]
    if (!task || task.status !== 'running') return null
    const settings = this.effectiveSettings(task, state.settings)
    const workspace = await this.resolveWorkspace(task.workspaceId, task.workspacePath)
    const workspacePath = this.workspaceDirectory(workspace) || task.workspacePath || ''
    const agents = this.service('agents')
    if (!agents || typeof agents.create !== 'function') throw new TowerError('DSH agents 服务不可用', 'PRTOWER_NO_AGENTS')
    // DSH 0.1.7–0.2.1-alpha.1 has no workingDirectory service: a Session's header.cwd is fixed.
    // Fall back to a dedicated Session created directly in each task's worktree (no cross-task reuse).
    const workingDirectory = this.service('workingDirectory')
    const legacyWorktreeCwd = !(workingDirectory && typeof workingDirectory.set === 'function')
    const workspaceKey = workspaceKeyFor(task)
    const existing = state.workspaceSessions?.[workspaceKey] || null
    const previousSequence = Number.isFinite(existing?.sequence) ? Number(existing.sequence) : 0
    const workspaceTitle = workspace.title || existing?.workspaceTitle || path.basename(workspacePath || '') || String(task.repo || '').split('/').pop() || '工作区'
    const resolvedAgentOptions = this.resolveAgentOptions(settings)
    const presetName = settings.agentPreset || 'standard'
    const autoApprove = settings.autoApprove !== false

    const canReuse = !legacyWorktreeCwd && !forceNew && (kind === 'initial' || kind === 'retry' || kind === 'conflict') && this.sessionMatchesTask(existing, task, settings)
    if (canReuse) {
      const sessionId = existing.sessionId
      let agent = null
      try {
        agent = agents.get(sessionId) || null
        if (agent) {
          if (this.runtime.handles.has(sessionId)) this.runtime.handleOwners.set(sessionId, taskId)
          await this.applyRuntimePolicy(agent, task, settings)
        } else agent = await this.resumeAgentWith(sessionId, task, settings)
      } catch (error) {
        this.warn(`could not reuse workspace session ${sessionId}; creating a new one: ${safeMessage(error, 300)}`)
        await this.disposeAgent(sessionId, taskId)
        agent = null
      }
      if (agent) {
        const live = this.store.snapshot().tasks[taskId]
        if (!live || live.status !== 'running') {
          await this.disposeAgent(sessionId, taskId)
          return null
        }
        const roundNumber = (Number(existing.roundsUsed) || 0) + 1
        const prompt = kind === 'retry'
          ? buildSuccessorPrompt(task, settings, handoffText, digest, { reason: 'retry', reusedSession: true, round: roundNumber })
          : kind === 'conflict'
            ? buildConflictResolutionPrompt(task, settings, {
                round: roundNumber,
                reusedSession: true,
                errorCode: task.conflictRepairCode || null,
                errorMessage: task.conflictRepairReason || '',
                remote: settings.remote || 'origin',
                baseBranch: task.baseBranch || null,
              })
            : buildInitialPrompt(task, settings, {
                workspacePath,
                sessionNumber: task.handoffCount + 1,
                round: roundNumber,
                reusedSession: true,
                workspaceSessionSequence: existing.sequence || 1,
              })
        let applied = false
        try {
          agent.followup(makeUserMessage(prompt))
          const roundStartedEventCount = typeof agent.session?.snapshotEvents === 'function'
            ? agent.session.snapshotEvents().length
            : 0
          const at = nowIso(this.now())
          await this.store.mutate(draft => {
            const current = draft.tasks[taskId]
            if (!current || current.status !== 'running') return
            const record = draft.workspaceSessions?.[workspaceKey]
            if (!record || record.sessionId !== sessionId) return
            applied = true
            current.sessionIds = [...new Set([...(current.sessionIds || []), sessionId])]
            current.currentSessionId = sessionId
            current.roundsUsed = roundNumber
            current.roundStartedAt = at
            current.roundStartedEventCount = roundStartedEventCount
            current.phase = kind === 'conflict' ? 'resolving-conflicts' : 'running'
            current.updatedAt = at
            current.pendingKind = kind === 'conflict' ? 'conflict' : 'initial'
            current.lastStatus = 'running'
            current.error = null
            record.roundsUsed = roundNumber
            record.lastTaskId = taskId
            record.updatedAt = at
          })
        } finally {
          if (!applied) await this.disposeAgent(sessionId, taskId)
        }
        if (applied) {
          this.info(`reused workspace session ${sessionId} for task ${taskId} at round ${roundNumber}/${existing.maxRounds}`)
          return { agent, sessionId, reused: true, round: roundNumber }
        }
        return null
      }
    }

    // Fresh workspace Session: first task, rotation after maxRounds, identity-setting change, or recovery.
    // Dispose the previous active Agent first; keep its record until the new Session is committed so a
    // failed creation does not lose the workspace sequence/title history.
    if (existing) await this.disposeAgent(existing.sessionId, taskId)
    const sequence = previousSequence + 1
    const sessionId = `prtower-${randomUUID()}`
    let title = this.sessionTitleFor(task, settings, workspaceTitle, sequence)
    const sessionCwd = legacyWorktreeCwd ? (task.worktreePath || workspacePath) : workspacePath
    const presets = this.service('agentPresets')
    let scope = null
    let preset = null
    let handle = null
    let attached = false
    try {
      if (presets && typeof presets.resolve === 'function') {
        preset = await presets.resolve(presetName)
        if (typeof presets.acquireScope === 'function') scope = await presets.acquireScope(preset.id)
      }
      handle = await agents.create({
        sessionId,
        meta: {
          cwd: sessionCwd,
          ...(preset ? { agentPreset: preset.id } : {}),
        },
        agentOptions: resolvedAgentOptions,
        setup: async (agentCtx) => {
          if (presets && preset && typeof presets.mount === 'function') await presets.mount(agentCtx, preset.id)
        },
      })
      this.runtime.handles.set(sessionId, handle)
      this.runtime.handleOwners.set(sessionId, taskId)
      const agent = handle.agent
      if (!agent) throw new TowerError('DSH 没有返回 Agent', 'PRTOWER_NO_AGENT')
      if (legacyWorktreeCwd) {
        // Old workspace registries reject a Session whose header.cwd is not the workspace root.
        this.info(`workingDirectory service unavailable; task ${taskId} uses a dedicated Session in ${sessionCwd}`)
      } else {
        await workspace.attachSession(sessionId)
        attached = true
      }
      await this.applyRuntimePolicy(agent, task, settings)
      const titles = this.service('sessionTitle')
      if (titles && typeof titles.rename === 'function') {
        try {
          const accepted = titles.rename(agent.session, title)
          if (accepted && typeof accepted.title === 'string' && accepted.title) title = accepted.title
        } catch (error) { this.warn(`rename failed: ${safeMessage(error, 200)}`) }
      }
      const prompt = kind === 'initial'
        ? buildInitialPrompt(task, settings, {
            workspacePath,
            sessionNumber: task.handoffCount + 1,
            round: 1,
            reusedSession: false,
            workspaceSessionSequence: sequence,
          })
        : kind === 'conflict'
          ? buildConflictResolutionPrompt(task, settings, {
              round: 1,
              reusedSession: false,
              handoff: forceNew === true,
              handoffText: forceNew === true ? handoffText : null,
              digest: forceNew === true ? digest : null,
              errorCode: task.conflictRepairCode || null,
              errorMessage: task.conflictRepairReason || '',
              remote: settings.remote || 'origin',
              baseBranch: task.baseBranch || null,
            })
          : buildSuccessorPrompt(task, settings, handoffText, digest, { reason: reason || (kind === 'retry' ? 'retry' : 'round-limit') })
      const live = this.store.snapshot().tasks[taskId]
      if (!live || live.status !== 'running') {
        // The task was cancelled while its Session was being created.
        if (attached) { try { await workspace.detachSession(sessionId) } catch { /* best effort */ } }
        this.runtime.handles.delete(sessionId)
        this.runtime.handleOwners.delete(sessionId)
        try { await handle.dispose?.() } catch { /* best effort */ }
        return null
      }
      let applied = false
      try {
        agent.followup(makeUserMessage(prompt))
        const roundStartedEventCount = typeof agent.session?.snapshotEvents === 'function'
          ? agent.session.snapshotEvents().length
          : 0
        const at = nowIso(this.now())
        await this.store.mutate(draft => {
          const current = draft.tasks[taskId]
          if (!current || current.status !== 'running') return
          applied = true
          draft.workspaceSessions[workspaceKey] = {
            key: workspaceKey,
            workspaceId: workspace.id || current.workspaceId || '',
            workspacePath: workspacePath || current.workspacePath || '',
            workspaceTitle,
            sessionId,
            sequence,
            roundsUsed: 1,
            maxRounds: settings.maxRounds,
            agentPreset: presetName,
            agentOptions: resolvedAgentOptions,
            autoApprove,
            title,
            createdAt: at,
            updatedAt: at,
            lastTaskId: taskId,
          }
          current.sessionIds = [...new Set([...(current.sessionIds || []), sessionId])]
          current.currentSessionId = sessionId
          current.roundsUsed = 1
          current.roundStartedAt = at
          current.roundStartedEventCount = roundStartedEventCount
          current.phase = kind === 'conflict' ? 'resolving-conflicts' : 'running'
          current.updatedAt = at
          current.pendingKind = kind === 'conflict' ? 'conflict' : 'initial'
          current.lastStatus = 'running'
          current.error = null
        })
      } finally {
        if (!applied) {
          if (attached) { try { await workspace.detachSession(sessionId) } catch { /* best effort */ } }
          this.runtime.handles.delete(sessionId)
          this.runtime.handleOwners.delete(sessionId)
          try { await handle.dispose?.() } catch { /* best effort */ }
        }
      }
      if (!applied) return null
      this.info(`created workspace session ${sessionId} for task ${taskId} (sequence ${sequence})`)
      return { agent, sessionId, reused: false, round: 1 }
    } catch (error) {
      this.runtime.handles.delete(sessionId)
      this.runtime.handleOwners.delete(sessionId)
      if (attached) { try { await workspace.detachSession(sessionId) } catch { /* best effort */ } }
      if (handle && typeof handle.dispose === 'function') { try { await handle.dispose() } catch { /* best effort */ } }
      throw error
    } finally {
      await disposeAsync(scope)
    }
  }

  /** Prepare the isolated git worktree for a task. Reuses an existing worktree on retry. */
  async prepareWorktree(taskId) {
    const state = this.store.snapshot()
    const task = state.tasks[taskId]
    if (!task) throw new TowerError(`任务 ${taskId} 不存在`, 'PRTOWER_TASK_MISSING')
    const settings = state.settings
    this.syncCliCommands(settings)
    const workspace = await this.resolveWorkspace(task.workspaceId, task.workspacePath)
    const workspacePath = this.workspaceDirectory(workspace) || task.workspacePath || ''
    let root
    try {
      root = await this.git.topLevel(workspacePath)
    } catch (error) {
      throw new TowerError(`工作区不是可用的 Git 仓库：${safeMessage(error, 500)}`, 'PRTOWER_NOT_GIT_REPO')
    }
    await fs.mkdir(this.worktreeRoot, { recursive: true })
    const result = await this.git.ensureWorktree({
      root,
      path: task.worktreePath,
      branch: task.fixBranch ?? null,
      mergeSha: task.mergeCommitSha,
      baseBranch: task.baseBranch,
      remote: settings.remote || 'origin',
    })
    const at = nowIso(this.now())
    await this.store.mutate(draft => {
      const current = draft.tasks[taskId]
      if (!current) return
      current.workspaceId = workspace.id || current.workspaceId
      current.workspacePath = workspacePath || current.workspacePath
      current.gitRoot = root
      current.worktreePath = result.path || task.worktreePath
      current.fixBranch = result.branch === undefined ? task.fixBranch : result.branch
      current.worktreeReadyAt = at
      current.updatedAt = at
    })
    return workspace
  }

  /** Start a queued task (runs in the background after atomic status promotion). */
  async runTaskStart(taskId, kind) {
    try {
      if (this.runtime.stopped) return
      const task = this.store.snapshot().tasks[taskId]
      if (!task || task.status !== 'running') return
      await this.prepareWorktree(taskId)
      if (this.runtime.stopped) {
        await this.requeueStoppedStart(taskId)
        return
      }
      if (this.store.snapshot().tasks[taskId]?.status !== 'running') return
      const previousSummary = task.lastSummary || task.summary || task.error || ''
      let digest = null
      if (kind === 'retry') {
        try { digest = await this.git.digest(task.worktreePath, task.mergeCommitSha) } catch { digest = null }
      }
      await this.createSession(taskId, { kind, handoffText: previousSummary || null, digest, reason: kind === 'retry' ? 'retry' : undefined })
    } catch (error) {
      await this.failTask(taskId, safeMessage(error, 1200))
    }
  }

  /** Restore a task promoted from the queue during shutdown so the next Host start can run it normally. */
  async requeueStoppedStart(taskId) {
    try {
      await this.store.mutate(draft => {
        const current = draft.tasks[taskId]
        if (!current || current.status !== 'running' || current.currentSessionId || current.phase !== 'preparing') return
        current.status = 'queued'
        current.phase = 'queued'
        current.startedAt = null
        current.roundStartedAt = null
        current.updatedAt = nowIso(this.now())
      })
    } catch (error) {
      this.warn(`could not requeue stopped task ${taskId}: ${safeMessage(error)}`)
    }
  }

  /** Serialize scheduler promotions so concurrent tick/conflict/settings triggers cannot over-start a workspace. */
  startQueued() {
    if (this.runtime.stopped) return Promise.resolve()
    if (this.runtime.startQueuedSweep) {
      this.runtime.startQueuedRequested = true
      return this.runtime.startQueuedSweep
    }
    this.runtime.startQueuedSweep = (async () => {
      try {
        do {
          this.runtime.startQueuedRequested = false
          await this.startQueuedOnce()
        } while (this.runtime.startQueuedRequested && !this.runtime.stopped)
      } finally {
        this.runtime.startQueuedSweep = null
      }
    })()
    return this.runtime.startQueuedSweep
  }

  /** One serialized promotion pass: enforce global slots and one running task per workspace. */
  async startQueuedOnce() {
    if (this.runtime.stopped) return
    const state = this.store.snapshot()
    const settings = state.settings
    if (!settings.enabled) return
    const tasks = Object.values(state.tasks)
    const running = tasks.filter(t => t.status === 'running')
    const slots = settings.maxConcurrentTasks - running.length
    if (slots <= 0) return
    const queued = tasks.filter(t => t.status === 'queued').sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
    const busyWorkspaces = new Set(running.map(task => workspaceKeyFor(task)))
    for (const key of this.runtime.busyWorkspaces.keys()) busyWorkspaces.add(key)
    let launched = 0
    for (const candidate of queued) {
      if (this.runtime.stopped || launched >= slots) break
      const workspaceKey = workspaceKeyFor(candidate)
      if (busyWorkspaces.has(workspaceKey)) continue
      let kind = null
      try {
        kind = await this.store.mutate(draft => {
          const current = draft.tasks[candidate.id]
          if (!current || current.status !== 'queued') return null
          const at = nowIso(this.now())
          current.status = 'running'
          current.phase = 'preparing'
          current.startedAt = current.startedAt || at
          current.error = null
          current.summary = ''
          current.updatedAt = at
          return current.pendingKind === 'retry' ? 'retry' : current.pendingKind === 'conflict' ? 'conflict' : 'initial'
        })
      } catch (error) {
        this.warn(`could not promote task ${candidate.id}: ${safeMessage(error)}`)
        continue
      }
      if (!kind) continue
      if (this.runtime.stopped) {
        await this.requeueStoppedStart(candidate.id)
        break
      }
      busyWorkspaces.add(workspaceKey)
      launched += 1
      this.runtime.activeStarts.add(candidate.id)
      const startPromise = this.runTaskStart(candidate.id, kind)
        .catch(error => this.warn(`start task ${candidate.id} failed: ${safeMessage(error)}`))
        .finally(() => {
          this.runtime.activeStarts.delete(candidate.id)
          this.runtime.startPromises.delete(candidate.id)
        })
      this.runtime.startPromises.set(candidate.id, startPromise)
    }
  }

  async reconcileAll() {
    const state = this.store.snapshot()
    for (const task of Object.values(state.tasks).filter(t => t.status === 'running')) {
      try {
        await this.reconcileTask(task.id)
      } catch (error) {
        this.warn(`reconcile task ${task.id} failed: ${safeMessage(error)}`)
      }
    }
    this.requestAutoMerge()
  }

  /** Resume an Agent on a persisted session after a Host restart / plugin reload. */
  async resumeAgent(task, settings) {
    return this.resumeAgentWith(task.currentSessionId, task, settings)
  }

  /** Resume an existing workspace-scoped Session by id, re-apply the current task's runtime policy and track its handle. */
  async resumeAgentWith(sessionId, task, settings) {
    const effective = this.effectiveSettings(task, settings)
    const agents = this.service('agents')
    if (!agents || typeof agents.resume !== 'function') throw new TowerError('DSH agents.resume 不可用', 'PRTOWER_NO_RESUME')
    const presets = this.service('agentPresets')
    let scope = null
    let preset = null
    let handle = null
    try {
      if (presets && typeof presets.resolve === 'function') {
        preset = await presets.resolve(effective.agentPreset || 'standard')
        if (typeof presets.acquireScope === 'function') scope = await presets.acquireScope(preset.id)
      }
      handle = await agents.resume({
        resumeSessionId: sessionId,
        agentOptions: this.resolveAgentOptions(effective),
        setup: async (agentCtx) => {
          if (presets && preset && typeof presets.mount === 'function') await presets.mount(agentCtx, preset.id)
        },
      })
      this.runtime.handles.set(sessionId, handle)
      this.runtime.handleOwners.set(sessionId, task.id)
      const agent = handle.agent
      await this.applyRuntimePolicy(agent, task, effective)
      return agent
    } catch (error) {
      if (sessionId) {
        this.runtime.handles.delete(sessionId)
        this.runtime.handleOwners.delete(sessionId)
      }
      if (handle && typeof handle.dispose === 'function') {
        try { await handle.dispose() } catch { /* best effort */ }
      }
      throw error
    } finally {
      await disposeAsync(scope)
    }
  }

  /** Ensure a running task is represented by an active workspace Session record (also adopts tasks after upgrade/restart). */
  async adoptRunningTaskSession(taskId) {
    const state = this.store.snapshot()
    const task = state.tasks[taskId]
    if (!task || task.status !== 'running' || !task.currentSessionId) return
    const effective = this.effectiveSettings(task, state.settings)
    const key = workspaceKeyFor(task)
    const existing = state.workspaceSessions?.[key]
    if (existing && existing.sessionId === task.currentSessionId) {
      const roundsUsed = Math.max(Number(existing.roundsUsed) || 0, Number(task.roundsUsed) || 0, 1)
      if (roundsUsed !== existing.roundsUsed || existing.lastTaskId !== taskId) {
        await this.store.mutate(draft => {
          const record = draft.workspaceSessions?.[key]
          if (!record || record.sessionId !== task.currentSessionId) return
          record.roundsUsed = Math.max(Number(record.roundsUsed) || 0, roundsUsed)
          record.lastTaskId = taskId
          record.updatedAt = nowIso(this.now())
        })
      }
      return
    }
    // Legacy states (0.1.8 and earlier) could run several tasks in one workspace at once, each with
    // its own Session. If the active record currently belongs to another running task, leave both
    // sessions alone; this task keeps running on its own id and is adopted after it becomes the sole
    // running task in the workspace.
    if (existing && existing.sessionId !== task.currentSessionId
      && Object.values(state.tasks).some(other => other.id !== taskId && other.status === 'running' && other.currentSessionId === existing.sessionId)) {
      return
    }
    const at = nowIso(this.now())
    const workspaceTitle = existing?.workspaceTitle || path.basename(task.workspacePath || '') || String(task.repo || '').split('/').pop() || '工作区'
    const sequence = existing?.sequence || 1
    const agentOptions = this.resolveAgentOptions(effective)
    const presetName = task.agentPreset || effective.agentPreset || 'standard'
    const autoApprove = task.autoApprove !== undefined ? task.autoApprove !== false : effective.autoApprove !== false
    const title = existing?.title || this.sessionTitleFor(task, effective, workspaceTitle, sequence)
    await this.store.mutate(draft => {
      const current = draft.tasks[taskId]
      if (!current || current.status !== 'running' || current.currentSessionId !== task.currentSessionId) return
      const previous = draft.workspaceSessions?.[key]
      draft.workspaceSessions[key] = {
        key,
        workspaceId: current.workspaceId || '',
        workspacePath: current.workspacePath || '',
        workspaceTitle: previous?.workspaceTitle || workspaceTitle,
        sessionId: current.currentSessionId,
        sequence: previous?.sequence || sequence,
        roundsUsed: Math.max(Number(current.roundsUsed) || 0, 1),
        maxRounds: Number.isFinite(current.maxRounds) ? current.maxRounds : effective.maxRounds,
        agentPreset: presetName,
        agentOptions,
        autoApprove,
        title,
        createdAt: at,
        updatedAt: at,
        lastTaskId: taskId,
      }
    })
    if (existing && existing.sessionId !== task.currentSessionId) await this.disposeAgent(existing.sessionId, taskId)
  }

  /** Inspect one running task and either wait, continue it, finish it, or hand it off. */
  async reconcileTask(taskId) {
    const state = this.store.snapshot()
    let task = state.tasks[taskId]
    if (!task || task.status !== 'running') return
    if (this.runtime.activeStarts.has(taskId)) return
    if (!task.currentSessionId) {
      // A Host crash between promotion and Session creation leaves a task "running" with no live driver.
      const requeued = await this.store.mutate(draft => {
        const current = draft.tasks[taskId]
        if (!current || current.status !== 'running' || current.currentSessionId) return false
        current.status = 'queued'
        current.phase = 'queued'
        current.startedAt = null
        current.roundStartedAt = null
        current.updatedAt = nowIso(this.now())
        return true
      })
      if (requeued) this.warn(`task ${taskId} had no Session after an interruption; requeued it`)
      return
    }
    await this.adoptRunningTaskSession(taskId)
    const adopted = this.store.snapshot()
    task = adopted.tasks[taskId]
    if (!task || task.status !== 'running') return
    let settings = adopted.settings
    const agents = this.service('agents')
    if (!agents || typeof agents.get !== 'function') return
    let agent = agents.get(task.currentSessionId)
    if (!agent) {
      const expectedSessionId = task.currentSessionId
      try {
        agent = await this.resumeAgent(task, settings)
        this.info(`resumed session ${expectedSessionId} for task ${taskId}`)
      } catch (error) {
        // The session could not be resumed: continue in a new session if handoff budget permits.
        await this.handoffTask(taskId, null, '', null, { recoveryError: safeMessage(error, 500) })
        return
      }
      // Cancellation or retry may have happened while resumeAgent was awaiting the Host.
      const fresh = this.store.snapshot().tasks[taskId]
      if (!fresh || fresh.status !== 'running' || fresh.currentSessionId !== expectedSessionId) {
        await this.disposeAgent(expectedSessionId, taskId)
        return
      }
      task = fresh
      settings = this.store.snapshot().settings
    }
    const workingDirectory = this.service('workingDirectory')
    const legacyWorktreeCwd = !(workingDirectory && typeof workingDirectory.set === 'function')
    const sessionCwd = agent?.session?.header?.cwd
    if (legacyWorktreeCwd && task.worktreePath && !(await sameFsPath(sessionCwd, task.worktreePath))) {
      // A running task carried over from an older plugin/DSH version may still point at a Session created
      // in the workspace root (fixed cwd). Never let it keep editing the main checkout: hand off to a new
      // dedicated Session created directly in this task's worktree by createSessionInternal().
      try { agent.cancel?.({ kind: 'hook', reason: 'pr-tower: legacy session cwd is not the task worktree' }) } catch { /* cancellation is best effort */ }
      this.warn(`legacy session ${task.currentSessionId} for task ${taskId} has cwd ${sessionCwd || '(unknown)'} instead of worktree ${task.worktreePath}; handing off`)
      await this.handoffTask(taskId, agent, '', null, {
        recoveryError: `旧版 DSH 不支持切换工作目录：已有 Session 的 cwd 为 ${sessionCwd || '未知'}，不是任务隔离 worktree ${task.worktreePath}；已改在隔离 worktree 中新建 Session 继续。`,
        // 这是避免继续修改主工作区的强制安全迁移，不受用户配置的普通接力次数限制。
        ignoreHandoffBudget: true,
      })
      return
    }
    const sessionRecord = this.store.snapshot().workspaceSessions?.[workspaceKeyFor(task)]
    if (sessionRecord && sessionRecord.sessionId === task.currentSessionId && sessionRecord.title && agent.session) {
      const titles = this.service('sessionTitle')
      if (titles) {
        try {
          // DSH exposes a Session's title through the sessionTitle service, not as a Session field.
          // Reading the projection prevents a rename/append on every scheduler pass.
          let currentTitle
          let readable = false
          if (typeof titles.get === 'function') {
            currentTitle = titles.get(agent.session)?.title
            readable = true
          } else if (Object.prototype.hasOwnProperty.call(agent.session, 'title')) {
            currentTitle = agent.session.title
            readable = true
          }
          if (readable && currentTitle !== sessionRecord.title && typeof titles.rename === 'function') {
            const accepted = titles.rename(agent.session, sessionRecord.title)
            const acceptedTitle = accepted && typeof accepted.title === 'string' && accepted.title ? accepted.title : sessionRecord.title
            if (acceptedTitle !== sessionRecord.title) {
              // DSH normalizes/truncates titles; persist the accepted value so normalization does not trigger a rename each tick.
              await this.store.mutate(draft => {
                const record = draft.workspaceSessions?.[workspaceKeyFor(task)]
                if (!record || record.sessionId !== task.currentSessionId || record.title !== sessionRecord.title) return
                record.title = acceptedTitle
                record.updatedAt = nowIso(this.now())
              })
            }
          }
        } catch (error) { this.warn(`session title sync failed: ${safeMessage(error, 200)}`) }
      }
    }
    const effective = this.effectiveSettings(task, settings)
    const now = this.now()
    if (agent.status === 'running') {
      const started = Date.parse(task.roundStartedAt || task.updatedAt || '')
      const timeoutMinutes = effective.roundTimeoutMinutes || 30
      const timeoutMs = timeoutMinutes * 60 * 1000
      if (Number.isFinite(started) && now - started > timeoutMs) {
        try { agent.cancel?.({ kind: 'hook', reason: 'pr-tower round timeout' }) } catch { /* cancellation is best effort */ }
        await this.failTask(taskId, `第 ${task.roundsUsed} 轮超过 ${timeoutMinutes} 分钟未完成，插件已取消该轮；可点击重试。`)
      }
      return
    }

    const events = typeof agent.session?.snapshotEvents === 'function' ? agent.session.snapshotEvents() : []
    const signature = `${task.currentSessionId}:${events.length}:${task.roundsUsed}`
    if (this.runtime.processedIdle.get(taskId) === signature) return
    this.runtime.processedIdle.set(taskId, signature)
    const roundStart = Number.isFinite(task.roundStartedEventCount) ? Math.max(0, task.roundStartedEventCount) : 0
    const lastText = extractLastAssistantText(events.slice(roundStart))
    const parsed = parseAssistantStatus(lastText)

    if (parsed.status === 'DONE') {
      await this.finishTask(taskId, 'done', parsed.summary || '已完成', parsed.fixPrUrl)
      return
    }
    if (parsed.status === 'BLOCKED') {
      await this.finishTask(taskId, 'blocked', parsed.summary || 'Agent 报告需要人工处理', parsed.fixPrUrl)
      return
    }
    const maxRounds = effective.maxRounds
    if ((task.roundsUsed || 0) >= maxRounds) {
      await this.handoffTask(taskId, agent, lastText, parsed)
      return
    }
    const nextRound = (task.roundsUsed || 0) + 1
    const prompt = task.pendingKind === 'conflict'
      ? buildConflictResolutionPrompt(task, effective, {
          round: nextRound,
          reusedSession: true,
          continuation: true,
          missingStatus: parsed.status === null,
          summary: parsed.summary || '',
          errorCode: task.conflictRepairCode || null,
          errorMessage: task.conflictRepairReason || '',
          remote: effective.remote || settings.remote || 'origin',
          baseBranch: task.baseBranch || null,
        })
      : buildContinuationPrompt(task, nextRound, effective, {
          missingStatus: parsed.status === null,
          summary: parsed.summary || '',
        })
    try {
      agent.followup(makeUserMessage(prompt))
    } catch (error) {
      await this.failTask(taskId, `发送第 ${nextRound} 轮失败：${safeMessage(error, 500)}`)
      return
    }
    const roundStartedEventCount = typeof agent.session?.snapshotEvents === 'function'
      ? agent.session.snapshotEvents().length
      : 0
    const at = nowIso(now)
    await this.store.mutate(draft => {
      const current = draft.tasks[taskId]
      if (!current || current.status !== 'running') return
      current.roundsUsed = nextRound
      current.roundStartedAt = at
      current.roundStartedEventCount = roundStartedEventCount
      current.updatedAt = at
      current.lastStatus = 'running'
      current.lastSummary = parsed.summary || current.lastSummary || ''
      current.lastAssistantText = truncate(lastText, 6000)
      if (parsed.fixPrUrl) current.fixPrUrl = parsed.fixPrUrl
      const sessionKey = workspaceKeyFor(current)
      const sessionRecord = draft.workspaceSessions?.[sessionKey]
      if (sessionRecord && sessionRecord.sessionId === current.currentSessionId) {
        sessionRecord.roundsUsed = Math.max(Number(sessionRecord.roundsUsed) || 0, nextRound)
        sessionRecord.lastTaskId = taskId
        sessionRecord.updatedAt = at
      }
    })
  }

  async finishTask(taskId, status, summary, fixPrUrl) {
    const at = nowIso(this.now())
    const taskBefore = this.store.snapshot().tasks[taskId]
    const sessionId = taskBefore?.currentSessionId
    const releaseWorkspace = this.holdWorkspace(taskBefore)
    try {
      let changed = false
      await this.store.mutate(draft => {
        const task = draft.tasks[taskId]
        if (!task || task.status !== 'running') return
        changed = true
        task.status = status
        task.phase = status === 'done' ? 'done' : 'blocked'
        task.summary = truncate(summary || '', 8000)
        task.lastSummary = truncate(summary || task.lastSummary || '', 1000)
        task.error = null
        task.finishedAt = at
        task.updatedAt = at
        if (fixPrUrl) task.fixPrUrl = fixPrUrl
        if (status === 'done' && task.fixPrUrl && task.mode !== 'review' && task.fixBranch && task.baseBranch
          && draft.settings.enabled && draft.settings.autoMergeFixPr && !task.autoMergeRequestedAt) {
          task.autoMergeRequestedAt = at
          task.autoMergeError = null
          task.autoMergeErrorCode = null
          task.autoMergeTerminal = false
          task.autoMergeTerminalHeadSha = null
        }
      })
      if (changed) await this.disposeAgent(sessionId, taskId)
      this.info(`task ${taskId} ${status}`)
    } finally {
      releaseWorkspace()
    }
  }

  async failTask(taskId, message) {
    const at = nowIso(this.now())
    const taskBefore = this.store.snapshot().tasks[taskId]
    const sessionId = taskBefore?.currentSessionId
    const releaseWorkspace = this.holdWorkspace(taskBefore)
    try {
      let changed = false
      await this.store.mutate(draft => {
        const task = draft.tasks[taskId]
        if (!task || task.status !== 'running') return
        changed = true
        task.status = 'error'
        task.phase = 'error'
        task.error = truncate(message || '未知错误', 2000)
        task.finishedAt = at
        task.updatedAt = at
      })
      if (changed) await this.disposeAgent(sessionId, taskId)
      this.warn(`task ${taskId} failed: ${truncate(message, 500)}`)
    } finally {
      releaseWorkspace()
    }
  }

  /**
   * Create a successor Session after 50 rounds (or after a lost session), carrying a handoff summary.
   * `options.ignoreHandoffBudget` is reserved for the mandatory legacy-cwd safety migration; ordinary
   * round-limit or recovery handoffs still stop at maxHandoffs.
   */
  async handoffTask(taskId, _agent, lastText, parsed, options = {}) {
    const state = this.store.snapshot()
    const task = state.tasks[taskId]
    if (!task || task.status !== 'running') return
    const conflictMode = task.pendingKind === 'conflict'
    const settings = state.settings
    const maxHandoffs = task.maxHandoffs ?? settings.maxHandoffs
    if (options.ignoreHandoffBudget !== true && (task.handoffCount || 0) >= maxHandoffs) {
      const message = `已达到最大接力次数（${maxHandoffs} 次，共 ${(task.handoffCount || 0) + 1} 个会话），任务仍未完成。`
        + (options.recoveryError ? ` 恢复错误：${options.recoveryError}` : '')
        + (parsed?.summary ? ` 最近摘要：${parsed.summary}` : '')
      await this.finishTask(taskId, 'blocked', message)
      return
    }
    let digest = null
    try {
      digest = await this.git.digest(task.worktreePath, task.mergeCommitSha)
    } catch (error) {
      digest = { status: '', commits: '', diffStat: `(无法读取 git 状态：${safeMessage(error, 200)})` }
    }
    const structured = parsed && parsed.handoff ? parsed.handoff : null
    const summaryPart = parsed && parsed.summary ? `上一轮摘要：${parsed.summary}` : ''
    const excerptPart = lastText ? `上一轮回复片段：\n${truncate(lastText, 3000)}` : ''
    const recoveryPart = options.recoveryError ? `会话恢复失败：${options.recoveryError}` : ''
    const recordText = structured || [summaryPart, excerptPart, recoveryPart].filter(Boolean).join('\n\n') || '（上一轮没有留下可读的交接文本）'
    const at = nowIso(this.now())
    const oldSessionId = task.currentSessionId || null
    await this.store.mutate(draft => {
      const current = draft.tasks[taskId]
      if (!current || current.status !== 'running') return
      current.handoffCount = (current.handoffCount || 0) + 1
      current.handoff = {
        fromSessionId: current.currentSessionId || null,
        text: truncate(recordText, 12000),
        at,
        structured: Boolean(structured),
      }
      if (current.currentSessionId) {
        current.previousSessionIds = [...new Set([...(current.previousSessionIds || []), current.currentSessionId])]
      }
      current.phase = 'handoff'
      current.updatedAt = at
    })
    try {
      const created = await this.createSession(taskId, {
        kind: conflictMode ? 'conflict' : 'successor',
        handoffText: recordText,
        digest,
        reason: options.recoveryError ? 'recovery' : 'round-limit',
        forceNew: true,
      })
      if (created) this.info(`task ${taskId} handed off to session ${created.sessionId}`)
      if (created && oldSessionId && oldSessionId !== created.sessionId) await this.disposeAgent(oldSessionId, taskId)
    } catch (error) {
      await this.failTask(taskId, `创建接力会话失败：${safeMessage(error, 800)}`)
    }
  }

  async cancelTask(taskId) {
    const state = this.store.snapshot()
    const task = state.tasks[taskId]
    if (!task) throw new TowerError(`任务 ${taskId} 不存在`, 'PRTOWER_TASK_MISSING')
    if (task.status !== 'running' && task.status !== 'queued') return { cancelled: false }
    const at = nowIso(this.now())
    const oldSessionId = task.currentSessionId || null
    const releaseWorkspace = this.holdWorkspace(task)
    try {
      let changed = false
      await this.store.mutate(draft => {
        const current = draft.tasks[taskId]
        if (!current || (current.status !== 'running' && current.status !== 'queued')) return
        changed = true
        current.status = 'cancelled'
        current.phase = 'cancelled'
        current.error = null
        current.summary = '用户已取消'
        current.finishedAt = at
        current.updatedAt = at
      })
      if (!changed) return { cancelled: false }
      if (oldSessionId) {
        const agent = this.service('agents')?.get?.(oldSessionId)
        if (agent && typeof agent.cancel === 'function') {
          try { agent.cancel({ kind: 'user' }) } catch (error) { this.warn(`cancel agent failed: ${safeMessage(error, 200)}`) }
        }
        await this.disposeAgent(oldSessionId, taskId)
      }
      this.runtime.processedIdle.delete(taskId)
      return { cancelled: true }
    } finally {
      releaseWorkspace()
    }
  }

  async retryTask(taskId) {
    const state = this.store.snapshot()
    const task = state.tasks[taskId]
    if (!task) throw new TowerError(`任务 ${taskId} 不存在`, 'PRTOWER_TASK_MISSING')
    if (!RETRYABLE.has(task.status)) throw new TowerError('只有失败、阻塞或已取消的任务可以重试', 'PRTOWER_NOT_RETRYABLE')
    const at = nowIso(this.now())
    const oldSessionId = task.currentSessionId || null
    const conflictRetry = task.pendingKind === 'conflict' && Boolean(task.fixPrUrl) && !task.fixPrMergedAt
      && task.fixPrState !== 'closed' && task.fixPrState !== 'merged'
    const releaseWorkspace = this.holdWorkspace(task)
    try {
      await this.store.mutate(draft => {
        const current = draft.tasks[taskId]
        if (!current || !RETRYABLE.has(current.status)) return
        current.status = 'queued'
        current.phase = 'queued'
        current.error = null
        current.summary = ''
        current.finishedAt = null
        current.currentSessionId = null
        current.roundsUsed = 0
        current.roundStartedAt = null
        current.roundStartedEventCount = 0
        current.pendingKind = conflictRetry ? 'conflict' : 'retry'
        current.retryCount = (current.retryCount || 0) + 1
        current.updatedAt = at
      })
      if (oldSessionId) await this.disposeAgent(oldSessionId, taskId)
      this.runtime.processedIdle.delete(taskId)
      return { retried: true }
    } finally {
      releaseWorkspace()
    }
  }

  /** Persist the merged state reported by GitHub on the task. */
  async recordFixPrMerged(taskId, pr) {
    const at = pr.mergedAt || nowIso(this.now())
    await this.store.mutate(draft => {
      const current = draft.tasks[taskId]
      if (!current) return
      current.fixPrMergedAt = at
      current.fixPrMergeCommitSha = pr.mergeCommitSha || current.fixPrMergeCommitSha || null
      current.fixPrState = 'merged'
      current.fixPrDraft = false
      if (typeof pr.headSha === 'string' && pr.headSha) current.fixPrHeadSha = pr.headSha
      current.fixPrMergeError = null
      current.fixPrMergeErrorCode = null
      current.autoMergeError = null
      current.autoMergeErrorCode = null
      current.autoMergeTerminal = false
      current.autoMergeTerminalHeadSha = null
      current.updatedAt = at
    })
    this.requestCleanup()
    return at
  }

  /** Remove a merged task's isolated worktree and branches, or persist why it was kept. */
  async cleanupMergedTask(taskId) {
    if (this.runtime.cleaningTasks.has(taskId)) return { taskId, cleaned: false, busy: true }
    this.runtime.cleaningTasks.add(taskId)
    try {
      return await this.cleanupMergedTaskInternal(taskId)
    } finally {
      this.runtime.cleaningTasks.delete(taskId)
    }
  }

  async cleanupMergedTaskInternal(taskId) {
    const state = this.store.snapshot()
    const task = state.tasks[taskId]
    if (!task) return null
    if (!(task.fixPrMergedAt || task.fixPrState === 'merged')) return null
    if (task.status !== 'done' || task.mode === 'review' || !task.fixBranch || !task.worktreePath) return null
    if (task.cleanupState === 'done') return { taskId, cleaned: true, alreadyDone: true, cleanupState: 'done', cleanupReason: null }
    const mark = async (cleanupState, reason, code = null) => {
      const at = nowIso(this.now())
      const cleanupReason = reason ? truncate(reason, 800) : null
      await this.store.mutate(draft => {
        const current = draft.tasks[taskId]
        if (!current) return
        current.cleanupState = cleanupState
        current.cleanupAt = cleanupState === 'done' ? at : null
        current.cleanupReason = cleanupReason
        current.cleanupCode = cleanupState === 'done' ? null : code
        current.cleanupCheckedAt = at
      })
      return { taskId, cleaned: cleanupState === 'done', cleanupState, cleanupReason, code }
    }
    const root = typeof task.gitRoot === 'string' && task.gitRoot ? task.gitRoot : task.workspacePath
    if (!root) {
      return mark('skipped', '隔离工作区路径不在 PR 防护塔管理目录内，已保留', 'unsafe-path')
    }
    const managed = await this.resolveManagedWorktreePath(task.worktreePath)
    if (!managed.ok) {
      return mark(managed.transient ? 'error' : 'skipped', managed.reason, managed.transient ? 'transient-error' : 'unsafe-path')
    }
    const target = managed.path
    let result
    try {
      result = await this.git.cleanupMergedWorktree({
        root,
        worktreePath: target,
        branch: task.fixBranch,
        expectedHead: task.fixPrHeadSha || null,
        baseBranch: task.baseBranch || null,
        remote: state.settings.remote || 'origin',
        includeIgnored: state.settings.cleanupIgnoredArtifacts === true,
      })
    } catch (error) {
      const reason = truncate(safeMessage(error, 900), 800)
      this.warn(`cleanup merged task ${taskId} failed: ${reason}`)
      return mark('error', reason, 'transient-error')
    }
    if (result && result.cleaned) {
      const done = await mark('done', null)
      this.info(`cleaned merged task ${taskId}: worktree=${result.removedWorktree === true} local=${result.deletedLocalBranch === true} remote=${result.deletedRemoteBranch === true}`)
      return { ...result, ...done }
    }
    return mark('skipped', result && typeof result.skipped === 'string' ? result.skipped : '无法确认可以安全清理，已保留', result && typeof result.code === 'string' ? result.code : 'unsafe')
  }

  /**
   * Confirm a task's worktree path is still a real directory inside the plugin's managed root.
   * Lexical prefix checks alone are not enough: Git resolves symbolic links/junctions to the
   * registered worktree path, so a link inside the root could delete an unrelated worktree.
   */
  async resolveManagedWorktreePath(worktreePath) {
    const root = path.resolve(this.worktreeRoot)
    const target = path.resolve(worktreePath)
    const relative = path.relative(root, target)
    if (relative === '' || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      return { ok: false, reason: '隔离工作区路径不在 PR 防护塔管理目录内，已保留' }
    }
    let stat
    try {
      stat = await fs.lstat(target)
    } catch (error) {
      if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return { ok: true, path: target }
      return { ok: false, transient: true, reason: `无法确认隔离工作区路径，已保留待重试：${safeMessage(error, 200)}` }
    }
    if (stat.isSymbolicLink()) return { ok: false, reason: '隔离工作区路径是符号链接，已保留' }
    let realRoot
    let realTarget
    try {
      [realRoot, realTarget] = await Promise.all([fs.realpath(root), fs.realpath(target)])
    } catch (error) {
      return { ok: false, transient: true, reason: `无法确认隔离工作区真实路径，已保留待重试：${safeMessage(error, 200)}` }
    }
    const caseInsensitive = process.platform === 'win32' || process.platform === 'darwin'
    const expected = path.join(realRoot, relative)
    const normalize = value => (caseInsensitive ? value.toLowerCase() : value)
    if (normalize(expected) !== normalize(realTarget)) {
      return { ok: false, reason: '隔离工作区路径解析后不在 PR 防护塔管理目录内，已保留' }
    }
    return { ok: true, path: realTarget }
  }

  /** Wake the background cleanup worker without blocking polling or merge API responses. */
  requestCleanup() {
    if (this.runtime.stopped) return
    this.runtime.cleanupRequested = true
    void this.kickCleanup().catch(error => this.warn(`cleanup sweep failed: ${safeMessage(error)}`))
  }

  /** Single-flight background cleanup sweep; follow-up requests run one extra pass. */
  kickCleanup() {
    if (this.runtime.stopped) return Promise.resolve()
    if (!this.runtime.cleanupSweep) {
      this.runtime.cleanupSweep = (async () => {
        try {
          do {
            this.runtime.cleanupRequested = false
            await this.cleanupMergedTasks()
          } while (this.runtime.cleanupRequested && !this.runtime.stopped)
        } finally {
          this.runtime.cleanupSweep = null
        }
      })()
    }
    return this.runtime.cleanupSweep
  }

  /** Clean merged tasks that predate automatic cleanup or failed transiently, retrying safely on later polls. */
  async cleanupMergedTasks() {
    const state = this.store.snapshot()
    const includeIgnored = state.settings.cleanupIgnoredArtifacts === true
    const candidates = Object.values(state.tasks).filter(task =>
      (task.fixPrMergedAt || task.fixPrState === 'merged') && task.status === 'done'
      && task.mode !== 'review' && task.fixBranch && task.worktreePath
      && (task.cleanupState !== 'done' && task.cleanupState !== 'skipped'
        || (includeIgnored && task.cleanupState === 'skipped' && task.cleanupCode === 'ignored-files')))
    for (const task of candidates) {
      const latest = this.store.snapshot().tasks[task.id]
      if (!latest || latest.cleanupState === 'done') continue
      if (latest.cleanupState === 'skipped' && !(includeIgnored && latest.cleanupCode === 'ignored-files')) continue
      await this.cleanupMergedTask(task.id)
    }
  }

  /** Persist the last manual merge failure on the task so the card can explain what blocked it. */
  async recordManualMergeFailure(taskId, error) {
    const code = error && typeof error.code === 'string' ? error.code : null
    const message = safeMessage(error, 800)
    await this.store.mutate(draft => {
      const current = draft.tasks[taskId]
      if (!current || current.status !== 'done' || current.fixPrMergedAt || current.fixPrState === 'closed' || current.fixPrState === 'merged') return
      current.fixPrMergeError = message
      current.fixPrMergeErrorCode = code
      current.updatedAt = nowIso(this.now())
    })
  }

  /**
   * Turn a confirmed merge conflict / behind-unmergeable block into an automatic agent repair round.
   * Keeps the same task/worktree/fix branch; the agent integrates the target branch, resolves conflicts,
   * verifies and pushes, then DONE re-enters the automatic merge sweep.
   * @param {string} taskId
   * @param {{ code?: string | null, message?: string | null, auto?: boolean }} [details]
   */
  async queueConflictResolution(taskId, { code = null, message = '', auto = false } = {}) {
    if (this.runtime.stopped) return { queued: false, reason: 'stopped' }
    if (!RECOVERABLE_AUTO_MERGE_CODES.has(code)) return { queued: false, reason: 'not-conflict' }
    if (this.runtime.mergingTasks.has(taskId)) return { queued: false, reason: 'merge-in-progress' }
    const initial = this.store.snapshot()
    const task = initial.tasks[taskId]
    if (!task) return { queued: false, reason: 'missing' }
    const max = Math.max(0, Number(this.effectiveSettings(task, initial.settings).maxConflictRepairs ?? 2))
    if ((task.conflictRepairCount || 0) >= max) return { queued: false, exhausted: true, max }
    if (!initial.settings.enabled || (auto && !initial.settings.autoMergeFixPr)) return { queued: false, reason: 'disabled' }
    let queued = false
    let attempt = 0
    await this.store.mutate(draft => {
      const current = draft.tasks[taskId]
      const live = draft.settings
      if (!current || current.status !== 'done' || current.mode === 'review') return
      if (!current.fixPrUrl || !current.fixBranch || !current.baseBranch || !current.worktreePath) return
      if (current.fixPrMergedAt || current.fixPrState === 'closed' || current.fixPrState === 'merged') return
      if (!live.enabled || (auto && !live.autoMergeFixPr)) return
      const liveMax = Math.max(0, Number(this.effectiveSettings(current, live).maxConflictRepairs ?? 2))
      if ((current.conflictRepairCount || 0) >= liveMax) return
      const at = nowIso(this.now())
      current.conflictRepairCount = (current.conflictRepairCount || 0) + 1
      attempt = current.conflictRepairCount
      current.conflictRepairCode = code
      current.conflictRepairReason = truncate(message || code || '修复 PR 与目标分支存在合并冲突', 800)
      current.status = 'queued'
      current.phase = 'queued'
      current.pendingKind = 'conflict'
      current.startedAt = at
      current.finishedAt = null
      current.error = null
      current.summary = ''
      current.lastSummary = ''
      current.currentSessionId = null
      current.roundsUsed = 0
      current.roundStartedAt = null
      current.roundStartedEventCount = 0
      current.autoMergeRequestedAt = at
      current.autoMergeError = null
      current.autoMergeErrorCode = null
      current.autoMergeTerminal = false
      current.autoMergeTerminalHeadSha = null
      current.fixPrMergeError = null
      current.fixPrMergeErrorCode = null
      current.updatedAt = at
      queued = true
    })
    if (!queued) {
      const latest = this.store.snapshot().tasks[taskId]
      const exhausted = latest && (latest.conflictRepairCount || 0) >= Math.max(0, Number(this.effectiveSettings(latest, this.store.snapshot().settings).maxConflictRepairs ?? 2))
      return { queued: false, exhausted, max }
    }
    this.info(`queued automatic conflict resolution for task ${taskId} (attempt ${attempt}/${max})`)
    void this.startQueued().catch(error => this.warn(`start conflict resolution for task ${taskId} failed: ${safeMessage(error)}`))
    return { queued: true, attempt, max }
  }

  /** Record an authoritative open/closed state reported by GitHub for a task's fix PR. */
  async recordFixPrState(taskId, state, pr) {
    await this.store.mutate(draft => {
      const current = draft.tasks[taskId]
      if (!current || current.fixPrMergedAt) return
      current.fixPrState = state
      current.fixPrDraft = pr && pr.draft === true
      current.fixPrStateCheckedAt = nowIso(this.now())
      const previousHead = current.fixPrHeadSha || null
      const nextHead = pr && typeof pr.headSha === 'string' && pr.headSha ? pr.headSha : null
      if (nextHead) current.fixPrHeadSha = nextHead
      if (state === 'closed') {
        current.autoMergeError = null
        current.autoMergeErrorCode = null
        current.autoMergeTerminal = false
        current.autoMergeTerminalHeadSha = null
        current.fixPrMergeError = null
        current.fixPrMergeErrorCode = null
        return
      }
      if (state !== 'open') return
      const blocker = mergeBlockerFor(pr)
      const mergeState = pr && typeof pr.mergeableState === 'string' ? pr.mergeableState.toLowerCase() : ''
      const confirmedMergeable = Boolean(pr && pr.mergeable === true && (mergeState === 'clean' || mergeState === 'unstable'))
      const strictlyMergeable = Boolean(pr && pr.mergeable === true && mergeState === 'clean')
      const headChanged = Boolean(nextHead && previousHead !== nextHead)
      if (headChanged) {
        current.fixPrMergeError = null
        current.fixPrMergeErrorCode = null
        if (current.autoMergeTerminal && RECOVERABLE_AUTO_MERGE_CODES.has(current.autoMergeErrorCode)) {
          current.autoMergeTerminal = false
          current.autoMergeTerminalHeadSha = null
          current.autoMergeError = null
          current.autoMergeErrorCode = null
        }
      }
      if (current.autoMergeTerminal && RECOVERABLE_AUTO_MERGE_CODES.has(current.autoMergeErrorCode)) {
        const terminalHeadChanged = Boolean(nextHead && current.autoMergeTerminalHeadSha && current.autoMergeTerminalHeadSha !== nextHead)
        const blockerNowRetryable = Boolean(blocker && !AUTO_MERGE_TERMINAL_CODES.has(blocker.code))
        if (terminalHeadChanged || confirmedMergeable || blockerNowRetryable) {
          current.autoMergeTerminal = false
          current.autoMergeTerminalHeadSha = null
          current.autoMergeError = null
          current.autoMergeErrorCode = null
        }
      }
      if (current.fixPrMergeError) {
        if (blocker) {
          if (blocker.code !== current.fixPrMergeErrorCode) {
            current.fixPrMergeError = blocker.message
            current.fixPrMergeErrorCode = blocker.code
          }
        } else if (strictlyMergeable) {
          current.fixPrMergeError = null
          current.fixPrMergeErrorCode = null
        }
      }
    })
  }

  /**
   * Refresh fix PR lifecycle state for completed tasks whose PR is not known to be closed or merged.
   * Per-task failures are logged and never fail the repository poll.
   */
  async syncFixPrStates() {
    const state = this.store.snapshot()
    if (!this.github) return
    const candidates = Object.values(state.tasks).filter(task => task.fixPrUrl && task.status === 'done'
      && !task.fixPrMergedAt && task.fixPrState !== 'closed' && task.fixPrState !== 'merged'
      && !this.runtime.mergingTasks.has(task.id))
    if (candidates.length === 0) return
    this.syncCliCommands(state.settings)
    for (const task of candidates) {
      const parsed = parsePullRequestUrl(task.fixPrUrl)
      if (!parsed || parsed.repo.toLowerCase() !== task.repo.toLowerCase()) continue
      try {
        const pr = await this.github.getPullRequest(task.repo, parsed.number)
        if (this.runtime.mergingTasks.has(task.id)) continue
        const latest = this.store.snapshot().tasks[task.id]
        if (!latest || latest.fixPrUrl !== task.fixPrUrl || latest.fixPrMergedAt) continue
        if (pr.merged || pr.state === 'merged') await this.recordFixPrMerged(task.id, pr)
        else if (pr.state === 'closed') await this.recordFixPrState(task.id, 'closed', pr)
        else await this.recordFixPrState(task.id, 'open', pr)
      } catch (error) {
        this.warn(`sync fix PR ${task.fixPrUrl} failed: ${safeMessage(error, 200)}`)
      }
    }
  }

  /** Start the automatic merge worker without blocking the caller; failures are logged. */
  requestAutoMerge(options = {}) {
    if (this.runtime.stopped) return
    void this.kickAutoMerge(options).catch(error => this.warn(`auto merge sweep failed: ${safeMessage(error)}`))
  }

  /** Abort in-flight automatic merge commands/waits and rotate the controller so a later re-enable starts fresh. */
  abortInFlightAutoMerge() {
    try { this.runtime.autoMergeAbort.abort() } catch { /* already aborted */ }
    this.runtime.autoMergeAbort = new AbortController()
  }

  /**
   * Run the automatic fix PR merge worker. Sweeps are single-flight; a poll requesting retryFailed
   * queues one follow-up pass after the current sweep instead of starting a concurrent one.
   * Callers that must not block on GitHub I/O should use requestAutoMerge().
   * @param {{ retryFailed?: boolean }} [options]
   */
  kickAutoMerge(options = {}) {
    if (this.runtime.stopped) return Promise.resolve({ attempted: 0, merged: 0 })
    if (options.retryFailed === true) this.runtime.autoMergeRetryRequested = true
    if (!this.runtime.autoMergeSweep) {
      this.runtime.autoMergeSweep = (async () => {
        try {
          do {
            const retryFailed = this.runtime.autoMergeRetryRequested === true
            this.runtime.autoMergeRetryRequested = false
            await this.runAutoMergeSweep({ retryFailed })
          } while (this.runtime.autoMergeRetryRequested === true && !this.runtime.stopped)
        } finally {
          this.runtime.autoMergeSweep = null
        }
      })()
    }
    return this.runtime.autoMergeSweep
  }

  /**
   * Merge fix PRs that were explicitly marked for automatic merging when their task completed.
   * The setting is read live, so switching it off stops new attempts; earlier completed tasks
   * are never picked up retroactively.
   */
  async runAutoMergeSweep({ retryFailed = false } = {}) {
    const initial = this.store.snapshot()
    if (this.runtime.stopped || !initial.settings.enabled || !initial.settings.autoMergeFixPr) return { attempted: 0, merged: 0 }
    this.syncCliCommands(initial.settings)
    // Older versions (and tasks before this feature) may already be sitting in a terminal
    // conflict/behind state. Wake one automatic repair round when budget remains.
    for (const task of Object.values(initial.tasks)) {
      if (task.status !== 'done' || !task.fixPrUrl || task.fixPrMergedAt || task.fixPrState === 'closed' || task.fixPrState === 'merged') continue
      if (!task.autoMergeRequestedAt || task.autoMergeTerminal !== true || !RECOVERABLE_AUTO_MERGE_CODES.has(task.autoMergeErrorCode)) continue
      await this.queueConflictResolution(task.id, {
        code: task.autoMergeErrorCode,
        message: task.autoMergeError || '修复 PR 与目标分支存在合并冲突，无法合并。',
        auto: true,
      })
    }
    const afterConflictQueue = this.store.snapshot()
    const candidates = Object.values(afterConflictQueue.tasks).filter(task => task.status === 'done' && task.fixPrUrl
      && task.autoMergeRequestedAt && !task.fixPrMergedAt
      && task.fixPrState !== 'closed' && task.fixPrState !== 'merged'
      && task.autoMergeTerminal !== true
      && !this.runtime.mergingTasks.has(task.id)
      && (retryFailed || !task.autoMergeError))
    let attempted = 0
    let merged = 0
    for (const candidate of candidates) {
      if (this.runtime.stopped) break
      const state = this.store.snapshot()
      if (!state.settings.enabled || !state.settings.autoMergeFixPr) break
      const task = state.tasks[candidate.id]
      if (!task || task.status !== 'done' || !task.fixPrUrl || !task.autoMergeRequestedAt
        || task.fixPrMergedAt || task.fixPrState === 'closed' || task.fixPrState === 'merged'
        || task.autoMergeTerminal === true || this.runtime.mergingTasks.has(task.id)
        || (!retryFailed && task.autoMergeError)) continue
      attempted += 1
      try {
        const result = await this.mergeFixPr(task.id, { auto: true })
        if (result && result.merged) merged += 1
      } catch (error) {
        const liveSettings = this.store.snapshot().settings
        if (error?.code === 'PRTOWER_AUTO_MERGE_ABORTED' || this.runtime.stopped
          || !liveSettings.enabled || !liveSettings.autoMergeFixPr) {
          this.info(`auto merge fix PR for task ${task.id} stopped`)
          continue
        }
        const message = safeMessage(error, 800)
        if (RECOVERABLE_AUTO_MERGE_CODES.has(error?.code)) {
          const queued = await this.queueConflictResolution(task.id, { code: error.code, message, auto: true })
          if (queued.queued) {
            this.info(`auto merge conflict for task ${task.id} queued automatic conflict resolution (attempt ${queued.attempt}/${queued.max})`)
            continue
          }
        }
        const terminal = typeof error?.code === 'string' && AUTO_MERGE_TERMINAL_CODES.has(error.code)
        const latest = this.store.snapshot().tasks[task.id]
        if (latest && !latest.fixPrMergedAt && latest.fixPrState !== 'closed') {
          await this.store.mutate(draft => {
            const current = draft.tasks[task.id]
            if (!current || current.fixPrMergedAt || current.fixPrState === 'closed') return
            current.autoMergeError = message
            current.autoMergeErrorCode = typeof error?.code === 'string' ? error.code : null
            current.autoMergeTerminal = terminal
            current.autoMergeTerminalHeadSha = terminal ? (current.fixPrHeadSha || null) : null
            current.updatedAt = nowIso(this.now())
          })
        }
        this.warn(`auto merge fix PR for task ${task.id} failed: ${message}`)
      }
    }
    return { attempted, merged }
  }

  /**
   * User-triggered merge of a completed task's fix PR. A Draft PR is marked ready first;
   * the merge is pinned to the head commit that was inspected and respects GitHub branch protections.
   * With `{ auto: true }`, the caller is the opt-in automatic worker and the PR must come from
   * the task's own repository, plugin-created fix branch, and target the task's base branch.
   * @param {string} taskId
   * @param {{ auto?: boolean }} [options]
   */
  async mergeFixPr(taskId, options = {}) {
    const auto = options.auto === true
    const autoSignal = auto ? this.runtime.autoMergeAbort.signal : null
    const ghOptions = autoSignal ? { signal: autoSignal } : undefined
    const abortAuto = () => {
      throw new TowerError('自动合并已停止或关闭，已中止', 'PRTOWER_AUTO_MERGE_ABORTED')
    }
    const ensureAutoAllowed = () => {
      if (!auto) return
      const live = this.store.snapshot().settings
      if (this.runtime.stopped || autoSignal.aborted || !live.enabled || !live.autoMergeFixPr) abortAuto()
    }
    const callGithub = async call => {
      try {
        return await call()
      } catch (error) {
        if (auto && (this.runtime.stopped || autoSignal.aborted || error?.code === 'GH_ABORTED')) abortAuto()
        throw error
      }
    }
    const waitForConfirmation = ms => {
      if (!auto) return new Promise(resolve => setTimeout(resolve, ms))
      return new Promise((resolve, reject) => {
        if (autoSignal.aborted) {
          reject(new TowerError('自动合并已停止或关闭，已中止', 'PRTOWER_AUTO_MERGE_ABORTED'))
          return
        }
        const onAbort = () => {
          clearTimeout(timer)
          reject(new TowerError('自动合并已停止或关闭，已中止', 'PRTOWER_AUTO_MERGE_ABORTED'))
        }
        const timer = setTimeout(() => {
          autoSignal.removeEventListener('abort', onAbort)
          resolve()
        }, ms)
        autoSignal.addEventListener('abort', onAbort, { once: true })
      })
    }
    const state = this.store.snapshot()
    const task = state.tasks[taskId]
    if (!task) throw new TowerError(`任务 ${taskId} 不存在`, 'PRTOWER_TASK_MISSING')
    if (task.fixPrMergedAt) return { merged: true, alreadyMerged: true, mergedAt: task.fixPrMergedAt }
    if (!task.fixPrUrl) throw new TowerError('该任务没有修复 PR', 'PRTOWER_NO_FIX_PR')
    if (task.status !== 'done') throw new TowerError('只有已完成的修复任务可以合并修复 PR', 'PRTOWER_NOT_MERGEABLE')
    if (auto) {
      if (task.mode === 'review') throw new TowerError('仅审查任务不会自动合并修复 PR', 'PRTOWER_NOT_MERGEABLE')
      if (!task.fixBranch) throw new TowerError('任务缺少修复分支，无法自动合并修复 PR', 'PRTOWER_FIX_PR_MISMATCH')
      if (!task.baseBranch) throw new TowerError('任务缺少目标分支，无法自动合并修复 PR', 'PRTOWER_FIX_PR_BASE_MISMATCH')
      if (this.runtime.stopped || autoSignal.aborted) abortAuto()
    }
    const parsed = parsePullRequestUrl(task.fixPrUrl)
    if (!parsed || parsed.repo.toLowerCase() !== task.repo.toLowerCase()) {
      throw new TowerError('修复 PR 链接不属于当前任务的仓库，已拒绝合并', 'PRTOWER_FIX_PR_MISMATCH')
    }
    const assertAutoOwnership = pr => {
      if (!auto) return
      if (!pr.headRepo || pr.headRepo.toLowerCase() !== task.repo.toLowerCase()) {
        throw new TowerError(`修复 PR 的源仓库 ${pr.headRepo || '（未知）'} 不是当前任务仓库 ${task.repo}，已拒绝自动合并`, 'PRTOWER_FIX_PR_HEAD_REPO_MISMATCH')
      }
      if (pr.headBranch !== task.fixBranch) {
        throw new TowerError(`修复 PR 的源分支 ${pr.headBranch || '（未知）'} 与当前任务分支 ${task.fixBranch} 不一致，已拒绝自动合并`, 'PRTOWER_FIX_PR_BRANCH_MISMATCH')
      }
      if (!pr.baseBranch || pr.baseBranch !== task.baseBranch) {
        throw new TowerError(`修复 PR 的目标分支 ${pr.baseBranch || '（未知）'} 与任务目标分支 ${task.baseBranch} 不一致，已拒绝自动合并`, 'PRTOWER_FIX_PR_BASE_MISMATCH')
      }
    }
    if (this.runtime.mergingTasks.has(taskId)) throw new TowerError('正在合并该修复 PR，请稍候', 'PRTOWER_MERGE_IN_PROGRESS')
    this.runtime.mergingTasks.add(taskId)
    try {
      this.syncCliCommands(state.settings)
      if (auto) {
        await this.store.mutate(draft => {
          const current = draft.tasks[taskId]
          if (!current) return
          const at = nowIso(this.now())
          current.autoMergeAttemptedAt = at
          current.autoMergeAttempts = (current.autoMergeAttempts || 0) + 1
          current.autoMergeError = null
          current.autoMergeErrorCode = null
          current.autoMergeTerminal = false
          current.autoMergeTerminalHeadSha = null
          current.updatedAt = at
        })
        ensureAutoAllowed()
      }
      let pr = await callGithub(() => this.github.getPullRequest(task.repo, parsed.number, ghOptions))
      assertAutoOwnership(pr)
      if (pr.merged) {
        const mergedAt = await this.recordFixPrMerged(taskId, pr)
        return { merged: true, alreadyMerged: true, mergedAt }
      }
      if (pr.state !== undefined && pr.state !== 'open') {
        if (pr.state === 'closed') await this.recordFixPrState(taskId, 'closed', pr)
        throw new TowerError(`修复 PR 当前状态为 ${pr.state}，无法合并`, 'PRTOWER_PR_NOT_OPEN')
      }
      ensureAutoAllowed()
      await this.recordFixPrState(taskId, 'open', pr)
      if (pr.draft) {
        ensureAutoAllowed()
        let readyError = null
        try {
          await callGithub(() => this.github.markReady(task.repo, parsed.number, ghOptions))
        } catch (error) {
          if (error && error.code === 'PRTOWER_AUTO_MERGE_ABORTED') throw error
          readyError = error
        }
        if (readyError) {
          ensureAutoAllowed()
          // A human may have marked it ready between our read and the command; re-check before failing.
          const again = await callGithub(() => this.github.getPullRequest(task.repo, parsed.number, ghOptions))
          pr = again
          assertAutoOwnership(pr)
          if (pr.merged) {
            const mergedAt = await this.recordFixPrMerged(taskId, pr)
            return { merged: true, alreadyMerged: true, mergedAt }
          }
          if (pr.state !== undefined && pr.state !== 'open') {
            if (pr.state === 'closed') await this.recordFixPrState(taskId, 'closed', pr)
            throw new TowerError(`修复 PR 当前状态为 ${pr.state}，无法合并`, 'PRTOWER_PR_NOT_OPEN')
          }
          if (pr.draft) throw readyError
          await this.recordFixPrState(taskId, 'open', pr)
        } else {
          // Re-read after marking Ready so mergeability comes from fresh GitHub state.
          pr = await callGithub(() => this.github.getPullRequest(task.repo, parsed.number, ghOptions))
          assertAutoOwnership(pr)
          if (pr.merged) {
            const mergedAt = await this.recordFixPrMerged(taskId, pr)
            return { merged: true, alreadyMerged: true, mergedAt }
          }
          if (pr.state !== undefined && pr.state !== 'open') {
            if (pr.state === 'closed') await this.recordFixPrState(taskId, 'closed', pr)
            throw new TowerError(`修复 PR 当前状态为 ${pr.state}，无法合并`, 'PRTOWER_PR_NOT_OPEN')
          }
          if (pr.draft) throw new TowerError('修复 PR 仍为 Draft，无法合并；请先标记为 Ready。', 'PRTOWER_PR_DRAFT')
          await this.recordFixPrState(taskId, 'open', pr)
        }
      }
      ensureAutoAllowed()
      if (!pr.headSha) throw new TowerError('无法读取修复 PR 的 head 提交，已中止合并', 'PRTOWER_PR_HEAD_MISSING')
      const blocker = mergeBlockerFor(pr)
      if (blocker) throw blocker
      let mergeError = null
      try {
        await callGithub(() => this.github.mergePullRequest(task.repo, parsed.number, pr.headSha, ghOptions))
      } catch (error) {
        if (error && error.code === 'PRTOWER_AUTO_MERGE_ABORTED') throw error
        mergeError = error
      }
      if (mergeError) {
        if (auto && (this.runtime.stopped || autoSignal.aborted)) abortAuto()
        ensureAutoAllowed()
        let latest = null
        try {
          latest = await callGithub(() => this.github.getPullRequest(task.repo, parsed.number, ghOptions))
        } catch (refreshError) {
          if (refreshError && refreshError.code === 'PRTOWER_AUTO_MERGE_ABORTED') throw refreshError
          latest = null
        }
        if (latest) {
          assertAutoOwnership(latest)
          if (latest.merged) {
            const mergedAt = await this.recordFixPrMerged(taskId, latest)
            return { merged: true, alreadyMerged: true, mergedAt }
          }
          if (latest.state !== undefined && latest.state !== 'open') {
            if (latest.state === 'closed') await this.recordFixPrState(taskId, 'closed', latest)
            throw new TowerError(`修复 PR 当前状态为 ${latest.state}，无法合并`, 'PRTOWER_PR_NOT_OPEN')
          }
          await this.recordFixPrState(taskId, 'open', latest)
          const refreshedBlocker = mergeBlockerFor(latest)
          if (refreshedBlocker) throw refreshedBlocker
        }
        const textBlocker = classifyGhMergeMessage(mergeError)
        if (textBlocker) throw textBlocker
        if (latest && latest.headSha && pr.headSha && latest.headSha !== pr.headSha) {
          throw new TowerError('修复 PR 的 head 提交在合并期间发生变化，需要基于新提交重试合并。', 'PRTOWER_PR_HEAD_CHANGED')
        }
        throw mergeError
      }
      let after = null
      for (let attempt = 0; attempt < 6; attempt += 1) {
        ensureAutoAllowed()
        after = await callGithub(() => this.github.getPullRequest(task.repo, parsed.number, ghOptions))
        if (after.merged) break
        ensureAutoAllowed()
        if (attempt < 5) await waitForConfirmation(500)
      }
      if (!after || !after.merged) throw new TowerError('合并命令已执行，但 GitHub 尚未报告 merged，请稍后刷新确认', 'PRTOWER_MERGE_UNCONFIRMED')
      const mergedAt = await this.recordFixPrMerged(taskId, after)
      this.info(`merged fix PR for task ${taskId}: ${task.fixPrUrl}`)
      return { merged: true, alreadyMerged: false, mergedAt }
    } catch (error) {
      if (!auto) await this.recordManualMergeFailure(taskId, error)
      throw error
    } finally {
      this.runtime.mergingTasks.delete(taskId)
    }
  }

  /** Add a repository watch bound to an existing DSH workspace or absolute directory. */
  async addWatch(input) {
    if (!input || typeof input !== 'object') throw new TowerError('缺少监控参数', 'PRTOWER_BAD_REQUEST')
    const repo = normalizeRepo(input.repo)
    if (this.store.snapshot().watches.some(w => w.repo.toLowerCase() === repo.toLowerCase())) {
      throw new TowerError('该仓库已在监控列表中', 'PRTOWER_DUPLICATE_WATCH')
    }
    const registry = this.service('workspaceRegistry')
    if (!registry) throw new TowerError('DSH workspaceRegistry 服务不可用', 'PRTOWER_NO_WORKSPACE_REGISTRY')
    this.syncCliCommands(this.store.snapshot().settings)
    let workspace = null
    let candidatePath = ''
    if (typeof input.workspaceId === 'string' && input.workspaceId.trim()) {
      workspace = registry.get(input.workspaceId.trim())
      if (!workspace) throw new TowerError('所选 DSH 工作区不存在', 'PRTOWER_WORKSPACE_MISSING')
      candidatePath = this.workspaceDirectory(workspace)
      if (!candidatePath) throw new TowerError('所选 DSH 工作区没有可用的主目录', 'PRTOWER_WORKSPACE_INVALID')
    } else {
      const value = input.workspacePath
      if (typeof value !== 'string' || !path.isAbsolute(value)) {
        throw new TowerError('工作区目录必须是绝对路径', 'PRTOWER_WORKSPACE_INVALID')
      }
      candidatePath = path.resolve(value)
      try {
        if (!statSync(candidatePath).isDirectory()) throw new Error('not a directory')
      } catch {
        throw new TowerError(`目录不存在或不是文件夹：${value}`, 'PRTOWER_WORKSPACE_INVALID')
      }
    }
    try {
      await this.git.topLevel(candidatePath)
    } catch (error) {
      throw new TowerError(`所选目录不是可用的 Git 仓库：${safeMessage(error, 400)}`, 'PRTOWER_NOT_GIT_REPO')
    }
    if (!workspace) workspace = await registry.create(candidatePath)
    const workspacePath = this.workspaceDirectory(workspace) || candidatePath
    const branch = typeof input.branch === 'string' ? input.branch.trim() : ''
    const at = nowIso(this.now())
    const watch = {
      id: newId('watch'),
      repo,
      workspaceId: workspace.id || '',
      workspacePath,
      workspaceTitle: workspace.title || path.basename(workspacePath),
      branch,
      enabled: true,
      since: at,
      createdAt: at,
      updatedAt: at,
      lastPolledAt: null,
      lastError: null,
    }
    await this.store.mutate(draft => {
      if (draft.watches.some(w => w.repo.toLowerCase() === repo.toLowerCase())) {
        throw new TowerError('该仓库已在监控列表中', 'PRTOWER_DUPLICATE_WATCH')
      }
      draft.watches.push(watch)
    })
    this.requestPollIfActive()
    return watch
  }

  async updateWatch(watchId, patch) {
    if (!patch || typeof patch !== 'object') throw new TowerError('缺少更新参数', 'PRTOWER_BAD_REQUEST')
    let found = false
    await this.store.mutate(draft => {
      const watch = draft.watches.find(w => w.id === watchId)
      if (!watch) return
      found = true
      const at = nowIso(this.now())
      if (typeof patch.enabled === 'boolean') watch.enabled = patch.enabled
      if (typeof patch.branch === 'string') watch.branch = patch.branch.trim()
      if (patch.resetSince === true) watch.since = at
      watch.updatedAt = at
    })
    if (!found) throw new TowerError('监控项不存在', 'PRTOWER_WATCH_MISSING')
    if (patch.enabled === true) this.requestPollIfActive()
    return { updated: true }
  }

  async removeWatch(watchId) {
    let removed = false
    await this.store.mutate(draft => {
      const before = draft.watches.length
      draft.watches = draft.watches.filter(w => w.id !== watchId)
      removed = draft.watches.length !== before
    })
    if (!removed) throw new TowerError('监控项不存在', 'PRTOWER_WATCH_MISSING')
    return { removed: true }
  }

  /** Refresh the repository list through gh and cache it for the panel. */
  async refreshRepos() {
    this.syncCliCommands(this.store.snapshot().settings)
    const auth = await this.github.authStatus()
    this.runtime.githubAuth = auth
    if (!auth.ready) {
      const cache = { fetchedAt: nowIso(this.now()), items: [], error: auth.message || 'gh 未就绪', login: '' }
      await this.store.mutate(draft => { draft.cache.repos = cache })
      return cache
    }
    try {
      const items = await this.github.listRepos(this.options.repoLimit || 300)
      let login = ''
      try { login = await this.github.currentLogin() } catch { /* login is decoration; list still works */ }
      const cache = { fetchedAt: nowIso(this.now()), items, error: null, login }
      await this.store.mutate(draft => { draft.cache.repos = cache })
      return cache
    } catch (error) {
      const previous = this.store.snapshot().cache.repos || { items: [] }
      const cache = { fetchedAt: nowIso(this.now()), items: previous.items || [], error: safeMessage(error, 600), login: '' }
      await this.store.mutate(draft => { draft.cache.repos = cache })
      return cache
    }
  }

  /** Model, agent preset and permission preset catalog for the settings panel. */
  async getCatalog() {
    const out = {
      groups: [],
      defaultModel: null,
      permissionPresets: [],
      defaultPermission: 'danger-full-access',
      reviewPermissionPresets: [],
      agentPresets: [],
      errors: {},
    }
    try {
      const controller = this.service('modelController')
      if (controller && typeof controller.catalog === 'function') {
        const catalog = await controller.catalog()
        out.groups = Array.isArray(catalog?.groups) ? catalog.groups : []
        out.defaultModel = catalog?.default || null
        if (Array.isArray(catalog?.failures) && catalog.failures.length > 0) {
          out.errors.models = catalog.failures.map(failure => `${failure.id || failure.name || 'provider'}: ${failure.message || 'unavailable'}`).join('; ')
        }
      }
    } catch (error) {
      out.errors.models = safeMessage(error, 300)
    }
    // Some Web compositions omit the settings/controller package; build the same catalog from the live LLM registry.
    if (out.groups.length === 0) {
      try {
        const llm = this.service('llm')
        if (llm && typeof llm.listProviders === 'function' && typeof llm.listModels === 'function') {
          const providers = llm.listProviders()
          if (Array.isArray(providers)) {
            for (const provider of providers) {
              try {
                const models = await llm.listModels(provider.id)
                const entries = []
                for (const model of models || []) {
                  let reasoning
                  if (typeof llm.resolveModelInfo === 'function') {
                    try {
                      const resolved = await llm.resolveModelInfo(provider.id, model.id)
                      if (resolved?.reasoning && Array.isArray(resolved.reasoning.efforts)) {
                        reasoning = {
                          efforts: resolved.reasoning.efforts.map(effort => ({ id: effort.id, name: effort.name || effort.id })),
                          ...(resolved.reasoning.defaultEffort ? { defaultEffort: resolved.reasoning.defaultEffort } : {}),
                        }
                      }
                    } catch {
                      // Model metadata is optional; the model itself stays selectable.
                    }
                  }
                  entries.push({
                    id: model.id,
                    name: model.name || model.id,
                    description: model.description,
                    ...(reasoning ? { reasoning } : {}),
                  })
                }
                if (entries.length > 0) out.groups.push({ id: provider.id, name: provider.name || provider.id, models: entries })
              } catch (error) {
                const message = `${provider.id || provider.name || 'provider'}: ${safeMessage(error, 200)}`
                out.errors.models = out.errors.models ? `${out.errors.models}; ${message}` : message
              }
            }
            if (!out.errors.models) delete out.errors.models
          }
        }
      } catch (error) {
        out.errors.models = safeMessage(error, 300)
      }
    }
    if (!out.defaultModel) {
      try {
        const defaults = this.service('agentDefaultModel')
        if (defaults && typeof defaults.currentSelection === 'function') out.defaultModel = defaults.currentSelection()
      } catch { /* optional */ }
    }
    try {
      const permissions = this.service('permissionPresets')
      if (permissions && typeof permissions.catalog === 'function') {
        const catalog = permissions.catalog()
        out.permissionPresets = Array.isArray(catalog?.options) ? catalog.options : []
        out.defaultPermission = catalog?.defaultPreset || out.defaultPermission
      }
    } catch (error) {
      out.errors.permissions = safeMessage(error, 300)
    }
    try {
      const presets = this.service('agentPresets')
      if (presets && typeof presets.list === 'function') {
        const list = await presets.list()
        const items = Array.isArray(list) ? list : Array.isArray(list?.presets) ? list.presets : Array.isArray(list?.items) ? list.items : []
        out.agentPresets = items.map(item => ({
          id: typeof item.id === 'string' ? item.id : String(item.name || item.id || ''),
          name: typeof item.name === 'string' ? item.name : typeof item.title === 'string' ? item.title : String(item.id || item.name || ''),
          description: typeof item.description === 'string' ? item.description : '',
        })).filter(item => item.id)
      }
    } catch (error) {
      out.errors.agentPresets = safeMessage(error, 300)
    }
    return out
  }

  async saveSettings(patch) {
    const current = this.store.snapshot().settings
    const next = validateSettingsPatch(current, patch)
    await this.store.mutate(draft => { draft.settings = next })
    this.syncCliCommands(next)
    const deactivatingAutoMerge = current.enabled && current.autoMergeFixPr && (!next.enabled || !next.autoMergeFixPr)
    if (deactivatingAutoMerge) this.abortInFlightAutoMerge()
    const activatingAutoMerge = next.enabled && next.autoMergeFixPr && (!current.enabled || !current.autoMergeFixPr)
    if (activatingAutoMerge) {
      // Re-enabling is an explicit user decision: give terminal failures one fresh evaluation.
      await this.store.mutate(draft => {
        for (const task of Object.values(draft.tasks)) {
          if (task.autoMergeRequestedAt && task.autoMergeTerminal) {
            task.autoMergeTerminal = false
            task.autoMergeTerminalHeadSha = null
            task.autoMergeError = null
            task.autoMergeErrorCode = null
          }
        }
      })
    }
    if (next.enabled) this.requestPollIfActive()
    if (activatingAutoMerge) this.requestAutoMerge({ retryFailed: true })
    if (next.enabled && next.cleanupIgnoredArtifacts && !current.cleanupIgnoredArtifacts) this.requestCleanup()
    return next
  }

  /** UI snapshot; only plain JSON, never secrets or internal handles. */
  getSnapshot() {
    const state = this.store.snapshot()
    const tasks = Object.values(state.tasks)
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
      .slice(0, 100)
      .map(task => ({ ...publicTask(task), fixPrMerging: this.runtime.mergingTasks.has(task.id) }))
    return {
      settings: state.settings,
      watches: state.watches,
      tasks,
      repos: state.cache.repos,
      runtime: {
        enabled: state.settings.enabled,
        polling: this.runtime.polling,
        lastTickAt: this.runtime.lastTickAt,
        lastPollAt: state.runtime.lastPollAt || null,
        lastPollError: state.runtime.lastPollError || null,
        githubAuth: this.runtime.githubAuth,
        stateDir: this.stateDir,
        activeTaskCount: Object.values(state.tasks).filter(task => task.status === 'running').length,
        queuedTaskCount: Object.values(state.tasks).filter(task => task.status === 'queued').length,
        services: {
          agents: Boolean(this.service('agents')),
          workspaceRegistry: Boolean(this.service('workspaceRegistry')),
          workingDirectory: Boolean(this.service('workingDirectory')),
          permissionPresets: Boolean(this.service('permissionPresets')),
          modelController: Boolean(this.service('modelController')),
        },
      },
    }
  }
}
