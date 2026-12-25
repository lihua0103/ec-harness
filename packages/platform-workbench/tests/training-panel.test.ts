/** 训练控制器页（U-01～U-04）的合同测试：钉死每个 api 方法的 URL / 方法 / 请求体映射、
 *  训练页已登记进视图清单与导航、中英文文案齐备，以及写失败判定与双臂入参整形。
 *
 *  控制面端点由另一路实现，这里只钉客户端按 HTTP 合同发出的请求，不做端到端联调。
 */
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { PlatformApiError, errorDetail, WorkbenchApi as Api } from '../src/api.js'
import { TRAINING_COPY_KEYS } from '../src/client/training-panel.js'
import { trainingWriteFailure } from '../src/client/training-write.js'
import { armBindingOf, armScoreOf, roundFactsOf } from '../src/client/training-rounds-panel.js'
import { setPreferences, t, translationKeys } from '../src/client/i18n.js'
import type { TrainingRoundView } from '../src/api.js'

interface Seen {
  method: string
  url: string
  body: unknown
}

/** 捕获型 api：记录每次请求的方法、URL 与解析后的请求体，响应由用例给定。 */
const capturingApi = (seen: Seen[], respond: (seen: Seen) => { status: number; body: unknown } = () => ({ status: 200, body: {} })): Api =>
  new Api('', (async (url: string, init?: { method?: string; body?: string }) => {
    const record: Seen = {
      method: init?.method ?? 'GET',
      url,
      body: init?.body === undefined ? undefined : JSON.parse(init.body),
    }
    seen.push(record)
    const { status, body } = respond(record)
    return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) }
  }) as never)

const PROJECT = {
  projectId: 'p 1',
  codeName: '合成训练项目',
  controlledDir: '/controlled',
  inputs: [{ logicalName: 'a.xlsx', sha256: 'a'.repeat(64), type: 'template' }],
  masterDigestPresent: true,
  baselineVersion: 0,
  state: 'REGISTERED' as const,
  createdAt: '2026-12-10T00:00:00.000Z',
  revision: 'rev-1',
}

const ROUND = {
  roundId: 'tr 1',
  projectId: 'p 1',
  kind: 'R0' as const,
  state: 'PENDING' as const,
  baselineVersion: 0,
  arms: [],
  acceptance: {},
  stopEvents: [],
  createdAt: '2026-12-10T00:00:00.000Z',
  revision: 'rev-r0',
  missingGates: ['PRE_R0_ENV'],
}

test('项目端点：清单与详情走 GET，登记走 POST 且母本摘要随登记体提交', async () => {
  const seen: Seen[] = []
  const api = capturingApi(seen, () => ({ status: 200, body: { items: [PROJECT] } }))
  const page = await api.listTrainingProjects()
  assert.deepEqual(page.items, [PROJECT])
  assert.equal(seen[0]?.method, 'GET')
  assert.equal(seen[0]?.url, '/api/training/projects')
  assert.equal(seen[0]?.body, undefined)

  await api.trainingProject('p 1')
  assert.equal(seen[1]?.url, '/api/training/projects/p%201')
  assert.equal(seen[1]?.method, 'GET')

  const input = {
    codeName: '合成训练项目',
    controlledDir: '/controlled',
    inputs: [{ logicalName: 'a.xlsx', sha256: 'b'.repeat(64), type: 'template' }],
    masterDigest: 'c'.repeat(64),
  }
  await api.createTrainingProject(input)
  assert.equal(seen[2]?.method, 'POST')
  assert.equal(seen[2]?.url, '/api/training/projects')
  assert.deepEqual(seen[2]?.body, input)
})

