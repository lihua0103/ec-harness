/** pg/store 自治域追加 5 个方法的 PostgreSQL 合同测试：连真实 PostgreSQL 临时库
 *  （ext_<随机>），用例前建库并应用 pg/control-schema.sql，结束后删库。
 *  覆盖 src/pg/store/autonomy-attempts.ts 新增的 decisionPackageListOpen / autonomyAuditGet /
 *  autonomyAuditList / launchExitEvidencePut / launchExitEvidenceListByRun。 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PgConnection } from '../src/pg/pg-connection.js';
import { decisionPackageInsert } from '../src/pg/store/formation-decision.js';
import {
  autonomyAuditAppend, autonomyAuditGet, autonomyAuditList, decisionPackageListOpen,
  launchExitEvidenceListByRun, launchExitEvidencePut,
} from '../src/pg/store/autonomy-attempts.js';
import type { DecisionPackageRecord } from '../src/decision-package-store.js';
import type { AutonomyAuditRecord } from '../src/autonomy-audit-store.js';
import type { LaunchExitEvidenceRecord } from '../src/exit-evidence-store.js';

const HOST = process.env.PG_TEST_HOST ?? 'localhost';
const PORT = process.env.PG_TEST_PORT ?? '5432';
const USER = process.env.PG_TEST_USER ?? 'postgres';
const PASSWORD = process.env.PG_TEST_PASSWORD ?? '123456';
const TEST_DB = `ext_${randomBytes(4).toString('hex')}`;

const connectionString = (database: string): string => `postgresql://${USER}:${PASSWORD}@${HOST}:${PORT}/${database}`;
const DB_URL = connectionString(TEST_DB);
const NOW = '2026-01-01T00:00:00.000Z';

let conn: PgConnection;

const packageRecord = (packageId: string, overrides: Partial<DecisionPackageRecord> = {}): DecisionPackageRecord => ({
  packageId,
  runId: 'run-pkg',
  workId: 'work-pkg',
  scenarioId: 'scenario-a',
  subject: 'subject',
  status: 'PENDING',
  level: 1,
  validUntil: null,
  document: JSON.stringify({ routing: { assignees: ['alice'] } }),
  createdAt: NOW,
  updatedAt: NOW,
  ...overrides,
});

const auditRecord = (eventId: string, overrides: Partial<AutonomyAuditRecord> = {}): AutonomyAuditRecord => ({
  eventId,
  traceId: 'trace-1',
  eventType: 'dispatch',
  tenantId: 'tenant-1',
  actor: 'operator-1',
  action: 'dispatch',
  autonomyLevel: 'A1',
  outcome: 'OK',
  at: NOW,
  document: '{}',
  ...overrides,
});

const evidenceRecord = (
  launchId: string,
  overrides: Partial<LaunchExitEvidenceRecord> = {},
): LaunchExitEvidenceRecord => ({
  launchId,
  runId: 'run-put',
  exitScope: 'process-tree',
  processTreeExited: true,
  evidenceRef: 'ref-1',
  observedAt: NOW,
  ...overrides,
});

/** 按错误码断言（PlatformError.code 不在 message 里）。 */
const expectCode = (action: () => unknown, code: string): void => {
  assert.throws(action, (error: unknown) => (error as { code?: string }).code === code);
};

before(() => {
  const admin = new PgConnection(connectionString('postgres'));
  try {
    admin.exec(`CREATE DATABASE ${TEST_DB}`);
  } finally {
    admin.close();
  }
  conn = new PgConnection(DB_URL);
  conn.exec(readFileSync(join(process.cwd(), 'pg/control-schema.sql'), 'utf8'));
});

