import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)))

async function bootClient() {
  let definition = null
  const sandbox = { window: { __ModuleLoader__: { load(def) { definition = def } } } }
  vm.runInNewContext(await readFile(path.join(root, 'client.js'), 'utf8'), sandbox)
  const fakeReact = {
    createElement: (...args) => args,
    useState: value => [typeof value === 'function' ? value() : value, () => {}],
    useEffect: () => {}, useCallback: fn => fn, useMemo: fn => fn(), useRef: value => ({ current: value }),
  }
  const plugin = definition.factory(name => {
    if (name === 'react') return fakeReact
    throw new Error(`unexpected require: ${name}`)
  })
  return { definition, plugin, fakeReact }
}

test('client module boots with the expected id and injects slots + locale', async () => {
  const { definition, plugin } = await bootClient()
  assert.equal(definition.id, 'dsh-pr-tower')
  assert.deepEqual([...plugin.inject].sort(), ['locale', 'slots'])
  assert.equal(typeof plugin.apply, 'function')
})

test('client apply registers localized dictionaries, main panel and sidebar entry; Chinese/English keys match', async () => {
  const { plugin } = await bootClient()
  const slots = []
  const registered = []
  let localeDicts = null
  const disposers = []
  const ctx = {
    locale: {
      register(namespace, dicts) { registered.push(namespace); localeDicts = dicts; return () => {} },
      bind(namespace) { assert.equal(namespace, 'prtower'); return key => localeDicts.zh[key] ?? key },
    },
    slots: {
      inject(name, callback) { return callback() },
      register(options, component) { slots.push({ options, component }); return () => {} },
    },
    effect(fn) { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose) },
    get() { return undefined },
    connection: undefined,
  }
  plugin.apply(ctx)
  assert.deepEqual(registered, ['prtower'])
  assert.ok(localeDicts && localeDicts.zh && localeDicts.en)
  assert.deepEqual(Object.keys(localeDicts.zh).sort(), Object.keys(localeDicts.en).sort(), 'all UI strings exist in both languages')
  for (const [key, value] of Object.entries(localeDicts.zh)) assert.ok(typeof value === 'string' && value.length > 0, `empty zh string for ${key}`)
  for (const [key, value] of Object.entries(localeDicts.en)) assert.ok(typeof value === 'string' && value.length > 0, `empty en string for ${key}`)

  const main = slots.find(slot => slot.options.name === 'main')
  assert.ok(main, 'main slot registered')
  assert.equal(main.options.key, 'dsh-pr-tower')
  assert.equal(typeof main.component, 'function')
  assert.equal(main.options.locale, 'prtower')
  assert.equal(typeof main.options.inject, 'function')
  const injected = main.options.inject()
  assert.equal(typeof injected.api.call, 'function')
  assert.equal(typeof injected.api.openSession, 'function')

  const sidebar = slots.find(slot => slot.options.name === 'sidebar.panellist')
  assert.ok(sidebar, 'sidebar.panellist registered')
  assert.equal(sidebar.options.id, 'dsh-pr-tower')
  assert.equal(typeof sidebar.options.label, 'function')
  assert.equal(sidebar.options.label(), 'PR 防护塔')
  assert.equal(typeof sidebar.component, 'function')
  for (const dispose of disposers) {
    assert.doesNotThrow(() => dispose())
  }
})

function sameDeps(a, b) {
  return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((value, index) => Object.is(value, b[index]))
}

