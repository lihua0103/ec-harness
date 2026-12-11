import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PlatformStore } from '../src/store.js';
import {
  autonomyAuditAppend,
  autonomyAuditGet,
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

test('appending an audit fact returns increasing sequences and null columns stay null on read', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-autonomy-audit-store-'));
  const path = join(dir, 'control.sqlite');
  try {
    const store = new PlatformStore(path);
    try {
      const db = new DatabaseSync(path, { allowExtension: false });
      try {
        const first = autonomyAuditAppend(db, auditRecord('evt-1'));
        const second = autonomyAuditAppend(db, auditRecord('evt-2', { tenantId: 'tenant-1' }));
        assert.equal(first > 0, true);
        assert.equal(second, first + 1);

        assert.deepEqual(autonomyAuditGet(db, 'evt-1'), { ...auditRecord('evt-1'), sequence: first });
        assert.equal(autonomyAuditGet(db, 'evt-missing'), undefined);
      } finally {
        db.close();
      }
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a replayed event_id writes no second row and returns the existing sequence', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-autonomy-audit-store-'));
  const path = join(dir, 'control.sqlite');
  try {
    const store = new PlatformStore(path);
    try {
      const db = new DatabaseSync(path, { allowExtension: false });
      try {
        const first = autonomyAuditAppend(db, auditRecord('evt-1', { outcome: 'allowed' }));
        const replay = autonomyAuditAppend(db, auditRecord('evt-1', { outcome: 'denied' }));
        assert.equal(replay, first);
        assert.equal(autonomyAuditGet(db, 'evt-1')?.outcome, 'allowed');
        assert.equal(db.prepare('SELECT COUNT(*) AS count FROM autonomy_audit_events').get()?.count, 1);
      } finally {
        db.close();
      }
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('listing orders by sequence descending and filters at as a closed interval', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-autonomy-audit-store-'));
  const path = join(dir, 'control.sqlite');
  try {
    const store = new PlatformStore(path);
    try {
      const db = new DatabaseSync(path, { allowExtension: false });
      try {
        autonomyAuditAppend(db, auditRecord('evt-early', { at: '2026-01-01T00:00:00.000Z' }));
        autonomyAuditAppend(db, auditRecord('evt-mid', { at: '2026-01-02T00:00:00.000Z' }));
        autonomyAuditAppend(db, auditRecord('evt-late', { at: '2026-01-03T00:00:00.000Z', eventType: 'STOP_RAISED' }));

        assert.deepEqual(
          autonomyAuditList(db, { limit: 10 }).map((row) => row.eventId),
          ['evt-late', 'evt-mid', 'evt-early'],
        );
        assert.deepEqual(
          autonomyAuditList(db, { from: '2026-01-02T00:00:00.000Z', to: '2026-01-03T00:00:00.000Z', limit: 10 })
            .map((row) => row.eventId),
          ['evt-late', 'evt-mid'],
        );
        assert.deepEqual(
          autonomyAuditList(db, { limit: 2 }).map((row) => row.eventId),
          ['evt-late', 'evt-mid'],
        );
      } finally {
        db.close();
      }
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('listing by trace and event type narrows to matching facts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-autonomy-audit-store-'));
  const path = join(dir, 'control.sqlite');
  try {
    const store = new PlatformStore(path);
    try {
      const db = new DatabaseSync(path, { allowExtension: false });
      try {
        autonomyAuditAppend(db, auditRecord('evt-1', { traceId: 'trace-1', eventType: 'AUTONOMY_DECISION' }));
        autonomyAuditAppend(db, auditRecord('evt-2', { traceId: 'trace-1', eventType: 'STOP_RAISED' }));
        autonomyAuditAppend(db, auditRecord('evt-3', { traceId: 'trace-2', eventType: 'AUTONOMY_DECISION' }));

        assert.deepEqual(autonomyAuditList(db, { traceId: 'trace-1', limit: 10 }).map((row) => row.eventId), ['evt-2', 'evt-1']);
        assert.deepEqual(
          autonomyAuditList(db, { traceId: 'trace-1', eventType: 'AUTONOMY_DECISION', limit: 10 })
            .map((row) => row.eventId),
          ['evt-1'],
        );
        assert.deepEqual(autonomyAuditList(db, { eventType: 'NONE', limit: 10 }), []);
      } finally {
        db.close();
      }
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
