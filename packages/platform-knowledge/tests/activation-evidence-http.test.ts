import test from 'node:test';
import assert from 'node:assert/strict';
import type { IncomingMessage } from 'node:http';
import { digest } from '../src/schema.js';
import type { LearningCaseRecord } from '../src/learning.js';
import type { ActivationEvidenceStore } from '../src/learning/activation-evidence.js';
import type { ActivationRunBinding } from '../src/learning/activation-evidence-service.js';
import {
  ACTIVATION_EVIDENCE_ROUTE,
  activationEvidenceByProposalRequest,
  type KnowledgeServiceServerOptions,
} from '../src/http.js';

// 合成夹具：无患者信息、无真实业务数据。
const INPUT_DIGEST = 'a'.repeat(64);
const ARTIFACT_DIGEST = 'b'.repeat(64);
const ARTIFACT_REF = 'c'.repeat(64);
const RECORD_DIGEST = 'd'.repeat(64);
const RECEIPT_DIGEST = 'e'.repeat(64);
const ACTIVATED_AT = '2026-01-02T00:00:00.000Z';
const PURPOSE = 'knowledge.learning.activation';

const principal = { actorId: 'service:platform-control', kind: 'service', orgId: 'org-1', region: 'region-1' };
const binding: ActivationRunBinding = {
  runId: 'run-1', orgId: 'org-1', region: 'region-1', pluginId: 'plugin-x', projectId: 'proj-1',
};
const requestBody = {
  pluginId: 'plugin-x', projectId: 'proj-1', runId: 'run-1', correctionId: 'c-1',
  artifactRef: ARTIFACT_REF, artifactDigest: ARTIFACT_DIGEST,
  knowledge: { entryId: 'kn-1', revision: 3, contentDigest: RECORD_DIGEST },
};

function proofBinding(sourceCase: LearningCaseRecord, record: Record<string, unknown>): string {
  const proposal = sourceCase.proposal!;
  return digest([sourceCase.orgId, sourceCase.region, sourceCase.projectId, sourceCase.pluginId,
    sourceCase.caseId, sourceCase.sourceEvent, proposal.proposedBy,
    record.knowledgeId, record.revision, record.contentDigest]);
}

function makeCase(): LearningCaseRecord {
  const base: Record<string, unknown> = {
    caseId: 'case-1', orgId: 'org-1', region: 'region-1', pluginId: 'plugin-x', projectId: 'proj-1',
    sourceEvent: {
      eventId: 'revision:run-1:correction:c-1', contributor: 'platform-control', projectionVersion: 'l01-case/1',
      kind: 'revision.manual_edited', runId: 'run-1', inputDigest: INPUT_DIGEST,
      artifactDigest: ARTIFACT_DIGEST, payloadVersion: 2,
      semantics: {
        note: 'NEED_CORRECTION',
        evidence: {
          runId: 'run-1', correctionId: 'c-1',
          artifactRef: ARTIFACT_REF, artifactDigest: ARTIFACT_DIGEST, inputDigest: INPUT_DIGEST,
        },
        clinical: { roleId: 'crc-monitor', scenario: 'ae-followup', roleVersion: 'v1', reasonCode: 'NEED_CORRECTION' },
      },
    },
    hypothesisKey: 'hyp-1', status: 'PROPOSED',
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    proposal: {
      knowledgeId: 'kn-1', revision: 3,
      proposedAt: '2026-01-01T00:00:00.000Z', proposedBy: 'operator:alice', sourceCaseId: 'case-1',
    },
  };
  return base as unknown as LearningCaseRecord;
}

function makeRecord(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    knowledgeId: 'kn-1', revision: 3, orgId: 'org-1', region: 'region-1',
    pluginId: 'plugin-x', scope: 'plugin', state: 'ACTIVE', contentDigest: RECORD_DIGEST,
    content: '临床正文不得外泄', ...overrides,
  };
}

function makeAcceptedEvent(sourceCase: LearningCaseRecord, record: Record<string, unknown>): Record<string, unknown> {
  return {
    sequence: 1, id: record.knowledgeId, revision: record.revision,
    operation: 'KNOWLEDGE_REVIEW_ACCEPTED', createdAt: ACTIVATED_AT,
    details: {
      acceptedBy: 'operator:bob', acceptedByKind: 'operator',
      clinicalReview: {
        roleId: 'crc-monitor', scenario: 'ae-followup', roleVersion: 'v1',
        sourceBinding: proofBinding(sourceCase, record),
        sourceDigest: digest(sourceCase.sourceEvent),
        contentDigest: record.contentDigest,
        source: 'roster-x',
        capturedAt: '2026-01-02T00:00:00.000Z', expiresAt: '2027-01-02T00:00:00.000Z',
      },
      receiptDigests: [RECEIPT_DIGEST],
    },
  };
}

