/** 回归：控制面知识镜像目标走知识包公开 resolveKnowledgeStoreTarget（KA11 接线）。
 *  控制面 resolveKnowledgeFacadeUrl 与知识包对同一路径解析出同一稳定 database/connectionString；
 *  门面库缺席如实缺席（control 不建库），旧 sha_PID 派生库不经显式映射不被接手。
 *  隔离实例运行（scripts/lib/isolated-pg.cjs 注入 KNOWLEDGE_PG_URL），用例间路径互异。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PgConnection } from '../src/pg/pg-connection.js';
import { resolveKnowledgeFacadeUrl } from '../src/bootstrap.js';
import { resolveKnowledgeStoreTarget } from '@ec-clinical/platform-knowledge/pg';
import { requireIsolatedPg } from './isolated-pg-config.js';
import { createFixtureDatabase } from './pg-fixture.js';
import type { Config } from '../src/config.js';

// 任何连接前先过隔离守卫：缺本轮标志或不一致在模块加载时直接抛错，绝不回落连共享/普通 PG。
const pg = requireIsolatedPg();
const baseUrl = (): string => pg.url;
/** 与 resolveKnowledgeFacadeUrl 相同的 env 合成：显式 base 以 KNOWLEDGE_PG_URL 最高优先级传入。 */
const envFor = (base: string): NodeJS.ProcessEnv => ({ ...process.env, KNOWLEDGE_PG_URL: base });
const configFor = (storePath: string): Config => ({ knowledgeStorePath: storePath } as unknown as Config);
const adminUrl = (): string => {
  const url = new URL(baseUrl());
  url.pathname = '/postgres';
  return url.toString();
};
const databasePresent = (database: string): boolean => {
  const admin = new PgConnection(adminUrl());
  try {
    return admin.prepare('SELECT 1 AS one FROM pg_database WHERE datname = ?').get(database) !== undefined;
  } finally {
    admin.close();
  }
};
/** 统一建库入口按知识包解析名原样建库（ecpknw_ 前缀族在 createFixtureDatabase 允许表内）。 */
const createDatabase = (database: string): void => {
  createFixtureDatabase({ prefix: 'knwtarget', name: database });
};

const root = mkdtempSync(join(tmpdir(), `bootstrap-knowledge-target-${process.pid}-`));
const savedDbMap = process.env.KNOWLEDGE_PG_DB_MAP;

test('① 同一路径：控制面目标与知识包解析完全一致（database 与 connectionString 相同）', () => {
  const storePath = join(root, 'one', 'knowledge.sqlite');
  const knowledgeTarget = resolveKnowledgeStoreTarget(storePath, envFor(baseUrl()));
  assert.match(knowledgeTarget.database, /^ecpknw_[0-9a-f]{24}$/, '稳定库名不含 PID');
  // 库缺席：control 如实缺席返回 undefined，且绝不新建门面库
  assert.equal(resolveKnowledgeFacadeUrl(configFor(storePath), baseUrl()), undefined);
  assert.equal(databasePresent(knowledgeTarget.database), false, 'control 侧不建库');
  // 知识服务供给面建库后（fixture 以同一解析名建库模拟）：control 命中同一库，目标两侧一致
  createDatabase(knowledgeTarget.database);
  const facadeUrl = resolveKnowledgeFacadeUrl(configFor(storePath), baseUrl());
  assert.ok(facadeUrl, '门面库在场时 control 必须装配快照源');
  assert.equal(new URL(facadeUrl).pathname, `/${knowledgeTarget.database}`, '连接串库段一致');
  assert.equal(facadeUrl, knowledgeTarget.connectionString, '连接串与知识包解析逐字一致');
});

