/** 放行准入接线层用例：内存库 + 既有 schema 上验证工厂装配、判定后落回执、失效端口转调与
 *  无数据时的空结果。覆盖：admit 成功返回 { verdict, receipt, receiptId } 且回执可按 id 取回；
 *  basisState 空库返回 NONE；invalidate 未知 run 抛既有 DECISION_BASIS_NOT_FOUND；
 *  basisState 空入参抛既有 DECISION_INVALIDATION_INPUT_INVALID；未落回执的 id 返回 undefined。 */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { PlatformError } from '../src/registry.js';
import type { ReleaseTierConfig } from '../src/config-autonomy.js';
import type { Scenario } from '../src/scenarios/scenario-schema.js';
import { applyAutonomySchema } from '../src/autonomy-schema.js';
import { applyDecisionSchema } from '../src/decision-schema.js';
import { decisionAuditAppend } from '../src/decision-store.js';
import { createReleaseWiring, type ReleaseWiring } from '../src/wiring/release-wiring.js';
import { closeFixtureDb, openFixtureDb } from './pg-fixture.js';
import type { PgConnection } from '../src/pg/pg-connection.js';

const isPlatformError = (code: string) => (error: unknown) =>
  error instanceof PlatformError && error.code === code;

/** 部署配置：开发+合成、不受监管、签署规则已知、租户上限 A2。 */
const developmentSynthetic: ReleaseTierConfig = {
  environment: 'development',
  dataClass: 'synthetic',
  regulated: false,
  tenantCap: 'A2',
  signingRulesKnown: true,
};

/** 场景声明了独立复核岗位（与编写岗位不同岗）。 */
const reviewedScenario: Pick<Scenario, 'coauthorStructure'> = {
  coauthorStructure: {
    leadAuthor: { roleId: 'clinical.dm', section: '统计' },
    contributions: [{ section: '统计', contributorRoles: ['clinical.stat'], degradable: false }],
    independentReview: { roleId: 'clinical.qa' },
  },
};

const meta = { decidedAt: '2026-12-10T00:00:00.000Z', actor: 'session:release' };

const target = {
  receiptId: 'receipt-1',
  appId: 'app.clinical',
  appVersion: '1.2.0',
  releaseDigest: 'sha256:release',
};

/** 内存库 + 回执表与决策审计表；调用方负责 close。 */
function fixture(t: TestContext): { db: PgConnection; wiring: ReleaseWiring } {
  const db = openFixtureDb(t);
  applyAutonomySchema(db);
  applyDecisionSchema(db);
  return { db, wiring: createReleaseWiring({ db }) };
}

test('admit 判定成功后才落回执，回执可按 id 取回且字段与判定一致', (t) => {
  const { db, wiring } = fixture(t);
  try {
    const admitted = wiring.admit({ config: developmentSynthetic, scenario: reviewedScenario, meta, target });
    assert.equal(admitted.verdict.tier, 'A2');
    assert.equal(admitted.verdict.autoReleasable, true);
    assert.deepEqual(admitted.verdict.basis, ['DEVELOPMENT_SYNTHETIC_A2']);
    assert.equal(admitted.receipt.tier, 'A2');
    assert.equal(admitted.receipt.environment, 'development');
    assert.equal(admitted.receipt.dataClass, 'synthetic');
    assert.equal(admitted.receipt.independence, 'human-review');
    assert.equal(admitted.receipt.decidedAt, meta.decidedAt);
    assert.equal(admitted.receipt.actor, meta.actor);
    assert.equal(admitted.receiptId, 'receipt-1');

    const stored = wiring.receipt('receipt-1');
    assert.equal(stored?.tier, 'A2');
    assert.equal(stored?.autoReleasable, true);
    assert.equal(stored?.appId, 'app.clinical');
    assert.equal(stored?.appVersion, '1.2.0');
    assert.equal(stored?.releaseDigest, 'sha256:release');
    assert.equal(stored?.environment, 'development');
    assert.equal(stored?.dataClass, 'synthetic');
    assert.equal(stored?.independence, 'human-review');
    assert.equal(stored?.decidedAt, meta.decidedAt);
    assert.equal(stored?.actor, meta.actor);
    assert.deepEqual(JSON.parse(stored?.document ?? '{}'), admitted.receipt);
    assert.equal(wiring.latestReceipt('app.clinical', '1.2.0', 'sha256:release')?.receiptId, 'receipt-1');
  } finally {
    closeFixtureDb(db);
  }
});

test('回执主键重复由存储当场拒绝，判定结论本身不受影响', (t) => {
  const { db, wiring } = fixture(t);
  try {
    wiring.admit({ config: developmentSynthetic, scenario: reviewedScenario, meta, target });
    // 用 savepoint 隔离期望失败：主键冲突回滚到保存点，外层事务不残留中止状态，后续查询照常。
    assert.throws(
      () => db.transaction(() => wiring.admit({ config: developmentSynthetic, scenario: reviewedScenario, meta, target })),
      (error: unknown) => error instanceof Error && /UNIQUE|PRIMARY/i.test(error.message),
    );
    assert.equal(wiring.receipt('receipt-1')?.receiptId, 'receipt-1');
  } finally {
    closeFixtureDb(db);
  }
});

test('空库上 basisState 返回 NONE，未落回执的 id 返回 undefined，不编造数据', (t) => {
  const { db, wiring } = fixture(t);
  try {
    assert.deepEqual(wiring.basisState('run-missing', 'run.dispatch'), { state: 'NONE' });
    assert.equal(wiring.receipt('receipt-missing'), undefined);
    assert.equal(wiring.latestReceipt('app.clinical', '1.2.0', 'sha256:release'), undefined);
  } finally {
    closeFixtureDb(db);
  }
});

test('invalidate 转调既有写口，空入参与未知 run 抛既有错误码', (t) => {
  const { db, wiring } = fixture(t);
  try {
    decisionAuditAppend(db, {
      runId: 'run-1',
      workId: 'work-1',
      action: 'run.dispatch',
      scenarioId: 'scenario.a',
      roleId: 'clinical.dm',
      autonomyLevel: 'confirm-first',
      rejected: false,
      basis: JSON.stringify(['HUMAN_APPROVED']),
      policyVersion: 3,
      correlationId: 'corr-basis',
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    assert.equal(wiring.basisState('run-1', 'run.dispatch').state, 'VALID');

    const sequence = wiring.invalidate({
      runId: 'run-1',
      action: 'run.dispatch',
      event: 'CANCELLED',
      actor: 'operator.a',
      at: '2026-01-02T00:00:00.000Z',
    });
    assert.equal(typeof sequence, 'number');
    const state = wiring.basisState('run-1', 'run.dispatch');
    assert.equal(state.state, 'INVALIDATED');
    assert.equal(state.invalidatedBy, 'SIGNATURE_INVALIDATED_CANCELLED');

    assert.throws(
      () => wiring.basisState('', 'run.dispatch'),
      isPlatformError('DECISION_INVALIDATION_INPUT_INVALID'),
    );
    assert.throws(
      () => wiring.invalidate({
        runId: 'run-missing',
        action: 'run.dispatch',
        event: 'CANCELLED',
        actor: 'operator.a',
        at: '2026-01-02T00:00:00.000Z',
      }),
      isPlatformError('DECISION_BASIS_NOT_FOUND'),
    );
  } finally {
    closeFixtureDb(db);
  }
});
