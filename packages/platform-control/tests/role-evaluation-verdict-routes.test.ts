/** S7c 路由级公开判词（非 PG）：
 *  真实 handleRoleEvaluationRequest 纯内存分发；set.runs 经 gateVerdictFromJson → gatePublicVerdict →
 *  recheckStoredGateVerdict 真实复验，成功输出工程口径与经复验 clinicalStatus（未判定/支持），
 *  失败最小判词、无明细泄漏；latest/gate/evaluate 路由可达分支、参数规整与资源域授权拒绝。 */
import test from 'node:test';
import assert from 'node:assert/strict';
// @ts-expect-error 非包依赖的纯函数 JS 统计模块（与 role-evaluation-strata.test.ts 同源注入真实实现）。
import pairedClusterBootstrap from '../../../scripts/lib/statistics/cluster-bootstrap.mjs';
import { PlatformError } from '../src/registry.js';
import { canonicalJson, createPreregistration, DEFAULT_PAIRING_KEY_SPEC } from '../src/training/preregistration.js';
import { recheckPersistedRunVerdict } from '../src/training/role-evaluation-recheck.js';
import {
  createRoleEvaluationGate,
  gateVerdictFromJson,
  storedVerdictOf,
  type ActualArmSnapshotFact,
  type ActualAttemptFact,
  type ActualContaminationClusterFact,
  type ActualScoringReceiptFact,
  type PairedClusterBootstrapPort,
  type RoleEvaluationGateInput,
} from '../src/training/role-evaluation-gate.js';
import {
  handleRoleEvaluationRequest,
  type RoleEvaluationRouteDeps,
  type RoleEvaluationRouteRequest,
} from '../src/training/role-evaluation-routes.js';
import { AuthorizationError, type Principal, type PlatformAction, type ResourceScope } from '../src/policy.js';

/* ---------- 合成夹具（纯内存、无患者/业务数据，沿用 strata 测试的真实闸内核口径） ---------- */
const CASES_X = Array.from({ length: 12 }, (_, index) => `cx${String(index + 1).padStart(2, '0')}`);
const CASES_Y = Array.from({ length: 12 }, (_, index) => `cy${String(index + 1).padStart(2, '0')}`);
const CASE_IDS = [...CASES_X, ...CASES_Y];
const pairingLockOf = (caseId: string) => ({
  sourceFamilyId: 'family-verdict-1',
  caseId,
  inputDigest: 'b'.repeat(64),
  template: 'dvp-template-v1',
  scenario: 'dvp.produce',
});
const SAMPLE_PAIRINGS = CASE_IDS.map(pairingLockOf);
const ARMS = [
  { armId: 'arm-collab', kind: 'collaboration', role: 'treatment' },
  { armId: 'arm-single', kind: 'single-run' },
  { armId: 'arm-script', kind: 'fixed-script', role: 'control' },
];
const SNAPSHOT_DIGESTS: Record<string, string> = {
  'arm-collab': '1'.repeat(64),
  'arm-single': '2'.repeat(64),
  'arm-script': '3'.repeat(64),
};
const receiptRunIdOf = (sampleId: string, armId: string): string => `run-${sampleId}-${armId}`;
const ALL_STRATA_RUN_IDS = CASE_IDS.flatMap((caseId) => ARMS.map((arm) => receiptRunIdOf(caseId, arm.armId)));
const STRATA_LAYERS = [
  { layer: 'sheet:alpha', caseIds: [...CASES_X.slice(0, 6), ...CASES_Y.slice(0, 6)] },
  { layer: 'sheet:beta', caseIds: [...CASES_X.slice(6), ...CASES_Y.slice(6)] },
];
const ALPHA_CASES = new Set(STRATA_LAYERS[0]!.caseIds);
const ALPHA_CONTROL_PASSES = new Set(['cx01', 'cx02', 'cx03', 'cy01', 'cy02', 'cy03']);
const BETA_CONTROL_PASSES = new Set(['cx07', 'cx08', 'cx09', 'cy07', 'cy08', 'cy09']);
const LOCKS = {
  lockedData: 'data-verdict-v1',
  lockedApp: 'app-verdict-v1',
  lockedBudget: 'budget-verdict-v1',
  lockedModelPolicy: 'model-verdict-v1',
  lockedKnowledgeVersion: 'knowledge-verdict-v1',
  lockedRoleVersions: [{ roleId: 'dm', version: '2' }],
};
const declarationOf = () => ({
  seenIds: [],
  knownMasterDigests: [],
  knownAuthors: [],
  noHistory: { seenIds: true, knownMasterDigests: true, knownAuthors: true },
});

type DeltaOption = { delta?: number | null };

const sealedPrereg = (options: DeltaOption = {}) => createPreregistration({
  evaluationSet: { setId: 'set-1', cases: SAMPLE_PAIRINGS },
  pairingKeySpec: DEFAULT_PAIRING_KEY_SPEC,
  arms: ARMS,
  strata: { layers: STRATA_LAYERS } as never,
  contaminationDeclaration: declarationOf(),
  primaryMetric: 'first-attempt-pass',
  delta: options.delta === undefined ? 0.05 : options.delta,
  stoppingRule: 'single-shot-no-retry',
  power: { target: 0.8 },
  seed: 20261223,
  B: 2000,
  minClusters: 2 as never,
  sensitivityPlan: ['exclude', 'worst-case', 'best-case'],
  ...LOCKS,
  now: '2026-12-22T00:00:00.000Z',
}).seal();

