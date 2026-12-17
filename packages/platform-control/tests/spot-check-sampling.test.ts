// 抽检采样：三来源候选、比例 0/1 两端、同种子确定性、已采样去重、异常处置强制入选、
// 重复采样不产生重复行、裁决与挂起的存储约束。库用内存 sqlite，先建三张来源表与两张抽检表。
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import type { SpotCheckPolicy } from '@ec-clinical/platform-runtime';
import { applyDecisionSchema } from '../src/decision-schema.js';
import { applyAutonomySchema } from '../src/autonomy-schema.js';
import { applySpotCheckSchema } from '../src/autonomy/spot-check-schema.js';
import { decisionAuditAppend } from '../src/decision-store.js';
import { decisionPackageInsert } from '../src/decision-package-store.js';
import { autonomyAuditAppend } from '../src/autonomy-audit-store.js';
import { PlatformError } from '../src/registry.js';
import {
  spotCheckGet,
  spotCheckHoldFindActive,
  spotCheckHoldInsert,
  spotCheckHoldListActive,
  spotCheckHoldReleaseBySample,
  spotCheckListByStatus,
  spotCheckMarkApplied,
  spotCheckVerdict,
  type SpotCheckRecord,
} from '../src/autonomy/spot-check-store.js';
import { createSpotCheckService, type SpotCheckSampleResult } from '../src/autonomy/spot-check-service.js';
import { closeFixtureDb, openFixtureDb } from './pg-fixture.js';
import type { PgConnection } from '../src/pg/pg-connection.js';

const T0 = '2026-01-01T00:00:00.000Z';
const at = (seconds: number): string => new Date(Date.parse(T0) + seconds * 1000).toISOString();

/** 建内存库：三张来源表与两张抽检表；调用方负责 close。 */
const memoryDb = (t: TestContext): PgConnection => {
  const db = openFixtureDb(t);
  applyDecisionSchema(db);
  applyAutonomySchema(db);
  applySpotCheckSchema(db);
  return db;
};

/** 追加一条 A2/A3 决策审计；role/scenario 传 undefined 表示不参与同意率口径。 */
const appendAudit = (
  db: PgConnection,
  patch: {
    level?: string;
    roleId?: string;
    scenarioId?: string;
    rejected?: boolean;
    action?: string;
    createdAt?: string;
    runId?: string;
    workId?: string;
  } = {},
): number =>
  decisionAuditAppend(db, {
    runId: patch.runId ?? 'run-1',
    workId: patch.workId ?? 'work-1',
    action: patch.action ?? 'run.dispatch',
    ...(patch.scenarioId !== undefined ? { scenarioId: patch.scenarioId } : {}),
    ...(patch.roleId !== undefined ? { roleId: patch.roleId } : {}),
    autonomyLevel: patch.level ?? 'A2',
    rejected: patch.rejected ?? false,
    basis: JSON.stringify(['HUMAN_APPROVED']),
    createdAt: patch.createdAt ?? at(0),
  });

/** 插入一个已裁决的决定包；document 带 decision 与可选 autonomyLevel。 */
const insertDecidedPackage = (
  db: PgConnection,
  packageId: string,
  patch: { outcome?: 'approve' | 'reject'; level?: string; createdAt?: string; decidedAt?: string } = {},
): void => {
  const createdAt = patch.createdAt ?? at(0);
  const decidedAt = patch.decidedAt ?? at(600);
  const document = {
    packageId,
    status: 'DECIDED',
    createdAt,
    ...(patch.level !== undefined ? { autonomyLevel: patch.level } : {}),
    decision: { outcome: patch.outcome ?? 'reject', actor: 'clinical.dm', note: 'ok', at: decidedAt, level: 0 },
  };
  decisionPackageInsert(db, {
    packageId,
    runId: 'run-1',
    workId: 'work-1',
    scenarioId: 'scenario.a',
    subject: `subject-${packageId}`,
    status: 'DECIDED',
    level: 0,
    validUntil: at(7200),
    document: JSON.stringify(document),
    createdAt,
    updatedAt: decidedAt,
  });
};

