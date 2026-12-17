'use strict';
// 纯模拟单测：不连任何真实 PostgreSQL 实例，子进程、端口探测、host lease、实例身份、磁盘余量全部注入假件。
// 覆盖：环境映射纯度与一致性、拒绝 trust 启动、initdb/启动失败清理、停止失败保留现场、返回值透传、
// 启动不自动扫旧、显式 stale-sweep 的删除与保留分支（禁凭 wrapper pid 清理历史）、磁盘余量守卫、
// host lease 取/释时序、未知身份/身份被替换/退出核验未确认一律保留现场、回调 retainLease 保锁保现场（纯模拟）。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { mkdtempSync, rmSync, existsSync, readdirSync, readFileSync, mkdirSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { withIsolatedPg, buildInitdbArgs, assertNoTrustAuth, resolvePgBin, sweepStaleRuns, isCanonicalIsolatedPgBase, defaultIsolatedPgBaseDir, isProcessAlive, assertDiskFree, DISK_FREE_REQUIRED_BYTES, IDENTITY_MARKER_FILE, MARKER_FILE, MARKER_OWNER } = require('./lib/isolated-pg.cjs');
const { buildIsolatedPgEnv, pgUrl, isInheritedMappingKey } = require('./lib/isolated-pg-env.cjs');

function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'isolated-pg-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

/** 假 spawn：initdb 按 exe 名分派，pg_ctl 按子命令分派；带运行状态机模拟 start/stop/status。 */
function fakeSpawn({ initdbFails = false, startFails = false, stopSucceeds = true, statusExit = null, statusSignal = null, statusError = null } = {}) {
  const calls = [];
  const state = { running: false };
  let stopIssued = false; // status 注入只在发过 stop 之后生效，避免污染启动后的健康检查
  return {
    calls,
    state,
    spawn: (file, args) => {
      calls.push([file, args]);
      const exe = path.basename(file);
      const sub = exe === 'pg_ctl' ? args[0] : exe;
      if (sub === 'start') {
        const ok = !startFails;
        state.running = ok;
        return { status: ok ? 0 : 1, stdout: '', stderr: '' };
      }
      if (sub === 'stop') {
        stopIssued = true;
        const ok = stopSucceeds;
        if (ok) state.running = false;
        return { status: ok ? 0 : 1, stdout: '', stderr: '' };
      }
      if (sub === 'initdb') return initdbFails ? { status: 1, stdout: '', stderr: 'initdb: synthetic failure' } : { status: 0, stdout: 'ok', stderr: '' };
      if (sub === 'status') {
        if (stopIssued && (statusExit !== null || statusSignal !== null || statusError !== null)) {
          return { status: statusExit, signal: statusSignal, error: statusError, stdout: '', stderr: '' }; // 注入不确定/异常的 status 结果
        }
        return state.running ? { status: 0, stdout: 'running', stderr: '' } : { status: 3, stdout: 'no server', stderr: '' };
      }
      return { status: 0, stdout: '', stderr: '' };
    },
  };
}

/** 假 host lease：记录 acquire 的 (baseDir, runId) 与调用时 run 目录是否已存在，release 计数、可注失败。 */
function fakeLease({ releaseFails = false } = {}) {
  const events = { acquired: [], released: 0 };
  return {
    events,
    acquireLease: (baseDir, runId) => {
      events.acquired.push({ baseDir, runId, runDirExisted: existsSync(path.join(baseDir, `run-${runId}`)) });
      return { release: () => { events.released += 1; if (releaseFails) throw new Error('synthetic lease release failure'); } };
    },
  };
}

/** 假实例身份依赖：捕获（可注失败/替换身份）、stop 前身份核验、退出核验（可注未确认），全部计数。 */
function fakeIdentityDeps({ captureFails = false, replacedIdentity = null, exitUnconfirmed = false } = {}) {
  const events = { captured: 0, asserted: 0, exited: 0 };
  const identity = { sig: 'round-identity' };
  return {
    identity,
    events,
    captureIdentity: async (args) => {
      events.captured += 1;
      if (captureFails) throw new Error('synthetic capture failure');
      return replacedIdentity ? { ...replacedIdentity } : { ...identity, ...args };
    },
    assertIdentity: (value) => {
      events.asserted += 1;
      if (!value || value.sig !== identity.sig) throw new Error('synthetic identity mismatch');
    },
    assertExited: (value) => {
      events.exited += 1;
      if (exitUnconfirmed) throw new Error('synthetic exit unconfirmed');
      if (!value || value.sig !== identity.sig) throw new Error('synthetic exit identity mismatch');
    },
  };
}

/** 假 statfs：按注入的空余字节数造 {bsize, bavail}，记录调用路径，绝不触碰真实盘。 */
function fakeStatfs({ freeBytes = 20 * 1024 ** 3 } = {}) {
  const calls = [];
  const statfs = (target) => {
    calls.push(target);
    return { bsize: 4096, bavail: Math.floor(freeBytes / 4096) };
  };
  return { calls, statfs };
}

/** 通用注入参数：假工具路径 + 端口/TCP 探测桩 + 假 lease/身份/磁盘余量，保证单测不碰真实 PG。 */
function injectOpts(root, fake, { lease = fakeLease(), identityDeps = fakeIdentityDeps(), disk = fakeStatfs(), log = () => {} } = {}) {
  return {
    baseDir: path.join(root, 'base'),
    spawn: fake.spawn,
    toolsOverride: { initdb: 'initdb', pgCtl: 'pg_ctl', psql: 'psql', binDir: '.' },
    probePort: async () => {},
    probeTcp: async () => {},
    log,
    acquireLease: lease.acquireLease,
    captureIdentity: identityDeps.captureIdentity,
    assertIdentity: identityDeps.assertIdentity,
    assertExited: identityDeps.assertExited,
    statfs: disk.statfs,
  };
}

/** 取本轮留下的 run 目录（全部目录条目），供「保留现场」断言用。 */
function findRunDir(base) {
  return readdirSync(base, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => path.join(base, e.name));
}

