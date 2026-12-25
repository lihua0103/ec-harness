// ============================================================================
// scripts/tests/learning-acceptance-evidence.test.mjs — EL-12 学习验收证据贯穿定点自检：
// 正向（LOW+全证据→自动验证）、无凭据、撤回、错版、错 run 一律拒绝不回退旧口径，
// 风险/冲突路由不自动激活，gateEndorseActivation 与 dvp activateCandidates 接线回归。
// ============================================================================
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  assembleAcceptanceEvidenceBundle,
  gateEndorseActivation,
  loadEntryFormalInput,
  revocationBlockers,
  verifyAcceptanceEvidence,
} from '../lib/learning-acceptance/verify-evidence.mjs';
import {
  assertRegisteredIdentityMatches,
  auditedBindingOf,
  loadActivationContext,
  loadRegisteredIdentity,
  parseActivationContext,
  resolveAuthorityIdentity,
  resolveIndependentDigest,
} from '../lib/learning-acceptance/authority-context.mjs';
import { candidateEvidenceDigest } from '../lib/learning-acceptance/evidence-binder.mjs';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { activateCandidates } from '../lib/dvp-learning-round/acceptance.mjs';
import { activateCandidates as edcActivateCandidates } from '../lib/edc-learning-round/acceptance.mjs';

const SHA = 'a'.repeat(64);

// R3、存储流水 5、知识修订 2 三条独立轴：审定 R=3、流水=5、候选知识修订=2。
const TEST_RECORDS = new Map();
function decisionEvidenceOf({
  knowledgeId = "k-1", revision = 2, evidenceId = "decision:run-qc:" + knowledgeId + ":r" + revision,
  runId = "run-qc", sha = SHA, targetRevision = 3, overrides = {},
} = {}) {
  return {
    schemaVersion: "decision-evidence/v1",
    evidenceId,
    idempotencyKey: "idem:" + evidenceId,
    runId,
    projectId: "proj-1",
    scenarioId: "scene-1",
    roleId: "clinical.qc",
    target: { objectType: "artifact", businessObjectId: knowledgeId, version: "v1", revision: targetRevision, sha256: sha },
    knowledgeRef: { entryId: knowledgeId, revision, contentDigest: sha, scope: "plugin" },
    decision: "ADOPTED",
    reasonCode: "APPLICABLE",
    rationale: "历史评审采纳记录",
    nextRoundCheck: { plannedRoundId: "next-round:r" + revision, criterionId: "review-run-succeeded", status: "PASSED" },
    usageEvents: [],
    observedAt: "2026-12-22T01:00:00.000Z",
    sourceEventId: "event:" + evidenceId,
    state: "ACTIVE",
    ...overrides,
  };
}
function evidenceSetOf({ knowledgeId = "k-1", revision = 2, runId = "run-qc", sha = SHA, targetRevision = 3 } = {}) {
  const idA = "decision:" + runId + ":" + knowledgeId + ":r" + revision;
  const idB = idA + ":b";
  const a = decisionEvidenceOf({ knowledgeId, revision, evidenceId: idA, runId, sha, targetRevision });
  const b = decisionEvidenceOf({ knowledgeId, revision, evidenceId: idB, runId, sha, targetRevision });
  TEST_RECORDS.set(idA, a); TEST_RECORDS.set(idB, b);
  return { a, b, refs: [{ evidenceId: idA, digest: candidateEvidenceDigest(a) }, { evidenceId: idB, digest: candidateEvidenceDigest(b) }] };
}
function makeTrustedPort({
  receiptId = "rcpt-r3", records = TEST_RECORDS, receipts = {}, retracted = {}, knowledge = {}, links = {}, overrides = {},
} = {}) {
  const get = (id) => (records instanceof Map ? records.get(id) : records?.[id]);
  const port = {
    decisionEvidenceGet: (id) => get(id),
    decisionEvidenceRetracted: (id) => retracted[id] === true,
    nextRoundReceiptsFor: (id) => {
      if (Object.prototype.hasOwnProperty.call(receipts, id)) return receipts[id];
      const rec = get(id);
      if (!rec) return [];
      return [{ evidenceId: id, plannedRoundId: rec.nextRoundCheck.plannedRoundId, criterionId: rec.nextRoundCheck.criterionId, outcome: "IMPROVED", receiptId: "next-rcpt:" + id, observedAt: "2026-12-22T03:00:00.000Z" }];
    },
    knowledgeRevisionGet: (entryId) => {
      if (Object.prototype.hasOwnProperty.call(knowledge, entryId)) return knowledge[entryId];
      for (const rec of (records instanceof Map ? records.values() : Object.values(records ?? {}))) {
        if (rec?.knowledgeRef?.entryId === entryId) return { revision: rec.knowledgeRef.revision, contentDigest: rec.knowledgeRef.contentDigest, scope: rec.knowledgeRef.scope };
      }
      return undefined;
    },
    evidenceReceiptLinkGet: (id) => (Object.prototype.hasOwnProperty.call(links, id) ? links[id] : { evidenceId: id, receiptId }),
    ...overrides,
  };
  return port;
}
function patternOf({ knowledgeId = "k-1", revision = 2, runId = "run-qc", refs = null, overrides = {} } = {}) {
  const set = evidenceSetOf({ knowledgeId, revision, runId });
  const evidenceRefs = refs ?? set.refs;
  return {
    schemaVersion: "experience-pattern/v1",
    patternId: "pat:" + knowledgeId + ":r" + revision,
    revision,
    sourceCaseIds: ["case-1"],
    scope: { orgId: "org-1", regionId: "region-1", projectId: "proj-1", shared: false, sceneId: "scene-1", roleScope: ["clinical.dm"] },
    riskLevel: "LOW",
    condition: { edc: "edc-1" },
    why: "why-1",
    how: "how-1",
    counterexamples: ["反例-1"],
    invalidWhen: ["失效条件-1"],
    validFrom: "2026-12-01T00:00:00Z",
    expiresAt: "2027-12-01T00:00:00Z",
    evidenceRefs,
    conflictsWith: [],
    correctionMapping: { field: "field-1", from: "a", to: "b", reasonCode: "APPLICABLE", evidenceRef: evidenceRefs[0].evidenceId },
    validationStrategy: "suite-default",
    limitations: ["limitation-1"],
    syntheticCases: [{ input: "in-1", expected: "out-1" }],
    status: "CANDIDATE",
    ...overrides,
  };
}
function formalInputFixture(overrides = {}) {
  return {
    mode: "authoritative",
    receiptId: "rcpt-r3",
    revision: 3,
    auditedRevision: 3,
    serialRevision: 5,
    parentReceiptId: "audited-9",
    sha256: SHA,
    auditedSha256: SHA,
    verifiedArtifact: { artifactId: "artifact-1", revision: 3, sha256: SHA },
    registeredReceiptId: null,
    currentRoundId: 'R3',
    trustedEvidencePort: makeTrustedPort({ receiptId: "rcpt-r3" }),
    receipt: {
      schemaVersion: "final-receipt/v1",
      receiptId: "rcpt-r3",
      state: "ACTIVE",
      terminalState: "COMPLETE",
      receiptType: "final",
      revision: 5,
      artifactId: "artifact-1",
      parentReceiptId: "audited-9",
      identity: { tenantId: "t-1", projectId: "proj-1", artifactId: "artifact-1", revision: 5 },
      scope: { orgId: "org-1", regionId: "region-1", projectId: "proj-1", sceneId: "scene-1", formationVersion: "v1" },
      eligibility: { state: "ELIGIBLE" },
      producerRunId: "run-lead",
      formationId: "formation-1",
      reviewAttemptId: "attempt-1",
      artifact: { sha256: SHA, path: "4-DVP/final.xlsx" },
      createdAt: "2026-12-22T02:00:00.000Z",
    },
    ...overrides,
  };
}
function contentFixture(overrides = {}) {
  const knowledgeId = overrides.knowledgeId ?? "k-1";
  const revision = overrides.revision ?? 2;
  const pattern = Object.prototype.hasOwnProperty.call(overrides, "pattern")
    ? overrides.pattern
    : patternOf({ knowledgeId, revision });
  return {
    knowledgeId,
    revision,
    state: "CANDIDATE",
    claims: ["候选 claim"],
    riskLevel: "LOW",
    counterexamples: ["完整日期才校验先后"],
    invalidWhen: ["标准变更"],
    topic: "date-partial",
    pattern,
    ...overrides,
  };
}
function reviewRunFixture(overrides = {}) {
  return { runId: 'run-qc', workId: 'w-1', roleId: 'clinical.qc', state: 'SUCCEEDED', ...overrides };
}

function verify(input = {}) {
  return verifyAcceptanceEvidence({
    formalInput: formalInputFixture(),
    reviewRun: reviewRunFixture(),
    candidate: { knowledgeId: 'k-1', revision: 2 },
    candidateContent: contentFixture(),
    ...input,
  });
}

function withAuthorityEnv(value, run) {
  const previous = process.env.SCORING_RECEIPT_AUTHORITY;
  if (value === null) delete process.env.SCORING_RECEIPT_AUTHORITY;
  else process.env.SCORING_RECEIPT_AUTHORITY = value;
  return Promise.resolve(run()).finally(() => {
    if (previous === undefined) delete process.env.SCORING_RECEIPT_AUTHORITY;
    else process.env.SCORING_RECEIPT_AUTHORITY = previous;
  });
}

test('正向：LOW + 权威回执 + 全证据 + 无冲突 → 通过并路由自动验证', () => {
  const verdict = verify();
  assert.equal(verdict.ok, true);
  assert.equal(verdict.route, 'AUTO_VALIDATION');
  assert.equal(verdict.meta.mode, 'authoritative');
  assert.equal(verdict.meta.receiptId, 'rcpt-r3');
  assert.equal(verdict.meta.auditedRevision, 3);
  assert.equal(verdict.meta.serialRevision, 5);
});

test('无凭据：未接线权威回执 → 拒绝 ACCEPTANCE_FORMAL_INPUT_MISSING，不回退旧口径', () => {
  const verdict = verify({ formalInput: null });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.code, 'ACCEPTANCE_FORMAL_INPUT_MISSING');
  assert.ok(verdict.blockers.includes('RECEIPT_MISSING'));
});

test('错版：实际摘要与回执引用摘要不一致 → ACCEPTANCE_DIGEST_MISMATCH', () => {
  const verdict = verify({ formalInput: formalInputFixture({ sha256: 'b'.repeat(64) }) });
  assert.equal(verdict.ok, false);
  assert.ok(verdict.blockers.includes('ACCEPTANCE_DIGEST_MISMATCH'));
});

test('错 run：runId 缺失或占位 scoring → DECISION_EVIDENCE_RUN_INVALID；评审未成功 → 拒绝', () => {
  for (const runId of [null, 'scoring', '  ']) {
    const verdict = verify({ reviewRun: reviewRunFixture({ runId }) });
    assert.equal(verdict.ok, false);
    assert.ok(verdict.blockers.includes('DECISION_EVIDENCE_RUN_INVALID'), `runId=${runId}`);
  }
  const pending = verify({ reviewRun: reviewRunFixture({ state: 'RUNNING' }) });
  assert.equal(pending.ok, false);
  assert.ok(pending.blockers.includes('NEXT_ROUND_CHECK_NOT_PASSED'));
});

test('AP17a/QA01：官方入口 verifyAcceptanceEvidence 对 ACTIVE 旧源缺/null/非法冲突清单或 revision 明确 blocker；空数组正常', () => {
  const scope = { orgId: 'org-1', regionId: 'region-1', projectId: 'proj-1', shared: false, sceneId: 'scene-1', roleScope: ['clinical.dm'] };
  const base = { patternId: 'pat-old', revision: 2, state: 'ACTIVE', scope, condition: { edc: 'edc-other' }, conflictsWith: [] };
  const cases = [
    [{ ...base, conflictsWith: undefined }, 'ACTIVE_PATTERN_CONFLICT_REF_INVALID'],
    [{ ...base, conflictsWith: null }, 'ACTIVE_PATTERN_CONFLICT_REF_INVALID'],
    [{ ...base, conflictsWith: [{ patternId: 'pat-cand' }] }, 'ACTIVE_PATTERN_CONFLICT_REF_INVALID'],
    [{ ...base, revision: undefined }, 'ACTIVE_PATTERN_REVISION_INVALID'],
    [{ ...base, revision: null }, 'ACTIVE_PATTERN_REVISION_INVALID'],
    [{ ...base, revision: 0 }, 'ACTIVE_PATTERN_REVISION_INVALID'],
  ];
  for (const [entry, expected] of cases) {
    assert.throws(() => parseActivationContext(
      { knowledgeId: 'k-1', runId: 'run-qc', revokedHistory: [], activePatterns: [entry] },
      { knowledgeId: 'k-1', runId: 'run-qc' },
    ), (error) => error.code === 'ACTIVATION_CONTEXT_INVALID');
    const verdict = verify({ activePatterns: [entry] });
    assert.equal(verdict.ok, false);
    assert.ok(verdict.blockers.includes(expected), `${expected} in ${JSON.stringify(verdict.blockers)}`);
  }
  const ok = verify({ activePatterns: [base] });
  assert.equal(ok.ok, true);
  assert.equal(ok.route, 'AUTO_VALIDATION');
});

