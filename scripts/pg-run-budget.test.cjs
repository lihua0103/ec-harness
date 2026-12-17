'use strict';
// 纯模拟单测：statfs 与物理库计数全部注入探针，绝不连任何外部 PostgreSQL 实例。
// 覆盖：正常、启动不足、中途跨阈、探测异常、最后一拍超限、回调报错、取消后无泄漏、范围守卫、
// 非法阈值、默认不回收（未显式设置不启动回收器）、预算观测行 [pg-budget] 的输出与关闭。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { withPgRunBudget, validateBudgetOptions, assertBudgetScope, countNonSystemDatabases, DEFAULTS, resolveReclaimSwitch, createBudgetReclaimer, resolveSchemaReapIntervalMs, resolveSchemaReapConcurrency, resolveSchemaReapCatchupMs, resolveSchemaReapNextDelayMs, resolveSchemaReapDatabase, SCHEMA_NAME_PATTERN, parseSchemaOwnerRows, selectDeadSchemaOwners, splitSchemaReapOwners, buildSchemaReapScript, parseSchemaReapRemaining, MARKER_FILE, MARKER_OWNER } = require('./lib/pg-run-budget.cjs');

const GIB = 1024 ** 3;
const RUN_ID = 'a1b2c3d4e5f6';

/** 造一个「本轮隔离实例」形状的假环境：run 目录带归属标记，TMP 指向其 tmp 子目录。 */
function fixture(t, { runId = RUN_ID, markerRunId = runId, host = '127.0.0.1', withMarker = true, databases = ['1', '4', '5', '16385'] } = {}) {
  const base = mkdtempSync(path.join(tmpdir(), 'pg-run-budget-test-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const runDir = path.join(base, 'run-x');
  mkdirSync(path.join(runDir, 'data', 'base'), { recursive: true });
  mkdirSync(path.join(runDir, 'tmp'));
  for (const dir of databases) mkdirSync(path.join(runDir, 'data', 'base', dir));
  if (withMarker) {
    writeFileSync(path.join(runDir, MARKER_FILE), `${JSON.stringify({ owner: MARKER_OWNER, runId: markerRunId }, null, 2)}\n`);
  }
  const env = { EC_TEST_PG_RUN: runId, PGHOST: host, PGDATABASE: 'ec_dsh_test', TMP: path.join(runDir, 'tmp'), TEMP: path.join(runDir, 'tmp'), TMPDIR: path.join(runDir, 'tmp') };
  return { env, runDir, dataDir: path.join(runDir, 'data') };
}

/** statfs 探针：按调用次序回放脚本值（单位 GiB），超出身长序列则复用最后一个。 */
function scriptedStatfs(freeGiBs) {
  let call = 0;
  return () => {
    const free = freeGiBs[Math.min(call, freeGiBs.length - 1)];
    call++;
    if (free instanceof Error) throw free;
    return { bsize: 4096, bavail: Math.floor((free * GIB) / 4096) };
  };
}

/** 等 abort 信号传播到回调，再由回调自行收尾（模拟真实消费者）。 */
function waitUntilAborted(signal, ms = 1000) {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve(true);
    const timer = setTimeout(() => resolve(false), ms);
    signal.addEventListener('abort', () => { clearTimeout(timer); resolve(true); }, { once: true });
  });
}

const DB_COUNT = (n) => () => n;

