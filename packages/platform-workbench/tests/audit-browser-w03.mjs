// W03 browser driver: drives the REAL WorkbenchPage (isolated source copy, synthetic host) through
// the full restore matrix and asserts URL + sessionStorage + visible content + the HTTP record for
// every step. It never talks to a live DSH host.
//
//   node tests/audit-browser-w03.mjs [--server-json <file>] [--url <url>] [--evidence <dir>]
//
// Without --server-json/--url it starts audit-browser-server.mjs itself (isolated temp copy) and
// stops it afterwards. Evidence (exit code, assertion counts, source hashes, request log, console
// log, results) is written to the temp copy and, when --evidence is given, to that directory too.
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import {
  copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'

const here = dirname(fileURLToPath(import.meta.url))
const pkg = resolve(here, '..')
const repo = resolve(pkg, '../..')

const argv = process.argv.slice(2)
const arg = (name) => {
  const index = argv.indexOf(name)
  return index >= 0 ? argv[index + 1] : undefined
}

const SESSION_MARKER = 'HOST SUBSTITUTE: no native conversation stream'
const DETAIL_MARKER = '← 返回工作列表'
const VIEW_KEY = 'ec-wb-view'
const INIT_KEY = '__w03_seeded'

const logLines = []
function log(line = '') {
  logLines.push(line)
  console.log(line)
}

// ── assertion bookkeeping ───────────────────────────────────────────────────────────────────
const checks = []
let failures = 0
function check(id, ok, detail) {
  checks.push({ id, ok: Boolean(ok), ...(detail !== undefined ? { detail: String(detail) } : {}) })
  if (!ok) failures += 1
  log(`  ${ok ? 'PASS' : 'FAIL'}  ${id}${ok ? '' : `  — ${detail === undefined ? '' : detail}`}`)
}

function sameView(actual, expected) {
  if (expected === null) return actual === null
  if (actual === null || actual === undefined) return false
  let parsed
  try { parsed = JSON.parse(actual) } catch { return false }
  const norm = (value) => JSON.stringify(Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right))))
  return norm(parsed) === norm(expected)
}

// ── isolated fixture server ────────────────────────────────────────────────────────────────
function startFixtureServer() {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [join(here, 'audit-browser-server.mjs')], {
      cwd: repo, stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error(`fixture server did not announce its URL in 90s\n${stderr}`))
    }, 90_000)
    child.stdout.on('data', (chunk) => {
      stdout += chunk
      const newline = stdout.indexOf('\n')
      if (newline >= 0) {
        clearTimeout(timer)
        try { resolvePromise({ child, meta: JSON.parse(stdout.slice(0, newline)) }) } catch (error) { reject(error) }
      }
    })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('exit', (code) => {
      if (!stdout.includes('\n')) { clearTimeout(timer); reject(new Error(`fixture server exited early (${code})\n${stderr}`)) }
    })
  })
}

function stopFixtureServer(child) {
  if (!child || child.killed) return
  try { child.kill() } catch { /* already gone */ }
}

// ── playwright ─────────────────────────────────────────────────────────────────────────────
const PLAYWRIGHT_CANDIDATES = [
  'playwright',
  'D:/package/Nvm/nvm/node_global/node_modules/@playwright/cli/node_modules/playwright',
  'D:/package/Nvm/nvm/node_global/node_modules/@playwright/mcp/node_modules/playwright',
]
function loadPlaywright() {
  const require = createRequire(join(pkg, 'package.json'))
  const tried = []
  for (const candidate of PLAYWRIGHT_CANDIDATES) {
    try {
      const module = require(candidate)
      if (module && module.chromium) return { module, from: candidate }
      tried.push(`${candidate}: no chromium export`)
    } catch (error) {
      tried.push(`${candidate}: ${error.message.split('\n')[0]}`)
    }
  }
  throw new Error(`playwright not found\n${tried.join('\n')}`)
}

// ── request log helpers ────────────────────────────────────────────────────────────────────
function readRequests(temp) {
  const file = join(temp, 'requests.jsonl')
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
}
const markRequests = (temp) => readRequests(temp).length
const requestsSince = (temp, mark) => readRequests(temp).slice(mark)
const describe = (entries) => entries.map((entry) => `${entry.method} ${entry.path}${entry.query ?? ''} -> ${entry.status}`).join(' | ') || '(none)'
const matching = (entries, pattern) => entries.filter((entry) => pattern.test(entry.path))

// ── page observation ──────────────────────────────────────────────────────────────────────
async function observe(page) {
  return page.evaluate(() => {
    const main = document.querySelector('#ec-wb-content')
    const host = window.__w03Host ?? {}
    return {
      hash: location.hash,
      storage: sessionStorage.getItem('ec-wb-view'),
      text: (main ? main.innerText : document.body.innerText) || '',
      sessionCreations: host.sessionCreations ?? null,
      retains: host.retains ?? null,
      fetches: [...(window.__w03Fetches ?? [])],
      hashes: [...(window.__w03Hashes ?? [])],
      historyLength: history.length,
    }
  })
}

/** Count the APP-LEVEL transport calls for one path prefix. Chromium may retry an idempotent GET
 *  once when the fixture destroys the socket before any bytes arrive, so the HTTP log alone cannot
 *  distinguish "the page retried" from "the browser retried". */
