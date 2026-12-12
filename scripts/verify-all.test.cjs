// Synthetic-only regression tests: never executes the repository-wide gate.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, mkdirSync, writeFileSync, rmSync, unlinkSync, existsSync, readFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { discover, runVerification, supportedNode, checkBoundaryBaseline, containOrphanedTree, descendantsOf, dmtfToMs, parseProcessCsv } = require('./verify-all.cjs');

function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'verify-all-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (file, content = '') => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), content);
  };
  put('scripts/check-development-standard.mjs', 'if (process.argv.includes("--self-test")) console.log("synthetic checker self-test");');
  // Deliberately a tiny fixture, not a copy of this recursive test runner.
  put('scripts/verify-applications.mjs', 'process.exit(0);');
  put('scripts/verify-knowledge-golden.mjs', 'process.exit(0);');
  put('scripts/verify-knowledge-coverage.mjs', 'process.exit(0);');
  put('scripts/i18n-coverage-check.mjs', 'process.exit(0);');
  put('scripts/verify-knowledge-coverage.test.mjs', 'process.exit(0);');
  put('scripts/knowledge-retrieval-benchmark.mjs', 'process.exit(0);');
  put('scripts/accept-knowledge-roles.mjs', 'process.exit(0);');
  put('scripts/dvp-eval-90.mjs', 'process.stdout.write("PASS dvp-eval-90 selftest — 73/73 checks passed\\n"); process.exit(0);');
  put('scripts/dvp-training-cleanup.mjs', 'process.stdout.write("cleanup selftest 8/8 passed\\n"); process.exit(0);');
  put('scripts/dvp-round-comparison.mjs', 'process.stdout.write("round-comparison selftest passed\\n"); process.exit(0);');
  put('scripts/verify-all.test.cjs', 'require("node:assert/strict").ok(true);');
  put('scripts/storage-contract/judge.test.mjs', 'process.exit(0);');
  put('scripts/storage-contract/rls/registry.test.mjs', 'process.exit(0);');
  put('scripts/storage-contract/run.mjs', 'process.stdout.write("STORAGE_CONTRACT_EXIT=0\\n"); process.exit(0);');
  put('scripts/store-authority-check.test.mjs', 'process.exit(0);');
  put('scripts/store-authority-check.mjs', 'process.stdout.write("STORE_AUTHORITY_CHECK_EXIT=0\\n"); process.exit(0);');
  put('scripts/setup-worker-profile.test.mjs', 'process.exit(0);');
  put('scripts/reason-code-register.test.mjs', 'process.exit(0);');
  put('scripts/reason-code-register.mjs', 'process.exit(0);');
  put('scripts/fixture-isolation-check.test.mjs', 'process.exit(0);');
  put('scripts/fixture-isolation-check.mjs', 'process.exit(0);');
  put('scripts/check-upstream-readonly.test.mjs', 'process.exit(0);');
  put('scripts/check-upstream-readonly.mjs', 'process.exit(0);');
  put('scripts/wp03-registries-check.test.mjs', 'process.exit(0);');
  put('scripts/wp03-registries-check.mjs', 'process.exit(0);');
  put('scripts/plan-ledger.mjs', 'process.exit(0);');
  put('scripts/rebuild-all.test.mjs', 'process.exit(0);');
  put('scripts/rebuild-all.mjs', 'process.exit(0);');
  put('scripts/direct-scripts-registry.test.mjs', 'process.exit(0);');
  put('scripts/direct-scripts-registry.mjs', 'process.exit(0);');
  put('scripts/role-card-registration.test.mjs', 'process.exit(0);');
  put('scripts/role-card-registration-check.mjs', 'process.exit(0);');
  put('scripts/boundary-baseline.json', JSON.stringify({ schemaVersion: 1, entries: [] }));
  const pkg = (directory = 'packages/example', overrides = {}) => {
    const manifest = { name: '@synthetic/example', version: '1.0.0', type: 'module', exports: './index.mjs', engines: { node: '>=24.9.0' }, scripts: { verify: 'node --check index.mjs' }, ...overrides };
    put(`${directory}/package.json`, JSON.stringify(manifest));
    put(`${directory}/README.md`);
    put(`${directory}/index.mjs`);
    return manifest;
  };
  return { root, put, pkg };
}

