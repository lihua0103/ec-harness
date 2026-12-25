/** 候选工件来源登记（DLV-04）用例：固定夹具上验证八段判定、逐段完备度、放行判定、重复登记与路由。
 *  覆盖：全字段齐备时八段全 PRESENT 且 missing 为空；八段各一条缺项夹具得到规定的状态与原因码；
 *  roles 的 judgmentRevision 对得上与对不上两种；同键重复登记 revision 递增；provenanceGate 四种；
 *  路由 200 / 未授权抛错 / 没有记录抛 NOT_FOUND / 路径参数解码失败。 */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { PlatformError } from '../src/registry.js';
import type { Principal } from '../src/policy.js';
import {
  PROVENANCE_SEGMENTS,
  buildProvenance,
  provenanceGate,
  type ProvenanceSource,
} from '../src/delivery/candidate-provenance-model.js';
import {
  createCandidateProvenanceService,
  type CandidateProvenanceService,
} from '../src/delivery/candidate-provenance-service.js';
import {
  handleCandidateProvenanceRequest,
  matchCandidateProvenanceRoute,
} from '../src/delivery/candidate-provenance-routes.js';
import { openCandidateProvenanceStore } from '../src/delivery/candidate-provenance-store.js';
import { closeFixtureDb, openFixtureDb, openFixtureDbCommitted } from './pg-fixture.js';

const principal: Principal = { actorId: 'op-runs', kind: 'operator' };
const denied: Principal = { actorId: 'denied', kind: 'service' };

const isPlatformError = (code: string) => (error: unknown) =>
  error instanceof PlatformError && error.code === code;

/** 全字段齐备的夹具：八段都应判成 PRESENT。 */
const fullSource = (): ProvenanceSource => ({
  runId: 'run-1',
  workId: 'work-1',
  work: { revision: 3, state: 'ACTIVE' },
  appId: 'app-1',
  appVersion: '1.2.0',
  releaseDigest: 'release-digest-1',
  inputDigest: 'input-digest-1',
  planDigest: 'plan-digest-1',
  consumedThrough: 2,
  knowledge: {
    snapshotDigest: 'snapshot-digest-1',
    records: [{ knowledgeId: 'kb-1', revision: 2, contentDigest: 'content-digest-1' }],
  },
  dispatched: true,
  assembled: {
    planDigest: 'plan-digest-1',
    runtimeBundleDigest: 'bundle-digest-1',
    closureDigest: 'closure-digest-1',
    executorDigest: 'executor-digest-1',
    plugins: [{ pluginId: 'plug-1', pluginVersion: '0.3.0', artifactDigest: 'plug-digest-1', packageName: 'pkg-plug' }],
  },
  model: {
    provider: 'provider-1',
    model: 'model-1',
    adapter: 'adapter-1',
    catalogDigest: 'catalog-digest-1',
    runtimeBundleDigest: 'bundle-digest-1',
  },
  modelSelections: [{ provider: 'provider-1', model: 'model-1' }],
  modelSelectionVerdict: 'MATCH',
  formation: { formationId: 'formation-1', planId: 'plan-1', stepId: 'step-1' },
  formationSteps: [
    { stepId: 'step-1', roleId: 'role-a', state: 'DONE', inputRevision: 1, outputRevision: 2, degradedTo: null },
    { stepId: 'step-2', roleId: 'role-b', state: 'DEGRADED', inputRevision: 2, outputRevision: 3, degradedTo: 'role-c' },
  ],
  roleJudgments: [{ roleId: 'role-a', revision: 5 }, { roleId: 'role-b', revision: 6 }],
  settled: true,
  currentManifestDigest: 'manifest-digest-1',
  reviews: [{ state: 'APPROVED', manifestDigest: 'manifest-digest-1', reviewer: 'rev-1', decidedAt: '2026-01-01T00:00:00.000Z' }],
  finishReason: 'COMPLETED',
  reasonCode: 'RUN_COMPLETED',
  attempt: 1,
  retryOf: null,
});

