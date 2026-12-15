/** Git operations used to prepare one isolated worktree per merged PR. */

import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { TowerError, safeMessage, truncate } from './util.js'

export class GitError extends Error {
  /** @param {string} message @param {string[]} [args] */
  constructor(message, args = []) {
    super(message)
    this.name = 'GitError'
    this.code = 'GIT_ERROR'
    this.args = args
  }
}

const HARDENED_CONFIG = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false']

/**
 * Environment passed to git: keep ordinary process variables, drop DSH and secret-like names,
 * drop ambient Git repository/config overrides, and disable LFS smudge downloads.
 * @param {NodeJS.ProcessEnv} [env]
 */
export function scrubbedGitEnv(env = process.env) {
  const out = {}
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue
    if (key.startsWith('DSH_')) continue
    if (/(?:KEY|PASSWORD|SECRET|TOKEN)/i.test(key)) continue
    if (/^(?:GIT_CONFIG|GIT_DIR|GIT_WORK_TREE|GIT_INDEX_FILE|GIT_OBJECT_DIRECTORY|GIT_ALTERNATE_OBJECT_DIRECTORIES|GIT_COMMON_DIR|GIT_NAMESPACE)/.test(key)) continue
    out[key] = value
  }
  out.GIT_TERMINAL_PROMPT = '0'
  out.GIT_LFS_SKIP_SMUDGE = '1'
  return out
}

function defaultRunner(command, args, options) {
  return new Promise((resolve, reject) => {
    execFile(command, args, {
      encoding: 'utf8',
      timeout: options.timeoutMs,
      maxBuffer: 20 * 1024 * 1024,
      windowsHide: true,
      env: { ...scrubbedGitEnv(), ...(options.env || {}) },
    }, (error, stdout, stderr) => {
      if (error) {
        const wrapped = new Error(stderr || error.message)
        wrapped.code = error.code
        wrapped.killed = error.killed
        wrapped.signal = error.signal
        wrapped.stdout = stdout
        wrapped.stderr = stderr
        reject(wrapped)
        return
      }
      resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
    })
  })
}

export class GitClient {
  /**
   * @param {{ command?: string, timeoutMs?: number, runner?: Function }} [options]
   */
  constructor(options = {}) {
    this.command = options.command || 'git'
    this.timeoutMs = options.timeoutMs || 180000
    this.runner = options.runner || defaultRunner
  }

  /**
   * @param {string} cwd
   * @param {string[]} args
   * @param {{ timeoutMs?: number, env?: Record<string, string> }} [options]
   */
  async run(cwd, args, options = {}) {
    try {
      const result = await this.runner(this.command, ['-C', cwd, ...HARDENED_CONFIG, ...args], {
        timeoutMs: options.timeoutMs || this.timeoutMs,
        ...(options.env ? { env: options.env } : {}),
      })
      return result.stdout
    } catch (error) {
      const detail = truncate(safeMessage(error, 2000), 2000)
      const commandLine = ['git', ...args].join(' ')
      throw new GitError(`${commandLine} 失败：${detail || '未知错误'}`, args)
    }
  }

  async topLevel(dir) {
    const out = await this.run(dir, ['rev-parse', '--show-toplevel'])
    return out.trim()
  }

  async fetch(root, remote = 'origin') {
    await this.run(root, ['fetch', '--prune', remote])
  }

  async fetchBranch(root, remote, branch) {
    await this.run(root, ['fetch', '--no-tags', remote, branch])
  }

  async hasCommit(root, sha) {
    try {
      await this.run(root, ['cat-file', '-e', `${sha}^{commit}`])
      return true
    } catch {
      return false
    }
  }

