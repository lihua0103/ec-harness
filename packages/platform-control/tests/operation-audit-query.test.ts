import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PlatformStore } from '../src/store.js';
import { listOperationAudit } from '../src/autonomy/operation-audit-query.js';

/** 建一个带 schema 的临时库并开一条独立读写连接；测试结束由调用方清理。 */
async function fixture(t: any): Promise<{ db: DatabaseSync }> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-operation-audit-'));
  const path = join(root, 'control.sqlite');
  const store = new PlatformStore(path);
  const db = new DatabaseSync(path, { allowExtension: false });
  t.after(() => {
    db.close();
    store.close();
    return rm(root, { recursive: true, force: true });
  });
  return { db };
}

/** 追加一条审计行：action / target / details 由调用方指定，序号由库内 AUTOINCREMENT 分配。 */
const appendAudit = (db: DatabaseSync, action: string, target: string, details: unknown = {}): void => {
  db.prepare('INSERT INTO audit_events(actor,action,target,details,created_at) VALUES(?,?,?,?,?)')
    .run('clinical.dm', action, target, JSON.stringify(details), '2026-12-10T00:00:00.000Z');
};

/** 三个动作、两个目标交错的六行夹具：序号 1..6 依次为下面三组循环两轮。 */
const seedMixed = (db: DatabaseSync): void => {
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
