/** 已激活临床经验摘要：投影过滤/排序/上限/卫生闸，以及派发前预取写入 run.knowledge.excerpts 的
 *  控制面集成回归。全部合成夹具（无真实项目/患者数据）。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildKnowledgeExcerpts,
  knowledgeBindingArtifact,
  knowledgeExcerptHygieneViolation,
  renderKnowledgeExcerpts,
  KNOWLEDGE_EXCERPT_MAX_ITEMS,
  KNOWLEDGE_EXCERPT_PROMPT_HEADER,
  KNOWLEDGE_EXCERPT_TOTAL_CHARS,
} from '../src/knowledge-binding.js';
import {
  PlatformControlService,
  runKnowledgeOf,
  type RunExecutor,
  type RunKnowledgeBinder,
  type RunLaunch,
} from '../src/service.js';
import { InProcessKnowledgeAccess, type KnowledgeAccess } from '@ec-clinical/platform-knowledge/access';
import { createApprovedAbstractionChecker } from '@ec-clinical/platform-knowledge/safety';
import { apply as applyKnowledgePlugin } from '@ec-clinical/platform-knowledge/cordis';
import type { KnowledgeService } from '@ec-clinical/platform-knowledge/service';
import { randomUUID } from 'node:crypto';
import { knowledgeServiceBinder } from '../src/bootstrap.js';
import { controlRunResolver } from '../src/cordis.js';
import { workerPrompt } from '../src/worker.js';
import type { Principal } from '../src/policy.js';
import type { RunRecord } from '../src/store.js';
import { draft, provider } from './helpers.js';

const digestOf = (char: string) => char.repeat(64);
const bound = (
  knowledgeId: string,
  revision: number,
  contentDigest: string,
) => ({ knowledgeId, revision, contentDigest });

const activeRecord = (over: Record<string, unknown> = {}) => ({
  knowledgeId: 'kn-1',
  revision: 1,
  contentDigest: digestOf('1'),
  state: 'ACTIVE',
  title: '通用经验',
  problemSignal: '信号',
  cause: '原因',
  method: '方法',
  scenarios: ['dvp.produce'],
  edc: ['rave'],
  topics: ['dvp'],
  preconditions: ['方案基线已确认'],
  notApplicable: ['非本访视表单'],
  claims: ['声明一'],
  ...over,
});

test('buildKnowledgeExcerpts：只取绑定集合内 ACTIVE 且摘要/卫生通过的记录；范围外与非 ACTIVE 跳过', () => {
  const items = [
    activeRecord({ knowledgeId: 'kn-1', revision: 1, contentDigest: digestOf('1'), edc: ['rave'] }),
    activeRecord({ knowledgeId: 'kn-2', revision: 2, contentDigest: digestOf('2'), title: '项目名称：星河研究' }),
    activeRecord({ knowledgeId: 'kn-3', revision: 3, contentDigest: digestOf('3'), edc: ['medidata'], scenarios: ['edc.build'] }),
    activeRecord({ knowledgeId: 'kn-4', revision: 4, contentDigest: digestOf('4'), state: 'SUPERSEDED' }),
    activeRecord({ knowledgeId: 'kn-outside', revision: 1, contentDigest: digestOf('9') }),
    activeRecord({ knowledgeId: 'kn-5', revision: 5, contentDigest: digestOf('f') }),
  ];
  const boundRecords = [
    bound('kn-1', 1, digestOf('1')),
    bound('kn-2', 2, digestOf('2')),
    bound('kn-3', 3, digestOf('3')),
    bound('kn-4', 4, digestOf('4')),
    bound('kn-5', 5, digestOf('5')),
  ];
  const built = buildKnowledgeExcerpts({
    items,
    boundRecords,
    context: { pluginId: 'dm-dvp', projectId: 'SYN-001', scenario: 'dvp.produce', edc: 'rave' },
  });
  assert.deepEqual(built.excerpts.map((item) => item.knowledgeId), ['kn-1', 'kn-3'], '仅绑定内 ACTIVE 且卫生通过');
  assert.ok(built.rejected.some((item) => item.knowledgeId === 'kn-2' && item.reason === 'HYGIENE_SUSPECTED'));
  assert.ok(built.rejected.some((item) => item.knowledgeId === 'kn-5' && item.reason === 'DIGEST_MISMATCH'));
  assert.equal(built.skipped, 2, '非 ACTIVE 与范围外条目跳过');
  assert.ok(!JSON.stringify(built).includes('星河研究'), '被拒内容不进入结果/拒绝记录');
});

test('卫生闸：含真实项目名/方案号/受试者/患者/中心/真实日期/凭据的记录整条拒绝，合规经验正常注入', () => {
  const suspicious = [
    '项目名称：星河临床研究',
    '方案号：XYZ-2024-001',
    '项目代号 YL217-202',
    '受试者编号：S001',
    '患者编号: P-0042',
    '患者 张三',
    '筛选号 F-102',
    '中心 101 入组',
    '2024-05-06 完成访视',
    'NCT01234567 登记研究',
    'apiKey: sk-abcdef123456',
  ];
  for (const text of suspicious) {
    assert.ok(knowledgeExcerptHygieneViolation(text), `应判定疑似真实标识/数据：${text}`);
  }
  const compliant = [
    '不同 EDC 系统的访视表单必填判定差异',
    'Rave 初始草稿界面文案与逻辑留白约定',
    'CDISC SDTM 变量对齐方法',
    '先按方案版本核对访视与表单，再比较字段必填属性',
  ];
  for (const text of compliant) {
    assert.equal(knowledgeExcerptHygieneViolation(text), undefined, `合规经验不应误拒：${text}`);
  }
  const built = buildKnowledgeExcerpts({
    items: [
      activeRecord({
        knowledgeId: 'kn-pii',
        revision: 1,
        contentDigest: digestOf('a'),
        method: '按项目名称：星河计划执行，受试者编号：S001，方案号 ASP-2024-777',
      }),
      activeRecord({ knowledgeId: 'kn-ok', revision: 2, contentDigest: digestOf('b'), title: '合规去项目化经验', edc: ['rave'] }),
    ],
    boundRecords: [bound('kn-pii', 1, digestOf('a')), bound('kn-ok', 2, digestOf('b'))],
    context: { pluginId: 'dm-dvp', edc: 'rave' },
  });
  assert.deepEqual(built.excerpts.map((item) => item.knowledgeId), ['kn-ok']);
  assert.equal(built.rejected.length, 1);
  assert.equal(built.rejected[0].reason, 'HYGIENE_SUSPECTED');
  const rendered = renderKnowledgeExcerpts(built.excerpts);
  assert.ok(rendered.includes('合规去项目化经验'));
  assert.ok(!rendered.includes('星河') && !rendered.includes('S001') && !rendered.includes('ASP-2024'));
});

test('回归：含长数字的 UUID knowledgeId 不被 excerpts 卫生扫描误判 LONG_DIGITS；正文含真实日期仍拦截', () => {
  const uuid = '64435278-c462-4c64-890a-3477c507670a';
  const built = buildKnowledgeExcerpts({
    items: [activeRecord({ knowledgeId: uuid, revision: 1, contentDigest: digestOf('a'), title: '合规去项目化经验', edc: ['rave'] })],
    boundRecords: [bound(uuid, 1, digestOf('a'))],
    context: { pluginId: 'dm-dvp', edc: 'rave' },
  });
  assert.deepEqual(built.excerpts.map((item) => item.knowledgeId), [uuid], 'UUID 含 6 位以上连续数字仍正常产出摘要');
  assert.equal(built.rejected.length, 0);
  const leak = buildKnowledgeExcerpts({
    items: [activeRecord({ knowledgeId: uuid, revision: 1, contentDigest: digestOf('a'), method: 'Review 2024-03-15 export' })],
    boundRecords: [bound(uuid, 1, digestOf('a'))],
    context: { pluginId: 'dm-dvp' },
  });
  assert.deepEqual(leak.excerpts, []);
  assert.equal(leak.rejected[0].reason, 'HYGIENE_SUSPECTED');
  assert.equal(leak.rejected[0].detail, 'REAL_DATE', '正文卫生规则不削弱');
});

test('排序优先当前上下文匹配但保留其他 EDC/分期经验；适用信息完整展示', () => {
  const items = [
    activeRecord({
      knowledgeId: 'kn-other', revision: 1, contentDigest: digestOf('a'),
      title: '其他 EDC 与分期经验', edc: ['medidata'], scenarios: ['edc.build'], topics: ['edc-build'],
      evidenceAttributes: { edcFamily: 'medidata', phase: 'II', studyType: 'interventional' },
      preconditions: ['使用该 EDC 系统类型时'],
      notApplicable: ['不适用于 rave 草稿'],
      claims: ['声明-other'],
    }),
    activeRecord({
      knowledgeId: 'kn-match', revision: 1, contentDigest: digestOf('b'),
      title: '当前上下文匹配经验', edc: ['rave'], scenarios: ['dvp.produce'],
      projectId: 'SYN-001',
      evidenceAttributes: { edcFamily: 'rave', phase: 'III', studyType: 'interventional' },
    }),
  ];
  const built = buildKnowledgeExcerpts({
    items,
    boundRecords: [bound('kn-other', 1, digestOf('a')), bound('kn-match', 1, digestOf('b'))],
    context: { pluginId: 'dm-dvp', projectId: 'SYN-001', scenario: 'dvp.produce', edc: 'rave' },
  });
  assert.deepEqual(built.excerpts.map((item) => item.knowledgeId), ['kn-match', 'kn-other'], '匹配优先，其他适用经验保留');
  assert.ok(!JSON.stringify(built.excerpts).includes('projectId'), '不输出项目标识字段');
  const rendered = renderKnowledgeExcerpts(built.excerpts);
  assert.ok(rendered.includes('适用 EDC: medidata'));
  assert.ok(rendered.includes('适用场景: edc.build'));
  assert.ok(rendered.includes('phase=II'));
  assert.ok(rendered.includes('studyType=interventional'));
  assert.ok(rendered.includes('适用前提: 使用该 EDC 系统类型时'));
  assert.ok(rendered.includes('不适用/限制: 不适用于 rave 草稿'));
  assert.ok(rendered.includes('可验证声明: 声明-other'));
});

test('上限与截断：条数 ≤ 8、单字段/总长度有上限且截断安全（不切断代理对）', () => {
  const boundRecords = Array.from({ length: 12 }, (_, index) => bound(`kn-${index}`, 1, digestOf('a')));
  const items = boundRecords.map((ref, index) => activeRecord({
    knowledgeId: ref.knowledgeId,
    revision: 1,
    contentDigest: ref.contentDigest,
    title: `标题-${index}`,
    method: `${'长方法说明😀'.repeat(500)}`,
    claims: Array.from({ length: 10 }, (_, i) => `声明-${i}-${'内容'.repeat(100)}`),
  }));
  const built = buildKnowledgeExcerpts({
    items,
    boundRecords,
    context: { pluginId: 'dm-dvp' },
  });
  assert.ok(built.excerpts.length <= KNOWLEDGE_EXCERPT_MAX_ITEMS, '条数上限');
  for (const excerpt of built.excerpts) {
    assert.ok((excerpt.method ?? '').length <= 800, `method 截断：${(excerpt.method ?? '').length}`);
    assert.ok((excerpt.title ?? '').length <= 120);
    assert.ok((excerpt.claims ?? []).length <= 4);
  }
  const rendered = renderKnowledgeExcerpts(built.excerpts);
  assert.ok(rendered.startsWith(KNOWLEDGE_EXCERPT_PROMPT_HEADER));
  const body = rendered.slice(KNOWLEDGE_EXCERPT_PROMPT_HEADER.length + 1);
  assert.ok(body.length <= KNOWLEDGE_EXCERPT_TOTAL_CHARS, `总长度上限：${body.length}`);
  assert.ok(!/[\uD800-\uDBFF]$/.test(body), '截断不留下孤立高代理');
  assert.equal(renderKnowledgeExcerpts([]), '', '空摘要渲染为空串');
});

class CaptureExecutor implements RunExecutor {
  readonly kind = 'capture';
  readonly captured: RunRecord[] = [];
  async dispatch(input: { run: RunRecord; launchId?: string; fencingToken?: number }): Promise<RunLaunch> {
    this.captured.push(input.run);
    return { launchId: input.launchId ?? 'launch-capture', fencingToken: input.fencingToken ?? 1 };
  }
  async cancel(): Promise<boolean> {
    return true;
  }
}

const enterprise: Principal = { actorId: 'user:ex', kind: 'operator', orgId: 'acme', region: 'eu' };
const serviceActor: Principal = { actorId: 'service:ex', kind: 'service' };

const bindingOf = (over: Record<string, unknown> = {}) => ({
  bindId: 'bind-0001',
  bindDigest: digestOf('d'),
  bindingEpoch: 1,
  snapshotDigest: digestOf('e'),
  total: 4,
  issuedAt: new Date().toISOString(),
  validUntil: new Date(Date.now() + 900_000).toISOString(),
  pluginId: 'kn-p',
  projectId: 'SYN-001',
  scope: {
    pluginId: 'kn-p', projectId: 'SYN-001', orgId: 'acme', region: 'eu',
    scenario: 'dvp.produce', edc: 'rave',
  },
  declaration: 'consumes' as const,
  records: [
    bound('kn-1', 1, digestOf('1')),
    bound('kn-2', 2, digestOf('2')),
    bound('kn-3', 3, digestOf('3')),
    bound('kn-4', 4, digestOf('4')),
  ],
  ...over,
});

const knowledgeDraft = () => {
  const base = draft('ec.dvp');
  return {
    ...base,
    requiredCapabilities: [{ capabilityId: 'kn', version: '1.0.0' }],
    providers: [{
      ...provider('kn', '1.0.0'),
      pluginId: 'plugin-kn',
    }],
    descriptor: { ...base.descriptor, knowledgePluginId: 'kn-p' },
  };
};

const rig = async (options: { readPinned: KnowledgeAccess['readPinned']; binding?: Record<string, unknown> }) => {
  const root = await mkdtemp(join(tmpdir(), 'kn-excerpt-dispatch-'));
  const executor = new CaptureExecutor();
  const service = new PlatformControlService(join(root, 'control.sqlite'), executor);
  service.setKnowledgeScope({ mode: 'enterprise', orgId: 'acme', region: 'eu' });
  service.setKnowledgeBindingPolicy('service');
  // 绑定命令经身份内核后才触碰绑定服务；夹具给出能通过内核的最小服务身份（同 run-knowledge-binding）。
  service.setServiceIdentity({
    subjectService: 'control-plane',
    audience: 'knowledge-service',
    keyId: 'key-1',
    delegation: { subject: 'operator-1', kind: 'operator' },
  });
  const binder: RunKnowledgeBinder = {
    bind: () => bindingOf(options.binding),
    revalidate: () => ({ valid: true }),
  };
  service.setKnowledgeBinder(binder);
  service.setKnowledgeAccess({ readPinned: options.readPinned } as unknown as KnowledgeAccess);
  const app = service.registerApp(knowledgeDraft(), enterprise);
  service.setDefaultRelease('ec.dvp', '1.0.0', { expectedRevision: null }, enterprise);
  const work = service.createWork({ projectId: 'SYN-001', appId: 'ec.dvp', appVersion: '1.0.0', title: '摘要预取' }, enterprise);
  const run = service.createWorkRun(work.workId, { goal: '合成任务' }, enterprise, { scenario: 'dvp.produce' });
  await service.processRunCommands(serviceActor);
  return { root, service, executor, app, workId: work.workId, runId: run.runId };
};

test('派发预取：写 run.knowledge.excerpts（只取绑定内 ACTIVE、过滤疑似真实数据、保留适用信息），不改 binding digest', async () => {
  const calls: Array<{ offset?: number; limit?: number }> = [];
  const readPinned = async (_principal: unknown, input: { offset?: number; limit?: number }) => {
    calls.push({ ...(input.offset !== undefined ? { offset: input.offset } : {}), ...(input.limit !== undefined ? { limit: input.limit } : {}) });
    if ((input.offset ?? 0) === 0) {
      return {
        items: [
          activeRecord({
            knowledgeId: 'kn-1', revision: 1, contentDigest: digestOf('1'),
            title: '当前上下文匹配经验', edc: ['rave'], scenarios: ['dvp.produce'], projectId: 'SYN-001',
          }),
          activeRecord({
            knowledgeId: 'kn-2', revision: 2, contentDigest: digestOf('2'),
            title: '方案号: XYZ-2024-001',
          }),
        ],
        nextOffset: 2,
      };
    }
    return {
      items: [
        activeRecord({
          knowledgeId: 'kn-3', revision: 3, contentDigest: digestOf('3'),
          title: '其他 EDC/分期经验', edc: ['medidata'], scenarios: ['edc.build'],
          evidenceAttributes: { edcFamily: 'medidata', phase: 'II' },
        }),
        activeRecord({ knowledgeId: 'kn-4', revision: 4, contentDigest: digestOf('4'), state: 'SUPERSEDED' }),
        activeRecord({ knowledgeId: 'kn-outside', revision: 1, contentDigest: digestOf('9'), title: '范围外知识' }),
      ],
      nextOffset: null,
    };
  };
  const ctx = await rig({ readPinned: readPinned as KnowledgeAccess['readPinned'] });
  try {
    const before = ctx.service.getRun(ctx.runId, enterprise);
    const dispatched = await ctx.service.dispatchRun(ctx.runId, before.snapshot.revision, serviceActor);
    assert.equal(dispatched.snapshot.state, 'STARTING');
    assert.equal(ctx.executor.captured.length, 1);
    const captured = ctx.executor.captured[0];
    const excerpts = captured.knowledge?.excerpts ?? [];
    assert.deepEqual(excerpts.map((item) => item.knowledgeId), ['kn-1', 'kn-3'], '绑定内 ACTIVE 且卫生通过；匹配优先且保留其他适用经验');
    assert.ok(!JSON.stringify(excerpts).includes('XYZ-2024-001'), '疑似真实方案号不进入摘要');
    assert.ok(excerpts.some((item) => item.edc?.includes('medidata') && item.phase === 'II'), '其他 EDC/分期适用信息可见');
    assert.deepEqual(calls, [{ offset: 0, limit: 100 }, { offset: 2, limit: 100 }], '按绑定分页读取 readPinned');

    // binding 封闭形状与摘要不变：digest/records 保持，knowledge-binding.json 不含 excerpts。
    const knowledge = runKnowledgeOf(captured);
    assert.ok(knowledge);
    assert.equal(knowledge.bindDigest, digestOf('d'));
    assert.equal(knowledge.snapshotDigest, digestOf('e'));
    assert.deepEqual(knowledge.records, bindingOf().records);
    const artifact = knowledgeBindingArtifact(captured, '/tmp/knowledge-binding.json');
    assert.ok(artifact);
    assert.equal(Object.hasOwn(artifact.file, 'excerpts'), false, 'knowledge-binding.json 不混入 excerpts（封闭形状不变）');
    assert.deepEqual(artifact.file.records, bindingOf().records);

    const audit = ctx.service.audit(0, 100, enterprise).items;
    assert.ok(audit.some((entry) => entry.action === 'RUN_KNOWLEDGE_EXCERPTS_BOUND'
      && entry.target === ctx.runId));
    assert.ok(audit.some((entry) => entry.action === 'RUN_KNOWLEDGE_EXCERPTS_FILTERED'));
    const auditText = JSON.stringify(audit);
    assert.ok(!auditText.includes('XYZ-2024-001'), '审计只记规则/计数，不含被拒原文');
  } finally {
    ctx.service.close();
    await rm(ctx.root, { recursive: true, force: true });
  }
});

test('declared-none（OFF 臂）派发不预取摘要：excerpts 为 undefined 且不调用 readPinned', async () => {
  const calls: unknown[] = [];
  const readPinned = async () => {
    calls.push({});
    return { items: [activeRecord({ knowledgeId: 'kn-1', revision: 1, contentDigest: digestOf('1') })], nextOffset: null };
  };
  const ctx = await rig({
    readPinned: readPinned as unknown as KnowledgeAccess['readPinned'],
    binding: { declaration: 'declared-none' as const, records: [], total: 0 },
  });
  try {
    const before = ctx.service.getRun(ctx.runId, enterprise);
    const dispatched = await ctx.service.dispatchRun(ctx.runId, before.snapshot.revision, serviceActor);
    assert.equal(dispatched.snapshot.state, 'STARTING');
    assert.equal(ctx.executor.captured.length, 1);
    const captured = ctx.executor.captured[0];
    assert.equal(runKnowledgeOf(captured)?.declaration, 'declared-none');
    assert.equal(captured.knowledge?.excerpts, undefined, 'OFF 臂不注入摘要');
    assert.equal((captured.knowledge as { excerpts?: unknown } | undefined)?.excerpts, undefined);
    assert.equal(Object.hasOwn(captured.knowledge ?? {}, 'excerpts'), false, 'excerpts 键不出现');
    assert.equal(calls.length, 0, 'declared-none 不调用 readPinned');
    const audit = ctx.service.audit(0, 100, enterprise).items;
    assert.equal(audit.some((entry) => entry.action.startsWith('RUN_KNOWLEDGE_EXCERPTS_')), false, '不留摘要预取审计');
  } finally {
    ctx.service.close();
    await rm(ctx.root, { recursive: true, force: true });
  }
});

const cleanAbstraction = () => ({
  applicability: ['Synthetic whitespace strings'],
  method: 'Trim synthetic whitespace',
  validationStrategy: 'Trimmed synthetic strings equal their trimmed form',
  limitations: ['Not a semantic validator'],
  syntheticCases: [{ input: ' a ', expected: 'a' }],
  version: '1.0.0',
});

test('端到端 QA-06：真实 capture_safe → drainValidationTasks 自动验收 ACTIVE → 下一临床 Run 绑定 excerpts 含该条且 prompt 渲染摘要', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'kn-excerpt-e2e-'));
  const topicList = ['retrieval', 'governance'];
  const provided = new Map<string, unknown>([
    ['clinicalKnowledgeSafetyChecker', createApprovedAbstractionChecker([{ abstraction: cleanAbstraction(), topics: topicList }])],
  ]);
  const cleanup: Array<() => void> = [];
  applyKnowledgePlugin({
    get: (name: string) => provided.get(name),
    provide: (name: string, value: unknown) => provided.set(name, value),
    tools: { register: () => {} },
    effect: (fn: () => () => void) => cleanup.push(fn()),
  } as never, {
    storePath: join(root, 'knowledge.sqlite'),
    reviewTools: true,
    scopes: [{ pluginId: 'kn-p', orgId: 'acme', region: 'eu', projectIds: ['SYN-001'], locale: 'en-US' }],
  } as never);
  const executor = new CaptureExecutor();
  const service = new PlatformControlService(join(root, 'control.sqlite'), executor);
  t.after(async () => {
    try { service.close(); } catch { /* closed by cleanup */ }
    for (const fn of cleanup) { try { fn(); } catch { /* best effort */ } }
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const knowledge = provided.get('clinicalKnowledge') as KnowledgeService;
  // 1) 学习个案 → 真实 capture_safe 入队（真实默认自动验收工厂由 cordis 装配注册）。
  const context = { pluginId: 'kn-p', projectId: 'SYN-001', orgId: 'acme', region: 'eu' };
  const opened = knowledge.learningCaseOpen(context, {
    sourceEvent: { eventId: 'run-curation-synthetic', contributor: 'platform-control', projectionVersion: '1', kind: 'run.failed', runId: 'run-curation-synthetic' },
    hypothesisKey: 'PENDING_ANALYSIS',
  });
  const delivered = knowledge.captureSafeAbstract(context, {
    schemaVersion: 1,
    idempotencyKey: randomUUID(),
    sourceCaseId: opened.case.caseId,
    topics: topicList,
    title: '合成经验标题',
    abstraction: cleanAbstraction(),
  });
  assert.equal(delivered.status, 'DELIVERED');
  assert.equal(knowledge.get(context, delivered.knowledgeId).state, 'CANDIDATE');
  assert.equal(knowledge.validationTasks({ actorId: 'operator-synthetic', kind: 'operator', orgId: 'acme', region: 'eu' }).length, 1, 'capture_safe 已入队自动验证任务');
  // 2) drainValidationTasks → V-02 ACTIVE 并留激活证据。
  const drained = await knowledge.drainValidationTasks({ limit: 5 });
  assert.deepEqual(drained, { claimed: 1, activated: 1, notActivated: 0, retried: 0, dead: 0 });
  const active = knowledge.get(context, delivered.knowledgeId);
  assert.equal(active.state, 'ACTIVE');
  // 3) 控制面同进程真实绑定器：下一临床 Run 固定绑定含该 ACTIVE 条目。
  service.setKnowledgeScope({ mode: 'enterprise', orgId: 'acme', region: 'eu' });
  service.setKnowledgeBindingPolicy('service');
  service.setServiceIdentity({
    subjectService: 'control-plane',
    audience: 'knowledge-service',
    keyId: 'key-1',
    delegation: { subject: 'operator-1', kind: 'operator' },
  });
  service.setKnowledgeBinder(knowledgeServiceBinder(knowledge));
  service.setKnowledgeAccess(new InProcessKnowledgeAccess(knowledge));
  const app = service.registerApp(knowledgeDraft(), enterprise);
  service.setDefaultRelease('ec.dvp', '1.0.0', { expectedRevision: null }, enterprise);
  knowledge.setRunSnapshotResolver(controlRunResolver(service));
  const work = service.createWork({ projectId: 'SYN-001', appId: 'ec.dvp', appVersion: '1.0.0', title: '摘要端到端' }, enterprise);
  const run = service.createWorkRun(work.workId, { goal: '合成任务' }, enterprise, { scenario: 'dvp.produce' });
  const applied = await service.processRunCommands(serviceActor);
  assert.equal(applied.done, 1, '绑定命令写回');
  const bound = runKnowledgeOf(service.getRun(run.runId, enterprise));
  assert.ok(bound?.records?.some((entry) => entry.knowledgeId === delivered.knowledgeId), '固定绑定含 ACTIVE 条目');
  // 4) 派发：真实 readPinned 解析绑定快照 → excerpts 含该条；workerPrompt 渲染摘要段。
  const before = service.getRun(run.runId, enterprise);
  const scopedServiceActor: Principal = { ...serviceActor, orgId: 'acme', region: 'eu' };
  const dispatched = await service.dispatchRun(run.runId, before.snapshot.revision, scopedServiceActor);
  assert.equal(dispatched.snapshot.state, 'STARTING');
  assert.equal(executor.captured.length, 1);
  const captured = executor.captured[0];
  const excerpts = captured.knowledge?.excerpts ?? [];
  assert.deepEqual(excerpts.map((item) => item.knowledgeId), [delivered.knowledgeId], 'excerpts 含自动激活条目');
  assert.equal(excerpts[0].revision, active.revision);
  assert.equal(excerpts[0].method, 'Trim synthetic whitespace');
  const prompt = workerPrompt(captured, app.plan, '/ws');
  assert.ok(prompt.includes(KNOWLEDGE_EXCERPT_PROMPT_HEADER), 'prompt 含已激活临床经验段');
  assert.ok(prompt.includes(`${delivered.knowledgeId}@r${active.revision}`), 'prompt 含 id@r1 格式');
  assert.ok(prompt.includes('Trimmed synthetic strings equal their trimmed form'), 'prompt 含可验证声明/摘要正文');
  const audit = service.audit(0, 100, enterprise).items;
  assert.ok(audit.some((entry) => entry.action === 'RUN_KNOWLEDGE_EXCERPTS_BOUND' && entry.target === run.runId));
});