/** 追加一条 AUTO_DISPOSITION 审计事件；document 里带对象 kind/id，供主题解析。 */
const appendDisposition = (
  db: PgConnection,
  eventId: string,
  patch: { code?: string; level?: string; at?: string; objectKind?: string; objectId?: string } = {},
): void => {
  const code = patch.code ?? 'RUN_ORPHAN_RECONCILED';
  const objectKind = patch.objectKind ?? 'run';
  const objectId = patch.objectId ?? 'run-1';
  autonomyAuditAppend(db, {
    eventId,
    traceId: `trace-${eventId}`,
    eventType: 'AUTO_DISPOSITION',
    tenantId: 'tenant-a',
    actor: 'harness-agent-1',
    action: code,
    autonomyLevel: patch.level ?? 'A3',
    outcome: 'APPLIED',
    at: patch.at ?? at(0),
    document: JSON.stringify({ type: 'AUTO_DISPOSITION', action: code, object: { kind: objectKind, id: objectId, version: '1' } }),
  });
};

const policy = (rateByLevel: SpotCheckPolicy['rateByLevel'], seed = 'spot-seed'): SpotCheckPolicy =>
  ({ rateByLevel, seed });

/** 造服务：审计收集到内存数组，时钟取固定时刻。 */
const serviceOf = (
  db: PgConnection,
  spotPolicy: SpotCheckPolicy,
  clock: { at?: string } = {},
): { service: ReturnType<typeof createSpotCheckService>; audits: unknown[] } => {
  const audits: unknown[] = [];
  const service = createSpotCheckService({
    db,
    policyOf: () => spotPolicy,
    now: () => clock.at ?? T0,
    audit: (_actor, _action, _target, details) => { audits.push(details); },
  });
  return { service, audits };
};

/** 库内全部样本，按 source_kind、source_ref 排序。 */
const samplesOf = (db: PgConnection): SpotCheckRecord[] => {
  const rows = db.prepare('SELECT * FROM spot_checks ORDER BY source_kind, source_ref').all();
  return rows.map((row) => spotCheckGet(db, String(row.sample_id))!);
};

const rowCount = (db: PgConnection): number =>
  Number((db.prepare('SELECT COUNT(*) AS n FROM spot_checks').get() ?? { n: 0 }).n);

test('the same seed and the same facts yield the same samples twice', (t) => {
  const build = (t: TestContext): PgConnection => {
    const db = memoryDb(t);
    for (let index = 0; index < 6; index += 1) {
      appendAudit(db, { createdAt: at(index), action: `action-${index}` });
    }
    return db;
  };
  const first = build(t);
  const second = build(t);
  try {
    const one = serviceOf(first, policy({ A2: 0.5, A3: 0.5 })).service.sample();
    const two = serviceOf(second, policy({ A2: 0.5, A3: 0.5 })).service.sample();
    assert.ok(one.sampled > 0 && one.sampled < 6, `partial selection expected, got ${one.sampled}`);
    assert.deepEqual(
      samplesOf(first).map((row) => row.sourceRef),
      samplesOf(second).map((row) => row.sourceRef),
    );
    assert.deepEqual(two.byReason, one.byReason);
  } finally {
    first.close();
    second.close();
  }
});

test('rate 0 samples nothing from proportional candidates and rate 1 samples them all', (t) => {
  const seedDb = (db: PgConnection): void => {
    // 不带角色/场景：同意率口径不生效；decidedAt 取 10 分钟，审阅时长不低于 2 分钟，避免 NFR-09 强制入选。
    appendAudit(db, { createdAt: at(0), action: 'a-0' });
    appendAudit(db, { createdAt: at(1), action: 'a-1' });
    insertDecidedPackage(db, 'pkg-1', { outcome: 'reject', decidedAt: at(600) });
    appendDisposition(db, 'evt-plain', { code: 'RUN_ORPHAN_RECONCILED', at: at(0) });
  };
  const zero = memoryDb(t);
  const full = memoryDb(t);
  try {
    seedDb(zero);
    seedDb(full);
    const zeroResult: SpotCheckSampleResult = serviceOf(zero, policy({ A2: 0, A3: 0 })).service.sample();
    assert.equal(zeroResult.sampled, 0);
    assert.equal(rowCount(zero), 0);

    const fullResult = serviceOf(full, policy({ A2: 1, A3: 1 })).service.sample();
    assert.equal(fullResult.sampled, 4);
    assert.equal(fullResult.candidates, 4);
    assert.equal(rowCount(full), 4);
  } finally {
    zero.close();
    full.close();
  }
});

