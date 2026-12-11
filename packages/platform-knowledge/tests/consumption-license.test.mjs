// KNW-22：修订消费许可纯函数内核测试——五组业务组合、六种许可不匹配与修订不匹配、
// 时间闭区间边界与非法时间、缺失激活决定、判定顺序，以及调用不修改输入。
import test from 'node:test';
import assert from 'node:assert/strict';
import { decideConsumption } from '../lib/index.js';

const activation = {
  tier: 'PROJECT_DECISION',
  decidedBy: 'owner-a',
  purpose: 'clinical-review',
  objectScope: ['project:a1'],
  basis: ['review-2026-01'],
  validUntil: '2026-06-01T00:00:00.000Z',
};

const baseRequest = () => ({
  consumer: { subject: 'user-a', role: 'reviewer', purpose: 'clinical-review', region: 'cn-east', projectId: 'project-a1' },
  at: '2026-03-01T00:00:00.000Z',
  license: {
    subject: 'user-a',
    role: 'reviewer',
    purpose: 'clinical-review',
    revision: 3,
    notBefore: '2026-01-01T00:00:00.000Z',
    notAfter: '2026-12-31T00:00:00.000Z',
    region: 'cn-east',
    projectId: 'project-a1',
  },
  state: {
    knowledgeId: 'knw.license',
    revision: 3,
    lifecycle: 'ACTIVE',
    validationScope: 'TECHNICAL_FULL_COVERAGE',
    audiencePublished: true,
    activation,
  },
});

const withState = (patch) => {
  const request = baseRequest();
  request.state = { ...request.state, ...patch };
  return request;
};

const withLicense = (patch) => {
  const request = baseRequest();
  request.license = { ...request.license, ...patch };
  return request;
};

const withConsumer = (patch) => {
  const request = baseRequest();
  request.consumer = { ...request.consumer, ...patch };
  return request;
};

const denyCode = (decision) => (decision.allowed === false ? decision.code : undefined);

test('CANDIDATE revision under tool regression is not consumable', () => {
  const decision = decideConsumption(withState({ lifecycle: 'CANDIDATE', validationScope: 'TOOL_REGRESSION' }));
  assert.equal(denyCode(decision), 'KNOWLEDGE_REVISION_NOT_ACTIVE');
});

test('ACTIVE revision with full technical coverage but unpublished audience is not consumable', () => {
  const decision = decideConsumption(withState({ audiencePublished: false, validationScope: 'TECHNICAL_FULL_COVERAGE' }));
  assert.equal(denyCode(decision), 'KNOWLEDGE_AUDIENCE_UNPUBLISHED');
});

test('published revision consumed for a purpose outside the activation purpose is not consumable', () => {
  const decision = decideConsumption(withConsumer({ purpose: 'billing-review' }));
  assert.equal(denyCode(decision), 'KNOWLEDGE_PURPOSE_NOT_LICENSED');
});

test('project A1 revision whose activation has expired is not consumable', () => {
  const decision = decideConsumption(withState({ activation: { ...activation, validUntil: '2026-02-01T00:00:00.000Z' } }));
  assert.equal(denyCode(decision), 'KNOWLEDGE_ACTIVATION_EXPIRED');
});

test('a fully matching grant is consumable within the requested purpose', () => {
  const decision = decideConsumption(baseRequest());
  assert.equal(decision.allowed, true);
  assert.deepEqual(decision, {
    allowed: true,
    knowledgeId: 'knw.license',
    revision: 3,
    purpose: 'clinical-review',
  });
});

test('subject mismatch is rejected with KNOWLEDGE_LICENSE_SUBJECT_MISMATCH', () => {
  assert.equal(denyCode(decideConsumption(withLicense({ subject: 'user-b' }))), 'KNOWLEDGE_LICENSE_SUBJECT_MISMATCH');
});

test('role mismatch is rejected with KNOWLEDGE_LICENSE_ROLE_MISMATCH', () => {
  assert.equal(denyCode(decideConsumption(withLicense({ role: 'auditor' }))), 'KNOWLEDGE_LICENSE_ROLE_MISMATCH');
});