const attemptsOf = (): ActualAttemptFact[] => {
  const attempts: ActualAttemptFact[] = [];
  for (const caseId of CASE_IDS) {
    const clusterId = caseId.startsWith('cx') ? 'cluster-x' : 'cluster-y';
    for (const arm of ARMS) {
      const lock = pairingLockOf(caseId);
      const controlPass = ALPHA_CONTROL_PASSES.has(caseId) || BETA_CONTROL_PASSES.has(caseId);
      attempts.push({
        ...lock,
        caseId,
        armId: arm.armId,
        clusterId,
        attempt: 1,
        runId: receiptRunIdOf(caseId, arm.armId),
        outcome: 'COMPLETE',
        passed: arm.armId === 'arm-script' ? controlPass : true,
      });
    }
  }
  return attempts;
};

const sealedIdOf = (sealed: unknown): string =>
  String((sealed as { preregistrationId: string }).preregistrationId);

const gateInputOf = (options: DeltaOption = {}): RoleEvaluationGateInput => {
  const sealed = sealedPrereg(options);
  return {
  preregistration: sealed,
  preregistrationId: sealedIdOf(sealed),
  preregistrationBinding: { tenantId: 'tenant-1', projectId: 'proj-1' },
  actual: {
    runIds: ALL_STRATA_RUN_IDS,
    sampleIds: CASE_IDS,
    scoringReceipts: CASE_IDS.flatMap((sampleId) => ARMS.map((arm) => ({
      receiptId: `rc-${sampleId}-${arm.armId}`,
      sampleId,
      armId: arm.armId,
      runId: receiptRunIdOf(sampleId, arm.armId),
    }))),
    ...LOCKS,
  },
  armSnapshots: ARMS.map((arm) => ({
    armId: arm.armId,
    kind: arm.kind,
    snapshotDigest: SNAPSHOT_DIGESTS[arm.armId]!,
  })),
  attempts: attemptsOf(),
  contamination: {
    clusters: [
      { clusterId: 'cluster-x', sampleIds: CASES_X },
      { clusterId: 'cluster-y', sampleIds: CASES_Y },
    ],
    seenIds: [],
    knownMasterDigests: [],
    knownAuthors: [],
  },
  safetyGate: { newCriticalClinicalErrors: 0, oldScenarioDegradation: false },
  };
};

const runFacts = () => ({
  runId: 'run-verdict-1',
  createdAt: '2026-12-22T01:00:00.000Z',
  tenantId: 'tenant-1',
  projectId: 'proj-1',
});

const trustedReceiptsOf = (): ActualScoringReceiptFact[] =>
  CASE_IDS.flatMap((sampleId) => ARMS.map((arm) => ({
    receiptId: `rc-${sampleId}-${arm.armId}`,
    sampleId,
    armId: arm.armId,
    runId: receiptRunIdOf(sampleId, arm.armId),
  })));

const trustedSnapshotsOf = (): ActualArmSnapshotFact[] =>
  ARMS.map((arm) => ({ armId: arm.armId, kind: arm.kind, snapshotDigest: SNAPSHOT_DIGESTS[arm.armId]! }));

const makeGate = (trusted: {
  receipts?: readonly ActualScoringReceiptFact[];
  snapshots?: readonly ActualArmSnapshotFact[];
} = {}) => createRoleEvaluationGate({
  bootstrap: pairedClusterBootstrap as unknown as PairedClusterBootstrapPort,
  actualRunFacts: () => runFacts(),
  actualAttempts: () => attemptsOf(),
  actualSafetyGate: () => ({ newCriticalClinicalErrors: 0, oldScenarioDegradation: false }),
  actualScoringReceipts: () => trusted.receipts ?? trustedReceiptsOf(),
  actualArmSnapshots: () => trusted.snapshots ?? trustedSnapshotsOf(),
});

const storedGateOf = (options: DeltaOption = {}) => {
  const verdict = makeGate().run(gateInputOf(options));
  assert.equal(verdict.ok, true, '夹具闸结论应成功，才能验证明判词');
  return JSON.parse(JSON.stringify(storedVerdictOf(verdict))) as Record<string, unknown>;
};

/** S8 受信预登记留档：内容确定性生成，摘要与闸回执一致（含租户/项目绑定）。 */
const preregRecordOf = (delta: number | null = 0.05) => {
  const sealed = sealedPrereg({ delta });
  const snapshot = JSON.parse(canonicalJson({ ...sealed })) as Record<string, unknown>;
  return {
    preregistrationId: sealedIdOf(sealed),
    digest: String((sealed as unknown as { preregistrationDigest: string }).preregistrationDigest),
    setId: 'set-1',
    roleId: 'dm',
    scenarioId: 'dvp.produce',
    content: snapshot,
    registeredAt: '2026-12-22T00:00:00.000Z',
    createdBy: 'actor-1',
    tenantId: 'tenant-1',
    projectId: 'proj-1',
  };
};

/** S8 受信回查闸：同源 bootstrap + 受信 attempt/安全闸/运行事实端口（纯内存）。 */
const recheckGateOf = (trusted: {
  receipts?: readonly ActualScoringReceiptFact[];
  snapshots?: readonly ActualArmSnapshotFact[];
} = {}) => createRoleEvaluationGate({
  bootstrap: pairedClusterBootstrap as unknown as PairedClusterBootstrapPort,
  actualRunFacts: (runId: string) => ({
    runId,
    createdAt: '2026-12-22T01:00:00.000Z',
    tenantId: 'tenant-1',
    projectId: 'proj-1',
  }),
  actualAttempts: () => attemptsOf(),
  actualSafetyGate: () => ({ newCriticalClinicalErrors: 0, oldScenarioDegradation: false }),
  actualScoringReceipts: () => trusted.receipts ?? trustedReceiptsOf(),
  actualArmSnapshots: () => trusted.snapshots ?? trustedSnapshotsOf(),
});

