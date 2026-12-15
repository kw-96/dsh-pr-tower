import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { GitClient, GitError } from '../src/host/git.js'

test('GitClient.ensureWorktree fetches, verifies the merge commit, and creates a branch/worktree', async () => {
  const calls = []
  let catFileCalls = 0
  const runner = async (command, args) => {
    calls.push(args)
    const gitArgs = args.slice(2)
    if (gitArgs[0] === 'rev-parse' && gitArgs[1] === '--is-inside-work-tree') throw new Error('not a worktree yet')
    if (gitArgs[0] === 'cat-file') {
      catFileCalls += 1
      if (catFileCalls === 1) throw new Error('not present before fetch')
      return { stdout: '' }
    }
    if (gitArgs[0] === 'fetch') return { stdout: '' }
    if (gitArgs[0] === 'show-ref') throw new Error('branch missing')
    if (gitArgs[0] === 'worktree' && gitArgs[1] === 'add') return { stdout: '' }
    if (gitArgs[0] === 'rev-parse' && gitArgs[1] === 'HEAD') return { stdout: 'a'.repeat(40) + '\n' }
    return { stdout: '' }
  }
  const root = await mkdtemp(path.join(os.tmpdir(), 'prtower-git-'))
  try {
    const git = new GitClient({ command: 'git-test', runner })
    // Make the non-existent destination return ENOENT before any git call, then let git worktree add create nothing; reuse a pre-created empty dir isn't valid.
    const target = path.join(root, 'worktree', 'demo')
    const result = await git.ensureWorktree({ root: '/repo', path: target, branch: 'pr-tower/fix-12-abc', mergeSha: 'a'.repeat(40), baseBranch: 'main' })
    assert.equal(result.created, true)
    assert.equal(result.branch, 'pr-tower/fix-12-abc')
    assert.equal(result.head, 'a'.repeat(40))
    assert.ok(calls.some(args => args.includes('-b') && args.includes('pr-tower/fix-12-abc')))
    assert.ok(calls.some(args => args[2] === 'fetch' && args.includes('origin')))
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
      const gitArgs = args.slice(2)
      if (gitArgs[0] === 'rev-parse' && gitArgs[1] === '--is-inside-work-tree') return { stdout: 'true\n' }
      if (gitArgs[0] === 'rev-parse' && gitArgs[1] === 'HEAD') return { stdout: 'abc123\n' }
      return { stdout: '' }
    }
    const git = new GitClient({ runner: reuseRunner })
    const result = await git.ensureWorktree({ root: '/repo', path: target, branch: 'b', mergeSha: 'a'.repeat(40) })
    assert.equal(result.created, false)
    assert.equal(result.head, 'abc123')
    assert.equal(calls.some(args => args.includes('fetch')), false)

    const missingRunner = async (command, args) => {
      const gitArgs = args.slice(2)
      if (gitArgs[0] === 'cat-file') throw new Error('missing')
      if (gitArgs[0] === 'fetch') return { stdout: '' }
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
    const gitArgs = args.slice(2)
    if (gitArgs[0] === 'status') return { stdout: ' M a.js\n' }
    if (gitArgs[0] === 'log') return { stdout: 'abc123 fix\n' }
    if (gitArgs[0] === 'diff') throw new Error('diff failed')
    return { stdout: '' }
  }
  const git = new GitClient({ runner })
  const digest = await git.digest('/wt', 'a'.repeat(40))
  assert.equal(digest.status, 'M a.js')
  assert.equal(digest.commits, 'abc123 fix')
  assert.match(digest.diffStat, /diff failed/)
})
