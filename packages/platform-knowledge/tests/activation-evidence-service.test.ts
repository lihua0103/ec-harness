import test from 'node:test';
import assert from 'node:assert/strict';
import { digest } from '../src/schema.js';
import type { LearningCaseRecord } from '../src/learning.js';
import type { ActivationEvidenceStore } from '../src/learning/activation-evidence.js';
import {
  createActivationProposalService,
  createAggregateActivationReader,
  type ActivationRunBinding,
  type ActivationServiceVerdict,
} from '../src/learning/activation-evidence-service.js';

// 固定 64hex 摘要常量（合成夹具，无真实业务数据、无患者信息）。
const INPUT_DIGEST = 'a'.repeat(64);
const ARTIFACT_DIGEST = 'b'.repeat(64);
const ARTIFACT_REF = 'c'.repeat(64);
const RECORD_DIGEST = 'd'.repeat(64);
const RECEIPT_DIGEST = 'e'.repeat(64);
const ACTIVATED_AT = '2026-01-02T00:00:00.000Z';

function proofBinding(sourceCase: LearningCaseRecord, record: Record<string, unknown>): string {
  const proposal = sourceCase.proposal!;
  return digest([sourceCase.orgId, sourceCase.region, sourceCase.projectId, sourceCase.pluginId,
    sourceCase.caseId, sourceCase.sourceEvent, proposal.proposedBy,
    record.knowledgeId, record.revision, record.contentDigest]);
}

function makeSourceEvent(overrides: Record<string, unknown> = {}, semanticsOverride: Record<string, unknown> | null = null): Record<string, unknown> {
  const base = {
    eventId: 'revision:run-1:correction:c-1',
    contributor: 'platform-control',
    projectionVersion: 'l01-case/1',
    kind: 'revision.manual_edited',
    runId: 'run-1',
    inputDigest: INPUT_DIGEST,
    artifactDigest: ARTIFACT_DIGEST,
    payloadVersion: 2,
    semantics: {
      note: 'NEED_CORRECTION',
      evidence: {
        runId: 'run-1', correctionId: 'c-1',
        artifactRef: ARTIFACT_REF, artifactDigest: ARTIFACT_DIGEST, inputDigest: INPUT_DIGEST,
      },
      clinical: { roleId: 'crc-monitor', scenario: 'ae-followup', roleVersion: 'v1', reasonCode: 'NEED_CORRECTION' },
    },
  };
  const merged = { ...base, ...overrides };
  if (semanticsOverride !== null) merged.semantics = semanticsOverride;
  return merged;
}

function makeCase(overrides: Record<string, unknown> = {},
    semanticsOverride: Record<string, unknown> | null = null): LearningCaseRecord {
  const base: Record<string, unknown> = {
    caseId: 'case-1',
    orgId: 'org-1',
    region: 'region-1',
    pluginId: 'plugin-x',
    projectId: 'proj-1',
    sourceEvent: makeSourceEvent({}, semanticsOverride),
    hypothesisKey: 'hyp-1',
    status: 'PROPOSED',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    proposal: {
      knowledgeId: 'kn-1', revision: 3,
      proposedAt: '2026-01-01T00:00:00.000Z', proposedBy: 'operator:alice',
      sourceCaseId: 'case-1',
    },
  };
  return { ...base, ...overrides } as unknown as LearningCaseRecord;
}

function makeRecord(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    knowledgeId: 'kn-1', revision: 3, orgId: 'org-1', region: 'region-1',
    pluginId: 'plugin-x', scope: 'plugin', state: 'ACTIVE', contentDigest: RECORD_DIGEST,
    content: '临床正文不得外泄',
    ...overrides,
  };
}

function makeAcceptedEvent(sourceCase: LearningCaseRecord, record: Record<string, unknown>,
    overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const proposal = sourceCase.proposal!;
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
      ...overrides,
    },
  };
}