type RunRecord = NonNullable<ReturnType<RoleEvaluationRouteDeps['runListFor']>[number]>;

/** S8 路由服务替身：set.runs 的公开判词走真实统一权威复验模块。 */
const serviceFor = (preregRecord: ReturnType<typeof preregRecordOf>) => ({
  recheckRunVerdict: (setId: string, run: RunRecord) => {
    assert.equal(setId, 'set-1');
    return recheckPersistedRunVerdict({
      set: setRecordOf() as never,
      run,
      gate: recheckGateOf(),
      preregistrationGet: (id: string) => (id === preregRecord.preregistrationId ? preregRecord as never : undefined),
    });
  },
}) as unknown as RoleEvaluationRouteDeps['service'];

/* ---------- 路由请求 / 依赖夹具（纯内存，不接 PG） ---------- */
const principalOf = (orgId?: string): Principal =>
  ({ actorId: 'actor-1', ...(orgId === undefined ? {} : { orgId }) }) as unknown as Principal;

type DepsOverrides = Partial<RoleEvaluationRouteDeps> & {
  authorizeCalls?: Array<{ action: PlatformAction; resource?: ResourceScope }>;
  transactions?: Principal[];
};

const depsOf = (overrides: DepsOverrides = {}): RoleEvaluationRouteDeps => {
  const calls = overrides.authorizeCalls ?? [];
  const transactions = overrides.transactions ?? [];
  return {
    service: {} as unknown as RoleEvaluationRouteDeps['service'],
    get: () => undefined,
    list: () => [],
    runListFor: () => [],
    authorize: (_principal, action, resource) => {
      calls.push(resource === undefined ? { action } : { action, resource });
    },
    transaction: (principal, action) => {
      transactions.push(principal);
      return action();
    },
    ...overrides,
  };
};

type RequestOptions = {
  query?: Record<string, string>;
  body?: unknown;
  principal?: Principal;
  onBodyRead?: () => void;
};

const requestOf = (
  method: string,
  segments: string[],
  options: RequestOptions = {},
): RoleEvaluationRouteRequest => ({
  method,
  segments,
  query: new URLSearchParams(options.query ?? {}),
  readJsonBody: async () => {
    options.onBodyRead?.();
    return options.body;
  },
  principal: options.principal ?? principalOf('tenant-1'),
});

const setRecordOf = () => ({
  setId: 'set-1',
  roleId: 'dm',
  scenarioId: 'dvp.produce',
  revision: 1,
  state: 'LOCKED',
} as unknown as NonNullable<ReturnType<RoleEvaluationRouteDeps['get']>>);

const runRecordOf = (verdict: string): NonNullable<ReturnType<RoleEvaluationRouteDeps['runListFor']>[number]> =>
  ({
    runId: 'run-1',
    setId: 'set-1',
    setRevision: 1,
    roleId: 'dm',
    scenarioId: 'dvp.produce',
    samples: 24,
    passRate: 1,
    verdict,
    actor: 'actor-1',
    createdAt: '2026-12-22T01:00:00.000Z',
    // 泄漏诱饵：路由公开视图不得带出以下内部字段。
    scoringKeyRef: 'secret-master-ref',
    evidence: { perArm: 'sensitive-arm-detail' },
    rawGate: { code: 'INTERNAL_GATE_DETAIL' },
  } as unknown as NonNullable<ReturnType<RoleEvaluationRouteDeps['runListFor']>[number]>);

const runsRoute = (
  runRecord: ReturnType<typeof runRecordOf>,
  authorizeCalls: Array<{ action: PlatformAction }>,
  preregRecord: ReturnType<typeof preregRecordOf> = preregRecordOf(0.05),
) =>
  handleRoleEvaluationRequest(
    depsOf({
      service: serviceFor(preregRecord),
      get: () => setRecordOf(),
      runListFor: (setId) => {
        assert.equal(setId, 'set-1');
        return [runRecord];
      },
      authorizeCalls,
    }),
    requestOf('GET', ['api', 'role-evaluation', 'sets', 'set-1', 'runs']),
  );

const isCode = (code: string) => (error: unknown): boolean =>
  error instanceof PlatformError && error.code === code;

const FORBIDDEN_TOKENS = [
  'secret-master-ref',
  'sensitive-arm-detail',
  'INTERNAL_GATE_DETAIL',
  'scoringKeyRef',
  'evidence',
  'lowerBound',
  'bootstrap',
  'preregistration',
  'strata',
  'delta',
  'clinicalSignificance',
  'gate',
];

const assertNoDetailLeak = (body: unknown) => {
  const text = JSON.stringify(body);
  for (const token of FORBIDDEN_TOKENS) {
    assert.equal(text.includes(token), false, `公开响应不得泄漏明细: ${token}`);
  }
};

/* ---------- 路由级公开判词 ---------- */

