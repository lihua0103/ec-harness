// ENT-02/ENT-06 切换演练的三个场景：真实子进程 + 真实 PG + 真计时（只记观测值，不设阈值判定）。
// 1) owner-crash：真杀权威进程，备用节点经租约 TTL 检测接管；已确认写零丢失、交接 owner_dead、epoch+1。
// 2) frozen-authority：冻结权威进程主线程（心跳停摆），备用接管；解冻后全部写被围栏拒绝、无双写。
// 3) receipt-replay：幂等键两遍入队全 DUPLICATE、库行数不增、同一回执第二遍不落行。
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { adminQuery } from './ent-02-06-drill-scratch-db.mjs';
import {
  deriveFenceStats, deriveHandoffCheck, deriveLostWrites, deriveNoDoubleWrite, deriveReplayStats,
} from './ent-02-06-drill-report.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CHILD_SCRIPT = join(REPO, 'scripts', 'ent-02-06-drill-authority-node.mjs');
const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

/** 读一个 NDJSON 日志的全部条目；文件还不存在时按空处理。 */
const readLog = (path) => existsSync(path)
  ? readFileSync(path, 'utf8').split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line))
  : [];

/** 轮询日志直到谓词命中或超时；超时抛错并附日志尾部，便于定位卡在哪一步。 */
async function waitFor(desc, logPath, predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let entries = [];
  while (Date.now() < deadline) {
    entries = readLog(logPath);
    const found = predicate(entries);
    if (found) return found;
    await sleep(25);
  }
  const tail = entries.slice(-8).map((entry) => JSON.stringify(entry)).join('\n');
  throw new Error(`演练等待超时（${timeoutMs}ms）：${desc}\n日志尾部：\n${tail}`);
}

const liveNodes = new Set();

/** 启动一个权威节点子进程：NDJSON 日志与控制文件都放在演练日志目录内，连接串只走环境变量。 */
function startNode({ label, logDir, logPrefix, scenario, ttlMs, heartbeatMs, dbUrl }) {
  const logPath = join(logDir, `${logPrefix}${scenario}-${label}.ndjson`);
  const controlPath = join(logDir, `${logPrefix}${scenario}-${label}-control.json`);
  rmSync(controlPath, { force: true });
  const child = spawn(process.execPath, [
    CHILD_SCRIPT,
    '--label', label, '--log', logPath, '--control', controlPath,
    '--ttl', String(ttlMs), '--heartbeat', String(heartbeatMs),
  ], { env: { ...process.env, ENT0206_DB_URL: dbUrl }, stdio: ['ignore', 'pipe', 'pipe'] });
  const node = { label, child, logPath, controlPath, controlSeq: 0, stopped: false, stderrTail: '', exitInfo: undefined };
  child.stdout.on('data', () => { /* 子进程正常不写 stdout：只为排空管道 */ });
  child.stderr.on('data', (chunk) => { node.stderrTail = (node.stderrTail + chunk).slice(-4000); });
  node.exitPromise = new Promise((resolveExit) => child.once('exit', (code, signal) => {
    node.exitInfo = { code, signal };
    resolveExit(node.exitInfo);
  }));
  liveNodes.add(node);
  return node;
}

/** 向节点发一条控制命令（id 单调递增，子进程按 id 去重执行一次）。 */
function sendCommand(node, command) {
  node.controlSeq += 1;
  writeFileSync(node.controlPath, JSON.stringify({ id: node.controlSeq, ...command }));
}

/** 优雅停节点：发 stop 等 15s，不行就硬杀；返回退出信息。 */
async function stopNode(node) {
  if (node.stopped) return node.exitInfo;
  node.stopped = true;
  liveNodes.delete(node);
  try { sendCommand(node, { cmd: 'stop' }); } catch { /* 控制文件写不进就直接杀 */ }
  const timeout = new Promise((resolveTimeout) => setTimeout(() => resolveTimeout('timeout'), 15_000));
  const info = await Promise.race([node.exitPromise, timeout]);
  if (info === 'timeout' && node.exitInfo === undefined) node.child.kill();
  await node.exitPromise;
  return node.exitInfo;
}