async function bootClientWithHooks() {
  let definition = null
  const sandbox = {
    window: { __ModuleLoader__: { load(def) { definition = def } } },
    setInterval: () => 0, clearInterval: () => {}, setTimeout, clearTimeout,
  }
  vm.runInNewContext(await readFile(path.join(root, 'client.js'), 'utf8'), sandbox)
  const hooks = []
  let pendingEffects = []
  let cursor = 0
  let dirty = false
  const React = {
    createElement(type, props, ...children) { return { type, props: props || {}, children } },
    useState(initial) {
      const index = cursor++
      if (!(index in hooks)) hooks[index] = { value: typeof initial === 'function' ? initial() : initial }
      const slot = hooks[index]
      return [slot.value, next => {
        const value = typeof next === 'function' ? next(slot.value) : next
        if (!Object.is(value, slot.value)) { slot.value = value; dirty = true }
      }]
    },
    useRef(initial) { const index = cursor++; if (!(index in hooks)) hooks[index] = { current: initial }; return hooks[index] },
    useCallback(fn, deps) { const index = cursor++; if (!hooks[index] || !sameDeps(hooks[index].deps, deps)) hooks[index] = { value: fn, deps }; return hooks[index].value },
    useMemo(fn, deps) { const index = cursor++; if (!hooks[index] || !sameDeps(hooks[index].deps, deps)) hooks[index] = { value: fn(), deps }; return hooks[index].value },
    useEffect(fn, deps) {
      const index = cursor++
      const previous = hooks[index]
      if (previous && sameDeps(previous.deps, deps)) return
      hooks[index] = { deps }
      pendingEffects.push(() => {
        previous?.cleanup?.()
        const cleanup = fn()
        if (typeof cleanup === 'function') hooks[index].cleanup = cleanup
      })
    },
  }
  const plugin = definition.factory(name => { if (name === 'react') return React; throw new Error('unexpected require: ' + name) })
  const slots = []
  let localeDicts = null
  const ctx = {
    locale: { register(namespace, dicts) { localeDicts = dicts; return () => {} }, bind() { return key => localeDicts.zh[key] ?? key } },
    slots: { inject(name, callback) { return callback() }, register(options, component) { slots.push({ options, component }); return () => {} } },
    effect(fn) { fn() },
    get() { return undefined },
  }
  plugin.apply(ctx)
  const main = slots.find(slot => slot.options.name === 'main')
  async function render(props) {
    let tree = null
    for (let pass = 0; pass < 20; pass += 1) {
      cursor = 0
      dirty = false
      tree = main.component(props)
      const queued = pendingEffects
      pendingEffects = []
      for (const effect of queued) effect()
      await new Promise(resolve => setImmediate(resolve))
      if (!dirty && pendingEffects.length === 0) return tree
    }
    throw new Error('client render did not settle')
  }
  return { render, localeDicts }
}

function flattenText(node, out = []) {
  if (node === null || node === undefined || typeof node === 'boolean') return out
  if (typeof node === 'string' || typeof node === 'number') { out.push(String(node)); return out }
  if (Array.isArray(node)) { for (const child of node) flattenText(child, out); return out }
  if (node.children) flattenText(node.children, out)
  return out
}

function findNodes(node, predicate, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) { for (const child of node) findNodes(child, predicate, out); return out }
  if (predicate(node)) out.push(node)
  if (node.children) findNodes(node.children, predicate, out)
  return out
}

