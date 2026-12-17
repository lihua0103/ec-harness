/** OPS-02 回归：自主审计「依据」落独立 basis 列、「档位」沿用 autonomy_level 列，
 *  写入后可按这两列检索；旧记录（basis 为 NULL）仍可读，存量库首次写入时按需补列。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformStore } from '../src/store.js';
import type { PgConnection } from '../src/pg/pg-connection.js';
import {
  autonomyAuditAppend,
  autonomyAuditGet,
  autonomyAuditList,
  type AutonomyAuditRecord,
} from '../src/autonomy-audit-store.js';

const NOW = '2026-01-01T00:00:00.000Z';

/** 事件正文与真实写入路径一致：recordAutonomyAudit 把整条事件规范 JSON 放进 document。
 *  basis 从正文派生到独立列，autonomyLevel 走 autonomy_level 列。 */
const auditRecord = (
  eventId: string,
  options: { basis?: string[]; level?: string; document?: string } = {},
): AutonomyAuditRecord => {
  const basis = options.basis ?? ['POLICY:P-1'];
  const level = options.level ?? 'A1';
  return {
    eventId,
    traceId: 'trace-1',
    eventType: 'AUTO_RELEASE',
    tenantId: 'tenant-a',
    actor: 'runtime-agent-1',
    action: 'RELEASE',
    autonomyLevel: level,
    outcome: 'RELEASED',
    at: NOW,
    document: options.document ?? JSON.stringify({ type: 'AUTO_RELEASE', basis, level, outcome: 'RELEASED' }),
  };
};

/** 在临时库上跑一个用例；退出时关库删目录。 */
const withStore = (body: (db: PgConnection) => void): void => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-autonomy-audit-basis-'));
  const path = join(dir, 'control.sqlite');
  try {
    const store = new PlatformStore(path);
    const db = store.db;
    try {
      body(db);
    } finally {
      
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

test('依据与档位落独立列，可按 basis / autonomy_level 等值检索', () => {
  withStore((db) => {
    autonomyAuditAppend(db, auditRecord('evt-a', { basis: ['POLICY:P-1'], level: 'A1' }));
    autonomyAuditAppend(db, auditRecord('evt-b', { basis: ['POLICY:P-2'], level: 'A2' }));

    assert.equal(autonomyAuditGet(db, 'evt-a')?.basis, '["POLICY:P-1"]');
    assert.equal(autonomyAuditGet(db, 'evt-b')?.autonomyLevel, 'A2');
    const stored = db.prepare("SELECT basis FROM autonomy_audit_events WHERE event_id='evt-a'").get() as {
      basis: unknown;
    };
    assert.equal(stored.basis, '["POLICY:P-1"]');

    assert.deepEqual(
      autonomyAuditList(db, { basis: '["POLICY:P-1"]', limit: 10 }).map((row) => row.eventId),
      ['evt-a'],
    );
    assert.deepEqual(
      autonomyAuditList(db, { autonomyLevel: 'A2', limit: 10 }).map((row) => row.eventId),
      ['evt-b'],
    );
  });
});

test('旧记录 basis 列为空仍可读，且不会被依据检索命中', () => {
  withStore((db) => {
    autonomyAuditAppend(db, auditRecord('evt-legacy', {
      document: JSON.stringify({ type: 'AUTO_RELEASE', level: 'A1', outcome: 'RELEASED' }),
    }));

    const row = autonomyAuditGet(db, 'evt-legacy');
    assert.equal(row?.eventId, 'evt-legacy');
    assert.equal(row?.basis, undefined);
    assert.equal(row?.autonomyLevel, 'A1');
    assert.deepEqual(autonomyAuditList(db, { limit: 10 }).map((item) => item.eventId), ['evt-legacy']);
    assert.deepEqual(autonomyAuditList(db, { basis: '["POLICY:P-1"]', limit: 10 }), []);
    assert.deepEqual(
      autonomyAuditList(db, { autonomyLevel: 'A1', limit: 10 }).map((item) => item.eventId),
      ['evt-legacy'],
    );
  });
});

test('存量库缺 basis 列时首次写入按需补列并落值', () => {
  withStore((db) => {
    db.exec('ALTER TABLE autonomy_audit_events DROP COLUMN basis');
    const hasBasis = (): boolean =>
      (db.prepare(
        "SELECT 1 AS hit FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='autonomy_audit_events' AND column_name='basis'",
      ).all() as unknown[]).length > 0;
    assert.equal(hasBasis(), false);

    autonomyAuditAppend(db, auditRecord('evt-lazy', { basis: ['EVIDENCE:E-1'] }));

    assert.equal(hasBasis(), true);
    assert.equal(autonomyAuditGet(db, 'evt-lazy')?.basis, '["EVIDENCE:E-1"]');
  });
});
