/** W-12/W-15 回归：api 层对非 JSON 正文、残缺百分号头、NDJSON 残缺行与挂起的审计导出都按
 *  明确错误处理，不抛裸异常；四轴事实页换包先清空旧事实，慢的过期响应不得覆盖当前包。
 *
 *  组件渲染沿用 deliverable-axis-page.test.ts 的宿主依赖方案：react/react-dom/jsdom 从宿主
 *  依赖树按路径解析，esbuild 打进临时目录后用 jsdom 客户端渲染真实组件，不新增依赖声明。
 */
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { API_TIMEOUT_CODE, PlatformApiError, WorkbenchApi as Api } from '../src/api.js'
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

const tempDir = mkdtempSync(join(tmpdir(), 'stale-guard-render-'))
after(() => rmSync(tempDir, { recursive: true, force: true }))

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

/** 返回指定 status 与原始正文的 fetch 替身：正文不经过 JSON.stringify，才能测非 JSON 响应。 */
const rawFetch = (handler: (url: string, init?: unknown) => {
  status: number
  body: string
  headers?: { get(name: string): string | null }
}) => (async (url: string, init?: unknown) => {
  const result = handler(url, init)
  return {
    ok: result.status >= 200 && result.status < 300,
    status: result.status,
    text: async () => result.body,
    headers: result.headers,
  }
}) as never

test('非 JSON 错误正文映射为通用错误码，不再抛裸 SyntaxError（W-15）', async () => {
  const api = new Api('', rawFetch(() => ({ status: 503, body: '<html>gateway down</html>' })))
  await assert.rejects(
    () => api.workContext('w1'),
    (error: unknown) => error instanceof PlatformApiError && error.code === 'PLATFORM_OPERATION_FAILED' && error.status === 503,
  )
})

test('非 JSON 成功正文按 PLATFORM_BAD_RESPONSE_BODY 明确报出，不是 SyntaxError（W-15）', async () => {
  const api = new Api('', rawFetch(() => ({ status: 200, body: '<html>not json</html>' })))
  await assert.rejects(
    () => api.workContext('w1'),
    (error: unknown) => error instanceof PlatformApiError && error.code === 'PLATFORM_BAD_RESPONSE_BODY',
  )
})

test('x-sync-reason 头百分号编码残缺时按原样回退，不抛 URIError（W-15）', async () => {
  const api = new Api('', rawFetch(() => ({
    status: 502,
    body: JSON.stringify({ code: 'MODEL_ROUTE_FAILED' }),
    headers: { get: (name: string) => (name === 'x-sync-reason' ? '%zzbroken' : null) },
  })))
  await assert.rejects(
    () => api.workContext('w1'),
    (error: unknown) => error instanceof PlatformApiError && error.code === 'MODEL_ROUTE_FAILED' && error.message.includes('%zzbroken'),
  )
})

test('auditExport 容忍代理截断产生的残缺 NDJSON 行，其余行照常解析（W-15）', async () => {
  const line = (sequence: number) => JSON.stringify({ sequence, digest: 'd'.repeat(64) })
  const api = new Api('', rawFetch(() => ({ status: 200, body: `${line(1)}\nnot-json\n${line(2)}` })))
  const result = await api.auditExport({ limit: 200 })
  assert.equal(result.count, 2)
  assert.equal(result.headDigest, 'd'.repeat(64))
  assert.equal(result.lastSequence, 2)
})

test('auditExport 控制面挂起时按慢请求超时中止，不无限等待（W-15）', async () => {
  const hangingFetch = (async (_url: string, init?: { signal?: AbortSignal }) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
  })) as never
  const api = new Api('', hangingFetch, { timeoutMs: 20, slowTimeoutMs: 20 })
  await assert.rejects(
    () => api.auditExport({ limit: 1 }),
    (error: unknown) => error instanceof PlatformApiError && error.code === API_TIMEOUT_CODE,
  )
})

test('审核面回执导出对非 JSON 错误正文退回通用错误码（W-15）', async () => {
  const api = new Api('', rawFetch(() => ({ status: 500, body: 'boom' })))
  await assert.rejects(
    () => api.exportKnowledgeReviewReceipts('cand-1'),
    (error: unknown) => error instanceof PlatformApiError && error.code === 'PLATFORM_OPERATION_FAILED' && error.status === 500,
  )
})

const factsOf = (packageId: string, detail: string) => ({
  packageId,
  facts: { knowledgeState: 'ACTIVE' },
  completeness: { knowledgeState: true, audienceRelease: false, qcUat: false, clinicalApproval: false },
  records: [{ axis: 'knowledgeState', state: 'ACTIVE', detail, recordedBy: 'operator-1', recordedAt: '2026-12-10T00:00:00.000Z' }],
})

test('四轴事实页：重查先清空旧事实，慢的过期响应不得覆盖当前结果（W-12）', async () => {
  const MARK_A = '慢包事实-A'
  const requests: Array<(value: unknown) => void> = []
  const api = {
    deliveryPackageFacts: (packageId: string) => {
      assert.equal(packageId, 'pkg-a')
      return new Promise((resolve) => { requests.push(resolve) })
    },
  }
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
    root.render(harness.createElement(harness.DeliverableAxisPage, { api, token: 1, packageId: 'pkg-a' }))
  })
  await harness.act(async () => {})
  const html = (): string => (container as unknown as { innerHTML: string }).innerHTML
  const assertShown = (marker: string): void => { assert.ok(html().includes(marker), `当前包事实（${marker}）必须显示`) }
  const assertAbsent = (marker: string): void => { assert.equal(html().includes(marker), false, `事实（${marker}）不得显示`) }
  const settle = async (index: number, marker: string): Promise<void> => {
    const resolve = requests[index]
    assert.ok(resolve, `第 ${index + 1} 次请求必须在途`)
    await harness.act(async () => { resolve(factsOf('pkg-a', marker)) })
    await harness.act(async () => {})
  }
  const bumpToken = async (token: number): Promise<void> => {
    await harness.act(async () => {
      root.render(harness.createElement(harness.DeliverableAxisPage, { api, token, packageId: 'pkg-a' }))
    })
    await harness.act(async () => {})
  }

  try {
    // 1) 首次查询正常显示
    await settle(0, MARK_A)
    assertShown(MARK_A)
    // 2) 重查（token 2，请求在途）：旧事实立即清空
    await bumpToken(2)
    assertAbsent(MARK_A)
    // 3) 再次重查（请求在途，上一次响应仍未返回）
    await bumpToken(3)
    assert.equal(requests.length, 3)
    // 4) 上一次的过期响应此时才到：不得覆盖
    await settle(1, MARK_A)
    assertAbsent(MARK_A)
    // 5) 当前查询的响应返回后正常显示
    await settle(2, MARK_A)
    assertShown(MARK_A)
  } finally {
    await harness.act(async () => root.unmount())
    window.close()
  }
})