const appFetches = (snap, needle) => snap.fetches.filter((url) => url.includes(needle)).length
const resetFetches = (page) => page.evaluate(() => { window.__w03Fetches = [] })

async function waitState(page, label, expected, timeoutMs = 10_000) {
  const started = Date.now()
  let last = null
  for (;;) {
    last = await observe(page)
    const problems = []
    if (expected.hash !== undefined && last.hash !== expected.hash) problems.push(`hash ${last.hash || '(empty)'} != ${expected.hash}`)
    if (expected.storage !== undefined && !sameView(last.storage, expected.storage)) problems.push(`storage ${last.storage} != ${JSON.stringify(expected.storage)}`)
    for (const needle of expected.has ?? []) if (!last.text.includes(needle)) problems.push(`missing ${JSON.stringify(needle.slice(0, 60))}`)
    for (const needle of expected.hasNot ?? []) if (last.text.includes(needle)) problems.push(`unexpected ${JSON.stringify(needle.slice(0, 60))}`)
    if (problems.length === 0) return last
    if (Date.now() - started > timeoutMs) {
      check(`${label}: reached the expected state`, false,
        `timeout after ${timeoutMs}ms: ${problems.join('; ')} | url=${last.hash || '(empty)'} storage=${last.storage} text=${JSON.stringify(last.text.slice(0, 500))}`)
      return last
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 120))
  }
}

// ── copy under test (extracted from the isolated i18n.ts, never hardcoded expectations) ────
function loadCopy(temp) {
  const source = readFileSync(join(temp, 'src/client/i18n.ts'), 'utf8')
  const zhAt = source.indexOf("'zh-CN':")
  const enAt = source.indexOf("'en-US':")
  if (zhAt < 0 || enAt < 0 || enAt < zhAt) throw new Error('i18n.ts: locale tables not found')
  const blocks = { zh: source.slice(zhAt, enAt), en: source.slice(enAt) }
  const read = (block, key) => {
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const match = block.match(new RegExp(`["']${escaped}["']\\s*:\\s*"([^"]*)"`)) ?? block.match(new RegExp(`["']${escaped}["']\\s*:\\s*'([^']*)'`))
    return match ? match[1] : null
  }
  const copy = { zh: {}, en: {} }
  for (const key of ['restore.unavailable', 'restore.transient', 'restore.domain']) {
    copy.zh[key] = read(blocks.zh, key)
    copy.en[key] = read(blocks.en, key)
    if (copy.zh[key] === null) throw new Error(`i18n.ts: missing zh copy ${key}`)
    if (copy.en[key] === null) throw new Error(`i18n.ts: missing en copy ${key}`)
  }
  return copy
}

// ── scenarios ────────────────────────────────────────────────────────────────────────────
async function newSession(browser, options = {}) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 950 } })
  const seedView = options.view === undefined ? null : JSON.stringify(options.view)
  await context.addInitScript(({ seed, locale, initKey, viewKey }) => {
    try {
      // Record the page's own API calls (before React boots), so "did the page retry?" is
      // measured at the application boundary rather than at Chromium's socket layer.
      window.__w03Fetches = []
      const originalFetch = window.fetch.bind(window)
      window.fetch = (input, init) => {
        try { window.__w03Fetches.push(String(input)) } catch { /* diagnostics only */ }
        return originalFetch(input, init)
      }
      // Record every hash the browser actually visits, so a Back loop (the same #/work hash twice)
      // is visible in the evidence instead of being hidden behind a re-render.
      window.__w03Hashes = []
      window.addEventListener('hashchange', () => {
        try { window.__w03Hashes.push(location.hash) } catch { /* diagnostics only */ }
      })
      // Seed exactly once per tab: sessionStorage survives reloads, so app-written coordinates are
      // observed instead of being overwritten by a re-seeded value.
      if (sessionStorage.getItem(initKey)) return
      sessionStorage.setItem(initKey, '1')
      if (seed !== null) sessionStorage.setItem(viewKey, seed)
      else sessionStorage.removeItem(viewKey)
      if (locale) localStorage.setItem('ec-wb-preferences', JSON.stringify({ locale, timeZone: '' }))
    } catch { /* storage-restricted synthetic tab */ }
  }, { seed: seedView, locale: options.locale ?? null, initKey: INIT_KEY, viewKey: VIEW_KEY })
  const page = await context.newPage()
  const messages = []
  page.on('console', (message) => {
    if (message.type() === 'error' || message.type() === 'warning') messages.push(`${message.type()}: ${message.text()}`)
  })
  page.on('pageerror', (error) => messages.push(`pageerror: ${error.message}`))
  return { context, page, messages }
}

const FORBIDDEN_CONSOLE = /Maximum update depth|Minimum update depth|UNEXPECTED_SESSION_CREATION|WORK_CONTEXT_INVALID|not wrapped in act|Cannot read properties of undefined/
function checkConsole(label, messages) {
  const offending = messages.filter((message) => FORBIDDEN_CONSOLE.test(message))
  check(`${label}: no forbidden console/page errors`, offending.length === 0, offending.join(' || '))
}

