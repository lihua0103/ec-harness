// KNW-10：验证镜头读取适配层测试——三个合法角色读候选可见且发现只含四个公开字段、
// 未登记角色被拒、非候选状态在进内核前被拒、证据对象字段齐全且与结果一致、locator 固定格式。
import test from 'node:test';
import assert from 'node:assert/strict';
import { lensRecordOf, readThroughLens } from '../src/lens/lens-read.ts';

const AT = '2026-06-01T00:00:00.000Z';

// KnowledgeRecord 不携带创建者主体，镜头记录的 ownerSubject 为空串；
// 查看者主体须与之相等才能通过内核的租户归属检查。
const viewer = (patch = {}) => ({ subject: '', caseAuthorizations: ['knw.read'], ...patch });

const candidateRecord = () => ({
  knowledgeId: 'knw.read',
  scope: 'shared',
  kind: 'technical_method',
  title: '候选知识标题',
  problemSignal: '复核信号',
  cause: '复核原因',
  method: '仅限验证镜头读取的候选正文',
  scenarios: [],
  edc: [],
  topics: [],
  preconditions: [],
  notApplicable: [],
  counterexamples: [],
  sources: [],
  revision: 3,
  contentDigest: 'digest-1',
  state: 'CANDIDATE',
  createdAt: '2026-01-01T00:00:00.000Z',
});

test('the three lens roles can read a candidate and the finding keeps only public fields', () => {
  for (const role of ['knowledge-engineer', 'independent-validator', 'qc']) {
    const result = readThroughLens({ record: candidateRecord(), viewer: viewer({ role }), at: AT });
    assert.equal(result.allowed, true);
    assert.deepEqual(Object.keys(result.finding).sort(), ['description', 'knowledgeId', 'locator', 'revision']);
    assert.equal('restrictedDetail' in result.finding, false);
    assert.equal('ownerSubject' in result.finding, false);
    assert.equal(Object.values(result.finding).includes('仅限验证镜头读取的候选正文'), false);
    assert.equal(result.finding.locator, 'knowledge:knw.read@3');
  }
});

test('an unregistered role is denied with the kernel role code', () => {
  const result = readThroughLens({ record: candidateRecord(), viewer: viewer({ role: 'auditor' }), at: AT });
  assert.equal(result.allowed, false);
  assert.equal(result.code, 'KNOWLEDGE_LENS_ROLE_DENIED');
  assert.equal('finding' in result, false);
});

test('a non-candidate record is rejected before entering the lens kernel', () => {
  for (const state of ['ACTIVE', 'CONFLICT', 'SUPERSEDED', 'REVOKED']) {
    const result = readThroughLens({ record: { ...candidateRecord(), state }, viewer: viewer(), at: AT });
    assert.equal(result.allowed, false);
    assert.equal(result.code, 'KNOWLEDGE_LENS_NOT_CANDIDATE');
    assert.equal('finding' in result, false);
  }
});

test('evidence is complete and consistent with the returned result', () => {
  const allowed = readThroughLens({ record: candidateRecord(), viewer: viewer({ role: 'qc' }), at: AT });
  assert.deepEqual(allowed.evidence, {
    knowledgeId: 'knw.read',
    revision: 3,
    viewerSubject: '',
    viewerRole: 'qc',
    channel: 'validation-lens',
    allowed: true,
    at: AT,
  });
  const denied = readThroughLens({ record: candidateRecord(), viewer: viewer({ role: 'auditor' }), at: AT });
  assert.deepEqual(denied.evidence, {
    knowledgeId: 'knw.read',
    revision: 3,
    viewerSubject: '',
    viewerRole: 'auditor',
    channel: 'validation-lens',
    allowed: false,
    code: 'KNOWLEDGE_LENS_ROLE_DENIED',
    at: AT,
  });
});

test('lensRecordOf builds the fixed locator format', () => {
  const lensRecord = lensRecordOf(candidateRecord());
  assert.equal(lensRecord.locator, 'knowledge:knw.read@3');
  assert.equal(lensRecord.lifecycle, 'CANDIDATE');
});
