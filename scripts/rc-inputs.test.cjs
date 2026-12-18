'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, copyFileSync, readdirSync } = require('node:fs');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { tmpdir } = require('node:os');
const { COUNT_PACKAGES, DIGEST_PACKAGES, FIXTURES, deliveryPaths, lockFacts, freezeCountsGreen } = require('./lib/rc-inputs.cjs');
const { commandEnv } = require('./freeze-rc-manifest.cjs');
const ROOT = path.resolve(__dirname, '..');

function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'dsh-rc-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { files, directories } = deliveryPaths(ROOT, { built: false });
  for (const dir of directories) {
    mkdirSync(path.join(root, dir), { recursive: true });
    writeFileSync(path.join(root, dir, 'sample.txt'), 'sample');
  }
  for (const relative of files) {
    const full = path.join(root, relative);
    mkdirSync(path.dirname(full), { recursive: true });
    if (/package\.json$|pnpm-lock\.yaml$|^scripts\//.test(relative)) copyFileSync(path.join(ROOT, relative), full);
    else writeFileSync(full, 'fixture');
  }
  // 只读摘要路径不应启动 PG 或执行聚合门禁。
  writeFileSync(path.join(root, 'scripts/lib/isolated-pg.cjs'), 'exports.withIsolatedPg = () => { throw new Error("unexpected PG"); };');
  writeFileSync(path.join(root, 'scripts/verify-all.cjs'), 'exports.discover = () => { throw new Error("unexpected discovery"); };');
  for (const dir of DIGEST_PACKAGES) {
    mkdirSync(path.join(root, dir, 'lib'));
    writeFileSync(path.join(root, dir, 'lib/index.js'), 'module.exports = {};');
  }
  writeFileSync(path.join(root, 'packages/platform-knowledge/lib/authority-cli.js'), 'sample');
  return root;
}

test('固定 8+5 包、13 个锁、5 个 dsh engines 和 24 个宿主 peer；独立测试仍按原四包统计', () => {
  const actual = ['packages', 'plugins'].flatMap((group) => readdirSync(path.join(ROOT, group), { withFileTypes: true })
    .filter((dir) => dir.isDirectory()).map((entry) => group + '/' + entry.name));
  assert.deepEqual([...DIGEST_PACKAGES].sort(), actual.sort());
  assert.equal(DIGEST_PACKAGES.length, 13);
  assert.equal(COUNT_PACKAGES.length, 4);
  const locks = lockFacts(ROOT);
  assert.equal(locks.allMatch && locks.allPresent, true);
  assert.equal(locks.locks.length, 13);
  const pin = require('../evidence/wp-01/upstream-pin.json');
  let peers = 0;
  let engines = 0;
  for (const dir of DIGEST_PACKAGES) {
    const pkg = require(path.join(ROOT, dir, 'package.json'));
    if (dir.startsWith('plugins/')) { assert.equal(pkg.engines.dsh, pin.version); engines++; }
    for (const [name, version] of Object.entries(pkg.peerDependencies ?? {})) {
      if (!name.startsWith('@deepseek-ai/')) continue;
      assert.equal(version, name === '@deepseek-ai/cordis' ? '4.2.1' : pin.version);
      assert.ok(pkg.devDependencies[name].startsWith('link:../../' + pin.repoPath + '/'));
      peers++;
    }
  }
  assert.deepEqual([engines, peers], [5, 24]);
});

test('丢包、缺锁、空脚本、缺 SQL、缺构建入口与同名不同 specifier 均无法通过', (t) => {
  const root = fixture(t);
  deliveryPaths(root);
  for (const file of ['plugins/edc-build/package.json', 'packages/plugin-client-common/pnpm-lock.yaml',
    'packages/platform-control/pg/rls-policies.sql', 'packages/platform-knowledge/pg/identity.sql',
    'packages/platform-control/pg/approval-history.sql', 'packages/platform-knowledge/pg/bind-instance-org.sql',
    'scripts/start-all-services.ps1', 'plugins/dm-listing/lib/index.js']) {
    const full = path.join(root, file);
    const before = readFileSync(full);
    rmSync(full);
    assert.throws(() => deliveryPaths(root), /RC_INPUT_MISSING_OR_INVALID/);
    writeFileSync(full, before);
  }
  const lock = path.join(root, 'plugins/edc-build/pnpm-lock.yaml');
  writeFileSync(lock, readFileSync(lock, 'utf8').replace('specifier: link:', 'specifier: xlink:'));
  assert.equal(lockFacts(root).allMatch, false);
  assert.throws(() => deliveryPaths(root), /RC_LOCK_MISMATCH/);
});

test('冻结摘要实际捕捉公共库、EDC、构建产物、启动脚本、锁与两库 SQL 的字节漂移', (t) => {
  const root = fixture(t);
  const { collectDeliveryMaterials } = require(path.join(root, 'scripts/freeze-rc-manifest.cjs'));
  const before = collectDeliveryMaterials();
  for (const file of ['plugins/edc-build/src/sample.txt', 'packages/plugin-client-common/tests/sample.txt',
    'plugins/dm-viz/lib/index.js', 'scripts/workbench-deployment.cjs', 'plugins/edc-build/pnpm-lock.yaml',
    'packages/platform-control/pg/identity.sql', 'packages/platform-knowledge/pg/rls-policies.sql']) {
    const full = path.join(root, file);
    const data = readFileSync(full);
    writeFileSync(full, data + '\n');
    assert.notDeepEqual(collectDeliveryMaterials(), before, file);
    writeFileSync(full, data);
  }
  assert.deepEqual(collectDeliveryMaterials(), before);
});

