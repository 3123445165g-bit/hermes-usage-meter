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
import { createElement as h, Fragment, useEffect, useMemo, useState } from 'react'

const ID = 'usage-meter'
const ROUTE = '/usage-meter'

// ── plugin-scoped doors, bound in register() ─────────────────────────────────────────────────
let rest = null
let store = null
const reconciled = new Set() // sids auto-reconciled once per load

// Every backend read is addressed at the FOCUSED chat's owner profile (`p=`): the desktop's shared
// backend may be launched as another profile, and `ctx.rest`'s ambient profile can lag tab focus.
const ownerProfile = () => host.state.focusedSessionProfile?.get?.() || ''

function api(path, opts = {}, profile = ownerProfile()) {
  if (!rest) return Promise.reject(new Error('插件尚未注册'))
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
const clock = ts => new Date(ts * 1000).toLocaleTimeString('zh-CN', { hour12: false })
const stamp = ts =>
  new Date(ts * 1000).toLocaleString('zh-CN', {
    hour12: false,
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  })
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
const COST_PARTS = [
  { key: 'input', label: '未缓存输入', color: C.input },
  { key: 'cache_read', label: '缓存读取', color: C.cacheRead },
  { key: 'cache_write', label: '缓存写入', color: C.cacheWrite },
  { key: 'output', label: '输出', color: C.output }
]
const TASK_LABEL = {
  main: '主循环',
  background_review: '后台复盘',
  title_generation: '标题生成',
  compression: '上下文压缩',
  vision: '视觉',
  image_generation: '图像生成',
  approval: '审批'
}
const SOURCE_LABEL = { desktop: '桌面端', qqbot: 'QQ', cron: '定时任务', subagent: '子代理', kanban: '看板', cli: 'CLI', oneshot: '单次', unknown: '未知' }
// `session.context_breakdown` category ids → Chinese (the gateway sends its own English labels).
const CAT_LABEL = {
  system_prompt: '系统提示',
  tool_definitions: '工具定义',
  rules: '规则文件',
  skills: '技能',
  mcp: 'MCP',
  subagent_definitions: '子代理定义',
  memory: '记忆',
  conversation: '对话'
}
const liveCats = b => (b?.categories || []).filter(c => c.tokens > 0).map(c => ({ ...c, label: CAT_LABEL[c.id] || c.label }))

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
  const [hover, setHover] = useState(null)
  const max = maxValue || Math.max(1, ...items.map(it => segments(it).reduce((a, s) => a + Math.max(0, s.value), 0)))
  if (!items.length) return h('div', { style: { ...S.small, padding: '24px 0', textAlign: 'center' } }, emptyText || '暂无数据')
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
      shown == null ? '悬停柱子查看明细' + (onSelect ? '，点击固定' : '') : detail(items[shown], shown)
    )
  )
}

function Table({ columns, rows, empty = '暂无数据', maxHeight }) {
  if (!rows.length) return h('div', { style: { ...S.small, padding: '12px 0' } }, empty)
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

function Loading({ text = '加载中…' }) {
  return h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, padding: 24, ...S.small } }, h(GlyphSpinner, null), text)
}

function Failure({ error }) {
  const msg = String(error?.message || error || '')
  const unmounted = /404|not found/i.test(msg)
  return h(ErrorState, {
    title: unmounted ? '用量后端未启用' : '读取失败',
    description: unmounted
      ? '在终端运行 hermes plugins enable usage-meter，然后重启 Hermes 后端（或桌面端）。'
      : msg.slice(0, 300)
  })
}

