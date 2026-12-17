/** isolated-test-target 的纯注入单测：不连任何库、不起 worker、不读真实盘——env/argv/标记读取
 *  全部注入假件。负测覆盖：非测试进程放行（生产不变）、测试进程缺运行器 env、连接串指向别的
 *  实例、query 覆盖键/非法 search_path、归属/lease/身份标记串轮或缺失；正测验证「本轮 URL /
 *  管理库 / PlatformStore 派生控制库（CONTROL_DB_PREFIX 前缀）+ 合法 search_path + 三标记
 *  同轮」放行；另验证 PgConnection 接线：自定义 mock bridge 不受围栏
 *  影响、测试进程真实 bridge 在构造（连库）之前即被拦截。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { CONTROL_DB_PREFIX } from '../src/pg/control-store-target.js';
import { PgConnection } from '../src/pg/pg-connection.js';
import { SyncBridge } from '../src/pg/pg-sync-bridge.js';
import {
  assertIsolatedTestTarget,
  isolatedPgBaseDir,
  isolatedPgRunDir,
} from '../src/pg/isolated-test-target.js';

const RUN_ID = '0f1e2d3c4b5a';
const PASSWORD = 'unit-test-password';
const PORT = '23456';
const APP_URL = `postgres://ec_dsh_test:${encodeURIComponent(PASSWORD)}@127.0.0.1:${PORT}/ec_clinical_test`;
const ADMIN_URL = `postgres://ec_dsh_test:${encodeURIComponent(PASSWORD)}@127.0.0.1:${PORT}/postgres`;

/** 本轮运行器注入的完整 env（与 requireIsolatedPg 契约逐字对齐）。 */
const baseEnv = (): NodeJS.ProcessEnv => ({
  EC_TEST_PG_RUN: RUN_ID,
  PG_TEST_HOST: '127.0.0.1', PGHOST: '127.0.0.1',
  PG_TEST_PORT: PORT, PGPORT: PORT,
  PG_TEST_USER: 'ec_dsh_test', PGUSER: 'ec_dsh_test',
  PG_TEST_PASSWORD: PASSWORD, PGPASSWORD: PASSWORD,
  PG_TEST_DATABASE: 'ec_clinical_test', PGDATABASE: 'ec_clinical_test',
  PG_TEST_ADMIN_DATABASE: 'postgres',
  EC_CLINICAL_PG_URL: APP_URL, KNOWLEDGE_PG_URL: APP_URL, DATABASE_URL: APP_URL,
});

/** 三份同轮标记假件（内容与 scripts/lib 三个 .cjs 实际写入的字段一致），可按字段注入串轮值。 */
const markerFiles = ({
  ownerRunId = RUN_ID,
  leaseRunId = RUN_ID,
  identityDataDir = join(isolatedPgRunDir(RUN_ID), 'data'),
} = {}): Record<string, string> => ({
  [join(isolatedPgBaseDir, 'wx')]: JSON.stringify({
    owner: 'scripts/lib/pg-host-lease.cjs', token: 't', pid: 100,
    runId: leaseRunId, createdAt: '2026-12-15T00:00:00.000Z',
  }),
  [join(isolatedPgRunDir(RUN_ID), '.isolated-pg-owner.json')]: JSON.stringify({
    owner: 'scripts/lib/isolated-pg.cjs', runId: ownerRunId,
    createdAt: '2026-12-15T00:00:00.000Z', pid: 100,
  }),
  [join(isolatedPgRunDir(RUN_ID), '.isolated-pg-identity.json')]: JSON.stringify({
    pid: 4242, dataDir: identityDataDir, port: Number(PORT), startSec: 1,
    startedAfterMs: 1, pidFile: join(identityDataDir, 'postmaster.pid'),
    pgCtl: 'C:/pg/bin/pg_ctl.exe', toolDir: 'C:/pg/bin',
    process: { executablePath: 'C:/pg/bin/postgres.exe', createdAtMs: 2 },
    capturedAt: '2026-12-15T00:00:01.000Z',
  }),
});

/** 路径 → 文本 的假读取：未知路径按 ENOENT 抛错（与真实缺文件同形）。 */
const fakeRead = (files: Record<string, string>) => (filePath: string): string => {
  const text = files[filePath];
  if (text === undefined) {
    const error = new Error(`ENOENT: ${filePath}`) as NodeJS.ErrnoException;
    error.code = 'ENOENT';
    throw error;
  }
  return text;
};

test('非测试进程（无任何测试信号）放行：生产直连行为不变，不校验不读盘', () => {
  assert.equal(assertIsolatedTestTarget('postgres://shared-host:5432/other', {
    env: {}, argv: ['node', 'D:/x/app-cli.ts'],
  }), undefined);
});

test('测试进程缺本轮运行器 env：拒绝（fail-closed，绝不连共享 PG）', () => {
  assert.throws(
    () => assertIsolatedTestTarget(APP_URL, { env: { EC_TEST_PG_RUN: RUN_ID }, argv: [] }),
    /PG_TEST_HOST 缺失/,
  );
});

