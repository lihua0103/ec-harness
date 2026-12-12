/** 批次 4 ENT-05：连接器出站节流。
 *  - 突发额度用尽 → 拒绝并给出可重试等待（>0），同一时刻不叠加放行；
 *  - 窗口内匀速补令牌，等待期满后恢复放行；
 *  - 各连接器额度独立；参数非法即拒绝（不静默降级成不限速）。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_OUTBOUND_THROTTLE,
  assertWithinOutboundLimit,
  createOutboundThrottle,
} from '../src/integration/outbound-throttle.js';

const codeOf = (action: () => unknown): string | undefined => {
  try {
    action();
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  }
};

test('ENT-05：突发额度用尽后拒绝并给出可重试等待，等待期满恢复', () => {
  const throttle = createOutboundThrottle({ limitPerWindow: 2, windowMs: 1_000, burst: 2 });
  assert.deepEqual(throttle.acquire('conn-a', 0), { allowed: true, remaining: 1 });
  assert.deepEqual(throttle.acquire('conn-a', 0), { allowed: true, remaining: 0 });
  const denied = throttle.acquire('conn-a', 0);
  assert.equal(denied.allowed, false);
  assert.ok(denied.allowed === false && denied.retryAfterMs >= 500, '等待时间按补令牌速率给出');
  // 500ms 补 1 个令牌（2/1000ms）→ 放行。
  assert.equal(throttle.acquire('conn-a', 500).allowed, true);
});

test('ENT-05：各连接器额度独立，互不挤占', () => {
  const throttle = createOutboundThrottle({ limitPerWindow: 1, windowMs: 10_000 });
  assert.equal(throttle.acquire('conn-a', 0).allowed, true);
  assert.equal(throttle.acquire('conn-a', 0).allowed, false);
  assert.equal(throttle.acquire('conn-b', 0).allowed, true, 'B 的额度不受 A 用尽影响');
  assert.equal(throttle.remaining('conn-b', 0), 0);
});

test('ENT-05：超限抛 INTEGRATION_RATE_LIMITED，参数非法拒绝启动', () => {
  const throttle = createOutboundThrottle({ limitPerWindow: 1, windowMs: 1_000, burst: 1 });
  assert.deepEqual(assertWithinOutboundLimit(throttle, 'conn-a', 0), { remaining: 0 });
  assert.equal(
    codeOf(() => assertWithinOutboundLimit(throttle, 'conn-a', 0)),
    'INTEGRATION_RATE_LIMITED',
  );
  assert.equal(codeOf(() => createOutboundThrottle({ limitPerWindow: 0, windowMs: 1_000 })), 'INTEGRATION_THROTTLE_INVALID');
  assert.equal(DEFAULT_OUTBOUND_THROTTLE.limitPerWindow, 60);
  assert.equal(createOutboundThrottle().acquire('conn-default', 0).allowed, true);
});
