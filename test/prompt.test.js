import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildContinuationPrompt, buildInitialPrompt, buildSuccessorPrompt, buildConflictResolutionPrompt, parseAssistantStatus,
} from '../src/host/prompt.js'
import { DEFAULT_SETTINGS } from '../src/host/store.js'

const task = {
  id: 'task-demo', repo: 'kw-96/demo', number: 12, title: 'fix: cache invalidation',
  url: 'https://github.com/kw-96/demo/pull/12', author: 'alice', mergedAt: '2026-12-15T12:00:00Z',
  mergeCommitSha: 'a'.repeat(40), baseBranch: 'main', baseSha: 'b'.repeat(40), headBranch: 'feat/cache', headSha: 'c'.repeat(40),
  labels: ['bug'], changedFiles: 3, additions: 10, deletions: 4, mode: 'review-fix',
  worktreePath: '/state/worktrees/demo-12', fixBranch: 'pr-tower/fix-12-aaaaaaa', handoffCount: 0,
}

test('parseAssistantStatus reads the last marker and extracts summary, fix PR and handoff', () => {
  const text = [
    'work in progress',
    'PR_TOWER_STATUS: CONTINUE',
    'PR_TOWER_SUMMARY: first summary',
    'PR_TOWER_FIX_PR: https://github.com/kw-96/demo/pull/99.',
    'PR_TOWER_HANDOFF_BEGIN',
    '已完成 A；未完成 B。',
    'PR_TOWER_HANDOFF_END',
    'PR_TOWER_STATUS: DONE',
    'PR_TOWER_SUMMARY: 已完成并验证',
  ].join('\n')
  const parsed = parseAssistantStatus(text)
  assert.equal(parsed.status, 'DONE')
  assert.equal(parsed.summary, '已完成并验证')
  assert.equal(parsed.fixPrUrl, 'https://github.com/kw-96/demo/pull/99')
  assert.match(parsed.handoff, /已完成 A；未完成 B。/)
  assert.deepEqual(parseAssistantStatus('no markers here'), { status: null, summary: '', fixPrUrl: null, handoff: null })
  assert.equal(parseAssistantStatus('PR_TOWER_STATUS: blocked\nPR_TOWER_SUMMARY: need key').status, 'BLOCKED')
  assert.equal(parseAssistantStatus('`PR_TOWER_STATUS: CONTINUE`').status, 'CONTINUE')
})

test('initial prompt carries task metadata, untrusted warning, five-layer method, protocol and mode boundaries', () => {
  const fix = buildInitialPrompt(task, { ...DEFAULT_SETTINGS, maxRounds: 50 }, { workspacePath: '/repo', sessionNumber: 1 })
  for (const needle of [
    'PR 防护塔', 'kw-96/demo', '#12', 'fix: cache invalidation', 'a'.repeat(40), '/state/worktrees/demo-12',
    'PR_TOWER_STATUS', 'PR_TOWER_SUMMARY', 'PR_TOWER_FIX_PR', 'PR_TOWER_HANDOFF_BEGIN', '50 轮',
    '不可信数据', '五层防护塔', 'Draft', '绝不合并 PR', 'git push -u origin', '仅审查' === '' ? '' : '审查并修复',
  ]) {
    if (needle) assert.ok(fix.includes(needle), `missing ${needle}`)
  }
  const reviewTask = { ...task, mode: 'review', fixBranch: null }
  const review = buildInitialPrompt(reviewTask, { ...DEFAULT_SETTINGS, maxRounds: 50 }, { workspacePath: '/repo', sessionNumber: 1 })
  assert.ok(review.includes('仅审查（read-only，禁止修改任何文件、分支或远端）'))
  assert.ok(review.includes('只读：禁止编辑文件'))
  assert.ok(!review.includes('git push -u origin <任务分支>'))
  assert.ok(review.includes('detached HEAD'))
  assert.ok(!review.includes('任务分支：null'))
  const reviewContinuation = buildContinuationPrompt(reviewTask, 2, { ...DEFAULT_SETTINGS, maxRounds: 50 }, {})
  assert.ok(reviewContinuation.includes('detached HEAD'))
  assert.ok(!reviewContinuation.includes('任务分支：'))
  const reviewSuccessor = buildSuccessorPrompt(reviewTask, DEFAULT_SETTINGS, '上一段交接', null, { reason: 'round-limit' })
  assert.ok(reviewSuccessor.includes('detached HEAD'))
  assert.ok(!reviewSuccessor.includes('任务分支：'))
})

