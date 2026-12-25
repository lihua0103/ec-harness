/** EL-16/S3 统计 MEDSTAT01/02/03 与分层证据门禁（非 PG）：
 *  - 污染三源与 case→strata 映射按密封事实对账，缺失/篡改/遗漏拒绝，空集合须密封无历史声明；
 *  - attempt 必须逐项核对服务端真实执行记录（缺源不虚构、篡改/遗漏/多报拒绝）；
 *  - 按已注册 sheet 语义层逐层单报（各层独立 bootstrap/工程/临床判定），不以总平均放行或展示；
 *  - 持久复验（recheckStoredGateVerdict）同样逐层严格；乱序 attempt 保留批内最小 attempt、首败计 0；
 *  - B<2000、缺层、功效不足一律阻断。 */
import test from 'node:test';
import assert from 'node:assert/strict';
// @ts-expect-error 非包依赖的纯函数 JS 统计模块（src 不通过 scripts 依赖，测试经端口注入真实实现）。
import pairedClusterBootstrap from '../../../scripts/lib/statistics/cluster-bootstrap.mjs';
import { PlatformError } from '../src/registry.js';
import { createPreregistration, DEFAULT_PAIRING_KEY_SPEC } from '../src/training/preregistration.js';
import {
  createRoleEvaluationGate,
  gateVerdictFromJson,
  recheckStoredGateVerdict,
  storedVerdictOf,
  type ActualAttemptFact,
  type ActualAttemptsPort,
  type ActualSafetyGatePort,
  type PairedClusterBootstrapPort,
  type RoleEvaluationGateInput,
} from '../src/training/role-evaluation-gate.js';