test('基线端点：首冻与重算分两个路径，请求体都带九项基线', async () => {
  const seen: Seen[] = []
  const api = capturingApi(seen)
  const baseline = Object.fromEntries(
    ['C-1', 'C-2', 'C-3', 'C-4', 'C-5', 'C-6', 'C-7', 'C-8', 'C-9'].map((key) => [key, { hash: `h-${key}`, value: `v-${key}` }]),
  )
  await api.freezeTrainingBaseline('p1', baseline)
  assert.equal(seen[0]?.method, 'POST')
  assert.equal(seen[0]?.url, '/api/training/projects/p1/baseline')
  assert.deepEqual(seen[0]?.body, { baseline })

  await api.recomputeTrainingBaseline('p1', baseline)
  assert.equal(seen[1]?.method, 'POST')
  assert.equal(seen[1]?.url, '/api/training/projects/p1/baseline/recompute')
  assert.deepEqual(seen[1]?.body, { baseline })
})

test('项目状态迁移带目标状态与读取时的修订号', async () => {
  const seen: Seen[] = []
  const api = capturingApi(seen)
  await api.transitionTrainingProject('p1', { to: 'ACTIVE', expectedRevision: 'rev-1' })
  assert.equal(seen[0]?.method, 'POST')
  assert.equal(seen[0]?.url, '/api/training/projects/p1/transition')
  assert.deepEqual(seen[0]?.body, { to: 'ACTIVE', expectedRevision: 'rev-1' })
})

test('轮次端点：清单按 projectId 过滤，详情与各写操作的路径与请求体一一对应', async () => {
  const seen: Seen[] = []
  const api = capturingApi(seen, () => ({ status: 200, body: ROUND }))
  await api.listTrainingRounds('p 1')
  assert.equal(seen[0]?.method, 'GET')
  assert.equal(seen[0]?.url, '/api/training/rounds?projectId=p%201')
  await api.listTrainingRounds()
  assert.equal(seen[1]?.url, '/api/training/rounds')

  await api.createTrainingRound({ projectId: 'p1', kind: 'R2' })
  assert.equal(seen[2]?.method, 'POST')
  assert.equal(seen[2]?.url, '/api/training/rounds')
  assert.deepEqual(seen[2]?.body, { projectId: 'p1', kind: 'R2' })

  await api.trainingRound('tr 1')
  assert.equal(seen[3]?.url, '/api/training/rounds/tr%201')

  await api.transitionTrainingRound('tr1', { to: 'READY', expectedRevision: 'rev-r0' })
  assert.equal(seen[4]?.url, '/api/training/rounds/tr1/transition')
  assert.deepEqual(seen[4]?.body, { to: 'READY', expectedRevision: 'rev-r0' })

  await api.stopTrainingRound('tr1', { event: '模型路由不可用', expectedRevision: 'rev-r0' })
  assert.equal(seen[5]?.url, '/api/training/rounds/tr1/stop')
  assert.deepEqual(seen[5]?.body, { event: '模型路由不可用', expectedRevision: 'rev-r0' })

  await api.setTrainingRoundAcceptance('tr1', { key: 'H-09', verdict: 'PASS', expectedRevision: 'rev-r0' })
  assert.equal(seen[6]?.url, '/api/training/rounds/tr1/acceptance')
  assert.deepEqual(seen[6]?.body, { key: 'H-09', verdict: 'PASS', expectedRevision: 'rev-r0' })

  await api.markTrainingRoundProcessAudit('tr1', { done: true, expectedRevision: 'rev-r0' })
  assert.equal(seen[7]?.url, '/api/training/rounds/tr1/process-audit')
  assert.deepEqual(seen[7]?.body, { done: true, expectedRevision: 'rev-r0' })

  await api.setTrainingRoundClassificationCoverage('tr1', { coverage: 1, expectedRevision: 'rev-r0' })
  assert.equal(seen[8]?.url, '/api/training/rounds/tr1/classification-coverage')
  assert.deepEqual(seen[8]?.body, { coverage: 1, expectedRevision: 'rev-r0' })
})

