// Render the registered host surfaces, including tooltips and other accessibility text.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { loadPlugin, registerPlugin, renderToStaticMarkup, setFixture } from './fake-sdk.mjs'

const { default: plugin } = await loadPlugin()
const real = JSON.parse(fs.readFileSync(new URL('./data.json', import.meta.url), 'utf8'))
const realSid = process.env.UM_SID || real.session.session.id
assert.ok(realSid && realSid === real.session.session.id, 'UM_SID must identify the dumped session')

// Independent of the local dump, with English-only user data and populated detail tables.
function englishFixture() {
  const sid = 'sample-session'
  const model = 'sample/chat'
  const ts = 1780272000
  const call = { i: 1, ts, model, up: 'Sample', prompt: 1200, out: 200, cr: 600, cw: 100,
    uncached: 500, lat: 4, actual: 0.08, est: { input: 0.02, cache_read: 0.01, cache_write: 0.01, output: 0.03, total: 0.07 },
    est_src: 'endpoints:Sample', turn: 1, gen: 3, ttft: 1, overhead: 1 }
  const modelRow = { model, calls: 2, log_calls: 1, prompt: 1200, cr: 600, out: 200, tokens: 1400,
    lat: 4, est: 0.1, used: 0.11, actual: 0.08, actual_known: 1, aux_est: 0.02, sub_est: 0.01, unpriced: 0 }
  const day = { day: '2026-06-01', calls: 1, est: 0.07, used: 0.08, actual: 0.08, actual_known: 1,
    aux: 0.02, prompt: 1200, out: 200, cr: 600, models_used: { [model]: 0.08 } }
  const sessionRow = { id: sid, title: 'Sample chat', source: 'desktop', profile: 'default', last: ts,
    calls: 2, est: 0.1, used: 0.11, actual_known: 1, actual: 0.08, aux: 0.02, by_model: [modelRow] }
  const summary = { daily: [day], today: day, week: day, range: day, days: 30, profiles: ['default', 'work'],
    by_source: [{ source: 'desktop', sessions: 1, calls: 1, used: 0.11 }], by_model: [modelRow],
    top_sessions: [sessionRow], recent_sessions: [sessionRow], compressions: 1, log_start: ts, aux_total: 0.02 }
  const times = { wall: 12, model: 4, tools: 3, wait_user: 4, other: 1, calls: 1, tool_calls: 1 }
  return {
    session: {
      session: sessionRow, calls: [call], lineage: [sid, 'sample-segment'],
      segments: [{ id: sid }, { id: 'sample-segment', started_at: ts }],
      events: [{ kind: 'compress_done', ts, before: 10, after: 5, tokens: 800 }],
      totals: { ...modelRow, est: 0.07, actual_est_twin: 0.07, with_gen: 1, cw: 100, uncached: 500,
        est_input: 0.02, est_cache_read: 0.01, est_cache_write: 0.01, est_output: 0.03, no_cache: 0.12, cache_hit_pct: 50 },
      by_model: [modelRow], tasks: [{ task: 'title_generation', model, calls: 1, tokens: 20, est: 0.02 }],
      subagents: [{ id: 'worker', title: 'Research', model, calls: 1, tokens: 10, est: 0.01 }],
      aux_est_total: 0.02, sub_est_total: 0.01, log_covers_session: false
    },
    context: { turns: 1, messages: 2, roles: { user: 20, assistant: 40, reasoning: 5, tool_args: 10, tool_result: 30 },
      tools: [{ name: 'read_file', calls: 1, result_tokens: 30, arg_tokens: 10, live_tokens: 40 }],
      files: [{ path: 'sample.txt', read: 1, last: ts }] },
    breakdown: { context_used: 1200, context_max: 4000,
      categories: [{ id: 'system_prompt', label: 'System prompt', tokens: 400, color: 'blue' }],
      context_files: [{ path: 'sample.txt', label: 'Sample file', loaded: true, est_tokens: 40 }] },
    timing: { totals: times, calls: [call], turns: [{ ...times, i: 1, start: ts, kind: 'user', msg: 'Inspect the file',
        tool_serial: 3, top_tools: [['read_file', 3]] }],
      split: { timed: 1, with_gen: 1, ttft_p50: 1, ttft_p90: 1, ttft_max: 1, gen_tps: 100, overhead_p50: 1, overhead_p90: 1 },
      turn_wall: { avg: 12, max: 12 }, latency: { p50: 4, p90: 4, max: 4 }, background: { runs: 1, calls: 1, model: 2 },
      cache_misses: [{ ts, reason: 'idle', gap: 400, cw: 100, cost: 0.1, extra: 0.05, turn: 1 }],
      cache_miss_extra: 0.05, cache_ttl_evidence: { under_n: 5, under_miss_pct: 0, over_n: 2, over_miss_pct: 100 },
      tools: [{ name: 'read_file', calls: 1, total: 3, avg: 3, max: 3, errors: 0 }] },
    summary, year_summary: summary,
    account: { fetched: ts, fx: { usd_cny: 7.1, date: '2026-06-01', source: 'Sample' },
      openrouter: { key: { usage: 5, usage_daily: 1, usage_weekly: 2, usage_monthly: 4, limit: 10, limit_remaining: 5, limit_reset: 'weekly' },
        credits: { balance: 15, total: 20, usage: 5 } },
      deepseek: { ok: true, available: false, balances: [{ currency: 'CNY', total_balance: '0', topped_up_balance: '0', granted_balance: '0' }] } }
  }
}

