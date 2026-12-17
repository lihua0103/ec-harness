/** ENT-02/ENT-06 演练证据汇总层的单元测试：不连库、不起子进程，只测纯函数判定逻辑。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeVerdict, deriveFenceStats, deriveHandoffCheck, deriveLostWrites,
  deriveNoDoubleWrite, deriveReplayStats, buildEvidence,
  // @ts-expect-error scripts/ 下的 .mjs 模块无类型声明
} from '../../../scripts/ent-02-06-drill-report.mjs';

const write = (at: number, result: string, code: string | null = null) => ({ op: 'write', at, result, code });

test('无双写成立：接管后无 ENQUEUED 且库行数等于确认数', () => {
  const writes = [write(100, 'ENQUEUED'), write(200, 'ENQUEUED')];
  assert.equal(deriveNoDoubleWrite(writes, 300, 2, 2), true);
});

test('无双写不成立：接管后出现成功写，或库行数对不上确认数', () => {
  const writes = [write(100, 'ENQUEUED'), write(400, 'ENQUEUED')];
  assert.equal(deriveNoDoubleWrite(writes, 300, 2, 2), false);
  const onlyBefore = [write(100, 'ENQUEUED')];
  assert.equal(deriveNoDoubleWrite(onlyBefore, 300, 1, 2), false);
});

test('丢写计数：确认数减库行数，杀进程未丢为 0', () => {
  assert.equal(deriveLostWrites(20, 20), 0);
  assert.equal(deriveLostWrites(20, 18), 2);
});

test('verdict：checks 全真才 PASS，任一为假或缺 checks 为 FAIL', () => {
  const pass = computeVerdict([{ checks: [{ name: 'a', ok: true }, { name: 'b', ok: true }] }]);
  const fail = computeVerdict([{ checks: [{ name: 'a', ok: true }, { name: 'b', ok: false }] }]);
  const empty = computeVerdict([{ checks: [] }]);
  assert.equal(pass, 'PASS');
  assert.equal(fail, 'FAIL');
  assert.equal(empty, 'FAIL');
});

test('handoff 核查：缺行、reason 不符、epoch 增量不为 1 都不通过', () => {
  assert.equal(deriveHandoffCheck(null, 3).ok, false);
  assert.equal(deriveHandoffCheck({ reason: 'released', epoch: 4 }, 3).ok, false);
  assert.equal(deriveHandoffCheck({ reason: 'owner_dead', epoch: 5 }, 3).ok, false);
  assert.equal(deriveHandoffCheck({ reason: 'owner_dead', epoch: 4 }, 3).ok, true);
});

test('fenced 统计：尝试数、被拒数与错误码去重集合', () => {
  const entries = [write(1, 'error', 'WRITER_LEASE_LOST'), write(2, 'error', 'WRITER_LEASE_LOST'), write(3, 'ENQUEUED')];
  assert.deepEqual(deriveFenceStats(entries), { attempted: 3, rejected: 2, codes: ['WRITER_LEASE_LOST'] });
});

test('replay 统计：两遍入队计数、库行数与回执第二遍不再落行', () => {
  const replay = [
    { cmd: 'replay:1', result: 'ENQUEUED' }, { cmd: 'replay:1', result: 'ENQUEUED' },
    { cmd: 'replay:2', result: 'DUPLICATE' }, { cmd: 'replay:2', result: 'DUPLICATE' },
  ];
  const receipts = [{ result: true }, { result: false }];
  const stats = deriveReplayStats(replay, receipts, 2, 2);
  assert.deepEqual(stats, {
    n: 2, firstPassEnqueued: 2, secondPassDuplicate: 2, dbRows: 2,
    receiptFirst: true, receiptSecondNew: false,
  });
});

test('buildEvidence：证据级别、未批准阈值、固定缺口与 verdict 一体产出', () => {
  const evidence = buildEvidence({
    at: '2026-12-13',
    environment: { hostname: 'h' },
    scenarios: [{ name: 's', checks: [{ name: 'a', ok: true }] }],
  });
  assert.equal(evidence.evidenceLevel, 'LOCAL_REAL_PROCESSES_REAL_PG');
  assert.equal(evidence.thresholdsApproved, false);
  assert.equal(evidence.gaps.length, 4);
  assert.equal(evidence.verdict, 'PASS');
});
