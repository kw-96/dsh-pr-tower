import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const root = new URL('../', import.meta.url)
const read = relative => readFileSync(new URL(relative, root), 'utf8')

test('manifest declares the broad DSH compatibility range and package/docs statements stay aligned', () => {
  const pkg = JSON.parse(read('package.json'))
  assert.equal(pkg.version, '0.3.3')
  assert.equal(pkg.engines.dsh, '>=0.1.7-rc.2 <0.5.0-0')
  assert.equal(Object.keys(pkg.dependencies || {}).length, 0, 'the plugin remains zero-runtime-dependency')
  const readme = read('README.md')
  const detail = read('docs/DETAIL.md')
  for (const text of [readme, detail]) {
    assert.ok(text.includes('>=0.1.7-rc.2 <0.5.0-0'), 'docs state the exact supported DSH range')
    assert.ok(text.includes('0.2.1-alpha.2'), 'docs explain the workingDirectory compatibility boundary')
    assert.ok(text.includes('未逐版本实机验证'), 'docs clearly distinguish the runtime-verified baseline from legacy compatibility')
    assert.ok(text.includes('0.4.0-rc.1') && text.includes('environments.mainDirectory'), 'docs describe the DSH 0.4 workspace environment adaptation')
  }
  assert.ok(readme.includes(`当前版本：**${pkg.version}**`))
  assert.ok(readme.includes(`dsh-pr-tower@${pkg.version}`))
  assert.ok(readme.includes(`releases/download/v${pkg.version}/dsh-pr-tower-${pkg.version}.tgz`))
  assert.ok(readme.includes('旧版兼容模式'), 'docs explain legacy dedicated-Session fallback')
})
