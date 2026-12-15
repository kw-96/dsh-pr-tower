import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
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
