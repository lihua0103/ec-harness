// EL-10 T2/T3：真实 KnowledgeService + 真实 PG 存储端口：显式完整模式随候选同事务落库、按授权同修订读取、
// 证据必须命中本库已落账 DecisionEvidence（拒绝请求自造/异项目/已撤回/错修订/改摘要/单证据/异题/错误个案），
// 覆盖未知键/错版本/开关/失败回滚/冲突留候选写事件/候选唯一性反例。全部合成数据；真实 PG 由隔离运行器注入。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService } from '../lib/index.js';
import { digest } from '../lib/schema.js';
import { candidateEvidenceDigest } from '../lib/experience/candidate-pattern.js';
import { safeChecker, SAFE_ABSTRACTIONS } from './fixtures/safe-catalogue.mjs';

const ctx = { pluginId: 'p', orgId: 'acme', region: 'eu', projectId: 'proj-1' };
const operator = { actorId: 'op-1', kind: 'operator', orgId: 'acme', region: 'eu' };
const ENV_KEYS = ['EXPERIENCE_PATTERN_V1', 'DECISION_EVIDENCE_V1'];
const SCENE = 'dvp.produce';
let serial = 0;

const rig = (t) => {
  const saved = ENV_KEYS.map((key) => [key, process.env[key]]);
  process.env.EXPERIENCE_PATTERN_V1 = '1';
  process.env.DECISION_EVIDENCE_V1 = '1';
  t.after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const root = mkdtempSync(join(tmpdir(), 'pk-candidate-pattern-'));
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'), { safetyChecker: safeChecker });
  // 权威 Run 绑定登记（可信项目来源）：与 sourceEdc 同源，供模式绑定核验 projectId。
  const snapshot = { context: ctx, records: [], snapshotDigest: digest({ context: ctx, records: [] }) };
  service.setRunBindingResolver((runId) => (runId.startsWith('run-') ? { snapshot, context: ctx } : undefined));
  t.after(() => { service.close(); rmSync(root, { recursive: true, force: true }); });
  return service;
};

const openCase = (service, key, context = ctx) => service.learningCaseOpen(context, {
  sourceEvent: { eventId: key, contributor: 'platform-control', projectionVersion: '1', kind: 'run.failed', runId: key },
  hypothesisKey: 'PENDING_ANALYSIS',
}).case.caseId;

const capturePayload = (caseId) => ({
  schemaVersion: 1,
  idempotencyKey: `12345678-1234-4abc-8${String(serial++).padStart(3, '0')}-abcabcabcabc`,
  sourceCaseId: caseId,
  abstraction: SAFE_ABSTRACTIONS.faceted,
});

/** 落一条同租户真实知识修订 + 一条已采纳 DecisionEvidence（EL-09），返回编号、真实内容摘要与修订定位。 */
const seedEvidence = (service, key, opts = {}) => {
  const { projectId = 'proj-1', scenarioId = SCENE } = opts;
  const store = service['store'];
  // 测试 PG 未绑定实例组织（dev），此处对齐生产：按受信 (org,region) 精确解析真实知识修订。
  store['knowledgeResolver'] = () => (entryId) => {
    const rec = store.get(entryId, undefined, { orgId: 'acme', region: 'eu' });
    return rec ? { revision: rec.revision, contentDigest: rec.contentDigest, scope: rec.scope } : undefined;
  };
  const kn = store.insert({
    knowledgeId: `kn-ref-${key}`, scope: 'project', kind: 'project_decision', pluginId: 'dm-dvp', projectId,
    orgId: 'acme', region: 'eu',
    title: 'field mapping decision', problemSignal: 'wrong mapping', cause: 'version drift', method: 'remap fields',
    scenarios: ['sc-1'], edc: ['rave'], topics: ['mapping'], preconditions: [], notApplicable: [],
    counterexamples: [], sources: [],
  }, 0);
  const submitted = store.decisionEvidenceSubmit({
    schemaVersion: 'decision-evidence/v1', idempotencyKey: `evid-${key}`,
    runId: 'run-1', projectId, scenarioId,
    target: { objectType: 'rule', businessObjectId: 'rule-1', version: 'v1', revision: 3, sha256: 'a'.repeat(64) },
    knowledgeRef: { entryId: kn.knowledgeId, revision: kn.revision, contentDigest: kn.contentDigest, scope: 'project' },
    decision: 'ADOPTED', reasonCode: 'APPLICABLE', rationale: 'adopt for exact revision',
    nextRoundCheck: { plannedRoundId: 'round-9', criterionId: 'crit-1', status: 'PENDING' },
    usageEvents: [], observedAt: new Date(Date.now() - 1000).toISOString(), sourceEventId: 'src-1', state: 'ACTIVE',
  }, { trustedRole: 'dm', trustedProjectId: projectId });
  return {
    evidenceId: submitted.record.evidenceId,
    digest: candidateEvidenceDigest(submitted.record),
    knowledgeId: kn.knowledgeId,
    revision: kn.revision,
  };
};