/** 在一份齐备夹具上按段覆盖字段。 */
const patched = (patch: Partial<ProvenanceSource>): ProvenanceSource => ({ ...fullSource(), ...patch });

/** 某段判定的简写。 */
const segmentOf = (source: ProvenanceSource, name: (typeof PROVENANCE_SEGMENTS)[number]) =>
  buildProvenance(source, 'candidate.json').segments[name];

/** 某段「状态 + 原因码」的简写。 */
const verdictOf = (source: ProvenanceSource, name: (typeof PROVENANCE_SEGMENTS)[number]) => {
  const { status, reason } = segmentOf(source, name);
  return [status, reason];
};

test('全字段齐备的夹具：八段全 PRESENT，completeness.missing 为空', (t) => {
  const record = buildProvenance(fullSource(), 'candidate.json');
  assert.equal(record.runId, 'run-1');
  assert.equal(record.artifactName, 'candidate.json');
  assert.deepEqual(Object.keys(record.segments), [...PROVENANCE_SEGMENTS]);
  for (const name of PROVENANCE_SEGMENTS) {
    assert.equal(record.segments[name].status, 'PRESENT', `${name} 应为 PRESENT`);
    assert.equal(record.segments[name].reason, null, `${name} 的 reason 应为 null`);
  }
  assert.deepEqual(record.completeness, { present: 8, total: 8, missing: [] });
});

test('八段各一条缺项夹具得到规定的状态与原因码', (t) => {
  const cases: Array<[string, ProvenanceSource, 'PRESENT' | 'UNKNOWN' | 'NOT_RUN', string | null]> = [
    ['workBaseline', patched({ workId: null }), 'NOT_RUN', 'WORK_NOT_BOUND'],
    ['workBaseline', patched({ work: null }), 'UNKNOWN', 'WORK_RECORD_MISSING'],
    ['workBaseline', patched({ work: { revision: null, state: 'ACTIVE' } }), 'UNKNOWN', 'WORK_REVISION_MISSING'],
    ['workBaseline', patched({ work: { revision: 3, state: null } }), 'UNKNOWN', 'WORK_STATE_MISSING'],
    ['inputCredentials', patched({ inputDigest: null }), 'UNKNOWN', 'INPUT_DIGEST_MISSING'],
    ['inputCredentials', patched({ planDigest: null }), 'UNKNOWN', 'PLAN_DIGEST_MISSING'],
    ['inputCredentials', patched({ knowledge: null }), 'NOT_RUN', 'KNOWLEDGE_NOT_BOUND'],
    ['inputCredentials', patched({ knowledge: { snapshotDigest: null, records: [] } }), 'UNKNOWN', 'KNOWLEDGE_SNAPSHOT_MISSING'],
    [
      'inputCredentials',
      patched({ knowledge: { snapshotDigest: 'snapshot-digest-1', records: [{ knowledgeId: 'kb-1', revision: 1, contentDigest: null }] } }),
      'UNKNOWN',
      'KNOWLEDGE_RECORD_DIGEST_MISSING',
    ],
    ['inputCredentials', patched({ consumedThrough: null }), 'UNKNOWN', 'CONSUMPTION_NOT_OBSERVED'],
    ['release', patched({ appId: null }), 'NOT_RUN', 'RELEASE_NOT_BOUND'],
    ['release', patched({ appVersion: null }), 'UNKNOWN', 'APP_VERSION_MISSING'],
    ['release', patched({ releaseDigest: null }), 'UNKNOWN', 'RELEASE_DIGEST_MISSING'],
    ['runtimeBundle', patched({ assembled: null, dispatched: false }), 'NOT_RUN', 'DISPATCH_NOT_ATTEMPTED'],
    ['runtimeBundle', patched({ assembled: null, dispatched: true }), 'UNKNOWN', 'ASSEMBLY_EVIDENCE_MISSING'],
    ['modelRouting', patched({ model: null }), 'UNKNOWN', 'MODEL_SNAPSHOT_MISSING'],
    ['modelRouting', patched({ modelSelections: null }), 'UNKNOWN', 'WORKER_MODEL_SELECTION_UNOBSERVED'],
    ['modelRouting', patched({ modelSelections: [] }), 'UNKNOWN', 'WORKER_MODEL_SELECTION_UNOBSERVED'],
    ['modelRouting', patched({ modelSelectionVerdict: 'MISMATCH' }), 'UNKNOWN', 'WORKER_MODEL_SELECTION_MISMATCH'],
    ['roleBindings', patched({ formation: null }), 'NOT_RUN', 'FORMATION_NOT_BOUND'],
    ['roleBindings', patched({ formationSteps: null }), 'UNKNOWN', 'FORMATION_STEPS_MISSING'],
    ['roleBindings', patched({ formationSteps: [] }), 'UNKNOWN', 'FORMATION_STEPS_MISSING'],
    ['roleBindings', patched({ roleJudgments: null }), 'NOT_RUN', 'ROLE_JUDGMENT_NOT_RUN'],
    ['roleBindings', patched({ roleJudgments: [] }), 'NOT_RUN', 'ROLE_JUDGMENT_NOT_RUN'],
    ['formationRun', patched({ formation: null }), 'NOT_RUN', 'FORMATION_NOT_BOUND'],
    ['formationRun', patched({ attempt: null }), 'UNKNOWN', 'ATTEMPT_NOT_RECORDED'],
    ['reviewAndDegradation', patched({ settled: false }), 'NOT_RUN', 'RUN_NOT_FINISHED'],
    ['reviewAndDegradation', patched({ reviews: null }), 'NOT_RUN', 'REVIEW_NOT_REQUESTED'],
    ['reviewAndDegradation', patched({ reviews: [] }), 'NOT_RUN', 'REVIEW_NOT_REQUESTED'],
    ['reviewAndDegradation', patched({ currentManifestDigest: 'manifest-digest-2' }), 'UNKNOWN', 'REVIEW_DIGEST_MISMATCH'],
  ];
  for (const [name, source, status, reason] of cases) {
    const segment = segmentOf(source, name as (typeof PROVENANCE_SEGMENTS)[number]);
    assert.equal(segment.status, status, `${name} 状态`);
    assert.equal(segment.reason, reason, `${name} 原因码`);
  }
});

