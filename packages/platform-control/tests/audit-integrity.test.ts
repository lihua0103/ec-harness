import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PlatformStore, type AuditEntry } from '../src/store.js';
import { PlatformControlService, type RunExecutor } from '../src/service.js';
import type { Principal } from '../src/policy.js';
import { auditChainHead, auditIntegrityOf, verifyAuditChain } from '../src/autonomy/audit-integrity.js';
import { draft } from './helpers.js';

const GENESIS = '0'.repeat(64);
const operator: Principal = { actorId: 'session:audit-integrity', kind: 'operator' };

/** 与导出实现同口径的规范化 JSON，用来独立复算期望链头。 */
const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, item) => {
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      return Object.fromEntries(Object.keys(item).sort().map((key) => [key, (item as Record<string, unknown>)[key]]));
    }
    return item;
  });

const entry = (sequence: number, patch: Partial<AuditEntry> = {}): AuditEntry => ({
  sequence,
  actor: 'clinical.dm',
  action: 'PROJECT_CREATED',
  target: `project-${sequence}`,
  details: { sequence },
  createdAt: '2026-12-10T00:00:00.000Z',
  ...patch,
});

const expectedHead = (rows: readonly AuditEntry[]): string => {
  let previous = GENESIS;
  for (const row of rows) previous = createHash('sha256').update(previous).update(canonical(row)).digest('hex');
  return previous;
};

const noopExecutor: RunExecutor = {
  kind: 'noop',
  async dispatch(input: { launchId?: string; fencingToken?: number }) {
    return { launchId: input.launchId ?? 'launch-noop', fencingToken: input.fencingToken ?? 1 };
  },
  async cancel() {
    return true;
  },
};

/** 建一个带 schema 的临时库并开一条独立读写连接；返回路径与连接，测试结束由调用方清理。 */
async function fixture(t: any): Promise<{ path: string; db: DatabaseSync }> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-audit-integrity-'));
  const path = join(root, 'control.sqlite');
  const store = new PlatformStore(path);
  const db = new DatabaseSync(path, { allowExtension: false });
  t.after(() => {
    db.close();
    store.close();
    return rm(root, { recursive: true, force: true });
  });
  return { path, db };
}

const appendAudit = (db: DatabaseSync, sequence: number): void => {
  db.prepare('INSERT INTO audit_events(sequence,actor,action,target,details,created_at) VALUES(?,?,?,?,?,?)')
    .run(sequence, 'clinical.dm', 'PROJECT_CREATED', `project-${sequence}`, JSON.stringify({ sequence }), '2026-12-10T00:00:00.000Z');
};

test('an empty audit table has the genesis head and is consistent', async (t) => {
  const { db } = await fixture(t);
  assert.equal(auditChainHead([]), GENESIS);
  const integrity = auditIntegrityOf(db);
  assert.deepEqual(integrity, {
    count: 0,
    headDigest: GENESIS,
    chainConsistent: true,
    breaks: [],
    anchor: 'UNCONFIRMED',
  });
});

test('a contiguous chain recomputes the same head as the export implementation', async (t) => {
  const { path, db } = await fixture(t);
  appendAudit(db, 1);
  appendAudit(db, 2);
  appendAudit(db, 3);

  const rows = db.prepare('SELECT * FROM audit_events ORDER BY sequence ASC').all() as Array<Record<string, unknown>>;
  const decoded: AuditEntry[] = rows.map((row) => ({
    sequence: Number(row.sequence),
    actor: String(row.actor),
    action: String(row.action),
    target: String(row.target),
    details: JSON.parse(String(row.details)),
    createdAt: String(row.created_at),
  }));
  assert.equal(auditChainHead(decoded), expectedHead(decoded));
  assert.deepEqual(verifyAuditChain(decoded), { count: 3, computedHead: expectedHead(decoded), breaks: [] });

  const integrity = auditIntegrityOf(db);
  assert.equal(integrity.count, 3);
  assert.equal(integrity.headDigest, expectedHead(decoded));
  assert.equal(integrity.chainConsistent, true);
  assert.deepEqual(integrity.breaks, []);
});

test('a missing sequence in the middle is reported as NON_MONOTONIC', async (t) => {
  const { db } = await fixture(t);
  appendAudit(db, 1);
  appendAudit(db, 3);

  assert.deepEqual(verifyAuditChain([entry(1), entry(3)]).breaks, [{ sequence: 3, reason: 'NON_MONOTONIC' }]);
  const integrity = auditIntegrityOf(db);
  assert.equal(integrity.count, 2);
  assert.deepEqual(integrity.breaks, [{ sequence: 3, reason: 'NON_MONOTONIC' }]);
  assert.equal(integrity.chainConsistent, false);
});

test('a repeated sequence is reported as DUPLICATE_SEQUENCE', () => {
  const rows = [entry(1), entry(2), entry(2), entry(3)];
  const check = verifyAuditChain(rows);
  assert.equal(check.count, 4);
  assert.deepEqual(check.breaks, [{ sequence: 2, reason: 'DUPLICATE_SEQUENCE' }]);
  assert.equal(check.computedHead, expectedHead(rows));
});

test('a head that does not match the expected head makes the chain inconsistent', async (t) => {
  const { db } = await fixture(t);
  appendAudit(db, 1);
  appendAudit(db, 2);

  const actual = auditIntegrityOf(db);
  assert.equal(auditIntegrityOf(db, { expectedHead: actual.headDigest }).chainConsistent, true);
  const mismatched = auditIntegrityOf(db, { expectedHead: GENESIS });
  assert.equal(mismatched.chainConsistent, false);
  assert.deepEqual(mismatched.breaks, []);
  assert.equal(mismatched.headDigest, actual.headDigest);
});

test('an unconfirmed anchor stays UNCONFIRMED and only an explicit confirmation is CONFIRMED', async (t) => {
  const { db } = await fixture(t);
  appendAudit(db, 1);
  assert.equal(auditIntegrityOf(db).anchor, 'UNCONFIRMED');
  assert.equal(auditIntegrityOf(db, { anchorConfirmed: false }).anchor, 'UNCONFIRMED');
  assert.equal(auditIntegrityOf(db, { anchorConfirmed: true }).anchor, 'CONFIRMED');
});

test('the computed head equals the service audit export head for the same entries', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-audit-integrity-service-'));
  const path = join(root, 'control.sqlite');
  const service = new PlatformControlService(path, noopExecutor);
  const db = new DatabaseSync(path, { allowExtension: false });
  t.after(async () => {
    db.close();
    service.close();
    await rm(root, { recursive: true, force: true });
  });
  service.registerApp(draft(), operator);
  service.createProject({ name: '合成项目' }, operator);

  const exported = service.auditExport(operator, { limit: 100 });
  assert.ok(exported.count >= 2);
  const integrity = auditIntegrityOf(db);
  assert.equal(integrity.count, exported.count);
  assert.equal(integrity.headDigest, exported.headDigest);
  assert.equal(integrity.chainConsistent, true);
});