const refOf = (ev) => ({ evidenceId: ev.evidenceId, digest: ev.digest });

const makePattern = (caseIds, evidences, over = {}) => {
  const cases = Array.isArray(caseIds) ? caseIds : [caseIds];
  const refs = evidences.map(refOf);
  return {
    schemaVersion: 'experience-pattern/v1',
    patternId: 'pat-cand-1',
    revision: 1,
    sourceCaseIds: cases,
    scope: { orgId: 'acme', regionId: 'eu', projectId: 'proj-1', shared: false, sceneId: SCENE, roleScope: ['clinical.dm'] },
    riskLevel: 'LOW',
    condition: { edc: 'rave' },
    why: 'synthetic: required for this visit',
    how: 'check required field by visit form field',
    counterexamples: ['synthetic counterexample: other visit not required'],
    invalidWhen: ['protocol version changes'],
    validFrom: new Date(Date.now() - 3600000).toISOString(),
    expiresAt: new Date(Date.now() + 86400000).toISOString(),
    evidenceRefs: refs,
    conflictsWith: [],
    correctionMapping: { field: 'AGE', from: 'OPTIONAL', to: 'REQUIRED', reasonCode: 'APPLICABLE', evidenceRef: refs[0].evidenceId },
    validationStrategy: 'synthetic suite replay',
    limitations: ['synthetic scope only'],
    syntheticCases: [{ input: 'visit=V1 form=F1 field=AGE', expected: 'REQUIRED' }],
    status: 'CANDIDATE',
    ...over,
  };
};

test('显式完整模式随真实候选同事务落库：同租户绑定 knowledgeId+revision，按授权同修订读取', (t) => {
  const service = rig(t);
  const caseId = openCase(service, 'run-pos');
  const ev1 = seedEvidence(service, 'pos-a');
  const ev2 = seedEvidence(service, 'pos-b');
  const payload = capturePayload(caseId);
  const delivered = service.captureSafeAbstract(ctx, payload, 'op-1', undefined, makePattern(caseId, [ev1, ev2]));
  assert.equal(delivered.status, 'DELIVERED');
  assert.equal(delivered.revision, 1);
  const stored = service.get(ctx, delivered.knowledgeId, delivered.revision);
  assert.equal(stored.state, 'CANDIDATE');
  assert.equal(stored.pattern.schemaVersion, 'experience-pattern/v1');
  assert.equal(stored.pattern.scope.orgId, 'acme');
  assert.equal(stored.pattern.scope.regionId, 'eu');
  assert.equal(stored.pattern.scope.projectId, 'proj-1');
  assert.deepEqual(stored.pattern.evidenceRefs, [refOf(ev1), refOf(ev2)]);
  const read = service.readKnowledgeRevision(operator, {
    pluginId: 'p', knowledgeId: delivered.knowledgeId, revision: delivered.revision,
  });
  assert.equal(read.pattern.patternId, 'pat-cand-1');
  // 同幂等键同内容重放（模式进指纹）返回原候选，不新增。
  const replay = service.captureSafeAbstract(ctx, payload, 'op-1', undefined, makePattern(caseId, [ev1, ev2]));
  assert.equal(replay.status, 'DELIVERED');
  assert.equal(replay.duplicate, true);
  assert.equal(replay.knowledgeId, delivered.knowledgeId);
  // 错版本/无授权读取拒绝；新修订（无模式）不继承旧修订模式。
  assert.throws(() => service.readKnowledgeRevision(operator, {
    pluginId: 'p', knowledgeId: delivered.knowledgeId, revision: 2,
  }), /KNOWLEDGE_NOT_FOUND/);
  assert.throws(() => service.readKnowledgeRevision({ actorId: 'agent-1', kind: 'agent' }, {
    pluginId: 'p', knowledgeId: delivered.knowledgeId, revision: 1,
  }), /KNOWLEDGE_READ_FORBIDDEN/);
  const rev2 = service.capture({ pluginId: 'p', orgId: 'acme', region: 'eu' }, {
    knowledgeId: delivered.knowledgeId, topics: [], cardMeta: null, abstraction: SAFE_ABSTRACTIONS.generic,
  }, 1);
  assert.equal(rev2.revision, 2);
  assert.equal(Object.hasOwn(service.readKnowledgeRevision(operator, {
    pluginId: 'p', knowledgeId: delivered.knowledgeId, revision: 2,
  }), 'pattern'), false, '无模式修订不继承/不补默认模式');
  assert.equal(service.readKnowledgeRevision(operator, {
    pluginId: 'p', knowledgeId: delivered.knowledgeId, revision: 1,
  }).pattern.patternId, 'pat-cand-1', '原修订模式保持不变');
});