test('S7c set.runs：真实复验成功输出工程口径与临床支持，剥离内部明细', async () => {
  const authorizeCalls: Array<{ action: PlatformAction }> = [];
  let bodyRead = false;
  const stored = storedGateOf({ delta: 0.05 });
  const result = await handleRoleEvaluationRequest(
    depsOf({
      service: serviceFor(preregRecordOf(0.05)),
      get: () => setRecordOf(),
      runListFor: () => [runRecordOf(JSON.stringify(stored))],
      authorizeCalls,
    }),
    requestOf('GET', ['api', 'role-evaluation', 'sets', 'set-1', 'runs'], {
      onBodyRead: () => { bodyRead = true; },
    }),
  );
  assert.notEqual(result, null);
  assert.equal(result!.status, 200);
  const body = result!.body as { items: Array<Record<string, unknown>> };
  assert.equal(body.items.length, 1);
  const item = body.items[0]!;
  assert.deepEqual(Object.keys(item).sort(), [
    'actor', 'createdAt', 'passRate', 'roleId', 'runId', 'samples',
    'scenarioId', 'setId', 'setRevision', 'verdict',
  ]);
  assert.deepEqual(item.verdict, {
    ok: true,
    samples: 24,
    passRate: 1,
    engineering: '工程净改善待医学统计复核',
    clinicalStatus: '支持',
  });
  assert.deepEqual(authorizeCalls, [{ action: 'evaluation.read' }]);
  assert.equal(bodyRead, false, 'GET 不得读取请求体');
  assertNoDetailLeak(body);
});

test('S7c set.runs：未预登记正 δ（delta=null）时成功公开判词为临床未判定', async () => {
  const stored = storedGateOf({ delta: null });
  const result = await runsRoute(runRecordOf(JSON.stringify(stored)), [], preregRecordOf(null));
  assert.equal(result!.status, 200);
  const item = (result!.body as { items: Array<{ verdict: unknown }> }).items[0]!;
  assert.deepEqual(item.verdict, {
    ok: true,
    samples: 24,
    passRate: 1,
    engineering: '工程净改善待医学统计复核',
    clinicalStatus: '未判定',
  });
  assertNoDetailLeak(result!.body);
});

test('S7c set.runs：落库回执被篡改或失败时经复验只给最小判词，不暴露阻断明细', async () => {
  const tampered = storedGateOf({ delta: 0.05 });
  const gate = tampered.gate as Record<string, unknown>;
  const layers = (gate.strata as { layers: Array<Record<string, unknown>> }).layers;
  (layers[0]!.engineering as Record<string, unknown>).engineeringImprovement = false;
  const result = await runsRoute(runRecordOf(JSON.stringify(tampered)), []);
  assert.equal(result!.status, 200);
  const item = (result!.body as { items: Array<{ verdict: unknown }> }).items[0]!;
  assert.deepEqual(item.verdict, { ok: false, code: 'EVALUATION_EVIDENCE_REQUIRED' });
  assert.deepEqual(Object.keys(item.verdict as object).sort(), ['code', 'ok']);
  assertNoDetailLeak(result!.body);

  const failed = storedGateOf({ delta: 0.05 });
  (failed.gate as Record<string, unknown>).ok = false;
  const failedResult = await runsRoute(runRecordOf(JSON.stringify(failed)), []);
  assert.deepEqual(
    (failedResult!.body as { items: Array<{ verdict: unknown }> }).items[0]!.verdict,
    { ok: false, code: 'EVALUATION_EVIDENCE_REQUIRED' },
  );
});

test('S7c set.runs：损坏闸回执（kind 正确但 gate 结构与顶层 ok/samples/passRate 损坏）不得回退旧 publicVerdict 放行', async () => {
  const stored = storedGateOf({ delta: 0.05 });
  const damaged = JSON.parse(JSON.stringify(stored)) as Record<string, unknown>;
  // DMDBD01：保留闸 kind，破坏 gate 结构并塞入顶层 ok/samples/passRate，诱导回退旧 publicVerdict。
  damaged.ok = true;
  damaged.samples = 12;
  damaged.passRate = 1;
  damaged.gate = { ok: true };
  assert.equal(
    gateVerdictFromJson(JSON.stringify(damaged)),
    undefined,
    '损坏 gate 必须不被识别为评测闸回执',
  );
  const result = await runsRoute(runRecordOf(JSON.stringify(damaged)), []);
  assert.equal(result!.status, 200);
  const verdict = (result!.body as { items: Array<{ verdict: unknown }> }).items[0]!.verdict;
  assert.deepEqual(verdict, { ok: false, code: 'EVALUATION_EVIDENCE_REQUIRED' });
  assertNoDetailLeak(result!.body);
});

test('S10 set.runs：非法 setRevision 与篡改 clinical.code 均回最小判词，合法回执仍为支持', async () => {
  const stored = storedGateOf({ delta: 0.05 });
  const positive = await runsRoute(runRecordOf(JSON.stringify(stored)), []);
  assert.deepEqual(
    (positive!.body as { items: Array<{ verdict: unknown }> }).items[0]!.verdict,
    { ok: true, samples: 24, passRate: 1, engineering: '工程净改善待医学统计复核', clinicalStatus: '支持' },
  );
  const illegalRevision = { ...runRecordOf(JSON.stringify(stored)), setRevision: '1' } as never;
  const illegal = await runsRoute(illegalRevision, []);
  assert.equal(illegal!.status, 200);
  assert.deepEqual(
    (illegal!.body as { items: Array<{ verdict: unknown }> }).items[0]!.verdict,
    { ok: false, code: 'EVALUATION_EVIDENCE_REQUIRED' },
  );
  const tampered = JSON.parse(JSON.stringify(stored)) as { gate: { clinical: Record<string, unknown> } };
  tampered.gate.clinical.code = 'CLINICAL_SIGNIFICANCE_UNDECIDED';
  const rejected = await runsRoute(runRecordOf(JSON.stringify(tampered)), []);
  assert.equal(rejected!.status, 200);
  assert.deepEqual(
    (rejected!.body as { items: Array<{ verdict: unknown }> }).items[0]!.verdict,
    { ok: false, code: 'EVALUATION_EVIDENCE_REQUIRED' },
  );
  assertNoDetailLeak(rejected!.body);
});

