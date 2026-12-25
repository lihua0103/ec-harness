import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { facadePgUrlForStore, PlatformStore, type AuditEntry } from '../src/store.js';
import { PlatformControlService, type RunExecutor } from '../src/service.js';
import type { Principal } from '../src/policy.js';
import { auditChainHead, auditIntegrityOf, verifyAuditChain } from '../src/autonomy/audit-integrity.js';
import { draft } from './helpers.js';
import { PgConnection } from '../src/pg/pg-connection.js';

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
async function fixture(t: any): Promise<{ path: string; db: PgConnection }> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-audit-integrity-'));
  const path = join(root, 'control.sqlite');
  const store = new PlatformStore(path);
  const db = store.db;
  t.after(() => {
    
    store.close();
    return rm(root, { recursive: true, force: true });
  });
  return { path, db };
}

const appendAudit = (db: PgConnection, sequence: number): void => {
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
    gaps: [],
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
  assert.deepEqual(verifyAuditChain(decoded), { count: 3, computedHead: expectedHead(decoded), breaks: [], gaps: [] });

  const integrity = auditIntegrityOf(db);
  assert.equal(integrity.count, 3);
  assert.equal(integrity.headDigest, expectedHead(decoded));
  assert.equal(integrity.chainConsistent, true);
  assert.deepEqual(integrity.breaks, []);
});

// C-12：audit_events.sequence 为 IDENTITY 分配，不随事务回滚回收——并发回滚留下的跳号是
// 永久空洞但可解释：链头只依赖前一条链节摘要，跳号不断链，只如实记入 gaps。
test('a sequence gap (rolled-back identity) is explainable: recorded as a gap, not a break', async (t) => {
  const { db } = await fixture(t);
  appendAudit(db, 1);
  appendAudit(db, 3);

  const check = verifyAuditChain([entry(1), entry(3)]);
  assert.deepEqual(check.breaks, [], '跳号不算断链');
  assert.deepEqual(check.gaps, [{ expectedSequence: 2, foundSequence: 3 }]);
  const integrity = auditIntegrityOf(db);
  assert.equal(integrity.count, 2);
  assert.deepEqual(integrity.breaks, []);
  assert.deepEqual(integrity.gaps, [{ expectedSequence: 2, foundSequence: 3 }]);
  assert.equal(integrity.chainConsistent, true, '可解释空洞不影响链一致性');
  assert.equal(integrity.headDigest, expectedHead([entry(1), entry(3)]));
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
  const db = new PgConnection(facadePgUrlForStore(path));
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