test('环境映射：完整新对象、父环境不被改写、键值与连接串一致', () => {
  const parent = {
    PATH: 'C:\\x', DATABASE_URL: 'postgres://shared@old/db', PG_TEST_HOST: 'shared-host',
    KNOWLEDGE_PG_POOL_MAX: '9', MY_PG_POOL_SIZE: '4', OTHER_DB_URL: 'keep-me',
  };
  const snapshot = JSON.stringify(parent);
  const env = buildIsolatedPgEnv(parent, {
    host: '127.0.0.1', port: 23456, user: 'u1', password: 'p1', database: 'd1', adminDatabase: 'postgres',
    tmpDir: 'D:\\tmp\\run', pgBin: 'C:\\pg\\bin', psqlBin: 'C:\\pg\\bin\\psql.exe', runId: 'abc123def456',
  });
  assert.equal(JSON.stringify(parent), snapshot, '父环境绝不能被改写');
  assert.notEqual(env, parent, '必须是新对象');
  for (const key of ['PGHOST', 'PGPORT', 'PGUSER', 'PGPASSWORD', 'PGDATABASE', 'PG_TEST_HOST', 'PG_TEST_PORT', 'PG_TEST_USER', 'PG_TEST_PASSWORD', 'PG_TEST_DATABASE', 'PG_TEST_ADMIN_DATABASE', 'PG_PSQL_BIN', 'EC_CLINICAL_PG_URL', 'KNOWLEDGE_PG_URL', 'DATABASE_URL', 'EC_TEST_PG_RUN', 'TMP', 'TEMP', 'TMPDIR']) {
    assert.ok(key in env, `缺少键 ${key}`);
  }
  assert.equal(env.PGHOST, '127.0.0.1');
  assert.equal(env.PGPORT, '23456');
  assert.equal(env.PGUSER, 'u1');
  assert.equal(env.PGDATABASE, 'd1');
  assert.equal(env.PG_TEST_ADMIN_DATABASE, 'postgres');
  const url = pgUrl({ host: '127.0.0.1', port: 23456, user: 'u1', password: 'p1', database: 'd1' });
  assert.equal(env.EC_CLINICAL_PG_URL, url);
  assert.equal(env.KNOWLEDGE_PG_URL, url);
  assert.equal(env.DATABASE_URL, url);
  assert.match(env.EC_TEST_PG_RUN, /^[0-9a-f]{12}$/);
  for (const key of ['TMP', 'TEMP', 'TMPDIR']) assert.equal(env[key], path.resolve('D:\\tmp\\run'));
  // 继承的测试库映射/池被清掉；与库无关的键保留
  assert.equal(env.PG_TEST_HOST, '127.0.0.1');
  assert.ok(!('KNOWLEDGE_PG_POOL_MAX' in env));
  assert.ok(!('MY_PG_POOL_SIZE' in env));
  assert.equal(env.OTHER_DB_URL, 'keep-me');
  assert.equal(env.PATH, 'C:\\x');
  assert.ok(isInheritedMappingKey('KNOWLEDGE_PG_POOL_MAX') && !isInheritedMappingKey('OTHER_DB_URL'));
});

test('拒绝不安全启动：trust 一律拒绝，SCRAM 参数正常生成', () => {
  assert.throws(() => assertNoTrustAuth(['--auth', 'trust']), /禁止 trust/);
  assert.throws(() => assertNoTrustAuth(['--auth=trust', '-D', 'x']), /禁止 trust/);
  const args = buildInitdbArgs({ dataDir: 'D:\\r\\data', user: 'u', pwfile: 'D:\\r\\pw' });
  assert.ok(args.includes('--auth=scram-sha-256'));
  assert.ok(!args.join(' ').toLowerCase().includes('trust'));
  assert.equal(args[args.indexOf('--pwfile') + 1], 'D:\\r\\pw');
});

test('resolvePgBin 跳过相对路径候选：生产禁止跨 cwd 调用相对 exe', (t) => {
  const root = fixture(t);
  const binDir = path.join(root, 'pgbin');
  mkdirSync(binDir, { recursive: true });
  for (const name of ['initdb.exe', 'pg_ctl.exe', 'psql.exe']) writeFileSync(path.join(binDir, name), '');
  const previousCwd = process.cwd();
  process.chdir(root); // 相对候选相对该 cwd 真实存在：若不按「相对即跳过」就会被经 cwd 命中
  try {
    // 只有相对候选可用时：要么跳过后抛「找不到」，要么兜底到别的绝对候选——绝不许命中相对 pgbin
    let resolved = null;
    try {
      resolved = resolvePgBin({ PATH: `pgbin${path.delimiter}C:\\definitely-missing` });
    } catch {
      resolved = null;
    }
    if (resolved) {
      assert.ok(path.isAbsolute(resolved.binDir), '命中候选必须是绝对路径');
      assert.notEqual(path.resolve(resolved.binDir), path.resolve(root, 'pgbin'), '绝不能经 cwd 命中相对候选 pgbin');
    }
    const viaAbsolute = resolvePgBin({ PATH: `pgbin${path.delimiter}${binDir}` });
    assert.equal(viaAbsolute.binDir, binDir, '绝对路径候选正常解析');
    assert.ok(path.isAbsolute(viaAbsolute.binDir), '解析结果必须是绝对路径');
  } finally {
    process.chdir(previousCwd);
  }
});

test('assertDiskFree：默认 18GiB（minFree 8 + growth 10）放行、显式 growth 24GiB 需 32GiB、不足拒绝、statfs 抛错按不可检查拒绝', () => {
  // 默认阈值 = pg-run-budget DEFAULTS：minFreeBytes 8GiB + maxGrowthBytes 10GiB = 18GiB
  const ok = fakeStatfs({ freeBytes: DISK_FREE_REQUIRED_BYTES });
  assertDiskFree('D:\\ec-isolated-pg', { statfs: ok.statfs });
  assert.deepEqual(ok.calls, ['D:\\ec-isolated-pg']);
  assert.throws(
    () => assertDiskFree('D:\\ec-isolated-pg', { statfs: fakeStatfs({ freeBytes: DISK_FREE_REQUIRED_BYTES - 1 }).statfs }),
    /磁盘余量不足.*至少需要 18\.00GiB（minFree 8\.00GiB \+ growth 10\.00GiB）/s,
  );
  // 整轮门禁口径：显式传 maxGrowthBytes=24GiB → required = 8+24 = 32GiB
  const growth = 24 * 1024 ** 3;
  assertDiskFree('D:\\ec-isolated-pg', { statfs: fakeStatfs({ freeBytes: 8 * 1024 ** 3 + growth }).statfs, maxGrowthBytes: growth });
  assert.throws(
    () => assertDiskFree('D:\\ec-isolated-pg', { statfs: fakeStatfs({ freeBytes: 8 * 1024 ** 3 + growth - 1 }).statfs, maxGrowthBytes: growth }),
    /磁盘余量不足.*至少需要 32\.00GiB（minFree 8\.00GiB \+ growth 24\.00GiB）/s,
  );
  assert.throws(
    () => assertDiskFree('D:\\ec-isolated-pg', { statfs: () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); } }),
    /无法检查磁盘余量.*EACCES/s,
  );
});