test('臂端点：计划、绑定、评分与增量各走一条路径，绑定体不夹带修订号', async () => {
  const seen: Seen[] = []
  const api = capturingApi(seen)
  await api.planTrainingArm('tr1', { knowledgeMode: 'ON', spec: { budget: 'b-1' } })
  assert.equal(seen[0]?.method, 'POST')
  assert.equal(seen[0]?.url, '/api/training/rounds/tr1/arms')
  assert.deepEqual(seen[0]?.body, { knowledgeMode: 'ON', spec: { budget: 'b-1' } })

  const binding = {
    runId: 'run-1',
    snapshotDigest: 'd'.repeat(64),
    inputManifestDigest: 'e'.repeat(64),
    taskBookHash: 'f'.repeat(64),
    modelSelectionId: 'sel-1',
    modelRuntimeBundleDigest: 'a'.repeat(64),
    scorerVersion: 'scorer-1',
  }
  await api.bindTrainingArm('arm 1', binding)
  assert.equal(seen[1]?.method, 'POST')
  assert.equal(seen[1]?.url, '/api/training/arms/arm%201/bind')
  assert.deepEqual(seen[1]?.body, binding)

  await api.scoreTrainingArm('arm1', { precision: 0.9, recall: null })
  assert.equal(seen[2]?.method, 'POST')
  assert.equal(seen[2]?.url, '/api/training/arms/arm1/score')
  assert.deepEqual(seen[2]?.body, { score: { precision: 0.9, recall: null } })

  await api.trainingArmDelta('tr1', 'precision')
  assert.equal(seen[3]?.method, 'GET')
  assert.equal(seen[3]?.url, '/api/training/rounds/tr1/delta?metric=precision')
  assert.equal(seen[3]?.body, undefined)
})
test('修订号过期与记录缺失按控制面码透出，不被吞成成功', async () => {
  const stale = capturingApi([], () => ({ status: 409, body: { code: 'TRAINING_REVISION_STALE', detail: '期望 rev-1，当前 rev-2' } }))
  await assert.rejects(
    () => stale.transitionTrainingRound('tr1', { to: 'READY', expectedRevision: 'rev-1' }),
    (reason: unknown) => reason instanceof PlatformApiError && reason.code === 'TRAINING_REVISION_STALE' && reason.status === 409,
  )
  const missing = capturingApi([], () => ({ status: 404, body: { code: 'TRAINING_NOT_FOUND' } }))
  await assert.rejects(
    () => missing.trainingRound('tr9'),
    (reason: unknown) => reason instanceof PlatformApiError && reason.code === 'TRAINING_NOT_FOUND' && reason.status === 404,
  )
})

test('写失败判定：过期修订号单独成态，消息走 QA-01 人话（原文经 errorDetail 仍可诊断）', () => {
  const stale = trainingWriteFailure(new PlatformApiError('TRAINING_REVISION_STALE', 409, '期望 a，当前 b'))
  assert.equal(stale.stale, true)
  // QA-01：消息是人话，不再内嵌原始 code/detail。
  assert.match(stale.message, /已被他人修改/)
  assert.equal(stale.message.includes('TRAINING_REVISION_STALE'), false)
  assert.equal(stale.message.includes('期望 a，当前 b'), false)
  assert.match(errorDetail(new PlatformApiError('TRAINING_REVISION_STALE', 409, '期望 a，当前 b')), /期望 a，当前 b/)
  const conflict = trainingWriteFailure(new PlatformApiError('SOMETHING_ELSE', 409))
  assert.equal(conflict.stale, true, '409 是同一事实的兜底')
  const other = trainingWriteFailure(new PlatformApiError('TRAINING_INPUT_INVALID', 400, 'codeName 必填'))
  assert.equal(other.stale, false)
  assert.equal(other.message, '平台操作未完成，请稍后重试。')
  assert.equal(trainingWriteFailure(new Error('boom')).stale, false)
})

