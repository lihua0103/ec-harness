'use strict';
// 纯模拟单测：execute 与预算探针（statfs/countDatabases）全部注入 mock，绝不启动 PG、
// verify-all 或任何真实子进程/子树。覆盖：退出码保留、预算取消、超时、关闭无法确认、
// retainLease 不被预算异常吞掉、收尾无定时器泄漏与 argv/timeoutMs 契约。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { runOwnedCommand, DEFAULT_COMMAND_TIMEOUT_MS, resolveCommandTimeoutMs, MAX_COMMAND_TIMEOUT_MS } = require('./lib/pg-owned-command.cjs');
const { PgRunBudgetError, MARKER_FILE, MARKER_OWNER } = require('./lib/pg-run-budget.cjs');

const GIB = 1024 ** 3;
const RUN_ID = 'a1b2c3d4e5f6';

/** 造一个「本轮隔离实例」形状的假环境：run 目录带归属标记，TMP 指向其 tmp 子目录。 */
function fixture(t) {
  const base = mkdtempSync(path.join(tmpdir(), 'pg-owned-command-test-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const runDir = path.join(base, 'run-x');
  mkdirSync(path.join(runDir, 'data', 'base'), { recursive: true });
  mkdirSync(path.join(runDir, 'tmp'));
  writeFileSync(path.join(runDir, MARKER_FILE), `${JSON.stringify({ owner: MARKER_OWNER, runId: RUN_ID }, null, 2)}\n`);
  return { EC_TEST_PG_RUN: RUN_ID, PGHOST: '127.0.0.1', TMP: path.join(runDir, 'tmp') };
}

/** statfs 探针：按调用次序回放脚本值（单位 GiB），超出序列长度则复用最后一个。 */
function scriptedStatfs(freeGiBs) {
  let call = 0;
  return () => {
    const free = freeGiBs[Math.min(call, freeGiBs.length - 1)];
    call++;
    return { bsize: 4096, bavail: Math.floor((free * GIB) / 4096) };
  };
}

/** 等 abort 信号传到 mock 的 execute，再落定 close（模拟 executeTarget 收到树杀后的收尾）。 */
function waitUntilAborted(signal, ms = 1000) {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve(true);
    const timer = setTimeout(() => resolve(false), ms);
    signal.addEventListener('abort', () => { clearTimeout(timer); resolve(true); }, { once: true });
  });
}

const QUIET_BUDGET = { sampleMs: 60_000, statfs: scriptedStatfs([100]), countDatabases: () => 1 };

test('正常退出：返回值就是子命令退出码，execute 收到合流 signal、原样 env 与 inherit stdio', async (t) => {
  const env = fixture(t);
  const calls = [];
  const execute = async (executable, args, options) => {
    calls.push({ executable, args, signal: options.signal, env: options.env, stdio: options.stdio });
    return { pid: 4242, status: 7, signal: null, error: null };
  };
  const code = await runOwnedCommand(['node', '--version'], env, { execute, budgetOptions: QUIET_BUDGET });
  assert.equal(code, 7, '退出码必须原样保留');
  assert.deepEqual(calls[0].executable, 'node');
  assert.deepEqual(calls[0].args, ['--version']);
  assert.equal(calls[0].env, env, 'env 必须原样传给子进程');
  assert.equal(calls[0].stdio, 'inherit');
  assert.equal(calls[0].signal.aborted, false, '正常跑完不得触发 abort');
  await assert.rejects(runOwnedCommand('node', env, { execute, budgetOptions: QUIET_BUDGET }), /非空 argv/);
  await assert.rejects(runOwnedCommand(['', 'x'], env, { execute, budgetOptions: QUIET_BUDGET }), /命令字符串/);
});

test('预算取消：启动即超下限，execute 收到 abort 并收尾后才抛，预算异常带 retainLease=true', async (t) => {
  const env = fixture(t);
  let sawAborted = null;
  const execute = async (executable, args, options) => {
    sawAborted = await waitUntilAborted(options.signal); // 模拟收到树杀信号后 close 落定
    return { pid: 4242, status: 1, signal: null, error: null };
  };
  await assert.rejects(
    runOwnedCommand(['node', 'slow.js'], env, { execute, budgetOptions: { ...QUIET_BUDGET, statfs: scriptedStatfs([2]) } }),
    (error) => {
      assert.ok(error instanceof PgRunBudgetError);
      assert.match(error.message, /低于预留下限/);
      assert.equal(error.retainLease, true, '预算树杀后只确认直接子进程 close，子树退出未确认：保守保留租约');
      return true;
    },
  );
  assert.equal(sawAborted, true, 'execute 必须先收到 abort 信号再收尾');
});

