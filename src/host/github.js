/** Host-side GitHub access through the signed-in `gh` CLI. Tokens never enter plugin state. */

import { execFile } from 'node:child_process'
import { TowerError, normalizeRepo, safeMessage, truncate } from './util.js'

const JSON_FIELDS = 'nameWithOwner,description,isPrivate,isArchived,url,primaryLanguage,updatedAt'
const MAX_REPO_LIST_LIMIT = 1000
const MAX_SEARCH_PAGES = 5

export class GhError extends Error {
  /** @param {string} message @param {string} [code] */
  constructor(message, code = 'GH_ERROR') {
    super(message)
    this.name = 'GhError'
    this.code = code
  }
}

/**
 * Environment passed to `gh`: keep ordinary process variables, drop DSH and secret-like names so the
 * CLI uses its own keyring/config credential store instead of ambient tokens.
 * @param {NodeJS.ProcessEnv} [env]
 */
export function scrubbedEnv(env = process.env) {
  const out = {}
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue
    if (key.startsWith('DSH_')) continue
    if (/(?:KEY|PASSWORD|SECRET|TOKEN)/i.test(key)) continue
    out[key] = value
  }
  return out
}

/** @param {string} text */
export function classifyGhFailure(text) {
  const value = text.toLowerCase()
  if (value.includes('not logged') || value.includes('authentication') || value.includes('http 401') || value.includes('bad credentials') || value.includes('gh auth login')) return 'GH_AUTH'
  if (value.includes('rate limit') || value.includes('http 429') || value.includes('secondary rate')) return 'GH_RATE_LIMIT'
  if (value.includes('could not resolve host') || value.includes('enotfound') || value.includes('getaddrinfo')) return 'GH_NETWORK'
  if (value.includes('could not resolve') || value.includes('http 404') || value.includes('not found')) return 'GH_NOT_FOUND'
  if (value.includes('timed out') || value.includes('timeout')) return 'GH_TIMEOUT'
  return 'GH_ERROR'
}

/** Default runner; tests substitute a fake runner with the same shape. */
function defaultRunner(command, args, options) {
  return new Promise((resolve, reject) => {
    const execOptions = {
      encoding: 'utf8',
      timeout: options.timeoutMs,
      maxBuffer: 20 * 1024 * 1024,
      windowsHide: true,
      env: scrubbedEnv(),
    }
    if (options.signal) execOptions.signal = options.signal
    execFile(command, args, execOptions, (error, stdout, stderr) => {
      if (error) {
        const wrapped = new Error(stderr || error.message)
        wrapped.code = error.code
        wrapped.killed = error.killed
        wrapped.signal = error.signal
        wrapped.stdout = stdout
        reject(wrapped)
        return
      }
      resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
    })
  })
}

export class GhClient {
  /**
   * @param {{ command?: string, timeoutMs?: number, runner?: (command: string, args: string[], options: { timeoutMs: number }) => Promise<{ stdout: string, stderr?: string }> }} [options]
   */
  constructor(options = {}) {
    this.command = options.command || 'gh'
    this.timeoutMs = options.timeoutMs || 60000
    this.runner = options.runner || defaultRunner
  }

  /**
   * Run one gh command and return stdout.
   * @param {string[]} args
   * @param {{ timeoutMs?: number, signal?: AbortSignal }} [options]
   */
  async run(args, options = {}) {
    try {
      const runnerOptions = { timeoutMs: options.timeoutMs || this.timeoutMs }
      if (options.signal) runnerOptions.signal = options.signal
      const result = await this.runner(this.command, args, runnerOptions)
      return result.stdout
    } catch (error) {
      if (options.signal && options.signal.aborted) throw new GhError('gh 命令已取消', 'GH_ABORTED')
      const text = truncate(safeMessage(error, 4000), 4000)
      throw new GhError(text || 'gh command failed', classifyGhFailure(text))
    }
  }

  /** @param {string[]} args */
  async runJson(args, options) {
    const stdout = await this.run(args, options)
    try {
      return JSON.parse(stdout || 'null')
    } catch {
      throw new GhError(`gh 返回了非 JSON 输出：${truncate(stdout, 200)}`, 'GH_BAD_JSON')
    }
  }

  async version() {
    const stdout = await this.run(['--version'], { timeoutMs: 15000 })
    const line = stdout.split(/\r?\n/).find(Boolean)
    return line ? line.trim() : 'gh'
  }

  /** Read-only readiness probe; never throws. */
  async authStatus() {
    try {
      const version = await this.version()
      await this.run(['auth', 'status'], { timeoutMs: 20000 })
      return { ready: true, version, message: null }
    } catch (error) {
      return { ready: false, version: null, message: safeMessage(error, 500), code: error.code || 'GH_ERROR' }
    }
  }

  async currentLogin() {
    const data = await this.runJson(['api', 'user'], { timeoutMs: 20000 })
    const login = data && typeof data.login === 'string' ? data.login : ''
    return login
  }

