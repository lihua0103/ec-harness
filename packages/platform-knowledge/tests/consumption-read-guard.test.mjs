// KNW-22 回归：读取面消费许可校验（纯函数）——无许可放行、无身份拒绝、
// 各字段匹配/不符的拒绝码、多份许可任一允许即放行、入参不被修改。全部合成数据。
import test from 'node:test';
import assert from 'node:assert/strict';
import { consumableRecords } from '../lib/consumption/read-guard.js';

const license = (over = {}) => ({
  subject: 'user:a',
  role: 'reviewer',
  purpose: 'audit-review',
  revision: 1,
  notBefore: '2026-01-01T00:00:00.000Z',
  notAfter: '2026-12-31T23:59:59.999Z',
  region: 'eu',
  projectId: 'project-a',
  ...over,
});
const activation = {
  tier: 'PROJECT_DECISION',
  decidedBy: 'owner-1',
  purpose: 'audit-review',
  objectScope: ['project-a'],
  basis: ['ticket-1'],
  reevaluateWhen: '2026-06-01',
};
const entry = (over = {}) => ({ knowledgeId: 'knw-1', revision: 1, record: { state: 'ACTIVE', ...over } });
const records = [entry()];
const consumer = { subject: 'user:a', role: 'reviewer', purpose: 'audit-review' };
const guardInput = (over = {}) => ({
  records,
  consumer,
  at: '2026-03-01T00:00:00.000Z',
  region: 'eu',
  projectId: 'project-a',
  lifecycleOf: () => ({ knowledgeId: 'knw-1', revision: 1, lifecycle: 'ACTIVE', activation, decidedBy: 'owner-1', decisionRef: 'ticket-1', decidedAt: '2026-01-15T08:00:00.000Z' }),
  licensesOf: () => [license()],
  audiencePublishedOf: () => true,
  ...over,
});

test('无许可记录 → 直接放行，且不看 consumer', () => {
  const result = consumableRecords(guardInput({ licensesOf: () => [], consumer: undefined }));
  assert.deepEqual(result.allowed, records);
  assert.equal(result.denied.length, 0);
});

test('有许可而未带消费身份 → KNOWLEDGE_CONSUMER_REQUIRED', () => {
  const result = consumableRecords(guardInput({ consumer: undefined }));
  assert.deepEqual(result.denied, [{ knowledgeId: 'knw-1', revision: 1, code: 'KNOWLEDGE_CONSUMER_REQUIRED' }]);
  assert.equal(result.allowed.length, 0);
});

test('主体/角色/用途/区域/项目/时间全匹配且生命周期 ACTIVE、受众已发布 → 放行', () => {
  const result = consumableRecords(guardInput());
  assert.deepEqual(result.allowed, records);
  assert.equal(result.denied.length, 0);
});

test('用途不在许可与裁定用途内 → PURPOSE_NOT_LICENSED', () => {
  const result = consumableRecords(guardInput({ consumer: { ...consumer, purpose: 'other-purpose' } }));
  assert.deepEqual(result.denied, [{ knowledgeId: 'knw-1', revision: 1, code: 'KNOWLEDGE_PURPOSE_NOT_LICENSED' }]);
});

test('主体不符 → KNOWLEDGE_LICENSE_SUBJECT_MISMATCH；受众未发布 → KNOWLEDGE_AUDIENCE_UNPUBLISHED', () => {
  const mismatch = consumableRecords(guardInput({ consumer: { ...consumer, subject: 'user:b' } }));
  assert.deepEqual(mismatch.denied, [{ knowledgeId: 'knw-1', revision: 1, code: 'KNOWLEDGE_LICENSE_SUBJECT_MISMATCH' }]);
  const unpublished = consumableRecords(guardInput({ audiencePublishedOf: () => false }));
  assert.deepEqual(unpublished.denied, [{ knowledgeId: 'knw-1', revision: 1, code: 'KNOWLEDGE_AUDIENCE_UNPUBLISHED' }]);
});

test('消费时间晚于裁定有效期 → KNOWLEDGE_ACTIVATION_EXPIRED', () => {
  const expiring = guardInput({ lifecycleOf: () => ({ knowledgeId: 'knw-1', revision: 1, lifecycle: 'ACTIVE', activation: { ...activation, validUntil: '2026-02-01' }, decidedBy: 'owner-1', decisionRef: 'ticket-1', decidedAt: '2026-01-15T08:00:00.000Z' }) });
  const result = consumableRecords(expiring);
  assert.deepEqual(result.denied, [{ knowledgeId: 'knw-1', revision: 1, code: 'KNOWLEDGE_ACTIVATION_EXPIRED' }]);
});

test('多份许可任一允许即放行', () => {
  const result = consumableRecords(guardInput({ licensesOf: () => [license({ purpose: 'other-purpose' }), license()] }));
  assert.equal(result.allowed.length, 1);
  assert.equal(result.denied.length, 0);
});

test('入参未被修改，返回数组为新建', () => {
  const snapshot = structuredClone(records);
  const frozen = Object.freeze(records.map((row) => Object.freeze({ ...row, record: Object.freeze({ ...row.record }) })));
  const input = guardInput({ records: frozen });
  Object.freeze(input);
  const result = consumableRecords(input);
  assert.deepEqual(records, snapshot);
  assert.deepEqual(frozen, snapshot);
  assert.notEqual(result.allowed, frozen);
  assert.notEqual(result.denied, frozen);
});