test('license purpose mismatch is rejected with KNOWLEDGE_LICENSE_PURPOSE_MISMATCH', () => {
  assert.equal(denyCode(decideConsumption(withLicense({ purpose: 'billing-review' }))), 'KNOWLEDGE_LICENSE_PURPOSE_MISMATCH');
});

test('region mismatch is rejected with KNOWLEDGE_LICENSE_REGION_MISMATCH', () => {
  assert.equal(denyCode(decideConsumption(withLicense({ region: 'cn-north' }))), 'KNOWLEDGE_LICENSE_REGION_MISMATCH');
});

test('project mismatch is rejected with KNOWLEDGE_LICENSE_PROJECT_MISMATCH', () => {
  assert.equal(denyCode(decideConsumption(withLicense({ projectId: 'project-a2' }))), 'KNOWLEDGE_LICENSE_PROJECT_MISMATCH');
});

test('a license without projectId does not constrain the consumer project', () => {
  const request = withLicense({ projectId: undefined });
  assert.equal(decideConsumption(request).allowed, true);
});

test('revision mismatch is rejected with KNOWLEDGE_LICENSE_REVISION_MISMATCH', () => {
  assert.equal(denyCode(decideConsumption(withLicense({ revision: 2 }))), 'KNOWLEDGE_LICENSE_REVISION_MISMATCH');
});

test('missing activation is rejected with KNOWLEDGE_ACTIVATION_MISSING', () => {
  assert.equal(denyCode(decideConsumption(withState({ activation: null }))), 'KNOWLEDGE_ACTIVATION_MISSING');
});

test('consumption exactly at notBefore is allowed', () => {
  const request = withLicense({ notBefore: '2026-03-01T00:00:00.000Z' });
  assert.equal(decideConsumption(request).allowed, true);
});

test('consumption exactly at notAfter is allowed', () => {
  const request = withLicense({ notAfter: '2026-03-01T00:00:00.000Z' });
  assert.equal(decideConsumption(request).allowed, true);
});

test('consumption before notBefore is rejected with KNOWLEDGE_LICENSE_TIME_INVALID', () => {
  assert.equal(denyCode(decideConsumption(withLicense({ notBefore: '2026-03-02T00:00:00.000Z' }))), 'KNOWLEDGE_LICENSE_TIME_INVALID');
});

test('consumption after notAfter is rejected with KNOWLEDGE_LICENSE_TIME_INVALID', () => {
  assert.equal(denyCode(decideConsumption(withLicense({ notAfter: '2026-02-28T00:00:00.000Z' }))), 'KNOWLEDGE_LICENSE_TIME_INVALID');
});

test('unparseable time strings are rejected with KNOWLEDGE_LICENSE_TIME_INVALID', () => {
  assert.equal(denyCode(decideConsumption({ ...baseRequest(), at: 'not-a-time' })), 'KNOWLEDGE_LICENSE_TIME_INVALID');
  assert.equal(denyCode(decideConsumption(withLicense({ notBefore: 'not-a-time' }))), 'KNOWLEDGE_LICENSE_TIME_INVALID');
  assert.equal(denyCode(decideConsumption(withLicense({ notAfter: 'not-a-time' }))), 'KNOWLEDGE_LICENSE_TIME_INVALID');
});

test('decision order returns the lifecycle rejection before the unpublished rejection', () => {
  const decision = decideConsumption(withState({ lifecycle: 'CANDIDATE', audiencePublished: false }));
  assert.equal(denyCode(decision), 'KNOWLEDGE_REVISION_NOT_ACTIVE');
});

test('deciding consumption does not modify the request', () => {
  const deepFreeze = (value) => {
    if (value !== null && typeof value === 'object') {
      for (const item of Object.values(value)) deepFreeze(item);
      Object.freeze(value);
    }
    return value;
  };
  const request = deepFreeze(baseRequest());
  const snapshot = structuredClone(request);
  assert.equal(decideConsumption(request).allowed, true);
  assert.deepEqual(request, snapshot);
});