test('缺项段的 completeness 只列非 PRESENT 的段，保持 1–8 顺序', (t) => {
  const record = buildProvenance(
    patched({ workId: null, appId: null, attempt: null }),
    'candidate.json',
  );
  assert.equal(record.completeness.present, 5);
  assert.equal(record.completeness.total, 8);
  assert.deepEqual(record.completeness.missing, [
    { segment: 'workBaseline', status: 'NOT_RUN', reason: 'WORK_NOT_BOUND' },
    { segment: 'release', status: 'NOT_RUN', reason: 'RELEASE_NOT_BOUND' },
    { segment: 'formationRun', status: 'UNKNOWN', reason: 'ATTEMPT_NOT_RECORDED' },
  ]);
});

test('roles 的 judgmentRevision 按 roleId 对上，对不上为 null', (t) => {
  const matched = segmentOf(fullSource(), 'roleBindings');
  assert.equal(matched.status, 'PRESENT');
  assert.deepEqual(matched.facts.roles, [
    { roleId: 'role-a', stepId: 'step-1', inputRevision: 1, outputRevision: 2, degradedTo: null, judgmentRevision: 5 },
    { roleId: 'role-b', stepId: 'step-2', inputRevision: 2, outputRevision: 3, degradedTo: 'role-c', judgmentRevision: 6 },
  ]);

  const mismatched = segmentOf(patched({ roleJudgments: [{ roleId: 'role-x', revision: 9 }] }), 'roleBindings');
  assert.equal(mismatched.status, 'PRESENT');
  assert.deepEqual(
    (mismatched.facts.roles as Array<{ roleId: string; judgmentRevision: number | null }>)
      .map((role) => [role.roleId, role.judgmentRevision]),
    [['role-a', null], ['role-b', null]],
  );
});

