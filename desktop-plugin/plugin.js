// usage-meter — 费用与上下文 (Hermes desktop half)
//
// Cost + context insight for the focused session, modelled on DeepSeek Harness's dsh-cost-meter /
// dsh-context. Data comes from this package's own backend (`dashboard/plugin_api.py`, mounted at
// /api/plugins/usage-meter) plus the gateway's `session.context_breakdown` RPC. Surfaces:
//   • status-bar chip   本会话估算 · 今日估算 → opens the page
//   • right pane "用量"  compact live view beside the chat
//   • page /usage-meter  本会话费用 · 上下文 · 最近会话/历史 · 余额
import {
  Button,
  Codicon,
  EmptyState,
  ErrorState,
  GlyphSpinner,
  host,
  PALETTE_AREA,
  PANES_AREA,
  queryClient,
  ROUTES_AREA,
  SegmentedControl,
  SIDEBAR_NAV_AREA,
  STATUSBAR_AREAS,
  Tip,
  useQuery,
  useValue
} from '@hermes/plugin-sdk'
import { createContext, createElement as h, Fragment, useContext, useEffect, useRef, useState, useSyncExternalStore } from 'react'

const ID = 'usage-meter'
const ROUTE = '/usage-meter'

// ── plugin-scoped doors, bound in register() ─────────────────────────────────────────────────
let rest = null
let store = null
const reconciled = new Set() // sids auto-reconciled once per load

function resolveLang(pref, detected) {
  if (pref === 'en' || pref === 'zh') return pref
  const language = detected ?? (
    (typeof document !== 'undefined' && document.documentElement?.lang) ||
    (typeof navigator !== 'undefined' && navigator.language) || ''
  )
  return /^zh/i.test(language) ? 'zh' : 'en'
}

function languagePreference() {
  const pref = store?.get('lang', 'auto')
  return pref === 'en' || pref === 'zh' ? pref : 'auto'
}

const currentMessages = () => messages[resolveLang(languagePreference())]
const languageListeners = new Set()
function subscribeLanguage(listener) {
  languageListeners.add(listener)
  return () => languageListeners.delete(listener)
}
function chooseLanguage(pref) {
  store?.set('lang', pref)
  for (const listener of languageListeners) listener()
}

function useLang() {
  const pref = useSyncExternalStore(subscribeLanguage, languagePreference, languagePreference)
  const [detected, setDetected] = useState(() => resolveLang('auto'))
  useEffect(() => {
    if (pref !== 'auto') return
    const update = () => setDetected(resolveLang('auto'))
    update()
    if (typeof document === 'undefined' || !document.documentElement || typeof MutationObserver === 'undefined') return
    const observer = new MutationObserver(update)
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['lang'] })
    return () => observer.disconnect()
  }, [pref])
  return { pref, lang: pref === 'auto' ? detected : pref }
}

// Each host surface is a separate React root. Share preferences across roots and
// pass one consistent message catalog to every component within each render.
function withLanguage(Content) {
  return function LanguageSurface() {
    const { lang, pref } = useLang()
    return h(LanguageContext.Provider, { value: messages[lang] }, h(Content, { pref }))
  }
}

// Every backend read is addressed at the FOCUSED chat's owner profile (`p=`): the desktop's shared
// backend may be launched as another profile, and `ctx.rest`'s ambient profile can lag tab focus.
const ownerProfile = () => host.state.focusedSessionProfile?.get?.() || ''

function api(path, opts = {}, profile = ownerProfile()) {
  if (!rest) return Promise.reject(new Error(currentMessages().unregistered))
  if (!profile) return rest(path, opts)
  if (opts.body && typeof opts.body === 'object') return rest(path, { ...opts, body: { p: profile, ...opts.body } })
  return rest(`${path}${path.includes('?') ? '&' : '?'}p=${encodeURIComponent(profile)}`, opts)
}

const QK = (...k) => [ID, ...k]
const invalidate = (...k) => queryClient.invalidateQueries({ queryKey: QK(...k) })
const useOwner = () => useValue(host.state.focusedSessionProfile) || ''

// ── formatting ───────────────────────────────────────────────────────────────────────────────
const isNum = v => typeof v === 'number' && Number.isFinite(v)

function usd(v, digits) {
  if (!isNum(v)) return '—'
  const a = Math.abs(v)
  const d = digits ?? (a >= 1 ? 2 : a >= 0.01 ? 3 : a > 0 ? 4 : 2)
  return '$' + v.toFixed(d)
}

function cny(v, fx) {
  if (!isNum(v) || !isNum(fx)) return null
  const y = v * fx
  return '≈¥' + y.toFixed(Math.abs(y) >= 100 ? 0 : 2)
}

function tok(n) {
  if (!isNum(n)) return '—'
  const a = Math.abs(n)
  if (a >= 1e9) return (n / 1e9).toFixed(2) + 'B'
  if (a >= 1e6) return (n / 1e6).toFixed(2) + 'M'
  if (a >= 1e3) return (n / 1e3).toFixed(1) + 'k'
  return String(Math.round(n))
}

const pctOf = (a, b) => (b ? (100 * a) / b : 0)
const pct = (v, d = 1) => (isNum(v) ? v.toFixed(d) + '%' : '—')
function dur(s) {
  if (!isNum(s)) return '—'
  if (s < 10) return s.toFixed(1) + 's'
  if (s < 60) return Math.round(s) + 's'
  if (s < 3600) return `${Math.floor(s / 60)}m${String(Math.round(s % 60)).padStart(2, '0')}s`
  return `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m`
}
const shortModel = m => (m || '').replace(/^[^/]+\//, '')
const tail = (s, n = 56) => (s && s.length > n ? '…' + s.slice(-n + 1) : s || '')

// ── palette (theme vars only) ────────────────────────────────────────────────────────────────
const C = {
  text: 'var(--ui-text-primary)',
  sub: 'var(--ui-text-secondary)',
  muted: 'var(--ui-text-tertiary)',
  faint: 'var(--ui-text-quaternary)',
  line: 'var(--ui-stroke-tertiary)',
  line2: 'var(--ui-stroke-secondary)',
  accent: 'var(--ui-accent)',
  input: 'var(--ui-orange)',
  cacheRead: 'var(--ui-cyan)',
  cacheWrite: 'var(--ui-purple)',
  output: 'var(--ui-green)',
  warn: 'var(--ui-yellow)',
  danger: 'var(--ui-red)'
}
const SERIES = ['var(--ui-blue)', 'var(--ui-purple)', 'var(--ui-orange)', 'var(--ui-green)', 'var(--ui-yellow)', 'var(--ui-cyan)', 'var(--ui-red)']
// Known gateway categories follow the UI language. Preserve labels for unknown categories.
const liveCats = (b, ui) => (b?.categories || []).filter(c => c.tokens > 0).map(c => ({ ...c, label: ui.categoryLabels[c.id] || c.label }))

const S = {
  page: { height: '100%', overflow: 'auto', boxSizing: 'border-box', padding: '16px 22px 48px', fontSize: 12, color: C.text },
  row: { display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'stretch' },
  card: {
    flex: '1 1 320px',
    minWidth: 0,
    border: `1px solid ${C.line}`,
    borderRadius: 8,
    padding: '12px 14px',
    background: 'color-mix(in srgb, var(--ui-text-primary) 2%, transparent)'
  },
  cardTitle: { fontSize: 12, fontWeight: 600, color: C.text },
  muted: { color: C.muted },
  small: { fontSize: 11, color: C.muted },
  num: { fontVariantNumeric: 'tabular-nums' },
  th: { textAlign: 'left', fontWeight: 500, color: C.muted, padding: '4px 8px', borderBottom: `1px solid ${C.line}`, whiteSpace: 'nowrap' },
  td: { padding: '4px 8px', borderBottom: `1px solid ${C.line}`, whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' },
  link: { cursor: 'pointer', color: C.text, textDecoration: 'underline', textDecorationColor: C.line2, textUnderlineOffset: 2 }
}

// ── data hooks ───────────────────────────────────────────────────────────────────────────────
// Query keys carry the owner profile so a tab switch to another profile's chat never shows cached
// numbers from the previous one.
function useSession(sid, profile) {
  const busy = useValue(host.state.busy)
  const owner = useOwner()
  const prof = profile || owner
  return useQuery({
    queryKey: QK('session', prof, sid),
    queryFn: () => api(`/session?sid=${encodeURIComponent(sid)}`, {}, prof),
    enabled: !!sid,
    refetchInterval: busy ? 10_000 : 45_000,
    staleTime: 3_000
  })
}

function useContextData(sid, enabled = true, profile) {
  const owner = useOwner()
  const prof = profile || owner
  return useQuery({
    queryKey: QK('context', prof, sid),
    queryFn: () => api(`/context?sid=${encodeURIComponent(sid)}`, {}, prof),
    enabled: !!sid && enabled,
    refetchInterval: 60_000,
    staleTime: 5_000
  })
}

function useBreakdown(enabled = true) {
  const runtimeId = useValue(host.state.focusedSessionId)
  return useQuery({
    queryKey: QK('breakdown', runtimeId),
    queryFn: () => host.request('session.context_breakdown', { session_id: runtimeId }),
    enabled: !!runtimeId && enabled,
    refetchInterval: 60_000,
    staleTime: 5_000,
    retry: false
  })
}

function useSummary(days, profile = 'all') {
  return useQuery({
    queryKey: QK('summary', profile, days),
    queryFn: () => api(`/summary?days=${days}`, {}, profile),
    refetchInterval: 120_000,
    staleTime: 15_000
  })
}

function useAccount() {
  const prof = useOwner()
  return useQuery({ queryKey: QK('account', prof), queryFn: () => api('/account', {}, prof), refetchInterval: 300_000, staleTime: 50_000 })
}

function useFx() {
  const q = useAccount()
  return q.data?.fx?.usd_cny ?? null
}

function useTiming(sid, profile) {
  const busy = useValue(host.state.busy)
  const owner = useOwner()
  const prof = profile || owner
  return useQuery({
    queryKey: QK('timing', prof, sid),
    queryFn: () => api(`/timing?sid=${encodeURIComponent(sid)}`, {}, prof),
    enabled: !!sid,
    refetchInterval: busy ? 10_000 : 60_000,
    staleTime: 3_000,
    retry: false
  })
}

// Fill in OpenRouter actual costs once per session per load (lookups are free and read-only).
function useAutoReconcile(sid, data, profile) {
  const owner = useOwner()
  const prof = profile || owner
  useEffect(() => {
    const mark = `${prof}:${sid}`
    if (!sid || !data || reconciled.has(mark)) return
    const t = data.totals || {}
    if (!t.with_gen || t.actual_known >= t.with_gen) return
    reconciled.add(mark)
    api('/reconcile', { method: 'POST', body: { sid, limit: 600 }, timeoutMs: 120_000 }, prof)
      .then(r => r && r.fetched && invalidate('session'))
      .catch(() => {})
  }, [sid, data, prof])
}

// ── primitives ───────────────────────────────────────────────────────────────────────────────
function Card({ title, right, children, style }) {
  return h(
    'section',
    { style: { ...S.card, ...style } },
    (title || right) &&
      h(
        'div',
        { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: 10 } },
        h('div', { style: S.cardTitle }, title),
        right && h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, ...S.small } }, right)
      ),
    children
  )
}

function Kpi({ label, value, sub, tip, tone }) {
  const body = h(
    'div',
    { style: { flex: '1 1 140px', minWidth: 120, padding: '2px 14px 2px 0' } },
    h('div', { style: S.small }, label),
    h('div', { style: { fontSize: 22, lineHeight: '30px', fontWeight: 500, color: tone || C.text, ...S.num } }, value),
    sub && h('div', { style: { ...S.small, lineHeight: '15px' } }, sub)
  )
  return tip ? h(Tip, { label: tip }, body) : body
}

function KpiRow({ children }) {
  return h(
    'div',
    { style: { display: 'flex', flexWrap: 'wrap', gap: 4, padding: '10px 0 12px', borderBottom: `1px solid ${C.line}`, marginBottom: 12 } },
    children
  )
}

function Dot({ color, size = 8 }) {
  return h('span', { style: { display: 'inline-block', width: size, height: size, borderRadius: 2, background: color, flex: 'none' } })
}

function HBar({ parts, total, height = 8, style }) {
  const sum = total || parts.reduce((a, p) => a + (p.value || 0), 0) || 1
  return h(
    'div',
    { style: { display: 'flex', height, borderRadius: height, overflow: 'hidden', background: C.line, ...style } },
    parts.map((p, i) =>
      h('span', {
        key: p.key || i,
        title: p.title || `${p.label} ${p.fmt ? p.fmt(p.value) : p.value}`,
        style: { width: `${Math.max(0, (100 * (p.value || 0)) / sum)}%`, background: p.color, minWidth: p.value ? 1 : 0 }
      })
    )
  )
}

function Donut({ parts, size = 132, thick = 16, center, sub }) {
  const total = parts.reduce((a, p) => a + Math.max(0, p.value || 0), 0)
  const r = (size - thick) / 2
  const circ = 2 * Math.PI * r
  let acc = 0
  return h(
    'div',
    { style: { position: 'relative', width: size, height: size, flex: 'none' } },
    h(
      'svg',
      { width: size, height: size, viewBox: `0 0 ${size} ${size}`, style: { transform: 'rotate(-90deg)' } },
      h('circle', { cx: size / 2, cy: size / 2, r, fill: 'none', stroke: C.line, strokeWidth: thick }),
      total > 0 &&
        parts.map((p, i) => {
          const len = (Math.max(0, p.value || 0) / total) * circ
          const gap = parts.length > 1 && len > 2 ? 1.5 : 0
          const el = h('circle', {
            key: p.key || i,
            cx: size / 2,
            cy: size / 2,
            r,
            fill: 'none',
            stroke: p.color,
            strokeWidth: thick,
            strokeDasharray: `${Math.max(0, len - gap)} ${circ}`,
            strokeDashoffset: -acc
          })
          acc += len
          return el
        })
    ),
    h(
      'div',
      { style: { position: 'absolute', inset: 0, display: 'grid', placeItems: 'center', textAlign: 'center' } },
      h('div', null, h('div', { style: { fontSize: 15, fontWeight: 600, ...S.num } }, center), sub && h('div', { style: S.small }, sub))
    )
  )
}

