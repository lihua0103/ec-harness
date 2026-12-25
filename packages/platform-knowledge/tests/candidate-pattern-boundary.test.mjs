// EL-10 T3 边界（非 PG、纯内存端口）：直接跑 TypeScript 源码（scripts/run-tests.mjs 的 lib→src 映射）。
// 覆盖：真实内容摘要逐条比对、独立双证据、同题/同域/错修订/撤回/异租户个案拒绝、禁空租户回退、
// 可信项目缺失拒绝、仅可重试存储错误才 RETRY、HTTP 受信项目不采信 body 自报。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  bindCandidatePatternEvidence,
  candidateEvidenceDigest,
  parseCandidatePatternForWrite,
  CANDIDATE_PATTERN_CASE_UNVERIFIED,
  CANDIDATE_PATTERN_EVIDENCE_UNVERIFIED,
  CANDIDATE_PATTERN_SCOPE_MISMATCH,
  CANDIDATE_PATTERN_TRUSTED_PROJECT_REQUIRED,
} from '../lib/experience/candidate-pattern.js';
import { isRetryableStorageError } from '../lib/service.js';
import { contextFrom } from '../lib/http.js';

const TENANT = { orgId: 'acme', region: 'eu', projectId: 'proj-1', pluginId: 'p' };
const KN_DIGEST = 'e'.repeat(64);
const SCENE = 'dvp.produce';

const makeEvidence = (id, key, over = {}) => ({
  schemaVersion: 'decision-evidence/v1', evidenceId: id, idempotencyKey: `key-${key}`,
  runId: 'run-1', projectId: 'proj-1', scenarioId: SCENE, roleId: 'dm',
  target: { objectType: 'rule', businessObjectId: 'rule-1', version: 'v1', revision: 3, sha256: 'a'.repeat(64) },
  knowledgeRef: { entryId: `kn-${key}`, revision: 1, contentDigest: KN_DIGEST, scope: 'project' },
  decision: 'ADOPTED', reasonCode: 'APPLICABLE', rationale: 'adopt',
  nextRoundCheck: { plannedRoundId: 'round-9', criterionId: 'crit-1', status: 'PENDING' },
  usageEvents: [], observedAt: '2026-12-01T00:00:00.000Z', sourceEventId: 'src-1', state: 'ACTIVE',
  ...over,
});

const knowledgeRow = (key, over = {}) => ({
  orgId: 'acme', region: 'eu', entryId: `kn-${key}`, revision: 1, contentDigest: KN_DIGEST, scope: 'project',
  latest: true, ...over,
});

const fakeStore = ({ evidences = [], knowledge = [], cases = [], retracted = [] } = {}) => {
  const evMap = new Map(evidences.map((e) => [e.evidenceId, e]));
  const revMap = new Map(knowledge.map((r) => [`${r.orgId}|${r.region}|${r.entryId}|${r.revision}`, r]));
  const latestMap = new Map(knowledge.filter((r) => r.latest).map((r) => [`${r.orgId}|${r.region}|${r.entryId}`, r]));
  const caseMap = new Map(cases.map((c) => [c.caseId, c]));
  const gets = [];
  return {
    gets,
    decisionEvidenceGet: (id) => evMap.get(id),
    decisionEvidenceRetracted: (id) => retracted.includes(id),
    learningCaseGet: (id) => caseMap.get(id),
    get: (id, revision, tenant) => {
      gets.push([id, revision, tenant]);
      const org = tenant?.orgId;
      const region = tenant?.region;
      return revision === undefined
        ? latestMap.get(`${org}|${region}|${id}`)
        : revMap.get(`${org}|${region}|${id}|${revision}`);
    },
  };
};

