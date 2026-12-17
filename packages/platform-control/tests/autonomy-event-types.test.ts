// AUT-10：四类自主审计事件（自动放行、自动激活、自动升档、自动降级）的写入与按类型检索；
// 未知 type 被统一写入器拒绝且零写入。落库复用既有 autonomy_audit_events 只追加表。
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { applyAutonomySchema } from '../src/autonomy-schema.js';
import {
  AUTONOMY_DECISION_EVENT_TYPES,
  countAutonomyDecisionEvents,
  listAutonomyDecisionEvents,
  recordAutonomyEvent,
  type AutonomyEventPayload,
} from '../src/autonomy/autonomy-audit-events.js';
import { PlatformError } from '../src/registry.js';
import { closeFixtureDb, openFixtureDb } from './pg-fixture.js';
import type { PgConnection } from '../src/pg/pg-connection.js';

const AT = '2026-12-11T00:00:00.000Z';

const db = (t: TestContext): PgConnection => {
  const connection = openFixtureDb(t);
  applyAutonomySchema(connection);
  return connection;
};

const payload = (traceId: string): AutonomyEventPayload => ({
  role: 'clinical.dm-programmer',
  level: 'A2',
  action: 'run.release',
  outcome: 'APPLIED',
  basis: ['POLICY:dvp.produce|clinical.dm-programmer|run.release=A2'],
  evidenceRefs: ['artifact:dvp-candidate@rev-1'],
  traceId,
  at: AT,
  object: { kind: 'run', id: 'run-1', version: 'rev-1' },
});

test('四类事件类型封闭清单与运行时枚举一致', (t) => {
  assert.deepEqual(
    [...AUTONOMY_DECISION_EVENT_TYPES],
    ['AUTO_RELEASE', 'AUTO_ACTIVATION', 'AUTO_UPGRADE', 'AUTO_DOWNGRADE'],
  );
});

test('recordAutonomyEvent 对四类各写入一条，并可按类型逐条查回', (t) => {
  const connection = db(t);
  try {
    for (const type of AUTONOMY_DECISION_EVENT_TYPES) {
      const sequence = recordAutonomyEvent(connection, type, payload(`trace:${type}`), 'runtime-agent-1');
      assert.equal(sequence > 0, true);
    }
    assert.equal(countAutonomyDecisionEvents(connection), 4);
    for (const type of AUTONOMY_DECISION_EVENT_TYPES) {
      const rows = listAutonomyDecisionEvents(connection, { type });
      assert.equal(rows.length, 1, `${type} must be retrievable once`);
      assert.equal(rows[0]!.event.type, type);
      assert.equal(rows[0]!.event.actor, 'runtime-agent-1');
      assert.deepEqual(rows[0]!.event.evidenceRefs, ['artifact:dvp-candidate@rev-1']);
    }
  } finally {
    closeFixtureDb(connection);
  }
});

test('四类合计检索返回全部四条，且与按类型检索同口径', (t) => {
  const connection = db(t);
  try {
    for (const type of AUTONOMY_DECISION_EVENT_TYPES) {
      recordAutonomyEvent(connection, type, payload(`trace:${type}`), 'runtime-agent-1');
    }
    const all = listAutonomyDecisionEvents(connection);
    assert.equal(all.length, 4);
    assert.deepEqual(
      [...new Set(all.map((row) => row.event.type))].sort(),
      [...AUTONOMY_DECISION_EVENT_TYPES].sort(),
    );
  } finally {
    closeFixtureDb(connection);
  }
});

test('未知 type 被 recordAutonomyEvent 拒绝且零写入', (t) => {
  const connection = db(t);
  try {
    assert.throws(
      () => recordAutonomyEvent(connection, 'AUTO_DISPOSITION', payload('trace:bad'), 'runtime-agent-1'),
      (error: unknown) => error instanceof PlatformError && error.code === 'AUTONOMY_DECISION_EVENT_INVALID',
    );
    assert.throws(
      () => recordAutonomyEvent(connection, 'NOT_A_REAL_TYPE' as never, payload('trace:bad'), 'runtime-agent-1'),
      (error: unknown) => error instanceof PlatformError && error.code === 'AUTONOMY_DECISION_EVENT_INVALID',
    );
    assert.equal(countAutonomyDecisionEvents(connection), 0);
  } finally {
    closeFixtureDb(connection);
  }
});

test('同一事件重放不写第二行，返回既有 sequence', (t) => {
  const connection = db(t);
  try {
    const first = recordAutonomyEvent(connection, 'AUTO_RELEASE', payload('trace:1'), 'runtime-agent-1');
    const replay = recordAutonomyEvent(connection, 'AUTO_RELEASE', payload('trace:1'), 'runtime-agent-1');
    assert.equal(replay, first);
    assert.equal(countAutonomyDecisionEvents(connection, 'AUTO_RELEASE'), 1);
  } finally {
    closeFixtureDb(connection);
  }
});