test('an already sampled source never enters the candidate pool again', (t) => {
  const db = memoryDb(t);
  try {
    appendAudit(db, { createdAt: at(0), action: 'a-0' });
    const service = serviceOf(db, policy({ A2: 1, A3: 1 })).service;
    assert.equal(service.sample().sampled, 1);
    const second = service.sample();
    assert.equal(second.candidates, 0);
    assert.equal(second.sampled, 0);
    assert.equal(rowCount(db), 1);
  } finally {
    closeFixtureDb(db);
  }
});

test('abnormal dispositions are always sampled with reason ABNORMAL_DISPOSITION even at rate 0', (t) => {
  const db = memoryDb(t);
  try {
    appendDisposition(db, 'evt-dead', { code: 'RUN_DISPATCH_DEAD_LETTERED', at: at(0) });
    appendDisposition(db, 'evt-plain', { code: 'RUN_ORPHAN_RECONCILED', at: at(1) });
    const result = serviceOf(db, policy({ A2: 0, A3: 0 })).service.sample();
    assert.equal(result.sampled, 1);
    assert.deepEqual(result.byReason, { ABNORMAL_DISPOSITION: 1 });
    const rows = samplesOf(db);
    assert.equal(rows[0]?.sourceRef, 'evt-dead');
    assert.equal(rows[0]?.reason, 'ABNORMAL_DISPOSITION');
    assert.equal(rows[0]?.level, 'A3');
  } finally {
    closeFixtureDb(db);
  }
});

test('all three sources contribute a sample and the stored columns match their origin', (t) => {
  const db = memoryDb(t);
  try {
    const sequence = appendAudit(db, {
      level: 'A3',
      roleId: 'clinical.dm',
      scenarioId: 'scenario.a',
      action: 'run.dispatch',
      createdAt: at(0),
    });
    insertDecidedPackage(db, 'pkg-1', { outcome: 'reject', level: 'A2', decidedAt: at(600) });
    appendDisposition(db, 'evt-1', { code: 'RUN_ORPHAN_RECONCILED', level: 'A2', at: at(0) });
    const { service, audits } = serviceOf(db, policy({ A2: 1, A3: 1 }));
    const result = service.sample();
    assert.equal(result.sampled, 3);
    assert.equal(audits.length, 1);

    const bySource = new Map(samplesOf(db).map((row) => [row.sourceKind, row]));
    const auditRow = bySource.get('DECISION_AUDIT');
    assert.equal(auditRow?.sourceRef, String(sequence));
    assert.equal(auditRow?.runId, 'run-1');
    assert.equal(auditRow?.workId, 'work-1');
    assert.equal(auditRow?.action, 'run.dispatch');
    assert.equal(auditRow?.level, 'A3');
    assert.equal(auditRow?.roleId, 'clinical.dm');
    assert.equal(auditRow?.scenarioId, 'scenario.a');
    assert.equal(auditRow?.subject, 'run.dispatch');
    assert.equal(auditRow?.status, 'PENDING');

    const packageRow = bySource.get('DECISION_PACKAGE');
    assert.equal(packageRow?.sourceRef, 'pkg-1');
    // 包流转恒 A1：level 列记真实路由层级，抽检档位只用于比例与筛选。
    assert.equal(packageRow?.level, 'A1');
    assert.equal(packageRow?.subject, 'subject-pkg-1');
    assert.equal(packageRow?.scenarioId, 'scenario.a');

    const dispositionRow = bySource.get('AUTO_DISPOSITION');
    assert.equal(dispositionRow?.sourceRef, 'evt-1');
    assert.equal(dispositionRow?.level, 'A2');
    assert.equal(dispositionRow?.action, 'RUN_ORPHAN_RECONCILED');
    assert.equal(dispositionRow?.subject, 'run:run-1');
  } finally {
    closeFixtureDb(db);
  }
});