const makePattern = (evidences, over = {}) => {
  const refs = evidences.map((e) => ({ evidenceId: e.evidenceId, digest: candidateEvidenceDigest(e) }));
  return parseCandidatePatternForWrite({
    schemaVersion: 'experience-pattern/v1', patternId: 'pat-b-1', revision: 1,
    sourceCaseIds: ['case-1'],
    scope: { orgId: 'acme', regionId: 'eu', projectId: 'proj-1', shared: false, sceneId: SCENE, roleScope: ['clinical.dm'] },
    riskLevel: 'LOW', condition: { edc: 'rave' }, why: 'synthetic: required for this visit',
    how: 'check required field', counterexamples: ['synthetic counterexample'], invalidWhen: ['protocol changes'],
    validFrom: '2026-12-01T00:00:00.000Z', expiresAt: '2027-12-01T00:00:00.000Z',
    evidenceRefs: refs, conflictsWith: [],
    correctionMapping: { field: 'AGE', from: 'OPTIONAL', to: 'REQUIRED', reasonCode: 'APPLICABLE', evidenceRef: refs[0].evidenceId },
    validationStrategy: 'synthetic replay', limitations: ['synthetic only'],
    syntheticCases: [{ input: 'visit=V1', expected: 'REQUIRED' }], status: 'CANDIDATE', ...over,
  }, { EXPERIENCE_PATTERN_V1: '1' });
};

const world = () => {
  const ev1 = makeEvidence('ev-1', 'a');
  const ev2 = makeEvidence('ev-2', 'b');
  const cases = [{ caseId: 'case-1', orgId: 'acme', region: 'eu', pluginId: 'p', projectId: 'proj-1' }];
  const knowledge = [knowledgeRow('a'), knowledgeRow('b')];
  return { ev1, ev2, cases, knowledge };
};

test('正例：真实同题独立双证据 + 同租户真实修订 + 同项目真实个案通过；全过程仅按精确租户查询', () => {
  const { ev1, ev2, cases, knowledge } = world();
  const store = fakeStore({ evidences: [ev1, ev2], cases, knowledge });
  bindCandidatePatternEvidence(store, makePattern([ev1, ev2]), TENANT);
  assert.equal(store.gets.length, 4, '每条证据查精确修订与当前最新修订');
  assert.ok(store.gets.every(([, , tenant]) => tenant.orgId === 'acme' && tenant.region === 'eu'), '不得回退空租户');
});

test('空租户回退与缺可信项目拒绝', () => {
  const { ev1, ev2, cases } = world();
  // 知识只在空租户旧命名空间：精确租户查不到 → 拒绝，且绝不发起空租户查询。
  const legacy = fakeStore({ evidences: [ev1, ev2], cases, knowledge: [knowledgeRow('a', { orgId: '', region: '' }), knowledgeRow('b', { orgId: '', region: '' })] });
  assert.throws(() => bindCandidatePatternEvidence(legacy, makePattern([ev1, ev2]), TENANT), new RegExp(CANDIDATE_PATTERN_EVIDENCE_UNVERIFIED));
  assert.ok(legacy.gets.every(([, , tenant]) => tenant.orgId !== '' && tenant.region !== ''));
  const { cases: c2, knowledge: k2 } = world();
  const noProject = fakeStore({ evidences: [ev1, ev2], cases: c2, knowledge: k2 });
  assert.throws(() => bindCandidatePatternEvidence(noProject, makePattern([ev1, ev2]), { orgId: 'acme', region: 'eu' }),
    new RegExp(CANDIDATE_PATTERN_TRUSTED_PROJECT_REQUIRED));
  assert.throws(() => bindCandidatePatternEvidence(noProject, makePattern([ev1, ev2]), { orgId: 'other', region: 'eu', projectId: 'proj-1' }),
    new RegExp(CANDIDATE_PATTERN_SCOPE_MISMATCH));
});

