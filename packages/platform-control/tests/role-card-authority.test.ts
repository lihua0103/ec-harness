/** 角色卡受信权威（CR01-05 r2）单测：先查唯一性后核验、重复 id 双向均拒、两实例互不影响、
 *  同一实例撤回、提供方故障抛固定码不泄原异常、双源生产判定、静态部署包默认 loader 恒拒。
 *  全程合成数据；核验记录按 enablement 契约只记岗位 id，不伪造真实签署。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createRoleCardAuthority,
  defaultRoleCardSource,
  resolveRoleCardVersion,
  type RoleCardSource,
} from '../src/identity/role-card-authority.js';
import { buildRunAuthorizationTrusted, configureRunAuthorization } from '../src/identity/run-authorization-wiring.js';
import { isProductionProcess } from '../src/bootstrap.js';
import {
  assertRoleCardsUsable,
  ROLE_CARDS_V2,
  type ClinicalRoleCardV2,
  type RoleCardVerification,
} from '@ec-clinical/platform-knowledge/role-cards';
import { LocalOperatorPolicy, type PlatformPolicy } from '../src/policy.js';

const VERIFIED: RoleCardVerification = {
  status: 'verified',
  businessRole: 'synthetic-business-role',
  qaRole: 'synthetic-qa-role',
  verifiedAt: '2026-01-01T00:00:00Z',
};
const PENDING: RoleCardVerification = { status: 'pending' };
const card = (id: string, version: string, verification: RoleCardVerification): ClinicalRoleCardV2 =>
  ({ id, version, verification }) as unknown as ClinicalRoleCardV2;
const policy: PlatformPolicy = new LocalOperatorPolicy({});

test('核签卡取版本；未签/缺失/核验记录不全/空版本均拒（production 语义，禁止自报）', () => {
  const a = createRoleCardAuthority(() => [card('role-a', '1.2.3', VERIFIED)]);
  assert.equal(a.versionOf('role-a'), '1.2.3');
  assert.equal(a.verified('role-a'), true);
  assert.equal(createRoleCardAuthority(() => [card('role-a', '1.2.3', PENDING)]).versionOf('role-a'), undefined);
  assert.equal(a.versionOf('role-missing'), undefined);
  assert.equal(a.verified('role-missing'), false);
  assert.equal(createRoleCardAuthority(() => [card('role-a', '  ', VERIFIED)]).versionOf('role-a'), undefined);
  assert.equal(
    createRoleCardAuthority(() => [card('role-a', '1.2.3', { status: 'verified', businessRole: 'b', qaRole: ' ', verifiedAt: '2026-01-01' })]).versionOf('role-a'),
    undefined,
  );
});

test('先查唯一性后核验：重复 id 双向均拒，与核签状态和顺序无关（CR01）', () => {
  const verifiedBoth = createRoleCardAuthority(() => [card('role-a', '1.0.0', VERIFIED), card('role-a', '2.0.0', VERIFIED)]);
  assert.throws(() => verifiedBoth.versionOf('role-a'), /^Error: ROLE_CARD_DUPLICATE$/);
  const verifiedFirst = createRoleCardAuthority(() => [card('role-a', '1.0.0', VERIFIED), card('role-a', '9.9.9', PENDING)]);
  assert.throws(() => verifiedFirst.versionOf('role-a'), /^Error: ROLE_CARD_DUPLICATE$/);
  const pendingFirst = createRoleCardAuthority(() => [card('role-a', '9.9.9', PENDING), card('role-a', '1.0.0', VERIFIED)]);
  assert.throws(() => pendingFirst.versionOf('role-a'), /^Error: ROLE_CARD_DUPLICATE$/);
  assert.throws(() => pendingFirst.verified('role-a'), /^Error: ROLE_CARD_DUPLICATE$/);
  // 先唯一性后核验：双 pending 重复同 id 报 DUPLICATE，而非静默按未签 undefined。
  const bothPending = createRoleCardAuthority(() => [card('role-a', '1.0.0', PENDING), card('role-a', '1.0.0', PENDING)]);
  assert.throws(() => bothPending.versionOf('role-a'), /^Error: ROLE_CARD_DUPLICATE$/);
});

test('提供方故障明拒：抛固定安全码 ROLE_CARD_SOURCE_UNAVAILABLE，不泄原异常（CR05）', () => {
  const a = createRoleCardAuthority(() => {
    throw new Error('synthetic-secret-origin-detail');
  });
  assert.throws(() => a.versionOf('role-a'), /^Error: ROLE_CARD_SOURCE_UNAVAILABLE$/);
  assert.throws(() => a.verified('role-a'), /^Error: ROLE_CARD_SOURCE_UNAVAILABLE$/);
  assert.throws(
    () => resolveRoleCardVersion(() => { throw new Error('synthetic-secret-origin-detail'); }, 'role-a'),
    (error: Error) => { assert.ok(!error.message.includes('synthetic-secret-origin-detail')); return /^Error: ROLE_CARD_SOURCE_UNAVAILABLE$/.test(String(error)); },
  );
});

test('同一实例撤回立即生效；两实例互不影响（CR04）', () => {
  let backingA: readonly ClinicalRoleCardV2[] = [card('role-x', '1.0.0', VERIFIED)];
  let backingB: readonly ClinicalRoleCardV2[] = [card('role-x', '2.0.0', VERIFIED)];
  const a1 = createRoleCardAuthority(() => backingA);
  const a2 = createRoleCardAuthority(() => backingB);
  assert.equal(a1.versionOf('role-x'), '1.0.0');
  backingA = [];
  assert.equal(a1.versionOf('role-x'), undefined);
  assert.equal(a2.versionOf('role-x'), '2.0.0');
  backingB = [card('role-x', '2.0.0', PENDING)];
  assert.equal(a2.verified('role-x'), false);
  assert.equal(a1.versionOf('role-x'), undefined);
});

test('默认 loader：内置卡凭内容摘要绑定的确定性验证回执通过生产判定；无回执未签卡恒拒、篡改即拒', () => {
  const a = createRoleCardAuthority();
  for (const real of ROLE_CARDS_V2) assert.equal(a.verified(real.id), true);
  assert.equal(defaultRoleCardSource().length, ROLE_CARDS_V2.length);
  // 无回执的未签合成卡仍拒（不代签）；evaluation 仍放行。
  assert.doesNotThrow(() => assertRoleCardsUsable([card('role-eval', '0.1.0', PENDING)], 'evaluation'));
  assert.equal(createRoleCardAuthority(() => [card('role-eval', '0.1.0', PENDING)]).versionOf('role-eval'), undefined);
  // 篡改卡内容后回执摘要不符 → 拒绝。
  const tampered = ROLE_CARDS_V2.map((entry) => entry.id === 'clinical.qc' ? { ...entry, mission: entry.mission + '（篡改）' } : entry);
  assert.equal(createRoleCardAuthority(() => tampered).verified('clinical.qc'), false);
});

test('双源生产判定（CR02）：显式 env 与进程环境任一为 production 即生产', () => {
  assert.equal(isProductionProcess({ NODE_ENV: 'production' }), true);
  assert.equal(isProductionProcess({ NODE_ENV: 'development' }), false);
  assert.equal(isProductionProcess({}), process.env.NODE_ENV === 'production');
  assert.equal(isProductionProcess(), process.env.NODE_ENV === 'production');
});

test('wiring 兼容：非真 PG 不装配（旧路径零变化、既有绑定不变）', () => {
  assert.equal(buildRunAuthorizationTrusted(null, policy), undefined);
  assert.equal(buildRunAuthorizationTrusted({}, policy), undefined);
  assert.doesNotThrow(() => configureRunAuthorization({}, policy));
});