/** 兜底清理：异常路径上停掉所有还活着的节点（入口 finally 调用）。 */
export async function stopAllNodes() {
  for (const node of [...liveNodes]) await stopNode(node);
}

/** 临时库只读核查：outbox 按前缀计数、租约当前 epoch、最新一条交接行。 */
const countOutbox = (db, pattern) =>
  Number(adminQuery(db, 'SELECT COUNT(*) AS n FROM run_command_outbox WHERE message_id LIKE ?', pattern)[0].n);
const leaseEpoch = (db) =>
  Number(adminQuery(db, 'SELECT epoch FROM writer_lease WHERE lease_id=1')[0].epoch);
const latestHandoffRow = (db) =>
  adminQuery(db, 'SELECT from_owner, to_owner, epoch, reason, at FROM writer_handoffs ORDER BY sequence DESC LIMIT 1')[0] ?? null;

/** checks 条目：ok 布尔加可选 detail，verdict 只看 ok。 */
const check = (name, ok, detail) => (detail === undefined ? { name, ok } : { name, ok, detail });

/** 场景 1 owner-crash：真杀权威进程；观测 = 检测时长、首条写时长、已确认写丢失数、交接行。 */
async function scenarioOwnerCrash({ db, dbUrl, logDir, logPrefix, ttlMs, heartbeatMs, rounds }) {
  const roundsOut = [];
  const checks = [];
  for (let round = 1; round <= rounds; round++) {
    const a = startNode({ label: `A${round}`, logDir, logPrefix, scenario: `owner-crash-r${round}`, ttlMs, heartbeatMs, dbUrl });
    await waitFor(`A${round} acquire ok`, a.logPath,
      (entries) => entries.find((e) => e.op === 'acquire' && e.result === 'ok'), 30_000);
    await waitFor(`A${round} 写满 20 条`, a.logPath,
      (entries) => entries.filter((e) => e.op === 'write' && e.result === 'ENQUEUED').length >= 20, 30_000);
    const b = startNode({ label: `B${round}`, logDir, logPrefix, scenario: `owner-crash-r${round}`, ttlMs, heartbeatMs, dbUrl });
    await waitFor(`B${round} 撞上租约`, b.logPath,
      (entries) => entries.some((e) => e.op === 'acquire' && e.result === 'held'), 30_000);
    const epochBefore = leaseEpoch(db);
    const tKill = Date.now();
    a.child.kill();
    await a.exitPromise;
    const takeover = await waitFor(`B${round} 接管并写出第一条`, b.logPath, (entries) => {
      const acquireOk = entries.find((e) => e.op === 'acquire' && e.result === 'ok');
      if (!acquireOk) return null;
      const firstWrite = entries.find((e) => e.op === 'write' && e.result === 'ENQUEUED' && e.at >= acquireOk.at);
      return firstWrite ? { acquireOk, firstWrite } : null;
    }, ttlMs + 60_000);
    const aEntries = readLog(a.logPath);
    const aEnqueued = aEntries.filter((e) => e.op === 'write' && e.result === 'ENQUEUED').length;
    const aDbRows = countOutbox(db, `ent0206-A${round}-%`);
    const lost = deriveLostWrites(aEnqueued, aDbRows);
    const handoff = deriveHandoffCheck(latestHandoffRow(db), epochBefore);
    roundsOut.push({
      round,
      labels: { authority: `A${round}`, standby: `B${round}` },
      killedAt: tKill,
      detectionMs: takeover.acquireOk.at - tKill,
      firstWriteMs: takeover.firstWrite.at - tKill,
      authorityEnqueued: aEnqueued,
      authorityDbRows: aDbRows,
      acknowledgedWritesLost: lost,
      standbyEnqueued: readLog(b.logPath).filter((e) => e.op === 'write' && e.result === 'ENQUEUED').length,
      handoff: {
        reason: handoff.latest?.reason ?? null,
        epoch: handoff.latest ? Number(handoff.latest.epoch) : null,
        epochBefore,
        epochIncrement: handoff.epochIncrement,
      },
    });
    checks.push(
      check(`round${round}.acknowledgedWritesLost==0`, lost === 0, lost),
      check(`round${round}.handoffOwnerDead`, handoff.ownerDead, handoff.latest?.reason ?? null),
      check(`round${round}.handoffEpochIncrement==1`, handoff.epochIncrement === 1, handoff.epochIncrement),
    );
    await stopNode(b);
  }
  return {
    name: 'owner-crash',
    rounds: roundsOut,
    observations: {
      detectionMs: roundsOut.map((r) => r.detectionMs),
      firstWriteMs: roundsOut.map((r) => r.firstWriteMs),
      acknowledgedWritesLost: roundsOut.map((r) => r.acknowledgedWritesLost),
    },
    checks,
  };
}