test('单证据/改摘要/同摘要重复/异题/异项目/撤回/错修订/失效拒绝', () => {
  const { ev1, ev2, cases, knowledge } = world();
  const base = () => ({ evidences: [ev1, ev2], cases, knowledge });
  const single = makePattern([ev1], { evidenceRefs: [{ evidenceId: ev1.evidenceId, digest: candidateEvidenceDigest(ev1) }], correctionMapping: { field: 'AGE', from: 'OPTIONAL', to: 'REQUIRED', reasonCode: 'APPLICABLE', evidenceRef: ev1.evidenceId } });
  assert.throws(() => bindCandidatePatternEvidence(fakeStore(base()), single, TENANT), new RegExp(CANDIDATE_PATTERN_EVIDENCE_UNVERIFIED));
  const tampered = makePattern([ev1, ev2], { evidenceRefs: [{ evidenceId: ev1.evidenceId, digest: candidateEvidenceDigest(ev1) }, { evidenceId: ev2.evidenceId, digest: 'f'.repeat(64) }] });
  assert.throws(() => bindCandidatePatternEvidence(fakeStore(base()), tampered, TENANT), new RegExp(CANDIDATE_PATTERN_EVIDENCE_UNVERIFIED));
  const dupDigest = makePattern([ev1, ev2], { evidenceRefs: [{ evidenceId: ev1.evidenceId, digest: candidateEvidenceDigest(ev1) }, { evidenceId: ev2.evidenceId, digest: candidateEvidenceDigest(ev1) }] });
  assert.throws(() => bindCandidatePatternEvidence(fakeStore(base()), dupDigest, TENANT), new RegExp(CANDIDATE_PATTERN_EVIDENCE_UNVERIFIED));
  const otherScene = makeEvidence('ev-2', 'b', { scenarioId: 'other.scene' });
  assert.throws(() => bindCandidatePatternEvidence(fakeStore({ evidences: [ev1, otherScene], cases, knowledge }), makePattern([ev1, otherScene]), TENANT), new RegExp(CANDIDATE_PATTERN_EVIDENCE_UNVERIFIED));
  const otherProj = makeEvidence('ev-2', 'b', { projectId: 'proj-other' });
  assert.throws(() => bindCandidatePatternEvidence(fakeStore({ evidences: [ev1, otherProj], cases, knowledge }), makePattern([ev1, otherProj]), TENANT), new RegExp(CANDIDATE_PATTERN_EVIDENCE_UNVERIFIED));
  assert.throws(() => bindCandidatePatternEvidence(fakeStore({ ...base(), retracted: ['ev-2'] }), makePattern([ev1, ev2]), TENANT), new RegExp(CANDIDATE_PATTERN_EVIDENCE_UNVERIFIED));
  const staleKnowledge = [knowledgeRow('a'), knowledgeRow('b', { latest: false }), knowledgeRow('b', { revision: 2, latest: true })];
  assert.throws(() => bindCandidatePatternEvidence(fakeStore({ evidences: [ev1, ev2], cases, knowledge: staleKnowledge }), makePattern([ev1, ev2]), TENANT), new RegExp(CANDIDATE_PATTERN_EVIDENCE_UNVERIFIED));
  assert.throws(() => makePattern([ev1, ev2], { validFrom: '2025-01-01T00:00:00.000Z', expiresAt: '2025-06-01T00:00:00.000Z' }), /PATTERN_SCHEMA_INVALID/);
});

