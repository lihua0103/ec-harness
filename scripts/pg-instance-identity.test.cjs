'use strict';
// pg-instance-identity 单测：全部用 D 盘临时目录里的假 postmaster.pid + 注入 inspect 模拟
// PID 复用/错目录/错端口/失联/退出等场景；不连真实 PG、不跑真实 CIM、不动任何真实进程。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test, after } = require('node:test');
const { capturePgIdentity, assertPgIdentity, assertPgExited, POSTGRES_IMAGE } = require('./lib/pg-instance-identity.cjs');

const BASE = fs.mkdtempSync(path.join('D:\\', 'pg-identity-test-'));
const NOW_MS = 1_765_000_000_000; // 固定「当前时间」，窗口判定完全确定
const START_SEC = Math.floor(NOW_MS / 1000) - 10;
const STARTED_AFTER_MS = (START_SEC - 5) * 1000;
const PORT = 23456;
const PID = 4242;
const BIN_DIR = path.join(BASE, 'bin');

let seq = 0;
function makeDataDir() {
  const dataDir = path.join(BASE, `data-${++seq}`);
  fs.mkdirSync(dataDir, { recursive: true });
  return dataDir;
}

function writePidFile(dataDir, { pid = PID, dirLine = dataDir, startSec = START_SEC, port = PORT } = {}) {
  fs.writeFileSync(path.join(dataDir, 'postmaster.pid'), `${pid}\n${dirLine}\n${startSec}\n${port}\n`, 'utf8');
}

/** 注入版 inspect：queryProcess(pid) 返回 { executablePath, createdAtMs }；lstat 仅在需要时覆盖。 */
function inspectOf({ executablePath = path.join(BIN_DIR, POSTGRES_IMAGE), createdAtMs = START_SEC * 1000, queryProcess, lstat } = {}) {
  return {
    ...(lstat ? { lstat } : {}),
    queryProcess: queryProcess ?? (() => ({ executablePath, createdAtMs })),
    now: () => NOW_MS,
  };
}

function captureArgs(dataDir) {
  return { dataDir, port: PORT, pgCtl: path.join(BIN_DIR, 'pg_ctl.exe'), startedAfter: STARTED_AFTER_MS };
}

test('capturePgIdentity：D 盘假 pid 文件全核通过，身份含 pid 且可序列化', () => {
  const dataDir = makeDataDir();
  writePidFile(dataDir);
  const identity = capturePgIdentity(captureArgs(dataDir), inspectOf());
  assert.equal(identity.pid, PID);
  assert.equal(identity.port, PORT);
  assert.equal(identity.startSec, START_SEC);
  assert.equal(identity.toolDir, BIN_DIR);
  assert.equal(identity.process.executablePath, path.join(BIN_DIR, POSTGRES_IMAGE));
  assert.deepEqual(JSON.parse(JSON.stringify(identity)), identity);
});

test('capturePgIdentity：无 pid 文件拒绝采信', () => {
  const dataDir = makeDataDir();
  assert.throws(() => capturePgIdentity(captureArgs(dataDir), inspectOf()), /postmaster\.pid 不存在/);
});

test('capturePgIdentity：pid 文件是符号链接拒绝采信', () => {
  const dataDir = makeDataDir();
  writePidFile(dataDir);
  const inspect = inspectOf({ lstat: () => ({ isSymbolicLink: () => true, isFile: () => false }) });
  assert.throws(() => capturePgIdentity(captureArgs(dataDir), inspect), /符号链接/);
});

test('capturePgIdentity：pid 文件不是常规文件拒绝采信', () => {
  const dataDir = makeDataDir();
  writePidFile(dataDir);
  const inspect = inspectOf({ lstat: () => ({ isSymbolicLink: () => false, isFile: () => false }) });
  assert.throws(() => capturePgIdentity(captureArgs(dataDir), inspect), /不是常规文件/);
});

test('capturePgIdentity：pid 文件残缺/端口非法拒绝采信', () => {
  const dataDir = makeDataDir();
  fs.writeFileSync(path.join(dataDir, 'postmaster.pid'), `${PID}\n${dataDir}\n`, 'utf8');
  assert.throws(() => capturePgIdentity(captureArgs(dataDir), inspectOf()), /不足 4 行/);
  const dataDir2 = makeDataDir();
  fs.writeFileSync(path.join(dataDir2, 'postmaster.pid'), `${PID}\n${dataDir2}\n${START_SEC}\nabc\n`, 'utf8');
  assert.throws(() => capturePgIdentity(captureArgs(dataDir2), inspectOf()), /端口非法/);
});

test('capturePgIdentity：pid 文件数据目录不符（错目录）拒绝', () => {
  const dataDir = makeDataDir();
  writePidFile(dataDir, { dirLine: path.join(BASE, 'somewhere-else') });
  assert.throws(() => capturePgIdentity(captureArgs(dataDir), inspectOf()), /串目录/);
});

