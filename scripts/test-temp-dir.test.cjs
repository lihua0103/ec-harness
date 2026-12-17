// scripts/lib/test-temp-dir.mjs 的单元测试（CJS 入口动态 import ESM 模块）。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const FALLBACK_ROOT = path.resolve('D:/ec-isolated-pg/tmp');
const load = () => import('./lib/test-temp-dir.mjs');

test('pinTestTmpEnv：隔离运行器内（EC_TEST_PG_RUN）原样返回 env，不改 TMP', async () => {
  const { pinTestTmpEnv } = await load();
  const env = { EC_TEST_PG_RUN: '1', TMP: 'C:/some/runner-tmp', TEMP: 'C:/some/runner-tmp', TMPDIR: 'C:/some/runner-tmp' };
  assert.equal(pinTestTmpEnv(env, 'win32'), env);
});

test('pinTestTmpEnv：裸跑时 TMP/TEMP/TMPDIR 统一钉到 D 盘临时根', async () => {
  const { pinTestTmpEnv } = await load();
  const env = { TMP: os.tmpdir(), TEMP: os.tmpdir(), TMPDIR: os.tmpdir() };
  const pinned = pinTestTmpEnv(env, 'win32');
  assert.notEqual(pinned, env);
  assert.equal(pinned.TEMP, pinned.TMP);
  assert.equal(pinned.TMPDIR, pinned.TMP);
  assert.match(path.resolve(pinned.TMP), /^[dD]:/);
  assert.ok(fs.existsSync(pinned.TMP));
});

test('resolveTestTempRoot：win32 下 C 盘来源回落 D 盘根', async () => {
  const { resolveTestTempRoot } = await load();
  const root = resolveTestTempRoot({ TMP: 'C:/ec-test-tmp-missing/tmp' }, 'win32');
  assert.equal(root, FALLBACK_ROOT);
  assert.ok(fs.existsSync(root));
});

test('resolveTestTempRoot：优先 EC_TEST_TMP_ROOT', async () => {
  const { resolveTestTempRoot } = await load();
  fs.mkdirSync(FALLBACK_ROOT, { recursive: true });
  const dir = fs.mkdtempSync(path.join(FALLBACK_ROOT, 'rootspec-'));
  try {
    assert.equal(resolveTestTempRoot({ EC_TEST_TMP_ROOT: dir }, 'win32'), path.resolve(dir));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('makeTempDir：创建目录并注册 after 清理回调', async () => {
  const { makeTempDir, resolveTestTempRoot } = await load();
  const root = resolveTestTempRoot({}, 'win32');
  const hooks = [];
  const fakeT = { after: (fn) => hooks.push(fn) };
  const dir = makeTempDir(fakeT, 'unit-make-');
  assert.ok(fs.existsSync(dir));
  assert.equal(path.dirname(dir), root);
  for (const fn of hooks) await fn();
  assert.equal(fs.existsSync(dir), false);
});

test('makeTempDir：缺 t 或 t.after 抛 TypeError', async () => {
  const { makeTempDir } = await load();
  assert.throws(() => makeTempDir(null), TypeError);
  assert.throws(() => makeTempDir({}), TypeError);
});

test('createTempDir + cleanupTempDir：创建、幂等清理、不存在不抛', async () => {
  const { createTempDir, cleanupTempDir } = await load();
  const dir = createTempDir('unit-cleanup-');
  assert.ok(fs.existsSync(dir));
  cleanupTempDir(dir);
  assert.equal(fs.existsSync(dir), false);
  assert.doesNotThrow(() => cleanupTempDir(dir));
});