test('S11R2 set.runs：簇级真源命中或非空历史缺源时回最小判词，干净真源通过，篡改污染件伪绿拒', async () => {
  const declaration = {
    seenIds: [], knownMasterDigests: [], knownAuthors: ['author-a'],
    noHistory: { seenIds: true, knownMasterDigests: true, knownAuthors: false },
  };
  const sealed = createPreregistration({
    evaluationSet: { setId: 'set-1', cases: SAMPLE_PAIRINGS },
    pairingKeySpec: DEFAULT_PAIRING_KEY_SPEC,
    arms: ARMS,
    strata: { layers: STRATA_LAYERS } as never,
    contaminationDeclaration: declaration,
    primaryMetric: 'first-attempt-pass',
    delta: 0.05,
    stoppingRule: 'single-shot-no-retry',
    power: { target: 0.8 },
    seed: 20261223,
    B: 2000,
    minClusters: 2 as never,
    sensitivityPlan: ['exclude', 'worst-case', 'best-case'],
    ...LOCKS,
    now: '2026-12-22T00:00:00.000Z',
  }).seal();
  const base = gateInputOf({ delta: 0.05 });
  const input: RoleEvaluationGateInput = {
    ...base,
    preregistration: sealed,
    preregistrationId: sealedIdOf(sealed),
    contamination: {
      clusters: [
        { clusterId: 'cluster-x', sampleIds: CASES_X },
        { clusterId: 'cluster-y', sampleIds: CASES_Y },
      ],
      seenIds: [], knownMasterDigests: [], knownAuthors: ['author-a'],
    },
  };
  const hitFacts: ActualContaminationClusterFact[] = [
    { clusterId: 'cluster-x', seenIds: [], masterDigests: [], authors: ['author-a'] },
    { clusterId: 'cluster-y', seenIds: [], masterDigests: [], authors: [] },
  ];
  const cleanFacts: ActualContaminationClusterFact[] = [
    { clusterId: 'cluster-x', seenIds: [], masterDigests: [], authors: [] },
    { clusterId: 'cluster-y', seenIds: [], masterDigests: [], authors: [] },
  ];
  const gateWith = (facts?: readonly ActualContaminationClusterFact[]) => createRoleEvaluationGate({
    bootstrap: pairedClusterBootstrap as unknown as PairedClusterBootstrapPort,
    actualRunFacts: () => runFacts(),
    actualAttempts: () => attemptsOf(),
    actualSafetyGate: () => ({ newCriticalClinicalErrors: 0, oldScenarioDegradation: false }),
    actualScoringReceipts: () => trustedReceiptsOf(),
    actualArmSnapshots: () => trustedSnapshotsOf(),
    ...(facts === undefined ? {} : { actualContaminationClusters: () => facts }),
  });
  const cleanVerdict = gateWith(cleanFacts).run(input);
  assert.equal(cleanVerdict.ok, true);
  const stored = JSON.parse(JSON.stringify(storedVerdictOf(cleanVerdict))) as Record<string, unknown>;
  const snapshot = JSON.parse(canonicalJson({ ...sealed })) as Record<string, unknown>;
  const preregRecord = {
    preregistrationId: sealedIdOf(sealed),
    digest: String((sealed as unknown as { preregistrationDigest: string }).preregistrationDigest),
    setId: 'set-1', roleId: 'dm', scenarioId: 'dvp.produce',
    content: snapshot, registeredAt: '2026-12-22T00:00:00.000Z', createdBy: 'actor-1',
    tenantId: 'tenant-1', projectId: 'proj-1',
  };
  const routeWith = async (
    verdictText: string,
    gate: ReturnType<typeof createRoleEvaluationGate>,
  ) => {
    const service = {
      recheckRunVerdict: (_setId: string, run: RunRecord) => recheckPersistedRunVerdict({
        set: setRecordOf() as never,
        run,
        gate,
        preregistrationGet: (id: string) => (id === preregRecord.preregistrationId ? preregRecord as never : undefined),
      }),
    } as unknown as RoleEvaluationRouteDeps['service'];
    return handleRoleEvaluationRequest(
      depsOf({ service, get: () => setRecordOf(), runListFor: () => [runRecordOf(verdictText)] }),
      requestOf('GET', ['api', 'role-evaluation', 'sets', 'set-1', 'runs']),
    );
  };
  const clean = await routeWith(JSON.stringify(stored), gateWith(cleanFacts));
  assert.equal(clean!.status, 200);
  assert.equal((clean!.body as { items: Array<{ verdict: { ok: boolean } }> }).items[0]!.verdict.ok, true);

  const hit = await routeWith(JSON.stringify(stored), gateWith(hitFacts));
  assert.deepEqual((hit!.body as { items: Array<{ verdict: unknown }> }).items[0]!.verdict,
    { ok: false, code: 'EVALUATION_EVIDENCE_REQUIRED' });
  const missing = await routeWith(JSON.stringify(stored), gateWith());
  assert.deepEqual((missing!.body as { items: Array<{ verdict: unknown }> }).items[0]!.verdict,
    { ok: false, code: 'EVALUATION_EVIDENCE_REQUIRED' });

  const blocked = gateWith(hitFacts).run(input);
  assert.equal(blocked.code, 'CLUSTER_CONTAMINATED_BLOCKED');
  const tampered = JSON.parse(JSON.stringify(storedVerdictOf(blocked))) as Record<string, unknown>;
  const tamperedGate = tampered.gate as Record<string, unknown>;
  tamperedGate.ok = true;
  delete tamperedGate.code;
  tamperedGate.contamination = { blocked: false, blockedClusters: [] };
  tampered.ok = true;
  delete tampered.code;
  tampered.samples = tamperedGate.samples;
  tampered.passRate = tamperedGate.passRate;
  const fakeGreen = await routeWith(JSON.stringify(tampered), gateWith(hitFacts));
  assert.equal(fakeGreen!.status, 200);
  assert.deepEqual((fakeGreen!.body as { items: Array<{ verdict: unknown }> }).items[0]!.verdict,
    { ok: false, code: 'EVALUATION_EVIDENCE_REQUIRED' });
  assertNoDetailLeak(fakeGreen!.body);
});