test('repeated sample calls never write a duplicate row', (t) => {
  const db = memoryDb(t);
  try {
    appendAudit(db, { createdAt: at(0), action: 'a-0' });
    // decidedAt 取 10 分钟，审阅时长不低于 2 分钟，避免 NFR-09 强制入选干扰去重口径。
    insertDecidedPackage(db, 'pkg-1', { outcome: 'reject', decidedAt: at(600) });
    appendDisposition(db, 'evt-1', { code: 'RUN_ORPHAN_RECONCILED', at: at(0) });
    const service = serviceOf(db, policy({ A2: 1, A3: 1 })).service;
    assert.equal(service.sample().sampled, 3);
    for (let round = 0; round < 3; round += 1) {
      assert.equal(service.sample().sampled, 0);
    }
    assert.equal(rowCount(db), 3);
    assert.equal(
      Number((db.prepare('SELECT COUNT(*) AS n FROM (SELECT source_kind, source_ref FROM spot_checks GROUP BY source_kind, source_ref HAVING COUNT(*) > 1)').get() ?? { n: 0 }).n),
      0,
    );
  } finally {
    closeFixtureDb(db);
  }
});

test('a verdict may be written once from PENDING and a second write is refused', (t) => {
  const db = memoryDb(t);
  try {
    appendAudit(db, { createdAt: at(0), action: 'a-0' });
    serviceOf(db, policy({ A2: 1, A3: 1 })).service.sample();
    const sampleId = samplesOf(db)[0]!.sampleId;
    const judged = spotCheckVerdict(db, sampleId, {
      status: 'MISJUDGED',
      verdictBy: 'qc.lead',
      verdictAt: at(100),
      verdictNote: '误放行',
      planJson: '{"rollback":true}',
    });
    assert.equal(judged.status, 'MISJUDGED');
    assert.equal(judged.planJson, '{"rollback":true}');
    assert.equal(spotCheckListByStatus(db, 'MISJUDGED', 10, 0).total, 1);
    assert.throws(
      () => spotCheckVerdict(db, sampleId, { status: 'CORRECT', verdictBy: 'qc.lead', verdictAt: at(200) }),
      (error: unknown) => error instanceof PlatformError && error.code === 'SPOT_CHECK_ALREADY_VERDICTED',
    );
    const applied = spotCheckMarkApplied(db, sampleId, at(300));
    assert.equal(applied.appliedAt, at(300));
    assert.throws(
      () => spotCheckMarkApplied(db, sampleId, at(400)),
      (error: unknown) => error instanceof PlatformError && error.code === 'SPOT_CHECK_NOT_MISJUDGED',
    );
  } finally {
    closeFixtureDb(db);
  }
});

test('holds are listed while active and released together by sample', (t) => {
  const db = memoryDb(t);
  try {
    spotCheckHoldInsert(db, {
      holdId: 'hold-1', sampleId: 'sample-1', objectKind: 'RUN', objectId: 'run-1',
      status: 'ACTIVE', createdAt: at(0), releasedAt: null,
    });
    spotCheckHoldInsert(db, {
      holdId: 'hold-2', sampleId: 'sample-1', objectKind: 'WORK', objectId: 'work-1',
      status: 'ACTIVE', createdAt: at(1), releasedAt: null,
    });
    assert.equal(spotCheckHoldListActive(db).length, 2);
    assert.equal(spotCheckHoldFindActive(db, 'RUN', 'run-1').length, 1);
    assert.equal(spotCheckHoldFindActive(db, 'RUN', 'run-missing').length, 0);
    assert.equal(spotCheckHoldReleaseBySample(db, 'sample-1', at(10)), 2);
    assert.equal(spotCheckHoldListActive(db).length, 0);
    assert.equal(spotCheckHoldReleaseBySample(db, 'sample-1', at(20)), 0);
  } finally {
    closeFixtureDb(db);
  }
});