test('正常：启动/结束均采，返回值透传，峰值上报，结束后无定时器泄漏', async (t) => {
  const { env, dataDir } = fixture(t, { databases: ['1', '4', '5', '16385', '16386'] });
  const reports = [];
  const sawSignal = [];
  const result = await withPgRunBudget(env, async (signal) => {
    sawSignal.push(signal.aborted);
    await new Promise((resolve) => setTimeout(resolve, 30));
    return { value: 7 };
  }, { sampleMs: 10, statfs: scriptedStatfs([100]), countDatabases: DB_COUNT(2), onReport: (report) => reports.push(report), log: () => {} });
  assert.deepEqual(result, { value: 7 }, 'callback 返回值必须原样透传');
  assert.deepEqual(sawSignal, [false]);
  assert.equal(reports.length, 1);
  assert.equal(reports[0].aborted, false);
  assert.equal(reports[0].peakDatabases, 2);
  assert.equal(reports[0].peakGrowthBytes, 0);
  assert.equal(countNonSystemDatabases(dataDir), 2, '默认计数只算 ≥16384 的数字目录');
  const timers = process.getActiveResourcesInfo().filter((name) => name === 'Timeout' || name === 'Interval');
  assert.equal(timers.length, 0, '结束后不应残留采样定时器');
});

test('启动不足：首拍低于预留下限即 abort，仍等 callback(signal) 结束后才抛', async (t) => {
  const { env } = fixture(t);
  let callbackFinished = false;
  let sawAborted = null;
  await assert.rejects(
    withPgRunBudget(env, async (signal) => {
      sawAborted = signal.aborted; // 启动即 abort：回调一进来就该看到信号
      await new Promise((resolve) => setTimeout(resolve, 10));
      callbackFinished = true;
      return 'ignored';
    }, { statfs: scriptedStatfs([2]), onReport: () => {}, log: () => {} }),
    /低于预留下限/,
  );
  assert.equal(callbackFinished, true, '必须等待 callback 结束');
  assert.equal(sawAborted, true);
});

test('中途跨阈：卷增长越过上限即 abort，回调收到信号并收尾后才抛', async (t) => {
  const { env } = fixture(t);
  let callbackFinished = false;
  let sawAborted = null;
  await assert.rejects(
    withPgRunBudget(env, async (signal) => {
      sawAborted = await waitUntilAborted(signal); // 等中途那一拍触发 abort
      callbackFinished = true;
      return 'stopped-early';
    }, { sampleMs: 10, statfs: scriptedStatfs([100, 100, 90]), maxGrowthBytes: 4 * GIB, countDatabases: DB_COUNT(1), onReport: () => {}, log: () => {} }),
    /超过增长上限/,
  );
  assert.equal(callbackFinished, true, '必须等待 callback 结束');
  assert.equal(sawAborted, true, '回调必须先收到 abort 信号');
});

test('探测异常：statfs 抛错按 abort 口径处理并传播', async (t) => {
  const { env } = fixture(t);
  const failure = Object.assign(new Error('synthetic probe failure'), { code: 'EBADF' });
  await assert.rejects(
    withPgRunBudget(env, async () => 'ignored', { sampleMs: 10, statfs: scriptedStatfs([100, failure]), countDatabases: DB_COUNT(1), onReport: () => {}, log: () => {} }),
    /资源探测失败.*EBADF/s,
  );
});

test('最后一拍：callback 正常结束后的结束采发现超限也要抛', async (t) => {
  const { env } = fixture(t);
  await assert.rejects(
    // sampleMs 拉大：只有启动采与结束采两拍，第二拍回落到 90GiB
    withPgRunBudget(env, async () => 'quick', { sampleMs: 60_000, statfs: scriptedStatfs([100, 90]), maxGrowthBytes: 4 * GIB, countDatabases: DB_COUNT(1), onReport: () => {}, log: () => {} }),
    /超过增长上限/,
  );
});

test('回调报错：预算未超限也原样传播回调错误，且停表无泄漏', async (t) => {
  const { env } = fixture(t);
  await assert.rejects(
    withPgRunBudget(env, async () => { throw new Error('boom'); }, { sampleMs: 10, statfs: scriptedStatfs([100]), countDatabases: DB_COUNT(1), onReport: () => {}, log: () => {} }),
    /^Error: boom$/,
  );
  const timers = process.getActiveResourcesInfo().filter((name) => name === 'Timeout' || name === 'Interval');
  assert.equal(timers.length, 0, '回调报错路径也不得残留定时器');
});

