// Synthetic-only regression tests: never executes the repository-wide gate.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, mkdirSync, writeFileSync, rmSync, unlinkSync, existsSync, readFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { discover, runVerification, runGate, resolveOnly, supportedNode, checkBoundaryBaseline, executeTarget, containOrphanedTree, descendantsOf, dmtfToMs, parseProcessCsv, cleanupTestDatabases, killProcessTree, INNER_TEST_CONCURRENCY } = require('./verify-all.cjs');
const { buildIsolatedPgEnv } = require('./lib/isolated-pg-env.cjs');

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
  put('scripts/lib/owned-dir.test.mjs', 'process.exit(0);');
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
  put('scripts/sync-model-routes.test.cjs', 'process.exit(0);');
  put('scripts/doc-generational-gate.test.mjs', 'process.exit(0);');
  put('scripts/doc-generational-gate.mjs', 'process.exit(0);');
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
  assert.equal(calls.length, 40);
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
    assert.equal(actual.failedCommands, 36);
    assert.equal(actual.failures.length, 36);
  });
}

test('a thrown executor error is reported as failure', async (t) => {
  const f = fixture(t);
  const result = await runVerification(f.root, { execute() { throw new Error('cannot spawn'); }, log() {}, error() {} });
  assert.equal(result.failedCommands, 36);
  assert.ok(result.failures.every((failure) => failure.includes('cannot spawn')));
});

test('a rejected executor promise is reported as failure, not an unhandled rejection', async (t) => {
  const f = fixture(t);
  const result = await runVerification(f.root, { execute: () => Promise.reject(new Error('spawn ENOENT')), log() {}, error() {} });
  assert.equal(result.failedCommands, 36);
  assert.ok(result.failures.every((failure) => failure.includes('spawn ENOENT')));
});

test('a vanished target process is recorded as an interrupted failure, no timeout involved', async (t) => {
  const f = fixture(t);
  const logs = [];
  // executeTarget 的自检探测（30 秒一次）看到 ESRCH 且无 close 事件时以该错误收尾；
  // 这里注入同形结果，验证 runVerification 把它如实记进失败清单，而不是当成假跑。
  const vanished = () => ({ status: null, error: new Error('target process vanished (interrupted/crashed) without close event') });
  const result = await runVerification(f.root, { execute: vanished, log: (line) => logs.push(line), error() {} });
  assert.equal(result.failedCommands, 36);
  assert.ok(result.failures.every((failure) => failure.includes('target process vanished (interrupted/crashed) without close event')));
  assert.deepEqual(logs.filter((line) => line.includes('descendant process')), []);
});

test('START and DONE markers bracket every target with its captured output tail', async (t) => {
  const f = fixture(t);
  const logs = [];
  const result = await runVerification(f.root, {
    execute: () => ({ status: 0, output: ['captured tail line'] }),
    log: (line) => logs.push(line),
    error() {},
  });
  assert.deepEqual(result.failures, []);
  assert.equal(logs.filter((line) => line.startsWith('== START ')).length, 36);
  assert.equal(logs.filter((line) => line.startsWith('== DONE ')).length, 36);
  assert.ok(logs.includes('== START development standard check =='));
  assert.ok(logs.some((line) => /^== DONE development standard check \(exit 0, \d+m\d{2}s\) ==$/.test(line)));
  assert.equal(logs.filter((line) => line === 'captured tail line').length, 36);
});

test('heartbeat lines mark alive targets every 5 minutes with captured case counts, not on every 30s probe', async (t) => {
  const f = fixture(t);
  const logs = [];
  const probes = (command, args, options, onProbe) => {
    // 模拟 executeTarget：探测回调携带该目标已捕获输出里的 ✔/✖ 计数。
    onProbe({ elapsedMs: 30_000, passCount: 3, failCount: 1 });
    onProbe({ elapsedMs: 5 * 60_000, passCount: 12, failCount: 4 });
    onProbe({ elapsedMs: 10 * 60_000, passCount: 20, failCount: 8 });
    return { status: 0, output: [] };
  };
  const result = await runVerification(f.root, { execute: probes, log: (line) => logs.push(line), error() {} });
  assert.deepEqual(result.failures, []);
  const heartbeats = logs.filter((line) => line.startsWith('[heartbeat] '));
  assert.equal(heartbeats.filter((line) => line.endsWith(' alive 5m ✔12 ✖4')).length, 36);
  assert.equal(heartbeats.filter((line) => line.endsWith(' alive 10m ✔20 ✖8')).length, 36);
  assert.equal(heartbeats.filter((line) => line.includes(' alive 0m')).length, 0, '30 秒的探测不打心跳');
});

