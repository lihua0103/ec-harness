/** 企业身份接入（IDN-02/03）：B1–B8 八阻断项未全关时真实员工准入被拒；受信断言受理规则；
 *  成员撤权事件可订阅且撤权立即可见；在途 Run 停止封存不放行；历史来源可回读。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { PlatformError } from '../src/registry.js';
import { closeFixtureDb, openFixtureDb } from './pg-fixture.js';
import {
  B1_B8_BLOCKERS,
  InMemoryMembershipChannel,
  TenantChannelStore,
  acceptTrustedAssertion,
  assertBlockersClosed,
  assertMembershipActive,
  inFlightRunPolicy,
  type BlockerClosure,
  type MembershipEvent,
  type TrustedAssertion,
  type TrustedIdpPort,
} from '../src/identity/tenant-channel.js';

const isPlatformError = (code: string) => (error: unknown) =>
  error instanceof PlatformError && error.code === code;

const now = Date.parse('2026-01-01T00:00:00.000Z');
const assertion = (overrides: Partial<TrustedAssertion> = {}): TrustedAssertion => ({
  subject: 'alice',
  orgId: 'org-1',
  issuer: 'https://idp.corp',
  audience: 'ec-clinical-control',
  issuedAt: now - 60_000,
  expiresAt: now + 60_000,
  assertionId: 'assert-1',
  ...overrides,
});

/** 测试替身：只接受固定 token，其余抛「无法验签」。 */
const idp = (assertionOverrides: Partial<TrustedAssertion> = {}): TrustedIdpPort & { token: string } => {
  const port: TrustedIdpPort & { token: string } = {
    issuerAllowlist: ['https://idp.corp'],
    token: 'trusted-token',
    verifyToken(token: string | undefined): TrustedAssertion {
      if (token !== port.token) throw new Error('signature not verifiable');
      return assertion(assertionOverrides);
    },
    refreshKeys(): void {},
  };
  return port;
};

const allClosed = (): BlockerClosure[] =>
  B1_B8_BLOCKERS.map((blocker) => ({ blockerId: blocker.id, closed: true, evidenceRef: `evidence-${blocker.id}` }));

test('IDN-02 B1–B8 八项未全关时准入被拒，逐项关闭后才放行', (t) => {
  assert.equal(B1_B8_BLOCKERS.length, 8);
  assert.deepEqual(B1_B8_BLOCKERS.map((blocker) => blocker.id), ['B1', 'B2', 'B3', 'B4', 'B5', 'B6', 'B7', 'B8']);
  // 一项未关即拒，报错列出缺的编号。
  const almost = allClosed().filter((entry) => entry.blockerId !== 'B4');
  assert.throws(() => assertBlockersClosed(almost), isPlatformError('IDENTITY_BLOCKERS_OPEN'));
  // 有关闭标记但没有证据，同样不算关闭。
  const noEvidence = allClosed().map((entry) => (entry.blockerId === 'B7' ? { blockerId: 'B7', closed: true } : entry));
  assert.throws(() => assertBlockersClosed(noEvidence), isPlatformError('IDENTITY_BLOCKERS_OPEN'));
  // 八项全关才准入。
  assert.doesNotThrow(() => assertBlockersClosed(allClosed()));

  // 落库后的关闭状态与证据可回读，且缺证据的 closed=1 由库侧 CHECK 拒绝。
  const db = openFixtureDb(t);
  const store = new TenantChannelStore(db);
  store.recordBlocker('B1', true, 'evidence-B1');
  store.recordBlocker('B2', false, undefined);
  const closures = store.closures();
  assert.deepEqual(closures.map((entry) => entry.blockerId), ['B1', 'B2']);
  assert.equal(closures[0]?.closed, true);
  assert.throws(() => store.recordBlocker('B3', true, '  '), isPlatformError('IDENTITY_BLOCKER_EVIDENCE_MISSING'));
  assert.throws(() => store.recordBlocker('B9', true, 'x'), isPlatformError('IDENTITY_BLOCKER_UNKNOWN'));
  closeFixtureDb(db);
});