function Legend({ parts, fmt, total }) {
  const sum = total || parts.reduce((a, p) => a + (p.value || 0), 0)
  return h(
    'div',
    { style: { display: 'grid', gridTemplateColumns: 'auto 1fr auto auto', columnGap: 10, rowGap: 6, alignItems: 'center', minWidth: 0 } },
    parts.map(p =>
      h(
        Fragment,
        { key: p.key || p.label },
        h(Dot, { color: p.color }),
        h('span', { style: { color: C.sub, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, p.label),
        h('span', { style: { ...S.num, textAlign: 'right' } }, fmt ? fmt(p.value) : p.value),
        h('span', { style: { ...S.num, ...S.small, textAlign: 'right', minWidth: 44 } }, pct(pctOf(p.value || 0, sum)))
      )
    )
  )
}

// Vertical stacked bars, one per item; hover shows `detail(item)` in the strip below.
function Bars({ items, segments, height = 150, detail, markers, selected, onSelect, maxValue, minBar = 3, maxBar = 22, emptyText }) {
  const ui = useContext(LanguageContext)
  const [hover, setHover] = useState(null)
  const max = maxValue || Math.max(1, ...items.map(it => segments(it).reduce((a, s) => a + Math.max(0, s.value), 0)))
  if (!items.length) return h('div', { style: { ...S.small, padding: '24px 0', textAlign: 'center' } }, emptyText || ui.noData)
  const shown = hover ?? selected
  return h(
    'div',
    null,
    h(
      'div',
      {
        style: { display: 'flex', alignItems: 'flex-end', gap: 1, height, overflowX: 'auto', overflowY: 'hidden', paddingBottom: 2, borderBottom: `1px solid ${C.line}` },
        onMouseLeave: () => setHover(null)
      },
      items.map((it, i) => {
        const segs = segments(it)
        const mark = markers && markers(it, i)
        return h(
          'div',
          {
            key: i,
            onMouseEnter: () => setHover(i),
            onClick: onSelect ? () => onSelect(i) : undefined,
            style: {
              flex: `1 0 ${minBar}px`,
              maxWidth: maxBar,
              height: '100%',
              display: 'flex',
              flexDirection: 'column-reverse',
              cursor: onSelect ? 'pointer' : 'default',
              borderLeft: mark ? `2px dashed ${mark.color || C.warn}` : 'none',
              opacity: shown == null || shown === i ? 1 : 0.55,
              position: 'relative'
            },
            title: mark?.label
          },
          segs.map((s, j) =>
            h('div', { key: j, style: { height: `${(100 * Math.max(0, s.value)) / max}%`, background: s.color, minHeight: s.value > 0 ? 1 : 0 } })
          )
        )
      })
    ),
    h(
      'div',
      { style: { ...S.small, minHeight: 32, paddingTop: 6, lineHeight: '16px', color: shown == null ? C.faint : C.sub } },
      shown == null ? ui.hoverBars + (onSelect ? ui.clickToPin : '') : detail(items[shown], shown)
    )
  )
}

function Table({ columns, rows, empty, maxHeight }) {
  const ui = useContext(LanguageContext)
  if (!rows.length) return h('div', { style: { ...S.small, padding: '12px 0' } }, empty ?? ui.noData)
  return h(
    'div',
    { style: { overflow: 'auto', maxHeight } },
    h(
      'table',
      { style: { borderCollapse: 'collapse', width: '100%', fontSize: 12 } },
      h('thead', null, h('tr', null, columns.map(c => h('th', { key: c.key, style: { ...S.th, textAlign: c.align || 'left' } }, c.label)))),
      h(
        'tbody',
        null,
        rows.map((r, i) =>
          h(
            'tr',
            { key: r.key ?? i, onClick: r.onClick, style: { cursor: r.onClick ? 'pointer' : 'default' } },
            columns.map(c =>
              h(
                'td',
                { key: c.key, title: c.title ? c.title(r) : undefined, style: { ...S.td, textAlign: c.align || 'left', ...(c.style || {}) } },
                c.render ? c.render(r) : r[c.key]
              )
            )
          )
        )
      )
    )
  )
}

function Details({ summary, children, open }) {
  return h(
    'details',
    { open, style: { marginTop: 12, border: `1px solid ${C.line}`, borderRadius: 8, padding: '8px 14px' } },
    h('summary', { style: { cursor: 'pointer', color: C.sub, fontWeight: 500, padding: '2px 0' } }, summary),
    h('div', { style: { paddingTop: 8 } }, children)
  )
}

function Note({ children }) {
  return h('div', { style: { ...S.small, color: C.faint, lineHeight: '17px', marginTop: 12 } }, children)
}

function Loading({ text }) {
  const ui = useContext(LanguageContext)
  return h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, padding: 24, ...S.small } }, h(GlyphSpinner, null), text ?? ui.loading)
}

function Failure({ error }) {
  const ui = useContext(LanguageContext)
  const msg = String(error?.message || error || '')
  const unmounted = /404|not found/i.test(msg)
  return h(ErrorState, {
    title: unmounted ? ui.backendDisabled : ui.readFailed,
    description: unmounted
      ? ui.enableBackend
      : msg.slice(0, 300)
  })
}

// ── derived ──────────────────────────────────────────────────────────────────────────────────
const callCost = c => (isNum(c.actual) ? c.actual : c.est?.total ?? 0)
// History figures prefer the reconciled OpenRouter charge; only un-reconciled calls fall back to
// the estimate. `used` is added by the backend; `est` stays available for the tooltip.
const rangeCost = t => (isNum(t?.used) ? t.used : t?.est || 0)
const dayModels = d => d?.models_used || d?.models || {}
const modelCostLabel = (r, ui) => {
  const logCalls = isNum(r.log_calls) ? r.log_calls : r.calls || 0
  const hasDbEstimate = (r.aux_est || 0) > 0 || (r.sub_est || 0) > 0
  return logCalls > 0 && r.unpriced >= logCalls && !r.actual_known && !hasDbEstimate ? ui.unpriced : usd(rangeCost(r))
}
const modelTip = (r, ui) => [
  ui.estimatedAmount(usd(r.est)),
  r.actual_known ? ui.reconciledLogCalls(usd(r.actual), r.actual_known, r.log_calls ?? r.calls) : null,
  r.aux_est ? ui.auxEstimate(usd(r.aux_est)) : null,
  r.sub_est ? ui.subEstimate(usd(r.sub_est)) : null,
  r.unpriced ? ui.unpricedCalls(r.unpriced) : null
].filter(Boolean).join(' · ')
const sessionCostTip = (r, ui) => [
  ui.estimatedAmount(usd(r.est)),
  r.actual_known ? ui.reconciledAmount(usd(r.actual), r.actual_known) : null,
  r.aux ? ui.includesAuxEstimate(usd(r.aux)) : null
].filter(Boolean).join(' · ')

function sessionHeadline(d) {
  const t = d.totals || {}
  return {
    est: (t.est || 0) + (d.aux_est_total || 0) + (d.sub_est_total || 0),
    loop: t.est || 0,
    aux: d.aux_est_total || 0,
    sub: d.sub_est_total || 0
  }
}

function callDetail(c, ui) {
  if (!c) return ''
  const est = c.est?.total
  return [
    `#${c.i} · ${ui.clock(c.ts)} · ${shortModel(c.model)}${c.up ? ' · ' + c.up : ''}`,
    ui.callTokens(tok(c.prompt), tok(c.cr), tok(c.cw), tok(c.uncached), tok(c.out), c.lat),
    ui.estimatedAmount(usd(est)) +
      (c.est_src ? ui.endpointRate(String(c.est_src).replace('endpoints:', '')) : '') +
      (isNum(c.actual) ? ui.actualSuffix(usd(c.actual)) : '')
  ].join(ui.detailSeparator)
}

// ── tab: 本会话费用 ──────────────────────────────────────────────────────────────────────────
function CostTab({ sid, profile }) {
  const ui = useContext(LanguageContext)
  const q = useSession(sid, profile)
  const fx = useFx()
  const [pinned, setPinned] = useState(null)
  useAutoReconcile(sid, q.data, profile)
  if (q.isLoading) return h(Loading)
  if (q.error) return h(Failure, { error: q.error })
  const d = q.data
  const t = d.totals
  const head = sessionHeadline(d)
  const parts = ui.costParts.map(p => ({ ...p, value: t[`est_${p.key}`] || 0 }))
  const saved = (t.no_cache || 0) - (t.est || 0)
  const drift = t.actual_known ? pctOf(t.actual - t.actual_est_twin, t.actual_est_twin) : null
  const calls = d.calls
  const tasks = [
    ...d.tasks.map(x => ({ key: 'task:' + x.task + x.model, name: ui.taskLabels[x.task] || x.task, model: x.model, calls: x.calls, tokens: x.tokens, est: x.est })),
    ...d.subagents.map(s => ({ key: 'sub:' + s.id, name: ui.subagentPrefix + (s.title || s.id), model: s.model, calls: s.calls, tokens: s.tokens, est: s.est }))
  ]
  return h(
    Fragment,
    null,
    h(
      KpiRow,
      null,
      h(Kpi, {
        label: ui.estimatedCost,
        value: usd(head.est),
        sub: [cny(head.est, fx), head.aux || head.sub ? ui.auxAndSub(usd(head.aux), usd(head.sub)) : null].filter(Boolean).join(' · '),
        tip: ui.estimateTip
      }),
      h(Kpi, {
        label: ui.actualOpenRouter,
        value: t.actual_known ? usd(t.actual) : '—',
        sub: t.with_gen
          ? ui.reconciledCalls(t.actual_known, t.with_gen, isNum(drift) ? ui.estimateDifference(Math.abs(drift) < 0.05 ? '0.0%' : (drift >= 0 ? '+' : '') + drift.toFixed(1) + '%') : '')
          : ui.noRouterCalls,
        tip: ui.actualTip
      }),
      h(Kpi, { label: ui.callCount, value: String(t.calls), sub: t.calls ? ui.averageSeconds((t.lat / t.calls).toFixed(1)) : null }),
      h(Kpi, { label: ui.tokenUsage, value: tok(t.prompt + t.out), sub: ui.inputOutput(tok(t.prompt), tok(t.out)) }),
      h(Kpi, {
        label: ui.cacheHitRate,
        value: pct(t.cache_hit_pct),
        sub: saved > 0 ? ui.cacheSavings(usd(saved)) : null,
        tip: ui.cacheHitTip
      })
    ),
    h(
      'div',
      { style: S.row },
      h(
        Card,
        { title: ui.costBreakdown, style: { flex: '1 1 300px' } },
        h(
          'div',
          { style: { display: 'flex', gap: 18, alignItems: 'center' } },
          h(Donut, { parts, center: usd(t.est), sub: ui.mainEstimate }),
          h('div', { style: { flex: 1, minWidth: 0 } }, h(Legend, { parts, fmt: usd }))
        ),
        h(
          'div',
          { style: { marginTop: 14 } },
          h('div', { style: { ...S.small, marginBottom: 4 } }, ui.tokenBreakdown(tok(t.prompt))),
          h(HBar, {
            parts: [
              { label: ui.cacheRead, value: t.cr, color: C.cacheRead, fmt: tok },
              { label: ui.cacheWrite, value: t.cw, color: C.cacheWrite, fmt: tok },
              { label: ui.uncachedInput, value: t.uncached, color: C.input, fmt: tok },
              { label: ui.output, value: t.out, color: C.output, fmt: tok }
            ]
          })
        )
      ),
      h(
        Card,
        { title: ui.costPerCall, right: calls.length ? ui.callsAndMax(calls.length, usd(Math.max(...calls.map(callCost)))) : null, style: { flex: '2 1 420px' } },
        h(Bars, {
          items: calls,
          segments: c => ui.costParts.map(p => ({ value: c.est ? c.est[p.key] : callCost(c), color: p.color })),
          detail: c => callDetail(c, ui),
          selected: pinned,
          onSelect: i => setPinned(pinned === i ? null : i),
          markers: (c, i) => (i > 0 && calls[i - 1].model !== c.model ? { label: ui.switchTo(c.model), color: C.accent } : null)
        })
      )
    ),
    Array.isArray(d.by_model)
      ? h(
          Card,
          {
            title: ui.modelsActualFirst,
            style: { marginTop: 12 },
            right: ui.modelTotal(usd(d.by_model.reduce((sum, m) => sum + rangeCost(m), 0)))
          },
          h(Table, {
            columns: [
              { key: 'model', label: ui.model, render: r => h('span', { title: r.model }, shortModel(r.model)) },
              { key: 'calls', label: ui.calls, align: 'right' },
              { key: 'tokens', label: ui.tokens, align: 'right', render: r => tok(r.tokens) },
              { key: 'used', label: ui.cost, align: 'right', render: r => modelCostLabel(r, ui), title: r => modelTip(r, ui) },
              { key: 'share', label: ui.share, align: 'right', render: r => pct(pctOf(rangeCost(r), d.by_model.reduce((sum, m) => sum + rangeCost(m), 0))) }
            ],
            rows: d.by_model.map(m => ({ ...m, key: m.model }))
          })
        )
      : null,
    h(
      Card,
      { title: ui.taskBreakdown, style: { marginTop: 12 } },
      h(Table, {
        columns: [
          { key: 'name', label: ui.source, render: r => h('span', { title: r.name }, tail(r.name, 48)) },
          { key: 'model', label: ui.model, render: r => shortModel(r.model) },
          { key: 'calls', label: ui.calls, align: 'right' },
          { key: 'tokens', label: ui.tokens, align: 'right', render: r => tok(r.tokens) },
          { key: 'est', label: ui.estimate, align: 'right', render: r => usd(r.est) },
          { key: 'share', label: ui.share, align: 'right', render: r => pct(pctOf(r.est, head.est)) }
        ],
        rows: tasks
      })
    ),
    h(
      Details,
      { summary: ui.callDetails(calls.length) },
      h(Table, {
        maxHeight: 420,
        columns: [
          { key: 'i', label: '#', align: 'right' },
          { key: 'ts', label: ui.time, render: r => ui.clock(r.ts) },
          { key: 'model', label: ui.model, render: r => shortModel(r.model) },
          { key: 'up', label: ui.upstream, render: r => tail(r.up || '', 22), title: r => r.up || '' },
          { key: 'prompt', label: ui.input, align: 'right', render: r => tok(r.prompt) },
          { key: 'cr', label: ui.readCache, align: 'right', render: r => tok(r.cr) },
          { key: 'cw', label: ui.writeCache, align: 'right', render: r => tok(r.cw) },
          { key: 'uncached', label: ui.uncached, align: 'right', render: r => tok(r.uncached) },
          { key: 'out', label: ui.output, align: 'right', render: r => tok(r.out) },
          { key: 'lat', label: ui.latency, align: 'right', render: r => r.lat + 's' },
          { key: 'est', label: ui.estimate, align: 'right', title: r => r.est_src || '', render: r => usd(r.est?.total) },
          { key: 'actual', label: ui.actual, align: 'right', render: r => usd(r.actual) }
        ],
        rows: [...calls].reverse().map(c => ({ ...c, key: c.i }))
      })
    ),
    h(
      Note,
      null,
      ui.estimateNote +
        (d.log_covers_session ? '' : ui.logCoverage) +
        (d.lineage.length > 1 ? ui.mergedSegments(d.lineage.length - 1, d.lineage.length) : '')
    )
  )
}