test('取消后无泄漏：abort 抛出后再跑一轮仍干净，无定时器累积', async (t) => {
  const { env } = fixture(t);
  await assert.rejects(
    withPgRunBudget(env, async (signal) => { await waitUntilAborted(signal); return 'x'; }, { sampleMs: 10, statfs: scriptedStatfs([100, 90]), maxGrowthBytes: 4 * GIB, countDatabases: DB_COUNT(1), onReport: () => {}, log: () => {} }),
    /超过增长上限/,
  );
  const result = await withPgRunBudget(env, async () => 'again', { sampleMs: 10, statfs: scriptedStatfs([100]), countDatabases: DB_COUNT(1), onReport: () => {}, log: () => {} });
  assert.equal(result, 'again');
  const timers = process.getActiveResourcesInfo().filter((name) => name === 'Timeout' || name === 'Interval');
  assert.equal(timers.length, 0, 'abort 后不得残留采样定时器');
});

test('范围守卫：缺 runId、非回环、标记缺失或不匹配一律拒绝', (t) => {
  const bad = fixture(t, { host: '10.0.0.5' });
  assert.throws(() => assertBudgetScope(bad.env), /不是回环地址/);
  const noId = fixture(t, { runId: 'ZZZZ' });
  assert.throws(() => assertBudgetScope(noId.env), /12 位小写 hex/);
  const noMarker = fixture(t, { withMarker: false });
  assert.throws(() => assertBudgetScope(noMarker.env), /缺少本轮归属标记/);
  const other = fixture(t, { markerRunId: '000000000000' }); // 标记是别人的轮次，env 仍是 a1b2c3d4e5f6
  assert.throws(() => assertBudgetScope(other.env), /runId 不匹配/);
  assert.rejects(withPgRunBudget({ EC_TEST_PG_RUN: 'a1b2c3d4e5f6', PGHOST: '127.0.0.1', TMP: 'C:\\nowhere\\tmp' }, async () => 1), /归属标记/);
  assert.ok(!existsSync(path.join(tmpdir(), 'pg-run-budget-probe')), '守卫不得创建任何目录');
});

test('非法阈值拒绝：负数/小数/过小采样间隔', () => {
  assert.throws(() => validateBudgetOptions({ minFreeBytes: -1 }), /minFreeBytes/);
  assert.throws(() => validateBudgetOptions({ maxGrowthBytes: 1.5 }), /maxGrowthBytes/);
  assert.throws(() => validateBudgetOptions({ maxNonSystemDatabases: 0 }), /maxNonSystemDatabases/);
  assert.throws(() => validateBudgetOptions({ sampleMs: 0 }), /sampleMs/);
  assert.doesNotThrow(() => validateBudgetOptions({ minFreeBytes: 1, maxGrowthBytes: 0, maxNonSystemDatabases: 1, sampleMs: 1 }));
});

test('默认预算按 2026-12-16 实测单包峰值定值（387 库 / 4.87GiB 的 2 倍余量）', () => {
  assert.equal(DEFAULTS.maxNonSystemDatabases, 800, '库数默认 800 = 387 库 2 倍余量向上取整');
  assert.equal(DEFAULTS.maxGrowthBytes, 10 * GIB, '增长默认 10GiB = 4.87GiB 2 倍余量向上取整');
});

