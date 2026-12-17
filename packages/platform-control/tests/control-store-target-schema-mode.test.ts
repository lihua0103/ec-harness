/** control-store-target schema 策略的纯函数级单测：不连库、不起 PG——只验证
 *  resolveControlStoreTarget 在隔离运行内的寻址合同（连接串形状与 schema 命名）。隔离判定
 *  isIsolatedTestRun() 读真实 env/argv/盘上标记，因此①②③只在隔离运行内断言（其余环境
 *  skip，保持生产行为不变）；④显式绑定与隔离无关，任何环境都断言。开关与 DB map 全部经
 *  合成 env 注入，不改 process.env，测试结束无需恢复。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { CONTROL_SCHEMA_PREFIX, resolveControlStoreTarget } from '../src/pg/control-store-target.js';
import { isIsolatedTestRun } from '../src/pg/isolated-test-target.js';

const BASE_URL = 'postgresql://runner:pw@127.0.0.1:59001/appdb';
const STORE_PATH = './.tmp-control-store-target-schema-mode/store';

/** 与 control-store-target 同款路径规范化（win32 大小写统一）+ sha256 前 24。 */
const sha24 = (absPath: string): string =>
  createHash('sha256').update(process.platform === 'win32' ? absPath.toLocaleLowerCase('en-US') : absPath).digest('hex').slice(0, 24);

const absolutePath = (): string => resolve(STORE_PATH);

test('schema 模式：默认策略返回应用库连接串 + 唯一 options search_path，schema 为 ecctlx_p_ + 24 hex', (t) => {
  if (!isIsolatedTestRun()) return t.skip('非隔离运行环境：策略恒 clone，跳过 schema 断言');
  const target = resolveControlStoreTarget(BASE_URL, STORE_PATH, {});
  assert.match(target.schema ?? '', new RegExp(`^${CONTROL_SCHEMA_PREFIX}[0-9a-f]{24}$`));
  assert.equal(target.schema, `${CONTROL_SCHEMA_PREFIX}${sha24(absolutePath())}`);
  assert.equal(target.database, 'appdb');
  assert.equal(target.explicit, false);
  assert.equal(target.legacyPattern, undefined);
  assert.equal(target.connectionString, `${BASE_URL}?options=${encodeURIComponent(`-c search_path=${target.schema}`)}`);
});

test('schema 模式：:memory: 派生 ecctlx_p_mem_<uuid12>_<pid> 随机 schema', (t) => {
  if (!isIsolatedTestRun()) return t.skip('非隔离运行环境：策略恒 clone，跳过 schema 断言');
  const target = resolveControlStoreTarget(BASE_URL, ':memory:', {});
  assert.match(target.schema ?? '', new RegExp(`^${CONTROL_SCHEMA_PREFIX}mem_[0-9a-f]{12}_${process.pid}$`));
  assert.equal(target.database, 'appdb');
  assert.equal(target.connectionString, `${BASE_URL}?options=${encodeURIComponent(`-c search_path=${target.schema}`)}`);
});

test('clone 模式：EC_TEST_CONTROL_FACADE=clone 回到派生库名，连接串不带 query', (t) => {
  if (!isIsolatedTestRun()) return t.skip('非隔离运行环境：与生产 clone 行为同形，跳过开关对照');
  const target = resolveControlStoreTarget(BASE_URL, STORE_PATH, { EC_TEST_CONTROL_FACADE: 'clone' });
  const url = new URL(target.connectionString);
  assert.equal(target.schema, undefined);
  assert.equal(target.explicit, false);
  assert.equal(url.search, '');
  assert.equal(url.pathname, `/ecctlx_${sha24(absolutePath())}`);
  assert.equal(target.connectionString, `${BASE_URL.replace(/\/appdb$/, '')}/ecctlx_${sha24(absolutePath())}`);
});

test('clone 模式：EC_TEST_CONTROL_FACADE 非法取值按 schema 处理，不抛错', (t) => {
  if (!isIsolatedTestRun()) return t.skip('非隔离运行环境：策略恒 clone，跳过非法取值回落');
  const target = resolveControlStoreTarget(BASE_URL, STORE_PATH, { EC_TEST_CONTROL_FACADE: 'bogus' });
  assert.match(target.schema ?? '', new RegExp(`^${CONTROL_SCHEMA_PREFIX}[0-9a-f]{24}$`));
});

test('显式绑定：EC_CLINICAL_PG_DB_MAP 命中时结果与原 clone 路径一致', () => {
  const mapped = 'ecctlx_0123456789abcdef01234567';
  const env = { EC_CLINICAL_PG_DB_MAP: JSON.stringify({ [absolutePath()]: mapped }) };
  const target = resolveControlStoreTarget(BASE_URL, STORE_PATH, env);
  const url = new URL(target.connectionString);
  assert.equal(target.database, mapped);
  assert.equal(target.explicit, true);
  assert.equal(target.schema, undefined);
  assert.equal(target.legacyPattern, undefined);
  assert.equal(url.search, '');
  assert.equal(url.pathname, `/${mapped}`);
});