after(() => {
  try {
    conn?.close();
  } finally {
    const admin = new PgConnection(connectionString('postgres'));
    try {
      admin.exec(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
    } finally {
      admin.close();
    }
  }
});

test('① decisionPackageListOpen：空表返回空数组', () => {
  assert.deepEqual(decisionPackageListOpen(conn), []);
});

test('② decisionPackageListOpen：只取 PENDING/ESCALATED，按 created_at、package_id 升序', () => {
  decisionPackageInsert(conn, packageRecord('p-b', { createdAt: '2026-01-02T00:00:00.000Z' }));
  decisionPackageInsert(conn, packageRecord('p-c', {
    status: 'ESCALATED', createdAt: '2026-01-01T00:00:00.000Z',
  }));
  decisionPackageInsert(conn, packageRecord('p-a', { createdAt: '2026-01-01T00:00:00.000Z' }));
  decisionPackageInsert(conn, packageRecord('p-decided', { status: 'DECIDED' }));
  decisionPackageInsert(conn, packageRecord('p-expired', { status: 'EXPIRED' }));
  decisionPackageInsert(conn, packageRecord('p-withdrawn', { status: 'WITHDRAWN' }));
  const open = decisionPackageListOpen(conn);
  assert.deepEqual(open.map((item) => item.packageId), ['p-a', 'p-c', 'p-b']);
  assert.equal(open[1].status, 'ESCALATED');
});

test('③ autonomyAuditGet：按 event_id 读回全部字段，不存在返回 undefined', () => {
  const sequence = autonomyAuditAppend(conn, auditRecord('ev-get', { traceId: null, tenantId: null }));
  const found = autonomyAuditGet(conn, 'ev-get')!;
  assert.equal(found.sequence, sequence);
  assert.equal(found.eventId, 'ev-get');
  assert.equal(found.traceId, null);
  assert.equal(found.tenantId, null);
  assert.equal(found.eventType, 'dispatch');
  assert.equal(found.at, NOW);
  assert.equal(found.document, '{}');
  assert.equal(autonomyAuditGet(conn, 'ev-missing'), undefined);
});

test('④ autonomyAuditList：等值/多值/区间过滤与 sequence 倒序、分页', () => {
  autonomyAuditAppend(conn, auditRecord('list-1', {
    traceId: 'trace-list', eventType: 'dispatch', at: '2026-01-01T00:00:00.000Z',
  }));
  autonomyAuditAppend(conn, auditRecord('list-2', {
    traceId: 'trace-list', eventType: 'escalate', at: '2026-01-02T00:00:00.000Z',
  }));
  autonomyAuditAppend(conn, auditRecord('list-3', {
    traceId: 'trace-list', eventType: 'dispatch', at: '2026-01-03T00:00:00.000Z',
  }));
  autonomyAuditAppend(conn, auditRecord('list-other', {
    traceId: 'trace-other', eventType: 'dispatch', at: '2026-01-04T00:00:00.000Z',
  }));
  const ids = (rows: ReturnType<typeof autonomyAuditList>): string[] => rows.map((row) => row.eventId);
  assert.deepEqual(ids(autonomyAuditList(conn, { traceId: 'trace-list', limit: 10 })), ['list-3', 'list-2', 'list-1']);
  assert.deepEqual(
    ids(autonomyAuditList(conn, { traceId: 'trace-list', eventType: 'dispatch', limit: 10 })),
    ['list-3', 'list-1'],
  );
  assert.deepEqual(
    ids(autonomyAuditList(conn, { traceId: 'trace-list', eventTypes: ['escalate'], limit: 10 })),
    ['list-2'],
  );
  assert.deepEqual(
    ids(autonomyAuditList(conn, {
      traceId: 'trace-list', from: '2026-01-02T00:00:00.000Z', to: '2026-01-02T00:00:00.000Z', limit: 10,
    })),
    ['list-2'],
  );
  assert.deepEqual(ids(autonomyAuditList(conn, { traceId: 'trace-list', limit: 1, offset: 1 })), ['list-2']);
  expectCode(() => autonomyAuditList(conn, { limit: 0 }), 'AUTONOMY_AUDIT_QUERY_INVALID');
  expectCode(() => autonomyAuditList(conn, { limit: 10, offset: -1 }), 'AUTONOMY_AUDIT_QUERY_INVALID');
});

test('⑤ launchExitEvidencePut：写入可回读，重复写同一 launch_id 覆盖整行', () => {
  launchExitEvidencePut(conn, evidenceRecord('lv-put'));
  const first = launchExitEvidenceListByRun(conn, 'run-put');
  assert.equal(first.length, 1);
  assert.equal(first[0].processTreeExited, true);
  assert.equal(first[0].evidenceRef, 'ref-1');
  launchExitEvidencePut(conn, evidenceRecord('lv-put', {
    runId: 'run-put-2',
    exitScope: 'container',
    processTreeExited: null,
    evidenceRef: null,
    observedAt: '2026-01-02T00:00:00.000Z',
  }));
  const counted = conn.prepare('SELECT COUNT(*) AS count FROM launch_exit_evidence WHERE launch_id=?')
    .get('lv-put') as { count: unknown };
  assert.equal(Number(counted.count), 1);
  const overwritten = launchExitEvidenceListByRun(conn, 'run-put-2');
  assert.equal(overwritten.length, 1);
  assert.equal(overwritten[0].exitScope, 'container');
  assert.equal(overwritten[0].processTreeExited, null);
  assert.equal(overwritten[0].evidenceRef, null);
  assert.equal(overwritten[0].observedAt, '2026-01-02T00:00:00.000Z');
});

test('⑥ launchExitEvidenceListByRun：按 run 过滤并按 observed_at、launch_id 升序', () => {
  launchExitEvidencePut(conn, evidenceRecord('lv-a', {
    runId: 'run-list', observedAt: '2026-01-02T00:00:00.000Z',
  }));
  launchExitEvidencePut(conn, evidenceRecord('lv-c', {
    runId: 'run-list', observedAt: '2026-01-01T00:00:00.000Z',
  }));
  launchExitEvidencePut(conn, evidenceRecord('lv-b', {
    runId: 'run-list', observedAt: '2026-01-01T00:00:00.000Z',
  }));
  launchExitEvidencePut(conn, evidenceRecord('lv-other', { runId: 'run-other' }));
  const rows = launchExitEvidenceListByRun(conn, 'run-list');
  assert.deepEqual(rows.map((row) => row.launchId), ['lv-b', 'lv-c', 'lv-a']);
  assert.deepEqual(launchExitEvidenceListByRun(conn, 'run-none'), []);
});