test('默认不回收：未设置 EC_PG_RECLAIM_INTERVAL_MS 时不建回收器、全程无 psql/删除调用', async (t) => {
  const { env } = fixture(t);
  // 带齐 psql/连接键并备好待删清单：若开关仍默认启用，回收器就会发起真实 psql 探测/删除
  env.PG_PSQL_BIN = path.join(env.TMP, 'missing-psql.exe');
  env.PGPORT = '5432';
  env.PGUSER = 'postgres';
  env.PGPASSWORD = 'not-a-real-password';
  writeFileSync(path.join(env.TMP, 'pc-deferred-drops.txt'), 'ecctlx_pending\n');
  // 开关解析逐态核对：缺省 / 显式 0 / EC_PG_RECLAIM=0 都关闭，显式正整数才启用
  assert.equal(resolveReclaimSwitch({}), null, '缺省必须关闭');
  assert.equal(resolveReclaimSwitch({ EC_PG_RECLAIM_INTERVAL_MS: '0' }), null, '显式 0 不启用');
  assert.equal(resolveReclaimSwitch({ EC_PG_RECLAIM: '0', EC_PG_RECLAIM_INTERVAL_MS: '250' }), null, 'EC_PG_RECLAIM=0 强制关闭');
  assert.deepEqual(resolveReclaimSwitch({ EC_PG_RECLAIM_INTERVAL_MS: '250' }), { intervalMs: 250 }, '显式正整数才启用');
  assert.equal(createBudgetReclaimer(env, { logger: () => {}, warn: () => {} }), null, '缺省不装配回收器');
  const lines = [];
  const result = await withPgRunBudget(env, async () => 'ok', { sampleMs: 10, statfs: scriptedStatfs([100]), countDatabases: DB_COUNT(1), onReport: () => {}, log: (line) => lines.push(line) });
  assert.equal(result, 'ok');
  assert.equal(lines.filter((line) => line.includes('[pg-reclaim]')).length, 0, '全程不得出现回收器日志（不发起 psql/删除）');
});

test('预算观测行：采样器每 EC_PG_BUDGET_LOG_LINE_MS 输出一行、收尾必补一行；=0 时一行不发', async (t) => {
  const { env: fast } = fixture(t);
  fast.EC_PG_BUDGET_LOG_LINE_MS = '20';
  const fastLines = [];
  await withPgRunBudget(fast, async () => { await new Promise((resolve) => setTimeout(resolve, 60)); },
    { sampleMs: 5, statfs: scriptedStatfs([100]), countDatabases: DB_COUNT(3), onReport: () => {}, log: (line) => fastLines.push(line) });
  const budgetLines = fastLines.filter((line) => line.startsWith('[pg-budget]'));
  assert.ok(budgetLines.length >= 2, `周期行 + 收尾行至少 2 行，实际 ${budgetLines.length} 行：${fastLines.join(' | ')}`);
  for (const line of budgetLines) {
    assert.match(line, /^\[pg-budget\] databases=\d+ growthBytes=\d+ reclaimed=0 failed=0$/, '字段必须齐全且回收计数为 0（回收器未启用）');
  }

  const { env: quiet } = fixture(t);
  quiet.EC_PG_BUDGET_LOG_LINE_MS = '0';
  const quietLines = [];
  await withPgRunBudget(quiet, async () => 'x', { sampleMs: 5, statfs: scriptedStatfs([100]), countDatabases: DB_COUNT(1), onReport: () => {}, log: (line) => quietLines.push(line) });
  assert.equal(quietLines.filter((line) => line.startsWith('[pg-budget]')).length, 0, '0=关闭：周期行与收尾行都不发');
});

test('parseSchemaOwnerRows：正常行解析，空行/缺分隔/非整数 pid/多余列等脏行丢弃', () => {
  const stdout = [
    'ecctlx_p_0123456789abcdef01234567|1234',
    '',
    'ecctlx_p_mem_0123456789ab_5678|99999',
    'garbage-no-separator',
    'ecctlx_r_deadbeef_t_users_0123456789|777',
    'name|not-a-pid',
    'name|123|extra',
    'ecctlx_p_0123456789abcdef01234567|0',
  ].join('\n');
  assert.deepEqual(parseSchemaOwnerRows(stdout), [
    { schema: 'ecctlx_p_0123456789abcdef01234567', pid: 1234 },
    { schema: 'ecctlx_p_mem_0123456789ab_5678', pid: 99999 },
    { schema: 'ecctlx_r_deadbeef_t_users_0123456789', pid: 777 },
  ]);
  assert.deepEqual(parseSchemaOwnerRows(''), [], '空输出解析为空列表');
  assert.deepEqual(parseSchemaOwnerRows('\r\n'), [], '只有空行也解析为空列表');
});