test('降级异常记录只列 degradedTo 非空的步骤，且始终给出', (t) => {
  const present = segmentOf(fullSource(), 'reviewAndDegradation');
  assert.deepEqual(present.facts.degradations, {
    reasonCode: 'RUN_COMPLETED',
    finishReason: 'COMPLETED',
    degradedSteps: [{ stepId: 'step-2', roleId: 'role-b', degradedTo: 'role-c' }],
  });
  const notRun = segmentOf(patched({ settled: false, reasonCode: null, finishReason: null }), 'reviewAndDegradation');
  assert.equal(notRun.status, 'NOT_RUN');
  assert.deepEqual(notRun.facts.degradations, {
    reasonCode: null,
    finishReason: null,
    degradedSteps: [{ stepId: 'step-2', roleId: 'role-b', degradedTo: 'role-c' }],
  });
});

test('provenanceGate 四种：全 PRESENT 授予、要求段缺项不授予、记录不存在不授予、不要求的段缺项仍授予', (t) => {
  const full = buildProvenance(fullSource(), 'candidate.json');
  assert.deepEqual(provenanceGate(full, ['workBaseline', 'release']), { granted: true, blockedBy: [] });

  const missing = buildProvenance(patched({ workId: null, attempt: null }), 'candidate.json');
  assert.deepEqual(provenanceGate(missing, ['workBaseline', 'formationRun', 'release']), {
    granted: false,
    blockedBy: [
      { segment: 'workBaseline', status: 'NOT_RUN', reason: 'WORK_NOT_BOUND' },
      { segment: 'formationRun', status: 'UNKNOWN', reason: 'ATTEMPT_NOT_RECORDED' },
    ],
  });
  // 不要求的段缺项不影响授予。
  assert.deepEqual(provenanceGate(missing, ['release', 'runtimeBundle']), { granted: true, blockedBy: [] });

  assert.deepEqual(provenanceGate(null, ['release']), {
    granted: false,
    blockedBy: [{ segment: 'provenance', status: 'UNKNOWN', reason: 'PROVENANCE_NOT_REGISTERED' }],
  });
  assert.throws(
    () => provenanceGate(full, []),
    isPlatformError('CANDIDATE_PROVENANCE_INPUT_INVALID'),
  );
  assert.throws(
    () => provenanceGate(full, ['nope'] as unknown as Array<typeof PROVENANCE_SEGMENTS[number]>),
    isPlatformError('CANDIDATE_PROVENANCE_INPUT_INVALID'),
  );
});

test('装配证据只有对象而四个摘要不齐时不算 PRESENT，按派发与否落到 NOT_RUN 或 UNKNOWN', (t) => {
  const emptyAssembled = {} as ProvenanceSource['assembled'];
  assert.deepEqual(verdictOf(patched({ assembled: emptyAssembled }), 'runtimeBundle'),
    ['UNKNOWN', 'ASSEMBLY_EVIDENCE_MISSING']);
  assert.deepEqual(verdictOf(patched({ assembled: emptyAssembled, dispatched: false }), 'runtimeBundle'),
    ['NOT_RUN', 'DISPATCH_NOT_ATTEMPTED']);
  const partial = patched({
    assembled: {
      planDigest: 'plan-digest-1',
      runtimeBundleDigest: 'bundle-digest-1',
      closureDigest: '',
      executorDigest: null,
      plugins: [],
    },
  });
  assert.deepEqual(verdictOf(partial, 'runtimeBundle'), ['UNKNOWN', 'ASSEMBLY_EVIDENCE_MISSING']);
});

