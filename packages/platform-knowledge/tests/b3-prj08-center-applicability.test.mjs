// PRJ-08（批次 3）：适用范围未声明＝UNKNOWN，不按全中心全时点自动采用；显式通配才放行。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  centerApplicabilityOf,
  gateOnProfile,
  profileAppliesToCenter,
} from '../lib/profile/project-profile.js';

const high = (value) => ({
  value,
  confidence: 'high',
  needsConfirmation: false,
  evidence: [{ kind: 'protocol', locator: 'p.1', digest: 'digest-1' }],
});

const profile = () => ({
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

test('PRJ-08: 未声明适用范围返回 UNKNOWN 且不自动采用', () => {
  assert.equal(centerApplicabilityOf(undefined, 'center-a', '2026-06-01'), 'UNKNOWN');
  assert.equal(profileAppliesToCenter(undefined, 'center-a', '2026-06-01'), false);
  assert.deepEqual(gateOnProfile(profile(), 'applicability', { centerId: 'center-b', at: '2030-01-01' }), {
    allowed: false,
    pending: [],
    applicability: 'UNKNOWN',
  });
});

test('PRJ-08: 显式通配声明全部中心，限定中心/时点按 NOT_APPLICABLE 拒绝', () => {
  assert.equal(profileAppliesToCenter({ centerIds: ['*'] }, 'center-b', '2030-01-01'), true);
  assert.deepEqual(gateOnProfile(profile(), 'applicability', {
    applicability: { centerIds: ['*'] }, centerId: 'center-b', at: '2030-01-01',
  }), { allowed: true, pending: [], applicability: 'APPLICABLE' });
  assert.equal(centerApplicabilityOf({ centerIds: ['center-a'] }, 'center-b', '2026-06-01'), 'NOT_APPLICABLE');
  assert.deepEqual(gateOnProfile(profile(), 'applicability', {
    applicability: { centerIds: ['center-a'] }, centerId: 'center-b', at: '2026-06-01',
  }), { allowed: false, pending: [], applicability: 'NOT_APPLICABLE' });
});

test('PRJ-08: 业务生效时点为闭区间', () => {
  const scope = { effectiveFrom: '2026-06-01', effectiveTo: '2026-12-31' };
  assert.equal(centerApplicabilityOf(scope, 'center-a', '2026-05-31'), 'NOT_APPLICABLE');
  assert.equal(centerApplicabilityOf(scope, 'center-a', '2026-06-01'), 'APPLICABLE');
  assert.equal(centerApplicabilityOf(scope, 'center-a', '2026-12-31'), 'APPLICABLE');
  assert.equal(centerApplicabilityOf(scope, 'center-a', '2027-01-01'), 'NOT_APPLICABLE');
});
