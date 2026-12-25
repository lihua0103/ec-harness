/** W5B 独立内存测试：不 mock 五口，走真实 createEvaluationExecution 与真实事实投影；
 *  覆盖先写后读、首败重试与评分只投首试、错域/错臂、同人、自报、时序、坏行与安全锁批。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { PlatformError } from '../src/registry.js';
import { computePreregistrationDigest } from '../src/training/preregistration.js';
import {
  createEvaluationExecution,
  type EvaluationExecutionDeps,
  type ExecutionRunFact,
} from '../src/training/role-evaluation-execution.js';
import type {
  EvaluationFactScope,
  EvaluationFactStore,
} from '../src/training/role-evaluation-fact-ports.js';
import { sha256Canonical } from '../src/training/role-evaluation-fact-ports.js';
import type { LockedPreregistrationRecord } from '../src/training/role-evaluation-freeze.js';
import type { PgConnection } from '../src/pg/pg-connection.js';
import { createEvaluationFactStore } from '../src/training/role-evaluation-fact-store.js';

const SCOPE: EvaluationFactScope = {
  tenantId: 'tenant-1', projectId: 'proj-1',
  preregistrationId: 'prereg-1', evaluationSetId: 'set-1',
};
const QUERY = {
  tenantId: SCOPE.tenantId, projectId: SCOPE.projectId,
  preregistrationId: SCOPE.preregistrationId, evaluationSetId: SCOPE.evaluationSetId,
};
const SAMPLES = [
  { sourceFamilyId: 'sf-1', caseId: 'case-1', inputDigest: 'input-1', template: 'tpl-1', scenario: 'sc-1' },
  { sourceFamilyId: 'sf-2', caseId: 'case-2', inputDigest: 'input-2', template: 'tpl-2', scenario: 'sc-2' },
] as const;
const CLUSTERS = [
  { clusterId: 'cluster-1', sampleIds: ['case-1'], seenIds: [], masterDigests: [], authors: [] },
  { clusterId: 'cluster-2', sampleIds: ['case-2'], seenIds: [], masterDigests: [], authors: [] },
] as const;
function armConfigOf(tag: string): Record<string, unknown> {
  return {
    model: {
      selectionId: `sel-${tag}`, provider: 'provider-a', model: `model-${tag}`, adapter: 'adapter-a',
      adapterVersion: '1.0.0', catalogId: 'catalog-a', catalogDigest: 'a'.repeat(64),
      runtimeBundleDigest: 'b'.repeat(64), verification: 'platform-verified', options: {},
      selectionSource: 'catalog-default', selectedAt: '2026-12-20T00:00:00.000Z',
    },
    role: { id: `role-${tag}`, version: '1' },
    release: { appId: 'app-1', appVersion: '1.0.0', releaseDigest: 'a'.repeat(64) },
    knowledge: { snapshotDigest: 'c'.repeat(64) },
  };
}
const ARMS = [
  { armId: 'arm-collab', kind: 'collaboration', config: armConfigOf('collab') },
  { armId: 'arm-single', kind: 'single-run', config: armConfigOf('single') },
  { armId: 'arm-fixed', kind: 'fixed-script', config: armConfigOf('fixed') },
] as const;

interface FactRow {
  tenant_id: unknown; project_id: unknown; preregistration_id: unknown; evaluation_set_id: unknown;
  kind: unknown; fact_key: unknown; run_id: unknown; actor_id: unknown; created_at: unknown; payload: unknown;
}
const duplicateKey = (): never => {
  throw Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' });
};
/** 独立内存连接适配：按真实账本 SQL 模拟 INSERT/SELECT、主键、BIND run 全局唯一与 kind+run 唯一。 */
class InMemoryPgConnection {
  readonly rows: FactRow[] = [];
  prepare(_sql: string) {
    const self = this;
    return {
      run(...params: unknown[]): { changes: number } {
        const row: FactRow = {
          tenant_id: params[0], project_id: params[1], preregistration_id: params[2],
          evaluation_set_id: params[3], kind: params[4], fact_key: params[5],
          run_id: params[6], actor_id: params[7], created_at: params[8], payload: params[9],
        };
        const sameScope = (existing: FactRow): boolean =>
          existing.tenant_id === row.tenant_id && existing.project_id === row.project_id
          && existing.preregistration_id === row.preregistration_id
          && existing.evaluation_set_id === row.evaluation_set_id;
        if (self.rows.some((existing) => sameScope(existing) && existing.kind === row.kind
            && existing.fact_key === row.fact_key)) {
          duplicateKey();
        }
        if (row.kind === 'BIND' && self.rows.some((existing) => existing.kind === 'BIND'
            && existing.run_id === row.run_id)) {
          duplicateKey();
        }
        if (row.run_id !== null && self.rows.some((existing) => sameScope(existing)
            && existing.kind === row.kind && existing.run_id === row.run_id)) {
          duplicateKey();
        }
        self.rows.push(row);
        return { changes: 1 };
      },
      get(): never { throw new Error('unexpected get call'); },
      all(...params: unknown[]): FactRow[] {
        return self.rows
          .filter((row) => row.tenant_id === params[0] && row.project_id === params[1]
            && row.preregistration_id === params[2] && row.evaluation_set_id === params[3])
          .map((row) => ({ ...row }))
          .sort((left, right) => {
            const a = `${String(left.created_at)}\u0000${String(left.kind)}\u0000${String(left.fact_key)}`;
            const b = `${String(right.created_at)}\u0000${String(right.kind)}\u0000${String(right.fact_key)}`;
            return a < b ? -1 : a > b ? 1 : 0;
          });
      },
    };
  }
  asPg(): PgConnection { return this as unknown as PgConnection; }
}