  /** List repositories accessible to the signed-in user. */
  async listRepos(limit = 200) {
    const bounded = Math.max(1, Math.min(MAX_REPO_LIST_LIMIT, Number(limit) || 200))
    const data = await this.runJson(['repo', 'list', '--limit', String(bounded), '--json', JSON_FIELDS])
    if (!Array.isArray(data)) throw new GhError('gh repo list 返回的数据不是数组', 'GH_BAD_JSON')
    return data
      .filter(item => item && typeof item.nameWithOwner === 'string')
      .map(item => ({
        fullName: normalizeRepo(item.nameWithOwner),
        description: typeof item.description === 'string' ? item.description : '',
        private: item.isPrivate === true,
        archived: item.isArchived === true,
        url: typeof item.url === 'string' ? item.url : `https://github.com/${item.nameWithOwner}`,
        language: item.primaryLanguage && typeof item.primaryLanguage.name === 'string' ? item.primaryLanguage.name : '',
        updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : null,
      }))
  }

  /**
   * Find merged PRs in one repository merged on/after a UTC date.
   * Uses the Search API; results may lag a few minutes, so callers keep a dedupe set.
   * @param {string} repo
   * @param {string} sinceDate - YYYY-MM-DD (UTC)
   * @returns {Promise<Array<{ number: number, title: string, url: string }>>}
   */
  async searchMergedPullRequests(repo, sinceDate) {
    const full = normalizeRepo(repo)
    const query = `repo:${full} is:pr is:merged merged:>=${sinceDate}`
    const byNumber = new Map()
    for (let page = 1; page <= MAX_SEARCH_PAGES; page += 1) {
      const data = await this.runJson([
        'api', '--method', 'GET', 'search/issues',
        '-f', `q=${query}`,
        '-f', 'sort=updated',
        '-f', 'order=desc',
        '-f', 'per_page=100',
        '-f', `page=${page}`,
      ])
      const items = data && Array.isArray(data.items) ? data.items : []
      for (const item of items) {
        if (!item || !Number.isSafeInteger(item.number)) continue
        // Search returns issues too; a merged PR always carries the pull_request marker.
        if (!item.pull_request) continue
        byNumber.set(item.number, {
          number: item.number,
          title: typeof item.title === 'string' ? item.title : '',
          url: typeof item.html_url === 'string' ? item.html_url : `https://github.com/${full}/pull/${item.number}`,
        })
      }
      if (items.length < 100) break
    }
    return [...byNumber.values()]
  }

  /** Read one PR's authoritative merge metadata. */
  async getPullRequest(repo, number, options = {}) {
    const full = normalizeRepo(repo)
    const data = await this.runJson(['api', `repos/${full}/pulls/${number}`], options)
    if (!data || typeof data !== 'object') throw new GhError('拉取 PR 详情失败：空响应', 'GH_BAD_JSON')
    const headRepo = data.head && data.head.repo && typeof data.head.repo.full_name === 'string' ? data.head.repo.full_name : ''
    return {
      number: data.number,
      title: typeof data.title === 'string' ? data.title : '',
      url: typeof data.html_url === 'string' ? data.html_url : `https://github.com/${full}/pull/${number}`,
      state: typeof data.state === 'string' ? data.state : (data.merged === true ? 'merged' : 'open'),
      merged: data.merged === true,
      mergedAt: typeof data.merged_at === 'string' ? data.merged_at : null,
      mergeCommitSha: typeof data.merge_commit_sha === 'string' ? data.merge_commit_sha : null,
      baseBranch: data.base && typeof data.base.ref === 'string' ? data.base.ref : '',
      baseSha: data.base && typeof data.base.sha === 'string' ? data.base.sha : null,
      headBranch: data.head && typeof data.head.ref === 'string' ? data.head.ref : '',
      headSha: data.head && typeof data.head.sha === 'string' ? data.head.sha : null,
      headRepo,
      author: data.user && typeof data.user.login === 'string' ? data.user.login : '',
      labels: Array.isArray(data.labels) ? data.labels.map(label => label && label.name).filter(name => typeof name === 'string') : [],
      changedFiles: Number.isFinite(data.changed_files) ? data.changed_files : null,
      additions: Number.isFinite(data.additions) ? data.additions : null,
      deletions: Number.isFinite(data.deletions) ? data.deletions : null,
      draft: data.draft === true,
      mergeable: typeof data.mergeable === 'boolean' ? data.mergeable : null,
      mergeableState: typeof data.mergeable_state === 'string' ? data.mergeable_state : '',
    }
  }

  /** Mark a Draft pull request ready for review. */
  async markReady(repo, number, options = {}) {
    const full = normalizeRepo(repo)
    const runOptions = { timeoutMs: 60000, ...(options.signal ? { signal: options.signal } : {}) }
    await this.run(['pr', 'ready', String(number), '--repo', full], runOptions)
  }

  /**
   * Merge one pull request with a merge commit, optionally requiring its head commit to match.
   * Branch protections and required checks are respected; GitHub-side refusals surface as GhError.
   */
  async mergePullRequest(repo, number, matchHeadSha, options = {}) {
    const full = normalizeRepo(repo)
    const args = ['pr', 'merge', String(number), '--repo', full, '--merge']
    if (typeof matchHeadSha === 'string' && matchHeadSha.length > 0) args.push('--match-head-commit', matchHeadSha)
    const runOptions = { timeoutMs: 90000, ...(options.signal ? { signal: options.signal } : {}) }
    await this.run(args, runOptions)
  }
}

export function sinceDateForSearch(iso, lookbackDays = 2) {
  const time = Date.parse(iso)
  if (!Number.isFinite(time)) throw new TowerError(`无效的起始时间：${iso}`, 'PRTOWER_INVALID_DATE')
  return new Date(time - lookbackDays * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
}