for (const fallback of ['typecheck', 'test', 'build']) {
  test(`rejects ${fallback}-only package instead of choosing a fallback`, (t) => {
    const f = fixture(t);
    f.pkg(undefined, { scripts: { [fallback]: 'node --version' } });
    const result = discover(f.root);
    assert.ok(result.failures.some((failure) => failure.includes('scripts.verify required')));
    assert.equal(result.targets.filter((target) => target.kind === 'package').length, 0);
  });
}

test('accepts config-only bundle with manifest-selected nested patch and shared commands', (t) => {
  const f = fixture(t);
  f.pkg('plugins/config', { main: undefined, exports: undefined, dsh: { bundle: { patch: './config/install.yml' } }, scripts: { verify: 'node ../../shared/check.mjs', build: 'node ../../shared/build.mjs', test: 'node --test inline.test.mjs' } });
  f.put('plugins/config/config/install.yml', '[]');
  assert.deepEqual(discover(f.root).failures, []);
});

test('does not require src, build.mjs or tests directory for alternative script layouts', (t) => {
  const f = fixture(t);
  f.pkg(undefined, { scripts: { verify: 'npm run build && npm test', build: 'tsc', test: 'node --test index.test.mjs' } });
  assert.deepEqual(discover(f.root).failures, []);
});

for (const patch of [undefined, '', './missing.yml', '../outside.yml']) {
  test(`rejects invalid bundle patch ${JSON.stringify(patch)}`, (t) => {
    const f = fixture(t);
    f.pkg(undefined, { dsh: { bundle: { patch } } });
    assert.ok(discover(f.root).failures.some((failure) => failure.includes('dsh.bundle.patch')));
  });
}

test('does not substitute a hardcoded cordis.patch.yml for a missing declared patch', (t) => {
  const f = fixture(t);
  f.pkg(undefined, { dsh: { bundle: { patch: './another.yml' } } });
  f.put('packages/example/cordis.patch.yml', '[]');
  assert.ok(discover(f.root).failures.some((failure) => failure.includes('./another.yml')));
});

test('requires checker and aggregator self-test files', (t) => {
  const f = fixture(t);
  unlinkSync(path.join(f.root, 'scripts/check-development-standard.mjs'));
  unlinkSync(path.join(f.root, 'scripts/verify-all.test.cjs'));
  unlinkSync(path.join(f.root, 'scripts/dvp-eval-90.mjs'));
  const failures = discover(f.root).failures;
  assert.equal(failures.length, 4); // Unlinked: checker normal + self-test, aggregator self-test, DVP eval-90 selftest; golden fixture is intentionally kept present.
  assert.ok(failures.every((failure) => failure.includes('missing (required check)')));
});

test('discovers all package groups, checker self-test, and separate prototype verification', async (t) => {
  const f = fixture(t);
  for (const group of ['packages', 'plugins', 'apps']) f.pkg(`${group}/example`, { name: `@synthetic/${group}` });
  f.put('prototypes/example/verify.mjs');
  const calls = [];
  const result = await runVerification(f.root, { execute: (command, args, options) => { calls.push({ command, args, options }); return { status: 0 }; }, log() {}, error() {} });
  assert.deepEqual(result.failures, []);
  assert.equal(calls.length, 38);
  assert.equal(calls.filter((call) => call.args.includes('verify')).length, 4);
  assert.equal(calls.filter((call) => call.args.includes('--self-test') || call.args.includes('--selftest')).length, 4);
  assert.ok(result.targets.some((target) => target.name.includes('not product acceptance')));
});

test('missing prototype verifier, malformed manifest and manifestless package fail discovery', (t) => {
  const f = fixture(t);
  f.put('prototypes/missing/index.html');
  f.put('apps/broken/package.json', '{');
  f.put('packages/missing/README.md');
  const failures = discover(f.root).failures;
  assert.ok(failures.some((failure) => failure.includes('prototype missing: verify.mjs missing')));
  assert.ok(failures.some((failure) => failure.includes('invalid package.json')));
  assert.ok(failures.some((failure) => failure.includes('package.json missing')));
});

for (const result of [{ status: 1 }, { status: null, signal: 'SIGTERM' }, { status: 0, error: new Error('spawn failed') }]) {
  test(`failed child cannot pass (${result.signal || result.error?.message || result.status})`, async (t) => {
    const f = fixture(t);
    const actual = await runVerification(f.root, { execute: () => result, log() {}, error() {} });
    assert.equal(actual.failedCommands, 34);
    assert.equal(actual.failures.length, 34);
  });
}

