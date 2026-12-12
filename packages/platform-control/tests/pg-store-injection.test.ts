/** BASE-02 存储注入点合同测试：PlatformControlService 经 options.store 接受外部 store。
 *  ① 默认路径：不注入时按 path 新建 SQLite store，行为不变。
 *  ② 注入路径：装配方注入已打开的 store 后，服务的读写确实委托给该实例（此处用 PgPlatformStore
 *     的真实 PG 实例验证 audit 读取；PG 侧目前只实现服务所用公共面的一部分，故按接缝类型断言）。 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PgConnection } from '../src/pg/pg-connection.js';
import { PgPlatformStore } from '../src/pg/pg-platform-store.js';
import { PlatformControlService, type PlatformStoreLike } from '../src/service.js';
import type { Principal } from '../src/policy.js';

const HOST = process.env.PG_TEST_HOST ?? 'localhost';
const PORT = process.env.PG_TEST_PORT ?? '5432';
const USER = process.env.PG_TEST_USER ?? 'postgres';
const PASSWORD = process.env.PG_TEST_PASSWORD ?? '123456';
const TEST_DB = 'ecpginject_test';

const connectionString = (database: string): string => `postgresql://${USER}:${PASSWORD}@${HOST}:${PORT}/${database}`;
const DB_URL = connectionString(TEST_DB);
const OPERATOR: Principal = { actorId: 'operator:test', kind: 'operator' };

let tmp = '';

const tempDir = (): string => {
  if (!tmp) tmp = mkdtempSync(join(tmpdir(), 'pg-inject-'));
  return tmp;
};

after(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

test('① 不注入时默认新建 SQLite store，服务读写照常', () => {
  const path = join(tempDir(), 'default.sqlite');
  const service = new PlatformControlService(path);
  try {
    service.audit(0, 10, OPERATOR);
    const page = service.audit(0, 10, OPERATOR);
    assert.equal(page.total, 0);
    assert.deepEqual(page.items, []);
  } finally {
    service.close();
  }
});

test('② 注入 PgPlatformStore 后服务委托到该实例', () => {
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

  const pgStore = new PgPlatformStore(DB_URL);
  // 注入实例必须按接缝类型传入；PG 侧尚未实现服务全部公共面，故显式收窄为接缝类型。
  const injected = pgStore as unknown as PlatformStoreLike;
  const service = new PlatformControlService(join(tempDir(), 'injected.sqlite'), null, undefined, {
    store: injected,
  });
  try {
    pgStore.audit('operator:test', 'TEST_INJECTED', 'target-1', { via: 'pg' });
    const page = service.audit(0, 10, OPERATOR);
    assert.equal(page.total, 1);
    assert.equal(page.items[0]?.action, 'TEST_INJECTED');
  } finally {
    service.close();
  }
});
