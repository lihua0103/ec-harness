/** EL-16 真实评测闸用例：真实预登记 + 真实配对分析 + scripts/lib/statistics/cluster-bootstrap.mjs
 *  真实统计实现，经内存读写端口接 role-evaluation-service，覆盖正向放行与污染簇、安全闸、
 *  事后改判据、B 不足、簇数不足、重试回填、runId 绑定、缺闸输入/接线、旧回执不重用等反例。 */
import test from 'node:test';
import assert from 'node:assert/strict';
// @ts-expect-error 非包依赖的纯函数 JS 统计模块（src 不直接依赖，测试经端口注入真实实现）。
import pairedClusterBootstrap from '../../../scripts/lib/statistics/cluster-bootstrap.mjs';
import { PlatformError } from '../src/registry.js';
import { AuthorizationError, type Principal } from '../src/policy.js';
import { DirectoryAccessPolicy } from '../src/identity-access.js';
import { createPreregistration, DEFAULT_PAIRING_KEY_SPEC } from '../src/training/preregistration.js';
import {
  createRoleEvaluationGate,
  gatePublicVerdict,
  gateVerdictFromJson,
  recheckStoredGateVerdict,
  storedVerdictOf,
  type ActualAttemptFact,
  type ActualAttemptsPort,
  type ActualSafetyGatePort,
  type PairedClusterBootstrapPort,
  type RoleEvaluationGateInput,
} from '../src/training/role-evaluation-gate.js';
import { wireRoleEvaluationGateService } from '../src/training/role-evaluation-wiring.js';
import { createRoleEvaluationService } from '../src/training/role-evaluation-service.js';
import {
  handleRoleEvaluationRequest,
  type RoleEvaluationRouteDeps,
} from '../src/training/role-evaluation-routes.js';
import {
  createRoleEvaluationPreregistrations,
  roleEvaluationPreregistrationGetById,
} from '../src/training/role-evaluation-preregistration.js';
import type {
  RoleEvaluationRunRecord,
  RoleEvaluationSetRecord,
} from '../src/training/role-evaluation-store.js';
import type { EvaluationCase } from '../src/training/evaluation-set.js';
import type { PgConnection } from '../src/pg/pg-connection.js';

const CLUSTER_A_CASES = Array.from({ length: 10 }, (_, index) => `case-a${String(index + 1).padStart(2, '0')}`);
const CLUSTER_B_CASES = Array.from({ length: 10 }, (_, index) => `case-b${String(index + 1).padStart(2, '0')}`);
const CASE_IDS = [...CLUSTER_A_CASES, ...CLUSTER_B_CASES];
/** S4a 预登记样本五字段配对锁：每个预登记用例逐项锁定，评测闸不得仅按 caseId 交集/自报配对。 */
const pairingLockOf = (caseId: string) => ({
  sourceFamilyId: 'family-syn-1',
  caseId,
  inputDigest: 'a'.repeat(64),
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
  'arm-collab': 'c'.repeat(64),
  'arm-single': 'd'.repeat(64),
  'arm-script': 'e'.repeat(64),
};
/** S5/r2 逐 (sample,arm) 唯一可信 Run 事实 id：一个 Run 不得复用给多样本×臂评分回执。 */
const receiptRunIdOf = (sampleId: string, armId: string): string => `run-${sampleId}-${armId}`;
const ALL_RUN_IDS = CASE_IDS.flatMap((caseId) => ARMS.map((arm) => receiptRunIdOf(caseId, arm.armId)));
const retryRunIdOf = (sampleId: string, armId: string): string => `retry-${sampleId}-${armId}`;
const RETRY_RUN_IDS = CASE_IDS.map((caseId) => retryRunIdOf(caseId, 'arm-script'));
const ALL_KNOWN_RUN_IDS = [...ALL_RUN_IDS, ...RETRY_RUN_IDS];

/** MEDSTAT 分层：两个已注册 sheet 语义层，每层 10 个 case 跨两项目簇（各 5），互不重叠。 */
const STRATA_LAYERS = [
  { layer: 'sheet:dm', caseIds: [...CLUSTER_A_CASES.slice(0, 5), ...CLUSTER_B_CASES.slice(0, 5)] },
  { layer: 'sheet:dbd', caseIds: [...CLUSTER_A_CASES.slice(5), ...CLUSTER_B_CASES.slice(5)] },
];

/** 控制臂通过集合：cluster-a 过 2、cluster-b 过 3 → 簇均差 0.8 / 0.7。 */
const CONTROL_PASSES = new Set(['case-a01', 'case-a02', 'case-b01', 'case-b02', 'case-b03']);

/** 密封污染基准声明：默认三源空集合且显式 noHistory；seenIds 命中测试按声明固化。 */
const contaminationDeclarationOf = (seenIds: readonly string[] = []) => ({
  seenIds: [...seenIds],
  knownMasterDigests: [],
  knownAuthors: [],
  noHistory: {
    seenIds: seenIds.length === 0,
    knownMasterDigests: true,
    knownAuthors: true,
  },
});

/** 密封预登记：B=2000、种子固定、δ=0.05、最小簇数 2、臂含处理/对照声明、strata 映射与污染基准。 */
const sealedPrereg = (extra: { delta?: number | null; seenIds?: readonly string[] } = {}) =>
  createPreregistration({
    evaluationSet: { setId: 'set-gate-1', cases: SAMPLE_PAIRINGS },
    pairingKeySpec: DEFAULT_PAIRING_KEY_SPEC,
    arms: ARMS,
    strata: { layers: STRATA_LAYERS },
    contaminationDeclaration: contaminationDeclarationOf(extra.seenIds),
    primaryMetric: 'first-attempt-pass',
    delta: extra.delta === undefined ? 0.05 : extra.delta,
    stoppingRule: 'single-shot-no-retry',
    power: { target: 0.8 },
    seed: 20261222,
    B: 2000,
    minClusters: 2,
    sensitivityPlan: ['exclude', 'worst-case', 'best-case'],
    lockedData: 'synthetic-fixed-v1',
    lockedApp: 'app-fixed-v1',
    lockedBudget: 'budget-fixed-v1',
    lockedModelPolicy: 'model-fixed-v1',
    lockedKnowledgeVersion: 'knowledge-fixed-v1',
    lockedRoleVersions: [{ roleId: 'dm', version: '2' }],
    now: '2026-12-22T00:00:00.000Z',
  }).seal();

/** 全部 attempt：每 case×臂一次；arm-script 对 retryCase 追加一次重试（首败后重试成功）。 */
const attemptsOf = (options: { allInOneCluster?: boolean; retryCase?: string } = {}) => {
  const attempts: Array<{
    sourceFamilyId: string;
    caseId: string;
    inputDigest: string;
    template: string;
    scenario: string;
    armId: string;
    clusterId: string;
    attempt: number;
    runId: string;
    outcome: string;
    passed?: boolean;
    technicalFailure?: boolean;
  }> = [];
  for (const caseId of CASE_IDS) {
    const clusterId = options.allInOneCluster === true || caseId.startsWith('case-a') ? 'cluster-a' : 'cluster-b';
    for (const arm of ARMS) {
      const isRetryCase = options.retryCase === caseId && arm.armId === 'arm-script';
      attempts.push({
        ...pairingLockOf(caseId),
        caseId,
        armId: arm.armId,
        clusterId,
        attempt: 1,
        runId: receiptRunIdOf(caseId, arm.armId),
        outcome: isRetryCase ? 'TIMEOUT' : 'COMPLETE',
        passed: isRetryCase ? undefined : arm.armId === 'arm-collab' || arm.armId === 'arm-single' || CONTROL_PASSES.has(caseId),
        technicalFailure: isRetryCase,
      });
      if (isRetryCase) {
        attempts.push({
          ...pairingLockOf(caseId),
          caseId,
          armId: arm.armId,
          clusterId,
          attempt: 2,
          runId: retryRunIdOf(caseId, arm.armId),
          outcome: 'COMPLETE',
          passed: true,
        });
      }
    }
  }
  return attempts;
};

const gateInputOf = (options: {
  delta?: number | null;
  allInOneCluster?: boolean;
  retryCase?: string;
  seenIds?: string[];
  safetyGate?: { newCriticalClinicalErrors: number; oldScenarioDegradation: boolean } | null;
  criteriaB?: number;
  receiptRunId?: string;
} = {}): RoleEvaluationGateInput => ({
  preregistration: sealedPrereg({ delta: options.delta, seenIds: options.seenIds }),
  preregistrationId: 'prereg-gate-1',
  preregistrationBinding: { tenantId: 'tenant-eval-1', projectId: 'proj-eval-1' },
  actual: {
    runIds: options.retryCase === undefined
      ? ALL_RUN_IDS
      : [...ALL_RUN_IDS, retryRunIdOf(options.retryCase, 'arm-script')],
    sampleIds: CASE_IDS,
    scoringReceipts: CASE_IDS.flatMap((sampleId) =>
      ARMS.map((arm) => ({
        receiptId: `rc-${sampleId}-${arm.armId}`,
        sampleId,
        armId: arm.armId,
        runId: options.receiptRunId ?? receiptRunIdOf(sampleId, arm.armId),
      })),
    ),
    lockedData: 'synthetic-fixed-v1',
    lockedApp: 'app-fixed-v1',
    lockedBudget: 'budget-fixed-v1',
    lockedModelPolicy: 'model-fixed-v1',
    lockedKnowledgeVersion: 'knowledge-fixed-v1',
    lockedRoleVersions: [{ roleId: 'dm', version: '2' }],
    ...(options.criteriaB === undefined ? {} : { criteria: { B: options.criteriaB } }),
  },
  armSnapshots: ARMS.map((arm) => ({
    armId: arm.armId,
    kind: arm.kind,
    snapshotDigest: SNAPSHOT_DIGESTS[arm.armId]!,
  })),
  attempts: attemptsOf(options),
  contamination: {
    clusters: options.allInOneCluster === true
      ? [{ clusterId: 'cluster-a', sampleIds: CASE_IDS }]
      : [
        { clusterId: 'cluster-a', sampleIds: CLUSTER_A_CASES },
        { clusterId: 'cluster-b', sampleIds: CLUSTER_B_CASES },
      ],
    seenIds: options.seenIds ?? [],
    knownMasterDigests: [],
    knownAuthors: [],
  },
  safetyGate: options.safetyGate === undefined
    ? { newCriticalClinicalErrors: 0, oldScenarioDegradation: false }
    : options.safetyGate,
});

const withFlagOn = (body: () => void | Promise<void>): Promise<void> | void => {
  const previous = process.env.EVAL_PREREG_V1;
  process.env.EVAL_PREREG_V1 = '1';
  try {
    return body();
  } finally {
    if (previous === undefined) delete process.env.EVAL_PREREG_V1;
    else process.env.EVAL_PREREG_V1 = previous;
  }
};

/** 异步用例版开关包装：等 body 真正结束后再恢复开关（同步 finally 会在 await 前被抢先执行）。 */
const withFlagOnAsync = async (body: () => Promise<void>): Promise<void> => {
  const previous = process.env.EVAL_PREREG_V1;
  process.env.EVAL_PREREG_V1 = '1';
  try {
    await body();
  } finally {
    if (previous === undefined) delete process.env.EVAL_PREREG_V1;
    else process.env.EVAL_PREREG_V1 = previous;
  }
};

/** 预登记表专用假库：只实现本模块用到的 prepare/exec 语义，行存内存 Map（含租户/项目绑定列）。 */
const fakePreregDb = () => {
  const rows = new Map<string, Record<string, unknown>>();
  const db = {
    prepare(sql: string) {
      return {
        get: (id: unknown) => rows.get(String(id)),
        all: (...args: unknown[]) => {
          if (sql.includes('WHERE set_id=? AND role_id=? AND scenario_id=? AND tenant_id=? AND project_id=? AND created_by=?')) {
            return [...rows.values()].filter((row) =>
              row.set_id === args[0] && row.role_id === args[1] && row.scenario_id === args[2]
              && row.tenant_id === args[3] && row.project_id === args[4] && row.created_by === args[5]);
          }
          return [...rows.values()];
        },
        run: (...args: unknown[]) => {
          if (sql.includes('INSERT INTO role_evaluation_preregistrations')) {
            const id = String(args[0]);
            if (rows.has(id)) {
              throw new Error('duplicate key value violates unique constraint "role_evaluation_preregistrations_pkey"');
            }
            rows.set(id, {
              preregistration_id: args[0],
              digest: args[1],
              set_id: args[2],
              role_id: args[3],
              scenario_id: args[4],
              content: args[5],
              registered_at: args[6],
              created_by: args[7],
              tenant_id: args[8],
              project_id: args[9],
            });
          }
          return { changes: 1 };
        },
      };
    },
    exec: () => undefined,
  };
  return { db: db as unknown as PgConnection, rows };
};

/** 内存读写端口：不落盘不联网；时钟固定递增；默认带真实评测闸与预登记留档端口。 */
const memoryDeps = (options: { gate?: ReturnType<typeof createRoleEvaluationGate> | null } = {}) => {
  const sets = new Map<string, RoleEvaluationSetRecord>();
  const runs: RoleEvaluationRunRecord[] = [];
  let clock = 0;
  const prereg = fakePreregDb();
  const preregistrations = createRoleEvaluationPreregistrations({
    db: prereg.db,
    now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, clock++)).toISOString(),
    // 预登记留档端口的「同内容重试 / 合法新轮」判断读取本内存评测记录。
    evaluationRunsFor: (setId: string) => runs.filter((run) => run.setId === setId),
  });
  return {
    prereg,
    preregistrations,
    get: (setId: string) => sets.get(setId),
    getByRoleScenario: (roleId: string, scenarioId: string) =>
      [...sets.values()].find((record) => record.roleId === roleId && record.scenarioId === scenarioId),
    list: (filter: { roleId?: string; scenarioId?: string }) =>
      [...sets.values()].filter((record) =>
        (filter.roleId === undefined || record.roleId === filter.roleId)
        && (filter.scenarioId === undefined || record.scenarioId === filter.scenarioId)),
    insert: (record: RoleEvaluationSetRecord) => sets.set(record.setId, record),
    update: (record: RoleEvaluationSetRecord, expectedRevision: number) => {
      const current = sets.get(record.setId);
      if (current === undefined || current.revision !== expectedRevision) {
        throw new PlatformError('ROLE_EVALUATION_REVISION_STALE', `修订号不符: ${record.setId}`);
      }
      record.revision = expectedRevision + 1;
      sets.set(record.setId, record);
      return record.revision;
    },
    markLocked: (record: RoleEvaluationSetRecord, expectedRevision: number) => {
      const current = sets.get(record.setId);
      if (current === undefined || current.revision !== expectedRevision) {
        throw new PlatformError('ROLE_EVALUATION_REVISION_STALE', `修订号不符: ${record.setId}`);
      }
      sets.set(record.setId, { ...record });
    },
    runInsert: (record: RoleEvaluationRunRecord) => runs.push(record),
    runListFor: (setId: string) => runs.filter((run) => run.setId === setId),
    gate: options.gate === null ? undefined : options.gate ?? realGate(),
    preregistrationGet: (preregistrationId: string) =>
      roleEvaluationPreregistrationGetById(prereg.db, preregistrationId),
    now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, clock++)).toISOString(),
  };
};