test('a thrown executor error is reported as failure', async (t) => {
  const f = fixture(t);
  const result = await runVerification(f.root, { execute() { throw new Error('cannot spawn'); }, log() {}, error() {} });
  assert.equal(result.failedCommands, 34);
  assert.ok(result.failures.every((failure) => failure.includes('cannot spawn')));
});

test('a rejected executor promise is reported as failure, not an unhandled rejection', async (t) => {
  const f = fixture(t);
  const result = await runVerification(f.root, { execute: () => Promise.reject(new Error('spawn ENOENT')), log() {}, error() {} });
  assert.equal(result.failedCommands, 34);
  assert.ok(result.failures.every((failure) => failure.includes('spawn ENOENT')));
});

test('a timed-out target reports the hang and leaves the containment hook a real pid', async (t) => {
  const f = fixture(t);
  const logs = [];
  // 注入的执行器超时且不带 pid：收尾必须是无操作，而不是去遍历/误杀真实进程。
  const timedOut = () => ({ status: null, signal: 'SIGKILL', error: Object.assign(new Error('spawnSync node ETIMEDOUT'), { code: 'ETIMEDOUT' }) });
  const result = await runVerification(f.root, { execute: timedOut, log: (line) => logs.push(line), error() {} });
  assert.equal(result.failedCommands, 34);
  assert.ok(result.failures.every((failure) => failure.includes('hung — killed after 15m')));
  assert.deepEqual(logs.filter((line) => line.includes('descendant process')), []);
});

test('orphan containment walks the live root tree leaves-first, ignores pre-existing pids, and sweeps stragglers', () => {
  const startedAt = Date.parse('2026-12-05T11:00:00.000Z');
  const table = [
    { pid: 101, parent: 100, createdMs: startedAt + 1000 },
    { pid: 102, parent: 101, createdMs: startedAt + 2000 },
    { pid: 103, parent: 102, createdMs: startedAt + 3000 },
    { pid: 104, parent: 100, createdMs: startedAt + 4000 },
    // 父进程号恰好等于根，但创建于目标启动之前：PID 复用，绝不能误杀。
    { pid: 999, parent: 100, createdMs: startedAt - 60_000 },
    // 无关进程树。
    { pid: 201, parent: 200, createdMs: startedAt + 5000 },
  ];
  // 第二轮进程表里出现漏网者：第一轮终止中间层 103 之前它新拉起的后代。
  const straggler = { pid: 105, parent: 103, createdMs: startedAt + 9000 };
  const tables = [table, [...table, straggler], [...table, straggler]];
  let lookups = 0;
  const killed = [];
  const count = containOrphanedTree(100, startedAt, {
    platform: 'win32',
    list: () => tables[Math.min(lookups++, tables.length - 1)],
    kill: (pid) => killed.push(pid),
  });
  assert.equal(count, 5);
  assert.deepEqual(killed, [103, 102, 104, 101, 105], '自叶向根终止，再以已终止集合为种子复查漏网者');
  assert.equal(lookups, 3, '第三轮无新增即停止');
  assert.equal(containOrphanedTree(100, startedAt, { platform: 'linux', list: () => table, kill() {} }), 0, '非 Windows 不走进程表');
  assert.equal(containOrphanedTree(undefined, startedAt, { platform: 'win32', list: () => table, kill() { assert.fail('不得终止任何进程'); } }), 0);
  assert.equal(containOrphanedTree(100, startedAt, { platform: 'win32', list: () => [], kill() { assert.fail('进程表为空时不得终止任何进程'); } }), 0);
  assert.deepEqual(descendantsOf([100], startedAt, table), [103, 102, 104, 101]);
});

test('process table parsing is column-order independent and understands both datetime shapes', () => {
  const localEpoch = Date.UTC(2026, 11, 5, 11, 11, 5, 555); // 19:11:05.555 +08:00
  assert.equal(dmtfToMs('20261205191105.554630+480'), localEpoch);
  assert.equal(dmtfToMs('20261205191105.000000'), Date.UTC(2026, 11, 5, 19, 11, 5));
  assert.ok(Number.isNaN(dmtfToMs('not-a-date')));
  const wmic = parseProcessCsv('Node,CreationDate,ParentProcessId,ProcessId\r\nA,20261205191105.554630+480,100,101\r\n');
  assert.deepEqual(wmic, [{ Node: 'A', CreationDate: '20261205191105.554630+480', ParentProcessId: '100', ProcessId: '101' }]);
  const cim = parseProcessCsv('"ProcessId","ParentProcessId","CreationDate"\r\n"101","100","/Date(1767225600000)/"\r\n');
  assert.deepEqual(cim, [{ ProcessId: '101', ParentProcessId: '100', CreationDate: '/Date(1767225600000)/' }]);
});