test('S11R3 set.runs：摘要篡改、坏 kind+伪 ok、受信源改变均回最小判词，合法判词深等', async () => {
  const stored = storedGateOf({ delta: 0.05 });
  const okResult = await runsRoute(runRecordOf(JSON.stringify(stored)), []);
  assert.deepEqual(
    (okResult!.body as { items: Array<{ verdict: unknown }> }).items[0]!.verdict,
    { ok: true, samples: 24, passRate: 1, engineering: '工程净改善待医学统计复核', clinicalStatus: '支持' },
  );
  for (const field of ['scoringBindingsDigest', 'armSnapshotsDigest'] as const) {
    const tampered = JSON.parse(JSON.stringify(stored)) as { gate: Record<string, unknown> };
    tampered.gate[field] = '0'.repeat(64);
    const result = await runsRoute(runRecordOf(JSON.stringify(tampered)), []);
    assert.deepEqual(
      (result!.body as { items: Array<{ verdict: unknown }> }).items[0]!.verdict,
      { ok: false, code: 'EVALUATION_EVIDENCE_REQUIRED' },
    );
    assertNoDetailLeak(result!.body);
  }
  const badKind = JSON.parse(JSON.stringify(stored)) as Record<string, unknown>;
  badKind.kind = 'role-evaluation-gate/v0';
  badKind.ok = true;
  const badKindResult = await runsRoute(runRecordOf(JSON.stringify(badKind)), []);
  assert.deepEqual(
    (badKindResult!.body as { items: Array<{ verdict: unknown }> }).items[0]!.verdict,
    { ok: false, code: 'EVALUATION_EVIDENCE_REQUIRED' },
  );
  const changedGate = recheckGateOf({
    snapshots: trustedSnapshotsOf().map((fact) => fact.armId === 'arm-script'
      ? { ...fact, snapshotDigest: '9'.repeat(64) } : fact),
  });
  const preregRecord = preregRecordOf(0.05);
  const changedService = {
    recheckRunVerdict: (_setId: string, run: RunRecord) => recheckPersistedRunVerdict({
      set: setRecordOf() as never,
      run,
      gate: changedGate,
      preregistrationGet: (id: string) => (id === preregRecord.preregistrationId ? preregRecord as never : undefined),
    }),
  } as unknown as RoleEvaluationRouteDeps['service'];
  const changed = await handleRoleEvaluationRequest(
    depsOf({ service: changedService, get: () => setRecordOf(), runListFor: () => [runRecordOf(JSON.stringify(stored))] }),
    requestOf('GET', ['api', 'role-evaluation', 'sets', 'set-1', 'runs']),
  );
  assert.deepEqual(
    (changed!.body as { items: Array<{ verdict: unknown }> }).items[0]!.verdict,
    { ok: false, code: 'EVALUATION_EVIDENCE_REQUIRED' },
  );
});

test('S7c set.runs：评测集不存在显式拒绝，不静默返回空列表', async () => {
  await assert.rejects(
    handleRoleEvaluationRequest(
      depsOf({ get: () => undefined }),
      requestOf('GET', ['api', 'role-evaluation', 'sets', 'missing', 'runs']),
    ),
    isCode('ROLE_EVALUATION_SET_NOT_FOUND'),
  );
});

test('S7c verdict.latest：query 规整、null 归一与 evaluation.read 鉴权', async () => {
  const calls: unknown[] = [];
  const latest = { ok: true, samples: 3, passRate: 1 } as never;
  let verdictValue: unknown = latest;
  const service = {
    latestVerdict: (roleId: string, scenarioId: string) => {
      calls.push({ roleId, scenarioId });
      return verdictValue;
    },
  } as unknown as RoleEvaluationRouteDeps['service'];
  const authorizeCalls: Array<{ action: PlatformAction }> = [];
  const deps = depsOf({ service, authorizeCalls });

  const found = await handleRoleEvaluationRequest(
    deps,
    requestOf('GET', ['api', 'role-evaluation', 'verdicts'], {
      query: { roleId: 'dm', scenarioId: 'dvp.produce' },
    }),
  );
  assert.deepEqual(found, { status: 200, body: { verdict: latest } });
  assert.deepEqual(calls, [{ roleId: 'dm', scenarioId: 'dvp.produce' }]);

  verdictValue = undefined;
  const empty = await handleRoleEvaluationRequest(
    deps,
    requestOf('GET', ['api', 'role-evaluation', 'verdicts'], { query: { roleId: '', scenarioId: '  ' } }),
  );
  assert.deepEqual(empty, { status: 200, body: { verdict: null } });
  assert.deepEqual(calls[1], { roleId: '', scenarioId: '  ' });
  assert.deepEqual(authorizeCalls, [{ action: 'evaluation.read' }, { action: 'evaluation.read' }]);
});