test('AP17c/AP17d：activePatterns 非数组容器直接 blocker；省略/空数组合法；缺失/null/矛盾/非 ACTIVE 状态显式拒绝不得静默跳过', () => {
  const scope = { orgId: 'org-1', regionId: 'region-1', projectId: 'proj-1', shared: false, sceneId: 'scene-1', roleScope: ['clinical.dm'] };
  for (const container of [null, {}, 'active', 1]) {
    const verdict = verify({ activePatterns: container });
    assert.equal(verdict.ok, false, JSON.stringify(container));
    assert.ok(verdict.blockers.includes('ACTIVE_PATTERN_CONTAINER_INVALID'), JSON.stringify(verdict.blockers));
  }
  assert.equal(verify({ activePatterns: [] }).ok, true);
  assert.equal(verify().ok, true);
  const ghost = { patternId: 'pat-ghost', revision: 1, scope, condition: { edc: 'edc-1' }, conflictsWith: [] };
  const badStates = [
    ghost,
    { ...ghost, state: undefined },
    { ...ghost, state: null },
    { ...ghost, status: null },
    { ...ghost, state: 'ACTIVE', status: 'CANDIDATE' },
    { ...ghost, state: 'CANDIDATE', status: 'ACTIVE' },
    { ...ghost, state: 'CANDIDATE' },
    { ...ghost, status: 'UNKNOWN' },
    { ...ghost, state: 'active' },
  ];
  for (const active of badStates) {
    const verdict = verify({ activePatterns: [active] });
    assert.equal(verdict.ok, false, JSON.stringify(active));
    assert.ok(verdict.blockers.includes('ACTIVE_PATTERN_STATE_INVALID'), JSON.stringify(verdict.blockers));
    assert.equal(verdict.route, undefined, JSON.stringify(active) + ' 不可 AUTO');
    assert.equal(verdict.meta.evidenceId, null, JSON.stringify(active) + ' 失败不带已验证ID');
    assert.deepEqual(verdict.meta.evidenceIds, [], JSON.stringify(active) + ' 失败不带已验证IDs');
    assert.throws(() => parseActivationContext(
      { knowledgeId: 'k-1', runId: 'run-qc', revokedHistory: [], activePatterns: [active] },
      { knowledgeId: 'k-1', runId: 'run-qc' },
    ), (error) => error.code === 'ACTIVATION_CONTEXT_INVALID', JSON.stringify(active));
  }
  // 保留合法状态：state/status 单一或同时为严格 ACTIVE 均正常路由；missing state + 合法 status ACTIVE 仍可用。
  for (const valid of [
    { ...ghost, status: 'ACTIVE' },
    { ...ghost, state: 'ACTIVE' },
    { ...ghost, state: undefined, status: 'ACTIVE' },
    { ...ghost, state: 'ACTIVE', status: 'ACTIVE' },
  ]) {
    const verdict = verify({ activePatterns: [valid] });
    assert.equal(verdict.ok, true, JSON.stringify(valid));
    assert.equal(verdict.route, 'HOLD_CANDIDATE', JSON.stringify(valid));
    assert.equal(parseActivationContext(
      { knowledgeId: 'k-1', runId: 'run-qc', revokedHistory: [], activePatterns: [valid] },
      { knowledgeId: 'k-1', runId: 'run-qc' },
    ).activePatterns.length, 1, JSON.stringify(valid));
  }
});

test('AP17g/KENG02：shared 候选覆盖不足保守 HOLD（保留冲突更严事件），非 shared 维持 AUTO', () => {
  const base = patternOf();
  const sharedPattern = { ...base, scope: { ...base.scope, shared: true } };
  const held = verify({ candidateContent: contentFixture({ pattern: sharedPattern }) });
  assert.equal(held.ok, true);
  assert.equal(held.route, 'HOLD_CANDIDATE');
  assert.equal(held.event, 'SHARED_DOMAIN_COVERAGE_INCOMPLETE');
  assert.equal(held.reason, 'SHARED_DOMAIN_COVERAGE_INCOMPLETE');
  assert.equal(JSON.stringify(held).includes('proj-other'), false);
  const conflict = verify({
    candidateContent: contentFixture({ pattern: sharedPattern }),
    activePatterns: [{ patternId: 'pat-live', revision: 1, state: 'ACTIVE', scope: { ...base.scope, shared: true }, condition: { edc: 'edc-1' }, conflictsWith: [] }],
  });
  assert.equal(conflict.ok, true);
  assert.equal(conflict.route, 'HOLD_CANDIDATE');
  assert.equal(conflict.event, 'KNOWLEDGE_CONFLICT_SUSPECTED');
  assert.equal(conflict.reason, undefined);
  const auto = verify({ candidateContent: contentFixture({ pattern: base }) });
  assert.equal(auto.route, 'AUTO_VALIDATION');
  assert.equal(auto.reason, undefined);
});

test('AP17h：shared 覆盖不足受控透传并与真冲突扣留分开；未知原因不泄露且不放行', async () => {
  const base = patternOf();
  const sharedPattern = { ...base, scope: { ...base.scope, shared: true } };
  const sharedContent = contentFixture({ pattern: sharedPattern });
  const sharedVerdict = verify({ candidateContent: sharedContent });
  assert.equal(sharedVerdict.route, 'HOLD_CANDIDATE');
  assert.equal(sharedVerdict.event, 'SHARED_DOMAIN_COVERAGE_INCOMPLETE');
  assert.equal(sharedVerdict.reason, 'SHARED_DOMAIN_COVERAGE_INCOMPLETE');
  const conflictActive = { patternId: 'pat-live', revision: 1, state: 'ACTIVE', scope: base.scope, condition: { edc: 'edc-1' }, conflictsWith: [] };
  const conflictVerdict = verify({ activePatterns: [conflictActive] });
  assert.equal(conflictVerdict.event, 'KNOWLEDGE_CONFLICT_SUSPECTED');
  assert.equal(conflictVerdict.reason, undefined);
  const { withheldActivationOutcome } = await import('../lib/learning-acceptance/verify-evidence.mjs');
  assert.equal(withheldActivationOutcome(sharedVerdict).code, 'SHARED_DOMAIN_COVERAGE_INCOMPLETE');
  assert.equal(withheldActivationOutcome(conflictVerdict).code, 'ACTIVATION_CONFLICT_HELD');
  const unknown = withheldActivationOutcome({ route: 'HOLD_CANDIDATE', event: 'UNKNOWN_INTERNAL_REASON', reason: 'RAW_DETAIL' });
  assert.equal(unknown.code, 'ACTIVATION_WITHHELD_RISK');
  assert.equal(JSON.stringify(unknown).includes('UNKNOWN_INTERNAL_REASON'), false);
  assert.equal(JSON.stringify(unknown).includes('RAW_DETAIL'), false);
  const gateWith = (content, activePatterns = []) => gateEndorseActivation({
    client: { readKnowledge: async () => ({ status: 200, json: { result: content } }) },
    endorse: [{ knowledgeId: 'k-1', revision: 2 }],
    pluginId: 'edc-build', formalInput: formalInputFixture(), reviewRun: reviewRunFixture(),
    fetchImpl: contextFetchStub({ activePatterns }),
    env: { DSH_KNOWLEDGE_BASE: 'http://knowledge.test', DSH_KNOWLEDGE_OPERATOR_TOKEN: 'unit-fixture-credential' },
  });
  const sharedGate = await gateWith(sharedContent);
  assert.equal(sharedGate.verified.length, 0);
  assert.equal(sharedGate.rejected[0].code, 'SHARED_DOMAIN_COVERAGE_INCOMPLETE');
  assert.notEqual(sharedGate.rejected[0].code, 'ACTIVATION_CONFLICT_HELD');
  assert.equal(sharedGate.rejected[0].route, 'HOLD_CANDIDATE');
  assert.equal(sharedGate.rejected[0].reason, 'SHARED_DOMAIN_COVERAGE_INCOMPLETE');
  const conflictGate = await gateWith(contentFixture(), [conflictActive]);
  assert.equal(conflictGate.verified.length, 0);
  assert.equal(conflictGate.rejected[0].code, 'ACTIVATION_CONFLICT_HELD');
  const autoGate = await gateWith(contentFixture());
  assert.deepEqual(autoGate.verified, [{ knowledgeId: 'k-1', revision: 2 }]);
});

test('撤回复核：库内 REVOKED/SUPERSEDED/CONFLICT 拒绝；真实旧撤回事实+新修订权威重验证回执放行；旧 receiptId 自证拒', () => {
  for (const state of ['REVOKED', 'SUPERSEDED', 'CONFLICT']) {
    const verdict = verify({ candidateContent: contentFixture({ state }) });
    assert.equal(verdict.ok, false, `state=${state}`);
    assert.equal(verdict.code, 'ACCEPTANCE_RECORD_REVOKED');
  }
  const stale = verify({ revokedHistory: [{ knowledgeId: 'k-1', revision: 2, state: 'REVOKED', auditSequence: 20, withdrawnAt: '2026-12-22T00:01:00.000Z' }] });
  assert.equal(stale.ok, false);
  assert.equal(stale.code, 'ACCEPTANCE_RECORD_REVOKED');
  // G9：仅有旧 receiptId（借验证回执作撤回/自证，缺真实审计事实）→ 缺源拒绝，不再按旧口径放行。
  const selfAttested = verify({
    revokedHistory: [{ knowledgeId: 'k-1', revision: 1, state: 'REVOKED', receiptId: 'rcpt-1' }],
  });
  assert.equal(selfAttested.ok, false);
  assert.ok(selfAttested.blockers.includes('REEVALUATION_WITHDRAWAL_FACT_MISSING'));
  assert.ok(revocationBlockers({ candidateContent: contentFixture(), revision: 2, formalInput: formalInputFixture() }).length === 0);
  // G9：真实旧撤回事实（auditSequence+withdrawnAt）+ 新修订权威重验证回执（formalInputFixture revision 2）→ 重评放行。
  const fresh = verify({
    revokedHistory: [{ knowledgeId: 'k-1', revision: 1, state: 'REVOKED', auditSequence: 5, withdrawnAt: '2026-12-22T00:01:00.000Z' }],
  });
  assert.equal(fresh.ok, true, '真实旧撤回事实+新修订权威重验证回执应放行重评');
  assert.equal(fresh.route, 'AUTO_VALIDATION');
});

test('G9：重评反例（纯函数）——缺源/同版/错版/再撤回/作用域不符/先后颠倒/回执撤回拒绝', () => {
  const realFact = { knowledgeId: 'k-1', revision: 1, state: 'REVOKED', auditSequence: 5, withdrawnAt: '2026-12-22T00:01:00.000Z' };
  const baseReceipt = formalInputFixture().receipt;
  const blockersOf = (patch = {}) => revocationBlockers({
    candidateContent: contentFixture(), revision: 2, revokedHistory: [realFact], formalInput: formalInputFixture(), ...patch,
  });
  assert.deepEqual(blockersOf(), []);
  const cases = [
    ['缺真实撤回事实（只有 auditSequence 缺 withdrawnAt）', { revokedHistory: [{ knowledgeId: 'k-1', revision: 1, state: 'REVOKED', auditSequence: 5 }] }, 'REEVALUATION_WITHDRAWAL_FACT_MISSING'],
    ['缺 formalInput', { formalInput: null }, 'REEVALUATION_FORMAL_INPUT_MISSING'],
    ['错版（auditedRevision 与 verifiedArtifact.revision 错配）', { formalInput: formalInputFixture({ verifiedArtifact: { artifactId: 'artifact-1', revision: 4, sha256: SHA } }) }, 'REEVALUATION_VERSION_MISMATCH'],
    ['错版（存储流水与回执不一致）', { formalInput: formalInputFixture({ serialRevision: 4 }) }, 'REEVALUATION_VERSION_MISMATCH'],
    ['再撤回（候选修订本身被撤回）', { revokedHistory: [{ ...realFact, revision: 2 }] }, 'ACCEPTANCE_RECORD_REVOKED'],
    ['作用域不符', { formalInput: formalInputFixture({ receipt: { ...baseReceipt, scope: { ...baseReceipt.scope, orgId: 'org-other' } } }) }, 'REEVALUATION_SCOPE_MISMATCH'],
    ['先后颠倒（回执早于撤回）', { formalInput: formalInputFixture({ receipt: { ...baseReceipt, createdAt: '2026-12-22T00:00:00.000Z' } }) }, 'REEVALUATION_ORDER_INVALID'],
    ['重验证回执已撤回', { formalInput: formalInputFixture({ receipt: { ...baseReceipt, state: 'REVOKED' } }) }, 'REEVALUATION_RECEIPT_NOT_ACTIVE'],
    ['摘要不一致', { formalInput: formalInputFixture({ sha256: 'b'.repeat(64) }) }, 'REEVALUATION_DIGEST_MISMATCH'],
  ];
  for (const [label, patch, expected] of cases) {
    assert.ok(blockersOf(patch).includes(expected), `${label} 期望 ${expected}`);
  }
  // G13：知识修订(2)与审定 R(3)/存储流水(5)三轴独立，不得因数字关系判 SAME_VERSION/VERSION_MISMATCH。
  const crossFormal = formalInputFixture({
    revision: 3, auditedRevision: 3, serialRevision: 5,
    verifiedArtifact: { artifactId: 'artifact-1', revision: 3, sha256: SHA },
    receipt: { ...baseReceipt, revision: 5, identity: { ...baseReceipt.identity, revision: 5 } },
  });
  assert.deepEqual(revocationBlockers({ candidateContent: contentFixture(), revision: 2, revokedHistory: [realFact], formalInput: crossFormal }), []);
  assert.deepEqual(blockersOf(), [], '知识修订与 R 数值同为 2 也不得误判 SAME_VERSION');
});

test('CR06：审定R/流水/知识修订同值三元仍按三轴各自核源；单字符错 sha 拒绝', () => {
  const realFact = { knowledgeId: 'k-1', revision: 2, state: 'REVOKED', auditSequence: 5, withdrawnAt: '2026-12-22T00:01:00.000Z' };
  const base = formalInputFixture();
  const same = { ...base, revision: 2, auditedRevision: 2, serialRevision: 2, verifiedArtifact: { artifactId: 'artifact-1', revision: 2, sha256: SHA }, receipt: { ...base.receipt, revision: 2, identity: { ...base.receipt.identity, revision: 2 } } };
  assert.deepEqual(revocationBlockers({ candidateContent: contentFixture(), revision: 2, revokedHistory: [{ ...realFact, revision: 1 }], formalInput: same }), []);
  const flipped = SHA.slice(0, 63) + (SHA.endsWith('a') ? 'b' : 'a');
  const blockers = revocationBlockers({ candidateContent: contentFixture(), revision: 2, revokedHistory: [{ ...realFact, revision: 1 }], formalInput: formalInputFixture({ sha256: flipped }) });
  assert.ok(blockers.includes('REEVALUATION_DIGEST_MISMATCH'));
});

