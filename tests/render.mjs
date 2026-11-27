// Server-render every usage-meter surface against real backend payloads; fail on any throw.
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
  '\nexport { MeterPage, MeterPane, StatusChip }\nexport const __setStore = s => { store = s }\n'
const out = path.join(here, 'plugin.under-test.mjs')
fs.writeFileSync(out, patched)

const React = await import(reactPath)
const { renderToStaticMarkup } = await import(serverPath)
const mod = await import(pathToFileURL(out).href)
const text = html => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
let failed = 0
const requiredText = {
  cost: ['按模型（实扣优先）', '含辅助任务与子代理'],
  history: ['最近会话', '各模型花费（实扣优先）', '按最近活动排序']
}
for (const tab of ['cost', 'context', 'timing', 'history', 'account']) {
  mod.__setStore({ get: (k, d) => (k === 'tab' ? tab : d), set() {} })
  try {
    const t = text(renderToStaticMarkup(React.createElement(mod.MeterPage)))
    for (const needle of requiredText[tab] || []) {
      if (process.env.UM_SID && !t.includes(needle)) throw new Error(`${tab} missing rendered text: ${needle}`)
    }
    console.log(`\n### ${tab} (${t.length} chars)\n${t.slice(0, tab === 'timing' ? 1400 : 300)}`)
  } catch (e) {
    failed++
    console.log(`\n### ${tab} THREW: ${e.stack}`)
  }
}
for (const [name, C] of [['pane', mod.MeterPane], ['chip', mod.StatusChip]]) {
  try {
    console.log(`\n### ${name}\n${text(renderToStaticMarkup(React.createElement(C))).slice(0, 400)}`)
  } catch (e) {
    failed++
    console.log(`\n### ${name} THREW: ${e.stack}`)
  }
}
fs.rmSync(out, { force: true })
console.log(`\nFAILED=${failed}`)
process.exit(failed ? 1 : 0)
