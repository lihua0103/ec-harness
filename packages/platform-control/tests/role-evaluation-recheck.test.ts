/** S8 持久读取统一权威复验（非 PG）：真实评测闸纯内存，验证结构校验必要非充分、
 *  回查 sealed 预登记摘要/δ/B/seed/α/层、受信首试 attempt 完整与重试不替换、现行安全闸与复算结果。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canonicalJson, computePreregistrationDigest, createPreregistration, DEFAULT_PAIRING_KEY_SPEC,
} from '../src/training/preregistration.js';
import { createRoleEvaluationService } from '../src/training/role-evaluation-service.js';
import {
  createRoleEvaluationGate,
  storedVerdictOf,
  type ActualArmSnapshotFact,
  type ActualAttemptFact,
  type ActualAttemptsPort,
  type ActualContaminationClusterFact,
  type ActualContaminationClustersPort,
  type ActualScoringReceiptFact,
  type ActualSafetyGatePort,
  type PairedClusterBootstrapPort,
  type RoleEvaluationGateInput,
} from '../src/training/role-evaluation-gate.js';
import { recheckPersistedRunVerdict } from '../src/training/role-evaluation-recheck.js';
import type { RoleEvaluationRunRecord, RoleEvaluationSetRecord } from '../src/training/role-evaluation-store.js';

const CASES_X = Array.from({ length: 10 }, (_, i) => `cx${String(i + 1).padStart(2, '0')}`);
const CASES_Y = Array.from({ length: 10 }, (_, i) => `cy${String(i + 1).padStart(2, '0')}`);
const CASE_IDS = [...CASES_X, ...CASES_Y];
const pairingLockOf = (caseId: string) => ({
  sourceFamilyId: 'family-recheck-1',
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
const receiptRunIdOf = (caseId: string, armId: string) => `run-${caseId}-${armId}`;
const ALL_RUN_IDS = CASE_IDS.flatMap((caseId) => ARMS.map((arm) => receiptRunIdOf(caseId, arm.armId)));
const STRATA_LAYERS = [
  { layer: 'sheet:alpha', caseIds: [...CASES_X.slice(0, 5), ...CASES_Y.slice(0, 5)] },
  { layer: 'sheet:beta', caseIds: [...CASES_X.slice(5), ...CASES_Y.slice(5)] },
];
const LOCKS = {
  lockedData: 'data-recheck-v1',
  lockedApp: 'app-recheck-v1',
  lockedBudget: 'budget-recheck-v1',
  lockedModelPolicy: 'model-recheck-v1',
  lockedKnowledgeVersion: 'knowledge-recheck-v1',
  lockedRoleVersions: [{ roleId: 'dm', version: '2' }],
};
const declarationOf = () => ({
  seenIds: [],
  knownMasterDigests: [],
  knownAuthors: [],
  noHistory: { seenIds: true, knownMasterDigests: true, knownAuthors: true },
});

const sealedOf = (delta: number | null = 0.05) => createPreregistration({
  evaluationSet: { setId: 'set-recheck-1', cases: SAMPLE_PAIRINGS },
  pairingKeySpec: DEFAULT_PAIRING_KEY_SPEC,
  arms: ARMS,
  strata: { layers: STRATA_LAYERS },
  contaminationDeclaration: declarationOf(),
  primaryMetric: 'first-attempt-pass',
  delta,
  stoppingRule: 'single-shot-no-retry',
  power: { target: 0.8 },
  seed: 20261223,
  B: 2000,
  minClusters: 2,
  sensitivityPlan: ['exclude', 'worst-case', 'best-case'],
  ...LOCKS,
  now: '2026-12-22T00:00:00.000Z',
}).seal();

const sealedIdOf = (sealed: unknown): string =>
  String((sealed as { preregistrationId: string }).preregistrationId);
const sealedDigestOf = (sealed: unknown): string =>
  String((sealed as { preregistrationDigest: string }).preregistrationDigest);

const attemptsOf = (overrides: { dropFirst?: string; failFirst?: string } = {}): ActualAttemptFact[] => {
  const attempts: ActualAttemptFact[] = [];
  for (const caseId of CASE_IDS) {
    const clusterId = caseId.startsWith('cx') ? 'cluster-x' : 'cluster-y';
    for (const arm of ARMS) {
      if (overrides.dropFirst === `${caseId}/${arm.armId}`) {
        attempts.push({
          ...pairingLockOf(caseId), caseId, armId: arm.armId, clusterId, attempt: 2,
          runId: receiptRunIdOf(caseId, arm.armId), outcome: 'COMPLETE', passed: true,
        });
        continue;
      }
      const fail = overrides.failFirst === `${caseId}/${arm.armId}`;
      attempts.push({
        ...pairingLockOf(caseId), caseId, armId: arm.armId, clusterId, attempt: 1,
        runId: receiptRunIdOf(caseId, arm.armId), outcome: fail ? 'FAILED' : 'COMPLETE', passed: !fail,
      });
    }
  }
  return attempts;
};

const gateInputOf = (delta: number | null = 0.05): RoleEvaluationGateInput => {
  const sealed = sealedOf(delta);
  return {
    preregistration: sealed,
    preregistrationId: sealedIdOf(sealed),
    preregistrationBinding: { tenantId: 'tenant-1', projectId: 'proj-1' },
    actual: {
      runIds: ALL_RUN_IDS,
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
      armId: arm.armId, kind: arm.kind, snapshotDigest: SNAPSHOT_DIGESTS[arm.armId]!,
    })),
    attempts: attemptsOf(),
    contamination: {
      clusters: [
        { clusterId: 'cluster-x', sampleIds: CASES_X },
        { clusterId: 'cluster-y', sampleIds: CASES_Y },
      ],
      seenIds: [], knownMasterDigests: [], knownAuthors: [],
    },
    safetyGate: { newCriticalClinicalErrors: 0, oldScenarioDegradation: false },
  };
};

/** 确定性伪 bootstrap：只按输入簇数/配对与预登记 seed/B/alpha 回报，便于核复算一致性。 */
const fakeBootstrap = (input: {
  pairs: readonly { clusterId: string }[];
  seed: number;
  B?: number;
  alpha?: number;
}) => ({
  status: 'OK',
  code: null,
  blocked: false,
  lowerBound: 0.2,
  ci: [0.2, null],
  clusterCount: new Set(input.pairs.map((pair) => pair.clusterId)).size,
  pairCount: input.pairs.length,
  icc: null,
  meanDifference: 0.2,
  params: {
    seed: input.seed, B: input.B ?? 2000, alpha: input.alpha ?? 0.05,
    prng: 'test', implementationVersion: 'test',
  },
});

/** S11R3：受信评分回执/三臂快照的独立固定事实（与待测请求分离，不从输入生成预期）。 */
const trustedScoringReceiptsOf = (): ActualScoringReceiptFact[] =>
  CASE_IDS.flatMap((sampleId) => ARMS.map((arm) => ({
    receiptId: `rc-${sampleId}-${arm.armId}`,
    sampleId,
    armId: arm.armId,
    runId: receiptRunIdOf(sampleId, arm.armId),
  })));

const trustedArmSnapshotsOf = (): ActualArmSnapshotFact[] =>
  ARMS.map((arm) => ({ armId: arm.armId, kind: arm.kind, snapshotDigest: SNAPSHOT_DIGESTS[arm.armId]! }));