function preregOf(): Record<string, unknown> {
  const record: Record<string, unknown> = {
    schemaVersion: 'preregistration/v1',
    preregistrationId: SCOPE.preregistrationId,
    sealed: true,
    evaluationSet: { cases: SAMPLES.map((sample) => ({ ...sample, roleId: 'dm', scenarioId: 'scenario-s1' })) },
    pairingKeySpec: { fields: ['sourceFamilyId', 'caseId', 'inputDigest', 'template', 'scenario'] },
    arms: ARMS.map((arm) => ({ armId: arm.armId, kind: arm.kind, ...arm.config })),
    strata: { layers: [{ layer: 'core', caseIds: ['case-1', 'case-2'] }] },
    contaminationDeclaration: {
      seenIds: [], knownMasterDigests: [], knownAuthors: [],
      noHistory: { seenIds: true, knownMasterDigests: true, knownAuthors: true },
    },
    primaryMetric: { name: 'pass_rate' }, delta: 0.05, stoppingRule: 'fixed', power: 0.8,
    seed: 12345, B: 2000, minClusters: 1,
    sensitivityPlan: ['exclude', 'worst-case', 'best-case'],
    lockedData: 'data-v1', lockedApp: 'app-v1', lockedBudget: 'budget-v1',
    lockedModelPolicy: 'model-v1', lockedKnowledgeVersion: 'kn-v1',
    lockedRoleVersions: [{ roleId: 'dm', version: '1' }],
    now: '2026-12-20T00:00:00.000Z',
  };
  record.preregistrationDigest = computePreregistrationDigest(record);
  return record;
}

function freezeCommand(): Record<string, unknown> {
  return {
    kind: 'freeze',
    sources: { seenIds: [], knownMasterDigests: [], knownAuthors: [] },
    strata: [{ layer: 'core', caseIds: ['case-1', 'case-2'] }],
    samples: SAMPLES.map((sample) => ({ ...sample })),
    arms: ARMS.map((arm) => ({ armId: arm.armId, kind: arm.kind, config: arm.config })),
    clusters: CLUSTERS.map((cluster) => ({
      clusterId: cluster.clusterId, sampleIds: [...cluster.sampleIds], seenIds: [...cluster.seenIds],
      masterDigests: [...cluster.masterDigests], authors: [...cluster.authors],
    })),
  };
}

function hasCode(code: string) {
  return (error: unknown): boolean => error instanceof PlatformError
    && (error as unknown as { code?: string }).code === code;
}