/** 真实链路：node（根，仍存活）→ cmd.exe → node（永不退出）。中间层 cmd 不是 Node 进程，
 *  它的子进程不挂在任何作业对象上——与 verify-all → npm → cmd → npm run test 的真实形态一致。 */
async function orphanChain(t) {
  const { spawn } = require('node:child_process');
  const root = mkdtempSync(path.join(tmpdir(), 'verify-all-orphan-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const parentScript = path.join(root, 'parent.cjs');
  const victimScript = path.join(root, 'victim.cjs');
  const pidFile = path.join(root, 'victim.pid');
  writeFileSync(parentScript, [
    "const { spawn } = require('node:child_process');",
    "spawn('cmd.exe', ['/d', '/c', process.execPath, process.argv[2], process.argv[3]], { stdio: 'ignore' });",
    'setInterval(() => {}, 1000);',
  ].join('\n'));
  writeFileSync(victimScript, [
    "require('node:fs').writeFileSync(process.argv[2], String(process.pid));",
    'setInterval(() => {}, 1000);',
  ].join('\n'));
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const startedAt = Date.now();
  const rootProcess = spawn(process.execPath, [parentScript, victimScript, pidFile], { stdio: 'ignore', windowsHide: true });
  t.after(() => { if (alive(rootProcess.pid)) rootProcess.kill('SIGKILL'); });
  const victimPid = Number(await new Promise((resolve, reject) => {
    const deadline = Date.now() + 30_000;
    const poll = () => {
      if (existsSync(pidFile)) { try { return resolve(readFileSync(pidFile, 'utf8').trim()); } catch { /* mid-write */ } }
      if (Date.now() > deadline) return reject(new Error('descendant did not report its pid'));
      setTimeout(poll, 100);
    };
    poll();
  }));
  t.after(() => { if (alive(victimPid)) process.kill(victimPid, 'SIGKILL'); });
  return { rootProcess, victimPid, alive, startedAt };
}

test('orphan containment terminates a real descendant chain while the root is still alive (Windows)', { skip: process.platform !== 'win32' }, async (t) => {
  const { rootProcess, victimPid, alive, startedAt } = await orphanChain(t);
  assert.ok(alive(victimPid), '孙进程必须在运行');
  const contained = containOrphanedTree(rootProcess.pid, startedAt);
  // 至少是 cmd.exe 中间层与孙进程；控制台宿主等附属子进程也一并计入。
  assert.ok(contained >= 2, `应终止中间层与孙进程，实际 ${contained}`);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(alive(victimPid), false, '孙进程必须被收掉');
  assert.ok(alive(rootProcess.pid), '收尾只动后代，根本身由调用方最后终止');
});

test('killing only the root leaves deeper descendants alive — why containment must precede the root kill (Windows)', { skip: process.platform !== 'win32' }, async (t) => {
  const { rootProcess, victimPid, alive } = await orphanChain(t);
  // 这正是 spawnSync 超时（只终止直接子进程）留下的局面。
  rootProcess.kill('SIGKILL');
  await new Promise((resolve) => rootProcess.once('exit', resolve));
  assert.equal(alive(victimPid), true, '更深的后代成为孤儿并继续运行');
});

test('real subprocesses execute synthetic tooling and prototype checks without recursion', async (t) => {
  const f = fixture(t);
  f.put('prototypes/example/verify.mjs', 'import assert from "node:assert/strict"; import { fileURLToPath } from "node:url"; import path from "node:path"; assert.equal(process.cwd(), path.dirname(fileURLToPath(import.meta.url)));');
  const result = await runVerification(f.root, {
    execute(command, args, options) {
      // A spawned independent test runner must not inherit its parent's worker marker.
      const env = { ...options.env };
      delete env.NODE_TEST_CONTEXT;
      return require('node:child_process').spawnSync(command, args, { ...options, env });
    },
    log() {}, error() {},
  });
  assert.deepEqual(result.failures, []);
  assert.equal(result.targets.length, 35);
});

test('storage-contract adapter retries once when the result file is missing, but not on a real crash', async () => {
  const { readAdapterResult } = await import('./storage-contract/lib/run-adapter.mjs');
  const spawns = [];
  const reads = [];
  const retried = await readAdapterResult({
    name: 'knowledge-sqlite',
    args: ['fake-adapter', 'result.json'],
    cwd: process.cwd(),
    outputFile: 'result.json',
    spawn: (command, args) => { spawns.push(args); return { status: 0, stderr: '' }; },
    read: (file) => {
      reads.push(file);
      if (reads.length === 1) throw Object.assign(new Error(`ENOENT: no such file or directory, open '${file}'`), { code: 'ENOENT' });
      return JSON.stringify({ results: [{ id: 'KNW-CON-01', status: 'PASS' }] });
    },
    remove() {},
    log() {},
  });
  assert.equal(spawns.length, 2, '退出码 0 但结果文件缺失时必须重试一次');
  assert.equal(retried.kind, 'ok');
  assert.deepEqual(retried.rows, [{ id: 'KNW-CON-01', status: 'PASS' }]);

  let crashSpawns = 0;
  const crash = await readAdapterResult({
    name: 'knowledge-sqlite',
    args: ['fake-adapter', 'result.json'],
    cwd: process.cwd(),
    outputFile: 'result.json',
    spawn: () => { crashSpawns += 1; return { status: 1, stderr: 'boom' }; },
    read: () => { assert.fail('适配器崩溃时不得去读结果文件'); },
    remove() {},
    log() {},
  });
  assert.equal(crashSpawns, 1, '真崩溃不重试');
  assert.equal(crash.kind, 'crash');
});

test('supported Node versions preserve minimum 24.9 gate', () => {
  for (const version of ['22.20.0', '24.8.9']) assert.equal(supportedNode(version), false);
  for (const version of ['24.9.0', '24.10.0', '25.0.0']) assert.equal(supportedNode(version), true);
});

test('boundary ratchet baseline must exist and be well formed', (t) => {
  const f = fixture(t);
  assert.deepEqual(discover(f.root).failures, []);
  assert.equal(checkBoundaryBaseline(f.root), null);

  unlinkSync(path.join(f.root, 'scripts/boundary-baseline.json'));
  assert.ok(discover(f.root).failures.some((failure) => failure.includes('boundary-baseline.json missing')));

  f.put('scripts/boundary-baseline.json', '{');
  assert.ok(discover(f.root).failures.some((failure) => failure.includes('invalid JSON')));

  const entry = { rule: 'PACKAGE_SRC_BYPASS', file: 'packages/a/src/x.ts', target: 'packages/b/src/y.js', count: 1, lane: 'P' };
  for (const [broken, expected] of [
    [{ entries: [{ ...entry, count: 0 }] }, 'count must be a positive integer'],
    [{ entries: [{ ...entry, lane: ' ' }] }, 'lane must be a non-empty string'],
    [{ entries: [{ ...entry, target: undefined }] }, 'target must be a non-empty string'],
    [{}, 'entries must be an array'],
    [[], 'expected an object'],
  ]) {
    f.put('scripts/boundary-baseline.json', JSON.stringify(broken));
    assert.ok(discover(f.root).failures.some((failure) => failure.includes(expected)), `${JSON.stringify(broken)} → ${expected}`);
  }
  f.put('scripts/boundary-baseline.json', JSON.stringify({ schemaVersion: 1, entries: [entry] }));
  assert.equal(checkBoundaryBaseline(f.root), null);
  assert.deepEqual(discover(f.root).failures, []);
});

test('boundary ratchet mechanics: empty baseline fails, contracted baseline passes with a hint, new violations fail', async () => {
  const { evaluateBoundary } = await import('./check-development-standard.mjs');
  const violation = { rule: 'PACKAGE_SRC_BYPASS', file: 'packages/a/src/x.ts', target: 'packages/b/src/y.js', detail: 'synthetic' };
  const entry = { rule: violation.rule, file: violation.file, target: violation.target, count: 1 };

  const empty = evaluateBoundary([violation], []);
  assert.equal(empty.unexpected.length, 1, '空基线：存量违规同样失败（未登记即新增）');
  assert.equal(empty.matched, 0);

  const covered = evaluateBoundary([violation], [entry]);
  assert.deepEqual(covered.unexpected, []);

  const contracted = evaluateBoundary([], [entry]);
  assert.deepEqual(contracted.unexpected, [], '基线收缩后源码消失仍应 PASS');
  assert.equal(contracted.stale.length, 1, '收缩需输出提示');

  const raised = evaluateBoundary([violation, violation], [entry]);
  assert.equal(raised.unexpected.length, 1, '基线之外的新违规必须 FAIL');

  const counted = evaluateBoundary([violation, violation], [{ ...entry, count: 2 }]);
  assert.deepEqual(counted.unexpected, []);
});
