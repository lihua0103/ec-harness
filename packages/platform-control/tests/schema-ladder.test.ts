import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONTROL_SCHEMA_VERSION } from '../src/store.js';

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ladderSql = readFileSync(join(PACKAGE_ROOT, 'pg', 'schema-ladder.sql'), 'utf8');
const controlSql = readFileSync(join(PACKAGE_ROOT, 'pg', 'control-schema.sql'), 'utf8');

/** 阶梯账本里的版本号（INSERT INTO schema_migrations 的版本列），按文件出现顺序。 */
const ladderVersions = (): number[] => {
  const block = /insert into schema_migrations[\s\S]*?;/i.exec(ladderSql)?.[0] ?? '';
  return [...block.matchAll(/\((\d+),/g)].map((m) => Number(m[1]));
};

test('门面导出的 CONTROL_SCHEMA_VERSION 与 PG 阶梯最高版本一致', () => {
  const versions = ladderVersions();
  assert.ok(versions.length > 0, 'schema_migrations 账本必须有版本行');
  assert.equal(new Set(versions).size, versions.length, '账本版本号不得重复');
  assert.deepEqual([...versions].sort((a, b) => a - b), versions, '账本版本必须从低到高排列');
  assert.equal(Math.max(...versions), CONTROL_SCHEMA_VERSION, '阶梯顶 = 门面 CONTROL_SCHEMA_VERSION');
  assert.match(ladderSql, new RegExp('CONTROL_SCHEMA_VERSION=' + CONTROL_SCHEMA_VERSION),
    '文件头注释声明的版本号与导出一致');
});

test('PG 阶梯可重放：全部 CREATE TABLE / ALTER 均为 IF NOT EXISTS 幂等语句', () => {
  const bareCreates = ladderSql.match(/CREATE TABLE (?!IF NOT EXISTS)/gi);
  assert.equal(bareCreates, null, '阶梯里不得出现裸 CREATE TABLE（重放即失败）');
  const bareAlters = ladderSql.match(/ALTER TABLE [^\n]*ADD COLUMN (?!IF NOT EXISTS)/gi);
  assert.equal(bareAlters, null, '补列必须是 ADD COLUMN IF NOT EXISTS（可重放）');
  assert.match(ladderSql, /create table if not exists schema_migrations/i, '版本账本表必须在阶梯内幂等建出');
});

test('阶梯 DDL 与权威 control-schema.sql 同源（表集合一致，列级一致性由 pg-schema-parity 核对）', () => {
  assert.match(ladderSql, /生成来源：packages\/platform-control\/pg\/control-schema\.sql/,
    '阶梯必须声明以 control-schema.sql 为生成来源');
  const tablesOf = (sql: string): Set<string> =>
    new Set([...sql.matchAll(/CREATE TABLE IF NOT EXISTS (\w+)\(/gi)].map((m) => m[1]));
  const controlTables = tablesOf(controlSql);
  const ladderTables = tablesOf(ladderSql);
  assert.ok(controlTables.size > 0 && ladderTables.size > 0, '两份 DDL 都必须有建表语句');
  for (const table of ladderTables) {
    assert.ok(controlTables.has(table), `阶梯表 \${table} 必须存在于权威 control-schema.sql`);
  }
});

test('CR-06：C-19 跨租户发现视图纳入受管迁移（control-schema 与阶梯都幂等建出）', () => {
  for (const [name, sql] of [['control-schema', controlSql], ['schema-ladder', ladderSql]] as const) {
    assert.match(sql, /CREATE OR REPLACE VIEW recall_request_due_tenants AS/i,
      `${name} 必须幂等建出 recall_request_due_tenants`);
    assert.match(sql, /CREATE OR REPLACE VIEW run_command_due_orgs AS/i,
      `${name} 必须幂等建出 run_command_due_orgs`);
  }
});

test('DMDBD-01/02：project_profile applicability 与独立来源列在两份 DDL 中幂等补列', () => {
  for (const [name, sql] of [['control-schema', controlSql], ['schema-ladder', ladderSql]] as const) {
    assert.match(sql, /ALTER TABLE project_profile ADD COLUMN IF NOT EXISTS applicability TEXT\b/i,
      `${name} 必须幂等补 project_profile.applicability`);
    assert.match(sql, /ALTER TABLE project_profile ADD COLUMN IF NOT EXISTS source_protocol_version TEXT\b/i,
      `${name} 必须幂等补 project_profile.source_protocol_version`);
    assert.match(sql, /ALTER TABLE project_profile ADD COLUMN IF NOT EXISTS source_als_version TEXT\b/i,
      `${name} 必须幂等补 project_profile.source_als_version`);
  }
});