/** 去掉客户端回显的预登记对象与受信绑定，只留 preregistrationId 等对账材料（服务端只认留档）。 */
const gateBodyOf = (options?: Parameters<typeof gateInputOf>[0]): Record<string, unknown> => {
  const body = { ...gateInputOf(options) } as Record<string, unknown>;
  delete body.preregistration;
  delete body.preregistrationBinding;
  return body;
};

/** 受信评测上下文（路由按鉴权主体租户 + 预登记留档项目授权后传入）。 */
const SCOPE = { tenantId: 'tenant-eval-1', projectId: 'proj-eval-1' } as const;

/** 预登记登记入参（不含受信绑定）；供直接登记与路由登记共用。 */
const preregBodyOf = (input: {
  setId: string; roleId?: string; scenarioId?: string; patch?: Record<string, unknown>;
}): Record<string, unknown> => ({
  evaluationSet: { setId: input.setId, cases: SAMPLE_PAIRINGS },
  pairingKeySpec: DEFAULT_PAIRING_KEY_SPEC,
  arms: ARMS,
  strata: { layers: STRATA_LAYERS },
  contaminationDeclaration: contaminationDeclarationOf(),
  primaryMetric: 'first-attempt-pass',
  delta: 0.05,
  stoppingRule: 'single-shot-no-retry',
  power: { target: 0.8 },
  seed: 20261222,
  B: 2000,
  minClusters: 2,
  sensitivityPlan: ['exclude', 'worst-case', 'best-case'],
  lockedData: 'synthetic-fixed-v1',
  lockedApp: 'app-fixed-v1',
  lockedBudget: 'budget-fixed-v1',
  lockedModelPolicy: 'model-fixed-v1',
  lockedKnowledgeVersion: 'knowledge-fixed-v1',
  lockedRoleVersions: [{ roleId: 'dm', version: '2' }],
  setId: input.setId,
  roleId: input.roleId ?? 'dm',
  scenarioId: input.scenarioId ?? 'scenario-s1',
  ...input.patch,
});

/** 在预登记留档端口登记一份与目标评测集绑定（同租户/项目）的预登记，返回 id。 */
const registerPrereg = (
  deps: ReturnType<typeof memoryDeps>,
  input: {
    setId: string; roleId?: string; scenarioId?: string;
    tenantId?: string; projectId?: string; patch?: Record<string, unknown>;
  },
): string => {
  const created = deps.preregistrations.register(preregBodyOf(input), 'qc-1', {
    tenantId: input.tenantId ?? 'tenant-eval-1',
    projectId: input.projectId ?? 'proj-eval-1',
  });
  return created.preregistrationId;
};

/** 服务端实际运行事实读口（内存台账）：默认 run-eval-1 在预登记封存之后创建、租户与项目身份一致；
 *  用例可传 rows 覆盖（缺证 / 早于预登记 / 租户或项目身份缺失、异时区、无效时刻或不一致）或传 null 模拟读口未接线。 */
type RunFactRow = { createdAt: string; projectId: string | null; tenantId?: string | null };

/** 默认运行事实行：runIds 全部达标；用例可按 runId 覆盖单条或整体替换 createdAt 等。 */
const runFactRowsOf = (
  overrides: Record<string, RunFactRow> = {},
  base: RunFactRow = { createdAt: '2026-12-22T01:00:00.000Z', projectId: 'proj-eval-1' },
  runIds: readonly string[] = ALL_KNOWN_RUN_IDS,
): Record<string, RunFactRow> => {
  const rows: Record<string, RunFactRow> = {};
  for (const runId of runIds) rows[runId] = overrides[runId] ?? base;
  return rows;
};

const memoryRunFacts = (
  rows: Record<string, RunFactRow> = runFactRowsOf(),
) =>
  (runId: string) => {
    const row = rows[runId];
    if (row === undefined) return undefined;
    return {
      runId,
      createdAt: row.createdAt,
      tenantId: row.tenantId === undefined ? 'tenant-eval-1' : row.tenantId,
      projectId: row.projectId,
    };
  };

const SAFETY_GATE_PASSED = { newCriticalClinicalErrors: 0, oldScenarioDegradation: false } as const;