test('建 run 前磁盘余量不足：拒绝创建，不取 lease、不跑任何 PG 命令、不建本轮目录', async (t) => {
  const root = fixture(t);
  const fake = fakeSpawn();
  const lease = fakeLease();
  const disk = fakeStatfs({ freeBytes: DISK_FREE_REQUIRED_BYTES - 1 });
  await assert.rejects(
    withIsolatedPg(root, async () => 'done', injectOpts(root, fake, { lease, disk })),
    /磁盘余量不足/,
  );
  assert.deepEqual(lease.events.acquired, [], '磁盘不足不得取 lease');
  assert.deepEqual(fake.calls, [], '磁盘不足不得跑任何 PG 命令');
  assert.equal(existsSync(path.join(root, 'base')), true); // 基目录允许建
  assert.equal(findRunDir(path.join(root, 'base')).length, 0, '磁盘不足不得建本轮 run 目录');
});

test('withIsolatedPg 透传 maxGrowthBytes：整轮口径 maxGrowthBytes=24GiB 时预检需 8+24=32GiB，默认无需 18GiB', async (t) => {
  const root = fixture(t);
  const growth = 24 * 1024 ** 3;
  // 32GiB 差 1 字节：显式 growth=24GiB 必须拒绝（证明选项已透传到预检）
  {
    const fake = fakeSpawn();
    const lease = fakeLease();
    const disk = fakeStatfs({ freeBytes: 8 * 1024 ** 3 + growth - 1 });
    await assert.rejects(
      withIsolatedPg(root, async () => 'done', { ...injectOpts(root, fake, { lease, disk }), maxGrowthBytes: growth }),
      /至少需要 32\.00GiB（minFree 8\.00GiB \+ growth 24\.00GiB）/,
    );
    assert.deepEqual(fake.calls, [], '整轮口径磁盘不足不得跑任何 PG 命令');
  }
  // 恰好 32GiB：显式 growth=24GiB 放行
  {
    const fake = fakeSpawn();
    const lease = fakeLease();
    const disk = fakeStatfs({ freeBytes: 8 * 1024 ** 3 + growth });
    const returned = await withIsolatedPg(root, async () => 'done', { ...injectOpts(root, fake, { lease, disk }), maxGrowthBytes: growth });
    assert.equal(returned, 'done', '整轮口径 32GiB 恰好放行');
  }
  // 默认（不传选项）18GiB 恰好放行、18GiB-1 拒绝
  {
    const fake = fakeSpawn();
    const disk = fakeStatfs({ freeBytes: DISK_FREE_REQUIRED_BYTES });
    const returned = await withIsolatedPg(root, async () => 'done', injectOpts(root, fake, { disk }));
    assert.equal(returned, 'done', '默认 18GiB 放行');
    const tight = fakeStatfs({ freeBytes: DISK_FREE_REQUIRED_BYTES - 1 });
    await assert.rejects(
      withIsolatedPg(root, async () => 'done', injectOpts(root, fake, { disk: tight })),
      /至少需要 18\.00GiB/,
    );
  }
});

test('host lease：本轮 run 目录创建前 acquire(baseDir, runId)，身份目录确认清除后恰好 release 一次', async (t) => {
  const root = fixture(t);
  const fake = fakeSpawn();
  const lease = fakeLease();
  const logs = [];
  let envRun = '';
  const returned = await withIsolatedPg(root, async (env) => { envRun = env.EC_TEST_PG_RUN; return 'ok'; }, injectOpts(root, fake, { lease, log: (line) => logs.push(line) }));
  assert.equal(returned, 'ok');
  assert.equal(lease.events.acquired.length, 1, '恰 acquire 一次');
  assert.equal(lease.events.acquired[0].baseDir, path.join(root, 'base'));
  assert.equal(lease.events.acquired[0].runId, envRun, 'lease runId 与本轮 runId 一致');
  assert.equal(lease.events.acquired[0].runDirExisted, false, 'acquire 必须发生在本轮 run 目录创建之前');
  assert.equal(lease.events.released, 1, '身份目录确认清除后恰好 release 一次');
  assert.ok(logs.some((line) => line.includes('host lease released')), `应写释放成功日志，实际：${logs.join(' | ')}`);
  assert.ok(logs.some((line) => line.includes('cleanup outcome=removed')));
  assert.equal(readdirSync(path.join(root, 'base')).length, 0, '本轮 run 目录已删');
});

test('host lease 释放失败：目录已清除但 outcome 记 kept-lease 并上抛，绝不记 removed', async (t) => {
  const root = fixture(t);
  const logs = [];
  const fake = fakeSpawn();
  const lease = fakeLease({ releaseFails: true });
  await assert.rejects(
    withIsolatedPg(root, async () => 'done', injectOpts(root, fake, { lease, log: (line) => logs.push(line) })),
    /host lease 释放失败/,
  );
  assert.ok(logs.some((line) => line.includes('cleanup outcome=kept-lease')), `解锁失败必须记 kept-lease，实际：${logs.join(' | ')}`);
  assert.ok(!logs.some((line) => line.includes('outcome=removed')), '解锁失败绝不记 removed');
  assert.ok(!logs.some((line) => line.includes('host lease released')), '解锁失败不得写释放成功日志');
  assert.equal(readdirSync(path.join(root, 'base')).length, 0, '本轮身份目录已确认清除');
});

test('生产基目录固定为项目盘根\\ec-isolated-pg（D 盘非链接、非临时目录）', (t) => {
  assert.equal(defaultIsolatedPgBaseDir('D:\\project\\company\\ec-clinical-dsh'), 'D:\\ec-isolated-pg');
  assert.equal(defaultIsolatedPgBaseDir('D:\\elsewhere\\nested'), 'D:\\ec-isolated-pg');
  assert.equal(isCanonicalIsolatedPgBase(defaultIsolatedPgBaseDir('D:\\project\\company\\ec-clinical-dsh')), true, '生产默认基目录必须通过规范守卫');
});