const makeGate = (options: {
  attempts?: ActualAttemptFact[];
  withAttempts?: boolean;
  withSafety?: boolean;
  safetyGate?: { newCriticalClinicalErrors: number; oldScenarioDegradation: boolean } | null;
  contaminationClusters?: readonly ActualContaminationClusterFact[] | null;
  scoringReceipts?: readonly ActualScoringReceiptFact[] | null;
  armSnapshots?: readonly ActualArmSnapshotFact[] | null;
} = {}) => createRoleEvaluationGate({
  bootstrap: fakeBootstrap as unknown as PairedClusterBootstrapPort,
  actualRunFacts: (runId: string) => ({
    runId, createdAt: '2026-12-22T01:00:00.000Z', tenantId: 'tenant-1', projectId: 'proj-1',
  }),
  ...(options.withAttempts === false ? {} : {
    actualAttempts: (() => options.attempts ?? attemptsOf()) as ActualAttemptsPort,
  }),
  ...(options.withSafety === false ? {} : {
    actualSafetyGate: (() => (options.safetyGate === undefined
      ? { newCriticalClinicalErrors: 0, oldScenarioDegradation: false }
      : options.safetyGate === null ? undefined : options.safetyGate)) as ActualSafetyGatePort,
  }),
  ...(options.contaminationClusters === undefined || options.contaminationClusters === null ? {} : {
    actualContaminationClusters: (() => options.contaminationClusters) as unknown as ActualContaminationClustersPort,
  }),
  ...(options.scoringReceipts === null ? {} : {
    actualScoringReceipts: () => options.scoringReceipts ?? trustedScoringReceiptsOf(),
  }),
  ...(options.armSnapshots === null ? {} : {
    actualArmSnapshots: () => options.armSnapshots ?? trustedArmSnapshotsOf(),
  }),
});

const storedOf = (delta: number | null = 0.05, options: Parameters<typeof makeGate>[0] = {}) => {
  const verdict = makeGate(options).run(gateInputOf(delta));
  assert.equal(verdict.ok, true, '夹具闸结论应成功');
  return JSON.parse(JSON.stringify(storedVerdictOf(verdict))) as Record<string, unknown> & {
    gate: Record<string, unknown>;
  };
};

const recordOf = (delta: number | null = 0.05, mutate?: (record: Record<string, unknown>) => void) => {
  const sealed = sealedOf(delta);
  const snapshot = JSON.parse(canonicalJson({ ...sealed })) as Record<string, unknown>;
  const record: Record<string, unknown> = {
    preregistrationId: sealedIdOf(sealed),
    digest: sealedDigestOf(sealed),
    setId: 'set-recheck-1',
    roleId: 'dm',
    scenarioId: 'scenario-s1',
    content: snapshot,
    registeredAt: '2026-12-22T00:00:00.000Z',
    createdBy: 'actor-1',
    tenantId: 'tenant-1',
    projectId: 'proj-1',
  };
  mutate?.(record);
  return record;
};

const setOf = (): RoleEvaluationSetRecord => ({
  setId: 'set-recheck-1', roleId: 'dm', scenarioId: 'scenario-s1', revision: 1, state: 'LOCKED',
  entries: { cases: [], holdoutCaseIds: [] },
} as unknown as RoleEvaluationSetRecord);

const runOf = (verdictText: string): RoleEvaluationRunRecord => ({
  runId: 'run-1', setId: 'set-recheck-1', setRevision: 1, roleId: 'dm', scenarioId: 'scenario-s1',
  samples: 20, passRate: 1, verdict: verdictText, actor: 'actor-1', createdAt: '2026-12-22T01:00:00.000Z',
} as unknown as RoleEvaluationRunRecord);

const recheck = (
  stored: unknown,
  record: Record<string, unknown> | undefined,
  gate: ReturnType<typeof createRoleEvaluationGate> | undefined = makeGate(),
) => recheckPersistedRunVerdict({
  set: setOf(),
  run: runOf(JSON.stringify(stored)),
  ...(gate === undefined ? {} : { gate }),
  preregistrationGet: () => (record === undefined ? undefined : record as never),
});

const MINIMAL = { ok: false, code: 'EVALUATION_EVIDENCE_REQUIRED' };

test('S8 正向：合法闸回执回查 sealed 留档/受信首试/现行安全闸并复算，支持与未判定分开', () => {
  const supported = recheck(storedOf(0.05), recordOf(0.05));
  assert.deepEqual(supported, {
    ok: true, samples: 20, passRate: 1,
    engineering: '工程净改善待医学统计复核', clinicalStatus: '支持',
  });
  const undecided = recheck(storedOf(null), recordOf(null));
  assert.deepEqual(undecided, {
    ok: true, samples: 20, passRate: 1,
    engineering: '工程净改善待医学统计复核', clinicalStatus: '未判定',
  });
});

test('S8 损坏闸/开关开旧口径：最小拒绝，不回退旧 publicVerdict；关态仅合法旧记录可回退', () => {
  const stored = storedOf(0.05);
  const damaged = JSON.parse(JSON.stringify(stored)) as Record<string, unknown>;
  damaged.ok = true;
  damaged.samples = 12;
  damaged.passRate = 1;
  damaged.gate = { ok: true };
  assert.deepEqual(recheck(damaged, recordOf(0.05)), MINIMAL);
  assert.deepEqual(recheck({ kind: 'role-evaluation-gate/v1' }, recordOf(0.05)), MINIMAL);
  assert.deepEqual(recheck('not-json', recordOf(0.05)), MINIMAL);

  const previous = process.env.EVAL_PREREG_V1;
  try {
    delete process.env.EVAL_PREREG_V1;
    assert.deepEqual(recheck({ ok: true, samples: 5, passRate: 1 }, recordOf(0.05)), {
      ok: true, samples: 5, passRate: 1,
    });
    process.env.EVAL_PREREG_V1 = '1';
    assert.deepEqual(recheck({ ok: true, samples: 5, passRate: 1 }, recordOf(0.05)), MINIMAL);
  } finally {
    if (previous === undefined) delete process.env.EVAL_PREREG_V1;
    else process.env.EVAL_PREREG_V1 = previous;
  }
});

test('S8 缺依赖/缺绑定/旧缺 id 记录/摘要不符：一律最小拒绝，不回落结构通过', () => {
  const stored = storedOf(0.05);
  assert.deepEqual(recheckPersistedRunVerdict({
    set: setOf(),
    run: runOf(JSON.stringify(stored)),
    preregistrationGet: () => recordOf(0.05) as never,
  }), MINIMAL);
  assert.deepEqual(recheck(stored, recordOf(0.05), { run: () => { throw new Error('unused'); } } as never), MINIMAL);
  assert.deepEqual(recheck(stored, undefined), MINIMAL);
  assert.deepEqual(recheck(stored, recordOf(0.05, (r) => { r.tenantId = 'tenant-other'; })), MINIMAL);
  assert.deepEqual(recheck(stored, recordOf(0.05, (r) => { r.setId = 'set-other'; })), MINIMAL);
  assert.deepEqual(recheck(stored, recordOf(null)), MINIMAL);
  const legacyGate = JSON.parse(JSON.stringify(stored)) as { gate: Record<string, unknown> };
  delete legacyGate.gate.preregistrationId;
  assert.deepEqual(recheck(legacyGate, recordOf(0.05)), MINIMAL);
  const tamperedContent = recordOf(0.05, (r) => {
    const content = r.content as Record<string, unknown>;
    content.seed = 1;
  });
  assert.deepEqual(recheck(stored, tamperedContent), MINIMAL);
  // 结构必要非充分：结构自相矛盾即使依赖齐全也拒绝。
  const structural = JSON.parse(JSON.stringify(stored)) as { gate: { clinical: Record<string, unknown> } };
  structural.gate.clinical.lowerBound = 0.99;
  assert.deepEqual(recheck(structural, recordOf(0.05)), MINIMAL);
});

