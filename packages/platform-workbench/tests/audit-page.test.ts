/** 审计页新增两张自治审计卡的渲染合同：齐全率卡在没有事件时不编造百分比、事件列表卡
 *  渲染行与分页、自治接口失败只落在本卡内且不影响完整性卡。
 *
 *  组件靠 hooks 与副作用取数，这里用 jsdom 客户端渲染真实组件。react-dom 与 jsdom 只存在于
 *  宿主依赖树（与浏览器脚本同源），按路径解析后打包进临时目录，不新增依赖声明。
 */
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

/** 宿主依赖树里按包名前缀取一份已安装副本（react 与 react-dom 必须同源，否则 hooks 会报错）。 */
const hostPackage = (prefix: string): string => {
  const dir = readdirSync(HOST_STORE).filter((name) => name.startsWith(`${prefix}@`)).sort().pop()
  assert.ok(dir, `missing ${prefix} in the host dependency store`)
  return join(HOST_STORE, dir as string, 'node_modules', prefix)
}

interface Harness {
  createRoot(container: Element): { render(node: unknown): void; unmount(): void }
  act(run: () => Promise<void> | void): Promise<void>
  createElement(type: unknown, props: unknown): unknown
  AuditPage: unknown
  JSDOM: new (html: string) => { window: Window & { close(): void } }
}

const tempDir = mkdtempSync(join(tmpdir(), 'audit-page-render-'))
after(() => rmSync(tempDir, { recursive: true, force: true }))

/** React 的调度器在 Node 里用 MessageChannel 唤醒任务；原生 MessagePort 会一直持有事件循环，
 *  测试进程因此不退出。这里换成 setImmediate 驱动的一对端口，语义相同但不留句柄。 */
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
        "export { AuditPage } from './src/client/audit-page.js'",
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

const ENTRY = {
  sequence: 7,
  eventId: 'evt-7',
  traceId: null,
  eventType: 'AUTO_APPROVAL',
  tenantId: null,
  actor: 'operator-1',
  action: 'approve',
  autonomyLevel: 'A2',
  basis: 'policy-42',
  level: 'A3',
  outcome: 'ALLOWED',
  at: '2026-12-10T00:00:00.000Z',
  document: '{"secret":"not rendered"}',
}

const apiWith = (overrides: Record<string, unknown>) => ({
  auditEntries: async () => ({ items: [], total: 0 }),
  auditIntegrity: async () => ({ continuous: true, entries: 3, headDigest: 'digest-3', firstBrokenSequence: null }),
  auditCompleteness: async () => ({ total: 4, complete: 3, ratio: 0.75 }),
  auditAutonomy: async () => ({ items: [], total: 0 }),
  ...overrides,
})

/** 渲染一页，返回容器 HTML；调用方负责 unmount。 */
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
  await harness.act(async () => {
    root.render(harness.createElement(harness.AuditPage, { api, token: 1 }))
  })
  await harness.act(async () => {})
  return {
    html: (container as unknown as { innerHTML: string }).innerHTML,
    close: async () => {
      await harness.act(async () => root.unmount())
      window.close()
    },
  }
}

/** 截一张卡自己的 HTML，用来断言失败只落在本卡内。 */
const cardOf = (html: string, testId: string): string => {
  const start = html.indexOf(`data-testid="${testId}"`)
  assert.ok(start >= 0, `card ${testId} must render`)
  const end = html.indexOf('</section>', start)
  return html.slice(start, end < 0 ? undefined : end)
}

test('齐全率卡：ratio 为 null 时显示占位而不出现百分比', async () => {
  const page = await renderPage(apiWith({
    auditCompleteness: async () => ({ total: 0, complete: 0, ratio: null }),
  }))
  try {
    const card = cardOf(page.html, 'audit-autonomy-completeness-card')
    assert.ok(card.includes('自治审计四要素齐全率'))
    assert.equal(card.includes('%'), false, 'null ratio must not be rendered as a percentage')
    assert.ok(card.includes('—'), 'null ratio renders the placeholder')
    assert.ok(card.includes('0 / 共 0'), 'counts still come from the control plane')
  } finally {
    await page.close()
  }
})

test('齐全率卡：ratio 是 0–1 的小数，按百分比显示', async () => {
  const page = await renderPage(apiWith({}))
  try {
    const card = cardOf(page.html, 'audit-autonomy-completeness-card')
    assert.ok(card.includes('75.0%'), 'ratio 0.75 renders as 75.0%')
  } finally {
    await page.close()
  }
})

test('事件列表卡：渲染九列（含 OPS-02 依据/档位）、行与分页，且不显示 document 列', async () => {
  const page = await renderPage(apiWith({
    auditAutonomy: async () => ({
      items: [ENTRY, { ...ENTRY, sequence: 8, eventId: 'evt-8', basis: null, level: null }],
      total: 120,
    }),
  }))
  try {
    const card = cardOf(page.html, 'audit-autonomy-list-card')
    assert.ok(card.includes('data-testid="audit-autonomy-table"'))
    assert.equal((card.match(/<th scope="col">/g) ?? []).length, 9, 'nine columns')
    assert.equal((card.match(/<tr>/g) ?? []).length, 3, 'header row plus two entries')
    assert.ok(card.includes('依据') && card.includes('档位'), 'OPS-02 column headers render')
    assert.ok(card.includes('policy-42') && card.includes('A3'), 'basis and level values render')
    assert.ok(card.includes('—'), 'missing basis/level render the placeholder')
    assert.ok(card.includes('operator-1'))
    assert.ok(card.includes('AUTO_APPROVAL'))
    assert.equal(card.includes('not rendered'), false, 'document stays off the table')
    assert.ok(card.includes('120'), 'pagination shows the total')
    assert.match(card, /<button type="button" class="ec-wb-button" disabled="">上一页<\/button>/, 'first page cannot go back')
    assert.match(card, /<button type="button" class="ec-wb-button">下一页<\/button>/, 'a further page is offered')
  } finally {
    await page.close()
  }
})

test('自治接口失败只在本卡显示提示，完整性卡照常显示链完整', async () => {
  const denied = new PlatformApiError('PLATFORM_AUTHORIZATION_DENIED', 403)
  const page = await renderPage(apiWith({
    auditAutonomy: async () => { throw denied },
    auditCompleteness: async () => { throw denied },
  }))
  try {
    const listCard = cardOf(page.html, 'audit-autonomy-list-card')
    assert.ok(listCard.includes('role="alert"'), 'the list card reports its own failure')
    assert.ok(listCard.includes('无法读取自治审计事件'))
    assert.ok(listCard.includes('平台拒绝该操作'), 'known codes map to their copy')
    const completenessCard = cardOf(page.html, 'audit-autonomy-completeness-card')
    assert.ok(completenessCard.includes('无法读取四要素齐全率'))
    const integrityCard = cardOf(page.html, 'audit-integrity-card')
    assert.equal(integrityCard.includes('role="alert"'), false, 'integrity card is unaffected')
    assert.ok(integrityCard.includes('链完整'))
  } finally {
    await page.close()
  }
})