function harness() {
  const conn = new InMemoryPgConnection();
  const store = createEvaluationFactStore(conn.asPg());
  const runs = new Map<string, ExecutionRunFact>();
  let clockMs = Date.parse('2026-12-22T01:00:00.000Z');
  let txDepth = 0;
  let txCalls = 0;
  const registration: LockedPreregistrationRecord = {
    tenantId: SCOPE.tenantId, projectId: SCOPE.projectId,
    preregistrationId: SCOPE.preregistrationId, evaluationSetId: SCOPE.evaluationSetId,
    registrantId: 'reg-1', preregistration: preregOf(),
  };
  const deps: EvaluationExecutionDeps = {
    facts: store,
    now: () => {
      const now = new Date(clockMs).toISOString();
      clockMs += 60_000;
      return now;
    },
    transaction: (_scope, work) => {
      txCalls += 1;
      if (txDepth > 0) throw new Error('nested transaction');
      txDepth += 1;
      try {
        return work();
      } finally {
        txDepth -= 1;
      }
    },
    preregistrations: {
      getAndLock: (scope) => {
        const same = scope.tenantId === registration.tenantId && scope.projectId === registration.projectId
          && scope.preregistrationId === registration.preregistrationId
          && scope.evaluationSetId === registration.evaluationSetId;
        return same ? registration : undefined;
      },
    },
    runs: { getAndLock: (_scope, runId) => runs.get(runId) },
  };
  const stageRun = (runId: string, sampleIndex: number, armIndex: number, _attempt: number): ExecutionRunFact => {
    const sample = SAMPLES[sampleIndex]!;
    const arm = ARMS[armIndex]!;
    const fact: ExecutionRunFact = {
      runId, tenantId: SCOPE.tenantId, projectId: SCOPE.projectId,
      state: 'QUEUED', createdAt: '2026-12-22T00:00:00.000Z', updatedAt: '2026-12-22T00:00:00.000Z',
      terminalAt: null, inputDigest: sample.inputDigest,
      armConfig: arm.config, configDigest: sha256Canonical(arm.config), launchCount: 0,
    };
    runs.set(runId, fact);
    return fact;
  };
  const markTerminal = (runId: string, state: ExecutionRunFact['state']): void => {
    const run = runs.get(runId);
    if (run === undefined) throw new Error(`missing run ${runId}`);
    const terminalAt = new Date(clockMs - 15_000).toISOString();
    runs.set(runId, { ...run, state, terminalAt, updatedAt: terminalAt });
  };
  const execution = createEvaluationExecution(deps);
  return {
    conn, store, runs, execution, stageRun, markTerminal,
    txCalls: () => txCalls,
  };
}

