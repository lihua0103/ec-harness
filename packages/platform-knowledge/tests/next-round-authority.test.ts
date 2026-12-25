import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DECISION_EVIDENCE_SCHEMA_VERSION,
  validateDecisionEvidence,
  type DecisionEvidence,
  type NextRoundReceipt,
} from '../src/feedback/decision-evidence-v1.js';
import {
  NEXT_ROUND_AUTHORITY_INVALID,
  NEXT_ROUND_AUTHORITY_UNWIRED,
  hasValidNextRoundAuthority,
  verifyNextRoundAuthority,
  type NextRoundAuthorityLookup,
  type NextRoundAuthorityRecord,
} from '../src/feedback/next-round-authority.js';

const NOW = '2026-12-22T12:00:00.000Z';
const ROLE = 'clinical.dm';
const PROJECT = 'proj-1';
const K_DIGEST = 'a'.repeat(64);
const T_SHA = 'b'.repeat(64);

function decision(): DecisionEvidence {
  return validateDecisionEvidence({
    schemaVersion: DECISION_EVIDENCE_SCHEMA_VERSION,
    evidenceId: 'ev-1',
    idempotencyKey: 'idem-1',
    runId: 'run-1',
    projectId: PROJECT,
    scenarioId: 'sc-1',
    target: { objectType: 'field', businessObjectId: 'form-1', version: 'edc-2.1', revision: 3, sha256: T_SHA, visitId: 'V1' },
    knowledgeRef: { entryId: 'knw-1', revision: 2, contentDigest: K_DIGEST, scope: 'project' },
    decision: 'ADOPTED',
    reasonCode: 'APPLICABLE',
    rationale: 'synthetic decision',
    nextRoundCheck: { plannedRoundId: 'round-2', criterionId: 'crit-1', status: 'PENDING' },
    usageEvents: [],
    observedAt: '2026-12-22T10:00:00.000Z',
    sourceEventId: 'evt-1',
    state: 'ACTIVE',
  }, { trustedRole: ROLE, trustedProjectId: PROJECT, now: NOW });
}

function receipt(patch: Partial<NextRoundReceipt> = {}): NextRoundReceipt {
  return {
    evidenceId: 'ev-1',
    plannedRoundId: 'round-2',
    criterionId: 'crit-1',
    outcome: 'IMPROVED',
    receiptId: 'rc-1',
    observedAt: '2026-12-22T11:00:00.000Z',
    ...patch,
  };
}

function authority(record: DecisionEvidence, rc: NextRoundReceipt, patch: Partial<NextRoundAuthorityRecord> = {}): NextRoundAuthorityRecord {
  return {
    receiptId: rc.receiptId,
    evidenceId: record.evidenceId,
    projectId: record.projectId,
    orgId: 'org-1',
    regionId: 'r-a',
    target: record.target,
    knowledgeRef: record.knowledgeRef,
    runId: 'run-next-1',
    plannedRoundId: record.nextRoundCheck.plannedRoundId,
    criterionId: record.nextRoundCheck.criterionId,
    outcome: rc.outcome,
    observedAt: rc.observedAt,
    source: 'next-round-suite',
    status: 'VALID',
    ...patch,
  };
}

const expectation = (patched: Partial<ReturnType<typeof receipt>> = {}, domain: Record<string, string> = {}) => ({
  decision: decision(),
  receipt: receipt(patched),
  orgId: 'org-1',
  regionId: 'r-a',
  ...domain,
});

function lookupOf(returned: unknown): NextRoundAuthorityLookup {
  return { lookupReceipt: () => returned as NextRoundAuthorityRecord | undefined };
}

test('DE-02 权威校验正向：只按 receiptId 反查，逐项一致才成立', () => {
  const d = decision();
  const rc = receipt();
  const seen: unknown[][] = [];
  const authorityPort: NextRoundAuthorityLookup = {
    lookupReceipt: (...args: unknown[]) => {
      seen.push(args);
      return authority(d, rc);
    },
  };
  const verified = verifyNextRoundAuthority(authorityPort, { decision: d, receipt: rc, orgId: 'org-1', regionId: 'r-a' });
  assert.equal(verified.receiptId, 'rc-1');
  assert.equal(verified.runId, 'run-next-1');
  assert.ok(Object.isFrozen(verified));
  // 查证方只收到 receiptId 一个参数，未传入 outcome/observedAt/run 等请求事实
  assert.deepEqual(seen, [['rc-1']]);
  assert.equal(hasValidNextRoundAuthority(authorityPort, { decision: d, receipt: rc, orgId: 'org-1', regionId: 'r-a' }), true);
  // 未绑定域（''）同样按精确匹配成立
  const bare = authority(d, rc, { orgId: '', regionId: '' });
  assert.equal(verifyNextRoundAuthority(lookupOf(bare), { decision: d, receipt: rc, orgId: '', regionId: '' }).orgId, '');
});