test('G9：dvp/edc 激活前再核——真实旧撤回事实+新修订回执可激活；同版/错版/再撤回拒绝且零 POST', async () => {
  const realHistory = [{ knowledgeId: 'k-1', revision: 1, state: 'REVOKED', auditSequence: 5, withdrawnAt: '2026-12-22T00:01:00.000Z' }];
  const baseReceipt = formalInputFixture().receipt;
  for (const [kind, activate] of [['dvp', activateCandidates], ['edc', edcActivateCandidates]]) {
    await withAuthorityEnv('1', async () => {
      await withEnv({ DSH_KNOWLEDGE_BASE: 'http://knowledge.test', DSH_KNOWLEDGE_OPERATOR_TOKEN: 'unit-fixture-credential' }, async () => {
        let acceptCalls = 0;
        const client = {
          readKnowledge: async () => ({ status: 200, json: { result: contentFixture() } }),
          acceptOperator: async () => { acceptCalls += 1; return { status: 200, json: { result: { outcome: 'ACTIVATED' } } }; },
        };
        const base = {
          client, endorse: [{ knowledgeId: 'k-1', revision: 2, marker: 'ENDORSE', verdict: 'endorse' }],
          manifestItems: [{ knowledgeId: 'k-1', revision: 2, title: 't', roleId: 'r' }],
          reviewRun: reviewRunFixture(), artifacts: { roundId: 'R9', projectId: 'p-1' },
        };
        const okResult = await activate({ ...base, formalInput: formalInputFixture(), fetchImpl: contextFetchStub({ revokedHistory: realHistory }) });
        assert.equal(okResult[0].outcome, 'ACTIVATED', kind);
        assert.equal(acceptCalls, 1, kind);
        const cases = [
          ['错版(审定R与封存不符)', formalInputFixture({ verifiedArtifact: { artifactId: 'artifact-1', revision: 4, sha256: SHA } }), realHistory],
          ['错版(流水错配)', formalInputFixture({ serialRevision: 4 }), realHistory],
          ['再撤回', formalInputFixture(), [{ ...realHistory[0], revision: 2 }]],
        ];
        for (const [label, formalInput, revokedHistory] of cases) {
          const before = acceptCalls;
          const rejected = await activate({ ...base, formalInput, fetchImpl: contextFetchStub({ revokedHistory }) });
          assert.equal(rejected[0].outcome, 'NOT_ACTIVATED', `${kind}/${label}`);
          assert.ok(Array.isArray(rejected[0].evidence?.blockers) && rejected[0].evidence.blockers.length > 0, `${kind}/${label}`);
          assert.equal(acceptCalls, before, `${kind}/${label} 零激活 POST`);
        }
      });
    });
  }
});

test('风险与冲突路由：HIGH 不自动激活转人工；同题命中活跃条目保留 CANDIDATE', () => {
  const high = verify({ candidateContent: contentFixture({ riskLevel: 'HIGH', pattern: patternOf({ overrides: { riskLevel: 'HIGH' } }) }) });
  assert.equal(high.ok, true);
  assert.equal(high.route, 'MANUAL_REVIEW');
  assert.equal(high.event, 'AUTO_VALIDATION_WITHHELD_RISK');
  const domainScope = { orgId: 'org-1', regionId: 'region-1', projectId: 'proj-1', shared: false, sceneId: 'scene-1', roleScope: ['clinical.dm'] };
  const conflict = verify({ candidateContent: contentFixture({ pattern: patternOf({ overrides: { conflictsWith: [{ patternId: 'pat-live', revision: 1 }] } }) }), activePatterns: [{ patternId: 'pat-live', revision: 1, state: 'ACTIVE', scope: domainScope, condition: { edc: 'edc-1' }, conflictsWith: [] }] });
  assert.equal(conflict.ok, true);
  assert.equal(conflict.route, 'HOLD_CANDIDATE');
  assert.equal(conflict.event, 'KNOWLEDGE_CONFLICT_SUSPECTED');
  // 按 schema 同域同题（scope 域 + sceneId/roleScope/condition 交叠）判冲突，不依赖 schema 禁止的 topic 字段。
  const sameTopic = verify({
    activePatterns: [{
      patternId: 'pat-other', revision: 1, state: 'ACTIVE',
      scope: { orgId: 'org-1', regionId: 'region-1', projectId: 'proj-1', shared: false, sceneId: 'scene-1', roleScope: ['clinical.dm'] },
      condition: { edc: 'edc-1' }, conflictsWith: [],
    }],
  });
  assert.equal(sameTopic.ok, true);
  assert.equal(sameTopic.route, 'HOLD_CANDIDATE');
  assert.equal(sameTopic.event, 'KNOWLEDGE_CONFLICT_SUSPECTED');
  // CR03：先过滤同域——跨域同编号/显式冲突/同题均不得触发冲突。
  const crossDomain = verify({
    candidateContent: contentFixture({ pattern: patternOf({ overrides: { conflictsWith: [{ patternId: 'pat-live', revision: 1 }] } }) }),
    activePatterns: [{
      patternId: 'pat-live', revision: 1, state: 'ACTIVE',
      scope: { ...domainScope, orgId: 'org-other', projectId: 'proj-other' }, condition: { edc: 'edc-1' }, conflictsWith: [],
    }],
  });
  assert.equal(crossDomain.ok, true);
  assert.equal(crossDomain.route, 'AUTO_VALIDATION');
  assert.equal(crossDomain.meta.evidenceId, 'decision:run-qc:k-1:r2');
  assert.deepEqual(crossDomain.meta.evidenceIds, ['decision:run-qc:k-1:r2', 'decision:run-qc:k-1:r2:b']);
});

test('证据双绑：≥2 独立证据逐条受信绑定；单条/重复/伪造摘要/撤回/自报次轮/同轮/换回执/无端口均拒绝', () => {
  const ok = verify();
  assert.equal(ok.ok, true);
  const set = evidenceSetOf({});
  const single = verify({ candidateContent: contentFixture({ pattern: patternOf({ refs: [set.refs[0]] }) }) });
  assert.equal(single.ok, false);
  assert.ok(single.blockers.includes('PATTERN_EVIDENCE_REFS_MISSING'));
  const dupSchema = verify({ candidateContent: contentFixture({ pattern: patternOf({ refs: [set.refs[0], set.refs[0]] }) }) });
  assert.equal(dupSchema.ok, false);
  assert.ok(dupSchema.blockers.includes('PATTERN_SCHEMA_INVALID'));
  const dup = verify({ candidateContent: contentFixture({ pattern: patternOf({ refs: [set.refs[0], { evidenceId: set.refs[1].evidenceId + ':dup', digest: set.refs[0].digest }] }) }) });
  assert.equal(dup.ok, false);
  assert.ok(dup.blockers.includes('PATTERN_EVIDENCE_REFS_DUPLICATE'));
  const forgedDigest = verify({ candidateContent: contentFixture({ pattern: patternOf({ refs: [{ evidenceId: set.refs[0].evidenceId, digest: 'f'.repeat(64) }, set.refs[1]] }) }) });
  assert.equal(forgedDigest.ok, false);
  assert.ok(forgedDigest.blockers.includes('ACCEPTANCE_EVIDENCE_MISMATCH'));
  const missingRecord = verify({ formalInput: formalInputFixture({ trustedEvidencePort: makeTrustedPort({ records: new Map() }) }) });
  assert.equal(missingRecord.ok, false);
  assert.ok(missingRecord.blockers.includes('DECISION_EVIDENCE_MISSING'));
  const retracted = verify({ formalInput: formalInputFixture({ trustedEvidencePort: makeTrustedPort({ retracted: { [set.refs[0].evidenceId]: true } }) }) });
  assert.equal(retracted.ok, false);
  assert.ok(retracted.blockers.includes('DECISION_EVIDENCE_RETRACTED'));
  const selfPassed = verify({ formalInput: formalInputFixture({ trustedEvidencePort: makeTrustedPort({ receipts: { [set.refs[0].evidenceId]: [] } }) }) });
  assert.equal(selfPassed.ok, false);
  assert.ok(selfPassed.blockers.includes('NEXT_ROUND_RECEIPT_MISSING'));
  const sameRoundRecord = { ...set.a, nextRoundCheck: { ...set.a.nextRoundCheck, plannedRoundId: 'R3' } };
  const sameRound = makeTrustedPort({ records: new Map([[set.refs[0].evidenceId, sameRoundRecord], [set.refs[1].evidenceId, set.b]]), receipts: { [set.refs[0].evidenceId]: [{ evidenceId: set.refs[0].evidenceId, plannedRoundId: 'R3', criterionId: 'review-run-succeeded', outcome: 'IMPROVED', receiptId: 'next-rcpt:x', observedAt: '2026-12-22T03:00:00.000Z' }] } });
  assert.ok(verify({ formalInput: formalInputFixture({ trustedEvidencePort: sameRound }) }).blockers.includes('NEXT_ROUND_SAME_ROUND'));
  const notImproved = makeTrustedPort({ receipts: { [set.refs[0].evidenceId]: [{ evidenceId: set.refs[0].evidenceId, plannedRoundId: 'next-round:r2', criterionId: 'review-run-succeeded', outcome: 'NOT_IMPROVED', receiptId: 'next-rcpt:x', observedAt: '2026-12-22T03:00:00.000Z' }] } });
  assert.ok(verify({ formalInput: formalInputFixture({ trustedEvidencePort: notImproved }) }).blockers.includes('NEXT_ROUND_NOT_IMPROVED'));
  const wrongLink = makeTrustedPort({ links: { [set.refs[0].evidenceId]: { evidenceId: set.refs[0].evidenceId, receiptId: 'rcpt-other' } } });
  assert.ok(verify({ formalInput: formalInputFixture({ trustedEvidencePort: wrongLink }) }).blockers.includes('ACCEPTANCE_RECEIPT_BINDING_MISMATCH'));
  const noPort = verify({ formalInput: formalInputFixture({ trustedEvidencePort: null }), candidateContent: contentFixture({ decisionEvidence: set.a }) });
  assert.equal(noPort.ok, false);
  assert.ok(noPort.blockers.includes('ACCEPTANCE_TRUSTED_PORT_UNAVAILABLE'));
  // CR01：缺真实当前轮来源拒；同轮按真实 roundId 判（不是 review runId）。
  const noRound = verify({ formalInput: formalInputFixture({ currentRoundId: null }) });
  assert.equal(noRound.ok, false);
  assert.ok(noRound.blockers.includes('NEXT_ROUND_ROUND_SOURCE_MISSING'));
  const runIdAsPlanned = makeTrustedPort({ receipts: { [set.refs[0].evidenceId]: [{ evidenceId: set.refs[0].evidenceId, plannedRoundId: 'next-round:r2', criterionId: 'review-run-succeeded', outcome: 'IMPROVED', receiptId: 'next-rcpt:x', observedAt: '2026-12-22T03:00:00.000Z' }] } });
  const runSeparate = verify({ formalInput: formalInputFixture({ trustedEvidencePort: runIdAsPlanned }), reviewRun: reviewRunFixture({ runId: 'run-qc' }) });
  assert.equal(runSeparate.ok, true, 'plannedRoundId 与 reviewRunId 是两轴，不得互相误比');
  const noRole = makeTrustedPort({ records: new Map([[set.refs[0].evidenceId, { ...set.a, roleId: undefined }], [set.refs[1].evidenceId, set.b]]) });
  assert.ok(verify({ formalInput: formalInputFixture({ trustedEvidencePort: noRole }) }).blockers.includes('DECISION_EVIDENCE_SCHEMA_INVALID'));
  const rejectedRecord = makeTrustedPort({ records: new Map([[set.refs[0].evidenceId, { ...set.a, decision: 'REJECTED' }], [set.refs[1].evidenceId, set.b]]) });
  assert.ok(verify({ formalInput: formalInputFixture({ trustedEvidencePort: rejectedRecord }) }).blockers.includes('DECISION_REJECTED'));
});

test('gateEndorseActivation：合格候选保留，撤回与无凭据候选拒绝且不静默', async () => {
  const client = {
    readKnowledge: async ({ knowledgeId }) => ({
      status: 200,
      json: { result: contentFixture(knowledgeId === 'k-revoked' ? { state: 'REVOKED' } : {}) },
    }),
  };
  const gate = await gateEndorseActivation({
    client,
    endorse: [{ knowledgeId: 'k-1', revision: 2 }, { knowledgeId: 'k-revoked', revision: 1 }],
    pluginId: 'edc-build',
    formalInput: formalInputFixture(),
    reviewRun: reviewRunFixture(),
    fetchImpl: contextFetchStub({ revokedHistory: [{ knowledgeId: 'k-revoked', revision: 1, state: 'REVOKED', auditSequence: 5, withdrawnAt: '2026-12-22T00:01:00.000Z' }] }),
    env: { DSH_KNOWLEDGE_BASE: 'http://knowledge.test', DSH_KNOWLEDGE_OPERATOR_TOKEN: 'unit-fixture-credential' },
  });
  assert.deepEqual(gate.verified, [{ knowledgeId: 'k-1', revision: 2 }]);
  assert.equal(gate.rejected.length, 1);
  assert.equal(gate.rejected[0].code, 'ACCEPTANCE_RECORD_REVOKED');
  const noInput = await gateEndorseActivation({
    client,
    endorse: [{ knowledgeId: 'k-1', revision: 2 }],
    pluginId: 'edc-build',
    formalInput: null,
    reviewRun: reviewRunFixture(),
  });
  assert.equal(noInput.verified.length, 0);
  assert.equal(noInput.rejected[0].code, 'ACCEPTANCE_FORMAL_INPUT_MISSING');
});