test('超时：有限超时到点整树终止，抛 retainLease=true 的超时错误，预算本身未中止', async (t) => {
  const env = fixture(t);
  const reports = [];
  const execute = async (executable, args, options) => {
    await waitUntilAborted(options.signal); // 模拟被杀后 close（信号终止形状：无退出码）
    return { pid: 4242, status: null, signal: 'SIGTERM', error: null };
  };
  await assert.rejects(
    runOwnedCommand(['node', 'hang.js'], env, { execute, timeoutMs: 30, budgetOptions: { ...QUIET_BUDGET, onReport: (report) => reports.push(report) } }),
    (error) => {
      assert.ok(!(error instanceof PgRunBudgetError), '超时不是预算中止');
      assert.match(error.message, /超时/);
      assert.equal(error.retainLease, true, '树杀后子树退出未确认：保守保留租约');
      return true;
    },
  );
  assert.equal(reports[0].aborted, false, '预算未超限时 onReport 不得报 aborted');
});

test('失联无 close：executeTarget 形状的 vanished 结果原样上抛并带 retainLease=true', async (t) => {
  const env = fixture(t);
  const vanished = new Error('target process vanished (interrupted/crashed) without close event');
  const execute = async () => ({ pid: 4242, status: null, signal: null, error: vanished });
  await assert.rejects(
    runOwnedCommand(['node', 'crash.js'], env, { execute, budgetOptions: QUIET_BUDGET }),
    (error) => {
      assert.equal(error, vanished, 'execute 的 error 必须原样上抛');
      assert.equal(error.retainLease, true, '失联无 close：关闭无法确认');
      return true;
    },
  );
});

test('retainLease 优先：预算中止与失联同时发生，retainLease 错误优先上抛且预算异常挂 cause', async (t) => {
  const env = fixture(t);
  const vanished = new Error('target process vanished (interrupted/crashed) without close event');
  const execute = async (executable, args, options) => {
    assert.equal(await waitUntilAborted(options.signal), true, '必须先收到预算中止信号，再模拟进程失联');
    return { pid: 4242, status: null, signal: null, error: vanished };
  };
  await assert.rejects(
    runOwnedCommand(['node', 'hang.js'], env, {
      execute,
      // 下降 10 GiB，严格超过本例设置的 9 GiB，避免依赖默认预算。
      budgetOptions: { sampleMs: 10, maxGrowthBytes: 9 * GIB, statfs: scriptedStatfs([100, 100, 90]), countDatabases: () => 1 },
    }),
    (error) => {
      assert.equal(error, vanished);
      assert.equal(error.retainLease, true);
      assert.ok(error.cause instanceof PgRunBudgetError, '预算异常降为 cause，不得吞掉 retainLease');
      return true;
    },
  );
});

test('收尾：正常结束后无定时器残留，连跑两轮互不影响，缺省超时是有限正整数', async (t) => {
  const env = fixture(t);
  const execute = async () => ({ pid: 1, status: 0, signal: null, error: null });
  assert.equal(await runOwnedCommand(['node', 'ok.js'], env, { execute, budgetOptions: QUIET_BUDGET }), 0);
  assert.equal(await runOwnedCommand(['node', 'ok2.js'], env, { execute, budgetOptions: QUIET_BUDGET }), 0);
  const timers = process.getActiveResourcesInfo().filter((name) => name === 'Timeout' || name === 'Interval');
  assert.equal(timers.length, 0, '结束后不得残留超时/采样定时器');
  assert.equal(Number.isSafeInteger(DEFAULT_COMMAND_TIMEOUT_MS) && DEFAULT_COMMAND_TIMEOUT_MS > 0, true, '缺省超时必须有限');
  await assert.rejects(runOwnedCommand(['node'], env, { execute, timeoutMs: 0, budgetOptions: QUIET_BUDGET }), /非法 timeoutMs/);
});

test('env 覆盖：EC_ISOLATED_PG_COMMAND_TIMEOUT_MS 为合法正整数时生效且不 warn', () => {
  const warns = [];
  assert.equal(resolveCommandTimeoutMs({ EC_ISOLATED_PG_COMMAND_TIMEOUT_MS: '2_700_000'.replace(/_/g, '') }), 2_700_000);
  assert.equal(resolveCommandTimeoutMs({ EC_ISOLATED_PG_COMMAND_TIMEOUT_MS: String(MAX_COMMAND_TIMEOUT_MS) }, (m) => warns.push(m)), MAX_COMMAND_TIMEOUT_MS);
  assert.equal(warns.length, 0, '合法值（含上限 4 小时本身）不得 warn');
});

test('env 上限：超过 4 小时视为非法，warn 后回默认；非法值同样回默认', () => {
  const warns = [];
  const warn = (m) => warns.push(m);
  assert.equal(resolveCommandTimeoutMs({ EC_ISOLATED_PG_COMMAND_TIMEOUT_MS: String(MAX_COMMAND_TIMEOUT_MS + 1) }, warn), DEFAULT_COMMAND_TIMEOUT_MS);
  assert.equal(warns.length, 1, '超上限必须 warn 一次');
  assert.equal(resolveCommandTimeoutMs({ EC_ISOLATED_PG_COMMAND_TIMEOUT_MS: 'abc' }, warn), DEFAULT_COMMAND_TIMEOUT_MS);
  assert.equal(resolveCommandTimeoutMs({ EC_ISOLATED_PG_COMMAND_TIMEOUT_MS: '0' }, warn), DEFAULT_COMMAND_TIMEOUT_MS);
  assert.equal(warns.length, 3, '每个非法值各 warn 一次');
});
