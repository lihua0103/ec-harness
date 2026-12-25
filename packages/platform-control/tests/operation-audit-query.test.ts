import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformStore } from '../src/store.js';
import { listOperationAudit } from '../src/autonomy/operation-audit-query.js';
import type { PgConnection } from '../src/pg/pg-connection.js';

/** 建一个带 schema 的临时库并开一条独立读写连接；测试结束由调用方清理。 */
async function fixture(t: any): Promise<{ db: PgConnection }> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-operation-audit-'));
  const path = join(root, 'control.sqlite');
  const store = new PlatformStore(path);
  const db = store.db;
  t.after(() => {
    
    store.close();
    return rm(root, { recursive: true, force: true });
  });
  return { db };
}

/** 追加一条审计行：action / target / details 由调用方指定，序号由库内 AUTOINCREMENT 分配。 */
const appendAudit = (db: PgConnection, action: string, target: string, details: unknown = {}): void => {
  db.prepare('INSERT INTO audit_events(actor,action,target,details,created_at) VALUES(?,?,?,?,?)')
    .run('clinical.dm', action, target, JSON.stringify(details), '2026-12-10T00:00:00.000Z');
};

/** 三个动作、两个目标交错的六行夹具：序号 1..6 依次为下面三组循环两轮。 */
const seedMixed = (db: PgConnection): void => {
  appendAudit(db, 'PROJECT_CREATED', 'project-a');
  appendAudit(db, 'PROJECT_CREATED', 'project-b');
  appendAudit(db, 'APP_RELEASED', 'project-a');
  appendAudit(db, 'PROJECT_CREATED', 'project-a');
  appendAudit(db, 'APP_RELEASED', 'project-b');
  appendAudit(db, 'PROJECT_ARCHIVED', 'project-a');
};

test('no filter returns a sequence-descending page with the full total', async (t) => {
  const { db } = await fixture(t);
  seedMixed(db);

  const page = listOperationAudit(db, {});

  assert.equal(page.total, 6);
  assert.deepEqual(page.items.map((item) => item.sequence), [6, 5, 4, 3, 2, 1]);
  assert.equal(page.items[0].action, 'PROJECT_ARCHIVED');
  assert.deepEqual(page.items[0].details, {});
});

test('the action filter keeps only rows with that exact action', async (t) => {
  const { db } = await fixture(t);
  seedMixed(db);

  const page = listOperationAudit(db, { action: 'PROJECT_CREATED' });

  assert.equal(page.total, 3);
  assert.deepEqual(page.items.map((item) => item.sequence), [4, 2, 1]);
  assert.ok(page.items.every((item) => item.action === 'PROJECT_CREATED'));
});

test('the target filter keeps only rows with that exact target', async (t) => {
  const { db } = await fixture(t);
  seedMixed(db);

  const page = listOperationAudit(db, { target: 'project-b' });

  assert.equal(page.total, 2);
  assert.deepEqual(page.items.map((item) => item.sequence), [5, 2]);
  assert.ok(page.items.every((item) => item.target === 'project-b'));
});

test('action and target together require both to match', async (t) => {
  const { db } = await fixture(t);
  seedMixed(db);

  const page = listOperationAudit(db, { action: 'PROJECT_CREATED', target: 'project-a' });

  assert.equal(page.total, 2);
  assert.deepEqual(page.items.map((item) => item.sequence), [4, 1]);
  assert.ok(page.items.every((item) => item.action === 'PROJECT_CREATED' && item.target === 'project-a'));
});

test('a limit above the cap is truncated to 200 rows while total stays the full count', async (t) => {
  const { db } = await fixture(t);
  for (let index = 1; index <= 205; index += 1) appendAudit(db, 'PROJECT_CREATED', `project-${index}`);

  const page = listOperationAudit(db, { limit: 500 });

  assert.equal(page.items.length, 200);
  assert.equal(page.total, 205);
  assert.equal(page.items[0].sequence, 205);
  assert.equal(page.items[199].sequence, 6);
});

test('total counts only the filtered rows and offset pages within that filter', async (t) => {
  const { db } = await fixture(t);
  seedMixed(db);

  const page = listOperationAudit(db, { action: 'PROJECT_CREATED', limit: 1, offset: 1 });

  assert.equal(page.total, 3);
  assert.deepEqual(page.items.map((item) => item.sequence), [2]);
});


test('unfiltered total is cached for the TTL window while page items stay fresh', async (t) => {
  const { db } = await fixture(t);
  seedMixed(db);
  const now = 10_000;
  const first = listOperationAudit(db, {}, { now: () => now, totalCacheTtlMs: 5_000 });
  assert.equal(first.total, 6);
  appendAudit(db, 'PROJECT_CREATED', 'project-c');
  const cached = listOperationAudit(db, {}, { now: () => now + 100, totalCacheTtlMs: 5_000 });
  assert.equal(cached.total, 6, 'TTL 内沿用缓存总数');
  assert.equal(cached.items.length, 7, '页数据实时，不受 total 缓存影响');
  const refreshed = listOperationAudit(db, {}, { now: () => now + 5_000, totalCacheTtlMs: 5_000 });
  assert.equal(refreshed.total, 7, 'TTL 过后重新统计');
  const disabled = listOperationAudit(db, {}, { now: () => now + 5_100, totalCacheTtlMs: 0 });
  assert.equal(disabled.total, 7);
  appendAudit(db, 'PROJECT_CREATED', 'project-d');
  assert.equal(listOperationAudit(db, {}, { now: () => now + 5_200, totalCacheTtlMs: 0 }).total, 8, 'ttl=0 关闭缓存');
});

test('filtered total is counted per query (never served from the unfiltered cache)', async (t) => {
  const { db } = await fixture(t);
  seedMixed(db);
  const options = { now: () => 1_000, totalCacheTtlMs: 10_000 };
  assert.equal(listOperationAudit(db, {}, options).total, 6);
  appendAudit(db, 'PROJECT_CREATED', 'project-c');
  assert.equal(listOperationAudit(db, { action: 'PROJECT_CREATED' }, options).total, 4);
});

test('page and total reads run without explicit transaction round trips', async (t) => {
  const { db } = await fixture(t);
  seedMixed(db);
  const execs: string[] = [];
  const spy = {
    prepare: (sql: string) => db.prepare(sql),
    exec: (sql: string) => { execs.push(sql); return db.exec(sql); },
    isTransaction: false,
  } as unknown as PgConnection;
  const page = listOperationAudit(spy, {});
  assert.equal(page.total, 6);
  assert.equal(page.items.length, 6);
  assert.deepEqual(execs, [], '不再发 BEGIN/COMMIT');
});