test('S7c promotion-gate：按 query 透传服务结论并受 evaluation.read 鉴权', async () => {
  const calls: unknown[] = [];
  const gateBody = { ok: true, roleId: 'dm', scenarioId: 'dvp.produce' } as never;
  const service = {
    promotionGate: (roleId: string, scenarioId: string) => {
      calls.push({ roleId, scenarioId });
      return gateBody;
    },
  } as unknown as RoleEvaluationRouteDeps['service'];
  const authorizeCalls: Array<{ action: PlatformAction }> = [];
  const result = await handleRoleEvaluationRequest(
    depsOf({ service, authorizeCalls }),
    requestOf('GET', ['api', 'role-evaluation', 'promotion-gate'], {
      query: { roleId: 'dm', scenarioId: 'dvp.produce' },
    }),
  );
  assert.deepEqual(result, { status: 200, body: gateBody });
  assert.deepEqual(calls, [{ roleId: 'dm', scenarioId: 'dvp.produce' }]);
  assert.deepEqual(authorizeCalls, [{ action: 'evaluation.read' }]);
});

test('S7c set.evaluate：关态透传 gateInput/scope，开态校验 gate、租户与预登记资源域授权', async () => {
  const previous = process.env.EVAL_PREREG_V1;
  try {
    delete process.env.EVAL_PREREG_V1;
    const calls: unknown[] = [];
    const verdict = { ok: true, samples: 12, passRate: 1, engineering: '工程净改善待医学统计复核', clinicalStatus: '支持' };
    const service = {
      evaluate: (...args: unknown[]) => {
        calls.push(args);
        return verdict;
      },
    } as unknown as RoleEvaluationRouteDeps['service'];
    const authorizeCalls: Array<{ action: PlatformAction; resource?: ResourceScope }> = [];
    const transactions: Principal[] = [];
    const runs = [{ sampleId: 'cx01', armId: 'arm-collab', passed: true }] as never;
    const bodyRead: boolean[] = [];
    const off = await handleRoleEvaluationRequest(
      depsOf({ service, authorizeCalls, transactions }),
      requestOf('POST', ['api', 'role-evaluation', 'sets', 'set-1', 'evaluate'], {
        body: { runs },
        onBodyRead: () => bodyRead.push(true),
      }),
    );
    assert.deepEqual(off, { status: 200, body: verdict });
    assert.deepEqual(calls[0], ['set-1', runs, 'actor-1', undefined, undefined]);
    assert.deepEqual(authorizeCalls, [{ action: 'evaluation.manage' }]);
    assert.equal(transactions.length, 1);
    assert.equal(bodyRead.length, 1);

    // 开态：gate 形状非法 → 显式入参拒绝，不触达服务。
    process.env.EVAL_PREREG_V1 = '1';
    await assert.rejects(
      handleRoleEvaluationRequest(
        depsOf({ service }),
        requestOf('POST', ['api', 'role-evaluation', 'sets', 'set-1', 'evaluate'], {
          body: { runs, gate: ['not-object'] },
        }),
      ),
      isCode('ROLE_EVALUATION_INPUT_INVALID'),
    );
    // 开态：主体缺合法租户 → 显式范围拒绝。
    await assert.rejects(
      handleRoleEvaluationRequest(
        depsOf({ service }),
        requestOf('POST', ['api', 'role-evaluation', 'sets', 'set-1', 'evaluate'], {
          body: { runs, gate: { preregistrationId: 'prereg-verdict-1' } },
          principal: principalOf(undefined),
        }),
      ),
      isCode('ROLE_EVALUATION_SCOPE_ACCESS_DENIED'),
    );
    // 开态：预登记留档绑定租户/项目 → 资源域授权并传 scope。
    calls.length = 0;
    authorizeCalls.length = 0;
    const prereg = {
      get: (id: string) => {
        assert.equal(id, 'prereg-verdict-1');
        return { tenantId: 'tenant-1', projectId: 'proj-9' };
      },
    } as never;
    const gate = { preregistrationId: 'prereg-verdict-1' };
    const on = await handleRoleEvaluationRequest(
      depsOf({ service, authorizeCalls, preregistrations: prereg }),
      requestOf('POST', ['api', 'role-evaluation', 'sets', 'set-1', 'evaluate'], {
        body: { runs, gate },
      }),
    );
    assert.deepEqual(on, { status: 200, body: verdict });
    assert.deepEqual(authorizeCalls, [
      { action: 'evaluation.manage' },
      { action: 'evaluation.manage', resource: { projectId: 'proj-9', orgId: 'tenant-1' } },
    ]);
    assert.deepEqual(calls[0], ['set-1', runs, 'actor-1', gate, { tenantId: 'tenant-1', projectId: 'proj-9' }]);
    // 开态：留档缺绑定（历史行）不在此授权，scope 交回服务层拒绝留审计。
    calls.length = 0;
    authorizeCalls.length = 0;
    const legacyPrereg = { get: () => ({ tenantId: '', projectId: '' }) } as never;
    await handleRoleEvaluationRequest(
      depsOf({ service, authorizeCalls, preregistrations: legacyPrereg }),
      requestOf('POST', ['api', 'role-evaluation', 'sets', 'set-1', 'evaluate'], {
        body: { runs, gate },
      }),
    );
    assert.deepEqual(authorizeCalls, [{ action: 'evaluation.manage' }]);
    assert.deepEqual(calls[0], ['set-1', runs, 'actor-1', gate, undefined]);
  } finally {
    if (previous === undefined) delete process.env.EVAL_PREREG_V1;
    else process.env.EVAL_PREREG_V1 = previous;
  }
});

