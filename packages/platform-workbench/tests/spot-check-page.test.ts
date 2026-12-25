/** 抽检页的渲染合同：列表按控制面返回的样本渲染、筛选取值原样传给 API、点行展开该样本的
 *  影响范围、拒绝码映射为拒绝文案、整页不出现「通过/正常」之类的业务结论字样，也没有裁决入口。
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

/** jsdom 的 window 上带着构造器（浏览器里本来就有），lib.dom 的 Window 接口不声明它们，
 *  这里补上页面测试真正用到的三个。 */
type DomWindow = Window & {
  close(): void
  MouseEvent: typeof MouseEvent
  Event: typeof Event
  HTMLSelectElement: typeof HTMLSelectElement
}

interface Harness {
  createRoot(container: Element): { render(node: unknown): void; unmount(): void }
  act(run: () => Promise<void> | void): Promise<void>
  createElement(type: unknown, props: unknown): unknown
  SpotCheckPage: unknown
  JSDOM: new (html: string) => { window: DomWindow }
}

const tempDir = mkdtempSync(join(tmpdir(), 'spot-check-page-render-'))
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
        "export { SpotCheckPage } from './src/client/spot-check-page.js'",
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

/** 两个合成样本：一条待裁决、一条已裁决为误判；来源与原因各取不同取值。 */
const SAMPLES = [
  {
    sampleId: 'sample-1',
    sourceKind: 'DECISION_AUDIT',
    sourceRef: 'audit-1',
    subject: 'subject-alpha',
    level: 'L2',
    reason: 'RANDOM',
    status: 'PENDING',
    sampledAt: '2026-12-10T00:00:00.000Z',
  },
  {
    sampleId: 'sample-2',
    sourceKind: 'DECISION_PACKAGE',
    sourceRef: 'pkg-9',
    subject: 'subject-beta',
    level: 'L3',
    reason: 'SHORT_REVIEW',
    status: 'MISJUDGED',
    verdictBy: 'reviewer-1',
    verdictAt: '2026-12-10T05:00:00.000Z',
    verdictNote: 'note-1',
    sampledAt: '2026-12-10T01:00:00.000Z',
    appliedAt: '2026-12-10T02:00:00.000Z',
  },
]

const AFFECTED = {
  runs: [{ runId: 'run-1', workId: 'work-1', state: 'SUCCEEDED' }],
  packages: [{ packageId: 'package-1', workId: null, state: 'SEALED' }],
}

/** 记录每次调用的筛选参数，供「筛选参数传递」断言使用。 */
const apiWith = (calls: Array<Record<string, unknown>>, overrides: Record<string, unknown> = {}) => ({
  spotChecks: async (filter: Record<string, unknown>) => {
    calls.push(filter)
    return { items: SAMPLES, total: SAMPLES.length }
  },
  spotCheckAffected: async () => AFFECTED,
  ...overrides,
})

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
    root.render(harness.createElement(harness.SpotCheckPage, { api, token: 1 }))
  })
  await harness.act(async () => {})
  return {
    /** 每次读取都取当前 DOM：点击展开后要看到新的 HTML，不能是渲染时的快照。 */
    get html(): string {
      return (container as unknown as { innerHTML: string }).innerHTML
    },
    window,
    rerender: async () => {
      await harness.act(async () => {
        root.render(harness.createElement(harness.SpotCheckPage, { api, token: 2 }))
      })
      await harness.act(async () => {})
    },
    close: async () => {
      await harness.act(async () => root.unmount())
      window.close()
    },
  }
}

/** 点一个元素并让副作用跑完。 */
const click = async (page: { window: DomWindow }, selector: string): Promise<void> => {
  const element = page.window.document.querySelector(selector)
  assert.ok(element, `element ${selector} must render`)
  await harness.act(async () => {
    element.dispatchEvent(new page.window.MouseEvent('click', { bubbles: true }))
  })
  await harness.act(async () => {})
}

