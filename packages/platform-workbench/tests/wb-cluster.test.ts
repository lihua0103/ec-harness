/** WB-01 / WB-08 / I18-02 界面簇回归：聚合视图模型、缺数据降级、双语键与 404 降级。
 *
 *  只断言纯数据与 api 层封装；不启动浏览器，不读控制面真实数据。控制面尚未提供的两个
 *  端点（执行环境、区域驻留）一律以 404 模拟，验证界面会得到 null 而不是被吞成成功。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { WorkbenchApi, type FetchLike } from '../src/api.js'
import { executionEnvironmentFactsView } from '../src/view-models/execution-environment-facts.js'
import { regionResidencyView } from '../src/view-models/residency.js'
import type { RunOverviewInput } from '../src/view-models/run-overview.js'
import { buildRunOverviewView } from '../src/view-models/run-overview.js'
import { t, translationKeys } from '../src/client/i18n.js'

const fullOverview: RunOverviewInput = {
  goal: '完成 CRF 表单一致性核查',
  planVersions: [
    { revision: 1, triggerEvidence: '首批输入登记' },
    { revision: 2, triggerEvidence: '知识缺口回填' },
  ],
  decisionSummary: '先核对字段编码，再生成一致性报告',
  evidence: [
    { name: 'form-schema-check', origin: 'executed-tool-result' },
    { name: '历史批记录比对', origin: 'model-suggestion' },
  ],
  knowledgeGaps: ['缺少 EDC 版本说明'],
  changeOrStopReason: '等待操作者确认字段映射',
}

const emptyOverview: RunOverviewInput = {
  goal: '   ',
  planVersions: [],
  decisionSummary: '',
  evidence: [{ name: ' ', origin: 'executed-tool-result' }],
  knowledgeGaps: [''],
  changeOrStopReason: undefined,
}

test('WB-01: six overview sections keep a fixed order and aggregate the recorded facts', () => {
  const view = buildRunOverviewView(fullOverview)
  assert.deepEqual(
    view.sections.map((section) => section.key),
    ['goal', 'plan', 'decision', 'evidence', 'gaps', 'stop'],
  )
  assert.equal(view.recordedSections, 6)
  assert.equal(view.missingSections, 0)
  assert.ok(view.sections.every((section) => section.recorded && section.items.length > 0))
  const goal = view.sections.find((section) => section.key === 'goal')
  assert.deepEqual(goal?.items, [{ text: '完成 CRF 表单一致性核查' }])
  const plan = view.sections.find((section) => section.key === 'plan')
  assert.deepEqual(plan?.items, [
    { text: '1', detail: '首批输入登记' },
    { text: '2', detail: '知识缺口回填' },
  ])
})

test('WB-01: a section with no recorded fact stays empty instead of inventing a summary', () => {
  const view = buildRunOverviewView(emptyOverview)
  assert.equal(view.recordedSections, 0)
  assert.equal(view.missingSections, 6)
  for (const section of view.sections) {
    assert.equal(section.recorded, false)
    assert.deepEqual(section.items, [])
  }
  // 名称只有空白的证据条目不进位，也不补来源。
  assert.deepEqual(view.sections.find((section) => section.key === 'evidence')?.items, [])
})

test('WB-01: evidence keeps its origin and a missing trigger evidence is not fabricated', () => {
  const view = buildRunOverviewView({
    evidence: [{ name: 'form-schema-check', origin: 'executed-tool-result' }, { name: 'manual-check' }],
    planVersions: [{ revision: 3 }],
  })
  assert.deepEqual(view.sections.find((section) => section.key === 'evidence')?.items, [
    { text: 'form-schema-check', detail: 'executed-tool-result' },
    { text: 'manual-check' },
  ])
  assert.deepEqual(view.sections.find((section) => section.key === 'plan')?.items, [{ text: '3' }])
})

test('WB-08: an unavailable execution-environment route is reported as not provided, not unknown data', () => {
  const missing = executionEnvironmentFactsView(null)
  assert.equal(missing.provided, false)
  assert.deepEqual(missing.fields.map((field) => field.key), [
    'env.executionDirectory',
    'env.node',
    'env.isolation',
  ])
  assert.ok(missing.fields.every((field) => field.value === null))

  const partial = executionEnvironmentFactsView({ executionDirectory: '/srv/exec/w1', node: '', isolation: 'container' })
  assert.equal(partial.provided, true)
  assert.deepEqual(partial.fields.map((field) => field.value), ['/srv/exec/w1', null, 'container'])
})

test('I18-02: region residency shows unknown for every missing fact and never infers residency', () => {
  const unknown = regionResidencyView(null)
  assert.deepEqual(unknown.map((field) => field.key), ['residency.region', 'residency.release', 'residency.crossRegion'])
  assert.ok(unknown.every((field) => field.value === null))

  const partial = regionResidencyView({ region: 'cn-east', crossRegionConsumption: 'DENIED' })
  assert.deepEqual(partial.map((field) => field.value), ['cn-east', null, 'DENIED'])
})

test('NFR-10: every copy key added by the WB-01/WB-08/I18-02 cluster is bilingual', () => {
  const added = [
    'panel.execution-environment.unprovided',
    'panel.execution-environment.isolation',
    'panel.runOverview.title',
    'panel.runOverview.goal',
    'panel.runOverview.plan',
    'panel.runOverview.decision',
    'panel.runOverview.evidence',
    'panel.runOverview.gaps',
    'panel.runOverview.stop',
    'panel.runOverview.none',
    'panel.runOverview.error',
    'panel.runOverview.planLine',
    'panel.runOverview.evidenceLine',
    'panel.runOverview.originUnknown',
    'panel.residency.title',
    'panel.residency.region',
    'panel.residency.release',
    'panel.residency.crossRegion',
    'panel.residency.unknown',
    'panel.residency.allowed',
    'panel.residency.denied',
    'panel.residency.fieldLine',
    'panel.residency.error',
  ] as const
  const known = new Set(translationKeys())
  for (const key of added) {
    assert.ok(known.has(key), `copy key is not declared in the zh-CN table: ${key}`)
    const zh = t(key, 'zh-CN')
    const en = t(key, 'en-US')
    assert.notEqual(zh, key, `missing zh copy: ${key}`)
    assert.notEqual(en, key, `missing en copy: ${key}`)
    assert.notEqual(en, zh, `en copy must differ from zh: ${key}`)
  }
})

test('WB-08 / I18-02: the api reports a 404 route as null and keeps other failures loud', async () => {
  const notFound = (async () => ({
    ok: false,
    status: 404,
    text: async () => '',
    headers: { get: () => null },
  })) as FetchLike
  const api = new WorkbenchApi('', notFound)
  assert.equal(await api.executionEnvironment(), null)
  assert.equal(await api.knowledgeReleases('plugin-a'), null)
  assert.equal(await api.regionResidency(), null)

  const forbidden = (async () => ({
    ok: false,
    status: 403,
    text: async () => JSON.stringify({ code: 'PLATFORM_AUTHORIZATION_DENIED' }),
    headers: { get: () => null },
  })) as FetchLike
  await assert.rejects(() => new WorkbenchApi('', forbidden).executionEnvironment(), /PLATFORM_AUTHORIZATION_DENIED/)
})

test('WB-08: a provided execution-environment route is parsed for the block', async () => {
  let seenPath = ''
  const provided = (async (url: string) => {
    seenPath = url
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ executionDirectory: '/srv/exec/w1', node: 'dsh-runner-1', isolation: 'container' }),
    }
  }) as FetchLike
  const facts = await new WorkbenchApi('', provided).executionEnvironment()
  assert.match(seenPath, /\/api\/execution-environment$/)
  assert.deepEqual(facts, { executionDirectory: '/srv/exec/w1', node: 'dsh-runner-1', isolation: 'container' })
})