/** 场景 2 frozen-authority：冻结权威进程主线程（心跳停摆），备用接管；解冻后写全部被围栏拒绝。 */
async function scenarioFrozenAuthority({ db, dbUrl, logDir, logPrefix, ttlMs, heartbeatMs }) {
  const a = startNode({ label: 'A', logDir, logPrefix, scenario: 'frozen-authority', ttlMs, heartbeatMs, dbUrl });
  await waitFor('A acquire ok', a.logPath,
    (entries) => entries.find((e) => e.op === 'acquire' && e.result === 'ok'), 30_000);
  const b = startNode({ label: 'B', logDir, logPrefix, scenario: 'frozen-authority', ttlMs, heartbeatMs, dbUrl });
  await waitFor('B 撞上租约', b.logPath,
    (entries) => entries.some((e) => e.op === 'acquire' && e.result === 'held'), 30_000);
  const freezeMs = ttlMs + 500;
  const epochBefore = leaseEpoch(db);
  sendCommand(a, { cmd: 'freeze', ms: freezeMs });
  const freezeStart = await waitFor('A 进入冻结', a.logPath,
    (entries) => entries.find((e) => e.op === 'control' && e.cmd === 'freeze'), 10_000);
  const takeover = await waitFor('B 接管并写满 5 条', b.logPath, (entries) => {
    const acquireOk = entries.find((e) => e.op === 'acquire' && e.result === 'ok');
    if (!acquireOk) return null;
    const enqueued = entries.filter((e) => e.op === 'write' && e.result === 'ENQUEUED' && e.at >= acquireOk.at).length;
    return enqueued >= 5 ? { acquireOk, enqueued } : null;
  }, freezeMs + 60_000);
  const controlDone = await waitFor('A 解冻', a.logPath,
    (entries) => entries.find((e) => e.op === 'control-done' && e.cmd === 'freeze'), freezeMs + 30_000);
  await waitFor('A 解冻后再尝试 20 次写', a.logPath,
    (entries) => entries.filter((e) => e.op === 'write' && e.at >= controlDone.at).length >= 20, 60_000);
  const aEntries = readLog(a.logPath);
  const aEnqueued = aEntries.filter((e) => e.op === 'write' && e.result === 'ENQUEUED').length;
  const aDbRows = countOutbox(db, 'ent0206-A-%');
  const writesAfterWake = aEntries.filter((e) => e.op === 'write' && e.at >= controlDone.at);
  const fenced = deriveFenceStats(writesAfterWake);
  const noDoubleWrite = deriveNoDoubleWrite(aEntries, takeover.acquireOk.at, aEnqueued, aDbRows);
  const handoff = deriveHandoffCheck(latestHandoffRow(db), epochBefore);
  const takeoverAfterFreezeMs = takeover.acquireOk.at - freezeStart.at;
  await stopNode(a);
  await stopNode(b);
  return {
    name: 'frozen-authority',
    observations: {
      freezeMs,
      takeoverAfterFreezeMs,
      authorityEnqueued: aEnqueued,
      authorityDbRows: aDbRows,
      standbyEnqueued: takeover.enqueued,
      fenced,
      noDoubleWrite,
      handoff: {
        reason: handoff.latest?.reason ?? null,
        epoch: handoff.latest ? Number(handoff.latest.epoch) : null,
        epochBefore,
        epochIncrement: handoff.epochIncrement,
      },
    },
    checks: [
      check('takeoverWhileFrozen', takeoverAfterFreezeMs > 0 && takeoverAfterFreezeMs < freezeMs, takeoverAfterFreezeMs),
      check('fencedAllRejected', fenced.attempted >= 20 && fenced.rejected === fenced.attempted && fenced.codes.join(',') === 'WRITER_LEASE_LOST', fenced),
      check('noDoubleWrite', noDoubleWrite, { authorityEnqueued: aEnqueued, authorityDbRows: aDbRows }),
      check('handoffOwnerDead', handoff.ownerDead, handoff.latest?.reason ?? null),
      check('handoffEpochIncrement==1', handoff.epochIncrement === 1, handoff.epochIncrement),
    ],
  };
}

