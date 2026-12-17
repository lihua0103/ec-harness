#!/usr/bin/env node
// ENT-02/ENT-06 切换演练的权威节点子进程：真实 node 进程持 PG 写者租约并持续真实写。
// 参数 --label <名> --log <ndjson> --control <json> --ttl <ms> --heartbeat <ms>；连接串只从
// 环境变量 ENT0206_DB_URL 读取（不进命令行、不进日志）。控制文件由父进程写入，按 id 去重执行：
//   {"id":N,"cmd":"freeze","ms":X}   Atomics.wait 同步阻塞主线程 X 毫秒（心跳定时器因此停摆）
//   {"id":N,"cmd":"replay","prefix":P,"n":K}  幂等键两遍入队 + 同一标识回执两遍
//   {"id":N,"cmd":"stop"}            关库后退出码 0
// 每条日志 appendFileSync 立即落盘，字段固定：op/label/pid/at/atDone/seq/result/code/id/cmd。
import { appendFileSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const opt = (name) => {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : undefined;
};
const label = opt('--label') ?? 'node';
const logPath = opt('--log');
const controlPath = opt('--control');
const ttlMs = Number(opt('--ttl') ?? 30_000);
const heartbeatMs = Number(opt('--heartbeat') ?? 10_000);
const connectionString = process.env.ENT0206_DB_URL;
if (!logPath || !controlPath || !connectionString) {
  console.error('usage: ent-02-06-drill-authority-node.mjs --label A --log <ndjson> --control <json> [--ttl ms] [--heartbeat ms]; ENT0206_DB_URL required');
  process.exit(2);
}

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
createRequire(join(REPO, 'packages', 'platform-control', 'package.json'))('tsx/esm/api').register();
const { PgPlatformStore } = await import(
  pathToFileURL(join(REPO, 'packages', 'platform-control', 'src', 'pg', 'pg-platform-store.ts')).href,
);

/** 写一条 NDJSON 日志：固定字段集合，调用前后时刻都记录，立即落盘。 */
function log(entry) {
  appendFileSync(logPath, JSON.stringify({
    op: null, label, pid: process.pid, at: null, atDone: null, seq: null,
    result: null, code: null, id: null, cmd: null, ...entry,
  }) + '\n');
}

const errorCode = (error) => String(error?.code ?? error?.message ?? 'UNKNOWN').slice(0, 120);

let store = null;          // 持有的 store；租约丢失后不重建，写循环持续被围栏拒绝（就是要的证据）
let writeSeq = 0;          // messageId 自增序号：ent0206-<label>-<seq>
let handledControlId = 0;  // 已执行的控制命令 id，避免重复执行

/** 取租约循环：HELD 记一条并 100ms 后重试；成功记 acquire ok 并停掉本循环。 */
function tryAcquire() {
  if (store) return;
  const at = Date.now();
  try {
    store = new PgPlatformStore({ connectionString, writerLease: { ttlMs, heartbeatMs } });
    log({ op: 'acquire', at, atDone: Date.now(), result: 'ok' });
    clearInterval(acquireTimer);
  } catch (error) {
    log({ op: 'acquire', at, atDone: Date.now(), result: 'held', code: errorCode(error) });
  }
}

/** 每 25ms 一次真实写（runCommandEnqueue）：幂等键 ent0206-<label>-<seq>；出错不退出，继续循环。 */
function tryWrite() {
  if (!store) return;
  const seq = ++writeSeq;
  const key = `ent0206-${label}-${seq}`;
  const at = Date.now();
  try {
    const result = store.runCommandEnqueue({
      messageId: key,
      kind: 'run.cancel',
      runId: 'ent0206-run',
      idempotencyKey: key,
      payloadVersion: 1,
      payloadDigest: 'sha256:ent0206-drill',
      payload: JSON.stringify({ kind: 'run.cancel', label, seq }),
      expectedRevision: null,
      createdAt: new Date(at).toISOString(),
    });
    log({ op: 'write', at, atDone: Date.now(), seq, result });
  } catch (error) {
    log({ op: 'write', at, atDone: Date.now(), seq, result: 'error', code: errorCode(error) });
  }
}

/** 同步阻塞主线程 ms 毫秒：期间所有定时器（含租约心跳）停摆，模拟权威进程失联。 */
function freezeSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** 幂等重放：prefix+i 两遍入队（cmd=replay:1/2），再用同一回执标识连写两遍（cmd=receipt:1/2）。 */
function replayIdempotent(prefix, n, id) {
  const receipt = {
    runId: 'ent0206-run',
    tool: 'ent0206-drill',
    logicalName: `${prefix}receipt`,
    contentDigest: 'sha256:ent0206-receipt',
    at: new Date().toISOString(),
  };
  for (const pass of [1, 2]) {
    for (let i = 1; i <= n; i++) {
      const at = Date.now();
      try {
        const result = store.runCommandEnqueue({
          messageId: `${prefix}${i}`,
          kind: 'run.cancel',
          runId: 'ent0206-run',
          idempotencyKey: `${prefix}${i}`,
          payloadVersion: 1,
          payloadDigest: 'sha256:ent0206-replay',
          payload: JSON.stringify({ kind: 'run.cancel', prefix, seq: i }),
          expectedRevision: null,
          createdAt: receipt.at,
        });
        log({ op: 'replay', at, atDone: Date.now(), seq: i, result, id, cmd: `replay:${pass}` });
      } catch (error) {
        log({ op: 'replay', at, atDone: Date.now(), seq: i, result: 'error', code: errorCode(error), id, cmd: `replay:${pass}` });
      }
    }
  }
  for (const pass of [1, 2]) {
    const at = Date.now();
    try {
      // 同一标识两遍：第二遍必须被幂等拒绝（返回 false）
      const inserted = store.insertReadReceipt(receipt);
      log({ op: 'receipt', at, atDone: Date.now(), seq: pass, result: inserted, id, cmd: `receipt:${pass}` });
    } catch (error) {
      log({ op: 'receipt', at, atDone: Date.now(), seq: pass, result: 'error', code: errorCode(error), id, cmd: `receipt:${pass}` });
    }
  }
}

/** 每 20ms 轮询控制文件：读到新 id 就执行 freeze/replay/stop，处理完记 control-done。 */
function pollControl() {
  let command;
  try {
    command = JSON.parse(readFileSync(controlPath, 'utf8'));
  } catch {
    return; // 父进程还没写或写到一半：静默等下一轮
  }
  if (!command || typeof command.id !== 'number' || command.id <= handledControlId) return;
  handledControlId = command.id;
  log({ op: 'control', at: Date.now(), atDone: Date.now(), id: command.id, cmd: command.cmd });
  if (command.cmd === 'freeze') {
    freezeSync(command.ms);
    log({ op: 'control-done', at: Date.now(), atDone: Date.now(), id: command.id, cmd: command.cmd });
  } else if (command.cmd === 'replay') {
    replayIdempotent(command.prefix, command.n, command.id);
    log({ op: 'control-done', at: Date.now(), atDone: Date.now(), id: command.id, cmd: command.cmd });
  } else if (command.cmd === 'stop') {
    log({ op: 'control-done', at: Date.now(), atDone: Date.now(), id: command.id, cmd: command.cmd });
    clearInterval(acquireTimer);
    clearInterval(writeTimer);
    clearInterval(controlTimer);
    try { store?.close(); } catch { /* 关库失败不影响退出 */ }
    process.exit(0);
  }
}

const acquireTimer = setInterval(tryAcquire, 100);
const writeTimer = setInterval(tryWrite, 25);
const controlTimer = setInterval(pollControl, 20);
tryAcquire();
log({ op: 'start', at: Date.now(), atDone: Date.now(), result: `label=${label} ttl=${ttlMs} heartbeat=${heartbeatMs}` });
