// 纯合成测试：deferred-drop.mjs 的真实 PG 配置集中校验面。绝不连接、绝不 spawn、不改全局环境——
// 校验输入全部是本文件内构造的合成环境对象（psqlBin 是假路径、口令是合成值，从不执行）。
// 断言：未宣称隔离返回 null；宣称隔离但环境不完整必须抛错（不得吞成 skip）且错误不携带口令；
// 三连接串与包装器配方同一来源；testPgUrl 派生仅改 pathname；无配方显式抛错不回落缺省连接。
// 运行（仓库根，无需隔离包装器）：node --test packages/platform-knowledge/tests/isolated-pg-config.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { isolatedPgTarget, testPgUrl, wrapperPortRange } from './deferred-drop.mjs';

// 合成口令故意包含 base64 常见字符：验证比较走 percent-decode，且任何错误信息都不得回显它。
const PASSWORD = 'synthetic-pass+/=word';
const RUN_ID = '0123456789ab';
const [LO, HI] = wrapperPortRange();
const PORT = LO + Math.min(123, HI - LO - 1);

/** 合成隔离环境（不含连接串）：与包装器 buildIsolatedPgEnv 的固定角色/库一致。 */
function validEnv(overrides = {}) {
  return {
    EC_TEST_PG_RUN: RUN_ID,
    PG_TEST_HOST: '127.0.0.1',
    PG_TEST_PORT: String(PORT),
    PG_TEST_USER: 'ec_dsh_test',
    PG_TEST_PASSWORD: PASSWORD,
    PG_TEST_DATABASE: 'ec_clinical_test',
    PG_TEST_ADMIN_DATABASE: 'postgres',
    PGHOST: '127.0.0.1',
    PGPORT: String(PORT),
    PGUSER: 'ec_dsh_test',
    PGPASSWORD: PASSWORD,
    PGDATABASE: 'ec_clinical_test',
    PG_PSQL_BIN: 'C:/synthetic/psql.exe',
    ...overrides,
  };
}

/** 按包装器同一口径拼三连接串（依据 PG_TEST_* 值），全环境同源。 */
function envWithUrls(env) {
  const url = `postgres://${encodeURIComponent(env.PG_TEST_USER)}:${encodeURIComponent(env.PG_TEST_PASSWORD)}@${env.PG_TEST_HOST}:${env.PG_TEST_PORT}/${encodeURIComponent(env.PG_TEST_DATABASE)}`;
  return { ...env, EC_CLINICAL_PG_URL: url, KNOWLEDGE_PG_URL: url, DATABASE_URL: url };
}

function assertThrowsWithoutLeak(env, pattern) {
  let message = null;
  try {
    isolatedPgTarget(env);
  } catch (error) {
    message = error.message;
  }
  assert.ok(message, '宣称了隔离但环境不完整必须抛错，不得吞成 skip');
  assert.match(message, pattern, '错误信息应点名问题键');
  assert.equal(message.includes(PASSWORD), false, '错误信息不得携带口令');
  return message;
}

test('包装器临时端口范围取自 scripts/lib/isolated-pg.cjs 实际常量', () => {
  assert.ok(Number.isInteger(LO) && Number.isInteger(HI) && LO > 0 && HI > LO, `PORT_RANGE=${LO}-${HI} 必须解析自包装器源码`);
});

test('未宣称隔离：返回 null，绝不抛错、绝不依赖其他键', () => {
  assert.equal(isolatedPgTarget({}), null);
  assert.equal(isolatedPgTarget(validEnv({ EC_TEST_PG_RUN: undefined })), null);
});

test('合法合成配方：返回 recipeUrl/psqlBin/runId', () => {
  const env = envWithUrls(validEnv());
  const target = isolatedPgTarget(env);
  assert.equal(target.runId, RUN_ID);
  assert.equal(target.psqlBin, env.PG_PSQL_BIN);
  assert.equal(target.recipeUrl, env.KNOWLEDGE_PG_URL);
});

test('宣称隔离但 run 标记非 12 位小写 hex：抛错', () => {
  for (const bad of ['ABCDEF012345', '0123456789a', '0123456789abc', '0123456789g!']) {
    assertThrowsWithoutLeak(envWithUrls(validEnv({ EC_TEST_PG_RUN: bad })), /EC_TEST_PG_RUN/);
  }
});

test('宣称隔离但 host 非回环：抛错', () => {
  const env = envWithUrls(validEnv({ PG_TEST_HOST: '10.0.0.8', PGHOST: '10.0.0.8' }));
  assertThrowsWithoutLeak(env, /PG_TEST_HOST/);
});

