/** 总监 DEV-05 指出的缺失定向测试：W-06/W-07/W-08/W-09/W-13。
 *
 *  W-07（交付包审计抽屉）、W-09（问答回复面板）、W-13（逐臂面板随轮次重挂载）用真实组件渲染：
 *  InteractionPanel 与 DeliveryPackagesCard 从 WorkbenchPage 以极小导出供测试，RoundConsole
 *  是既有导出。react/react-dom/jsdom 与其他页面测试同源，取宿主依赖树副本打包后渲染。
 *  W-06（成果读取守卫）与 W-08（新建工作空间/目录守卫与翻页上限）所在组件（WorkDetail、
 *  NewWorkForm）依赖整页上下文，无法低成本单挂，这里以源码契约断言钉死守卫语句——局限：
 *  只能证明守卫代码在场，不能证明运行时行为。
 */
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { setPreferences } from '../src/client/i18n.js'

const here = dirname(fileURLToPath(import.meta.url))
const HOST_STORE = join(here, '..', '..', '..', 'upstream', 'deepseek-harness-git', 'node_modules', '.pnpm')

/** 宿主依赖树里按包名前缀取一份已安装副本（react 与 react-dom 必须同源，否则 hooks 会报错）。 */
const hostPackage = (prefix: string): string => {
  const dir = readdirSync(HOST_STORE).filter((name) => name.startsWith(`${prefix}@`)).sort().pop()
  assert.ok(dir, `missing ${prefix} in the host dependency store`)
  return join(HOST_STORE, dir as string, 'node_modules', prefix)
}

/** React 的调度器在 Node 里用 MessageChannel 唤醒任务；换成 setImmediate 驱动的端口对，
 *  语义相同但不留句柄，测试进程能退出。 */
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

type DomWindow = Window & {
  close(): void
  Event: typeof Event
  MouseEvent: typeof MouseEvent
  HTMLInputElement: typeof HTMLInputElement
}
interface Harness {
  createRoot(container: Element): { render(node: unknown): void; unmount(): void }
  act(run: () => Promise<void> | void): Promise<void>
  createElement(type: unknown, props: unknown): unknown
  InteractionPanel: unknown
  DeliveryPackagesCard: unknown
  RoundConsole: unknown
  JSDOM: new (html: string) => { window: DomWindow }
}

const tempDir = mkdtempSync(join(tmpdir(), 'directed-guards-render-'))
after(() => rmSync(tempDir, { recursive: true, force: true }))

