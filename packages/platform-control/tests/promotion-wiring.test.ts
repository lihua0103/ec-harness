/** 晋级门接线层用例：内存库 + 既有 schema 上验证 gate 原样转调服务的 promotionGate。
 *  覆盖：没有评测记录时 allowed=false 且不带 verdict；最近一次评测通过时放行并带结论；
 *  最近一次评测未通过时不放行且带失败码；角色/场景不存在同样是 allowed=false。 */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { applyRoleEvaluationSchema } from '../src/training/role-evaluation-schema.js';
import {
  roleEvaluationRunInsert,
  roleEvaluationSetInsert,
  type RoleEvaluationSetRecord,
} from '../src/training/role-evaluation-store.js';
import { createPromotionWiring, type PromotionWiring } from '../src/wiring/promotion-wiring.js';
import { closeFixtureDb, openFixtureDb } from './pg-fixture.js';
import type { PgConnection } from '../src/pg/pg-connection.js';

const MASTER_DIGEST = 'a'.repeat(64);
const NOW = '2026-12-10T00:00:00.000Z';

/** 一套已冻结的评测集记录：两个配对用例，一个留出。 */
const lockedSet = (): RoleEvaluationSetRecord => ({
  setId: 'set-1',
  roleId: 'role-reviewer',
  scenarioId: 'scenario-s1',
  revision: 1,
  state: 'LOCKED',
  lockedAt: NOW,
  entries: {
    cases: [
      { caseId: 'case-h1', roleId: 'role-reviewer', scenarioId: 'scenario-s1', scoringKeyRef: 'k1', blindPairWith: 'case-t1' },
      { caseId: 'case-t1', roleId: 'role-reviewer', scenarioId: 'scenario-s1', scoringKeyRef: 'k2', blindPairWith: 'case-h1' },
    ],
    holdoutCaseIds: ['case-h1'],
  },
  masterDigest: MASTER_DIGEST,
  minPassRate: 0.5,
  minSamples: 2,
  createdBy: 'qc-lead',
  createdAt: NOW,
  updatedAt: NOW,
});

/** 一条运行记录：verdict 原样存 JSON，setRevision 与集合当前修订号一致。 */
const insertRun = (db: PgConnection, verdict: unknown, runId = 'run-1'): void => {
  roleEvaluationRunInsert(db, {
    runId,
    setId: 'set-1',
    setRevision: 1,
    roleId: 'role-reviewer',
    scenarioId: 'scenario-s1',
    samples: null,
    passRate: null,
    verdict: JSON.stringify(verdict),
    actor: 'qc-lead',
    createdAt: NOW,
  });
};

/** 内存库 + 接线；调用方负责 close。 */
function fixture(t: TestContext, withSet = true): { db: PgConnection; wiring: PromotionWiring } {
  const db = openFixtureDb(t);
  applyRoleEvaluationSchema(db);
  if (withSet) roleEvaluationSetInsert(db, lockedSet());
  return { db, wiring: createPromotionWiring({ db, now: () => NOW }) };
}

test('没有评测记录时 gate 不放行，且不编造 verdict', (t) => {
  const { db, wiring } = fixture(t);
  try {
    assert.deepEqual(wiring.gate('role-reviewer', 'scenario-s1'), { allowed: false });
    assert.deepEqual(wiring.gate('role-missing', 'scenario-s1'), { allowed: false });
    assert.deepEqual(wiring.gate('role-reviewer', 'scenario-missing'), { allowed: false });
  } finally {
    closeFixtureDb(db);
  }
});

test('最近一次评测通过时 gate 放行并带结论', (t) => {
  const { db, wiring } = fixture(t);
  try {
    const passed = { ok: true, passRate: 1, samples: 3 };
    insertRun(db, passed);
    assert.deepEqual(wiring.gate('role-reviewer', 'scenario-s1'), { allowed: true, verdict: passed });
  } finally {
    closeFixtureDb(db);
  }
});

test('最近一次评测未通过时 gate 不放行并带失败码，前一条通过的记录不再算数', (t) => {
  const { db, wiring } = fixture(t);
  try {
    insertRun(db, { ok: true, passRate: 1, samples: 3 }, 'run-1');
    const failed = { ok: false, code: 'EVALUATION_LOW_SAMPLE' };
    insertRun(db, failed, 'run-2');
    assert.deepEqual(wiring.gate('role-reviewer', 'scenario-s1'), { allowed: false, verdict: failed });
  } finally {
    closeFixtureDb(db);
  }
});

test('评测集未冻结时 gate 不放行，既有记录不参与判定', (t) => {
  const { db, wiring } = fixture(t, false);
  try {
    roleEvaluationSetInsert(db, { ...lockedSet(), state: 'DRAFT', lockedAt: null });
    insertRun(db, { ok: true, passRate: 1, samples: 3 });
    assert.deepEqual(wiring.gate('role-reviewer', 'scenario-s1'), { allowed: false });
  } finally {
    closeFixtureDb(db);
  }
});