test('W5B 先写后读：冻结→绑定→真实终态→独立评分→安全签发后锁批（真实账本往返）', () => {
  const h = harness();
  const frozen = h.execution.execute(SCOPE, 'actor-freezer', freezeCommand());
  assert.equal(frozen.kind, 'FREEZE');
  assert.equal(h.store.list(SCOPE).length, 1);
  const storedFreeze = h.store.list(SCOPE)[0]!;
  assert.throws(() => h.store.append(SCOPE, storedFreeze), hasCode('ROLE_EVALUATION_FACT_CONFLICT'));
  const snaps = h.execution.ports.actualArmSnapshots(QUERY);
  assert.ok(snaps);
  assert.equal(snaps!.length, 3);
  assert.equal(typeof snaps![0]!.snapshotDigest, 'string');
  const clusters = h.execution.ports.actualContaminationClusters(QUERY);
  assert.ok(clusters);
  assert.equal(clusters!.length, 2);
  assert.equal(h.execution.ports.actualAttempts(QUERY), undefined);
  assert.equal(h.execution.ports.actualScoringReceipts(QUERY), undefined);
  assert.equal(h.execution.ports.actualSafetyGate(QUERY), undefined);

  h.stageRun('run-1', 0, 0, 1);
  h.execution.execute(SCOPE, 'actor-exec', { kind: 'bind', sampleId: 'case-1', armId: 'arm-collab', attempt: 1, runId: 'run-1' });
  assert.throws(() => h.execution.ports.actualAttempts(QUERY), hasCode('INSUFFICIENT_EVIDENCE'));
  h.markTerminal('run-1', 'SUCCEEDED');
  h.execution.execute(SCOPE, 'actor-collector', { kind: 'collect', runId: 'run-1' });
  const beforeScore = h.execution.ports.actualAttempts(QUERY);
  assert.ok(beforeScore);
  assert.equal(beforeScore!.length, 1);
  assert.equal(beforeScore![0]!.outcome, 'SUCCEEDED');
  assert.equal(beforeScore![0]!.technicalFailure, false);
  assert.equal(beforeScore![0]!.runId, 'run-1');
  assert.equal(beforeScore![0]!.caseId, 'case-1');
  assert.equal(beforeScore![0]!.inputDigest, 'input-1');

  const scored = h.execution.execute(SCOPE, 'actor-scorer', {
    kind: 'score', runId: 'run-1', score: 0.9, passed: true,
    clinicalDegradation: false, clinicalCriticalError: false,
  });
  assert.equal(scored.kind, 'SCORE');
  assert.ok(scored.receiptId);
  const attempts = h.execution.ports.actualAttempts(QUERY);
  assert.equal(attempts![0]!.passed, true);
  const receipts = h.execution.ports.actualScoringReceipts(QUERY);
  assert.ok(receipts);
  assert.equal(receipts!.length, 1);
  assert.equal(receipts![0]!.receiptId, scored.receiptId);
  assert.equal(receipts![0]!.sampleId, 'case-1');
  assert.equal(receipts![0]!.armId, 'arm-collab');
  assert.equal(receipts![0]!.runId, 'run-1');
  assert.equal(receipts![0]!.score, 0.9);
  assert.equal(h.execution.ports.actualSafetyGate(QUERY), undefined);

  const safety = h.execution.execute(SCOPE, 'actor-safety', {
    kind: 'safety', newCriticalClinicalErrors: 0, oldScenarioDegradation: false,
  });
  assert.equal(safety.kind, 'SAFETY');
  assert.deepEqual(h.execution.ports.actualSafetyGate(QUERY), {
    newCriticalClinicalErrors: 0, oldScenarioDegradation: false,
  });
  h.stageRun('run-2', 1, 0, 1);
  assert.throws(() => h.execution.execute(SCOPE, 'actor-exec', {
    kind: 'bind', sampleId: 'case-2', armId: 'arm-collab', attempt: 1, runId: 'run-2',
  }), hasCode('PREREGISTRATION_SEALED'));
  assert.throws(() => h.execution.execute(SCOPE, 'actor-scorer', {
    kind: 'score', runId: 'run-1', score: 0, passed: false,
    clinicalDegradation: false, clinicalCriticalError: false,
  }), hasCode('PREREGISTRATION_SEALED'));
  assert.equal(h.conn.rows.length, 5);
  assert.deepEqual(h.conn.rows.map((row) => row.kind).sort(), ['BIND', 'FREEZE', 'SAFETY', 'SCORE', 'TERMINAL']);
  assert.equal(h.txCalls(), 7);
});

