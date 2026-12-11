// R04 跨区屏障测试——正序（源检查→撤回提交→消费）零正文零外发、延迟广播拒读、
// 撤回检查失效拒读、反序（消费先提交）召回影响面与违规证据、未获批/未接入/无持权
// 三闸、策略版本不一致、日志序号断档、默认禁外发、判定确定性与返回对象冻结。
// 全部合成数据（region-a / region-b / entry-synthetic-1），不含真实租户或区域。
import test from 'node:test';
import assert from 'node:assert/strict';
import { consumptionImpactOf, decideCrossRegionConsumption } from '../src/residency/cross-region-barrier.ts';

const baseEntry = () => ({
  entryId: 'entry-synthetic-1',
  sourceRegion: 'region-a',
  targetRegion: 'region-b',
  decisionDomain: 'domain-synthetic-1',
  policyVersion: 3,
  approved: true,
  targetHoldsRight: true,
  targetJoinedDecisionOrder: true,
});

const withEntry = (patch) => ({ ...baseEntry(), ...patch });

const at = (second) => `2026-03-01T00:00:${String(second).padStart(2, '0')}.000Z`;

const ev = (seq, second, type, extra = {}) => ({ seq, at: at(second), type, ...extra });

/** 健康台账：源检查成功 + 目标授权变化（仍持权），无撤回。 */
const healthyLog = () => [
  ev(1, 1, 'SOURCE_CHECKED', { region: 'region-a' }),
  ev(2, 2, 'TARGET_AUTH_CHANGED', { region: 'region-b', holdsRight: true }),
];

const decide = (log, overrides = {}) =>
  decideCrossRegionConsumption({
    entry: baseEntry(),
    log,
    at: at(30),
    policyVersion: 3,
    authorityHeadSeq: 2,
    ...overrides,
  });

const denyCode = (verdict) => (verdict.ok === false ? verdict.code : undefined);

test('forward order: after revocation is committed first, consumption serves zero body and no outbound', () => {
  const log = [
    ev(1, 1, 'SOURCE_CHECKED', { region: 'region-a' }),
    ev(2, 2, 'REVOCATION_COMMITTED', { region: 'region-a' }),
    ev(3, 3, 'BROADCAST_DELIVERED', { region: 'region-b' }),
  ];
  const verdict = decide(log, { authorityHeadSeq: 3 });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.code, 'REVOCATION_COMMITTED_FIRST');
  assert.equal(verdict.bodyAllowed, false);
  assert.equal(verdict.outboundAllowed, false);
  assert.equal(verdict.decisionDomain, 'domain-synthetic-1');
  assert.equal(verdict.policyVersion, 3);
  assert.equal(verdict.headSeq, 3);
});

test('delayed broadcast: an authority head ahead of the local log rejects the read', () => {
  const verdict = decide(healthyLog(), { authorityHeadSeq: 4 });
  assert.equal(denyCode(verdict), 'SYNC_WATERMARK_UNTRUSTED');
  assert.equal(verdict.bodyAllowed, false);
  assert.equal(verdict.outboundAllowed, false);
});

test('revocation check unavailable: a null authority head rejects the read', () => {
  const verdict = decide(healthyLog(), { authorityHeadSeq: null });
  assert.equal(denyCode(verdict), 'CHECK_UNAVAILABLE');
  assert.equal(verdict.bodyAllowed, false);
  assert.equal(verdict.outboundAllowed, false);
});

test('reverse order: consumption committed before revocation is recalled and later reads are denied', () => {
  const log = [
    ev(1, 1, 'SOURCE_CHECKED', { region: 'region-a' }),
    ev(2, 2, 'TARGET_AUTH_CHANGED', { region: 'region-b', holdsRight: true }),
    ev(3, 3, 'CONSUMPTION_COMMITTED', { region: 'region-b' }),
    ev(4, 4, 'REVOCATION_COMMITTED', { region: 'region-a' }),
    ev(5, 5, 'BROADCAST_DELIVERED', { region: 'region-b' }),
  ];
  const verdict = decide(log, { authorityHeadSeq: 5 });
  assert.equal(denyCode(verdict), 'REVOCATION_COMMITTED_FIRST');
  assert.equal(verdict.bodyAllowed, false);
  assert.deepEqual(consumptionImpactOf(log), { revocationSeq: 4, toRecall: [3], afterRevocation: [] });
  // 撤回之后仍提交的消费按违规证据列出。
  const violationLog = [...log, ev(6, 6, 'CONSUMPTION_COMMITTED', { region: 'region-b' })];
  assert.deepEqual(consumptionImpactOf(violationLog), { revocationSeq: 4, toRecall: [3], afterRevocation: [6] });
});