test('task cards show manual merge errors alongside auto-merge errors and keep the pending hint accurate', async () => {
  const { render, localeDicts } = await bootClientWithHooks()
  const t = key => localeDicts.zh[key] ?? key
  const makeTask = overrides => ({
    id: 'task-1', repo: 'kw-96/demo', number: 8, title: 'fix: cache invalidation', url: 'https://github.com/kw-96/demo/pull/8',
    mergeCommitSha: 'a'.repeat(40), mode: 'review-fix', status: 'done', phase: 'done', roundsUsed: 2, maxRounds: 50, handoffCount: 0, maxHandoffs: 2,
    createdAt: '2026-12-15T12:00:00.000Z', updatedAt: '2026-12-15T12:00:00.000Z',
    fixBranch: 'pr-tower/fix-8-aaaaaaa', fixPrUrl: 'https://github.com/kw-96/demo/pull/301', fixPrState: 'open', fixPrDraft: false, fixPrMergedAt: null,
    autoMergeRequestedAt: '2026-12-15T12:00:00.000Z', autoMergeError: null, autoMergeErrorCode: null, autoMergeTerminal: false,
    fixPrMergeError: null, fixPrMergeErrorCode: null,
    worktreePath: '/tmp/wt', workspacePath: '/tmp/repo', sessionIds: ['s1'], currentSessionId: 's1', summary: 'done', error: null, ...overrides,
  })
  const renderTaskTexts = async (tasks, settingsPatch = {}) => {
    const snapshot = {
      settings: { enabled: true, autoMergeFixPr: true, maxRounds: 50, maxHandoffs: 2, ...settingsPatch },
      watches: [], tasks, repos: { items: [], fetchedAt: '2026-12-15T12:00:00.000Z', error: null },
      runtime: { githubAuth: { ready: true }, lastPollAt: '2026-12-15T12:00:00.000Z', polling: false },
    }
    const api = {
      call: async name => name === 'state' ? { ok: true, value: snapshot } : { ok: true, value: [] },
      openSession: async () => true,
    }
    let tree = await render({ api, t })
    const tasksTab = findNodes(tree, node => node.props?.role === 'tab' && flattenText(node).join('').includes(t('tab.tasks')))[0]
    assert.ok(tasksTab, 'tasks tab button exists')
    tasksTab.props.onClick()
    tree = await render({ api, t })
    return flattenText(tree)
  }
  const autoError = 'AUTO_ERROR_TEXT'
  const manualError = 'MANUAL_ERROR_TEXT'
  const texts = await renderTaskTexts([
    makeTask({ id: 'both', autoMergeError: autoError, autoMergeErrorCode: 'PRTOWER_PR_BEHIND', autoMergeTerminal: true, fixPrMergeError: manualError, fixPrMergeErrorCode: 'PRTOWER_PR_CONFLICT' }),
    makeTask({ id: 'manual-only', fixPrMergeError: manualError }),
    makeTask({ id: 'pending-only' }),
  ])
  const autoText = texts.find(text => text.includes(autoError))
  assert.ok(autoText, 'auto-merge error is rendered')
  assert.ok(autoText.includes(t('tasks.autoMergeTerminalRetryableError').replace('{message}', autoError)))
  const manualTexts = texts.filter(text => text.includes(manualError))
  assert.equal(manualTexts.length, 2, 'manual merge error is rendered with and without an auto-merge error on the same task')
  for (const text of manualTexts) assert.ok(text.startsWith(t('tasks.mergeError').split('{message}')[0]))
  assert.equal(texts.filter(text => text === t('tasks.autoMergePending')).length, 1, 'pending hint only appears for the task without errors')
  const offTexts = await renderTaskTexts([makeTask({ id: 'off', autoMergeError: autoError, autoMergeErrorCode: 'PRTOWER_PR_CONFLICT', autoMergeTerminal: true })], { autoMergeFixPr: false })
  assert.ok(offTexts.includes(t('tasks.autoMergeTerminalRetryableError').replace('{message}', autoError)), 'recoverable terminal error uses the switch-aware retry hint')
  assert.match(t('tasks.autoMergeTerminalRetryableError'), /开启自动合并时/)
})