test('S8 存储参数/δ/层被篡改或受信来源变化：按 authority 复算拒绝', () => {
  const stored = storedOf(0.05);
  const seedTampered = JSON.parse(JSON.stringify(stored)) as {
    gate: { bootstrap: { params: Record<string, unknown> }; strata: { layers: Array<{ bootstrap: { params: Record<string, unknown> } }> } };
  };
  seedTampered.gate.bootstrap.params.seed = 1;
  for (const layer of seedTampered.gate.strata.layers) layer.bootstrap.params.seed = 1;
  assert.deepEqual(recheck(seedTampered, recordOf(0.05)), MINIMAL);
  const alphaTampered = JSON.parse(JSON.stringify(stored)) as typeof seedTampered;
  alphaTampered.gate.bootstrap.params.alpha = 0.1;
  for (const layer of alphaTampered.gate.strata.layers) layer.bootstrap.params.alpha = 0.1;
  assert.deepEqual(recheck(alphaTampered, recordOf(0.05)), MINIMAL);
  // 受信 attempt 缺首试（仅 attempt 2 成功）→ 拒，不顶替主表。
  assert.deepEqual(recheck(stored, recordOf(0.05), makeGate({ attempts: attemptsOf({ dropFirst: 'cx01/arm-collab' }) })), MINIMAL);
  // 受信首试失败而存储仍称成功 → 复算 passRate/下界不一致拒。
  assert.deepEqual(recheck(stored, recordOf(0.05), makeGate({ attempts: attemptsOf({ failFirst: 'cx01/arm-collab' }) })), MINIMAL);
  // 现行安全闸未过 → 拒（不采信存储中旧结果）。
  assert.deepEqual(
    recheck(stored, recordOf(0.05), makeGate({ safetyGate: { newCriticalClinicalErrors: 1, oldScenarioDegradation: false } })),
    MINIMAL,
  );
  // 缺受信 attempt/安全闸端口 → 不回落结构通过。
  assert.deepEqual(recheck(stored, recordOf(0.05), makeGate({ withAttempts: false })), MINIMAL);
  assert.deepEqual(recheck(stored, recordOf(0.05), makeGate({ withSafety: false })), MINIMAL);
});

test('S10 非法 setRevision（非数/非整数/不匹配/缺失）一律最小拒绝', () => {
  const stored = storedOf(0.05);
  const record = recordOf(0.05);
  for (const bad of ['1', 1.5, 2, null, undefined] as unknown[]) {
    const run = { ...runOf(JSON.stringify(stored)), setRevision: bad } as never;
    assert.deepEqual(recheckPersistedRunVerdict({
      set: setOf(), run, gate: makeGate(), preregistrationGet: () => record as never,
    }), MINIMAL);
  }
  // 正向对照：合法 setRevision 仍放行。
  assert.equal(recheck(stored, record).ok, true);
});

test('S10 总体/分层 clinical.code 与 reason 被篡改即按复算拒绝', () => {
  const stored = storedOf(0.05);
  type GateShape = {
    gate: { clinical: Record<string, unknown>; strata: { layers: Array<{ clinical: Record<string, unknown> }> } };
  };
  const overall = JSON.parse(JSON.stringify(stored)) as GateShape;
  overall.gate.clinical.code = 'CLINICAL_SIGNIFICANCE_UNDECIDED';
  assert.deepEqual(recheck(overall, recordOf(0.05)), MINIMAL);
  const reason = JSON.parse(JSON.stringify(stored)) as GateShape;
  reason.gate.clinical.reason = '篡改后的临床理由';
  assert.deepEqual(recheck(reason, recordOf(0.05)), MINIMAL);
  const layer = JSON.parse(JSON.stringify(stored)) as GateShape;
  layer.gate.strata.layers[0]!.clinical.code = 'CLINICAL_SIGNIFICANCE_UNDECIDED';
  assert.deepEqual(recheck(layer, recordOf(0.05)), MINIMAL);
  const layerReason = JSON.parse(JSON.stringify(stored)) as GateShape;
  layerReason.gate.strata.layers[1]!.clinical.reason = '篡改后的分层理由';
  assert.deepEqual(recheck(layerReason, recordOf(0.05)), MINIMAL);
});

test('S10 污染阻断失败回执改 ok/删 code/置 blocked=false 不得伪绿', () => {
  const base = gateInputOf(0.05);
  const sealed = createPreregistration({
    evaluationSet: { setId: 'set-recheck-1', cases: SAMPLE_PAIRINGS },
    pairingKeySpec: DEFAULT_PAIRING_KEY_SPEC,
    arms: ARMS,
    strata: { layers: STRATA_LAYERS },
    contaminationDeclaration: {
      seenIds: ['cx01'], knownMasterDigests: [], knownAuthors: [],
      noHistory: { seenIds: false, knownMasterDigests: true, knownAuthors: true },
    },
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
  }).seal();
  const verdict = makeGate().run({
    ...base,
    preregistration: sealed,
    preregistrationId: sealedIdOf(sealed),
    contamination: { ...base.contamination, seenIds: ['cx01'] } as never,
  });
  assert.equal(verdict.ok, false, '污染命中应阻断');
  assert.equal(verdict.code, 'CLUSTER_CONTAMINATED_BLOCKED');
  const failed = JSON.parse(JSON.stringify(storedVerdictOf(verdict))) as {
    ok: boolean; code?: string; samples: unknown; passRate: unknown;
    gate: Record<string, unknown>;
  };
  const gate = failed.gate as Record<string, unknown>;
  gate.ok = true;
  delete gate.code;
  gate.contamination = { blocked: false, blockedClusters: [] };
  failed.ok = true;
  delete failed.code;
  failed.samples = gate.samples;
  failed.passRate = gate.passRate;
  const snapshot = JSON.parse(canonicalJson({ ...sealed })) as Record<string, unknown>;
  const record = {
    preregistrationId: sealedIdOf(sealed), digest: sealedDigestOf(sealed),
    setId: 'set-recheck-1', roleId: 'dm', scenarioId: 'scenario-s1',
    content: snapshot, registeredAt: '2026-12-22T00:00:00.000Z', createdBy: 'actor-1',
    tenantId: 'tenant-1', projectId: 'proj-1',
  };
  assert.deepEqual(recheck(failed, record), MINIMAL);
});

const preregInputOf = (declaration: unknown) => ({
  evaluationSet: { setId: 'set-recheck-1', cases: SAMPLE_PAIRINGS },
  pairingKeySpec: DEFAULT_PAIRING_KEY_SPEC,
  arms: ARMS,
  strata: { layers: STRATA_LAYERS },
  contaminationDeclaration: declaration,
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
});

const hasErrorCode = (code: string) => (error: unknown): boolean =>
  error instanceof Error && (error as { code?: unknown }).code === code;

const BAD_DECLARATIONS: readonly unknown[] = [
  // 三源为空但缺 noHistory 键。
  { seenIds: [], knownMasterDigests: [], knownAuthors: [] },
  // 三源为空且 noHistory 显式为 false。
  {
    seenIds: [], knownMasterDigests: [], knownAuthors: [],
    noHistory: { seenIds: false, knownMasterDigests: false, knownAuthors: false },
  },
];

