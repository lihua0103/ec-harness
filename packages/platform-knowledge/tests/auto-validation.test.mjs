// 默认自动验收工厂：合规捕获候选经既有 validation-task 泵自动转 ACTIVE；
// 不合规候选（缺 topics / 缺 claims / 含敏感或项目固定数据 / 反例不可解析）保持 CANDIDATE 并留失败记录；
// 显式插件工厂优先于默认工厂；未注册默认工厂时行为不变；requireApprovedValidators 严格模式失败关闭。
// 全部使用合成字符串与临时库，不涉及任何临床/业务数据。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService } from '../src/service.ts';
import { apply } from '../src/cordis.ts';
import { AUTO_VALIDATION_SUITE_ID, createAutoKnowledgeValidatorFactory } from '../src/auto-validation.ts';
import { enqueueValidationTask } from '../src/validation-task.ts';

const context = { pluginId: 'synthetic', orgId: 'org-synthetic', region: 'region-synthetic' };
const scopeCtx = { ...context, projectId: 'project-synthetic' };
const operator = { actorId: 'operator-synthetic', kind: 'operator', orgId: context.orgId, region: context.region };

function fixture(t, options = {}, { registerDefault = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'pk-auto-default-'));
  const service = new KnowledgeService(join(root, 'db.sqlite'), { safetyChecker: () => 'ALLOW', ...options });
  t.after(() => { service.close(); rmSync(root, { recursive: true, force: true }); });
  if (registerDefault) {
    service.registerDefaultValidatorFactory(AUTO_VALIDATION_SUITE_ID, createAutoKnowledgeValidatorFactory());
  }
  return service;
}

const openCase = (service) => service.learningCaseOpen(scopeCtx, {
  sourceEvent: { eventId: 'run-synthetic', contributor: 'platform-control', projectionVersion: '1', kind: 'run.failed', runId: 'run-synthetic' },
  hypothesisKey: 'PENDING_ANALYSIS',
}).case.caseId;

const payload = (caseId, overrides = {}) => ({
  schemaVersion: 1,
  idempotencyKey: randomUUID(),
  sourceCaseId: caseId,
  topics: ['retrieval', 'governance'],
  abstraction: {
    applicability: ['Synthetic whitespace strings'],
    method: 'Trim whitespace',
    validationStrategy: 'Trimmed synthetic strings equal their trimmed form',
    limitations: ['Not a semantic validator'],
    syntheticCases: [{ input: ' a ', expected: 'a' }],
    version: '1.0.0',
  },
  ...overrides,
});

const baseDraft = (knowledgeId, overrides = {}) => ({
  knowledgeId,
  scope: 'plugin',
  pluginId: context.pluginId,
  orgId: context.orgId,
  region: context.region,
  kind: 'technical_method',
  title: 'Synthetic candidate',
  problemSignal: 'Synthetic problem signal',
  cause: 'Synthetic cause',
  method: 'Trim synthetic whitespace',
  scenarios: [],
  edc: [],
  topics: ['retrieval'],
  preconditions: ['Synthetic precondition'],
  notApplicable: [],
  counterexamples: [JSON.stringify({ input: ' a ', expected: 'a' })],
  sources: ['safe-abstraction/synthetic-cases'],
  claims: ['Trimmed synthetic strings equal their trimmed form'],
  ...overrides,
});

/** 直接落一条候选并入队（模拟非 capture_safe 来源的既有候选走同一自动验收泵）。 */
const insertCandidate = (service, draft) => {
  const record = service.store.insert(draft, 0);
  assert.equal(record.state, 'CANDIDATE');
  const queued = enqueueValidationTask(service.store, {
    context,
    record,
    validatorId: AUTO_VALIDATION_SUITE_ID,
    approvedValidatorIds: [AUTO_VALIDATION_SUITE_ID],
  });
  assert.equal(queued, true, '任务入队');
  return record;
};

