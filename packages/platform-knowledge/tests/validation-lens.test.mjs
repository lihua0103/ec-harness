// KNW-10：验证镜头纯函数内核测试——候选在生产通道被拒、ACTIVE 生产可见、
// WITHDRAWN 全通道不可见、跨租户/角色/本案授权拒绝、三种合法角色可见、
// 结构化发现只含四个公开字段、不可见时返回 null、判定顺序。
import test from 'node:test';
import assert from 'node:assert/strict';
import { decideLensVisibility, projectLensFinding } from '../lib/index.js';

const baseViewer = () => ({
  subject: 'tenant-a',
  role: 'knowledge-engineer',
  caseAuthorizations: ['knw.lens'],
});

const baseRecord = () => ({
  knowledgeId: 'knw.lens',
  revision: 2,
  lifecycle: 'ACTIVE',
  ownerSubject: 'tenant-a',
  locator: 'locator:sentence-14',
  description: '候选知识的一句话描述',
  restrictedDetail: '仅限验证镜头可见的受限细节',
});

const decide = (recordPatch = {}, viewerPatch = {}, channel = 'validation-lens') =>
  decideLensVisibility({
    viewer: { ...baseViewer(), ...viewerPatch },
    record: { ...baseRecord(), ...recordPatch },
    channel,
  });

const denyCode = (decision) => (decision.visible === false ? decision.code : undefined);

test('candidate is rejected by all four production channels', () => {
  for (const channel of ['production-search', 'production-prompt', 'export', 'derived-summary']) {
    assert.equal(denyCode(decide({ lifecycle: 'CANDIDATE' }, {}, channel)), 'KNOWLEDGE_CANDIDATE_CHANNEL_CLOSED');
  }
});

test('candidate is visible through the validation lens for an authorized role', () => {
  assert.deepEqual(decide({ lifecycle: 'CANDIDATE' }), { visible: true });
});

test('active revision is visible through a production channel', () => {
  assert.deepEqual(decide({}, {}, 'production-search'), { visible: true });
});

test('withdrawn revision is invisible on every channel', () => {
  for (const channel of ['validation-lens', 'production-search', 'production-prompt', 'export', 'derived-summary']) {
    assert.equal(denyCode(decide({ lifecycle: 'WITHDRAWN' }, {}, channel)), 'KNOWLEDGE_WITHDRAWN');
  }
});

test('a viewer from another tenant is rejected', () => {
  assert.equal(denyCode(decide({}, { subject: 'tenant-b' })), 'KNOWLEDGE_LENS_TENANT_MISMATCH');
});

test('a role outside the three lens roles is rejected', () => {
  assert.equal(denyCode(decide({}, { role: 'auditor' })), 'KNOWLEDGE_LENS_ROLE_DENIED');
});

test('a viewer without case authorization is rejected', () => {
  assert.equal(denyCode(decide({}, { caseAuthorizations: ['knw.other'] })), 'KNOWLEDGE_LENS_CASE_NOT_AUTHORIZED');
});

test('all three authorized lens roles can see the record', () => {
  for (const role of ['knowledge-engineer', 'independent-validator', 'qc']) {
    assert.deepEqual(decide({}, { role }), { visible: true });
  }
});

test('tenant mismatch is reported before role denial', () => {
  assert.equal(denyCode(decide({}, { subject: 'tenant-b', role: 'auditor' })), 'KNOWLEDGE_LENS_TENANT_MISMATCH');
});

test('candidate channel closure is reported before tenant mismatch', () => {
  const decision = decide({ lifecycle: 'CANDIDATE' }, { subject: 'tenant-b' }, 'export');
  assert.equal(denyCode(decision), 'KNOWLEDGE_CANDIDATE_CHANNEL_CLOSED');
});

test('finding projection keeps only the four public fields and is deeply frozen', () => {
  const record = baseRecord();
  const finding = projectLensFinding(record, decide());
  assert.deepEqual(Object.keys(finding).sort(), ['description', 'knowledgeId', 'locator', 'revision']);
  assert.deepEqual(finding, {
    knowledgeId: 'knw.lens',
    revision: 2,
    locator: 'locator:sentence-14',
    description: '候选知识的一句话描述',
  });
  assert.equal('restrictedDetail' in finding, false);
  assert.equal('ownerSubject' in finding, false);
  assert.equal(Object.isFrozen(finding), true);
});

test('finding projection returns null when the decision is not visible', () => {
  assert.equal(projectLensFinding(baseRecord(), { visible: false, code: 'KNOWLEDGE_LENS_ROLE_DENIED' }), null);
});