test('pg_ctl start spawn 抛异常（身份捕获前）：保留现场与锁，不盲发 stop', async (t) => {
  const root = fixture(t);
  const fake = fakeSpawn();
  const lease = fakeLease();
  const spawnFn = (file, args) => {
    if (path.basename(file) === 'pg_ctl' && args[0] === 'start') throw new Error('synthetic start spawn crash');
    return fake.spawn(file, args);
  };
  await assert.rejects(
    withIsolatedPg(root, async () => 'done', { ...injectOpts(root, fake, { lease }), spawn: spawnFn }),
    /synthetic start spawn crash/,
  );
  const runDirs = findRunDir(path.join(root, 'base'));
  assert.equal(runDirs.length, 1, 'start 已尝试且无已核实退出证据：现场必须保留');
  assert.ok(existsSync(runDirs[0]), '无退出证据不得删除目录');
  assert.ok(!fake.calls.some(([, args]) => args[0] === 'stop'), '未确认运行前不得盲发 stop');
  assert.equal(lease.events.released, 0, '现场保留时 lease 不得释放');
});

test('initdb 失败：回调不执行、本轮目录被清掉、错误带排查线索', async (t) => {
  const root = fixture(t);
  const fake = fakeSpawn({ initdbFails: true });
  await assert.rejects(
    withIsolatedPg(root, async () => assert.fail('不应执行回调'), injectOpts(root, fake)),
    /initdb 失败.*synthetic failure/s,
  );
  assert.equal(existsSync(path.join(root, 'base')), true); // 基目录保留（空）
  assert.deepEqual(readdirSync(path.join(root, 'base')), [], '本轮 run 目录应已删除');
  assert.ok(fake.calls.some(([file]) => path.basename(file) === 'initdb'));
});

test('initdb spawn 抛异常：错误原样上抛、pwfile 已立即清除、本轮目录已删', async (t) => {
  const root = fixture(t);
  const fake = fakeSpawn();
  let seenPwfile = '';
  const spawnFn = (file, args) => {
    if (path.basename(file) === 'initdb') {
      seenPwfile = args[args.indexOf('--pwfile') + 1];
      throw new Error('synthetic initdb spawn crash');
    }
    return fake.spawn(file, args);
  };
  await assert.rejects(
    withIsolatedPg(root, async () => 'done', { ...injectOpts(root, fake), spawn: spawnFn }),
    /synthetic initdb spawn crash/,
  );
  assert.ok(seenPwfile, 'initdb 参数带本轮 pwfile');
  assert.ok(!existsSync(seenPwfile), 'spawn 抛异常分支 pwfile 也已立即清除');
  assert.deepEqual(readdirSync(path.join(root, 'base')), [], 'initdb 失败（异常）本轮目录应已删除');
});

test('启动失败：走完整停止流程并清掉本轮目录', async (t) => {
  const root = fixture(t);
  const fake = fakeSpawn({ startFails: true });
  await assert.rejects(
    withIsolatedPg(root, async () => assert.fail('不应执行回调'), injectOpts(root, fake)),
    /pg_ctl 启动失败/,
  );
  assert.ok(!existsSync(path.join(root, 'base')) || readdirSync(path.join(root, 'base')).length === 0, '启动失败后本轮目录应已删除');
  assert.ok(fake.calls.some(([, args]) => args[0] === 'stop'), '失败路径也应尝试停止');
});

test('启动后即使失败也写实例身份标记：内容与捕获身份一致，成功清理后随目录删除', async (t) => {
  const root = fixture(t);
  const fake = fakeSpawn();
  const identityDeps = fakeIdentityDeps();
  let markerInCallback = null;
  await withIsolatedPg(root, async () => {
    const runDirs = findRunDir(path.join(root, 'base'));
    markerInCallback = JSON.parse(readFileSync(path.join(runDirs[0], IDENTITY_MARKER_FILE), 'utf8'));
    return 'done';
  }, injectOpts(root, fake, { identityDeps }));
  assert.equal(identityDeps.events.captured, 1, '启动后恰好捕获一次身份');
  assert.equal(markerInCallback.sig, identityDeps.identity.sig, '身份标记内容与捕获身份一致');
  assert.ok(Number.isFinite(markerInCallback.startedAfter), '身份捕获带 startedAfter');
  assert.equal(readdirSync(path.join(root, 'base')).length, 0, '成功清理后身份标记随本轮目录删除');
});

test('停止失败：status 仍 0 视为未停止，保留现场并传播失败；删除函数不外露、lease 不释放', async (t) => {
  const root = fixture(t);
  const fake = fakeSpawn({ stopSucceeds: false }); // stop 失败 → status 仍 0（运行中）
  const lease = fakeLease();
  let keptDir = '';
  await assert.rejects(
    withIsolatedPg(root, async () => 'done', injectOpts(root, fake, { lease })),
    (error) => {
      keptDir = error.message;
      return /无法确认隔离实例已停止/.test(error.message);
    },
  );
  assert.match(keptDir, /保留现场供排查/);
  const runDirs = findRunDir(path.join(root, 'base'));
  assert.equal(runDirs.length, 1);
  assert.ok(existsSync(runDirs[0]), '未确认停止不得删除目录');
  assert.equal(lease.events.released, 0, '现场保留时 lease 不得释放');
  assert.equal(require('./lib/isolated-pg.cjs').removeOwnedDir, undefined, '不得暴露任意路径删除入口');
  assert.equal(MARKER_OWNER, 'scripts/lib/isolated-pg.cjs');
});

test('status 不确定（1/2/4/null+signal/null+error/spawn 异常）一律保留现场并传播失败', async (t) => {
  const cases = [
    { name: 'exit1', statusExit: 1 },
    { name: 'exit2', statusExit: 2 },
    { name: 'exit4', statusExit: 4 },
    { name: 'null+signal', statusExit: null, statusSignal: 'SIGTERM' },
    { name: 'null+error', statusExit: null, statusError: { code: 'ETIMEDOUT' } },
    { name: 'spawn 抛异常', spawnCrash: true },
  ];
  for (const testCase of cases) {
    const root = fixture(t);
    const fake = fakeSpawn(testCase);
    let spawnFn = fake.spawn;
    if (testCase.spawnCrash) {
      spawnFn = (file, args) => {
        if (path.basename(file) === 'pg_ctl' && args[0] === 'status') throw new Error('synthetic spawn crash');
        return fake.spawn(file, args);
      };
    }
    const opts = { ...injectOpts(root, fake), spawn: spawnFn };
    const expected = testCase.spawnCrash ? /synthetic spawn crash/ : /无法确认隔离实例已停止.*保留现场供排查/s;
    await assert.rejects(withIsolatedPg(root, async () => 'done', opts), expected, `用例 ${testCase.name}`);
    const runDirs = findRunDir(path.join(root, 'base'));
    assert.equal(runDirs.length, 1, `用例 ${testCase.name}：现场必须保留`);
    assert.ok(existsSync(runDirs[0]), `用例 ${testCase.name}：目录不得删除`);
  }
});