const CASES_X = Array.from({ length: 12 }, (_, index) => `cx${String(index + 1).padStart(2, '0')}`);
const CASES_Y = Array.from({ length: 12 }, (_, index) => `cy${String(index + 1).padStart(2, '0')}`);
const CASE_IDS = [...CASES_X, ...CASES_Y];
/** S4c 预登记样本五字段配对锁：每个用例逐项锁定，服务端 attempt 必须逐项携带一致。 */
const pairingLockOf = (caseId: string) => ({
  sourceFamilyId: 'family-strata-1',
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
/** S5/r2 逐 (sample,arm) 唯一可信 Run 事实 id：一个 Run 不得复用给多样本×臂评分回执。 */
const receiptRunIdOf = (sampleId: string, armId: string): string => `run-${sampleId}-${armId}`;
const retryRunIdOf = (sampleId: string, armId: string): string => `retry-${sampleId}-${armId}`;
const ALL_STRATA_RUN_IDS = CASE_IDS.flatMap((caseId) => ARMS.map((arm) => receiptRunIdOf(caseId, arm.armId)));
const STRATA_LAYERS = [
  { layer: 'sheet:alpha', caseIds: [...CASES_X.slice(0, 6), ...CASES_Y.slice(0, 6)] },
  { layer: 'sheet:beta', caseIds: [...CASES_X.slice(6), ...CASES_Y.slice(6)] },
];
const ALPHA_CASES = new Set(STRATA_LAYERS[0]!.caseIds);
const ALPHA_CONTROL_PASSES = new Set(['cx01', 'cx02', 'cx03', 'cy01', 'cy02', 'cy03']);
const BETA_CONTROL_PASSES = new Set(['cx07', 'cx08', 'cx09', 'cy07', 'cy08', 'cy09']);

const LOCKS = {
  lockedData: 'data-strata-v1',
  lockedApp: 'app-strata-v1',
  lockedBudget: 'budget-strata-v1',
  lockedModelPolicy: 'model-strata-v1',
  lockedKnowledgeVersion: 'knowledge-strata-v1',
  lockedRoleVersions: [{ roleId: 'dm', version: '2' }],
};

const declarationOf = (seenIds: readonly string[] = []) => ({
  seenIds: [...seenIds],
  knownMasterDigests: [],
  knownAuthors: [],
  noHistory: {
    seenIds: seenIds.length === 0,
    knownMasterDigests: true,
    knownAuthors: true,
  },
});

const sealedPrereg = (options: {
  seenIds?: readonly string[];
  strata?: unknown;
  omitDeclaration?: boolean;
  B?: number;
  minClusters?: unknown;
} = {}) => createPreregistration({
  evaluationSet: { setId: 'set-strata-1', cases: SAMPLE_PAIRINGS },
  pairingKeySpec: DEFAULT_PAIRING_KEY_SPEC,
  arms: ARMS,
  strata: (options.strata ?? { layers: STRATA_LAYERS }) as never,
  ...(options.omitDeclaration === true ? {} : { contaminationDeclaration: declarationOf(options.seenIds) }),
  primaryMetric: 'first-attempt-pass',
  delta: 0.05,
  stoppingRule: 'single-shot-no-retry',
  power: { target: 0.8 },
  seed: 20261223,
  B: options.B ?? 2000,
  minClusters: (options.minClusters ?? 2) as never,
  sensitivityPlan: ['exclude', 'worst-case', 'best-case'],
  ...LOCKS,
  now: '2026-12-22T00:00:00.000Z',
}).seal();

type AttemptOptions = {
  /** 两层结果不同：beta 层处理臂全败且对照臂全败（beta 差 0；alpha 差 0.5），整体平均仍 > 0。 */
  betaBothFail?: boolean;
  omitBetaAttempts?: boolean;
  outOfOrderRetry?: boolean;
};

const attemptsOf = (options: AttemptOptions = {}): ActualAttemptFact[] => {
  const attempts: ActualAttemptFact[] = [];
  for (const caseId of CASE_IDS) {
    const clusterId = caseId.startsWith('cx') ? 'cluster-x' : 'cluster-y';
    const beta = !ALPHA_CASES.has(caseId);
    for (const arm of ARMS) {
      if (options.omitBetaAttempts === true && beta) continue;
      const treatmentPass = !(options.betaBothFail === true && beta);
      const controlPass = options.betaBothFail === true
        ? (beta ? false : ALPHA_CONTROL_PASSES.has(caseId))
        : (ALPHA_CONTROL_PASSES.has(caseId) || BETA_CONTROL_PASSES.has(caseId));
      const lock = pairingLockOf(caseId);
      if (options.outOfOrderRetry === true && caseId === 'cx01' && arm.armId === 'arm-script') {
        attempts.push({
          ...lock, caseId, armId: arm.armId, clusterId, attempt: 2,
          runId: retryRunIdOf(caseId, arm.armId), outcome: 'COMPLETE', passed: true,
        });
        attempts.push({
          ...lock, caseId, armId: arm.armId, clusterId, attempt: 1,
          runId: receiptRunIdOf(caseId, arm.armId), outcome: 'TIMEOUT', passed: false, technicalFailure: true,
        });
        continue;
      }
      if (arm.armId === 'arm-collab') {
        attempts.push({
          ...lock, caseId, armId: arm.armId, clusterId, attempt: 1,
          runId: receiptRunIdOf(caseId, arm.armId),
          outcome: treatmentPass ? 'COMPLETE' : 'FAILED', passed: treatmentPass,
        });
      } else if (arm.armId === 'arm-script') {
        attempts.push({
          ...lock, caseId, armId: arm.armId, clusterId, attempt: 1,
          runId: receiptRunIdOf(caseId, arm.armId), outcome: 'COMPLETE', passed: controlPass,
        });
      } else {
        attempts.push({
          ...lock, caseId, armId: arm.armId, clusterId, attempt: 1,
          runId: receiptRunIdOf(caseId, arm.armId), outcome: 'COMPLETE', passed: true,
        });
      }
    }
  }
  return attempts;
};

const gateInputOf = (options: AttemptOptions & {
  seenIds?: readonly string[];
  strata?: unknown;
  omitDeclaration?: boolean;
  minClusters?: unknown;
  contamination?: RoleEvaluationGateInput['contamination'];
} = {}): RoleEvaluationGateInput => ({
  preregistration: sealedPrereg(options),
  preregistrationId: 'prereg-strata-1',
  preregistrationBinding: { tenantId: 'tenant-strata-1', projectId: 'proj-strata-1' },
  actual: {
    runIds: options.outOfOrderRetry === true
      ? [...ALL_STRATA_RUN_IDS, retryRunIdOf('cx01', 'arm-script')]
      : ALL_STRATA_RUN_IDS,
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
  attempts: attemptsOf(options),
  contamination: options.contamination ?? {
    clusters: [
      { clusterId: 'cluster-x', sampleIds: CASES_X },
      { clusterId: 'cluster-y', sampleIds: CASES_Y },
    ],
    seenIds: options.seenIds ?? [],
    knownMasterDigests: [],
    knownAuthors: [],
  },
  safetyGate: { newCriticalClinicalErrors: 0, oldScenarioDegradation: false },
});

const runFacts = () => ({
  runId: 'run-strata-1',
  createdAt: '2026-12-22T01:00:00.000Z',
  tenantId: 'tenant-strata-1',
  projectId: 'proj-strata-1',
});

const makeGate = (options: {
  attempts?: ActualAttemptFact[] | undefined;
  actualAttempts?: ActualAttemptsPort | null;
  queries?: unknown[];
  actualSafetyGate?: ActualSafetyGatePort | null;
} = {}) => createRoleEvaluationGate({
  bootstrap: pairedClusterBootstrap as unknown as PairedClusterBootstrapPort,
  actualRunFacts: () => runFacts(),
  ...(options.actualAttempts === null
    ? {}
    : {
      actualAttempts: options.actualAttempts ?? ((query) => {
        options.queries?.push(query);
        return options.attempts === undefined ? attemptsOf() : options.attempts;
      }),
    }),
  ...(options.actualSafetyGate === null
    ? {}
    : {
      actualSafetyGate: options.actualSafetyGate ?? (() => ({
        newCriticalClinicalErrors: 0, oldScenarioDegradation: false,
      })),
    }),
  // S11R3：受信评分回执/三臂快照独立读口（固定独立事实）。
  actualScoringReceipts: () => CASE_IDS.flatMap((sampleId) => ARMS.map((arm) => ({
    receiptId: `rc-${sampleId}-${arm.armId}`,
    sampleId,
    armId: arm.armId,
    runId: receiptRunIdOf(sampleId, arm.armId),
  }))),
  actualArmSnapshots: () => ARMS.map((arm) => ({
    armId: arm.armId,
    kind: arm.kind,
    snapshotDigest: SNAPSHOT_DIGESTS[arm.armId]!,
  })),
});

const isCode = (code: string) => (error: unknown): boolean =>
  error instanceof PlatformError && error.code === code;

test('MEDSTAT 正向：按已注册层逐层单报，每层独立 bootstrap/工程/临床均达标才放行，持久复验同样通过', () => {
  const queries: unknown[] = [];
  const verdict = makeGate({ queries }).run(gateInputOf());
  assert.equal(verdict.ok, true);
  assert.equal(verdict.code, undefined);
  assert.deepEqual(verdict.strata.registered, ['sheet:alpha', 'sheet:beta']);
  assert.equal(verdict.strata.layers.length, 2);
  for (const layer of verdict.strata.layers) {
    assert.equal(layer.cases, 12);
    assert.equal(layer.pairs, 12);
    assert.equal(layer.clusters, 2);
    assert.equal(layer.minClusters, 2);
    assert.equal(layer.bootstrap.status, 'OK');
    assert.ok((layer.bootstrap.lowerBound ?? 0) > 0);
    assert.equal(layer.bootstrap.params.B, 2000);
    assert.equal(layer.engineering.engineeringImprovement, true);
    assert.equal(layer.engineering.clinicalSignificance, false);
    assert.equal(layer.clinical.safetyGatePassed, true);
  }
  // attempt 读口按受信绑定与预登记/评测集 id 精确查询。
  assert.deepEqual(queries[0], {
    preregistrationId: 'prereg-strata-1',
    tenantId: 'tenant-strata-1',
    projectId: 'proj-strata-1',
    evaluationSetId: 'set-strata-1',
  });
  const stored = storedVerdictOf(verdict);
  assert.deepEqual(recheckStoredGateVerdict(stored), {
    ok: true,
    samples: verdict.samples,
    passRate: verdict.passRate,
    engineering: '工程净改善待医学统计复核',
    clinicalStatus: '支持',
  });
  assert.equal(gateVerdictFromJson(JSON.stringify(stored))?.ok, true);
});

test('MEDSTAT 两层不同结果：整体平均改善但单层未改善仍不得放行（不以总平均替代）', () => {
  const verdict = makeGate({ attempts: attemptsOf({ betaBothFail: true }) })
    .run(gateInputOf({ betaBothFail: true }));
  // 总平均层工程下界仍改善（工程结论独立），但单层未改善 / 未严格超过 δ → 不放行、总体临床不可支持。
  assert.equal(verdict.engineering.engineeringImprovement, true);
  assert.equal(verdict.clinical.status, 'CLINICAL_SIGNIFICANCE_UNDECIDED');
  assert.equal(verdict.clinical.clinicalSignificance, false);
  assert.equal(verdict.ok, false);
  assert.equal(verdict.code, 'NO_ENGINEERING_IMPROVEMENT');
  const alpha = verdict.strata.layers.find((layer) => layer.layer === 'sheet:alpha')!;
  const beta = verdict.strata.layers.find((layer) => layer.layer === 'sheet:beta')!;
  assert.equal(alpha.engineering.engineeringImprovement, true);
  assert.equal(beta.engineering.engineeringImprovement, false);
  assert.equal(beta.bootstrap.lowerBound, 0);
  assert.deepEqual(recheckStoredGateVerdict(storedVerdictOf(verdict)), {
    ok: false, code: 'EVALUATION_EVIDENCE_REQUIRED',
  });
});

test('MEDSTAT 持久复验逐层严格：缺失/篡改任一分层证据或旧口径无分层报告均不放行', () => {
  const verdict = makeGate().run(gateInputOf());
  const base = JSON.parse(JSON.stringify(storedVerdictOf(verdict))) as Record<string, unknown>;
  const gate = base.gate as Record<string, unknown>;
  const layers = (gate.strata as { layers: Array<Record<string, unknown>> }).layers;
  // 篡改单层：把 beta 层工程改善改为 false（总平均字段仍为 true）→ 复验拒绝。
  const tamperedLayer = JSON.parse(JSON.stringify(base)) as Record<string, unknown>;
  const tLayers = (((tamperedLayer.gate as Record<string, unknown>).strata as { layers: Array<Record<string, unknown>> }).layers);
  (tLayers[1]!.engineering as Record<string, unknown>).engineeringImprovement = false;
  assert.deepEqual(recheckStoredGateVerdict(tamperedLayer as never), { ok: false, code: 'EVALUATION_EVIDENCE_REQUIRED' });
  // 篡改单层下界为 0 → 复验拒绝。
  const zeroLayer = JSON.parse(JSON.stringify(base)) as Record<string, unknown>;
  const zLayers = (((zeroLayer.gate as Record<string, unknown>).strata as { layers: Array<Record<string, unknown>> }).layers);
  (zLayers[0]!.bootstrap as Record<string, unknown>).lowerBound = 0;
  assert.deepEqual(recheckStoredGateVerdict(zeroLayer as never), { ok: false, code: 'EVALUATION_EVIDENCE_REQUIRED' });
  // 缺层（少报 beta）→ 复验拒绝。
  const missingLayer = JSON.parse(JSON.stringify(base)) as Record<string, unknown>;
  const mLayers = (((missingLayer.gate as Record<string, unknown>).strata as { layers: Array<Record<string, unknown>> }).layers);
  mLayers.pop();
  assert.deepEqual(recheckStoredGateVerdict(missingLayer as never), { ok: false, code: 'EVALUATION_EVIDENCE_REQUIRED' });
  // 旧口径回执无 strata → 不识别、不复验放行。
  const legacy = JSON.parse(JSON.stringify(base)) as Record<string, unknown>;
  delete (legacy.gate as Record<string, unknown>).strata;
  assert.equal(gateVerdictFromJson(JSON.stringify(legacy)), undefined);
  assert.deepEqual(recheckStoredGateVerdict(legacy as never), { ok: false, code: 'EVALUATION_EVIDENCE_REQUIRED' });
  // S5/r2：总体临床 δ 改为非正数 → 复验拒绝（δ 须为 null 或有限正数）。
  const negativeDelta = JSON.parse(JSON.stringify(base)) as Record<string, unknown>;
  ((negativeDelta.gate as Record<string, unknown>).clinical as Record<string, unknown>).delta = -0.05;
  assert.deepEqual(recheckStoredGateVerdict(negativeDelta as never), { ok: false, code: 'EVALUATION_EVIDENCE_REQUIRED' });
  // S5/r2：已登记正 δ 时单层临床被篡改为未支持 → 复验拒绝。
  const layerClinicalTampered = JSON.parse(JSON.stringify(base)) as Record<string, unknown>;
  const lcLayers = (((layerClinicalTampered.gate as Record<string, unknown>).strata as { layers: Array<Record<string, unknown>> }).layers);
  (lcLayers[0]!.clinical as Record<string, unknown>).status = 'CLINICAL_SIGNIFICANCE_UNDECIDED';
  assert.deepEqual(recheckStoredGateVerdict(layerClinicalTampered as never), { ok: false, code: 'EVALUATION_EVIDENCE_REQUIRED' });
  // S6/r2：总体/各层 clinical.lowerBound 必须有限且等于各自 bootstrap.lowerBound，伪造即拒。
  const forgedOverallBound = JSON.parse(JSON.stringify(base)) as Record<string, unknown>;
  ((forgedOverallBound.gate as Record<string, unknown>).clinical as Record<string, unknown>).lowerBound = 0.99;
  assert.deepEqual(recheckStoredGateVerdict(forgedOverallBound as never), { ok: false, code: 'EVALUATION_EVIDENCE_REQUIRED' });
  const forgedLayerBound = JSON.parse(JSON.stringify(base)) as Record<string, unknown>;
  const flLayers = (((forgedLayerBound.gate as Record<string, unknown>).strata as { layers: Array<Record<string, unknown>> }).layers);
  (flLayers[0]!.clinical as Record<string, unknown>).lowerBound = 0.99;
  assert.deepEqual(recheckStoredGateVerdict(forgedLayerBound as never), { ok: false, code: 'EVALUATION_EVIDENCE_REQUIRED' });
  // S6/r2：总体与各层须共用同一正 δ；层 δ 缺失或不同即拒。
  const layerDeltaMissing = JSON.parse(JSON.stringify(base)) as Record<string, unknown>;
  const ldmLayers = (((layerDeltaMissing.gate as Record<string, unknown>).strata as { layers: Array<Record<string, unknown>> }).layers);
  (ldmLayers[0]!.clinical as Record<string, unknown>).delta = null;
  assert.deepEqual(recheckStoredGateVerdict(layerDeltaMissing as never), { ok: false, code: 'EVALUATION_EVIDENCE_REQUIRED' });
  const deltaMismatch = JSON.parse(JSON.stringify(base)) as Record<string, unknown>;
  const dmLayers = (((deltaMismatch.gate as Record<string, unknown>).strata as { layers: Array<Record<string, unknown>> }).layers);
  (dmLayers[0]!.clinical as Record<string, unknown>).delta = 0.06;
  assert.deepEqual(recheckStoredGateVerdict(deltaMismatch as never), { ok: false, code: 'EVALUATION_EVIDENCE_REQUIRED' });
  // S6/r2：等界（δ 篡改为等于 bootstrap.lowerBound，仍保留 SUPPORTED 标记）→ 数值不严格 > δ，拒。
  const equalBoundary = JSON.parse(JSON.stringify(base)) as Record<string, unknown>;
  const ebGate = equalBoundary.gate as Record<string, unknown>;
  const ebBound = (ebGate.bootstrap as { lowerBound: number }).lowerBound;
  (ebGate.clinical as Record<string, unknown>).delta = ebBound;
  for (const rawLayer of (ebGate.strata as { layers: Array<Record<string, unknown>> }).layers) {
    (rawLayer.clinical as Record<string, unknown>).delta = ebBound;
  }
  assert.deepEqual(recheckStoredGateVerdict(equalBoundary as never), { ok: false, code: 'EVALUATION_EVIDENCE_REQUIRED' });
  // S6/r2：伪造 SUPPORTED 但 δ 缺失 → 拒；安全闸被篡改为未过 → 拒（不削弱安全闸）。
  const forgedSupported = JSON.parse(JSON.stringify(base)) as Record<string, unknown>;
  ((forgedSupported.gate as Record<string, unknown>).clinical as Record<string, unknown>).delta = null;
  assert.deepEqual(recheckStoredGateVerdict(forgedSupported as never), { ok: false, code: 'EVALUATION_EVIDENCE_REQUIRED' });
  const safetyFailed = JSON.parse(JSON.stringify(base)) as Record<string, unknown>;
  ((safetyFailed.gate as Record<string, unknown>).clinical as Record<string, unknown>).safetyGatePassed = false;
  assert.deepEqual(recheckStoredGateVerdict(safetyFailed as never), { ok: false, code: 'EVALUATION_EVIDENCE_REQUIRED' });
  assert.equal(layers.length, 2);
  assert.equal(gate.ok, true);
});

test('MEDSTAT 篡改/遗漏 attempt：请求申报与服务端执行记录逐项对账，任一不符拒绝', () => {
  const good = gateInputOf();
  const serverAttempts = attemptsOf();
  // 篡改申报：把 case cx01 arm-script 的成功改为失败（申报与服务端执行记录不一致）。
  const tampered = good.attempts.map((attempt) =>
    attempt.caseId === 'cx01' && attempt.armId === 'arm-script' && attempt.attempt === 1
      ? { ...attempt, passed: false }
      : attempt);
  assert.throws(
    () => makeGate({ attempts: serverAttempts }).run({ ...good, attempts: tampered }),
    isCode('PREREGISTRATION_MISMATCH'),
  );
  // 遗漏申报：少报一条 attempt。
  assert.throws(
    () => makeGate({ attempts: serverAttempts }).run({ ...good, attempts: good.attempts.slice(0, -1) }),
    isCode('PREREGISTRATION_MISMATCH'),
  );
  // 多报申报：伪造一条服务端不存在的 attempt。
  assert.throws(
    () => makeGate({ attempts: serverAttempts }).run({
      ...good,
      attempts: [...good.attempts, {
        ...pairingLockOf('cx01'), caseId: 'cx01', armId: 'arm-script', clusterId: 'cluster-x', attempt: 9,
        runId: receiptRunIdOf('cx01', 'arm-script'), outcome: 'COMPLETE', passed: true,
      }],
    }),
    isCode('PREREGISTRATION_MISMATCH'),
  );
  // 服务端执行记录被篡改同样按不一致拒绝（不采信任何一方冒充）。
  const serverTampered = serverAttempts.map((attempt) =>
    attempt.caseId === 'cx01' && attempt.armId === 'arm-script' && attempt.attempt === 1
      ? { ...attempt, passed: false }
      : attempt);
  assert.throws(
    () => makeGate({ attempts: serverTampered }).run(good),
    isCode('PREREGISTRATION_MISMATCH'),
  );
});

test('MEDSTAT 污染三源按密封事实对账：缺失/篡改/未声明无历史/未覆盖样本均拒绝，空集合须密封无历史声明', () => {
  // 密封声明（空集合+无历史）与请求三源不一致（申报 seen 命中）→ 拒绝。
  assert.throws(
    () => makeGate().run({
      ...gateInputOf(),
      contamination: {
        clusters: [
          { clusterId: 'cluster-x', sampleIds: CASES_X },
          { clusterId: 'cluster-y', sampleIds: CASES_Y },
        ],
        seenIds: ['cx01'], knownMasterDigests: [], knownAuthors: [],
      },
    }),
    isCode('PREREGISTRATION_MISMATCH'),
  );
  // 密封声明非空但请求报空 → 同样不一致拒绝（禁止请求冒充清空污染源）。
  assert.throws(
    () => makeGate().run({
      ...gateInputOf({ seenIds: ['cx01'] }),
      contamination: {
        clusters: [
          { clusterId: 'cluster-x', sampleIds: CASES_X },
          { clusterId: 'cluster-y', sampleIds: CASES_Y },
        ],
        seenIds: [], knownMasterDigests: [], knownAuthors: [],
      },
    }),
    isCode('PREREGISTRATION_MISMATCH'),
  );
  // 污染材料整体缺失 / 某一源缺失 → 证据不足拒绝，不得缺省为空集合放行。
  const good = gateInputOf();
  assert.throws(
    () => makeGate().run({ ...good, contamination: undefined }),
    isCode('INSUFFICIENT_EVIDENCE'),
  );
  assert.throws(
    () => makeGate().run({
      ...good,
      contamination: {
        clusters: [
          { clusterId: 'cluster-x', sampleIds: CASES_X },
          { clusterId: 'cluster-y', sampleIds: CASES_Y },
        ],
        seenIds: [], knownMasterDigests: [],
      } as never,
    }),
    isCode('INSUFFICIENT_EVIDENCE'),
  );
  // 密封预登记缺污染基准声明 → 无法对账，拒绝。
  assert.throws(
    () => makeGate().run({ ...gateInputOf({ omitDeclaration: true }) }),
    isCode('INSUFFICIENT_EVIDENCE'),
  );
  // 空集合未显式声明 noHistory → 封存即拒绝。
  assert.throws(
    () => createPreregistration({
      evaluationSet: { setId: 'set-strata-1', cases: SAMPLE_PAIRINGS },
      pairingKeySpec: DEFAULT_PAIRING_KEY_SPEC,
      arms: ARMS,
      strata: { layers: STRATA_LAYERS },
      contaminationDeclaration: { seenIds: [], knownMasterDigests: [], knownAuthors: [] },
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
    }),
    isCode('PREREGISTRATION_INVALID'),
  );
  // 污染簇未覆盖全部样本 → 无法证明整簇阻断覆盖，按缺证拒绝。
  assert.throws(
    () => makeGate().run({
      ...good,
      contamination: {
        clusters: [{ clusterId: 'cluster-x', sampleIds: CASES_X }],
        seenIds: [], knownMasterDigests: [], knownAuthors: [],
      },
    }),
    isCode('INSUFFICIENT_EVIDENCE'),
  );
});

test('MEDSTAT 缺证与缺层/功效不足：缺 attempt 读口、缺层、minClusters 不足、B<2000 一律阻断', () => {
  const good = gateInputOf();
  // 服务端 attempt 读口未接线 → 闸不可用，不虚构 attempt 来源。
  assert.throws(
    () => makeGate({ actualAttempts: null }).run(good),
    isCode('ROLE_EVALUATION_GATE_UNAVAILABLE'),
  );
  // 读口缺证（undefined）或空集合 → 证据不足。
  assert.throws(
    () => makeGate({ actualAttempts: () => undefined }).run(good),
    isCode('INSUFFICIENT_EVIDENCE'),
  );
  assert.throws(
    () => makeGate({ actualAttempts: () => [] }).run(good),
    isCode('INSUFFICIENT_EVIDENCE'),
  );
  // beta 层无任何 attempt（缺层）→ 证据不足拒绝。
  assert.throws(
    () => makeGate({ attempts: attemptsOf({ omitBetaAttempts: true }) })
      .run(gateInputOf({ omitBetaAttempts: true })),
    isCode('INSUFFICIENT_EVIDENCE'),
  );
  // 已注册层功效不足（beta 要求 3 簇但仅 2 簇）→ 整体 INSUFFICIENT_EVIDENCE，不放行。
  const underpowered = makeGate().run(gateInputOf({ minClusters: { 'sheet:alpha': 2, 'sheet:beta': 3 } }));
  assert.equal(underpowered.ok, false);
  assert.equal(underpowered.code, 'INSUFFICIENT_EVIDENCE');
  const beta = underpowered.strata.layers.find((layer) => layer.layer === 'sheet:beta')!;
  assert.equal(beta.engineering.status, 'INSUFFICIENT_EVIDENCE');
  // 密封 strata 映射与样本不一致（旧版字符串数组无映射）→ 证据不足，禁止总平均替代。
  assert.throws(
    () => makeGate().run(gateInputOf({ strata: ['sheet:alpha', 'sheet:beta'] })),
    isCode('INSUFFICIENT_EVIDENCE'),
  );
  // B < 2000：映射形态预登记封存即拒。
  assert.throws(
    () => sealedPrereg({ B: 1999 }),
    isCode('INSUFFICIENT_EVIDENCE'),
  );
});

test('S6/r2 重试乱序不同 Run：主表按 attempt 1 计 0，重试只进副表不顶替主表', () => {
  const raw = attemptsOf({ outOfOrderRetry: true });
  const first = raw.find((attempt) => attempt.caseId === 'cx01' && attempt.armId === 'arm-script' && attempt.attempt === 1)!;
  const retry = raw.find((attempt) => attempt.caseId === 'cx01' && attempt.armId === 'arm-script' && attempt.attempt === 2)!;
  assert.notEqual(retry.runId, first.runId);
  const verdict = makeGate({ attempts: raw })
    .run(gateInputOf({ outOfOrderRetry: true }));
  // cx01 arm-script 先到 attempt 2（不同 Run 成功）、后到 attempt 1（TIMEOUT 失败）：主表取 1 计 0，
  // 副表保留 2 条且只有 attempt 1 是主记录；不因乱序或重试美化主表。
  const script = verdict.paired.arms.find((arm) => arm.armId === 'arm-script')!;
  assert.equal(script.samples, 24);
  assert.equal(script.attempts, 25);
  assert.equal(script.technicalFailures, 1);
  assert.equal(script.mainSuccesses, 11);
  assert.equal(verdict.ok, true);
});

test('S5/r2 分层临床：总体下界严格超过 δ 但某预注册层下界未严格超过 δ → 不得放行，工程结论独立', () => {
  const betaCases = new Set(STRATA_LAYERS[1]!.caseIds);
  const fakeBootstrap: PairedClusterBootstrapPort = (input) => {
    const cases = (input.pairs as readonly { caseId?: string }[]).map((pair) => pair.caseId ?? '');
    const isLayer = input.pairs.length === 12;
    const isBeta = isLayer && cases.every((caseId) => betaCases.has(caseId));
    const lowerBound = isBeta ? 0.02 : 0.2;
    return {
      status: 'OK',
      code: null,
      blocked: false,
      lowerBound,
      ci: [lowerBound, null],
      clusterCount: 2,
      pairCount: input.pairs.length,
      icc: null,
      meanDifference: lowerBound,
      params: {
        seed: input.seed, B: input.B ?? 2000, alpha: input.alpha ?? 0.05,
        prng: 'test', implementationVersion: 'test',
      },
    };
  };
  const gate = createRoleEvaluationGate({
    bootstrap: fakeBootstrap,
    actualRunFacts: () => runFacts(),
    actualAttempts: () => attemptsOf(),
    actualSafetyGate: () => ({ newCriticalClinicalErrors: 0, oldScenarioDegradation: false }),
    actualScoringReceipts: () => CASE_IDS.flatMap((sampleId) => ARMS.map((arm) => ({
      receiptId: `rc-${sampleId}-${arm.armId}`,
      sampleId,
      armId: arm.armId,
      runId: receiptRunIdOf(sampleId, arm.armId),
    }))),
    actualArmSnapshots: () => ARMS.map((arm) => ({
      armId: arm.armId,
      kind: arm.kind,
      snapshotDigest: SNAPSHOT_DIGESTS[arm.armId]!,
    })),
  });
  const verdict = gate.run(gateInputOf());
  // 工程结论独立：总体工程改善仍成立；临床分层下界未严格 > δ → 总体临床 UNDECIDED 且不放行。
  assert.equal(verdict.engineering.engineeringImprovement, true);
  assert.equal(verdict.clinical.status, 'CLINICAL_SIGNIFICANCE_UNDECIDED');
  assert.equal(verdict.clinical.clinicalSignificance, false);
  assert.equal(verdict.ok, false);
  assert.equal(verdict.code, 'CLINICAL_SIGNIFICANCE_UNDECIDED');
  const alpha = verdict.strata.layers.find((layer) => layer.layer === 'sheet:alpha')!;
  const beta = verdict.strata.layers.find((layer) => layer.layer === 'sheet:beta')!;
  assert.equal(alpha.clinical.status, 'CLINICAL_SIGNIFICANCE_SUPPORTED');
  assert.equal(beta.clinical.status, 'CLINICAL_SIGNIFICANCE_UNDECIDED');
});