async function scenarioUnbound(browser, url, temp, copy) {
  log('\n[scenario] unbound — silent restore of a Work with no session')
  const mark = markRequests(temp)
  const { context, page, messages } = await newSession(browser, { view: { page: 'works', sessionWorkId: 'unbound' } })
  try {
    await page.goto(`${url}#/work/unbound`)
    const snap = await waitState(page, 'unbound', {
      hash: '#/works', storage: null,
      has: [copy.zh['restore.unavailable']], hasNot: [SESSION_MARKER, 'Synthetic unbound'],
    })
    check('unbound: URL falls back to the works entry', snap.hash === '#/works', snap.hash || '(empty)')
    check('unbound: invalid coordinate removed from sessionStorage', snap.storage === null, snap.storage)
    check('unbound: no conversation rebuilt', !snap.text.includes(SESSION_MARKER) && !snap.text.includes('Synthetic unbound'))
    check('unbound: localized honest notice', snap.text.includes(copy.zh['restore.unavailable']))
    const entries = requestsSince(temp, mark)
    const reads = matching(entries, /^\/platform-workbench\/api\/works\/unbound\/context$/)
    check('unbound: exactly one context read (terminal, no retry)', reads.length === 1, describe(reads))
    check('unbound: no mutation / no auto-bind', entries.every((entry) => entry.method === 'GET'), describe(entries))
    check('unbound: no unimplemented fixture endpoint', entries.every((entry) => entry.status !== 501), describe(entries))
    check('unbound: synthetic host never created a session', snap.sessionCreations === 0, snap.sessionCreations)
    checkConsole('unbound', messages)
  } finally {
    await context.close()
  }
}

async function scenarioForbidden(browser, url, temp, copy) {
  log('\n[scenario] forbidden — silent restore refused with 403')
  const mark = markRequests(temp)
  const { context, page, messages } = await newSession(browser, { view: { page: 'works', sessionWorkId: 'forbidden' } })
  try {
    await page.goto(`${url}#/work/forbidden`)
    const snap = await waitState(page, 'forbidden', {
      hash: '#/works', storage: null,
      has: [copy.zh['restore.unavailable']], hasNot: [SESSION_MARKER],
    })
    check('forbidden: URL falls back to the works entry', snap.hash === '#/works', snap.hash || '(empty)')
    check('forbidden: coordinate cleared', snap.storage === null, snap.storage)
    check('forbidden: no row/conversation invented', !snap.text.includes(SESSION_MARKER) && !snap.text.includes('Synthetic forbidden'))
    const entries = requestsSince(temp, mark)
    const reads = matching(entries, /^\/platform-workbench\/api\/works\/forbidden\/context$/)
    check('forbidden: exactly one refused context read', reads.length === 1 && reads[0].status === 403, describe(reads))
    check('forbidden: no mutation', entries.every((entry) => entry.method === 'GET'), describe(entries))
    check('forbidden: no unimplemented fixture endpoint', entries.every((entry) => entry.status !== 501), describe(entries))
    checkConsole('forbidden', messages)
  } finally {
    await context.close()
  }
}

async function scenarioMissing(browser, url, temp, copy) {
  log('\n[scenario] missing — silent restore of a Work that no longer exists (404)')
  const mark = markRequests(temp)
  const { context, page, messages } = await newSession(browser, { view: { page: 'works', sessionWorkId: 'missing' } })
  try {
    await page.goto(`${url}#/work/missing`)
    const snap = await waitState(page, 'missing', {
      hash: '#/works', storage: null,
      has: [copy.zh['restore.unavailable']], hasNot: [SESSION_MARKER],
    })
    check('missing: URL falls back to the works entry', snap.hash === '#/works', snap.hash || '(empty)')
    check('missing: coordinate cleared', snap.storage === null, snap.storage)
    check('missing: no conversation rebuilt', !snap.text.includes(SESSION_MARKER) && !snap.text.includes('Synthetic missing'))
    const entries = requestsSince(temp, mark)
    const reads = matching(entries, /^\/platform-workbench\/api\/works\/missing\/context$/)
    check('missing: exactly one 404 context read', reads.length === 1 && reads[0].status === 404, describe(reads))
    check('missing: no mutation', entries.every((entry) => entry.method === 'GET'), describe(entries))
    check('missing: no unimplemented fixture endpoint', entries.every((entry) => entry.status !== 501), describe(entries))
    checkConsole('missing', messages)
  } finally {
    await context.close()
  }
}

async function scenarioDomain(browser, url, temp, copy) {
  log('\n[scenario] domain — Work names a session but has no execution-domain binding')
  const mark = markRequests(temp)
  const { context, page, messages } = await newSession(browser, { view: { page: 'works', sessionWorkId: 'domain' } })
  try {
    await page.goto(`${url}#/work/domain`)
    const snap = await waitState(page, 'domain', {
      hash: '#/works', storage: null,
      has: [copy.zh['restore.domain']], hasNot: [SESSION_MARKER],
    })
    check('domain: URL falls back to the works entry', snap.hash === '#/works', snap.hash || '(empty)')
    check('domain: unusable coordinate cleared', snap.storage === null, snap.storage)
    check('domain: honest binding notice', snap.text.includes(copy.zh['restore.domain']))
    check('domain: no conversation rebuilt', !snap.text.includes(SESSION_MARKER))
    const entries = requestsSince(temp, mark)
    check('domain: exactly one context read', matching(entries, /\/works\/domain\/context$/).length === 1, describe(entries))
    check('domain: no mutation / no auto-bind', entries.every((entry) => entry.method === 'GET'), describe(entries))
    checkConsole('domain', messages)
  } finally {
    await context.close()
  }
}

