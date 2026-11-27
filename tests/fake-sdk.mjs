// Minimal stand-in for @hermes/plugin-sdk: enough surface to server-render usage-meter.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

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
export const React = require('react')
export const { renderToStaticMarkup } = require('react-dom/server')
const { createElement: h } = React

// Import the zero-build plugin with its two host imports rebound for Node.
// A data URL keeps test modules in memory, including on assertion failures.
export async function loadPlugin() {
  const src = fs.readFileSync(new URL('../desktop-plugin/plugin.js', import.meta.url), 'utf8')
    .replace("from '@hermes/plugin-sdk'", `from '${import.meta.url}'`)
    .replace("from 'react'", `from '${pathToFileURL(require.resolve('react')).href}'`)
  const extra = 'export { UsageCalendar, LanguageContext, messages, contributionWeeks, calendarHeat, buildProfileOptions, resolveLang }'
  return import('data:text/javascript;base64,' + Buffer.from(src + '\n' + extra).toString('base64'))
}

export function registerPlugin(plugin, prefs = {}, rest = async () => ({})) {
  let surfaces
  plugin.register({
    storage: {
      get: (key, fallback) => prefs[key] ?? fallback,
      set: (key, value) => { prefs[key] = value }
    },
    rest,
    onEvent() {},
    registerMany: entries => { surfaces = Object.fromEntries(entries.map(entry => [entry.id, entry])) }
  })
  return surfaces
}

let payload = {}
let focusedSid
export function setFixture(data, sid) {
  payload = data
  focusedSid = sid
}
const atom = v => ({ get: () => v })
export const host = {
  state: {
    busy: atom(false),
    focusedSessionId: atom('rt-1'),
    focusedStoredSessionId: { get: () => focusedSid },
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
  if (process.env.UM_LOADING === kind) return { data: undefined, isLoading: true, error: null }
  const data = kind === 'summary' && queryKey[3] === 365 ? (payload.year_summary || payload.summary) : payload[kind]
  return { data, isLoading: false, error: null }
}
export const queryClient = { invalidateQueries: () => {}, setQueryData: () => {} }
export const Button = ({ onClick, disabled, children }) => h('button', { onClick, disabled }, children)
export const Codicon = () => h('i')
export const EmptyState = props => h('div', null, `[EMPTY ${props.title}] ${props.description || ''}`)
export const ErrorState = props => h('div', null, `[ERROR ${props.title}] ${props.description || ''}`)
export const GlyphSpinner = () => h('span', null, '…')
export const SegmentedControl = ({ options, value, onChange }) => h('div', null, options.map(o =>
  h('button', { key: o.id, 'aria-pressed': o.id === value, onClick: () => onChange(o.id) }, o.label)))
export const Tip = props => h('span', { 'data-tip': props.label, 'data-tip-delay': props.delayDuration }, props.children)
export const ROUTES_AREA = 'routes'
export const SIDEBAR_NAV_AREA = 'nav'
export const STATUSBAR_AREAS = { right: 'sr', left: 'sl' }
export const PALETTE_AREA = 'palette'
export const PANES_AREA = 'panes'