// ── tab: 上下文 ──────────────────────────────────────────────────────────────────────────────
function CurrentContext({ sid, calls }) {
  const ui = useContext(LanguageContext)
  const focused = useValue(host.state.focusedStoredSessionId)
  const isFocused = focused === sid
  const bq = useBreakdown(isFocused)
  const usage = useValue(host.state.focusedUsage)
  const b = isFocused ? bq.data : null
  const cats = liveCats(b, ui)
  const last = calls[calls.length - 1]
  const used = b?.context_used || (isFocused ? usage?.context_used : null) || last?.prompt || 0
  const max = b?.context_max || (isFocused ? usage?.context_max : null) || 0
  const occ = max ? pctOf(used, max) : null
  return h(
    Card,
    {
      title: ui.currentContext,
      right: max ? `${b?.context_estimated ? '≈' : ''}${tok(used)} / ${tok(max)} · ${pct(occ)}` : last ? ui.latestRequest(tok(last.prompt)) : null
    },
    max ? h(HBar, { height: 10, total: max, parts: cats.length ? cats.map(c => ({ key: c.id, label: c.label, value: c.tokens, color: c.color, fmt: tok })) : [{ label: ui.used, value: used, color: C.accent, fmt: tok }] }) : null,
    cats.length
      ? h('div', { style: { marginTop: 12 } }, h(Legend, { parts: cats.map(c => ({ key: c.id, label: c.label, value: c.tokens, color: c.color })), fmt: v => '≈' + tok(v) }))
      : h('div', { style: { ...S.small, marginTop: 10 } }, isFocused ? (bq.isLoading ? ui.loadingBreakdown : ui.agentPending) : ui.focusForBreakdown),
    b?.context_files?.length
      ? h(
          'div',
          { style: { marginTop: 12 } },
          h('div', { style: { ...S.small, marginBottom: 4 } }, ui.contextFiles),
          b.context_files.map(f =>
            h(
              'div',
              { key: f.path, style: { display: 'flex', justifyContent: 'space-between', gap: 8, padding: '2px 0', color: f.loaded ? C.sub : C.faint } },
              h('span', { title: f.path, style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, `${f.label} · ${tail(f.path, 40)}`),
              h('span', { style: S.num }, f.loaded ? '≈' + tok(f.est_tokens) : f.status)
            )
          )
        )
      : null
  )
}

function ContextTab({ sid, profile }) {
  const ui = useContext(LanguageContext)
  const q = useSession(sid, profile)
  const cq = useContextData(sid, true, profile)
  const [mode, setMode] = useState('total')
  const [pinned, setPinned] = useState(null)
  const [filter, setFilter] = useState('')
  if (q.isLoading) return h(Loading)
  if (q.error) return h(Failure, { error: q.error })
  const d = q.data
  const calls = d.calls
  const compressAt = new Map()
  for (const e of d.events.filter(e => e.kind === 'compress_done')) {
    const idx = calls.findIndex(c => c.ts >= e.ts)
    if (idx >= 0) compressAt.set(idx, e)
  }
  const peak = Math.max(0, ...calls.map(c => c.prompt))
  const series = calls.map((c, i) => ({ ...c, delta: i ? c.prompt - calls[i - 1].prompt : c.prompt }))
  const ctx = cq.data
  const roles = ctx?.roles
  const roleParts = roles
    ? [
        { key: 'user', label: ui.userMessages, value: roles.user, color: 'var(--ui-blue)' },
        { key: 'assistant', label: ui.assistantText, value: roles.assistant, color: C.output },
        { key: 'reasoning', label: ui.reasoning, value: roles.reasoning, color: C.warn },
        { key: 'tool_args', label: ui.toolArguments, value: roles.tool_args, color: C.cacheWrite },
        { key: 'tool_result', label: ui.toolResults, value: roles.tool_result, color: C.input }
      ]
    : []
  const events = [
    ...d.events.filter(e => e.kind === 'compress_done').map(e => ({ ts: e.ts, kind: ui.compressed, text: ui.compressionDetail(e.before, e.after, tok(e.tokens)), sid: e.sid })),
    ...calls.filter((c, i) => i > 0 && calls[i - 1].model !== c.model).map(c => ({ ts: c.ts, kind: ui.modelSwitch, text: ui.callNumber(shortModel(c.model), c.i) })),
    ...d.segments.slice(1).map(s => ({ ts: s.started_at, kind: ui.newSegment, text: ui.continuedAs(s.id) }))
  ].sort((a, b) => a.ts - b.ts)
  const files = (ctx?.files || []).filter(f => !filter || f.path.toLowerCase().includes(filter.toLowerCase()))
  const toolsTotal = (ctx?.tools || []).reduce((a, x) => a + x.result_tokens + x.arg_tokens, 0)
  return h(
    Fragment,
    null,
    h(
      'div',
      { style: { ...S.row, marginTop: 4 } },
      h(CurrentContext, { sid, calls }),
      h(
        Card,
        { title: ui.windowMessages, right: roles ? `≈${tok(roleParts.reduce((a, p) => a + p.value, 0))}` : null },
        roles
          ? h(Fragment, null, h(HBar, { height: 10, parts: roleParts.map(p => ({ ...p, fmt: tok })) }), h('div', { style: { marginTop: 12 } }, h(Legend, { parts: roleParts, fmt: v => '≈' + tok(v) })))
          : cq.error
            ? h(Failure, { error: cq.error })
            : h(Loading),
        ctx && h(Note, null, ui.windowNote(ctx.turns, ctx.messages))
      )
    ),
    h(
      Card,
      {
        title: ui.contextTrend,
        style: { marginTop: 12 },
        right: h(
          Fragment,
          null,
          ui.peak(tok(peak)),
          h(SegmentedControl, {
            options: [
              { id: 'total', label: ui.totalMode },
              { id: 'delta', label: ui.deltaMode }
            ],
            value: mode,
            onChange: setMode
          })
        )
      },
      mode === 'total'
        ? h(Bars, {
            items: series,
            height: 170,
            selected: pinned,
            onSelect: i => setPinned(pinned === i ? null : i),
            segments: c => [
              { value: c.cr, color: C.cacheRead },
              { value: c.cw, color: C.cacheWrite },
              { value: c.uncached, color: C.input }
            ],
            markers: (c, i) => (compressAt.has(i) ? { label: ui.compressionMarker, color: C.warn } : i > 0 && series[i - 1].model !== c.model ? { label: ui.modelSwitch, color: C.accent } : null),
            detail: c => callDetail(c, ui) + ui.changeSinceLast(c.delta >= 0 ? '+' : '', tok(c.delta))
          })
        : h(Bars, {
            items: series,
            height: 170,
            selected: pinned,
            onSelect: i => setPinned(pinned === i ? null : i),
            segments: c => [{ value: Math.abs(c.delta), color: c.delta >= 0 ? C.input : C.output }],
            markers: (c, i) => (compressAt.has(i) ? { label: ui.compressionMarker, color: C.warn } : null),
            detail: c => ui.deltaDetail(c.i, ui.clock(c.ts), tok(c.prompt), c.delta >= 0 ? '+' : '', tok(c.delta))
          }),
      h(
        'div',
        { style: { display: 'flex', gap: 14, flexWrap: 'wrap', ...S.small } },
        mode === 'total'
          ? [
              [ui.cacheRead, C.cacheRead],
              [ui.cacheWrite, C.cacheWrite],
              [ui.uncachedInput, C.input],
              [ui.contextMarkers, C.warn]
            ].map(([l, c]) => h('span', { key: l, style: { display: 'inline-flex', alignItems: 'center', gap: 5 } }, h(Dot, { color: c }), l))
          : null
      )
    ),
    h(
      'div',
      { style: { ...S.row, marginTop: 12 } },
      h(
        Card,
        { title: ui.contextEvents, right: ui.eventCount(events.length) },
        h(Table, {
          maxHeight: 260,
          empty: ui.noContextEvents,
          columns: [
            { key: 'ts', label: ui.time, render: r => ui.stamp(r.ts) },
            { key: 'kind', label: ui.type },
            { key: 'text', label: ui.description, style: { whiteSpace: 'normal' } }
          ],
          rows: events
        })
      ),
      h(
        Card,
        { title: ui.toolCalls, right: ctx ? ui.toolFootprint(tok(toolsTotal)) : null },
        ctx
          ? h(Table, {
              maxHeight: 260,
              columns: [
                { key: 'name', label: ui.tool },
                { key: 'calls', label: ui.count, align: 'right' },
                { key: 'result_tokens', label: ui.resultApprox, align: 'right', render: r => tok(r.result_tokens) },
                { key: 'arg_tokens', label: ui.argumentsApprox, align: 'right', render: r => tok(r.arg_tokens) },
                { key: 'live_tokens', label: ui.inWindowApprox, align: 'right', render: r => tok(r.live_tokens) },
                { key: 'share', label: ui.share, align: 'right', render: r => pct(pctOf(r.result_tokens + r.arg_tokens, toolsTotal)) }
              ],
              rows: ctx.tools.map(x => ({ ...x, key: x.name }))
            })
          : h(Loading)
      )
    ),
    h(
      Card,
      {
        title: ui.fileActivity,
        style: { marginTop: 12 },
        right: h('input', {
          value: filter,
          placeholder: ui.filterPath,
          onChange: e => setFilter(e.target.value),
          style: { width: 180, fontSize: 11, padding: '3px 6px', borderRadius: 4, border: `1px solid ${C.line2}`, background: 'transparent', color: C.text, outline: 'none' }
        })
      },
      ctx
        ? h(Table, {
            maxHeight: 320,
            empty: ui.noFiles,
            columns: [
              { key: 'path', label: ui.path, render: r => tail(r.path, 70), title: r => r.path },
              { key: 'read', label: ui.reads, align: 'right', render: r => r.read || '' },
              { key: 'write', label: ui.writes, align: 'right', render: r => r.write || '' },
              { key: 'edit', label: ui.edits, align: 'right', render: r => r.edit || '' },
              { key: 'search', label: ui.searches, align: 'right', render: r => r.search || '' },
              { key: 'view', label: ui.imageViews, align: 'right', render: r => r.view || '' },
              { key: 'last', label: ui.lastActive, render: r => ui.stamp(r.last) }
            ],
            rows: files.map(f => ({ ...f, key: f.path }))
          })
        : h(Loading)
    )
  )
}

// ── tab: 耗时（等待时间） ────────────────────────────────────────────────────────────────────
const SPLIT = { ttft: 'var(--ui-purple)', gen: 'var(--ui-blue)', overhead: 'var(--ui-cyan)', unknown: 'color-mix(in srgb, var(--ui-blue) 45%, transparent)' }

function TimingUnavailable({ error }) {
  const ui = useContext(LanguageContext)
  const msg = String(error?.message || error || '')
  if (/404|not found|unknown op/i.test(msg))
    return h(ErrorState, {
      title: ui.timingRestart,
      description: ui.timingRestartHelp
    })
  return h(Failure, { error })
}

function TurnRow({ t, max }) {
  const ui = useContext(LanguageContext)
  const label = `#${t.i} ${ui.stamp(t.start)}${ui.kindLabels[t.kind] ? ' · ' + ui.kindLabels[t.kind] : ''}`
  const tip = [
    ui.turnSummary(label, t.msg),
    ui.turnTimes(dur(t.wall), t.ongoing ? ui.ongoing : '', dur(t.model), dur(t.tools), dur(t.wait_user), dur(t.other)),
    ui.turnCalls(t.calls, t.tool_calls, dur(t.tool_serial)) +
      (t.top_tools?.length ? ui.slowestTools + t.top_tools.map(([n, s]) => `${n} ${dur(s)}`).join(' / ') : '')
  ].join('\n')
  return h(
    'div',
    { title: tip, style: { display: 'grid', gridTemplateColumns: 'minmax(160px, 34%) 1fr 72px', gap: 10, alignItems: 'center', padding: '4px 0' } },
    h(
      'div',
      { style: { minWidth: 0 } },
      h('div', { style: { ...S.small, color: C.sub } }, label),
      h('div', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, t.msg || '—')
    ),
    h(
      'div',
      { style: { display: 'flex', alignItems: 'center' } },
      h(HBar, { height: 10, total: t.wall || 1, parts: ui.timeParts.map(p => ({ ...p, value: t[p.key], fmt: dur })), style: { width: `${Math.max(2, (100 * t.wall) / max)}%`, background: 'transparent' } })
    ),
    h('div', { style: { textAlign: 'right', ...S.num, color: t.ongoing ? C.accent : C.text } }, t.ongoing ? `${dur(t.wall)}…` : dur(t.wall))
  )
}


// Idle time isn't free: once the prompt cache expires, the next call re-writes the whole context.
function CacheMissCard({ d }) {
  const ui = useContext(LanguageContext)
  const misses = d.cache_misses
  if (!misses) return null // older backend build without the field
  const ev = d.cache_ttl_evidence || {}
  const idle = misses.filter(m => m.reason === 'idle')
  const ratios = misses.filter(m => isNum(m.cost) && isNum(m.extra) && m.cost > m.extra).map(m => m.cost / (m.cost - m.extra))
  const ratio = ratios.length ? Math.max(...ratios) : null
  const evidence =
    isNum(ev.under_miss_pct) && isNum(ev.over_miss_pct)
      ? ui.ttlEvidence(ev.under_n, ev.under_miss_pct.toFixed(1), ev.over_n, ev.over_miss_pct.toFixed(1))
      : ''
  return h(
    Card,
    {
      title: ui.cacheRebuilds,
      style: { marginTop: 12 },
      right: misses.length ? ui.rebuildCount(misses.length, usd(d.cache_miss_extra)) : ui.noneThisSession
    },
    misses.length
      ? h(Table, {
          maxHeight: 240,
          columns: [
            { key: 'ts', label: ui.time, render: r => ui.stamp(r.ts) },
            { key: 'gap', label: ui.timeSinceRequest, align: 'right', render: r => dur(r.gap) },
            { key: 'reason', label: ui.reason, render: r => ui.missReasons[r.reason] || r.reason },
            { key: 'cw', label: ui.cacheRewritten, align: 'right', render: r => tok(r.cw) },
            { key: 'cost', label: ui.callCost, align: 'right', render: r => usd(r.cost) },
            { key: 'extra', label: ui.extraCost, align: 'right', render: r => usd(r.extra) },
            { key: 'turn', label: ui.turn, align: 'right', render: r => (r.turn ? `#${r.turn}` : ui.background) }
          ],
          rows: misses.map((m, i) => ({ ...m, key: i }))
        })
      : null,
    h(
      Note,
      null,
      ui.cacheExpiry +
        (isNum(ratio) ? ui.worstRebuild(ratio.toFixed(0)) : ui.period) +
        (idle.length ? ui.idleRebuilds(idle.length) : '') +
        ' ' +
        evidence
    )
  )
}

function TimingTab({ sid, profile }) {
  const ui = useContext(LanguageContext)
  const q = useTiming(sid, profile)
  const owner = useOwner()
  const prof = profile || owner
  const [pinned, setPinned] = useState(null)
  // Backfill first-token timings for calls reconciled before those fields were kept (once per load).
  useEffect(() => {
    const sp = q.data?.split
    const mark = `timing:${prof}:${sid}`
    if (!sp || !sid || reconciled.has(mark) || sp.timed >= sp.with_gen) return
    reconciled.add(mark)
    api('/reconcile', { method: 'POST', body: { sid, limit: 600 }, timeoutMs: 180_000 }, prof)
      .then(r => r && r.fetched && invalidate('timing'))
      .catch(() => {})
  }, [sid, prof, q.data])
  if (q.isLoading) return h(Loading)
  if (q.error) return h(TimingUnavailable, { error: q.error })
  const d = q.data
  const sp = d.split || {}
  const tot = d.totals
  const userTurns = d.turns.filter(t => t.kind === 'user')
  const maxWall = Math.max(1, ...d.turns.map(t => t.wall))
  const lat = d.latency || {}
  const share = k => pct(pctOf(tot[k], tot.wall), 0)
  const firstOfTurn = new Set()
  d.calls.forEach((c, i) => {
    if (c.turn != null && (i === 0 || d.calls[i - 1].turn !== c.turn)) firstOfTurn.add(i)
  })
  const turnParts = ui.timeParts.map(p => ({ ...p, value: tot[p.key] }))
  return h(
    Fragment,
    null,
    h(
      KpiRow,
      null,
      h(Kpi, {
        label: ui.totalWait,
        value: dur(tot.wall),
        sub: ui.turnStats(userTurns.length, dur(d.turn_wall?.avg), dur(d.turn_wall?.max)),
        tip: ui.waitTip
      }),
      h(Kpi, { label: ui.modelTime, value: dur(tot.model), sub: ui.modelShare(share('model'), tot.calls), tip: ui.modelTimeTip }),
      h(Kpi, { label: ui.toolTime, value: dur(tot.tools), sub: ui.toolShare(share('tools'), tot.tool_calls), tip: ui.toolTimeTip }),
      h(Kpi, { label: ui.waitUser, value: dur(tot.wait_user), sub: tot.wait_user ? ui.clarifyShare(share('wait_user')) : ui.noQuestions, tone: tot.wait_user ? C.warn : undefined }),
      h(Kpi, {
        label: ui.callDuration,
        value: isNum(lat.p50) ? `${lat.p50.toFixed(1)}s` : '—',
        sub: ui.latencyStats(isNum(lat.p90) ? lat.p90.toFixed(1) + 's' : '—', isNum(lat.max) ? lat.max.toFixed(0) + 's' : '—'),
        tip: ui.durationTip
      }),
      h(Kpi, {
        label: ui.ttft,
        value: isNum(sp.ttft_p50) ? `${sp.ttft_p50.toFixed(1)}s` : '—',
        sub: sp.timed
          ? ui.ttftStats(sp.ttft_p90.toFixed(1), sp.ttft_max.toFixed(1), sp.timed, sp.with_gen)
          : sp.with_gen
            ? ui.fetchingTimings
            : ui.routerOnly,
        tip: ui.ttftTip
      }),
      h(Kpi, {
        label: ui.generationSpeed,
        value: isNum(sp.gen_tps) ? `${sp.gen_tps.toFixed(0)} tok/s` : '—',
        sub: isNum(sp.overhead_p50) ? ui.overheadStats(sp.overhead_p50.toFixed(1), sp.overhead_p90.toFixed(1)) : null,
        tip: ui.generationSpeedTip
      })
    ),
    h(
      'div',
      { style: S.row },
      h(
        Card,
        { title: ui.waitBreakdown, style: { flex: '1 1 280px' } },
        h(
          'div',
          { style: { display: 'flex', gap: 18, alignItems: 'center' } },
          h(Donut, { parts: turnParts, center: dur(tot.wall), sub: ui.yourWait }),
          h('div', { style: { flex: 1, minWidth: 0 } }, h(Legend, { parts: turnParts, fmt: dur }))
        ),
        h(
          Note,
          null,
          d.background?.calls
            ? ui.backgroundRuns(d.background.runs, d.background.calls, dur(d.background.model))
            : ui.noReviews
        )
      ),
      h(
        Card,
        { title: ui.waitPerTurn, right: ui.turnHover(d.turns.length), style: { flex: '2 1 460px' } },
        h(
          'div',
          { style: { maxHeight: 300, overflow: 'auto' } },
          [...d.turns].reverse().map(t => h(TurnRow, { key: t.i, t, max: maxWall }))
        ),
        h(
          'div',
          { style: { display: 'flex', gap: 14, flexWrap: 'wrap', marginTop: 6, ...S.small } },
          ui.timeParts.map(p => h('span', { key: p.key, style: { display: 'inline-flex', alignItems: 'center', gap: 5 } }, h(Dot, { color: p.color }), p.label))
        )
      )
    ),
    h(
      Card,
      { title: ui.timePerCall, style: { marginTop: 12 }, right: ui.turnMarkers(d.calls.length) },
      h(Bars, {
        items: d.calls,
        height: 150,
        selected: pinned,
        onSelect: i => setPinned(pinned === i ? null : i),
        segments: c =>
          isNum(c.ttft) && isNum(c.gen)
            ? [
                { value: c.ttft, color: SPLIT.ttft },
                { value: Math.max(0, c.gen - c.ttft), color: c.review ? 'var(--ui-text-quaternary)' : SPLIT.gen },
                { value: c.overhead || 0, color: SPLIT.overhead }
              ]
            : [{ value: c.lat, color: SPLIT.unknown }],
        markers: (c, i) => (firstOfTurn.has(i) ? { label: ui.turnStart(c.turn), color: C.accent } : null),
        detail: c => {
          const where = c.review ? ui.backgroundReview : c.turn ? ui.turnNumber(c.turn) : ui.unassigned
          if (!(isNum(c.ttft) && isNum(c.gen)))
            return ui.unsplitCall(c.i, ui.clock(c.ts), c.lat.toFixed(1), tok(c.out), tok(c.prompt), where)
          const stream = Math.max(0, c.gen - c.ttft)
          return (
            ui.splitCall(c.i, ui.clock(c.ts), c.lat.toFixed(1), c.ttft.toFixed(1), stream.toFixed(1), (c.overhead || 0).toFixed(1)) +
            ui.timingTokens(tok(c.out), stream > 1 ? ui.tokenRate((c.out / stream).toFixed(0)) : '', tok(c.prompt), where)
          )
        }
      }),
      h(
        'div',
        { style: { display: 'flex', gap: 14, flexWrap: 'wrap', ...S.small } },
        [
          [ui.firstTokenWait, SPLIT.ttft],
          [ui.generation, SPLIT.gen],
          [ui.overhead, SPLIT.overhead],
          [ui.reviewGeneration, 'var(--ui-text-quaternary)'],
          [ui.unsplit, SPLIT.unknown]
        ].map(([l, c]) => h('span', { key: l, style: { display: 'inline-flex', alignItems: 'center', gap: 5 } }, h(Dot, { color: c }), l))
      )
    ),
    h(CacheMissCard, { d }),
    h(
      Card,
      { title: ui.toolTiming, style: { marginTop: 12 } },
      h(Table, {
        maxHeight: 300,
        empty: ui.noTools,
        columns: [
          { key: 'name', label: ui.tool },
          { key: 'calls', label: ui.count, align: 'right' },
          { key: 'total', label: ui.total, align: 'right', render: r => dur(r.total) },
          { key: 'avg', label: ui.average, align: 'right', render: r => dur(r.avg) },
          { key: 'max', label: ui.longest, align: 'right', render: r => dur(r.max) },
          { key: 'errors', label: ui.errors, align: 'right', render: r => r.errors || '' }
        ],
        rows: d.tools.map(x => ({ ...x, key: x.name }))
      })
    ),
    h(
      Note,
      null,
      ui.timingNote +
        ui.otherTimeNote +
        ui.splitNote
    )
  )
}

// ── tab: 历史 ────────────────────────────────────────────────────────────────────────────────
function contributionWeeks(daily) {
  if (!daily.length) return []
  const first = new Date(`${daily[0].day}T00:00:00`)
  const offset = (first.getDay() + 6) % 7 // Monday is the first row.
  const cells = [...Array(offset).fill(null), ...daily]
  while (cells.length % 7) cells.push(null)
  return Array.from({ length: cells.length / 7 }, (_, i) => cells.slice(i * 7, i * 7 + 7))
}

function calendarHeat(value, max) {
  if (!value || !max) return 'color-mix(in srgb, var(--ui-text-primary) 4%, transparent)'
  const level = Math.max(1, Math.min(5, Math.ceil((value / max) * 5)))
  const alpha = [12, 28, 48, 72, 96][level - 1]
  return `color-mix(in srgb, var(--ui-accent) ${alpha}%, transparent)`
}

function profileLabel(id, ui) {
  if (id === 'all') return ui.all
  return id || 'default'
}

function buildProfileOptions(summaryData, current, lang) {
  const ui = messages[lang]
  const discovered = Array.isArray(summaryData?.profiles) && summaryData.profiles.length
    ? summaryData.profiles
    : Array.isArray(summaryData?.by_profile) && summaryData.by_profile.length
      ? summaryData.by_profile.map(x => x.profile)
      : []
  const ids = [...new Set(discovered.filter(Boolean))]
  if (current && current !== 'all' && !ids.includes(current)) ids.push(current)
  if (!ids.length) ids.push('default')
  const items = ids.map(id => ({ id, label: profileLabel(id, ui) }))
  return items.length > 1 ? [{ id: 'all', label: ui.all }, ...items] : items
}

function UsageCalendar({ daily: dailyProp, metric: metricProp, profile = 'all' }) {
  const ui = useContext(LanguageContext)
  const year = useSummary(365, profile)
  const [metricState, setMetricState] = useState(metricProp || store?.get('calendarMetric', 'tokens') || 'tokens')
  const daily = dailyProp || year.data?.daily || []
  const metric = metricProp || metricState
  const weeks = contributionWeeks(daily)
  const valueOf = d => metric === 'cost' ? rangeCost(d) + d.aux : d.prompt + d.out
  const max = Math.max(0, ...daily.map(valueOf))
  const graphWidth = Math.max(0, weeks.length * 15 - 3)
  const months = weeks.map((week, index) => {
    const start = week.find(d => d?.day.endsWith('-01'))
    return start ? { index, label: ui.month(Number(start.day.slice(5, 7))) } : null
  }).filter(Boolean)
  const chooseMetric = value => {
    setMetricState(value)
    store?.set('calendarMetric', value)
  }
  const cellDetail = d => {
    if (metric === 'cost') {
      return ui.calendarCost(d.day, usd(rangeCost(d) + d.aux), d.actual_known, d.calls) +
        ui.estimateSuffix(usd(d.est + d.aux)) + (d.aux ? ui.auxSuffix(usd(d.aux)) : '')
    }
    return ui.calendarTokens(d.day, tok(d.prompt + d.out), tok(d.prompt), tok(d.cr), tok(d.out), d.calls)
  }
  if (!dailyProp && year.isLoading) return h(Loading)
  if (!dailyProp && year.error) return h(Failure, { error: year.error })
  return h(
    'section',
    { style: { margin: '0 0 14px', padding: '0 2px' } },
    h(
      'div',
      { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, marginBottom: 9 } },
      h('div', { style: { fontSize: 12, fontWeight: 600 } }, metric === 'cost' ? ui.costActivity : ui.tokenActivity),
      h(
        'div',
        { style: { display: 'flex', alignItems: 'center', gap: 12 } },
        [['tokens', ui.tokens], ['cost', ui.cost]].map(([id, label]) =>
          h('button', {
            key: id,
            type: 'button',
            onClick: () => chooseMetric(id),
            style: {
              border: 0,
              padding: 0,
              background: 'transparent',
              color: metric === id ? C.text : C.muted,
              fontSize: 11,
              fontWeight: metric === id ? 500 : 400,
              cursor: 'pointer'
            }
          }, label)
        )
      )
    ),
    h(
      'div',
      { style: { overflowX: 'auto', paddingBottom: 2 } },
      h(
        'div',
        { style: { width: graphWidth, minWidth: 0 } },
        h(
          'div',
          { style: { display: 'flex', gap: 3 } },
          weeks.map((week, wi) =>
            h(
              'div',
              { key: wi, style: { display: 'grid', gridTemplateRows: 'repeat(7, 12px)', gap: 3 } },
              week.map((d, di) => {
                if (!d) return h('span', { key: `empty-${di}`, style: { width: 12, height: 12 } })
                const value = valueOf(d)
                return h(
                  Tip,
                  { key: d.day, label: cellDetail(d), delayDuration: 0, side: 'top' },
                  h('span', {
                    'data-usage-day': d.day,
                    style: { display: 'block', width: 12, height: 12, borderRadius: 2, background: calendarHeat(value, max) }
                  })
                )
              })
            )
          )
        ),
        h(
          'div',
          { style: { position: 'relative', width: graphWidth, height: 16, marginTop: 5 } },
          months.map(m => h('span', { key: `${m.index}-${m.label}`, style: { position: 'absolute', left: m.index * 15, ...S.small, whiteSpace: 'nowrap' } }, m.label))
        )
      )
    )
  )
}