test('绑定入参整形：五项冻结指纹必填，快照只在给出内容时带上', () => {
  const base = {
    runId: 'run-1',
    inputManifestDigest: 'e'.repeat(64),
    taskBookHash: 'f'.repeat(64),
    modelSelectionId: 'sel-1',
    modelRuntimeBundleDigest: 'a'.repeat(64),
    scorerVersion: 'scorer-1',
    snapshotDigest: '',
  }
  const offArm = armBindingOf(base)
  assert.ok(offArm)
  assert.equal('snapshotDigest' in offArm, false, 'OFF 臂不夹带快照')
  const onArm = armBindingOf({ ...base, snapshotDigest: '  d'.repeat(1) })
  assert.equal(onArm?.snapshotDigest, 'd')
  assert.equal(armBindingOf({ ...base, runId: '  ' }), null, '缺 Run 编号不可提交')
  assert.equal(armBindingOf({ ...base, scorerVersion: '' }), null)
})

test('评分体整形：空值留 null 不伪装 0，空指标名丢弃', () => {
  assert.deepEqual(
    armScoreOf([
      { metric: 'precision', value: '0.9' },
      { metric: 'recall', value: '' },
      { metric: '  ', value: '1' },
      { metric: 'f1', value: 'not-a-number' },
    ]),
    { precision: 0.9, recall: null, f1: null },
  )
})

test('轮次事实：按台账验收键（structure / published）组装前置闸输入', () => {
  const round = (kind: TrainingRoundView['kind'], patch: Partial<TrainingRoundView> = {}): TrainingRoundView => ({
    ...ROUND,
    kind,
    roundId: `tr-${kind}`,
    ...patch,
  })
  const facts = roundFactsOf([
    round('R0', { state: 'ACCEPTED' }),
    round('R1', { acceptance: { structure: 'PASS' } }),
    round('R2', { processAuditDone: true }),
    round('R3', { classificationCoverage: 1 }),
    round('R4', { acceptance: { published: 'PASS' } }),
  ])
  assert.deepEqual(facts, {
    R0: 'ACCEPTED',
    R1StructureAcceptance: 'PASS',
    R2ProcessAuditDone: true,
    R3ClassificationCoverage: 1,
    R4PublishedAcceptance: 'PASS',
  })
  assert.equal(roundFactsOf([]).R0, undefined)
})

test('训练页已登记进视图清单、可深链页与侧栏导航', async () => {
  const viewState = await readFile(new URL('../src/client/view-state.ts', import.meta.url), 'utf8')
  const viewType = /export type WorkbenchView = ([^\n]+)/.exec(viewState)?.[1] ?? ''
  assert.match(viewType, /'training'/, 'WorkbenchView 联合必须含 training')
  const linkable = /const LINKABLE_PAGES = \[([^\]]+)\]/.exec(viewState)?.[1] ?? ''
  assert.match(linkable, /'training'/, '深链页清单必须含 training')

  const sidebar = await readFile(new URL('../src/client/sidebar-nav.tsx', import.meta.url), 'utf8')
  assert.match(sidebar, /\{ id: 'training' \}/, '侧栏导航必须含训练控制器')
  assert.match(sidebar, /training: TrainingIcon/, '侧栏图标表必须含 training')

  const page = await readFile(new URL('../src/client/WorkbenchPage.tsx', import.meta.url), 'utf8')
  assert.match(page, /'training', 'decisions'/, 'WORKBENCH_VIEWS 必须含 training')
  assert.match(page, /\{page === 'training' \? <TrainingPage api=\{api\} \/> : null\}/, '主区必须渲染训练页')
  assert.match(page, /training: '训练控制器'/, '页面标题必须含训练控制器')
})

