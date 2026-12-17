/** 控制存储 PG 接线（M5）：openControlStore 按基础 URL + 门面派生库装 PgPlatformStore 注入 service；
 *  基础 URL 缺失时一律拒绝启动（SQLite 回落已删除）。第三例经门面库做启动 smoke。
 *  DSH_HOME 全程钉在临时目录：门面库名由存储路径派生，不得落仓库 .runtime。 */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PgPlatformStore } from '../src/pg/pg-platform-store.js';
import { requireIsolatedPg } from './isolated-pg-config.js';
import { createFixtureDatabase } from './pg-fixture.js';
import { PlatformControlService } from '../src/service.js';
import { openControlStore } from '../src/bootstrap.js';
import { validateConfig } from '../src/config.js';
import { PlatformError } from '../src/registry.js';
import type { Principal } from '../src/policy.js';

// 本套件测的就是门面克隆路径：在任何 store/service 构造之前显式切回，跑完恢复。
process.env.EC_TEST_CONTROL_FACADE = 'clone';
after(() => { delete process.env.EC_TEST_CONTROL_FACADE; });

const OPERATOR: Principal = { actorId: 'operator:test', kind: 'operator' };

// 自给自足的 PG 接线：经隔离守卫取本轮唯一连接参数（缺本轮标志或不一致直接抛错，绝不回落
// 连共享/普通 PG），随机唯一名测试库经统一建库入口 before 自建（建库即记账延迟删库）。门面库仍由存储路径
// 派生（store.ts facadePgUrlForStore 会替换连接串的库段），库段只提供同机坐标并作 PG 门禁；
// openControlStore 已把解析出的控制 PG URL 作为显式基址（baseUrl）传入 PlatformStore。
const pg = requireIsolatedPg();
const connectionString = (database: string): string => {
  const url = new URL(pg.url);
  url.pathname = `/${encodeURIComponent(database)}`;
  return url.toString();
};
const DB_NAME = `ecctlx_wiring_${process.pid}_${randomBytes(3).toString('hex')}`;
const DB_URL = connectionString(DB_NAME);

let tmp = '';
let previousHome: string | undefined;
const tempDir = (): string => {
  if (!tmp) tmp = mkdtempSync(join(tmpdir(), 'control-pg-wiring-'));
  return tmp;
};

before(() => {
  previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = tempDir();
  createFixtureDatabase({ prefix: 'wiring', name: DB_NAME });
});

after(() => {
  if (previousHome === undefined) delete process.env.DSH_HOME;
  else process.env.DSH_HOME = previousHome;
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

test('① 控制 PG URL 存在时解析出 PgPlatformStore，service 收到注入的 store', () => {
  const wiring = openControlStore(validateConfig({ controlPgUrl: DB_URL }), { env: {} });
  assert.ok(wiring.store instanceof PgPlatformStore);
  const service = new PlatformControlService(join(tempDir(), 'wired.sqlite'), null, undefined, {
    store: wiring.store,
    artifactRoot: wiring.artifactRoot,
  });
  try {
    assert.equal(service.getStorePort(), wiring.store);
  } finally {
    service.close();
  }
  // env 兜底同样生效。
  const viaEnv = openControlStore({}, { env: { EC_CLINICAL_PG_URL: DB_URL } });
  assert.ok(viaEnv.store instanceof PgPlatformStore);
  viaEnv.store?.close();
});

test('② 基础 URL 缺失时一律拒绝启动（SQLite 回落已删除）；生产/部署装配同拒', () => {
  const refused = (error: unknown): boolean =>
    error instanceof PlatformError && error.code === 'CONTROL_STORE_PG_REQUIRED';
  assert.throws(() => openControlStore(validateConfig({}), { env: {} }), refused);
  assert.throws(() => openControlStore(validateConfig({}), { env: { NODE_ENV: 'production' } }), refused);
  assert.throws(() => openControlStore(validateConfig({}), { deploymentConfigured: true, env: {} }), refused);
});

test('③ PG 启动 smoke：构造 service、写一条、读回、关闭', () => {
  const wiring = openControlStore({ controlPgUrl: DB_URL }, { env: {} });
  assert.ok(wiring.store !== undefined);
  const service = new PlatformControlService(join(tempDir(), 'smoke.sqlite'), null, undefined, {
    store: wiring.store,
    artifactRoot: wiring.artifactRoot,
  });
  try {
    service.getStorePort().audit('operator:test', 'CONTROL_PG_SMOKE', 'smoke-1', { via: 'pg' });
    const page = service.audit(0, 10, OPERATOR);
    // 本文件唯一一次 audit 写入就是上面这条（测试①②只构造不写审计，门面库由模板克隆而来、
    // audit_events 为空），因此恰好 1 条。
    assert.equal(Number(page.total), 1, 'smoke 审计恰好 1 条');
    assert.equal(page.items[0]?.action, 'CONTROL_PG_SMOKE');
  } finally {
    service.close();
  }
});