test('历史 /2 清单不能成为 /3 通过证据，复验在执行重型门禁前拒绝且不覆盖', (t) => {
  const root = fixture(t);
  for (const [script, flag, file, schema] of [
    ['freeze-rc-manifest.cjs', '--verify-digests', 's6/rc-freeze-manifest.json', 'dsh.rc-freeze-manifest/2'],
    ['rc-reverify.mjs', '--verify', 'h04-03/rc-reverify.json', 'dsh.h04-03.rc-reverify/2'],
  ]) {
    const baseline = path.join(root, 'evidence', file);
    mkdirSync(path.dirname(baseline), { recursive: true });
    const before = JSON.stringify({ schema, engineeringAllPass: true });
    writeFileSync(baseline, before);
    const result = spawnSync(process.execPath, [path.join(root, 'scripts', script), flag], { cwd: root, encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /SCHEMA_MISMATCH/);
    assert.equal(readFileSync(baseline, 'utf8'), before);
  }
});

test('聚合子集、零测试、取消或空夹具不计通过，独立环境保留且不继承子集选择', () => {
  const suite = { exit: 0, tests: 3, pass: 2, skipped: 1, cancelled: 0, todo: 0, fail: 0 };
  const manifest = {
    verifyAll: { exit: 0, passed: 51, total: 51 },
    packages: Object.fromEntries(COUNT_PACKAGES.map((pkg) => [pkg, { counts: suite }])),
    fixtures: Object.fromEntries(FIXTURES.map((key) => [key, { exit: 0, result: 'PASS', checks: 1, passed: 1 }])),
    rollback: suite,
  };
  assert.equal(freezeCountsGreen(manifest, 51), true);
  assert.equal(freezeCountsGreen(manifest, 52), false);
  assert.equal(freezeCountsGreen({ ...manifest, rollback: { ...suite, pass: 0, tests: 1 } }, 51), false);
  assert.equal(freezeCountsGreen({ ...manifest, rollback: { ...suite, cancelled: 1 } }, 51), false);
  manifest.fixtures[FIXTURES[0]].checks = 0;
  assert.equal(freezeCountsGreen(manifest, 51), false);
  const env = commandEnv({ EC_VERIFY_ONLY: 'dm-viz', EC_TEST_PG_RUN: 'abc' });
  assert.equal(env.EC_TEST_PG_RUN, 'abc');
  assert.equal(env.EC_VERIFY_ONLY, '');
});

test('RC 覆盖工程演练、正式守卫与存储合同，删除入口或更换合同内容都会阻断复核', (t) => {
  const root = fixture(t);
  const { collectDeliveryMaterials } = require(path.join(root, 'scripts/freeze-rc-manifest.cjs'));
  const initial = collectDeliveryMaterials();
  const mustExist = [
    'linux-pg-drill.mjs', 'linux-pg-drill.test.mjs', 'lib/linux-drill-pg.mjs',
    'lib/linux-drill-close.mjs', 'lib/linux-scenario-suite.mjs',
    'lib/linux-drill-selfcheck.mjs', 'verify-knowledge-golden.mjs', 'verify-listing-linux.mjs',
    'lib/clinical-qc-linux.mjs', 'clinical-qc-linux.test.mjs', 'clinical-drill-pg.test.mjs',
    'verify-windows-process-tree.cjs', 'verify-process-tree.test.cjs', 'verify-all.test.cjs',
    'lib/owned-linux-process-group.cjs', 'pg-owned-command.test.cjs', 'storage-contract/run.mjs',
    'storage-contract/adapters/knowledge-pg.ts', 'storage-contract/adapters/knowledge-pg/support.ts',
    'storage-contract/contracts/control.mjs', 'storage-contract/contracts/knowledge.mjs',
    'storage-contract/lib/engineering.mjs', 'storage-contract/adapters/control-pg/pg-fixture.ts',
    'storage-contract/engineering.test.mjs',
  ];
  for (const name of mustExist) {
    const file = 'scripts/' + name;
    assert.ok(initial.some((entry) => entry.path === file && entry.kind === 'file'), 'missing: ' + file);
    const full = path.join(root, file);
    const original = readFileSync(full);
    rmSync(full);
    assert.throws(() => deliveryPaths(root), /RC_INPUT_MISSING_OR_INVALID/, file);
    writeFileSync(full, original);
  }
  const previous = initial.find((entry) => entry.path === 'scripts/storage-contract' && entry.kind === 'directory');
  assert.ok(previous);
  const file = path.join(root, 'scripts/storage-contract/sample.txt');
  writeFileSync(file, 'changed');
  const changed = collectDeliveryMaterials().find((entry) => entry.path === previous.path);
  assert.notEqual(changed.digest, previous.digest);
  writeFileSync(file, 'sample');
  assert.deepEqual(collectDeliveryMaterials(), initial);
});