test('合规捕获候选经默认自动验收工厂 drain 后转 ACTIVE 并留激活证据', async (t) => {
  const service = fixture(t);
  const caseId = openCase(service);
  const delivered = service.captureSafeAbstract(scopeCtx, payload(caseId));
  assert.equal(delivered.status, 'DELIVERED');
  assert.equal(service.get(scopeCtx, delivered.knowledgeId).state, 'CANDIDATE');
  const queued = service.validationTasks(operator);
  assert.equal(queued.length, 1);
  assert.equal(queued[0].validatorId, AUTO_VALIDATION_SUITE_ID);

  const drained = await service.drainValidationTasks({ limit: 5 });
  assert.deepEqual(drained, { claimed: 1, activated: 1, notActivated: 0, retried: 0, dead: 0 });
  const record = service.get(scopeCtx, delivered.knowledgeId);
  assert.equal(record.state, 'ACTIVE');

  // 激活事件携带 activationEvidence 与 validatedClaims（激活证据可核对）。
  const events = service.events(scopeCtx, delivered.knowledgeId).items;
  const activation = events.find((event) => event.operation === 'ACTIVE');
  assert.ok(activation, '留存 ACTIVE 状态事件');
  assert.ok(activation.details.activationEvidence, 'ACTIVE 事件带 activationEvidence');
  assert.equal(activation.details.validationScope, 'CONTENT_CLAIMS');
  assert.deepEqual(activation.details.validatedClaims, record.claims);

  const row = service.reviewCandidates({ ...scopeCtx, ...operator }, scopeCtx)[0];
  assert.equal(row.validation.outcome, 'PASSED');
  assert.equal(row.validation.scope, 'CONTENT_CLAIMS');
  const done = service.validationTasks(operator);
  assert.equal(done[0].state, 'COMPLETED');
  assert.equal(done[0].outcome, 'ACTIVATED');
});

test('缺 topics 的捕获候选保持 CANDIDATE 并留下验证失败记录', async (t) => {
  const service = fixture(t);
  const caseId = openCase(service);
  const input = payload(caseId);
  delete input.topics;
  const delivered = service.captureSafeAbstract(scopeCtx, input);
  assert.equal(delivered.status, 'DELIVERED');
  assert.equal(service.get(scopeCtx, delivered.knowledgeId).state, 'CANDIDATE');

  const drained = await service.drainValidationTasks({ limit: 5 });
  assert.deepEqual(drained, { claimed: 1, activated: 0, notActivated: 1, retried: 0, dead: 0 });
  assert.equal(service.get(scopeCtx, delivered.knowledgeId).state, 'CANDIDATE');
  const task = service.validationTasks(operator)[0];
  assert.equal(task.state, 'COMPLETED');
  assert.equal(task.outcome, 'NOT_ACTIVATED');
  assert.equal(task.detail.reason, 'VALIDATION_FAILED');
  const events = service.events(scopeCtx, delivered.knowledgeId).items;
  assert.ok(events.some((event) => event.operation === 'VALIDATION_FAILED'), '留存 VALIDATION_FAILED 事件');
});

test('含敏感/项目固定数据的候选被 negative 用例拦截并保持 CANDIDATE', async (t) => {
  const service = fixture(t);
  const record = insertCandidate(service, baseDraft('synthetic.sensitive', {
    method: 'Use ACME-12345 mapping at C:\\Users\\x\\notes.txt',
  }));
  const drained = await service.drainValidationTasks({ limit: 5 });
  assert.deepEqual(drained, { claimed: 1, activated: 0, notActivated: 1, retried: 0, dead: 0 });
  assert.equal(service.get(context, record.knowledgeId).state, 'CANDIDATE');
  const events = service.events(context, record.knowledgeId).items;
  assert.ok(events.some((event) => event.operation === 'VALIDATION_FAILED'));
  assert.equal(JSON.stringify(service.events(context, record.knowledgeId)).includes('ACME-12345'), false, '事件不含命中原文');
});

