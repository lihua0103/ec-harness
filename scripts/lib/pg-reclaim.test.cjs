'use strict';
// 纯模拟单测：清单读文件、对账与删除全部注入假实现，绝不连任何 PostgreSQL 实例。
// 覆盖：筛选纯函数、清单非法行与不存在库、in-flight 跳过、删除失败/超时不重试、
// 默认节拍不启动（intervalMs 缺省=0）、intervalMs=0 完全禁用、stop 的最后一拍、
// 日志职责已移到预算采样器（本模块不再输出 [pg-budget] 行）。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { parseManifestLines, selectReclaimable, createReclaimer, RECLAIM_DEFAULTS } = require('./pg-reclaim.cjs');

/** 造一份临时清单并写入给定行，测试结束自动清理。 */
function manifestFixture(t, lines) {
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'pg-reclaim-test-')), 'deferred-drops.txt');
  t.after(() => rmSync(path.dirname(file), { recursive: true, force: true }));
  writeFileSync(file, `${lines.join('\n')}\n`);
  return file;
}

test('parseManifestLines：去空白/空行/重复与非法行', () => {
  assert.deepEqual(parseManifestLines('  ecctlx_a \r\n\necctlx_b\necctlx_a\nnot-a-db!\n1bad\npg$hack\n'), ['ecctlx_a', 'ecctlx_b']);
  assert.deepEqual(parseManifestLines(''), []);
  assert.deepEqual(parseManifestLines(undefined), []);
});

test('selectReclaimable：只选存在、未保护、未尝试的名字，模板前缀与保护名不动', () => {
  const picked = selectReclaimable({
    names: ['ecctlx_a', 'ecctl_tmpl_x', 'postgres', 'template0', 'ecpgknw_b', 'knw_c', 'ecctlx_done'],
    existing: ['ecctlx_a', 'ecctl_tmpl_x', 'ecpgknw_b', 'ecctlx_done'],
    protectedNames: ['postgres', 'template0'],
    protectedPrefixes: ['ecctl_tmpl_'],
    attempted: new Set(['ecctlx_done']),
  });
  assert.deepEqual(picked, ['ecctlx_a', 'ecpgknw_b']);
});

test('tick：清单非法行与本实例不存在的库不出现在 dropDatabases 入参', async (t) => {
  const manifest = manifestFixture(t, ['ecctlx_ok', '  ecctlx_spaced  ', 'ecctlx_dup', 'ecctlx_dup', 'not-a-db!', 'ecctlx_gone', '1bad']);
  const drops = [];
  const reclaimer = createReclaimer({
    manifestPaths: [manifest],
    listExistingDatabases: async () => ['ecctlx_ok', 'ecctlx_spaced', 'ecctlx_dup', 'postgres'],
    dropDatabases: async (names) => { drops.push(names); },
    intervalMs: 10_000,
  });
  await reclaimer.tick();
  assert.deepEqual(drops, [['ecctlx_ok', 'ecctlx_spaced', 'ecctlx_dup']]);
});

test('in-flight：上一拍未完成时 tick 返回 skipped 且不发起第二次删除', async (t) => {
  const manifest = manifestFixture(t, ['ecctlx_a']);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let dropCalls = 0;
  const reclaimer = createReclaimer({
    manifestPaths: [manifest],
    listExistingDatabases: () => gate.then(() => ['ecctlx_a']),
    dropDatabases: async () => { dropCalls += 1; },
    intervalMs: 10_000,
  });
  const first = reclaimer.tick();
  assert.equal(await reclaimer.tick(), 'skipped', '第一拍未结束时第二拍必须跳过');
  assert.equal(reclaimer.stats().skipped, 1);
  release();
  await first;
  assert.equal(dropCalls, 1, '跳过拍不得发起第二次 dropDatabases');
});

