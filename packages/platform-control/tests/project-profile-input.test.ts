/** 项目档案入参映射：十字段逐个映射种类，value/confidence/evidenceLocation 有记录才给，
 *  没有档案只含 projectId，形状对不上按 PROJECT_PROFILE_SHAPE_INVALID 拒收。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { projectProfileInputOf } from '../src/api-data/project-profile-input.js';
import type { ProfileField, RetrievalProfile } from '../src/api-data/project-profile-input.js';
import { PlatformError } from '../src/registry.js';

const field = (overrides: Partial<ProfileField> = {}): ProfileField => ({
  value: 'Rave',
  confidence: 'high',
  evidence: [{ kind: 'protocol', locator: 'p.3', digest: 'digest-1' }],
  ...overrides,
});

const profile = (overrides: Partial<Record<string, ProfileField>> = {}): RetrievalProfile => ({
  revision: 5,
  status: 'confirmed',
  profile: {
    edcFamily: field(),
    edcVersion: field({ value: 'Rave 5.6', confidence: 'low' }),
    studyType: field({ value: '单臂', evidence: [{ kind: 'protocol', locator: 'p.5', digest: 'd2' }] }),
    phase: field({ value: 'II', confidence: 'low', evidence: [] }),
    design: field({ value: null, confidence: 'unknown', evidence: [] }),
    visitStructureSummary: field({ value: '12 访视', evidence: [{ kind: 'als', locator: 'ALS c.7', digest: 'd3' }] }),
    therapeuticArea: field({ value: '肿瘤' }),
    deliveryLanguage: field({ value: 'zh-CN' }),
    protocolVersion: field({ value: 'v2.0' }),
    alsVersion: field({ value: 'v1.1', confidence: 'unknown' }),
    ...overrides,
  },
});

test('没有档案时只含 projectId', () => {
  assert.deepEqual(projectProfileInputOf('prj-1', undefined), { projectId: 'prj-1' });
});

test('完整档案逐字段映射：种类、值、置信度、证据定位各就各位', () => {
  const input = projectProfileInputOf('prj-1', profile());
  assert.equal(input.projectId, 'prj-1');
  assert.deepEqual(input.fields, [
    { kind: 'edc-family-version', value: 'Rave', confidence: 1, evidenceLocation: 'p.3' },
    { kind: 'edc-family-version', value: 'Rave 5.6', confidence: 0.5, evidenceLocation: 'p.3' },
    { kind: 'study-type', value: '单臂', confidence: 1, evidenceLocation: 'p.5' },
    { kind: 'phase', value: 'II', confidence: 0.5 },
    { kind: 'design' },
    { kind: 'visit-structure-summary', value: '12 访视', confidence: 1, evidenceLocation: 'ALS c.7' },
    { kind: 'therapeutic-area', value: '肿瘤', confidence: 1, evidenceLocation: 'p.3' },
    { kind: 'delivery-language', value: 'zh-CN', confidence: 1, evidenceLocation: 'p.3' },
    { kind: 'protocol-version', value: 'v2.0', confidence: 1, evidenceLocation: 'p.3' },
    { kind: 'als-version', value: 'v1.1', evidenceLocation: 'p.3' },
  ]);
});

test('value 为空串或 null、置信度 unknown、无证据时对应项不设', () => {
  const input = projectProfileInputOf('prj-1', profile({
    edcFamily: field({ value: '', evidence: [] }),
    design: field({ value: null, confidence: 'unknown', evidence: [] }),
  }));
  assert.equal('value' in (input.fields?.[0] ?? {}), false);
  assert.equal('evidenceLocation' in (input.fields?.[0] ?? {}), false);
  assert.deepEqual(input.fields?.[4], { kind: 'design' });
});

test('字段形状对不上：置信度非枚举抛 PROJECT_PROFILE_SHAPE_INVALID', () => {
  const bad = { ...profile(), profile: { ...profile().profile, phase: { value: 'II', confidence: 'HIGH', evidence: [] } } };
  assert.throws(
    () => projectProfileInputOf('prj-1', bad as unknown as RetrievalProfile),
    (error: unknown) => error instanceof PlatformError && error.code === 'PROJECT_PROFILE_SHAPE_INVALID',
  );
});

test('字段形状对不上：value 非字符串同样拒收', () => {
  const bad = { ...profile(), profile: { ...profile().profile, design: { value: 3, confidence: 'high', evidence: [] } } };
  assert.throws(
    () => projectProfileInputOf('prj-1', bad as unknown as RetrievalProfile),
    (error: unknown) => error instanceof PlatformError && error.code === 'PROJECT_PROFILE_SHAPE_INVALID',
  );
});

test('档案十字段不是对象时拒收', () => {
  const bad = { revision: 1, status: 'draft', profile: [] };
  assert.throws(
    () => projectProfileInputOf('prj-1', bad as unknown as RetrievalProfile),
    (error: unknown) => error instanceof PlatformError && error.code === 'PROJECT_PROFILE_SHAPE_INVALID',
  );
});

test('状态非枚举时拒收', () => {
  const bad = { ...profile(), status: 'published' };
  assert.throws(
    () => projectProfileInputOf('prj-1', bad as unknown as RetrievalProfile),
    (error: unknown) => error instanceof PlatformError && error.code === 'PROJECT_PROFILE_SHAPE_INVALID',
  );
});