test('dvp activateCandidates：开态真实回执激活/无凭据拒，关态仅诊断零 POST，两态撤回均拒', async () => {
  const client = {
    readKnowledge: async () => ({ status: 200, json: { result: contentFixture() } }),
    acceptOperator: async () => ({ status: 200, json: { result: { outcome: 'ACTIVATED' } } }),
  };
  const endorse = [{ knowledgeId: 'k-1', revision: 2, marker: 'ENDORSE', verdict: 'endorse' }];
  const base = { client, endorse, manifestItems: [{ knowledgeId: 'k-1', revision: 2, title: 't', roleId: 'r' }],
    reviewRun: reviewRunFixture(), artifacts: { roundId: 'R9', projectId: 'p-1' } };
  await withAuthorityEnv('1', async () => {
    await withEnv({ DSH_KNOWLEDGE_BASE: 'http://knowledge.test', DSH_KNOWLEDGE_OPERATOR_TOKEN: 'unit-fixture-credential' }, async () => {
    const ok = await activateCandidates({ ...base, formalInput: formalInputFixture(), fetchImpl: contextFetchStub() });
    assert.equal(ok[0].outcome, 'ACTIVATED');
    assert.equal(ok[0].evidence.mode, 'authoritative');
    assert.equal(ok[0].evidence.receiptId, 'rcpt-r3');
    const missing = await activateCandidates({ ...base, fetchImpl: contextFetchStub() });
    assert.equal(missing[0].outcome, 'NOT_ACTIVATED');
    assert.equal(missing[0].code, 'ACCEPTANCE_FORMAL_INPUT_MISSING');
    const withContext = await activateCandidates({ ...base, formalInput: formalInputFixture(), fetchImpl: contextFetchStub() });
    assert.equal(withContext[0].outcome, 'ACTIVATED');
    // 开态保留撤回反例：库内候选为 REVOKED 时不得激活、不得 POST acceptOperator。
    let revokedAcceptCalls = 0;
    const revokedClient = {
      readKnowledge: async () => ({ status: 200, json: { result: contentFixture({ state: 'REVOKED' }) } }),
      acceptOperator: async () => { revokedAcceptCalls += 1; return { status: 200, json: { result: { outcome: 'ACTIVATED' } } }; },
    };
    const revoked = await activateCandidates({ ...base, client: revokedClient, formalInput: formalInputFixture(), fetchImpl: contextFetchStub() });
    assert.equal(revoked[0].outcome, 'NOT_ACTIVATED');
    assert.equal(revoked[0].code, 'ACCEPTANCE_RECORD_REVOKED');
    assert.equal(revokedAcceptCalls, 0);
    });
  });
  await withAuthorityEnv(null, async () => {
    await withEnv({ DSH_KNOWLEDGE_BASE: 'http://knowledge.test', DSH_KNOWLEDGE_OPERATOR_TOKEN: 'unit-fixture-credential' }, async () => {
    let acceptCalls = 0;
    const countingClient = {
      readKnowledge: async () => { throw new Error('关态仅诊断不应读取候选内容'); },
      acceptOperator: async () => { acceptCalls += 1; return { status: 200, json: { result: { outcome: 'ACTIVATED' } } }; },
    };
    // 关态仅诊断：零正式 POST、不进入激活，健康候选也只能诊断。
    const disabled = await activateCandidates({ ...base, client: countingClient, fetchImpl: contextFetchStub() });
    assert.equal(disabled[0].outcome, 'NOT_ACTIVATED');
    assert.equal(disabled[0].code, 'SCORING_RECEIPT_AUTHORITY_DISABLED');
    assert.equal(disabled[0].evidence.mode, 'diagnostic');
    assert.equal(acceptCalls, 0);
    // 两态保留实时撤回拒绝：关态命中撤回历史同样拒绝且零 POST。
    const revokedHistory = [{ knowledgeId: 'k-1', revision: 2, state: 'REVOKED', auditSequence: 5, withdrawnAt: '2026-12-22T00:01:00.000Z' }];
    const revoked = await activateCandidates({
      ...base, client: countingClient, fetchImpl: contextFetchStub({ revokedHistory }),
    });
    assert.equal(revoked[0].outcome, 'NOT_ACTIVATED');
    assert.equal(revoked[0].code, 'ACCEPTANCE_RECORD_REVOKED');
    assert.equal(acceptCalls, 0);
    });
  });
});

test('loadEntryFormalInput：开关关返回 diagnostic，不发起控制面消费复验、不触发 guard', async () => {
  const guardStub = () => { throw new Error('switch-off 不应触发 guard'); };
  const result = await loadEntryFormalInput({ guardLearningFormalInput: guardStub, locations: {}, roundId: 'R1', runId: 'run-1' });
  assert.equal(result.mode, 'diagnostic');
  assert.equal(result.switch, 'SCORING_RECEIPT_AUTHORITY');
  assert.equal(result.code, 'SCORING_RECEIPT_AUTHORITY_DISABLED');
});

test('loadEntryFormalInput：无权威消费者 runId 或占位 scoring → CONSUMER_RUN_INVALID', async () => {
  await withAuthorityEnv('1', async () => {
    for (const runId of [null, '', '  ', 'scoring']) {
      await assert.rejects(
        () => loadEntryFormalInput({ guardLearningFormalInput: () => ({}), locations: {}, roundId: 'R1', runId }),
        (error) => error.code === 'CONSUMER_RUN_INVALID',
        `runId=${runId}`,
      );
    }
  });
});

test('loadEntryFormalInput：控制面不可达 fail-closed；判定拒绝与授权消费者不一致均拒绝', async () => {
  await withAuthorityEnv('1', async () => {
    const previousBase = process.env.DSH_CONTROL_BASE;
    delete process.env.DSH_CONTROL_BASE;
    try {
      await assert.rejects(
        () => loadEntryFormalInput({ guardLearningFormalInput: () => ({}), locations: {}, roundId: 'R1', runId: 'run-qc' }),
        (error) => error.code === 'RECEIPT_SOURCE_UNAVAILABLE',
      );
      process.env.DSH_CONTROL_BASE = 'http://control-plane.test';
      const receiptStub = { schemaVersion: 'final-receipt/v1', state: 'ACTIVE', identity: { artifactId: 'artifact-9', revision: 3 }, artifact: { sha256: SHA } };
      const fetchOk = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ receipt: receiptStub, verdict: { authorized: false } }) });
      await assert.rejects(
        () => loadEntryFormalInput({ guardLearningFormalInput: () => ({}), locations: {}, roundId: 'R1', runId: 'run-qc', tenantId: 't-1', projectId: 'p-1', artifactId: 'a-1', fetchImpl: fetchOk }),
        (error) => ['CONSUMER_NOT_AUTHORIZED', 'FINAL_RECEIPT_INVALID'].includes(error.code),
      );
      const fetchDrift = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ receipt: receiptStub, verdict: { authorized: true, consumerRunId: 'run-other' } }) });
      await assert.rejects(
        () => loadEntryFormalInput({ guardLearningFormalInput: () => ({}), locations: {}, roundId: 'R1', runId: 'run-qc', tenantId: 't-1', projectId: 'p-1', artifactId: 'a-1', fetchImpl: fetchDrift }),
        (error) => ['CONSUMER_RUN_MISMATCH', 'FINAL_RECEIPT_INVALID'].includes(error.code),
      );
    } finally {
      if (previousBase === undefined) delete process.env.DSH_CONTROL_BASE;
      else process.env.DSH_CONTROL_BASE = previousBase;
    }
  });
});

test('loadEntryFormalInput：授权回执经 control-plane 传 guard，expectedDigest 独立透传不自取', async () => {
  await withAuthorityEnv('1', async () => {
    const previousBase = process.env.DSH_CONTROL_BASE;
    process.env.DSH_CONTROL_BASE = 'http://control-plane.test';
    try {
      const receiptStub = { schemaVersion: 'final-receipt/v1', state: 'ACTIVE', receiptId: 'rcpt-r3', revision: 5, identity: { artifactId: 'artifact-9', revision: 5 }, parentReceiptId: 'audited-9', artifact: { sha256: SHA, path: '4-DVP/final.xlsx' } };
      let guardCall = null;
      const guardStub = (input) => { guardCall = input; return { mode: 'authoritative', via: 'stub' }; };
      const fetchOk = async (url) => {
        assert.ok(String(url).includes('/delivery/final-receipts/consume'));
        assert.ok(String(url).includes('consumerRunId=run-qc'));
        assert.ok(String(url).includes('revision=3'));
        return { ok: true, status: 200, text: async () => JSON.stringify({ receipt: receiptStub, verdict: { authorized: true, consumerRunId: 'run-qc' }, verifiedArtifact: { sha256: SHA, artifactId: 'artifact-9', revision: 3 } }) };
      };
      const result = await loadEntryFormalInput({
        guardLearningFormalInput: guardStub, locations: { workspaceDir: '/w' }, roundId: 'R9', runId: 'run-qc',
        expectedDigest: SHA, tenantId: 't-1', projectId: 'p-1', artifactId: 'a-1', revision: 3, fetchImpl: fetchOk,
      });
      assert.equal(result.via, 'stub');
      assert.equal(result.revision, 3);
      assert.equal(result.auditedRevision, 3);
      assert.equal(result.serialRevision, 5);
      assert.equal(result.parentReceiptId, 'audited-9');
      assert.deepEqual(result.receipt, receiptStub);
      assert.equal(result.receipt.revision, 5);
      assert.equal(result.receipt.identity.revision, 5);
      assert.equal(guardCall.receiptSource, 'control-plane');
      assert.equal(guardCall.expectedDigest, SHA);
      assert.deepEqual(guardCall.receipt, receiptStub);
      assert.equal(guardCall.runId, 'run-qc');
    } finally {
      if (previousBase === undefined) delete process.env.DSH_CONTROL_BASE;
      else process.env.DSH_CONTROL_BASE = previousBase;
    }
  });
});

function contextFetchStub({ revokedHistory = [], activePatterns = [], override = null } = {}) {
  return async (url) => {
    const query = new URL(String(url)).searchParams;
    const knowledgeId = override?.knowledgeId ?? query.get('knowledgeId');
    const runId = override?.runId ?? query.get('runId');
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ result: { knowledgeId, runId, revokedHistory, activePatterns } }),
    };
  };
}

async function withEnv(updates, run) {
  const saved = Object.entries(updates).map(([key]) => [key, process.env[key]]);
  for (const [key, value] of Object.entries(updates)) {
    if (value === null) delete process.env[key];
    else process.env[key] = value;
  }
  return Promise.resolve(run()).finally(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

test('CR02：verdict 缺失与未授权同拒；authorized=true 但 consumerRunId 缺失/不一致拒', async () => {
  await withAuthorityEnv('1', async () => {
    process.env.DSH_CONTROL_BASE = 'http://control-plane.test';
    try {
      const receiptStub = { schemaVersion: 'final-receipt/v1', state: 'ACTIVE', identity: { artifactId: 'artifact-9', revision: 3 }, artifact: { sha256: SHA } };
      const noVerdict = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ receipt: receiptStub }) });
      await assert.rejects(
        () => loadEntryFormalInput({ guardLearningFormalInput: () => ({}), locations: {}, roundId: 'R1', runId: 'run-qc', tenantId: 't', projectId: 'p', artifactId: 'a', fetchImpl: noVerdict }),
        (error) => ['CONSUMER_NOT_AUTHORIZED', 'FINAL_RECEIPT_INVALID'].includes(error.code),
      );
      const noConsumer = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ receipt: receiptStub, verdict: { authorized: true } }) });
      await assert.rejects(
        () => loadEntryFormalInput({ guardLearningFormalInput: () => ({}), locations: {}, roundId: 'R1', runId: 'run-qc', tenantId: 't', projectId: 'p', artifactId: 'a', fetchImpl: noConsumer }),
        (error) => ['CONSUMER_RUN_MISMATCH', 'FINAL_RECEIPT_INVALID'].includes(error.code),
      );
    } finally {
      delete process.env.DSH_CONTROL_BASE;
    }
  });
});

test('CR01：权威口径下上下文不可得不当空，撤回历史即时命中即拒；形状非法拒绝', async () => {
  const client = {
    readKnowledge: async () => ({ status: 200, json: { result: contentFixture() } }),
    acceptOperator: async () => ({ status: 200, json: { result: { outcome: 'ACTIVATED' } } }),
  };
  const endorse = [{ knowledgeId: 'k-1', revision: 2, marker: 'ENDORSE', verdict: 'endorse' }];
  const base = { client, endorse, manifestItems: [{ knowledgeId: 'k-1', revision: 2, title: 't', roleId: 'r' }],
    reviewRun: reviewRunFixture(), artifacts: { roundId: 'R9', projectId: 'p-1' } };
  await withAuthorityEnv('1', async () => {
    await withEnv({ DSH_KNOWLEDGE_BASE: null }, async () => {
      const blocked = await activateCandidates({ ...base, formalInput: formalInputFixture() });
      assert.equal(blocked[0].outcome, 'NOT_ACTIVATED');
      assert.equal(blocked[0].code, 'ACCEPTANCE_CONTEXT_UNAVAILABLE');
    });
    await withEnv({ DSH_KNOWLEDGE_BASE: 'http://knowledge.test', DSH_KNOWLEDGE_OPERATOR_TOKEN: 'unit-fixture-credential' }, async () => {
      const revokedHistory = [{ knowledgeId: 'k-1', revision: 2, state: 'REVOKED', auditSequence: 5, withdrawnAt: '2026-12-22T00:01:00.000Z' }];
      const revoked = await activateCandidates({ ...base, formalInput: formalInputFixture(), fetchImpl: contextFetchStub({ revokedHistory }) });
      assert.equal(revoked[0].outcome, 'NOT_ACTIVATED');
      assert.equal(revoked[0].code, 'ACCEPTANCE_RECORD_REVOKED');
      const ok = await activateCandidates({ ...base, formalInput: formalInputFixture(), fetchImpl: contextFetchStub() });
      assert.equal(ok[0].outcome, 'ACTIVATED');
      assert.equal(ok[0].evidence.route, 'AUTO_VALIDATION');
    });
  });
  assert.throws(() => parseActivationContext({ knowledgeId: 'k-1', runId: 'run-qc', revokedHistory: 'x', activePatterns: [] }, { knowledgeId: 'k-1', runId: 'run-qc' }),
    (error) => error.code === 'ACTIVATION_CONTEXT_INVALID');
  const validScope = { orgId: 'org-1', regionId: 'region-1', projectId: 'proj-1', shared: false, sceneId: 'scene-1', roleScope: ['clinical.dm'] };
  const parsed = parseActivationContext({ knowledgeId: 'k-1', runId: 'run-qc', revokedHistory: [], activePatterns: [{ patternId: 'p-1', revision: 2, state: 'ACTIVE', scope: validScope, conflictsWith: [] }] }, { knowledgeId: 'k-1', runId: 'run-qc' });
  assert.deepEqual(parsed.activePatterns, [{ patternId: 'p-1', revision: 2, state: 'ACTIVE', scope: validScope, conflictsWith: [] }]);
  // AP14/CR01：activePatterns 缺 scope 不再按空域放过，必须显式拒绝。
  assert.throws(() => parseActivationContext({ knowledgeId: 'k-1', runId: 'run-qc', revokedHistory: [], activePatterns: [{ patternId: 'p-1' }] }, { knowledgeId: 'k-1', runId: 'run-qc' }),
    (error) => error.code === 'ACTIVATION_CONTEXT_INVALID');
  // G13：撤回字段按真实类型校验（auditSequence 正整数、withdrawnAt 可解析字符串；旧 receiptId 拒收）。
  const baseCtx = { knowledgeId: 'k-1', runId: 'run-qc', activePatterns: [] };
  assert.deepEqual(
    parseActivationContext({ ...baseCtx, revokedHistory: [{ knowledgeId: 'k-1', revision: 1, state: 'REVOKED', auditSequence: 5, withdrawnAt: '2026-12-22T00:01:00.000Z' }] }, { knowledgeId: 'k-1', runId: 'run-qc' }).revokedHistory.length,
    1,
  );
  for (const bad of [
    { knowledgeId: 'k-1', revision: 1, state: 'REVOKED', auditSequence: '5' },
    { knowledgeId: 'k-1', revision: 1, state: 'REVOKED', auditSequence: 0 },
    { knowledgeId: 'k-1', revision: 1, state: 'REVOKED', withdrawnAt: 123 },
    { knowledgeId: 'k-1', revision: 1, state: 'REVOKED', withdrawnAt: 'not-a-date' },
    { knowledgeId: 'k-1', revision: 1, state: 'ACTIVE' },
    { knowledgeId: 'k-1', revision: 0, state: 'REVOKED' },
    { knowledgeId: 'k-1', revision: 1, state: 'REVOKED', receiptId: 'rcpt-0' },
  ]) {
    assert.throws(
      () => parseActivationContext({ ...baseCtx, revokedHistory: [bad] }, { knowledgeId: 'k-1', runId: 'run-qc' }),
      (error) => error.code === 'ACTIVATION_CONTEXT_INVALID',
      JSON.stringify(bad),
    );
  }
});