test('缺 claims 或反例不可解析的候选保持 CANDIDATE 并留验证失败记录', async (t) => {
  const service = fixture(t);
  const noClaims = insertCandidate(service, baseDraft('synthetic.no-claims', { claims: [] }));
  const drained = await service.drainValidationTasks({ limit: 5 });
  assert.equal(drained.activated, 0);
  assert.equal(service.get(context, noClaims.knowledgeId).state, 'CANDIDATE');
  assert.ok(service.events(context, noClaims.knowledgeId).items
    .some((event) => event.operation === 'VALIDATION_SCOPE_INSUFFICIENT'), '缺 claims 留覆盖不足记录');

  const malformed = insertCandidate(service, baseDraft('synthetic.malformed-counterexample', {
    counterexamples: ['not-json'],
  }));
  const drainedMalformed = await service.drainValidationTasks({ limit: 5 });
  assert.deepEqual(drainedMalformed, { claimed: 1, activated: 0, notActivated: 1, retried: 0, dead: 0 });
  assert.equal(service.get(context, malformed.knowledgeId).state, 'CANDIDATE');
  assert.ok(service.events(context, malformed.knowledgeId).items
    .some((event) => event.operation === 'VALIDATION_FAILED'), '不可解析反例留验证失败记录');

  // 完全缺 counterexamples：被队列前置证据闸直接 DEAD（KNOWLEDGE_EVIDENCE_INCOMPLETE），候选保持 CANDIDATE。
  const missing = insertCandidate(service, baseDraft('synthetic.missing-counterexample', { counterexamples: [] }));
  const drainedMissing = await service.drainValidationTasks({ limit: 5 });
  assert.deepEqual(drainedMissing, { claimed: 1, activated: 0, notActivated: 0, retried: 0, dead: 1 });
  assert.equal(service.get(context, missing.knowledgeId).state, 'CANDIDATE');
  assert.ok(service.validationTasks(operator).some((task) =>
    task.knowledgeId === missing.knowledgeId && task.state === 'DEAD' && task.reason === 'KNOWLEDGE_EVIDENCE_INCOMPLETE'));
});

test('未注册默认工厂时行为不变：capture_safe 不入队、候选保持 CANDIDATE', async (t) => {
  const service = fixture(t, {}, { registerDefault: false });
  const caseId = openCase(service);
  const delivered = service.captureSafeAbstract(scopeCtx, payload(caseId));
  assert.equal(delivered.status, 'DELIVERED');
  assert.equal(service.validationTasks(operator).length, 0);
  const drained = await service.drainValidationTasks({ limit: 5 });
  assert.equal(drained.claimed, 0);
  assert.equal(service.get(scopeCtx, delivered.knowledgeId).state, 'CANDIDATE');
});

test('按插件的显式验证工厂优先于默认工厂', async (t) => {
  const service = fixture(t);
  service.registerValidatorFactory(context.pluginId, 'explicit-suite', (record) => ({
    id: 'explicit-suite',
    version: '1.0.0',
    knowledgeIds: [record.knowledgeId],
    cases: [
      { id: 'pos', group: 'positive', input: 1, expected: 1 },
      { id: 'neg', group: 'negative', input: 2, expected: 2 },
      { id: 'bnd', group: 'boundary', input: 3, expected: 3 },
    ],
    execute: async (_record, testCase) => testCase.input,
    coverage: [{
      knowledgeId: record.knowledgeId,
      candidateDigest: record.contentDigest,
      claims: [...record.claims],
      evidence: [{ suiteId: 'explicit-suite', suiteVersion: '1.0.0', caseIds: ['pos', 'neg', 'bnd'] }],
      claimChecks: record.claims.map((claim, index) => ({ claimId: `claim-${index}`, claim, checkType: 'equals', caseIds: ['pos', 'neg', 'bnd'] })),
    }],
  }));
  assert.equal(service.validatorIds(context.pluginId).includes(AUTO_VALIDATION_SUITE_ID), true);
  const caseId = openCase(service);
  const delivered = service.captureSafeAbstract(scopeCtx, payload(caseId));
  assert.equal(delivered.status, 'DELIVERED');
  const queued = service.validationTasks(operator);
  assert.equal(queued.length, 1);
  assert.equal(queued[0].validatorId, 'explicit-suite');
  const drained = await service.drainValidationTasks({ limit: 5 });
  assert.equal(drained.activated, 1);
  assert.equal(service.get(scopeCtx, delivered.knowledgeId).state, 'ACTIVE');
});