test('selectDeadSchemaOwners：用注入的 isLive 只留死属主行', () => {
  const rows = [
    { schema: 'ecctlx_p_0123456789abcdef01234567', pid: 100 },
    { schema: 'ecctlx_p_mem_0123456789ab_5678', pid: 200 },
    { schema: 'ecctlx_r_deadbeef_t_users_0123456789', pid: 300 },
  ];
  assert.deepEqual(selectDeadSchemaOwners(rows, (pid) => pid === 200), [
    { schema: 'ecctlx_p_0123456789abcdef01234567', pid: 100 },
    { schema: 'ecctlx_r_deadbeef_t_users_0123456789', pid: 300 },
  ], '存活属主（pid=200）被滤掉，其余保留');
  assert.deepEqual(selectDeadSchemaOwners(rows, () => true), [], '全部存活时无死属主');
  assert.deepEqual(selectDeadSchemaOwners([], () => false), [], '空登记行为空');
});

const REAP_FIXTURES = [
  { schema: 'ecctlx_p_0123456789abcdef01234567', pid: 4242 },
  { schema: 'ecctlx_p_mem_0123456789ab_5678', pid: 999 },
  { schema: 'ecctlx_r_deadbeef_t_users_0123456789', pid: 7 },
];

test('buildSchemaReapScript：一属主一段独立 DO 块；非法属主跳过、空列表返回 null', () => {
  const owners = [
    ...REAP_FIXTURES,
    { schema: 'ecctlx_p_MEM_0123456789ab_1', pid: 5 }, // 大写不合合同
    { schema: "ecctlx_p_0123456789abcdef01234567'; DROP TABLE t;--", pid: 6 }, // 注入形态不合合同
    { schema: 'ecctlx_r_deadbeef_t_users_0123456789', pid: 0 }, // pid 非正整数
    { schema: 'ecctlx_r_deadbeef_t_users_0123456789', pid: -3 },
    { schema: 'ecctlx_r_deadbeef_t_users_0123456789', pid: 'bogus' },
    { schema: 42, pid: 8 },
  ];
  const script = buildSchemaReapScript(owners);
  const lines = script.split('\n');
  assert.equal(lines[0], "SET lock_timeout = '2s';", '首行会话级 lock_timeout');
  assert.equal(lines.length, 1 + REAP_FIXTURES.length + 1, '只有合同内属主成段，非法名字/非法 pid 全部跳过');
  for (const line of lines.slice(1, -1)) {
    assert.ok(line.startsWith('DO $reap$ BEGIN ') && line.endsWith('END $reap$;'), '每段是独立 DO 块语句');
  }
  assert.ok(!/BEGIN;/.test(script), '不得出现显式事务 BEGIN;');
  assert.ok(!/\bCOMMIT\b/.test(script), '不得出现显式 COMMIT（靠 psql 自动提交）');
  assert.equal(buildSchemaReapScript([]), null, '空数组返回 null');
  assert.equal(buildSchemaReapScript([{ schema: 'ecctlx_p_0123456789abcdef01234567', pid: 0 }]), null, '全非法也返回 null');
  assert.equal(buildSchemaReapScript(), null, '缺参返回 null');
  // 附带核对：schema 回收节拍解析（默认 15s / 显式 0 关闭 / 非法回默认）
  assert.equal(resolveSchemaReapIntervalMs({}), 15000, '缺省 15 秒');
  assert.equal(resolveSchemaReapIntervalMs({ EC_PG_SCHEMA_REAP_INTERVAL_MS: '0' }), 0, '显式 0 关闭');
  assert.equal(resolveSchemaReapIntervalMs({ EC_PG_SCHEMA_REAP_INTERVAL_MS: 'bogus' }), 15000, '非法回默认');
  assert.ok(SCHEMA_NAME_PATTERN instanceof RegExp);
});