test('capturePgIdentity：期望端口与 pid 文件不符（错端口）拒绝', () => {
  const dataDir = makeDataDir();
  writePidFile(dataDir);
  const args = { ...captureArgs(dataDir), port: PORT + 1 };
  assert.throws(() => capturePgIdentity(args, inspectOf()), /串端口/);
});

test('capturePgIdentity：PID 复用（创建时间早于启动窗口）拒绝', () => {
  const dataDir = makeDataDir();
  writePidFile(dataDir);
  const inspect = inspectOf({ createdAtMs: (START_SEC - 3600) * 1000 });
  assert.throws(() => capturePgIdentity(captureArgs(dataDir), inspect), /启动窗口/);
});

test('capturePgIdentity：同名不同目录（非 pgCtl 同目录 postgres.exe）按完整绝对路径拒绝', () => {
  const dataDir = makeDataDir();
  writePidFile(dataDir);
  const inspect = inspectOf({ executablePath: path.join(BASE, 'other-bin', POSTGRES_IMAGE) });
  assert.throws(() => capturePgIdentity(captureArgs(dataDir), inspect), /疑似 PID 复用或串实例/);
});

test('capturePgIdentity：目录对但镜像名不是 postgres.exe 拒绝', () => {
  const dataDir = makeDataDir();
  writePidFile(dataDir);
  const inspect = inspectOf({ executablePath: path.join(BIN_DIR, 'notepad.exe') });
  assert.throws(() => capturePgIdentity(captureArgs(dataDir), inspect), /疑似 PID 复用或串实例/);
});

test('capturePgIdentity：可执行文件路径缺失拒绝', () => {
  const dataDir = makeDataDir();
  writePidFile(dataDir);
  const inspect = inspectOf({ executablePath: null });
  assert.throws(() => capturePgIdentity(captureArgs(dataDir), inspect), /可执行文件路径缺失/);
});

test('capturePgIdentity：进程失联（确定查无此 PID）抛错', () => {
  const dataDir = makeDataDir();
  writePidFile(dataDir);
  const inspect = inspectOf({ queryProcess: () => null });
  assert.throws(() => capturePgIdentity(captureArgs(dataDir), inspect), /失联/);
});

test('capturePgIdentity：CIM 超时/无权限必须 throw（无法确认）', () => {
  const dataDir = makeDataDir();
  writePidFile(dataDir);
  const inspect = inspectOf({ queryProcess: () => { throw new Error('CIM 超时'); } });
  assert.throws(() => capturePgIdentity(captureArgs(dataDir), inspect), /CIM 超时/);
});

test('assertPgIdentity：全核一致通过；创建时间漂移（PID 复用）抛错', () => {
  const dataDir = makeDataDir();
  writePidFile(dataDir);
  const identity = capturePgIdentity(captureArgs(dataDir), inspectOf());
  assert.equal(assertPgIdentity(identity, inspectOf()).ok, true);
  const reused = inspectOf({ createdAtMs: identity.process.createdAtMs + 3600_000 });
  assert.throws(() => assertPgIdentity(identity, reused), /漂移|启动窗口/);
});

test('assertPgExited：pid 文件消失且确定查无进程才通过', () => {
  const dataDir = makeDataDir();
  writePidFile(dataDir);
  const identity = capturePgIdentity(captureArgs(dataDir), inspectOf());
  fs.rmSync(path.join(dataDir, 'postmaster.pid'));
  const outcome = assertPgExited(identity, inspectOf({ queryProcess: () => null }));
  assert.equal(outcome.exited, true);
  assert.equal(outcome.checkedAt, new Date(NOW_MS).toISOString());
});

test('assertPgExited：pid 文件仍在抛错', () => {
  const dataDir = makeDataDir();
  writePidFile(dataDir);
  const identity = capturePgIdentity(captureArgs(dataDir), inspectOf());
  assert.throws(() => assertPgExited(identity, inspectOf({ queryProcess: () => null })), /仍在/);
});

test('assertPgExited：pid 文件没了但进程仍在（含 PID 复用）抛错', () => {
  const dataDir = makeDataDir();
  writePidFile(dataDir);
  const identity = capturePgIdentity(captureArgs(dataDir), inspectOf());
  fs.rmSync(path.join(dataDir, 'postmaster.pid'));
  assert.throws(() => assertPgExited(identity, inspectOf()), /未退出/);
});

test('assertPgExited：CIM 超时/无权限无法确认时抛错，绝不静默放行', () => {
  const dataDir = makeDataDir();
  writePidFile(dataDir);
  const identity = capturePgIdentity(captureArgs(dataDir), inspectOf());
  fs.rmSync(path.join(dataDir, 'postmaster.pid'));
  const inspect = inspectOf({ queryProcess: () => { throw new Error('拒绝访问'); } });
  assert.throws(() => assertPgExited(identity, inspect), /无法确认/);
});

after(() => {
  fs.rmSync(BASE, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