test('② 不同路径：两侧解析出不同目标，互不串库', () => {
  const first = join(root, 'two', 'knowledge.sqlite');
  const second = join(root, 'three', 'knowledge.sqlite');
  const a = resolveKnowledgeStoreTarget(first, envFor(baseUrl()));
  const b = resolveKnowledgeStoreTarget(second, envFor(baseUrl()));
  assert.notEqual(a.database, b.database, '不同路径不同稳定库名');
  assert.notEqual(a.connectionString, b.connectionString);
  createDatabase(a.database);
  const controlA = resolveKnowledgeFacadeUrl(configFor(first), baseUrl());
  const controlB = resolveKnowledgeFacadeUrl(configFor(second), baseUrl());
  assert.ok(controlA, '第一路径门面库在场，control 必须装配');
  assert.equal(controlA, a.connectionString, 'control 侧第一路径命中知识包库名的连接串');
  assert.equal(controlB, undefined, '第二路径门面库缺席，control 如实缺席');
});

test('③ 显式映射：KNOWLEDGE_PG_DB_MAP 授权的旧库名两侧同名命中', () => {
  const storePath = join(root, 'four', 'knowledge.sqlite');
  const legacyDb = `ecpknw_${sha8(storePath)}_${process.pid}`;
  createDatabase(legacyDb);
  process.env.KNOWLEDGE_PG_DB_MAP = JSON.stringify({ [resolve(storePath)]: legacyDb });
  try {
    const knowledgeTarget = resolveKnowledgeStoreTarget(storePath, envFor(baseUrl()));
    assert.equal(knowledgeTarget.database, legacyDb, '显式映射优先于稳定派生（知识包侧）');
    const facadeUrl = resolveKnowledgeFacadeUrl(configFor(storePath), baseUrl());
    assert.ok(facadeUrl, '授权映射在场时 control 必须装配快照源');
    assert.equal(facadeUrl, knowledgeTarget.connectionString, '连接串与知识包解析逐字一致');
  } finally {
    if (savedDbMap === undefined) delete process.env.KNOWLEDGE_PG_DB_MAP;
    else process.env.KNOWLEDGE_PG_DB_MAP = savedDbMap;
  }
});

test('④ 未授权/缺失映射：旧 sha_PID 目标不被接手，缺失目标拒绝新建', () => {
  const storePath = join(root, 'five', 'knowledge.sqlite');
  const legacyDb = `ecpknw_${sha8(storePath)}_${process.pid}`;
  createDatabase(legacyDb);
  assert.match(legacyDb, /^ecpknw_[0-9a-f]{8}_\d+$/, 'fixture 为旧 PID 派生形状');
  // 无映射：control 解析稳定名（缺席 → undefined），既不接手旧库也不另建空库
  assert.equal(resolveKnowledgeFacadeUrl(configFor(storePath), baseUrl()), undefined);
  assert.equal(
    databasePresent(resolveKnowledgeStoreTarget(storePath, envFor(baseUrl())).database),
    false,
    '稳定名门面库未被 control 新建',
  );
  assert.equal(databasePresent(legacyDb), true, '旧库只在场不被接手（无映射不装配）');
  // 显式映射指向不存在的库：control 不建库顶替，如实缺席
  const missing = `ecpknw_${sha8(storePath)}_999999`;
  process.env.KNOWLEDGE_PG_DB_MAP = JSON.stringify({ [resolve(storePath)]: missing });
  try {
    const knowledgeTarget = resolveKnowledgeStoreTarget(storePath, envFor(baseUrl()));
    assert.equal(knowledgeTarget.database, missing, '映射名原样返回（建库是供给面职责）');
    assert.equal(resolveKnowledgeFacadeUrl(configFor(storePath), baseUrl()), undefined, '缺失映射目标如实缺席');
    assert.equal(databasePresent(missing), false, 'control 侧不建库顶替');
  } finally {
    if (savedDbMap === undefined) delete process.env.KNOWLEDGE_PG_DB_MAP;
    else process.env.KNOWLEDGE_PG_DB_MAP = savedDbMap;
  }
});

test.after(() => {
  rmSync(root, { recursive: true, force: true });
});

/** sha256(绝对路径) 前 8 位（旧 PID 派生名的 sha8 段，夹具复算用）。 */
function sha8(path: string): string {
  return createHash('sha256').update(resolve(path)).digest('hex').slice(0, 8);
}