test('buildSchemaReapScript：段含咨询锁/条件删除+DROP/解锁，末行 remaining 查询带本批名字', () => {
  const script = buildSchemaReapScript(REAP_FIXTURES);
  const lines = script.split('\n');
  const [first] = REAP_FIXTURES;
  assert.match(lines[1], /pg_advisory_lock\(hashtext\('ec-clinical\/control-store-schema:ecctlx_p_0123456789abcdef01234567'\)\)/, '段内先取会话咨询锁');
  assert.match(lines[1], /DELETE FROM public\.ecctlx_schema_owners WHERE schema_name = 'ecctlx_p_0123456789abcdef01234567' AND pid = 4242;/, '按 schema 名 + pid 条件删登记');
  assert.match(lines[1], /IF FOUND THEN EXECUTE 'DROP SCHEMA IF EXISTS "ecctlx_p_0123456789abcdef01234567" CASCADE'; END IF;/, '删到才 DROP SCHEMA');
  assert.match(lines[1], /pg_advisory_unlock\(hashtext\('ec-clinical\/control-store-schema:ecctlx_p_0123456789abcdef01234567'\)\)/, '段尾解同键咨询锁');
  const last = lines[lines.length - 1];
  assert.match(last, /^SELECT 'remaining:' \|\| count\(\*\) FROM public\.ecctlx_schema_owners WHERE schema_name IN \('ecctlx_p_0123456789abcdef01234567','ecctlx_p_mem_0123456789ab_5678','ecctlx_r_deadbeef_t_users_0123456789'\);$/, '末行 remaining 查询逐个单引号包裹本批 schema 名');
  for (const line of lines) assert.ok(line.endsWith(';'), '每行（含 SET/段/末行）各自以 ; 结尾独立提交');
});