test('task cards show merged worktree cleanup status and the exact reason when it was kept', async () => {
  const { render, localeDicts } = await bootClientWithHooks()
  const t = key => localeDicts.zh[key] ?? key
  const base = {
    repo: 'kw-96/demo', mergeCommitSha: 'a'.repeat(40), mode: 'review-fix', roundsUsed: 1, maxRounds: 50,
    handoffCount: 0, maxHandoffs: 2, createdAt: '2026-12-15T12:00:00.000Z', updatedAt: '2026-12-15T12:00:00.000Z',
    fixPrUrl: null, sessionIds: [], currentSessionId: null, summary: '', error: null,
    workspacePath: '/tmp/repo', worktreePath: '/tmp/wt',
  }
  const snapshot = {
    settings: { enabled: true, maxRounds: 50, maxHandoffs: 2, autoMergeFixPr: false },
    watches: [],
    tasks: [
      { ...base, id: 'cleaned', number: 1, title: 'CLEANED_TITLE', status: 'done', phase: 'done', cleanupState: 'done', cleanupAt: '2026-12-17T02:00:00.000Z', cleanupReason: null },
      { ...base, id: 'kept', number: 2, title: 'KEPT_TITLE', status: 'done', phase: 'done', cleanupState: 'skipped', cleanupAt: null, cleanupReason: 'DIRTY_WORKTREE_REASON' },
    ],
    repos: { items: [], fetchedAt: '2026-12-15T12:00:00.000Z', error: null },
    runtime: { githubAuth: { ready: true }, lastPollAt: '2026-12-15T12:00:00.000Z', polling: false },
  }
  const api = { call: async name => name === 'state' ? { ok: true, value: snapshot } : { ok: true, value: [] }, openSession: async () => true }
  let tree = await render({ api, t })
  findNodes(tree, node => node.props?.role === 'tab' && flattenText(node).join('').includes(t('tab.tasks')))[0].props.onClick()
  tree = await render({ api, t })
  const texts = flattenText(tree)
  assert.ok(texts.includes(t('tasks.worktreeCleaned')), 'cleaned merged task shows cleanup status')
  assert.ok(texts.includes(t('tasks.worktreeCleanupKept').replace('{reason}', 'DIRTY_WORKTREE_REASON')), 'preserved worktree shows the exact reason')
})