async function scenarioArchived(browser, url, temp, copy) {
  log('\n[scenario] archived — silent restore opens the read-only detail page')
  const { context, page, messages } = await newSession(browser, { view: { page: 'works', sessionWorkId: 'archived' } })
  try {
    const mark = markRequests(temp)
    await page.goto(`${url}#/work/archived`)
    const snap = await waitState(page, 'archived', {
      hash: '#/detail/archived', storage: { page: 'works', detailWorkId: 'archived' },
      has: ['Synthetic archived', '已归档', DETAIL_MARKER], hasNot: [SESSION_MARKER],
    })
    check('archived: URL is the read-only detail coordinate', snap.hash === '#/detail/archived', snap.hash)
    check('archived: sessionStorage mirrors the detail coordinate', sameView(snap.storage, { page: 'works', detailWorkId: 'archived' }), snap.storage)
    check('archived: read-only detail rendered, no conversation', snap.text.includes('Synthetic archived') && !snap.text.includes(SESSION_MARKER))
    check('archived: the boot canonicalisation replaced the deep-link entry (one history entry)', snap.historyLength === 2, `history.length=${snap.historyLength}`)
    check('archived: fixture catalog release served (no unimplemented endpoint)', !snap.text.includes('UNIMPLEMENTED_FIXTURE_ENDPOINT') && !snap.text.includes('发布声明读取失败'))
    check('archived: fixture draft served', !snap.text.includes('无法读取草稿'))
    const entries = requestsSince(temp, mark)
    const statuses = (pattern) => matching(entries, pattern).map((entry) => entry.status)
    // The restore resolves the Work once and the read-only detail page reads its own context
    // again — both must be ordinary 200 reads, never a refusal or a retry storm.
    check('archived: context reads 200', statuses(/\/works\/archived\/context$/).length >= 1 && statuses(/\/works\/archived\/context$/).every((status) => status === 200), describe(entries))
    check('archived: runs read 200', statuses(/\/works\/archived\/runs$/).every((status) => status === 200), describe(entries))
    check('archived: catalogue release read 200', statuses(/\/api\/catalog\/synthetic-app$/).length >= 1 && statuses(/\/api\/catalog\/synthetic-app$/).every((status) => status === 200), describe(entries))
    check('archived: draft read 200', statuses(/\/works\/archived\/draft$/).length === 1 && statuses(/\/works\/archived\/draft$/)[0] === 200, describe(entries))
    check('archived: no unimplemented fixture endpoint', entries.every((entry) => entry.status !== 501), describe(entries))
    checkConsole('archived', messages)
  } finally {
    await context.close()
  }
}

async function scenarioValidAndRefresh(browser, url, temp, copy) {
  log('\n[scenario] valid — normal restore, then a real reload')
  const { context, page, messages } = await newSession(browser, { view: { page: 'works', sessionWorkId: 'valid' } })
  try {
    let mark = markRequests(temp)
    await page.goto(`${url}#/work/valid`)
    const snap = await waitState(page, 'valid', {
      hash: '#/work/valid', storage: { page: 'works', sessionWorkId: 'valid' },
      has: [SESSION_MARKER, 'Synthetic valid'], hasNot: [copy.zh['restore.transient'], copy.zh['restore.unavailable']],
    })
    check('valid: URL keeps the work coordinate', snap.hash === '#/work/valid', snap.hash)
    check('valid: sessionStorage mirrors the work coordinate', sameView(snap.storage, { page: 'works', sessionWorkId: 'valid' }), snap.storage)
    check('valid: the real WorkbenchPage mounted the embedded session', snap.text.includes(SESSION_MARKER) && snap.text.includes('Synthetic valid'))
    check('valid: no restore notice on a clean restore', !snap.text.includes(copy.zh['restore.transient']) && !snap.text.includes(copy.zh['restore.unavailable']))
    let entries = requestsSince(temp, mark)
    const ok = (pattern) => matching(entries, pattern).length >= 1 && matching(entries, pattern).every((entry) => entry.status === 200)
    check('valid: context read 200', ok(/\/works\/valid\/context$/), describe(entries))
    check('valid: runs read 200', ok(/\/works\/valid\/runs$/), describe(entries))
    check('valid: catalogue release read 200', ok(/\/api\/catalog\/synthetic-app$/), describe(entries))
    check('valid: draft read 200', ok(/\/works\/valid\/draft$/), describe(entries))
    check('valid: no unimplemented fixture endpoint', entries.every((entry) => entry.status !== 501), describe(entries))
    check('valid: no mutation / no auto-bind', entries.every((entry) => entry.method === 'GET'), describe(entries))
    check('valid: synthetic host never created a session', snap.sessionCreations === 0, snap.sessionCreations)

    log('  — reload —')
    mark = markRequests(temp)
    await page.reload()
    const reloaded = await waitState(page, 'valid reload', {
      hash: '#/work/valid', storage: { page: 'works', sessionWorkId: 'valid' },
      has: [SESSION_MARKER, 'Synthetic valid'], hasNot: [copy.zh['restore.transient'], copy.zh['restore.unavailable']],
    })
    check('reload: URL unchanged', reloaded.hash === '#/work/valid', reloaded.hash)
    check('reload: sessionStorage unchanged', sameView(reloaded.storage, { page: 'works', sessionWorkId: 'valid' }), reloaded.storage)
    check('reload: the saved conversation is re-opened', reloaded.text.includes(SESSION_MARKER) && reloaded.text.includes('Synthetic valid'))
    entries = requestsSince(temp, mark)
    check('reload: the page re-resolved the Work context', matching(entries, /\/works\/valid\/context$/).length >= 1, describe(entries))
    check('reload: no unimplemented fixture endpoint', entries.every((entry) => entry.status !== 501), describe(entries))
    checkConsole('valid', messages)
  } finally {
    await context.close()
  }
}