test('requireApprovedValidators 严格模式失败关闭：未入批准目录的默认工厂套件不激活', async (t) => {
  // requireApprovedValidators 默认为 false（cordis/service 均为 === true 才启用）；开启后按候选生成的
  // 套件无法预先入批准目录，因此 resolveSuite 返回 undefined → 任务 DEAD，候选保持 CANDIDATE。
  const service = fixture(t, { requireApprovedValidators: true });
  const caseId = openCase(service);
  const delivered = service.captureSafeAbstract(scopeCtx, payload(caseId));
  assert.equal(delivered.status, 'DELIVERED');
  const drained = await service.drainValidationTasks({ limit: 5, maxAttempts: 1 });
  assert.deepEqual(drained, { claimed: 1, activated: 0, notActivated: 0, retried: 0, dead: 1 });
  assert.equal(service.get(scopeCtx, delivered.knowledgeId).state, 'CANDIDATE');
  const task = service.validationTasks(operator)[0];
  assert.equal(task.state, 'DEAD');
  assert.equal(task.reason, 'KNOWLEDGE_VALIDATOR_NOT_REGISTERED');
});

test('带 EDC/分期/项目限制的合规候选仍能自动激活（召回优先，不因适用面窄拒绝）', async (t) => {
  const service = fixture(t);
  const raveCardMeta = {
    scenarioFamily: 'visit-design',
    appliesTo: { pageSet: ['EC'], edcFamilies: ['rave'] },
    evidenceSlots: [{ slot: 'visit-source', sourcePriority: ['rave-ig'], requiredWhen: 'edc-rave' }],
    triage: [{ page: 'EC', rule: 'convention' }],
    conflictsWith: [],
  };
  // ① plugin scope：带 EDC 系统、研究分期、限制与 cardMeta 的窄适用候选直接入库后走自动验收泵。
  const narrow = insertCandidate(service, baseDraft('synthetic.narrow-rave-phase2', {
    edc: ['rave'],
    scenarios: ['visit-design'],
    topics: ['retrieval', 'visit-design'],
    preconditions: ['EDC=rave', 'study phase=2'],
    notApplicable: ['Only applies to phase 2 studies configured in Rave'],
    cardMeta: raveCardMeta,
  }));
  const drainedNarrow = await service.drainValidationTasks({ limit: 5 });
  assert.deepEqual(drainedNarrow, { claimed: 1, activated: 1, notActivated: 0, retried: 0, dead: 0 });
  assert.equal(service.get(context, narrow.knowledgeId).state, 'ACTIVE');

  // ② project scope：项目专属经验按 scope 合规入库同样可自动激活（不要求跨项目通用）。
  const projectDraft = {
    ...baseDraft('synthetic.project-zelta-phase1', {
      scope: 'project',
      projectId: scopeCtx.projectId,
      edc: ['zelta'],
      scenarios: ['form-design'],
      preconditions: ['EDC=zelta', 'study phase=1'],
      notApplicable: ['Project-specific convention only'],
    }),
  };
  const record = service.store.insert(projectDraft, 0);
  assert.equal(record.state, 'CANDIDATE');
  assert.equal(enqueueValidationTask(service.store, {
    context: { ...context, projectId: scopeCtx.projectId },
    record,
    validatorId: AUTO_VALIDATION_SUITE_ID,
    approvedValidatorIds: [AUTO_VALIDATION_SUITE_ID],
  }), true);
  const drainedProject = await service.drainValidationTasks({ limit: 5 });
  assert.deepEqual(drainedProject, { claimed: 1, activated: 1, notActivated: 0, retried: 0, dead: 0 });
  assert.equal(service.get(scopeCtx, record.knowledgeId).state, 'ACTIVE');

  // ③ capture_safe 路径：applicability/limitations 带 EDC 与分期限制、并带 cardMeta 的合规候选自动激活。
  const caseId = openCase(service);
  const delivered = service.captureSafeAbstract(scopeCtx, payload(caseId, {
    topics: ['retrieval', 'visit-design'],
    cardMeta: raveCardMeta,
    abstraction: {
      applicability: ['EDC=rave', 'study phase=2 visit design'],
      method: 'Trim whitespace with EDC-specific visit labels preserved',
      validationStrategy: 'Trimmed synthetic strings equal their trimmed form for rave phase 2 labels',
      limitations: ['Not applicable to phase 1 or non-Rave EDC systems'],
      syntheticCases: [{ input: ' a ', expected: 'a' }],
      version: '1.0.0',
    },
  }));
  assert.equal(delivered.status, 'DELIVERED');
  const drainedCapture = await service.drainValidationTasks({ limit: 5 });
  assert.equal(drainedCapture.activated, 1);
  assert.equal(service.get(scopeCtx, delivered.knowledgeId).state, 'ACTIVE');
});