test('未知键/缺项/非 CANDIDATE/异租户/单证据/改摘要/同摘要重复/过期一律拒绝且不留候选', (t) => {
  const service = rig(t);
  const caseId = openCase(service, 'run-invalid');
  const ev1 = seedEvidence(service, 'inv-a');
  const ev2 = seedEvidence(service, 'inv-b');
  const payload = capturePayload(caseId);
  const base = () => makePattern(caseId, [ev1, ev2]);
  assert.throws(() => service.captureSafeAbstract(ctx, payload, 'op-1', undefined, makePattern(caseId, [ev1, ev2], { modelOutput: 'activate' })), /PATTERN_SCHEMA_INVALID/);
  assert.throws(() => service.captureSafeAbstract(ctx, payload, 'op-1', undefined, makePattern(caseId, [ev1, ev2], { status: 'ACTIVE' })), /PATTERN_SCHEMA_INVALID/);
  assert.throws(() => service.captureSafeAbstract(ctx, payload, 'op-1', undefined, makePattern(caseId, [ev1, ev2], { counterexamples: [] })), /PATTERN_SCHEMA_INVALID/);
  assert.throws(() => service.captureSafeAbstract(ctx, payload, 'op-1', undefined, makePattern(caseId, [ev1, ev2], {
    scope: { orgId: 'other', regionId: 'eu', projectId: 'proj-1', shared: false, sceneId: SCENE, roleScope: ['clinical.dm'] },
  })), /CANDIDATE_PATTERN_SCOPE_MISMATCH/);
  assert.throws(() => service.captureSafeAbstract(ctx, payload, 'op-1', undefined, { ...base(), evidenceRefs: [refOf(ev1)] }),
    /CANDIDATE_PATTERN_EVIDENCE_UNVERIFIED/, '单证据不满足独立双证据');
  assert.throws(() => service.captureSafeAbstract(ctx, payload, 'op-1', undefined, {
    ...base(), evidenceRefs: [refOf(ev1), { evidenceId: ev2.evidenceId, digest: 'c'.repeat(64) }],
  }), /CANDIDATE_PATTERN_EVIDENCE_UNVERIFIED/, '摘要与真实内容指纹不符拒绝');
  assert.throws(() => service.captureSafeAbstract(ctx, payload, 'op-1', undefined, {
    ...base(), evidenceRefs: [refOf(ev1), { evidenceId: ev2.evidenceId, digest: ev1.digest }],
  }), /CANDIDATE_PATTERN_EVIDENCE_UNVERIFIED/, '同摘要重复引用拒绝');
  assert.throws(() => service.captureSafeAbstract(ctx, payload, 'op-1', undefined, makePattern(caseId, [ev1, ev2], {
    validFrom: new Date(Date.now() - 7200000).toISOString(),
    expiresAt: new Date(Date.now() - 3600000).toISOString(),
  })), /PATTERN_SCHEMA_INVALID/, '过期模式写入拒绝');
  assert.throws(() => service.captureSafeAbstract(ctx, payload, 'op-1', undefined, {
    ...base(), sourceCaseIds: ['case-fabricated-1'],
  }), /CANDIDATE_PATTERN_CASE_UNVERIFIED/, '自造来源个案拒绝');
  assert.throws(() => service.capture(ctx, {
    pluginId: 'p', orgId: 'acme', region: 'eu', edc: 'rave',
  }, { knowledgeId: 'kn-plain', abstraction: SAFE_ABSTRACTIONS.generic, topics: [], cardMeta: null }, 0,
  makePattern(caseId, [ev1, ev2])), /CANDIDATE_PATTERN_TRUSTED_PROJECT_REQUIRED/, '普通 capture 无可信项目拒绝模式');
  assert.equal(service.search(ctx, { states: ['CANDIDATE'] }).total, 0);
  assert.equal(service.learningCases(ctx, { caseId })[0].status, 'PENDING');
});

