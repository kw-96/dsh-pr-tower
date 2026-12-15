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
