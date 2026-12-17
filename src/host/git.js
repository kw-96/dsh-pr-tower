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

  /**
   * Safely remove a merged task's isolated worktree and its local/remote fix branches.
   * Never deletes when the worktree has uncommitted/untracked changes, when local or remote
   * branch heads do not match the merged PR head, or when ownership of the expected head
   * cannot be established. The caller is responsible for checking that worktreePath belongs
   * to the plugin's own worktree root.
   * @param {{ root: string, worktreePath: string, branch: string, expectedHead?: string | null, baseBranch?: string | null, remote?: string, includeIgnored?: boolean }} input
   */
  async cleanupMergedWorktree(input) {
    const { root, worktreePath, branch, expectedHead = null, baseBranch = null, remote = 'origin', includeIgnored = false } = input || {}
    const validToken = value => typeof value === 'string' && value.trim().length > 0 && !/\s/.test(value.trim()) && !value.trim().startsWith('-')
    const branchName = typeof branch === 'string' ? branch.trim() : ''
    const remoteName = typeof remote === 'string' ? remote.trim() : ''
    const skipResult = (code, skipped) => ({ cleaned: false, code, skipped })
    if (!root || !worktreePath || !path.isAbsolute(worktreePath)) return skipResult('invalid', '缺少有效的仓库或隔离工作区路径，已保留')
    if (!validToken(branchName)) return skipResult('invalid', '无效的修复分支名，已保留')
    if (!validToken(remoteName)) return skipResult('invalid', '无效的 Git 远端名，已保留')
    let head = typeof expectedHead === 'string' ? expectedHead.trim().toLowerCase() : ''
    if (head && !/^[0-9a-f]{7,64}$/.test(head)) return skipResult('invalid', '无效的已合入 PR head 记录，已保留')

    let worktreeExists = false
    try {
      const stat = await fs.lstat(worktreePath)
      if (stat.isSymbolicLink()) return skipResult('invalid', '隔离工作区路径是符号链接，已保留')
      if (!stat.isDirectory()) return skipResult('invalid', '隔离工作区路径不是目录，已保留')
      worktreeExists = true
    } catch (error) {
      if (!error || (error.code !== 'ENOENT' && error.code !== 'ENOTDIR')) {
        throw new Error(`无法读取隔离工作区路径 ${worktreePath}：${safeMessage(error, 200)}`)
      }
    }
    let worktreeHead = null
    if (worktreeExists) {
      let status
      let rev
      let submoduleStatus = ''
      try {
        // Collapse whole ignored/untracked directories so large node_modules trees are not enumerated,
        // and force submodule checks so .gitmodules ignore=all cannot hide local submodule edits.
        const statusArgs = ['status', '--porcelain', '--untracked-files=normal', '--ignore-submodules=none']
        if (includeIgnored !== true) statusArgs.push('--ignored')
        status = (await this.run(worktreePath, statusArgs, { timeoutMs: 60000 })).trim()
        if (!status && includeIgnored !== true) {
          // Superproject status does not report ignored files inside populated submodules; check each
          // initialized submodule only when the default guard is active. Opt-in cleanup skips this.
          const script = ['git', ...statusArgs].join(' ')
          submoduleStatus = (await this.run(worktreePath, ['submodule', 'foreach', '--recursive', '--quiet', script], { timeoutMs: 120000 })).trim()
        }
        rev = (await this.run(worktreePath, ['rev-parse', 'HEAD'], { timeoutMs: 30000 })).trim()
      } catch (error) {
        throw new Error(`隔离工作区状态无法读取，已保留待重试：${safeMessage(error, 300)}`)
      }
      if (status) {
        const lines = status.split(/\r?\n/).filter(Boolean)
        const onlyIgnored = includeIgnored !== true && lines.every(line => line.startsWith('!!'))
        if (onlyIgnored) {
          return skipResult('ignored-files', truncate(`隔离工作区存在被 .gitignore 忽略的本地文件/目录，已保留：${lines.slice(0, 8).join('；')}`, 800))
        }
        return skipResult('worktree-dirty', truncate(`隔离工作区有未提交或未跟踪的改动，已保留：${status}`, 800))
      }
      if (submoduleStatus) {
        const lines = submoduleStatus.split(/\r?\n/).filter(Boolean)
        if (lines.every(line => line.startsWith('!!'))) {
          return skipResult('ignored-files', truncate(`隔离工作区子模块内存在被 .gitignore 忽略的本地文件/目录，已保留：${lines.slice(0, 8).join('；')}`, 800))
        }
        return skipResult('worktree-dirty', truncate(`隔离工作区子模块内有未提交或未跟踪的改动，已保留：${submoduleStatus}`, 800))
      }
      worktreeHead = rev.toLowerCase()
    }

    let localHead = null
    try {
      const localRef = `refs/heads/${branchName}`
      const out = await this.run(root, ['for-each-ref', '--format=%(objectname) %(refname)', localRef], { timeoutMs: 30000 })
      for (const line of out.split(/\r?\n/)) {
        const [sha, ref] = line.split(' ')
        if (ref === localRef && /^[0-9a-f]{7,64}$/i.test(String(sha || ''))) localHead = sha.toLowerCase()
      }
    } catch (error) {
      throw new Error(`无法读取本地分支 ${branchName}，已保留待重试：${safeMessage(error, 300)}`)
    }
    const localExists = Boolean(localHead)

    const remoteRef = `refs/heads/${branchName}`
    const baseName = typeof baseBranch === 'string' ? baseBranch.trim() : ''
    const baseRef = !head && validToken(baseName) ? `refs/heads/${baseName}` : null
    let remoteHead = null
    let baseHead = null
    try {
      const out = await this.run(root, ['ls-remote', '--heads', remoteName, remoteRef, ...(baseRef ? [baseRef] : [])], { timeoutMs: 120000 })
      for (const line of out.split(/\r?\n/)) {
        const [sha, ref] = line.split('\t')
        if (!/^[0-9a-f]{7,64}$/i.test(String(sha || ''))) continue
        if (ref === remoteRef) remoteHead = sha.toLowerCase()
        else if (baseRef && ref === baseRef) baseHead = sha.toLowerCase()
      }
    } catch (error) {
      throw new Error(`无法查询远端分支 ${remoteName}/${branchName}，已保留待重试：${safeMessage(error, 300)}`)
    }

    if (!head) {
      // Older tasks may not have fixPrHeadSha recorded. Only accept the remote branch head as
      // the merged head after proving it is already an ancestor of the target branch tip
      // observed alongside it. Use that explicit SHA instead of shared FETCH_HEAD, which
      // concurrent fetches in the same repository can overwrite.
      if (!remoteHead) return skipResult('missing-proof', '缺少已合入 PR 的 head 记录且远端分支不存在，已保留以便核对')
      if (!baseRef) return skipResult('missing-proof', '缺少已合入 PR 的 head 记录，已保留以便核对')
      if (!baseHead) return skipResult('missing-proof', '缺少已合入 PR 的 head 记录且远端目标分支不存在，已保留')
      let fetchedBase = null
      try {
        await this.fetchBranch(root, remoteName, baseName)
        fetchedBase = (await this.run(root, ['merge-base', remoteHead, baseHead], { timeoutMs: 30000 })).trim().toLowerCase()
      } catch (error) {
        throw new Error(`无法确认远端分支已并入目标分支，已保留待重试：${safeMessage(error, 300)}`)
      }
      if (fetchedBase !== remoteHead) return skipResult('missing-proof', '缺少已合入 PR 的 head 记录且远端分支未并入目标分支，已保留')
      head = remoteHead
    }

    if (worktreeExists && worktreeHead !== head) return skipResult('head-mismatch', `隔离工作区 HEAD ${String(worktreeHead).slice(0, 12)} 与已合入 PR head ${head.slice(0, 12)} 不一致，已保留`)
    if (localExists && localHead !== head) return skipResult('head-mismatch', `本地分支 ${branchName} 的 HEAD ${String(localHead).slice(0, 12)} 与已合入 PR head ${head.slice(0, 12)} 不一致，已保留`)
    if (remoteHead && remoteHead !== head) return skipResult('head-mismatch', `远端分支 ${remoteName}/${branchName} 的 HEAD ${remoteHead.slice(0, 12)} 与已合入 PR head ${head.slice(0, 12)} 不一致，已保留`)

    let removedWorktree = false
    if (worktreeExists) {
      await this.run(root, ['worktree', 'remove', '--force', worktreePath], { timeoutMs: 120000 })
      removedWorktree = true
    }
    try { await this.run(root, ['worktree', 'prune'], { timeoutMs: 30000 }) } catch { /* best effort metadata cleanup */ }
    let deletedLocalBranch = false
    if (localExists) {
      await this.run(root, ['branch', '-D', branchName], { timeoutMs: 30000 })
      deletedLocalBranch = true
    }
    let deletedRemoteBranch = false
    if (remoteHead) {
      // Lease on the verified head so a concurrent push after ls-remote cannot be deleted.
      await this.run(root, ['push', `--force-with-lease=${remoteRef}:${head}`, remoteName, '--delete', remoteRef], { timeoutMs: 120000 })
      deletedRemoteBranch = true
    }
    return { cleaned: true, removedWorktree, deletedLocalBranch, deletedRemoteBranch, head }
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