async function scenarioNetwork(browser, url, temp, copy) {
  log('\n[scenario] network — transient failure keeps the coordinate and never invents a view')
  const { context, page, messages } = await newSession(browser, { view: { page: 'works', sessionWorkId: 'network' } })
  try {
    let mark = markRequests(temp)
    await page.goto(`${url}#/work/network`)
    const snap = await waitState(page, 'network', {
      hash: '#/work/network', storage: { page: 'works', sessionWorkId: 'network' },
      has: [copy.zh['restore.transient']], hasNot: [SESSION_MARKER, 'Synthetic network', copy.zh['restore.unavailable']],
    })
    check('network: URL keeps the failed target for a retry', snap.hash === '#/work/network', snap.hash)
    check('network: coordinate retained in sessionStorage', sameView(snap.storage, { page: 'works', sessionWorkId: 'network' }), snap.storage)
    check('network: no stale session and no fabricated conversation', !snap.text.includes(SESSION_MARKER) && !snap.text.includes('Synthetic network'))
    check('network: localized transient notice', snap.text.includes(copy.zh['restore.transient']))
    let entries = requestsSince(temp, mark)
    const reads = matching(entries, /\/works\/network\/context$/)
    check('network: the page attempts the target once (no automatic retry)', appFetches(snap, '/works/network/context') === 1, `${appFetches(snap, '/works/network/context')} app fetches: ${describe(reads)}`)
    check('network: the transport attempt was destroyed', reads.length >= 1 && reads.every((entry) => String(entry.status) === 'destroyed'), describe(reads))
    check('network: no mutation / no auto-bind', entries.every((entry) => entry.method === 'GET'), describe(entries))
    check('network: synthetic host never created a session', snap.sessionCreations === 0, snap.sessionCreations)

    log('  — reload (retry) —')
    mark = markRequests(temp)
    await resetFetches(page)
    await page.reload()
    const reloaded = await waitState(page, 'network reload', {
      hash: '#/work/network', storage: { page: 'works', sessionWorkId: 'network' },
      has: [copy.zh['restore.transient']], hasNot: [SESSION_MARKER],
    })
    check('network reload: the retained coordinate is retried', reloaded.hash === '#/work/network' && sameView(reloaded.storage, { page: 'works', sessionWorkId: 'network' }), `${reloaded.hash} / ${reloaded.storage}`)
    check('network reload: still no fabricated conversation', !reloaded.text.includes(SESSION_MARKER))
    check('network reload: exactly one retry of the same target', appFetches(reloaded, '/works/network/context') === 1, `${appFetches(reloaded, '/works/network/context')} app fetches`)
    entries = requestsSince(temp, mark)
    check('network reload: the retry reached the same target', matching(entries, /\/works\/network\/context$/).length >= 1, describe(entries))
    checkConsole('network', messages)
  } finally {
    await context.close()
  }
}

async function scenarioNetworkFromOpenView(browser, url, temp, copy) {
  log('\n[scenario] network-from-open-view — the reported dual state (failure notice + old session)')
  const { context, page, messages } = await newSession(browser, { view: { page: 'works', sessionWorkId: 'valid' } })
  try {
    await page.goto(`${url}#/work/valid`)
    await waitState(page, 'open valid', {
      hash: '#/work/valid', storage: { page: 'works', sessionWorkId: 'valid' }, has: [SESSION_MARKER],
    })
    const mark = markRequests(temp)
    // A deep link / back-forward change inside the same document: the URL now names another target.
    await resetFetches(page)
    await page.evaluate(() => { location.hash = '#/work/network' })
    const failed = await waitState(page, 'network from open view', {
      hash: '#/work/network', storage: { page: 'works', sessionWorkId: 'network' },
      has: [copy.zh['restore.transient']],
      hasNot: [SESSION_MARKER, 'Synthetic valid', copy.zh['restore.unavailable']],
    })
    check('network-from-view: URL names the failed target', failed.hash === '#/work/network', failed.hash)
    check('network-from-view: storage names the same failed target (no split brain)', sameView(failed.storage, { page: 'works', sessionWorkId: 'network' }), failed.storage)
    check('network-from-view: the previous session is withdrawn, not left under a failed notice', !failed.text.includes(SESSION_MARKER) && !failed.text.includes('Synthetic valid'))
    check('network-from-view: transient notice explains the state', failed.text.includes(copy.zh['restore.transient']))
    check('network-from-view: the page attempts the new target once', appFetches(failed, '/works/network/context') === 1, `${appFetches(failed, '/works/network/context')} app fetches`)
    const entries = requestsSince(temp, mark)
    check('network-from-view: the attempt was destroyed by the fixture transport', matching(entries, /\/works\/network\/context$/).length >= 1 && matching(entries, /\/works\/network\/context$/).every((entry) => String(entry.status) === 'destroyed'), describe(entries))

    log('  — browser back —')
    const backMark = markRequests(temp)
    await page.goBack().catch(() => null)
    const back = await waitState(page, 'back to valid', {
      hash: '#/work/valid', storage: { page: 'works', sessionWorkId: 'valid' },
      has: [SESSION_MARKER, 'Synthetic valid'], hasNot: [copy.zh['restore.transient']],
    })
    check('back: URL returns to the open work', back.hash === '#/work/valid', back.hash)
    check('back: storage follows the restored view', sameView(back.storage, { page: 'works', sessionWorkId: 'valid' }), back.storage)
    check('back: the conversation is re-opened', back.text.includes(SESSION_MARKER) && back.text.includes('Synthetic valid'))
    check('back: the stale transient notice is gone', !back.text.includes(copy.zh['restore.transient']))
    check('back: the context is re-read for the returned coordinate', matching(requestsSince(temp, backMark), /\/works\/valid\/context$/).length >= 1, describe(requestsSince(temp, backMark)))

    log('  — browser forward —')
    await resetFetches(page)
    await page.goForward().catch(() => null)
    const forward = await waitState(page, 'forward to network', {
      hash: '#/work/network', storage: { page: 'works', sessionWorkId: 'network' },
      has: [copy.zh['restore.transient']], hasNot: [SESSION_MARKER],
    })
    check('forward: URL returns to the failed target', forward.hash === '#/work/network', forward.hash)
    check('forward: storage matches the URL', sameView(forward.storage, { page: 'works', sessionWorkId: 'network' }), forward.storage)
    check('forward: still no fabricated conversation', !forward.text.includes(SESSION_MARKER))
    check('forward: the page attempts the target once', appFetches(forward, '/works/network/context') === 1, `${appFetches(forward, '/works/network/context')} app fetches`)
    checkConsole('network-from-open-view', messages)
  } finally {
    await context.close()
  }
}

