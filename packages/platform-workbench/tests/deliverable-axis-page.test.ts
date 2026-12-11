/** 四轴事实页的渲染合同：四轴各一区块、缺轴如实写「未登记」且不被画成通过、拒绝态按错误码
 *  显示文案、整页不出现任何总体结论字样，也不提供写入入口。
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
  DeliverableAxisPage: unknown
  JSDOM: new (html: string) => { window: Window & { close(): void } }
}

const tempDir = mkdtempSync(join(tmpdir(), 'facts-page-render-'))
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
        "export { DeliverableAxisPage } from './src/client/deliverable-axis-page.js'",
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

const FULL = {
  packageId: 'pkg-1',
  facts: {
    knowledgeState: 'ACTIVE',
    audienceRelease: { released: true, revision: 4 },
    qcUat: 'PASSED',
    clinicalApproval: 'APPROVED',
  },
  completeness: { knowledgeState: true, audienceRelease: true, qcUat: true, clinicalApproval: true },
  records: [
    { axis: 'knowledgeState', state: 'ACTIVE', detail: 'rev 4', recordedBy: 'operator-1', recordedAt: '2026-12-10T00:00:00.000Z' },
    { axis: 'qcUat', state: 'PASSED', recordedBy: 'qc-1', recordedAt: '2026-12-10T01:00:00.000Z' },
  ],
}

/** 只有知识状态一轴：其余三轴缺失，完备性逐轴报 false。 */
const PARTIAL = {
  packageId: 'pkg-2',
  facts: { knowledgeState: 'CANDIDATE' },
  completeness: { knowledgeState: true, audienceRelease: false, qcUat: false, clinicalApproval: false },
  records: [{ axis: 'knowledgeState', state: 'CANDIDATE', recordedBy: 'operator-2', recordedAt: '2026-12-10T02:00:00.000Z' }],
}

const apiWith = (overrides: Record<string, unknown>) => ({
  deliveryPackageFacts: async () => FULL,
  ...overrides,
})

/** 渲染一页并直接给出初始包号（等价于深链进入），返回容器 HTML；调用方负责 unmount。 */
const renderPage = async (api: unknown, packageId = 'pkg-1') => {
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
    root.render(harness.createElement(harness.DeliverableAxisPage, { api, token: 1, packageId }))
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

/** 截一个区块自己的 HTML，用来断言某一轴的状态不影响其他轴。 */
const sectionOf = (html: string, testId: string): string => {
  const start = html.indexOf(`data-testid="${testId}"`)
  assert.ok(start >= 0, `section ${testId} must render`)
  const end = html.indexOf('</section>', start)
  return html.slice(start, end < 0 ? undefined : end)
}

test('四轴齐全：每轴一区块，取值与逐轴完备性都按事实显示', async () => {
  const page = await renderPage(apiWith({}))
  try {
    for (const axis of ['knowledgeState', 'audienceRelease', 'qcUat', 'clinicalApproval']) {
      const section = sectionOf(page.html, `facts-axis-${axis}`)
      assert.ok(section.includes('已登记'), `${axis} reports completeness from the control plane`)
    }
    assert.ok(sectionOf(page.html, 'facts-axis-knowledgeState').includes('生效'), 'knowledge state renders its copy')
    const audience = sectionOf(page.html, 'facts-axis-audienceRelease')
    assert.ok(audience.includes('已发布：是'), 'audience release renders the released flag')
    assert.ok(audience.includes('修订号：4'), 'a present revision is shown')
    assert.ok(sectionOf(page.html, 'facts-axis-qcUat').includes('通过'), 'QC/UAT renders its value')
    assert.ok(sectionOf(page.html, 'facts-axis-clinicalApproval').includes('已批准'), 'clinical approval renders its value')
    assert.ok(sectionOf(page.html, 'facts-axis-knowledgeState').includes('operator-1'), 'records stay on their own axis')
  } finally {
    await page.close()
  }
})

test('部分缺轴：缺轴写「未登记」且完备性为未登记，缺失不会被画成通过', async () => {
  const page = await renderPage(apiWith({ deliveryPackageFacts: async () => PARTIAL }), 'pkg-2')
  try {
    for (const axis of ['audienceRelease', 'qcUat', 'clinicalApproval']) {
      const section = sectionOf(page.html, `facts-axis-${axis}`)
      assert.ok(section.includes('未登记'), `${axis} is labelled as not recorded`)
      assert.equal(section.includes('已登记'), false, `${axis} is not claimed as complete`)
    }
    const qc = sectionOf(page.html, 'facts-axis-qcUat')
    assert.equal(qc.includes('通过'), false, 'a missing QC/UAT axis is never rendered as passed')
    assert.ok(qc.includes('该轴没有登记记录。'), 'an empty record list says so instead of inventing entries')
    assert.ok(sectionOf(page.html, 'facts-axis-knowledgeState').includes('候选'), 'the present axis still renders')
  } finally {
    await page.close()
  }
})

test('拒绝态：平台拒绝码映射为拒绝文案，页面保留失败态', async () => {
  const denied = new PlatformApiError('PLATFORM_AUTHORIZATION_DENIED', 403)
  const page = await renderPage(apiWith({
    deliveryPackageFacts: async () => { throw denied },
  }))
  try {
    assert.ok(page.html.includes('role="alert"'), 'the page reports the failure')
    assert.ok(page.html.includes('无法读取四轴事实'), 'the failure names what could not be read')
    assert.ok(page.html.includes('平台拒绝该操作'), 'a known code maps to its copy')
    assert.equal(page.html.includes('facts-axis-knowledgeState'), false, 'no axis is drawn from a failed read')
  } finally {
    await page.close()
  }
})

test('不出现结论性字样，也不提供任何写入入口', async () => {
  const page = await renderPage(apiWith({}))
  try {
    for (const word of ['可发布', '总体结论', 'releasable', 'overall', 'conclusion', 'verdict', 'green']) {
      assert.equal(page.html.includes(word), false, `the page never states ${word}`)
    }
    assert.equal((page.html.match(/<button/g) ?? []).length, 1, 'only the read button exists')
    assert.equal(page.html.includes('<textarea'), false, 'no free-text write surface')
    assert.equal((page.html.match(/<input/g) ?? []).length, 1, 'the only input is the package lookup')
  } finally {
    await page.close()
  }
})