// ── derived ──────────────────────────────────────────────────────────────────────────────────
const callCost = c => (isNum(c.actual) ? c.actual : c.est?.total ?? 0)
// History figures prefer the reconciled OpenRouter charge; only un-reconciled calls fall back to
// the estimate. `used` is added by the backend; `est` stays available for the tooltip.
const rangeCost = t => (isNum(t?.used) ? t.used : t?.est || 0)
const dayModels = d => d?.models_used || d?.models || {}
const modelCostLabel = r => {
  const logCalls = isNum(r.log_calls) ? r.log_calls : r.calls || 0
  const hasDbEstimate = (r.aux_est || 0) > 0 || (r.sub_est || 0) > 0
  return logCalls > 0 && r.unpriced >= logCalls && !r.actual_known && !hasDbEstimate ? '无价目' : usd(rangeCost(r))
}
const modelTip = r => [
  `估算 ${usd(r.est)}`,
  r.actual_known ? `已核对实扣 ${usd(r.actual)}（${r.actual_known}/${r.log_calls ?? r.calls} 次日志调用）` : null,
  r.aux_est ? `辅助任务估算 ${usd(r.aux_est)}` : null,
  r.sub_est ? `子代理估算 ${usd(r.sub_est)}` : null,
  r.unpriced ? `无价目 ${r.unpriced} 次` : null
].filter(Boolean).join(' · ')
const sessionCostTip = r => [
  `估算 ${usd(r.est)}`,
  r.actual_known ? `已核对实扣 ${usd(r.actual)}（${r.actual_known} 次）` : null,
  r.aux ? `含辅助任务估算 ${usd(r.aux)}` : null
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

function callDetail(c) {
  if (!c) return ''
  const est = c.est?.total
  return [
    `#${c.i} · ${clock(c.ts)} · ${shortModel(c.model)}${c.up ? ' · ' + c.up : ''}`,
    `输入 ${tok(c.prompt)}（缓存读 ${tok(c.cr)} / 写 ${tok(c.cw)} / 未缓存 ${tok(c.uncached)}）· 输出 ${tok(c.out)} · ${c.lat}s`,
    `估算 ${usd(est)}${c.est_src ? '（' + String(c.est_src).replace('endpoints:', '') + ' 端点价）' : ''}${isNum(c.actual) ? ` · 实扣 ${usd(c.actual)}` : ''}`
  ].join('　')
}

// ── tab: 本会话费用 ──────────────────────────────────────────────────────────────────────────
function CostTab({ sid, profile }) {
  const q = useSession(sid, profile)
  const fx = useFx()
  const [pinned, setPinned] = useState(null)
  useAutoReconcile(sid, q.data, profile)
  if (q.isLoading) return h(Loading)
  if (q.error) return h(Failure, { error: q.error })
  const d = q.data
  const t = d.totals
  const head = sessionHeadline(d)
  const parts = COST_PARTS.map(p => ({ ...p, value: t[`est_${p.key}`] || 0 }))
  const saved = (t.no_cache || 0) - (t.est || 0)
  const drift = t.actual_known ? pctOf(t.actual - t.actual_est_twin, t.actual_est_twin) : null
  const calls = d.calls
  const tasks = [
    ...d.tasks.map(x => ({ key: 'task:' + x.task + x.model, name: TASK_LABEL[x.task] || x.task, model: x.model, calls: x.calls, tokens: x.tokens, est: x.est })),
    ...d.subagents.map(s => ({ key: 'sub:' + s.id, name: '子代理 · ' + (s.title || s.id), model: s.model, calls: s.calls, tokens: s.tokens, est: s.est }))
  ]
  return h(
    Fragment,
    null,
    h(
      KpiRow,
      null,
      h(Kpi, {
        label: '估算费用',
        value: usd(head.est),
        sub: [cny(head.est, fx), head.aux || head.sub ? `辅助 ${usd(head.aux)} · 子代理 ${usd(head.sub)}` : null].filter(Boolean).join(' · '),
        tip: '主循环与后台复盘按 agent.log 逐次调用，乘「实际服务该请求的上游端点」费率（OpenRouter endpoints 价，含时段加价）；标题生成/压缩/视觉与子代理取 state.db 估算'
      }),
      h(Kpi, {
        label: '实扣（OpenRouter）',
        value: t.actual_known ? usd(t.actual) : '—',
        sub: t.with_gen
          ? `已核对 ${t.actual_known}/${t.with_gen} 次${isNum(drift) ? ` · 与估算差 ${Math.abs(drift) < 0.05 ? '0.0%' : (drift >= 0 ? '+' : '') + drift.toFixed(1) + '%'}` : ''}`
          : '无 OpenRouter 调用',
        tip: '逐条查询 OpenRouter /generation 的 total_cost（只读、不计费）'
      }),
      h(Kpi, { label: '调用次数', value: String(t.calls), sub: t.calls ? `平均 ${(t.lat / t.calls).toFixed(1)}s` : null }),
      h(Kpi, { label: 'Token 用量', value: tok(t.prompt + t.out), sub: `输入 ${tok(t.prompt)} · 输出 ${tok(t.out)}` }),
      h(Kpi, {
        label: '缓存命中率',
        value: pct(t.cache_hit_pct),
        sub: saved > 0 ? `缓存省下 ${usd(saved)}` : null,
        tip: '缓存读取 ÷ 全部输入；“省下”= 同样 token 全按未缓存价计 − 实际估算'
      })
    ),
    h(
      'div',
      { style: S.row },
      h(
        Card,
        { title: '费用构成', style: { flex: '1 1 300px' } },
        h(
          'div',
          { style: { display: 'flex', gap: 18, alignItems: 'center' } },
          h(Donut, { parts, center: usd(t.est), sub: '主循环估算' }),
          h('div', { style: { flex: 1, minWidth: 0 } }, h(Legend, { parts, fmt: usd }))
        ),
        h(
          'div',
          { style: { marginTop: 14 } },
          h('div', { style: { ...S.small, marginBottom: 4 } }, `Token 构成（输入 ${tok(t.prompt)}）`),
          h(HBar, {
            parts: [
              { label: '缓存读取', value: t.cr, color: C.cacheRead, fmt: tok },
              { label: '缓存写入', value: t.cw, color: C.cacheWrite, fmt: tok },
              { label: '未缓存输入', value: t.uncached, color: C.input, fmt: tok },
              { label: '输出', value: t.out, color: C.output, fmt: tok }
            ]
          })
        )
      ),
      h(
        Card,
        { title: '每次调用费用', right: calls.length ? `${calls.length} 次 · 最高 ${usd(Math.max(...calls.map(callCost)))}` : null, style: { flex: '2 1 420px' } },
        h(Bars, {
          items: calls,
          segments: c => COST_PARTS.map(p => ({ value: c.est ? c.est[p.key] : callCost(c), color: p.color })),
          detail: callDetail,
          selected: pinned,
          onSelect: i => setPinned(pinned === i ? null : i),
          markers: (c, i) => (i > 0 && calls[i - 1].model !== c.model ? { label: `切换模型 → ${c.model}`, color: C.accent } : null)
        })
      )
    ),
    Array.isArray(d.by_model)
      ? h(
          Card,
          {
            title: '按模型（实扣优先）',
            style: { marginTop: 12 },
            right: `含辅助任务与子代理 · 合计 ${usd(d.by_model.reduce((sum, m) => sum + rangeCost(m), 0))}`
          },
          h(Table, {
            columns: [
              { key: 'model', label: '模型', render: r => h('span', { title: r.model }, shortModel(r.model)) },
              { key: 'calls', label: '调用', align: 'right' },
              { key: 'tokens', label: 'Token', align: 'right', render: r => tok(r.tokens) },
              { key: 'used', label: '花费', align: 'right', render: modelCostLabel, title: modelTip },
              { key: 'share', label: '占比', align: 'right', render: r => pct(pctOf(rangeCost(r), d.by_model.reduce((sum, m) => sum + rangeCost(m), 0))) }
            ],
            rows: d.by_model.map(m => ({ ...m, key: m.model }))
          })
        )
      : null,
    h(
      Card,
      { title: '任务拆分', style: { marginTop: 12 } },
      h(Table, {
        columns: [
          { key: 'name', label: '来源', render: r => h('span', { title: r.name }, tail(r.name, 48)) },
          { key: 'model', label: '模型', render: r => shortModel(r.model) },
          { key: 'calls', label: '调用', align: 'right' },
          { key: 'tokens', label: 'Token', align: 'right', render: r => tok(r.tokens) },
          { key: 'est', label: '估算', align: 'right', render: r => usd(r.est) },
          { key: 'share', label: '占比', align: 'right', render: r => pct(pctOf(r.est, head.est)) }
        ],
        rows: tasks
      })
    ),
    h(
      Details,
      { summary: `逐次调用明细 · ${calls.length}` },
      h(Table, {
        maxHeight: 420,
        columns: [
          { key: 'i', label: '#', align: 'right' },
          { key: 'ts', label: '时间', render: r => clock(r.ts) },
          { key: 'model', label: '模型', render: r => shortModel(r.model) },
          { key: 'up', label: '上游', render: r => tail(r.up || '', 22), title: r => r.up || '' },
          { key: 'prompt', label: '输入', align: 'right', render: r => tok(r.prompt) },
          { key: 'cr', label: '缓存读', align: 'right', render: r => tok(r.cr) },
          { key: 'cw', label: '缓存写', align: 'right', render: r => tok(r.cw) },
          { key: 'uncached', label: '未缓存', align: 'right', render: r => tok(r.uncached) },
          { key: 'out', label: '输出', align: 'right', render: r => tok(r.out) },
          { key: 'lat', label: '延迟', align: 'right', render: r => r.lat + 's' },
          { key: 'est', label: '估算', align: 'right', title: r => r.est_src || '', render: r => usd(r.est?.total) },
          { key: 'actual', label: '实扣', align: 'right', render: r => usd(r.actual) }
        ],
        rows: [...calls].reverse().map(c => ({ ...c, key: c.i }))
      })
    ),
    h(
      Note,
      null,
      `估算口径：该请求实际由哪个上游服务（agent.log 的 upstream=）就用哪个端点的费率（OpenRouter endpoints 价，含 utc 时段加价）；拿不到上游时退回模型目录价。未缓存输入 / 缓存读 / 缓存写 / 输出分别计价 —— 目录价只是最便宜端点的标价，和真实扣费可差 4 倍以上，所以这里不再用它。` +
        (d.log_covers_session ? '' : ' 注意：agent.log 只保留最近约 4 个轮转文件，本会话较早的调用可能已不在日志里，逐次数据不完整。') +
        (d.lineage.length > 1 ? ` 本会话经过 ${d.lineage.length - 1} 次压缩，已合并 ${d.lineage.length} 段。` : '')
    )
  )
}

// ── tab: 上下文 ──────────────────────────────────────────────────────────────────────────────
function CurrentContext({ sid, calls }) {
  const focused = useValue(host.state.focusedStoredSessionId)
  const isFocused = focused === sid
  const bq = useBreakdown(isFocused)
  const usage = useValue(host.state.focusedUsage)
  const b = isFocused ? bq.data : null
  const cats = liveCats(b)
  const last = calls[calls.length - 1]
  const used = b?.context_used || (isFocused ? usage?.context_used : null) || last?.prompt || 0
  const max = b?.context_max || (isFocused ? usage?.context_max : null) || 0
  const occ = max ? pctOf(used, max) : null
  return h(
    Card,
    {
      title: '当前上下文',
      right: max ? `${b?.context_estimated ? '≈' : ''}${tok(used)} / ${tok(max)} · ${pct(occ)}` : last ? `最近一次请求 ${tok(last.prompt)}` : null
    },
    max ? h(HBar, { height: 10, total: max, parts: cats.length ? cats.map(c => ({ key: c.id, label: c.label, value: c.tokens, color: c.color, fmt: tok })) : [{ label: '已用', value: used, color: C.accent, fmt: tok }] }) : null,
    cats.length
      ? h('div', { style: { marginTop: 12 } }, h(Legend, { parts: cats.map(c => ({ key: c.id, label: c.label, value: c.tokens, color: c.color })), fmt: v => '≈' + tok(v) }))
      : h('div', { style: { ...S.small, marginTop: 10 } }, isFocused ? (bq.isLoading ? '读取构成…' : '本会话的 agent 尚未在后端构建（发一条消息后可见构成）。') : '构成分解只对当前聚焦的对话可用。'),
    b?.context_files?.length
      ? h(
          'div',
          { style: { marginTop: 12 } },
          h('div', { style: { ...S.small, marginBottom: 4 } }, '上下文文件'),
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
        { key: 'user', label: '用户消息', value: roles.user, color: 'var(--ui-blue)' },
        { key: 'assistant', label: '助手正文', value: roles.assistant, color: C.output },
        { key: 'reasoning', label: '推理', value: roles.reasoning, color: C.warn },
        { key: 'tool_args', label: '工具调用参数', value: roles.tool_args, color: C.cacheWrite },
        { key: 'tool_result', label: '工具结果', value: roles.tool_result, color: C.input }
      ]
    : []
  const events = [
    ...d.events.filter(e => e.kind === 'compress_done').map(e => ({ ts: e.ts, kind: '压缩', text: `消息 ${e.before} → ${e.after}，压缩后约 ${tok(e.tokens)}`, sid: e.sid })),
    ...calls.filter((c, i) => i > 0 && calls[i - 1].model !== c.model).map(c => ({ ts: c.ts, kind: '切换模型', text: `${shortModel(c.model)}（第 ${c.i} 次调用）` })),
    ...d.segments.slice(1).map(s => ({ ts: s.started_at, kind: '新段', text: `压缩后续写为 ${s.id}` }))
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
        { title: '窗口内消息构成', right: roles ? `≈${tok(roleParts.reduce((a, p) => a + p.value, 0))}` : null },
        roles
          ? h(Fragment, null, h(HBar, { height: 10, parts: roleParts.map(p => ({ ...p, fmt: tok })) }), h('div', { style: { marginTop: 12 } }, h(Legend, { parts: roleParts, fmt: v => '≈' + tok(v) })))
          : cq.error
            ? h(Failure, { error: cq.error })
            : h(Loading),
        ctx && h(Note, null, `${ctx.turns} 轮用户输入 · ${ctx.messages} 条消息。按字符粗估（CJK 1 字≈1 token），只统计当前段仍在窗口内的消息；系统提示与工具定义见左侧。`)
      )
    ),
    h(
      Card,
      {
        title: '上下文趋势',
        style: { marginTop: 12 },
        right: h(
          Fragment,
          null,
          `峰值 ${tok(peak)}`,
          h(SegmentedControl, {
            options: [
              { id: 'total', label: '总量' },
              { id: 'delta', label: '增量' }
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
            markers: (c, i) => (compressAt.has(i) ? { label: '✂ 上下文压缩', color: C.warn } : i > 0 && series[i - 1].model !== c.model ? { label: '切换模型', color: C.accent } : null),
            detail: c => callDetail(c) + `　较上次 ${c.delta >= 0 ? '+' : ''}${tok(c.delta)}`
          })
        : h(Bars, {
            items: series,
            height: 170,
            selected: pinned,
            onSelect: i => setPinned(pinned === i ? null : i),
            segments: c => [{ value: Math.abs(c.delta), color: c.delta >= 0 ? C.input : C.output }],
            markers: (c, i) => (compressAt.has(i) ? { label: '✂ 上下文压缩', color: C.warn } : null),
            detail: c => `#${c.i} · ${clock(c.ts)} · 输入 ${tok(c.prompt)} · 较上次 ${c.delta >= 0 ? '+' : ''}${tok(c.delta)}（橙=增长，绿=回落）`
          }),
      h(
        'div',
        { style: { display: 'flex', gap: 14, flexWrap: 'wrap', ...S.small } },
        mode === 'total'
          ? [
              ['缓存读取', C.cacheRead],
              ['缓存写入', C.cacheWrite],
              ['未缓存输入', C.input],
              ['虚线 = 压缩 / 切换模型', C.warn]
            ].map(([l, c]) => h('span', { key: l, style: { display: 'inline-flex', alignItems: 'center', gap: 5 } }, h(Dot, { color: c }), l))
          : null
      )
    ),
    h(
      'div',
      { style: { ...S.row, marginTop: 12 } },
      h(
        Card,
        { title: '上下文事件', right: `${events.length} 条` },
        h(Table, {
          maxHeight: 260,
          empty: '本会话没有压缩或模型切换',
          columns: [
            { key: 'ts', label: '时间', render: r => stamp(r.ts) },
            { key: 'kind', label: '类型' },
            { key: 'text', label: '说明', style: { whiteSpace: 'normal' } }
          ],
          rows: events
        })
      ),
      h(
        Card,
        { title: '工具调用', right: ctx ? `≈${tok(toolsTotal)} 进出上下文` : null },
        ctx
          ? h(Table, {
              maxHeight: 260,
              columns: [
                { key: 'name', label: '工具' },
                { key: 'calls', label: '次数', align: 'right' },
                { key: 'result_tokens', label: '结果≈', align: 'right', render: r => tok(r.result_tokens) },
                { key: 'arg_tokens', label: '参数≈', align: 'right', render: r => tok(r.arg_tokens) },
                { key: 'live_tokens', label: '仍在窗口≈', align: 'right', render: r => tok(r.live_tokens) },
                { key: 'share', label: '占比', align: 'right', render: r => pct(pctOf(r.result_tokens + r.arg_tokens, toolsTotal)) }
              ],
              rows: ctx.tools.map(x => ({ ...x, key: x.name }))
            })
          : h(Loading)
      )
    ),
    h(
      Card,
      {
        title: '文件活动',
        style: { marginTop: 12 },
        right: h('input', {
          value: filter,
          placeholder: '筛选路径…',
          onChange: e => setFilter(e.target.value),
          style: { width: 180, fontSize: 11, padding: '3px 6px', borderRadius: 4, border: `1px solid ${C.line2}`, background: 'transparent', color: C.text, outline: 'none' }
        })
      },
      ctx
        ? h(Table, {
            maxHeight: 320,
            empty: '本会话没有用文件工具读写文件（terminal 里的操作不计入）',
            columns: [
              { key: 'path', label: '路径', render: r => tail(r.path, 70), title: r => r.path },
              { key: 'read', label: '读', align: 'right', render: r => r.read || '' },
              { key: 'write', label: '写', align: 'right', render: r => r.write || '' },
              { key: 'edit', label: '改', align: 'right', render: r => r.edit || '' },
              { key: 'search', label: '搜', align: 'right', render: r => r.search || '' },
              { key: 'view', label: '看图', align: 'right', render: r => r.view || '' },
              { key: 'last', label: '最近', render: r => stamp(r.last) }
            ],
            rows: files.map(f => ({ ...f, key: f.path }))
          })
        : h(Loading)
    )
  )
}

// ── tab: 耗时（等待时间） ────────────────────────────────────────────────────────────────────
const TIME_PARTS = [
  { key: 'model', label: '模型生成', color: 'var(--ui-blue)' },
  { key: 'tools', label: '工具执行', color: C.input },
  { key: 'wait_user', label: '等你回复', color: C.warn },
  { key: 'other', label: '其他', color: 'var(--ui-text-quaternary)' }
]
const KIND_LABEL = { user: '', system: '系统触发' }
const SPLIT = { ttft: 'var(--ui-purple)', gen: 'var(--ui-blue)', overhead: 'var(--ui-cyan)', unknown: 'color-mix(in srgb, var(--ui-blue) 45%, transparent)' }

function TimingUnavailable({ error }) {
  const msg = String(error?.message || error || '')
  if (/404|not found|unknown op/i.test(msg))
    return h(ErrorState, {
      title: '耗时分析需要重启一次后端',
      description: '新版后端已经装好，但桌面端正在跑的后端进程还是旧代码。重启 Hermes 桌面端（或在状态栏 Backend 菜单里重启后端）后即可使用；之后后端代码更新都会自动热加载，不必再重启。'
    })
  return h(Failure, { error })
}

function TurnRow({ t, max }) {
  const label = `#${t.i} ${stamp(t.start)}${KIND_LABEL[t.kind] ? ' · ' + KIND_LABEL[t.kind] : ''}`
  const tip = [
    `${label}　${t.msg}`,
    `合计 ${dur(t.wall)}${t.ongoing ? '（进行中）' : ''} · 模型 ${dur(t.model)} · 工具 ${dur(t.tools)} · 等你 ${dur(t.wait_user)} · 其他 ${dur(t.other)}`,
    `${t.calls} 次模型调用 · ${t.tool_calls} 次工具调用（串行累计 ${dur(t.tool_serial)}）` +
      (t.top_tools?.length ? ' · 最耗时工具 ' + t.top_tools.map(([n, s]) => `${n} ${dur(s)}`).join(' / ') : '')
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
      h(HBar, { height: 10, total: t.wall || 1, parts: TIME_PARTS.map(p => ({ ...p, value: t[p.key], fmt: dur })), style: { width: `${Math.max(2, (100 * t.wall) / max)}%`, background: 'transparent' } })
    ),
    h('div', { style: { textAlign: 'right', ...S.num, color: t.ongoing ? C.accent : C.text } }, t.ongoing ? `${dur(t.wall)}…` : dur(t.wall))
  )
}

const MISS_REASON = { idle: '空闲超过 5 分钟', model_switch: '切换了模型', other: '其他（换上游 / 系统提示变化等）' }

// Idle time isn't free: once the prompt cache expires, the next call re-writes the whole context.
function CacheMissCard({ d }) {
  const misses = d.cache_misses
  if (!misses) return null // older backend build without the field
  const ev = d.cache_ttl_evidence || {}
  const idle = misses.filter(m => m.reason === 'idle')
  const ratios = misses.filter(m => isNum(m.cost) && isNum(m.extra) && m.cost > m.extra).map(m => m.cost / (m.cost - m.extra))
  const ratio = ratios.length ? Math.max(...ratios) : null
  const evidence =
    isNum(ev.under_miss_pct) && isNum(ev.over_miss_pct)
      ? `依据：本 profile 日志里的 Claude 调用，空闲 4 分 40 秒以内再请求的 ${ev.under_n} 次中只有 ${ev.under_miss_pct.toFixed(1)}% 完全未命中缓存；空闲 5 分 30 秒以上的 ${ev.over_n} 次中 ${ev.over_miss_pct.toFixed(1)}% 完全未命中。`
      : ''
  return h(
    Card,
    {
      title: '空闲导致的缓存重建',
      style: { marginTop: 12 },
      right: misses.length ? `${misses.length} 次 · 多花 ${usd(d.cache_miss_extra)}` : '本会话没有'
    },
    misses.length
      ? h(Table, {
          maxHeight: 240,
          columns: [
            { key: 'ts', label: '时间', render: r => stamp(r.ts) },
            { key: 'gap', label: '距上次请求', align: 'right', render: r => dur(r.gap) },
            { key: 'reason', label: '原因', render: r => MISS_REASON[r.reason] || r.reason },
            { key: 'cw', label: '重写缓存', align: 'right', render: r => tok(r.cw) },
            { key: 'cost', label: '这次花费', align: 'right', render: r => usd(r.cost) },
            { key: 'extra', label: '比命中多花', align: 'right', render: r => usd(r.extra) },
            { key: 'turn', label: '轮次', align: 'right', render: r => (r.turn ? `#${r.turn}` : '后台') }
          ],
          rows: misses.map((m, i) => ({ ...m, key: i }))
        })
      : null,
    h(
      Note,
      null,
      `Claude 的提示缓存默认约 5 分钟过期。两次请求间隔超过 5 分钟，下一次就要把整段上下文按「缓存写入」价重新写一遍，上下文越长越贵` +
        (isNum(ratio) ? `（本会话里最贵的一次 ≈ 命中时的 ${ratio.toFixed(0)} 倍）。` : '。') +
        (idle.length ? ` 本会话因此重建 ${idle.length} 次。` : '') +
        ' ' +
        evidence
    )
  )
}

function TimingTab({ sid, profile }) {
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
  const turnParts = TIME_PARTS.map(p => ({ ...p, value: tot[p.key] }))
  return h(
    Fragment,
    null,
    h(
      KpiRow,
      null,
      h(Kpi, {
        label: '你的等待合计',
        value: dur(tot.wall),
        sub: `${userTurns.length} 轮 · 平均 ${dur(d.turn_wall?.avg)} · 最长 ${dur(d.turn_wall?.max)}`,
        tip: '每轮从你发出消息到回复完成的时间（取网关记录的 duration），只算你发起的轮次'
      }),
      h(Kpi, { label: '模型生成', value: dur(tot.model), sub: `占 ${share('model')} · ${tot.calls} 次调用`, tip: 'API 请求从发出到收完：排队、首字等待、思考和输出都在里面' }),
      h(Kpi, { label: '工具执行', value: dur(tot.tools), sub: `占 ${share('tools')} · ${tot.tool_calls} 次`, tip: '并行的工具按时间并集计，不重复累加' }),
      h(Kpi, { label: '等你回复', value: dur(tot.wait_user), sub: tot.wait_user ? `占 ${share('wait_user')} · clarify 提问后等你作答` : '本会话没有向你提问', tone: tot.wait_user ? C.warn : undefined }),
      h(Kpi, {
        label: '单次调用总时长',
        value: isNum(lat.p50) ? `${lat.p50.toFixed(1)}s` : '—',
        sub: `中位 · P90 ${isNum(lat.p90) ? lat.p90.toFixed(1) + 's' : '—'} · 最长 ${isNum(lat.max) ? lat.max.toFixed(0) + 's' : '—'}`,
        tip: 'Hermes 本地计时：从发出请求到完整响应收完，含上传、排队、首字等待、思考、全部输出和本次调用内的重试'
      }),
      h(Kpi, {
        label: '首字延迟（TTFT）',
        value: isNum(sp.ttft_p50) ? `${sp.ttft_p50.toFixed(1)}s` : '—',
        sub: sp.timed
          ? `中位 · P90 ${sp.ttft_p90.toFixed(1)}s · 最长 ${sp.ttft_max.toFixed(1)}s · 已记录 ${sp.timed}/${sp.with_gen} 次`
          : sp.with_gen
            ? '正在向 OpenRouter 补查…'
            : '只有走 OpenRouter 的调用才有',
        tip: 'OpenRouter /generation 的 latency 字段（服务端测量）。文档写的是“总延迟”，实测稳定在几秒、和输出长短无关，表现为首个 token 的到达时间'
      }),
      h(Kpi, {
        label: '纯生成速度',
        value: isNum(sp.gen_tps) ? `${sp.gen_tps.toFixed(0)} tok/s` : '—',
        sub: isNum(sp.overhead_p50) ? `网络与本地开销 中位 ${sp.overhead_p50.toFixed(1)}s · P90 ${sp.overhead_p90.toFixed(1)}s` : null,
        tip: '输出 token ÷（generation_time − 首字延迟），去掉了首字等待和网络开销；输出含思考 token。网络与本地开销 = 本地总时长 − OpenRouter 服务端时长（上传请求、走代理、路由）'
      })
    ),
    h(
      'div',
      { style: S.row },
      h(
        Card,
        { title: '等待时间构成', style: { flex: '1 1 280px' } },
        h(
          'div',
          { style: { display: 'flex', gap: 18, alignItems: 'center' } },
          h(Donut, { parts: turnParts, center: dur(tot.wall), sub: '你的等待' }),
          h('div', { style: { flex: 1, minWidth: 0 } }, h(Legend, { parts: turnParts, fmt: dur }))
        ),
        h(
          Note,
          null,
          d.background?.calls
            ? `另有后台复盘 ${d.background.runs} 次（${d.background.calls} 次调用，模型 ${dur(d.background.model)}），在回复之后运行，不占你的等待。`
            : '本会话没有后台复盘。'
        )
      ),
      h(
        Card,
        { title: '每轮等待', right: `${d.turns.length} 轮 · 悬停看明细`, style: { flex: '2 1 460px' } },
        h(
          'div',
          { style: { maxHeight: 300, overflow: 'auto' } },
          [...d.turns].reverse().map(t => h(TurnRow, { key: t.i, t, max: maxWall }))
        ),
        h(
          'div',
          { style: { display: 'flex', gap: 14, flexWrap: 'wrap', marginTop: 6, ...S.small } },
          TIME_PARTS.map(p => h('span', { key: p.key, style: { display: 'inline-flex', alignItems: 'center', gap: 5 } }, h(Dot, { color: p.color }), p.label))
        )
      )
    ),
    h(
      Card,
      { title: '每次调用耗时', style: { marginTop: 12 }, right: `${d.calls.length} 次 · 虚线 = 新一轮开始` },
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
        markers: (c, i) => (firstOfTurn.has(i) ? { label: `第 ${c.turn} 轮开始`, color: C.accent } : null),
        detail: c => {
          const where = c.review ? '后台复盘' : c.turn ? `第 ${c.turn} 轮` : '未归属'
          if (!(isNum(c.ttft) && isNum(c.gen)))
            return `#${c.i} · ${clock(c.ts)} · 总时长 ${c.lat.toFixed(1)}s（无 OpenRouter 分段）· 输出 ${tok(c.out)} · 输入 ${tok(c.prompt)} · ${where}`
          const stream = Math.max(0, c.gen - c.ttft)
          return (
            `#${c.i} · ${clock(c.ts)} · 总 ${c.lat.toFixed(1)}s = 首字 ${c.ttft.toFixed(1)}s + 生成 ${stream.toFixed(1)}s + 网络/本地 ${(c.overhead || 0).toFixed(1)}s` +
            ` · 输出 ${tok(c.out)}${stream > 1 ? `（${(c.out / stream).toFixed(0)} tok/s）` : ''} · 输入 ${tok(c.prompt)} · ${where}`
          )
        }
      }),
      h(
        'div',
        { style: { display: 'flex', gap: 14, flexWrap: 'wrap', ...S.small } },
        [
          ['首字等待', SPLIT.ttft],
          ['生成输出', SPLIT.gen],
          ['网络与本地开销', SPLIT.overhead],
          ['后台复盘的生成', 'var(--ui-text-quaternary)'],
          ['未分段（非 OpenRouter / 未核对）', SPLIT.unknown]
        ].map(([l, c]) => h('span', { key: l, style: { display: 'inline-flex', alignItems: 'center', gap: 5 } }, h(Dot, { color: c }), l))
      )
    ),
    h(CacheMissCard, { d }),
    h(
      Card,
      { title: '工具耗时', style: { marginTop: 12 } },
      h(Table, {
        maxHeight: 300,
        empty: '本会话没有工具调用',
        columns: [
          { key: 'name', label: '工具' },
          { key: 'calls', label: '次数', align: 'right' },
          { key: 'total', label: '合计', align: 'right', render: r => dur(r.total) },
          { key: 'avg', label: '平均', align: 'right', render: r => dur(r.avg) },
          { key: 'max', label: '最长', align: 'right', render: r => dur(r.max) },
          { key: 'errors', label: '出错', align: 'right', render: r => r.errors || '' }
        ],
        rows: d.tools.map(x => ({ ...x, key: x.name }))
      })
    ),
    h(
      Note,
      null,
      '口径：数据来自 agent.log——每次模型调用和工具调用结束时都会记下耗时，这里还原成时间段后按轮归类。重叠部分按「模型 > 等你 > 工具」只算一次。' +
        '「其他」包括构建提示、上下文压缩、重试间隔和网关开销。「等你回复」只统计 clarify 提问；命令审批的等待算在对应工具里，单独拆不出来。' +
        '每次调用的「首字 / 生成」两段来自 OpenRouter /generation 的服务端计时（latency、generation_time），「网络与本地开销」= Hermes 本地总时长 − OpenRouter 服务端时长。'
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

function profileLabel(id) {
  if (id === 'all') return '全部'
  return id || 'default'
}

function buildProfileOptions(summaryData, current) {
  const discovered = Array.isArray(summaryData?.profiles) && summaryData.profiles.length
    ? summaryData.profiles
    : Array.isArray(summaryData?.by_profile) && summaryData.by_profile.length
      ? summaryData.by_profile.map(x => x.profile)
      : []
  const ids = [...new Set(discovered.filter(Boolean))]
  if (current && current !== 'all' && !ids.includes(current)) ids.push(current)
  if (!ids.length) ids.push('default')
  const items = ids.map(id => ({ id, label: profileLabel(id) }))
  return items.length > 1 ? [{ id: 'all', label: '全部' }, ...items] : items
}

function UsageCalendar({ daily: dailyProp, metric: metricProp, profile = 'all' }) {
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
    return start ? { index, label: `${Number(start.day.slice(5, 7))}月` } : null
  }).filter(Boolean)
  const chooseMetric = value => {
    setMetricState(value)
    store?.set('calendarMetric', value)
  }
  const cellDetail = d => {
    if (metric === 'cost') {
      return `${d.day} · 花费 ${usd(rangeCost(d) + d.aux)}（已核对实扣 ${d.actual_known}/${d.calls} 次）` +
        ` · 估算 ${usd(d.est + d.aux)}` + (d.aux ? ` · 含辅助任务 ${usd(d.aux)}` : '')
    }
    return `${d.day} · 共 ${tok(d.prompt + d.out)} Token · 输入 ${tok(d.prompt)}（缓存 ${tok(d.cr)}）· 输出 ${tok(d.out)} · ${d.calls} 次调用`
  }
  if (!dailyProp && year.isLoading) return h(Loading)
  if (!dailyProp && year.error) return h(Failure, { error: year.error })
  return h(
    'section',
    { style: { margin: '0 0 14px', padding: '0 2px' } },
    h(
      'div',
      { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, marginBottom: 9 } },
      h('div', { style: { fontSize: 12, fontWeight: 600 } }, metric === 'cost' ? '花费活动（实扣优先）' : 'Token 活动'),
      h(
        'div',
        { style: { display: 'flex', alignItems: 'center', gap: 12 } },
        [['tokens', 'Token'], ['cost', '花费']].map(([id, label]) =>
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
  const profileOptions = buildProfileOptions(s, profile)
  const activeProfile = profileOptions.some(o => o.id === profile) ? profile : profileOptions[0].id
  const showProfileCol = activeProfile === 'all' && profileOptions.length > 1
  const profileNames = profileOptions.filter(o => o.id !== 'all').map(o => o.label).join('、')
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
          { id: '7', label: '7 天' },
          { id: '30', label: '30 天' },
          { id: '60', label: '60 天' }
        ],
        value: String(days),
        onChange: v => pick(Number(v))
      })
    ),
    h(
      KpiRow,
      null,
      h(Kpi, { label: '今日（实扣优先）', value: usd(rangeCost(s.today) + s.today.aux), sub: [cny(rangeCost(s.today) + s.today.aux, fx), `${s.today.calls} 次调用`].filter(Boolean).join(' · '), tip: `${activeProfile === 'all' ? `全部 profile 合计（${profileNames}）` : profileLabel(activeProfile)}，已核对实扣的调用按 OpenRouter 实扣，未核对才用估算；本机 agent.log，按本地自然日` }),
      h(Kpi, { label: '近 7 天', value: usd(rangeCost(s.week) + s.week.aux), sub: `${s.week.calls} 次调用` }),
      h(Kpi, { label: `近 ${days} 天`, value: usd(rangeCost(s.range) + s.range.aux), sub: `日均 ${usd((rangeCost(s.range) + s.range.aux) / Math.max(1, activeDays))}（${activeDays} 个活跃日）` }),
      h(Kpi, {
        label: 'OpenRouter 今日实扣',
        value: key ? usd(key.usage_daily) : '—',
        sub: key ? `本周 ${usd(key.usage_weekly)} · UTC 日界` : acc.isLoading ? '读取中…' : '无 OpenRouter key',
        tip: 'Key 级真实用量（按 UTC 零点切日；若多个 profile 共用同一把 key，数值为共用合计）'
      })
    ),
    h(UsageCalendar, { profile: activeProfile }),
    h(
      Card,
      {
        title: '最近会话',
        right: `${(s.recent_sessions || []).length} 个 · 按最近活动排序 · 点击查看完整费用`
      },
      h(Table, {
        maxHeight: 420,
        empty: '所选时间范围内没有会话',
        columns: [
          { key: 'title', label: '会话', render: r => h('span', { style: S.link }, tail(r.title || r.id, 54)), title: r => r.title || r.id },
          ...(showProfileCol ? [{ key: 'profile', label: 'Profile', render: r => profileLabel(r.profile) }] : []),
          { key: 'source', label: '来源', render: r => SOURCE_LABEL[r.source] || r.source || '' },
          { key: 'last', label: '最近', render: r => stamp(r.last) },
          {
            key: 'models', label: '各模型花费（实扣优先）', style: { whiteSpace: 'normal', minWidth: 260 },
            render: r => h(
              'div',
              { style: { display: 'flex', flexWrap: 'wrap', gap: '3px 10px' } },
              (r.by_model || []).map(m => h('span', { key: m.model, title: modelTip(m), style: { whiteSpace: 'nowrap' } }, `${shortModel(m.model)} ${modelCostLabel(m)}`))
            )
          },
          { key: 'calls', label: '调用', align: 'right' },
          { key: 'used', label: '合计', align: 'right', render: r => usd(rangeCost(r)), title: sessionCostTip }
        ],
        rows: (s.recent_sessions || []).map(x => ({ ...x, key: `${x.profile || activeProfile}:${x.id}`, onClick: () => onPick(x.id, drillProfile(x)) }))
      })
    ),
    h(
      Card,
      { title: '每日费用（实扣优先）', style: { marginTop: 12 }, right: `${s.days} 天 · 压缩 ${s.compressions} 次` },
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
          `${d.day} · 实扣优先 ${usd(rangeCost(d) + d.aux)}${cny(rangeCost(d) + d.aux, fx) ? ' ' + cny(rangeCost(d) + d.aux, fx) : ''} · ${d.calls} 次调用 · 输入 ${tok(d.prompt)}（缓存 ${pct(pctOf(d.cr, d.prompt), 0)}）· 输出 ${tok(d.out)}` +
          (d.actual_known ? ` · 已核对实扣 ${usd(d.actual)}（${d.actual_known} 次）` : '') +
          ` · 估算 ${usd(d.est + d.aux)}` +
          '　' +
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
        h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 5 } }, h(Dot, { color: 'var(--ui-text-quaternary)' }), '其他 + 辅助任务')
      )
    ),
    h(
      'div',
      { style: { ...S.row, marginTop: 12 } },
      h(
        Card,
        { title: '按模型', right: '费用含辅助任务；Token / 缓存 / 延迟为日志调用' },
        h(Table, {
          columns: [
            { key: 'model', label: '模型', render: r => h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 6 } }, h(Dot, { color: color(r.model) }), shortModel(r.model)) },
            { key: 'calls', label: '调用', align: 'right', title: r => `${r.log_calls ?? r.calls} 次日志调用 + ${r.calls - (r.log_calls ?? r.calls)} 次辅助调用` },
            { key: 'prompt', label: '输入', align: 'right', render: r => tok(r.prompt) },
            { key: 'hit', label: '缓存', align: 'right', render: r => pct(pctOf(r.cr, r.prompt), 0) },
            { key: 'lat', label: '平均总时长', align: 'right', render: r => (isNum(r.lat) && (r.log_calls ?? r.calls) ? (r.lat / (r.log_calls ?? r.calls)).toFixed(1) + 's' : '—') },
            { key: 'tps', label: '速度', align: 'right', render: r => (isNum(r.lat) && r.lat ? `${(r.out / r.lat).toFixed(0)} tok/s` : '—'), title: () => '输出 token ÷ 调用总时长（含首字等待、思考）' },
            { key: 'est', label: '实扣优先', align: 'right', render: modelCostLabel, title: modelTip },
            { key: 'share', label: '占比', align: 'right', render: r => pct(pctOf(rangeCost(r), rangeCost(s.range) + s.range.aux)) }
          ],
          rows: s.by_model.map(m => ({ ...m, key: m.model }))
        })
      ),
      h(
        Card,
        { title: '按来源' },
        h(Table, {
          columns: [
            { key: 'source', label: '来源', render: r => SOURCE_LABEL[r.source] || r.source },
            { key: 'sessions', label: '会话', align: 'right' },
            { key: 'calls', label: '调用', align: 'right' },
            { key: 'est', label: '实扣优先', align: 'right', render: r => usd(isNum(r.used) ? r.used : r.est) },
            { key: 'share', label: '占比', align: 'right', render: r => pct(pctOf(isNum(r.used) ? r.used : r.est, rangeCost(s.range))) }
          ],
          rows: s.by_source.map(m => ({ ...m, key: m.source }))
        })
      )
    ),
    h(
      Card,
      { title: '最贵的会话', style: { marginTop: 12 }, right: '点击查看该会话的费用与上下文' },
      h(Table, {
        maxHeight: 380,
        columns: [
          { key: 'title', label: '会话', render: r => h('span', { style: S.link }, tail(r.title || r.id, 60)), title: r => r.title || r.id },
          ...(showProfileCol ? [{ key: 'profile', label: 'Profile', render: r => profileLabel(r.profile) }] : []),
          { key: 'source', label: '来源', render: r => SOURCE_LABEL[r.source] || r.source || '' },
          { key: 'last', label: '最近', render: r => stamp(r.last) },
          { key: 'calls', label: '调用', align: 'right' },
          { key: 'est', label: '实扣优先', align: 'right', render: r => usd(rangeCost(r)), title: sessionCostTip }
        ],
        rows: s.top_sessions.map(x => ({ ...x, key: `${x.profile || activeProfile}:${x.id}`, onClick: () => onPick(x.id, drillProfile(x)) }))
      })
    ),
    h(
      Note,
      null,
      `${activeProfile === 'all' ? `数据合计本机全部 profile（${profileNames}）的日志` : `数据来自 ${profileLabel(activeProfile)} profile 的 agent.log`}（最早 ${s.log_start ? stamp(s.log_start) : '—'}）。费用优先用 OpenRouter 实扣（已核对的调用），未核对的才按实服务端点费率估算；估算已修正缓存写入双重计价与长上下文档位误判。` +
        ` 标题生成 / 压缩 / 视觉等辅助任务（${usd(s.aux_total)}）取自对应 state.db，按最后活动日归档。`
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
      .catch(e => host.notifyError?.(String(e?.message || e)))
      .finally(() => setBusy(false))
  }
  return h(
    Fragment,
    null,
    h(
      'div',
      { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8, ...S.small } },
      h('span', null, `查询于 ${stamp(a.fetched)}`),
      h(Button, { size: 'xs', variant: 'secondary', onClick: refresh, disabled: busy }, busy ? '查询中…' : '重新查询')
    ),
    h(
      'div',
      { style: S.row },
      h(
        Card,
        { title: 'OpenRouter', right: o?.ok === false ? h('span', { style: { color: C.danger } }, '部分失败') : null },
        !o
          ? h('div', { style: S.small }, '未配置 OPENROUTER_API_KEY')
          : h(
              Fragment,
              null,
              h(
                KpiRow,
                null,
                h(Kpi, { label: '账户余额', value: c ? usd(c.balance, 2) : '—', sub: c ? [cny(c.balance, fx), `累计充值 ${usd(c.total, 0)} · 已用 ${usd(c.usage, 2)}`].filter(Boolean).join(' · ') : o.credits_error }),
                h(Kpi, { label: 'Key 今日用量', value: k ? usd(k.usage_daily) : '—', sub: k ? cny(k.usage_daily, fx) : o.key_error }),
                h(Kpi, { label: 'Key 本周', value: k ? usd(k.usage_weekly) : '—', sub: k ? `本月 ${usd(k.usage_monthly)}` : null })
              ),
              k && k.limit
                ? h(Meter, { label: `Key 限额（${k.limit_reset === 'weekly' ? '每周' : k.limit_reset || '不重置'}）`, used: k.limit - (k.limit_remaining ?? 0), limit: k.limit, right: `剩 ${usd(k.limit_remaining, 2)} / ${usd(k.limit, 0)}` })
                : null,
              k ? h('div', { style: { ...S.small, marginTop: 10 } }, `Key 累计用量 ${usd(k.usage, 2)}`) : null
            )
      ),
      h(
        Card,
        { title: 'DeepSeek 官方' },
        !a.deepseek
          ? h('div', { style: S.small }, '未配置 DEEPSEEK_API_KEY')
          : a.deepseek.ok
            ? h(
                KpiRow,
                null,
                a.deepseek.balances.map(b =>
                  h(Kpi, {
                    key: b.currency,
                    label: `余额（${b.currency}）`,
                    value: (b.currency === 'CNY' ? '¥' : b.currency === 'USD' ? '$' : '') + b.total_balance,
                    sub: `充值 ${b.topped_up_balance} · 赠送 ${b.granted_balance}${a.deepseek.available ? '' : ' · 余额不足'}`
                  })
                )
              )
            : h('div', { style: { ...S.small, color: C.danger } }, a.deepseek.error)
      )
    ),
    h(
      Note,
      null,
      'OpenRouter 的 Key 用量按 UTC 零点切日；若多个 profile 共用同一把 key，数值会大于单个 profile 日志的估算。账户余额是整个账户口径，账户下其他 key 的消耗也会扣在这里。' +
        (fx ? ` 人民币按 ${a.fx.source} ${a.fx.date} 参考汇率 1 USD = ${fx} CNY 折算，仅供参考。` : '') +
        ' 全部为只读查询，不产生费用；API key 只在后端进程内使用。'
    )
  )
}