async function scenarioHistoryBackForward(browser, url, temp, copy) {
  log('\n[scenario] back/forward — explicit history sequence valid ↔ archived detail')
  const { context, page, messages } = await newSession(browser, {})
  try {
    await page.goto(`${url}#/works`)
    await waitState(page, 'history start', { hash: '#/works', storage: null })
    await page.evaluate(() => { location.hash = '#/work/valid' })
    const first = await waitState(page, 'history valid', {
      hash: '#/work/valid', storage: { page: 'works', sessionWorkId: 'valid' }, has: [SESSION_MARKER, 'Synthetic valid'],
    })
    check('history: step 1 opens the bound work', first.hash === '#/work/valid' && first.text.includes(SESSION_MARKER))

    await page.evaluate(() => { location.hash = '#/detail/archived' })
    const second = await waitState(page, 'history archived', {
      hash: '#/detail/archived', storage: { page: 'works', detailWorkId: 'archived' },
      has: ['Synthetic archived', DETAIL_MARKER], hasNot: [SESSION_MARKER],
    })
    check('history: step 2 opens the archived detail', second.hash === '#/detail/archived' && second.text.includes(DETAIL_MARKER))
    check('history: step 2 storage mirrors the detail', sameView(second.storage, { page: 'works', detailWorkId: 'archived' }), second.storage)

    await page.goBack().catch(() => null)
    const third = await waitState(page, 'history back', {
      hash: '#/work/valid', storage: { page: 'works', sessionWorkId: 'valid' }, has: [SESSION_MARKER, 'Synthetic valid'],
    })
    check('history: back returns to the work conversation', third.hash === '#/work/valid' && third.text.includes(SESSION_MARKER))
    check('history: back storage matches the URL', sameView(third.storage, { page: 'works', sessionWorkId: 'valid' }), third.storage)

    await page.goForward().catch(() => null)
    const fourth = await waitState(page, 'history forward', {
      hash: '#/detail/archived', storage: { page: 'works', detailWorkId: 'archived' },
      has: ['Synthetic archived', DETAIL_MARKER], hasNot: [SESSION_MARKER],
    })
    check('history: forward returns to the archived detail', fourth.hash === '#/detail/archived' && fourth.text.includes(DETAIL_MARKER))
    check('history: forward storage matches the URL', sameView(fourth.storage, { page: 'works', detailWorkId: 'archived' }), fourth.storage)
    checkConsole('history', messages)
  } finally {
    await context.close()
  }
}