/** 以既有 sealed 内容为底，替换污染声明并重算摘要/ID，构造仅声明非法的已封存预登记。 */
const rehashedPreregOf = (declaration: unknown) => {
  const sealed = sealedOf(0.05);
  const snapshot = JSON.parse(canonicalJson({ ...sealed })) as Record<string, unknown>;
  snapshot.contaminationDeclaration = declaration;
  snapshot.sealed = true;
  const digest = computePreregistrationDigest(snapshot);
  const id = `prereg-${digest.slice(0, 16)}`;
  snapshot.preregistrationDigest = digest;
  snapshot.preregistrationId = id;
  return { id, digest, snapshot };
};

test('S11 三源空源缺 noHistory 或 noHistory=false：保存、首判与重算均拒；真空声明(noHistory=true)通过', () => {
  // 保存反例：createPreregistration 封存前即拒 PREREGISTRATION_INVALID。
  for (const declaration of BAD_DECLARATIONS) {
    assert.throws(
      () => createPreregistration(preregInputOf(declaration) as never),
      hasErrorCode('PREREGISTRATION_INVALID'),
    );
  }
  // 合法真空声明通过，且重算摘要与封存摘要同值（构造链自洽）。
  const legal = rehashedPreregOf(declarationOf());
  assert.equal(legal.digest, sealedDigestOf(sealedOf(0.05)));
  assert.equal(legal.id, sealedIdOf(sealedOf(0.05)));
  const legalStored = storedOf(0.05);
  ((legalStored.gate as Record<string, unknown>).preregistrationDigest) = legal.digest;
  assert.equal(recheck(legalStored, {
    preregistrationId: legal.id, digest: legal.digest,
    setId: 'set-recheck-1', roleId: 'dm', scenarioId: 'scenario-s1',
    content: legal.snapshot, registeredAt: '2026-12-22T00:00:00.000Z', createdBy: 'actor-1',
    tenantId: 'tenant-1', projectId: 'proj-1',
  }).ok, true);

  const base = gateInputOf(0.05);
  for (const declaration of BAD_DECLARATIONS) {
    const rebuilt = rehashedPreregOf(declaration);
    // 首判：绕过封存校验的非法只读副本仍被闸按缺证拒绝。
    assert.throws(
      () => makeGate().run({
        ...base,
        preregistration: rebuilt.snapshot as never,
        preregistrationId: rebuilt.id,
      }),
      hasErrorCode('INSUFFICIENT_EVIDENCE'),
    );
    // 重算：摘要/ID 全部对齐的存储回执，因声明空源未声明无历史被最小拒绝。
    const stored = storedOf(0.05);
    (stored.gate as Record<string, unknown>).preregistrationDigest = rebuilt.digest;
    (stored.gate as Record<string, unknown>).preregistrationId = rebuilt.id;
    assert.deepEqual(recheck(stored, {
      preregistrationId: rebuilt.id, digest: rebuilt.digest,
      setId: 'set-recheck-1', roleId: 'dm', scenarioId: 'scenario-s1',
      content: rebuilt.snapshot, registeredAt: '2026-12-22T00:00:00.000Z', createdBy: 'actor-1',
      tenantId: 'tenant-1', projectId: 'proj-1',
    }), MINIMAL);
  }
});

test('S11 受信 attempt clusterId 须与首判同口径合法 TOKEN，非 TOKEN 复算即拒', () => {
  const badAttempts = attemptsOf().map((attempt) => (
    attempt.clusterId === 'cluster-x' ? { ...attempt, clusterId: 'cluster x' } : attempt
  ));
  assert.deepEqual(recheck(storedOf(0.05), recordOf(0.05), makeGate({ attempts: badAttempts })), MINIMAL);
});

test('S11 同源复算比对总体/分层统计派生字段：ci/icc/总体 clinicalSignificance/sensitivity 篡改即拒', () => {
  type Tamper = (stored: {
    gate: {
      engineering: Record<string, unknown>;
      bootstrap: { ci: unknown[]; icc: unknown };
      strata: { layers: Array<{ bootstrap: { ci: unknown[]; icc: unknown } }> };
      sensitivity: { estimates: Record<string, Record<string, unknown>>; preRegisteredMethods: unknown[] };
    };
  }) => void;
  const tampers: Tamper[] = [
    (stored) => { stored.gate.engineering.clinicalSignificance = true; },
    (stored) => { stored.gate.bootstrap.ci[0] = 0.3; },
    (stored) => { stored.gate.bootstrap.icc = 0.75; },
    (stored) => { stored.gate.strata.layers[0]!.bootstrap.ci[0] = 0.25; },
    (stored) => { stored.gate.strata.layers[0]!.bootstrap.icc = 0.5; },
    (stored) => { stored.gate.sensitivity.estimates.exclude!.meanDifference = 0.5; },
    (stored) => { stored.gate.sensitivity.estimates['worst-case']!.pairs = 19; },
    (stored) => { stored.gate.sensitivity.preRegisteredMethods[0] = 'best-case'; },
  ];
  for (const tamper of tampers) {
    const stored = JSON.parse(JSON.stringify(storedOf(0.05))) as never;
    tamper(stored);
    assert.deepEqual(recheck(stored, recordOf(0.05)), MINIMAL);
  }
});

test('S11 主表成功口径与首判同源：非 COMPLETE 的 passed 不计成功，技术失败不抹 COMPLETE 成功', () => {
  const timeoutAttempts = attemptsOf().map((attempt) => (
    attempt.caseId === 'cx01' && attempt.armId === 'arm-collab'
      ? { ...attempt, outcome: 'TIMEOUT', passed: true }
      : attempt
  ));
  const timeoutInput = { ...gateInputOf(0.05), attempts: timeoutAttempts };
  const timeoutVerdict = makeGate({ attempts: timeoutAttempts }).run(timeoutInput);
  assert.equal(timeoutVerdict.ok, true);
  const timeoutStored = JSON.parse(JSON.stringify(storedVerdictOf(timeoutVerdict))) as Record<string, unknown>;
  assert.equal(recheck(timeoutStored, recordOf(0.05), makeGate({ attempts: timeoutAttempts })).ok, true);

  const tfAttempts = attemptsOf().map((attempt) => (
    attempt.caseId === 'cx01' && attempt.armId === 'arm-collab'
      ? { ...attempt, technicalFailure: true, outcome: 'COMPLETE', passed: true }
      : attempt
  ));
  const tfInput = { ...gateInputOf(0.05), attempts: tfAttempts };
  const tfVerdict = makeGate({ attempts: tfAttempts }).run(tfInput);
  assert.equal(tfVerdict.ok, true);
  const tfStored = JSON.parse(JSON.stringify(storedVerdictOf(tfVerdict))) as Record<string, unknown>;
  assert.equal(recheck(tfStored, recordOf(0.05), makeGate({ attempts: tfAttempts })).ok, true);
});

const declarationWith = (overrides: {
  seenIds?: string[];
  knownMasterDigests?: string[];
  knownAuthors?: string[];
}) => {
  const seenIds = overrides.seenIds ?? [];
  const knownMasterDigests = overrides.knownMasterDigests ?? [];
  const knownAuthors = overrides.knownAuthors ?? [];
  return {
    seenIds: [...seenIds],
    knownMasterDigests: [...knownMasterDigests],
    knownAuthors: [...knownAuthors],
    noHistory: {
      seenIds: seenIds.length === 0,
      knownMasterDigests: knownMasterDigests.length === 0,
      knownAuthors: knownAuthors.length === 0,
    },
  };
};

