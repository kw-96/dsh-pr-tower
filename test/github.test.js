import test from 'node:test'
import assert from 'node:assert/strict'
import {
  GhClient, GhError, classifyGhFailure, scrubbedEnv, sinceDateForSearch,
} from '../src/host/github.js'
import { parsePullRequestUrl } from '../src/host/util.js'

test('scrubbedEnv removes DSH and secret-like variables but keeps ordinary configuration', () => {
  const env = scrubbedEnv({
    PATH: '/usr/bin', HOME: '/home/x', GH_TOKEN: 'x', GITHUB_TOKEN: 'x', MY_API_KEY: 'x',
    DB_PASSWORD: 'x', CLIENT_SECRET: 'x', DSH_HOME: '/h', DSH_PROFILE: 'web', LANG: 'C.UTF-8',
  })
  assert.deepEqual(env, { PATH: '/usr/bin', HOME: '/home/x', LANG: 'C.UTF-8' })
})

test('classifyGhFailure maps common gh diagnostics to stable codes', () => {
  assert.equal(classifyGhFailure('gh auth login required; not logged in'), 'GH_AUTH')
  assert.equal(classifyGhFailure('HTTP 401: Bad credentials'), 'GH_AUTH')
  assert.equal(classifyGhFailure('API rate limit exceeded'), 'GH_RATE_LIMIT')
  assert.equal(classifyGhFailure('HTTP 429'), 'GH_RATE_LIMIT')
  assert.equal(classifyGhFailure('Could not resolve to a Repository'), 'GH_NOT_FOUND')
  assert.equal(classifyGhFailure('Could not resolve host: api.github.com'), 'GH_NETWORK')
  assert.equal(classifyGhFailure('timed out waiting'), 'GH_TIMEOUT')
  assert.equal(classifyGhFailure('something else'), 'GH_ERROR')
})

test('GhClient calls gh with scrubbed env and parses repo list/search/PR detail', async () => {
  const calls = []
  const runner = async (command, args, options) => {
    calls.push({ command, args, options })
    if (args[0] === '--version') return { stdout: 'gh version 2.100.0 (test)\n' }
    if (args[0] === 'auth' && args[1] === 'status') return { stdout: 'Logged in' }
    if (args[0] === 'api' && args[1] === 'user') return { stdout: JSON.stringify({ login: 'kw-96' }) }
    if (args[0] === 'repo' && args[1] === 'list') {
      return { stdout: JSON.stringify([{ nameWithOwner: 'kw-96/demo', description: 'D', isPrivate: false, isArchived: false, url: 'https://github.com/kw-96/demo', primaryLanguage: { name: 'TypeScript' }, updatedAt: '2026-12-15T00:00:00Z' }]) }
    }
    if (args[0] === 'api' && args[1] === '--method' && args[2] === 'GET' && args[3] === 'search/issues') {
      return { stdout: JSON.stringify({ items: [
        { number: 2, title: 'merged', html_url: 'https://github.com/kw-96/demo/pull/2', pull_request: { merged_at: '2026-12-15T12:02:00Z' } },
        { number: 3, title: 'issue', html_url: 'https://github.com/kw-96/demo/issues/3' },
      ] }) }
    }
    if (args[0] === 'api' && args[1] === 'repos/kw-96/demo/pulls/2') {
      return { stdout: JSON.stringify({
        number: 2, title: 'merged', html_url: 'https://github.com/kw-96/demo/pull/2', merged: true, merged_at: '2026-12-15T12:02:00Z',
        merge_commit_sha: 'a'.repeat(40), base: { ref: 'main', sha: 'b'.repeat(40) }, head: { ref: 'feat/x', sha: 'c'.repeat(40), repo: { full_name: 'kw-96/demo' } },
        user: { login: 'alice' }, labels: [{ name: 'enhancement' }], changed_files: 3, additions: 10, deletions: 2, draft: false,
        mergeable: true, mergeable_state: 'clean',
      }) }
    }
    throw new Error(`unexpected gh call: ${args.join(' ')}`)
  }
  const gh = new GhClient({ command: 'gh-test', runner, timeoutMs: 1234 })
  assert.match(await gh.version(), /^gh version 2\.100\.0/)
  assert.deepEqual(await gh.authStatus(), { ready: true, version: 'gh version 2.100.0 (test)', message: null })
  assert.equal(await gh.currentLogin(), 'kw-96')
  assert.equal((await gh.listRepos()).length, 1)
  const repos = await gh.listRepos(99999)
  assert.equal(repos[0].fullName, 'kw-96/demo')
  assert.equal(repos[0].language, 'TypeScript')
  assert.ok(calls.some(call => call.args.includes('1000')), 'repo limit is bounded')
  const search = await gh.searchMergedPullRequests('kw-96/demo', '2026-12-14')
  assert.deepEqual(search, [{ number: 2, title: 'merged', url: 'https://github.com/kw-96/demo/pull/2' }])
  const pr = await gh.getPullRequest('kw-96/demo', 2)
  assert.equal(pr.merged, true)
  assert.equal(pr.mergeCommitSha, 'a'.repeat(40))
  assert.equal(pr.baseBranch, 'main')
  assert.equal(pr.headRepo, 'kw-96/demo')
  assert.equal(pr.mergeable, true)
  assert.equal(pr.mergeableState, 'clean')
  assert.equal(pr.author, 'alice')
  assert.deepEqual(pr.labels, ['enhancement'])
  assert.ok(calls.some(call => call.args.includes('q=repo:kw-96/demo is:pr is:merged merged:>=2026-12-14')))
  const repoListCall = calls.find(call => call.args[0] === 'repo')
  assert.equal(repoListCall.command, 'gh-test')
  assert.equal(repoListCall.options.timeoutMs, 1234)
})

