// 权威存储工厂测试：① 缺 PG 配置显式失败（AUTHORITY_STORE_PG_REQUIRED，不回落 SQLite）；
// ② 显式 storePath → 遗留 SQLite KnowledgeStore；③ PG 工厂返回 PgKnowledgeStore 且握手通过
// （真实 PostgreSQL，隔离自建实例，统一建库入口 createFixtureDatabase 建 ecpknw_ 族临时库）；
// ④ meta 版本被篡改 → AUTHORITY_STORE_HANDSHAKE_FAILED。夹具全部为合成数据。真实 PG 配置由隔离包装器注入并由
// deferred-drop.mjs 集中校验：缺 EC_TEST_PG_RUN → PG 用例显式 skip（绝不探测/连接既有实例）；
// 宣称了 run 但环境不完整 → 抛错不吞成 skip。
// 运行（仓库根）：node scripts/lib/isolated-pg.cjs node --test packages/platform-knowledge/tests/authority-store.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isolatedPgTarget } from './deferred-drop.mjs';
import { createFixtureDatabase } from '../../platform-control/tests/pg-fixture.ts';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AUTHORITY_STORE_SCHEMA_VERSION, createKnowledgeAuthorityStore } from '../src/authority-store.ts';
import { KnowledgeStore } from '../src/store.ts';
import { PgKnowledgeStore } from '../src/pg/index.ts';

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
// 隔离实例标记：集中校验包装器注入的真实 PG 配置（绝不回落硬编码 PSQL 路径/缺省口令）。
const PG = isolatedPgTarget();
const PG_READY = PG !== null;
const SKIP_REASON = '只在隔离自建实例运行（EC_TEST_PG_RUN 未设置）';
const SCHEMA = join(PACKAGE_ROOT, 'pg', 'knowledge-schema.sql');
// 统一建库入口在本进程建双库：先判隔离 env（PG_READY）再调用，缺 env 时保持 skip；库名 ecpknw_ 族随机，
// 连接串由入口返回（host/port/口令与运行配方同源），记账延迟删库在入口内完成。
let DATABASE = null;
let CONNECTION = null;
let TAMPERED_DATABASE = null;
let TAMPERED_CONNECTION = null;
// 子进程同源：口令等凭据一律来自包装器注入的父环境，绝不拼缺省口令。
const env = { ...process.env };

function psql(args) {
  const result = spawnSync(PG.psqlBin, ['-v', 'ON_ERROR_STOP=1', ...args], { env, encoding: 'utf8' });
  assert.equal(result.status, 0, `psql ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout;
}

test.before(() => {
  if (!PG_READY) return;
  ({ database: DATABASE, url: CONNECTION } = createFixtureDatabase({ prefix: 'ecpknw_', schemaFiles: [SCHEMA] }));
  ({ database: TAMPERED_DATABASE, url: TAMPERED_CONNECTION } = createFixtureDatabase({ prefix: 'ecpknw_', schemaFiles: [SCHEMA] }));
});

test('用例1：缺 PG 配置 → 工厂显式失败 AUTHORITY_STORE_PG_REQUIRED，不回落 SQLite', () => {
  const previous = { knowledge: process.env.KNOWLEDGE_PG_URL, clinical: process.env.EC_CLINICAL_PG_URL };
  delete process.env.KNOWLEDGE_PG_URL;
  delete process.env.EC_CLINICAL_PG_URL;
  try {
    assert.throws(() => createKnowledgeAuthorityStore(), /AUTHORITY_STORE_PG_REQUIRED/);
  } finally {
    if (previous.knowledge !== undefined) process.env.KNOWLEDGE_PG_URL = previous.knowledge;
    if (previous.clinical !== undefined) process.env.EC_CLINICAL_PG_URL = previous.clinical;
  }
});

test('用例2：显式 storePath → 返回遗留 SQLite KnowledgeStore（tmp 目录）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'knwauth-sqlite-'));
  try {
    const store = createKnowledgeAuthorityStore({ storePath: join(dir, 'knowledge.sqlite') });
    assert.ok(store instanceof KnowledgeStore);
    assert.equal(store.path, join(dir, 'knowledge.sqlite'));
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('用例3：PG 配置 → 工厂返回 PgKnowledgeStore 且握手写入 meta，authority_id 幂等', (t) => {
  if (!PG_READY) {
    t.skip(SKIP_REASON);
    return;
  }
  const store = createKnowledgeAuthorityStore({ connectionString: CONNECTION });
  assert.ok(store instanceof PgKnowledgeStore);
  const version = psql(['-d', CONNECTION, '-tAc', "SELECT value FROM authority_store_meta WHERE key = 'schema_version'"]).trim();
  assert.equal(version, AUTHORITY_STORE_SCHEMA_VERSION);
  const authorityId = psql(['-d', CONNECTION, '-tAc', "SELECT value FROM authority_store_meta WHERE key = 'authority_id'"]).trim();
  assert.match(authorityId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  store.close();
  // 幂等：二次装配复读同一 authority_id，不重新生成。
  const again = createKnowledgeAuthorityStore({ connectionString: CONNECTION });
  assert.ok(again instanceof PgKnowledgeStore);
  assert.equal(psql(['-d', CONNECTION, '-tAc', "SELECT value FROM authority_store_meta WHERE key = 'authority_id'"]).trim(), authorityId);
  again.close();
});

test('用例4：meta 版本被篡改 → 握手失败 AUTHORITY_STORE_HANDSHAKE_FAILED，不降级', (t) => {
  if (!PG_READY) {
    t.skip(SKIP_REASON);
    return;
  }
  psql(['-d', TAMPERED_CONNECTION, '-c', "CREATE TABLE IF NOT EXISTS authority_store_meta(key text primary key, value text)"]);
  psql(['-d', TAMPERED_CONNECTION, '-c', "INSERT INTO authority_store_meta(key, value) VALUES('schema_version', '999')"]);
  assert.throws(
    () => createKnowledgeAuthorityStore({ connectionString: TAMPERED_CONNECTION }),
    /AUTHORITY_STORE_HANDSHAKE_FAILED/,
  );
});