test('IDN-02 受信断言：缺断言、本地回落、错受众、过期、非白名单签发方均被拒', (t) => {
  const port = idp();
  assert.doesNotThrow(() => acceptTrustedAssertion(port, port.token, { audience: 'ec-clinical-control', now }));
  assert.throws(() => acceptTrustedAssertion(port, undefined, { audience: 'ec-clinical-control', now }),
    isPlatformError('IDENTITY_ASSERTION_MISSING'));
  assert.throws(() => acceptTrustedAssertion(port, 'local:alice', { audience: 'ec-clinical-control', now }),
    isPlatformError('IDENTITY_LOCAL_FALLBACK_REJECTED'));
  assert.throws(() => acceptTrustedAssertion(port, port.token, { audience: 'other-app', now }),
    isPlatformError('IDENTITY_AUDIENCE_MISMATCH'));
  assert.throws(() => acceptTrustedAssertion(port, port.token, { audience: 'ec-clinical-control', now: now + 120_000 }),
    isPlatformError('IDENTITY_ASSERTION_EXPIRED'));
  const untrusted = idp({ issuer: 'https://rogue.example' });
  assert.throws(() => acceptTrustedAssertion(untrusted, untrusted.token, { audience: 'ec-clinical-control', now }),
    isPlatformError('IDENTITY_ISSUER_UNTRUSTED'));
  // 判定时刻早于签发时刻同样拒绝（尚未生效）。
  assert.throws(() => acceptTrustedAssertion(port, port.token, { audience: 'ec-clinical-control', now: now - 120_000 }),
    isPlatformError('IDENTITY_ASSERTION_NOT_YET_VALID'));
  // 验签失败也失败关闭。
  assert.throws(() => acceptTrustedAssertion(port, 'forged-token', { audience: 'ec-clinical-control', now }),
    isPlatformError('IDENTITY_ASSERTION_INVALID'));
});

test('IDN-03 成员撤权事件可订阅，撤权立即影响后续取用', (t) => {
  const channel = new InMemoryMembershipChannel();
  const received: MembershipEvent[] = [];
  const unsubscribe = channel.subscribe((event) => received.push(event));
  const granted: MembershipEvent = {
    eventId: 'ev-1', kind: 'granted', projectId: 'prj-1', subjectId: 'alice', effectiveAt: now - 1000, source: 'corp-directory',
  };
  const revoked: MembershipEvent = {
    eventId: 'ev-2', kind: 'revoked', projectId: 'prj-1', subjectId: 'alice', effectiveAt: now, source: 'corp-directory',
  };
  channel.publish(granted);
  channel.publish(revoked);
  assert.equal(received.length, 2);
  assert.equal(received[1]?.kind, 'revoked');
  // 撤权前可用，撤权后立即被拒。
  assert.doesNotThrow(() => assertMembershipActive(channel, { projectId: 'prj-1', subjectId: 'alice', now: now - 1 }));
  assert.throws(() => assertMembershipActive(channel, { projectId: 'prj-1', subjectId: 'alice', now }),
    isPlatformError('ACCESS_REVOKED'));
  // 取消订阅后不再收到事件，但历史仍可读。
  unsubscribe();
  channel.publish({ ...granted, eventId: 'ev-3', effectiveAt: now + 1000 });
  assert.equal(received.length, 2);
  assert.equal(channel.events().length, 3);
  // 在途 Run 撤权后：做完当前步骤停止、封存产物、不放行；未撤权则不给停止处置。
  assert.deepEqual(inFlightRunPolicy(true), { stopAfterCurrentStep: true, sealArtifacts: true, release: false });
  assert.equal(inFlightRunPolicy(false), undefined);
});

test('IDN-03 撤权历史落库可回读，重新授予后恢复取用', (t) => {
  const db = openFixtureDb(t);
  const store = new TenantChannelStore(db);
  store.appendEvent({ eventId: 'e1', kind: 'granted', projectId: 'prj-9', subjectId: 'bob', effectiveAt: now - 5000, source: 'corp' });
  store.appendEvent({ eventId: 'e2', kind: 'revoked', projectId: 'prj-9', subjectId: 'bob', effectiveAt: now - 1000, source: 'corp' });
  const history = store.historyOf('prj-9', 'bob');
  assert.equal(history.length, 2);
  assert.deepEqual(history.map((event) => event.kind), ['granted', 'revoked']);

  const channel = new InMemoryMembershipChannel();
  for (const event of history) channel.publish(event);
  assert.throws(() => assertMembershipActive(channel, { projectId: 'prj-9', subjectId: 'bob', now }),
    isPlatformError('ACCESS_REVOKED'));
  // 之后重新授予：晚于撤权时刻的 granted 恢复取用。
  channel.publish({ eventId: 'e3', kind: 'granted', projectId: 'prj-9', subjectId: 'bob', effectiveAt: now - 500, source: 'corp' });
  assert.doesNotThrow(() => assertMembershipActive(channel, { projectId: 'prj-9', subjectId: 'bob', now }));
  closeFixtureDb(db);
});
