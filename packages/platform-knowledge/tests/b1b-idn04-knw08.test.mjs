// 批次 1b 的知识侧验收：IDN-04（授权决策号两侧同式 + 知识侧记录口）与 KNW-08（套件批准目录强制准入）。
// 全部使用构造数据与临时库，不读真实项目产物。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  KnowledgeService,
  knowledgeServiceDecisionIdOf,
  servicePresentationDenial,
} from '../lib/index.js';

const presentation = {
  subjectService: 'control-plane',
  audience: 'knowledge',
  keyId: 'key-1',
  purposes: ['validation'],
  notBefore: '2026-12-12T00:00:00.000Z',
  notAfter: '2026-12-12T23:59:59.000Z',
  delegation: { subject: 'emp.alpha.01', kind: 'operator', projectId: 'SYN-001' },
};

const requestOf = (purpose = 'validation') => ({
  headers: {
    'x-dsh-service-presentation': JSON.stringify(presentation),
    'x-dsh-purpose': purpose,
    'x-dsh-service-signature': 'sig-test',
  },
});

test('IDN-04: the knowledge decision id uses the same formula as the control plane', () => {
  const at = '2026-12-12T08:00:00.000Z';
  const lines = [
    `subject:${presentation.subjectService}`,
    `audience:${presentation.audience}`,
    'purpose:validation',
    `at:${at}`,
    `delegation:${presentation.delegation.subject}`,
    `delegationKind:${presentation.delegation.kind}`,
    `project:${presentation.delegation.projectId}`,
  ].sort();
  const expected = createHash('sha256').update(lines.join('\n')).digest('hex');
  assert.equal(knowledgeServiceDecisionIdOf({ presentation, request: { purpose: 'validation', at } }), expected);
  assert.notEqual(
    knowledgeServiceDecisionIdOf({ presentation, request: { purpose: 'publication', at } }),
    knowledgeServiceDecisionIdOf({ presentation, request: { purpose: 'validation', at } }),
    'a different purpose is a different decision',
  );
});

test('IDN-04: the knowledge side records every service decision with that id, accepted or denied', () => {
  const decisions = [];
  const trust = { trustedUpstreams: ['control-plane'], audience: 'knowledge', acceptedPurposes: ['validation'] };
  const options = {
    serviceTrust: trust,
    serviceDecisionSink: (decision) => decisions.push(decision),
    servicePresentationVerifier: () => ({ accepted: true }),
  };
  const at = '2026-12-12T08:00:00.000Z';
  const accepted = servicePresentationDenial(options, requestOf(), at);
  assert.equal(accepted.denial, undefined);
  assert.equal(accepted.decisionId, knowledgeServiceDecisionIdOf({ presentation, request: { purpose: 'validation', at } }));
  assert.equal(decisions.length, 1);
  assert.equal(decisions[0].accepted, true);
  assert.equal(decisions[0].decisionId, accepted.decisionId);

  const denied = servicePresentationDenial(
    { ...options, servicePresentationVerifier: () => ({ accepted: false, code: 'SERVICE_PURPOSE_NOT_ALLOWED' }) },
    requestOf('publication'),
    at,
  );
  assert.equal(denied.denial, 'SERVICE_PURPOSE_NOT_ALLOWED');
  assert.equal(decisions.length, 2);
  assert.equal(decisions[1].accepted, false);
  assert.equal(decisions[1].code, 'SERVICE_PURPOSE_NOT_ALLOWED');
  assert.equal(decisions[1].decisionId, denied.decisionId, 'the denial and its record share one decision id');
});

const suiteOf = (extraCase = false) => ({
  id: 'suite-b1b',
  version: '1.0.0',
  knowledgeIds: ['k-b1b'],
  cases: [
    { id: 'pos-1', group: 'positive', input: { a: 1 }, expected: { ok: true } },
    { id: 'neg-1', group: 'negative', input: { a: 2 }, expected: { ok: false } },
    { id: 'bnd-1', group: 'boundary', input: { a: 3 }, expected: { ok: true } },
    ...(extraCase ? [{ id: 'pos-2', group: 'positive', input: { a: 4 }, expected: { ok: true } }] : []),
  ],
  execute: async () => ({ ok: true }),
});

test('KNW-08: with the approved catalogue on, an unapproved or drifted suite cannot register or validate', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'knw08-'));
  const service = new KnowledgeService(join(dir, 'knowledge.sqlite'), { requireApprovedValidators: true });
  try {
    assert.throws(
      () => service.registerValidator('plugin-b1b', suiteOf()),
      /KNOWLEDGE_SUITE_NOT_APPROVED/,
      'no draft/approval/catalogue entry means no registration',
    );
    assert.throws(
      () => service.admitValidationSuite('plugin-b1b', suiteOf(), { authorId: 'author', approverId: 'author' }),
      /KNOWLEDGE_SUITE_APPROVAL_NOT_INDEPENDENT/,
      'a suite authored and approved by the same person is not independently approved',
    );
    const admitted = service.admitValidationSuite('plugin-b1b', suiteOf(), {
      authorId: 'author',
      approverId: 'qa-independent',
      approvedAt: '2026-12-12T09:00:00.000Z',
    });
    assert.equal(admitted.approverId, 'qa-independent');
    assert.match(admitted.signature, /^[a-f0-9]{64}$/);
    assert.equal(service.approvedValidationSuites().length, 1);

    const unregister = service.registerValidator('plugin-b1b', suiteOf());
    assert.equal(typeof unregister, 'function');
    assert.throws(
      () => service.registerValidator('plugin-b1b', suiteOf(true)),
      /KNOWLEDGE_SUITE_DIGEST_MISMATCH/,
      'changing the case set without re-approval breaks the registered digest',
    );
  } finally {
    service.close();
    await rm(dir, { recursive: true, force: true });
  }
});
