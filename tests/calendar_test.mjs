// Focused tests for the compact Token / cost heatmap and dynamic profile controls in usage-meter.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'

function resolveHermesHome() {
  if (process.env.HERMES_HOME) return process.env.HERMES_HOME
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    return path.join(process.env.LOCALAPPDATA, 'hermes')
  }
  return path.join(os.homedir(), '.hermes')
}

function createHermesRequire(hermes) {
  for (const rel of ['apps/desktop/package.json', 'web/package.json', 'package.json']) {
    const pkg = path.join(hermes, 'hermes-agent', rel)
    if (!fs.existsSync(pkg)) continue
    try {
      const req = createRequire(pkg)
      req.resolve('react')
      return req
    } catch {
      // try next workspace package
    }
  }
  throw new Error(`Could not resolve 'react' under ${path.join(hermes, 'hermes-agent')}`)
}

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.dirname(here)
const hermes = resolveHermesHome()
const require = createHermesRequire(hermes)
const reactPath = pathToFileURL(require.resolve('react')).href
const serverPath = pathToFileURL(require.resolve('react-dom/server')).href
const src = fs.readFileSync(path.join(repoRoot, 'desktop-plugin', 'plugin.js'), 'utf8')
const patched = src
  .replace("from '@hermes/plugin-sdk'", `from '${pathToFileURL(path.join(here, 'fake-sdk.mjs')).href}'`)
  .replace("from 'react'", `from '${reactPath}'`)
  .replace(/export default \{/, 'export const __plugin = {') +
  '\nexport { UsageCalendar, contributionWeeks, calendarHeat, buildProfileOptions }\nexport const __setStore = s => { store = s }\n'
const out = path.join(here, 'calendar.under-test.mjs')
fs.writeFileSync(out, patched)
const React = await import(reactPath)
const { renderToStaticMarkup } = await import(serverPath)
const mod = await import(pathToFileURL(out).href)
mod.__setStore({ get: (_key, fallback) => fallback, set() {} })

// Dynamic profile selector: single profile omits "all"; multi-profile prepends "all".
assert.deepEqual(mod.buildProfileOptions({ profiles: ['default'] }, 'all'), [{ id: 'default', label: 'default' }])
assert.deepEqual(mod.buildProfileOptions({ profiles: ['default', 'work'] }, 'all'), [
  { id: 'all', label: '全部' },
  { id: 'default', label: 'default' },
  { id: 'work', label: 'work' }
])

const daily = Array.from({ length: 14 }, (_, i) => ({
  day: `2026-06-${String(i + 1).padStart(2, '0')}`,
  calls: i === 0 ? 2 : i === 13 ? 1 : 0,
  prompt: i === 0 ? 12000 : i === 13 ? 6000 : 0,
  out: 0,
  cr: i === 0 ? 3000 : 0,
  est: i === 0 ? 12.34 : i === 13 ? 3.21 : 0,
  used: i === 0 ? 7.5 : i === 13 ? 2.0 : 0,
  actual: 0,
  actual_known: 0,
  aux: 0,
  models: {},
  models_used: {}
}))

// Contribution layout: seven day rows, one column per week, no giant day cells.
const weeks = mod.contributionWeeks(daily)
assert.equal(weeks.length, 2)
assert.ok(weeks.every(week => week.length === 7))
assert.equal(weeks[0][0].day, '2026-06-01')
assert.equal(weeks.at(-1).at(-1).day, '2026-06-14')

// Empty days are neutral; nonzero days use a monotonically deeper theme-accent scale.
assert.match(mod.calendarHeat(0, 12000), /var\(--ui-text-primary\)/)
const low = mod.calendarHeat(6000, 12000)
const high = mod.calendarHeat(12000, 12000)
assert.notEqual(low, high)
assert.match(low, /var\(--ui-accent\)/)
assert.match(high, /var\(--ui-accent\)/)

const tokens = renderToStaticMarkup(React.createElement(mod.UsageCalendar, { daily, metric: 'tokens' }))
assert.match(tokens, /Token 活动/)
assert.match(tokens, /6月/)
assert.match(tokens, /width:12px/)
assert.match(tokens, /height:12px/)
assert.doesNotMatch(tokens, /<table|周一|2026 年 6 月/)
assert.match(tokens, /data-tip-delay="0"/)
assert.match(tokens, /data-tip="2026-06-01 · 共 12\.0k Token/)
assert.match(tokens, /输入 12\.0k/)
assert.match(tokens, /缓存 3\.0k/)

const cost = renderToStaticMarkup(React.createElement(mod.UsageCalendar, { daily, metric: 'cost' }))
assert.match(cost, /花费活动（实扣优先）/)
assert.match(cost, /data-tip="2026-06-01 · 花费 \$7\.50（已核对实扣 0\/2 次） · 估算 \$12\.34/)
assert.match(cost, /\$7\.50/)
assert.match(cost, /已核对实扣 0\/2 次/)

fs.rmSync(out, { force: true })
console.log('compact calendar & profile selector tests: PASS')