function fakeStore(): ActivationEvidenceStore {
  const caseRecord = makeCase();
  const record = makeRecord();
  const events = [makeAcceptedEvent(caseRecord, record)];
  return {
    learningCaseByCorrectionEvent: () => caseRecord,
    get: (id: string, revision?: number, ns?: { orgId: string; region: string }) => {
      if (record.knowledgeId !== id) return undefined;
      if (revision !== undefined && record.revision !== revision) return undefined;
      if (ns && (record.orgId !== ns.orgId || record.region !== ns.region)) return undefined;
      return record;
    },
    recentEvents: () => events,
  } as unknown as ActivationEvidenceStore;
}

function presentation(): string {
  return JSON.stringify({
    subjectService: 'service:platform-control', audience: 'pk', keyId: 'k1', purposes: [PURPOSE],
    notBefore: '2026-01-01T00:00:00.000Z', notAfter: '2027-01-01T00:00:00.000Z',
    delegation: { subject: 'service:platform-control', kind: 'service' },
  });
}

function signedRequest(): IncomingMessage {
  return {
    headers: {
      'x-dsh-service-presentation': presentation(),
      'x-dsh-purpose': PURPOSE,
      'x-dsh-service-signature': 'sig',
    },
  } as unknown as IncomingMessage;
}

function options(overrides: Partial<KnowledgeServiceServerOptions> = {}): KnowledgeServiceServerOptions {
  return {
    service: {} as KnowledgeServiceServerOptions['service'],
    authenticator: () => principal,
    serviceTrust: { trustedUpstreams: ['service:platform-control'], audience: 'pk', acceptedPurposes: [PURPOSE] },
    verifyServiceSignature: () => true,
    servicePresentationVerifier: () => ({ accepted: true }),
    serviceDecisionSink: () => undefined,
    activationEvidenceStore: fakeStore(),
    activationRunBindingReader: () => binding,
    ...overrides,
  } as KnowledgeServiceServerOptions;
}

const bodyBytes = (body: unknown = requestBody): Buffer => Buffer.from(JSON.stringify(body), 'utf8');

test('未签：缺 serviceTrust 或缺签名头一律 403，真读端零调用', async () => {
  let storeCalls = 0;
  let sinkCalls = 0;
  const store = fakeStore();
  const counted = {
    ...store,
    learningCaseByCorrectionEvent: (...args: Parameters<ActivationEvidenceStore['learningCaseByCorrectionEvent']>) => {
      storeCalls += 1;
      return store.learningCaseByCorrectionEvent(...args);
    },
  } as unknown as ActivationEvidenceStore;
  const missingTrust = await activationEvidenceByProposalRequest(
    options({ serviceTrust: undefined, activationEvidenceStore: counted }),
    signedRequest(), ACTIVATION_EVIDENCE_ROUTE, bodyBytes(), principal,
  );
  assert.equal(missingTrust.status, 403);
  assert.deepEqual(missingTrust.payload, { ok: false, error: 'KNOWLEDGE_SERVICE_PRESENTATION_DENIED' });

  const unsigned = await activationEvidenceByProposalRequest(
    options({ activationEvidenceStore: counted, serviceDecisionSink: () => { sinkCalls += 1; } }),
    { headers: { 'x-dsh-purpose': PURPOSE } } as unknown as IncomingMessage,
    ACTIVATION_EVIDENCE_ROUTE, bodyBytes(), principal,
  );
  assert.equal(unsigned.status, 403);
  assert.deepEqual(unsigned.payload, { ok: false, error: 'KNOWLEDGE_SERVICE_PRESENTATION_DENIED' });
  assert.equal(storeCalls, 0);
  assert.equal(sinkCalls, 0);
});

test('presentation 拒绝：非生产同样强制，授权决策口仅回调一次（单决策审计）', async () => {
  let sinkCalls = 0;
  let verifierCalls = 0;
  const result = await activationEvidenceByProposalRequest(
    options({
      servicePresentationVerifier: () => { verifierCalls += 1; return { accepted: false, code: 'SERVICE_SUBJECT_UNTRUSTED' }; },
      serviceDecisionSink: () => { sinkCalls += 1; },
    }),
    signedRequest(), ACTIVATION_EVIDENCE_ROUTE, bodyBytes(), principal,
  );
  assert.equal(result.status, 403);
  assert.deepEqual(result.payload, { ok: false, error: 'KNOWLEDGE_SERVICE_PRESENTATION_DENIED' });
  assert.equal(verifierCalls, 1);
  assert.equal(sinkCalls, 1);
});