function HistoryTab({ onPick }) {
  const ui = useContext(LanguageContext)
  const [days, setDays] = useState(() => store?.get('days', 30) || 30)
  const [profile, setProfile] = useState(() => store?.get('historyProfile', 'all') || 'all')
  const q = useSummary(days, profile)
  const acc = useAccount()
  const fx = acc.data?.fx?.usd_cny ?? null
  const [pinned, setPinned] = useState(null)
  const pick = v => {
    setDays(v)
    store?.set('days', v)
  }
  const pickProfile = v => {
    setProfile(v)
    setPinned(null)
    store?.set('historyProfile', v)
  }
  if (q.isLoading) return h(Loading)
  if (q.error) return h(Failure, { error: q.error })
  const s = q.data
  const profileOptions = buildProfileOptions(s, profile, ui.lang)
  const activeProfile = profileOptions.some(o => o.id === profile) ? profile : profileOptions[0].id
  const showProfileCol = activeProfile === 'all' && profileOptions.length > 1
  const profileNames = profileOptions.filter(o => o.id !== 'all').map(o => o.label).join(ui.listSeparator)
  const drillProfile = x => x.profile || (activeProfile === 'all' ? (s.profiles?.[0] || 'default') : activeProfile)
  const topModels = s.by_model.slice(0, 5).map(m => m.model)
  const color = m => SERIES[topModels.indexOf(m)] ?? 'var(--ui-text-quaternary)'
  const key = acc.data?.openrouter?.key
  const activeDays = s.daily.filter(d => d.calls).length
  return h(
    Fragment,
    null,
    h(
      'div',
      { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginBottom: 8 } },
      profileOptions.length > 1
        ? h(SegmentedControl, {
            options: profileOptions,
            value: activeProfile,
            onChange: pickProfile
          })
        : h('span', { style: S.small }, `Profile: ${profileOptions[0].label}`),
      h(SegmentedControl, {
        options: [
          { id: '7', label: ui.sevenDays },
          { id: '30', label: ui.thirtyDays },
          { id: '60', label: ui.sixtyDays }
        ],
        value: String(days),
        onChange: v => pick(Number(v))
      })
    ),
    h(
      KpiRow,
      null,
      h(Kpi, { label: ui.todayActualFirst, value: usd(rangeCost(s.today) + s.today.aux), sub: [cny(rangeCost(s.today) + s.today.aux, fx), ui.countCalls(s.today.calls)].filter(Boolean).join(' · '), tip: ui.todayTip(activeProfile === 'all' ? ui.allProfiles(profileNames) : profileLabel(activeProfile, ui)) }),
      h(Kpi, { label: ui.lastWeek, value: usd(rangeCost(s.week) + s.week.aux), sub: ui.countCalls(s.week.calls) }),
      h(Kpi, { label: ui.lastDays(days), value: usd(rangeCost(s.range) + s.range.aux), sub: ui.dailyAverage(usd((rangeCost(s.range) + s.range.aux) / Math.max(1, activeDays)), activeDays) }),
      h(Kpi, {
        label: ui.routerToday,
        value: key ? usd(key.usage_daily) : '—',
        sub: key ? ui.keyWeek(usd(key.usage_weekly)) : acc.isLoading ? ui.reading : ui.noRouterKey,
        tip: ui.keyUsageTip
      })
    ),
    h(UsageCalendar, { profile: activeProfile }),
    h(
      Card,
      {
        title: ui.recentSessions,
        right: ui.recentSessionHint((s.recent_sessions || []).length)
      },
      h(Table, {
        maxHeight: 420,
        empty: ui.noSessions,
        columns: [
          { key: 'title', label: ui.session, render: r => h('span', { style: S.link }, tail(r.title || r.id, 54)), title: r => r.title || r.id },
          ...(showProfileCol ? [{ key: 'profile', label: 'Profile', render: r => profileLabel(r.profile, ui) }] : []),
          { key: 'source', label: ui.source, render: r => ui.sourceLabels[r.source] || r.source || '' },
          { key: 'last', label: ui.lastActive, render: r => ui.stamp(r.last) },
          {
            key: 'models', label: ui.costByModel, style: { whiteSpace: 'normal', minWidth: 260 },
            render: r => h(
              'div',
              { style: { display: 'flex', flexWrap: 'wrap', gap: '3px 10px' } },
              (r.by_model || []).map(m => h('span', { key: m.model, title: modelTip(m, ui), style: { whiteSpace: 'nowrap' } }, `${shortModel(m.model)} ${modelCostLabel(m, ui)}`))
            )
          },
          { key: 'calls', label: ui.calls, align: 'right' },
          { key: 'used', label: ui.total, align: 'right', render: r => usd(rangeCost(r)), title: r => sessionCostTip(r, ui) }
        ],
        rows: (s.recent_sessions || []).map(x => ({ ...x, key: `${x.profile || activeProfile}:${x.id}`, onClick: () => onPick(x.id, drillProfile(x)) }))
      })
    ),
    h(
      Card,
      { title: ui.dailyCost, style: { marginTop: 12 }, right: ui.rangeCompressions(s.days, s.compressions) },
      h(Bars, {
        items: s.daily,
        height: 170,
        minBar: 6,
        maxBar: 64,
        selected: pinned,
        onSelect: i => setPinned(pinned === i ? null : i),
        segments: d => {
          const models = dayModels(d)
          const total = Object.values(models).reduce((a, v) => a + v, 0)
          const scale = total ? (rangeCost(d) + d.aux) / total : 1
          return [
            ...topModels.map(m => ({ value: (models[m] || 0) * scale, color: color(m) })),
            { value: Object.entries(models).filter(([m]) => !topModels.includes(m)).reduce((a, [, v]) => a + v, 0) * scale + d.aux, color: 'var(--ui-text-quaternary)' }
          ]
        },
        detail: d =>
          ui.dayDetail(d.day, usd(rangeCost(d) + d.aux), cny(rangeCost(d) + d.aux, fx) ? ' ' + cny(rangeCost(d) + d.aux, fx) : '', d.calls, tok(d.prompt), pct(pctOf(d.cr, d.prompt), 0), tok(d.out)) +
          (d.actual_known ? ui.reconciledSuffix(usd(d.actual), d.actual_known) : '') +
          ui.estimateSuffix(usd(d.est + d.aux)) +
          ui.detailSeparator +
          Object.entries(dayModels(d))
            .sort((a, b) => b[1] - a[1])
            .slice(0, 3)
            .map(([m, v]) => `${shortModel(m)} ${usd(v)}`)
            .join(' / ')
      }),
      h(
        'div',
        { style: { display: 'flex', gap: 14, flexWrap: 'wrap', ...S.small } },
        topModels.map(m => h('span', { key: m, style: { display: 'inline-flex', alignItems: 'center', gap: 5 } }, h(Dot, { color: color(m) }), shortModel(m))),
        h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 5 } }, h(Dot, { color: 'var(--ui-text-quaternary)' }), ui.otherAux)
      )
    ),
    h(
      'div',
      { style: { ...S.row, marginTop: 12 } },
      h(
        Card,
        { title: ui.byModel, right: ui.modelMetricsNote },
        h(Table, {
          columns: [
            { key: 'model', label: ui.model, render: r => h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 6 } }, h(Dot, { color: color(r.model) }), shortModel(r.model)) },
            { key: 'calls', label: ui.calls, align: 'right', title: r => ui.logAndAux(r.log_calls ?? r.calls, r.calls - (r.log_calls ?? r.calls)) },
            { key: 'prompt', label: ui.input, align: 'right', render: r => tok(r.prompt) },
            { key: 'hit', label: ui.cache, align: 'right', render: r => pct(pctOf(r.cr, r.prompt), 0) },
            { key: 'lat', label: ui.avgDuration, align: 'right', render: r => (isNum(r.lat) && (r.log_calls ?? r.calls) ? (r.lat / (r.log_calls ?? r.calls)).toFixed(1) + 's' : '—') },
            { key: 'tps', label: ui.speed, align: 'right', render: r => (isNum(r.lat) && r.lat ? `${(r.out / r.lat).toFixed(0)} tok/s` : '—'), title: () => ui.speedTip },
            { key: 'est', label: ui.actualFirst, align: 'right', render: r => modelCostLabel(r, ui), title: r => modelTip(r, ui) },
            { key: 'share', label: ui.share, align: 'right', render: r => pct(pctOf(rangeCost(r), rangeCost(s.range) + s.range.aux)) }
          ],
          rows: s.by_model.map(m => ({ ...m, key: m.model }))
        })
      ),
      h(
        Card,
        { title: ui.bySource },
        h(Table, {
          columns: [
            { key: 'source', label: ui.source, render: r => ui.sourceLabels[r.source] || r.source },
            { key: 'sessions', label: ui.session, align: 'right' },
            { key: 'calls', label: ui.calls, align: 'right' },
            { key: 'est', label: ui.actualFirst, align: 'right', render: r => usd(isNum(r.used) ? r.used : r.est) },
            { key: 'share', label: ui.share, align: 'right', render: r => pct(pctOf(isNum(r.used) ? r.used : r.est, rangeCost(s.range))) }
          ],
          rows: s.by_source.map(m => ({ ...m, key: m.source }))
        })
      )
    ),
    h(
      Card,
      { title: ui.topSessions, style: { marginTop: 12 }, right: ui.sessionDrilldown },
      h(Table, {
        maxHeight: 380,
        columns: [
          { key: 'title', label: ui.session, render: r => h('span', { style: S.link }, tail(r.title || r.id, 60)), title: r => r.title || r.id },
          ...(showProfileCol ? [{ key: 'profile', label: 'Profile', render: r => profileLabel(r.profile, ui) }] : []),
          { key: 'source', label: ui.source, render: r => ui.sourceLabels[r.source] || r.source || '' },
          { key: 'last', label: ui.lastActive, render: r => ui.stamp(r.last) },
          { key: 'calls', label: ui.calls, align: 'right' },
          { key: 'est', label: ui.actualFirst, align: 'right', render: r => usd(rangeCost(r)), title: r => sessionCostTip(r, ui) }
        ],
        rows: s.top_sessions.map(x => ({ ...x, key: `${x.profile || activeProfile}:${x.id}`, onClick: () => onPick(x.id, drillProfile(x)) }))
      })
    ),
    h(
      Note,
      null,
      ui.historyNote(activeProfile === 'all' ? ui.allLogs(profileNames) : ui.profileLog(profileLabel(activeProfile, ui)), s.log_start ? ui.stamp(s.log_start) : '—') +
        ui.auxHistory(usd(s.aux_total))
    )
  )
}