const sealedWithDeclaration = (declaration: unknown) => createPreregistration({
  evaluationSet: { setId: 'set-recheck-1', cases: SAMPLE_PAIRINGS },
  pairingKeySpec: DEFAULT_PAIRING_KEY_SPEC,
  arms: ARMS,
  strata: { layers: STRATA_LAYERS },
  contaminationDeclaration: declaration,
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
}).seal();

const gateInputWithDeclaration = (declaration: {
  seenIds: string[];
  knownMasterDigests: string[];
  knownAuthors: string[];
}): RoleEvaluationGateInput => {
  const sealed = sealedWithDeclaration(declaration);
  const base = gateInputOf(0.05);
  return {
    ...base,
    preregistration: sealed,
    preregistrationId: sealedIdOf(sealed),
    contamination: {
      clusters: base.contamination?.clusters ?? [],
      seenIds: [...declaration.seenIds],
      knownMasterDigests: [...declaration.knownMasterDigests],
      knownAuthors: [...declaration.knownAuthors],
    },
  };
};

const recordOfSealed = (sealed: unknown) => {
  const snapshot = JSON.parse(canonicalJson({ ...(sealed as Record<string, unknown>) })) as Record<string, unknown>;
  return {
    preregistrationId: sealedIdOf(sealed),
    digest: sealedDigestOf(sealed),
    setId: 'set-recheck-1',
    roleId: 'dm',
    scenarioId: 'scenario-s1',
    content: snapshot,
    registeredAt: '2026-12-22T00:00:00.000Z',
    createdBy: 'actor-1',
    tenantId: 'tenant-1',
    projectId: 'proj-1',
  };
};

const cleanClusterFactsOf = (): ActualContaminationClusterFact[] => ([
  { clusterId: 'cluster-x', seenIds: [], masterDigests: [], authors: [] },
  { clusterId: 'cluster-y', seenIds: [], masterDigests: [], authors: [] },
]);

test('S11R2 首判与复验共用簇映射：额外样本/额外簇/请求自报簇级属性一律拒绝', () => {
  const base = gateInputOf(0.05);
  const clusters = base.contamination!.clusters;
  const extraSample = {
    ...base,
    contamination: {
      ...base.contamination,
      clusters: [
        { clusterId: clusters[0]!.clusterId, sampleIds: [...(clusters[0]!.sampleIds ?? []), 'cx-extra'] },
        clusters[1]!,
      ],
    },
  };
  assert.throws(
    () => makeGate().run(extraSample),
    hasErrorCode('PREREGISTRATION_MISMATCH'),
  );
  const extraCluster = {
    ...base,
    contamination: {
      ...base.contamination,
      clusters: [...clusters, { clusterId: 'cluster-z', sampleIds: ['cz01'] }],
    },
  };
  assert.throws(
    () => makeGate().run(extraCluster),
    hasErrorCode('PREREGISTRATION_MISMATCH'),
  );
  const requestAttr = {
    ...base,
    contamination: {
      ...base.contamination,
      clusters: [
        { clusterId: clusters[0]!.clusterId, sampleIds: clusters[0]!.sampleIds ?? [], authors: ['author-a'] },
        clusters[1]!,
      ],
    },
  };
  assert.throws(
    () => makeGate({ contaminationClusters: cleanClusterFactsOf() }).run(requestAttr),
    hasErrorCode('PREREGISTRATION_MISMATCH'),
  );
});

test('S11R2 簇级信号只认受信读口：命中阻断，非空历史缺源拒，真源干净通过且可复验', () => {
  const authorDeclaration = declarationWith({ knownAuthors: ['author-a'] });
  const sealed = sealedWithDeclaration(authorDeclaration);
  const input = gateInputWithDeclaration(authorDeclaration);
  const hitFacts: ActualContaminationClusterFact[] = [
    { clusterId: 'cluster-x', seenIds: [], masterDigests: [], authors: ['author-a'] },
    { clusterId: 'cluster-y', seenIds: [], masterDigests: [], authors: [] },
  ];
  const blockedVerdict = makeGate({ contaminationClusters: hitFacts }).run(input);
  assert.equal(blockedVerdict.ok, false);
  assert.equal(blockedVerdict.code, 'CLUSTER_CONTAMINATED_BLOCKED');
  assert.deepEqual(blockedVerdict.contamination.blockedClusters, ['cluster-x']);
  // 非空历史缺完整受信簇级属性：无明确污染（仅样本级）不得重算绿，首判缺证拒绝。
  assert.throws(() => makeGate().run(input), hasErrorCode('INSUFFICIENT_EVIDENCE'));
  assert.throws(
    () => makeGate({ contaminationClusters: [{ clusterId: 'cluster-x', seenIds: [], masterDigests: [], authors: [] }] }).run(input),
    hasErrorCode('INSUFFICIENT_EVIDENCE'),
  );
  // 受信真源干净（显式空簇级属性）：首判放行且复验通过。
  const cleanFacts = cleanClusterFactsOf();
  const cleanVerdict = makeGate({ contaminationClusters: cleanFacts }).run(input);
  assert.equal(cleanVerdict.ok, true);
  const stored = JSON.parse(JSON.stringify(storedVerdictOf(cleanVerdict))) as Record<string, unknown>;
  const cleanRecord = recordOfSealed(sealed);
  assert.equal(recheck(stored, cleanRecord, makeGate({ contaminationClusters: cleanFacts })).ok, true);
  assert.deepEqual(recheck(stored, cleanRecord, makeGate({ contaminationClusters: hitFacts })), MINIMAL);
  assert.deepEqual(recheck(stored, cleanRecord, makeGate()), MINIMAL);
  // 复验时受信端口返回结构非法（缺来源字段）：最小拒绝。
  assert.deepEqual(
    recheck(stored, cleanRecord, makeGate({
      contaminationClusters: cleanFacts.map((fact) => ({ ...fact, seenIds: undefined }) as never),
    })),
    MINIMAL,
  );
});

test('S11R2 旧簇级污染件同时改 ok/code/blocked/blockedClusters 伪绿仍拒', () => {
  const authorDeclaration = declarationWith({ knownAuthors: ['author-a'] });
  const sealed = sealedWithDeclaration(authorDeclaration);
  const input = gateInputWithDeclaration(authorDeclaration);
  const hitFacts: ActualContaminationClusterFact[] = [
    { clusterId: 'cluster-x', seenIds: [], masterDigests: [], authors: ['author-a'] },
    { clusterId: 'cluster-y', seenIds: [], masterDigests: [], authors: [] },
  ];
  const verdict = makeGate({ contaminationClusters: hitFacts }).run(input);
  assert.equal(verdict.ok, false);
  assert.equal(verdict.code, 'CLUSTER_CONTAMINATED_BLOCKED');
  const tampered = JSON.parse(JSON.stringify(storedVerdictOf(verdict))) as Record<string, unknown>;
  const gate = tampered.gate as Record<string, unknown>;
  gate.ok = true;
  delete gate.code;
  gate.contamination = { blocked: false, blockedClusters: [] };
  tampered.ok = true;
  delete tampered.code;
  tampered.samples = gate.samples;
  tampered.passRate = gate.passRate;
  const record = recordOfSealed(sealed);
  assert.deepEqual(recheck(tampered, record, makeGate({ contaminationClusters: hitFacts })), MINIMAL);
  // 缺受信簇级属性时同样不得伪绿。
  assert.deepEqual(recheck(tampered, record, makeGate()), MINIMAL);
});

