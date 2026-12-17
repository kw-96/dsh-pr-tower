import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { GitClient, GitError, scrubbedGitEnv } from '../src/host/git.js'

/** Return the git subcommand arguments after `-C cwd` and the two hardening `-c` pairs. */
function gitArgs(args) {
  const index = args.indexOf('core.fsmonitor=false')
  return index >= 0 ? args.slice(index + 1) : args.slice(2)
}

test('scrubbedGitEnv drops DSH/secret-like variables and ambient Git overrides', () => {
  const env = scrubbedGitEnv({
    PATH: '/usr/bin', HOME: '/home/x', SSH_AUTH_SOCK: '/run/agent.sock',
    DSH_HOME: '/h', DEEPSEEK_API_KEY: 'x', GITHUB_TOKEN: 'x', MY_SECRET: 'x',
    GIT_DIR: '/elsewhere/.git', GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'core.hooksPath',
  })
  assert.deepEqual(env, {
    PATH: '/usr/bin', HOME: '/home/x', SSH_AUTH_SOCK: '/run/agent.sock',
    GIT_TERMINAL_PROMPT: '0', GIT_LFS_SKIP_SMUDGE: '1',
  })
})

test('GitClient.ensureWorktree hardens git, disables checkout filters, verifies the merge commit and creates a branch/worktree', async () => {
  const calls = []
  let catFileCalls = 0
  const runner = async (command, args, options) => {
    calls.push({ args, options })
    const gitCommand = gitArgs(args)
    if (gitCommand[0] === 'rev-parse' && gitCommand[1] === '--is-inside-work-tree') throw new Error('not a worktree yet')
    if (gitCommand[0] === 'cat-file') {
      catFileCalls += 1
      if (catFileCalls === 1) throw new Error('not present before fetch')
      return { stdout: '' }
    }
    if (gitCommand[0] === 'config') return { stdout: 'filter.lfs.smudge\0filter.lfs.required\0filter.custom.process\0' }
    if (gitCommand[0] === 'fetch') return { stdout: '' }
    if (gitCommand[0] === 'show-ref') throw new Error('branch missing')
    if (gitCommand[0] === 'worktree' && gitCommand[1] === 'add') return { stdout: '' }
    if (gitCommand[0] === 'rev-parse' && gitCommand[1] === 'HEAD') return { stdout: 'a'.repeat(40) + '\n' }
    return { stdout: '' }
  }
  const root = await mkdtemp(path.join(os.tmpdir(), 'prtower-git-'))
  try {
    const git = new GitClient({ command: 'git-test', runner })
    const target = path.join(root, 'worktree', 'demo')
    const result = await git.ensureWorktree({ root: '/repo', path: target, branch: 'pr-tower/fix-12-abc', mergeSha: 'a'.repeat(40), baseBranch: 'main' })
    assert.equal(result.created, true)
    assert.equal(result.branch, 'pr-tower/fix-12-abc')
    assert.equal(result.detached, false)
    assert.equal(result.head, 'a'.repeat(40))
    assert.ok(calls.some(call => call.args.includes('core.hooksPath=/dev/null') && call.args.includes('core.fsmonitor=false')))
    assert.ok(calls.some(call => gitArgs(call.args)[0] === 'fetch' && gitArgs(call.args).includes('origin')))
    const addCall = calls.find(call => gitArgs(call.args)[0] === 'worktree' && gitArgs(call.args)[1] === 'add')
    assert.ok(addCall.args.includes('-b') && addCall.args.includes('pr-tower/fix-12-abc'))
    // Configured clean/smudge/process filters are neutralised through per-command Git config overrides.
    assert.ok(addCall.options.env.GIT_CONFIG_COUNT === '8')
    assert.equal(addCall.options.env.GIT_CONFIG_KEY_0, 'filter.lfs.clean')
    assert.equal(addCall.options.env.GIT_CONFIG_VALUE_0, '')
    assert.equal(addCall.options.env.GIT_CONFIG_KEY_3, 'filter.lfs.required')
    assert.equal(addCall.options.env.GIT_CONFIG_VALUE_3, 'false')
    assert.equal(addCall.options.env['GIT_CONFIG_KEY_4'], 'filter.custom.clean')
    assert.equal(addCall.options.env['GIT_CONFIG_KEY_6'], 'filter.custom.process')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('GitClient.ensureWorktree with a null branch creates a detached review worktree without adding a branch', async () => {
  const calls = []
  const runner = async (command, args) => {
    calls.push(args)
    const gitCommand = gitArgs(args)
    if (gitCommand[0] === 'cat-file') return { stdout: '' }
    if (gitCommand[0] === 'config') throw new Error('no filters')
    if (gitCommand[0] === 'worktree') return { stdout: '' }
    if (gitCommand[0] === 'rev-parse' && gitCommand[1] === 'HEAD') return { stdout: 'b'.repeat(40) + '\n' }
    return { stdout: '' }
  }
  const root = await mkdtemp(path.join(os.tmpdir(), 'prtower-git-'))
  try {
    const git = new GitClient({ runner })
    const result = await git.ensureWorktree({ root: '/repo', path: path.join(root, 'review-wt'), branch: null, mergeSha: 'b'.repeat(40) })
    assert.equal(result.created, true)
    assert.equal(result.branch, null)
    assert.equal(result.detached, true)
    const add = calls.map(gitArgs).find(cmd => cmd[0] === 'worktree' && cmd[1] === 'add')
    assert.ok(add.includes('--detach'))
    assert.equal(add.includes('-b'), false)
    assert.ok(calls.every(args => args.includes('core.hooksPath=/dev/null') && args.includes('core.fsmonitor=false')))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('GitClient.ensureWorktree reuses an existing checkout and errors when the commit is missing', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'prtower-git-'))
  try {
    const target = path.join(root, 'wt')
    await mkdir(target)
    await writeFile(path.join(target, '.git'), 'gitdir: /repo/.git/worktrees/wt\n')
    const calls = []
    const reuseRunner = async (command, args) => {
      calls.push(args)
      const gitCommand = gitArgs(args)
      if (gitCommand[0] === 'rev-parse' && gitCommand[1] === '--is-inside-work-tree') return { stdout: 'true\n' }
      if (gitCommand[0] === 'rev-parse' && gitCommand[1] === 'HEAD') return { stdout: 'abc123\n' }
      return { stdout: '' }
    }
    const git = new GitClient({ runner: reuseRunner })
    const result = await git.ensureWorktree({ root: '/repo', path: target, branch: 'b', mergeSha: 'a'.repeat(40) })
    assert.equal(result.created, false)
    assert.equal(result.head, 'abc123')
    assert.equal(calls.map(gitArgs).some(cmd => cmd[0] === 'fetch'), false)

    const missingRunner = async (command, args) => {
      const gitCommand = gitArgs(args)
      if (gitCommand[0] === 'cat-file') throw new Error('missing')
      return { stdout: '' }
    }
    const git2 = new GitClient({ runner: missingRunner })
    const missingTarget = path.join(root, 'new-wt')
    await assert.rejects(
      git2.ensureWorktree({ root: '/repo', path: missingTarget, branch: 'b', mergeSha: 'f'.repeat(40), baseBranch: 'main' }),
      error => error instanceof GitError || /找不到合入提交/.test(error.message),
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('GitClient.digest collects status/log/diff and tolerates individual failures', async () => {
  const runner = async (command, args) => {
    const gitCommand = gitArgs(args)
    if (gitCommand[0] === 'status') return { stdout: ' M a.js\n' }
    if (gitCommand[0] === 'log') return { stdout: 'abc123 fix\n' }
    if (gitCommand[0] === 'diff') throw new Error('diff failed')
    return { stdout: '' }
  }
  const git = new GitClient({ runner })
  const digest = await git.digest('/wt', 'a'.repeat(40))
  assert.equal(digest.status, 'M a.js')
  assert.equal(digest.commits, 'abc123 fix')
  assert.match(digest.diffStat, /diff failed/)
})

test('GitClient.cleanupMergedWorktree removes clean merged worktree, local branch and remote branch', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'prtower-clean-'))
  try {
    const worktreePath = path.join(root, 'wt')
    await mkdir(worktreePath)
    const head = 'a'.repeat(40)
    const branch = 'pr-tower/fix-12-abc'
    const calls = []
    const runner = async (command, args) => {
      const cwd = args[1]
      const gitCommand = gitArgs(args)
      calls.push({ cwd, gitCommand })
      if (cwd === worktreePath) {
        if (gitCommand[0] === 'status') return { stdout: '' }
        if (gitCommand[0] === 'rev-parse' && gitCommand[1] === 'HEAD') return { stdout: `${head}\n` }
      }
      if (cwd === root) {
        if (gitCommand[0] === 'for-each-ref') return { stdout: `${head} refs/heads/${branch}\n` }
        if (gitCommand[0] === 'ls-remote') return { stdout: `${head}\trefs/heads/${branch}\n` }
        if (gitCommand[0] === 'worktree') return { stdout: '' }
        if (gitCommand[0] === 'branch') return { stdout: '' }
        if (gitCommand[0] === 'push') return { stdout: '' }
      }
      return { stdout: '' }
    }
    const git = new GitClient({ command: 'git-test', runner })
    const result = await git.cleanupMergedWorktree({ root, worktreePath, branch, expectedHead: head, baseBranch: 'main', remote: 'origin' })
    assert.equal(result.cleaned, true)
    assert.equal(result.removedWorktree, true)
    assert.equal(result.deletedLocalBranch, true)
    assert.equal(result.deletedRemoteBranch, true)
    const statusCall = calls.find(call => call.cwd === worktreePath && call.gitCommand[0] === 'status')
    assert.ok(statusCall.gitCommand.includes('--ignored'), 'default cleanup checks ignored local files too')
    assert.ok(statusCall.gitCommand.includes('--untracked-files=normal'), 'whole directories are collapsed instead of enumerating every ignored file')
    assert.equal(statusCall.gitCommand.includes('--untracked-files=all'), false)
    assert.ok(statusCall.gitCommand.includes('--ignore-submodules=none'), 'submodule dirtiness cannot be hidden by ignore=all')
    assert.ok(calls.some(call => call.cwd === root && call.gitCommand[0] === 'worktree' && call.gitCommand[1] === 'remove' && call.gitCommand[2] === '--force'))
    assert.ok(calls.some(call => call.cwd === root && call.gitCommand[0] === 'branch' && call.gitCommand[1] === '-D' && call.gitCommand[2] === branch))
    assert.ok(calls.some(call => call.cwd === root && call.gitCommand[0] === 'push'
      && call.gitCommand[1] === `--force-with-lease=refs/heads/${branch}:${head}`
      && call.gitCommand[3] === '--delete' && call.gitCommand[4] === `refs/heads/${branch}`))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('GitClient.cleanupMergedWorktree rejects a symbolic-link worktree path before running Git', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'prtower-clean-link-'))
  let link = null
  try {
    const target = path.join(root, 'real')
    await mkdir(target)
    link = path.join(root, 'wt')
    await symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir')
    let called = false
    const runner = async () => { called = true; return { stdout: '' } }
    const result = await new GitClient({ runner }).cleanupMergedWorktree({
      root, worktreePath: link, branch: 'pr-tower/fix-17-link', expectedHead: 'a'.repeat(40), remote: 'origin',
    })
    assert.equal(result.cleaned, false)
    assert.equal(result.code, 'invalid')
    assert.match(result.skipped, /符号链接/)
    assert.equal(called, false, 'symbolic links are rejected before any Git command or deletion')
  } finally {
    if (link) await unlink(link).catch(() => {})
    await rm(root, { recursive: true, force: true })
  }
})

test('GitClient.cleanupMergedWorktree treats dirty submodule content as worktree-dirty even when ignore=all hides it', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'prtower-clean-submodule-'))
  try {
    const worktreePath = path.join(root, 'wt')
    await mkdir(worktreePath)
    const head = 'c'.repeat(40)
    const branch = 'pr-tower/fix-18-submodule'
    const calls = []
    const runner = async (command, args) => {
      const cwd = args[1]
      const gitCommand = gitArgs(args)
      calls.push({ cwd, gitCommand })
      if (cwd === worktreePath) {
        if (gitCommand[0] === 'status') {
          // Mirrors real Git: .gitmodules ignore=all yields an empty status unless the guard overrides it.
          return { stdout: gitCommand.includes('--ignore-submodules=none') ? ' M mod\n' : '' }
        }
        if (gitCommand[0] === 'rev-parse' && gitCommand[1] === 'HEAD') return { stdout: `${head}\n` }
      }
      if (cwd === root) {
        if (gitCommand[0] === 'for-each-ref') return { stdout: `${head} refs/heads/${branch}\n` }
        if (gitCommand[0] === 'ls-remote') return { stdout: `${head}\trefs/heads/${branch}\n` }
        return { stdout: '' }
      }
      return { stdout: '' }
    }
    const result = await new GitClient({ runner }).cleanupMergedWorktree({
      root, worktreePath, branch, expectedHead: head, baseBranch: 'main', remote: 'origin',
    })
    assert.equal(result.cleaned, false)
    assert.equal(result.code, 'worktree-dirty')
    assert.match(result.skipped, /M mod/)
    assert.equal(calls.some(call => ['worktree', 'branch', 'push'].includes(call.gitCommand[0])), false,
      'uncommitted edits inside a submodule must keep the whole worktree')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('GitClient.cleanupMergedWorktree preserves ignored files inside populated submodules by default and removes them only with opt-in', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'prtower-clean-submodule-ignored-'))
  try {
    const worktreePath = path.join(root, 'wt')
    await mkdir(worktreePath)
    const head = 'e'.repeat(40)
    const branch = 'pr-tower/fix-19-submodule-ignored'
    const calls = []
    const runner = async (command, args) => {
      const cwd = args[1]
      const gitCommand = gitArgs(args)
      calls.push({ cwd, gitCommand })
      if (cwd === worktreePath) {
        if (gitCommand[0] === 'status') return { stdout: '' }
        if (gitCommand[0] === 'submodule' && gitCommand[1] === 'foreach') {
          assert.ok(gitCommand.at(-1).startsWith('git status '))
          assert.ok(gitCommand.at(-1).includes('--ignored'), 'default submodule guard inspects ignored local files')
          return { stdout: '!! .env\n!! node_modules/\n' }
        }
        if (gitCommand[0] === 'rev-parse' && gitCommand[1] === 'HEAD') return { stdout: `${head}\n` }
      }
      if (cwd === root) {
        if (gitCommand[0] === 'for-each-ref') return { stdout: `${head} refs/heads/${branch}\n` }
        if (gitCommand[0] === 'ls-remote') return { stdout: `${head}\trefs/heads/${branch}\n` }
        return { stdout: '' }
      }
      return { stdout: '' }
    }
    const git = new GitClient({ runner })
    const safe = await git.cleanupMergedWorktree({ root, worktreePath, branch, expectedHead: head, baseBranch: 'main', remote: 'origin' })
    assert.equal(safe.cleaned, false)
    assert.equal(safe.code, 'ignored-files')
    assert.match(safe.skipped, /子模块内存在被 \.gitignore 忽略/)
    assert.match(safe.skipped, /node_modules/)
    assert.equal(calls.some(call => ['worktree', 'branch', 'push'].includes(call.gitCommand[0])), false)

    const callsBefore = calls.length
    const explicit = await git.cleanupMergedWorktree({ root, worktreePath, branch, expectedHead: head, baseBranch: 'main', remote: 'origin', includeIgnored: true })
    assert.equal(explicit.cleaned, true)
    assert.equal(calls.slice(callsBefore).some(call => call.gitCommand[0] === 'submodule'), false,
      'explicit opt-in allows removing ignored submodule artifacts')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('GitClient.cleanupMergedWorktree refuses dirty worktrees and mismatched local or remote heads', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'prtower-clean-safe-'))
  try {
    const worktreePath = path.join(root, 'wt')
    await mkdir(worktreePath)
    const head = 'b'.repeat(40)
    const other = 'c'.repeat(40)
    const branch = 'pr-tower/fix-13-def'
    const runCase = async ({ status = '', worktreeHead = head, localHead = head, remoteHead = head, expectedHead = head } = {}) => {
      const calls = []
      const runner = async (command, args) => {
        const cwd = args[1]
        const gitCommand = gitArgs(args)
        calls.push({ cwd, gitCommand })
        if (cwd === worktreePath) {
          if (gitCommand[0] === 'status') return { stdout: status }
          if (gitCommand[0] === 'rev-parse' && gitCommand[1] === 'HEAD') return { stdout: `${worktreeHead}\n` }
        }
        if (cwd === root) {
          if (gitCommand[0] === 'for-each-ref') return { stdout: `${localHead} refs/heads/${branch}\n` }
          if (gitCommand[0] === 'ls-remote') return { stdout: remoteHead ? `${remoteHead}\trefs/heads/${branch}\n` : '' }
        }
        return { stdout: '' }
      }
      const git = new GitClient({ runner })
      const result = await git.cleanupMergedWorktree({ root, worktreePath, branch, expectedHead, baseBranch: 'main', remote: 'origin' })
      return { result, calls }
    }
    const dirty = await runCase({ status: '?? notes.txt\n' })
    assert.equal(dirty.result.cleaned, false)
    assert.equal(dirty.result.code, 'worktree-dirty')
    assert.match(dirty.result.skipped, /未提交或未跟踪/)
    assert.equal(dirty.calls.some(call => ['worktree', 'branch', 'push'].includes(call.gitCommand[0])), false)

    const ignored = await runCase({ status: '!! .env\n!! local-notes/\n' })
    assert.equal(ignored.result.cleaned, false)
    assert.equal(ignored.result.code, 'ignored-files')
    assert.match(ignored.result.skipped, /被 \.gitignore 忽略/)
    assert.equal(ignored.calls.some(call => ['worktree', 'branch', 'push'].includes(call.gitCommand[0])), false)

    const localMismatch = await runCase({ localHead: other })
    assert.equal(localMismatch.result.cleaned, false)
    assert.match(localMismatch.result.skipped, /本地分支.*不一致/)
    assert.equal(localMismatch.calls.some(call => ['worktree', 'branch', 'push'].includes(call.gitCommand[0])), false)

    const remoteMismatch = await runCase({ remoteHead: other })
    assert.equal(remoteMismatch.result.cleaned, false)
    assert.match(remoteMismatch.result.skipped, /远端分支.*不一致/)
    assert.equal(remoteMismatch.calls.some(call => ['worktree', 'branch', 'push'].includes(call.gitCommand[0])), false)

    const worktreeMismatch = await runCase({ worktreeHead: other })
    assert.equal(worktreeMismatch.result.cleaned, false)
    assert.match(worktreeMismatch.result.skipped, /隔离工作区 HEAD.*不一致/)
    assert.equal(worktreeMismatch.calls.some(call => ['worktree', 'branch', 'push'].includes(call.gitCommand[0])), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('GitClient.cleanupMergedWorktree accepts a merge-proven remote head for legacy tasks and handles absent remote branches', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'prtower-clean-legacy-'))
  try {
    const worktreePath = path.join(root, 'wt')
    await mkdir(worktreePath)
    const mergedHead = 'd'.repeat(40)
    const baseHead = 'e'.repeat(40)
    const branch = 'pr-tower/fix-14-aaa'
    const calls = []
    let mergeBaseSucceeds = true
    const runner = async (command, args) => {
      const cwd = args[1]
      const gitCommand = gitArgs(args)
      calls.push({ cwd, gitCommand })
      if (cwd === worktreePath) {
        if (gitCommand[0] === 'status') return { stdout: '' }
        if (gitCommand[0] === 'rev-parse' && gitCommand[1] === 'HEAD') return { stdout: `${mergedHead}\n` }
      }
      if (cwd === root) {
        if (gitCommand[0] === 'for-each-ref') return { stdout: `${mergedHead} refs/heads/${branch}\n` }
        if (gitCommand[0] === 'ls-remote') {
          const baseLine = gitCommand.includes('refs/heads/main') ? `${baseHead}\trefs/heads/main\n` : ''
          return { stdout: `${mergedHead}\trefs/heads/${branch}\n${baseLine}` }
        }
        if (gitCommand[0] === 'fetch') return { stdout: '' }
        if (gitCommand[0] === 'merge-base') {
          return { stdout: `${mergeBaseSucceeds ? mergedHead : '0'.repeat(40)}\n` }
        }
        return { stdout: '' }
      }
      return { stdout: '' }
    }
    const git = new GitClient({ runner })
    const merged = await git.cleanupMergedWorktree({ root, worktreePath, branch, expectedHead: null, baseBranch: 'main', remote: 'origin' })
    assert.equal(merged.cleaned, true)
    assert.ok(calls.some(call => call.gitCommand[0] === 'fetch' && call.gitCommand.includes('main')))
    assert.ok(calls.some(call => call.gitCommand[0] === 'ls-remote' && call.gitCommand.includes('refs/heads/main')))
    assert.ok(calls.some(call => call.gitCommand[0] === 'merge-base' && call.gitCommand[1] === mergedHead && call.gitCommand[2] === baseHead),
      'legacy proof compares against the base tip observed with ls-remote instead of shared FETCH_HEAD')
    assert.equal(calls.some(call => call.gitCommand.includes('FETCH_HEAD')), false)

    mergeBaseSucceeds = false
    const callsBefore = calls.length
    const unproven = await git.cleanupMergedWorktree({ root, worktreePath, branch, expectedHead: null, baseBranch: 'main', remote: 'origin' })
    assert.equal(unproven.cleaned, false)
    assert.equal(unproven.code, 'missing-proof')
    assert.match(unproven.skipped, /远端分支未并入目标分支/)
    assert.equal(calls.slice(callsBefore).some(call => ['worktree', 'branch', 'push'].includes(call.gitCommand[0])), false)

    // With a known merged head and an already-deleted remote branch, local cleanup still succeeds.
    const localRunner = async (command, args) => {
      const cwd = args[1]
      const gitCommand = gitArgs(args)
      if (cwd === worktreePath) {
        if (gitCommand[0] === 'status') return { stdout: '' }
        if (gitCommand[0] === 'rev-parse' && gitCommand[1] === 'HEAD') return { stdout: `${mergedHead}\n` }
      }
      if (cwd === root) {
        if (gitCommand[0] === 'for-each-ref') return { stdout: `${mergedHead} refs/heads/${branch}\n` }
        if (gitCommand[0] === 'ls-remote') return { stdout: '' }
        return { stdout: '' }
      }
      return { stdout: '' }
    }
    const localCleanup = await new GitClient({ runner: localRunner }).cleanupMergedWorktree({ root, worktreePath, branch, expectedHead: mergedHead, remote: 'origin' })
    assert.equal(localCleanup.cleaned, true)
    assert.equal(localCleanup.deletedLocalBranch, true)
    assert.equal(localCleanup.deletedRemoteBranch, false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('GitClient.cleanupMergedWorktree preserves ignored-only worktrees by default and removes them only when explicitly opted in', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'prtower-clean-ignored-'))
  try {
    const worktreePath = path.join(root, 'wt')
    await mkdir(worktreePath)
    const head = 'e'.repeat(40)
    const branch = 'pr-tower/fix-15-ignored'
    const calls = []
    const runner = async (command, args) => {
      const cwd = args[1]
      const gitCommand = gitArgs(args)
      calls.push({ cwd, gitCommand })
      if (cwd === worktreePath) {
        if (gitCommand[0] === 'status') return { stdout: gitCommand.includes('--ignored') ? '!! .env\n!! local-notes/\n' : '' }
        if (gitCommand[0] === 'rev-parse' && gitCommand[1] === 'HEAD') return { stdout: `${head}\n` }
      }
      if (cwd === root) {
        if (gitCommand[0] === 'for-each-ref') return { stdout: `${head} refs/heads/${branch}\n` }
        if (gitCommand[0] === 'ls-remote') return { stdout: `${head}\trefs/heads/${branch}\n` }
        return { stdout: '' }
      }
      return { stdout: '' }
    }
    const git = new GitClient({ runner })
    const safe = await git.cleanupMergedWorktree({ root, worktreePath, branch, expectedHead: head, remote: 'origin' })
    assert.equal(safe.cleaned, false)
    assert.equal(safe.code, 'ignored-files')
    assert.match(safe.skipped, /\.env/)
    assert.equal(calls.some(call => ['worktree', 'branch', 'push'].includes(call.gitCommand[0])), false)

    const callsBefore = calls.length
    const explicit = await git.cleanupMergedWorktree({ root, worktreePath, branch, expectedHead: head, remote: 'origin', includeIgnored: true })
    assert.equal(explicit.cleaned, true)
    assert.equal(explicit.removedWorktree, true)
    assert.equal(explicit.deletedLocalBranch, true)
    assert.equal(explicit.deletedRemoteBranch, true)
    const optedStatus = calls.slice(callsBefore).find(call => call.gitCommand[0] === 'status')
    assert.equal(optedStatus.gitCommand.includes('--ignored'), false, 'explicit opt-in skips only the ignored-file guard')
    assert.ok(calls.slice(callsBefore).some(call => call.gitCommand[0] === 'worktree' && call.gitCommand[1] === 'remove'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('GitClient.cleanupMergedWorktree throws transient verification failures instead of marking them permanently skipped', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'prtower-clean-transient-'))
  try {
    const worktreePath = path.join(root, 'wt')
    await mkdir(worktreePath)
    const head = 'f'.repeat(40)
    const branch = 'pr-tower/fix-16-retry'
    const makeRunner = failure => async (command, args) => {
      const cwd = args[1]
      const gitCommand = gitArgs(args)
      if (failure === 'status' && cwd === worktreePath && gitCommand[0] === 'status') throw new Error('git status timed out')
      if (cwd === worktreePath) {
        if (gitCommand[0] === 'status') return { stdout: '' }
        if (gitCommand[0] === 'rev-parse' && gitCommand[1] === 'HEAD') return { stdout: `${head}\n` }
      }
      if (cwd === root) {
        if (failure === 'local' && gitCommand[0] === 'for-each-ref') throw new Error('cannot read local ref')
        if (gitCommand[0] === 'for-each-ref') return { stdout: `${head} refs/heads/${branch}\n` }
        if (gitCommand[0] === 'ls-remote') {
          if (failure === 'remote') throw new Error('ls-remote timeout')
          return { stdout: `${head}\trefs/heads/${branch}\n${'9'.repeat(40)}\trefs/heads/main\n` }
        }
        if (gitCommand[0] === 'fetch') {
          if (failure === 'fetch') throw new Error('fetch network error')
          return { stdout: '' }
        }
        if (gitCommand[0] === 'merge-base') return { stdout: `${head}\n` }
        return { stdout: '' }
      }
      return { stdout: '' }
    }
    await assert.rejects(new GitClient({ runner: makeRunner('status') }).cleanupMergedWorktree({ root, worktreePath, branch, expectedHead: head, remote: 'origin' }), /状态无法读取/)
    await assert.rejects(new GitClient({ runner: makeRunner('local') }).cleanupMergedWorktree({ root, worktreePath, branch, expectedHead: head, remote: 'origin' }), /无法读取本地分支/)
    await assert.rejects(new GitClient({ runner: makeRunner('remote') }).cleanupMergedWorktree({ root, worktreePath, branch, expectedHead: head, remote: 'origin' }), /无法查询远端分支/)
    await assert.rejects(new GitClient({ runner: makeRunner('fetch') }).cleanupMergedWorktree({ root, worktreePath, branch, expectedHead: null, baseBranch: 'main', remote: 'origin' }), /无法确认远端分支已并入目标分支/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