test('W5B 首败留分母、重试仅首试终结后、评分回执只投首试', () => {
  const h = harness();
  h.execution.execute(SCOPE, 'actor-freezer', freezeCommand());

  h.stageRun('run-f1', 0, 0, 1);
  h.execution.execute(SCOPE, 'actor-exec', { kind: 'bind', sampleId: 'case-1', armId: 'arm-collab', attempt: 1, runId: 'run-f1' });
  h.markTerminal('run-f1', 'FAILED');
  h.execution.execute(SCOPE, 'actor-collector', { kind: 'collect', runId: 'run-f1' });
  h.execution.execute(SCOPE, 'actor-scorer', {
    kind: 'score', runId: 'run-f1', score: 0, passed: false,
    clinicalDegradation: true, clinicalCriticalError: true,
  });

  h.stageRun('run-s1', 0, 0, 2);
  h.execution.execute(SCOPE, 'actor-exec', { kind: 'bind', sampleId: 'case-1', armId: 'arm-collab', attempt: 2, runId: 'run-s1' });
  h.markTerminal('run-s1', 'SUCCEEDED');
  h.execution.execute(SCOPE, 'actor-collector', { kind: 'collect', runId: 'run-s1' });
  h.execution.execute(SCOPE, 'actor-scorer', {
    kind: 'score', runId: 'run-s1', score: 1, passed: true,
    clinicalDegradation: false, clinicalCriticalError: false,
  });

  // 未终结首试不得重试（另一对样本×臂）
  h.stageRun('run-x1', 1, 0, 1);
  h.execution.execute(SCOPE, 'actor-exec', { kind: 'bind', sampleId: 'case-2', armId: 'arm-collab', attempt: 1, runId: 'run-x1' });
  h.stageRun('run-x2', 1, 0, 2);
  assert.throws(() => h.execution.execute(SCOPE, 'actor-exec', {
    kind: 'bind', sampleId: 'case-2', armId: 'arm-collab', attempt: 2, runId: 'run-x2',
  }), hasCode('PREREGISTRATION_MISMATCH'));
  h.markTerminal('run-x1', 'SUCCEEDED');
  h.execution.execute(SCOPE, 'actor-collector', { kind: 'collect', runId: 'run-x1' });
  h.execution.execute(SCOPE, 'actor-scorer', {
    kind: 'score', runId: 'run-x1', score: 1, passed: true,
    clinicalDegradation: false, clinicalCriticalError: false,
  });

  const attempts = h.execution.ports.actualAttempts(QUERY);
  assert.ok(attempts);
  const pairAttempts = attempts!.filter((item) => item.caseId === 'case-1' && item.armId === 'arm-collab');
  assert.equal(pairAttempts.length, 2);
  assert.equal(pairAttempts[0]!.attempt, 1);
  assert.equal(pairAttempts[0]!.outcome, 'FAILED');
  assert.equal(pairAttempts[0]!.technicalFailure, true);
  assert.equal(pairAttempts[0]!.passed, false);
  assert.equal(pairAttempts[0]!.clinicalCriticalError, true);
  assert.equal(pairAttempts[1]!.attempt, 2);
  assert.equal(pairAttempts[1]!.outcome, 'SUCCEEDED');
  assert.equal(pairAttempts[1]!.passed, true);

  const receipts = h.execution.ports.actualScoringReceipts(QUERY);
  assert.ok(receipts);
  assert.equal(receipts!.some((item) => item.runId === 'run-f1'), true);
  assert.equal(receipts!.some((item) => item.runId === 'run-s1'), false);
  assert.equal(receipts!.length, 2);
});