test('task list status filters partition tasks and render only cards in the selected bucket', async () => {
  const { render, localeDicts } = await bootClientWithHooks()
  const t = key => localeDicts.zh[key] ?? key
  const base = {
    repo: 'kw-96/demo', mergeCommitSha: 'a'.repeat(40), mode: 'review-fix', roundsUsed: 1, maxRounds: 50,
    handoffCount: 0, maxHandoffs: 2, createdAt: '2026-12-15T12:00:00.000Z', updatedAt: '2026-12-15T12:00:00.000Z',
    fixPrUrl: null, sessionIds: [], currentSessionId: null, summary: '', error: null,
    workspacePath: '/tmp/repo', worktreePath: '/tmp/wt',
  }
  const tasks = [
    { ...base, id: 'queued-1', number: 1, title: 'ACTIVE_QUEUED', status: 'queued', phase: 'queued' },
    { ...base, id: 'running-1', number: 2, title: 'ACTIVE_RUNNING', status: 'running', phase: 'running' },
    { ...base, id: 'blocked-1', number: 3, title: 'ATTENTION_BLOCKED', status: 'blocked', phase: 'blocked' },
    { ...base, id: 'error-1', number: 4, title: 'ATTENTION_ERROR', status: 'error', phase: 'error' },
    { ...base, id: 'done-1', number: 5, title: 'DONE_ONLY', status: 'done', phase: 'done' },
    { ...base, id: 'cancelled-1', number: 6, title: 'CANCELLED_ONLY', status: 'cancelled', phase: 'cancelled' },
  ]
  const snapshot = {
    settings: { enabled: true, maxRounds: 50, maxHandoffs: 2, autoMergeFixPr: false },
    watches: [], tasks, repos: { items: [], fetchedAt: '2026-12-15T12:00:00.000Z', error: null },
    runtime: { githubAuth: { ready: true }, lastPollAt: '2026-12-15T12:00:00.000Z', polling: false },
  }
  const api = { call: async name => name === 'state' ? { ok: true, value: snapshot } : { ok: true, value: [] }, openSession: async () => true }
  let tree = await render({ api, t })
  findNodes(tree, node => node.props?.role === 'tab' && flattenText(node).join('').includes(t('tab.tasks')))[0].props.onClick()
  tree = await render({ api, t })
  const text = () => flattenText(tree).join(' ')
  const expected = {
    active: ['ACTIVE_QUEUED', 'ACTIVE_RUNNING'],
    attention: ['ATTENTION_BLOCKED', 'ATTENTION_ERROR'],
    done: ['DONE_ONLY'],
    cancelled: ['CANCELLED_ONLY'],
  }
  const expectedCounts = { active: 2, attention: 2, done: 1, cancelled: 1 }
  const allTitles = [...Object.values(expected).flat()]
  const groupHead = group => findNodes(group, node => node.props?.className === 'prt-taskGroupHead')[0]
  const groupBadge = group => findNodes(groupHead(group), node => node.props?.className === 'prt-count')[0]
  let groups = findNodes(tree, node => node.props && node.props['data-status-group'])
  assert.deepEqual(groups.map(group => group.props['data-status-group']), ['active', 'attention', 'done', 'cancelled'], 'all view renders one section per non-empty status group')
  for (const group of groups) {
    const bucket = group.props['data-status-group']
    const groupText = flattenText(group).join(' ')
    const heading = findNodes(groupHead(group), node => node.props?.role === 'heading')[0]
    assert.ok(heading, `${bucket} section has a heading`)
    assert.equal(heading.props['aria-level'], '2', `${bucket} heading is directly below the panel h1`)
    assert.equal(flattenText(heading).join(''), t('tasks.filter.' + bucket), `section heading for ${bucket}`)
    assert.equal(flattenText(groupBadge(group)).join(''), String(expectedCounts[bucket]), `${bucket} header count matches rendered cards`)
    let lastIndex = -1
    for (const title of expected[bucket]) {
      const index = groupText.indexOf(title)
      assert.ok(index > lastIndex, `${bucket} keeps snapshot order for ${title}`)
      lastIndex = index
    }
    for (const title of allTitles) {
      assert.equal(groupText.includes(title), expected[bucket].includes(title), `${bucket} section contains only ${bucket} tasks`)
    }
  }
  for (const title of ['ACTIVE_QUEUED', 'ACTIVE_RUNNING', 'ATTENTION_BLOCKED', 'ATTENTION_ERROR', 'DONE_ONLY', 'CANCELLED_ONLY']) {
    assert.ok(text().includes(title), `all filter shows ${title}`)
  }
  const filterButton = filter => findNodes(tree, node => node.type === 'button' && node.props?.onClick && flattenText(node).join('').startsWith(t('tasks.filter.' + filter)))[0]
  for (const [filter, visible] of Object.entries(expected)) {
    const button = filterButton(filter)
    assert.ok(button, `${filter} filter button exists`)
    assert.equal(button.props['aria-pressed'], 'false')
    button.props.onClick()
    tree = await render({ api, t })
    assert.equal(filterButton(filter).props['aria-pressed'], 'true', `${filter} chip is active`)
    groups = findNodes(tree, node => node.props && node.props['data-status-group'])
    assert.deepEqual(groups.map(group => group.props['data-status-group']), [filter], `${filter} filter shows only its section`)
    assert.equal(flattenText(groupBadge(groups[0])).join(''), String(visible.length), `${filter} filter group count matches visible cards`)
    for (const title of allTitles) {
      assert.equal(text().includes(title), visible.includes(title), `${filter} filter visibility for ${title}`)
    }
  }
  filterButton('all').props.onClick()
  tree = await render({ api, t })
  const searchInput = () => findNodes(tree, node => node.type === 'input' && node.props?.type === 'search')[0]
  searchInput().props.onChange({ target: { value: 'BLOCKED' } })
  tree = await render({ api, t })
  groups = findNodes(tree, node => node.props && node.props['data-status-group'])
  assert.deepEqual(groups.map(group => group.props['data-status-group']), ['attention'], 'search only renders groups with matches')
  assert.equal(flattenText(groupBadge(groups[0])).join(''), '1', 'group header count follows search matches rather than totals')
  const searchVisible = ['ATTENTION_BLOCKED']
  for (const title of allTitles) {
    assert.equal(text().includes(title), searchVisible.includes(title), `search visibility for ${title}`)
  }
  searchInput().props.onChange({ target: { value: 'NO_SUCH_TASK' } })
  tree = await render({ api, t })
  assert.equal(findNodes(tree, node => node.props && node.props['data-status-group']).length, 0, 'search without matches renders no groups')
  assert.ok(text().includes(t('tasks.noMatch')), 'search without matches shows the empty state')
  findNodes(tree, node => node.type === 'button' && flattenText(node).join('') === t('tasks.clearFilters'))[0].props.onClick()
  tree = await render({ api, t })
  assert.deepEqual(findNodes(tree, node => node.props && node.props['data-status-group']).map(group => group.props['data-status-group']), ['active', 'attention', 'done', 'cancelled'], 'clearing filters restores every non-empty group')
})

