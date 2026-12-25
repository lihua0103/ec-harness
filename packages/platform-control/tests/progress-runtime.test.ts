/** EL-06 M1 纯决策运行时反例（非 PG）：有界退避封顶、心跳不得当进展、无贡献降级 DEGRADED、
 *  旧纪元迟到写拒绝、租约超期、死信禁止自动重放与无审批重放、开关默认关（只读保留语义）。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_RETRY_BASE_DELAY_MS,
  DEFAULT_RETRY_MAX_DELAY_MS,
  assertHeartbeatCarriesNoProgress,
  boundedBackoffMs,
  canReplayDeadLetter,
  decideTerminalForContributions,
  hasVerifiableProgress,
  isLeaseExpired,
  isStaleEpoch,
} from '../src/scheduling/progress-runtime.js';
import { schedulerProgressV2Enabled } from '../src/scheduling/progress-lease.js';

test('有界退避：按 2^(attempt-1) 增长且封顶 maxDelayMs，非法入参显式抛错', () => {
  assert.equal(boundedBackoffMs(1, 500, 60_000), 500);
  assert.equal(boundedBackoffMs(2, 500, 60_000), 1_000);
  assert.equal(boundedBackoffMs(3, 500, 60_000), 2_000);
  assert.equal(boundedBackoffMs(9, 500, 60_000), 60_000, '退避必须封顶，不无限增长');
  assert.equal(boundedBackoffMs(30, DEFAULT_RETRY_BASE_DELAY_MS, DEFAULT_RETRY_MAX_DELAY_MS), DEFAULT_RETRY_MAX_DELAY_MS);
  assert.throws(
    () => boundedBackoffMs(0, 500, 60_000),
    (error: unknown) => (error as { code?: string }).code === 'SCHEDULER_PROGRESS_RUNTIME_INVALID',
  );
  assert.throws(
    () => boundedBackoffMs(1, -1, 60_000),
    (error: unknown) => (error as { code?: string }).code === 'SCHEDULER_PROGRESS_RUNTIME_INVALID',
  );
});

test('心跳不推进进展：心跳负载（无进展字段）恒判无进展；同值重报判 PROGRESS_UNCHANGED 语义', () => {
  const fingerprint = { progressDigest: 'd1', artifactDigest: 'a1', contributionCount: 2 };
  assert.equal(hasVerifiableProgress(fingerprint, {}), false, '心跳不带进展字段不得当作进展');
  assert.equal(hasVerifiableProgress(fingerprint, { progressDigest: 'd1', artifactDigest: 'a1', contributionCount: 2 }), false);
  assert.equal(hasVerifiableProgress(fingerprint, { contributionCount: 3 }), true);
  assert.equal(hasVerifiableProgress({ progressDigest: null }, { progressDigest: 'd1' }), true);
  assert.throws(
    () => assertHeartbeatCarriesNoProgress({ progressDigest: 'd2' }),
    (error: unknown) => (error as { code?: string }).code === 'SCHEDULER_INPUT_INVALID',
  );
});

test('终态降级：无贡献或贡献全败 ⇒ DEGRADED（不计满足），有贡献 ⇒ COMPLETED', () => {
  assert.equal(decideTerminalForContributions(0), 'DEGRADED');
  assert.equal(decideTerminalForContributions(2, 2), 'DEGRADED');
  assert.equal(decideTerminalForContributions(2, 1), 'COMPLETED');
  assert.equal(decideTerminalForContributions(3), 'COMPLETED');
  assert.throws(
    () => decideTerminalForContributions(-1),
    (error: unknown) => (error as { code?: string }).code === 'SCHEDULER_PROGRESS_RUNTIME_INVALID',
  );
});

test('旧纪元迟到写拒绝：expectedEpoch 与当前不等即 stale，未给 expected 不判 stale', () => {
  assert.equal(isStaleEpoch(3, 2), true);
  assert.equal(isStaleEpoch(3, 4), true);
  assert.equal(isStaleEpoch(3, 3), false);
  assert.equal(isStaleEpoch(3, undefined), false);
});

test('租约超期：到期时刻 <= now 判过期，无租约判过期', () => {
  assert.equal(isLeaseExpired(1_000, 1_000), true);
  assert.equal(isLeaseExpired(1_000, 999), false);
  assert.equal(isLeaseExpired(null, 0), true);
  assert.equal(isLeaseExpired(undefined, 5), true);
});

test('死信禁止自动重放：仅 PENDING_REPLAY 且经真实授权校验器确认（不采信非空姓名）可重放', () => {
  const approval = { approvedBy: 'operator-1', approvalRef: 'approval-2026-01' };
  const verified = (): boolean => true;
  const denied = (): boolean => false;
  assert.equal(canReplayDeadLetter('PENDING_REPLAY', approval, verified), true);
  assert.equal(canReplayDeadLetter('PENDING_REPLAY', approval, denied), false, '授权校验器拒绝不得重放');
  assert.equal(canReplayDeadLetter('PENDING_REPLAY', approval, undefined), false, '无授权校验器不得重放');
  assert.equal(canReplayDeadLetter('PENDING_REPLAY', { approvedBy: 'operator-1' }, verified), false, '缺 approvalRef 不得重放');
  assert.equal(canReplayDeadLetter('PENDING_REPLAY', { approvedBy: '  ', approvalRef: 'r' }, verified), false, '空白审批人不算真实审批');
  assert.equal(canReplayDeadLetter('PENDING_REPLAY', null, verified), false);
  assert.equal(canReplayDeadLetter('PENDING_REPLAY', undefined, verified), false);
  assert.equal(canReplayDeadLetter('PENDING_REPLAY', approval, () => { throw new Error('audit down'); }), false, '校验器异常 fail-closed');
  assert.equal(canReplayDeadLetter('REPLAYED', approval, verified), false, '已重放不得再次重放');
  assert.equal(canReplayDeadLetter('DISMISSED', approval, verified), false, '已驳回不得重放');
});

test('开关 SCHEDULER_PROGRESS_V2 默认关：缺省/0/false/off/no 均关闭，1/true 打开', () => {
  assert.equal(schedulerProgressV2Enabled({}), false);
  assert.equal(schedulerProgressV2Enabled({ SCHEDULER_PROGRESS_V2: '0' }), false);
  assert.equal(schedulerProgressV2Enabled({ SCHEDULER_PROGRESS_V2: 'false' }), false);
  assert.equal(schedulerProgressV2Enabled({ SCHEDULER_PROGRESS_V2: 'off' }), false);
  assert.equal(schedulerProgressV2Enabled({ SCHEDULER_PROGRESS_V2: 'no' }), false);
  assert.equal(schedulerProgressV2Enabled({ SCHEDULER_PROGRESS_V2: '1' }), true);
  assert.equal(schedulerProgressV2Enabled({ SCHEDULER_PROGRESS_V2: 'TRUE' }), true);
});