test('buildSchemaReapScript：limit 生效（至多 limit 段，其余截断）', () => {
  const many = Array.from({ length: 5 }, (_, i) => ({ schema: `ecctlx_p_${String(i).padStart(24, '0')}`, pid: 100 + i }));
  const script = buildSchemaReapScript(many, 3);
  assert.equal(script.split('\n').length, 5, '5 个属主 limit 3 只产 3 段（+首行+末行）');
  assert.match(script, /'ecctlx_p_000000000000000000000002'/, '保留前 limit 个属主');
  assert.ok(!script.includes("'ecctlx_p_000000000000000000000003'"), 'limit 外属主不进脚本');
  assert.match(buildSchemaReapScript(REAP_FIXTURES), /schema_name IN \('[^']+',/, '缺省 limit 400 不截断小批量');
});

test('parseSchemaReapRemaining：从 psql 输出取 remaining 计数，解析不到按 0', () => {
  assert.equal(parseSchemaReapRemaining('remaining:7'), 7, '标准末行');
  assert.equal(parseSchemaReapRemaining("SET\nDO $reap$\nremaining:42\n(1 row)"), 42, '带 psql 包裹输出也解析');
  assert.equal(parseSchemaReapRemaining(''), 0, '空输出按 0');
  assert.equal(parseSchemaReapRemaining('remaining:'), 0, '缺数字按 0');
  assert.equal(parseSchemaReapRemaining('no marker here'), 0, '无 remaining 字样按 0');
  assert.equal(parseSchemaReapRemaining(undefined), 0, '非字符串入参按 0');
});

test('resolveSchemaReapDatabase：应用库名优先，PGDATABASE 次之，最后回落管理库', () => {
  assert.equal(resolveSchemaReapDatabase({ PG_TEST_DATABASE: 'ec_clinical_test', PGDATABASE: 'other', PG_TEST_ADMIN_DATABASE: 'postgres' }), 'ec_clinical_test', '有 PG_TEST_DATABASE 取它');
  assert.equal(resolveSchemaReapDatabase({ PGDATABASE: 'ec_clinical_test', PG_TEST_ADMIN_DATABASE: 'postgres' }), 'ec_clinical_test', '只有 PGDATABASE 也取它');
  assert.equal(resolveSchemaReapDatabase({ PG_TEST_ADMIN_DATABASE: 'admin_db' }), 'admin_db', '都没有回落管理库');
  assert.equal(resolveSchemaReapDatabase({}), 'postgres', '连管理库都没配回落默认 postgres');
});

test('splitSchemaReapOwners：N=1/3/4 均分各片互斥、并集等于全集；空输入得 0 片', () => {
  // 并发路数解析顺带核对：缺省 4、整数按 1–8 钳制、非整数回默认
  assert.equal(resolveSchemaReapConcurrency({}), 4, '缺省 4 路');
  assert.equal(resolveSchemaReapConcurrency({ EC_PG_SCHEMA_REAP_CONCURRENCY: '8' }), 8, '显式覆盖生效');
  assert.equal(resolveSchemaReapConcurrency({ EC_PG_SCHEMA_REAP_CONCURRENCY: '99' }), 8, '超出上限钳到 8');
  assert.equal(resolveSchemaReapConcurrency({ EC_PG_SCHEMA_REAP_CONCURRENCY: '0' }), 1, '低于下限钳到 1');
  assert.equal(resolveSchemaReapConcurrency({ EC_PG_SCHEMA_REAP_CONCURRENCY: 'bogus' }), 4, '非整数回默认');
  const items = Array.from({ length: 10 }, (_, i) => ({ schema: `ecctlx_p_${String(i).padStart(24, '0')}`, pid: 100 + i }));
  for (const parts of [1, 3, 4]) {
    const chunks = splitSchemaReapOwners(items, parts);
    assert.equal(chunks.length, Math.min(parts, items.length), `N=${parts} 的片数`);
    assert.deepEqual(chunks.flat(), items, '各片按原序拼接等于全集');
    assert.equal(new Set(chunks.flat()).size, items.length, '各片互斥（无重复元素）');
    const sizes = chunks.map((chunk) => chunk.length);
    assert.ok(Math.max(...sizes) - Math.min(...sizes) <= 1, `N=${parts} 各片大小差不超过 1（${sizes}）`);
  }
  assert.deepEqual(splitSchemaReapOwners([], 4), [], '空输入得 0 片');
  assert.deepEqual(splitSchemaReapOwners(items, 1), [items], 'N=1 时整清单一片');
});

test('resolveSchemaReapNextDelayMs：有积压或失败走 catch-up 快拍，收完回默认间隔', () => {
  // 快拍间隔解析顺带核对：缺省 1000、显式覆盖、非法回默认
  assert.equal(resolveSchemaReapCatchupMs({}), 1000, '缺省 1000ms');
  assert.equal(resolveSchemaReapCatchupMs({ EC_PG_SCHEMA_REAP_CATCHUP_MS: '500' }), 500, '显式覆盖生效');
  assert.equal(resolveSchemaReapCatchupMs({ EC_PG_SCHEMA_REAP_CATCHUP_MS: 'bogus' }), 1000, '非法回默认');
  const opts = { intervalMs: 15000, catchupMs: 1000 };
  assert.equal(resolveSchemaReapNextDelayMs({ dead: 110, submitted: 110, failed: 0 }, opts), 15000, '本拍收完且无失败回默认间隔');
  assert.equal(resolveSchemaReapNextDelayMs({ dead: 500, submitted: 400, failed: 0 }, opts), 1000, 'dead 数超过提交段数即积压，走快拍');
  assert.equal(resolveSchemaReapNextDelayMs({ dead: 110, submitted: 110, failed: 1 }, opts), 1000, 'failed>0 走快拍');
  assert.equal(resolveSchemaReapNextDelayMs({ dead: 0, submitted: 0, failed: 0 }, opts), 15000, '空拍回默认间隔');
});