  async branchExists(root, branch) {
    try {
      await this.run(root, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`])
      return true
    } catch {
      return false
    }
  }

  /**
   * Disable every configured clean/smudge/process filter for one checkout without editing Git config.
   * @param {string} root
   * @returns {Promise<Record<string, string>>}
   */
  async filterOverrides(root) {
    let names = []
    try {
      const out = await this.run(root, ['config', '--null', '--name-only', '--get-regexp', '^filter\\.'], { timeoutMs: 30000 })
      names = out.split('\0').filter(Boolean)
    } catch {
      return {}
    }
    const drivers = new Set()
    for (const name of names) {
      const match = /^filter\.(.+)\.(clean|smudge|process|required)$/.exec(name)
      if (match && match[1]) drivers.add(match[1])
    }
    const env = {}
    let index = 0
    for (const driver of drivers) {
      for (const attribute of ['clean', 'smudge', 'process', 'required']) {
        env[`GIT_CONFIG_KEY_${index}`] = `filter.${driver}.${attribute}`
        env[`GIT_CONFIG_VALUE_${index}`] = attribute === 'required' ? 'false' : ''
        index += 1
      }
    }
    if (index > 0) env.GIT_CONFIG_COUNT = String(index)
    return env
  }

  /**
   * Ensure a dedicated worktree exists at `path` on its own branch, or detached HEAD when branch is null.
   * Existing worktree/branch from an earlier attempt is reused so retries keep uncommitted work.
   * @param {{ root: string, path: string, branch: string | null, mergeSha: string, baseBranch?: string, remote?: string }} input
   */
  async ensureWorktree(input) {
    const { root, path: worktreePath, branch, mergeSha, baseBranch, remote = 'origin' } = input
    const branchName = typeof branch === 'string' && branch.length > 0 ? branch : null
    if (!mergeSha || !/^[0-9a-f]{7,64}$/i.test(mergeSha)) {
      throw new TowerError(`无效的合入提交：${mergeSha}`, 'PRTOWER_INVALID_COMMIT')
    }
    await fs.mkdir(path.dirname(worktreePath), { recursive: true })
    try {
      const stat = await fs.stat(worktreePath)
      if (stat.isDirectory()) {
        // Reuse an existing checkout from a retry; make sure Git still recognizes it.
        await this.run(worktreePath, ['rev-parse', '--is-inside-work-tree'])
        const head = (await this.run(worktreePath, ['rev-parse', 'HEAD'])).trim()
        return { created: false, path: worktreePath, branch: branchName, head, detached: branchName === null }
      }
    } catch {
      // Missing or not a Git checkout: create it below. A non-empty broken path makes git fail loudly.
    }

    let present = await this.hasCommit(root, mergeSha)
    if (!present) {
      try {
        await this.fetch(root, remote)
      } catch {
        // Fetch failure is reported by the later commit check unless the specific branch fetch succeeds.
      }
      present = await this.hasCommit(root, mergeSha)
    }
    if (!present && baseBranch) {
      try {
        await this.fetchBranch(root, remote, baseBranch)
      } catch {
        // The final error below names the missing commit.
      }
      present = await this.hasCommit(root, mergeSha)
    }
    if (!present) {
      throw new TowerError(`本地仓库找不到合入提交 ${mergeSha}。请确认 ${remote} 可达且该提交已合入远端分支。`, 'PRTOWER_COMMIT_MISSING')
    }

    let args
    if (branchName) {
      const exists = await this.branchExists(root, branchName)
      args = exists
        ? ['worktree', 'add', worktreePath, branchName]
        : ['worktree', 'add', '-b', branchName, worktreePath, mergeSha]
    } else {
      args = ['worktree', 'add', '--detach', worktreePath, mergeSha]
    }
    const filterEnv = await this.filterOverrides(root)
    await this.run(root, args, { env: filterEnv })
    const head = (await this.run(worktreePath, ['rev-parse', 'HEAD'])).trim()
    return { created: true, path: worktreePath, branch: branchName, head, detached: branchName === null }
  }

  /** Small read-only digest used when a session reaches its round limit. */
  async digest(worktreePath, baseSha) {
    const runSoft = async (args) => {
      try {
        return (await this.run(worktreePath, args, { timeoutMs: 30000 })).trim()
      } catch (error) {
        return `(${safeMessage(error, 200)})`
      }
    }
    return {
      status: truncate(await runSoft(['status', '--short']), 3000),
      commits: truncate(await runSoft(['log', '--oneline', `${baseSha}..HEAD`]), 4000),
      diffStat: truncate(await runSoft(['diff', '--stat', baseSha]), 4000),
    }
  }

  /** Best-effort cleanup of a failed/temporary worktree; never removes the branch or user files. */
  async removeWorktree(root, worktreePath) {
    try {
      await this.run(root, ['worktree', 'remove', '--force', worktreePath], { timeoutMs: 60000 })
    } catch {
      // Leaving the checkout for inspection is safer than force-deleting it here.
    }
  }
}