test('status 明确 3：正常停止并清掉本轮目录；并行兄弟目录与预存父目录原样保留', async (t) => {
  const root = fixture(t);
  const base = path.join(root, 'base');
  const { mkdirSync, writeFileSync } = require('node:fs');
  mkdirSync(path.join(base, 'sibling-run'), { recursive: true }); // 模拟并行兄弟轮次
  writeFileSync(path.join(base, 'keep.txt'), 'pre-existing'); // 预存父目录内容
  writeFileSync(path.join(base, 'sibling-run', 'other.txt'), 'sibling');
  const fake = fakeSpawn({ statusExit: 3 }); // stop 后 status 明确 3
  const returned = await withIsolatedPg(root, async () => 'done', injectOpts(root, fake));
  assert.equal(returned, 'done');
  assert.deepEqual(readdirSync(base, { withFileTypes: true }).map((e) => e.name).sort(), ['keep.txt', 'sibling-run'], '父目录与兄弟轮次不得被移除或改动');
});

test('正常路径：env 交付回调、返回值原样透传、目录清理无残留', async (t) => {
  const root = fixture(t);
  const fake = fakeSpawn();
  const seen = {};
  const returned = await withIsolatedPg(root, async (env) => {
    seen.host = env.PGHOST;
    seen.run = env.EC_TEST_PG_RUN;
    seen.passwordShape = typeof env.PGPASSWORD === 'string' && env.PGPASSWORD.length >= 16;
    return { value: 42 };
  }, injectOpts(root, fake));
  assert.deepEqual(returned, { value: 42 }, 'callback 返回值必须原样透传');
  assert.equal(seen.host, '127.0.0.1');
  assert.match(seen.run, /^[0-9a-f]{12}$/);
  assert.ok(seen.passwordShape);
  assert.ok(existsSync(path.join(root, 'base')) && readdirSync(path.join(root, 'base')).length === 0, '本轮 run 目录已删、父目录保留');
  assert.ok(fake.calls.some(([, args]) => args[0] === 'stop' && args.includes('-w')));
});

/** 从假 spawn 的调用记录里取本轮 pwfile 路径（initdb 调用的 --pwfile 之后那一个参数）。 */
function pwfileOf(fake) {
  const call = fake.calls.find(([file]) => path.basename(file) === 'initdb');
  return call[1][call[1].indexOf('--pwfile') + 1];
}

test('停止失败保留现场时 pwfile 已被删除，并写 kept 类 cleanup outcome', async (t) => {
  const root = fixture(t);
  const logs = [];
  const fake = fakeSpawn({ stopSucceeds: false }); // stop 失败 → status 仍 0（无法确认停止）
  await assert.rejects(
    withIsolatedPg(root, async () => 'done', { ...injectOpts(root, fake), log: (line) => logs.push(line) }),
    /无法确认隔离实例已停止/,
  );
  const pwfile = pwfileOf(fake);
  assert.ok(!existsSync(pwfile), '异常分支也不得泄漏口令文件');
  const runDirs = findRunDir(path.join(root, 'base'));
  assert.equal(runDirs.length, 1);
  assert.ok(existsSync(runDirs[0]), '未确认停止保留现场');
  assert.equal(existsSync(path.join(runDirs[0], MARKER_FILE)), true, '现场保留归属标记');
  assert.ok(logs.some((line) => line.includes('cleanup outcome=kept')), `应写保留类 outcome，实际：${logs.join(' | ')}`);
  assert.ok(!logs.some((line) => line.includes('stale-sweep')), '启动路径不得自动扫描历史目录');
});

test('正常收尾写 outcome=removed，pwfile 随目录整体删除无残留', async (t) => {
  const root = fixture(t);
  const logs = [];
  const fake = fakeSpawn(); // stop 成功、status 明确 3
  await withIsolatedPg(root, async () => 'done', { ...injectOpts(root, fake), log: (line) => logs.push(line) });
  assert.ok(!existsSync(pwfileOf(fake)), 'pwfile 不得残留');
  assert.equal(readdirSync(path.join(root, 'base')).length, 0, '本轮目录已整体删除');
  assert.ok(logs.some((line) => line.includes('cleanup outcome=removed')), `应写 removed outcome，实际：${logs.join(' | ')}`);
});

test('initdb 失败分支同样经 shutdown 收尾：outcome 行照写、无 pwfile 残留', async (t) => {
  const root = fixture(t);
  const logs = [];
  const fake = fakeSpawn({ initdbFails: true });
  await assert.rejects(
    withIsolatedPg(root, async () => assert.fail('不应执行回调'), { ...injectOpts(root, fake), log: (line) => logs.push(line) }),
    /initdb 失败/,
  );
  assert.ok(!existsSync(pwfileOf(fake)), 'initdb 失败分支不得泄漏口令文件');
  assert.deepEqual(readdirSync(path.join(root, 'base')), [], '本轮 run 目录应已删除');
  assert.ok(logs.some((line) => line.includes('cleanup outcome=removed')));
});

test('未知身份（捕获失败）：拒绝停止、保留现场与锁，无身份标记文件', async (t) => {
  const root = fixture(t);
  const fake = fakeSpawn();
  const lease = fakeLease();
  const identityDeps = fakeIdentityDeps({ captureFails: true });
  await assert.rejects(
    withIsolatedPg(root, async () => 'done', injectOpts(root, fake, { lease, identityDeps })),
    /实例身份未知.*保留现场供排查/s,
  );
  const runDirs = findRunDir(path.join(root, 'base'));
  assert.equal(runDirs.length, 1);
  assert.ok(existsSync(path.join(runDirs[0], MARKER_FILE)), '归属标记仍在');
  assert.ok(!existsSync(path.join(runDirs[0], IDENTITY_MARKER_FILE)), '未知身份不得写身份标记');
  assert.equal(lease.events.released, 0, '现场保留时 lease 不得释放');
});