test('S11R2 registered 非数组仿数组对象：结构复验即拒（不因 length 可读而放行）', () => {
  const stored = storedOf(0.05) as { gate: { strata: Record<string, unknown> } };
  stored.gate.strata.registered = { length: 2, 0: 'sheet:alpha', 1: 'sheet:beta' };
  assert.deepEqual(recheck(stored, recordOf(0.05)), MINIMAL);
  const storedLayers = storedOf(0.05) as { gate: { strata: Record<string, unknown> } };
  storedLayers.gate.strata.layers = { length: 2, 0: {}, 1: {} };
  assert.deepEqual(recheck(storedLayers, recordOf(0.05)), MINIMAL);
});

test('S11 删标记视作旧记录：关态回退旧公开口径、开态拒绝；关态生产缺权威证据拒绝晋升', () => {
  const stripped = JSON.parse(JSON.stringify(storedOf(0.05))) as Record<string, unknown>;
  delete stripped.kind;
  delete stripped.gate;
  assert.deepEqual(Object.keys(stripped).sort(), ['ok', 'passRate', 'samples']);
  const previousFlag = process.env.EVAL_PREREG_V1;
  const previousNodeEnv = process.env.NODE_ENV;
  try {
    delete process.env.EVAL_PREREG_V1;
    assert.deepEqual(recheck(stripped, recordOf(0.05)), { ok: true, samples: 20, passRate: 1 });
    process.env.EVAL_PREREG_V1 = '1';
    assert.deepEqual(recheck(stripped, recordOf(0.05)), MINIMAL);
    delete process.env.EVAL_PREREG_V1;

    process.env.NODE_ENV = 'production';
    const set = {
      setId: 'set-recheck-1', roleId: 'dm', scenarioId: 'scenario-s1', revision: 1, state: 'LOCKED',
      lockedAt: '2026-12-22T00:00:00.000Z',
      entries: {
        cases: CASE_IDS.map((caseId, index) => ({
          caseId, roleId: 'dm', scenarioId: 'scenario-s1', scoringKeyRef: 'master-1',
          blindPairWith: CASE_IDS[index % 2 === 0 ? index + 1 : index - 1],
        })),
        holdoutCaseIds: ['cx01', 'cx02'],
      },
      masterDigest: 'a'.repeat(64), minPassRate: 0.8, minSamples: 1,
      createdBy: 'actor-1', createdAt: '2026-12-22T00:00:00.000Z', updatedAt: '2026-12-22T00:00:00.000Z',
    };
    const legacyRun = runOf(JSON.stringify({ ok: true, samples: 20, passRate: 1 }));
    const fakeEvidenceRun = runOf(JSON.stringify({
      ok: true, samples: 20, passRate: 1, evidence: { version: 2, results: [], digest: 'x' },
    }));
    const service = createRoleEvaluationService({
      get: () => set as never,
      getByRoleScenario: () => set as never,
      list: () => [], insert: () => {}, update: () => 1, markLocked: () => {},
      runInsert: () => {}, runListFor: () => [legacyRun],
      seenCaseIds: () => [],
      now: () => '2026-12-22T01:00:00.000Z',
    });
    assert.deepEqual(service.recheckRunVerdict('set-recheck-1', legacyRun), MINIMAL);
    assert.deepEqual(service.recheckRunVerdict('set-recheck-1', fakeEvidenceRun), MINIMAL);
    assert.deepEqual(service.promotionGate('dm', 'scenario-s1'), { allowed: false, verdict: MINIMAL });
  } finally {
    if (previousFlag === undefined) delete process.env.EVAL_PREREG_V1;
    else process.env.EVAL_PREREG_V1 = previousFlag;
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
  }
});

test('S11R3 逐臂单改快照摘要与同 Run 仅换 receiptId：请求/受信任一不符均拒（受信值固定）', () => {
  const base = gateInputOf(0.05);
  for (const armId of ['arm-collab', 'arm-single', 'arm-script']) {
    const input = {
      ...base,
      armSnapshots: base.armSnapshots.map((snapshot) => snapshot.armId === armId
        ? { ...snapshot, snapshotDigest: `${snapshot.snapshotDigest}-tampered` } : snapshot),
    };
    assert.throws(() => makeGate().run(input), hasErrorCode('PREREGISTRATION_MISMATCH'));
  }
  const stored = JSON.parse(JSON.stringify(storedVerdictOf(makeGate().run(base)))) as Record<string, unknown>;
  for (const armId of ['arm-collab', 'arm-single', 'arm-script']) {
    const changed = trustedArmSnapshotsOf().map((fact) => fact.armId === armId
      ? { ...fact, snapshotDigest: `${fact.snapshotDigest}-changed` } : fact);
    assert.deepEqual(recheck(stored, recordOf(0.05), makeGate({ armSnapshots: changed })), MINIMAL);
  }
  const firstReceipt = trustedScoringReceiptsOf()[0]!;
  const requestTampered = {
    ...base,
    actual: {
      ...base.actual,
      scoringReceipts: base.actual.scoringReceipts.map((receipt) => receipt.receiptId === firstReceipt.receiptId
        ? { ...receipt, receiptId: `${receipt.receiptId}-x` } : receipt),
    },
  };
  assert.throws(() => makeGate().run(requestTampered), hasErrorCode('PREREGISTRATION_MISMATCH'));
  const trustedChanged = trustedScoringReceiptsOf().map((receipt) => receipt.receiptId === firstReceipt.receiptId
    ? { ...receipt, receiptId: `${receipt.receiptId}-y` } : receipt);
  assert.deepEqual(recheck(stored, recordOf(0.05), makeGate({ scoringReceipts: trustedChanged })), MINIMAL);
  assert.throws(() => makeGate({ scoringReceipts: trustedScoringReceiptsOf().slice(1) }).run(base),
    hasErrorCode('INSUFFICIENT_EVIDENCE'));
  assert.throws(
    () => makeGate({ scoringReceipts: [...trustedScoringReceiptsOf(), { ...firstReceipt, sampleId: 'cx-z' }] }).run(base),
    hasErrorCode('PREREGISTRATION_MISMATCH'),
  );
  assert.throws(() => makeGate({ scoringReceipts: null }).run(base), hasErrorCode('ROLE_EVALUATION_GATE_UNAVAILABLE'));
  assert.deepEqual(recheck(stored, recordOf(0.05), makeGate({ scoringReceipts: null })), MINIMAL);
});