/** 场景 3 receipt-replay：幂等键两遍入队全 DUPLICATE、库行数不增、同一回执第二遍不落行。 */
async function scenarioReceiptReplay({ db, dbUrl, logDir, logPrefix, ttlMs, heartbeatMs }) {
  const c = startNode({ label: 'C', logDir, logPrefix, scenario: 'receipt-replay', ttlMs, heartbeatMs, dbUrl });
  await waitFor('C acquire ok', c.logPath,
    (entries) => entries.find((e) => e.op === 'acquire' && e.result === 'ok'), 30_000);
  const n = 50;
  const prefix = 'ent0206-replay-';
  sendCommand(c, { cmd: 'replay', prefix, n });
  await waitFor('C 重放完成', c.logPath,
    (entries) => entries.find((e) => e.op === 'control-done' && e.cmd === 'replay'), 60_000);
  const entries = readLog(c.logPath);
  const replayEntries = entries.filter((e) => e.op === 'replay');
  const receiptEntries = entries.filter((e) => e.op === 'receipt');
  const dbRows = countOutbox(db, `${prefix}%`);
  const stats = deriveReplayStats(replayEntries, receiptEntries, dbRows, n);
  await stopNode(c);
  return {
    name: 'receipt-replay',
    observations: stats,
    checks: [
      check('firstPassAllEnqueued', stats.firstPassEnqueued === n, stats.firstPassEnqueued),
      check('secondPassAllDuplicate', stats.secondPassDuplicate === n, stats.secondPassDuplicate),
      check('rowsEqualN', stats.dbRows === n, stats.dbRows),
      check('receiptSecondNotFirst', stats.receiptFirst && !stats.receiptSecondNew, {
        receiptFirst: stats.receiptFirst, receiptSecondNew: stats.receiptSecondNew,
      }),
    ],
  };
}

/** 跑全部三个场景；异常路径由入口 finally 里的 stopAllNodes 兜底停子进程。 */
export async function runScenarios({ db, dbUrl, logDir, logPrefix = '', ttlMs, heartbeatMs, ownerCrashRounds }) {
  return [
    await scenarioOwnerCrash({ db, dbUrl, logDir, logPrefix, ttlMs, heartbeatMs, rounds: ownerCrashRounds }),
    await scenarioFrozenAuthority({ db, dbUrl, logDir, logPrefix, ttlMs, heartbeatMs }),
    await scenarioReceiptReplay({ db, dbUrl, logDir, logPrefix, ttlMs, heartbeatMs }),
  ];
}