test('对象字段留成 undefined 时不抛 TypeError，按该段规则给状态', (t) => {
  const undefinedSource = {
    ...fullSource(),
    work: undefined,
    knowledge: undefined,
    assembled: undefined,
    model: undefined,
    modelSelections: undefined,
    formation: undefined,
    formationSteps: undefined,
    roleJudgments: undefined,
    reviews: undefined,
  } as unknown as ProvenanceSource;
  const record = buildProvenance(undefinedSource, 'candidate.json');
  const segments = record.segments;
  assert.deepEqual(verdictOf(undefinedSource, 'workBaseline'), ['UNKNOWN', 'WORK_RECORD_MISSING']);
  assert.deepEqual(verdictOf(undefinedSource, 'inputCredentials'), ['NOT_RUN', 'KNOWLEDGE_NOT_BOUND']);
  assert.deepEqual(verdictOf(undefinedSource, 'runtimeBundle'), ['UNKNOWN', 'ASSEMBLY_EVIDENCE_MISSING']);
  assert.deepEqual(verdictOf(undefinedSource, 'modelRouting'), ['UNKNOWN', 'MODEL_SNAPSHOT_MISSING']);
  assert.deepEqual(verdictOf(undefinedSource, 'roleBindings'), ['NOT_RUN', 'FORMATION_NOT_BOUND']);
  assert.deepEqual(verdictOf(undefinedSource, 'formationRun'), ['NOT_RUN', 'FORMATION_NOT_BOUND']);
  assert.deepEqual(verdictOf(undefinedSource, 'reviewAndDegradation'), ['NOT_RUN', 'REVIEW_NOT_REQUESTED']);
  assert.equal(segments.release.status, 'PRESENT');
  // knowledge.records 留成 undefined 时按空清单处理，不抛错。
  const noRecords = patched({
    knowledge: { snapshotDigest: 'snapshot-digest-1' } as ProvenanceSource['knowledge'],
  });
  assert.equal(segmentOf(noRecords, 'inputCredentials').status, 'PRESENT');
});

test('NaN 与无穷不算已给：attempt 与 consumedThrough 按未观察到处理', (t) => {
  assert.deepEqual(verdictOf(patched({ attempt: Number.NaN }), 'formationRun'),
    ['UNKNOWN', 'ATTEMPT_NOT_RECORDED']);
  assert.deepEqual(verdictOf(patched({ consumedThrough: Number.POSITIVE_INFINITY }), 'inputCredentials'),
    ['UNKNOWN', 'CONSUMPTION_NOT_OBSERVED']);
});

/** 内存库 + 一份齐备来源 + 服务；now 每次调用前进一秒，鉴权记下动作并拒绝 denied 主体。 */
const openService = (t: TestContext): {
  service: CandidateProvenanceService;
  actions: string[];
  close(): void;
} => {
  const db = openFixtureDb(t);
  const actions: string[] = [];
  let tick = 0;
  const service = createCandidateProvenanceService({
    db,
    sourceOf: (runId) => (runId === 'run-1' ? fullSource() : undefined),
    authorize: (who, action) => {
      if (who.actorId === denied.actorId) throw new PlatformError('RUN_ACCESS_DENIED', action);
      actions.push(action);
    },
    // C-06：夹具只认 run-1，其余按 RUN_NOT_FOUND 拒绝，模拟宿主的 Run 归属校验。
    runScopeAuthorize: (_who, runId) => {
      if (runId !== 'run-1') throw new PlatformError('RUN_NOT_FOUND', runId);
    },
    now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)).toISOString(),
  });
  return { service, actions, close: () => closeFixtureDb(db) };
};

test('登记后可按候选重建来源链；同键重复登记 revision 递增并覆盖 body', (t) => {
  const opened = openService(t);
  try {
    const first = opened.service.register('run-1', 'candidate.json', 'system');
    assert.equal(first.revision, 1);
    assert.equal(first.registeredBy, 'system');
    assert.equal(first.completeness.present, 8);

    const second = opened.service.register('run-1', 'candidate.json', 'system-2');
    assert.equal(second.revision, 2);
    assert.equal(second.registeredBy, 'system-2');

    const view = opened.service.provenanceOf('run-1', 'candidate.json', principal);
    assert.equal(view.revision, 2);
    assert.deepEqual(view.completeness, { present: 8, total: 8, missing: [] });
    assert.deepEqual(view.segments.release.facts, {
      appId: 'app-1',
      appVersion: '1.2.0',
      releaseDigest: 'release-digest-1',
    });
    // 另一个工件是另一行，revision 各自从 1 起。
    assert.equal(opened.service.register('run-1', 'other.json', 'system').revision, 1);
    assert.deepEqual(opened.actions, ['run.read']);
  } finally {
    opened.close();
  }
});