/** 无库读端桩：记录查端/知识读端调用，供“未授权不触达存储”断言。 */
function fakeStore(parts: {
  caseRecord?: LearningCaseRecord | undefined;
  record?: Record<string, unknown> | undefined;
  events?: Array<Record<string, unknown>>;
  lookupError?: Error;
}): { store: ActivationEvidenceStore; calls: { lookup: number; get: number; recentEvents: number } } {
  const calls = { lookup: 0, get: 0, recentEvents: 0 };
  const store = {
    learningCaseByCorrectionEvent: () => {
      calls.lookup += 1;
      if (parts.lookupError) throw parts.lookupError;
      return parts.caseRecord;
    },
    get: (id: string, revision?: number, ns?: { orgId: string; region: string }) => {
      calls.get += 1;
      if (!parts.record) return undefined;
      if (parts.record.knowledgeId !== id) return undefined;
      if (revision !== undefined && parts.record.revision !== revision) return undefined;
      if (ns && (parts.record.orgId !== ns.orgId || parts.record.region !== ns.region)) return undefined;
      return parts.record;
    },
    recentEvents: () => {
      calls.recentEvents += 1;
      return parts.events ?? [];
    },
  };
  return { store: store as unknown as ActivationEvidenceStore, calls };
}

const principal = { actorId: 'service:platform-control', kind: 'service', orgId: 'org-1', region: 'region-1' };
const scope = { orgId: 'org-1', region: 'region-1', pluginId: 'plugin-x' };
const binding: ActivationRunBinding = {
  runId: 'run-1', orgId: 'org-1', region: 'region-1', pluginId: 'plugin-x', projectId: 'proj-1',
};
const request = {
  projectId: 'proj-1', runId: 'run-1', correctionId: 'c-1',
  artifactRef: ARTIFACT_REF, artifactDigest: ARTIFACT_DIGEST,
  knowledge: { entryId: 'kn-1', revision: 3, contentDigest: RECORD_DIGEST },
};

function bindingReader(...args: [ActivationRunBinding | undefined | null]): {
  reader: (p: unknown, runId: string) => ActivationRunBinding | undefined | null;
  calls: Array<{ principal: unknown; runId: string }>;
} {
  const value = args.length === 0 ? binding : args[0];
  const calls: Array<{ principal: unknown; runId: string }> = [];
  return {
    reader: (p: unknown, runId: string) => { calls.push({ principal: p, runId }); return value; },
    calls,
  };
}

function validService() {
  const caseRecord = makeCase();
  const record = makeRecord();
  const fake = fakeStore({ caseRecord, record, events: [makeAcceptedEvent(caseRecord, record)] });
  const { reader, calls } = bindingReader();
  const service = createActivationProposalService({ store: fake.store, readRunBinding: reader });
  return { service, fake, readerCalls: calls, caseRecord, record };
}

function expectVerdict(verdict: ActivationServiceVerdict,
    kind: ActivationServiceVerdict['kind'], reason?: string): void {
  assert.equal(verdict.kind, kind, JSON.stringify(verdict));
  if (reason !== undefined && verdict.kind !== 'VALID') assert.equal(verdict.reason, reason);
}

test('正例：真读端 VALID → 仅最小响应 { activationAt }，无临床正文/岗位/正文摘要', async () => {
  const { service } = validService();
  const verdict = await service.read(principal, scope, request);
  expectVerdict(verdict, 'VALID');
  if (verdict.kind !== 'VALID') return;
  assert.deepEqual(verdict.evidence, { activationAt: ACTIVATED_AT });
  assert.deepEqual(Object.keys(verdict.evidence), ['activationAt']);
  assert.ok(!JSON.stringify(verdict).includes('临床正文'));
  assert.ok(!JSON.stringify(verdict).includes('crc-monitor'));
  assert.ok(!JSON.stringify(verdict).includes(RECORD_DIGEST));
});