test('身份被替换（stop 前核验失败）：拒绝停止、保留现场与锁', async (t) => {
  const root = fixture(t);
  const fake = fakeSpawn();
  const lease = fakeLease();
  const identityDeps = fakeIdentityDeps({ replacedIdentity: { sig: 'replaced-by-someone-else' } });
  await assert.rejects(
    withIsolatedPg(root, async () => 'done', injectOpts(root, fake, { lease, identityDeps })),
    /停止前身份核验失败.*保留现场供排查/s,
  );
  const runDirs = findRunDir(path.join(root, 'base'));
  assert.equal(runDirs.length, 1);
  assert.ok(existsSync(runDirs[0]), '身份不符不得删除目录');
  assert.equal(lease.events.released, 0, '现场保留时 lease 不得释放');
});

test('status=3 但退出核验未确认：已尝试停止、保留现场与锁', async (t) => {
  const root = fixture(t);
  const fake = fakeSpawn({ statusExit: 3 }); // stop 后 status 明确 3，但退出核验被注失败
  const lease = fakeLease();
  const identityDeps = fakeIdentityDeps({ exitUnconfirmed: true });
  await assert.rejects(
    withIsolatedPg(root, async () => 'done', injectOpts(root, fake, { lease, identityDeps })),
    /无法确认本轮 postgres 已退出.*保留现场供排查/s,
  );
  assert.ok(fake.calls.some(([, args]) => args[0] === 'stop'), 'stop 已尝试');
  const runDirs = findRunDir(path.join(root, 'base'));
  assert.equal(runDirs.length, 1);
  assert.ok(existsSync(runDirs[0]), '退出未确认不得删除目录');
  assert.equal(lease.events.released, 0, '现场保留时 lease 不得释放');
});

test('回调期间收到 SIGINT/exit：不发起任何 PG 命令、不删除/不解锁，只记原因', async (t) => {
  const root = fixture(t);
  const fake = fakeSpawn();
  const lease = fakeLease();
  const logs = [];
  const exits = [];
  const callsDeltaAtSignal = [];
  let releasedAtSignal = -1;
  let exitCodeAtSignal = -1;
  const returned = await withIsolatedPg(root, async () => {
    const before = fake.calls.length;
    process.emit('SIGINT', 'SIGINT'); // 回调在途收到信号（带信号名，模拟真实信号分发）：处理器必须只保留锁与现场
    exitCodeAtSignal = process.exitCode;
    process.emit('exit', 0); // exit 兜底在已标保留后同样不得清理/释放
    releasedAtSignal = lease.events.released;
    callsDeltaAtSignal.push(fake.calls.length - before);
    process.exitCode = 0; // 还原测试进程退出码，不向测试运行器泄漏
    return 'done';
  }, { ...injectOpts(root, fake, { lease, log: (line) => logs.push(line) }), exit: (code) => exits.push(code) });
  assert.deepEqual(callsDeltaAtSignal, [0], '回调在途时信号处理器不得发起任何 PG 命令');
  assert.equal(returned, 'done', '注入假 exit 不终止进程，回调照常完成');
  assert.deepEqual(exits, [130], 'SIGINT 分支仍按约定退出码退出');
  assert.equal(exitCodeAtSignal, 1, '保留分支应置非 0 退出码并记录原因');
  assert.equal(releasedAtSignal, 0, 'exit 兜底不得在 signal 已标保留后再次释放');
  assert.ok(logs.some((line) => line.includes('回调未结束，只保留锁与现场')), `应记录保留原因，实际：${logs.join(' | ')}`);
  assert.ok(logs.some((line) => line.includes('cleanup outcome=removed')), '回调正常结束后照常确认清理并解锁');
  assert.equal(lease.events.released, 1, '回调正常结束后才释放 lease');
});

test('生产路径（真实 spawn）拒绝非固定基目录，显式假 spawn 才允许自定义测试 base', async (t) => {
  const root = fixture(t);
  const fake = fakeSpawn();
  const { spawnSync } = require('node:child_process');
  await assert.rejects(
    withIsolatedPg(root, async () => 'done', { ...injectOpts(root, fake), spawn: spawnSync }),
    /生产路径基目录固定/,
  );
  assert.equal(existsSync(path.join(root, 'base')), false, '拒绝必须发生在建任何目录之前');
  const returned = await withIsolatedPg(root, async () => 'ok', injectOpts(root, fake)); // 假 spawn + 测试 base：放行
  assert.equal(returned, 'ok');
});

test('回调抛 retainLease===true：不停实例、保留现场与锁，原样向上抛', async (t) => {  const root = fixture(t);
  const fake = fakeSpawn();
  const lease = fakeLease();
  const ownedError = Object.assign(new Error('owned command failed'), { retainLease: true });
  await assert.rejects(
    withIsolatedPg(root, async () => { throw ownedError; }, injectOpts(root, fake, { lease })),
    (error) => error === ownedError,
  );
  assert.equal(fake.state.running, true, '实例不得被停止');
  assert.ok(!fake.calls.some(([, args]) => args[0] === 'stop'), '不得尝试 stop');
  const runDirs = findRunDir(path.join(root, 'base'));
  assert.equal(runDirs.length, 1);
  assert.ok(existsSync(runDirs[0]), '现场保留');
  assert.equal(lease.events.released, 0, '锁不得释放');
});

test('连接发现类继承键（PGHOSTADDR/PGSERVICE*/PGPASSFILE/PGSSL*，大小写兼容）一并清除', () => {
  for (const key of ['PGHOSTADDR', 'PGSERVICE', 'PGSERVICEFILE', 'PGPASSFILE', 'PGSSLMODE', 'PGSSLROOTCERT', 'pgservice', 'pgservicefile', 'pgpassfile', 'pgsslkey']) {
    assert.ok(isInheritedMappingKey(key), `${key} 必须清除`);
  }
  const env = buildIsolatedPgEnv({
    PGHOST: '10.0.0.9', PGHOSTADDR: '10.0.0.9', PGSERVICE: 'shared-svc', pgservicefile: 'C:\\x\\pg.conf',
    PGPASSFILE: 'C:\\x\\pgpass', PGSSLMODE: 'require', PGSSLROOTCERT: 'C:\\x\\ca.pem',
  }, { host: '127.0.0.1', port: 23456, user: 'u', password: 'p', database: 'd', tmpDir: 'D:\\t', pgBin: '', psqlBin: 'psql', runId: 'abc123def456' });
  for (const key of ['PGHOSTADDR', 'PGSERVICE', 'pgservicefile', 'PGPASSFILE', 'PGSSLMODE', 'PGSSLROOTCERT']) {
    assert.ok(!(key in env), `${key} 不得漏进隔离环境`);
  }
  assert.equal(env.PGHOST, '127.0.0.1', '只认本轮隔离主机');
});