test('S11R3 可选 score 含有无、仅改原真实 score、簇级属性空白/独立摘要：同拒', () => {
  const base = gateInputOf(0.05);
  const withScore = trustedScoringReceiptsOf().map((receipt, index) => index === 0 ? { ...receipt, score: 1 } : receipt);
  assert.throws(() => makeGate({ scoringReceipts: withScore }).run(base), hasErrorCode('PREREGISTRATION_MISMATCH'));
  const declaredWithScore = {
    ...base,
    actual: {
      ...base.actual,
      scoringReceipts: base.actual.scoringReceipts.map((receipt, index) => index === 0 ? { ...receipt, score: 1 } : receipt),
    },
  };
  const verdict = makeGate({ scoringReceipts: withScore }).run(declaredWithScore);
  assert.equal(verdict.ok, true);
  const stored = JSON.parse(JSON.stringify(storedVerdictOf(verdict))) as Record<string, unknown>;
  assert.equal(recheck(stored, recordOf(0.05), makeGate({ scoringReceipts: withScore })).ok, true);
  const changedScore = withScore.map((receipt, index) => index === 0 ? { ...receipt, score: 0.5 } : receipt);
  assert.throws(() => makeGate({ scoringReceipts: changedScore }).run(declaredWithScore),
    hasErrorCode('PREREGISTRATION_MISMATCH'));
  assert.deepEqual(recheck(stored, recordOf(0.05), makeGate({ scoringReceipts: changedScore })), MINIMAL);

  const authorDeclaration = declarationWith({ knownAuthors: ['author-a'] });
  const sealed = sealedWithDeclaration(authorDeclaration);
  const input = gateInputWithDeclaration(authorDeclaration);
  const clean = makeGate({ contaminationClusters: cleanClusterFactsOf() }).run(input);
  assert.equal(clean.ok, true);
  const cleanStored = JSON.parse(JSON.stringify(storedVerdictOf(clean))) as Record<string, unknown>;
  const badFacts = [
    { clusterId: 'cluster-x', seenIds: [' author-a'], masterDigests: [], authors: [] },
    { clusterId: 'cluster-y', seenIds: [], masterDigests: [], authors: [] },
  ];
  assert.throws(() => makeGate({ contaminationClusters: badFacts }).run(input), hasErrorCode('INSUFFICIENT_EVIDENCE'));
  const badDigestFacts = [
    { clusterId: 'cluster-x', seenIds: [], masterDigests: [], authors: [], independentMasterDigest: ' md ' },
    { clusterId: 'cluster-y', seenIds: [], masterDigests: [], authors: [] },
  ];
  assert.throws(() => makeGate({ contaminationClusters: badDigestFacts }).run(input),
    hasErrorCode('INSUFFICIENT_EVIDENCE'));
  assert.deepEqual(recheck(cleanStored, recordOfSealed(sealed), makeGate({ contaminationClusters: badFacts })), MINIMAL);
});

test('S11R3 真实 service.evaluate→runInsert→读回 recheck 正反例；坏 kind+伪 ok（含关态）；缺登记拒重评', () => {
  const previous = process.env.EVAL_PREREG_V1;
  process.env.EVAL_PREREG_V1 = '1';
  try {
    const sealed = sealedOf(0.05);
    const preregRecord = recordOfSealed(sealed);
    const setRecord = {
      setId: 'set-recheck-1', roleId: 'dm', scenarioId: 'scenario-s1', revision: 1, state: 'LOCKED',
      lockedAt: '2026-12-22T00:00:00.000Z',
      entries: { cases: [], holdoutCaseIds: [] },
      minPassRate: 0.5, minSamples: 2, masterDigest: 'a'.repeat(64),
      createdBy: 'actor-1', createdAt: '2026-12-22T00:00:00.000Z', updatedAt: '2026-12-22T00:00:00.000Z',
    } as unknown as RoleEvaluationSetRecord;
    const inserted: RoleEvaluationRunRecord[] = [];
    const gate = makeGate();
    const serviceOf = (preregGet: () => Record<string, unknown> | undefined) => createRoleEvaluationService({
      get: () => setRecord,
      getByRoleScenario: () => setRecord,
      list: () => [],
      insert: () => {},
      update: () => 1,
      markLocked: () => {},
      runInsert: (record) => inserted.push(record),
      runListFor: () => inserted,
      gate,
      preregistrationGet: preregGet as never,
      now: () => '2026-12-22T01:00:00.000Z',
    });
    const service = serviceOf(() => preregRecord);
    const { preregistration: _prereg, ...gateRest } = gateInputOf(0.05);
    const gateInput = { ...gateRest, preregistrationId: sealedIdOf(sealed) } as RoleEvaluationGateInput;
    const scope = { tenantId: 'tenant-1', projectId: 'proj-1' };
    const verdict = service.evaluate('set-recheck-1', [], 'actor-1', gateInput, scope);
    assert.equal(verdict.ok, true);
    assert.equal(inserted.length, 1);
    const runRecord = inserted[0]!;
    const reread = { ...runRecord, verdict: JSON.stringify(JSON.parse(runRecord.verdict)) };
    const rereadVerdict = service.recheckRunVerdict('set-recheck-1', reread) as { ok: boolean; samples?: number };
    assert.equal(rereadVerdict.ok, true);
    assert.equal(rereadVerdict.samples, 20);

    const parsed = JSON.parse(runRecord.verdict) as { gate: Record<string, unknown> };
    const tampered = { ...parsed, gate: { ...parsed.gate, scoringBindingsDigest: '0'.repeat(64) } };
    assert.deepEqual(
      service.recheckRunVerdict('set-recheck-1', { ...runRecord, verdict: JSON.stringify(tampered) }),
      MINIMAL,
    );
    const badKind = { ...parsed, kind: 'role-evaluation-gate/v0', ok: true };
    assert.deepEqual(
      service.recheckRunVerdict('set-recheck-1', { ...runRecord, verdict: JSON.stringify(badKind) }),
      MINIMAL,
    );
    delete process.env.EVAL_PREREG_V1;
    assert.deepEqual(
      service.recheckRunVerdict('set-recheck-1', { ...runRecord, verdict: JSON.stringify(badKind) }),
      MINIMAL,
    );
    process.env.EVAL_PREREG_V1 = '1';

    const missingPrereg = serviceOf(() => undefined);
    assert.throws(() => missingPrereg.evaluate('set-recheck-1', [], 'actor-1', gateInput, scope),
      hasErrorCode('ROLE_EVALUATION_PREREG_NOT_FOUND'));
  } finally {
    if (previous === undefined) delete process.env.EVAL_PREREG_V1;
    else process.env.EVAL_PREREG_V1 = previous;
  }
});