test('DE-02 权威校验反例：未接/查无/形状/同证据/项目/域/制品/知识版本/同轮/轮次/准则/时间/结果/来源/状态逐项拒绝', () => {
  const d = decision();
  const rc = receipt();
  const base = authority(d, rc);
  assert.throws(() => verifyNextRoundAuthority(undefined, expectation()), new RegExp(NEXT_ROUND_AUTHORITY_UNWIRED));
  assert.throws(
    () => verifyNextRoundAuthority({} as unknown as NextRoundAuthorityLookup, expectation()),
    new RegExp(NEXT_ROUND_AUTHORITY_UNWIRED),
  );
  assert.equal(hasValidNextRoundAuthority(undefined, expectation()), false);
  assert.throws(() => verifyNextRoundAuthority(lookupOf(undefined), expectation()), new RegExp(NEXT_ROUND_AUTHORITY_INVALID));
  const badCases: Record<string, Record<string, unknown>> = {
    receiptId: { receiptId: 'rc-other' },
    evidenceId: { evidenceId: 'ev-other' },
    projectId: { projectId: 'proj-2' },
    orgId: { orgId: 'org-other' },
    regionId: { regionId: 'r-b' },
    targetSha: { target: { ...d.target, sha256: 'c'.repeat(64) } },
    targetRevision: { target: { ...d.target, revision: 99 } },
    targetVersion: { target: { ...d.target, version: 'edc-9.9' } },
    targetVisit: { target: { ...d.target, visitId: 'V2' } },
    knowledgeEntry: { knowledgeRef: { ...d.knowledgeRef, entryId: 'knw-2' } },
    knowledgeRevision: { knowledgeRef: { ...d.knowledgeRef, revision: 3 } },
    knowledgeDigest: { knowledgeRef: { ...d.knowledgeRef, contentDigest: 'd'.repeat(64) } },
    knowledgeScope: { knowledgeRef: { ...d.knowledgeRef, scope: 'shared' } },
    sameRun: { runId: d.runId },
    plannedRound: { plannedRoundId: 'round-9' },
    criterion: { criterionId: 'crit-2' },
    outcome: { outcome: 'NOT_IMPROVED' },
    timeMismatch: { observedAt: '2026-12-22T11:30:00.000Z' },
    timeBeforeDecision: { observedAt: '2026-12-22T09:00:00.000Z' },
    sourceEcho: { source: d.sourceEventId },
    revoked: { status: 'REVOKED' },
    unknownKey: { extra: true },
    missingSource: { source: undefined },
    badTargetType: { target: { ...d.target, objectType: 'patient' } },
  };
  for (const [name, patch] of Object.entries(badCases)) {
    const record = { ...base, ...patch };
    assert.throws(() => verifyNextRoundAuthority(lookupOf(record), expectation()), new RegExp(NEXT_ROUND_AUTHORITY_INVALID), name);
    assert.equal(hasValidNextRoundAuthority(lookupOf(record), expectation()), false, name);
  }
  // 时间早于决策：回执与权威一致地早于决策时间也必须拒绝
  assert.throws(
    () => verifyNextRoundAuthority(lookupOf(authority(d, receipt({ observedAt: '2026-12-22T09:00:00.000Z' }))),
      expectation({ observedAt: '2026-12-22T09:00:00.000Z' })),
    new RegExp(NEXT_ROUND_AUTHORITY_INVALID),
  );
});

test('DE-02 权威校验不吞未知异常：查证方抛出非受控错误时原样上抛', () => {
  const d = decision();
  const rc = receipt();
  const throwing: NextRoundAuthorityLookup = { lookupReceipt: () => { throw new Error('BOOM'); } };
  assert.throws(() => verifyNextRoundAuthority(throwing, { decision: d, receipt: rc, orgId: 'org-1', regionId: 'r-a' }), /BOOM/);
  assert.throws(() => hasValidNextRoundAuthority(throwing, { decision: d, receipt: rc, orgId: 'org-1', regionId: 'r-a' }), /BOOM/);
});

test('DE-03 受信区域精确绑定：同组织多区同版不得跨区通过，空区只匹配空区', () => {
  const d = decision();
  const rc = receipt();
  const a = authority(d, rc, { regionId: 'r-a' });
  assert.throws(
    () => verifyNextRoundAuthority(lookupOf(a), { decision: d, receipt: rc, orgId: 'org-1', regionId: 'r-b' }),
    new RegExp(NEXT_ROUND_AUTHORITY_INVALID),
  );
  assert.equal(hasValidNextRoundAuthority(lookupOf(a), { decision: d, receipt: rc, orgId: 'org-1', regionId: 'r-b' }), false);
  const bare = authority(d, rc, { orgId: '', regionId: '' });
  assert.throws(
    () => verifyNextRoundAuthority(lookupOf(bare), { decision: d, receipt: rc, orgId: '', regionId: 'r-a' }),
    new RegExp(NEXT_ROUND_AUTHORITY_INVALID),
  );
  assert.throws(
    () => verifyNextRoundAuthority(lookupOf(bare), { decision: d, receipt: rc, orgId: 'org-1', regionId: '' }),
    new RegExp(NEXT_ROUND_AUTHORITY_INVALID),
  );
});