const harness = await (async (): Promise<Harness> => {
  const react = hostPackage('react')
  const reactDom = hostPackage('react-dom')
  const jsdom = hostPackage('jsdom')
  // WorkbenchPage 的会话宿主链路在模块顶层走 window.__ModuleLoader__ 注册；先立一个
  // 全局 jsdom window 与空注册器，再载入打包产物，模块初始化才不炸。
  const dom = (await import(pathToFileURL(join(jsdom, 'lib/api.js')).href)) as {
    JSDOM: Harness['JSDOM']
  }
  const boot = new dom.JSDOM('<!doctype html><div id="root"></div>')
  const bootGlobals = globalThis as Record<string, unknown>
  bootGlobals.window = boot.window
  bootGlobals.document = boot.window.document
  Object.defineProperty(globalThis, 'navigator', { value: boot.window.navigator, configurable: true })
  ;(boot.window as unknown as Record<string, unknown>).__ModuleLoader__ = { load: () => {} }
  const bundle = await build({
    stdin: {
      contents: [
        "export { InteractionPanel, DeliveryPackagesCard } from './src/client/WorkbenchPage.js'",
        "export { RoundConsole } from './src/client/training-rounds-panel.js'",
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
  const mod = (await import(pathToFileURL(file).href)) as Omit<Harness, 'JSDOM'>
  return { ...mod, JSDOM: dom.JSDOM }
})()

/** 一个独立的 jsdom 容器：render / 重渲染 / 点击 / 输入 / 卸载都取当前 DOM。 */
const mountOf = async (node: { component: unknown; props: Record<string, unknown> }) => {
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
  const render = async (component: unknown, props: Record<string, unknown>) => {
    await harness.act(async () => { root.render(harness.createElement(component, props)) })
    await flush()
  }
  await render(node.component, node.props)
  return {
    html: (): string => (container as unknown as { innerHTML: string }).innerHTML,
    window,
    render,
    flush,
    /** 原生 setter + input 事件：绕过 React 的值跟踪器，等价真实键入。 */
    type: async (selector: string, text: string): Promise<void> => {
      const element = window.document.querySelector(selector) as unknown as object
      assert.ok(element, `element ${selector} must render`)
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set
      assert.ok(setter, 'the input value setter must exist')
      setter.call(element, text)
      await harness.act(async () => {
        ;(element as { dispatchEvent(event: unknown): void }).dispatchEvent(new window.Event('input', { bubbles: true }))
      })
      await flush()
    },
    /** 按可见文字点第 nth 个按钮（不含匹配项时显式失败）。 */
    clickButtonWithText: async (text: string, nth = 0): Promise<void> => {
      const candidates = [...window.document.querySelectorAll('button')]
        .filter((button) => (button as HTMLElement).textContent?.trim() === text)
      const element = candidates[nth]
      assert.ok(element, `button with text ${text} (#${nth}) must render`)
      await harness.act(async () => {
        element.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
      })
      await flush()
    },
    clickElement: async (selector: string, nth = 0): Promise<void> => {
      const candidates = window.document.querySelectorAll(selector)
      const element = candidates[nth] as HTMLElement | undefined
      assert.ok(element, `element ${selector} (#${nth}) must render`)
      await harness.act(async () => {
        element.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
      })
      await flush()
    },
    close: async (): Promise<void> => {
      await harness.act(async () => root.unmount())
      window.close()
    },
  }
}

test('W-09 问答回复：切换运行先清空上一轮列表与草稿，慢的旧响应不得覆盖', async () => {
  const itemOf = (runId: string) => ({
    interactionId: `int-${runId}`,
    runId,
    sessionId: 's-1',
    requestId: 'r-1',
    kind: 'user-question',
    body: { questions: [{ id: `q-${runId}`, question: `问题-${runId}` }] },
    state: 'PENDING',
    createdAt: '2026-12-10T00:00:00.000Z',
  })
  const pending = new Map<string, (view: unknown) => void>()
  const reads: string[] = []
  const api = {
    runInteractions: async (runId: string) => {
      reads.push(runId)
      if (runId === 'run-1') return { items: [itemOf('run-1')] }
      return new Promise((resolve) => { pending.set(runId, resolve) })
    },
  }
  const page = await mountOf({ component: harness.InteractionPanel, props: { api, runId: 'run-1', refreshToken: 0, onChanged: () => {} } })
  try {
    assert.ok(page.html().includes('问题-run-1'), '首轮问答已显示')
    await page.type('input[aria-label="问题-run-1 的自定义回答"]', '草稿-1')
    // 切到 run-2：上一轮列表必须立即清空（run-2 的读取仍在途）。
    await page.render(harness.InteractionPanel, { api, runId: 'run-2', refreshToken: 0, onChanged: () => {} })
    assert.equal(page.html().includes('问题-run-1'), false, '切换后上一轮问答不得残留')
    assert.deepEqual(reads, ['run-1', 'run-2'])
    // 再切 run-3（run-2 仍未返回，成为过期响应）。
    await page.render(harness.InteractionPanel, { api, runId: 'run-3', refreshToken: 0, onChanged: () => {} })
    const resolveStale = pending.get('run-2')
    assert.ok(resolveStale, 'run-2 的读取必须在途')
    await harness.act(async () => { resolveStale({ items: [itemOf('run-2')] }) })
    await page.flush()
    assert.equal(page.html().includes('问题-run-2'), false, '过期响应不得覆盖当前运行')
    const resolveCurrent = pending.get('run-3')
    assert.ok(resolveCurrent, 'run-3 的读取必须在途')
    await harness.act(async () => { resolveCurrent({ items: [itemOf('run-3')] }) })
    await page.flush()
    assert.ok(page.html().includes('问题-run-3'), '当前运行问答正常显示')
    // 草稿随切换清空：新运行的输入框不得带上一轮键入。
    const fresh = page.window.document.querySelector('input[aria-label="问题-run-3 的自定义回答"]') as unknown as { value: string } | null
    assert.ok(fresh, '新运行的问答输入框已渲染')
    assert.equal(fresh.value, '', '切换运行后草稿不得残留')
  } finally {
    await page.close()
  }
})

const packageOf = (packageId: string) => ({
  packageId,
  workId: 'work-1',
  runId: `${packageId}-run-9`,
  state: 'SEALED',
  manifest: { runId: `run-${packageId}`, appId: 'app-1', appVersion: '1.0.0', artifacts: [{ name: `${packageId}.csv`, digest: 'd'.repeat(64), bytes: 3 }], review: null },
  packageDigest: 'p'.repeat(64),
  sealedBy: 'operator-1',
  revision: 1,
  createdAt: '2026-12-10T00:00:00.000Z',
  updatedAt: '2026-12-10T00:00:00.000Z',
})

const auditOf = (action: string, target: string, sequence: number) => ({
  entries: [{ sequence, actor: `operator-${target}`, action, target, createdAt: '2026-12-10T00:00:00.000Z' }],
  headDigest: 'h'.repeat(64),
  lastSequence: sequence,
  count: 1,
})

test('W-07 交付包审计抽屉：切包先清空旧条目，慢的过期响应不得写入当前包', async () => {
  const pendingA: Array<(view: unknown) => void> = []
  const pendingB: Array<(view: unknown) => void> = []
  let aCalls = 0
  const api = {
    workDeliveryPackages: async () => ({ total: 2, items: [packageOf('pkg-a'), packageOf('pkg-b')] }),
    auditExport: async (filter: { target?: string }) => {
      if (filter.target === 'pkg-a') {
        aCalls += 1
        // 首次挂起（成为晚到的过期响应），此后即时返回。
        if (aCalls === 1) return new Promise((resolve) => { pendingA.push(resolve) })
        return auditOf('PKG_A_ACTION', 'pkg-a', 1)
      }
      return new Promise((resolve) => { pendingB.push(resolve) })
    },
  }
  const page = await mountOf({ component: harness.DeliveryPackagesCard, props: { api, workId: 'work-1', runs: { total: 0, items: [] }, workArchived: false } })
  try {
    assert.ok(page.html().includes('pkg-a-ru'), '交付包清单已渲染（行内显示运行号前 8 位）')
    // 1) 展开 pkg-a：读取挂起；切到 pkg-b 后旧包条目不得出现。
    await page.clickButtonWithText('查看审计', 0)
    assert.equal(page.html().includes('PKG_A_ACTION'), false, 'pkg-a 的首次读取仍在途')
    await page.clickButtonWithText('查看审计', 1)
    assert.equal(page.html().includes('PKG_A_ACTION'), false, '切包后旧条目不得残留')
    // 2) 当前包（pkg-b）响应先到。
    const resolveB1 = pendingB.shift()
    assert.ok(resolveB1, 'pkg-b 的审计读取必须在途')
    await harness.act(async () => { resolveB1(auditOf('PKG_B_ACTION_1', 'pkg-b', 2)) })
    await page.flush()
    assert.ok(page.html().includes('PKG_B_ACTION_1'), '当前包审计条目可见')
    // 3) 过期的 pkg-a 响应此时才到：不得写入 pkg-b 的抽屉。
    const resolveA1 = pendingA.shift()
    assert.ok(resolveA1, 'pkg-a 的过期读取必须在途')
    await harness.act(async () => { resolveA1(auditOf('PKG_A_ACTION', 'pkg-a', 1)) })
    await page.flush()
    assert.equal(page.html().includes('PKG_A_ACTION'), false, '过期响应不得写回当前包')
    assert.ok(page.html().includes('PKG_B_ACTION_1'), '当前包条目保持不变')
    // 4) 切回 pkg-a（即时返回）再切回 pkg-b：旧条目必须随切换立即清空。
    await page.clickButtonWithText('查看审计', 0)
    assert.ok(page.html().includes('PKG_A_ACTION'), '切回 pkg-a 后其条目可见')
    await page.clickButtonWithText('查看审计', 1)
    assert.equal(page.html().includes('PKG_A_ACTION'), false, '切包先清空旧条目')
    const resolveB2 = pendingB.shift()
    assert.ok(resolveB2, 'pkg-b 的第二次审计读取必须在途')
    await harness.act(async () => { resolveB2(auditOf('PKG_B_ACTION_2', 'pkg-b', 3)) })
    await page.flush()
    assert.ok(page.html().includes('PKG_B_ACTION_2'), '当前包新条目可见')
    assert.equal(page.html().includes('PKG_A_ACTION'), false, '旧包条目不再出现')
  } finally {
    await page.close()
  }
})

const roundOf = (roundId: string) => ({
  roundId,
  projectId: 'p-1',
  kind: 'R0',
  state: 'PENDING',
  baselineVersion: 1,
  arms: [],
  acceptance: {},
  stopEvents: [],
  createdAt: '2026-12-10T00:00:00.000Z',
  revision: `rev-${roundId}`,
  missingGates: [],
})

test('W-13 逐臂面板随轮次重挂载：换轮后绑定草稿本地残留清空', async () => {
  const api = { listTrainingRounds: async () => ({ items: [roundOf('tr-1'), roundOf('tr-2')] }) }
  const page = await mountOf({
    component: harness.RoundConsole,
    props: { api, project: { projectId: 'p-1', codeName: '合成训练项目', state: 'ACTIVE' }, locale: 'zh-CN', onProjectChanged: async () => {} },
  })
  try {
    assert.equal(page.window.document.querySelectorAll('[data-testid="training-round-row"]').length, 2, '两条轮次行渲染')
    await page.clickElement('[data-testid="training-round-row"]', 0)
    assert.ok(page.html().includes('data-testid="training-arms"'), '选中轮后逐臂面板挂载')
    await page.type('[data-testid="training-bind-runId"]', 'run-draft-1')
    const before = page.window.document.querySelector('[data-testid="training-bind-runId"]') as unknown as { value: string } | null
    assert.equal(before?.value, 'run-draft-1', '绑定草稿已键入')
    // 换轮（W-13）：key={selected.roundId} 触发重挂载，草稿必须清空。
    await page.clickElement('[data-testid="training-round-row"]', 1)
    const after = page.window.document.querySelector('[data-testid="training-bind-runId"]') as unknown as { value: string } | null
    assert.ok(after, '换轮后逐臂面板仍在')
    assert.equal(after.value, '', '换轮后绑定草稿不得残留')
  } finally {
    await page.close()
  }
})

test('W-06 源码契约：成果读取按最近一次 runId 守卫，无选中运行时作废在途读取', async () => {
  const source = await readFile(new URL('../src/client/WorkbenchPage.tsx', import.meta.url), 'utf8')
  assert.match(source, /const artifactsRunRef = useRef<string \| null>\(null\)/, '守卫 ref 必须声明')
  assert.match(source, /const loadArtifacts = useCallback\(async \(runId: string\) => \{\s*artifactsRunRef\.current = runId/, '发请求前先登记本次 runId')
  assert.match(source, /const result = await api\.runArtifacts\(runId\)\s*if \(artifactsRunRef\.current !== runId\) return/, '成功路径：过期响应不得写回')
  assert.match(source, /if \(artifactsRunRef\.current !== runId\) return\s*setArtifacts\(\[\]\)/, '失败路径：过期响应不得写回')
  assert.match(source, /artifactsRunRef\.current = null\s*setArtifacts\(\[\]\)/, '无选中运行时作废在途读取')
})

test('W-08 源码契约：工作空间/获准目录按项目守卫，目录翻页有页数上限与游标不前进终止', async () => {
  const source = await readFile(new URL('../src/client/WorkbenchPage.tsx', import.meta.url), 'utf8')
  assert.match(source, /const spacesProjectRef = useRef\(''\)/, '工作空间守卫 ref 必须声明')
  assert.match(source, /const result = await api\.projectWorkspaces\(id\)\s*if \(spacesProjectRef\.current !== id\) return/, '工作空间成功路径守卫')
  assert.match(source, /setSpaces\(null\)\s*setSpacesError\(errorDetail\(reason\)\)/, '工作空间失败路径不得留旧清单（座位持原文，ErrorBox 出人话+折叠详情）')
  assert.match(source, /const catalogProjectRef = useRef\(''\)/, '目录守卫 ref 必须声明')
  assert.match(source, /const maxPages = 50/, '目录翻页必须有页数上限')
  assert.match(source, /if \(pageIndex >= maxPages\) throw new Error\(`目录分页超过 \$\{maxPages\} 页，已中止读取。`\)/, '超上限必须显式报错终止')
  assert.match(source, /page\.nextCursor === cursor\) throw new Error\('目录分页游标未前进，已中止读取。'\)/, '游标不前进必须显式报错终止')
  assert.match(source, /if \(catalogProjectRef\.current !== id\) return\s*if \(!cursor\) break/, '翻页中途换项目必须终止')
  assert.match(source, /if \(catalogProjectRef\.current !== id\) return\s*setCatalog\(items\)/, '目录成功路径守卫')
})
