/** B7 EL-16 迁移注册与 SQL 幂等回归：
 *  - 非 PG 静态定点（可本地跑）：store.ts 注册 EL-04/EL-06/EL-16 迁移与哨兵、EL-06 两文件顺序；
 *    EL-16 迁移 expand-only 幂等；EL-04/EL-06 SQL 无裸 CREATE/ADD COLUMN。
 *  - PG 迁移用例（只写不跑，本次禁 PG，待独立 QA 在隔离库执行）：新旧库应用 EL-16 迁移可重放，
 *    旧行保持 NULL 不猜租户。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { closeFixtureDb, openFixtureDb } from './pg-fixture.js';

const readMigration = (file: string): string =>
  readFileSync(new URL(`../pg/migrations/${file}`, import.meta.url), 'utf8');
const readControlSchema = (): string =>
  readFileSync(new URL('../pg/control-schema.sql', import.meta.url), 'utf8');

test('B7 迁移注册：store.ts 注册 EL-16/EL-04/EL-06 迁移与 replay 哨兵，EL-06 顺序正确', () => {
  const storeText = readFileSync(new URL('../src/store.ts', import.meta.url), 'utf8');
  const pathsBlock = /const CONTROL_PG_MIGRATION_PATHS = \[([\s\S]*?)\] as const;/.exec(storeText)?.[1] ?? '';
  const order = [
    'el-04-collaboration.sql',
    'el-06-scheduler.sql',
    'el-06-scheduler-progress.sql',
    'el-16-role-evaluation.sql',
  ].map((file) => pathsBlock.indexOf(file));
  assert.ok(order.every((index) => index >= 0), `缺迁移注册：${order.join(',')}`);
  assert.ok(order[1] < order[2], 'el-06-scheduler-progress 必须在 el-06-scheduler 之后');
  for (const sentinel of [
    'collaboration_revisions', 'write_reservations', 'review_attempts',
    'scheduler_jobs', 'scheduler_job_attempts', 'scheduler_dead_letters', 'scheduler_outbox_dedup',
    'role_evaluation_preregistrations_binding',
    "column('role_evaluation_preregistrations', 'tenant_id')",
    "column('role_evaluation_preregistrations', 'project_id')",
  ]) {
    assert.ok(storeText.includes(sentinel), `replay 哨兵缺失：${sentinel}`);
  }
});

test('B7 EL-16 迁移 SQL：expand-only 幂等，仅补绑定列与索引，无回填/删改', () => {
  const code = readMigration('el-16-role-evaluation.sql').replace(/--[^\n]*/g, '');
  assert.match(code, /ALTER TABLE role_evaluation_preregistrations ADD COLUMN IF NOT EXISTS tenant_id TEXT/);
  assert.match(code, /ALTER TABLE role_evaluation_preregistrations ADD COLUMN IF NOT EXISTS project_id TEXT/);
  assert.match(code, /CREATE INDEX IF NOT EXISTS role_evaluation_preregistrations_binding/);
  assert.equal(/\b(DROP|DELETE|UPDATE)\b/i.test(code), false, '迁移必须 expand-only，不得删改历史行');
  assert.equal(/\bADD COLUMN (?!IF NOT EXISTS)/i.test(code), false, '补列必须 IF NOT EXISTS');
});

test('B7 EL-04/EL-06 迁移 SQL 幂等可重放：无裸 CREATE TABLE/INDEX，无裸 ADD COLUMN', () => {
  for (const file of ['el-04-collaboration.sql', 'el-06-scheduler.sql', 'el-06-scheduler-progress.sql']) {
    const code = readMigration(file).replace(/--[^\n]*/g, '');
    assert.equal(/\bCREATE TABLE (?!IF NOT EXISTS)/i.test(code), false, `${file} 存在裸 CREATE TABLE`);
    assert.equal(/\bCREATE (?:UNIQUE )?INDEX (?!IF NOT EXISTS)/i.test(code), false, `${file} 存在裸 CREATE INDEX`);
    assert.equal(/\bADD COLUMN (?!IF NOT EXISTS)/i.test(code), false, `${file} 存在裸 ADD COLUMN`);
  }
});

test('PG-ONLY 新旧库 EL-16 expand 迁移（只写不跑，待 QA 隔离库执行）', (t) => {
  const migration = readMigration('el-16-role-evaluation.sql');
  const db = openFixtureDb(t, 'b7_el16_mig');
  try {
    // 旧库基线＝仅 control-schema（预登记表在场、尚无绑定列）：夹具事务内先铺基线再重放增量迁移。
    db.exec(readControlSchema());
    const columnsOf = (): string[] => db.prepare(
      "SELECT column_name AS c FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='role_evaluation_preregistrations' ORDER BY column_name",
    ).all().map((row) => String((row as { c: unknown }).c));
    // 旧库（仅 control-schema）：预登记表尚无绑定列，写入一条历史行
    assert.equal(columnsOf().includes('tenant_id'), false);
    db.prepare(
      `INSERT INTO role_evaluation_preregistrations(preregistration_id,digest,set_id,role_id,scenario_id,content,registered_at,created_by)
       VALUES(?,?,?,?,?,?,?,?)`,
    ).run('prereg-legacy', 'a'.repeat(64), 'set-1', 'dm', 'scenario-s1', '{}', '2026-01-01T00:00:00.000Z', 'qc-1');
    db.exec(migration);
    db.exec(migration); // 幂等重放
    assert.ok(columnsOf().includes('tenant_id') && columnsOf().includes('project_id'));
    assert.ok(db.prepare("SELECT to_regclass('role_evaluation_preregistrations_binding') AS reg").get());
    const legacy = db.prepare(
      'SELECT tenant_id, project_id FROM role_evaluation_preregistrations WHERE preregistration_id=?',
    ).get('prereg-legacy') as { tenant_id: unknown; project_id: unknown };
    assert.equal(legacy.tenant_id, null, '历史缺绑定行不得被回填/猜租户');
    assert.equal(legacy.project_id, null, '历史缺绑定行不得被回填/猜项目');
  } finally {
    closeFixtureDb(db);
  }
});
