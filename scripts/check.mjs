#!/usr/bin/env node
/** Zero-dependency structural checks and syntax checks for dsh-pr-tower. */
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const failures = []
const fail = message => { failures.push(message); console.error(`FAIL ${message}`) }
const ok = message => console.log(`ok   ${message}`)

function walk(dir, result = []) {
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry.startsWith('.')) continue
    const absolute = path.join(dir, entry)
    if (statSync(absolute).isDirectory()) walk(absolute, result)
    else result.push(absolute)
  }
  return result
}

const packageJson = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
if (packageJson.name !== 'dsh-pr-tower') fail('package name must be dsh-pr-tower')
if (packageJson.type !== 'module') fail('package must be ESM')
if (packageJson.dsh?.bundle?.patch !== './cordis.patch.yml') fail('missing dsh.bundle.patch')
for (const [key, target] of Object.entries(packageJson.exports || {})) {
  if (target.includes('*')) continue
  if (!existsSync(path.resolve(root, target))) fail(`export ${key} target missing: ${target}`)
}
for (const required of ['index.js', 'client.js', 'cordis.patch.yml', 'icon.svg', 'locale/zh.json', 'locale/en.json', 'docs/DETAIL.md']) {
  if (!existsSync(path.join(root, required))) fail(`required file missing: ${required}`)
}
if (Object.keys(packageJson.dependencies || {}).length > 0) {
  console.log('note package declares runtime dependencies; verify they are intentional')
}
for (const locale of ['zh', 'en']) {
  const data = JSON.parse(readFileSync(path.join(root, 'locale', `${locale}.json`), 'utf8'))
  if (!data.meta || !data.meta.title || !data.meta.description) fail(`locale/${locale}.json meta incomplete`)
  if (data.meta?.detail && !existsSync(path.join(root, data.meta.detail))) fail(`locale/${locale}.json detail missing`)
}
ok('manifest and locale metadata')

const jsFiles = [
  'index.js', 'client.js', 'scripts/check.mjs',
  ...walk(path.join(root, 'src')).filter(file => file.endsWith('.js')),
  ...walk(path.join(root, 'test')).filter(file => file.endsWith('.js')),
]
for (const relative of jsFiles) {
  const absolute = path.resolve(root, relative)
  try {
    execFileSync(process.execPath, ['--check', absolute], { stdio: 'pipe' })
  } catch (error) {
    fail(`syntax error in ${relative}: ${error.stderr?.toString() || error.message}`)
  }
}
ok(`syntax checked ${jsFiles.length} JavaScript files`)

// Verify the browser half boots with a minimal fake module loader; the returned factory must declare slots/locale inject.
{
  const source = readFileSync(path.join(root, 'client.js'), 'utf8')
  const sandbox = {
    window: { __ModuleLoader__: { load(definition) { sandbox.definition = definition } } },
  }
  await import('node:vm').then(({ runInNewContext }) => runInNewContext(source, sandbox))
  if (!sandbox.definition || sandbox.definition.id !== 'dsh-pr-tower') fail('client module id mismatch')
  const fakeReact = {
    createElement: (...args) => args,
    useState: value => [value, () => {}],
    useEffect: () => {}, useCallback: fn => fn, useMemo: fn => fn(), useRef: value => ({ current: value }),
  }
  const plugin = sandbox.definition.factory(name => {
    if (name === 'react') return fakeReact
    throw new Error(`unexpected module request: ${name}`)
  })
  if (!Array.isArray(plugin.inject) || !plugin.inject.includes('slots') || !plugin.inject.includes('locale')) fail('client inject must include slots and locale')
  if (typeof plugin.apply !== 'function') fail('client apply missing')
}
ok('client module boot smoke')

if (failures.length > 0) {
  console.error(`\n${failures.length} check(s) failed`)
  process.exitCode = 1
} else {
  console.log('\nAll structural checks passed.')
}