test('训练页文案中英文齐备，且与面板实际使用的键一致', async () => {
  const all = new Set(translationKeys())
  for (const key of TRAINING_COPY_KEYS) {
    assert.ok(all.has(key), `CopyKey 未登记：${key}`)
    assert.notEqual(t(key, 'en-US'), key, `缺 en-US 文案：${key}`)
    assert.notEqual(t(key, 'zh-CN'), key, `缺 zh-CN 文案：${key}`)
  }
  assert.equal(t('nav.training', 'zh-CN'), '训练控制器')
  assert.equal(t('nav.training', 'en-US'), 'Training controller')

  // 面板源码里出现的每个 panel.training.* / page.training.* 键都必须在清单里，
  // 否则「键齐备」的断言会漏掉新加文案。
  for (const file of ['training-panel.tsx', 'training-rounds-panel.tsx']) {
    const source = await readFile(new URL(`../src/client/${file}`, import.meta.url), 'utf8')
    const used = new Set([...source.matchAll(/'((?:panel|page)\.training\.[a-zA-Z0-9_.]+)'/g)].map((match) => match[1]))
    for (const key of used) assert.ok(all.has(key), `${file} 使用了未登记的键：${key}`)
  }
})

/** 首冻入口可达性：登记时 baselineVersion 已是 1（state=REGISTERED），不能据此判成已冻结，
 *  否则首冻按钮永远发 recompute（被控制面拒），项目升不了版。这里渲染真实基线区，钉死
 *  按钮文案与它实际调用的端点；react-dom 与 jsdom 只取宿主依赖树里的副本，不新增依赖声明。
 */
const here = dirname(fileURLToPath(import.meta.url))
const HOST_STORE = join(here, '..', '..', '..', 'upstream', 'deepseek-harness-git', 'node_modules', '.pnpm')

/** 宿主依赖树里按包名前缀取一份已安装副本（react 与 react-dom 必须同源，否则 hooks 会报错）。 */
const hostPackage = (prefix: string): string => {
  const dir = readdirSync(HOST_STORE).filter((name) => name.startsWith(`${prefix}@`)).sort().pop()
  assert.ok(dir, `missing ${prefix} in the host dependency store`)
  return join(HOST_STORE, dir as string, 'node_modules', prefix)
}

/** React 的调度器在 Node 里用 MessageChannel 唤醒任务；换成 setImmediate 驱动的一对端口，
 *  语义相同但不留句柄，测试进程才能退出。 */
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

type DomWindow = Window & { close(): void; MouseEvent: typeof MouseEvent }
interface Harness {
  createRoot(container: Element): { render(node: unknown): void; unmount(): void }
  act(run: () => Promise<void> | void): Promise<void>
  createElement(type: unknown, props: unknown): unknown
  TrainingBaselineSection: unknown
  frozenOf(project: unknown): boolean
  JSDOM: new (html: string) => { window: DomWindow }
}

const tempDir = mkdtempSync(join(tmpdir(), 'training-panel-render-'))
after(() => rmSync(tempDir, { recursive: true, force: true }))

