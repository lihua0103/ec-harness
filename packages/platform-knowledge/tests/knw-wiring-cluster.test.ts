// KNW-07/18/19/24/25 与 PRJ-05 的生产接线回归：每条覆盖成功与拒绝各一例。
// 全部为合成数据：插件、术语、项目与来源均为编造，不指向任何真实项目或规则。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService, KnowledgeStore, digest, createKnowledgeServiceServer, headerIdentityAuthenticator } from '../src/index.ts';
import { enqueueValidationTask } from '../src/validation-task.ts';
import { consumableRecords } from '../src/consumption/read-guard.ts';
import { pluginNamespace } from '../src/taxonomy/terms.ts';
import { registerProfileExtraction } from '../src/profile/register.ts';

const PLUGIN = 'pk-knw-wiring';
const ctx = { pluginId: PLUGIN };
const operator = { actorId: 'op-knw-wiring', kind: 'operator' as const };
const agent = { actorId: 'agent-knw-wiring', kind: 'agent' as const };

const withService = (action: (service: KnowledgeService) => unknown) => {
  const root = mkdtempSync(join(tmpdir(), 'pk-knw-wiring-'));
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'));
  try {
    return action(service);
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
};

const draftOf = (id: string, over: Record<string, unknown> = {}) => ({
  knowledgeId: id, scope: 'plugin', pluginId: PLUGIN, kind: 'technical_method',
  title: `${id} 方法`, problemSignal: '信号', cause: '原因', method: '方法文本',
  scenarios: [], edc: [], topics: [], preconditions: [], notApplicable: [], counterexamples: [], sources: [],
  ...over,
});

const activate = (service: KnowledgeService, record: { knowledgeId: string; revision: number }) => {
  const writer = new KnowledgeStore(service.storePath);
  try {
    writer.setState(record.knowledgeId, record.revision, 'ACTIVE', '测试激活');
  } finally {
    writer.close();
  }
  return record;
};

const insertDraft = (service: KnowledgeService, draft: ReturnType<typeof draftOf>) => {
  const writer = new KnowledgeStore(service.storePath);
  try {
    return writer.insert(draft, 0);
  } finally {
    writer.close();
  }
};

const candidate = (id: string) => ({
  knowledgeId: id,
  revision: 1,
  contentDigest: digest({ id }),
  state: 'CANDIDATE' as const,
  kind: 'technical_method' as const,
});

// KNW-07：按批准目录匹配验证器——命中才入队。
test('KNW-07: 批准目录命中验证器时入队验证任务，不写分诊', () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-knw07-ok-'));
  const store = new KnowledgeStore(join(root, 'knowledge.sqlite'));
  try {
    const record = candidate('kw-07-ok');
    assert.equal(enqueueValidationTask(store, { context: ctx, record, validatorId: 'auto-suite', approvedValidatorIds: ['auto-suite'] }), true);
    assert.equal(store.validationTasks().length, 1);
    assert.equal(store.triageDecisionGet('validation:kw-07-ok@1'), undefined);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('KNW-07: 批准目录无此验证器时落分诊记录且不入队', () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-knw07-deny-'));
  const store = new KnowledgeStore(join(root, 'knowledge.sqlite'));
  try {
    const record = candidate('kw-07-deny');
    assert.equal(enqueueValidationTask(store, { context: ctx, record, validatorId: 'not-installed', approvedValidatorIds: ['auto-suite'] }), false);
    assert.equal(store.validationTasks().length, 0);
    const triage = store.triageDecisionGet('validation:kw-07-deny@1');
    assert.equal(triage?.category, 'tool-template-defect');
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

// KNW-18：形态随发布清单（同一 CAS 指针）记录；升级必须带变更引用。
test('KNW-18: 操作者带 changeRef 的形态升级随发布清单记录 decision-card', () => {
  withService((service) => {
    insertDraft(service, draftOf('kw-18-up'));
    activate(service, { knowledgeId: 'kw-18-up', revision: 1 });
    const { release } = service.publishRelease(operator, {
      pluginId: PLUGIN, audience: 'org:demo', entries: [{ knowledgeId: 'kw-18-up', revision: 1, form: 'decision-card' }],
      changeRef: 'chg-18-001', expectedVersion: 0,
    });
    assert.equal(release.entries[0].form, 'decision-card');
  });
});

test('KNW-18: 形态升级缺 changeRef 被拒', () => {
  withService((service) => {
    insertDraft(service, draftOf('kw-18-deny'));
    activate(service, { knowledgeId: 'kw-18-deny', revision: 1 });
    assert.throws(
      () => service.publishRelease(operator, {
        pluginId: PLUGIN, audience: 'org:demo', entries: [{ knowledgeId: 'kw-18-deny', revision: 1, form: 'skill' }],
        expectedVersion: 0,
      }),
      /RELEASE_FORM_PROMOTION_DENIED:KNOWLEDGE_FORM_PROMOTION_CHANGE_REQUIRED/,
    );
  });
});

// KNW-19：taxonomy 登记 + 按插件命名空间读取。
test('KNW-19: 登记术语后可按 plugin 命名空间过滤读取', () => {
  withService((service) => {
    const namespace = pluginNamespace(PLUGIN);
    const term = {
      taxonomyVersion: 'v1', namespace, termId: 'visit-window', dimension: 'visit',
      primaryLanguage: 'zh-CN', names: { 'zh-CN': '访视窗口' }, aliases: ['访视窗'], owner: 'owner-1',
    };
    assert.equal(service.registerTaxonomyTerm(operator, term).termId, 'visit-window');
    service.registerTaxonomyTerm(operator, { ...term, namespace: 'shared', termId: 'shared-term', aliases: ['共享术语'] });
    const scoped = service.listTaxonomyTerms(operator, { taxonomyVersion: 'v1', namespace });
    assert.deepEqual(scoped.map((row) => row.termId), ['visit-window']);
    assert.equal(service.resolveTaxonomyTerm(operator, { taxonomyVersion: 'v1', namespace, alias: '访视窗' }).status, 'resolved');
  });
});

test('KNW-19: 非 operator/service 登记被拒', () => {
  withService((service) => {
    assert.throws(
      () => service.registerTaxonomyTerm(agent, {
        taxonomyVersion: 'v1', namespace: 'shared', termId: 'x', dimension: 'd',
        primaryLanguage: 'zh-CN', names: { 'zh-CN': 'x' }, aliases: [], owner: 'o',
      }),
      /KNOWLEDGE_TAXONOMY_NOT_ALLOWED/,
    );
  });
});

// KNW-24：来源披露按调用方权限收窄。
test('KNW-24: operator 视角看到来源标题/ID/计数', () => {
  withService((service) => {
    insertDraft(service, draftOf('kw-24-ok', { sources: ['SOP-CTR-001#4.2'] }));
    activate(service, { knowledgeId: 'kw-24-ok', revision: 1 });
    const result = service.search(ctx, { states: ['ACTIVE'], viewerKind: 'operator' });
    const item = result.items.find((row) => row.knowledgeId === 'kw-24-ok');
    assert.deepEqual(item?.sources, ['SOP-CTR-001#4.2']);
    assert.equal('redacted' in (item ?? {}), false);
  });
});

test('KNW-24: 无权视角来源置空并标 redacted=true', () => {
  withService((service) => {
    insertDraft(service, draftOf('kw-24-deny', { sources: ['SOP-CTR-002#9.1'] }));
    activate(service, { knowledgeId: 'kw-24-deny', revision: 1 });
    const result = service.search(ctx, { states: ['ACTIVE'], viewerKind: 'agent' });
    const item = result.items.find((row) => row.knowledgeId === 'kw-24-deny') as { sources: string[]; sourceCount?: number; redacted?: boolean } | undefined;
    assert.deepEqual(item?.sources, []);
    assert.equal(item?.sourceCount, 0);
    assert.equal(item?.redacted, true);
  });
});

// KNW-25：消费路径放行前过跨区屏障。
const entryOf = (approved: boolean) => ({
  entryId: 'e-1', sourceRegion: 'cn-north', targetRegion: 'eu-west',
  decisionDomain: 'domain-1', policyVersion: 1, approved,
  targetHoldsRight: true, targetJoinedDecisionOrder: true, outboundApproved: false,
});
const barrierInput = (approved: boolean) => ({
  records: [{ knowledgeId: 'kw-25', revision: 1, record: draftOf('kw-25') as never }],
  consumer: { subject: 's-1', role: 'reader', purpose: 'review' },
  at: '2026-12-12T00:00:00.000Z',
  region: 'eu-west',
  projectId: undefined,
  lifecycleOf: () => undefined,
  licensesOf: () => [],
  audiencePublishedOf: () => true,
  barrierOf: () => ({ entry: entryOf(approved), log: [], policyVersion: 1, authorityHeadSeq: 0 }),
});

test('KNW-25: 获准跨区副本放行（无许可记录仍允许）', () => {
  const result = consumableRecords(barrierInput(true));
  assert.equal(result.allowed.length, 1);
  assert.equal(result.denied.length, 0);
});

test('KNW-25: 未获准副本直接拒绝并记录屏障原因', () => {
  const result = consumableRecords(barrierInput(false));
  assert.equal(result.allowed.length, 0);
  assert.equal(result.denied[0]?.code, 'KNOWLEDGE_CROSS_REGION_DENIED');
  assert.equal(result.denied[0]?.reason, 'NOT_APPROVED');
});

// PRJ-05：项目档案更正路由调 applyCorrection，留痕并发学习信号。
const field = (value: string, confidence: 'high' | 'unknown') => ({ value, confidence, evidence: [] });
const profileDocument = () => ({
  edcFamily: field('Rave', 'high'), edcVersion: field('v2.1', 'high'), studyType: field('interventional', 'high'),
  phase: field('III', 'high'), design: field('parallel', 'high'), visitStructureSummary: field('baseline, week 4', 'high'),
  therapeuticArea: field('oncology', 'high'), deliveryLanguage: field('zh-CN', 'high'),
  protocolVersion: field('v3.0', 'high'), alsVersion: field('v1.2', 'high'),
});

test('PRJ-05: operator 更正产生新修订、审计行与学习信号', () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-prj05-ok-'));
  // PG 门面：service 与登记共用同一命名空间库的连接（SQLite 文件口已退役）。
  const store = new KnowledgeStore(join(root, 'knowledge.sqlite'));
  const service = new KnowledgeService(store);
  const conn = store.getConnection();
  try {
    registerProfileExtraction(conn, {
      projectId: 'proj-knw', inputDigest: 'a'.repeat(64), protocolVersion: 'v3.0', alsVersion: 'v1.2',
      document: profileDocument(), actor: 'extractor-1',
    });
    const result = service.correctProjectProfile(operator, {
      projectId: 'proj-knw', baseRevision: 1, field: 'edcVersion', value: 'Rave v3',
      evidence: [{ kind: 'als', locator: 'als.xlsx#B2', digest: 'b'.repeat(64) }], reason: '人工核对',
    });
    assert.equal(result.revision, 2);
    assert.ok(result.auditSequence > 0);
    assert.ok(result.learningCaseId.length > 0);
    const audit = conn.query("SELECT COUNT(*) AS n FROM profile_audit WHERE project_id='proj-knw' AND action='correct'")[0];
    assert.equal(Number(audit?.n), 1);
    const learning = conn.query("SELECT COUNT(*) AS n FROM learning_cases WHERE event_id='profile-correction:proj-knw:2'")[0];
    assert.equal(Number(learning?.n), 1);
  } finally {
    service.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('PRJ-05: 非 operator 更正被拒', () => {
  withService((service) => {
    assert.throws(
      () => service.correctProjectProfile(agent, {
        projectId: 'proj-knw', baseRevision: 1, field: 'edcVersion', value: 'Rave v3',
        evidence: [{ kind: 'als', locator: 'als.xlsx#B2', digest: 'b'.repeat(64) }], reason: '人工核对',
      }),
      /KNOWLEDGE_PROFILE_CORRECTION_NOT_ALLOWED/,
    );
  });
});

// KNW-19 HTTP：POST /taxonomy/terms 与 GET /taxonomy/terms?namespace= 的真实路由。
test('KNW-19: HTTP 登记术语后按 namespace 查询返回该命名空间', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-knw19-http-'));
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'));
  const server = createKnowledgeServiceServer({
    service,
    authenticator: headerIdentityAuthenticator(),
    allowLocalSnapshot: false,
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const namespace = pluginNamespace(PLUGIN);
  try {
    const posted = await fetch(`http://127.0.0.1:${port}/taxonomy/terms`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-dsh-subject': 'op-http', 'x-dsh-kind': 'operator' },
      body: JSON.stringify({
        taxonomyVersion: 'v1', namespace, termId: 'http-term', dimension: 'd',
        primaryLanguage: 'zh-CN', names: { 'zh-CN': 'HTTP 术语' }, aliases: ['http别名'], owner: 'owner-1',
      }),
    });
    assert.equal(posted.status, 200);
    const queried = await fetch(`http://127.0.0.1:${port}/taxonomy/terms?taxonomyVersion=v1&namespace=${encodeURIComponent(namespace)}`, {
      headers: { 'x-dsh-subject': 'op-http', 'x-dsh-kind': 'operator' },
    });
    assert.equal(queried.status, 200);
    const payload = await queried.json() as { result: Array<{ termId: string }> };
    assert.deepEqual(payload.result.map((row) => row.termId), ['http-term']);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});