test('来源个案逐件核：自造/异租户/异项目/异插件拒绝', () => {
  const { ev1, ev2, cases, knowledge } = world();
  const cases2 = [...cases, { caseId: 'case-2', orgId: 'acme', region: 'eu', pluginId: 'p', projectId: 'proj-1' }];
  bindCandidatePatternEvidence(fakeStore({ evidences: [ev1, ev2], cases: cases2, knowledge }), makePattern([ev1, ev2], { sourceCaseIds: ['case-1', 'case-2'] }), TENANT);
  assert.throws(() => bindCandidatePatternEvidence(fakeStore({ evidences: [ev1, ev2], cases, knowledge }), makePattern([ev1, ev2], { sourceCaseIds: ['case-1', 'case-fake'] }), TENANT), new RegExp(CANDIDATE_PATTERN_CASE_UNVERIFIED));
  const otherTenant = [...cases, { caseId: 'case-2', orgId: 'other', region: 'eu', pluginId: 'p', projectId: 'proj-1' }];
  assert.throws(() => bindCandidatePatternEvidence(fakeStore({ evidences: [ev1, ev2], cases: otherTenant, knowledge }), makePattern([ev1, ev2], { sourceCaseIds: ['case-1', 'case-2'] }), TENANT), new RegExp(CANDIDATE_PATTERN_CASE_UNVERIFIED));
  const otherProject = [...cases, { caseId: 'case-2', orgId: 'acme', region: 'eu', pluginId: 'p', projectId: 'proj-2' }];
  assert.throws(() => bindCandidatePatternEvidence(fakeStore({ evidences: [ev1, ev2], cases: otherProject, knowledge }), makePattern([ev1, ev2], { sourceCaseIds: ['case-1', 'case-2'] }), TENANT), new RegExp(CANDIDATE_PATTERN_CASE_UNVERIFIED));
  const otherPlugin = [...cases, { caseId: 'case-2', orgId: 'acme', region: 'eu', pluginId: 'q', projectId: 'proj-1' }];
  assert.throws(() => bindCandidatePatternEvidence(fakeStore({ evidences: [ev1, ev2], cases: otherPlugin, knowledge }), makePattern([ev1, ev2], { sourceCaseIds: ['case-1', 'case-2'] }), TENANT), new RegExp(CANDIDATE_PATTERN_CASE_UNVERIFIED));
});

test('CR01：仅明确可重试存储错误可重试；校验/业务/未知错误一律不可重试', () => {
  assert.equal(isRetryableStorageError(Object.assign(new Error('serialization'), { code: '40001' })), true);
  assert.equal(isRetryableStorageError(Object.assign(new Error('deadlock'), { code: '40P01' })), true);
  assert.equal(isRetryableStorageError(Object.assign(new Error('busy'), { code: 'SQLITE_BUSY' })), true);
  assert.equal(isRetryableStorageError(new Error('database is locked')), true);
  for (const code of ['PATTERN_SCHEMA_INVALID', 'CANDIDATE_PATTERN_SCOPE_MISMATCH', 'CANDIDATE_PATTERN_EVIDENCE_UNVERIFIED', 'CANDIDATE_PATTERN_TRUSTED_PROJECT_REQUIRED', 'KNOWLEDGE_TENANT_CONFLICT', '23505']) {
    assert.equal(isRetryableStorageError(new Error(code)), false, `${code} 不得静默 RETRY`);
  }
  assert.equal(isRetryableStorageError(null), false);
  assert.equal(isRetryableStorageError('40001'), false);
});

test('CR02：contextFrom 项目只采信受信来源，自报与受信不一致即越权拒绝', () => {
  const principal = { actorId: 'op-1', kind: 'operator', orgId: 'acme', region: 'eu' };
  const trusted = { resolveTrustedLearningRole: () => ({ roleId: 'clinical.dm', projectId: 'proj-trusted' }) };
  assert.throws(() => contextFrom(principal, { context: { pluginId: 'p', projectId: 'proj-raw' } }, trusted), /KNOWLEDGE_SCOPE_ESCALATION/);
  assert.equal(contextFrom(principal, { context: { pluginId: 'p', projectId: 'proj-trusted' } }, trusted).projectId, 'proj-trusted');
  assert.equal(contextFrom(principal, { context: { pluginId: 'p' } }, trusted).projectId, 'proj-trusted');
  const badTrusted = { resolveTrustedLearningRole: () => ({ roleId: 'clinical.dm', projectId: '  ' }) };
  assert.throws(() => contextFrom(principal, { context: { pluginId: 'p', projectId: 'proj-raw' } }, badTrusted), /KNOWLEDGE_SCOPE_ESCALATION/);
  const roleOnly = { resolveTrustedLearningRole: () => ({ roleId: 'clinical.dm' }) };
  assert.equal(contextFrom(principal, { context: { pluginId: 'p', projectId: 'proj-raw' } }, roleOnly).projectId, 'proj-raw');
});