test('CR03：EDC 关态仅诊断零正式 POST（撤回仍拒）；开态保留撤回反例且健康候选可激活', async () => {
  const endorse = [{ knowledgeId: 'k-1', revision: 2, marker: 'ENDORSE', verdict: 'endorse' }];
  const base = { endorse, manifestItems: [{ knowledgeId: 'k-1', revision: 2, title: 't', roleId: 'r' }],
    reviewRun: reviewRunFixture(), artifacts: { roundId: 'E9', projectId: 'p-1' } };
  await withAuthorityEnv(null, async () => {
    await withEnv({ DSH_KNOWLEDGE_BASE: 'http://knowledge.test', DSH_KNOWLEDGE_OPERATOR_TOKEN: 'unit-fixture-credential' }, async () => {
      let acceptCalls = 0;
      const healthyClient = {
        readKnowledge: async () => { throw new Error('关态仅诊断不应读取候选内容'); },
        acceptOperator: async () => { acceptCalls += 1; return { status: 200, json: { result: { outcome: 'ACTIVATED' } } }; },
      };
      const disabled = await edcActivateCandidates({ ...base, client: healthyClient, fetchImpl: contextFetchStub() });
      assert.equal(disabled[0].outcome, 'NOT_ACTIVATED');
      assert.equal(disabled[0].code, 'SCORING_RECEIPT_AUTHORITY_DISABLED');
      assert.equal(disabled[0].evidence.mode, 'diagnostic');
      assert.equal(acceptCalls, 0);
      const revokedHistory = [{ knowledgeId: 'k-1', revision: 2, state: 'REVOKED', auditSequence: 5, withdrawnAt: '2026-12-22T00:01:00.000Z' }];
      const revoked = await edcActivateCandidates({
        ...base, client: healthyClient, fetchImpl: contextFetchStub({ revokedHistory }),
      });
      assert.equal(revoked[0].outcome, 'NOT_ACTIVATED');
      assert.equal(revoked[0].code, 'ACCEPTANCE_RECORD_REVOKED');
      assert.equal(acceptCalls, 0);
    });
  });
  await withAuthorityEnv('1', async () => {
    await withEnv({ DSH_KNOWLEDGE_BASE: 'http://knowledge.test', DSH_KNOWLEDGE_OPERATOR_TOKEN: 'unit-fixture-credential' }, async () => {
      let acceptCalls = 0;
      const healthyClient = {
        readKnowledge: async () => ({ status: 200, json: { result: contentFixture() } }),
        acceptOperator: async () => { acceptCalls += 1; return { status: 200, json: { result: { outcome: 'ACTIVATED' } } }; },
      };
      const ok = await edcActivateCandidates({ ...base, client: healthyClient, formalInput: formalInputFixture(), fetchImpl: contextFetchStub() });
      assert.equal(ok[0].outcome, 'ACTIVATED');
      assert.equal(ok[0].evidence.mode, 'authoritative');
      assert.equal(acceptCalls, 1);
      const revokedClient = {
        readKnowledge: async () => ({ status: 200, json: { result: contentFixture({ state: 'REVOKED' }) } }),
        acceptOperator: async () => { acceptCalls += 1; return { status: 200, json: { result: { outcome: 'ACTIVATED' } } }; },
      };
      const revoked = await edcActivateCandidates({ ...base, client: revokedClient, formalInput: formalInputFixture(), fetchImpl: contextFetchStub() });
      assert.equal(revoked[0].outcome, 'NOT_ACTIVATED');
      assert.equal(revoked[0].code, 'ACCEPTANCE_RECORD_REVOKED');
      assert.equal(acceptCalls, 1);
    });
  });
});

test('CR04：独立摘要取冻结产物文件而非回执，身份从 env 登记读取', async () => {
  const { authorityIdentityFromEnv } = await import('../lib/learning-acceptance/authority-context.mjs');
  await withEnv({ DSH_TENANT_ID: 't-9', DSH_ARTIFACT_ID: 'a-9', DSH_EXPECTED_DIGEST: SHA.toUpperCase(), DSH_FREEZE_ARTIFACT: null }, async () => {
    const identity = authorityIdentityFromEnv();
    assert.equal(identity.tenantId, 't-9');
    assert.equal(identity.artifactId, 'a-9');
    assert.equal(identity.expectedDigest, SHA);
  });
  await withEnv({ DSH_EXPECTED_DIGEST: 'nothex', DSH_FREEZE_ARTIFACT: '/tmp/absent-frozen.xlsx' }, async () => {
    const identity = authorityIdentityFromEnv();
    assert.equal(identity.expectedDigest, null, '非十六进制登记摘要不得充当独立摘要');
    assert.equal(identity.freezeArtifactPath, '/tmp/absent-frozen.xlsx');
    assert.equal(typeof loadActivationContext, 'function');
  });
});

