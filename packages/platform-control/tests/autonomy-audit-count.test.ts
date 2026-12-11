import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PlatformStore } from '../src/store.js';
import { PlatformError } from '../src/registry.js';
import {
  autonomyAuditAppend,
  autonomyAuditCount,
  autonomyAuditList,
  type AutonomyAuditRecord,
} from '../src/autonomy-audit-store.js';

const auditRecord = (eventId: string, patch: Partial<AutonomyAuditRecord> = {}): AutonomyAuditRecord => ({
  eventId,
  traceId: 'trace-1',
  eventType: 'AUTONOMY_DECISION',
  tenantId: null,
  actor: 'clinical.dm',
  action: 'RUN_STARTED',
  autonomyLevel: 'confirm-first',
  outcome: 'allowed',
  at: '2026-01-01T00:00:00.000Z',
  document: '{"reason":"policy"}',
  ...patch,
});

/** 每个用例自建临时库：seed 写入后交给断言，结束后删目录。 */
const withAuditDb = (seed: (db: DatabaseSync) => void, body: (db: DatabaseSync) => void): void => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-autonomy-audit-count-'));
  const path = join(dir, 'control.sqlite');
  try {
    const store = new PlatformStore(path);
    try {
      const db = new DatabaseSync(path, { allowExtension: false });
      try {
        seed(db);
        body(db);
      } finally {
        db.close();
      }
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const seedThree = (db: DatabaseSync): void => {
  autonomyAuditAppend(db, auditRecord('evt-1', { eventType: 'AUTONOMY_DECISION' }));
  autonomyAuditAppend(db, auditRecord('evt-2', { eventType: 'STOP_RAISED' }));
  autonomyAuditAppend(db, auditRecord('evt-3', { eventType: 'POLICY_DENIED' }));
};

test('single eventType filter keeps the existing equality behaviour', () => {
  withAuditDb(seedThree, (db) => {
    assert.deepEqual(
      autonomyAuditList(db, { eventType: 'AUTONOMY_DECISION', limit: 10 }).map((row) => row.eventId),
      ['evt-1'],
    );
    assert.equal(autonomyAuditCount(db, { eventType: 'AUTONOMY_DECISION' }), 1);
    assert.deepEqual(autonomyAuditList(db, { eventType: '', limit: 10 }).length, 3);
    assert.equal(autonomyAuditCount(db, { eventType: '' }), 3);
  });
});

test('multi-valued eventTypes filter hits the union in list order', () => {
  withAuditDb(seedThree, (db) => {
    assert.deepEqual(
      autonomyAuditList(db, { eventTypes: ['AUTONOMY_DECISION', 'POLICY_DENIED'], limit: 10 })
        .map((row) => row.eventId),
      ['evt-3', 'evt-1'],
    );
    assert.equal(autonomyAuditCount(db, { eventTypes: ['AUTONOMY_DECISION', 'POLICY_DENIED'] }), 2);
    assert.deepEqual(
      autonomyAuditList(db, { eventTypes: ['STOP_RAISED'], limit: 10 }).map((row) => row.eventId),
      ['evt-2'],
    );
    assert.deepEqual(autonomyAuditList(db, { eventTypes: [], limit: 10 }).length, 3);
    assert.equal(autonomyAuditCount(db, { eventTypes: [] }), 3);
  });
});

test('count agrees with the list under the same filter conditions', () => {
  withAuditDb((db) => {
    autonomyAuditAppend(db, auditRecord('evt-1', { tenantId: 'tenant-1', at: '2026-01-01T00:00:00.000Z' }));
    autonomyAuditAppend(db, auditRecord('evt-2', { tenantId: 'tenant-1', at: '2026-01-02T00:00:00.000Z', eventType: 'STOP_RAISED' }));
    autonomyAuditAppend(db, auditRecord('evt-3', { tenantId: 'tenant-2', at: '2026-01-03T00:00:00.000Z' }));
  }, (db) => {
    const queries = [
      {},
      { tenantId: 'tenant-1' },
      { eventTypes: ['AUTONOMY_DECISION', 'STOP_RAISED'] },
      { tenantId: 'tenant-1', from: '2026-01-02T00:00:00.000Z', to: '2026-01-03T00:00:00.000Z' },
      { actor: 'clinical.dm', action: 'RUN_STARTED' },
      { traceId: 'trace-1', eventType: 'STOP_RAISED' },
    ];
    for (const query of queries) {
      const listed = autonomyAuditList(db, { ...query, limit: 100 });
      assert.equal(autonomyAuditCount(db, query), listed.length, `count mismatch for ${JSON.stringify(query)}`);
    }
    assert.equal(autonomyAuditCount(db), 3);
  });
});

test('an empty result set counts zero', () => {
  withAuditDb(seedThree, (db) => {
    assert.equal(autonomyAuditCount(db, { eventType: 'NONE' }), 0);
    assert.equal(autonomyAuditCount(db, { eventTypes: ['NONE', 'ALSO_NONE'] }), 0);
    assert.deepEqual(autonomyAuditList(db, { eventTypes: ['NONE'], limit: 10 }), []);
  });
  withAuditDb(() => {}, (db) => {
    assert.equal(autonomyAuditCount(db), 0);
  });
});

test('invalid pagination still throws AUTONOMY_AUDIT_QUERY_INVALID', () => {
  withAuditDb(seedThree, (db) => {
    for (const query of [{ limit: 0 }, { limit: -1 }, { limit: 1.5 }, { limit: 10, offset: -1 }]) {
      assert.throws(
        () => autonomyAuditList(db, query),
        (error: unknown) => error instanceof PlatformError && error.code === 'AUTONOMY_AUDIT_QUERY_INVALID',
      );
    }
  });
});