test('带真实项目名/方案号/受试者信息/真实数据的候选被自动验收拒绝，保持 CANDIDATE', async (t) => {
  const service = fixture(t);
  const leaks = [
    ['synthetic.real-project-code', 'Protocol XYZ-2024-001 visit window mapping for project naming'],
    ['synthetic.real-subject', 'Reconcile subject SUBJ-001 lab result at site 07'],
    ['synthetic.real-project-name', '项目名称：星辰计划 访视映射规则'],
    ['synthetic.real-date-credential', 'Review 2024-03-15 export with password=hunter2024'],
    ['synthetic.real-count', 'Summarize 120 patients from 3 centers for the check'],
  ];
  const recordIds = [];
  for (const [id, method] of leaks) {
    const record = service.store.insert(baseDraft(id, { method }), 0);
    recordIds.push(record.knowledgeId);
    assert.equal(enqueueValidationTask(service.store, {
      context, record, validatorId: AUTO_VALIDATION_SUITE_ID, approvedValidatorIds: [AUTO_VALIDATION_SUITE_ID],
    }), true);
  }
  const drained = await service.drainValidationTasks({ limit: 10 });
  assert.deepEqual(drained, { claimed: leaks.length, activated: 0, notActivated: leaks.length, retried: 0, dead: 0 });
  for (const id of recordIds) {
    assert.equal(service.get(context, id).state, 'CANDIDATE');
    assert.ok(service.events(context, id).items.some((event) => event.operation === 'VALIDATION_FAILED'));
  }
  // 失败记录/事件不得回显泄漏原文。
  const serialized = JSON.stringify(recordIds.map((id) => service.events(context, id).items));
  for (const secret of ['XYZ-2024-001', 'SUBJ-001', '星辰计划', '2024-03-15', 'hunter2024']) {
    assert.equal(serialized.includes(secret), false, `事件不得回显 ${secret}`);
  }
  // 泄漏藏在 counterexamples 里同样被 boundary 用例拦截。
  const hidden = service.store.insert(baseDraft('synthetic.real-in-counterexample', {
    counterexamples: [JSON.stringify({ input: 'subject SUBJ-777', expected: 'a' })],
  }), 0);
  assert.equal(enqueueValidationTask(service.store, {
    context, record: hidden, validatorId: AUTO_VALIDATION_SUITE_ID, approvedValidatorIds: [AUTO_VALIDATION_SUITE_ID],
  }), true);
  const drainedHidden = await service.drainValidationTasks({ limit: 5 });
  assert.deepEqual(drainedHidden, { claimed: 1, activated: 0, notActivated: 1, retried: 0, dead: 0 });
  assert.equal(service.get(context, hidden.knowledgeId).state, 'CANDIDATE');
});

test('cordis 初始化注册默认自动验收工厂：经 capture_safe 的合规候选可自动激活', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pk-auto-default-cordis-'));
  const provided = new Map([['clinicalKnowledgeSafetyChecker', () => 'ALLOW']]);
  const cleanup = [];
  apply({
    get: (name) => provided.get(name),
    provide: (name, value) => provided.set(name, value),
    tools: { register: () => {} },
    effect: (fn) => cleanup.push(fn()),
  }, {
    storePath: join(root, 'db.sqlite'),
    reviewTools: true,
    scopes: [{ pluginId: context.pluginId, orgId: context.orgId, region: context.region, projectIds: [scopeCtx.projectId], locale: 'en-US' }],
  });
  const service = provided.get('clinicalKnowledge');
  t.after(() => { cleanup.forEach((fn) => fn()); rmSync(root, { recursive: true, force: true }); });
  assert.ok(service.validatorIds(context.pluginId).includes(AUTO_VALIDATION_SUITE_ID), 'cordis 注册了默认工厂');
  const caseId = openCase(service);
  const delivered = service.captureSafeAbstract(scopeCtx, payload(caseId));
  assert.equal(delivered.status, 'DELIVERED');
  const drained = await service.drainValidationTasks({ limit: 5 });
  assert.equal(drained.activated, 1);
  assert.equal(service.get(scopeCtx, delivered.knowledgeId).state, 'ACTIVE');
});
