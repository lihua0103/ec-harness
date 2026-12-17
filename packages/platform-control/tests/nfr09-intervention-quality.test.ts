/** NFR-09：场景级人工介入质量三项指标可查（一次裁决通过率 / 审阅中位时长 / 抽检误判率）。
 *  - 纯读口径：只按库内已裁决包与抽检裁决聚合，无样本的指标为 null，不补零；
 *  - 控制面查询接口：服务方法按 spot-check.read 鉴权后返回同一口径，HTTP GET 可直接取。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService } from '../src/service.js';
import type { PlatformStore } from '../src/store.js';
import type { Principal } from '../src/policy.js';
import { applySpotCheckSchema } from '../src/autonomy/spot-check-schema.js';
import { applyAutonomySchema } from '../src/autonomy-schema.js';
import { decisionPackageInsert } from '../src/decision-package-store.js';
import { spotCheckInsert, type SpotCheckRecord } from '../src/autonomy/spot-check-store.js';
import { scenarioInterventionQuality } from '../src/autonomy/intervention-quality-query.js';
import { closeFixtureDb, openFixtureDb } from './pg-fixture.js';
import type { PgConnection } from '../src/pg/pg-connection.js';

const operator: Principal = { actorId: 'session:nfr09', kind: 'operator' };
const probe = (service: PlatformControlService) => service as unknown as { store: PlatformStore };
const T0 = '2026-12-01T00:00:00.000Z';
const at = (seconds: number): string => new Date(Date.parse(T0) + seconds * 1000).toISOString();

const insertDecided = (
  db: PgConnection,
  packageId: string,
  patch: { scenarioId?: string; level?: number; reviewSeconds: number },
): void => {
  const createdAt = at(0);
  const decision = {
    outcome: 'approve',
    actor: 'clinical.dm',
    note: 'ok',
    at: at(patch.reviewSeconds),
    level: patch.level ?? 0,
  };
  decisionPackageInsert(db, {
    packageId,
    runId: 'run-nfr09',
    workId: null,
    scenarioId: patch.scenarioId ?? 'scenario.a',
    subject: `subject-${packageId}`,
    status: 'DECIDED',
    level: 0,
    validUntil: at(7200),
    document: JSON.stringify({ packageId, status: 'DECIDED', createdAt, decision }),
    createdAt,
    updatedAt: decision.at,
  });
};

const sampleOf = (packageId: string, status: SpotCheckRecord['status']): SpotCheckRecord => ({
  sampleId: `sample-${packageId}`,
  sourceKind: 'DECISION_PACKAGE',
  sourceRef: packageId,
  runId: 'run-nfr09',
  workId: null,
  action: null,
  level: 'A2',
  roleId: null,
  scenarioId: 'scenario.a',
  subject: `subject-${packageId}`,
  reason: 'HIGH_APPROVAL_RATE',
  sampledAt: T0,
  status,
  verdictBy: status === 'PENDING' ? null : 'session:nfr09',
  verdictAt: status === 'PENDING' ? null : at(900),
  verdictNote: null,
  planJson: null,
  appliedAt: null,
});

test('NFR-09：按场景聚合一次通过率、审阅中位时长与抽检误判率', (t) => {
  const db = openFixtureDb(t);
  try {
    applyAutonomySchema(db);
    applySpotCheckSchema(db);
    insertDecided(db, 'pkg-1', { reviewSeconds: 60, level: 0 });
    insertDecided(db, 'pkg-2', { reviewSeconds: 120, level: 2 });
    insertDecided(db, 'pkg-3', { scenarioId: 'scenario.b', reviewSeconds: 30 });
    spotCheckInsert(db, sampleOf('pkg-1', 'CORRECT'));
    spotCheckInsert(db, sampleOf('pkg-2', 'MISJUDGED'));
    // pkg-3 未抽检：误判率只在有裁决样本的场景里出现。

    const [scenarioA, scenarioB] = scenarioInterventionQuality(db);
    assert.equal(scenarioA!.scenarioId, 'scenario.a');
    assert.equal(scenarioA!.packages, 2);
    assert.equal(scenarioA!.firstPassRate, 0.5, '第 0 级一次裁决的包占一半');
    assert.equal(scenarioA!.medianReviewMs, 90_000, '两个包审阅 60s/120s 的中位');
    assert.equal(scenarioA!.spotCheckMisjudgeRate, 0.5, '两次抽检一次误判');
    assert.equal(scenarioB!.scenarioId, 'scenario.b');
    assert.equal(scenarioB!.firstPassRate, 1);
    assert.equal(scenarioB!.spotCheckMisjudgeRate, null, '无抽检样本时不补零');
  } finally {
    closeFixtureDb(db);
  }
});

test('NFR-09：控制面查询接口返回同一口径，且按抽检读权限鉴权', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'nfr09-quality-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), null, undefined, {
    requireArtifacts: false,
  });
  try {
    const db = probe(service).store.db;
    insertDecided(db, 'pkg-a', { reviewSeconds: 30 });
    assert.deepEqual(service.interventionQualityReport(operator), [{
      scenarioId: 'scenario.a',
      packages: 1,
      firstPassRate: 1,
      medianReviewMs: 30_000,
      spotCheckMisjudgeRate: null,
    }]);
    // 服务主体没有抽检读权限：聚合不对外泄漏给后台服务。
    assert.throws(
      () => service.interventionQualityReport({ actorId: 'service:nfr09', kind: 'service' }, 10),
      (error: unknown) => (error as { code?: string }).code === 'PLATFORM_AUTHORIZATION_DENIED',
    );
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});