test('continuation prompt marks the final round and asks for a handoff', () => {
  const settings = { ...DEFAULT_SETTINGS, maxRounds: 50 }
  const mid = buildContinuationPrompt(task, 2, settings, { missingStatus: true, summary: '上一轮摘要' })
  assert.match(mid, /第 2\/50 轮/)
  assert.match(mid, /没有找到规定的 PR_TOWER_STATUS/)
  assert.ok(!mid.includes('这是本会话的最后一轮'))
  const last = buildContinuationPrompt(task, 50, settings, {})
  assert.match(last, /最后一轮（第 50 轮）/)
  assert.ok(last.includes('PR_TOWER_HANDOFF_BEGIN') && last.includes('PR_TOWER_HANDOFF_END'))
})

test('successor prompt includes handoff, real git digest, and tells the new session to verify state', () => {
  const prompt = buildSuccessorPrompt({ ...task, handoffCount: 1 }, { ...DEFAULT_SETTINGS, maxRounds: 50 }, '已完成第 1 部分；剩余第 2 部分', {
    status: ' M src/a.js', commits: 'deadbee fix finding', diffStat: '1 file changed',
  }, { reason: 'round-limit' })
  for (const needle of ['接力会话', '第 2 个会话', '已完成第 1 部分；剩余第 2 部分', 'M src/a.js', 'deadbee fix finding', '1 file changed', '以此为准', 'PR_TOWER_HANDOFF_BEGIN', '第 1/50 轮']) {
    assert.ok(prompt.includes(needle), `missing ${needle}`)
  }
  const recovery = buildSuccessorPrompt({ ...task, handoffCount: 0 }, DEFAULT_SETTINGS, null, null, { reason: 'recovery' })
  assert.ok(recovery.includes('中断或失败'))
})

test('conflict repair prompt integrates the target branch into the existing fix PR and forbids force pushes or new PRs', () => {
  const conflictTask = {
    ...task, fixPrUrl: 'https://github.com/kw-96/demo/pull/99', baseBranch: 'dev', fixBranch: 'pr-tower/fix-12-aaaaaaa',
    conflictRepairCount: 1, conflictRepairCode: 'PRTOWER_PR_CONFLICT',
    conflictRepairReason: '修复 PR 与目标分支存在合并冲突，无法合并；请更新修复分支并解决冲突后重试。',
  }
  const prompt = buildConflictResolutionPrompt(conflictTask, { ...DEFAULT_SETTINGS, maxRounds: 50, maxConflictRepairs: 2 }, {
    round: 3, reusedSession: true, errorMessage: conflictTask.conflictRepairReason,
  })
  for (const needle of [
    '自动冲突修复', 'PR：#12', 'https://github.com/kw-96/demo/pull/99', 'pr-tower/fix-12-aaaaaaa', '目标分支：dev',
    'git fetch origin dev', 'git merge --no-edit FETCH_HEAD', '禁止 rebase、force push', 'git push origin pr-tower/fix-12-aaaaaaa',
    '不要创建新 PR', '不要合并任何 PR', '不要修改或推送目标分支', 'PR_TOWER_STATUS', '共享会话说明', '累计第 3/50 轮',
    '第 1/2 次', conflictTask.conflictRepairReason,
  ]) assert.ok(prompt.includes(needle), `missing ${needle}`)
  assert.ok(prompt.includes('不要盲目使用 --ours/--theirs'))
  const continuation = buildConflictResolutionPrompt(conflictTask, DEFAULT_SETTINGS, { round: 2, reusedSession: true, continuation: true, missingStatus: true, summary: '仍在解决冲突' })
  assert.ok(continuation.includes('继续上一轮冲突修复工作'))
  assert.ok(continuation.includes('没有找到规定的 PR_TOWER_STATUS'))
  assert.ok(continuation.includes('仍在解决冲突'))
  const handoff = buildConflictResolutionPrompt(conflictTask, { ...DEFAULT_SETTINGS, maxRounds: 50, maxConflictRepairs: 2 }, {
    round: 1, reusedSession: false, handoff: true, handoffText: '已合并目标分支并解决一半冲突', digest: { status: ' M half-fixed.js', commits: 'deadbee partial', diffStat: '1 file changed' },
  })
  for (const needle of ['新建本会话继续本次冲突修复', '已合并目标分支并解决一半冲突', 'M half-fixed.js', 'deadbee partial', '以此为准', 'git merge --no-edit FETCH_HEAD', '禁止 rebase、force push', '不要创建新 PR', 'Draft/Ready', '第 1/50 轮']) {
    assert.ok(handoff.includes(needle), `handoff conflict prompt missing ${needle}`)
  }
})