test('S7c 路由统一契约：先鉴权后读体、授权拒绝原样抛出、非角色评测路由返回 null、非对象请求体显式拒绝', async () => {
  let bodyRead = false;
  let serviceCalled = false;
  const service = {
    evaluate: () => {
      serviceCalled = true;
      return { ok: true };
    },
  } as unknown as RoleEvaluationRouteDeps['service'];
  const denied = new AuthorizationError('ROLE_EVALUATION_FORBIDDEN', '主体无权访问角色评测');
  const authorizeCalls: Array<{ action: PlatformAction }> = [];
  await assert.rejects(
    handleRoleEvaluationRequest(
      depsOf({
        service,
        authorizeCalls,
        authorize: (_principal, action) => {
          authorizeCalls.push({ action });
          throw denied;
        },
      }),
      requestOf('POST', ['api', 'role-evaluation', 'sets', 'set-1', 'evaluate'], {
        body: { runs: [] },
        onBodyRead: () => { bodyRead = true; },
      }),
    ),
    (error: unknown) => error === denied,
  );
  assert.deepEqual(authorizeCalls, [{ action: 'evaluation.manage' }]);
  assert.equal(bodyRead, false, '授权拒绝前不得读取请求体');
  assert.equal(serviceCalled, false);

  const unmatchedAuth: Array<{ action: PlatformAction }> = [];
  const unmatched = await handleRoleEvaluationRequest(
    depsOf({ authorizeCalls: unmatchedAuth }),
    requestOf('GET', ['api', 'role-evaluation', 'unknown']),
  );
  assert.equal(unmatched, null);
  assert.deepEqual(unmatchedAuth, [], '未匹配路由不得触发鉴权');

  await assert.rejects(
    handleRoleEvaluationRequest(
      depsOf({ service }),
      requestOf('POST', ['api', 'role-evaluation', 'sets', 'set-1', 'evaluate'], { body: ['not-object'] }),
    ),
    isCode('ROLE_EVALUATION_INPUT_INVALID'),
  );
  assert.equal(serviceCalled, false, '非对象请求体不得触达服务层');
});

test('S11 set.runs：删标记闸回执按旧记录处理（关态旧口径、开态拒），顶层闸字段损坏不识别为闸回执', async () => {
  for (const field of ['ok', 'samples', 'passRate'] as const) {
    const malformed = storedGateOf({ delta: 0.05 });
    malformed[field] = field === 'ok' ? 'true' : '24';
    assert.equal(gateVerdictFromJson(JSON.stringify(malformed)), undefined, `顶层 ${field} 类型损坏须拒绝`);
    const result = await runsRoute(runRecordOf(JSON.stringify(malformed)), []);
    assert.deepEqual(
      (result!.body as { items: Array<{ verdict: unknown }> }).items[0]!.verdict,
      { ok: false, code: 'EVALUATION_EVIDENCE_REQUIRED' },
    );
  }
  const stripped = storedGateOf({ delta: 0.05 });
  delete stripped.kind;
  delete stripped.gate;
  const previous = process.env.EVAL_PREREG_V1;
  try {
    delete process.env.EVAL_PREREG_V1;
    const off = await runsRoute(runRecordOf(JSON.stringify(stripped)), []);
    assert.deepEqual(
      (off!.body as { items: Array<{ verdict: unknown }> }).items[0]!.verdict,
      { ok: true, samples: 24, passRate: 1 },
    );
    process.env.EVAL_PREREG_V1 = '1';
    const on = await runsRoute(runRecordOf(JSON.stringify(stripped)), []);
    assert.deepEqual(
      (on!.body as { items: Array<{ verdict: unknown }> }).items[0]!.verdict,
      { ok: false, code: 'EVALUATION_EVIDENCE_REQUIRED' },
    );
  } finally {
    if (previous === undefined) delete process.env.EVAL_PREREG_V1;
    else process.env.EVAL_PREREG_V1 = previous;
  }
});

test('S11 预登记保存路由：空污染源未声明无历史被拒，真空 noHistory=true 通过', async () => {
  const base = {
    setId: 'set-1', roleId: 'dm', scenarioId: 'dvp.produce', projectId: 'proj-1',
    evaluationSet: { setId: 'set-1', cases: SAMPLE_PAIRINGS },
    pairingKeySpec: DEFAULT_PAIRING_KEY_SPEC,
    arms: ARMS,
    strata: { layers: STRATA_LAYERS },
    primaryMetric: 'first-attempt-pass',
    delta: 0.05,
    stoppingRule: 'single-shot-no-retry',
    power: { target: 0.8 },
    seed: 20261223,
    B: 2000,
    minClusters: 2,
    sensitivityPlan: ['exclude', 'worst-case', 'best-case'],
    ...LOCKS,
    now: '2026-12-22T00:00:00.000Z',
  };
  const preregPort = {
    register: (body: Record<string, unknown>) => createPreregistration(body as never).seal(),
  } as never;
  const post = (body: unknown) => handleRoleEvaluationRequest(
    depsOf({ service: {} as never, preregistrations: preregPort }),
    requestOf('POST', ['api', 'role-evaluation', 'preregistrations'], { body }),
  );
  for (const declaration of [
    { seenIds: [], knownMasterDigests: [], knownAuthors: [] },
    {
      seenIds: [], knownMasterDigests: [], knownAuthors: [],
      noHistory: { seenIds: false, knownMasterDigests: false, knownAuthors: false },
    },
  ]) {
    await assert.rejects(post({ ...base, contaminationDeclaration: declaration }), isCode('PREREGISTRATION_INVALID'));
  }
  const created = await post({ ...base, contaminationDeclaration: declarationOf() });
  assert.equal(created!.status, 201);
});