test('主体：非 service 种类（operator/agent）一律 403，存储与授权端口零调用', async () => {
  let readerCalls = 0;
  for (const bad of [
    { ...principal, kind: 'operator' },
    { ...principal, kind: 'agent' },
    { ...principal, orgId: '' },
  ]) {
    const result = await activationEvidenceByProposalRequest(
      options({ activationRunBindingReader: () => { readerCalls += 1; return binding; } }),
      signedRequest(), ACTIVATION_EVIDENCE_ROUTE, bodyBytes(), bad as never,
    );
    assert.equal(result.status, 403);
    assert.deepEqual(result.payload, { ok: false, error: 'ACTIVATION_SERVICE_PRINCIPAL_INVALID' });
  }
  assert.equal(readerCalls, 0);
});

test('错域：跨域/错项目/错插件/错 run 一律 INVALID，真读端零调用', async () => {
  for (const wrong of [
    { ...binding, orgId: 'org-other' },
    { ...binding, region: 'region-other' },
    { ...binding, projectId: 'proj-other' },
    { ...binding, pluginId: 'plugin-other' },
    { ...binding, runId: 'run-other' },
  ]) {
    const result = await activationEvidenceByProposalRequest(
      options({ activationRunBindingReader: () => wrong }),
      signedRequest(), ACTIVATION_EVIDENCE_ROUTE, bodyBytes(), principal,
    );
    assert.equal(result.status, 200);
    const verdict = (result.payload as { result: { kind: string; reason?: string } }).result;
    assert.equal(verdict.kind, 'INVALID');
    assert.equal(verdict.reason, 'authz.domain');
  }
});

test('缺授权：缺 readRunBinding 端口 → UNAVAILABLE authz.missing；缺 store → 503', async () => {
  const noReader = await activationEvidenceByProposalRequest(
    options({ activationRunBindingReader: undefined }),
    signedRequest(), ACTIVATION_EVIDENCE_ROUTE, bodyBytes(), principal,
  );
  assert.equal(noReader.status, 200);
  assert.deepEqual((noReader.payload as { result: unknown }).result, { kind: 'UNAVAILABLE', reason: 'authz.missing' });

  const noStore = await activationEvidenceByProposalRequest(
    options({ activationEvidenceStore: undefined }),
    signedRequest(), ACTIVATION_EVIDENCE_ROUTE, bodyBytes(), principal,
  );
  assert.equal(noStore.status, 503);
  assert.deepEqual(noStore.payload, { ok: false, error: 'ACTIVATION_SERVICE_UNAVAILABLE' });
});

test('真许可：签名 + presentation 通过 → 仅最小响应 { activationAt }，无临床正文，决策口仅一次', async () => {
  let sinkCalls = 0;
  let verifierCalls = 0;
  const result = await activationEvidenceByProposalRequest(
    options({
      servicePresentationVerifier: () => { verifierCalls += 1; return { accepted: true }; },
      serviceDecisionSink: () => { sinkCalls += 1; },
    }),
    signedRequest(), ACTIVATION_EVIDENCE_ROUTE, bodyBytes(), principal,
  );
  assert.equal(result.status, 200);
  assert.deepEqual(result.payload, { ok: true, result: { kind: 'VALID', evidence: { activationAt: ACTIVATED_AT } } });
  assert.equal(verifierCalls, 1);
  assert.equal(sinkCalls, 1);
  const text = JSON.stringify(result.payload);
  assert.ok(!text.includes('临床正文'));
  assert.ok(!text.includes('crc-monitor'));
  assert.ok(!text.includes(RECORD_DIGEST));
});

test('封闭请求：未知键/非 JSON → 400，存储零调用', async () => {
  let calls = 0;
  const store = fakeStore();
  const counted = {
    ...store,
    learningCaseByCorrectionEvent: (...args: Parameters<ActivationEvidenceStore['learningCaseByCorrectionEvent']>) => {
      calls += 1;
      return store.learningCaseByCorrectionEvent(...args);
    },
  } as unknown as ActivationEvidenceStore;
  const extra = await activationEvidenceByProposalRequest(
    options({ activationEvidenceStore: counted }), signedRequest(), ACTIVATION_EVIDENCE_ROUTE,
    bodyBytes({ ...requestBody, rawClinicalText: 'x' }), principal,
  );
  assert.equal(extra.status, 400);
  assert.deepEqual(extra.payload, { ok: false, error: 'ACTIVATION_EVIDENCE_INPUT_INVALID' });
  const badJson = await activationEvidenceByProposalRequest(
    options({ activationEvidenceStore: counted }), signedRequest(), ACTIVATION_EVIDENCE_ROUTE,
    Buffer.from('{', 'utf8'), principal,
  );
  assert.equal(badJson.status, 400);
  assert.equal(calls, 0);
});