// ── tab: 余额 ────────────────────────────────────────────────────────────────────────────────
function Meter({ label, used, limit, right }) {
  const p = limit ? Math.min(100, pctOf(used, limit)) : 0
  const tone = p >= 100 ? C.danger : p >= 80 ? C.warn : C.accent
  return h(
    'div',
    { style: { marginTop: 10 } },
    h('div', { style: { display: 'flex', justifyContent: 'space-between', ...S.small, marginBottom: 4 } }, h('span', null, label), h('span', { style: S.num }, right)),
    h(HBar, { height: 6, total: 100, parts: [{ label, value: p, color: tone, fmt: v => pct(v) }] })
  )
}

function AccountTab() {
  const ui = useContext(LanguageContext)
  const q = useAccount()
  const prof = useOwner()
  const [busy, setBusy] = useState(false)
  if (q.isLoading) return h(Loading)
  if (q.error) return h(Failure, { error: q.error })
  const a = q.data
  const fx = a.fx?.usd_cny
  const o = a.openrouter
  const k = o?.key
  const c = o?.credits
  const refresh = () => {
    setBusy(true)
    api('/account?force=1', {}, prof)
      .then(r => queryClient.setQueryData(QK('account', prof), r))
      .catch(e => notifyFailure('accountFailed', e))
      .finally(() => setBusy(false))
  }
  return h(
    Fragment,
    null,
    h(
      'div',
      { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8, ...S.small } },
      h('span', null, ui.fetchedAt(ui.stamp(a.fetched))),
      h(Button, { size: 'xs', variant: 'secondary', onClick: refresh, disabled: busy }, busy ? ui.querying : ui.queryAgain)
    ),
    h(
      'div',
      { style: S.row },
      h(
        Card,
        { title: 'OpenRouter', right: o?.ok === false ? h('span', { style: { color: C.danger } }, ui.partialFailure) : null },
        !o
          ? h('div', { style: S.small }, ui.noOpenRouter)
          : h(
              Fragment,
              null,
              h(
                KpiRow,
                null,
                h(Kpi, { label: ui.accountBalance, value: c ? usd(c.balance, 2) : '—', sub: c ? [cny(c.balance, fx), ui.creditTotals(usd(c.total, 0), usd(c.usage, 2))].filter(Boolean).join(' · ') : o.credits_error }),
                h(Kpi, { label: ui.keyToday, value: k ? usd(k.usage_daily) : '—', sub: k ? cny(k.usage_daily, fx) : o.key_error }),
                h(Kpi, { label: ui.keyThisWeek, value: k ? usd(k.usage_weekly) : '—', sub: k ? ui.thisMonth(usd(k.usage_monthly)) : null })
              ),
              k && k.limit
                ? h(Meter, { label: ui.keyLimit(({ daily: ui.daily, weekly: ui.weekly, monthly: ui.monthly })[k.limit_reset] || k.limit_reset || ui.noReset), used: k.limit - (k.limit_remaining ?? 0), limit: k.limit, right: ui.remainingLimit(usd(k.limit_remaining, 2), usd(k.limit, 0)) })
                : null,
              k ? h('div', { style: { ...S.small, marginTop: 10 } }, ui.keyTotal(usd(k.usage, 2))) : null
            )
      ),
      h(
        Card,
        { title: ui.deepseekDirect },
        !a.deepseek
          ? h('div', { style: S.small }, ui.noDeepSeek)
          : a.deepseek.ok
            ? h(
                KpiRow,
                null,
                a.deepseek.balances.map(b =>
                  h(Kpi, {
                    key: b.currency,
                    label: ui.currencyBalance(b.currency),
                    value: (b.currency === 'CNY' ? '¥' : b.currency === 'USD' ? '$' : '') + b.total_balance,
                    sub: ui.deepseekCredits(b.topped_up_balance, b.granted_balance, a.deepseek.available ? '' : ui.insufficient)
                  })
                )
              )
            : h('div', { style: { ...S.small, color: C.danger } }, a.deepseek.error)
      )
    ),
    h(
      Note,
      null,
      ui.accountNote +
        (fx ? ui.fxNote(a.fx.source, a.fx.date, fx) : '') +
        ui.readonlyAccount
    )
  )
}

// ── page ─────────────────────────────────────────────────────────────────────────────────────

function SessionTitle({ sid, profile }) {
  const q = useSession(sid, profile)
  const s = q.data?.session
  return h('span', { title: sid, style: { color: C.sub } }, s ? s.title || sid : sid)
}

const languageChoices = [
  { id: 'auto', label: 'Auto' },
  { id: 'en', label: 'EN' },
  { id: 'zh', label: '中文' }
]

function LanguageSwitcher({ pref }) {
  const ui = useContext(LanguageContext)
  const [expanded, setExpanded] = useState(false)
  const toggle = useRef(null)
  const selected = languageChoices.find(option => option.id === pref)
  const close = () => {
    setExpanded(false)
    toggle.current?.focus()
  }
  return h(
    'div',
    {
      style: { display: 'inline-flex', alignItems: 'center', gap: 4 },
      onBlur: e => { if (!e.currentTarget.contains(e.relatedTarget)) setExpanded(false) },
      onKeyDown: e => { if (expanded && e.key === 'Escape') close() }
    },
    h('button', {
      type: 'button', ref: toggle, 'aria-expanded': expanded,
      onClick: () => setExpanded(!expanded),
      style: { color: C.sub, background: 'transparent', border: `1px solid ${C.line2}`, borderRadius: 4, padding: '2px 6px', cursor: 'pointer', fontSize: 11 }
    }, `${ui.language} · ${selected.label} ▾`),
    expanded && h(SegmentedControl, {
      options: languageChoices, value: pref,
      onChange: value => { chooseLanguage(value); close() }
    })
  )
}

function PageContent({ pref }) {
  const ui = useContext(LanguageContext)
  const focused = useValue(host.state.focusedStoredSessionId)
  const owner = useOwner()
  const [picked, setPicked] = useState(null)
  const [pickedProfile, setPickedProfile] = useState(null)
  const [reconciling, setReconciling] = useState(false)
  const [tab, setTab] = useState(() => store?.get('tab', 'cost') || 'cost')
  const sid = picked || focused
  const profile = pickedProfile || owner
  const choose = id => {
    setTab(id)
    store?.set('tab', id)
  }
  const needsSession = tab === 'cost' || tab === 'context' || tab === 'timing'
  const refresh = () => {
    if (sid) reconciled.delete(`${profile}:${sid}`)
    invalidate()
  }
  return h(
    'div',
    { style: S.page },
    h(
      'div',
      { style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginBottom: 10 } },
      h(Codicon, { name: 'graph', size: '16px' }),
      h('div', { style: { fontSize: 15, fontWeight: 600 } }, ui.title),
      needsSession && sid ? h(SessionTitle, { sid, profile }) : null,
      picked && picked !== focused ? h(Button, { size: 'xs', variant: 'text', onClick: () => { setPicked(null); setPickedProfile(null) } }, ui.backToChat) : null,
      h('div', { style: { flex: 1 } }),
      h(LanguageSwitcher, { pref }),
      needsSession && sid
        ? h(Button, { size: 'xs', variant: 'secondary', onClick: () => host.openSession(sid).catch(() => {}) }, ui.openChat)
        : null,
      h(Button, { size: 'xs', variant: 'secondary', onClick: refresh }, ui.refresh),
      h(Tip, { label: ui.reconcileCommand }, h(Button, {
        size: 'xs', variant: 'secondary', disabled: reconciling,
        onClick: () => {
          setReconciling(true)
          reconcileRecent().finally(() => setReconciling(false))
        }
      }, ui.reconcile))
    ),
    h('div', { style: { marginBottom: 6 } }, h(SegmentedControl, { options: ui.tabs, value: tab, onChange: choose })),
    needsSession && !sid
      ? h(EmptyState, { title: ui.noFocus, description: ui.openSessionHelp })
      : tab === 'cost'
        ? h(CostTab, { sid, profile, key: `${profile}:${sid}` })
        : tab === 'context'
          ? h(ContextTab, { sid, profile, key: `${profile}:${sid}` })
          : tab === 'timing'
            ? h(TimingTab, { sid, profile, key: `${profile}:${sid}` })
          : tab === 'history'
            ? h(HistoryTab, {
                onPick: (id, agent) => {
                  setPicked(id)
                  setPickedProfile(agent)
                  choose('cost')
                }
              })
            : h(AccountTab)
  )
}