const realGate = (options: {
  actualRunFacts?: ReturnType<typeof memoryRunFacts> | null;
  attempts?: ReturnType<typeof attemptsOf>;
  actualAttempts?: ActualAttemptsPort | null;
  /** 受信安全闸事实：缺省通过；null 表示受信来源缺证（undefined）；actualSafetyGate: null 表示读口未接线。 */
  safetyGateFacts?: { newCriticalClinicalErrors: number; oldScenarioDegradation: boolean } | null;
  actualSafetyGate?: ActualSafetyGatePort | null;
} = {}) =>
  createRoleEvaluationGate({
    bootstrap: pairedClusterBootstrap as unknown as PairedClusterBootstrapPort,
    ...(options.actualRunFacts === null ? {} : { actualRunFacts: options.actualRunFacts ?? memoryRunFacts() }),
    ...(options.actualAttempts === null
      ? {}
      : { actualAttempts: options.actualAttempts ?? (() => options.attempts ?? attemptsOf()) }),
    ...(options.actualSafetyGate === null ? {} : {
      actualSafetyGate: options.actualSafetyGate ?? (() => (
        options.safetyGateFacts === undefined ? { ...SAFETY_GATE_PASSED }
          : options.safetyGateFacts === null ? undefined : options.safetyGateFacts
      )),
    }),
    // S11R3：受信评分回执与三臂快照独立读口（固定独立事实；负例用例可显式覆盖）。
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

const evaluationCases = (): EvaluationCase[] =>
  CASE_IDS.map((caseId) => ({
    caseId,
    roleId: 'dm',
    scenarioId: 'scenario-s1',
    scoringKeyRef: `scoring-key:${caseId}`,
    // case-a01/a02 构成盲测配对：集合校验要求留出集非空且留出用例有成对盲测用例。
    ...(caseId === 'case-a01' ? { blindPairWith: 'case-a02' } : {}),
    ...(caseId === 'case-a02' ? { blindPairWith: 'case-a01' } : {}),
  }));

const HOLDOUT = ['case-a01'];

const evalSetBodyOf = () => ({
  roleId: 'dm',
  scenarioId: 'scenario-s1',
  cases: evaluationCases(),
  holdoutCaseIds: HOLDOUT,
  minPassRate: 0.5,
  minSamples: 2,
  masterDigest: 'a'.repeat(64),
});

/** 内存路由依赖：与 memoryDeps 共享同一内存读写端口；授权用真实策略（含项目范围）。 */
const routeDepsOf = (
  deps: ReturnType<typeof memoryDeps>,
  authorize: RoleEvaluationRouteDeps['authorize'],
  service = createRoleEvaluationService(deps),
): RoleEvaluationRouteDeps => ({
  service,
  get: deps.get,
  list: deps.list,
  runListFor: deps.runListFor,
  authorize,
  preregistrations: deps.preregistrations,
});

const callRoute = (
  deps: RoleEvaluationRouteDeps,
  method: string,
  path: string,
  body: unknown,
  principal: Principal,
) => {
  const url = new URL(path, 'http://127.0.0.1');
  return handleRoleEvaluationRequest(deps, {
    method,
    segments: url.pathname.split('/').filter(Boolean),
    query: url.searchParams,
    readJsonBody: async () => body,
    principal,
  });
};

test('正向：预登记对账通过、无污染、达准入、工程下界>0 且安全闸通过 → 放行且工程/临床分层正确', () => {
  const verdict = realGate().run(gateInputOf());
  assert.equal(verdict.ok, true);
  assert.equal(verdict.code, undefined);
  assert.equal(verdict.engineering.engineeringImprovement, true);
  assert.equal(verdict.engineering.clinicalSignificance, false);
  assert.equal(verdict.clinical.status, 'CLINICAL_SIGNIFICANCE_SUPPORTED');
  assert.equal(verdict.clinical.safetyGatePassed, true);
  assert.equal(verdict.bootstrap.status, 'OK');
  assert.ok((verdict.bootstrap.lowerBound ?? 0) > 0);
  assert.equal(verdict.bootstrap.clusterCount, 2);
  assert.ok(verdict.bootstrap.params.B >= 2000);
  assert.equal(verdict.paired.admission.admitted, true);
  assert.equal(verdict.samples, 20);
  assert.equal(verdict.paired.arms.length, 3);
  assert.ok(verdict.sensitivity.estimates.exclude.meanDifference !== null);
  assert.match(verdict.preregistrationDigest, /^[0-9a-f]{64}$/);
});

test('正向：δ 未预登记 → 工程放行但临床意义 UNDECIDED，不因工程下界推导临床结论', () => {
  const verdict = realGate().run(gateInputOf({ delta: null }));
  assert.equal(verdict.ok, true);
  assert.equal(verdict.engineering.engineeringImprovement, true);
  assert.equal(verdict.clinical.status, 'CLINICAL_SIGNIFICANCE_UNDECIDED');
  assert.equal(verdict.clinical.reason, '未预登记临床意义 δ');
});

test('反向：污染簇整簇阻断（seen ID 命中即全簇阻断，不放行）', () => {
  const verdict = realGate().run(gateInputOf({ seenIds: ['case-b01'] }));
  assert.equal(verdict.ok, false);
  assert.equal(verdict.code, 'CLUSTER_CONTAMINATED_BLOCKED');
  assert.deepEqual(verdict.contamination.blockedClusters, ['cluster-b']);
});

test('反向：安全闸未过（临床关键错误新增非 0）→ 不放行，客户端自报通过不采信', () => {
  const verdict = realGate({
    safetyGateFacts: { newCriticalClinicalErrors: 1, oldScenarioDegradation: false },
  }).run(gateInputOf({ safetyGate: { newCriticalClinicalErrors: 0, oldScenarioDegradation: false } }));
  assert.equal(verdict.ok, false);
  assert.equal(verdict.code, 'CLINICAL_SAFETY_GATE_FAILED');
  assert.equal(verdict.clinical.status, 'CLINICAL_SIGNIFICANCE_UNDECIDED');
  assert.equal(verdict.clinical.safetyGatePassed, false);
});

test('反向：安全闸证据缺失或读口未接线 → fail-closed 不放行，客户端自报通过不采信', () => {
  const missingFact = realGate({ safetyGateFacts: null }).run(gateInputOf());
  assert.equal(missingFact.ok, false);
  assert.equal(missingFact.code, 'CLINICAL_SAFETY_GATE_FAILED');
  assert.equal(missingFact.clinical.safetyGatePassed, false);
  const unwired = realGate({ actualSafetyGate: null }).run(gateInputOf({
    safetyGate: { newCriticalClinicalErrors: 0, oldScenarioDegradation: false },
  }));
  assert.equal(unwired.ok, false);
  assert.equal(unwired.code, 'CLINICAL_SAFETY_GATE_FAILED');
  assert.equal(unwired.clinical.safetyGatePassed, false);
});

test('反向：事后改判据（B 改为 4000）→ PREREGISTRATION_MISMATCH 拒绝', () => {
  assert.throws(
    () => realGate().run(gateInputOf({ criteriaB: 4000 })),
    (error: unknown) => error instanceof PlatformError && error.code === 'PREREGISTRATION_MISMATCH',
  );
});

test('反向：评分回执绑定未登记 Run ID → PREREGISTRATION_MISMATCH 拒绝', () => {
  assert.throws(
    () => realGate().run(gateInputOf({ receiptRunId: 'run-other' })),
    (error: unknown) => error instanceof PlatformError && error.code === 'PREREGISTRATION_MISMATCH',
  );
});

test('反向：B < 2000 → 预登记创建即 INSUFFICIENT_EVIDENCE', () => {
  assert.throws(
    () => createPreregistration({
      evaluationSet: { setId: 'set-gate-1', caseIds: CASE_IDS },
      pairingKeySpec: DEFAULT_PAIRING_KEY_SPEC,
      arms: ARMS,
      strata: ['cluster-a'],
      primaryMetric: 'first-attempt-pass',
      stoppingRule: 'single-shot-no-retry',
      power: { target: 0.8 },
      seed: 1,
      B: 1999,
      minClusters: 2,
      sensitivityPlan: ['exclude', 'worst-case', 'best-case'],
      lockedData: 'd',
      lockedApp: 'a',
      lockedBudget: 'b',
      lockedModelPolicy: 'm',
      lockedKnowledgeVersion: 'k',
      lockedRoleVersions: [{ roleId: 'dm', version: '2' }],
    }),
    (error: unknown) => error instanceof PlatformError && error.code === 'INSUFFICIENT_EVIDENCE',
  );
});

test('反向：簇数不足（全部样本单簇）→ bootstrap BLOCKED，不放行', () => {
  const verdict = realGate({ attempts: attemptsOf({ allInOneCluster: true }) })
    .run(gateInputOf({ allInOneCluster: true }));
  assert.equal(verdict.ok, false);
  assert.equal(verdict.code, 'INSUFFICIENT_EVIDENCE');
  assert.equal(verdict.bootstrap.clusterCount, 1);
  assert.equal(verdict.bootstrap.status, 'BLOCKED');
});

test('反向：重试不回填主表（首败 TIMEOUT 计 0，副表保留全部 attempt）', () => {
  const verdict = realGate({ attempts: attemptsOf({ retryCase: 'case-a01' }) })
    .run(gateInputOf({ retryCase: 'case-a01' }));
  assert.equal(verdict.ok, true);
  const analysis = verdict.paired;
  const scriptArm = analysis.arms.find((arm) => arm.armId === 'arm-script');
  assert.equal(scriptArm?.attempts, 21);
  assert.equal(scriptArm?.samples, 20);
  assert.equal(scriptArm?.mainSuccesses, CONTROL_PASSES.size - 1);
  assert.equal(scriptArm?.technicalFailures, 1);
});

test('接入服务：开关开启时 evaluate 走评测闸、结论落库、promotionGate 只认评测闸回执', () => {
  withFlagOn(() => {
    const deps = memoryDeps();
    const service = createRoleEvaluationService(deps);
    const created = service.createSet({
      roleId: 'dm',
      scenarioId: 'scenario-s1',
      cases: evaluationCases(),
      holdoutCaseIds: HOLDOUT,
      minPassRate: 0.5,
      minSamples: 2,
      masterDigest: 'a'.repeat(64),
    }, 'qc-1');
    service.lockSet(created.setId, 1, 'qc-1');
    const preregistrationId = registerPrereg(deps, { setId: created.setId });
    const verdict = service.evaluate(created.setId, [], 'qc-1', {
      ...gateBodyOf(),
      preregistrationId,
    } as unknown as Parameters<typeof service.evaluate>[3], SCOPE);
    assert.equal(verdict.ok, true);
    const stored = deps.runListFor(created.setId)[0]!;
    assert.equal(stored.samples, 20);
    const parsed = JSON.parse(stored.verdict) as { kind: string; ok: boolean; gate: { preregistrationDigest: string } };
    assert.equal(parsed.kind, 'role-evaluation-gate/v1');
    assert.match(parsed.gate.preregistrationDigest, /^[0-9a-f]{64}$/);
    assert.equal(service.latestVerdict('dm', 'scenario-s1')?.ok, true);
    assert.equal(service.promotionGate('dm', 'scenario-s1').allowed, true);
  });
});

test('CR03：未登记的预登记 id → ROLE_EVALUATION_PREREG_NOT_FOUND，不留放行记录', () => {
  withFlagOn(() => {
    const deps = memoryDeps();
    const service = createRoleEvaluationService(deps);
    const created = service.createSet({
      roleId: 'dm',
      scenarioId: 'scenario-s1',
      cases: evaluationCases(),
      holdoutCaseIds: HOLDOUT,
      minPassRate: 0.5,
      minSamples: 2,
      masterDigest: 'a'.repeat(64),
    }, 'qc-1');
    service.lockSet(created.setId, 1, 'qc-1');
    assert.throws(
      () => service.evaluate(created.setId, [], 'qc-1', {
        ...gateBodyOf(),
        preregistrationId: 'prereg-not-registered',
      } as unknown as Parameters<typeof service.evaluate>[3], SCOPE),
      (error: unknown) => error instanceof PlatformError
        && error.code === 'ROLE_EVALUATION_PREREG_NOT_FOUND',
    );
  });
});

test('CR03：预登记绑定其他评测集/角色 → PREREGISTRATION_MISMATCH', () => {
  withFlagOn(() => {
    const deps = memoryDeps();
    const service = createRoleEvaluationService(deps);
    const created = service.createSet({
      roleId: 'dm',
      scenarioId: 'scenario-s1',
      cases: evaluationCases(),
      holdoutCaseIds: HOLDOUT,
      minPassRate: 0.5,
      minSamples: 2,
      masterDigest: 'a'.repeat(64),
    }, 'qc-1');
    service.lockSet(created.setId, 1, 'qc-1');
    const preregistrationId = registerPrereg(deps, { setId: 'other-set', roleId: 'other-role' });
    assert.throws(
      () => service.evaluate(created.setId, [], 'qc-1', {
        ...gateBodyOf(),
        preregistrationId,
      } as unknown as Parameters<typeof service.evaluate>[3], SCOPE),
      (error: unknown) => error instanceof PlatformError && error.code === 'PREREGISTRATION_MISMATCH',
    );
  });
});

test('CR03：留档内容被篡改（摘要复算不符）→ PREREGISTRATION_DIGEST_INVALID', () => {
  withFlagOn(() => {
    const deps = memoryDeps();
    const service = createRoleEvaluationService(deps);
    const created = service.createSet({
      roleId: 'dm',
      scenarioId: 'scenario-s1',
      cases: evaluationCases(),
      holdoutCaseIds: HOLDOUT,
      minPassRate: 0.5,
      minSamples: 2,
      masterDigest: 'a'.repeat(64),
    }, 'qc-1');
    service.lockSet(created.setId, 1, 'qc-1');
    const preregistrationId = registerPrereg(deps, { setId: created.setId });
    // 直接篡改留档 content（模拟事后造预登记），复算摘要与登记摘要不符必须拒绝。
    const row = deps.prereg.rows.get(preregistrationId)!;
    const tampered = JSON.parse(String(row.content)) as Record<string, unknown>;
    tampered.seed = 1;
    row.content = JSON.stringify(tampered);
    assert.throws(
      () => service.evaluate(created.setId, [], 'qc-1', {
        ...gateBodyOf(),
        preregistrationId,
      } as unknown as Parameters<typeof service.evaluate>[3], SCOPE),
      (error: unknown) => error instanceof PlatformError
        && error.code === 'PREREGISTRATION_DIGEST_INVALID',
    );
  });
});

test('CR04：闸拒绝尝试落脱敏审计（只记失败码），错误原样上抛', () => {
  withFlagOn(() => {
    const deps = memoryDeps();
    const service = createRoleEvaluationService(deps);
    const created = service.createSet({
      roleId: 'dm',
      scenarioId: 'scenario-s1',
      cases: evaluationCases(),
      holdoutCaseIds: HOLDOUT,
      minPassRate: 0.5,
      minSamples: 2,
      masterDigest: 'a'.repeat(64),
    }, 'qc-1');
    service.lockSet(created.setId, 1, 'qc-1');
    const preregistrationId = registerPrereg(deps, { setId: created.setId });
    assert.throws(
      () => service.evaluate(created.setId, [], 'qc-1', {
        ...gateBodyOf({ criteriaB: 4000 }),
        preregistrationId,
      } as unknown as Parameters<typeof service.evaluate>[3], SCOPE),
      (error: unknown) => error instanceof PlatformError && error.code === 'PREREGISTRATION_MISMATCH',
    );
    const audit = deps.runListFor(created.setId)[0]!;
    assert.equal(audit.samples, null);
    const verdict = JSON.parse(audit.verdict) as { ok: boolean; code: string };
    assert.equal(verdict.ok, false);
    assert.equal(verdict.code, 'PREREGISTRATION_MISMATCH');
  });
});

test('CR05：NODE_ENV 未设也做结构复核——落库结论被篡改后 promotionGate 不放行', () => {
  withFlagOn(() => {
    delete process.env.NODE_ENV;
    const deps = memoryDeps();
    const service = createRoleEvaluationService(deps);
    const created = service.createSet({
      roleId: 'dm',
      scenarioId: 'scenario-s1',
      cases: evaluationCases(),
      holdoutCaseIds: HOLDOUT,
      minPassRate: 0.5,
      minSamples: 2,
      masterDigest: 'a'.repeat(64),
    }, 'qc-1');
    service.lockSet(created.setId, 1, 'qc-1');
    const preregistrationId = registerPrereg(deps, { setId: created.setId });
    service.evaluate(created.setId, [], 'qc-1', {
      ...gateBodyOf(),
      preregistrationId,
    } as unknown as Parameters<typeof service.evaluate>[3], SCOPE);
    assert.equal(service.promotionGate('dm', 'scenario-s1').allowed, true);
    // 篡改落库结论：放大 samples 后结构自洽性复核必须拒绝，不能信存档断言。
    const stored = deps.runListFor(created.setId)[0]!;
    const parsed = JSON.parse(stored.verdict) as Record<string, unknown>;
    parsed.samples = 999;
    stored.verdict = JSON.stringify(parsed);
    assert.equal(service.promotionGate('dm', 'scenario-s1').allowed, false);
  });
});

test('接入服务：开关开启时旧口径回执不重用（promotionGate 不放行）', () => {
  withFlagOn(() => {
    const deps = memoryDeps();
    const service = createRoleEvaluationService(deps);
    const created = service.createSet({
      roleId: 'dm',
      scenarioId: 'scenario-s1',
      cases: evaluationCases().slice(0, 2),
      holdoutCaseIds: HOLDOUT,
      minPassRate: 0.5,
      minSamples: 2,
      masterDigest: 'a'.repeat(64),
    }, 'qc-1');
    service.lockSet(created.setId, 1, 'qc-1');
    deps.runInsert({
      runId: 'legacy-run-1',
      setId: created.setId,
      setRevision: 1,
      roleId: 'dm',
      scenarioId: 'scenario-s1',
      samples: 30,
      passRate: 0.9,
      verdict: JSON.stringify({ ok: true, samples: 30, passRate: 0.9 }),
      actor: 'legacy',
      createdAt: deps.now(),
    });
    const gate = service.promotionGate('dm', 'scenario-s1');
    assert.equal(gate.allowed, false);
    assert.equal(gate.verdict?.ok, false);
  });
});

test('接入服务：开关开启缺评测闸输入 → ROLE_EVALUATION_GATE_INPUT_REQUIRED', () => {
  withFlagOn(() => {
    const service = createRoleEvaluationService(memoryDeps());
    const created = service.createSet({
      roleId: 'dm',
      scenarioId: 'scenario-s1',
      cases: evaluationCases(),
      holdoutCaseIds: HOLDOUT,
      minPassRate: 0.5,
      minSamples: 2,
      masterDigest: 'a'.repeat(64),
    }, 'qc-1');
    service.lockSet(created.setId, 1, 'qc-1');
    assert.throws(
      () => service.evaluate(created.setId, [], 'qc-1'),
      (error: unknown) => error instanceof PlatformError && error.code === 'ROLE_EVALUATION_GATE_INPUT_REQUIRED',
    );
  });
});

test('接入服务：开关开启但闸未接线 → ROLE_EVALUATION_GATE_UNAVAILABLE，不退回旧口径', () => {
  withFlagOn(() => {
    const service = createRoleEvaluationService(memoryDeps({ gate: null }));
    const created = service.createSet({
      roleId: 'dm',
      scenarioId: 'scenario-s1',
      cases: evaluationCases(),
      holdoutCaseIds: HOLDOUT,
      minPassRate: 0.5,
      minSamples: 2,
      masterDigest: 'a'.repeat(64),
    }, 'qc-1');
    service.lockSet(created.setId, 1, 'qc-1');
    assert.throws(
      () => service.evaluate(created.setId, [], 'qc-1', gateInputOf()),
      (error: unknown) => error instanceof PlatformError && error.code === 'ROLE_EVALUATION_GATE_UNAVAILABLE',
    );
  });
});

test('接入服务：开关默认关 → 旧口径照常评测，不要求评测闸输入', () => {
  delete process.env.EVAL_PREREG_V1;
  const service = createRoleEvaluationService(memoryDeps());
  const created = service.createSet({
    roleId: 'dm',
    scenarioId: 'scenario-s1',
    cases: evaluationCases().slice(0, 4),
    holdoutCaseIds: HOLDOUT,
    minPassRate: 0.5,
    minSamples: 2,
    masterDigest: 'a'.repeat(64),
  }, 'qc-1');
  service.lockSet(created.setId, 1, 'qc-1');
  // 留出用例 case-a01 须同时有 treatment 与 control 两臂记录，旧口径才可能通过。
  const runOf = (caseId: string, arm: 'treatment' | 'control') => ({
    setId: created.setId,
    caseId,
    arm,
    passed: true,
    score: 1,
  });
  const runs = [
    runOf('case-a01', 'treatment'),
    runOf('case-a01', 'control'),
    runOf('case-a02', 'treatment'),
    runOf('case-a03', 'treatment'),
  ];
  const verdict = service.evaluate(created.setId, runs, 'qc-1');
  assert.equal(verdict.ok, true);
});

test('接线：wireRoleEvaluationGateService 装配服务与评测闸，持久端口落在传入库连接', () => {
  withFlagOn(() => {
    const queries: string[] = [];
    const stubDb = {
      prepare(sql: string) {
        queries.push(sql);
        return {
          // REV-DSH r4 / B5：接线层按 runs×works 精查实际运行事实；stub 回一行满足时序、租户与项目身份。
          get: (...args: unknown[]) => sql.includes('FROM runs')
            ? { run_id: String(args[0]), created_at: '2026-12-22T01:00:00.000Z', project_id: 'proj-eval-1', run_org_id: 'tenant-eval-1', work_org_id: 'tenant-eval-1' }
            : undefined,
          all: () => [],
          run: () => ({ changes: 0 }),
        };
      },
    } as unknown as PgConnection;
    const wiring = wireRoleEvaluationGateService({
      db: stubDb,
      now: () => '2026-12-22T00:00:00.000Z',
      bootstrap: pairedClusterBootstrap as unknown as PairedClusterBootstrapPort,
    });
    // 扩展缺口：接线层尚未注入服务端 attempt 执行记录读口 → 开态按闸不可用显式拒绝，不虚构源。
    assert.throws(
      () => wiring.gate.run(gateInputOf()),
      (error: unknown) => error instanceof PlatformError && error.code === 'ROLE_EVALUATION_GATE_UNAVAILABLE',
    );
    assert.equal(wiring.service.promotionGate('dm', 'scenario-s1').allowed, false);
    assert.ok(queries.some((sql) => sql.includes('role_evaluation_sets')));
    assert.throws(
      () => wiring.service.evaluate('set-missing', [], 'qc-1', gateInputOf()),
      (error: unknown) => error instanceof PlatformError && error.code === 'ROLE_EVALUATION_SET_NOT_FOUND',
    );
  });
});

test('接线：缺 bootstrap 实现 → 装配即拒绝，不静默降级', () => {
  assert.throws(
    () => createRoleEvaluationGate({ bootstrap: undefined as unknown as PairedClusterBootstrapPort }),
    (error: unknown) => error instanceof PlatformError && error.code === 'ROLE_EVALUATION_GATE_UNAVAILABLE',
  );
});

test('REV-DSH r4：实际 Run 平台台账缺证 → INSUFFICIENT_EVIDENCE，客户端报的 runId 不算数', () => {
  assert.throws(
    () => realGate({ actualRunFacts: memoryRunFacts({}) }).run(gateInputOf()),
    (error: unknown) => error instanceof PlatformError && error.code === 'INSUFFICIENT_EVIDENCE',
  );
});

test('REV-DSH r4：实际 Run 创建时刻早于预登记封存 → PREREGISTRATION_MISMATCH，事后伪造时序不可绕过', () => {
  assert.throws(
    () => realGate({
      actualRunFacts: memoryRunFacts(runFactRowsOf({
        [ALL_RUN_IDS[0]!]: { createdAt: '2026-12-21T23:59:59.000Z', projectId: 'proj-eval-1' },
      })),
    }).run(gateInputOf()),
    (error: unknown) => error instanceof PlatformError && error.code === 'PREREGISTRATION_MISMATCH',
  );
});

test('REV-DSH r4：实际 Run 缺项目身份 → INSUFFICIENT_EVIDENCE', () => {
  assert.throws(
    () => realGate({
      actualRunFacts: memoryRunFacts(runFactRowsOf({
        [ALL_RUN_IDS[0]!]: { createdAt: '2026-12-22T01:00:00.000Z', projectId: null },
      })),
    }).run(gateInputOf()),
    (error: unknown) => error instanceof PlatformError && error.code === 'INSUFFICIENT_EVIDENCE',
  );
});

test('REV-DSH r4：跨臂实际 Run 项目身份不一致 → PREREGISTRATION_MISMATCH', () => {
  // 一支臂的 Run 事实项目身份与预登记绑定不一致 → 拒绝（不只比对两臂互比）。
  assert.throws(
    () => realGate({
      actualRunFacts: memoryRunFacts(runFactRowsOf({
        [receiptRunIdOf('case-a01', 'arm-script')]: {
          createdAt: '2026-12-22T01:00:00.000Z', projectId: 'proj-other',
        },
      })),
    }).run(gateInputOf()),
    (error: unknown) => error instanceof PlatformError && error.code === 'PREREGISTRATION_MISMATCH',
  );
});

test('REV-DSH r4：实际运行事实读口未接线 → 闸显式拒绝，不采信客户端自报材料', () => {
  assert.throws(
    () => realGate({ actualRunFacts: null }).run(gateInputOf()),
    (error: unknown) => error instanceof PlatformError && error.code === 'ROLE_EVALUATION_GATE_UNAVAILABLE',
  );
});

test('CR04：预登记绑定不符的被拒尝试同样落脱敏审计（只记失败码），错误原样上抛', () => {
  withFlagOn(() => {
    const deps = memoryDeps();
    const service = createRoleEvaluationService(deps);
    const created = service.createSet({
      roleId: 'dm',
      scenarioId: 'scenario-s1',
      cases: evaluationCases(),
      holdoutCaseIds: HOLDOUT,
      minPassRate: 0.5,
      minSamples: 2,
      masterDigest: 'a'.repeat(64),
    }, 'qc-1');
    service.lockSet(created.setId, 1, 'qc-1');
    const preregistrationId = registerPrereg(deps, { setId: 'other-set', roleId: 'other-role' });
    assert.throws(
      () => service.evaluate(created.setId, [], 'qc-1', {
        ...gateBodyOf(),
        preregistrationId,
      } as unknown as Parameters<typeof service.evaluate>[3], SCOPE),
      (error: unknown) => error instanceof PlatformError && error.code === 'PREREGISTRATION_MISMATCH',
    );
    const audit = deps.runListFor(created.setId)[0]!;
    assert.equal(audit.samples, null);
    const verdict = JSON.parse(audit.verdict) as { ok: boolean; code: string };
    assert.equal(verdict.ok, false);
    assert.equal(verdict.code, 'PREREGISTRATION_MISMATCH');
  });
});

test('CR04：客户端补交的预登记对象与留档不符 → 拒且落审计，服务端只认留档', () => {
  withFlagOn(() => {
    const deps = memoryDeps();
    const service = createRoleEvaluationService(deps);
    const created = service.createSet({
      roleId: 'dm',
      scenarioId: 'scenario-s1',
      cases: evaluationCases(),
      holdoutCaseIds: HOLDOUT,
      minPassRate: 0.5,
      minSamples: 2,
      masterDigest: 'a'.repeat(64),
    }, 'qc-1');
    service.lockSet(created.setId, 1, 'qc-1');
    const preregistrationId = registerPrereg(deps, { setId: created.setId });
    // gateInputOf() 自带客户端封存的预登记对象（绑定 set-gate-1），与留档（绑定本集）内容不符。
    assert.throws(
      () => service.evaluate(created.setId, [], 'qc-1', {
        ...gateInputOf(),
        preregistrationId,
      } as unknown as Parameters<typeof service.evaluate>[3], SCOPE),
      (error: unknown) => error instanceof PlatformError && error.code === 'PREREGISTRATION_MISMATCH',
    );
    const audit = deps.runListFor(created.setId)[0]!;
    const verdict = JSON.parse(audit.verdict) as { ok: boolean; code: string };
    assert.equal(verdict.code, 'PREREGISTRATION_MISMATCH');
  });
});

test('CR04：评测尝试早于预登记登记时刻 → 拒且落审计（服务端时钟口径，不认客户端时间）', () => {
  withFlagOn(() => {
    const deps = memoryDeps();
    // 服务时钟拨回预登记登记之前：任何评测尝试都早于登记时刻，必须拒绝。
    const service = createRoleEvaluationService({ ...deps, now: () => '2025-12-31T23:59:59.000Z' });
    const created = service.createSet({
      roleId: 'dm',
      scenarioId: 'scenario-s1',
      cases: evaluationCases(),
      holdoutCaseIds: HOLDOUT,
      minPassRate: 0.5,
      minSamples: 2,
      masterDigest: 'a'.repeat(64),
    }, 'qc-1');
    service.lockSet(created.setId, 1, 'qc-1');
    const preregistrationId = registerPrereg(deps, { setId: created.setId });
    assert.throws(
      () => service.evaluate(created.setId, [], 'qc-1', {
        ...gateBodyOf(),
        preregistrationId,
      } as unknown as Parameters<typeof service.evaluate>[3], SCOPE),
      (error: unknown) => error instanceof PlatformError && error.code === 'PREREGISTRATION_MISMATCH',
    );
    const audit = deps.runListFor(created.setId)[0]!;
    const verdict = JSON.parse(audit.verdict) as { ok: boolean; code: string };
    assert.equal(verdict.code, 'PREREGISTRATION_MISMATCH');
  });
});

/* ---------- B5 回归：CR01 租户/项目绑定、CR02 审计不覆盖首错、CR03 幂等重放、CR04 严格时刻 ---------- */

test('B5 CR01 gate：实际 Run 租户与预登记绑定不一致 → PREREGISTRATION_MISMATCH', () => {
  assert.throws(
    () => realGate({
      actualRunFacts: memoryRunFacts(runFactRowsOf({
        [ALL_RUN_IDS[0]!]: { createdAt: '2026-12-22T01:00:00.000Z', projectId: 'proj-eval-1', tenantId: 'tenant-other' },
      })),
    }).run(gateInputOf()),
    (error: unknown) => error instanceof PlatformError && error.code === 'PREREGISTRATION_MISMATCH',
  );
});

test('B5 CR01 gate：实际 Run 项目与预登记绑定不一致 / 跨臂 Run 租户不一致 → PREREGISTRATION_MISMATCH', () => {
  assert.throws(
    () => realGate({
      actualRunFacts: memoryRunFacts(runFactRowsOf({
        [ALL_RUN_IDS[0]!]: { createdAt: '2026-12-22T01:00:00.000Z', projectId: 'proj-other' },
      })),
    }).run(gateInputOf()),
    (error: unknown) => error instanceof PlatformError && error.code === 'PREREGISTRATION_MISMATCH',
  );
  assert.throws(
    () => realGate({
      actualRunFacts: memoryRunFacts(runFactRowsOf({
        [receiptRunIdOf('case-b10', 'arm-script')]: {
          createdAt: '2026-12-22T01:00:00.000Z', projectId: 'proj-eval-1', tenantId: 'tenant-other',
        },
      })),
    }).run(gateInputOf()),
    (error: unknown) => error instanceof PlatformError && error.code === 'PREREGISTRATION_MISMATCH',
  );
});

test('B5 CR01 gate：实际 Run 缺租户身份或预登记缺绑定 → INSUFFICIENT_EVIDENCE', () => {
  assert.throws(
    () => realGate({
      actualRunFacts: memoryRunFacts(runFactRowsOf({
        [ALL_RUN_IDS[0]!]: { createdAt: '2026-12-22T01:00:00.000Z', projectId: 'proj-eval-1', tenantId: null },
      })),
    }).run(gateInputOf()),
    (error: unknown) => error instanceof PlatformError && error.code === 'INSUFFICIENT_EVIDENCE',
  );
  const input = { ...gateInputOf() } as Record<string, unknown>;
  delete input.preregistrationBinding;
  assert.throws(
    () => realGate().run(input as unknown as RoleEvaluationGateInput),
    (error: unknown) => error instanceof PlatformError && error.code === 'INSUFFICIENT_EVIDENCE',
  );
});

test('B5 CR01 服务：缺受信上下文 / 跨租户 / 跨项目 / 历史缺绑定留档 → 拒绝并落脱敏审计', () => {
  withFlagOn(() => {
    const deps = memoryDeps();
    const service = createRoleEvaluationService(deps);
    const created = service.createSet(evalSetBodyOf(), 'qc-1');
    service.lockSet(created.setId, 1, 'qc-1');
    const preregistrationId = registerPrereg(deps, { setId: created.setId });
    const body = { ...gateBodyOf(), preregistrationId } as unknown as Parameters<typeof service.evaluate>[3];
    assert.throws(
      () => service.evaluate(created.setId, [], 'qc-1', body),
      (error: unknown) => error instanceof PlatformError && error.code === 'ROLE_EVALUATION_SCOPE_ACCESS_DENIED',
    );
    assert.throws(
      () => service.evaluate(created.setId, [], 'qc-1', body, { tenantId: 'tenant-other', projectId: 'proj-eval-1' }),
      (error: unknown) => error instanceof PlatformError && error.code === 'PREREGISTRATION_MISMATCH',
    );
    assert.throws(
      () => service.evaluate(created.setId, [], 'qc-1', body, { tenantId: 'tenant-eval-1', projectId: 'proj-other' }),
      (error: unknown) => error instanceof PlatformError && error.code === 'PREREGISTRATION_MISMATCH',
    );
    assert.deepEqual(
      deps.runListFor(created.setId).map((run) => (JSON.parse(run.verdict) as { code: string }).code),
      ['ROLE_EVALUATION_SCOPE_ACCESS_DENIED', 'PREREGISTRATION_MISMATCH', 'PREREGISTRATION_MISMATCH'],
    );
    // 旧库历史缺绑定行（tenant_id/project_id 为 NULL）不可放行
    const row = deps.prereg.rows.get(preregistrationId)!;
    row.tenant_id = null;
    row.project_id = null;
    assert.throws(
      () => service.evaluate(created.setId, [], 'qc-1', body, SCOPE),
      (error: unknown) => error instanceof PlatformError && error.code === 'PREREGISTRATION_MISMATCH',
    );
    assert.equal((JSON.parse(deps.runListFor(created.setId)[3]!.verdict) as { code: string }).code, 'PREREGISTRATION_MISMATCH');
  });
});

test('B5 CR01 历史缺绑定回执：promotionGate 与结构复核均不放行', () => {
  withFlagOn(() => {
    const deps = memoryDeps();
    const service = createRoleEvaluationService(deps);
    const created = service.createSet(evalSetBodyOf(), 'qc-1');
    service.lockSet(created.setId, 1, 'qc-1');
    const preregistrationId = registerPrereg(deps, { setId: created.setId });
    const verdict = service.evaluate(created.setId, [], 'qc-1', {
      ...gateBodyOf(),
      preregistrationId,
    } as unknown as Parameters<typeof service.evaluate>[3], SCOPE);
    assert.equal(verdict.ok, true);
    assert.equal(service.promotionGate('dm', 'scenario-s1').allowed, true);
    // 去掉落库回执里的 binding，模拟 B4 历史回执：识别失败且结构复核不放行
    const stored = deps.runListFor(created.setId)[0]!;
    const parsed = JSON.parse(stored.verdict) as { gate: Record<string, unknown> };
    delete parsed.gate.binding;
    stored.verdict = JSON.stringify(parsed);
    assert.equal(gateVerdictFromJson(stored.verdict), undefined);
    assert.deepEqual(recheckStoredGateVerdict(JSON.parse(stored.verdict)), { ok: false, code: 'EVALUATION_EVIDENCE_REQUIRED' });
    assert.equal(service.promotionGate('dm', 'scenario-s1').allowed, false);
  });
});

test('B5 CR02：审计写入失败不覆盖首错——首错原样上抛且审计异常可观测', () => {
  withFlagOn(() => {
    const deps = memoryDeps();
    const base = createRoleEvaluationService(deps);
    const created = base.createSet(evalSetBodyOf(), 'qc-1');
    base.lockSet(created.setId, 1, 'qc-1');
    const preregistrationId = registerPrereg(deps, { setId: created.setId });
    const observed: Array<{ original: unknown; auditError: unknown }> = [];
    const auditDown = new Error('AUDIT_DOWN');
    const service = createRoleEvaluationService({
      ...deps,
      runInsert: () => { throw auditDown; },
      onAuditFailure: (original, auditError) => { observed.push({ original, auditError }); },
    });
    let caught: unknown;
    try {
      service.evaluate(created.setId, [], 'qc-1', {
        ...gateBodyOf({ criteriaB: 4000 }),
        preregistrationId,
      } as unknown as Parameters<typeof service.evaluate>[3], SCOPE);
    } catch (error) {
      caught = error;
    }
    assert.ok(caught instanceof PlatformError);
    assert.equal((caught as PlatformError).code, 'PREREGISTRATION_MISMATCH');
    assert.equal((caught as PlatformError & { auditError?: unknown }).auditError, auditDown);
    assert.equal(observed.length, 1);
    assert.equal(observed[0]!.original, caught);
    assert.equal(observed[0]!.auditError, auditDown);
  });
});

test('B5 CR03：同内容重试幂等返回原登记；无关拒绝行不消耗，真实同轮评测消耗后同内容是新轮不合并', () => {
  withFlagOn(() => {
    const deps = memoryDeps();
    const service = createRoleEvaluationService(deps);
    const created = service.createSet(evalSetBodyOf(), 'qc-1');
    service.lockSet(created.setId, 1, 'qc-1');
    const input = preregBodyOf({ setId: created.setId });
    const binding = { tenantId: 'tenant-eval-1', projectId: 'proj-eval-1' };
    const first = deps.preregistrations.register(input, 'qc-1', binding);
    // 不同服务端时刻重试同内容：返回原登记（id/摘要/登记时刻不变）
    const retry = deps.preregistrations.register(input, 'qc-1', binding);
    assert.equal(retry.preregistrationId, first.preregistrationId);
    assert.equal(retry.digest, first.digest);
    assert.equal(retry.registeredAt, first.registeredAt);
    assert.equal(deps.preregistrations.get(first.preregistrationId)?.registeredAt, first.registeredAt);
    // 不同项目 / 不同主体：绑定或主体不同，不命中重放，产生新登记
    assert.notEqual(
      deps.preregistrations.register(input, 'qc-1', { ...binding, projectId: 'proj-2' }).preregistrationId,
      first.preregistrationId,
    );
    assert.notEqual(
      deps.preregistrations.register(input, 'qc-2', binding).preregistrationId,
      first.preregistrationId,
    );
    // 反例：与预登记无真实关联的拒绝审计行（verdict 只含失败码、不含登记摘要）不得算消耗；
    // 同一轮重试仍幂等返回原登记，不因无关拒绝行拆成新轮。
    assert.throws(
      () => service.evaluate(created.setId, [], 'qc-1', {
        ...gateBodyOf({ criteriaB: 4000 }),
        preregistrationId: first.preregistrationId,
      } as unknown as Parameters<typeof service.evaluate>[3], SCOPE),
      (error: unknown) => error instanceof PlatformError && error.code === 'PREREGISTRATION_MISMATCH',
    );
    const rejectedRuns = deps.runListFor(created.setId);
    const rejected = rejectedRuns[rejectedRuns.length - 1]!;
    const rejectedVerdict = JSON.parse(rejected.verdict) as Record<string, unknown>;
    assert.equal(rejectedVerdict.ok, false);
    assert.equal(rejectedVerdict.code, 'PREREGISTRATION_MISMATCH');
    assert.equal(String(rejected.verdict).includes(first.digest), false, '拒绝审计行不得写预登记摘要');
    const afterRejected = deps.preregistrations.register(input, 'qc-1', binding);
    assert.equal(afterRejected.preregistrationId, first.preregistrationId);
    assert.equal(afterRejected.registeredAt, first.registeredAt);
    // 正例：真实同轮评测（通过评测闸并落库完整 gate 结论）写入 preregistrationDigest，
    // 证实真实评测回执确实关联本登记；被其消耗后同内容再提交才允许新建，不合并回旧登记。
    const verdict = service.evaluate(created.setId, [], 'qc-1', {
      ...gateBodyOf(),
      preregistrationId: first.preregistrationId,
    } as unknown as Parameters<typeof service.evaluate>[3], SCOPE);
    assert.equal(verdict.ok, true);
    const storedRuns = deps.runListFor(created.setId);
    const stored = storedRuns[storedRuns.length - 1]!;
    const storedVerdict = JSON.parse(stored.verdict) as {
      kind: string; ok: boolean; gate: { preregistrationDigest: string };
    };
    assert.equal(storedVerdict.kind, 'role-evaluation-gate/v1');
    assert.equal(storedVerdict.ok, true);
    assert.equal(storedVerdict.gate.preregistrationDigest, first.digest, '真实评测写入 preregistrationDigest 供消耗判定');
    const nextRound = deps.preregistrations.register(input, 'qc-1', binding);
    assert.notEqual(nextRound.preregistrationId, first.preregistrationId);
    assert.notEqual(nextRound.registeredAt, first.registeredAt);
    // 新轮自身未被关联评测消耗前，重试仍幂等返回新轮登记
    const nextRetry = deps.preregistrations.register(input, 'qc-1', binding);
    assert.equal(nextRetry.preregistrationId, nextRound.preregistrationId);
  });
});

test('B5 CR04 gate：异时区按真实时刻比较；无效时刻拒绝', () => {
  // 封存时刻 2026-12-22T00:00:00.000Z；Run 创建时刻写成 +08:00 同刻不算更早
  assert.equal(realGate({
    actualRunFacts: memoryRunFacts(runFactRowsOf({}, {
      createdAt: '2026-12-22T08:00:00+08:00', projectId: 'proj-eval-1',
    })),
  }).run(gateInputOf()).ok, true);
  // 东八区 07:59:59+08:00 = 前一日 23:59:59Z：真实时刻更早 → 拒绝
  assert.throws(
    () => realGate({
      actualRunFacts: memoryRunFacts(runFactRowsOf({
        [ALL_RUN_IDS[0]!]: { createdAt: '2026-12-22T07:59:59+08:00', projectId: 'proj-eval-1' },
      })),
    }).run(gateInputOf()),
    (error: unknown) => error instanceof PlatformError && error.code === 'PREREGISTRATION_MISMATCH',
  );
  // 无效时刻（缺时区 / 非法日历 / 非日期文本）→ 台账证据无效拒绝
  for (const bad of ['2026-12-22T01:00:00', '2026-02-30T01:00:00Z', 'not-a-time']) {
    assert.throws(
      () => realGate({
        actualRunFacts: memoryRunFacts(runFactRowsOf({
          [ALL_RUN_IDS[0]!]: { createdAt: bad, projectId: 'proj-eval-1' },
        })),
      }).run(gateInputOf()),
      (error: unknown) => error instanceof PlatformError && error.code === 'INSUFFICIENT_EVIDENCE',
      bad,
    );
  }
});

test('B5 CR04 服务：异时区评测时刻按真实时刻比较；无效服务端时刻拒绝', () => {
  withFlagOn(() => {
    const build = () => {
      const deps = memoryDeps();
      const service = createRoleEvaluationService(deps);
      const created = service.createSet(evalSetBodyOf(), 'qc-1');
      service.lockSet(created.setId, 1, 'qc-1');
      const preregistrationId = registerPrereg(deps, { setId: created.setId });
      const body = { ...gateBodyOf(), preregistrationId } as unknown as Parameters<typeof service.evaluate>[3];
      return { deps, created, body };
    };
    const equal = build();
    // 登记时刻 2026-01-01T00:00:02.000Z；+08:00 同刻 08:00:02+08:00 不得因字典序被判早于登记
    const equalService = createRoleEvaluationService({ ...equal.deps, now: () => '2026-01-01T08:00:02+08:00' });
    assert.equal(equalService.evaluate(equal.created.setId, [], 'qc-1', equal.body, SCOPE).ok, true);
    const earlier = build();
    const earlierService = createRoleEvaluationService({ ...earlier.deps, now: () => '2026-01-01T07:59:59+08:00' });
    assert.throws(
      () => earlierService.evaluate(earlier.created.setId, [], 'qc-1', earlier.body, SCOPE),
      (error: unknown) => error instanceof PlatformError && error.code === 'PREREGISTRATION_MISMATCH',
    );
    const invalid = build();
    const invalidService = createRoleEvaluationService({ ...invalid.deps, now: () => 'not-a-time' });
    assert.throws(
      () => invalidService.evaluate(invalid.created.setId, [], 'qc-1', invalid.body, SCOPE),
      (error: unknown) => error instanceof PlatformError && error.code === 'PREREGISTRATION_MISMATCH',
    );
  });
});

test('B5 CR01 路由：预登记/评测按主体租户与项目授权；同项目无权、异项目同权限、无租户、自报租户不符均拒', async () => {
  await withFlagOnAsync(async () => {
    const deps = memoryDeps();
    const policy = new DirectoryAccessPolicy({
      allows: (principal, projectId) => principal.actorId === 'qc-1' && projectId === 'proj-eval-1',
    }, { testAdapter: true });
    const routes = routeDepsOf(deps, (principal, action, resource) => policy.authorize(principal, action, resource));
    const principal: Principal = { actorId: 'qc-1', kind: 'operator', orgId: 'tenant-eval-1' };
    const created = await callRoute(routes, 'POST', '/api/role-evaluation/sets', evalSetBodyOf(), principal);
    assert.equal(created?.status, 201);
    const setId = (created?.body as { setId: string }).setId;
    await callRoute(routes, 'POST', `/api/role-evaluation/sets/${setId}/lock`, { expectedRevision: 1 }, principal);
    const body = { ...preregBodyOf({ setId }), projectId: 'proj-eval-1' };
    const okRes = await callRoute(routes, 'POST', '/api/role-evaluation/preregistrations', body, principal);
    assert.equal(okRes?.status, 201);
    const view = okRes?.body as { preregistrationId: string; tenantId: string; projectId: string };
    assert.equal(view.tenantId, 'tenant-eval-1');
    assert.equal(view.projectId, 'proj-eval-1');
    // 同项目无权主体
    await assert.rejects(
      () => callRoute(routes, 'POST', '/api/role-evaluation/preregistrations', body, { actorId: 'qc-2', kind: 'operator', orgId: 'tenant-eval-1' }),
      (error: unknown) => error instanceof AuthorizationError && error.code === 'PLATFORM_PROJECT_ACCESS_DENIED',
    );
    // 异项目同权限（qc-1 未被授权 proj-other）
    await assert.rejects(
      () => callRoute(routes, 'POST', '/api/role-evaluation/preregistrations', { ...preregBodyOf({ setId }), projectId: 'proj-other' }, principal),
      (error: unknown) => error instanceof AuthorizationError && error.code === 'PLATFORM_PROJECT_ACCESS_DENIED',
    );
    // 无租户主体
    await assert.rejects(
      () => callRoute(routes, 'POST', '/api/role-evaluation/preregistrations', body, { actorId: 'qc-1', kind: 'operator' }),
      (error: unknown) => error instanceof PlatformError && error.code === 'ROLE_EVALUATION_SCOPE_ACCESS_DENIED',
    );
    // 自报租户与鉴权主体不一致
    await assert.rejects(
      () => callRoute(routes, 'POST', '/api/role-evaluation/preregistrations', { ...body, tenantId: 'tenant-other' }, principal),
      (error: unknown) => error instanceof PlatformError && error.code === 'PREREGISTRATION_MISMATCH',
    );
    const got = await callRoute(routes, 'GET', `/api/role-evaluation/preregistrations/${view.preregistrationId}`, undefined, principal);
    assert.equal(got?.status, 200);
    await assert.rejects(
      () => callRoute(routes, 'GET', `/api/role-evaluation/preregistrations/${view.preregistrationId}`, undefined, { actorId: 'qc-2', kind: 'operator', orgId: 'tenant-eval-1' }),
      (error: unknown) => error instanceof PlatformError
        && error.code === 'ROLE_EVALUATION_PREREG_NOT_FOUND'
        && error.message === `预登记 ${view.preregistrationId} 不存在`,
    );
    // 评测：授权主体放行；同项目无权 / 跨租户 / 无租户均拒
    const gate = { ...gateBodyOf(), preregistrationId: view.preregistrationId };
    const evaluated = await callRoute(routes, 'POST', `/api/role-evaluation/sets/${setId}/evaluate`, { runs: [], gate }, principal);
    assert.equal(evaluated?.status, 200);
    assert.equal((evaluated?.body as { ok: boolean }).ok, true);
    await assert.rejects(
      () => callRoute(routes, 'POST', `/api/role-evaluation/sets/${setId}/evaluate`, { runs: [], gate }, { actorId: 'qc-2', kind: 'operator', orgId: 'tenant-eval-1' }),
      (error: unknown) => error instanceof AuthorizationError && error.code === 'PLATFORM_PROJECT_ACCESS_DENIED',
    );
    await assert.rejects(
      () => callRoute(routes, 'POST', `/api/role-evaluation/sets/${setId}/evaluate`, { runs: [], gate }, { actorId: 'qc-1', kind: 'operator', orgId: 'tenant-other' }),
      (error: unknown) => error instanceof AuthorizationError && error.code === 'PLATFORM_ORG_ACCESS_DENIED',
    );
    await assert.rejects(
      () => callRoute(routes, 'POST', `/api/role-evaluation/sets/${setId}/evaluate`, { runs: [], gate }, { actorId: 'qc-1', kind: 'operator' }),
      (error: unknown) => error instanceof PlatformError && error.code === 'ROLE_EVALUATION_SCOPE_ACCESS_DENIED',
    );
    // 历史缺绑定留档：读取拒绝（fail-closed）
    deps.prereg.rows.get(view.preregistrationId)!.tenant_id = null;
    deps.prereg.rows.get(view.preregistrationId)!.project_id = null;
    await assert.rejects(
      () => callRoute(routes, 'GET', `/api/role-evaluation/preregistrations/${view.preregistrationId}`, undefined, principal),
      (error: unknown) => error instanceof PlatformError
        && error.code === 'ROLE_EVALUATION_PREREG_NOT_FOUND'
        && error.message === `预登记 ${view.preregistrationId} 不存在`,
    );
  });
});

test('MEDSTAT 服务：请求篡改 attempt 被服务端真实记录对账拒绝并落脱敏审计，错误原样上抛', () => {
  withFlagOn(() => {
    const deps = memoryDeps();
    const service = createRoleEvaluationService(deps);
    const created = service.createSet(evalSetBodyOf(), 'qc-1');
    service.lockSet(created.setId, 1, 'qc-1');
    const preregistrationId = registerPrereg(deps, { setId: created.setId });
    const body = { ...gateBodyOf(), preregistrationId } as Record<string, unknown>;
    // 篡改申报 attempt：把失败的对照臂 attempt 报成成功；服务端真实执行记录仍是失败。
    const attempts = (body.attempts as Array<Record<string, unknown>>).map((attempt) =>
      attempt.caseId === 'case-a03' && attempt.armId === 'arm-script'
        ? { ...attempt, passed: true }
        : attempt);
    assert.throws(
      () => service.evaluate(created.setId, [], 'qc-1', {
        ...body, attempts,
      } as unknown as Parameters<typeof service.evaluate>[3], SCOPE),
      (error: unknown) => error instanceof PlatformError && error.code === 'PREREGISTRATION_MISMATCH',
    );
    const audit = deps.runListFor(created.setId)[0]!;
    assert.equal(audit.samples, null);
    assert.equal((JSON.parse(audit.verdict) as { code: string }).code, 'PREREGISTRATION_MISMATCH');
  });
});

test('MEDSTAT 路由：gate 必须是对象（数组/标量显式拒绝），attempt 仅作申报不做可信来源', async () => {
  await withFlagOnAsync(async () => {
    const deps = memoryDeps();
    const policy = new DirectoryAccessPolicy({
      allows: (principal, projectId) => principal.actorId === 'qc-1' && projectId === 'proj-eval-1',
    }, { testAdapter: true });
    const routes = routeDepsOf(deps, (principal, action, resource) => policy.authorize(principal, action, resource));
    const principal: Principal = { actorId: 'qc-1', kind: 'operator', orgId: 'tenant-eval-1' };
    await assert.rejects(
      () => callRoute(routes, 'POST', '/api/role-evaluation/sets/set-1/evaluate', { runs: [], gate: [] }, principal),
      (error: unknown) => error instanceof PlatformError && error.code === 'ROLE_EVALUATION_INPUT_INVALID',
    );
  });
});

test('S4a 配对锁：预登记缺五字段配对锁（仅 caseIds）在评测闸按缺证拒绝，不降级自报配对', () => {
  const legacyPrereg = createPreregistration({
    evaluationSet: { setId: 'set-gate-1', caseIds: CASE_IDS },
    pairingKeySpec: DEFAULT_PAIRING_KEY_SPEC,
    arms: ARMS,
    strata: { layers: STRATA_LAYERS },
    contaminationDeclaration: contaminationDeclarationOf(),
    primaryMetric: 'first-attempt-pass',
    delta: 0.05,
    stoppingRule: 'single-shot-no-retry',
    power: { target: 0.8 },
    seed: 20261222,
    B: 2000,
    minClusters: 2,
    sensitivityPlan: ['exclude', 'worst-case', 'best-case'],
    lockedData: 'synthetic-fixed-v1',
    lockedApp: 'app-fixed-v1',
    lockedBudget: 'budget-fixed-v1',
    lockedModelPolicy: 'model-fixed-v1',
    lockedKnowledgeVersion: 'knowledge-fixed-v1',
    lockedRoleVersions: [{ roleId: 'dm', version: '2' }],
    now: '2026-12-22T00:00:00.000Z',
  }).seal();
  assert.throws(
    () => realGate().run({ ...gateInputOf(), preregistration: legacyPrereg }),
    (error: unknown) => error instanceof PlatformError
      && error.code === 'INSUFFICIENT_EVIDENCE'
      && error.message.includes('配对锁'),
  );
});

test('S4a 配对锁：≥20 配对仍缺要求臂（第三臂）必须拒绝，不得按处理/对照两臂交集放行', () => {
  const extraCase = 'case-c01';
  const cases = [...CASE_IDS, extraCase];
  const strataLayers = [
    { layer: 'sheet:dm', caseIds: [...CLUSTER_A_CASES.slice(0, 5), ...CLUSTER_B_CASES.slice(0, 5), extraCase] },
    { layer: 'sheet:dbd', caseIds: [...CLUSTER_A_CASES.slice(5), ...CLUSTER_B_CASES.slice(5)] },
  ];
  const prereg = createPreregistration({
    evaluationSet: { setId: 'set-gate-1', cases: cases.map(pairingLockOf) },
    pairingKeySpec: DEFAULT_PAIRING_KEY_SPEC,
    arms: ARMS,
    strata: { layers: strataLayers },
    contaminationDeclaration: contaminationDeclarationOf(),
    primaryMetric: 'first-attempt-pass',
    delta: 0.05,
    stoppingRule: 'single-shot-no-retry',
    power: { target: 0.8 },
    seed: 20261222,
    B: 2000,
    minClusters: 2,
    sensitivityPlan: ['exclude', 'worst-case', 'best-case'],
    lockedData: 'synthetic-fixed-v1',
    lockedApp: 'app-fixed-v1',
    lockedBudget: 'budget-fixed-v1',
    lockedModelPolicy: 'model-fixed-v1',
    lockedKnowledgeVersion: 'knowledge-fixed-v1',
    lockedRoleVersions: [{ roleId: 'dm', version: '2' }],
    now: '2026-12-22T00:00:00.000Z',
  }).seal();
  const attempts = attemptsOf();
  attempts.push(
    { ...pairingLockOf(extraCase), caseId: extraCase, armId: 'arm-collab', clusterId: 'cluster-b', attempt: 1, runId: receiptRunIdOf(extraCase, 'arm-collab'), outcome: 'COMPLETE', passed: true },
    { ...pairingLockOf(extraCase), caseId: extraCase, armId: 'arm-single', clusterId: 'cluster-b', attempt: 1, runId: receiptRunIdOf(extraCase, 'arm-single'), outcome: 'COMPLETE', passed: true },
  );
  const input: RoleEvaluationGateInput = {
    preregistration: prereg,
    preregistrationId: 'prereg-gate-1',
    preregistrationBinding: { tenantId: 'tenant-eval-1', projectId: 'proj-eval-1' },
    actual: {
      runIds: cases.flatMap((caseId) => ARMS.map((arm) => receiptRunIdOf(caseId, arm.armId))),
      sampleIds: cases,
      scoringReceipts: cases.flatMap((sampleId) =>
        ARMS.map((arm) => ({
          receiptId: `rc-${sampleId}-${arm.armId}`,
          sampleId,
          armId: arm.armId,
          runId: receiptRunIdOf(sampleId, arm.armId),
        }))),
      lockedData: 'synthetic-fixed-v1',
      lockedApp: 'app-fixed-v1',
      lockedBudget: 'budget-fixed-v1',
      lockedModelPolicy: 'model-fixed-v1',
      lockedKnowledgeVersion: 'knowledge-fixed-v1',
      lockedRoleVersions: [{ roleId: 'dm', version: '2' }],
    },
    armSnapshots: ARMS.map((arm) => ({
      armId: arm.armId,
      kind: arm.kind,
      snapshotDigest: SNAPSHOT_DIGESTS[arm.armId]!,
    })),
    attempts,
    contamination: {
      clusters: [
        { clusterId: 'cluster-a', sampleIds: CLUSTER_A_CASES },
        { clusterId: 'cluster-b', sampleIds: [...CLUSTER_B_CASES, extraCase] },
      ],
      seenIds: [],
      knownMasterDigests: [],
      knownAuthors: [],
    },
    safetyGate: { newCriticalClinicalErrors: 0, oldScenarioDegradation: false },
  };
  assert.throws(
    () => realGate({
      attempts,
      actualRunFacts: memoryRunFacts(runFactRowsOf(
        {},
        undefined,
        cases.flatMap((caseId) => ARMS.map((arm) => receiptRunIdOf(caseId, arm.armId))),
      )),
    }).run(input),
    (error: unknown) => error instanceof PlatformError
      && error.code === 'INSUFFICIENT_EVIDENCE'
      && error.message.includes(extraCase)
      && error.message.includes('arm-script'),
  );
});

test('S4a 配对锁：重复/未知臂/配对字段冲突/跨臂 cluster 冲突均拒绝；乱序首败保留最小 attempt 0', () => {
  const base = attemptsOf();
  const duplicated = [...base, base[0]!];
  assert.throws(
    () => realGate({ attempts: duplicated }).run({ ...gateInputOf(), attempts: duplicated }),
    (error: unknown) => error instanceof PlatformError && error.code === 'PREREGISTRATION_MISMATCH',
  );
  const extraArm = [...base, { ...base[0]!, armId: 'arm-extra' }];
  assert.throws(
    () => realGate({ attempts: extraArm }).run({ ...gateInputOf(), attempts: extraArm }),
    (error: unknown) => error instanceof PlatformError && error.code === 'PREREGISTRATION_MISMATCH',
  );
  const fieldConflict = base.map((attempt, index) =>
    index === 0 ? { ...attempt, template: 'dvp-template-other' } : attempt);
  assert.throws(
    () => realGate({ attempts: fieldConflict }).run({ ...gateInputOf(), attempts: fieldConflict }),
    (error: unknown) => error instanceof PlatformError && error.code === 'PREREGISTRATION_MISMATCH',
  );
  const clusterConflict = base.map((attempt) =>
    attempt.caseId === 'case-a01' && attempt.armId === 'arm-script'
      ? { ...attempt, clusterId: 'cluster-b' }
      : attempt);
  assert.throws(
    () => realGate({ attempts: clusterConflict }).run({ ...gateInputOf(), attempts: clusterConflict }),
    (error: unknown) => error instanceof PlatformError && error.code === 'PREREGISTRATION_MISMATCH',
  );
  // 乱序到达：先 attempt 2 成功、后 attempt 1 失败 → 主表保留最小 attempt 1 计 0，重试不回填。
  const replaced = base.filter((attempt) =>
    !(attempt.caseId === 'case-a03' && attempt.armId === 'arm-script' && attempt.attempt === 1));
  const ordered = [
    { ...pairingLockOf('case-a03'), caseId: 'case-a03', armId: 'arm-script', clusterId: 'cluster-a', attempt: 2, runId: retryRunIdOf('case-a03', 'arm-script'), outcome: 'COMPLETE', passed: true },
    { ...pairingLockOf('case-a03'), caseId: 'case-a03', armId: 'arm-script', clusterId: 'cluster-a', attempt: 1, runId: receiptRunIdOf('case-a03', 'arm-script'), outcome: 'COMPLETE', passed: false },
    ...replaced,
  ];
  const verdict = realGate({ attempts: ordered }).run({ ...gateInputOf({ retryCase: 'case-a03' }), attempts: ordered });
  assert.equal(verdict.ok, true);
  assert.equal(verdict.paired.admission.admitted, true);
  assert.equal(verdict.paired.arms.find((arm) => arm.armId === 'arm-script')?.mainSuccesses, CONTROL_PASSES.size);
});

test('S4b CR01：服务端 attempt 缺配对字段按缺证拒绝；申报省略字段与真实记录不匹配拒绝', () => {
  const base = attemptsOf();
  const { template: _template, ...missingField } = base[0]!;
  const missingServer = [missingField, ...base.slice(1)];
  assert.throws(
    () => realGate({ actualAttempts: () => missingServer as unknown as ActualAttemptFact[] })
      .run({ ...gateInputOf(), attempts: missingServer }),
    (error: unknown) => error instanceof PlatformError
      && error.code === 'INSUFFICIENT_EVIDENCE'
      && error.message.includes('缺配对字段'),
  );
  const claimedMissing = [missingField, ...base.slice(1)];
  assert.throws(
    () => realGate({ actualAttempts: () => base }).run({ ...gateInputOf(), attempts: claimedMissing }),
    (error: unknown) => error instanceof PlatformError && error.code === 'PREREGISTRATION_MISMATCH',
  );
});

test('S4b CR02/CR04：同身份不同结果、污染簇重复/attempt 簇冲突均拒绝', () => {
  const base = attemptsOf();
  const sameIdentity = [...base, { ...base[0]!, passed: !base[0]!.passed }];
  assert.throws(
    () => realGate({ attempts: sameIdentity }).run({ ...gateInputOf(), attempts: sameIdentity }),
    (error: unknown) => error instanceof PlatformError && error.code === 'PREREGISTRATION_MISMATCH',
  );
  const clusterMismatch = base.map((attempt) =>
    attempt.caseId === 'case-a01' ? { ...attempt, clusterId: 'cluster-b' } : attempt);
  assert.throws(
    () => realGate({ attempts: clusterMismatch }).run({ ...gateInputOf(), attempts: clusterMismatch }),
    (error: unknown) => error instanceof PlatformError
      && error.code === 'PREREGISTRATION_MISMATCH'
      && error.message.includes('污染簇'),
  );
  const duplicatedCluster = {
    ...gateInputOf().contamination!,
    clusters: [
      { clusterId: 'cluster-a', sampleIds: [...CLUSTER_A_CASES, 'case-a01'] },
      { clusterId: 'cluster-b', sampleIds: CLUSTER_B_CASES },
    ],
  };
  assert.throws(
    () => realGate().run({ ...gateInputOf(), contamination: duplicatedCluster }),
    (error: unknown) => error instanceof PlatformError && error.code === 'PREREGISTRATION_MISMATCH',
  );
});

test('S4b CR05 开态阻断：EVAL_PREREG_V1 开启时省略配对字段的申报被拒并落脱敏审计', () => {
  withFlagOn(() => {
    const deps = memoryDeps();
    const service = createRoleEvaluationService(deps);
    const created = service.createSet(evalSetBodyOf(), 'qc-1');
    service.lockSet(created.setId, 1, 'qc-1');
    const preregistrationId = registerPrereg(deps, { setId: created.setId });
    const body = { ...gateBodyOf(), preregistrationId } as Record<string, unknown>;
    const attempts = (body.attempts as Array<Record<string, unknown>>).map((attempt, index) => {
      if (index !== 0) return attempt;
      const { inputDigest: _inputDigest, ...rest } = attempt;
      return rest;
    });
    assert.throws(
      () => service.evaluate(created.setId, [], 'qc-1', {
        ...body, attempts,
      } as unknown as Parameters<typeof service.evaluate>[3], SCOPE),
      (error: unknown) => error instanceof PlatformError && error.code === 'PREREGISTRATION_MISMATCH',
    );
    const audit = deps.runListFor(created.setId)[0]!;
    assert.equal(audit.samples, null);
    assert.equal((JSON.parse(audit.verdict) as { code: string }).code, 'PREREGISTRATION_MISMATCH');
  });
});

test('S5/r2 真阳性：逐 (sample,arm) 唯一 Run 绑定、逐层临床下界严格 > δ 且受信安全闸通过 → 放行', () => {
  const verdict = realGate().run(gateInputOf());
  assert.equal(verdict.ok, true);
  assert.equal(verdict.clinical.status, 'CLINICAL_SIGNIFICANCE_SUPPORTED');
  assert.equal(verdict.clinical.clinicalSignificance, true);
  for (const layer of verdict.strata.layers) {
    assert.equal(layer.clinical.status, 'CLINICAL_SIGNIFICANCE_SUPPORTED');
    assert.equal(layer.clinical.clinicalSignificance, true);
    assert.ok((layer.bootstrap.lowerBound ?? 0) > (layer.clinical.delta ?? Number.POSITIVE_INFINITY));
  }
});

test('S5/r2 缺失与冒用：评分回执缺/空 runId 缺证拒；复用/错配/未登记 runId 错配拒', () => {
  const input = gateInputOf();
  const receipts = input.actual.scoringReceipts as unknown as Array<Record<string, unknown>>;
  const { runId: _missingRunId, ...missing } = receipts[0]!;
  assert.throws(
    () => realGate().run({ ...input, actual: { ...input.actual, scoringReceipts: [missing, ...receipts.slice(1)] as never } }),
    (error: unknown) => error instanceof PlatformError
      && error.code === 'INSUFFICIENT_EVIDENCE' && error.message.includes('runId'),
  );
  assert.throws(
    () => realGate().run({
      ...input,
      actual: {
        ...input.actual,
        scoringReceipts: receipts.map((receipt, index) => index === 0 ? { ...receipt, runId: '' } : receipt) as never,
      },
    }),
    (error: unknown) => error instanceof PlatformError && error.code === 'INSUFFICIENT_EVIDENCE',
  );
  assert.throws(
    () => realGate().run({
      ...input,
      actual: {
        ...input.actual,
        scoringReceipts: receipts.map((receipt, index) => index === 1 ? { ...receipt, runId: receipts[0]!.runId } : receipt) as never,
      },
    }),
    (error: unknown) => error instanceof PlatformError && error.code === 'PREREGISTRATION_MISMATCH',
  );
  const mismatchedAttempts = attemptsOf().map((attempt) =>
    attempt.caseId === 'case-a01' && attempt.armId === 'arm-collab'
      ? { ...attempt, runId: receiptRunIdOf('case-a02', 'arm-collab') }
      : attempt);
  assert.throws(
    () => realGate({ attempts: mismatchedAttempts as never })
      .run({ ...input, attempts: mismatchedAttempts as never }),
    (error: unknown) => error instanceof PlatformError && error.code === 'PREREGISTRATION_MISMATCH',
  );
});

test('S5/r2 等界：下界恰等于 δ 不支持临床意义，工程结论独立且不放行', () => {
  const fakeBootstrap: PairedClusterBootstrapPort = (input) => ({
    status: 'OK',
    code: null,
    blocked: false,
    lowerBound: 0.05,
    ci: [0.05, null],
    clusterCount: 2,
    pairCount: input.pairs.length,
    icc: null,
    meanDifference: 0.2,
    params: {
      seed: input.seed, B: input.B ?? 2000, alpha: input.alpha ?? 0.05,
      prng: 'test', implementationVersion: 'test',
    },
  });
  const gate = createRoleEvaluationGate({
    bootstrap: fakeBootstrap,
    actualRunFacts: memoryRunFacts(),
    actualAttempts: () => attemptsOf(),
    actualSafetyGate: () => ({ ...SAFETY_GATE_PASSED }),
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
  assert.equal(verdict.engineering.engineeringImprovement, true);
  assert.equal(verdict.clinical.status, 'CLINICAL_SIGNIFICANCE_UNDECIDED');
  assert.equal(verdict.clinical.clinicalSignificance, false);
  assert.equal(verdict.ok, false);
  assert.equal(verdict.code, 'CLINICAL_SIGNIFICANCE_UNDECIDED');
  for (const layer of verdict.strata.layers) {
    assert.equal(layer.clinical.status, 'CLINICAL_SIGNIFICANCE_UNDECIDED');
  }
});

test('S6/r2 可信 attempt runId：缺/空 runId 缺证拒；未登记/跨样本臂借用错配拒', () => {
  const base = attemptsOf();
  const missingServer = base.map((attempt, index) => {
    if (index !== 0) return attempt;
    const { runId: _runId, ...rest } = attempt;
    return rest;
  });
  assert.throws(
    () => realGate({ actualAttempts: () => missingServer as unknown as ActualAttemptFact[] })
      .run({ ...gateInputOf(), attempts: missingServer as never }),
    (error: unknown) => error instanceof PlatformError
      && error.code === 'INSUFFICIENT_EVIDENCE' && error.message.includes('runId'),
  );
  assert.throws(
    () => realGate().run({ ...gateInputOf(), attempts: missingServer as never }),
    (error: unknown) => error instanceof PlatformError && error.code === 'INSUFFICIENT_EVIDENCE',
  );
  const blankServer = base.map((attempt, index) => index === 0 ? { ...attempt, runId: '' } : attempt);
  assert.throws(
    () => realGate({ actualAttempts: () => blankServer as unknown as ActualAttemptFact[] })
      .run({ ...gateInputOf(), attempts: blankServer }),
    (error: unknown) => error instanceof PlatformError && error.code === 'INSUFFICIENT_EVIDENCE',
  );
  const unregistered = base.map((attempt, index) => index === 0 ? { ...attempt, runId: 'run-unregistered-x' } : attempt);
  assert.throws(
    () => realGate({ actualAttempts: () => unregistered as unknown as ActualAttemptFact[] })
      .run({ ...gateInputOf(), attempts: unregistered }),
    (error: unknown) => error instanceof PlatformError && error.code === 'PREREGISTRATION_MISMATCH',
  );
  const borrowed = attemptsOf({ retryCase: 'case-a01' }).map((attempt) =>
    attempt.caseId === 'case-a01' && attempt.armId === 'arm-script' && attempt.attempt === 2
      ? { ...attempt, runId: receiptRunIdOf('case-a02', 'arm-collab') }
      : attempt);
  assert.throws(
    () => realGate({ attempts: borrowed as never })
      .run({ ...gateInputOf({ retryCase: 'case-a01' }), attempts: borrowed as never }),
    (error: unknown) => error instanceof PlatformError && error.code === 'PREREGISTRATION_MISMATCH',
  );
});

test('S6/r2 无首尝试拒：仅有重试 attempt 2 缺 attempt 1 时不得顶替主表', () => {
  const attempts = attemptsOf({ retryCase: 'case-a01' }).filter((attempt) =>
    !(attempt.caseId === 'case-a01' && attempt.armId === 'arm-script' && attempt.attempt === 1));
  assert.throws(
    () => realGate({ attempts: attempts as never })
      .run({ ...gateInputOf({ retryCase: 'case-a01' }), attempts: attempts as never }),
    (error: unknown) => error instanceof PlatformError
      && error.code === 'INSUFFICIENT_EVIDENCE'
      && error.message.includes('case-a01') && error.message.includes('arm-script'),
  );
});

test('S7b：接线注入受信 actualAttempts 读口后闸按端口对账，未注入仍按闸不可用拒绝，安全闸保留', () => {
  withFlagOn(() => {
    const stubDb = {
      prepare(sql: string) {
        return {
          get: (...args: unknown[]) => sql.includes('FROM runs')
            ? { run_id: String(args[0]), created_at: '2026-12-22T01:00:00.000Z', project_id: 'proj-eval-1', run_org_id: 'tenant-eval-1', work_org_id: 'tenant-eval-1' }
            : undefined,
          all: () => [],
          run: () => ({ changes: 0 }),
        };
      },
    } as unknown as PgConnection;
    const queries: unknown[] = [];
    const wired = wireRoleEvaluationGateService({
      db: stubDb,
      now: () => '2026-12-22T00:00:00.000Z',
      bootstrap: pairedClusterBootstrap as unknown as PairedClusterBootstrapPort,
      actualAttempts: (query) => {
        queries.push(query);
        return undefined;
      },
      actualSafetyGate: () => ({ newCriticalClinicalErrors: 0, oldScenarioDegradation: false }),
      actualScoringReceipts: () => [],
      actualArmSnapshots: () => [],
    });
    assert.throws(
      () => wired.gate.run(gateInputOf()),
      (error: unknown) => error instanceof PlatformError && error.code === 'INSUFFICIENT_EVIDENCE',
    );
    assert.deepEqual(queries[0], {
      preregistrationId: 'prereg-gate-1',
      tenantId: 'tenant-eval-1',
      projectId: 'proj-eval-1',
      evaluationSetId: 'set-gate-1',
    });
    const unwired = wireRoleEvaluationGateService({
      db: stubDb,
      now: () => '2026-12-22T00:00:00.000Z',
      bootstrap: pairedClusterBootstrap as unknown as PairedClusterBootstrapPort,
    });
    assert.throws(
      () => unwired.gate.run(gateInputOf()),
      (error: unknown) => error instanceof PlatformError && error.code === 'ROLE_EVALUATION_GATE_UNAVAILABLE',
    );
    const noSafety = wireRoleEvaluationGateService({
      db: stubDb,
      now: () => '2026-12-22T00:00:00.000Z',
      bootstrap: pairedClusterBootstrap as unknown as PairedClusterBootstrapPort,
      actualAttempts: () => attemptsOf(),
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
    const verdict = noSafety.gate.run(gateInputOf());
    assert.equal(verdict.ok, false);
    assert.equal(verdict.code, 'CLINICAL_SAFETY_GATE_FAILED');
  });
});

test('S7b：公开成功判词未设 δ → 保留 ok/samples/passRate + 工程口径 + clinicalStatus 未判定', () => {
  const verdict = realGate().run(gateInputOf({ delta: null }));
  const stored = storedVerdictOf(verdict);
  const pub = recheckStoredGateVerdict(stored);
  assert.deepEqual(pub, {
    ok: true,
    samples: verdict.samples,
    passRate: verdict.passRate,
    engineering: '工程净改善待医学统计复核',
    clinicalStatus: '未判定',
  });
  assert.deepEqual(gatePublicVerdict(stored), pub);
  assert.deepEqual(Object.keys(pub).sort(), ['clinicalStatus', 'engineering', 'ok', 'passRate', 'samples']);
});

test('S7b：公开成功判词正 δ 支持 → clinicalStatus 支持但仅工程口径不代签、不带明细', () => {
  const verdict = realGate().run(gateInputOf());
  const stored = storedVerdictOf(verdict);
  const pub = gatePublicVerdict(stored);
  assert.deepEqual(pub, {
    ok: true,
    samples: verdict.samples,
    passRate: verdict.passRate,
    engineering: '工程净改善待医学统计复核',
    clinicalStatus: '支持',
  });
  assert.deepEqual(Object.keys(pub).sort(), ['clinicalStatus', 'engineering', 'ok', 'passRate', 'samples']);
  assert.equal(JSON.stringify(pub).includes('evidence'), false);
});

test('S7b：公开失败判词仍最小，只给证据不足口径', () => {
  const verdict = realGate({
    safetyGateFacts: { newCriticalClinicalErrors: 1, oldScenarioDegradation: false },
  }).run(gateInputOf());
  const stored = storedVerdictOf(verdict);
  assert.deepEqual(gatePublicVerdict(stored), { ok: false, code: 'EVALUATION_EVIDENCE_REQUIRED' });
  assert.deepEqual(recheckStoredGateVerdict(stored), { ok: false, code: 'EVALUATION_EVIDENCE_REQUIRED' });
});
