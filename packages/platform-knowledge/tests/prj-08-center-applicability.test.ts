// PRJ-08：中心级版本适用范围与业务生效时点；缺省＝全部中心、无生效限制。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  gateOnProfile,
  profileAppliesToCenter,
  type ProfileField,
  type ProjectProfile,
} from '../lib/profile/project-profile.js';

const high = (value: string): ProfileField => ({
  value,
  confidence: 'high',
  evidence: [{ kind: 'protocol', locator: 'p.1', digest: 'digest-1' }],
});

const profile = (): ProjectProfile => ({
  edcFamily: high('medidata'),
  edcVersion: high('v1'),
  studyType: high('interventional'),
  phase: high('II'),
  design: high('parallel'),
  visitStructureSummary: high('V1-V6'),
  therapeuticArea: high('oncology'),
  deliveryLanguage: high('zh-CN'),
  protocolVersion: high('proto-1'),
  alsVersion: high('als-1'),
});

test('PRJ-08: 未声明适用范围按 UNKNOWN 拒绝，不按全中心全时点自动采用', () => {
  assert.equal(profileAppliesToCenter(undefined, 'center-a', '2026-06-01'), false);
  assert.deepEqual(gateOnProfile(profile(), 'applicability', { centerId: 'center-b', at: '2030-01-01' }),
    { allowed: false, pending: [], applicability: 'UNKNOWN' });
  // 显式声明全部中心才放行。
  assert.equal(profileAppliesToCenter({ centerIds: ['*'] }, 'center-a', '2026-06-01'), true);
  assert.deepEqual(gateOnProfile(profile(), 'applicability', {
    applicability: { centerIds: ['*'] }, centerId: 'center-b', at: '2030-01-01',
  }), { allowed: true, pending: [], applicability: 'APPLICABLE' });
});

test('PRJ-08: 限定 centerIds 后非匹配中心被拒', () => {
  const scope = { centerIds: ['center-a'] };
  assert.equal(profileAppliesToCenter(scope, 'center-a', '2026-06-01'), true);
  assert.equal(profileAppliesToCenter(scope, 'center-b', '2026-06-01'), false);
  assert.deepEqual(gateOnProfile(profile(), 'applicability', { applicability: scope, centerId: 'center-b', at: '2026-06-01' }),
    { allowed: false, pending: [], applicability: 'NOT_APPLICABLE' });
});

test('PRJ-08: 业务生效时点之前/之内/之后判定正确', () => {
  const scope = { effectiveFrom: '2026-06-01', effectiveTo: '2026-12-31' };
  assert.equal(profileAppliesToCenter(scope, 'center-a', '2026-05-31'), false);
  assert.equal(profileAppliesToCenter(scope, 'center-a', '2026-06-01'), true);
  assert.equal(profileAppliesToCenter(scope, 'center-a', '2026-12-31'), true);
  assert.equal(profileAppliesToCenter(scope, 'center-a', '2027-01-01'), false);
});
