// Focused tests for language resolution, profile controls and the usage calendar.
import assert from 'node:assert/strict'
import { React, loadPlugin, renderToStaticMarkup } from './fake-sdk.mjs'

const mod = await loadPlugin()
for (const [detected, expected] of [['zh-CN', 'zh'], ['ZH-Hant', 'zh'], ['en-US', 'en'], ['', 'en']]) {
  assert.equal(mod.resolveLang('auto', detected), expected)
}
assert.equal(mod.resolveLang('zh', 'en-US'), 'zh')
assert.equal(mod.resolveLang('en', 'zh-CN'), 'en')

const savedNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
try {
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { language: 'zh-TW' } })
  globalThis.document = { documentElement: { lang: 'en-US' } }
  assert.equal(mod.resolveLang('auto'), 'en')
  document.documentElement.lang = ''
  assert.equal(mod.resolveLang('auto'), 'zh')
  delete globalThis.document
  delete globalThis.navigator
  assert.equal(mod.resolveLang('auto'), 'en')
} finally {
  delete globalThis.document
  if (savedNavigator) Object.defineProperty(globalThis, 'navigator', savedNavigator)
}

for (const [lang, all] of [['en', 'All'], ['zh', '全部']]) {
  const profiles = [{ id: 'default', label: 'default' }, { id: 'work', label: 'work' }]
  assert.deepEqual(mod.buildProfileOptions({ profiles: ['default'] }, 'all', lang), profiles.slice(0, 1))
  assert.deepEqual(mod.buildProfileOptions({ profiles: ['default', 'work'] }, 'all', lang), [{ id: 'all', label: all }, ...profiles])
}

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

function calendar(lang, metric) {
  return renderToStaticMarkup(React.createElement(mod.LanguageContext.Provider, { value: mod.messages[lang] },
    React.createElement(mod.UsageCalendar, { daily, metric })))
}

for (const lang of ['zh', 'en']) {
  const tokens = calendar(lang, 'tokens')
  const cost = calendar(lang, 'cost')
  for (const html of [tokens, cost]) {
    assert.match(html, /width:12px/)
    assert.match(html, /height:12px/)
    assert.match(html, /data-tip-delay="0"/)
    assert.doesNotMatch(html, /<table/)
    assert.match(html, lang === 'zh' ? />6月</ : />Jun</)
    if (lang === 'en') assert.doesNotMatch(html, /[\u4e00-\u9fff]/u)
  }
  if (lang === 'zh') {
    assert.match(tokens, /Token 活动/)
    assert.match(tokens, /共 12\.0k Token · 输入 12\.0k（缓存 3\.0k）· 输出 0 · 2 次调用/)
    assert.match(cost, /花费活动（实扣优先）/)
    assert.match(cost, /data-tip="2026-06-01 · 花费 \$7\.50（已核对实扣 0\/2 次） · 估算 \$12\.34/)
  } else {
    assert.match(tokens, /Token Activity/)
    assert.match(tokens, />Tokens</)
    assert.match(cost, />Cost</)
    assert.match(tokens, /data-tip="2026-06-01 · 12\.0k tokens · Input 12\.0k \(cached 3\.0k\) · Output 0 · 2 calls/)
    assert.match(cost, /Cost Activity \(actual-first\)/)
    assert.match(cost, /data-tip="2026-06-01 · Cost \$7\.50 \(0\/2 calls reconciled\) · Estimate \$12\.34/)
  }
}
console.log('Language resolution, profile selector and calendar: PASS (zh, en; zero CJK in English markup)')