test('派发预取失败降级：readPinned 抛错不阻断派发，不写 excerpts 并留审计', async () => {
  const readPinned = async (): Promise<never> => {
    throw new Error('KNOWLEDGE_BIND_RUN_NOT_ASSOCIATED');
  };
  const ctx = await rig({ readPinned: readPinned as KnowledgeAccess['readPinned'] });
  try {
    const before = ctx.service.getRun(ctx.runId, enterprise);
    const dispatched = await ctx.service.dispatchRun(ctx.runId, before.snapshot.revision, serviceActor);
    assert.equal(dispatched.snapshot.state, 'STARTING', '预取失败不得阻断派发');
    assert.equal(ctx.executor.captured.length, 1);
    assert.equal(ctx.executor.captured[0].knowledge?.excerpts, undefined, '失败降级为不带摘要');
    assert.equal(runKnowledgeOf(ctx.executor.captured[0])?.bindDigest, digestOf('d'), 'binding 不变');
    const audit = ctx.service.audit(0, 100, enterprise).items;
    assert.ok(audit.some((entry) => entry.action === 'RUN_KNOWLEDGE_EXCERPTS_DEGRADED' && entry.target === ctx.runId));
  } finally {
    ctx.service.close();
    await rm(ctx.root, { recursive: true, force: true });
  }
});