async function scenarioArchivedCanonicalisationBack(browser, url, temp, copy) {
  log('\n[scenario] archived canonicalisation — Back must not bounce into the dead #/work deep link')
  const { context, page, messages } = await newSession(browser, {})
  try {
    await page.goto(`${url}#/works`)
    const start = await waitState(page, 'canonicalisation start', { hash: '#/works', storage: null })
    // Enter the archived work through its NON-canonical deep link inside the same document.
    await page.evaluate(() => { location.hash = '#/work/archived' })
    const canonical = await waitState(page, 'canonicalised detail', {
      hash: '#/detail/archived', storage: { page: 'works', detailWorkId: 'archived' },
      has: ['Synthetic archived', DETAIL_MARKER], hasNot: [SESSION_MARKER],
    })
    check('canonicalisation: the URL is rewritten to the read-only detail', canonical.hash === '#/detail/archived', canonical.hash)
    check('canonicalisation: the rewrite REPLACED the #/work entry (history did not grow twice)', canonical.historyLength === start.historyLength + 1, `history.length ${start.historyLength} -> ${canonical.historyLength}`)
    check('canonicalisation: the #/work hash was visited exactly once', canonical.hashes.filter((hash) => hash === '#/work/archived').length === 1, JSON.stringify(canonical.hashes))

    log('  — browser back —')
    await page.goBack().catch(() => null)
    const back = await waitState(page, 'back leaves the canonical detail', {
      hash: '#/works', storage: null, hasNot: [DETAIL_MARKER, SESSION_MARKER, 'Synthetic archived'],
    })
    check('back: returns to the entry before the deep link, never to #/work', back.hash === '#/works', back.hash)
    check('back: no archived detail is re-opened', !back.text.includes(DETAIL_MARKER) && !back.text.includes('Synthetic archived'))
    check('back: the dead #/work hash was not re-entered', back.hashes.filter((hash) => hash === '#/work/archived').length === 1, JSON.stringify(back.hashes))
    check('back: the canonicalisation did not add a history entry', back.historyLength === canonical.historyLength, `history.length ${canonical.historyLength} -> ${back.historyLength}`)

    log('  — browser forward —')
    await page.goForward().catch(() => null)
    const forward = await waitState(page, 'forward reopens the canonical detail', {
      hash: '#/detail/archived', storage: { page: 'works', detailWorkId: 'archived' },
      has: ['Synthetic archived', DETAIL_MARKER], hasNot: [SESSION_MARKER],
    })
    check('forward: the canonical detail entry is still reachable', forward.hash === '#/detail/archived' && forward.text.includes(DETAIL_MARKER))
    check('forward: the dead #/work hash stayed out of the history sequence', forward.hashes.filter((hash) => hash === '#/work/archived').length === 1, JSON.stringify(forward.hashes))
    checkConsole('archived canonicalisation', messages)
  } finally {
    await context.close()
  }
}

async function scenarioLanguage(browser, url, temp, copy) {
  log('\n[scenario] language — the restore notice follows every supported locale')
  const { context, page, messages } = await newSession(browser, { view: { page: 'works', sessionWorkId: 'unbound' }, locale: 'zh-CN' })
  try {
    await page.goto(`${url}#/work/unbound`)
    await waitState(page, 'language start', {
      hash: '#/works', storage: null, has: [copy.zh['restore.unavailable']],
    })
    await page.evaluate(() => { location.hash = '#/settings' })
    const settings = await waitState(page, 'settings page', {
      hash: '#/settings', has: ['平台设置', copy.zh['restore.unavailable']],
    })
    check('language: the notice survives a keyed-page navigation', settings.text.includes(copy.zh['restore.unavailable']))

    const select = page.locator('select:has(option[value="en-US"])').first()
    await select.selectOption('en-US')
    const english = await waitState(page, 'english notice', {
      has: [copy.en['restore.unavailable']], hasNot: [copy.zh['restore.unavailable']],
    })
    check('language: the same notice re-renders in English', english.text.includes(copy.en['restore.unavailable']))
    check('language: the English copy differs from the Chinese copy', copy.en['restore.unavailable'] !== copy.zh['restore.unavailable'])

    const mark = markRequests(temp)
    await page.evaluate(() => { location.hash = '#/work/network' })
    const transient = await waitState(page, 'english transient', {
      hash: '#/work/network', storage: { page: 'works', sessionWorkId: 'network' },
      has: [copy.en['restore.transient']], hasNot: [SESSION_MARKER, copy.zh['restore.transient']],
    })
    check('language: a new transient notice is created in the active locale', transient.text.includes(copy.en['restore.transient']))
    check('language: the transient notice names the retained coordinate', transient.hash === '#/work/network' && sameView(transient.storage, { page: 'works', sessionWorkId: 'network' }), `${transient.hash} / ${transient.storage}`)
    check('language: no unimplemented fixture endpoint while switching', requestsSince(temp, mark).every((entry) => entry.status !== 501))
    checkConsole('language', messages)

    await page.evaluate(() => { location.hash = '#/settings' })
    await waitState(page, 'settings again', { hash: '#/settings', has: ['平台设置'] })
    const selectAgain = page.locator('select:has(option[value="zh-CN"])').first()
    await selectAgain.selectOption('zh-CN')
    const chinese = await waitState(page, 'chinese transient', {
      has: [copy.zh['restore.transient']], hasNot: [copy.en['restore.transient']],
    })
    check('language: switching back re-renders the retained notice in Chinese', chinese.text.includes(copy.zh['restore.transient']))
    checkConsole('language-final', messages)
  } finally {
    await context.close()
  }
}