/** 渲染环境按需初始化一次：打包与载入放在用例里做，避免模块级 await 与测试运行次序打架。 */
let harnessPromise: Promise<Harness> | null = null
const harnessOf = (): Promise<Harness> => (harnessPromise ??= (async (): Promise<Harness> => {
  const react = hostPackage('react')
  const reactDom = hostPackage('react-dom')
  const jsdom = hostPackage('jsdom')
  const bundle = await build({
    stdin: {
      contents: [
        "export { TrainingBaselineSection, frozenOf } from './src/client/training-panel.js'",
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
  const dom = (await import(pathToFileURL(join(jsdom, 'lib/api.js')).href)) as { JSDOM: Harness['JSDOM'] }
  const mod = (await import(pathToFileURL(file).href)) as Omit<Harness, 'JSDOM'>
  return { ...mod, JSDOM: dom.JSDOM }
})())

/** 九项基线齐备的草稿：值取键名、hash 取 64 位合成串，满足「九项填齐可提交」。 */
const FULL_BASELINE = Object.fromEntries(
  ['C-1', 'C-2', 'C-3', 'C-4', 'C-5', 'C-6', 'C-7', 'C-8', 'C-9'].map((key) => [key, { hash: key.toLowerCase().repeat(64).slice(0, 64), value: key }]),
)

/** 渲染基线区并暴露按钮与点击：读按钮文案与写端点调用都取当前 DOM。 */
const renderBaseline = async (api: unknown, project: unknown) => {
  const harness = await harnessOf()
  setPreferences({ locale: 'zh-CN', timeZone: '' })
  const dom = new harness.JSDOM('<!doctype html><div id="root"></div>')
  const { window } = dom
  const globals = globalThis as Record<string, unknown>
  globals.window = window
  globals.document = window.document
  Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true })
  globals.IS_REACT_ACT_ENVIRONMENT = true
  const container = window.document.getElementById('root') as unknown as {
    querySelector(selector: string): { textContent: string; dispatchEvent(event: unknown): void } | null
  }
  const root = harness.createRoot(container as unknown as Element)
  await harness.act(async () => {
    root.render(harness.createElement(harness.TrainingBaselineSection, {
      api, project, locale: 'zh-CN', onProject: () => {}, onStale: async () => {},
    }))
  })
  await harness.act(async () => {})
  const button = () => container.querySelector('[data-testid="training-baseline-submit"]')
  return {
    button,
    click: async () => {
      await harness.act(async () => {
        button()?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
      })
      await harness.act(async () => {})
    },
    close: async () => {
      await harness.act(async () => root.unmount())
      window.close()
    },
  }
}

/** 记录写端点调用的合成 api：两条路径各自记账，返回项目视图供面板收尾。 */
const writeApiOf = (calls: Array<{ kind: string; projectId: string; body: unknown }>, project: unknown) => ({
  freezeTrainingBaseline: async (projectId: string, body: unknown) => {
    calls.push({ kind: 'freeze', projectId, body })
    return project
  },
  recomputeTrainingBaseline: async (projectId: string, body: unknown) => {
    calls.push({ kind: 'recompute', projectId, body })
    return project
  },
})

test('首冻入口可达：REGISTERED + baselineVersion=1 给「冻结基线」并调首冻端点', async () => {
  const project = { ...PROJECT, baseline: FULL_BASELINE, baselineVersion: 1, state: 'REGISTERED' as const }
  const harness = await harnessOf()
  assert.equal(harness.frozenOf(project), false, 'baselineVersion=1 不等于已冻结')
  const calls: Array<{ kind: string; projectId: string; body: unknown }> = []
  const page = await renderBaseline(writeApiOf(calls, { ...project, state: 'BASELINE_FROZEN' }), project)
  try {
    assert.equal(page.button()?.textContent, '冻结基线')
    await page.click()
    assert.deepEqual(calls.map((call) => call.kind), ['freeze'], '首冻只能发 freeze')
    assert.equal(calls[0]?.projectId, 'p 1')
    assert.deepEqual(calls[0]?.body, FULL_BASELINE)
  } finally {
    await page.close()
  }
})

test('已冻结项目给「重算基线另起新列」并调重算端点', async () => {
  const harness = await harnessOf()
  for (const state of ['BASELINE_FROZEN', 'ACTIVE', 'SUSPENDED'] as const) {
    const project = { ...PROJECT, baseline: FULL_BASELINE, baselineVersion: 1, state }
    assert.equal(harness.frozenOf(project), true, state)
    const calls: Array<{ kind: string; projectId: string; body: unknown }> = []
    const page = await renderBaseline(writeApiOf(calls, project), project)
    try {
      assert.equal(page.button()?.textContent, '重算基线另起新列')
      await page.click()
      assert.deepEqual(calls.map((call) => call.kind), ['recompute'], state)
      assert.deepEqual(calls[0]?.body, FULL_BASELINE)
    } finally {
      await page.close()
    }
  }
  assert.equal(harness.frozenOf(null), false)
})