test('拒绝请求自造/异项目/异题/已撤回/错修订/异项目个案证据：一律拒绝并回滚，不落候选', (t) => {
  const service = rig(t);
  const caseId = openCase(service, 'run-ev');
  const payload = capturePayload(caseId);
  const valid = seedEvidence(service, 'ev-ok');
  assert.throws(() => service.captureSafeAbstract(ctx, payload, 'op-1', undefined,
    makePattern(caseId, [valid, { evidenceId: 'ev-fabricated-1', digest: 'd'.repeat(64) }])), /CANDIDATE_PATTERN_EVIDENCE_UNVERIFIED/);
  const otherProjectEv = seedEvidence(service, 'ev-otherproj', { projectId: 'proj-other' });
  assert.throws(() => service.captureSafeAbstract(ctx, payload, 'op-1', undefined,
    makePattern(caseId, [valid, otherProjectEv])), /CANDIDATE_PATTERN_EVIDENCE_UNVERIFIED/);
  const otherSceneEv = seedEvidence(service, 'ev-otherscene', { scenarioId: 'other.scene' });
  assert.throws(() => service.captureSafeAbstract(ctx, payload, 'op-1', undefined,
    makePattern(caseId, [valid, otherSceneEv])), /CANDIDATE_PATTERN_EVIDENCE_UNVERIFIED/);
  const retractEv = seedEvidence(service, 'ev-retract');
  service['store'].decisionEvidenceRetract(retractEv.evidenceId, {
    idempotencyKey: 'retract-1', sourceEventId: 'src-2', observedAt: new Date(Date.now() - 1000).toISOString(), rationale: 'withdrawn',
  }, { trustedRole: 'dm', trustedProjectId: 'proj-1' });
  assert.throws(() => service.captureSafeAbstract(ctx, payload, 'op-1', undefined,
    makePattern(caseId, [valid, retractEv])), /CANDIDATE_PATTERN_EVIDENCE_UNVERIFIED/);
  const staleEv = seedEvidence(service, 'ev-stale');
  service.capture({ pluginId: 'p', orgId: 'acme', region: 'eu' }, {
    knowledgeId: staleEv.knowledgeId, topics: [], cardMeta: null, abstraction: SAFE_ABSTRACTIONS.generic,
  }, staleEv.revision);
  assert.throws(() => service.captureSafeAbstract(ctx, payload, 'op-1', undefined,
    makePattern(caseId, [valid, staleEv])), /CANDIDATE_PATTERN_EVIDENCE_UNVERIFIED/, '引用旧修订冒充当前拒绝');
  const otherProjectCase = openCase(service, 'run-other-project', { ...ctx, projectId: 'proj-2' });
  assert.throws(() => service.captureSafeAbstract(ctx, payload, 'op-1', undefined,
    makePattern([caseId, otherProjectCase], [valid, seedEvidence(service, 'ev-ok2')])),
  /CANDIDATE_PATTERN_CASE_UNVERIFIED/, '来源个案跨项目拒绝');
  assert.equal(service.search(ctx, { states: ['CANDIDATE'] }).total, 0, '写失败不落候选');
  assert.equal(service.learningCases(ctx, { caseId })[0].status, 'PENDING', '写失败回滚个案状态');
});