test('an unapproved entry is rejected', () => {
  assert.equal(denyCode(decide(healthyLog(), { entry: withEntry({ approved: false }) })), 'NOT_APPROVED');
});

test('a target that has not joined the decision order closes the path', () => {
  const verdict = decide(healthyLog(), { entry: withEntry({ targetJoinedDecisionOrder: false }) });
  assert.equal(denyCode(verdict), 'PATH_CLOSED');
});

test('a target without a proven right is rejected, including a lost right in the latest auth change', () => {
  assert.equal(denyCode(decide(healthyLog(), { entry: withEntry({ targetHoldsRight: false }) })), 'TARGET_NO_RIGHT');
  const lostLog = [...healthyLog(), ev(3, 3, 'TARGET_AUTH_CHANGED', { region: 'region-b', holdsRight: false })];
  const verdict = decide(lostLog, { authorityHeadSeq: 3 });
  assert.equal(denyCode(verdict), 'TARGET_NO_RIGHT');
});

test('a policy version mismatch between request and entry is rejected', () => {
  assert.equal(denyCode(decide(healthyLog(), { policyVersion: 4 })), 'POLICY_VERSION_MISMATCH');
});

test('a log with a seq gap is invalid and carries no head watermark', () => {
  const gapped = [ev(1, 1, 'SOURCE_CHECKED', { region: 'region-a' }), ev(4, 2, 'BROADCAST_DELIVERED', { region: 'region-b' })];
  const verdict = decide(gapped, { authorityHeadSeq: 4 });
  assert.equal(denyCode(verdict), 'LOG_INVALID');
  assert.equal(verdict.headSeq, null);
  assert.equal(verdict.bodyAllowed, false);
  const unparseable = [ev(1, 1, 'SOURCE_CHECKED', { region: 'region-a' }), { seq: 2, at: 'not-a-time', type: 'BROADCAST_DELIVERED' }];
  assert.equal(denyCode(decide(unparseable, { authorityHeadSeq: 2 })), 'LOG_INVALID');
});

test('an approved entry without revocation serves body; outbound stays denied unless explicitly approved', () => {
  const served = decide(healthyLog());
  assert.equal(served.ok, true);
  assert.equal(served.code, 'SERVE');
  assert.equal(served.bodyAllowed, true);
  assert.equal(served.outboundAllowed, false);
  assert.equal(served.headSeq, 2);
  const outbound = decide(healthyLog(), { entry: withEntry({ outboundApproved: true }) });
  assert.equal(outbound.ok, true);
  assert.equal(outbound.bodyAllowed, true);
  assert.equal(outbound.outboundAllowed, true);
});

test('the same log and request decide the same verdict twice', () => {
  const log = [
    ev(1, 1, 'SOURCE_CHECKED', { region: 'region-a' }),
    ev(2, 2, 'REVOCATION_COMMITTED', { region: 'region-a' }),
    ev(3, 3, 'BROADCAST_DELIVERED', { region: 'region-b' }),
  ];
  const first = decide(log, { authorityHeadSeq: 3 });
  const second = decide(log, { authorityHeadSeq: 3 });
  assert.deepEqual(first, second);
  assert.deepEqual(consumptionImpactOf(log), consumptionImpactOf(log));
});

test('verdicts and impact surfaces are deeply frozen', () => {
  const denied = decide(healthyLog(), { authorityHeadSeq: null });
  const served = decide(healthyLog());
  const impact = consumptionImpactOf(healthyLog());
  assert.equal(Object.isFrozen(denied), true);
  assert.equal(Object.isFrozen(served), true);
  assert.equal(Object.isFrozen(impact), true);
  assert.equal(Object.isFrozen(impact.toRecall), true);
  assert.equal(Object.isFrozen(impact.afterRevocation), true);
});