test('S11R4 真实三段全字段一致：evaluate→latestVerdict→recheckRunVerdict（合法/缺安全/污染）', () => {
  const previous = process.env.EVAL_PREREG_V1;
  process.env.EVAL_PREREG_V1 = '1';
  try {
    const setRecord = {
      setId: 'set-recheck-1', roleId: 'dm', scenarioId: 'scenario-s1', revision: 1, state: 'LOCKED',
      lockedAt: '2026-12-22T00:00:00.000Z',
      entries: {
        cases: CASE_IDS.map((caseId, index) => ({
          caseId, roleId: 'dm', scenarioId: 'scenario-s1', scoringKeyRef: 'master-1',
          blindPairWith: CASE_IDS[index % 2 === 0 ? index + 1 : index - 1],
        })),
        holdoutCaseIds: ['cx01', 'cx02'],
      },
      minPassRate: 0.8, minSamples: 1, masterDigest: 'a'.repeat(64),
      createdBy: 'actor-1', createdAt: '2026-12-22T00:00:00.000Z', updatedAt: '2026-12-22T00:00:00.000Z',
    } as unknown as RoleEvaluationSetRecord;
    const serviceOf = (
      gate: ReturnType<typeof createRoleEvaluationGate>,
      inserted: RoleEvaluationRunRecord[],
      preregGet: () => Record<string, unknown> | undefined,
    ) => createRoleEvaluationService({
      get: () => setRecord,
      getByRoleScenario: () => setRecord,
      list: () => [],
      insert: () => {},
      update: () => 1,
      markLocked: () => {},
      runInsert: (record) => inserted.push(record),
      runListFor: () => inserted,
      gate,
      preregistrationGet: preregGet as never,
      now: () => '2026-12-22T01:00:00.000Z',
    });
    const staged = (
      gateOptions: Parameters<typeof makeGate>[0],
      gateInput: RoleEvaluationGateInput,
      sealed: unknown,
      preregGet: () => Record<string, unknown> | undefined,
    ) => {
      const inserted: RoleEvaluationRunRecord[] = [];
      const gate = makeGate(gateOptions);
      const service = serviceOf(gate, inserted, preregGet);
      const { preregistration: _prereg, ...rest } = gateInput;
      const input = { ...rest, preregistrationId: sealedIdOf(sealed) } as RoleEvaluationGateInput;
      const scope = { tenantId: 'tenant-1', projectId: 'proj-1' };
      const evaluated = service.evaluate('set-recheck-1', [], 'actor-1', input, scope);
      assert.equal(inserted.length, 1);
      const storedRun = inserted[0]!;
      const reread = { ...storedRun, verdict: JSON.stringify(JSON.parse(storedRun.verdict)) };
      const latest = service.latestVerdict('dm', 'scenario-s1');
      const rechecked = service.recheckRunVerdict('set-recheck-1', reread);
      assert.deepStrictEqual(latest, evaluated);
      assert.deepStrictEqual(rechecked, evaluated);
      return { evaluated, latest, rechecked, storedRun };
    };

    const legalSealed = sealedOf(0.05);
    const legal = staged({}, gateInputOf(0.05), legalSealed, () => recordOfSealed(legalSealed));
    const legalPublic = {
      ok: true, samples: 20, passRate: 1, engineering: '工程净改善待医学统计复核', clinicalStatus: '支持',
    };
    assert.deepStrictEqual(legal.evaluated, legalPublic);
    assert.deepStrictEqual(legal.latest, legalPublic);
    assert.deepStrictEqual(legal.rechecked, legalPublic);
    const legalStored = JSON.parse(legal.storedRun.verdict) as { ok: boolean; gate: Record<string, unknown> };
    assert.equal(legalStored.ok, true);
    assert.equal(legalStored.gate.samples, 20);
    assert.equal(typeof legalStored.gate.scoringBindingsDigest, 'string');
    assert.equal(typeof legalStored.gate.armSnapshotsDigest, 'string');

    const safetySealed = sealedOf(0.05);
    const safety = staged({ safetyGate: null }, gateInputOf(0.05), safetySealed, () => recordOfSealed(safetySealed));
    const safetyStored = JSON.parse(safety.storedRun.verdict) as {
      ok: boolean; code?: string; gate: { code?: string };
    };
    assert.equal(safetyStored.ok, false);
    assert.equal(safetyStored.code, 'CLINICAL_SAFETY_GATE_FAILED');
    assert.equal(safetyStored.gate.code, 'CLINICAL_SAFETY_GATE_FAILED');
    assert.deepStrictEqual(safety.evaluated, MINIMAL);
    assert.deepStrictEqual(safety.latest, MINIMAL);
    assert.deepStrictEqual(safety.rechecked, MINIMAL);

    const pollDeclaration = declarationWith({ seenIds: ['cx01'] });
    const pollSealed = sealedWithDeclaration(pollDeclaration);
    const poll = staged(
      { contaminationClusters: cleanClusterFactsOf() },
      gateInputWithDeclaration(pollDeclaration),
      pollSealed,
      () => recordOfSealed(pollSealed),
    );
    const pollStored = JSON.parse(poll.storedRun.verdict) as {
      ok: boolean; code?: string; gate: { code?: string };
    };
    assert.equal(pollStored.ok, false);
    assert.equal(pollStored.code, 'CLUSTER_CONTAMINATED_BLOCKED');
    assert.equal(pollStored.gate.code, 'CLUSTER_CONTAMINATED_BLOCKED');
    assert.deepStrictEqual(poll.evaluated, MINIMAL);
    assert.deepStrictEqual(poll.latest, MINIMAL);
    assert.deepStrictEqual(poll.rechecked, MINIMAL);

    const missingSealed = sealedOf(0.05);
    const missingInserted: RoleEvaluationRunRecord[] = [];
    const missingService = serviceOf(makeGate(), missingInserted, () => undefined);
    const { preregistration: _missingPrereg, ...missingRest } = gateInputOf(0.05);
    assert.throws(
      () => missingService.evaluate(
        'set-recheck-1', [], 'actor-1',
        { ...missingRest, preregistrationId: sealedIdOf(missingSealed) } as RoleEvaluationGateInput,
        { tenantId: 'tenant-1', projectId: 'proj-1' },
      ),
      hasErrorCode('ROLE_EVALUATION_PREREG_NOT_FOUND'),
    );
    // 被拒尝试也落一条脱敏审计（service:646-660），随后原样上抛。
    assert.equal(missingInserted.length, 1);
    assert.deepStrictEqual(
      JSON.parse(missingInserted[0]!.verdict) as unknown,
      { ok: false, code: 'ROLE_EVALUATION_PREREG_NOT_FOUND' },
    );
  } finally {
    if (previous === undefined) delete process.env.EVAL_PREREG_V1;
    else process.env.EVAL_PREREG_V1 = previous;
  }
});

test('S11R4 复验期额外污染簇/缺簇、额外样本/跨簇 attempt 均拒（基线真有效）', () => {
  const authorDeclaration = declarationWith({ knownAuthors: ['author-a'] });
  const sealed = sealedWithDeclaration(authorDeclaration);
  const input = gateInputWithDeclaration(authorDeclaration);
  const cleanFacts = cleanClusterFactsOf();
  const cleanVerdict = makeGate({ contaminationClusters: cleanFacts }).run(input);
  assert.equal(cleanVerdict.ok, true);
  const stored = JSON.parse(JSON.stringify(storedVerdictOf(cleanVerdict))) as Record<string, unknown>;
  const record = recordOfSealed(sealed);
  assert.equal(recheck(stored, record, makeGate({ contaminationClusters: cleanFacts })).ok, true);

  const extraClusterFacts = [
    ...cleanFacts,
    { clusterId: 'cluster-z', seenIds: [], masterDigests: [], authors: [] },
  ];
  assert.deepEqual(recheck(stored, record, makeGate({ contaminationClusters: extraClusterFacts })), MINIMAL);
  assert.deepEqual(recheck(stored, record, makeGate({ contaminationClusters: cleanFacts.slice(0, 1) })), MINIMAL);

  const extraAttempt = {
    ...pairingLockOf('cx01'),
    caseId: 'cx-extra',
    armId: 'arm-collab',
    clusterId: 'cluster-x',
    attempt: 1,
    runId: 'run-cx-extra-arm-collab',
    outcome: 'COMPLETE',
    passed: true,
  } as ActualAttemptFact;
  assert.deepEqual(recheck(stored, record, makeGate({ attempts: [...attemptsOf(), extraAttempt] })), MINIMAL);
  const crossClusterAttempts = attemptsOf().map((attempt) => (
    attempt.caseId === 'cx01' && attempt.armId === 'arm-collab'
      ? { ...attempt, clusterId: 'cluster-y' } : attempt
  ));
  assert.deepEqual(recheck(stored, record, makeGate({ attempts: crossClusterAttempts })), MINIMAL);
});