// ── page ─────────────────────────────────────────────────────────────────────────────────────
const TABS = [
  { id: 'cost', label: '本会话费用' },
  { id: 'context', label: '上下文' },
  { id: 'timing', label: '耗时' },
  { id: 'history', label: '历史' },
  { id: 'account', label: '余额' }
]

function SessionTitle({ sid, profile }) {
  const q = useSession(sid, profile)
  const s = q.data?.session
  return h('span', { title: sid, style: { color: C.sub } }, s ? s.title || sid : sid)
}

function MeterPage() {
  const focused = useValue(host.state.focusedStoredSessionId)
  const owner = useOwner()
  const [picked, setPicked] = useState(null)
  const [pickedProfile, setPickedProfile] = useState(null)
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
      h('div', { style: { fontSize: 15, fontWeight: 600 } }, '费用与上下文'),
      needsSession && sid ? h(SessionTitle, { sid, profile }) : null,
      picked && picked !== focused ? h(Button, { size: 'xs', variant: 'text', onClick: () => { setPicked(null); setPickedProfile(null) } }, '回到当前对话') : null,
      h('div', { style: { flex: 1 } }),
      needsSession && sid
        ? h(Button, { size: 'xs', variant: 'secondary', onClick: () => host.openSession(sid).catch(() => {}) }, '打开对话')
        : null,
      h(Button, { size: 'xs', variant: 'secondary', onClick: refresh }, '刷新')
    ),
    h('div', { style: { marginBottom: 6 } }, h(SegmentedControl, { options: TABS, value: tab, onChange: choose })),
    needsSession && !sid
      ? h(EmptyState, { title: '没有聚焦的对话', description: '打开一个对话后再看本会话费用与上下文；历史与余额不受影响。' })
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
function MeterPane() {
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
  if (!sid) return h('div', { style: box }, h(EmptyState, { title: '没有聚焦的对话', description: '打开一个对话即可看到本会话费用与上下文。' }))
  if (q.isLoading) return h('div', { style: box }, h(Loading))
  if (q.error) return h('div', { style: box }, h(Failure, { error: q.error }))
  const d = q.data
  const t = d.totals
  const head = sessionHeadline(d)
  const b = bq.data
  const last = d.calls[d.calls.length - 1]
  const used = b?.context_used || usage?.context_used || last?.prompt || 0
  const max = b?.context_max || usage?.context_max || 0
  const cats = liveCats(b)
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
      mini('估算', usd(head.est), cny(head.est, fx)),
      mini('实扣', t.actual_known ? usd(t.actual) : '—', t.with_gen ? `${t.actual_known}/${t.with_gen} 次` : null),
      mini('缓存命中', pct(t.cache_hit_pct, 0), `${t.calls} 次调用`)
    ),
    (() => {
      // Latest user turn: how long you waited and where it went (needs the reloadable backend).
      const tt = (tq.data?.turns || []).filter(x => x.kind === 'user')
      const lt = tt[tt.length - 1]
      if (!lt) return null
      const parts = TIME_PARTS.map(p => ({ ...p, value: lt[p.key], fmt: dur }))
      return h(
        'div',
        { style: { marginBottom: 12 }, title: TIME_PARTS.map(p => `${p.label} ${dur(lt[p.key])}`).join(' · ') },
        h(
          'div',
          { style: { display: 'flex', justifyContent: 'space-between', ...S.small, marginBottom: 4 } },
          h('span', null, lt.ongoing ? '本轮已等待' : '上一轮等待'),
          h('span', { style: S.num }, `${dur(lt.wall)} · 模型 ${pct(pctOf(lt.model, lt.wall), 0)} · 工具 ${pct(pctOf(lt.tools, lt.wall), 0)}${lt.wait_user ? ` · 等你 ${dur(lt.wait_user)}` : ''}`)
        ),
        h(HBar, { height: 6, total: lt.wall || 1, parts })
      )
    })(),
    h('div', { style: { display: 'flex', justifyContent: 'space-between', ...S.small, marginBottom: 4 } }, h('span', null, '上下文'), h('span', { style: S.num }, max ? `${tok(used)} / ${tok(max)} · ${pct(pctOf(used, max))}` : tok(used))),
    max
      ? h(HBar, { height: 8, total: max, parts: cats.length ? cats.map(c => ({ key: c.id, label: c.label, value: c.tokens, color: c.color, fmt: tok })) : [{ label: '已用', value: used, color: C.accent, fmt: tok }] })
      : null,
    h('div', { style: { ...S.small, margin: '14px 0 4px' } }, `每次请求输入（最近 ${recent.length} 次）`),
    h(Bars, {
      items: recent,
      height: 70,
      minBar: 2,
      segments: c => [
        { value: c.cr, color: C.cacheRead },
        { value: c.cw, color: C.cacheWrite },
        { value: c.uncached, color: C.input }
      ],
      detail: c => `#${c.i} ${clock(c.ts)} · 输入 ${tok(c.prompt)} · 输出 ${tok(c.out)} · ${usd(callCost(c))}`
    }),
    h('div', { style: { ...S.small, margin: '6px 0 4px' } }, '最贵的调用'),
    top.map(c =>
      h(
        'div',
        { key: c.i, title: callDetail(c), style: { display: 'flex', justifyContent: 'space-between', gap: 8, padding: '2px 0', color: C.sub } },
        h('span', null, `#${c.i} · ${clock(c.ts)} · ${tok(c.prompt)}`),
        h('span', { style: S.num }, usd(callCost(c)))
      )
    ),
    h(
      'div',
      { style: { display: 'flex', gap: 6, marginTop: 14, flexWrap: 'wrap' } },
      h(Button, { size: 'xs', variant: 'secondary', onClick: () => open('cost') }, '费用明细'),
      h(Button, { size: 'xs', variant: 'secondary', onClick: () => open('context') }, '上下文'),
      h(Button, { size: 'xs', variant: 'secondary', onClick: () => open('history') }, '历史')
    )
  )
}