/** 改一个受控下拉的取值：走原型上的原生 setter，否则 React 的值跟踪器会认为没变而不派发 onChange。 */
const choose = async (page: { window: DomWindow }, selector: string, value: string): Promise<void> => {
  const element = page.window.document.querySelector(selector) as unknown as object
  assert.ok(element, `element ${selector} must render`)
  const setter = Object.getOwnPropertyDescriptor(page.window.HTMLSelectElement.prototype, 'value')?.set
  assert.ok(setter, 'the select value setter must exist')
  setter.call(element, value)
  await harness.act(async () => {
    ;(element as { dispatchEvent(event: unknown): void }).dispatchEvent(
      new page.window.Event('change', { bubbles: true }),
    )
  })
  await harness.act(async () => {})
}

test('列表渲染：每个样本一行，来源/原因/状态按控制面取值显示', async () => {
  const calls: Array<Record<string, unknown>> = []
  const page = await renderPage(apiWith(calls))
  try {
    assert.ok(page.html.includes('sample-1'), 'the first sample renders')
    assert.ok(page.html.includes('sample-2'), 'the second sample renders')
    assert.ok(page.html.includes('决定审计'), 'the source kind renders its copy')
    assert.ok(page.html.includes('随机抽样'), 'the draw reason renders its copy')
    assert.ok(page.html.includes('待裁决'), 'a pending sample is labelled as awaiting a verdict')
    assert.ok(page.html.includes('共 2 项'), 'the total comes from the control plane')
    assert.equal(calls.length, 1, 'one read at boot')
  } finally {
    await page.close()
  }
})

test('筛选参数：默认不带筛选，选择后按 state/sourceKind 重新读取', async () => {
  const calls: Array<Record<string, unknown>> = []
  const page = await renderPage(apiWith(calls))
  try {
    assert.deepEqual(calls[0], { state: '', sourceKind: '', limit: 50, offset: 0 }, 'the boot read carries no filter')
    await choose(page, 'select[aria-label="按状态筛选"]', 'MISJUDGED')
    assert.equal(calls[calls.length - 1].state, 'MISJUDGED', 'the chosen state reaches the API')
    assert.equal(calls[calls.length - 1].sourceKind, '', 'the untouched source filter stays empty')
    await choose(page, 'select[aria-label="按来源筛选"]', 'AUTO_DISPOSITION')
    assert.equal(calls[calls.length - 1].sourceKind, 'AUTO_DISPOSITION', 'the chosen source reaches the API')
    assert.equal(calls[calls.length - 1].state, 'MISJUDGED', 'the state filter is still passed')
    assert.equal(calls[calls.length - 1].offset, 0, 'a filter change restarts from the first page')
  } finally {
    await page.close()
  }
})

test('影响范围：点行展开该样本的运行与交付包，state 原样显示，空工作号如实标注', async () => {
  const calls: Array<Record<string, unknown>> = []
  const page = await renderPage(apiWith(calls))
  try {
    assert.equal(page.html.includes('spot-check-affected-runs'), false, 'the scope is collapsed at first')
    await click(page, 'button[aria-expanded="false"]')
    assert.ok(page.html.includes('spot-check-affected-runs'), 'the runs table renders after expanding')
    assert.ok(page.html.includes('spot-check-affected-packages'), 'the packages table renders too')
    assert.ok(page.html.includes('run-1'), 'the affected run is listed')
    assert.ok(page.html.includes('package-1'), 'the affected package is listed')
    assert.ok(page.html.includes('SUCCEEDED'), 'the run state is shown as the control plane reports it')
    assert.ok(page.html.includes('SEALED'), 'the package state is shown as the control plane reports it')
    assert.ok(page.html.includes('未关联工作'), 'a null work id is stated, not invented')
  } finally {
    await page.close()
  }
})

test('拒绝态：平台拒绝码映射为拒绝文案，页面保留失败态且不画样本', async () => {
  const calls: Array<Record<string, unknown>> = []
  const page = await renderPage(apiWith(calls, {
    spotChecks: async () => { throw new PlatformApiError('PLATFORM_AUTHORIZATION_DENIED', 403) },
  }))
  try {
    assert.ok(page.html.includes('role="alert"'), 'the page reports the failure')
    assert.ok(page.html.includes('无法读取抽检样本'), 'the failure names what could not be read')
    assert.ok(page.html.includes('平台拒绝该操作'), 'a known code maps to its copy')
    assert.equal(page.html.includes('sample-1'), false, 'no sample is drawn from a failed read')
  } finally {
    await page.close()
  }
})

