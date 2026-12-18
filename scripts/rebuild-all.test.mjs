// 可重放构建记录的自测：只验证步骤表完整性、目录摘要定义、失败命令的非 0 退出与记录装配落盘。
// 绝不执行真实构建：runStep 只对临时目录里的无害命令（node -e）运行。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rebuildSteps } from './lib/rebuild/steps.mjs';
import { runStep, directoryDigest, executeSteps } from './lib/rebuild/run.mjs';
import { buildRecord, writeRecord, readUpstreamPorcelain } from './lib/rebuild/record.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const hashOf = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

test('步骤表完整：2 条上游 + 14 条单元 build（packages 8 + plugins 5 + apps 1，现场清点）+ 0 条跳过，顺序固定', () => {
  const steps = rebuildSteps(repoRoot);
  assert.equal(steps.length, 16);
  assert.equal(steps.filter((step) => step.id.startsWith('upstream:')).length, 2);
  const builds = steps.filter((step) => !step.skipReason && !step.id.startsWith('upstream:'));
  assert.equal(builds.length, 14);
  assert.equal(builds.filter((step) => step.command.slice(-2).join(' ') === 'run build').length, 14);
  const skipped = steps.filter((step) => step.skipReason);
  assert.equal(skipped.length, 0, 'ENG-06：企业工作台已定义独立构建，无跳过单元');
  // 顺序：上游在前，packages 全部在 plugins 之前，apps 最后。
  assert.ok(steps[0].id.startsWith('upstream:') && steps[1].id.startsWith('upstream:'));
  const lastPackage = steps.findLastIndex((step) => step.id.startsWith('build:packages/'));
  const firstPlugin = steps.findIndex((step) => step.id.startsWith('build:plugins/'));
  assert.ok(lastPackage < firstPlugin);
  assert.equal(steps[steps.length - 1].id, 'build:apps/enterprise-workbench');
  // 每条可执行步骤都带正超时、env 与 cwd；上游步骤带 COREPACK_ENABLE_DOWNLOAD_PROMPT=0。
  for (const step of steps) {
    assert.ok(existsSync(step.cwd), step.cwd);
    if (step.skipReason) continue;
    assert.ok(Number.isFinite(step.timeoutMs) && step.timeoutMs > 0, step.id);
    assert.equal(typeof step.env, 'object');
  }
  for (const step of steps.filter((entry) => entry.id.startsWith('upstream:'))) {
    assert.equal(step.env.COREPACK_ENABLE_DOWNLOAD_PROMPT, '0');
    assert.ok(step.timeoutMs >= 30 * 60_000, step.id);
  }
  // 单元产物目录来自 manifest（这里抽查两个真实单元都是 lib）。
  const control = steps.find((step) => step.id === 'build:packages/platform-control');
  assert.deepEqual(control.outputs, ['lib']);
  const listing = steps.find((step) => step.id === 'build:plugins/dm-listing');
  assert.deepEqual(listing.outputs, ['lib']);
});

