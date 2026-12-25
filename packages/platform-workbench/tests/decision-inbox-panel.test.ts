/** 决定包收件箱页的失败态与重试：详情读取失败不再静默留空，超时按独立错误码显示并可重试。 */
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { PlatformApiError } from '../src/api.js'
import { setPreferences } from '../src/client/i18n.js'

const here = dirname(fileURLToPath(import.meta.url))
const HOST_STORE = join(here, '..', '..', '..', 'upstream', 'deepseek-harness-git', 'node_modules', '.pnpm')

const hostPackage = (prefix: string): string => {
  const dir = readdirSync(HOST_STORE).filter((name) => name.startsWith(`${prefix}@`)).sort().pop()
  assert.ok(dir, `missing ${prefix} in the host dependency store`)
  return join(HOST_STORE, dir as string, 'node_modules', prefix)
}

interface Harness {
  createRoot(container: Element): { render(node: unknown): void; unmount(): void }
  act(run: () => Promise<void> | void): Promise<void>
  createElement(type: unknown, props: unknown): unknown
  DecisionInboxPage: unknown
  JSDOM: new (html: string) => { window: Window & { close(): void } }
}

const tempDir = mkdtempSync(join(tmpdir(), 'decision-inbox-panel-render-'))
after(() => rmSync(tempDir, { recursive: true, force: true }))

class ShimPort {
  peer: ShimPort | null = null
  onmessage: ((event: { data: unknown }) => void) | null = null
  postMessage(data: unknown): void {
    const peer = this.peer
    setImmediate(() => peer?.onmessage?.({ data }))
  }
  start(): void {}
  close(): void {}
  addEventListener(_type: string, listener: (event: { data: unknown }) => void): void { this.onmessage = listener }
  removeEventListener(): void {}
}
class ShimChannel {
  port1 = new ShimPort()
  port2 = new ShimPort()
  constructor() {
    this.port1.peer = this.port2
    this.port2.peer = this.port1
  }
}
;(globalThis as Record<string, unknown>).MessageChannel = ShimChannel

const harness = await (async (): Promise<Harness> => {
  const react = hostPackage('react')
  const reactDom = hostPackage('react-dom')
  const jsdom = hostPackage('jsdom')
  const bundle = await build({
    stdin: {
      contents: [
        "export { DecisionInboxPage } from './src/client/decision-inbox-panel.js'",
        "export { createRoot } from 'react-dom/client'",
        "export { act, createElement } from 'react'",
      ].join('\n'),
      resolveDir: join(here, '..'),
      loader: 'ts',
    },
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'esm',
    jsx: 'automatic',
    target: 'es2022',
    alias: { react, 'react-dom': reactDom },
    logLevel: 'silent',
  })
  const file = join(tempDir, 'render.mjs')
  writeFileSync(file, bundle.outputFiles[0].text)
  const dom = (await import(pathToFileURL(join(jsdom, 'lib/api.js')).href)) as {
    JSDOM: Harness['JSDOM']
  }
  const mod = (await import(pathToFileURL(file).href)) as Omit<Harness, 'JSDOM'>
  return { ...mod, JSDOM: dom.JSDOM }
})()

const PACKAGE = {
  packageId: 'pkg-1',
  runId: 'run-1',
  workId: 'work-1',
  scenarioId: 'sc-1',
  subject: '放行第 2 批数据',
  status: 'PENDING',
  level: 1,
  validUntil: '2026-12-11T08:00:00.000Z',
  createdAt: '2026-12-10T07:00:00.000Z',
  updatedAt: '2026-12-10T07:00:00.000Z',
  package: {
    evidence: [{ ref: 'artifact:plan@3', label: '计划第 3 版' }],
    options: [{ id: 'approve', description: '按推荐放行' }],
    recommendation: '按推荐放行',
    counterEvidence: [{ ref: 'issue:iss-7', label: '字段缺注' }],
    rejectedOptions: ['延后到下一批'],
    validUntil: '2026-12-11T08:00:00.000Z',
    waitPolicy: 'escalate-after-4h',
    routing: { postId: 'post-data-owner', level: 1, assignees: ['alice'], escalatedAt: [] },
    defaultAction: 'view-evidence',
  },
}