test('影响范围读取失败时给出拒绝文案，不把空表画成「没有受影响」', async () => {
  const calls: Array<Record<string, unknown>> = []
  const page = await renderPage(apiWith(calls, {
    spotCheckAffected: async () => { throw new PlatformApiError('PLATFORM_AUTHORIZATION_DENIED', 403) },
  }))
  try {
    await click(page, 'button[aria-expanded="false"]')
    assert.ok(page.html.includes('spot-check-affected-error'), 'the scope failure is reported')
    assert.ok(page.html.includes('无法读取影响范围'), 'the failure names the scope')
    assert.equal(page.html.includes('没有受影响的运行。'), false, 'a failed read is never drawn as an empty scope')
  } finally {
    await page.close()
  }
})

test('不出现结论性字样，也不提供任何裁决或处置入口', async () => {
  const calls: Array<Record<string, unknown>> = []
  const page = await renderPage(apiWith(calls))
  try {
    for (const word of ['通过', '正常', '可发布', '合格', 'pass', 'approved', 'ok', 'green']) {
      assert.equal(page.html.includes(word), false, `the page never states ${word}`)
    }
    assert.equal(page.html.includes('<textarea'), false, 'no free-text write surface')
    // 每行一个「查看影响范围」按钮，加上翻页两个按钮，除此之外没有写入口。
    assert.equal((page.html.match(/<button/g) ?? []).length, SAMPLES.length + 2, 'only read buttons exist')
    assert.equal(page.html.includes('裁决</button>'), false, 'no verdict button is offered')
  } finally {
    await page.close()
  }
})

/** W-14：展开行的影响范围读取按展开行守卫——切行后晚到的旧响应不得写入，收起即清空。 */
test('影响范围随展开行守卫：切行后晚到的旧响应不得写入，收起即清空', async () => {
  const calls: Array<Record<string, unknown>> = []
  const pendingBySample = new Map<string, (view: unknown) => void>()
  const affectedOf = (runId: string, packageId: string) => ({
    runs: [{ runId, workId: `work-${runId}`, state: 'SUCCEEDED' }],
    packages: [{ packageId, workId: null, state: 'SEALED' }],
  })
  const api = {
    spotChecks: async (filter: Record<string, unknown>) => {
      calls.push(filter)
      return { items: SAMPLES, total: SAMPLES.length }
    },
    spotCheckAffected: async (sampleId: string) => {
      if (sampleId === 'sample-2') return affectedOf('run-2', 'package-2')
      return new Promise((resolve) => { pendingBySample.set(sampleId, resolve) })
    },
  }
  const page = await renderPage(api)
  try {
    // 展开第一行（sample-1）：其影响范围读取挂起。
    await click(page, 'button[aria-expanded="false"]')
    assert.equal(page.html.includes('spot-check-affected-runs'), false, 'sample-1 的读取仍在途，不画空表')
    // 切到第二行（sample-2）：其影响范围即时返回。
    await click(page, 'button[aria-expanded="false"]')
    assert.ok(page.html.includes('run-2'), 'sample-2 的影响范围已显示')
    assert.equal(page.html.includes('run-1'), false, '切行后 sample-1 的事实不得残留')
    // sample-1 的过期响应此时才到：不得覆盖当前展开行。
    const resolveStale = pendingBySample.get('sample-1')
    assert.ok(resolveStale, 'sample-1 的读取必须在途')
    await harness.act(async () => { resolveStale(affectedOf('run-1', 'package-1')) })
    await harness.act(async () => {})
    assert.equal(page.html.includes('run-1'), false, '过期响应不得写入当前展开行')
    assert.ok(page.html.includes('run-2'), '当前行事实保持不变')
    // 再点同一行收起：展开状态与影响范围同时清空。
    await click(page, 'button[aria-expanded="true"]')
    assert.equal(page.html.includes('spot-check-affected-runs'), false, '收起后影响范围清空')
    assert.equal(page.html.includes('run-2'), false, '收起后不得残留当前行事实')
  } finally {
    await page.close()
  }
})
