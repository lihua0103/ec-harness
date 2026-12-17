/** ENT-08 兼容窗接入放行流程：内存库上验证 admit 在放行前用 compatWindowAllows 判窗。
 *  覆盖：窗内放行路径与既有行为一致（判定成功且落回执）；窗已过/已撤销被拒且原因可读、
 *  一行不写；查无登记窗同样被拒；不传 compatWindow 时保持既有逻辑不变。
 *  拒绝复用发布门禁既有码 RELEASE_POINTER_GATES_MISSING / RELEASE_POINTER_GATES_FAILED，不新造码。 */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { PlatformError } from '../src/registry.js';
import type { ReleaseTierConfig } from '../src/config-autonomy.js';
import type { Scenario } from '../src/scenarios/scenario-schema.js';
import type { CompatWindowRecord, CompatWindowStatus } from '../src/enterprise/release-compat-window.js';
import { applyAutonomySchema } from '../src/autonomy-schema.js';
import { applyDecisionSchema } from '../src/decision-schema.js';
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

/** 判定时刻固定，兼容窗区间据此构造，不读系统时钟。 */
const meta = { decidedAt: '2026-12-10T00:00:00.000Z', actor: 'session:release' };

const target = {
  receiptId: 'receipt-1',
  appId: 'app.clinical',
  appVersion: '1.2.0',
  releaseDigest: 'sha256:release',
};

/** 一条兼容窗；区间与状态由用例给，其余字段固定。 */
const windowOf = (
  status: CompatWindowStatus,
  opensAt: string,
  closesAt: string,
): CompatWindowRecord => ({
  releaseId: 'app.clinical@1.2.0',
  currentVersion: '1.2.0',
  previousVersion: '1.1.0',
  opensAt,
  closesAt,
  status,
  frozenRefs: '[]',
  updatedAt: opensAt,
});

/** 覆盖判定时刻的兼容窗（窗内）。 */
const openWindow = windowOf('OPEN', '2026-12-09T00:00:00.000Z', '2026-12-12T00:00:00.000Z');

/** 内存库 + 回执表与决策审计表；调用方负责 close。 */
function fixture(t: TestContext): { db: PgConnection; wiring: ReleaseWiring } {
  const db = openFixtureDb(t);
  applyAutonomySchema(db);
  applyDecisionSchema(db);
  return { db, wiring: createReleaseWiring({ db }) };
}

test('兼容窗内放行路径不变：判定成功、回执照常落库', (t) => {
  const { db, wiring } = fixture(t);
  try {
    const admitted = wiring.admit({
      config: developmentSynthetic, scenario: reviewedScenario, meta, target, compatWindow: openWindow,
    });
    assert.equal(admitted.verdict.tier, 'A2');
    assert.equal(admitted.verdict.autoReleasable, true);
    assert.equal(admitted.receiptId, 'receipt-1');
    assert.equal(wiring.receipt('receipt-1')?.tier, 'A2');
  } finally {
    closeFixtureDb(db);
  }
});

test('窗已过被拒：复用 GATES_FAILED 码，原因可读且不落回执', (t) => {
  const { db, wiring } = fixture(t);
  try {
    const expired = windowOf('OPEN', '2026-12-01T00:00:00.000Z', meta.decidedAt);
    assert.throws(
      () => wiring.admit({
        config: developmentSynthetic, scenario: reviewedScenario, meta, target, compatWindow: expired,
      }),
      (error: unknown) => {
        assert.ok(isPlatformError('RELEASE_POINTER_GATES_FAILED')(error));
        assert.match((error as Error).message, /兼容窗不允许放行/);
        assert.match((error as Error).message, /app\.clinical@1\.2\.0/);
        assert.match((error as Error).message, /status=OPEN/);
        return true;
      },
    );
    assert.equal(wiring.receipt('receipt-1'), undefined);
  } finally {
    closeFixtureDb(db);
  }
});

test('已撤销窗被拒：同样复用 GATES_FAILED 码', (t) => {
  const { db, wiring } = fixture(t);
  try {
    const revoked = windowOf('REVOKED', '2026-12-09T00:00:00.000Z', '2026-12-12T00:00:00.000Z');
    assert.throws(
      () => wiring.admit({
        config: developmentSynthetic, scenario: reviewedScenario, meta, target, compatWindow: revoked,
      }),
      (error: unknown) => {
        assert.ok(isPlatformError('RELEASE_POINTER_GATES_FAILED')(error));
        assert.match((error as Error).message, /status=REVOKED/);
        return true;
      },
    );
    assert.equal(wiring.receipt('receipt-1'), undefined);
  } finally {
    closeFixtureDb(db);
  }
});

test('查无登记窗被拒：复用 GATES_MISSING 码；不传 compatWindow 时保持既有逻辑', (t) => {
  const { db, wiring } = fixture(t);
  try {
    assert.throws(
      () => wiring.admit({
        config: developmentSynthetic, scenario: reviewedScenario, meta, target, compatWindow: null,
      }),
      (error: unknown) => {
        assert.ok(isPlatformError('RELEASE_POINTER_GATES_MISSING')(error));
        assert.match((error as Error).message, /兼容窗未登记/);
        return true;
      },
    );
    assert.equal(wiring.receipt('receipt-1'), undefined);

    const admitted = wiring.admit({ config: developmentSynthetic, scenario: reviewedScenario, meta, target });
    assert.equal(admitted.verdict.autoReleasable, true);
    assert.equal(wiring.receipt('receipt-1')?.receiptId, 'receipt-1');
  } finally {
    closeFixtureDb(db);
  }
});