test('tasks with unmerged fix PRs are not shown as completed; merge blocked, awaiting merge and conflict repair states are distinct', async () => {
  const { render, localeDicts } = await bootClientWithHooks()
  const t = key => localeDicts.zh[key] ?? key
  const base = {
    repo: 'kw-96/demo', mergeCommitSha: 'a'.repeat(40), mode: 'review-fix', roundsUsed: 1, maxRounds: 50,
    handoffCount: 0, maxHandoffs: 2, createdAt: '2026-12-15T12:00:00.000Z', updatedAt: '2026-12-15T12:00:00.000Z',
    sessionIds: [], currentSessionId: null, summary: '', error: null, workspacePath: '/tmp/repo', worktreePath: '/tmp/wt',
    fixPrState: 'open', fixPrMergedAt: null, fixPrDraft: false, autoMergeRequestedAt: null, autoMergeError: null,
    autoMergeErrorCode: null, autoMergeTerminal: false, fixPrMergeError: null, fixPrMergeErrorCode: null,
  }
  const tasks = [
    { ...base, id: 'repairing', number: 1, title: 'REPAIRING_TITLE', status: 'queued', phase: 'queued', pendingKind: 'conflict', conflictRepairCount: 1, maxConflictRepairs: 2, fixPrUrl: 'https://github.com/kw-96/demo/pull/11' },
    { ...base, id: 'waiting', number: 2, title: 'AWAITING_MERGE_TITLE', status: 'done', phase: 'done', fixPrUrl: 'https://github.com/kw-96/demo/pull/12', autoMergeRequestedAt: '2026-12-17T03:00:00.000Z' },
    { ...base, id: 'merged', number: 3, title: 'MERGED_TITLE', status: 'done', phase: 'done', fixPrUrl: 'https://github.com/kw-96/demo/pull/13', fixPrState: 'merged', fixPrMergedAt: '2026-12-17T03:01:00.000Z' },
    { ...base, id: 'blocked', number: 4, title: 'MERGE_BLOCKED_TITLE', status: 'done', phase: 'done', fixPrUrl: 'https://github.com/kw-96/demo/pull/14', autoMergeRequestedAt: '2026-12-17T03:00:00.000Z', autoMergeError: '合并冲突', autoMergeErrorCode: 'PRTOWER_PR_CONFLICT', autoMergeTerminal: true },
    { ...base, id: 'closed', number: 5, title: 'CLOSED_FIX_TITLE', status: 'done', phase: 'done', fixPrUrl: 'https://github.com/kw-96/demo/pull/15', fixPrState: 'closed' },
    { ...base, id: 'no-fix', number: 6, title: 'NO_FIX_NEEDED_TITLE', status: 'done', phase: 'done' },
  ]
  const snapshot = {
    settings: { enabled: true, maxRounds: 50, maxHandoffs: 2, maxConflictRepairs: 2, autoMergeFixPr: true },
    watches: [], tasks, repos: { items: [], fetchedAt: '2026-12-15T12:00:00.000Z', error: null },
    runtime: { githubAuth: { ready: true }, lastPollAt: '2026-12-15T12:00:00.000Z', polling: false },
  }
  const api = { call: async name => name === 'state' ? { ok: true, value: snapshot } : { ok: true, value: [] }, openSession: async () => true }
  let tree = await render({ api, t })
  findNodes(tree, node => node.props?.role === 'tab' && flattenText(node).join('').includes(t('tab.tasks')))[0].props.onClick()
  tree = await render({ api, t })
  let groups = findNodes(tree, node => node.props && node.props['data-status-group'])
  assert.deepEqual(groups.map(group => group.props['data-status-group']), ['active', 'pending', 'attention', 'done'], 'unmerged fix PRs are separated from completed tasks')
  const groupText = bucket => flattenText(groups.find(group => group.props['data-status-group'] === bucket)).join(' ')
  assert.ok(groupText('active').includes('REPAIRING_TITLE'))
  assert.ok(groupText('pending').includes('AWAITING_MERGE_TITLE'))
  assert.ok(groupText('attention').includes('MERGE_BLOCKED_TITLE'))
  assert.ok(groupText('attention').includes('CLOSED_FIX_TITLE'))
  assert.ok(groupText('done').includes('MERGED_TITLE'))
  assert.ok(groupText('done').includes('NO_FIX_NEEDED_TITLE'))
  assert.equal(groupText('done').includes('AWAITING_MERGE_TITLE'), false, 'done section never contains an unmerged fix PR task')
  const cardText = title => flattenText(findNodes(tree, node => node.props?.className === 'prt-card' && flattenText(node).join(' ').includes(title))[0]).join(' ')
  assert.ok(cardText('AWAITING_MERGE_TITLE').includes(t('status.pendingMerge')))
  assert.ok(cardText('REPAIRING_TITLE').includes(t('tasks.conflictResolving').replace('{attempt}', '1').replace('{max}', '2')))
  assert.ok(cardText('MERGE_BLOCKED_TITLE').includes(t('status.mergeBlocked')))
  assert.ok(cardText('CLOSED_FIX_TITLE').includes(t('status.fixPrClosed')))
  assert.ok(cardText('MERGED_TITLE').includes(t('status.done')))
  assert.ok(cardText('NO_FIX_NEEDED_TITLE').includes(t('status.done')))
  const filterButton = filter => findNodes(tree, node => node.type === 'button' && node.props?.onClick && flattenText(node).join('').startsWith(t('tasks.filter.' + filter)))[0]
  assert.equal(flattenText(filterButton('done')).join(''), t('tasks.filter.done') + '2', 'done count includes only merged or no-fix tasks')
  assert.equal(flattenText(filterButton('pending')).join(''), t('tasks.filter.pending') + '1')
  filterButton('pending').props.onClick()
  tree = await render({ api, t })
  groups = findNodes(tree, node => node.props && node.props['data-status-group'])
  assert.deepEqual(groups.map(group => group.props['data-status-group']), ['pending'])
  assert.ok(flattenText(groups[0]).join(' ').includes('AWAITING_MERGE_TITLE'))
})