test('正例 spy：租户只取认证主体、插件只取真实绑定；请求自报插件/租户被忽略', async () => {
  const caseRecord = makeCase();
  const record = makeRecord();
  const lookups: Array<{ tenant: unknown; pluginId: string; runId: string; correctionId: string }> = [];
  const store = {
    learningCaseByCorrectionEvent: (tenant: unknown, pluginId: string, runId: string, correctionId: string) => {
      lookups.push({ tenant, pluginId, runId, correctionId });
      return caseRecord;
    },
    get: (id: string, revision?: number, ns?: { orgId: string; region: string }) => {
      if (!record || record.knowledgeId !== id || record.revision !== revision) return undefined;
      if (ns && (record.orgId !== ns.orgId || record.region !== ns.region)) return undefined;
      return record;
    },
    recentEvents: () => [makeAcceptedEvent(caseRecord, record)],
  } as unknown as ActivationEvidenceStore;
  const { reader, calls } = bindingReader();
  const service = createActivationProposalService({ store, readRunBinding: reader });
  const verdict = await service.read(principal, scope, {
    ...request, pluginId: 'plugin-evil', orgId: 'org-evil', region: 'region-evil',
  });
  expectVerdict(verdict, 'VALID');
  assert.deepEqual(lookups, [{
    tenant: { orgId: 'org-1', region: 'region-1' }, pluginId: 'plugin-x', runId: 'run-1', correctionId: 'c-1',
  }]);
  assert.deepEqual(calls, [{ principal, runId: 'run-1' }]);
});

test('所有模式缺拒：授权端口未装配 → UNAVAILABLE authz.missing，存储零调用', async () => {
  const caseRecord = makeCase();
  const record = makeRecord();
  const fake = fakeStore({ caseRecord, record, events: [makeAcceptedEvent(caseRecord, record)] });
  const service = createActivationProposalService({ store: fake.store });
  expectVerdict(await service.read(principal, scope, request), 'UNAVAILABLE', 'authz.missing');
  assert.equal(fake.calls.lookup, 0);
  assert.equal(fake.calls.get, 0);
  assert.equal(fake.calls.recentEvents, 0);
});

test('主体契约：非 service 种类（含 operator/agent）、缺字段、空域一律拒绝且不触达存储', async () => {
  const { service, fake, readerCalls } = validService();
  const bad = [
    null,
    { actorId: 'operator:alice', kind: 'operator', orgId: 'org-1', region: 'region-1' },
    { actorId: 'agent:x', kind: 'agent', orgId: 'org-1', region: 'region-1' },
    { actorId: 'service:pc', kind: 'service', orgId: 'org-1' },
    { actorId: 'service:pc', kind: 'service', orgId: '', region: 'region-1' },
    { actorId: 'service:pc', kind: 'service', orgId: 'org-1', region: '  ' },
    { actorId: '', kind: 'service', orgId: 'org-1', region: 'region-1' },
  ];
  for (const badPrincipal of bad) {
    await assert.rejects(() => service.read(badPrincipal, scope, request), /ACTIVATION_SERVICE_PRINCIPAL_INVALID/);
  }
  assert.equal(readerCalls.length, 0);
  assert.equal(fake.calls.lookup, 0);
});

test('scope 契约：缺插件/跨域 scope 拒绝；空插件上抛契约错，存储零调用', async () => {
  const { service, fake, readerCalls } = validService();
  await assert.rejects(() => service.read(principal, { ...scope, pluginId: '' }, request),
    /ACTIVATION_SERVICE_SCOPE_INVALID/);
  expectVerdict(await service.read(principal, { ...scope, orgId: 'org-other' }, request), 'INVALID', 'authz.domain');
  expectVerdict(await service.read(principal, { ...scope, region: 'region-other' }, request), 'INVALID', 'authz.domain');
  assert.equal(readerCalls.length, 0);
  assert.equal(fake.calls.lookup, 0);
});

