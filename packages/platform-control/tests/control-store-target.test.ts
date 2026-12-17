/** 控制库稳定寻址（PID 漂移修复）：持久路径 → 不带 pid 的稳定库名，跨连接/重启同库；
 *  旧 PID 候选拒绝猜测、必须经 EC_CLINICAL_PG_DB_MAP 显式绑定（缺库/非法名拒绝）。
 *  隔离实例运行（scripts/lib/isolated-pg.cjs 注入 EC_CLINICAL_PG_URL），用例间路径互异。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PgConnection } from '../src/pg/pg-connection.js';
import { controlStoreDatabaseName, resolveControlStoreTarget } from '../src/pg/control-store-target.js';
import { facadePgUrlForStore, PlatformStore } from '../src/store.js';
import { requireIsolatedPg } from './isolated-pg-config.js';
import { createFixtureDatabase } from './pg-fixture.js';

// 任何连接前先过隔离守卫：缺本轮标志或不一致在模块加载时直接抛错，绝不回落连共享/普通 PG。
const pg = requireIsolatedPg();
// 本文件断言门面 clone 策略行为（旧 PID 候选探测、显式绑定缺库按本轮模板克隆）：任何 store
// 构造之前强制切回 clone，test.after 里删除。
process.env.EC_TEST_CONTROL_FACADE = 'clone';
const baseUrl = (): string => pg.url;

const root = mkdtempSync(join(tmpdir(), `control-store-target-${process.pid}-`));
const savedDbMap = process.env.EC_CLINICAL_PG_DB_MAP;

// 旧派生哈希输入与新派生同源：win32 下同样对绝对路径做大小写归一（探测模式按归一后输入派生）。
const legacySha8 = (path: string): string => {
  const absPath = resolve(path);
  const key = process.platform === 'win32' ? absPath.toLocaleLowerCase('en-US') : absPath;
  return createHash('sha256').update(key).digest('hex').slice(0, 8);
};
// 临时改写 process.platform 后跑断言，跑完恢复（归一化按平台分支，需两种平台都覆盖）。
const withPlatform = (platform: NodeJS.Platform, run: () => void): void => {
  const saved = process.platform;
  try {
    Object.defineProperty(process, 'platform', { value: platform });
    run();
  } finally {
    Object.defineProperty(process, 'platform', { value: saved });
  }
};
const withDb = (database: string): string => {
  const url = new URL(baseUrl());
  url.pathname = `/${database}`;
  return url.toString();
};
const auditCount = (store: PlatformStore, path: string, action: string): number => {
  const raw = new PgConnection(facadePgUrlForStore(path, baseUrl()));
  try {
    return Number((raw.prepare('SELECT COUNT(*) AS count FROM audit_events WHERE action = ?').get(action) as { count: number }).count);
  } finally {
    raw.close();
  }
};

test('① 派生确定性：持久路径稳定库名不带 pid，:memory: 每次随机', () => {
  const p = join(root, 'one', 'control.sqlite');
  const a = controlStoreDatabaseName(p);
  assert.equal(a, controlStoreDatabaseName(resolve(p)));
  assert.match(a, /^ecctlx_[0-9a-f]{24}$/);
  assert.equal(a.includes(`_${process.pid}`), false, '稳定库名不携带 pid');
  const memA = controlStoreDatabaseName(':memory:');
  const memB = controlStoreDatabaseName(':memory:');
  assert.notEqual(memA, memB, ':memory: 仍每次隔离');
});

test('② 同路径写后重开读回：两个不共享的连接命中同一稳定库', () => {
  const p = join(root, 'two', 'control.sqlite');
  const first = new PlatformStore(p, { baseUrl: baseUrl() });
  first.audit('operator:test', 'CTL_TARGET_SMOKE', 't-two', { via: 'stable-target' });
  first.close();
  const reopened = new PlatformStore(p, { baseUrl: baseUrl() });
  try {
    assert.equal(auditCount(reopened, p, 'CTL_TARGET_SMOKE') >= 1, true, '重开连接读回同库写入');
  } finally {
    reopened.close();
  }
});

test('③ 不同路径隔离：另一路径的稳定库看不到本路径写入', () => {
  const p = join(root, 'three', 'control.sqlite');
  const other = join(root, 'four', 'control.sqlite');
  const store = new PlatformStore(p, { baseUrl: baseUrl() });
  const otherStore = new PlatformStore(other, { baseUrl: baseUrl() });
  try {
    store.audit('operator:test', 'CTL_TARGET_ISOLATE', 't-three', {});
    assert.equal(auditCount(otherStore, other, 'CTL_TARGET_ISOLATE'), 0, '不同路径不串库');
  } finally {
    store.close();
    otherStore.close();
  }
});

test('④ 旧 PID 候选拒绝：在场即要求显式绑定，绝不静默新建', () => {
  const p = join(root, 'five', 'control.sqlite');
  const legacyDb = `ecctlx_${legacySha8(p)}_${process.pid}`;
  createFixtureDatabase({ prefix: 'ctl-target', name: legacyDb });
  assert.throws(
    () => new PlatformStore(p, { baseUrl: baseUrl() }).close(),
    (error: unknown) => error instanceof Error && error.message.includes('EC_CLINICAL_PG_DB_MAP'),
    '发现旧候选必须明确报错',
  );
});

test('⑤ 显式绑定：EC_CLINICAL_PG_DB_MAP 命中旧库；非法名/缺库拒绝', () => {
  const p = join(root, 'six', 'control.sqlite');
  const legacyDb = `ecctlx_${legacySha8(p)}_${process.pid}`;
  createFixtureDatabase({ prefix: 'ctl-target', name: legacyDb });
  process.env.EC_CLINICAL_PG_DB_MAP = JSON.stringify({ [resolve(p)]: legacyDb });
  try {
    const bound = new PlatformStore(p, { baseUrl: baseUrl() });
    bound.close();
    const url = new URL(facadePgUrlForStore(p, baseUrl()));
    assert.equal(decodeURIComponent(url.pathname.slice(1)), legacyDb, '显式绑定命中映射库');
  } finally {
    if (savedDbMap === undefined) delete process.env.EC_CLINICAL_PG_DB_MAP;
    else process.env.EC_CLINICAL_PG_DB_MAP = savedDbMap;
  }
  process.env.EC_CLINICAL_PG_DB_MAP = JSON.stringify({ [resolve(p)]: 'not-a-control-db' });
  try {
    assert.throws(() => new PlatformStore(p, { baseUrl: baseUrl() }), /合法控制库旧名/);
  } finally {
    if (savedDbMap === undefined) delete process.env.EC_CLINICAL_PG_DB_MAP;
    else process.env.EC_CLINICAL_PG_DB_MAP = savedDbMap;
  }
  // 隔离运行内（W2 设计）：显式绑定缺库按派生名同款走模板克隆，派生目标可解析、构造不抛缺库拒绝。
  const missingDb = `ecctlx_${'a'.repeat(8)}_424242`;
  process.env.EC_CLINICAL_PG_DB_MAP = JSON.stringify({ [resolve(p)]: missingDb });
  try {
    const target = resolveControlStoreTarget(baseUrl(), p);
    assert.equal(target.explicit, true, '缺库映射仍按显式绑定解析');
    assert.equal(target.database, missingDb, '派生目标正常返回映射库名');
    const cloned = new PlatformStore(p, { baseUrl: baseUrl() });
    cloned.close();
  } finally {
    if (savedDbMap === undefined) delete process.env.EC_CLINICAL_PG_DB_MAP;
    else process.env.EC_CLINICAL_PG_DB_MAP = savedDbMap;
  }
  // 非隔离分支：切掉全部测试进程信号（删 EC_TEST_PG_RUN/NODE_TEST_CONTEXT + 换非测试 argv），
  // isTestProcess 为假 → W2 直跑围栏按生产口径放行、isIsolatedTestRun() 同步为假，缺库保持
  // 拒绝，绝不静默新建。用另一库名避开 schemaVerifiedDatabases 缓存（上一子例已克隆缓存）。
  const nonIsolatedDb = `ecctlx_${'b'.repeat(8)}_424242`;
  const savedRun = process.env.EC_TEST_PG_RUN;
  const savedTestCtx = process.env.NODE_TEST_CONTEXT;
  const savedArgv = process.argv;
  delete process.env.EC_TEST_PG_RUN;
  delete process.env.NODE_TEST_CONTEXT;
  process.argv = [process.argv[0] ?? 'node', 'control-store-target-production-entry.js'];
  process.env.EC_CLINICAL_PG_DB_MAP = JSON.stringify({ [resolve(p)]: nonIsolatedDb });
  try {
    assert.throws(() => new PlatformStore(p, { baseUrl: baseUrl() }), /不存在（缺库拒绝）|缺库拒绝/);
  } finally {
    if (savedDbMap === undefined) delete process.env.EC_CLINICAL_PG_DB_MAP;
    else process.env.EC_CLINICAL_PG_DB_MAP = savedDbMap;
    if (savedRun === undefined) delete process.env.EC_TEST_PG_RUN;
    else process.env.EC_TEST_PG_RUN = savedRun;
    if (savedTestCtx === undefined) delete process.env.NODE_TEST_CONTEXT;
    else process.env.NODE_TEST_CONTEXT = savedTestCtx;
    process.argv = savedArgv;
  }
});

test('⑥ win32 大小写归一：D:\\x 与 d:\\x 派生同一稳定库', () => {
  withPlatform('win32', () => {
    const upper = controlStoreDatabaseName('D:\\x\\y.sqlite');
    const lower = controlStoreDatabaseName('d:\\x\\y.sqlite');
    assert.match(upper, /^ecctlx_[0-9a-f]{24}$/);
    assert.equal(upper, lower, 'win32 下大小写不同的同一路径命中同一库');
  });
});

test('⑦ 非 win32 保持大小写敏感：D:\\x 与 d:\\x 派生不同库', () => {
  withPlatform('linux', () => {
    assert.notEqual(
      controlStoreDatabaseName('D:\\x\\y.sqlite'),
      controlStoreDatabaseName('d:\\x\\y.sqlite'),
      'linux 不做大小写归一',
    );
  });
});

test('⑧ 同一 path 两次解析一致：resolve 幂等、派生名稳定', () => {
  const p = join(root, 'seven', 'control.sqlite');
  assert.equal(resolve(p), resolve(p), '两次 resolve 结果一致');
  assert.equal(controlStoreDatabaseName(p), controlStoreDatabaseName(p), '两次派生同名');
});

test.after(() => {
  delete process.env.EC_TEST_CONTROL_FACADE;
  rmSync(root, { recursive: true, force: true });
});