test('NODE_TEST_CONTEXT / --test / 测试文件入口任一信号都按测试进程处理', () => {
  assert.throws(
    () => assertIsolatedTestTarget(APP_URL, { env: { NODE_TEST_CONTEXT: '1' }, argv: [] }),
    /EC_TEST_PG_RUN/,
  );
  assert.throws(
    () => assertIsolatedTestTarget(APP_URL, { env: {}, argv: ['node', '--test'] }),
    /EC_TEST_PG_RUN/,
  );
  assert.throws(
    () => assertIsolatedTestTarget(APP_URL, { env: {}, argv: ['node', 'D:/p/tests/foo.spec.ts'] }),
    /EC_TEST_PG_RUN/,
  );
});

test('连接串指向别的实例/端口/库：拒绝连接覆盖', () => {
  const io = { env: baseEnv(), argv: [], readTextFile: fakeRead(markerFiles()) };
  assert.throws(
    () => assertIsolatedTestTarget('postgres://ec_dsh_test:pw@127.0.0.1:5432/ec_clinical_test', io),
    /规范目标不一致/,
  );
  assert.throws(
    () => assertIsolatedTestTarget(`${APP_URL}x`, io), // 别的库名
    /规范目标不一致/,
  );
  assert.throws(() => assertIsolatedTestTarget('postgres://ec_dsh_test:pw@127.0.0.1:5432/postgres', io), /规范目标不一致/);
});

test('管理库 postgres 也是本轮合法目标', () => {
  const io = { env: baseEnv(), argv: [], readTextFile: fakeRead(markerFiles()) };
  assert.doesNotThrow(() => assertIsolatedTestTarget(ADMIN_URL, io));
});

test('PlatformStore 派生控制库（CONTROL_DB_PREFIX 前缀）本轮放行；同 host:port 族外库名仍拒绝', () => {
  const io = { env: baseEnv(), argv: [], readTextFile: fakeRead(markerFiles()) };
  const urlOf = (database: string): string =>
    `postgres://ec_dsh_test:${encodeURIComponent(PASSWORD)}@127.0.0.1:${PORT}/${database}`;
  assert.doesNotThrow(() => assertIsolatedTestTarget(urlOf(`${CONTROL_DB_PREFIX}${'a'.repeat(24)}`), io)); // 稳定名 ecctlx_<sha24>
  assert.doesNotThrow(() => assertIsolatedTestTarget(urlOf(`${CONTROL_DB_PREFIX}mem_${'b'.repeat(12)}_4242`), io)); // :memory: 随机名
  assert.throws(
    () => assertIsolatedTestTarget(urlOf('ec_clinical_testx'), io), // 族外库名，不因同本轮实例而豁免
    /规范目标不一致/,
  );
});

test('旧宽前缀库名（ecctl_ 开头的测试自建库族）随围栏收窄一并拒绝', () => {
  const io = { env: baseEnv(), argv: [], readTextFile: fakeRead(markerFiles()) };
  const urlOf = (database: string): string =>
    `postgres://ec_dsh_test:${encodeURIComponent(PASSWORD)}@127.0.0.1:${PORT}/${database}`;
  assert.throws(() => assertIsolatedTestTarget(urlOf('ecctl_sync_test_1'), io), /规范目标不一致/);
});

test('pg-fixture 夹具库（ecpknw_ 前缀）本轮放行；ecpknwx_ 仿冒前缀仍拒绝', () => {
  const io = { env: baseEnv(), argv: [], readTextFile: fakeRead(markerFiles()) };
  const urlOf = (database: string): string =>
    `postgres://ec_dsh_test:${encodeURIComponent(PASSWORD)}@127.0.0.1:${PORT}/${database}`;
  // 夹具库名形状 ecpknw_t_<slug>_<10 位 hex>（见 tests/pg-fixture.ts FIXTURE_DB_NAME_PREFIXES）
  assert.doesNotThrow(() => assertIsolatedTestTarget(urlOf('ecpknw_t_rollback_0123456789'), io));
  assert.throws(
    () => assertIsolatedTestTarget(urlOf('ecpknwx_t_rollback_0123456789'), io), // 仿冒前缀不在族内
    /规范目标不一致/,
  );
});

test('query 只允许单个 options=-c search_path=<合同内 schema 名>，其余一律拒绝', () => {
  const io = { env: baseEnv(), argv: [], readTextFile: fakeRead(markerFiles()) };
  assert.doesNotThrow(() => assertIsolatedTestTarget(`${APP_URL}?options=-c%20search_path%3Decctlx_r_a1b2c3d4_t_rollback_0123456789`, io));
  assert.throws(() => assertIsolatedTestTarget(`${APP_URL}?options=-c%20search_path%3Da%2Cb`, io), /超出允许范围/); // 列表 search_path
  assert.throws(() => assertIsolatedTestTarget(`${APP_URL}?options=-c%20search_path%3D%22x%22`, io), /超出允许范围/); // 引号标识符
  assert.throws(() => assertIsolatedTestTarget(`${APP_URL}?application_name=x`, io), /超出允许范围/); // 其它查询键=覆盖
  assert.throws(() => assertIsolatedTestTarget(`${APP_URL}?options=a&options=b`, io), /超出允许范围/);
});