test('只读授权：绑定缺失/畸形/跨域/错项目/错插件/错 run 一律拒，真读端零调用', async () => {
  const caseRecord = makeCase();
  const record = makeRecord();
  const events = [makeAcceptedEvent(caseRecord, record)];

  const missing = fakeStore({ caseRecord, record, events });
  const missingService = createActivationProposalService({
    store: missing.store, readRunBinding: bindingReader(undefined).reader,
  });
  expectVerdict(await missingService.read(principal, scope, request), 'INVALID', 'authz.denied');
  const nullService = createActivationProposalService({
    store: missing.store, readRunBinding: bindingReader(null).reader,
  });
  expectVerdict(await nullService.read(principal, scope, request), 'INVALID', 'authz.denied');

  const malformed = fakeStore({ caseRecord, record, events });
  const malformedService = createActivationProposalService({
    store: malformed.store,
    readRunBinding: bindingReader({ ...binding, pluginId: '' }).reader,
  });
  expectVerdict(await malformedService.read(principal, scope, request), 'UNAVAILABLE', 'authz.binding');

  const wrongs: ActivationRunBinding[] = [
    { ...binding, orgId: 'org-other' },
    { ...binding, region: 'region-other' },
    { ...binding, projectId: 'proj-other' },
    { ...binding, pluginId: 'plugin-other' },
    { ...binding, runId: 'run-other' },
  ];
  for (const wrong of wrongs) {
    const fake = fakeStore({ caseRecord, record, events });
    const service = createActivationProposalService({ store: fake.store, readRunBinding: bindingReader(wrong).reader });
    expectVerdict(await service.read(principal, scope, request), 'INVALID', 'authz.domain');
    assert.equal(fake.calls.lookup, 0);
    assert.equal(fake.calls.get, 0);
    assert.equal(fake.calls.recentEvents, 0);
  }
});

test('只读授权端口异常原样上抛（不吞错、不降级），真读端零调用', async () => {
  const fake = fakeStore({});
  const service = createActivationProposalService({
    store: fake.store,
    readRunBinding: () => { throw new Error('binding storage unavailable'); },
  });
  await assert.rejects(() => service.read(principal, scope, request), /binding storage unavailable/);
  assert.equal(fake.calls.lookup, 0);
});

test('真读端反例：个案缺失/非 PROPOSED/双键错/摘要错/撤回/复核缺 → 固定码透传', async () => {
  const { service } = validService();
  // 个案缺失
  const none = fakeStore({});
  expectVerdict(await createActivationProposalService({
    store: none.store, readRunBinding: bindingReader().reader,
  }).read(principal, scope, request), 'NOT_FOUND', 'case.missing');

  const record = makeRecord();
  const pending = makeCase({ status: 'PENDING' });
  const pendingStore = fakeStore({ caseRecord: pending, record, events: [makeAcceptedEvent(pending, record)] });
  expectVerdict(await createActivationProposalService({
    store: pendingStore.store, readRunBinding: bindingReader().reader,
  }).read(principal, scope, request), 'INVALID', 'case.status');

  const liveCase = makeCase();
  expectVerdict(await service.read(principal, scope, { ...request, artifactRef: ARTIFACT_DIGEST }),
    'INVALID', 'evidence.artifact');
  expectVerdict(await service.read(principal, scope, {
    ...request, knowledge: { ...request.knowledge, contentDigest: INPUT_DIGEST },
  }), 'INVALID', 'knowledge.digest');

  const revokedCase = makeCase();
  const revoked = fakeStore({
    caseRecord: revokedCase, record: makeRecord({ state: 'SUPERSEDED' }),
    events: [makeAcceptedEvent(revokedCase, makeRecord())],
  });
  expectVerdict(await createActivationProposalService({
    store: revoked.store, readRunBinding: bindingReader().reader,
  }).read(principal, scope, request), 'INVALID', 'knowledge.state');

  const noReviewCase = makeCase();
  const noReview = fakeStore({ caseRecord: noReviewCase, record: makeRecord(), events: [] });
  expectVerdict(await createActivationProposalService({
    store: noReview.store, readRunBinding: bindingReader().reader,
  }).read(principal, scope, request), 'INVALID', 'review.missing');
  assert.ok(liveCase);
});