// ── main ─────────────────────────────────────────────────────────────────────────────────
async function main() {
  log(`W03 browser verification — ${new Date().toISOString()}`)
  let fixture = null
  let meta
  const serverJson = arg('--server-json')
  const explicitUrl = arg('--url')
  if (serverJson) {
    meta = JSON.parse(readFileSync(serverJson, 'utf8'))
  } else if (explicitUrl) {
    meta = { url: explicitUrl, temp: arg('--temp') ?? '' }
  } else {
    fixture = await startFixtureServer()
    meta = fixture.meta
  }
  const temp = meta.temp
  if (!temp || !existsSync(join(temp, 'source-hashes.json'))) throw new Error(`fixture temp copy not found: ${temp}`)
  log(`fixture: ${meta.url}`)
  log(`isolated copy: ${temp}`)

  const copy = loadCopy(temp)
  const sourceHashes = JSON.parse(readFileSync(join(temp, 'source-hashes.json'), 'utf8'))
  const repoSha = createHash('sha256').update(readFileSync(join(pkg, 'src/client/WorkbenchPage.tsx'))).digest('hex')
  const testSha = sourceHashes['client/WorkbenchPage.tsx']
  const bundleSha = readFileSync(join(temp, 'bundle-sha256.txt'), 'utf8').trim()
  check('isolation: fixture serves only 127.0.0.1', /^http:\/\/127\.0\.0\.1:\d+\/$/.test(meta.url), meta.url)
  check('isolation: the tested copy is a fresh temp directory', /audit-browser-w03-/.test(temp), temp)
  check('provenance: the tested WorkbenchPage.tsx equals the repository source', repoSha === testSha, `${repoSha} != ${testSha}`)
  log(`source sha256 (WorkbenchPage.tsx): ${repoSha}`)
  log(`bundle sha256: ${bundleSha}`)
  if (fixture) log(`fixture pid: ${meta.pid}`)

  const { module: playwright, from } = loadPlaywright()
  log(`playwright: ${from}`)
  const browser = await playwright.chromium.launch({ channel: 'chrome', headless: true })
  log(`browser: ${browser.version()}`)
  try {
    await scenarioUnbound(browser, meta.url, temp, copy)
    await scenarioForbidden(browser, meta.url, temp, copy)
    await scenarioMissing(browser, meta.url, temp, copy)
    await scenarioDomain(browser, meta.url, temp, copy)
    await scenarioArchived(browser, meta.url, temp, copy)
    await scenarioArchivedCanonicalisationBack(browser, meta.url, temp, copy)
    await scenarioValidAndRefresh(browser, meta.url, temp, copy)
    await scenarioNetwork(browser, meta.url, temp, copy)
    await scenarioNetworkFromOpenView(browser, meta.url, temp, copy)
    await scenarioHistoryBackForward(browser, meta.url, temp, copy)
    await scenarioLanguage(browser, meta.url, temp, copy)
  } finally {
    await browser.close()
  }

  const allRequests = readRequests(temp)
  check('no scenario mutated the synthetic control plane (no POST)', allRequests.every((entry) => entry.method === 'GET'), describe(allRequests.filter((entry) => entry.method !== 'GET')))
  check('no scenario hit an unimplemented fixture endpoint', allRequests.every((entry) => entry.status !== 501), describe(allRequests.filter((entry) => entry.status === 501)))

  const passed = checks.filter((entry) => entry.ok).length
  const report = {
    scope: 'Unmodified WorkbenchPage + WorkbenchApi in an isolated temp copy, synthetic HTTP and synthetic host injection',
    startedAt: new Date().toISOString(),
    exitCode: failures === 0 ? 0 : 1,
    assertions: { total: checks.length, passed, failed: failures },
    fixture: { url: meta.url, temp, pid: meta.pid ?? null, node: meta.node ?? process.version },
    source: { workbenchPageSha256: repoSha, testedCopySha256: testSha, bundleSha256: bundleSha },
    playwright: { from, browser: browser.version() },
    checks,
    requests: allRequests,
  }
  const evidenceDir = arg('--evidence')
  const targets = [temp]
  if (evidenceDir) {
    mkdirSync(evidenceDir, { recursive: true })
    targets.push(evidenceDir)
  }
  for (const target of targets) {
    writeFileSync(join(target, 'w03-browser-results.json'), JSON.stringify(report, null, 2))
    writeFileSync(join(target, 'w03-driver.log'), logLines.join('\n'))
    copyFileSync(join(temp, 'source-hashes.json'), join(target, 'source-hashes.testing.json'))
    copyFileSync(join(temp, 'server.json'), join(target, 'server.testing.json'))
    writeFileSync(join(target, 'requests.testing.jsonl'), allRequests.map((entry) => JSON.stringify(entry)).join('\n') + '\n')
    writeFileSync(join(target, 'exit-code.txt'), `${report.exitCode}\n`)
    writeFileSync(join(target, 'evidence-summary.txt'), [
      `scope: ${report.scope}`,
      `assertions: ${passed}/${checks.length} passed, ${failures} failed`,
      `exit code: ${report.exitCode}`,
      `fixture: ${meta.url}`,
      `isolated copy: ${temp}`,
      `WorkbenchPage.tsx sha256: ${repoSha}`,
      `tested copy sha256: ${testSha}`,
      `bundle sha256: ${bundleSha}`,
      `playwright: ${from} (${browser.version()})`,
      `requests: ${allRequests.length}`,
    ].join('\n') + '\n')
  }
  stopFixtureServer(fixture?.child)
  log(`\n${failures === 0 ? 'PASS' : 'FAIL'}: ${passed}/${checks.length} assertions passed, ${failures} failed`)
  log(`evidence: ${targets.join(' ; ')}`)
  process.exit(report.exitCode)
}

main().catch((error) => {
  log(`\nDRIVER ERROR: ${error && error.stack ? error.stack : error}`)
  try {
    const evidenceDir = arg('--evidence')
    if (evidenceDir) {
      mkdirSync(evidenceDir, { recursive: true })
      writeFileSync(join(evidenceDir, 'w03-driver-error.log'), logLines.join('\n'))
    }
  } catch { /* evidence copy is best effort */ }
  process.exit(2)
})