test('executeTarget counts ✔/✖ incrementally from captured output, surviving ring truncation, and reports them on probe', async (t) => {
  const readyFile = path.join(tmpdir(), `verify-all-counts-ready-${process.pid}-${Date.now()}`);
  const exitFile = `${readyFile}-exit`;
  t.after(() => { for (const file of [readyFile, exitFile]) { try { unlinkSync(file); } catch { /* not created */ } } });
  const childScript = [
    "const fs = require('node:fs');",
    "process.stdout.write('✔ pass one\\n');",
    "for (let i = 0; i < 210; i++) process.stdout.write(`plain ${i}\\n`);",
    "process.stdout.write('✔ pass two\\n');",
    "process.stderr.write('✖ fail via stderr\\n');",
    `fs.writeFileSync(${JSON.stringify(readyFile)}, '1');`,
    `const poll = setInterval(() => { if (fs.existsSync(${JSON.stringify(exitFile)})) process.exit(0); }, 50);`,
    "poll.unref();",
    "setInterval(() => {}, 1000);",
  ].join('\n');
  // 只 mock 父进程的探测定时器：探测只在 tick 时触发，输出到达后再驱动它。
  t.mock.timers.enable({ apis: ['setInterval'] });
  let probe = null;
  const pending = executeTarget(process.execPath, ['-e', childScript], { stdio: ['ignore', 'pipe', 'pipe'] }, (payload) => { probe = payload; });
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    if (probe && probe.passCount === 2 && probe.failCount === 1) break;
    t.mock.timers.tick(30_000);
  }
  assert.deepEqual(probe, { elapsedMs: probe.elapsedMs, passCount: 2, failCount: 1 }, '探测回调带 ✔2 ✖1（环形截断丢旧行不丢计数）');
  writeFileSync(exitFile, '1');
  const result = await pending;
  assert.equal(result.status, 0);
  assert.ok(result.output.length <= 200, '环形截断仍只留最后 200 行');
  assert.ok(!result.output.some((line) => line.includes('✔ pass one')), '带计数的首行已被环形截断丢弃');
  assert.ok(result.output.some((line) => line.includes('✔ pass two')), '尾行仍在 output 里');
});

test('the worker pool runs up to `concurrency` normal targets plus one mutex target at once', async (t) => {
  const f = fixture(t);
  let active = 0;
  let normalActive = 0;
  let normalPeak = 0;
  let peak = 0;
  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const result = await runVerification(f.root, {
    concurrency: 4,
    async execute(command, args) {
      const mutex = args.some((arg) => String(arg).includes('storage-contract'));
      peak = Math.max(peak, active += 1);
      if (!mutex) normalPeak = Math.max(normalPeak, normalActive += 1);
      await delay(20);
      active -= 1;
      if (!mutex) normalActive -= 1;
      return { status: 0 };
    },
    log() {},
    error() {},
  });
  assert.deepEqual(result.failures, []);
  assert.equal(normalPeak, 4, `30 个普通目标应跑满 concurrency=4 的池，实际峰值 ${normalPeak}`);
  assert.equal(peak, 5, '池跑满之外互斥类还可同时跑 1 个');
});

test('storage contract targets never overlap while pooled targets run concurrently', async (t) => {
  const f = fixture(t);
  let active = 0;
  let normalActive = 0;
  let mutexActive = 0;
  let peak = 0;
  let mixed = false;
  let overlap = false;
  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const result = await runVerification(f.root, {
    concurrency: 6,
    async execute(command, args) {
      const mutex = args.some((arg) => String(arg).includes('storage-contract'));
      active += 1;
      peak = Math.max(peak, active);
      if (mutex) mutexActive += 1;
      else normalActive += 1;
      if (mutexActive > 0 && normalActive > 0) mixed = true;
      if (mutexActive > 1) overlap = true;
      await delay(20);
      active -= 1;
      if (mutex) mutexActive -= 1;
      else normalActive -= 1;
      return { status: 0 };
    },
    log() {},
    error() {},
  });
  assert.deepEqual(result.failures, []);
  assert.equal(overlap, false, '互斥类任一时刻至多 1 个在跑');
  assert.ok(peak > 1, `普通目标应当并发，实际峰值 ${peak}`);
  assert.ok(mixed, '互斥类与普通类应能同时运行');
});

