'use strict';
// Linux engineering regression. The three Windows-specific tests in verify-all.test.cjs remain required.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { mkdtempSync, readFileSync, writeFileSync, mkdirSync, existsSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { executeTarget } = require('./verify-all.cjs');
const { trackOwnedGroup } = require('./lib/owned-linux-process-group.cjs');
const { withPgRunBudget, MARKER_FILE, MARKER_OWNER, PgRunBudgetError } = require('./lib/pg-run-budget.cjs');

const linux = { skip: process.platform !== 'linux', timeout: 20_000 };
const runId = 'a61b175510b8';
async function until(check) {
  const deadline = Date.now() + 5000;
  while (!check()) {
    if (Date.now() > deadline) assert.fail('timed out waiting for the private process fixture');
    await delay(25);
  }
}
function running(pid) {
  try {
    const s = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return !['X', 'Z', 'x'].includes(s[s.lastIndexOf(')') + 2]);
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ESRCH') return false;
    throw e;
  }
}

// No shared PG or system processes. The statfs samples below exercise the real
// cancellation callback using temporary synthetic budget counters only.
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'verify-tree-'));
  const script = join(dir, 'child.cjs');
  const ready = join(dir, 'ready');
  const stop = join(dir, 'stop');
  const temp = join(dir, 'tmp');
  mkdirSync(temp);
  mkdirSync(join(dir, 'data', 'base'), { recursive: true });
  writeFileSync(join(dir, MARKER_FILE), JSON.stringify({ owner: MARKER_OWNER, runId }));
  writeFileSync(script, `
    const fs = require('node:fs');
    const { join } = require('node:path');
    const { spawn } = require('node:child_process');
    const ancestors = process.argv.slice(2).map(Number);
    ancestors.push(process.pid);
    if (ancestors.length < 3) {
      spawn(process.execPath, [__filename, ...ancestors], {stdio: 'ignore'});
    } else {
      fs.writeFileSync(join(__dirname,'ready.tmp'), JSON.stringify(ancestors));
      fs.renameSync(join(__dirname,'ready.tmp'), join(__dirname,'ready'));
    }
    const deadline = Date.now() + 12000;
    setInterval(() => {
      if (Date.now() > deadline || fs.existsSync(join(__dirname, 'stop')) || !fs.existsSync(__filename)) process.exit(0);
    }, 30);
  `);
  const pids = () => JSON.parse(readFileSync(ready, 'utf8'));
  const allStopped = () => !pids().some(running);
  t.after(async () => {
    try {
      writeFileSync(stop, '');
      if (existsSync(ready)) await until(allStopped);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  return { script, ready, pids, allStopped, env: { TMP: temp, PGHOST: '127.0.0.1', EC_TEST_PG_RUN: runId } };
}

test('live owner reaps its entire private Linux subtree without affecting another group', linux, async (t) => {
  const a = fixture(t);
  const b = fixture(t);
  const first = spawn(process.execPath, [a.script], { detached: true, stdio: 'ignore' });
  const other = spawn(process.execPath, [b.script], { detached: true, stdio: 'ignore' });
  const group = trackOwnedGroup(first);
  const sibling = trackOwnedGroup(other);
  await until(() => existsSync(a.ready) && existsSync(b.ready));
  assert.equal(group.pid, a.pids()[0]);
  assert.ok(a.pids().every(running) && b.pids().every(running));
  const closed = once(first, 'close');
  assert.equal(group.terminate(), true);
  assert.deepEqual(await closed, [null, 'SIGKILL']);
  await until(a.allStopped);
  assert.equal(group.isCurrent(), false);
  assert.equal(group.terminate(), false);
  assert.ok(b.pids().every(running));
  assert.ok(sibling.terminate());
  await until(b.allStopped);
});

test('killing just the root leaves the Linux descendants alive, cleaned cooperatively', linux, async (t) => {
  const f = fixture(t);
  const child = spawn(process.execPath, [f.script], { detached: true, stdio: 'ignore' });
  const group = trackOwnedGroup(child);
  await until(() => existsSync(f.ready));
  assert.ok(group.isCurrent());
  const closed = once(child, 'close');
  assert.ok(child.kill('SIGKILL'));
  await closed;
  assert.ok(f.pids().slice(1).every(running));
  assert.equal(group.terminate(), false); // dead owner cannot authorize a new kill
});

test('Linux PG budget cancellation closes the direct child and stops both descendants', linux, async (t) => {
  const f = fixture(t);
  let result;
  await assert.rejects(withPgRunBudget(f.env, async signal => {
    result = await executeTarget(process.execPath, [f.script], { stdio: ['ignore', 'pipe', 'pipe'], signal });
  }, {
    statfs: () => ({ bsize: 4096, bavail: (existsSync(f.ready) ? 2 : 100) * 262144 }),
    sampleMs: 25, countDatabases: () => 1,
  }), PgRunBudgetError);
  assert.equal(result.pid, f.pids()[0]);
  assert.ok(['SIGTERM', 'SIGKILL'].includes(result.signal));
  await until(f.allStopped);
});

test('a shared Linux group or plain pid is never an owned session', linux, async () => {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 100)'], { stdio: 'ignore' });
  const closed = once(child, 'close');
  assert.throws(() => trackOwnedGroup({pid: child.pid}), TypeError);
  assert.equal(trackOwnedGroup(child).terminate(), false);
  assert.deepEqual(await closed, [0, null]);
});

test('cancellation before a Linux launch does not start a subprocess', linux, async (t) => {
  const f = fixture(t);
  const controller = new AbortController();
  controller.abort();
  const result = await executeTarget(process.execPath, [f.script], { stdio: 'ignore', signal: controller.signal });
  assert.equal(result.pid, undefined);
  assert.match(result.error.message, /cancelled before launch/);
  assert.equal(existsSync(f.ready), false);
});

test('Linux owner exit reaps its own session with descendants still running', linux, async (t) => {
  const f = fixture(t);
  const owner = spawn(process.execPath, ['-e', `
    const {executeTarget} = require(process.argv[1]);
    const controller = new AbortController();
    executeTarget(process.execPath, [process.argv[2]], {stdio:'ignore', signal: controller.signal});
    setInterval(() => {
      if (require('node:fs').existsSync(process.argv[3])) process.exit(130);
    }, 20);
    setTimeout(() => process.exit(143), 10000);
  `, require.resolve('./verify-all.cjs'), f.script, f.ready], { stdio: 'ignore' });
  assert.deepEqual(await once(owner, 'close'), [130, null]);
  await until(f.allStopped);
});

test('Windows evidence requires three distinct real test names and no skips', () => {
  const { allPassed, expected } = require('./verify-windows-process-tree.cjs');
  const testFile = readFileSync(require.resolve('./verify-all.test.cjs'), 'utf8');
  const records = expected.map(name => ({name, status: 'PASS'}));
  for (const name of expected) assert.ok(testFile.includes(`test('${name}'`));
  assert.ok(allPassed(records));
  assert.equal(allPassed(records.slice(1)), false);
  assert.equal(allPassed([records[0], records[0], records[2]]), false);
  assert.equal(allPassed([...records, {name: 'unexpected', status: 'FAIL'}]), false);
  for (const status of ['SKIP', 'FAIL']) {
    assert.equal(allPassed([{...records[0], status}, ...records.slice(1)]), false);
  }
});

test('exited Linux leader with inherited pipes fails promptly without signalling an orphan', linux, async (t) => {
  const f = fixture(t);
  const controller = new AbortController();
  const result = await executeTarget(process.execPath, ['-e', `
    require('node:child_process').spawn(process.execPath, [process.argv[1]], {stdio:'inherit'}).unref();
  `, f.script], { stdio: ['ignore', 'pipe', 'pipe'], signal: controller.signal });
  assert.equal(result.status, null);
  assert.match(result.error.message, /output did not close/);
  await until(() => existsSync(f.ready));
  assert.ok(f.pids().every(running)); // Only the fixture's cooperative stop file may clean up now.
});
