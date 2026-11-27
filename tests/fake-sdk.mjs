// Minimal stand-in for @hermes/plugin-sdk: enough surface to server-render usage-meter.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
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

const require = createHermesRequire(resolveHermesHome())
const { createElement: h } = require('react')

const dataUrl = new URL('./data.json', import.meta.url)
const DATA = fs.existsSync(dataUrl) ? JSON.parse(fs.readFileSync(dataUrl, 'utf8')) : {}
const atom = v => ({ get: () => v })
export const host = {
  state: {
    busy: atom(false),
    focusedSessionId: atom('rt-1'),
    focusedStoredSessionId: atom(process.env.UM_SID),
    focusedSessionProfile: atom('default'),
    focusedUsage: atom({ cost_usd: 1.23, context_used: 400000, context_max: 1000000 })
  },
  request: async () => ({}),
  navigate: () => {},
  notify: () => {},
  notifyError: () => {},
  openSession: async () => {},
  onEvent: () => () => {}
}
export const useValue = a => a.get()
export function useQuery({ queryKey, enabled = true }) {
  if (!enabled) return { data: undefined, isLoading: false, error: null }
  const kind = queryKey[1]
  if (process.env.UM_FAIL === kind) return { data: undefined, isLoading: false, error: new Error('404 Not Found: unknown op') }
  const map = { session: DATA.session, context: DATA.context, timing: DATA.timing, summary: DATA.summary, account: DATA.account, breakdown: null }
  const data = kind === 'summary' && queryKey[3] === 365 ? (DATA.year_summary || DATA.summary) : map[kind]
  return { data, isLoading: false, error: null }
}
export const queryClient = { invalidateQueries: () => {}, setQueryData: () => {} }
const box = tag => props => h(tag, { 'data-c': tag }, props.children ?? props.title ?? props.label ?? null)
export const Button = props => h('button', null, props.children)
export const Codicon = () => h('i')
export const EmptyState = props => h('div', null, `[EMPTY ${props.title}] ${props.description || ''}`)
export const ErrorState = props => h('div', null, `[ERROR ${props.title}] ${props.description || ''}`)
export const GlyphSpinner = () => h('span', null, '…')
export const SegmentedControl = props => h('div', null, props.options.map(o => `[${o.id === props.value ? '*' : ' '}${o.label}]`).join(''))
export const Tip = props => h('span', { 'data-tip': props.label, 'data-tip-delay': props.delayDuration }, props.children)
export const ROUTES_AREA = 'routes'
export const SIDEBAR_NAV_AREA = 'nav'
export const STATUSBAR_AREAS = { right: 'sr', left: 'sl' }
export const PALETTE_AREA = 'palette'
export const PANES_AREA = 'panes'
void box
