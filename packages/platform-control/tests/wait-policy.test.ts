/** FAL-07 到期等待策略：四种策略各有明确出口，任何策略在任何时点都不返回「通过」。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  HOLD_WINDOW_SECONDS,
  WAIT_POLICIES,
  WAIT_POLICY_ACTIONS,
  applyWaitPolicy,
  type WaitPolicyName,
} from '../src/autonomy/wait-policy.js';

const VALID_UNTIL = '2026-01-01T01:00:00.000Z';
const validUntilMs = Date.parse(VALID_UNTIL);
const at = (seconds: number): string => new Date(validUntilMs + seconds * 1000).toISOString();

/** 任何策略都不得返回的动作集合：没有「通过/放行/批准」出口。 */
const PASS_ACTIONS = ['APPROVE', 'PASS', 'ALLOW', 'PROCEED', 'DISPATCH'];

const assertNeverPasses = (action: string): void => {
  assert.equal(PASS_ACTIONS.includes(action), false, `策略不得返回放行动作：${action}`);
  assert.equal(WAIT_POLICY_ACTIONS.includes(action as never), true);
};

test('wait-policy：四种策略各自到期返回正确动作', () => {
  assert.equal(applyWaitPolicy({ validUntil: VALID_UNTIL, now: at(0), policy: 'ESCALATE', escalationLadder: ['post-level-1'] }).action, 'ESCALATE');
  assert.equal(applyWaitPolicy({ validUntil: VALID_UNTIL, now: at(0), policy: 'EXPIRE_BLOCKED' }).action, 'EXPIRE_BLOCKED');
  assert.equal(applyWaitPolicy({ validUntil: VALID_UNTIL, now: at(0), policy: 'RETURN_TO_OWNER' }).action, 'RETURN_TO_OWNER');
  assert.equal(applyWaitPolicy({ validUntil: VALID_UNTIL, now: at(0), policy: 'HOLD_WITH_DEADLINE' }).action, 'HOLD_WITH_DEADLINE');
});

test('wait-policy：有效期之内只继续等待，四种策略一致', () => {
  for (const policy of WAIT_POLICIES) {
    const decision = applyWaitPolicy({ validUntil: VALID_UNTIL, now: at(-1), policy, escalationLadder: ['l1'] });
    assert.equal(decision.action, 'CONTINUE_WAITING', policy);
    assert.equal(decision.reason, 'WAITING_WITHIN_VALIDITY');
  }
});

test('wait-policy：任何策略在任何时点都不返回「通过」', () => {
  const points = [at(-3600), at(-1), at(0), at(1), at(HOLD_WINDOW_SECONDS - 1), at(HOLD_WINDOW_SECONDS), at(HOLD_WINDOW_SECONDS + 86400)];
  for (const policy of WAIT_POLICIES as readonly WaitPolicyName[]) {
    for (const now of points) {
      const decision = applyWaitPolicy({ validUntil: VALID_UNTIL, now, policy, escalationLadder: ['l1'] });
      assertNeverPasses(decision.action);
    }
  }
});

test('wait-policy：ESCALATE 带出下一级路由，无阶梯时转阻塞', () => {
  const escalated = applyWaitPolicy({ validUntil: VALID_UNTIL, now: at(0), policy: 'ESCALATE', escalationLadder: ['post-level-1', 'post-level-2'] });
  assert.equal(escalated.action, 'ESCALATE');
  assert.equal(escalated.nextRoute, 'post-level-1');
  const blocked = applyWaitPolicy({ validUntil: VALID_UNTIL, now: at(0), policy: 'ESCALATE', escalationLadder: [] });
  assert.equal(blocked.action, 'EXPIRE_BLOCKED');
  assert.equal(blocked.reason, 'NO_ESCALATION_ROUTE');
  assert.equal(blocked.nextRoute, undefined);
});

test('wait-policy：HOLD_WITH_DEADLINE 有硬截止，窗口耗尽转阻塞', () => {
  const holding = applyWaitPolicy({ validUntil: VALID_UNTIL, now: at(0), policy: 'HOLD_WITH_DEADLINE' });
  assert.equal(holding.action, 'HOLD_WITH_DEADLINE');
  assert.equal(holding.deadline, new Date(validUntilMs + HOLD_WINDOW_SECONDS * 1000).toISOString());
  const exhausted = applyWaitPolicy({ validUntil: VALID_UNTIL, now: at(HOLD_WINDOW_SECONDS), policy: 'HOLD_WITH_DEADLINE' });
  assert.equal(exhausted.action, 'EXPIRE_BLOCKED');
  assert.equal(exhausted.reason, 'HOLD_DEADLINE_REACHED');
});

const codeOf = (error: unknown): string | null =>
  error instanceof Error && typeof (error as Error & { code?: unknown }).code === 'string'
    ? (error as Error & { code: string }).code
    : null;

const captureError = (run: () => unknown): unknown => {
  try {
    run();
  } catch (error) {
    return error;
  }
  return null;
};

test('wait-policy：未知策略与非法时刻显式报错，不静默放行', () => {
  assert.equal(
    codeOf(captureError(() => applyWaitPolicy({ validUntil: VALID_UNTIL, now: at(0), policy: 'AUTO_PASS' as WaitPolicyName }))),
    'WAIT_POLICY_UNKNOWN',
  );
  assert.equal(
    codeOf(captureError(() => applyWaitPolicy({ validUntil: 'not-a-time', now: at(0), policy: 'EXPIRE_BLOCKED' }))),
    'WAIT_POLICY_TIME_INVALID',
  );
  assert.equal(
    codeOf(captureError(() => applyWaitPolicy({ validUntil: VALID_UNTIL, now: 'bad', policy: 'EXPIRE_BLOCKED' }))),
    'WAIT_POLICY_TIME_INVALID',
  );
});
