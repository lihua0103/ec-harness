'use strict';
// 纯单测：只测 isolated-pg-env 的隔离环境断言 requireIsolatedPgEnv，不连任何真实 PostgreSQL
// 实例，也不派生任何包级测试子进程。覆盖：合法环境放行且三 URL 与规范串一致、缺本轮标记拒绝、
// 连接串指向错误端口/别的实例（重定向）拒绝、任何失败路径的错误消息绝不泄漏口令。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildIsolatedPgEnv, pgUrl, requireIsolatedPgEnv } = require('./lib/isolated-pg-env.cjs');

/** 合法隔离环境样例：与运行器注入逐字一致（回环、临时端口、固定用户/库、随机口令、12 位 hex 标记）。 */
function legalEnv({ password = 'runner-secret-password' } = {}) {
  return buildIsolatedPgEnv({}, {
    host: '127.0.0.1', port: 34567, user: 'ec_dsh_test', password,
    database: 'ec_clinical_test', adminDatabase: 'postgres',
    tmpDir: '/tmp/isolated-pg-run-abc', pgBin: '/pg/bin', psqlBin: '/pg/bin/psql', runId: '0123456789ab',
  });
}

test('合法隔离环境放行：返回配置与三条连接串、管理库串全部一致', () => {
  const env = legalEnv();
  const config = requireIsolatedPgEnv(env);
  const canonical = pgUrl({
    host: '127.0.0.1', port: '34567', user: 'ec_dsh_test',
    password: 'runner-secret-password', database: 'ec_clinical_test',
  });
  assert.equal(config.host, '127.0.0.1');
  assert.equal(config.port, '34567');
  assert.equal(config.user, 'ec_dsh_test');
  assert.equal(config.database, 'ec_clinical_test');
  assert.equal(config.adminDatabase, 'postgres');
  assert.equal(config.password, 'runner-secret-password');
  assert.equal(config.url, canonical);
  for (const key of ['EC_CLINICAL_PG_URL', 'KNOWLEDGE_PG_URL', 'DATABASE_URL']) {
    assert.equal(env[key], canonical);
  }
  assert.equal(config.adminUrl, pgUrl({
    host: '127.0.0.1', port: '34567', user: 'ec_dsh_test',
    password: 'runner-secret-password', database: 'postgres',
  }));
});

test('缺本轮标记（EC_TEST_PG_RUN）拒绝，并提示隔离包装器', () => {
  const env = legalEnv();
  delete env.EC_TEST_PG_RUN;
  assert.throws(() => requireIsolatedPgEnv(env), (error) => {
    assert.match(error.message, /EC_TEST_PG_RUN/);
    assert.match(error.message, /isolated-pg\.cjs/); // 提示必须指向 scripts/lib/isolated-pg.cjs 包装器
    return true;
  });
});

test('连接串指向错误端口或别的实例（重定向）一律拒绝', () => {
  // 三条 URL 端口与本轮不一致（口径串其余字段正确，只有端口错）
  const wrongPort = legalEnv();
  const stale = pgUrl({
    host: '127.0.0.1', port: '41234', user: 'ec_dsh_test',
    password: wrongPort.PGPASSWORD, database: 'ec_clinical_test',
  });
  for (const key of ['EC_CLINICAL_PG_URL', 'KNOWLEDGE_PG_URL', 'DATABASE_URL']) wrongPort[key] = stale;
  assert.throws(() => requireIsolatedPgEnv(wrongPort), (error) => {
    assert.match(error.message, /本轮规范连接串不一致/);
    assert.ok(!error.message.includes('postgres://'), '错误消息泄漏了连接串');
    return true;
  });
  // 带 query 或指向共享实例的重定向串同样拒绝
  const redirected = legalEnv();
  redirected.DATABASE_URL = `${redirected.EC_CLINICAL_PG_URL}?sslmode=disable`;
  assert.throws(() => requireIsolatedPgEnv(redirected), /DATABASE_URL/);
});

test('任何失败路径的错误消息绝不泄漏口令', () => {
  const password = 'LEAKME-super-secret-password';
  const cases = [];
  // 口令成对不一致：错误只写「值不回显」
  const mismatched = legalEnv({ password });
  mismatched.PGPASSWORD = 'different-password';
  cases.push(mismatched);
  // 三 URL 不一致：错误不含串本身（串内含口令）
  const urlMismatch = legalEnv({ password });
  urlMismatch.DATABASE_URL = 'postgres://ec_dsh_test:wrong@127.0.0.1:34567/ec_clinical_test';
  cases.push(urlMismatch);
  // 缺口令：只报键名
  const missing = legalEnv({ password });
  delete missing.PG_TEST_PASSWORD;
  delete missing.PGPASSWORD;
  cases.push(missing);
  for (const env of cases) {
    assert.throws(() => requireIsolatedPgEnv(env), (error) => {
      assert.ok(!error.message.includes(password), '错误消息泄漏了口令');
      assert.ok(!error.message.includes('postgres://'), '错误消息泄漏了连接串');
      return true;
    });
  }
});