test('CR02：projectName 命中多身份仍拒（不取首条）；env 与登记身份冲突拒', () => {
  const dir = mkdtempSync(join(tmpdir(), 'identity-ambiguous-'));
  try {
    const summaryDir = join(dir, '.runtime', 'train-20261218', 'SUMMARY');
    mkdirSync(summaryDir, { recursive: true });
    const summaryPath = join(summaryDir, 'generation-round-R9-summary.json');
    const identity = (tenantId, artifactId, receiptId, auditedRevision = 3, serialRevision = 5) => ({
      tenantId, artifactId, revision: auditedRevision, auditedRevision, serialRevision,
      parentReceiptId: `audited-${receiptId}`, sha256: SHA, receiptId,
    });
    writeFileSync(summaryPath, JSON.stringify({ projects: [
      { project: 'P1', shortName: 'P1', authoritativeIdentity: identity('t-1', 'a-1', 'r-1') },
      { project: 'P1', shortName: 'P1', authoritativeIdentity: identity('t-2', 'a-2', 'r-2') },
    ] }));
    assert.throws(
      () => loadRegisteredIdentity({ root: dir, roundId: 'R9', projectName: 'P1' }),
      (error) => error.code === 'IDENTITY_SOURCE_AMBIGUOUS',
    );
    writeFileSync(summaryPath, JSON.stringify({ projects: [
      { project: 'P1', shortName: 'P1', authoritativeIdentity: identity('t-1', 'a-1', 'r-1') },
    ] }));
    assert.throws(
      () => resolveAuthorityIdentity({
        root: dir, roundId: 'R9', projectName: 'P1',
        env: { DSH_TENANT_ID: 't-9', DSH_ARTIFACT_ID: 'a-9', DSH_EXPECTED_DIGEST: SHA },
      }),
      (error) => error.code === 'IDENTITY_SOURCE_AMBIGUOUS',
    );
    const ok = resolveAuthorityIdentity({
      root: dir, roundId: 'R9', projectName: 'P1',
      env: { DSH_TENANT_ID: 't-1', DSH_ARTIFACT_ID: 'a-1', DSH_EXPECTED_DIGEST: SHA },
    });
    assert.equal(ok.identity.tenantId, 't-1');
    assert.equal(ok.expectedDigest, SHA);
    assert.equal(ok.expectedDigestSource, 'env:DSH_EXPECTED_DIGEST');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CR04：独立摘要来源显式、冲突/失效拒绝；关态守卫返回 diagnostic 不再 legacy', async () => {
  assert.deepEqual(resolveIndependentDigest({ identity: { expectedDigest: SHA } }), { digest: SHA, source: 'env:DSH_EXPECTED_DIGEST' });
  assert.equal(resolveIndependentDigest({ identity: {} }).digest, null);
  assert.throws(
    () => resolveIndependentDigest({
      identity: { expectedDigest: SHA, freezeArtifactPath: '/tmp/frozen.xlsx' },
      sha256FileImpl: () => 'b'.repeat(64),
    }),
    (error) => error.code === 'EXPECTED_DIGEST_SOURCE_CONFLICT',
  );
  assert.throws(
    () => resolveIndependentDigest({
      identity: { freezeArtifactPath: '/tmp/missing.xlsx' },
      sha256FileImpl: () => null,
    }),
    (error) => error.code === 'EXPECTED_DIGEST_SOURCE_INVALID',
  );
  const { guardLearningFormalInput } = await import('../lib/dvp-learning-round/resolve.mjs');
  const guarded = guardLearningFormalInput({ env: {} });
  assert.equal(guarded.mode, 'diagnostic');
  assert.equal(guarded.code, 'SCORING_RECEIPT_AUTHORITY_DISABLED');
});

test('CR01：gateEndorseActivation 透传 operator 认证头；401/受众/来源非法拒绝且不泄凭据', async () => {
  const client = {
    readKnowledge: async () => ({ status: 200, json: { result: contentFixture() } }),
  };
  let seenHeaders = null;
  let calls = 0;
  const fetchImpl = async (url, init = {}) => {
    calls += 1;
    seenHeaders = init.headers ?? {};
    return {
      ok: true, status: 200,
      text: async () => JSON.stringify({
        result: { knowledgeId: 'k-1', runId: 'run-qc', revokedHistory: [], activePatterns: [] },
      }),
    };
  };
  const gate = await gateEndorseActivation({
    client,
    endorse: [{ knowledgeId: 'k-1', revision: 2 }],
    pluginId: 'edc-build',
    formalInput: formalInputFixture(),
    reviewRun: reviewRunFixture(),
    token: 'synthetic-operator-token',
    fetchImpl,
    env: { DSH_KNOWLEDGE_BASE: 'http://knowledge.test', DSH_KNOWLEDGE_OPERATOR_TOKEN: 'unit-fixture-credential' },
  });
  assert.equal(gate.verified.length, 1);
  assert.equal(seenHeaders.Authorization, 'Bearer synthetic-operator-token');
  assert.equal(seenHeaders['x-dsh-kind'], 'operator');
  assert.equal(seenHeaders['x-dsh-subject'], 'operator:local-workbench');
  assert.ok(!JSON.stringify(gate).includes('synthetic-operator-token'));
  // 401：缺认证/错误凭据 fail-closed，不重试、不激活
  const rejected = await gateEndorseActivation({
    client,
    endorse: [{ knowledgeId: 'k-1', revision: 2 }],
    pluginId: 'edc-build',
    formalInput: formalInputFixture(),
    reviewRun: reviewRunFixture(),
    fetchImpl: async () => ({ ok: false, status: 401, text: async () => '{"ok":false,"error":"KNOWLEDGE_AUTH_REQUIRED"}' }),
    env: { DSH_KNOWLEDGE_BASE: 'http://knowledge.test', DSH_KNOWLEDGE_OPERATOR_TOKEN: 'unit-fixture-credential' },
  });
  assert.equal(rejected.verified.length, 0);
  assert.equal(rejected.rejected[0].code, 'ACCEPTANCE_CONTEXT_UNAVAILABLE');
  // 受众不符：不发请求、不转发任何令牌
  calls = 0;
  const wrongAudience = await gateEndorseActivation({
    client,
    endorse: [{ knowledgeId: 'k-1', revision: 2 }],
    pluginId: 'edc-build',
    formalInput: formalInputFixture(),
    reviewRun: reviewRunFixture(),
    token: 'synthetic-operator-token',
    fetchImpl,
    env: { DSH_KNOWLEDGE_BASE: 'http://knowledge.test', DSH_KNOWLEDGE_AUDIENCE_ORIGIN: 'http://other.test' },
  });
  assert.equal(calls, 0);
  assert.equal(wrongAudience.rejected[0].code, 'ACCEPTANCE_CONTEXT_UNAVAILABLE');
  // 控制面令牌 env 不得被当作知识端凭据转发
  calls = 0;
  await gateEndorseActivation({
    client,
    endorse: [{ knowledgeId: 'k-1', revision: 2 }],
    pluginId: 'edc-build',
    formalInput: formalInputFixture(),
    reviewRun: reviewRunFixture(),
    fetchImpl,
    env: { DSH_KNOWLEDGE_BASE: 'http://knowledge.test', DSH_CONTROL_TOKEN: 'control-secret-token' },
  });
  assert.equal(calls, 0);
  assert.ok(!JSON.stringify(seenHeaders ?? {}).includes('control-secret-token'));
  // 响应来源与请求 origin 不一致拒绝
  const crossOrigin = await gateEndorseActivation({
    client,
    endorse: [{ knowledgeId: 'k-1', revision: 2 }],
    pluginId: 'edc-build',
    formalInput: formalInputFixture(),
    reviewRun: reviewRunFixture(),
    token: 'synthetic-operator-token',
    fetchImpl: async () => ({
      ok: true, status: 200, url: 'http://evil.test/knowledge/feedback/activation-context',
      text: async () => JSON.stringify({ result: { knowledgeId: 'k-1', runId: 'run-qc', revokedHistory: [], activePatterns: [] } }),
    }),
    env: { DSH_KNOWLEDGE_BASE: 'http://knowledge.test', DSH_KNOWLEDGE_OPERATOR_TOKEN: 'unit-fixture-credential' },
  });
  assert.equal(crossOrigin.verified.length, 0);
  assert.equal(crossOrigin.rejected[0].code, 'ACCEPTANCE_CONTEXT_UNAVAILABLE');
});

test('CR01：loadEntryFormalInput 控制面受众不符时不发起请求、不转发令牌', async () => {
  await withAuthorityEnv('1', async () => {
    let calls = 0;
    await assert.rejects(
      () => loadEntryFormalInput({
        guardLearningFormalInput: () => ({}),
        locations: {},
        roundId: 'R1',
        runId: 'run-qc',
        tenantId: 't', projectId: 'p', artifactId: 'a',
        token: 'synthetic-control-token',
        fetchImpl: async () => { calls += 1; throw new Error('不应发起请求'); },
        env: {
          SCORING_RECEIPT_AUTHORITY: '1',
          DSH_CONTROL_BASE: 'http://control.test/api',
          DSH_CONTROL_AUDIENCE_ORIGIN: 'http://other.test',
        },
      }),
      (error) => error.code === 'RECEIPT_SOURCE_UNAVAILABLE',
    );
    assert.equal(calls, 0);
  });
});

test('EL10：权威封闭 schema 拒绝未知键/缺反例/伪造版本/缺 pattern；缺凭据零请求', async () => {
  const base = patternOf();
  const unknownKey = verify({ candidateContent: contentFixture({ pattern: { ...base, extraKey: 'x' } }) });
  assert.equal(unknownKey.ok, false);
  assert.ok(unknownKey.blockers.includes('PATTERN_SCHEMA_INVALID'));
  const noCounter = verify({ candidateContent: contentFixture({ pattern: patternOf({ overrides: { counterexamples: [] } }) }) });
  assert.equal(noCounter.ok, false);
  assert.ok(noCounter.blockers.includes('PATTERN_SCHEMA_INVALID'));
  const fakeVersion = verify({ candidateContent: contentFixture({ pattern: patternOf({ overrides: { schemaVersion: 'experience-pattern/v2' } }) }) });
  assert.equal(fakeVersion.ok, false);
  assert.ok(fakeVersion.blockers.includes('PATTERN_SCHEMA_UNSUPPORTED'));
  const missing = verify({ candidateContent: contentFixture({ pattern: undefined }) });
  assert.equal(missing.ok, false);
  assert.ok(missing.blockers.includes('PATTERN_SCHEMA_INVALID'));
  let requests = 0;
  const noAuth = await gateEndorseActivation({
    client: { readKnowledge: async () => ({ status: 200, json: { result: contentFixture() } }) },
    endorse: [{ knowledgeId: 'k-1', revision: 2 }],
    pluginId: 'edc-build',
    formalInput: formalInputFixture(),
    reviewRun: reviewRunFixture(),
    fetchImpl: async () => { requests += 1; throw new Error('缺凭据不得发请求'); },
    env: { DSH_KNOWLEDGE_BASE: 'http://knowledge.test' },
  });
  assert.equal(requests, 0);
  assert.equal(noAuth.verified.length, 0);
  assert.equal(noAuth.rejected[0].code, 'ACCEPTANCE_CONTEXT_UNAVAILABLE');
});

test('QA01：关态零 POST 但撤回/缺历史源仍拒；开态撤回/缺历史源同样拒绝', async () => {
  const endorse = [{ knowledgeId: 'k-1', revision: 2, marker: 'ENDORSE', verdict: 'endorse' }];
  const mk = (state, counter = { accept: 0 }) => ({
    readKnowledge: async () => ({ status: 200, json: { result: contentFixture({ state }) } }),
    acceptOperator: async () => { counter.accept += 1; return { status: 200, json: { result: { outcome: 'ACTIVATED' } } }; },
  });
  const base = { endorse, manifestItems: [{ knowledgeId: 'k-1', revision: 2, title: 't', roleId: 'r' }],
    reviewRun: reviewRunFixture(), artifacts: { roundId: 'R9', projectId: 'p-1' } };
  const history = [{ knowledgeId: 'k-1', revision: 2, state: 'REVOKED', auditSequence: 5, withdrawnAt: '2026-12-22T00:01:00.000Z' }];
  await withAuthorityEnv(null, async () => {
    await withEnv({ DSH_KNOWLEDGE_BASE: null }, async () => {
      const noSource = await activateCandidates({ ...base, client: mk('CANDIDATE') });
      assert.equal(noSource[0].outcome, 'NOT_ACTIVATED');
      assert.equal(noSource[0].code, 'ACCEPTANCE_CONTEXT_UNAVAILABLE');
    });
    await withEnv({ DSH_KNOWLEDGE_BASE: 'http://knowledge.test', DSH_KNOWLEDGE_OPERATOR_TOKEN: 'unit-fixture-credential' }, async () => {
      const counter = { accept: 0 };
      const rebuilt = await activateCandidates({ ...base, client: mk('CANDIDATE', counter), fetchImpl: contextFetchStub({ revokedHistory: history }) });
      assert.equal(rebuilt[0].outcome, 'NOT_ACTIVATED');
      assert.equal(rebuilt[0].code, 'ACCEPTANCE_RECORD_REVOKED');
      const healthy = await activateCandidates({ ...base, client: mk('CANDIDATE', counter), fetchImpl: contextFetchStub() });
      assert.equal(healthy[0].outcome, 'NOT_ACTIVATED');
      assert.equal(healthy[0].code, 'SCORING_RECEIPT_AUTHORITY_DISABLED');
      assert.equal(healthy[0].evidence.mode, 'diagnostic');
      assert.equal(counter.accept, 0, '关态不得有正式激活 POST');
    });
  });
  await withAuthorityEnv('1', async () => {
    await withEnv({ DSH_KNOWLEDGE_BASE: null }, async () => {
      const authorityNoSource = await activateCandidates({ ...base, client: mk('CANDIDATE'), formalInput: formalInputFixture() });
      assert.equal(authorityNoSource[0].code, 'ACCEPTANCE_CONTEXT_UNAVAILABLE');
    });
  });
});

test('AP9C：loadEntryFormalInput 首次无预期R以服务端审定版R3/流水5为凭据，保留原回执/父ID/sha', async () => {
  await withAuthorityEnv('1', async () => {
    const previousBase = process.env.DSH_CONTROL_BASE;
    process.env.DSH_CONTROL_BASE = 'http://control-plane.test';
    try {
      const receiptStub = {
        schemaVersion: 'final-receipt/v1', receiptId: 'rcpt-r3', state: 'ACTIVE', revision: 5,
        parentReceiptId: 'audited-9', identity: { tenantId: 't-1', projectId: 'p-1', artifactId: 'artifact-9', revision: 5 },
        artifact: { sha256: SHA, path: '4-DVP/final.xlsx' },
      };
      let requestUrl = null;
      const fetchOk = async (url) => {
        requestUrl = String(url);
        return {
          ok: true, status: 200,
          text: async () => JSON.stringify({
            receipt: receiptStub,
            verdict: { authorized: true, consumerRunId: 'run-qc' },
            verifiedArtifact: { sha256: SHA, artifactId: 'artifact-9', revision: 3 },
          }),
        };
      };
      const result = await loadEntryFormalInput({
        guardLearningFormalInput: (input) => ({ mode: 'authoritative', ...input }),
        locations: { workspaceDir: '/w' }, roundId: 'R9', runId: 'run-qc',
        expectedDigest: SHA, tenantId: 't-1', projectId: 'p-1', artifactId: 'artifact-9', fetchImpl: fetchOk,
      });
      assert.equal(requestUrl.includes('revision='), false, '初次无登记不得自报预期 R');
      assert.equal(result.revision, 3);
      assert.equal(result.auditedRevision, 3);
      assert.equal(result.serialRevision, 5);
      assert.equal(result.parentReceiptId, 'audited-9');
      assert.equal(result.auditedSha256, SHA);
      assert.equal(result.receipt.revision, 5);
      assert.equal(result.receipt.identity.revision, 5);
      assert.equal(result.receipt.parentReceiptId, 'audited-9');
      assert.equal(result.receipt.artifact.sha256, SHA);
    } finally {
      if (previousBase === undefined) delete process.env.DSH_CONTROL_BASE;
      else process.env.DSH_CONTROL_BASE = previousBase;
    }
  });
});

test('AP9C：错版/缺版/错父/错sha/旧登记/缺审定/冲突反例一律拒绝', async () => {
  await withAuthorityEnv('1', async () => {
    const previousBase = process.env.DSH_CONTROL_BASE;
    process.env.DSH_CONTROL_BASE = 'http://control-plane.test';
    try {
      const receiptOf = (overrides = {}) => ({
        schemaVersion: 'final-receipt/v1', receiptId: 'rcpt-r3', state: 'ACTIVE', revision: 5,
        parentReceiptId: 'audited-9', identity: { tenantId: 't-1', projectId: 'p-1', artifactId: 'artifact-9', revision: 5 },
        artifact: { sha256: SHA, path: '4-DVP/final.xlsx' }, ...overrides,
      });
      const fetchWith = (receipt, verifiedArtifact) => async () => ({
        ok: true, status: 200,
        text: async () => JSON.stringify({ receipt, verdict: { authorized: true, consumerRunId: 'run-qc' }, ...(verifiedArtifact === undefined ? {} : { verifiedArtifact }) }),
      });
      const call = (fetchImpl, revision = 3) => loadEntryFormalInput({
        guardLearningFormalInput: (input) => ({ mode: 'authoritative', ...input }),
        locations: { workspaceDir: '/w' }, roundId: 'R9', runId: 'run-qc',
        expectedDigest: SHA, tenantId: 't-1', projectId: 'p-1', artifactId: 'artifact-9', revision, fetchImpl,
      });
      const rejectCode = (fetchImpl, revision, expectedCode = 'FINAL_RECEIPT_INVALID') => assert.rejects(
        () => call(fetchImpl, revision), (error) => error.code === expectedCode,
      );
      // 错版：预期 R=3 但服务端审定版 R=4。
      await rejectCode(fetchWith(receiptOf(), { sha256: SHA, artifactId: 'artifact-9', revision: 4 }), 3);
      // 缺版：缺 verifiedArtifact / 缺审定 R。
      await rejectCode(fetchWith(receiptOf(), undefined), 3);
      await rejectCode(fetchWith(receiptOf(), { sha256: SHA, artifactId: 'artifact-9', revision: null }), 3);
      // 错父/非法父ID、错sha、流水不一致。
      const badParent = receiptOf({ parentReceiptId: '   ' });
      await rejectCode(fetchWith(badParent, { sha256: SHA, artifactId: 'artifact-9', revision: 3 }), 3);
      await rejectCode(fetchWith(receiptOf(), { sha256: 'b'.repeat(64), artifactId: 'artifact-9', revision: 3 }), 3);
      await rejectCode(fetchWith(receiptOf({ revision: 6 }), { sha256: SHA, artifactId: 'artifact-9', revision: 3 }), 3);
    } finally {
      if (previousBase === undefined) delete process.env.DSH_CONTROL_BASE;
      else process.env.DSH_CONTROL_BASE = previousBase;
    }
  });
  const dir = mkdtempSync(join(tmpdir(), 'ap9c-registry-'));
  try {
    const summaryDir = join(dir, '.runtime', 'train-20261218', 'SUMMARY');
    mkdirSync(summaryDir, { recursive: true });
    const good = {
      tenantId: 't-1', artifactId: 'artifact-9', revision: 3, auditedRevision: 3, serialRevision: 5,
      parentReceiptId: 'audited-9', sha256: SHA, receiptId: 'rcpt-r3',
    };
    // 旧登记（仅 revision，无审定/流水/父ID/sha）→ 拒。
    const genPath = join(summaryDir, 'generation-round-R9-summary.json');
    writeFileSync(genPath, JSON.stringify({ projects: [{ project: 'P1', shortName: 'P1', authoritativeIdentity: { tenantId: 't-1', artifactId: 'artifact-9', revision: 1, receiptId: 'rcpt-1' } }] }));
    assert.throws(() => loadRegisteredIdentity({ root: dir, roundId: 'R9', projectName: 'P1' }), (e) => e.code === 'IDENTITY_SOURCE_LEGACY');
    // 缺审定版 → 拒。
    writeFileSync(genPath, JSON.stringify({ projects: [{ project: 'P1', shortName: 'P1', authoritativeIdentity: { ...good, auditedRevision: undefined } }] }));
    assert.throws(() => loadRegisteredIdentity({ root: dir, roundId: 'R9', projectName: 'P1' }), (e) => e.code === 'IDENTITY_AUDITED_MISSING');
    // revision 与 auditedRevision 冲突（R 与流水混用）→ 拒。
    writeFileSync(genPath, JSON.stringify({ projects: [{ project: 'P1', shortName: 'P1', authoritativeIdentity: { ...good, revision: 5 } }] }));
    assert.throws(() => loadRegisteredIdentity({ root: dir, roundId: 'R9', projectName: 'P1' }), (e) => e.code === 'IDENTITY_SOURCE_CONFLICT');
    // 缺父ID/错 sha 登记 → 拒。
    writeFileSync(genPath, JSON.stringify({ projects: [{ project: 'P1', shortName: 'P1', authoritativeIdentity: { ...good, parentReceiptId: undefined } }] }));
    assert.throws(() => loadRegisteredIdentity({ root: dir, roundId: 'R9', projectName: 'P1' }), (e) => e.code === 'IDENTITY_SOURCE_INVALID');
    writeFileSync(genPath, JSON.stringify({ projects: [{ project: 'P1', shortName: 'P1', authoritativeIdentity: { ...good, sha256: 'bad' } }] }));
    assert.throws(() => loadRegisteredIdentity({ root: dir, roundId: 'R9', projectName: 'P1' }), (e) => e.code === 'IDENTITY_SOURCE_INVALID');
    // 两种 summary 登记均支持：edc-build-round 用数组形状。
    writeFileSync(genPath, JSON.stringify({ projects: [{ project: 'P1', shortName: 'P1', authoritativeIdentity: { ...good, auditedRevision: 7, revision: 7, serialRevision: 9, parentReceiptId: 'audited-7', receiptId: 'rcpt-r7' } }] }));
    const edcPath = join(summaryDir, 'edc-build-round-R9-summary.json');
    writeFileSync(edcPath, JSON.stringify([{ project: 'P2', shortName: 'P2', authoritativeIdentity: { ...good } }]));
    const p2 = loadRegisteredIdentity({ root: dir, roundId: 'R9', projectName: 'P2' });
    assert.equal(p2.revision, 3);
    assert.equal(p2.auditedRevision, 3);
    assert.equal(p2.serialRevision, 5);
    assert.equal(p2.parentReceiptId, 'audited-9');
    const p1 = resolveAuthorityIdentity({ root: dir, roundId: 'R9', projectName: 'P1', env: { DSH_EXPECTED_DIGEST: SHA } });
    assert.equal(p1.identity.revision, 7);
    assert.equal(p1.identity.serialRevision, 9);
    // 已有登记与服务端审定版冲突：错父/错sha 均拒。
    const binding = auditedBindingOf({ receipt: { revision: 5, parentReceiptId: 'audited-9', identity: { tenantId: 't-1', artifactId: 'artifact-9', revision: 5 }, artifact: { sha256: SHA }, receiptId: 'rcpt-r3' }, verifiedArtifact: { artifactId: 'artifact-9', revision: 3, sha256: SHA } });
    assert.equal(assertRegisteredIdentityMatches(good, binding), true);
    assert.throws(() => assertRegisteredIdentityMatches({ ...good, parentReceiptId: 'audited-other' }, binding), (e) => e.code === 'IDENTITY_SOURCE_CONFLICT');
    assert.throws(() => assertRegisteredIdentityMatches({ ...good, sha256: 'b'.repeat(64) }, binding), (e) => e.code === 'IDENTITY_SOURCE_CONFLICT');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AP9C：学习校验与决策绑定审定版R（不把知识修订当R），保留原回执/流水/父ID/sha，错父/流水/摘要拒绝', () => {
  const receiptR3 = {
    schemaVersion: 'final-receipt/v1', receiptId: 'rcpt-r3', state: 'ACTIVE', terminalState: 'COMPLETE', receiptType: 'final',
    revision: 5, artifactId: 'artifact-1', parentReceiptId: 'audited-9',
    identity: { tenantId: 't-1', projectId: 'proj-1', artifactId: 'artifact-1', revision: 5 },
    scope: { orgId: 'org-1', regionId: 'region-1', projectId: 'proj-1', sceneId: 'scene-1', formationVersion: 'v1' },
    eligibility: { state: 'ELIGIBLE' }, producerRunId: 'run-lead', formationId: 'formation-1', reviewAttemptId: 'attempt-1',
    artifact: { sha256: SHA, path: '4-DVP/final.xlsx' }, createdAt: '2026-12-22T02:00:00.000Z',
  };
  const formalR3 = {
    ...formalInputFixture(),
    receiptId: 'rcpt-r3', revision: 3, auditedRevision: 3, serialRevision: 5, parentReceiptId: 'audited-9',
    sha256: SHA, auditedSha256: SHA,
    verifiedArtifact: { artifactId: 'artifact-1', revision: 3, sha256: SHA },
    receipt: receiptR3,
  };
  // 知识修订=2（≠ 审定 R=3、≠ 流水 5）：DecisionEvidence 目标必须绑定 R=3。
  const candidate = { knowledgeId: 'k-1', revision: 2 };
  const content = contentFixture({ revision: 2 });
  const bundle = assembleAcceptanceEvidenceBundle({ formalInput: formalR3, reviewRun: reviewRunFixture(), candidate, candidateContent: content });
  assert.equal(bundle.evidence, null, '装配阶段不得自拼/接收候选 DecisionEvidence，普通 JSON 不冒充权威');
  assert.equal(bundle.receipt.revision, 5);
  assert.equal(bundle.receipt.identity.revision, 5);
  assert.equal(bundle.receipt.parentReceiptId, 'audited-9');
  assert.equal(bundle.meta.auditedRevision, 3);
  assert.equal(bundle.meta.serialRevision, 5);
  const ok = verifyAcceptanceEvidence({ formalInput: formalR3, reviewRun: reviewRunFixture(), candidate, candidateContent: content });
  assert.equal(ok.ok, true);
  assert.equal(ok.route, 'AUTO_VALIDATION');
  assert.equal(ok.meta.auditedRevision, 3);
  assert.equal(ok.meta.serialRevision, 5);
  assert.equal(ok.meta.parentReceiptId, 'audited-9');
  const badParent = verifyAcceptanceEvidence({ formalInput: { ...formalR3, parentReceiptId: 'audited-other' }, reviewRun: reviewRunFixture(), candidate, candidateContent: content });
  assert.equal(badParent.ok, false);
  assert.ok(badParent.blockers.includes('ACCEPTANCE_PARENT_MISMATCH'));
  const badSerial = verifyAcceptanceEvidence({ formalInput: { ...formalR3, serialRevision: 4 }, reviewRun: reviewRunFixture(), candidate, candidateContent: content });
  assert.equal(badSerial.ok, false);
  assert.ok(badSerial.blockers.includes('ACCEPTANCE_SERIAL_MISMATCH'));
  const badVersion = verifyAcceptanceEvidence({ formalInput: { ...formalR3, revision: 5 }, reviewRun: reviewRunFixture(), candidate, candidateContent: content });
  assert.equal(badVersion.ok, false);
  assert.ok(badVersion.blockers.includes('ACCEPTANCE_AUDITED_VERSION_MISMATCH'));
  // AP10：authoritative 缺 auditedRevision/auditedSha256/parentReceiptId 严格拒，无旧字段 fallback。
  const missingAudited = verifyAcceptanceEvidence({ formalInput: { ...formalR3, auditedRevision: undefined }, reviewRun: reviewRunFixture(), candidate, candidateContent: content });
  assert.equal(missingAudited.ok, false);
  assert.ok(missingAudited.blockers.includes('ACCEPTANCE_AUDITED_VERSION_MISSING'));
  const missingAuditedSha = verifyAcceptanceEvidence({ formalInput: { ...formalR3, auditedSha256: undefined }, reviewRun: reviewRunFixture(), candidate, candidateContent: content });
  assert.equal(missingAuditedSha.ok, false);
  assert.ok(missingAuditedSha.blockers.includes('ACCEPTANCE_AUDITED_SHA_MISSING'));
  const missingParent = verifyAcceptanceEvidence({ formalInput: { ...formalR3, parentReceiptId: undefined }, reviewRun: reviewRunFixture(), candidate, candidateContent: content });
  assert.equal(missingParent.ok, false);
  assert.ok(missingParent.blockers.includes('ACCEPTANCE_PARENT_MISSING'));
  const emptyParent = verifyAcceptanceEvidence({ formalInput: { ...formalR3, parentReceiptId: '  ' }, reviewRun: reviewRunFixture(), candidate, candidateContent: content });
  assert.equal(emptyParent.ok, false);
  assert.ok(emptyParent.blockers.includes('ACCEPTANCE_PARENT_MISSING'));
  // CR01：缺 verifiedArtifact 或回执 artifact.sha256 无真值/不匹配一律拒绝（不得缺项放行）。
  const missingSeal = verifyAcceptanceEvidence({ formalInput: { ...formalR3, verifiedArtifact: undefined }, reviewRun: reviewRunFixture(), candidate, candidateContent: content });
  assert.equal(missingSeal.ok, false);
  assert.ok(missingSeal.blockers.includes('ACCEPTANCE_VERIFIED_MISSING'));
  const badSeal = verifyAcceptanceEvidence({ formalInput: { ...formalR3, verifiedArtifact: { ...formalR3.verifiedArtifact, sha256: 'b'.repeat(64) } }, reviewRun: reviewRunFixture(), candidate, candidateContent: content });
  assert.equal(badSeal.ok, false);
  assert.ok(badSeal.blockers.includes('ACCEPTANCE_VERIFIED_MISMATCH'));
  const missingReceiptSha = verifyAcceptanceEvidence({
    formalInput: { ...formalR3, receipt: { ...formalR3.receipt, artifact: { ...formalR3.receipt.artifact, sha256: undefined } } },
    reviewRun: reviewRunFixture(), candidate, candidateContent: content,
  });
  assert.equal(missingReceiptSha.ok, false);
  assert.ok(missingReceiptSha.blockers.includes('ACCEPTANCE_DIGEST_MISSING'));
  const candidateOther = verifyAcceptanceEvidence({
    formalInput: formalR3, reviewRun: reviewRunFixture(),
    candidate: { knowledgeId: 'k-2', revision: 2 },
    candidateContent: contentFixture(),
  });
  assert.equal(candidateOther.ok, false, '证据/模式绑定的知识须与候选一致');
  assert.ok(candidateOther.blockers.includes('ACCEPTANCE_KNOWLEDGE_MISMATCH'));
});

test('CR02：已有登记身份整件双核（父/sha/流水/审定），缺项或冲突拒绝；loadEntryFormalInput 不再只认 revision', async () => {
  await withAuthorityEnv('1', async () => {
    const previousBase = process.env.DSH_CONTROL_BASE;
    process.env.DSH_CONTROL_BASE = 'http://control-plane.test';
    try {
      const receiptStub = {
        schemaVersion: 'final-receipt/v1', receiptId: 'rcpt-r3', state: 'ACTIVE', revision: 5,
        parentReceiptId: 'audited-9', identity: { tenantId: 't-1', projectId: 'p-1', artifactId: 'artifact-9', revision: 5 },
        artifact: { sha256: SHA, path: '4-DVP/final.xlsx' },
      };
      const fetchOk = async () => ({
        ok: true, status: 200,
        text: async () => JSON.stringify({
          receipt: receiptStub, verdict: { authorized: true, consumerRunId: 'run-qc' },
          verifiedArtifact: { sha256: SHA, artifactId: 'artifact-9', revision: 3 },
        }),
      });
      const registered = {
        tenantId: 't-1', artifactId: 'artifact-9', revision: 3, auditedRevision: 3,
        serialRevision: 5, parentReceiptId: 'audited-9', sha256: SHA, receiptId: 'rcpt-r3',
      };
      const base = {
        guardLearningFormalInput: (input) => ({ mode: 'authoritative', ...input }),
        locations: { workspaceDir: '/w' }, roundId: 'R9', runId: 'run-qc',
        expectedDigest: SHA, tenantId: 't-1', projectId: 'p-1', artifactId: 'artifact-9', fetchImpl: fetchOk,
      };
      const ok = await loadEntryFormalInput({ ...base, registeredIdentity: registered, revision: 3 });
      assert.equal(ok.auditedRevision, 3);
      assert.equal(ok.serialRevision, 5);
      assert.equal(ok.parentReceiptId, 'audited-9');
      for (const [label, patch] of [
        ['缺父', { parentReceiptId: undefined }],
        ['错父', { parentReceiptId: 'audited-other' }],
        ['错sha', { sha256: 'b'.repeat(64) }],
        ['错流水', { serialRevision: 4 }],
        ['错审定', { auditedRevision: 4, revision: 4 }],
      ]) {
        await assert.rejects(
          () => loadEntryFormalInput({ ...base, registeredIdentity: { ...registered, ...patch }, revision: patch.revision ?? 3 }),
          (error) => ['IDENTITY_SOURCE_INVALID', 'IDENTITY_SOURCE_CONFLICT', 'FINAL_RECEIPT_INVALID'].includes(error.code),
          label,
        );
      }
      await assert.rejects(
        () => loadEntryFormalInput({ ...base, registeredIdentity: { ...registered, receiptId: 'rcpt-other' }, revision: 3 }),
        (error) => error.code === 'IDENTITY_SOURCE_CONFLICT',
      );
      await assert.rejects(
        () => loadEntryFormalInput({ ...base, registeredIdentity: { tenantId: 't-1', received: 'only-revision' }, revision: 3 }),
        (error) => error.code === 'IDENTITY_SOURCE_INVALID',
      );
    } finally {
      if (previousBase === undefined) delete process.env.DSH_CONTROL_BASE;
      else process.env.DSH_CONTROL_BASE = previousBase;
    }
  });
});

test('AP14/CR01：activePatterns 缺/非法 scope 显式 blocker 不可 AUTO；合法跨域与同域同题仍按官方判定', () => {
  const domainScope = { orgId: 'org-1', regionId: 'region-1', projectId: 'proj-1', shared: false, sceneId: 'scene-1', roleScope: ['clinical.dm'] };
  const badScopes = [
    ['缺 scope', undefined],
    ['空对象 scope', {}],
    ['缺 shared', { orgId: 'org-1', regionId: 'region-1', projectId: 'proj-1', sceneId: 'scene-1', roleScope: ['clinical.dm'] }],
    ['roleScope 空', { ...domainScope, roleScope: [] }],
    ['非对象 scope', 'scope-1'],
  ];
  for (const [label, scope] of badScopes) {
    const active = { patternId: 'pat-live', revision: 1, state: 'ACTIVE', condition: { edc: 'edc-1' } };
    if (scope !== undefined) active.scope = scope;
    const verdict = verify({ activePatterns: [active] });
    assert.equal(verdict.ok, false, label);
    assert.ok(verdict.blockers.includes('ACTIVE_PATTERN_SCOPE_INVALID'), label);
    assert.equal(verdict.route, undefined, label + ' 不可 AUTO');
    assert.equal(verdict.meta.evidenceId, null, label + ' 失败不带已验证ID');
    assert.deepEqual(verdict.meta.evidenceIds, [], label + ' 失败不带已验证IDs');
  }
  // 缺 scope 不能按「跨域」放过显式冲突（原同域前置过滤会漏冲突）。
  const explicit = verify({
    candidateContent: contentFixture({ pattern: patternOf({ overrides: { conflictsWith: [{ patternId: 'pat-live', revision: 1 }] } }) }),
    activePatterns: [{ patternId: 'pat-live', revision: 1, state: 'ACTIVE', condition: { edc: 'edc-1' } }],
  });
  assert.equal(explicit.ok, false);
  assert.ok(explicit.blockers.includes('ACTIVE_PATTERN_SCOPE_INVALID'));
  const cross = verify({ activePatterns: [{ patternId: 'pat-x', revision: 1, state: 'ACTIVE', scope: { ...domainScope, projectId: 'proj-2' }, condition: { edc: 'edc-1' }, conflictsWith: [] }] });
  assert.equal(cross.ok, true);
  assert.equal(cross.route, 'AUTO_VALIDATION');
  const same = verify({ activePatterns: [{ patternId: 'pat-y', revision: 1, state: 'ACTIVE', scope: domainScope, condition: { edc: 'edc-1' }, conflictsWith: [] }] });
  assert.equal(same.ok, true);
  assert.equal(same.route, 'HOLD_CANDIDATE');
  assert.equal(same.event, 'KNOWLEDGE_CONFLICT_SUSPECTED');
});

test('AP14/CR01：parseActivationContext 拒绝 activePatterns 缺/非法 scope', () => {
  const base = { knowledgeId: 'k-1', runId: 'run-qc', revokedHistory: [] };
  const good = { orgId: 'org-1', regionId: 'region-1', projectId: 'proj-1', shared: false, sceneId: 'scene-1', roleScope: ['clinical.dm'] };
  for (const pattern of [
    { patternId: 'pat-1', revision: 2, state: 'ACTIVE', conflictsWith: [] },
    { patternId: 'pat-1', revision: 2, state: 'ACTIVE', scope: { ...good, roleScope: [] }, conflictsWith: [] },
    { patternId: 'pat-1', revision: 2, state: 'ACTIVE', scope: { ...good, shared: 'no' }, conflictsWith: [] },
    { patternId: 'pat-1', revision: 2, state: 'ACTIVE', scope: 'scope-1', conflictsWith: [] },
  ]) {
    assert.throws(
      () => parseActivationContext({ ...base, activePatterns: [pattern] }, { knowledgeId: 'k-1', runId: 'run-qc' }),
      (error) => error.code === 'ACTIVATION_CONTEXT_INVALID',
      JSON.stringify(pattern),
    );
  }
  const ok = parseActivationContext({ ...base, activePatterns: [{ patternId: 'pat-1', revision: 2, state: 'ACTIVE', scope: good, conflictsWith: [] }] }, { knowledgeId: 'k-1', runId: 'run-qc' });
  assert.equal(ok.activePatterns.length, 1);
});

test('AP14/CR04：record.runId 异于 reviewRunId 拒绝；currentRoundId 空白/缺失拒绝；失败元数据不带已验证ID', () => {
  const set = evidenceSetOf({ runId: 'run-other' });
  const mismatch = verify({
    candidateContent: contentFixture({ pattern: patternOf({ refs: set.refs }) }),
    reviewRun: reviewRunFixture({ runId: 'run-qc' }),
  });
  assert.equal(mismatch.ok, false);
  assert.ok(mismatch.blockers.includes('ACCEPTANCE_EVIDENCE_MISMATCH'));
  assert.equal(mismatch.meta.evidenceId, null);
  assert.deepEqual(mismatch.meta.evidenceIds, []);
  for (const currentRoundId of [undefined, null, '   ']) {
    const verdict = verify({ formalInput: formalInputFixture({ currentRoundId }) });
    assert.equal(verdict.ok, false, 'currentRoundId=' + String(currentRoundId));
    assert.ok(verdict.blockers.includes('NEXT_ROUND_ROUND_SOURCE_MISSING'));
    assert.equal(verdict.meta.evidenceId, null);
    assert.deepEqual(verdict.meta.evidenceIds, []);
  }
  const fresh = evidenceSetOf({});
  const partial = makeTrustedPort({ records: new Map([[fresh.refs[0].evidenceId, fresh.a]]) });
  const failed = verify({
    formalInput: formalInputFixture({ trustedEvidencePort: partial }),
    candidateContent: contentFixture({ pattern: patternOf({ refs: fresh.refs }) }),
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.meta.evidenceId, null);
  assert.deepEqual(failed.meta.evidenceIds, []);
  const passed = verify();
  assert.equal(passed.ok, true);
  assert.equal(passed.meta.evidenceId, 'decision:run-qc:k-1:r2');
  assert.deepEqual(passed.meta.evidenceIds, ['decision:run-qc:k-1:r2', 'decision:run-qc:k-1:r2:b']);
});

test('AP14/CR03：两端成功报告含完整去重 evidenceIds，失败不带已验证ID；gate 遇缺 scope 拒且零 POST', async () => {
  const expectedIds = ['decision:run-qc:k-1:r2', 'decision:run-qc:k-1:r2:b'];
  for (const [kind, activate] of [['dvp', activateCandidates], ['edc', edcActivateCandidates]]) {
    await withAuthorityEnv('1', async () => {
      await withEnv({ DSH_KNOWLEDGE_BASE: 'http://knowledge.test', DSH_KNOWLEDGE_OPERATOR_TOKEN: 'unit-fixture-credential' }, async () => {
        const client = {
          readKnowledge: async () => ({ status: 200, json: { result: contentFixture() } }),
          acceptOperator: async () => ({ status: 200, json: { result: { outcome: 'ACTIVATED' } } }),
        };
        const base = {
          client, endorse: [{ knowledgeId: 'k-1', revision: 2, marker: 'ENDORSE', verdict: 'endorse' }],
          manifestItems: [{ knowledgeId: 'k-1', revision: 2, title: 't', roleId: 'r' }],
          reviewRun: reviewRunFixture(), artifacts: { roundId: 'R9', projectId: 'p-1' },
        };
        const ok = await activate({ ...base, formalInput: formalInputFixture(), fetchImpl: contextFetchStub() });
        assert.equal(ok[0].outcome, 'ACTIVATED', kind);
        assert.equal(ok[0].evidence.evidenceId, expectedIds[0], kind);
        assert.deepEqual(ok[0].evidence.evidenceIds, expectedIds, kind);
        const missing = await activate({ ...base, formalInput: formalInputFixture({ trustedEvidencePort: null }), fetchImpl: contextFetchStub() });
        assert.equal(missing[0].outcome, 'NOT_ACTIVATED', kind);
        assert.equal(missing[0].evidence.evidenceId, undefined, kind + ' 失败不带已验证ID');
        assert.equal(missing[0].evidence.evidenceIds, undefined, kind + ' 失败不带已验证IDs');
      });
    });
  }
  let acceptCalls = 0;
  const gate = await gateEndorseActivation({
    client: {
      readKnowledge: async () => ({ status: 200, json: { result: contentFixture() } }),
      acceptOperator: async () => { acceptCalls += 1; return { status: 200, json: { result: { outcome: 'ACTIVATED' } } }; },
    },
    endorse: [{ knowledgeId: 'k-1', revision: 2 }],
    pluginId: 'edc-build',
    formalInput: formalInputFixture(),
    reviewRun: reviewRunFixture(),
    fetchImpl: contextFetchStub({ activePatterns: [{ patternId: 'pat-live', state: 'ACTIVE' }] }),
    env: { DSH_KNOWLEDGE_BASE: 'http://knowledge.test', DSH_KNOWLEDGE_OPERATOR_TOKEN: 'unit-fixture-credential' },
  });
  assert.equal(gate.verified.length, 0);
  assert.equal(gate.rejected[0].code, 'ACCEPTANCE_CONTEXT_UNAVAILABLE');
  assert.ok(gate.rejected[0].blockers.includes('ACTIVATION_CONTEXT_UNAVAILABLE'));
  assert.equal(acceptCalls, 0);
});

test('AP16/CR01：ACTIVE 侧声明冲突也 HOLD（双向 id+revision）；同 id 异版不误跳/不误判；正向、跨域、非法引用', () => {
  const domainScope = { orgId: 'org-1', regionId: 'region-1', projectId: 'proj-1', shared: false, sceneId: 'scene-1', roleScope: ['clinical.dm'] };
  const activeBase = { patternId: 'pat-live', revision: 2, state: 'ACTIVE', scope: domainScope, condition: { edc: 'edc-1' } };
  // 候选 conflictsWith 为空、仅 ACTIVE 侧声明冲突引用（指向候选 id+revision）→ 必须 HOLD。
  const reverse = verify({ activePatterns: [{ ...activeBase, conflictsWith: [{ patternId: 'pat:k-1:r2', revision: 2 }] }] });
  assert.equal(reverse.ok, true);
  assert.equal(reverse.route, 'HOLD_CANDIDATE');
  assert.equal(reverse.event, 'KNOWLEDGE_CONFLICT_SUSPECTED');
  assert.deepEqual(reverse.meta.evidenceIds, ['decision:run-qc:k-1:r2', 'decision:run-qc:k-1:r2:b']);
  // ACTIVE 冲突引用 revision 与候选不一致（同 id 异版引用）→ 不按显式冲突命中；条件不交叠 → AUTO。
  const otherRevision = verify({
    activePatterns: [{ ...activeBase, condition: { edc: 'edc-other' }, conflictsWith: [{ patternId: 'pat:k-1:r2', revision: 3 }] }],
  });
  assert.equal(otherRevision.ok, true);
  assert.equal(otherRevision.route, 'AUTO_VALIDATION');
  // 同 id 不同 revision 的 ACTIVE 记录不被当同一记录跳过；其条件同题且同域 → HOLD。
  const sameIdOtherRev = verify({ activePatterns: [{ ...activeBase, patternId: 'pat:k-1:r2', revision: 1, conflictsWith: [] }] });
  assert.equal(sameIdOtherRev.ok, true);
  assert.equal(sameIdOtherRev.route, 'HOLD_CANDIDATE');
  assert.equal(sameIdOtherRev.event, 'KNOWLEDGE_CONFLICT_SUSPECTED');
  // 正向：候选侧显式冲突 → HOLD。
  const forward = verify({
    candidateContent: contentFixture({ pattern: patternOf({ overrides: { conflictsWith: [{ patternId: 'pat-live', revision: 2 }] } }) }),
    activePatterns: [{ ...activeBase, conflictsWith: [] }],
  });
  assert.equal(forward.route, 'HOLD_CANDIDATE');
  assert.equal(forward.event, 'KNOWLEDGE_CONFLICT_SUSPECTED');
  // 跨项目不参与冲突（保持现项目隔离）。
  const cross = verify({ activePatterns: [{ ...activeBase, scope: { ...domainScope, projectId: 'proj-2' }, conflictsWith: [{ patternId: 'pat:k-1:r2', revision: 2 }] }] });
  assert.equal(cross.route, 'AUTO_VALIDATION');
  // 非法冲突引用/缺 revision 不静默漏判：显式失败 blocker。
  const badRef = verify({ activePatterns: [{ ...activeBase, conflictsWith: [{ patternId: 'pat:k-1:r2' }] }] });
  assert.equal(badRef.ok, false);
  assert.ok(badRef.blockers.includes('ACTIVE_PATTERN_CONFLICT_REF_INVALID'));
  const noRevision = verify({ activePatterns: [{ ...activeBase, revision: undefined }] });
  assert.equal(noRevision.ok, false);
  assert.ok(noRevision.blockers.includes('ACTIVE_PATTERN_REVISION_INVALID'));
});

test('AP17P4：内容带ID正向；双缺ID逐条核知识当前版但撤回复核拒绝不放行', async () => {
  const { bindTrustedPatternEvidence } = await import('../lib/learning-acceptance/evidence-binder.mjs');
  const noIdContent = (overrides = {}) => {
    const { knowledgeId: _omit, ...rest } = contentFixture(overrides);
    return rest;
  };
  const noId = (input = {}) => verify({ candidate: {}, candidateContent: noIdContent(), ...input });
  // 正向仅「候选登记无ID、内容带真实条目号」（走原约束）；双缺ID不放行。
  const ok = verify({ candidate: {}, candidateContent: contentFixture() });
  assert.equal(ok.ok, true, JSON.stringify(ok.blockers));
  assert.equal(ok.route, 'AUTO_VALIDATION');
  assert.deepEqual(noId().blockers, ['REEVALUATION_INPUT_INVALID']);
  const withPort = (portOverrides) => noId({
    formalInput: formalInputFixture({ trustedEvidencePort: makeTrustedPort({ receiptId: 'rcpt-r3', overrides: portOverrides }) }),
  });
  // 双缺ID：binder 先按当前版核验并给出与原码一致 blocker（code=blockers[0]），撤回复核随后拒绝。
  for (const current of [
    { revision: 1, contentDigest: SHA, scope: 'plugin' },
    { revision: 2, contentDigest: 'd'.repeat(64), scope: 'plugin' },
    { revision: 2, contentDigest: SHA, scope: 'shared' },
    undefined,
  ]) {
    const verdict = withPort({ knowledgeRevisionGet: () => current });
    assert.equal(verdict.ok, false, JSON.stringify(current));
    assert.equal(verdict.code, 'DECISION_EVIDENCE_KNOWLEDGE_MISMATCH', JSON.stringify(current));
    assert.ok(verdict.blockers.includes('REEVALUATION_INPUT_INVALID'), JSON.stringify(current));
  }
  const thrown = withPort({ knowledgeRevisionGet: () => { throw new Error('secret-leak'); } });
  assert.equal(thrown.code, 'ACCEPTANCE_TRUSTED_PORT_ERROR');
  assert.ok(thrown.blockers.includes('REEVALUATION_INPUT_INVALID'));
  assert.equal(JSON.stringify(thrown).includes('secret-leak'), false);
  const missingRec = withPort({ decisionEvidenceGet: () => null });
  assert.equal(missingRec.code, 'DECISION_EVIDENCE_MISSING');
  assert.ok(missingRec.blockers.includes('REEVALUATION_INPUT_INVALID'));
  // 双缺ID不同条目：真实调用两个 entryId，仅第二条当前版失配。
  const a = decisionEvidenceOf({ knowledgeId: 'k-1', evidenceId: 'ev-ap17p4-a' });
  const b = decisionEvidenceOf({ knowledgeId: 'k-2', evidenceId: 'ev-ap17p4-b' });
  TEST_RECORDS.set(a.evidenceId, a); TEST_RECORDS.set(b.evidenceId, b);
  const crossRefs = [a, b].map((rec) => ({ evidenceId: rec.evidenceId, digest: candidateEvidenceDigest(rec) }));
  const crossContent = noIdContent({ pattern: patternOf({ knowledgeId: 'k-1', refs: crossRefs }) });
  const seen = [];
  const crossPort = makeTrustedPort({
    receiptId: 'rcpt-r3',
    overrides: { knowledgeRevisionGet: (entryId) => { seen.push(entryId); return entryId === 'k-1' ? { revision: 2, contentDigest: SHA, scope: 'plugin' } : { revision: 1, contentDigest: SHA, scope: 'plugin' }; } },
  });
  const cross = noId({ formalInput: formalInputFixture({ trustedEvidencePort: crossPort }), candidateContent: crossContent });
  assert.deepEqual(seen, ['k-1', 'k-2']);
  assert.deepEqual(cross.blockers, ['DECISION_EVIDENCE_KNOWLEDGE_MISMATCH', 'REEVALUATION_INPUT_INVALID']);
  assert.equal(cross.code, 'DECISION_EVIDENCE_KNOWLEDGE_MISMATCH');
  // 直调同一 pattern 证明仅第二条失配（首条 primary 通过，blockers 唯一）。
  const direct = bindTrustedPatternEvidence({
    pattern: crossContent.pattern, trustedPort: crossPort, candidateKnowledgeId: null, candidateRevision: 2,
    reviewRunId: 'run-qc', currentRoundId: 'R3', receiptId: 'rcpt-r3', registeredReceiptId: null, auditedRevision: 3, auditedSha: SHA,
  });
  assert.deepEqual(direct.blockers, ['DECISION_EVIDENCE_KNOWLEDGE_MISMATCH']);
  assert.equal(direct.primaryEvidence.evidenceId, 'ev-ap17p4-a');
  // 有ID保留原关联约束：候选 ID 与决策两层 ID 不符 → ACCEPTANCE_EVIDENCE_MISMATCH。
  const mismatch = noId({ candidate: { knowledgeId: 'k-other', revision: 2 } });
  assert.ok(mismatch.blockers.includes('ACCEPTANCE_EVIDENCE_MISMATCH'));
});
