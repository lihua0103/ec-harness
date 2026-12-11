/** Run 级无进展跟踪器的测试：重复调用计数与打断、三种纠偏分支（放行/待决/终止）、
 *  以及快照的可序列化与计数。阈值全部经 createRunProgressTracker 传入，不落真库。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import type { CorrectiveProposal, NoProgressLimits } from '@ec-clinical/platform-runtime';
import {
  createRunProgressTracker,
  defaultNoProgressLimits,
} from '../src/autonomy/no-progress-wiring.js';

/** 取默认阈值但放大步数与时间，避免无关维度提前熔断。 */
const limitsOf = (overrides: Partial<NoProgressLimits> = {}): NoProgressLimits => ({
  ...defaultNoProgressLimits(),
  maxSteps: 100,
  maxDurationMs: 10_000_000,
  artifactStallMs: 10_000_000,
  ...overrides,
});

const SAME_CALL = { tool: 'read_file', argsDigest: 'digest-1' };

/** 合规纠偏：引用最新观察、有目的与停止条件、预算与授权内。 */
const compliantProposal = (overrides: Partial<CorrectiveProposal> = {}): CorrectiveProposal => ({
  citesLatestObservation: true,
  purpose: '改查另一个目录下的同名文件以取得新证据',
  stopCondition: '取到目标文件内容或确认不存在即停止',
  withinBudget: true,
  withinAuthorization: true,
  ...overrides,
});

test('同一 callKey 连续三次无新证据，第三次返回 NO_PROGRESS_IDENTICAL_CALLS', () => {
  const tracker = createRunProgressTracker(limitsOf());
  assert.equal(tracker.observe(SAME_CALL).stop, false);
  assert.equal(tracker.observe(SAME_CALL).stop, false);
  const verdict = tracker.observe(SAME_CALL);
  assert.equal(verdict.stop, true);
  assert.equal(verdict.reason, 'NO_PROGRESS_IDENTICAL_CALLS');
  assert.equal(verdict.identicalCount, 3);
});

test('同一 callKey 连续两次未触发熔断', () => {
  const tracker = createRunProgressTracker(limitsOf());
  tracker.observe(SAME_CALL);
  const verdict = tracker.observe(SAME_CALL);
  assert.equal(verdict.stop, false);
  assert.equal(verdict.reason, undefined);
  assert.equal(verdict.identicalCount, 2);
});

test('中间插入有新证据的观察会打断重复计数', () => {
  const tracker = createRunProgressTracker(limitsOf());
  tracker.observe(SAME_CALL);
  const withEvidence = tracker.observe({ ...SAME_CALL, observationDigest: 'obs-2' });
  assert.equal(withEvidence.newEvidence, true);
  assert.equal(withEvidence.identicalCount, 1);
  const after = tracker.observe(SAME_CALL);
  assert.equal(after.stop, false);
  assert.equal(after.identicalCount, 2);
});

test('合规纠偏返回 correct-once', () => {
  const tracker = createRunProgressTracker(limitsOf());
  tracker.observe({ ...SAME_CALL, observationDigest: 'obs-1' });
  tracker.observe({ ...SAME_CALL, observationDigest: 'obs-2' });
  const outcome = tracker.propose(compliantProposal());
  assert.equal(outcome.allowed, true);
  assert.equal(outcome.outcome, 'correct-once');
});

test('缺停止条件的纠偏转待决', () => {
  const tracker = createRunProgressTracker(limitsOf());
  tracker.observe({ ...SAME_CALL, observationDigest: 'obs-1' });
  tracker.observe({ ...SAME_CALL, observationDigest: 'obs-2' });
  const outcome = tracker.propose(compliantProposal({ stopCondition: '   ' }));
  assert.equal(outcome.allowed, false);
  assert.equal(outcome.outcome, 'pending');
});

test('超预算的纠偏终止', () => {
  const tracker = createRunProgressTracker(limitsOf());
  tracker.observe({ ...SAME_CALL, observationDigest: 'obs-1' });
  tracker.observe({ ...SAME_CALL, observationDigest: 'obs-2' });
  const outcome = tracker.propose(compliantProposal({ withinBudget: false }));
  assert.equal(outcome.allowed, false);
  assert.equal(outcome.outcome, 'end');
});

test('snapshot 返回可序列化对象且含当前计数', () => {
  const tracker = createRunProgressTracker(limitsOf());
  tracker.observe(SAME_CALL);
  tracker.observe(SAME_CALL);
  const snapshot = tracker.snapshot();
  assert.equal(snapshot.identicalCount, 2);
  assert.equal(snapshot.steps, 2);
  assert.equal(snapshot.correctiveUsed, false);
  assert.equal(typeof snapshot.stop, 'boolean');
  assert.equal(JSON.parse(JSON.stringify(snapshot)).identicalCount, 2);
});