const apiWith = (overrides: Record<string, unknown>) => ({
  decisionTodo: async () => ({ items: [PACKAGE], total: 1 }),
  decision: async () => PACKAGE,
  ...overrides,
})

const cardOf = (html: string, testId: string): string => {
  const start = html.indexOf(`data-testid="${testId}"`)
  assert.ok(start >= 0, `card ${testId} must render`)
  const end = html.indexOf('</section>', start)
  return html.slice(start, end < 0 ? undefined : end)
}

const renderPage = async (api: unknown) => {
  setPreferences({ locale: 'zh-CN', timeZone: '' })
  const dom = new harness.JSDOM('<!doctype html><div id="root"></div>')
  const { window } = dom
  const globals = globalThis as Record<string, unknown>
  globals.window = window
  globals.document = window.document
  Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true })
  globals.IS_REACT_ACT_ENVIRONMENT = true
  const container = window.document.getElementById('root') as unknown as Element
  const root = harness.createRoot(container)
  const flush = async () => { for (let i = 0; i < 6; i += 1) await harness.act(async () => {}) }
  await harness.act(async () => {
    root.render(harness.createElement(harness.DecisionInboxPage, { api, token: 1 }))
  })
  await flush()
  const currentHtml = (): string => (container as unknown as { innerHTML: string }).innerHTML
  return {
    htmlNow: currentHtml,
    flush,
    window,
    click: async (testId: string) => {
      const button = window.document.querySelector(`[data-testid="${testId}"]`) as unknown as
        | { dispatchEvent(event: unknown): void }
        | null
      assert.ok(button, `button ${testId} must render`)
      const MouseEventCtor = (window as unknown as {
        MouseEvent: new (type: string, init?: { bubbles?: boolean }) => unknown
      }).MouseEvent
      await harness.act(async () => {
        button.dispatchEvent(new MouseEventCtor('click', { bubbles: true }))
      })
      await flush()
    },
    close: async () => {
      await harness.act(async () => root.unmount())
      window.close()
    },
  }
}

test('决定包详情超时显示错误态，点击重试后恢复详情', async () => {
  let detailAttempts = 0
  const page = await renderPage(apiWith({
    decision: async () => {
      detailAttempts += 1
      if (detailAttempts === 1) throw new PlatformApiError('PLATFORM_REQUEST_TIMEOUT', 504, 'timeout after 30000ms')
      return PACKAGE
    },
  }))
  try {
    let card = cardOf(page.htmlNow(), 'decision-inbox-detail')
    assert.ok(card.includes('role="alert"'), 'detail failure is visible instead of silently blank')
    assert.ok(card.includes('无法读取决定包详情'))
    assert.ok(card.includes('请求超时，未完成；请重试。'), 'the timeout code maps to its copy')
    assert.ok(card.includes('data-testid="decision-detail-retry"'))
    await page.click('decision-detail-retry')
    card = cardOf(page.htmlNow(), 'decision-inbox-detail')
    assert.equal(card.includes('role="alert"'), false)
    assert.ok(card.includes('data-testid="decision-detail"'))
    assert.equal(detailAttempts, 2)
  } finally {
    await page.close()
  }
})

test('决定包待办读取超时显示错误态并可重试恢复列表', async () => {
  let listAttempts = 0
  const page = await renderPage(apiWith({
    decisionTodo: async () => {
      listAttempts += 1
      if (listAttempts === 1) throw new PlatformApiError('PLATFORM_REQUEST_TIMEOUT', 504, 'timeout after 30000ms')
      return { items: [PACKAGE], total: 1 }
    },
  }))
  try {
    let html = page.htmlNow()
    assert.ok(html.includes('role="alert"'))
    assert.ok(html.includes('无法读取决定包'))
    assert.ok(html.includes('data-testid="decision-list-retry"'))
    await page.click('decision-list-retry')
    html = page.htmlNow()
    assert.ok(html.includes('data-testid="decision-row"'), 'the list renders after retry')
    assert.equal(listAttempts, 2)
  } finally {
    await page.close()
  }
})

