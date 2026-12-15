import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildContinuationPrompt, buildInitialPrompt, buildSuccessorPrompt, parseAssistantStatus,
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
