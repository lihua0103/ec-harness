/** 控制存储 PG 接线（M5）：入口解析控制 PG URL 后构造 PgPlatformStore 注入 service；
 *  未配置且非生产时保持 SQLite；生产/部署装配缺 URL 拒绝启动。第三例走真实临时库做启动 smoke。 */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PgConnection } from '../src/pg/pg-connection.js';
import { PgPlatformStore } from '../src/pg/pg-platform-store.js';
import { PlatformControlService } from '../src/service.js';
import { openControlStore } from '../src/bootstrap.js';
import { validateConfig } from '../src/config.js';
import { PlatformError } from '../src/registry.js';
import type { Principal } from '../src/policy.js';

const HOST = process.env.PG_TEST_HOST ?? 'localhost';
const PORT = process.env.PG_TEST_PORT ?? '5432';
const USER = process.env.PG_TEST_USER ?? 'postgres';
const PASSWORD = process.env.PG_TEST_PASSWORD ?? '123456';
const TEST_DB = 'ecpgctl_test';

const connectionString = (database: string): string => `postgresql://${USER}:${PASSWORD}@${HOST}:${PORT}/${database}`;
const DB_URL = connectionString(TEST_DB);
const OPERATOR: Principal = { actorId: 'operator:test', kind: 'operator' };

let tmp = '';
const tempDir = (): string => {
  if (!tmp) tmp = mkdtempSync(join(tmpdir(), 'control-pg-wiring-'));
  return tmp;
};

/** 用 tests/ 既有的 PG 辅助口径建临时库并应用控制面 schema。 */
before(() => {
  const admin = new PgConnection(connectionString('postgres'));
  try {
    admin.exec(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
    admin.exec(`CREATE DATABASE ${TEST_DB}`);
  } finally {
    admin.close();
  }
  const conn = new PgConnection(DB_URL);
  try {
    conn.exec(readFileSync(join(process.cwd(), 'pg/control-schema.sql'), 'utf8'));
  } finally {
    conn.close();
  }
});

after(() => {
  const admin = new PgConnection(connectionString('postgres'));
  try {
    admin.exec(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
  } finally {
    admin.close();
  }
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

test('② 无 PG URL 且非生产时仍走 SQLite；生产/部署装配缺 URL 拒绝启动', () => {
  const wiring = openControlStore(validateConfig({}), { env: {} });
  assert.equal(wiring.store, undefined);
  const service = new PlatformControlService(join(tempDir(), 'sqlite.sqlite'), null, undefined, {
    artifactRoot: wiring.artifactRoot,
  });
  try {
    assert.equal(service.audit(0, 10, OPERATOR).total, 0);
  } finally {
    service.close();
  }
  const refused = (error: unknown): boolean =>
    error instanceof PlatformError && error.code === 'CONTROL_STORE_PG_REQUIRED';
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
    assert.equal(page.total, 1);
    assert.equal(page.items[0]?.action, 'CONTROL_PG_SMOKE');
  } finally {
    service.close();
  }
});