test('directoryDigest 符合摘要定义：升序 POSIX 路径、`<路径>  <sha256>` 换行连接后整体 sha256', () => {
  const root = mkdtempSync(join(tmpdir(), 'rebuild-digest-'));
  try {
    mkdirSync(join(root, 'sub'), { recursive: true });
    writeFileSync(join(root, 'b.txt'), 'two\n');
    writeFileSync(join(root, 'sub', 'a.txt'), 'one\n');
    const expected = hashOf(`b.txt  ${hashOf('two\n')}\nsub/a.txt  ${hashOf('one\n')}`);
    assert.equal(directoryDigest(root), expected);
    assert.equal(directoryDigest(root), directoryDigest(root));
    assert.notEqual(directoryDigest(join(root, 'sub')), expected);
    writeFileSync(join(root, 'b.txt'), 'changed\n');
    assert.notEqual(directoryDigest(root), expected);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('directoryDigest：空目录等于空串摘要，缺失目录抛出', () => {
  const root = mkdtempSync(join(tmpdir(), 'rebuild-digest-empty-'));
  try {
    assert.equal(directoryDigest(root), hashOf(''));
    assert.throws(() => directoryDigest(join(root, 'missing')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('runStep：必定失败的命令返回非 0 退出码且不抛异常', () => {
  const outcome = runStep({
    id: 'selftest:exit-3',
    cwd: tmpdir(),
    command: [process.execPath, '-e', 'process.exit(3)'],
    env: {},
    timeoutMs: 30_000,
    outputs: [],
  });
  assert.equal(outcome.id, 'selftest:exit-3');
  assert.equal(outcome.exitCode, 3);
  assert.ok(Number.isFinite(outcome.durationMs) && outcome.durationMs >= 0);
  assert.equal(typeof outcome.outputTail, 'string');
});

test('runStep：成功命令退出码 0，spawn 失败得 null 而不抛异常', () => {
  const ok = runStep({ id: 'selftest:ok', cwd: tmpdir(), command: [process.execPath, '-e', 'process.exit(0)'], env: {}, timeoutMs: 30_000, outputs: [] });
  assert.equal(ok.exitCode, 0);
  const broken = runStep({ id: 'selftest:broken', cwd: tmpdir(), command: ['definitely-not-a-real-command-xyz'], env: {}, timeoutMs: 30_000, outputs: [] });
  assert.equal(broken.exitCode, null);
  assert.ok(broken.outputTail.length > 0);
});

test('executeSteps：skipUpstream=true 时上游步不执行只记 skipped（无 command），false 时正常执行并做上游观测', () => {
  const root = mkdtempSync(join(tmpdir(), 'rebuild-execute-'));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  assert.equal(spawnSync('git', ['init', '-q', repo], { encoding: 'utf8' }).status, 0, '测试前置：临时 git 仓库初始化失败');
  const marker = join(root, 'upstream-ran.txt');
  // 上游步若被执行会在 repo 外写哨兵文件（repo 内留痕会污染 porcelain 观测），用它机械判定「未被调用」。
  const upstream = {
    id: 'upstream:build-lib',
    cwd: repo,
    command: [process.execPath, '-e', 'require("node:fs").writeFileSync(process.argv[1], "x")', marker],
    env: {},
    timeoutMs: 30_000,
    outputs: [],
  };
  const unit = { id: 'build:packages/selftest', cwd: repo, command: [process.execPath, '-e', 'process.exit(0)'], env: {}, timeoutMs: 30_000, outputs: [] };
  try {
    const skipped = executeSteps([upstream, unit], { repoRoot: root, skipUpstream: true });
    assert.equal(skipped.failed, null);
    assert.deepEqual(skipped.results[0], { id: 'upstream:build-lib', status: 'skipped', skipReason: '指定 --skip-upstream，跳过上游构建步骤' });
    assert.equal(existsSync(marker), false, 'skipUpstream=true 时上游步仍被执行');
    assert.equal(skipped.results[1].status, 'ok');
    assert.equal(skipped.results[1].exitCode, 0);
    const executed = executeSteps([upstream, unit], { repoRoot: root, skipUpstream: false });
    assert.equal(executed.failed, null);
    assert.equal(existsSync(marker), true, 'skipUpstream=false 时上游步未被调用');
    assert.equal(executed.results[0].status, 'ok');
    assert.equal(executed.results[0].command, upstream.command.join(' '));
    assert.equal(executed.results[0].upstreamPorcelainLines, 0);
    assert.equal(executed.results[1].exitCode, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('buildRecord/writeRecord：汇总统计正确，落盘后可原样读回', () => {
  const record = buildRecord(
    [{ id: 'a', status: 'ok', exitCode: 0 }, { id: 'b', status: 'skipped', skipReason: '无 build' }, { id: 'c', status: 'failed', exitCode: 3 }],
    { nodeVersion: process.version },
  );
  assert.equal(record.schemaVersion, 1);
  assert.equal(record.meta.nodeVersion, process.version);
  assert.deepEqual(record.summary, { total: 3, failed: 1, skipped: 1 });
  const root = mkdtempSync(join(tmpdir(), 'rebuild-record-'));
  try {
    const file = join(root, 'nested', 'rebuild-record.json');
    const bytes = writeRecord(file, record);
    assert.ok(bytes > 0);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), record);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('readUpstreamPorcelain：真实上游当前为干净检出（唯一允许的 git 观测命令）', () => {
  const observed = readUpstreamPorcelain(join(repoRoot, 'upstream', 'deepseek-harness-git'));
  assert.equal(observed.ok, true);
  assert.deepEqual(observed.lines, []);
});
