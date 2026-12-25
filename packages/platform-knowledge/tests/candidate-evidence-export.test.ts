/** AX04A 候选级受信证据导出回归：真实 PK binder 全件核 + PC 链接/后轮核，响应不导出任何决策正文。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createCandidateEvidenceExportService,
  createTrustedPcExportPorts,
  verifyCandidateEvidenceSync,
} from '../src/learning/candidate-evidence-export.js';
import { candidateEvidenceDigest } from '../src/experience/candidate-pattern.js';

const ORG = 'org1';
const REGION = 'r1';
const TENANT = 't1';
const PROJECT = 'p1';
const SCENE = 's1';
const KID = 'k-1';
const REV = 3;
const DIGEST = 'a'.repeat(64);
const TARGET_SHA = 'b'.repeat(64);
const RUN = 'run-1';
const OBS = '2026-01-01T00:00:00.000Z';
const NEXT_OBS = '2026-02-01T00:00:00.000Z';

function decision(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    evidenceId: id,
    idempotencyKey: `idem-${id}`,
    runId: RUN,
    projectId: PROJECT,
    scenarioId: SCENE,
    roleId: 'clinical.qc',
    target: { objectType: 'rule', businessObjectId: KID, version: '1', revision: REV, sha256: TARGET_SHA },
    knowledgeRef: { entryId: KID, revision: REV, contentDigest: DIGEST, scope: 'plugin' },
    decision: 'ADOPTED',
    reasonCode: 'R-1',
    rationale: 'CLINICAL_BODY_SECRET',
    nextRoundCheck: { plannedRoundId: 'round-2', criterionId: 'crit-1', status: 'PENDING' },
    usageEvents: [],
    correctionId: null,
    observedAt: OBS,
    sourceEventId: 'src-1',
    state: 'ACTIVE',
    ...overrides,
  };
}

function projection(id: string, receiptId: string, overrides: Record<string, unknown> = {}) {
  return {
    evidenceId: id,
    plannedRoundId: 'round-2',
    criterionId: 'crit-1',
    outcome: 'IMPROVED',
    receiptId,
    observedAt: NEXT_OBS,
    ...overrides,
  };
}

function harness(options: { projectId?: string; runId?: string; currentRoundId?: string } = {}) {
  const runId = options.runId ?? RUN;
  const decisions = new Map<string, Record<string, unknown>>([
    ['ev-a', decision('ev-a', { runId })],
    ['ev-b', decision('ev-b', { runId })],
  ]);
  const retracted = new Set<string>();
  const cases = new Map<string, Record<string, unknown>>();
  const pattern: Record<string, unknown> = {
    scope: { orgId: ORG, regionId: REGION, projectId: PROJECT, sceneId: SCENE },
    evidenceRefs: [
      { evidenceId: 'ev-a', digest: candidateEvidenceDigest(decisions.get('ev-a')) },
      { evidenceId: 'ev-b', digest: candidateEvidenceDigest(decisions.get('ev-b')) },
    ],
    sourceCaseIds: [],
  };
  const knowledge: Record<string, unknown> = {
    revision: REV,
    contentDigest: DIGEST,
    scope: 'plugin',
    state: 'CANDIDATE',
    kind: 'insight',
    orgId: ORG,
    region: REGION,
    pattern,
  };
  const projections = new Map<string, unknown>([
    ['ev-a', projection('ev-a', 'r2-a')],
    ['ev-b', projection('ev-b', 'r2-b')],
  ]);
  const links = new Map<string, unknown>([
    ['ev-a', { evidenceId: 'ev-a', receiptId: 'r1-a' }],
    ['ev-b', { evidenceId: 'ev-b', receiptId: 'r1-b' }],
  ]);
  const authorityRecords = new Map<string, unknown>();
  const flags: Record<string, unknown> = {};
  let retractCalls = 0;
  const authorityRecord = (id: string, receiptId: string, overrides: Record<string, unknown> = {}) => {
    const d = decisions.get(id) ?? decision(id);
    return {
      receiptId,
      evidenceId: id,
      projectId: PROJECT,
      orgId: ORG,
      regionId: REGION,
      target: d.target,
      knowledgeRef: d.knowledgeRef,
      runId: 'run-2',
      plannedRoundId: 'round-2',
      criterionId: 'crit-1',
      outcome: 'IMPROVED',
      observedAt: NEXT_OBS,
      source: 'src-2',
      status: 'VALID',
      ...overrides,
    };
  };
  authorityRecords.set('r2-a', authorityRecord('ev-a', 'r2-a'));
  authorityRecords.set('r2-b', authorityRecord('ev-b', 'r2-b'));

  const store = {
    get: (entryId: string, revision?: number, tenant?: { orgId?: string; region?: string }) => {
      if (entryId !== KID) return undefined;
      if (tenant && (tenant.orgId !== ORG || tenant.region !== REGION)) return undefined;
      if (revision !== undefined && revision !== REV) return undefined;
      return knowledge;
    },
    decisionEvidenceGet: (evidenceId: string) => {
      if (flags.decisionThenable === true) return { then: () => undefined };
      if (flags.decisionGetThrows === true) throw new Error('BOOM_SECRET');
      return decisions.get(evidenceId);
    },
    decisionEvidenceRetracted: (evidenceId: string) => {
      retractCalls += 1;
      if (typeof flags.retractValue !== 'undefined') return flags.retractValue;
      if (typeof flags.retractOnCall === 'number' && retractCalls === flags.retractOnCall) return true;
      return retracted.has(evidenceId);
    },
    learningCaseGet: (caseId: string) => cases.get(caseId),
  };
  const linkScopes: Array<Record<string, unknown>> = [];
  const pcSource = {
    getReceiptLinkByEvidence: (scope: Record<string, unknown>, evidenceId: string) => {
      linkScopes.push(scope);
      if (flags.linkThenable === true) return { then: () => undefined };
      return links.get(evidenceId);
    },
    nextRoundAuthority: {
      getProjectionByEvidence: (evidenceId: string) => {
        if (flags.projectionThenable === true) return { then: () => undefined };
        return projections.get(evidenceId);
      },
      lookupReceipt: (receiptId: string) => {
        if (flags.lookupThenable === true) return { then: () => undefined };
        return authorityRecords.get(receiptId);
      },
    },
  };
  const pcScope = {
    tenantId: TENANT,
    projectId: options.projectId ?? PROJECT,
    orgId: ORG,
    regionId: REGION,
  };
  const pc = createTrustedPcExportPorts({ pc: pcSource, scope: pcScope });
  const trustedScope = {
    orgId: ORG,
    region: REGION,
    trustedRegion: '',
    currentRoundId: options.currentRoundId ?? 'round-1',
    ...(options.projectId !== undefined ? { projectId: options.projectId } : {}),
  };
  const service = createCandidateEvidenceExportService({
    store,
    pc,
    trustedScope,
  });
  const request = (overrides: Record<string, unknown> = {}) => ({
    principal: { actorId: 'op-1', kind: 'operator', orgId: ORG, region: REGION },
    runId,
    knowledgeId: KID,
    revision: REV,
    ...overrides,
  });
  return {
    service,
    request,
    store,
    pc,
    pcSource,
    pcScope,
    trustedScope,
    linkScopes,
    decisions,
    retracted,
    cases,
    pattern,
    knowledge,
    projections,
    links,
    authorityRecords,
    authorityRecord,
    projection,
    flags,
  };
}

async function expectReject(
  h: ReturnType<typeof harness>,
  request: unknown,
  code: string,
): Promise<void> {
  const out = await h.service.exportCandidateEvidence(request);
  assert.equal(out.ok, false);
  if (out.ok) return;
  assert.equal(out.code, code);
  assert.deepEqual(Object.keys(out).sort(), ['blockers', 'code', 'ok']);
  assert.deepEqual(out.blockers, [code]);
}

test('AX04A success: candidate-level binding only, no decision body or rationale leaked', async () => {
  const h = harness();
  const out = await h.service.exportCandidateEvidence(h.request());
  assert.equal(out.ok, true);
  if (!out.ok) return;
  assert.deepEqual(out.candidate, { knowledgeId: KID, revision: REV, contentDigest: DIGEST });
  assert.equal(out.runId, RUN);
  assert.deepEqual(out.evidenceRefs.map((entry) => entry.evidenceId), ['ev-a', 'ev-b']);
  assert.equal(out.evidenceRefs[0].nextRoundReceiptId, 'r2-a');
  assert.equal(out.evidenceRefs[1].nextRoundReceiptId, 'r2-b');
  assert.equal(out.evidenceRefs[0].digest, h.pattern.evidenceRefs instanceof Array
    ? (h.pattern.evidenceRefs as Array<{ digest: string }>)[0].digest : '');
  const text = JSON.stringify(out);
  for (const forbidden of ['CLINICAL_BODY_SECRET', 'rationale', 'SECRET', 'target', 'knowledgeRef']) {
    assert.ok(!text.includes(forbidden), `response must not include ${forbidden}`);
  }
  assert.equal(h.linkScopes.length, 2);
  assert.deepEqual(h.linkScopes[0], { tenantId: TENANT, projectId: PROJECT, orgId: ORG, regionId: REGION });
});

test('AX04A request: principal domain, runId and forbidden evidence list rejected', async () => {
  const h = harness();
  await expectReject(h, h.request({ principal: { actorId: 'op-1', orgId: 'org-other', region: REGION } }), 'PRINCIPAL_UNAUTHORIZED');
  await expectReject(h, h.request({ principal: { actorId: 'op-1', orgId: ORG, region: 'r-other' } }), 'PRINCIPAL_UNAUTHORIZED');
  await expectReject(h, h.request({ runId: 'scoring' }), 'RUN_INVALID');
  await expectReject(h, h.request({ runId: '' }), 'RUN_INVALID');
  await expectReject(h, h.request({ evidenceRefs: [{ evidenceId: 'ev-a', digest: '0'.repeat(64) }] }), 'REQUEST_INVALID');
  await expectReject(h, h.request({ revision: 0 }), 'REQUEST_INVALID');
  await expectReject(h, h.request({ principal: null }), 'REQUEST_INVALID');
  await expectReject(h, null, 'REQUEST_INVALID');
});

test('AX04A candidate: exact revision, state and trusted project domain enforced', async () => {
  const h = harness();
  await expectReject(h, h.request({ revision: REV + 1 }), 'CANDIDATE_NOT_FOUND');
  await expectReject(h, h.request({ knowledgeId: 'k-other' }), 'CANDIDATE_NOT_FOUND');
  h.knowledge.state = 'ACTIVE';
  await expectReject(h, h.request(), 'CANDIDATE_INVALID');
  h.knowledge.state = 'CANDIDATE';
  const scoped = harness({ projectId: 'p-other' });
  await expectReject(scoped, scoped.request(), 'DOMAIN_MISMATCH');
  const badScope = harness();
  (badScope.pattern.scope as Record<string, unknown>).orgId = 'org-other';
  await expectReject(badScope, badScope.request(), 'DOMAIN_MISMATCH');
});

test('AX04A PK binder: retraction and missing decision fail closed through real bindCandidatePatternEvidence', async () => {
  const retracted = harness();
  retracted.retracted.add('ev-a');
  await expectReject(retracted, retracted.request(), 'CANDIDATE_PATTERN_EVIDENCE_UNVERIFIED');
  const missing = harness();
  missing.decisions.delete('ev-b');
  await expectReject(missing, missing.request(), 'CANDIDATE_PATTERN_EVIDENCE_UNVERIFIED');
  const forged = harness();
  (forged.pattern.evidenceRefs as Array<{ digest: string }>)[0].digest = '0'.repeat(64);
  await expectReject(forged, forged.request(), 'CANDIDATE_PATTERN_EVIDENCE_UNVERIFIED');
  const drift = harness();
  drift.knowledge.revision = REV + 1;
  await expectReject(drift, drift.request(), 'CANDIDATE_INVALID');
  const sourceCase = harness();
  (sourceCase.pattern.sourceCaseIds as string[]).push('case-missing');
  await expectReject(sourceCase, sourceCase.request(), 'CANDIDATE_PATTERN_CASE_UNVERIFIED');
});

test('AX04AR PK binder: port unavailable (throw/thenable/non-boolean) rejects as TRUSTED_PORT_ERROR without body', async () => {
  const h = harness();
  h.flags.retractValue = 0;
  await expectReject(h, h.request(), 'TRUSTED_PORT_ERROR');
  const thenable = harness();
  thenable.flags.decisionThenable = true;
  await expectReject(thenable, thenable.request(), 'TRUSTED_PORT_ERROR');
  const throwing = harness();
  throwing.flags.decisionGetThrows = true;
  const out = await throwing.service.exportCandidateEvidence(throwing.request());
  assert.equal(out.ok, false);
  if (out.ok) return;
  assert.equal(out.code, 'TRUSTED_PORT_ERROR');
  assert.ok(!JSON.stringify(out).includes('BOOM_SECRET'));
});

test('AX04A TOCTOU: retraction flipped after binder is caught by per-ref strict boolean check', async () => {
  const h = harness();
  h.flags.retractOnCall = 3;
  await expectReject(h, h.request(), 'DECISION_EVIDENCE_RETRACTED');
});

test('AX04A PC next round: missing, boolean, thenable and forged projection rejected', async () => {
  const missing = harness();
  missing.projections.delete('ev-a');
  await expectReject(missing, missing.request(), 'NEXT_ROUND_RECEIPT_MISSING');
  const bool = harness();
  bool.projections.set('ev-a', true);
  await expectReject(bool, bool.request(), 'NEXT_ROUND_RECEIPT_MISMATCH');
  const thenable = harness();
  thenable.flags.projectionThenable = true;
  await expectReject(thenable, thenable.request(), 'TRUSTED_PORT_ERROR');
  const forged = harness();
  forged.projections.set('ev-a', projection('ev-a', 'r2-a', { evidenceId: 'ev-other' }));
  await expectReject(forged, forged.request(), 'NEXT_ROUND_RECEIPT_MISMATCH');
  const extra = harness();
  extra.projections.set('ev-a', { ...projection('ev-a', 'r2-a'), extra: 'x' });
  await expectReject(extra, extra.request(), 'NEXT_ROUND_RECEIPT_MISMATCH');
});

test('AX04A PC next round: replay changes (revoked, same run/source, earlier time) rejected', async () => {
  const revoked = harness();
  revoked.authorityRecords.set('r2-a', revoked.authorityRecord('ev-a', 'r2-a', { status: 'REVOKED' }));
  await expectReject(revoked, revoked.request(), 'NEXT_ROUND_RECEIPT_MISMATCH');
  const sameRun = harness();
  sameRun.authorityRecords.set('r2-a', sameRun.authorityRecord('ev-a', 'r2-a', { runId: RUN }));
  await expectReject(sameRun, sameRun.request(), 'NEXT_ROUND_RECEIPT_MISMATCH');
  const sameSource = harness();
  sameSource.authorityRecords.set('r2-a', sameSource.authorityRecord('ev-a', 'r2-a', { source: 'src-1' }));
  await expectReject(sameSource, sameSource.request(), 'NEXT_ROUND_RECEIPT_MISMATCH');
  const earlier = harness();
  const early = '2025-12-31T00:00:00.000Z';
  earlier.projections.set('ev-a', projection('ev-a', 'r2-a', { observedAt: early }));
  earlier.authorityRecords.set('r2-a', earlier.authorityRecord('ev-a', 'r2-a', { observedAt: early }));
  await expectReject(earlier, earlier.request(), 'NEXT_ROUND_RECEIPT_MISMATCH');
});

test('AX04A PC next round: only IMPROVED accepted and receipt id cannot be reused across refs', async () => {
  const nonImproved = harness();
  nonImproved.projections.set('ev-a', projection('ev-a', 'r2-a', { outcome: 'NOT_IMPROVED' }));
  nonImproved.authorityRecords.set('r2-a', nonImproved.authorityRecord('ev-a', 'r2-a', { outcome: 'NOT_IMPROVED' }));
  await expectReject(nonImproved, nonImproved.request(), 'NEXT_ROUND_NOT_IMPROVED');
  const reused = harness();
  reused.projections.set('ev-b', projection('ev-b', 'r2-a'));
  await expectReject(reused, reused.request(), 'NEXT_ROUND_RECEIPT_MISMATCH');
});

test('AX04A PC receipt link: missing link and R1 equal to R2 rejected', async () => {
  const missing = harness();
  missing.links.delete('ev-b');
  await expectReject(missing, missing.request(), 'ACCEPTANCE_RECEIPT_BINDING_MISSING');
  const missingField = harness();
  missingField.links.set('ev-a', { evidenceId: 'ev-a' });
  await expectReject(missingField, missingField.request(), 'ACCEPTANCE_RECEIPT_BINDING_MISSING');
  const sameId = harness();
  sameId.links.set('ev-a', { evidenceId: 'ev-a', receiptId: 'r2-a' });
  await expectReject(sameId, sameId.request(), 'ACCEPTANCE_RECEIPT_BINDING_MISMATCH');
  const thenable = harness();
  thenable.flags.linkThenable = true;
  await expectReject(thenable, thenable.request(), 'TRUSTED_PORT_ERROR');
});

test('AX04A no cache: each export re-reads PK and PC state', async () => {
  const h = harness();
  const first = await h.service.exportCandidateEvidence(h.request());
  assert.equal(first.ok, true);
  h.retracted.add('ev-a');
  await expectReject(h, h.request(), 'CANDIDATE_PATTERN_EVIDENCE_UNVERIFIED');
  h.retracted.delete('ev-a');
  h.authorityRecords.set('r2-a', h.authorityRecord('ev-a', 'r2-a', { status: 'REVOKED' }));
  await expectReject(h, h.request(), 'NEXT_ROUND_RECEIPT_MISMATCH');
});

test('AX04AR state: missing candidate state is rejected, not defaulted green', async () => {
  const h = harness();
  delete (h.knowledge as Record<string, unknown>).state;
  await expectReject(h, h.request(), 'CANDIDATE_INVALID');
});

test('AX04AR currentRoundId: trusted config required, invalid rejected, request self-report rejected', async () => {
  const h = harness();
  const base = { orgId: ORG, region: REGION, trustedRegion: '' };
  const create = (trustedScope: unknown) => createCandidateEvidenceExportService({
    store: h.store, pc: h.pc, trustedScope: trustedScope as never,
  });
  assert.throws(() => create(base), /CANDIDATE_EXPORT_CONFIG_INVALID/);
  for (const bad of ['', ' ', 'bad round', ' round-1', undefined, null]) {
    assert.throws(() => create({ ...base, currentRoundId: bad }), /CANDIDATE_EXPORT_CONFIG_INVALID/);
  }
  await expectReject(h, h.request({ currentRoundId: 'round-1' }), 'REQUEST_INVALID');
});

test('AX04AR roundId: true same round rejected via trusted currentRoundId', async () => {
  const h = harness({ currentRoundId: 'round-2' });
  await expectReject(h, h.request(), 'NEXT_ROUND_SAME_ROUND');
});

test('AX04AR roundId: runId equal to plannedRoundId is not a same-round collision', async () => {
  const h = harness({ runId: 'round-2' });
  const out = await h.service.exportCandidateEvidence(h.request());
  assert.equal(out.ok, true);
});

test('AX04AR PC factory: bare ports, missing or mismatched four-domain scope rejected', () => {
  const h = harness();
  assert.throws(() => createCandidateEvidenceExportService({
    store: h.store, pc: h.pcSource as never, trustedScope: h.trustedScope,
  }), /CANDIDATE_EXPORT_CONFIG_INVALID/);
  assert.throws(() => createTrustedPcExportPorts({
    pc: h.pcSource, scope: { tenantId: TENANT, projectId: PROJECT, orgId: ORG },
  }), /CANDIDATE_EXPORT_PC_SCOPE_INVALID/);
  assert.throws(() => createTrustedPcExportPorts({
    pc: h.pcSource, scope: { tenantId: '', projectId: PROJECT, orgId: ORG, regionId: REGION },
  }), /CANDIDATE_EXPORT_PC_SCOPE_INVALID/);
  assert.throws(() => createTrustedPcExportPorts({
    pc: { getReceiptLinkByEvidence: () => undefined },
    scope: { tenantId: TENANT, projectId: PROJECT, orgId: ORG, regionId: REGION },
  }), /CANDIDATE_EXPORT_PC_CONFIG_INVALID/);
  const wrongOrg = createTrustedPcExportPorts({
    pc: h.pcSource, scope: { tenantId: TENANT, projectId: PROJECT, orgId: 'org-other', regionId: REGION },
  });
  assert.throws(() => createCandidateEvidenceExportService({
    store: h.store, pc: wrongOrg, trustedScope: h.trustedScope,
  }), /CANDIDATE_EXPORT_CONFIG_INVALID/);
  const wrongProject = createTrustedPcExportPorts({
    pc: h.pcSource, scope: { tenantId: TENANT, projectId: 'p-other', orgId: ORG, regionId: REGION },
  });
  assert.throws(() => createCandidateEvidenceExportService({
    store: h.store, pc: wrongProject, trustedScope: { ...h.trustedScope, projectId: PROJECT },
  }), /CANDIDATE_EXPORT_CONFIG_INVALID/);
});

test('AX04AR authority domain: wrong org or fabricated tenantId field rejected (14-key record untouched)', async () => {
  const wrongOrg = harness();
  wrongOrg.authorityRecords.set('r2-a', wrongOrg.authorityRecord('ev-a', 'r2-a', { orgId: 'org-other' }));
  await expectReject(wrongOrg, wrongOrg.request(), 'NEXT_ROUND_RECEIPT_MISMATCH');
  const extra = harness();
  extra.authorityRecords.set('r2-a', {
    ...(extra.authorityRecord('ev-a', 'r2-a') as Record<string, unknown>),
    tenantId: TENANT,
  });
  await expectReject(extra, extra.request(), 'NEXT_ROUND_RECEIPT_MISMATCH');
});

test('AXFINAL2 export rejects ACTIVE and request state override', async () => {
  const active = harness();
  active.knowledge.state = 'ACTIVE';
  await expectReject(active, active.request(), 'CANDIDATE_INVALID');
  const h = harness();
  await expectReject(h, h.request({ state: 'ACTIVE' }), 'REQUEST_INVALID');
});

test('AXFINAL2 shared sync core: missing PK port fails closed with fixed code', () => {
  const h = harness();
  const out = verifyCandidateEvidenceSync({
    store: { ...h.store, decisionEvidenceGet: undefined } as never,
    pc: h.pc,
    trustedScope: h.trustedScope,
    runId: RUN,
    knowledgeId: KID,
    revision: REV,
    candidate: h.knowledge as never,
  });
  assert.equal(out.ok, false);
  if (out.ok) return;
  assert.equal(out.code, 'TRUSTED_PORT_ERROR');
});