test('invalid concurrency is rejected before any target runs', async (t) => {
  const f = fixture(t);
  await assert.rejects(() => runVerification(f.root, { concurrency: 0, log() {}, error() {} }), /concurrency must be a positive integer/);
  await assert.rejects(() => runVerification(f.root, { concurrency: 2.5, log() {}, error() {} }), /concurrency must be a positive integer/);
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

test('killProcessTree shells out to taskkill /PID /T /F on Windows and rejects invalid pids', () => {
  const calls = [];
  const spawnImpl = (command, args, options) => { calls.push({ command, args, options }); return { status: 0 }; };
  assert.equal(killProcessTree(4242, 'win32', spawnImpl), true);
  assert.deepEqual(calls, [{ command: 'taskkill', args: ['/PID', '4242', '/T', '/F'], options: { timeout: 30_000, windowsHide: true } }]);
  assert.equal(killProcessTree(4242, 'win32', () => ({ status: 128 })), false, 'taskkill 非 0 = 未发出终止指令');
  for (const pid of [0, -1, undefined, NaN]) {
    assert.equal(killProcessTree(pid, 'win32', () => { assert.fail(`非法 pid ${pid} 不得拉起 taskkill`); }), false);
  }
});

test('killProcessTree off Windows keeps the kill-group contract and reports false when the target is gone', () => {
  // 本机不存在 99999999 这个进程/进程组：负 pid 组杀与单杀都应抛 ESRCH → 返回 false，不抛错。
  assert.equal(killProcessTree(99_999_999, 'linux'), false);
});

test('budget abort tree-kills the whole descendant chain and settles on the direct child close, not a lost grandchild (Windows)', { skip: process.platform !== 'win32' }, async (t) => {
  const { spawn } = require('node:child_process');
  const root = mkdtempSync(path.join(tmpdir(), 'verify-all-abort-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const victimScript = path.join(root, 'victim.cjs');
  const midScript = path.join(root, 'mid.cjs');
  const pidFile = path.join(root, 'victim.pid');
  writeFileSync(victimScript, [
    "require('node:fs').writeFileSync(process.argv[2], String(process.pid));",
    'setInterval(() => {}, 1000);',
  ].join('\n'));
  // 真实链路：node（目标根）→ cmd.exe → node（永不退出的孙进程）。cmd 不是 Node 进程，
  // 与 verify-all → npm → cmd → npm run test 的形态一致：只有整树终止能收掉孙进程。
  writeFileSync(midScript, [
    "const { spawn } = require('node:child_process');",
    "spawn('cmd.exe', ['/d', '/c', process.execPath, process.argv[2], process.argv[3]], { stdio: 'ignore' });",
    'setInterval(() => {}, 1000);',
  ].join('\n'));
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const controller = new AbortController();
  const pending = executeTarget(process.execPath, [midScript, victimScript, pidFile], { stdio: ['ignore', 'pipe', 'pipe'], signal: controller.signal });
  const victimPid = Number(await new Promise((resolve, reject) => {
    const deadline = Date.now() + 30_000;
    const poll = () => {
      if (existsSync(pidFile)) { try { return resolve(readFileSync(pidFile, 'utf8').trim()); } catch { /* mid-write */ } }
      if (Date.now() > deadline) return reject(new Error('descendant did not report its pid'));
      setTimeout(poll, 100);
    };
    poll();
  }));
  assert.ok(alive(victimPid), '孙进程必须在运行');
  t.after(() => { if (alive(victimPid)) process.kill(victimPid, 'SIGKILL'); });
  controller.abort();
  // 落定只等直接子进程 close，不等失联孙进程自行退出；孙进程由 taskkill /T 收掉。
  const result = await Promise.race([
    pending,
    new Promise((resolve, reject) => setTimeout(() => reject(new Error('abort 后未在直接子进程 close 时落定')), 15_000)),
  ]);
  assert.ok(result.signal === 'SIGTERM' || (result.status !== 0 && result.status !== null), `直接子进程被终止（status ${result.status} / signal ${result.signal}）`);
  const deadline = Date.now() + 10_000;
  while (alive(victimPid) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(alive(victimPid), false, 'taskkill /T 必须把孙进程一并收掉');
});

test('outer concurrency 6 no longer multiplies into nested test concurrency: every target gets EC_TEST_CONCURRENCY=1', async (t) => {
  const f = fixture(t);
  const previous = process.env.EC_TEST_CONCURRENCY;
  process.env.EC_TEST_CONCURRENCY = '6'; // 模拟外层把 6 一路传下来的旧形态
  t.after(() => {
    if (previous === undefined) delete process.env.EC_TEST_CONCURRENCY; else process.env.EC_TEST_CONCURRENCY = previous;
  });
  const envs = [];
  const result = await runVerification(f.root, {
    concurrency: 6,
    execute: (command, args, options) => { envs.push({ ...options.env }); return { status: 0 }; },
    log() {}, error() {},
  });
  assert.deepEqual(result.failures, []);
  assert.equal(INNER_TEST_CONCURRENCY, 1);
  assert.equal(envs.length, 36);
  for (const env of envs) {
    assert.equal(env.EC_TEST_CONCURRENCY, '1', '内层并发压到单一预算，不再继承外层的 6');
    assert.notEqual(env.EC_TEST_CONCURRENCY, '6');
  }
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
  assert.equal(result.targets.length, 37);
});

test('storage-contract adapter retries once when the result file is missing, but not on a real crash', async () => {
  const { readAdapterResult } = await import('./storage-contract/lib/run-adapter.mjs');
  const spawns = [];
  const reads = [];
  const retried = await readAdapterResult({
    name: 'knowledge-pg',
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
    name: 'knowledge-pg',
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

test('post-run cleanup invokes the sweeper with --yes, prints one summary line, and never changes the exit code', () => {
  const calls = [];
  const logs = [];
  const exitCodeBefore = process.exitCode;
  const summary = 'cleaned=12 failed=0 kept(protected)=34';
  cleanupTestDatabases({
    spawn: (command, args, options) => {
      calls.push({ command, args, options });
      return { status: 0, stdout: `DROP x ✓\n${summary}\n`, stderr: '' };
    },
    log: (line) => logs.push(line),
  });
  assert.equal(calls.length, 1, '收尾恰好调用一次清扫');
  assert.equal(calls[0].command, process.execPath);
  assert.equal(calls[0].args.at(-1), '--yes');
  assert.ok(calls[0].args.some((arg) => String(arg).endsWith('cleanup-test-databases.mjs')));
  assert.equal(calls[0].options.timeout, 10 * 60_000);
  assert.equal(logs.filter((line) => line.includes(summary)).length, 1, '结果只打一行摘要');
  assert.equal(process.exitCode, exitCodeBefore, '清扫成功不改退出码');

  // 超时/失败同样只进摘要行，不上抛、不改退出码。
  cleanupTestDatabases({
    spawn: () => ({ status: null, signal: 'SIGTERM', stdout: '', stderr: '', error: Object.assign(new Error('spawn timed out'), { code: 'ETIMEDOUT' }) }),
    log: (line) => logs.push(line),
  });
  assert.ok(logs.some((line) => line.startsWith('[cleanup] ') && line.includes('spawn timed out')));
  assert.equal(process.exitCode, exitCodeBefore, '清扫超时不改退出码');

  cleanupTestDatabases({
    spawn: () => { throw new Error('spawn ENOENT'); },
    log: (line) => logs.push(line),
  });
  assert.ok(logs.some((line) => line.includes('spawn ENOENT')));
  assert.equal(process.exitCode, exitCodeBefore, '清扫无法拉起也不改退出码');
});

/** 合成隔离 env：buildIsolatedPgEnv 是纯函数，不连任何实例；值全是本轮标记，不含真实凭据。 */
function syntheticPgEnv() {
  return buildIsolatedPgEnv(process.env, {
    host: '127.0.0.1',
    port: 24931,
    user: 'ec_dsh_test',
    password: 'synthetic-round-marker-not-a-credential',
    database: 'ec_clinical_test',
    tmpDir: path.join(tmpdir(), `synthetic-pg-tmp-${process.pid}`),
    pgBin: path.join('synthetic', 'pg', 'bin'),
    psqlBin: path.join('synthetic', 'pg', 'bin', 'psql'),
    runId: 'synthetic0001',
  });
}

test('runGate runs the whole gate inside an isolated PG round and passes that env to every spawn', async (t) => {
  const f = fixture(t);
  const calls = [];
  const logs = [];
  const pgEnv = syntheticPgEnv();
  const result = await runGate(f.root, {
    withBudget: null,
    withPg: (root, callback, options) => {
      assert.equal(root, f.root);
      assert.equal(typeof options.log, 'function', '隔离运行器收到日志通道');
      return callback(pgEnv);
    },
    execute: (command, args, options) => { calls.push(options.env); return { status: 0 }; },
    log: (line) => logs.push(line),
    error() {},
  });
  assert.deepEqual(result.failures, []);
  assert.equal(calls.length, 36, '全部目标都在隔离轮内执行');
  for (const env of calls) {
    assert.equal(env.EC_TEST_PG_RUN, 'synthetic0001');
    assert.equal(env.PGHOST, '127.0.0.1');
    assert.equal(env.PGDATABASE, 'ec_clinical_test');
    assert.equal(env.DATABASE_URL, pgEnv.DATABASE_URL);
    assert.equal(env.KNOWLEDGE_PG_URL, pgEnv.KNOWLEDGE_PG_URL);
    assert.equal(env.TEMP, pgEnv.TEMP, 'TEMP 三键统一指向本轮临时目录');
    assert.ok(env.PATH.startsWith(`${path.dirname(process.execPath)}${path.delimiter}`), 'node 目录仍在 PATH 最前');
  }
  assert.ok(!logs.join('\n').includes('synthetic-round-marker-not-a-credential'), '日志不落口令');
});

test('runGate wires budgetOptions disk thresholds into the withPg options so the pre-start check matches the budget', async (t) => {
  const f = fixture(t);
  const optionsSeen = [];
  const result = await runGate(f.root, {
    withBudget: null,
    budgetOptions: { maxGrowthBytes: 24 * 1024 ** 3 },
    withPg: (root, callback, options) => {
      optionsSeen.push(options);
      return callback(syntheticPgEnv());
    },
    execute: () => ({ status: 0 }),
    log() {}, error() {},
  });
  assert.deepEqual(result.failures, []);
  assert.equal(optionsSeen.length, 1);
  assert.equal(optionsSeen[0].maxGrowthBytes, 24 * 1024 ** 3, '整轮 growth 预算透传进隔离运行器预检');
  assert.equal(optionsSeen[0].minFreeBytes, undefined, 'minFree 未传时落回 isolated-pg 默认（8GiB）');
});

test('isolated PG startup failure fails the gate before any target runs', async (t) => {
  const f = fixture(t);
  let ran = false;
  await assert.rejects(() => runGate(f.root, {
    withBudget: null,
    withPg: () => { throw new Error('pg_ctl 启动失败（exit ERR）'); },
    execute: () => { ran = true; return { status: 0 }; },
    log() {}, error() {},
  }), /pg_ctl 启动失败/);
  assert.equal(ran, false, '实例没起来就绝不执行任何目标');
});

test('shutdown/recycle failure after a fully passing run still fails the gate', async (t) => {
  const f = fixture(t);
  let passed = 0;
  await assert.rejects(() => runGate(f.root, {
    withBudget: null,
    async withPg(root, callback) {
      passed = (await callback(syntheticPgEnv())).targets.length; // 目标全过
      throw new Error('无法确认隔离实例已停止（pg_ctl status ERR），保留现场供排查');
    },
    execute: () => ({ status: 0 }),
    log() {}, error() {},
  }), /无法确认隔离实例已停止/);
  assert.equal(passed, 36, '目标全过也不算整体成功：运行器必须正常收尾');
});

test('isolated keys beat the parent env and survive task mutation; process.env is never rewritten', async (t) => {
  const f = fixture(t);
  const previous = { DATABASE_URL: process.env.DATABASE_URL, PGHOST: process.env.PGHOST, TEMP: process.env.TEMP };
  process.env.DATABASE_URL = 'postgres://shared.example:5432/legacy';
  process.env.PGHOST = 'shared.example';
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  const pgEnv = syntheticPgEnv();
  const snapshot = { ...pgEnv };
  const envs = [];
  const result = await runGate(f.root, {
    withBudget: null,
    withPg: (root, callback) => callback(pgEnv),
    execute: (command, args, options) => {
      envs.push({ ...options.env });
      if (envs.length === 1) {
        options.env.PGHOST = 'hacked.example';
        options.env.EC_TEST_PG_RUN = 'tampered';
        options.env.DATABASE_URL = 'postgres://hacked.example/x';
      }
      return { status: 0 };
    },
    log() {}, error() {},
  });
  assert.deepEqual(result.failures, []);
  assert.equal(envs.length, 36);
  for (const env of envs) {
    assert.equal(env.PGHOST, '127.0.0.1', '隔离键不被父环境或任务覆盖');
    assert.equal(env.EC_TEST_PG_RUN, 'synthetic0001');
    assert.equal(env.DATABASE_URL, pgEnv.DATABASE_URL);
    assert.notEqual(env.DATABASE_URL, 'postgres://shared.example:5432/legacy');
  }
  assert.deepEqual(pgEnv, snapshot, '任务改写不污染隔离基线');
  assert.equal(process.env.DATABASE_URL, 'postgres://shared.example:5432/legacy', '父环境绝不被改写');
  assert.equal(process.env.PGHOST, 'shared.example');
});

test('the default gate path no longer auto-invokes the reverse cleanup sweeper', async (t) => {
  const f = fixture(t);
  const spawns = [];
  const result = await runGate(f.root, {
    withBudget: null,
    withPg: (root, callback) => callback(syntheticPgEnv()),
    execute: (command, args) => { spawns.push(args); return { status: 0 }; },
    log() {}, error() {},
  });
  assert.deepEqual(result.failures, []);
  assert.ok(spawns.length > 0);
  assert.ok(spawns.every((args) => !args.some((arg) => String(arg).includes('cleanup-test-databases'))), '默认路径不再自动清库');
});

test('budget abort stops new dispatches, notifies running children, and fails the gate', async (t) => {
  const f = fixture(t);
  const { spawn } = require('node:child_process');
  const dispatches = [];
  const closedAt = [];
  // 假预算（同真实 withPgRunBudget 契约）：callback(signal)，触发 abort，等回调收尾才抛
  const fakeBudget = async (env, callback, options) => {
    const controller = new AbortController();
    const roundPromise = callback(controller.signal);
    await new Promise((resolve) => setTimeout(resolve, 100)); // 放第一批目标启动
    controller.abort();
    const round = await roundPromise; // 等在跑子进程 close 收齐才收尾
    assert.ok(round.failures.some((failure) => failure.includes('not dispatched')), '取消后剩余目标如实记账');
    throw new Error('pg run budget exhausted');
  };
  // 假执行器：真子进程挂住，直到被 signal 通知才退出，close 时间留证
  const executor = (command, args, options) => new Promise((resolve) => {
    dispatches.push(args);
    let settled = false;
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], { stdio: 'ignore', windowsHide: true });
    const finish = (result) => {
      if (settled) return;
      settled = true;
      closedAt.push(Date.now());
      resolve(result);
    };
    child.once('close', (code, signalArg) => finish({ status: code, signal: signalArg }));
    child.once('error', (error) => finish({ status: null, error }));
    const onAbort = () => { try { child.kill(); } catch { /* already gone */ } };
    if (options.signal.aborted) onAbort();
    else options.signal.addEventListener('abort', onAbort);
  });
  let settledAt = 0;
  await assert.rejects(async () => {
    try {
      await runGate(f.root, { withPg: (root, callback) => callback(syntheticPgEnv()), withBudget: fakeBudget, concurrency: 1, execute: executor, log() {}, error() {} });
    } finally {
      settledAt = Date.now();
    }
  }, /pg run budget exhausted/);
  assert.equal(dispatches.length, 2, '取消后不再派发新目标（池 1 + 互斥 1）');
  for (const time of closedAt) assert.ok(settledAt >= time, 'close 收齐后才交还 PG');
});

test('a budget that never aborts leaves the round untouched — no premature teardown', async (t) => {
  const f = fixture(t);
  const seen = [];
  const calmBudget = async (env, callback, options) => {
    const controller = new AbortController();
    const result = await callback(controller.signal);
    assert.equal(controller.signal.aborted, false, '正常完成不触发取消');
    options.log(`[budget] within budget: ${result.failures.length} failures`);
    return result; // 不抛：预算未超限
  };
  const result = await runGate(f.root, {
    withPg: (root, callback) => callback(syntheticPgEnv()),
    withBudget: calmBudget,
    execute: (command, args, options) => { seen.push(options.env.EC_TEST_PG_RUN); return { status: 0 }; },
    log() {}, error() {},
  });
  assert.deepEqual(result.failures, []);
  assert.equal(seen.length, 36);
  assert.ok(seen.every((run) => run === 'synthetic0001'), '整轮都在同一隔离 PG 内');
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

test('预算模块缺失或导出损坏一律硬失败，绝不静默按无预算继续', async (t) => {
  const { defaultPgRunBudget } = require('./verify-all.cjs');
  const notFound = Object.assign(new Error("Cannot find module './lib/pg-run-budget.cjs'"), { code: 'MODULE_NOT_FOUND' });
  assert.throws(() => defaultPgRunBudget(() => {}, () => { throw notFound; }), /预算模块.*缺失.*拒绝无预算跑门禁/, 'MODULE_NOT_FOUND 必须硬失败');
  const badExport = { withPgRunBudget: 'not-a-function' };
  assert.throws(() => defaultPgRunBudget(() => {}, () => badExport), /未导出 withPgRunBudget.*拒绝无预算跑门禁/, '导出损坏必须硬失败');
  const fake = async () => {};
  assert.equal(defaultPgRunBudget(() => {}, () => ({ withPgRunBudget: fake })), fake, '模块健康时原样返回 withPgRunBudget');
  const real = defaultPgRunBudget(() => {});
  assert.equal(typeof real, 'function', '仓库内真实预算模块必须存在且可用');
});

test('resolveOnly parses --only value form, inline form and EC_VERIFY_ONLY, dropping blank items', () => {
  assert.equal(resolveOnly(['node', 'verify-all'], {}), null, '缺省返回 null');
  assert.deepEqual(resolveOnly(['node', 'verify-all', '--only', ' a , ,b '], {}), ['a', 'b'], '逗号分隔、去空白、丢空项');
  assert.deepEqual(resolveOnly(['node', 'verify-all', '--only=d'], {}), ['d'], '内联等号写法');
  assert.deepEqual(resolveOnly(['node', 'verify-all'], { EC_VERIFY_ONLY: ' dvp , ' }), ['dvp'], 'env 回退');
  assert.equal(resolveOnly(['node', 'verify-all', '--only', ' , '], {}), null, '裁剪后只剩空项视为未指定');
  assert.deepEqual(resolveOnly(['node', 'verify-all', '--only=cli'], { EC_VERIFY_ONLY: 'env' }), ['cli'], 'CLI 优先于 env');
});

test('runGate with --only runs only matching targets and announces the subset after the first START', async (t) => {
  const f = fixture(t);
  const executed = [];
  const logs = [];
  const result = await runGate(f.root, {
    withBudget: null,
    only: ['DVP'],
    withPg: (root, callback) => callback(syntheticPgEnv()),
    execute: (command, args) => { executed.push(args); return { status: 0 }; },
    log: (line) => logs.push(line),
    error() {},
  });
  assert.deepEqual(result.failures, []);
  assert.equal(result.targets.length, 3, '只保留名字含任一子串的目标');
  assert.ok(result.targets.every((target) => target.name.includes('DVP')));
  assert.equal(executed.length, 3, '只执行匹配目标');
  const firstStart = logs.findIndex((line) => line.startsWith('== START'));
  assert.notEqual(firstStart, -1);
  assert.equal(logs[firstStart + 1], '== ONLY DVP ==', 'ONLY 行紧跟首个 START 行');
  assert.ok(logs.some((line) => line.includes('3/3 verification commands passed')), '汇总按过滤后的目标数计');
});

test('runGate with --only that matches no target fails before the isolated PG starts', async (t) => {
  const f = fixture(t);
  let pgEntered = false;
  let executed = 0;
  await assert.rejects(() => runGate(f.root, {
    withBudget: null,
    only: ['no-such-substring'],
    withPg: (root, callback) => { pgEntered = true; return callback(syntheticPgEnv()); },
    execute: () => { executed += 1; return { status: 0 }; },
    log() {}, error() {},
  }), (error) => {
    assert.ok(error.message.includes('--only no-such-substring matched no verification target'), '报错点名过滤子串');
    assert.ok(error.message.includes('available targets:'), '一行列出可用目标名');
    assert.ok(error.message.includes('development standard check'), '可用目标里含已知目标名');
    return true;
  });
  assert.equal(pgEntered, false, '过滤为空绝不进入隔离 PG');
  assert.equal(executed, 0, '过滤为空绝不执行目标');
});