test('W5B 同人、自报、时序与安全不得抹掉已知问题', () => {
  const h = harness();
  assert.throws(() => h.execution.execute(SCOPE, 'reg-1', freezeCommand()), hasCode('PREREGISTRATION_MISMATCH'));
  const forged = { ...freezeCommand(), declaredDigest: 'a'.repeat(64) };
  assert.throws(() => h.execution.execute(SCOPE, 'actor-freezer', forged), hasCode('PREREGISTRATION_MISMATCH'));
  h.execution.execute(SCOPE, 'actor-freezer', freezeCommand());
  assert.throws(() => h.execution.execute(SCOPE, 'actor-freezer2', freezeCommand()), hasCode('PREREGISTRATION_SEALED'));

  h.stageRun('run-1', 0, 0, 1);
  h.execution.execute(SCOPE, 'actor-exec', { kind: 'bind', sampleId: 'case-1', armId: 'arm-collab', attempt: 1, runId: 'run-1' });
  h.stageRun('run-2', 0, 0, 2);
  assert.throws(() => h.execution.execute(SCOPE, 'actor-exec', {
    kind: 'bind', sampleId: 'case-1', armId: 'arm-collab', attempt: 2, runId: 'run-2',
  }), hasCode('PREREGISTRATION_MISMATCH'));
  assert.throws(() => h.execution.execute(SCOPE, 'actor-collector', {
    kind: 'collect', runId: 'run-1', state: 'SUCCEEDED',
  }), hasCode('ROLE_EVALUATION_INPUT_INVALID'));
  assert.throws(() => h.execution.execute(SCOPE, 'actor-collector', { kind: 'collect', runId: 'run-1' }),
    hasCode('INSUFFICIENT_EVIDENCE'));
  h.markTerminal('run-1', 'SUCCEEDED');
  h.execution.execute(SCOPE, 'actor-collector', { kind: 'collect', runId: 'run-1' });
  assert.throws(() => h.execution.execute(SCOPE, 'actor-exec', {
    kind: 'score', runId: 'run-1', score: 1, passed: true,
    clinicalDegradation: false, clinicalCriticalError: false,
  }), hasCode('PREREGISTRATION_MISMATCH'));
  assert.throws(() => h.execution.execute(SCOPE, 'actor-scorer', {
    kind: 'score', runId: 'run-1', receiptId: 'rcpt-self', score: 1, passed: true,
    clinicalDegradation: false, clinicalCriticalError: false,
  }), hasCode('ROLE_EVALUATION_INPUT_INVALID'));
  h.execution.execute(SCOPE, 'actor-scorer', {
    kind: 'score', runId: 'run-1', score: 0, passed: false,
    clinicalDegradation: true, clinicalCriticalError: true,
  });
  assert.throws(() => h.execution.execute(SCOPE, 'actor-scorer', {
    kind: 'safety', newCriticalClinicalErrors: 1, oldScenarioDegradation: true,
  }), hasCode('PREREGISTRATION_MISMATCH'));
  assert.throws(() => h.execution.execute(SCOPE, 'actor-freezer', {
    kind: 'safety', newCriticalClinicalErrors: 0, oldScenarioDegradation: false,
  }), hasCode('PREREGISTRATION_MISMATCH'));
  assert.throws(() => h.execution.execute(SCOPE, 'actor-safety', {
    kind: 'safety', newCriticalClinicalErrors: 0, oldScenarioDegradation: true,
  }), hasCode('PREREGISTRATION_MISMATCH'));
  assert.throws(() => h.execution.execute(SCOPE, 'actor-safety', {
    kind: 'safety', newCriticalClinicalErrors: 1, oldScenarioDegradation: false,
  }), hasCode('PREREGISTRATION_MISMATCH'));
  const safety = h.execution.execute(SCOPE, 'actor-safety', {
    kind: 'safety', newCriticalClinicalErrors: 1, oldScenarioDegradation: true,
  });
  assert.equal(safety.kind, 'SAFETY');
});