// ── status-bar chip ──────────────────────────────────────────────────────────────────────────
function StatusChip() {
  const usage = useValue(host.state.focusedUsage)
  const sid = useValue(host.state.focusedStoredSessionId)
  const sq = useSummary(1)
  const ss = useSession(sid)
  // Live streamed figure first (updates mid-turn); a resumed chat has none until its next turn,
  // so fall back to the backend's per-call estimate for the same session.
  const live = isNum(usage?.cost_usd) ? usage.cost_usd : ss.data ? sessionHeadline(ss.data).est : null
  const today = sq.data ? rangeCost(sq.data.today) + sq.data.today.aux : null
  const label = `${isNum(live) ? usd(live) : '—'}${isNum(today) ? ` · 今日 ${usd(today, today >= 100 ? 0 : 1)}` : ''}`
  return h(
    Tip,
    { label: '本会话估算 · 今日合计（实扣优先：已核对的按实扣，未核对按估算；本机全部 profile 日志，按本地自然日）— 点击打开「费用与上下文」' },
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

// ── registration ─────────────────────────────────────────────────────────────────────────────
export default {
  id: ID,
  name: '费用与上下文',
  description: '本会话与最近会话费用（按模型、实扣优先）、上下文构成与趋势、每日历史、账户余额。',
  register(ctx) {
    rest = ctx.rest
    store = ctx.storage
    reconciled.clear()

    ctx.registerMany([
      { id: 'page', area: ROUTES_AREA, data: { path: ROUTE }, render: () => h(MeterPage) },
      { id: 'nav', area: SIDEBAR_NAV_AREA, data: { path: ROUTE, label: '费用与上下文', codicon: 'graph' } },
      { id: 'chip', area: STATUSBAR_AREAS.right, order: 118, render: () => h(StatusChip) },
      {
        id: 'pane',
        area: PANES_AREA,
        title: '用量',
        data: { placement: 'right', collapsible: true, hideOnly: true, width: '300px', minWidth: '240px' },
        render: () => h(MeterPane)
      },
      {
        id: 'open',
        area: PALETTE_AREA,
        data: { id: 'usage-meter.open', label: '打开 费用与上下文', keywords: ['cost', 'usage', 'context', '费用', '上下文', '余额', 'token'], run: () => host.navigate(ROUTE) }
      },
      {
        id: 'reconcile-today',
        area: PALETTE_AREA,
        data: {
          id: 'usage-meter.reconcile',
          label: '费用与上下文：核对近 2 天 OpenRouter 实扣',
          keywords: ['reconcile', 'openrouter', '实扣'],
          run: () =>
            api('/reconcile', { method: 'POST', body: { days: 2, limit: 2000 }, timeoutMs: 300_000 })
              .then(r => {
                host.notify({ kind: 'info', message: `已核对 ${r.fetched} 次调用${r.remaining ? `，还剩 ${r.remaining}` : ''}` })
                invalidate()
              })
              .catch(e => host.notifyError?.(String(e?.message || e)))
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