test('GhClient surfaces classified failures and invalid JSON', async () => {
  const failing = new GhClient({ command: 'gh', runner: async () => { throw new Error('API rate limit exceeded') } })
  await assert.rejects(failing.listRepos(), error => error instanceof GhError && error.code === 'GH_RATE_LIMIT')
  const notReady = await failing.authStatus()
  assert.equal(notReady.ready, false)
  assert.equal(notReady.code, 'GH_RATE_LIMIT')
  const badJson = new GhClient({ command: 'gh', runner: async () => ({ stdout: 'not json' }) })
  await assert.rejects(badJson.listRepos(), error => error instanceof GhError && error.code === 'GH_BAD_JSON')
  const authFailure = new GhClient({ command: 'gh', runner: async (command, args) => {
    if (args[0] === '--version') return { stdout: 'gh 1' }
    throw new Error('not logged in to any GitHub host')
  } })
  const status = await authFailure.authStatus()
  assert.equal(status.ready, false)
  assert.equal(status.code, 'GH_AUTH')
})

test('sinceDateForSearch looks back two days and rejects invalid dates', () => {
  assert.equal(sinceDateForSearch('2026-12-15T12:00:00.000Z'), '2026-12-13')
  assert.throws(() => sinceDateForSearch('not-a-date'), /无效的起始时间/)
})

test('GhClient marks a Draft ready and merges with the inspected head commit pinned', async () => {
  const calls = []
  const gh = new GhClient({ command: 'gh', runner: async (command, args, options) => { calls.push({ args, options }); return { stdout: '' } } })
  await gh.markReady('kw-96/demo', 31)
  await gh.mergePullRequest('kw-96/demo', 31, 'a'.repeat(40))
  assert.deepEqual(calls[0].args, ['pr', 'ready', '31', '--repo', 'kw-96/demo'])
  assert.deepEqual(calls[1].args, ['pr', 'merge', '31', '--repo', 'kw-96/demo', '--merge', '--match-head-commit', 'a'.repeat(40)])
  assert.equal(calls[1].options.timeoutMs, 90000)
  await assert.rejects(gh.mergePullRequest('bad', 1), /owner\/name/)
})

test('GhClient forwards AbortSignal to the runner and reports GH_ABORTED after cancellation', async () => {
  const controller = new AbortController()
  let seenSignal = null
  const gh = new GhClient({
    runner: async (command, args, options) => {
      seenSignal = options.signal
      return { stdout: '' }
    },
  })
  await gh.markReady('kw-96/demo', 31, { signal: controller.signal })
  assert.equal(seenSignal, controller.signal)
  const aborted = new AbortController()
  aborted.abort()
  const failing = new GhClient({ runner: async () => { throw new Error('aborted') } })
  await assert.rejects(
    failing.getPullRequest('kw-96/demo', 31, { signal: aborted.signal }),
    error => error instanceof GhError && error.code === 'GH_ABORTED',
  )
})

test('getPullRequest includes lifecycle state and parsePullRequestUrl extracts repo and number', async () => {
  const gh = new GhClient({ runner: async (command, args) => ({ stdout: JSON.stringify({ number: 7, title: 'x', html_url: 'https://github.com/kw-96/demo/pull/7', state: 'closed', merged: false, merged_at: null, merge_commit_sha: null, base: { ref: 'main', sha: 'b' }, head: { ref: 'pr-tower/fix-7', sha: 'c', repo: { full_name: 'forker/demo' } }, user: { login: 'bot' }, labels: [], draft: false }) }) })
  const pr = await gh.getPullRequest('kw-96/demo', 7)
  assert.equal(pr.state, 'closed')
  assert.equal(pr.merged, false)
  assert.equal(pr.headRepo, 'forker/demo')
  assert.equal(pr.mergeable, null)
  assert.equal(pr.mergeableState, '')
  assert.deepEqual(parsePullRequestUrl('https://github.com/kw-96/demo/pull/31'), { repo: 'kw-96/demo', number: 31 })
  assert.deepEqual(parsePullRequestUrl('https://ghe.example.com/org/repo/pull/12/files'), { repo: 'org/repo', number: 12 })
  assert.equal(parsePullRequestUrl('https://github.com/kw-96/demo/issues/31'), null)
  assert.equal(parsePullRequestUrl('javascript:alert(1)'), null)
  assert.equal(parsePullRequestUrl(null), null)
})