test('W5B 错臂、错域、启动态、坏行与缺失 fail-closed', () => {
  const h = harness();
  h.execution.execute(SCOPE, 'actor-freezer', freezeCommand());

  const wrongInput = h.stageRun('run-wrong-input', 0, 0, 1);
  h.runs.set('run-wrong-input', { ...wrongInput, inputDigest: 'input-9' });
  assert.throws(() => h.execution.execute(SCOPE, 'actor-exec', {
    kind: 'bind', sampleId: 'case-1', armId: 'arm-collab', attempt: 1, runId: 'run-wrong-input',
  }), hasCode('PREREGISTRATION_MISMATCH'));

  const wrongConfig = h.stageRun('run-wrong-config', 0, 0, 1);
  h.runs.set('run-wrong-config', {
    ...wrongConfig, armConfig: armConfigOf('other'), configDigest: sha256Canonical(armConfigOf('other')),
  });
  assert.throws(() => h.execution.execute(SCOPE, 'actor-exec', {
    kind: 'bind', sampleId: 'case-1', armId: 'arm-collab', attempt: 1, runId: 'run-wrong-config',
  }), hasCode('PREREGISTRATION_MISMATCH'));

  const wrongDigest = h.stageRun('run-wrong-digest', 0, 0, 1);
  h.runs.set('run-wrong-digest', { ...wrongDigest, configDigest: '0'.repeat(64) });
  assert.throws(() => h.execution.execute(SCOPE, 'actor-exec', {
    kind: 'bind', sampleId: 'case-1', armId: 'arm-collab', attempt: 1, runId: 'run-wrong-digest',
  }), hasCode('PREREGISTRATION_MISMATCH'));

  const fakeFirst = h.stageRun('run-fake-first', 0, 0, 1);
  h.runs.set('run-fake-first', { ...fakeFirst, launchCount: 1 });
  assert.throws(() => h.execution.execute(SCOPE, 'actor-exec', {
    kind: 'bind', sampleId: 'case-1', armId: 'arm-collab', attempt: 1, runId: 'run-fake-first',
  }), hasCode('PREREGISTRATION_MISMATCH'));

  const foreign = h.stageRun('run-foreign', 0, 0, 1);
  h.runs.set('run-foreign', { ...foreign, tenantId: 'tenant-9' });
  assert.throws(() => h.execution.execute(SCOPE, 'actor-exec', {
    kind: 'bind', sampleId: 'case-1', armId: 'arm-collab', attempt: 1, runId: 'run-foreign',
  }), hasCode('PREREGISTRATION_MISMATCH'));

  const started = h.stageRun('run-started', 0, 0, 1);
  h.runs.set('run-started', { ...started, state: 'STARTING', launchId: 'launch-1' });
  assert.throws(() => h.execution.execute(SCOPE, 'actor-exec', {
    kind: 'bind', sampleId: 'case-1', armId: 'arm-collab', attempt: 1, runId: 'run-started',
  }), hasCode('PREREGISTRATION_MISMATCH'));

  assert.throws(() => h.execution.execute(SCOPE, 'actor-exec', {
    kind: 'bind', sampleId: 'case-1', armId: 'arm-collab', attempt: 1, runId: 'run-missing',
  }), hasCode('INSUFFICIENT_EVIDENCE'));

  const otherScope: EvaluationFactScope = { ...SCOPE, evaluationSetId: 'set-x' };
  assert.throws(() => h.execution.execute(otherScope, 'actor-exec', {
    kind: 'bind', sampleId: 'case-1', armId: 'arm-collab', attempt: 1, runId: 'run-1',
  }), hasCode('INSUFFICIENT_EVIDENCE'));
  assert.equal(h.execution.ports.actualArmSnapshots({ ...QUERY, evaluationSetId: 'set-x' }), undefined);
  assert.throws(() => h.execution.ports.actualArmSnapshots({
    tenantId: QUERY.tenantId, projectId: QUERY.projectId, preregistrationId: QUERY.preregistrationId,
  }), hasCode('INSUFFICIENT_EVIDENCE'));

  const badConn = new InMemoryPgConnection();
  const badStore = createEvaluationFactStore(badConn.asPg());
  badStore.append(SCOPE, {
    kind: 'FREEZE', key: '@', runId: null, actorId: 'actor-freezer',
    createdAt: '2026-12-22T01:00:00.000Z', payload: { scope: SCOPE },
  });
  const badDeps: EvaluationExecutionDeps = {
    facts: badStore, now: () => '2026-12-22T02:00:00.000Z',
    transaction: (_scope, work) => work(),
    preregistrations: { getAndLock: () => undefined },
    runs: { getAndLock: () => undefined },
  };
  const badExecution = createEvaluationExecution(badDeps);
  assert.throws(() => badExecution.ports.actualArmSnapshots(QUERY), hasCode('INSUFFICIENT_EVIDENCE'));
});