test('本轮 URL + 三标记同轮：放行（含合法 search_path）', () => {
  const io = { env: baseEnv(), argv: [], readTextFile: fakeRead(markerFiles()) };
  assert.doesNotThrow(() => assertIsolatedTestTarget(APP_URL, io));
  assert.doesNotThrow(() => assertIsolatedTestTarget(`${APP_URL}?options=-c%20search_path%3Decctlx_p_0123456789abcdef98765432`, io));
});

test('search_path 合法形状逐一放行：门面稳定 schema、门面 :memory: schema、夹具 schema', () => {
  const io = { env: baseEnv(), argv: [], readTextFile: fakeRead(markerFiles()) };
  const urlWithSearchPath = (schema: string): string =>
    `${APP_URL}?options=${encodeURIComponent(`-c search_path=${schema}`)}`;
  assert.doesNotThrow(() => assertIsolatedTestTarget(urlWithSearchPath(`ecctlx_p_${'9a'.repeat(12)}`), io)); // 门面稳定名
  assert.doesNotThrow(() => assertIsolatedTestTarget(urlWithSearchPath(`ecctlx_p_mem_${'b'.repeat(12)}_4242`), io)); // 门面 :memory:
  assert.doesNotThrow(() => assertIsolatedTestTarget(urlWithSearchPath(`ecctlx_r_deadbeef_t_plt01_case_0123456789`), io)); // 夹具
});

test('search_path 非合同形状一律拒绝：public、族外前缀 ecctls_、门面位数不对、两个 query 参数', () => {
  const io = { env: baseEnv(), argv: [], readTextFile: fakeRead(markerFiles()) };
  const urlWithSearchPath = (schema: string): string =>
    `${APP_URL}?options=${encodeURIComponent(`-c search_path=${schema}`)}`;
  assert.throws(() => assertIsolatedTestTarget(urlWithSearchPath('public'), io), /超出允许范围/); // 合法标识符但不在合同内
  assert.throws(() => assertIsolatedTestTarget(urlWithSearchPath('ecctls_xxx'), io), /超出允许范围/); // 族外形状
  assert.throws(() => assertIsolatedTestTarget(urlWithSearchPath(`ecctlx_p_${'a'.repeat(23)}`), io), /超出允许范围/); // 门面 hex 位数不对
  assert.throws(
    () => assertIsolatedTestTarget(`${APP_URL}?options=${encodeURIComponent('-c search_path=public')}&application_name=x`, io),
    /超出允许范围/, // 两个 query 参数=覆盖
  );
});

test('归属标记串轮 / host lease 串轮或缺失 / 身份标记目录不属于本轮：一律拒绝', () => {
  const env = baseEnv();
  assert.throws(
    () => assertIsolatedTestTarget(APP_URL, { env, argv: [], readTextFile: fakeRead(markerFiles({ ownerRunId: 'aaaaaaaaaaaa' })) }),
    /归属标记不是本轮/,
  );
  assert.throws(
    () => assertIsolatedTestTarget(APP_URL, { env, argv: [], readTextFile: fakeRead(markerFiles({ leaseRunId: 'bbbbbbbbbbbb' })) }),
    /host lease 不是本轮/,
  );
  assert.throws(
    () => assertIsolatedTestTarget(APP_URL, { env, argv: [], readTextFile: fakeRead({}) }),
    /归属标记 缺失或不可读/,
  );
  assert.throws(
    () => assertIsolatedTestTarget(APP_URL, {
      env, argv: [],
      readTextFile: fakeRead(markerFiles({ identityDataDir: join(isolatedPgBaseDir, 'run-cccccccccccc', 'data') })),
    }),
    /身份标记不属于本轮/,
  );
});

test('PgConnection：自定义 mock bridge 不受围栏影响（构造行为不变）', () => {
  const ops: string[] = [];
  const stub = {
    call: (op: string) => { ops.push(op); return { rows: [], rowCount: 0 }; },
    close: () => {},
    terminate: () => {},
  } as unknown as SyncBridge;
  const conn = new PgConnection('postgres://shared-host:5432/other', { createBridge: () => stub });
  assert.equal(ops[0], 'connect');
  conn.close();
});

test('PgConnection：测试进程真实 bridge 在构造（连库）之前即被拦截，不产生 worker', () => {
  // 本文件本身就是测试进程（argv[1] 为 .test.ts / 带 NODE_TEST_CONTEXT）：指向共享 5432 的
  // 直连必须在创建真实 SyncBridge 之前抛错。包内测试只在隔离运行器内跑，此时报「目标不一致」；
  // 绕开运行器直跑本文件时 requireIsolatedPg 先报缺 EC_TEST_PG_RUN，两者都证明拦截发生在连库前。
  assert.throws(
    () => new PgConnection('postgres://ec_dsh_test:pw@127.0.0.1:5432/ec_clinical_test'),
    /规范目标不一致|EC_TEST_PG_RUN/,
  );
});