const surfaceText = {
  en: { cost: 'Includes auxiliary tasks and subagents', context: 'Context trend', timing: 'Wait time breakdown',
    history: 'Recent sessions', account: 'Last checked', pane: 'Most expensive calls', chip: 'Session estimate and today' },
  zh: { cost: '含辅助任务与子代理', context: '上下文趋势', timing: '等待时间构成',
    history: '最近会话', account: '查询于', pane: '最贵的调用', chip: '本会话估算 · 今日合计' }
}
let failed = 0
function verify(label, run) {
  try {
    run()
  } catch (error) {
    failed++
    console.error(`${label}: ${error.message}`)
  }
}

function renderSurfaces(data, sid, lang, synthetic = false) {
  setFixture(data, sid)
  const prefs = { lang }
  const surfaces = registerPlugin(plugin, prefs)
  const suite = (synthetic ? 'synthetic' : 'real') + '/' + lang
  let passed = 0
  for (const [name, expected] of Object.entries(surfaceText[lang])) {
    verify(`${suite}/${name}`, () => {
      prefs.tab = name
      const surface = name === 'pane' || name === 'chip' ? surfaces[name] : surfaces.page
      const html = renderToStaticMarkup(surface.render())
      assert.ok(html.includes(expected), `Missing "${expected}"`)
      if (synthetic) {
        assert.ok(!/[\u4e00-\u9fff]/u.test(html), 'CJK text in English markup or attributes')
        if (name === 'history') assert.ok(html.includes('<span title="Estimate $0.100 · Reconciled charges'), 'Missing per-model tooltip')
      }
      passed++
    })
  }
  console.log(`${suite}: ${passed}/7 surfaces passed`)
}

const synthetic = englishFixture()
assert.doesNotMatch(JSON.stringify(synthetic), /[\u4e00-\u9fff]/u)
for (const lang of ['zh', 'en']) renderSurfaces(real, realSid, lang)
renderSurfaces(synthetic, synthetic.session.session.id, 'en', true)

for (const lang of ['zh', 'en']) {
  const en = lang === 'en'
  verify(`registration and fallback states/${lang}`, () => {
    const prefs = { lang, tab: 'cost' }
    const surfaces = registerPlugin(plugin, prefs)
    assert.equal(surfaces.nav.data.label, en ? 'Usage Meter' : '费用与上下文')
    assert.equal(surfaces.pane.title, en ? 'Usage' : '用量')
    assert.equal(surfaces.open.data.label, en ? 'Open Usage Meter' : '打开 费用与上下文')
    assert.equal(surfaces['reconcile-today'].data.label, en ? 'Usage Meter: Reconcile last 2d OpenRouter actuals' : '费用与上下文：核对近 2 天 OpenRouter 实扣')
    const check = (surface, expected) => {
      const html = renderToStaticMarkup(surface.render())
      assert.ok(html.includes(expected), `Missing "${expected}"`)
      if (en) assert.ok(!/[\u4e00-\u9fff]/u.test(html), 'CJK in English fallback state')
    }
    setFixture(synthetic, null)
    check(surfaces.page, en ? 'No focused chat' : '没有聚焦的对话')
    check(surfaces.pane, en ? 'Open a chat' : '打开一个对话')
    setFixture(synthetic, synthetic.session.session.id)
    try {
      process.env.UM_LOADING = 'session'
      check(surfaces.page, en ? 'Loading…' : '加载中…')
      process.env.UM_FAIL = 'session'
      check(surfaces.page, 'hermes plugins enable usage-meter')
      prefs.tab = 'timing'
      process.env.UM_FAIL = 'timing'
      check(surfaces.page, en ? 'Restart Hermes Desktop' : '重启 Hermes 桌面端')
    } finally {
      delete process.env.UM_LOADING
      delete process.env.UM_FAIL
    }
  })
}

console.log(`FAILED=${failed}`)
process.exitCode = failed ? 1 : 0