// ── right pane (compact, beside the chat) ────────────────────────────────────────────────────
function PaneContent() {
  const ui = useContext(LanguageContext)
  const sid = useValue(host.state.focusedStoredSessionId)
  const q = useSession(sid)
  const bq = useBreakdown(!!sid)
  const usage = useValue(host.state.focusedUsage)
  const fx = useFx()
  const tq = useTiming(sid)
  useAutoReconcile(sid, q.data)
  const box = { padding: '12px 12px 24px', fontSize: 12, color: C.text, height: '100%', overflow: 'auto', boxSizing: 'border-box' }
  const open = tab => {
    if (tab) store?.set('tab', tab)
    host.navigate(ROUTE)
  }
  if (!sid) return h('div', { style: box }, h(EmptyState, { title: ui.noFocus, description: ui.paneOpenChatHelp }))
  if (q.isLoading) return h('div', { style: box }, h(Loading))
  if (q.error) return h('div', { style: box }, h(Failure, { error: q.error }))
  const d = q.data
  const t = d.totals
  const head = sessionHeadline(d)
  const b = bq.data
  const last = d.calls[d.calls.length - 1]
  const used = b?.context_used || usage?.context_used || last?.prompt || 0
  const max = b?.context_max || usage?.context_max || 0
  const cats = liveCats(b, ui)
  const recent = d.calls.slice(-80)
  const top = [...d.calls].sort((a, b2) => callCost(b2) - callCost(a)).slice(0, 5)
  const mini = (label, value, sub) =>
    h('div', { style: { flex: '1 1 0', minWidth: 0 } }, h('div', { style: S.small }, label), h('div', { style: { fontSize: 16, fontWeight: 500, ...S.num } }, value), sub && h('div', { style: { ...S.small, fontSize: 10.5 } }, sub))
  return h(
    'div',
    { style: box },
    h('div', { title: d.session.title || sid, style: { fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', marginBottom: 10 } }, d.session.title || sid),
    h(
      'div',
      { style: { display: 'flex', gap: 8, marginBottom: 12 } },
      mini(ui.estimate, usd(head.est), cny(head.est, fx)),
      mini(ui.actual, t.actual_known ? usd(t.actual) : '—', t.with_gen ? ui.reconciledFraction(t.actual_known, t.with_gen) : null),
      mini(ui.cacheHit, pct(t.cache_hit_pct, 0), ui.countCalls(t.calls))
    ),
    (() => {
      // Latest user turn: how long you waited and where it went (needs the reloadable backend).
      const tt = (tq.data?.turns || []).filter(x => x.kind === 'user')
      const lt = tt[tt.length - 1]
      if (!lt) return null
      const parts = ui.timeParts.map(p => ({ ...p, value: lt[p.key], fmt: dur }))
      return h(
        'div',
        { style: { marginBottom: 12 }, title: ui.timeParts.map(p => `${p.label} ${dur(lt[p.key])}`).join(' · ') },
        h(
          'div',
          { style: { display: 'flex', justifyContent: 'space-between', ...S.small, marginBottom: 4 } },
          h('span', null, lt.ongoing ? ui.currentTurnWait : ui.lastTurnWait),
          h('span', { style: S.num }, ui.paneTiming(dur(lt.wall), pct(pctOf(lt.model, lt.wall), 0), pct(pctOf(lt.tools, lt.wall), 0), lt.wait_user ? ui.userWaitSuffix(dur(lt.wait_user)) : ''))
        ),
        h(HBar, { height: 6, total: lt.wall || 1, parts })
      )
    })(),
    h('div', { style: { display: 'flex', justifyContent: 'space-between', ...S.small, marginBottom: 4 } }, h('span', null, ui.context), h('span', { style: S.num }, max ? `${tok(used)} / ${tok(max)} · ${pct(pctOf(used, max))}` : tok(used))),
    max
      ? h(HBar, { height: 8, total: max, parts: cats.length ? cats.map(c => ({ key: c.id, label: c.label, value: c.tokens, color: c.color, fmt: tok })) : [{ label: ui.used, value: used, color: C.accent, fmt: tok }] })
      : null,
    h('div', { style: { ...S.small, margin: '14px 0 4px' } }, ui.recentInput(recent.length)),
    h(Bars, {
      items: recent,
      height: 70,
      minBar: 2,
      segments: c => [
        { value: c.cr, color: C.cacheRead },
        { value: c.cw, color: C.cacheWrite },
        { value: c.uncached, color: C.input }
      ],
      detail: c => ui.paneCall(c.i, ui.clock(c.ts), tok(c.prompt), tok(c.out), usd(callCost(c)))
    }),
    h('div', { style: { ...S.small, margin: '6px 0 4px' } }, ui.topCalls),
    top.map(c =>
      h(
        'div',
        { key: c.i, title: callDetail(c, ui), style: { display: 'flex', justifyContent: 'space-between', gap: 8, padding: '2px 0', color: C.sub } },
        h('span', null, `#${c.i} · ${ui.clock(c.ts)} · ${tok(c.prompt)}`),
        h('span', { style: S.num }, usd(callCost(c)))
      )
    ),
    h(
      'div',
      { style: { display: 'flex', gap: 6, marginTop: 14, flexWrap: 'wrap' } },
      h(Button, { size: 'xs', variant: 'secondary', onClick: () => open('cost') }, ui.costDetails),
      h(Button, { size: 'xs', variant: 'secondary', onClick: () => open('context') }, ui.context),
      h(Button, { size: 'xs', variant: 'secondary', onClick: () => open('history') }, ui.history)
    )
  )
}

// ── status-bar chip ──────────────────────────────────────────────────────────────────────────
function ChipContent() {
  const ui = useContext(LanguageContext)
  const usage = useValue(host.state.focusedUsage)
  const sid = useValue(host.state.focusedStoredSessionId)
  const sq = useSummary(1)
  const ss = useSession(sid)
  // Live streamed figure first (updates mid-turn); a resumed chat has none until its next turn,
  // so fall back to the backend's per-call estimate for the same session.
  const live = isNum(usage?.cost_usd) ? usage.cost_usd : ss.data ? sessionHeadline(ss.data).est : null
  const today = sq.data ? rangeCost(sq.data.today) + sq.data.today.aux : null
  const label = `${isNum(live) ? usd(live) : '—'}${isNum(today) ? ui.todaySuffix(usd(today, today >= 100 ? 0 : 1)) : ''}`
  return h(
    Tip,
    { label: ui.chipTip },
    h(
      'button',
      {
        type: 'button',
        onClick: () => host.navigate(ROUTE),
        style: { display: 'inline-flex', alignItems: 'center', gap: 4, padding: '0 6px', fontSize: 11, color: C.muted, background: 'transparent', border: 0, cursor: 'pointer', ...S.num }
      },
      h(Codicon, { name: 'graph', size: '11px' }),
      label
    )
  )
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const countLabel = (count, unit) => `${count} ${unit}${count === 1 ? '' : 's'}`

function makeMessages(lang) {
  const en = lang === 'en'
  const pick = (english, chinese) => en ? english : chinese
  const locale = en ? 'en-US' : 'zh-CN'
  const time = new Intl.DateTimeFormat(locale, { hourCycle: 'h23', hour: '2-digit', minute: '2-digit', second: '2-digit' })
  const dateTime = new Intl.DateTimeFormat(locale, { hourCycle: 'h23', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
  return {
    lang,
    clock: ts => isNum(ts) ? time.format(ts * 1000) : '—',
    stamp: ts => isNum(ts) ? dateTime.format(ts * 1000) : '—',
    language: pick('Language', '语言'),
    tokens: pick('Tokens', 'Token'),
    reconcile: pick('Reconcile', '核对'),
    reconcileFailed: pick('Could not reconcile charges', '核对实扣失败'),
    accountFailed: pick('Could not refresh account', '查询账户失败'),
    daily: pick('daily', '每日'),
    monthly: pick('monthly', '每月'),

    // Common labels and categories
    unregistered: pick('Usage Meter has not been registered', '插件尚未注册'),
    uncachedInput: pick('Uncached input', '未缓存输入'),
    cacheRead: pick('Cache read', '缓存读取'),
    cacheWrite: pick('Cache write', '缓存写入'),
    output: pick('Output', '输出'),
    mainLoop: pick('Main loop', '主循环'),
    backgroundReview: pick('Background review', '后台复盘'),
    titleGeneration: pick('Title generation', '标题生成'),
    compression: pick('Context compression', '上下文压缩'),
    vision: pick('Vision', '视觉'),
    imageGeneration: pick('Image generation', '图像生成'),
    approval: pick('Approval', '审批'),
    desktop: pick('Desktop', '桌面端'),
    local: pick('Local', '本机'),
    apiServer: pick('API server', 'API 服务'),
    cron: pick('Scheduled task', '定时任务'),
    subagent: pick('Subagent', '子代理'),
    kanban: pick('Kanban', '看板'),
    oneshot: pick('One-off', '单次'),
    unknown: pick('Unknown', '未知'),
    systemPrompt: pick('System prompt', '系统提示'),
    toolDefinitions: pick('Tool definitions', '工具定义'),
    rules: pick('Rule files', '规则文件'),
    skills: pick('Skills', '技能'),
    subagentDefinitions: pick('Subagent definitions', '子代理定义'),
    memory: pick('Memory', '记忆'),
    conversation: pick('Conversation', '对话'),
    noData: pick('No data', '暂无数据'),
    hoverBars: pick('Hover over a bar for details', '悬停柱子查看明细'),
    clickToPin: pick(', click to pin', '，点击固定'),
    loading: pick('Loading…', '加载中…'),
    backendDisabled: pick('Usage Meter backend is disabled', '用量后端未启用'),
    readFailed: pick('Could not load data', '读取失败'),
    enableBackend: pick(
      'Run hermes plugins enable usage-meter in a terminal, then restart the Hermes backend or Desktop.',
      '在终端运行 hermes plugins enable usage-meter，然后重启 Hermes 后端（或桌面端）。'
    ),

    // Session costs
    unpriced: pick('No price available', '无价目'),
    estimatedAmount: amount => en ? `Estimate ${amount}` : `估算 ${amount}`,
    reconciledLogCalls: (amount, known, calls) => en
      ? `Reconciled charges ${amount} (${known}/${calls} logged calls)`
      : `已核对实扣 ${amount}（${known}/${calls} 次日志调用）`,
    auxEstimate: amount => en ? `Auxiliary task estimate ${amount}` : `辅助任务估算 ${amount}`,
    subEstimate: amount => en ? `Subagent estimate ${amount}` : `子代理估算 ${amount}`,
    unpricedCalls: count => en ? `Unpriced calls: ${count}` : `无价目 ${count} 次`,
    reconciledAmount: (amount, count) => en
      ? `Reconciled charges ${amount} (${countLabel(count, 'call')})`
      : `已核对实扣 ${amount}（${count} 次）`,
    includesAuxEstimate: amount => en ? `Includes auxiliary task estimate of ${amount}` : `含辅助任务估算 ${amount}`,
    callTokens: (input, read, write, uncached, output, latency) => en
      ? `Input ${input} (cache read ${read} / write ${write} / uncached ${uncached}) · Output ${output} · ${latency}s`
      : `输入 ${input}（缓存读 ${read} / 写 ${write} / 未缓存 ${uncached}）· 输出 ${output} · ${latency}s`,
    endpointRate: source => en ? ` (${source} endpoint rate)` : `（${source} 端点价）`,
    actualSuffix: amount => en ? ` · Actual ${amount}` : ` · 实扣 ${amount}`,
    detailSeparator: pick('  ·  ', '　'),
    subagentPrefix: pick('Subagent · ', '子代理 · '),
    estimatedCost: pick('Estimated cost', '估算费用'),
    auxAndSub: (aux, sub) => en ? `Auxiliary ${aux} · Subagents ${sub}` : `辅助 ${aux} · 子代理 ${sub}`,
    estimateTip: pick(
      'Main-loop and background review calls in agent.log use the serving endpoint’s OpenRouter rate, including time-based surcharges. Title generation, compression, vision and subagent estimates come from state.db.',
      '主循环与后台复盘按 agent.log 逐次调用，乘「实际服务该请求的上游端点」费率（OpenRouter endpoints 价，含时段加价）；标题生成/压缩/视觉与子代理取 state.db 估算'
    ),
    actualOpenRouter: pick('Actual cost (OpenRouter)', '实扣（OpenRouter）'),
    reconciledCalls: (known, total, difference) => en
      ? `Reconciled ${known}/${total} calls${difference}`
      : `已核对 ${known}/${total} 次${difference}`,
    estimateDifference: difference => en ? ` · ${difference} vs. estimate` : ` · 与估算差 ${difference}`,
    noRouterCalls: pick('No OpenRouter calls', '无 OpenRouter 调用'),
    actualTip: pick(
      'Reads total_cost from OpenRouter /generation for each call. These lookups are free.',
      '逐条查询 OpenRouter /generation 的 total_cost（只读、不计费）'
    ),
    callCount: pick('Calls', '调用次数'),
    averageSeconds: seconds => en ? `Average ${seconds}s` : `平均 ${seconds}s`,
    tokenUsage: pick('Token usage', 'Token 用量'),
    inputOutput: (input, output) => en ? `Input ${input} · Output ${output}` : `输入 ${input} · 输出 ${output}`,
    cacheHitRate: pick('Cache hit rate', '缓存命中率'),
    cacheSavings: amount => en ? `Saved ${amount} with caching` : `缓存省下 ${amount}`,
    cacheHitTip: pick(
      'Cache reads divided by total input. Savings compare the estimated cost with the cost of billing the same tokens at the uncached rate.',
      '缓存读取 ÷ 全部输入；“省下”= 同样 token 全按未缓存价计 − 实际估算'
    ),
    costBreakdown: pick('Cost breakdown', '费用构成'),
    mainEstimate: pick('Main-loop estimate', '主循环估算'),
    tokenBreakdown: input => en ? `Token breakdown (${input} input)` : `Token 构成（输入 ${input}）`,
    costPerCall: pick('Cost per call', '每次调用费用'),
    callsAndMax: (count, max) => en ? `${countLabel(count, 'call')} · Highest ${max}` : `${count} 次 · 最高 ${max}`,
    switchTo: model => en ? `Switched to ${model}` : `切换模型 → ${model}`,
    modelsActualFirst: pick('By model (actual-first)', '按模型（实扣优先）'),
    modelTotal: total => en ? `Includes auxiliary tasks and subagents · Total ${total}` : `含辅助任务与子代理 · 合计 ${total}`,
    model: pick('Model', '模型'),
    calls: pick('Calls', '调用'),
    cost: pick('Cost', '花费'),
    share: pick('Share', '占比'),
    taskBreakdown: pick('By task', '任务拆分'),
    source: pick('Source', '来源'),
    estimate: pick('Estimate', '估算'),
    callDetails: count => en ? `Call details · ${count}` : `逐次调用明细 · ${count}`,
    time: pick('Time', '时间'),
    upstream: pick('Upstream', '上游'),
    input: pick('Input', '输入'),
    readCache: pick('Cache read', '缓存读'),
    writeCache: pick('Cache write', '缓存写'),
    uncached: pick('Uncached', '未缓存'),
    latency: pick('Latency', '延迟'),
    actual: pick('Actual', '实扣'),
    estimateNote: pick(
      'The upstream recorded in agent.log determines the OpenRouter endpoint rate, including any UTC time-based surcharge. Uncached input, cache reads, cache writes and output are priced separately. If the upstream is unknown, the estimate uses the catalog price. That price reflects the cheapest endpoint and can differ from the actual charge by a factor of four or more.',
      '估算口径：该请求实际由哪个上游服务（agent.log 的 upstream=）就用哪个端点的费率（OpenRouter endpoints 价，含 utc 时段加价）；拿不到上游时退回模型目录价。未缓存输入 / 缓存读 / 缓存写 / 输出分别计价 —— 目录价只是最便宜端点的标价，和真实扣费可差 4 倍以上，所以这里不再用它。'
    ),
    logCoverage: pick(
      ' agent.log retains roughly four rotated files. Earlier calls in this session may be missing from the per-call figures.',
      ' 注意：agent.log 只保留最近约 4 个轮转文件，本会话较早的调用可能已不在日志里，逐次数据不完整。'
    ),
    mergedSegments: (compressions, segments) => en
      ? ` This view merges ${countLabel(segments, 'segment')} across ${countLabel(compressions, 'compression')}.`
      : ` 本会话经过 ${compressions} 次压缩，已合并 ${segments} 段。`,

    // Context
    currentContext: pick('Current context', '当前上下文'),
    latestRequest: tokens => en ? `Last request: ${tokens} tokens` : `最近一次请求 ${tokens}`,
    used: pick('Used', '已用'),
    loadingBreakdown: pick('Loading breakdown…', '读取构成…'),
    agentPending: pick(
      'Send a message to start the session’s agent and see its context breakdown.',
      '本会话的 agent 尚未在后端构建（发一条消息后可见构成）。'
    ),
    focusForBreakdown: pick('The breakdown is available for the focused chat only.', '构成分解只对当前聚焦的对话可用。'),
    contextFiles: pick('Context files', '上下文文件'),
    userMessages: pick('User messages', '用户消息'),
    assistantText: pick('Assistant text', '助手正文'),
    reasoning: pick('Reasoning', '推理'),
    toolArguments: pick('Tool arguments', '工具调用参数'),
    toolResults: pick('Tool results', '工具结果'),
    compressed: pick('Compression', '压缩'),
    compressionDetail: (before, after, tokens) => en
      ? `Messages: ${before} → ${after}, about ${tokens} tokens after compression`
      : `消息 ${before} → ${after}，压缩后约 ${tokens}`,
    modelSwitch: pick('Model switch', '切换模型'),
    callNumber: (model, number) => en ? `${model} (call #${number})` : `${model}（第 ${number} 次调用）`,
    newSegment: pick('New segment', '新段'),
    continuedAs: id => en ? `Continued after compression as ${id}` : `压缩后续写为 ${id}`,
    windowMessages: pick('Messages in the context window', '窗口内消息构成'),
    windowNote: (turns, messages) => en
      ? `${countLabel(turns, 'user turn')} · ${countLabel(messages, 'message')}. Counts cover messages still in the current segment’s window. Token estimates use character counts (about one token per CJK character). See Current context for the system prompt and tool definitions.`
      : `${turns} 轮用户输入 · ${messages} 条消息。按字符粗估（CJK 1 字≈1 token），只统计当前段仍在窗口内的消息；系统提示与工具定义见左侧。`,
    contextTrend: pick('Context trend', '上下文趋势'),
    peak: tokens => en ? `Peak ${tokens}` : `峰值 ${tokens}`,
    totalMode: pick('Total', '总量'),
    deltaMode: pick('Change', '增量'),
    compressionMarker: pick('✂ Context compression', '✂ 上下文压缩'),
    changeSinceLast: (sign, change) => en ? ` · Change since last call: ${sign}${change}` : `　较上次 ${sign}${change}`,
    deltaDetail: (number, time, input, sign, change) => en
      ? `#${number} · ${time} · Input ${input} · Change ${sign}${change} (orange for growth, green for decline)`
      : `#${number} · ${time} · 输入 ${input} · 较上次 ${sign}${change}（橙=增长，绿=回落）`,
    contextMarkers: pick('Dashed line: compression or model switch', '虚线 = 压缩 / 切换模型'),
    contextEvents: pick('Context events', '上下文事件'),
    eventCount: count => en ? `${countLabel(count, 'event')}` : `${count} 条`,
    noContextEvents: pick('No compressions or model switches in this session', '本会话没有压缩或模型切换'),
    type: pick('Type', '类型'),
    description: pick('Description', '说明'),
    toolCalls: pick('Tool calls', '工具调用'),
    toolFootprint: tokens => en ? `≈${tokens} tokens into and out of context` : `≈${tokens} 进出上下文`,
    tool: pick('Tool', '工具'),
    count: pick('Count', '次数'),
    resultApprox: pick('Result ≈', '结果≈'),
    argumentsApprox: pick('Arguments ≈', '参数≈'),
    inWindowApprox: pick('In window ≈', '仍在窗口≈'),
    fileActivity: pick('File activity', '文件活动'),
    filterPath: pick('Filter paths…', '筛选路径…'),
    noFiles: pick(
      'No file tool activity in this session. Terminal operations are excluded.',
      '本会话没有用文件工具读写文件（terminal 里的操作不计入）'
    ),
    path: pick('Path', '路径'),
    reads: pick('Reads', '读'),
    writes: pick('Writes', '写'),
    edits: pick('Edits', '改'),
    searches: pick('Searches', '搜'),
    imageViews: pick('Image views', '看图'),
    lastActive: pick('Last active', '最近'),

    // Timing
    modelTime: pick('Model generation', '模型生成'),
    toolTime: pick('Tool execution', '工具执行'),
    waitUser: pick('Waiting for you', '等你回复'),
    other: pick('Other', '其他'),
    systemTurn: pick('System-triggered', '系统触发'),
    timingRestart: pick('Restart the backend to view timing', '耗时分析需要重启一次后端'),
    timingRestartHelp: pick(
      'The running backend still uses the previous version. Restart Hermes Desktop or choose Restart backend from the status bar’s Backend menu. Future backend updates will reload automatically.',
      '新版后端已经装好，但桌面端正在跑的后端进程还是旧代码。重启 Hermes 桌面端（或在状态栏 Backend 菜单里重启后端）后即可使用；之后后端代码更新都会自动热加载，不必再重启。'
    ),
    turnSummary: (label, message) => en ? `${label} · ${message}` : `${label}　${message}`,
    turnTimes: (total, ongoing, model, tools, user, other) => en
      ? `Total ${total}${ongoing} · Model ${model} · Tools ${tools} · Waiting for you ${user} · Other ${other}`
      : `合计 ${total}${ongoing} · 模型 ${model} · 工具 ${tools} · 等你 ${user} · 其他 ${other}`,
    ongoing: pick(' (in progress)', '（进行中）'),
    turnCalls: (models, tools, serial) => en
      ? `${countLabel(models, 'model call')} · ${countLabel(tools, 'tool call')} (serial total ${serial})`
      : `${models} 次模型调用 · ${tools} 次工具调用（串行累计 ${serial}）`,
    slowestTools: pick(' · Slowest tools: ', ' · 最耗时工具 '),
    idleReason: pick('Idle for over 5 minutes', '空闲超过 5 分钟'),
    switchReason: pick('Model changed', '切换了模型'),
    otherReason: pick('Other (upstream or system prompt changed, for example)', '其他（换上游 / 系统提示变化等）'),
    ttlEvidence: (shortCalls, shortRate, longCalls, longRate) => en
      ? `In this profile’s Claude logs, ${shortRate}% of ${shortCalls} calls within 4 min 40 s of the previous request missed the entire cache. After at least 5 min 30 s of inactivity, ${longRate}% of ${longCalls} calls missed.`
      : `依据：本 profile 日志里的 Claude 调用，空闲 4 分 40 秒以内再请求的 ${shortCalls} 次中只有 ${shortRate}% 完全未命中缓存；空闲 5 分 30 秒以上的 ${longCalls} 次中 ${longRate}% 完全未命中。`,
    cacheRebuilds: pick('Cache rebuilds after idle time', '空闲导致的缓存重建'),
    rebuildCount: (count, extra) => en
      ? `${countLabel(count, 'rebuild')} · Extra cost ${extra}`
      : `${count} 次 · 多花 ${extra}`,
    noneThisSession: pick('None this session', '本会话没有'),
    timeSinceRequest: pick('Time since last request', '距上次请求'),
    reason: pick('Reason', '原因'),
    cacheRewritten: pick('Cache rewritten', '重写缓存'),
    callCost: pick('Call cost', '这次花费'),
    extraCost: pick('Extra vs. cache hit', '比命中多花'),
    turn: pick('Turn', '轮次'),
    background: pick('Background', '后台'),
    cacheExpiry: pick(
      'Claude’s prompt cache normally expires after about five minutes. After a longer gap, the next request rewrites the context at the cache-write rate. Longer contexts cost more to rebuild',
      'Claude 的提示缓存默认约 5 分钟过期。两次请求间隔超过 5 分钟，下一次就要把整段上下文按「缓存写入」价重新写一遍，上下文越长越贵'
    ),
    worstRebuild: ratio => en
      ? ` (up to ${ratio}× the cost of a cache hit in this session).`
      : `（本会话里最贵的一次 ≈ 命中时的 ${ratio} 倍）。`,
    period: pick('.', '。'),
    idleRebuilds: count => en
      ? ` This accounted for ${countLabel(count, 'rebuild')} in this session.`
      : ` 本会话因此重建 ${count} 次。`,
    totalWait: pick('Total wait time', '你的等待合计'),
    turnStats: (count, average, max) => en
      ? `${countLabel(count, 'turn')} · Average ${average} · Longest ${max}`
      : `${count} 轮 · 平均 ${average} · 最长 ${max}`,
    waitTip: pick(
      'Time from sending a message to receiving the full reply, using the gateway’s recorded duration for turns you started.',
      '每轮从你发出消息到回复完成的时间（取网关记录的 duration），只算你发起的轮次'
    ),
    modelShare: (share, calls) => en ? `${share} · ${countLabel(calls, 'call')}` : `占 ${share} · ${calls} 次调用`,
    modelTimeTip: pick(
      'Includes the full API request, from sending it through queueing, time to first token, reasoning and the last output token.',
      'API 请求从发出到收完：排队、首字等待、思考和输出都在里面'
    ),
    toolShare: (share, calls) => en ? `${share} · ${countLabel(calls, 'tool call')}` : `占 ${share} · ${calls} 次`,
    toolTimeTip: pick('Overlapping tool calls count once toward elapsed time.', '并行的工具按时间并集计，不重复累加'),
    clarifyShare: share => en ? `${share} · Waiting for your answer to clarify` : `占 ${share} · clarify 提问后等你作答`,
    noQuestions: pick('No clarification requests this session', '本会话没有向你提问'),
    callDuration: pick('Call duration', '单次调用总时长'),
    latencyStats: (p90, max) => en ? `Median · P90 ${p90} · Longest ${max}` : `中位 · P90 ${p90} · 最长 ${max}`,
    durationTip: pick(
      'Hermes measures from sending the request to receiving the full response, including upload, queueing, first-token wait, reasoning, output and retries within the call.',
      'Hermes 本地计时：从发出请求到完整响应收完，含上传、排队、首字等待、思考、全部输出和本次调用内的重试'
    ),
    ttft: pick('Time to first token (TTFT)', '首字延迟（TTFT）'),
    ttftStats: (p90, max, timed, total) => en
      ? `Median · P90 ${p90}s · Longest ${max}s · Recorded ${timed}/${total} calls`
      : `中位 · P90 ${p90}s · 最长 ${max}s · 已记录 ${timed}/${total} 次`,
    fetchingTimings: pick('Fetching timings from OpenRouter…', '正在向 OpenRouter 补查…'),
    routerOnly: pick('Available for OpenRouter calls only', '只有走 OpenRouter 的调用才有'),
    ttftTip: pick(
      'Uses the server-side latency field from OpenRouter /generation. Although documented as total latency, observed values stay around a few seconds regardless of output length, consistent with time to first token.',
      'OpenRouter /generation 的 latency 字段（服务端测量）。文档写的是“总延迟”，实测稳定在几秒、和输出长短无关，表现为首个 token 的到达时间'
    ),
    generationSpeed: pick('Generation speed', '纯生成速度'),
    overheadStats: (median, p90) => en
      ? `Network and local overhead: median ${median}s · P90 ${p90}s`
      : `网络与本地开销 中位 ${median}s · P90 ${p90}s`,
    generationSpeedTip: pick(
      'Output tokens (including reasoning) divided by generation_time minus time to first token. Network and local overhead is the local duration minus OpenRouter’s server time and includes upload, proxy and routing time.',
      '输出 token ÷（generation_time − 首字延迟），去掉了首字等待和网络开销；输出含思考 token。网络与本地开销 = 本地总时长 − OpenRouter 服务端时长（上传请求、走代理、路由）'
    ),
    waitBreakdown: pick('Wait time breakdown', '等待时间构成'),
    yourWait: pick('Your wait', '你的等待'),
    backgroundRuns: (runs, calls, duration) => en
      ? `Background review ran ${countLabel(runs, 'time')} after replies (${countLabel(calls, 'call')}, ${duration} of model time). It adds no time to your wait.`
      : `另有后台复盘 ${runs} 次（${calls} 次调用，模型 ${duration}），在回复之后运行，不占你的等待。`,
    noReviews: pick('No background reviews this session.', '本会话没有后台复盘。'),
    waitPerTurn: pick('Wait per turn', '每轮等待'),
    turnHover: count => en ? `${countLabel(count, 'turn')} · Hover for details` : `${count} 轮 · 悬停看明细`,
    timePerCall: pick('Duration per call', '每次调用耗时'),
    turnMarkers: calls => en ? `${countLabel(calls, 'call')} · Dashed lines mark new turns` : `${calls} 次 · 虚线 = 新一轮开始`,
    turnStart: number => en ? `Start of turn ${number}` : `第 ${number} 轮开始`,
    turnNumber: number => en ? `Turn ${number}` : `第 ${number} 轮`,
    unassigned: pick('Unassigned', '未归属'),
    unsplitCall: (number, time, latency, output, input, turn) => en
      ? `#${number} · ${time} · Total ${latency}s (no OpenRouter timing breakdown) · Output ${output} · Input ${input} · ${turn}`
      : `#${number} · ${time} · 总时长 ${latency}s（无 OpenRouter 分段）· 输出 ${output} · 输入 ${input} · ${turn}`,
    splitCall: (number, time, latency, ttft, stream, overhead) => en
      ? `#${number} · ${time} · Total ${latency}s = first token ${ttft}s + generation ${stream}s + network/local ${overhead}s`
      : `#${number} · ${time} · 总 ${latency}s = 首字 ${ttft}s + 生成 ${stream}s + 网络/本地 ${overhead}s`,
    timingTokens: (output, speed, input, turn) => en
      ? ` · Output ${output}${speed} · Input ${input} · ${turn}`
      : ` · 输出 ${output}${speed} · 输入 ${input} · ${turn}`,
    tokenRate: speed => en ? ` (${speed} tok/s)` : `（${speed} tok/s）`,
    firstTokenWait: pick('First-token wait', '首字等待'),
    generation: pick('Output generation', '生成输出'),
    overhead: pick('Network and local overhead', '网络与本地开销'),
    reviewGeneration: pick('Background review generation', '后台复盘的生成'),
    unsplit: pick('No breakdown (non-OpenRouter or unreconciled)', '未分段（非 OpenRouter / 未核对）'),
    toolTiming: pick('Tool duration', '工具耗时'),
    noTools: pick('No tool calls this session', '本会话没有工具调用'),
    total: pick('Total', '合计'),
    average: pick('Average', '平均'),
    longest: pick('Longest', '最长'),
    errors: pick('Errors', '出错'),
    timingNote: pick(
      'Model and tool durations in agent.log are reconstructed as intervals and grouped by turn. Overlapping time counts once, with model time first, then waiting for you, then tool execution.',
      '口径：数据来自 agent.log——每次模型调用和工具调用结束时都会记下耗时，这里还原成时间段后按轮归类。重叠部分按「模型 > 等你 > 工具」只算一次。'
    ),
    otherTimeNote: pick(
      ' Other includes prompt construction, context compression, retry delays and gateway overhead. Waiting for you counts clarify requests. Command approvals are included in the tool’s time.',
      '「其他」包括构建提示、上下文压缩、重试间隔和网关开销。「等你回复」只统计 clarify 提问；命令审批的等待算在对应工具里，单独拆不出来。'
    ),
    splitNote: pick(
      ' First-token and generation timings come from OpenRouter /generation (latency and generation_time). Network and local overhead is the Hermes duration minus OpenRouter server time.',
      '每次调用的「首字 / 生成」两段来自 OpenRouter /generation 的服务端计时（latency、generation_time），「网络与本地开销」= Hermes 本地总时长 − OpenRouter 服务端时长。'
    ),

    // Usage history and calendar
    all: pick('All', '全部'),
    month: month => en ? MONTHS[month - 1] : `${month}月`,
    calendarCost: (day, cost, known, calls) => en
      ? `${day} · Cost ${cost} (${known}/${calls} calls reconciled)`
      : `${day} · 花费 ${cost}（已核对实扣 ${known}/${calls} 次）`,
    estimateSuffix: amount => en ? ` · Estimate ${amount}` : ` · 估算 ${amount}`,
    auxSuffix: amount => en ? ` · Includes auxiliary tasks ${amount}` : ` · 含辅助任务 ${amount}`,
    calendarTokens: (day, total, input, cached, output, calls) => en
      ? `${day} · ${total} tokens · Input ${input} (cached ${cached}) · Output ${output} · ${countLabel(calls, 'call')}`
      : `${day} · 共 ${total} Token · 输入 ${input}（缓存 ${cached}）· 输出 ${output} · ${calls} 次调用`,
    costActivity: pick('Cost Activity (actual-first)', '花费活动（实扣优先）'),
    tokenActivity: pick('Token Activity', 'Token 活动'),
    listSeparator: pick(', ', '、'),
    sevenDays: pick('7 days', '7 天'),
    thirtyDays: pick('30 days', '30 天'),
    sixtyDays: pick('60 days', '60 天'),
    todayActualFirst: pick('Today (actual-first)', '今日（实扣优先）'),
    countCalls: count => en ? `${countLabel(count, 'call')}` : `${count} 次调用`,
    todayTip: profiles => en
      ? `${profiles}. Reconciled calls use OpenRouter charges. Other calls use estimates. Local agent.log entries are grouped by local calendar day.`
      : `${profiles}，已核对实扣的调用按 OpenRouter 实扣，未核对才用估算；本机 agent.log，按本地自然日`,
    allProfiles: names => en ? `All profiles (${names})` : `全部 profile 合计（${names}）`,
    lastWeek: pick('Last 7 days', '近 7 天'),
    lastDays: days => en ? `Last ${days} days` : `近 ${days} 天`,
    dailyAverage: (cost, days) => en
      ? `Daily average ${cost} (${countLabel(days, 'active day')})`
      : `日均 ${cost}（${days} 个活跃日）`,
    routerToday: pick('OpenRouter charges today', 'OpenRouter 今日实扣'),
    keyWeek: amount => en ? `This week ${amount} · UTC days` : `本周 ${amount} · UTC 日界`,
    reading: pick('Loading…', '读取中…'),
    noRouterKey: pick('No OpenRouter key', '无 OpenRouter key'),
    keyUsageTip: pick(
      'Key usage resets at midnight UTC. Profiles sharing a key contribute to the same total.',
      'Key 级真实用量（按 UTC 零点切日；若多个 profile 共用同一把 key，数值为共用合计）'
    ),
    recentSessions: pick('Recent sessions', '最近会话'),
    recentSessionHint: count => en
      ? `${countLabel(count, 'session')} · Sorted by last activity · Click for full costs`
      : `${count} 个 · 按最近活动排序 · 点击查看完整费用`,
    noSessions: pick('No sessions in the selected period', '所选时间范围内没有会话'),
    session: pick('Session', '会话'),
    costByModel: pick('Cost by model (actual-first)', '各模型花费（实扣优先）'),
    dailyCost: pick('Daily cost (actual-first)', '每日费用（实扣优先）'),
    rangeCompressions: (days, compressions) => en
      ? `${countLabel(days, 'day')} · ${countLabel(compressions, 'compression')}`
      : `${days} 天 · 压缩 ${compressions} 次`,
    dayDetail: (day, cost, converted, calls, input, cached, output) => en
      ? `${day} · Cost (actual-first) ${cost}${converted} · ${countLabel(calls, 'call')} · Input ${input} (${cached} cached) · Output ${output}`
      : `${day} · 实扣优先 ${cost}${converted} · ${calls} 次调用 · 输入 ${input}（缓存 ${cached}）· 输出 ${output}`,
    reconciledSuffix: (amount, count) => en
      ? ` · Reconciled charges ${amount} (${countLabel(count, 'call')})`
      : ` · 已核对实扣 ${amount}（${count} 次）`,
    otherAux: pick('Other + auxiliary tasks', '其他 + 辅助任务'),
    byModel: pick('By model', '按模型'),
    modelMetricsNote: pick(
      'Cost includes auxiliary tasks. Token counts, cache hits and latency cover logged calls.',
      '费用含辅助任务；Token / 缓存 / 延迟为日志调用'
    ),
    logAndAux: (logged, aux) => en
      ? `${countLabel(logged, 'logged call')} + ${countLabel(aux, 'auxiliary call')}`
      : `${logged} 次日志调用 + ${aux} 次辅助调用`,
    cache: pick('Cache', '缓存'),
    avgDuration: pick('Average duration', '平均总时长'),
    speed: pick('Speed', '速度'),
    speedTip: pick(
      'Output tokens divided by total call duration, including first-token wait and reasoning.',
      '输出 token ÷ 调用总时长（含首字等待、思考）'
    ),
    actualFirst: pick('Actual-first', '实扣优先'),
    bySource: pick('By source', '按来源'),
    topSessions: pick('Most expensive sessions', '最贵的会话'),
    sessionDrilldown: pick('Click a session to view costs and context', '点击查看该会话的费用与上下文'),
    historyNote: (logs, earliest) => en
      ? `${logs} (earliest entry: ${earliest}). Reconciled calls use OpenRouter charges. Other calls use serving endpoint estimates that account for cache writes and long-context pricing tiers.`
      : `${logs}（最早 ${earliest}）。费用优先用 OpenRouter 实扣（已核对的调用），未核对的才按实服务端点费率估算；估算已修正缓存写入双重计价与长上下文档位误判。`,
    allLogs: names => en ? `Logs from all local profiles (${names})` : `数据合计本机全部 profile（${names}）的日志`,
    profileLog: profile => en ? `Data from agent.log for profile ${profile}` : `数据来自 ${profile} profile 的 agent.log`,
    auxHistory: amount => en
      ? ` Auxiliary tasks such as title generation, compression and vision (${amount}) come from each profile’s state.db and are grouped by their last active day.`
      : ` 标题生成 / 压缩 / 视觉等辅助任务（${amount}）取自对应 state.db，按最后活动日归档。`,

    // Balance
    fetchedAt: time => en ? `Last checked ${time}` : `查询于 ${time}`,
    querying: pick('Checking…', '查询中…'),
    queryAgain: pick('Check again', '重新查询'),
    partialFailure: pick('Some requests failed', '部分失败'),
    noOpenRouter: pick('OPENROUTER_API_KEY is not configured', '未配置 OPENROUTER_API_KEY'),
    accountBalance: pick('Account balance', '账户余额'),
    creditTotals: (total, used) => en ? `Total credits ${total} · Used ${used}` : `累计充值 ${total} · 已用 ${used}`,
    keyToday: pick('Key usage today', 'Key 今日用量'),
    keyThisWeek: pick('Key usage this week', 'Key 本周'),
    thisMonth: amount => en ? `This month ${amount}` : `本月 ${amount}`,
    keyLimit: reset => en ? `Key limit (${reset})` : `Key 限额（${reset}）`,
    weekly: pick('weekly', '每周'),
    noReset: pick('no reset', '不重置'),
    remainingLimit: (remaining, limit) => en ? `${remaining} remaining of ${limit}` : `剩 ${remaining} / ${limit}`,
    keyTotal: amount => en ? `Total key usage ${amount}` : `Key 累计用量 ${amount}`,
    deepseekDirect: pick('DeepSeek direct', 'DeepSeek 官方'),
    noDeepSeek: pick('DEEPSEEK_API_KEY is not configured', '未配置 DEEPSEEK_API_KEY'),
    currencyBalance: currency => en ? `Balance (${currency})` : `余额（${currency}）`,
    deepseekCredits: (paid, granted, status) => en
      ? `Topped up ${paid} · Granted ${granted}${status}`
      : `充值 ${paid} · 赠送 ${granted}${status}`,
    insufficient: pick(' · Insufficient balance', ' · 余额不足'),
    accountNote: pick(
      'OpenRouter key usage resets at midnight UTC. Profiles sharing a key can show a higher total than a single profile’s log estimate. The account balance includes spending across all keys.',
      'OpenRouter 的 Key 用量按 UTC 零点切日；若多个 profile 共用同一把 key，数值会大于单个 profile 日志的估算。账户余额是整个账户口径，账户下其他 key 的消耗也会扣在这里。'
    ),
    fxNote: (source, date, rate) => en
      ? ` CNY amounts use the ${source} reference rate for ${date}: 1 USD = ${rate} CNY.`
      : ` 人民币按 ${source} ${date} 参考汇率 1 USD = ${rate} CNY 折算，仅供参考。`,
    readonlyAccount: pick(
      ' These read-only queries are free. API keys stay in the backend process.',
      ' 全部为只读查询，不产生费用；API key 只在后端进程内使用。'
    ),

    // Page, pane and registration
    sessionCost: pick('Session Cost', '本会话费用'),
    context: pick('Context', '上下文'),
    timing: pick('Timing', '耗时'),
    history: pick('History', '历史'),
    balance: pick('Balance', '余额'),
    title: pick('Usage Meter', '费用与上下文'),
    backToChat: pick('Back to focused chat', '回到当前对话'),
    openChat: pick('Open chat', '打开对话'),
    refresh: pick('Refresh', '刷新'),
    noFocus: pick('No focused chat', '没有聚焦的对话'),
    openSessionHelp: pick(
      'Open a chat to see its costs and context. History and Balance are available at any time.',
      '打开一个对话后再看本会话费用与上下文；历史与余额不受影响。'
    ),
    paneOpenChatHelp: pick('Open a chat to see its costs and context.', '打开一个对话即可看到本会话费用与上下文。'),
    reconciledFraction: (known, total) => en ? `${known}/${total} calls` : `${known}/${total} 次`,
    cacheHit: pick('Cache hit rate', '缓存命中'),
    currentTurnWait: pick('Wait this turn', '本轮已等待'),
    lastTurnWait: pick('Wait last turn', '上一轮等待'),
    paneTiming: (total, model, tools, user) => en
      ? `${total} · Model ${model} · Tools ${tools}${user}`
      : `${total} · 模型 ${model} · 工具 ${tools}${user}`,
    userWaitSuffix: wait => en ? ` · Waiting for you ${wait}` : ` · 等你 ${wait}`,
    recentInput: count => en ? `Input per request (last ${count})` : `每次请求输入（最近 ${count} 次）`,
    paneCall: (number, time, input, output, cost) => en
      ? `#${number} ${time} · Input ${input} · Output ${output} · ${cost}`
      : `#${number} ${time} · 输入 ${input} · 输出 ${output} · ${cost}`,
    topCalls: pick('Most expensive calls', '最贵的调用'),
    costDetails: pick('Cost details', '费用明细'),
    todaySuffix: amount => en ? ` · Today ${amount}` : ` · 今日 ${amount}`,
    chipTip: pick(
      'Session estimate and today’s total across all local profiles, by local calendar day. Reconciled calls use actual charges, and other calls use estimates. Click to open Usage Meter.',
      '本会话估算 · 今日合计（实扣优先：已核对的按实扣，未核对按估算；本机全部 profile 日志，按本地自然日）— 点击打开「费用与上下文」'
    ),
    pluginDescription: pick(
      'Session and recent costs by model, reconciled charges, context breakdown and trends, daily history and account balances.',
      '本会话与最近会话费用（按模型、实扣优先）、上下文构成与趋势、每日历史、账户余额。'
    ),
    usage: pick('Usage', '用量'),
    openMeter: pick('Open Usage Meter', '打开 费用与上下文'),
    reconcileCommand: pick('Usage Meter: Reconcile last 2d OpenRouter actuals', '费用与上下文：核对近 2 天 OpenRouter 实扣'),
    reconciledToast: (count, remaining) => en
      ? `Reconciled ${countLabel(count, 'call')}${remaining}`
      : `已核对 ${count} 次调用${remaining}`,
    remainingSuffix: count => en ? `, ${count} remaining` : `，还剩 ${count}`
  }
}

function makeLabels(ui) {
  return {
    costParts: [
      { key: 'input', label: ui.uncachedInput, color: C.input },
      { key: 'cache_read', label: ui.cacheRead, color: C.cacheRead },
      { key: 'cache_write', label: ui.cacheWrite, color: C.cacheWrite },
      { key: 'output', label: ui.output, color: C.output }
    ],
    timeParts: [
      { key: 'model', label: ui.modelTime, color: 'var(--ui-blue)' },
      { key: 'tools', label: ui.toolTime, color: C.input },
      { key: 'wait_user', label: ui.waitUser, color: C.warn },
      { key: 'other', label: ui.other, color: 'var(--ui-text-quaternary)' }
    ],
    taskLabels: {
      main: ui.mainLoop,
      background_review: ui.backgroundReview,
      title_generation: ui.titleGeneration,
      compression: ui.compression,
      vision: ui.vision,
      image_generation: ui.imageGeneration,
      approval: ui.approval
    },
    sourceLabels: {
      desktop: ui.desktop, gui: ui.desktop, local: ui.local, api_server: ui.apiServer,
      qqbot: 'QQ', cron: ui.cron, subagent: ui.subagent, kanban: ui.kanban,
      cli: 'CLI', oneshot: ui.oneshot, unknown: ui.unknown
    },
    categoryLabels: {
      system_prompt: ui.systemPrompt,
      tool_definitions: ui.toolDefinitions,
      rules: ui.rules,
      skills: ui.skills,
      mcp: 'MCP',
      subagent_definitions: ui.subagentDefinitions,
      memory: ui.memory,
      conversation: ui.conversation
    },
    kindLabels: { user: '', system: ui.systemTurn },
    missReasons: { idle: ui.idleReason, model_switch: ui.switchReason, other: ui.otherReason },
    tabs: [
      { id: 'cost', label: ui.sessionCost },
      { id: 'context', label: ui.context },
      { id: 'timing', label: ui.timing },
      { id: 'history', label: ui.history },
      { id: 'account', label: ui.balance }
    ]
  }
}

const messages = Object.fromEntries(['en', 'zh'].map(lang => {
  const ui = makeMessages(lang)
  return [lang, { ...ui, ...makeLabels(ui) }]
}))
const LanguageContext = createContext(messages.en)
const MeterPage = withLanguage(PageContent)
const MeterPane = withLanguage(PaneContent)
const StatusChip = withLanguage(ChipContent)

function notifyFailure(label, error) {
  const ui = currentMessages()
  const detail = String(error?.message || error || '')
  host.notifyError?.([ui[label], detail === 'OPENROUTER_API_KEY 未配置' ? ui.noOpenRouter : detail].filter(Boolean).join(' · '))
}

async function reconcileRecent() {
  try {
    const r = await api('/reconcile', { method: 'POST', body: { days: 2, limit: 2000 }, timeoutMs: 300_000 })
    if (r.ok === false) throw new Error(r.error)
    const ui = currentMessages()
    host.notify({ kind: 'info', message: ui.reconciledToast(r.fetched, r.remaining ? ui.remainingSuffix(r.remaining) : '') })
    invalidate()
  } catch (error) {
    notifyFailure('reconcileFailed', error)
  }
}

// ── registration ─────────────────────────────────────────────────────────────────────────────
export default {
  id: ID,
  get name() { return currentMessages().title },
  get description() { return currentMessages().pluginDescription },
  register(ctx) {
    rest = ctx.rest
    store = ctx.storage
    const ui = messages[resolveLang(store?.get('lang', 'auto'))]
    reconciled.clear()

    ctx.registerMany([
      { id: 'page', area: ROUTES_AREA, data: { path: ROUTE }, render: () => h(MeterPage) },
      { id: 'nav', area: SIDEBAR_NAV_AREA, data: { path: ROUTE, label: ui.title, codicon: 'graph' } },
      { id: 'chip', area: STATUSBAR_AREAS.right, order: 118, render: () => h(StatusChip) },
      {
        id: 'pane',
        area: PANES_AREA,
        title: ui.usage,
        data: { placement: 'right', collapsible: true, hideOnly: true, width: '300px', minWidth: '240px' },
        render: () => h(MeterPane)
      },
      {
        id: 'open',
        area: PALETTE_AREA,
        data: { id: 'usage-meter.open', label: ui.openMeter, keywords: ['cost', 'usage', 'context', '费用', '上下文', '余额', 'token'], run: () => host.navigate(ROUTE) }
      },
      {
        id: 'reconcile-today',
        area: PALETTE_AREA,
        data: {
          id: 'usage-meter.reconcile',
          label: ui.reconcileCommand,
          keywords: ['reconcile', 'openrouter', 'actuals', '核对', '实扣'],
          run: reconcileRecent
        }
      }
    ])

    // After each finished turn: pull the new calls' actual cost, then refresh every view.
    let timer = null
    ctx.onEvent('message.complete', () => {
      timer?.()
      timer = ctx.setTimeout(() => {
        const sid = host.state.focusedStoredSessionId.get()
        const done = () => invalidate()
        if (sid) api('/reconcile', { method: 'POST', body: { sid, limit: 50 }, timeoutMs: 60_000 }).then(done, done)
        else done()
      }, 2500)
    })
  }
}