test('来源事实取不到抛 RUN_NOT_FOUND；未登记抛 NOT_FOUND；未授权先抛', (t) => {
  const opened = openService(t);
  try {
    assert.throws(
      () => opened.service.register('run-missing', 'candidate.json', 'system'),
      isPlatformError('CANDIDATE_PROVENANCE_RUN_NOT_FOUND'),
    );
    opened.service.register('run-1', 'candidate.json', 'system');
    assert.throws(
      () => opened.service.provenanceOf('run-1', 'missing.json', principal),
      isPlatformError('CANDIDATE_PROVENANCE_NOT_FOUND'),
    );
    assert.throws(
      () => opened.service.provenanceOf('run-1', 'candidate.json', denied),
      isPlatformError('RUN_ACCESS_DENIED'),
    );
    assert.throws(
      () => opened.service.gateOf('run-1', 'candidate.json', denied, ['release']),
      isPlatformError('RUN_ACCESS_DENIED'),
    );
    // gateOf 对未登记不抛 NOT_FOUND，按不授予返回。
    assert.deepEqual(opened.service.gateOf('run-1', 'missing.json', principal, ['release']), {
      granted: false,
      blockedBy: [{ segment: 'provenance', status: 'UNKNOWN', reason: 'PROVENANCE_NOT_REGISTERED' }],
    });
    assert.throws(
      () => opened.service.gateOf('run-1', 'candidate.json', principal, ['nope']),
      isPlatformError('CANDIDATE_PROVENANCE_INPUT_INVALID'),
    );
    // 空 required 不是「全部放行」，按入参非法拒绝。
    assert.throws(
      () => opened.service.gateOf('run-1', 'candidate.json', principal, []),
      isPlatformError('CANDIDATE_PROVENANCE_INPUT_INVALID'),
    );
  } finally {
    opened.close();
  }
});

test('matchCandidateProvenanceRoute：方法与路径分段决定 op，非本路由返回 null', (t) => {
  assert.deepEqual(
    matchCandidateProvenanceRoute('GET', ['api', 'runs', 'run-1', 'artifacts', 'candidate.json', 'provenance']),
    { op: 'provenance.get', params: { runId: 'run-1', artifactName: 'candidate.json' } },
  );
  assert.equal(matchCandidateProvenanceRoute('POST', ['api', 'runs', 'run-1', 'artifacts', 'candidate.json', 'provenance']), null);
  assert.equal(matchCandidateProvenanceRoute('GET', ['api', 'runs', 'run-1', 'artifacts', 'candidate.json']), null);
  assert.equal(matchCandidateProvenanceRoute('GET', ['api', 'runs', 'run-1', 'artifacts', 'candidate.json', 'other']), null);
  assert.equal(matchCandidateProvenanceRoute('GET', ['api', 'runs', 'run-1', 'facts', 'candidate.json', 'provenance']), null);
  assert.equal(matchCandidateProvenanceRoute('GET', ['api', 'delivery-packages', 'pkg-1', 'facts']), null);
});

/** 路由请求的最小描述：GET 不带请求体。 */
const request = (segments: readonly string[], who: Principal = principal) => ({
  method: 'GET',
  segments,
  query: new URLSearchParams(),
  readJsonBody: async () => undefined,
  principal: who,
});