test('conflict repair cards hide the premature auto-merge hint and unattended manual merge failures are grouped as blocked', async () => {
  const { render, localeDicts } = await bootClientWithHooks()
  const t = key => localeDicts.zh[key] ?? key
  const base = {
    repo: 'kw-96/demo', mergeCommitSha: 'a'.repeat(40), mode: 'review-fix', roundsUsed: 1, maxRounds: 50,
    handoffCount: 0, maxHandoffs: 2, createdAt: '2026-12-15T12:00:00.000Z', updatedAt: '2026-12-15T12:00:00.000Z',
    sessionIds: [], currentSessionId: null, summary: '', error: null, workspacePath: '/tmp/repo', worktreePath: '/tmp/wt',
    fixPrState: 'open', fixPrMergedAt: null, fixPrDraft: false, autoMergeError: null,
    autoMergeErrorCode: null, autoMergeTerminal: false, fixPrMergeError: null, fixPrMergeErrorCode: null,
  }
  const tasks = [
    {
      ...base, id: 'repair-running', number: 21, title: 'REPAIR_RUNNING_TITLE', status: 'running', phase: 'resolving-conflicts',
      pendingKind: 'conflict', conflictRepairCount: 1, maxConflictRepairs: 2, autoMergeRequestedAt: '2026-12-17T03:00:00.000Z',
      fixPrUrl: 'https://github.com/kw-96/demo/pull/21',
    },
    {
      ...base, id: 'repair-queued', number: 22, title: 'REPAIR_QUEUED_TITLE', status: 'queued', phase: 'queued',
      pendingKind: 'conflict', conflictRepairCount: 2, maxConflictRepairs: 2, autoMergeRequestedAt: '2026-12-17T03:00:00.000Z',
      fixPrUrl: 'https://github.com/kw-96/demo/pull/22',
    },
    {
      ...base, id: 'repair-blocked', number: 23, title: 'REPAIR_BLOCKED_TITLE', status: 'blocked', phase: 'blocked',
      pendingKind: 'conflict', conflictRepairCount: 1, maxConflictRepairs: 2, autoMergeRequestedAt: '2026-12-17T03:00:00.000Z',
      fixPrUrl: 'https://github.com/kw-96/demo/pull/23', summary: '需要人工处理',
    },
    {
      ...base, id: 'manual-failed', number: 24, title: 'MANUAL_FAILED_TITLE', status: 'done', phase: 'done',
      fixPrUrl: 'https://github.com/kw-96/demo/pull/24', autoMergeRequestedAt: null,
      fixPrMergeError: '修复 PR 与目标分支存在合并冲突，无法合并', fixPrMergeErrorCode: 'PRTOWER_PR_CONFLICT',
    },
    {
      ...base, id: 'awaiting', number: 25, title: 'AWAITING_AUTO_TITLE', status: 'done', phase: 'done',
      fixPrUrl: 'https://github.com/kw-96/demo/pull/25', autoMergeRequestedAt: '2026-12-17T03:00:00.000Z',
    },
  ]
  const snapshot = {
    settings: { enabled: true, maxRounds: 50, maxHandoffs: 2, maxConflictRepairs: 2, autoMergeFixPr: true },
    watches: [], tasks, repos: { items: [], fetchedAt: '2026-12-15T12:00:00.000Z', error: null },
    runtime: { githubAuth: { ready: true }, lastPollAt: '2026-12-15T12:00:00.000Z', polling: false },
  }
  const api = { call: async name => name === 'state' ? { ok: true, value: snapshot } : { ok: true, value: [] }, openSession: async () => true }
  let tree = await render({ api, t })
  findNodes(tree, node => node.props?.role === 'tab' && flattenText(node).join('').includes(t('tab.tasks')))[0].props.onClick()
  tree = await render({ api, t })
  const groups = findNodes(tree, node => node.props && node.props['data-status-group'])
  const groupText = bucket => flattenText(groups.find(group => group.props['data-status-group'] === bucket)).join(' ')
  const cardText = title => flattenText(findNodes(tree, node => node.props?.className === 'prt-card' && flattenText(node).join(' ').includes(title))[0]).join(' ')
  assert.equal(cardText('REPAIR_RUNNING_TITLE').includes(t('tasks.autoMergePending')), false, 'an active conflict repair does not claim it is about to merge')
  assert.ok(cardText('REPAIR_RUNNING_TITLE').includes(t('tasks.conflictResolving').replace('{attempt}', '1').replace('{max}', '2')))
  assert.equal(cardText('REPAIR_QUEUED_TITLE').includes(t('tasks.autoMergePending')), false, 'a queued conflict repair does not claim it is about to merge')
  assert.ok(cardText('REPAIR_QUEUED_TITLE').includes(t('tasks.conflictResolving').replace('{attempt}', '2').replace('{max}', '2')))
  assert.equal(cardText('REPAIR_BLOCKED_TITLE').includes(t('tasks.autoMergePending')), false, 'a blocked repair does not claim it is about to merge')
  assert.ok(cardText('REPAIR_BLOCKED_TITLE').includes(t('status.blocked')))
  assert.ok(cardText('MANUAL_FAILED_TITLE').includes(t('status.mergeBlocked')), 'manual merge failure outside auto-merge is blocked even when the switch is on')
  assert.ok(groupText('attention').includes('MANUAL_FAILED_TITLE'))
  assert.equal(groupText('pending').includes('MANUAL_FAILED_TITLE'), false)
  assert.ok(cardText('AWAITING_AUTO_TITLE').includes(t('tasks.autoMergePending')), 'a done task awaiting auto merge still shows the pending hint')
  assert.ok(groupText('pending').includes('AWAITING_AUTO_TITLE'))
})