test('失效/不可用不降级：同键歧义与坏行 → UNAVAILABLE；未知存储异常原样上抛', async () => {
  const ambiguous = fakeStore({ lookupError: new Error('LEARNING_CASE_EVENT_AMBIGUOUS') });
  expectVerdict(await createActivationProposalService({
    store: ambiguous.store, readRunBinding: bindingReader().reader,
  }).read(principal, scope, request), 'UNAVAILABLE', 'case.ambiguous');
  const badRow = fakeStore({ lookupError: new Error('LEARNING_CASE_EVENT_ROW_INVALID') });
  expectVerdict(await createActivationProposalService({
    store: badRow.store, readRunBinding: bindingReader().reader,
  }).read(principal, scope, request), 'UNAVAILABLE', 'row.invalid');
  const unknown = fakeStore({ lookupError: new Error('storage unavailable') });
  await assert.rejects(() => createActivationProposalService({
    store: unknown.store, readRunBinding: bindingReader().reader,
  }).read(principal, scope, request), /storage unavailable/);
});

test('契约错误：runId/projectId/correctionId/双键形状错在边界上抛，存储零调用', async () => {
  const { service, fake } = validService();
  await assert.rejects(() => service.read(principal, scope, { ...request, runId: '' }), /LEARNING_RUN_ID_INVALID/);
  await assert.rejects(() => service.read(principal, scope, { ...request, projectId: '' }),
    /ACTIVATION_EVIDENCE_INPUT_INVALID/);
  await assert.rejects(() => service.read(principal, scope, { ...request, correctionId: 'a/b' }),
    /LEARNING_CORRECTION_ID_INVALID/);
  await assert.rejects(() => service.read(principal, scope, { ...request, artifactDigest: 'zz' }),
    /ACTIVATION_EVIDENCE_INPUT_INVALID/);
  await assert.rejects(() => service.read(principal, scope, { ...request,
    knowledge: { entryId: 'kn-1', revision: 0, contentDigest: RECORD_DIGEST } }),
  /ACTIVATION_EVIDENCE_INPUT_INVALID/);
  assert.equal(fake.calls.lookup, 0);
  assert.equal(fake.calls.get, 0);
});

test('构造契约：缺 store 或非法 service 上抛；适配器固定主体、不伪 operator', async () => {
  assert.throws(() => createActivationProposalService({} as never), /ACTIVATION_SERVICE_DEPS_INVALID/);
  assert.throws(() => createActivationProposalService(undefined as never), /ACTIVATION_SERVICE_DEPS_INVALID/);
  const { service } = validService();
  assert.throws(() => createAggregateActivationReader(service, { ...principal, kind: 'operator' }),
    /ACTIVATION_SERVICE_PRINCIPAL_INVALID/);
  assert.throws(() => createAggregateActivationReader({} as never, principal), /ACTIVATION_SERVICE_DEPS_INVALID/);
});

test('适配聚合：reader(scope, input) 形状对齐，正例最小响应、错域拒绝', async () => {
  const { service, readerCalls } = validService();
  const reader = createAggregateActivationReader(service, principal);
  const ok = await reader(scope, request);
  expectVerdict(ok, 'VALID');
  if (ok.kind === 'VALID') assert.deepEqual(ok.evidence, { activationAt: ACTIVATED_AT });
  expectVerdict(await reader({ ...scope, pluginId: 'plugin-other' }, request), 'INVALID', 'authz.domain');
  expectVerdict(await reader({ ...scope, orgId: 'org-other' }, request), 'INVALID', 'authz.domain');
  // 正例与错插件各触达授权端口一次；错租户在 scope 边界即拒、不触达授权端口。
  assert.equal(readerCalls.length, 2);
});
