import test from 'node:test';
import assert from 'node:assert/strict';
import { digest } from '../src/schema.js';
import type { LearningCaseRecord } from '../src/learning.js';
import {
  readActivationEvidence,
  readActivationByProposal,
  type ActivationEvidenceStore,
  type ActivationEvidenceVerdict,
} from '../src/learning/activation-evidence.js';

// 固定 64hex 摘要常量（合成夹具，无真实业务数据）。
const INPUT_DIGEST = 'a'.repeat(64);
const ARTIFACT_DIGEST = 'b'.repeat(64);
const ARTIFACT_REF = 'c'.repeat(64);
const RECORD_DIGEST = 'd'.repeat(64);
const RECEIPT_DIGEST = 'e'.repeat(64);
const OTHER_DIGEST = 'f'.repeat(64);

// 与 clinical-review.ts binding 同构：测试用真实 digest 重算来源绑定，供复核签署核对。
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
    ...overrides,
  };
}

function makeAcceptedEvent(sourceCase: LearningCaseRecord, record: Record<string, unknown>,
    overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const proposal = sourceCase.proposal!;
  return {
    sequence: 1, id: record.knowledgeId, revision: record.revision,
    operation: 'KNOWLEDGE_REVIEW_ACCEPTED', createdAt: '2026-01-02T00:00:00.000Z',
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

function fakeStore(parts: {
  caseRecord?: LearningCaseRecord | undefined;
  record?: Record<string, unknown> | undefined;
  events?: Array<Record<string, unknown>>;
  lookupError?: Error;
}): ActivationEvidenceStore {
  const store = {
    learningCaseByCorrectionEvent: () => {
      if (parts.lookupError) throw parts.lookupError;
      return parts.caseRecord;
    },
    get: (id: string, revision?: number, ns?: { orgId: string; region: string }) => {
      if (!parts.record) return undefined;
      if (parts.record.knowledgeId !== id) return undefined;
      if (revision !== undefined && parts.record.revision !== revision) return undefined;
      if (ns && (parts.record.orgId !== ns.orgId || parts.record.region !== ns.region)) return undefined;
      return parts.record;
    },
    recentEvents: () => parts.events ?? [],
  };
  return store as unknown as ActivationEvidenceStore;
}

const scope = { orgId: 'org-1', region: 'region-1', pluginId: 'plugin-x' };
const input = { runId: 'run-1', correctionId: 'c-1',
  knowledge: { entryId: 'kn-1', revision: 3, contentDigest: RECORD_DIGEST } };

function expectVerdict(verdict: ActivationEvidenceVerdict,
    kind: ActivationEvidenceVerdict['kind'], reason?: string): void {
  assert.equal(verdict.kind, kind, JSON.stringify(verdict));
  if (reason !== undefined && verdict.kind !== 'VALID') assert.equal(verdict.reason, reason);
}

test('正例：精确个案+双键+PROPOSED+提案一致+ACTIVE+已留痕复核 → VALID', () => {
  const caseRecord = makeCase();
  const record = makeRecord();
  const verdict = readActivationEvidence(
    fakeStore({ caseRecord, record, events: [makeAcceptedEvent(caseRecord, record)] }), scope, input);
  expectVerdict(verdict, 'VALID');
  if (verdict.kind !== 'VALID') return;
  assert.equal(verdict.evidence.caseId, 'case-1');
  assert.equal(verdict.evidence.runId, 'run-1');
  assert.equal(verdict.evidence.correctionId, 'c-1');
  assert.equal(verdict.evidence.artifactRef, ARTIFACT_REF);
  assert.equal(verdict.evidence.artifactDigest, ARTIFACT_DIGEST);
  assert.equal(verdict.evidence.roleId, 'crc-monitor');
  assert.equal(verdict.evidence.scenario, 'ae-followup');
  assert.equal(verdict.evidence.roleVersion, 'v1');
  assert.equal(verdict.evidence.knowledgeId, 'kn-1');
  assert.equal(verdict.evidence.revision, 3);
  assert.equal(verdict.evidence.contentDigest, RECORD_DIGEST);
});

test('反例：个案真实不存在 → NOT_FOUND case.missing；知识缺失 → knowledge.missing', () => {
  expectVerdict(readActivationEvidence(fakeStore({}), scope, input), 'NOT_FOUND', 'case.missing');
  const caseRecord = makeCase();
  expectVerdict(
    readActivationEvidence(fakeStore({ caseRecord }), scope, input), 'NOT_FOUND', 'knowledge.missing');
});

test('反例：非 PROPOSED（PENDING/NO_REUSABLE）→ INVALID case.status；无提案 → case.proposal', () => {
  expectVerdict(readActivationEvidence(
    fakeStore({ caseRecord: makeCase({ status: 'PENDING' }), record: makeRecord() }), scope, input),
  'INVALID', 'case.status');
  expectVerdict(readActivationEvidence(
    fakeStore({ caseRecord: makeCase({ status: 'NO_REUSABLE' }), record: makeRecord() }), scope, input),
  'INVALID', 'case.status');
  expectVerdict(readActivationEvidence(
    fakeStore({ caseRecord: makeCase({ proposal: undefined }), record: makeRecord() }), scope, input),
  'INVALID', 'case.proposal');
});

test('反例：提案与三元组不一致 → INVALID knowledge.mismatch', () => {
  const caseRecord = makeCase();
  const crossEntry = readActivationEvidence(fakeStore({ caseRecord, record: makeRecord() }), scope, {
    runId: 'run-1', correctionId: 'c-1',
    knowledge: { entryId: 'kn-other-project', revision: 3, contentDigest: RECORD_DIGEST },
  });
  expectVerdict(crossEntry, 'INVALID', 'knowledge.mismatch');
  const crossRevision = readActivationEvidence(fakeStore({ caseRecord, record: makeRecord() }), scope, {
    runId: 'run-1', correctionId: 'c-1',
    knowledge: { entryId: 'kn-1', revision: 4, contentDigest: RECORD_DIGEST },
  });
  expectVerdict(crossRevision, 'INVALID', 'knowledge.mismatch');
});

test('反例：跨项目知识正文摘要不符 → INVALID knowledge.digest', () => {
  const caseRecord = makeCase();
  const verdict = readActivationEvidence(fakeStore({ caseRecord, record: makeRecord() }), scope, {
    runId: 'run-1', correctionId: 'c-1',
    knowledge: { entryId: 'kn-1', revision: 3, contentDigest: OTHER_DIGEST },
  });
  expectVerdict(verdict, 'INVALID', 'knowledge.digest');
});

test('反例：当前状态非 ACTIVE（CANDIDATE）→ INVALID knowledge.state', () => {
  const caseRecord = makeCase();
  const verdict = readActivationEvidence(fakeStore({
    caseRecord, record: makeRecord({ state: 'CANDIDATE' }),
    events: [makeAcceptedEvent(caseRecord, makeRecord())],
  }), scope, input);
  expectVerdict(verdict, 'INVALID', 'knowledge.state');
});

test('反例：制品双键缺失/畸形/correctionId 不等 → INVALID evidence.artifact', () => {
  const noDigest = makeCase();
  (noDigest.sourceEvent as Record<string, unknown>).semantics = {
    note: 'NEED_CORRECTION',
    evidence: { runId: 'run-1', correctionId: 'c-1', artifactRef: ARTIFACT_REF },
    clinical: { roleId: 'crc-monitor' },
  };
  expectVerdict(readActivationEvidence(
    fakeStore({ caseRecord: noDigest, record: makeRecord() }), scope, input), 'INVALID', 'evidence.artifact');
  const badHex = makeCase();
  (badHex.sourceEvent as Record<string, unknown>).semantics = {
    note: 'NEED_CORRECTION',
    evidence: { runId: 'run-1', correctionId: 'c-1', artifactRef: 'zz-not-hex', artifactDigest: ARTIFACT_DIGEST },
    clinical: { roleId: 'crc-monitor' },
  };
  expectVerdict(readActivationEvidence(
    fakeStore({ caseRecord: badHex, record: makeRecord() }), scope, input), 'INVALID', 'evidence.artifact');
  const otherCorrection = makeCase({}, {
    note: 'NEED_CORRECTION',
    evidence: { runId: 'run-1', correctionId: 'c-2', artifactRef: ARTIFACT_REF, artifactDigest: ARTIFACT_DIGEST },
    clinical: { roleId: 'crc-monitor' },
  });
  expectVerdict(readActivationEvidence(
    fakeStore({ caseRecord: otherCorrection, record: makeRecord() }), scope, input), 'INVALID', 'evidence.artifact');
});

test('反例：临床岗位缺失或纠错个案未绑项目 → INVALID clinical.role / case.project', () => {
  const noRole = makeCase({}, {
    note: 'NEED_CORRECTION',
    evidence: { runId: 'run-1', correctionId: 'c-1', artifactRef: ARTIFACT_REF, artifactDigest: ARTIFACT_DIGEST },
  });
  expectVerdict(readActivationEvidence(
    fakeStore({ caseRecord: noRole, record: makeRecord() }), scope, input), 'INVALID', 'clinical.role');
  expectVerdict(readActivationEvidence(
    fakeStore({ caseRecord: makeCase({ projectId: undefined }), record: makeRecord() }), scope, input),
  'INVALID', 'case.project');
});

test('反例：事件键与 runId/correctionId 不全等 → INVALID source.event；域不等 → scope.mismatch', () => {
  expectVerdict(readActivationEvidence(fakeStore({
    caseRecord: makeCase({ sourceEvent: makeSourceEvent({ eventId: 'revision:run-x:correction:c-1' }) }),
    record: makeRecord(),
  }), scope, input), 'INVALID', 'source.event');
  expectVerdict(readActivationEvidence(fakeStore({
    caseRecord: makeCase({ orgId: 'org-other' }), record: makeRecord(),
  }), scope, input), 'INVALID', 'scope.mismatch');
});

test('反例：复核签署缺失/自审/摘要集合非法 → INVALID review.missing', () => {
  const caseRecord = makeCase();
  const record = makeRecord();
  expectVerdict(readActivationEvidence(
    fakeStore({ caseRecord, record, events: [] }), scope, input), 'INVALID', 'review.missing');
  const selfAccepted = makeAcceptedEvent(caseRecord, record, { acceptedBy: 'operator:alice' });
  expectVerdict(readActivationEvidence(
    fakeStore({ caseRecord, record, events: [selfAccepted] }), scope, input), 'INVALID', 'review.missing');
  const emptyReceipts = makeAcceptedEvent(caseRecord, record, { receiptDigests: [] });
  expectVerdict(readActivationEvidence(
    fakeStore({ caseRecord, record, events: [emptyReceipts] }), scope, input), 'INVALID', 'review.missing');
  const wrongBinding = makeAcceptedEvent(caseRecord, record);
  (wrongBinding.details as Record<string, unknown>).clinicalReview = {
    roleId: 'crc-monitor', scenario: 'ae-followup', roleVersion: 'v1',
    sourceBinding: OTHER_DIGEST, sourceDigest: digest(caseRecord.sourceEvent),
    contentDigest: record.contentDigest, source: 'roster-x',
    capturedAt: '2026-01-02T00:00:00.000Z', expiresAt: '2027-01-02T00:00:00.000Z',
  };
  expectVerdict(readActivationEvidence(
    fakeStore({ caseRecord, record, events: [wrongBinding] }), scope, input), 'INVALID', 'review.missing');
});

test('异常：同键歧义与坏行 → UNAVAILABLE；未知存储错误原样上抛不降级', () => {
  expectVerdict(readActivationEvidence(fakeStore({
    lookupError: new Error('LEARNING_CASE_EVENT_AMBIGUOUS'),
  }), scope, input), 'UNAVAILABLE', 'case.ambiguous');
  expectVerdict(readActivationEvidence(fakeStore({
    lookupError: new Error('LEARNING_CASE_EVENT_ROW_INVALID'),
  }), scope, input), 'UNAVAILABLE', 'row.invalid');
  assert.throws(() => readActivationEvidence(fakeStore({
    lookupError: new Error('storage unavailable'),
  }), scope, input), /storage unavailable/);
});

test('契约错误在 verdict 边界外原样上抛', () => {
  const caseRecord = makeCase();
  const store = fakeStore({ caseRecord, record: makeRecord() });
  assert.throws(() => readActivationEvidence(store, scope, {
    runId: '', correctionId: 'c-1', knowledge: input.knowledge }), /LEARNING_RUN_ID_INVALID/);
  assert.throws(() => readActivationEvidence(store, scope, {
    runId: 'run-1', correctionId: 'a/b', knowledge: input.knowledge }), /LEARNING_CORRECTION_ID_INVALID/);
  assert.throws(() => readActivationEvidence(store, scope, {
    runId: 'run-1', correctionId: 'c-1',
    knowledge: { entryId: 'kn-1', revision: 0, contentDigest: RECORD_DIGEST } }),
  /ACTIVATION_EVIDENCE_INPUT_INVALID/);
  assert.throws(() => readActivationEvidence(store, scope, {
    runId: 'run-1', correctionId: 'c-1',
    knowledge: { entryId: 'kn-1', revision: 3, contentDigest: 'nothex' } }),
  /ACTIVATION_EVIDENCE_INPUT_INVALID/);
  assert.throws(() => readActivationEvidence(store, { ...scope, pluginId: '' }, input),
    /ACTIVATION_EVIDENCE_SCOPE_INVALID/);
});

/** 参数记录型 spy 读端：精确捕获查端与知识读端的实际传参与调用次数（总监返工项）。 */
function recordingStore(parts: {
  caseRecord?: LearningCaseRecord | undefined;
  record?: Record<string, unknown> | undefined;
  events?: Array<Record<string, unknown>>;
}): {
  store: ActivationEvidenceStore;
  calls: {
    lookup: Array<{ tenant: unknown; pluginId: string; runId: string; correctionId: string }>;
    get: Array<{ id: string; revision?: number; ns?: { orgId: string; region: string } }>;
    recentEvents: Array<{ id: string; offset: number; limit: number; ns: unknown }>;
  };
} {
  const calls = {
    lookup: [] as Array<{ tenant: unknown; pluginId: string; runId: string; correctionId: string }>,
    get: [] as Array<{ id: string; revision?: number; ns?: { orgId: string; region: string } }>,
    recentEvents: [] as Array<{ id: string; offset: number; limit: number; ns: unknown }>,
  };
  const store = {
    learningCaseByCorrectionEvent: (
      tenant: { orgId?: string; region?: string }, pluginId: string, runId: string, correctionId: string,
    ) => {
      calls.lookup.push({ tenant, pluginId, runId, correctionId });
      return parts.caseRecord;
    },
    get: (id: string, revision?: number, ns?: { orgId: string; region: string }) => {
      calls.get.push({ id, revision, ns });
      if (!parts.record) return undefined;
      if (parts.record.knowledgeId !== id) return undefined;
      if (revision !== undefined && parts.record.revision !== revision) return undefined;
      if (ns && (parts.record.orgId !== ns.orgId || parts.record.region !== ns.region)) return undefined;
      return parts.record;
    },
    recentEvents: (id: string, offset: number, limit: number, ns?: unknown) => {
      calls.recentEvents.push({ id, offset, limit, ns });
      return parts.events ?? [];
    },
  };
  return { store: store as unknown as ActivationEvidenceStore, calls };
}

test('spy：正链查端与知识读端实际签名传参及次数精确断言', () => {
  const caseRecord = makeCase();
  const record = makeRecord();
  const { store, calls } = recordingStore({
    caseRecord, record, events: [makeAcceptedEvent(caseRecord, record)],
  });
  expectVerdict(readActivationEvidence(store, scope, input), 'VALID');
  assert.deepEqual(calls.lookup, [
    { tenant: { orgId: 'org-1', region: 'region-1' }, pluginId: 'plugin-x', runId: 'run-1', correctionId: 'c-1' },
  ]);
  assert.deepEqual(calls.get, [
    { id: 'kn-1', revision: 3, ns: { orgId: 'org-1', region: 'region-1' } },
  ]);
  assert.deepEqual(calls.recentEvents, [
    { id: 'kn-1', offset: 0, limit: 200, ns: { orgId: 'org-1', region: 'region-1' } },
  ]);
});

test('spy：个案缺失时查端一次、知识读端与复核事件读端零调用', () => {
  const { store, calls } = recordingStore({});
  expectVerdict(readActivationEvidence(store, scope, input), 'NOT_FOUND', 'case.missing');
  assert.equal(calls.lookup.length, 1);
  assert.equal(calls.get.length, 0);
  assert.equal(calls.recentEvents.length, 0);
});

test('反例：artifactDigest 非规范 sha256（大写/非hex）不得激活 → INVALID evidence.artifact', () => {
  const upper = makeCase({}, {
    note: 'NEED_CORRECTION',
    evidence: { runId: 'run-1', correctionId: 'c-1', artifactRef: ARTIFACT_REF, artifactDigest: 'B'.repeat(64) },
    clinical: { roleId: 'crc-monitor' },
  });
  expectVerdict(readActivationEvidence(
    fakeStore({ caseRecord: upper, record: makeRecord() }), scope, input), 'INVALID', 'evidence.artifact');
  const nonHex = makeCase({}, {
    note: 'NEED_CORRECTION',
    evidence: { runId: 'run-1', correctionId: 'c-1', artifactRef: ARTIFACT_REF, artifactDigest: 'zz-not-hex' },
    clinical: { roleId: 'crc-monitor' },
  });
  expectVerdict(readActivationEvidence(
    fakeStore({ caseRecord: nonHex, record: makeRecord() }), scope, input), 'INVALID', 'evidence.artifact');
});

test('反例：知识正文摘要非规范 sha256（大写）在契约边界上抛，读端零调用', () => {
  const { store, calls } = recordingStore({ caseRecord: makeCase(), record: makeRecord() });
  assert.throws(() => readActivationEvidence(store, scope, {
    runId: 'run-1', correctionId: 'c-1',
    knowledge: { entryId: 'kn-1', revision: 3, contentDigest: 'D'.repeat(64) } }),
  /ACTIVATION_EVIDENCE_INPUT_INVALID/);
  assert.equal(calls.lookup.length, 0);
  assert.equal(calls.get.length, 0);
});

// EL13S3C3B1：按真实提案查询激活（readActivationByProposal），激活时刻=匹配签署事件 createdAt。
const proposalInput = {
  projectId: 'proj-1', runId: 'run-1', correctionId: 'c-1',
  artifactRef: ARTIFACT_REF, artifactDigest: ARTIFACT_DIGEST,
  knowledge: { entryId: 'kn-1', revision: 3, contentDigest: RECORD_DIGEST },
};
const ACTIVATED_AT = '2026-01-02T00:00:00.000Z';

test('按提案正例：双键+PROPOSED+提案一致+ACTIVE+留痕复核 → VALID 且 activationAt=事件 createdAt', () => {
  const caseRecord = makeCase();
  const record = makeRecord();
  const verdict = readActivationByProposal(
    fakeStore({ caseRecord, record, events: [makeAcceptedEvent(caseRecord, record)] }), scope, proposalInput);
  expectVerdict(verdict, 'VALID');
  if (verdict.kind !== 'VALID') return;
  assert.equal(verdict.evidence.activationAt, ACTIVATED_AT);
  assert.equal(verdict.evidence.caseId, 'case-1');
  assert.equal(verdict.evidence.runId, 'run-1');
  assert.equal(verdict.evidence.artifactRef, ARTIFACT_REF);
  assert.equal(verdict.evidence.contentDigest, RECORD_DIGEST);
});

test('按提案 spy：单次读——查端/知识读端/复核事件读端各一次，无重复查询', () => {
  const caseRecord = makeCase();
  const record = makeRecord();
  const { store, calls } = recordingStore({
    caseRecord, record, events: [makeAcceptedEvent(caseRecord, record)],
  });
  expectVerdict(readActivationByProposal(store, scope, proposalInput), 'VALID');
  assert.equal(calls.lookup.length, 1);
  assert.equal(calls.get.length, 1);
  assert.equal(calls.recentEvents.length, 1);
});

test('按提案反例：双键与个案不等 → INVALID evidence.artifact；项目不等 → case.project', () => {
  const caseRecord = makeCase();
  const record = makeRecord();
  const live = fakeStore({ caseRecord, record, events: [makeAcceptedEvent(caseRecord, record)] });
  expectVerdict(readActivationByProposal(live, scope,
    { ...proposalInput, artifactRef: OTHER_DIGEST }), 'INVALID', 'evidence.artifact');
  expectVerdict(readActivationByProposal(live, scope,
    { ...proposalInput, artifactDigest: OTHER_DIGEST }), 'INVALID', 'evidence.artifact');
  expectVerdict(readActivationByProposal(live, scope,
    { ...proposalInput, projectId: 'proj-other' }), 'INVALID', 'case.project');
});

test('按提案反例：签署事件缺/坏 createdAt → INVALID activation.time，不伪有效', () => {
  const caseRecord = makeCase();
  const record = makeRecord();
  const noTime = makeAcceptedEvent(caseRecord, record);
  noTime.createdAt = undefined;
  expectVerdict(readActivationByProposal(
    fakeStore({ caseRecord, record, events: [noTime] }), scope, proposalInput), 'INVALID', 'activation.time');
  const badTime = makeAcceptedEvent(caseRecord, record);
  badTime.createdAt = 'not-a-time';
  expectVerdict(readActivationByProposal(
    fakeStore({ caseRecord, record, events: [badTime] }), scope, proposalInput), 'INVALID', 'activation.time');
});

test('按提案反例：撤回（非 ACTIVE）→ knowledge.state；复核缺失 → review.missing', () => {
  const caseRecord = makeCase();
  const revoked = makeRecord({ state: 'SUPERSEDED' });
  expectVerdict(readActivationByProposal(
    fakeStore({ caseRecord, record: revoked,
      events: [makeAcceptedEvent(caseRecord, makeRecord())] }), scope, proposalInput),
  'INVALID', 'knowledge.state');
  const record = makeRecord();
  expectVerdict(readActivationByProposal(
    fakeStore({ caseRecord, record, events: [] }), scope, proposalInput), 'INVALID', 'review.missing');
});

test('按提案异常与契约：未知存储错误上抛；项目/双键形状错边界上抛且读端零调用', () => {
  assert.throws(() => readActivationByProposal(fakeStore({
    lookupError: new Error('storage unavailable'),
  }), scope, proposalInput), /storage unavailable/);
  const { store, calls } = recordingStore({});
  assert.throws(() => readActivationByProposal(store, scope,
    { ...proposalInput, artifactDigest: 'zz' }), /ACTIVATION_EVIDENCE_INPUT_INVALID/);
  assert.throws(() => readActivationByProposal(store, scope,
    { ...proposalInput, projectId: '' }), /ACTIVATION_EVIDENCE_INPUT_INVALID/);
  assert.throws(() => readActivationByProposal(store, scope,
    { ...proposalInput, correctionId: 'a/b' }), /LEARNING_CORRECTION_ID_INVALID/);
  assert.equal(calls.lookup.length, 0);
  assert.equal(calls.get.length, 0);
  assert.equal(calls.recentEvents.length, 0);
});

test('回归：旧 readActivationEvidence 语义不变（VALID 与 review.missing 两态），布尔 API 未改', () => {
  const caseRecord = makeCase();
  const record = makeRecord();
  expectVerdict(readActivationEvidence(
    fakeStore({ caseRecord, record, events: [makeAcceptedEvent(caseRecord, record)] }), scope, input), 'VALID');
  expectVerdict(readActivationEvidence(
    fakeStore({ caseRecord, record, events: [] }), scope, input), 'INVALID', 'review.missing');
});

// EL13S3C2B2A：外层事件号正确时仍须防嵌套 semantics.evidence.runId 错配/缺失；真匹配签署作对照。
function nestedRunIdSemantics(runId: string | undefined): Record<string, unknown> {
  return {
    note: 'NEED_CORRECTION',
    evidence: {
      ...(runId !== undefined ? { runId } : {}),
      correctionId: 'c-1', artifactRef: ARTIFACT_REF, artifactDigest: ARTIFACT_DIGEST,
    },
    clinical: { roleId: 'crc-monitor', scenario: 'ae-followup', roleVersion: 'v1' },
  };
}

test('按纠错查路径：嵌套 evidence.runId 错配/缺失 → INVALID evidence.artifact；真匹配签署为 VALID', () => {
  const record = makeRecord();
  const wrong = makeCase({}, nestedRunIdSemantics('run-2'));
  expectVerdict(readActivationEvidence(fakeStore({
    caseRecord: wrong, record, events: [makeAcceptedEvent(wrong, record)],
  }), scope, input), 'INVALID', 'evidence.artifact');
  const missing = makeCase({}, nestedRunIdSemantics(undefined));
  expectVerdict(readActivationEvidence(fakeStore({
    caseRecord: missing, record, events: [makeAcceptedEvent(missing, record)],
  }), scope, input), 'INVALID', 'evidence.artifact');
  const matched = makeCase();
  expectVerdict(readActivationEvidence(fakeStore({
    caseRecord: matched, record, events: [makeAcceptedEvent(matched, record)],
  }), scope, input), 'VALID');
});

test('按提案路径：嵌套 evidence.runId 错配/缺失 → INVALID evidence.artifact；真匹配签署为 VALID', () => {
  const record = makeRecord();
  const wrong = makeCase({}, nestedRunIdSemantics('run-2'));
  expectVerdict(readActivationByProposal(fakeStore({
    caseRecord: wrong, record, events: [makeAcceptedEvent(wrong, record)],
  }), scope, proposalInput), 'INVALID', 'evidence.artifact');
  const missing = makeCase({}, nestedRunIdSemantics(undefined));
  expectVerdict(readActivationByProposal(fakeStore({
    caseRecord: missing, record, events: [makeAcceptedEvent(missing, record)],
  }), scope, proposalInput), 'INVALID', 'evidence.artifact');
  const matched = makeCase();
  expectVerdict(readActivationByProposal(fakeStore({
    caseRecord: matched, record, events: [makeAcceptedEvent(matched, record)],
  }), scope, proposalInput), 'VALID');
});

// EL13S3C2B2AR：外层 sourceEvent.runId 错配/缺失（eventId 与内嵌 evidence 均正确）须拒；真匹配为对照。
function outerRunIdEvent(runId: string | undefined): Record<string, unknown> {
  const event = makeSourceEvent();
  if (runId === undefined) delete event.runId;
  else event.runId = runId;
  return event;
}

test('按纠错查路径：外层 sourceEvent.runId 错配/缺失（eventId 与内嵌正确）→ INVALID source.event；真匹配为 VALID', () => {
  const record = makeRecord();
  const wrong = makeCase({ sourceEvent: outerRunIdEvent('run-2') });
  expectVerdict(readActivationEvidence(fakeStore({
    caseRecord: wrong, record, events: [makeAcceptedEvent(wrong, record)],
  }), scope, input), 'INVALID', 'source.event');
  const missing = makeCase({ sourceEvent: outerRunIdEvent(undefined) });
  expectVerdict(readActivationEvidence(fakeStore({
    caseRecord: missing, record, events: [makeAcceptedEvent(missing, record)],
  }), scope, input), 'INVALID', 'source.event');
  const matched = makeCase();
  expectVerdict(readActivationEvidence(fakeStore({
    caseRecord: matched, record, events: [makeAcceptedEvent(matched, record)],
  }), scope, input), 'VALID');
});

test('按提案路径：外层 sourceEvent.runId 错配/缺失（eventId 与内嵌正确）→ INVALID source.event；真匹配为 VALID', () => {
  const record = makeRecord();
  const wrong = makeCase({ sourceEvent: outerRunIdEvent('run-2') });
  expectVerdict(readActivationByProposal(fakeStore({
    caseRecord: wrong, record, events: [makeAcceptedEvent(wrong, record)],
  }), scope, proposalInput), 'INVALID', 'source.event');
  const missing = makeCase({ sourceEvent: outerRunIdEvent(undefined) });
  expectVerdict(readActivationByProposal(fakeStore({
    caseRecord: missing, record, events: [makeAcceptedEvent(missing, record)],
  }), scope, proposalInput), 'INVALID', 'source.event');
  const matched = makeCase();
  expectVerdict(readActivationByProposal(fakeStore({
    caseRecord: matched, record, events: [makeAcceptedEvent(matched, record)],
  }), scope, proposalInput), 'VALID');
});