test('同题冲突保留 CANDIDATE 并写真实事件；同 patternId+revision 异内容唯一性拒绝并回滚', (t) => {
  const service = rig(t);
  const activeCase = openCase(service, 'run-active');
  const ev1 = seedEvidence(service, 'cf-a');
  const ev2 = seedEvidence(service, 'cf-b');
  const active = makePattern(activeCase, [ev1, ev2], { patternId: 'pat-active-1', revision: 1, status: 'ACTIVE' });
  service['store'].experiencePatternInsert(active);
  // 跨域同名同修订 ACTIVE 行：物理键带域编码不碰撞，且不得触发本域冲突事件或进入 against。
  const otherDomain = makePattern(activeCase, [ev1, ev2], {
    patternId: 'pat-active-1', revision: 1, status: 'ACTIVE',
    scope: { orgId: 'acme', regionId: 'eu', projectId: 'proj-2', shared: false, sceneId: SCENE, roleScope: ['clinical.dm'] },
  });
  assert.equal(service['store'].experiencePatternInsert(otherDomain).duplicate, false, '同名跨域模式可独立落库');
  const caseId = openCase(service, 'run-conflict');
  const delivered = service.captureSafeAbstract(ctx, capturePayload(caseId), 'op-1', undefined,
    makePattern(caseId, [ev1, ev2], { patternId: 'pat-cand-conflict', revision: 1 }));
  assert.equal(delivered.status, 'DELIVERED');
  assert.equal(service.get(ctx, delivered.knowledgeId, delivered.revision).state, 'CANDIDATE');
  const events = service['store'].recentEvents(delivered.knowledgeId, 0, 50);
  const conflict = events.find((event) => event.operation === 'KNOWLEDGE_CONFLICT_SUSPECTED');
  assert.ok(conflict, '冲突必须写真实事件');
  assert.equal(conflict.details.code, 'KNOWLEDGE_CONFLICT_SUSPECTED');
  assert.equal(conflict.details.patternId, 'pat-cand-conflict');
  assert.deepEqual(conflict.details.against, [{ patternId: 'pat-active-1', revision: 1 }], '仅同域 active 进入事件，不含跨域标识');
  // 候选唯一性：(patternId, revision) 同键异内容拒绝并整体回滚，个案保持 PENDING。
  const case2 = openCase(service, 'run-dup');
  assert.throws(() => service.captureSafeAbstract(ctx, capturePayload(case2), 'op-1', undefined,
    makePattern(case2, [ev1, ev2], { patternId: 'pat-cand-conflict', revision: 1, why: 'different candidate body' })),
  /PATTERN_REVISION_CONFLICT/);
  assert.equal(service.learningCases(ctx, { caseId: case2 })[0].status, 'PENDING');
});

test('开关默认关：停写新模式、已落盘模式读取不暴露（不得用于激活），历史无模式候选兼容', (t) => {
  const service = rig(t);
  const caseId = openCase(service, 'run-sw');
  const ev1 = seedEvidence(service, 'sw-a');
  const ev2 = seedEvidence(service, 'sw-b');
  const delivered = service.captureSafeAbstract(ctx, capturePayload(caseId), 'op-1', undefined, makePattern(caseId, [ev1, ev2]));
  assert.equal(delivered.status, 'DELIVERED');
  delete process.env.EXPERIENCE_PATTERN_V1;
  assert.equal(Object.hasOwn(service.readKnowledgeRevision(operator, {
    pluginId: 'p', knowledgeId: delivered.knowledgeId, revision: 1,
  }), 'pattern'), false, '关态不暴露模式（activation 读取 PATTERN_MISSING）');
  const case2 = openCase(service, 'run-sw2');
  assert.throws(() => service.captureSafeAbstract(ctx, capturePayload(case2), 'op-1', undefined, makePattern(case2, [ev1, ev2])), /EXPERIENCE_PATTERN_V1_DISABLED/);
  const legacy = service.captureSafeAbstract(ctx, capturePayload(case2), 'op-1');
  assert.equal(legacy.status, 'DELIVERED', '关态历史无模式候选仍可写');
  assert.equal(Object.hasOwn(service.readKnowledgeRevision(operator, {
    pluginId: 'p', knowledgeId: legacy.knowledgeId, revision: legacy.revision,
  }), 'pattern'), false);
});