test('dropDatabases 抛错/超时不上抛、计入 failed、同一名字不再尝试', async (t) => {
  const manifest = manifestFixture(t, ['ecctlx_a']);
  let dropCalls = 0;
  const failing = createReclaimer({
    manifestPaths: [manifest],
    listExistingDatabases: async () => ['ecctlx_a'],
    dropDatabases: async () => { dropCalls += 1; throw new Error('boom'); },
    intervalMs: 10_000,
  });
  await failing.tick(); // 不上抛
  await failing.tick();
  assert.equal(dropCalls, 1, '失败的名字不得二次尝试');
  assert.deepEqual(failing.stats(), { attempted: 1, reclaimed: 0, failed: 1, ticks: 2, skipped: 0 });

  const hanging = createReclaimer({
    manifestPaths: [manifestFixture(t, ['ecctlx_b'])],
    listExistingDatabases: async () => ['ecctlx_b'],
    dropDatabases: () => new Promise(() => {}), // 永不落定：模拟超时
    dropTimeoutMs: 20,
    intervalMs: 10_000,
  });
  await hanging.tick(); // 超时按 failed 兜底，tick 照常返回
  assert.deepEqual(hanging.stats(), { attempted: 1, reclaimed: 0, failed: 1, ticks: 1, skipped: 0 });
});

test('日志行已移到预算采样器：回收器整轮（首拍与收尾）都不输出 [pg-budget] 行', async (t) => {
  const manifest = manifestFixture(t, ['ecctlx_a']);
  const lines = [];
  const reclaimer = createReclaimer({
    manifestPaths: [manifest],
    listExistingDatabases: async () => ['ecctlx_a'],
    dropDatabases: async () => {},
    logger: (line) => lines.push(line),
  });
  await reclaimer.tick(); // 首拍：旧实现会在这里落一行，现在必须沉默
  await reclaimer.stop(); // 收尾：旧实现会补一行，现在必须沉默
  assert.equal(lines.filter((line) => line.startsWith('[pg-budget]')).length, 0, '[pg-budget] 行由预算采样器负责');
});

test('默认节拍：不显式设置 intervalMs 就不启动（RECLAIM_DEFAULTS.intervalMs=0）', async (t) => {
  assert.equal(RECLAIM_DEFAULTS.intervalMs, 0, '回收器默认必须关闭（运行期零 DROP）');
  const manifest = manifestFixture(t, ['ecctlx_a']);
  let listCalls = 0;
  let dropCalls = 0;
  const reclaimer = createReclaimer({
    manifestPaths: [manifest],
    listExistingDatabases: async () => { listCalls += 1; return ['ecctlx_a']; },
    dropDatabases: async () => { dropCalls += 1; },
  });
  reclaimer.start();
  await reclaimer.stop();
  assert.equal(listCalls, 0, '缺省不启动：不得读清单');
  assert.equal(dropCalls, 0, '缺省不启动：不得删库');
});

test('intervalMs=0：start/stop 都不做任何事', async (t) => {
  const manifest = manifestFixture(t, ['ecctlx_a']);
  let listCalls = 0;
  let dropCalls = 0;
  const lines = [];
  const reclaimer = createReclaimer({
    manifestPaths: [manifest],
    listExistingDatabases: async () => { listCalls += 1; return ['ecctlx_a']; },
    dropDatabases: async () => { dropCalls += 1; },
    logger: (line) => lines.push(line),
    intervalMs: 0,
  });
  reclaimer.start();
  await reclaimer.stop();
  assert.equal(listCalls, 0);
  assert.equal(dropCalls, 0);
  assert.deepEqual(lines, []);
});

test('stop()：停定时器后做最后一拍消费清单记账', async (t) => {
  const manifest = manifestFixture(t, ['ecctlx_a']);
  let listCalls = 0;
  let dropCalls = 0;
  const reclaimer = createReclaimer({
    manifestPaths: [manifest],
    listExistingDatabases: async () => { listCalls += 1; return ['ecctlx_a']; },
    dropDatabases: async () => { dropCalls += 1; },
    intervalMs: 3_600_000, // 定时拍永远等不到：收尾必须靠 stop 的最后一拍
  });
  reclaimer.start();
  await reclaimer.stop();
  assert.equal(listCalls, 1, 'stop 必须补最后一拍读清单');
  assert.equal(dropCalls, 1, '最后一拍必须消费掉清单记账');
});