test('路由：200 透传来源链、未授权抛错、没有记录抛 NOT_FOUND、路径参数解码失败按入参非法', async (t) => {
  const opened = openService(t);
  try {
    opened.service.register('run-1', 'candidate.json', 'system');

    const ok = await handleCandidateProvenanceRequest(
      opened.service,
      request(['api', 'runs', 'run-1', 'artifacts', 'candidate.json', 'provenance']),
    );
    assert.equal(ok?.status, 200);
    assert.equal((ok?.body as { artifactName: string }).artifactName, 'candidate.json');
    assert.equal((ok?.body as { completeness: { present: number } }).completeness.present, 8);

    assert.throws(
      () => handleCandidateProvenanceRequest(
        opened.service,
        request(['api', 'runs', 'run-1', 'artifacts', 'candidate.json', 'provenance'], denied),
      ),
      isPlatformError('RUN_ACCESS_DENIED'),
    );
    assert.throws(
      () => handleCandidateProvenanceRequest(
        opened.service,
        request(['api', 'runs', 'run-1', 'artifacts', 'missing.json', 'provenance']),
      ),
      isPlatformError('CANDIDATE_PROVENANCE_NOT_FOUND'),
    );
    assert.throws(
      () => handleCandidateProvenanceRequest(
        opened.service,
        request(['api', 'runs', 'run-1', 'artifacts', '%E0%A4%A', 'provenance']),
      ),
      isPlatformError('CANDIDATE_PROVENANCE_INPUT_INVALID'),
    );
    // 未认证 + 畸形路径：先得到授权错误，不是解码错误。
    assert.throws(
      () => handleCandidateProvenanceRequest(
        opened.service,
        request(['api', 'runs', 'run-1', 'artifacts', '%E0%A4%A', 'provenance'], denied),
      ),
      isPlatformError('RUN_ACCESS_DENIED'),
    );
    // 未认证 + 未登记的工件名：同样是授权错误。
    assert.throws(
      () => handleCandidateProvenanceRequest(
        opened.service,
        request(['api', 'runs', 'run-1', 'artifacts', 'missing.json', 'provenance'], denied),
      ),
      isPlatformError('RUN_ACCESS_DENIED'),
    );
    assert.equal(
      handleCandidateProvenanceRequest(opened.service, request(['api', 'delivery-packages', 'pkg-1', 'facts'])),
      null,
    );
    // 编码过的工件名解码后再查。
    opened.service.register('run-1', 'candidate 1.json', 'system');
    const encoded = await handleCandidateProvenanceRequest(
      opened.service,
      request(['api', 'runs', 'run-1', 'artifacts', 'candidate%201.json', 'provenance']),
    );
    assert.equal(encoded?.status, 200);
    assert.equal((encoded?.body as { artifactName: string }).artifactName, 'candidate 1.json');
  } finally {
    opened.close();
  }
});

test('登记在调用方已开的事务里沿用其事务、不报错，出错时原始错误不被回滚错误盖掉', (t) => {
  const db = openFixtureDbCommitted(t);
  try {
    const store = openCandidateProvenanceStore(db);
    const record = buildProvenance(fullSource(), 'candidate.json');

    db.exec('BEGIN IMMEDIATE');
    assert.doesNotThrow(() => store.register('run-1', 'candidate.json', record, 'system', '2026-01-01T00:00:00.000Z'));
    // 事务未提交前本连接内已可见。
    assert.equal(store.get('run-1', 'candidate.json')?.revision, 1);
    db.exec('COMMIT');
    assert.equal(db.isTransaction, false);
    assert.equal(store.get('run-1', 'candidate.json')?.revision, 1);

    // 绑定失败：抛的是原始 TypeError，不是「no transaction is active」，且事务已回滚。
    assert.throws(
      () => store.register('run-1', 'bad.json', record, 'system', undefined as unknown as string),
      (error: unknown) => error instanceof TypeError,
    );
    assert.equal(db.isTransaction, false);
    assert.equal(store.get('run-1', 'bad.json'), null);
    // 回滚后同一连接仍可正常登记。
    assert.equal(store.register('run-1', 'bad.json', record, 'system', '2026-01-01T00:00:01.000Z').revision, 1);
  } finally {
    closeFixtureDb(db);
  }
});