test('基目录守卫只认盘根下的 ec-isolated-pg', () => {
  assert.equal(isCanonicalIsolatedPgBase('D:\\ec-isolated-pg'), true);
  assert.equal(isCanonicalIsolatedPgBase('C:\\ec-isolated-pg'), true);
  assert.equal(isCanonicalIsolatedPgBase(path.join(tmpdir(), 'ec-isolated-pg')), false, '临时目录不算规范基目录');
  assert.equal(isCanonicalIsolatedPgBase('D:\\ec-isolated-pg\\nested'), false);
  assert.equal(isCanonicalIsolatedPgBase('D:\\elsewhere'), false);
});

test('启动不自动扫旧：过期历史 run 目录与兄弟轮次原样保留，全程无 stale-sweep 日志', async (t) => {
  const root = fixture(t);
  const base = path.join(root, 'base');
  const historical = path.join(base, 'run-0123456789ab');
  mkdirSync(historical, { recursive: true });
  // 样本满足显式 sweep 的全部删除条件（归属印证、已过期、身份确认退出）：若启动仍自动 sweep 就会被
  // 删掉，原样保留即证明启动路径根本不扫
  writeFileSync(path.join(historical, MARKER_FILE), `${JSON.stringify({ owner: MARKER_OWNER, runId: '0123456789ab', createdAt: '2020-01-01T00:00:00.000Z', pid: 424242 })}\n`);
  writeFileSync(path.join(historical, IDENTITY_MARKER_FILE), `${JSON.stringify({ exited: true })}\n`);
  mkdirSync(path.join(base, 'sibling-run'), { recursive: true }); // 并行兄弟轮次
  const logs = [];
  const fake = fakeSpawn();
  const returned = await withIsolatedPg(root, async () => 'done', { ...injectOpts(root, fake), log: (line) => logs.push(line) });
  assert.equal(returned, 'done');
  assert.ok(existsSync(path.join(historical, MARKER_FILE)), '过期历史 run 目录不得被启动流程触碰');
  assert.ok(existsSync(path.join(base, 'sibling-run')), '兄弟轮次目录不得被启动流程触碰');
  assert.ok(!logs.some((line) => line.includes('stale-sweep')), '启动路径不得写 stale-sweep 日志');
  assert.deepEqual(readdirSync(base, { withFileTypes: true }).map((e) => e.name).sort(), ['run-0123456789ab', 'sibling-run'], '仅本轮自建目录被清理');
});

test('本轮目录名 = runId = env.EC_TEST_PG_RUN = 标记 runId：12hex 排他创建，现场保留时可四向核对', async (t) => {
  const root = fixture(t);
  const fake = fakeSpawn({ stopSucceeds: false }); // 停止失败保留现场，目录名与标记可核对
  let envRun = '';
  await assert.rejects(
    withIsolatedPg(root, async (env) => { envRun = env.EC_TEST_PG_RUN; return 'done'; }, injectOpts(root, fake)),
    /无法确认隔离实例已停止/,
  );
  const runDirs = findRunDir(path.join(root, 'base'));
  assert.equal(runDirs.length, 1);
  const dirName = path.basename(runDirs[0]);
  assert.match(dirName, /^run-[0-9a-f]{12}$/, '真实目录名必须是 run-<12hex>（与 RUN_DIR_PATTERN 守卫一致）');
  const marker = JSON.parse(readFileSync(path.join(runDirs[0], MARKER_FILE), 'utf8'));
  assert.equal(dirName, `run-${marker.runId}`, '目录名与标记 runId 一致');
  assert.equal(marker.runId, envRun, '标记 runId 与 env.EC_TEST_PG_RUN 一致');
  assert.equal(marker.owner, MARKER_OWNER, '归属标记 owner 不变');
  assert.equal(marker.pid, process.pid, '归属标记仍带本轮 pid（仅作取证）');
});

test('stale-sweep 只删名字/标记/runId 印证且过期且身份确认退出的 run 目录，其余逐条拒绝', (t) => {
  const base = fixture(t); // 作 sweep 根（守卫注入放行）
  const mk = (name, marker, identityMarker) => {
    mkdirSync(path.join(base, name), { recursive: true });
    if (marker !== undefined) writeFileSync(path.join(base, name, MARKER_FILE), `${JSON.stringify(marker)}\n`);
    if (identityMarker !== undefined) writeFileSync(path.join(base, name, IDENTITY_MARKER_FILE), `${JSON.stringify(identityMarker)}\n`);
  };
  mk('run-aaaaaaaaaaaa', { owner: MARKER_OWNER, runId: 'aaaaaaaaaaaa', createdAt: '2026-12-01T00:00:00.000Z', pid: 424242 }, { round: 'aaaaaaaaaaaa', exited: true }); // 过期印证且身份确认退出 → 删
  mk('run-bbbbbbbbbbbb', { owner: 'someone-else', runId: 'bbbbbbbbbbbb', createdAt: '2026-12-01T00:00:00.000Z' }, { exited: true }); // owner 不符 → 拒
  mk('run-cccccccccccc', { owner: MARKER_OWNER, runId: 'dddddddddddd', createdAt: '2026-12-01T00:00:00.000Z' }); // runId 不符 → 拒
  mk('run-eeeeeeeeeeee', { owner: MARKER_OWNER, runId: 'eeeeeeeeeeee', createdAt: '2026-12-14T23:00:00.000Z' }); // 未过期 → 保留
  mk('run-ffffffffffff'); // 无标记 → 拒
  mk('run-0123456789ab', { owner: MARKER_OWNER, runId: '0123456789ab', createdAt: 'not-a-date' }); // 时间不可解析 → 拒
  mk('not-a-run', { owner: MARKER_OWNER, runId: '0123456789ab', createdAt: '2026-12-01T00:00:00.000Z' }); // 命名不符 → 根本不看
  const summary = sweepStaleRuns(base, {
    now: Date.parse('2026-12-15T00:00:00.000Z'),
    isCanonicalBase: () => true,
    assertRunExited: (identity) => { if (identity.exited !== true) throw new Error(`未确认退出：${identity.exited}`); },
  });
  assert.deepEqual(summary.swept, ['run-aaaaaaaaaaaa']);
  assert.equal(summary.kept, 1);
  assert.deepEqual(summary.refused.map((entry) => entry.name).sort(), ['run-0123456789ab', 'run-bbbbbbbbbbbb', 'run-cccccccccccc', 'run-ffffffffffff']);
  assert.equal(existsSync(path.join(base, 'run-aaaaaaaaaaaa')), false, '过期且印证且身份确认退出的 run 目录被删除');
  for (const name of ['run-bbbbbbbbbbbb', 'run-cccccccccccc', 'run-eeeeeeeeeeee', 'run-ffffffffffff', 'not-a-run']) {
    assert.ok(existsSync(path.join(base, name)), `${name} 不得被 sweep 删除`);
  }
});