test('宣称隔离但端口越界（低于/高于包装器范围）：抛错', () => {
  const below = envWithUrls(validEnv({ PG_TEST_PORT: '5432', PGPORT: '5432' }));
  assertThrowsWithoutLeak(below, /端口范围/);
  const above = envWithUrls(validEnv({ PG_TEST_PORT: String(HI + 1), PGPORT: String(HI + 1) }));
  assertThrowsWithoutLeak(above, /端口范围/);
});

test('宣称隔离但角色/库/管理库不符：抛错', () => {
  const user = envWithUrls(validEnv({ PG_TEST_USER: 'postgres', PGUSER: 'postgres' }));
  assertThrowsWithoutLeak(user, /PG_TEST_USER/);
  const database = envWithUrls(validEnv({ PG_TEST_DATABASE: 'postgres', PGDATABASE: 'postgres' }));
  assertThrowsWithoutLeak(database, /PG_TEST_DATABASE/);
  const admin = envWithUrls(validEnv({ PG_TEST_ADMIN_DATABASE: 'template1' }));
  assertThrowsWithoutLeak(admin, /PG_TEST_ADMIN_DATABASE/);
});

test('宣称隔离但口令为空：抛错', () => {
  const empty = envWithUrls(validEnv({ PG_TEST_PASSWORD: '', PGPASSWORD: '' }));
  assertThrowsWithoutLeak(empty, /PG_TEST_PASSWORD/);
});

test('宣称隔离但 PG* 与 PG_TEST_* 不同源：抛错且错误信息不回显环境值', () => {
  const message = assertThrowsWithoutLeak(
    envWithUrls(validEnv({ PGPASSWORD: 'another-synthetic-secret' })),
    /PGPASSWORD 与 PG_TEST_PASSWORD 不同源/,
  );
  assert.equal(message.includes('another-synthetic-secret'), false, '错误信息不得携带环境值');
  const port = assertThrowsWithoutLeak(
    envWithUrls(validEnv({ PGPORT: String(PORT + 1) })),
    /PGPORT 与 PG_TEST_PORT 不同源/,
  );
  assert.equal(port.includes(String(PORT + 1)), false, '错误信息不得携带环境值');
});

test('宣称隔离但存在发现类重定向键：逐键抛错', () => {
  for (const [key, value] of [
    ['PGHOSTADDR', '127.0.0.2'], ['PGSERVICE', 'shared'], ['PGSERVICEFILE', '/somewhere'],
    ['PGPASSFILE', '/somewhere/pgpass'], ['PGSSLMODE', 'require'], ['pgsslrootcert', '/ca.pem'],
  ]) {
    assertThrowsWithoutLeak(envWithUrls(validEnv({ [key]: value })), new RegExp(key, 'i'));
  }
});

test('宣称隔离但缺 PG_PSQL_BIN：抛错', () => {
  assertThrowsWithoutLeak(envWithUrls(validEnv({ PG_PSQL_BIN: '' })), /PG_PSQL_BIN/);
});

test('宣称隔离但三连接串缺失/不同源：逐项抛错', () => {
  const missing = envWithUrls(validEnv());
  delete missing.KNOWLEDGE_PG_URL;
  assertThrowsWithoutLeak(missing, /KNOWLEDGE_PG_URL 缺失/);
  const strayed = envWithUrls(validEnv());
  strayed.DATABASE_URL = `postgres://ec_dsh_test:${encodeURIComponent(PASSWORD)}@127.0.0.1:5432/ec_clinical_test`;
  assertThrowsWithoutLeak(strayed, /DATABASE_URL/);
  const malformed = envWithUrls(validEnv());
  malformed.EC_CLINICAL_PG_URL = 'not-a-url';
  assertThrowsWithoutLeak(malformed, /EC_CLINICAL_PG_URL/);
});

test('testPgUrl：派生库仅改 pathname，其余段与配方一致', () => {
  const env = envWithUrls(validEnv());
  const derived = new URL(testPgUrl('knw_derived_other', env));
  const recipe = new URL(env.KNOWLEDGE_PG_URL);
  assert.equal(derived.pathname, '/knw_derived_other');
  for (const key of ['protocol', 'username', 'password', 'hostname', 'port', 'search', 'hash']) {
    assert.equal(derived[key], recipe[key], `${key} 必须与配方一致（仅改 pathname）`);
  }
});

test('testPgUrl：无配方显式抛错，绝不回落缺省口令/连接串', () => {
  let message = null;
  try {
    testPgUrl('db', {});
  } catch (error) {
    message = error.message;
  }
  assert.match(message ?? '', /KNOWLEDGE_PG_URL_REQUIRED/);
  assert.equal(message.includes('123456'), false, '不得回落历史缺省口令');
  assert.equal(message.includes('postgres://'), false, '不得回落缺省连接串');
  assert.equal(message.includes('5432'), false, '不得回落缺省端口');
});