/** W-14：详情按选中包号守卫——切换先清空旧详情，慢的过期响应在 effect 清理后不得写入。 */
test('详情随选中包守卫：切换先清空，过期的旧包响应不得写入当前详情', async () => {
  const PACKAGE_B = {
    ...PACKAGE,
    packageId: 'pkg-2',
    subject: '放行第 9 批数据',
    package: {
      ...PACKAGE.package,
      evidence: [{ ref: 'artifact:plan@9', label: '第 9 批独有证据' }],
      recommendation: '按第 9 批建议放行',
    },
  }
  const pendingFor = new Map<string, Array<(view: unknown) => void>>()
  const api = {
    decisionTodo: async () => ({ items: [PACKAGE, PACKAGE_B], total: 2 }),
    decision: async (packageId: string) => {
      if (packageId === 'pkg-2') return PACKAGE_B
      return new Promise((resolve) => {
        const queue = pendingFor.get(packageId) ?? []
        queue.push(resolve)
        pendingFor.set(packageId, queue)
      })
    },
  }
  const page = await renderPage(api)
  const clickRow = async (nth: number) => {
    const rows = page.window.document.querySelectorAll('[data-testid="decision-row"]')
    const row = rows[nth] as unknown as { dispatchEvent(event: unknown): void } | undefined
    assert.ok(row, `decision row #${nth} must render`)
    const MouseEventCtor = (page.window as unknown as {
      MouseEvent: new (type: string, init?: { bubbles?: boolean }) => unknown
    }).MouseEvent
    await harness.act(async () => {
      row.dispatchEvent(new MouseEventCtor('click', { bubbles: true }))
    })
    await page.flush()
  }
  try {
    assert.equal(page.window.document.querySelectorAll('[data-testid="decision-row"]').length, 2, '两条待办行渲染')
    const detailOf = () => cardOf(page.htmlNow(), 'decision-inbox-detail')
    // 启动选中 pkg-1，其详情读取挂起：详情区不得画任何包的事实。
    assert.equal(detailOf().includes('放行第 2 批数据'), false, 'pkg-1 的详情仍在途')
    // 切到 pkg-2：详情先清空，pkg-2 响应即时返回。
    await clickRow(1)
    assert.ok(detailOf().includes('放行第 9 批数据'), 'pkg-2 的详情已显示')
    assert.equal(detailOf().includes('放行第 2 批数据'), false, '切换后旧详情不得残留')
    // pkg-1 的过期响应此时才到：不得写入。
    const resolveStale = pendingFor.get('pkg-1')?.[0]
    assert.ok(resolveStale, 'pkg-1 的详情读取必须在途')
    await harness.act(async () => { resolveStale(PACKAGE) })
    await page.flush()
    assert.equal(detailOf().includes('放行第 2 批数据'), false, '过期响应不得写入当前详情')
    assert.ok(detailOf().includes('放行第 9 批数据'), '当前详情保持不变')
    // 再切回 pkg-1（第二次读取也挂起）：切换必须先清空 pkg-2 的详情。
    await clickRow(0)
    assert.equal(detailOf().includes('放行第 9 批数据'), false, '切换先清空旧详情')
    const resolveCurrent = pendingFor.get('pkg-1')?.[1]
    assert.ok(resolveCurrent, 'pkg-1 的第二次详情读取必须在途')
    await harness.act(async () => { resolveCurrent(PACKAGE) })
    await page.flush()
    assert.ok(detailOf().includes('放行第 2 批数据'), '当前详情正常显示')
  } finally {
    await page.close()
  }
})