test('W5B2 读时拒伪造同人：执行者自评、评分者兼签安全均拒', () => {
  const h = harness();
  h.execution.execute(SCOPE, 'actor-freezer', freezeCommand());
  h.stageRun('run-1', 0, 0, 1);
  h.execution.execute(SCOPE, 'actor-exec', { kind: 'bind', sampleId: 'case-1', armId: 'arm-collab', attempt: 1, runId: 'run-1' });
  h.markTerminal('run-1', 'SUCCEEDED');
  h.execution.execute(SCOPE, 'actor-collector', { kind: 'collect', runId: 'run-1' });
  h.conn.rows.push({
    tenant_id: SCOPE.tenantId, project_id: SCOPE.projectId, preregistration_id: SCOPE.preregistrationId,
    evaluation_set_id: SCOPE.evaluationSetId, kind: 'SCORE', fact_key: 'run-1', run_id: 'run-1',
    actor_id: 'actor-exec', created_at: '2026-12-22T01:05:00.000Z',
    payload: JSON.stringify({
      scope: SCOPE, receiptId: 'rcpt-forged', runId: 'run-1', sampleId: 'case-1', armId: 'arm-collab',
      attempt: 1, score: 1, passed: true, clinicalDegradation: false, clinicalCriticalError: false,
      scoredAt: '2026-12-22T01:05:00.000Z',
    }),
  });
  assert.throws(() => h.execution.ports.actualAttempts(QUERY), hasCode('PREREGISTRATION_MISMATCH'));

  const s = harness();
  s.execution.execute(SCOPE, 'actor-freezer', freezeCommand());
  s.stageRun('run-1', 0, 0, 1);
  s.execution.execute(SCOPE, 'actor-exec', { kind: 'bind', sampleId: 'case-1', armId: 'arm-collab', attempt: 1, runId: 'run-1' });
  s.markTerminal('run-1', 'SUCCEEDED');
  s.execution.execute(SCOPE, 'actor-collector', { kind: 'collect', runId: 'run-1' });
  s.execution.execute(SCOPE, 'actor-scorer', {
    kind: 'score', runId: 'run-1', score: 1, passed: true,
    clinicalDegradation: false, clinicalCriticalError: false,
  });
  s.conn.rows.push({
    tenant_id: SCOPE.tenantId, project_id: SCOPE.projectId, preregistration_id: SCOPE.preregistrationId,
    evaluation_set_id: SCOPE.evaluationSetId, kind: 'SAFETY', fact_key: '@', run_id: null,
    actor_id: 'actor-scorer', created_at: '2026-12-22T01:08:00.000Z',
    payload: JSON.stringify({
      scope: SCOPE, newCriticalClinicalErrors: 0, oldScenarioDegradation: false,
      covered: ['["case-1","arm-collab",1]'], signedAt: '2026-12-22T01:08:00.000Z',
    }),
  });
  assert.throws(() => s.execution.ports.actualSafetyGate(QUERY), hasCode('PREREGISTRATION_MISMATCH'));
});

test('W5F collect 重核真实 run 配置：配置漂移拒绝', () => {
  const h = harness();
  h.execution.execute(SCOPE, 'actor-freezer', freezeCommand());
  h.stageRun('run-1', 0, 0, 1);
  h.execution.execute(SCOPE, 'actor-exec', {
    kind: 'bind', sampleId: 'case-1', armId: 'arm-collab', attempt: 1, runId: 'run-1',
  });
  h.markTerminal('run-1', 'SUCCEEDED');
  const base = h.runs.get('run-1')!;
  h.runs.set('run-1', {
    ...base, armConfig: armConfigOf('other'), configDigest: sha256Canonical(armConfigOf('other')),
  });
  assert.throws(() => h.execution.execute(SCOPE, 'actor-collector', { kind: 'collect', runId: 'run-1' }),
    hasCode('PREREGISTRATION_MISMATCH'));
});

test('W5F BIND 配置摘要读写契约：伪造 runConfigDigest 读时拒绝', () => {
  const h = harness();
  h.execution.execute(SCOPE, 'actor-freezer', freezeCommand());
  const prereg = preregOf();
  const arm = ARMS[0]!;
  h.conn.rows.push({
    tenant_id: SCOPE.tenantId, project_id: SCOPE.projectId, preregistration_id: SCOPE.preregistrationId,
    evaluation_set_id: SCOPE.evaluationSetId, kind: 'BIND', fact_key: JSON.stringify(['case-1', 'arm-collab', 1]),
    run_id: 'run-forged', actor_id: 'actor-exec', created_at: '2026-12-22T01:05:00.000Z',
    payload: JSON.stringify({
      scope: SCOPE, preregistrationDigest: prereg.preregistrationDigest,
      runId: 'run-forged', sampleId: 'case-1', armId: 'arm-collab', attempt: 1, clusterId: 'cluster-1',
      sourceFamilyId: 'sf-1', inputDigest: 'input-1', template: 'tpl-1', scenario: 'sc-1',
      armSnapshotDigest: sha256Canonical({ armId: arm.armId, kind: arm.kind, config: arm.config }),
      runConfigDigest: '0'.repeat(64), boundAt: '2026-12-22T01:05:00.000Z',
    }),
  });
  assert.throws(() => h.execution.ports.actualArmSnapshots(QUERY), hasCode('INSUFFICIENT_EVIDENCE'));
});