test('默认守卫拒绝非法 stale 根：临时目录即使有完整过期标记也不删', (t) => {
  const base = fixture(t);
  mkdirSync(path.join(base, 'run-aaaaaaaaaaaa'), { recursive: true });
  writeFileSync(path.join(base, 'run-aaaaaaaaaaaa', MARKER_FILE), `${JSON.stringify({ owner: MARKER_OWNER, runId: 'aaaaaaaaaaaa', createdAt: '2020-01-01T00:00:00.000Z' })}\n`);
  const summary = sweepStaleRuns(base); // 缺省守卫：临时目录必须被拒
  assert.equal(summary.swept.length, 0);
  assert.equal(summary.refused.length, 1);
  assert.match(summary.refused[0].reason, /非法 stale 根/);
  assert.ok(existsSync(path.join(base, 'run-aaaaaaaaaaaa')), '守卫拒绝时一个字节都不许动');
});

test('stale-sweep 禁凭 wrapper pid 清理历史：身份缺失/未退出/无法确认一律保留，身份确认退出才删', (t) => {
  const base = fixture(t);
  const mk = (name, marker, identityMarker) => {
    mkdirSync(path.join(base, name), { recursive: true });
    if (marker !== undefined) writeFileSync(path.join(base, name, MARKER_FILE), `${JSON.stringify(marker)}\n`);
    if (identityMarker !== undefined) writeFileSync(path.join(base, name, IDENTITY_MARKER_FILE), `${JSON.stringify(identityMarker)}\n`);
  };
  const expiredOwner = (runId, pid) => ({ owner: MARKER_OWNER, runId, createdAt: '2026-12-01T00:00:00.000Z', pid });
  mk('run-111111111111', expiredOwner('111111111111', 101), { exited: false }); // wrapper pid 已死但 postgres 未退出 → 保留
  mk('run-222222222222', expiredOwner('222222222222', 102), { exited: 'unknown' }); // 退出无法确认 → 保留
  mk('run-333333333333', expiredOwner('333333333333', 103)); // 无身份标记（wrapper pid 确认已死也不删）→ 拒
  mk('run-444444444444', { owner: MARKER_OWNER, runId: '444444444444', createdAt: '2026-12-01T00:00:00.000Z' }); // 无 pid 无身份 → 拒
  mk('run-555555555555', expiredOwner('555555555555', 105), { exited: true }); // 身份确认退出 → 删
  const summary = sweepStaleRuns(base, {
    now: Date.parse('2026-12-15T00:00:00.000Z'),
    isCanonicalBase: () => true,
    assertRunExited: (identity) => { if (identity.exited !== true) throw new Error(`未确认退出：${identity.exited}`); },
  });
  assert.deepEqual(summary.swept, ['run-555555555555'], '只有身份确认退出的过期目录被删');
  assert.equal(summary.kept, 2, '未退出与无法确认的目录计入保留');
  assert.deepEqual(summary.refused.map((entry) => entry.name).sort(), ['run-333333333333', 'run-444444444444']);
  assert.match(summary.refused[0].reason, /仅凭 wrapper pid 不清理历史/);
  for (const name of ['run-111111111111', 'run-222222222222', 'run-333333333333', 'run-444444444444']) {
    assert.ok(existsSync(path.join(base, name)), `${name} 不得被 sweep 删除`);
  }
  // 同一目录补上身份且确认退出后才允许删：wrapper pid 已死从来不是独立的删除依据
  writeFileSync(path.join(base, 'run-333333333333', IDENTITY_MARKER_FILE), `${JSON.stringify({ exited: true })}\n`);
  const assertExitedNow = (identity) => { if (identity.exited !== true) throw new Error(`未确认退出：${identity.exited}`); };
  const dead = sweepStaleRuns(base, { now: Date.parse('2026-12-15T00:00:00.000Z'), isCanonicalBase: () => true, assertRunExited: assertExitedNow });
  assert.deepEqual(dead.swept, ['run-333333333333']);
  assert.ok(!existsSync(path.join(base, 'run-333333333333')), '身份确认退出的过期目录才被删除');
  assert.ok(existsSync(path.join(base, 'run-111111111111')), '身份未退出的目录换探针也不删');
  assert.ok(existsSync(path.join(base, 'run-222222222222')), '退出无法确认的目录换探针也不删');
});

test('缺省 pid 存活探测对当前进程报活：真实探测不会把活进程误判为已死', () => {
  assert.equal(isProcessAlive(process.pid), true);
});

test('CLI 入口加载干净：usage 路径不启 PG，无循环 require 警告也不误报缺少归属标记', async () => {
  // 本文件为纯模拟单测不连真实 PG，故走 CLI 的 usage 提示路径（空参数，不启动实例）；
  // 曾因 CLI 块 exports 落定前 require pg-owned-command 触发反向 require 环，这里守护不再复发
  const result = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(__dirname, 'lib', 'isolated-pg.cjs')], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.on('error', reject);
  });
  assert.equal(result.code, 2, '空参数走 usage 提示并以 2 退出');
  assert.match(result.stderr, /用法：node scripts\/lib\/isolated-pg\.cjs <command> \[args\.\.\.\]/);
  assert.ok(!result.stderr.includes('circular dependency'), '不得出现循环 require 警告');
  assert.ok(!result.stderr.includes('缺少本轮归属标记'), '不得误报缺少本轮归属标记');
  assert.equal(result.stdout, '', 'usage 路径不产生 stdout');
});
