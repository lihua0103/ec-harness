import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  assertEvidenceBinding,
  bindAcceptanceEvidence,
  bindTrustedPatternEvidence,
  candidateEvidenceDigest,
  routeActivation,
} from './evidence-binder.mjs';

const SHA = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const SHA_C = 'c'.repeat(64);
const SCOPE = { orgId: 'org-1', regionId: 'region-1', projectId: 'proj-1', shared: false, sceneId: 'scene-1', roleScope: ['clinical.dm'] };

function fixtures(overrides = {}) {
  return {
    receipt: {
      schemaVersion: 'final-receipt/v1',
      receiptId: 'rcpt-1',
      state: 'ACTIVE',
      terminalState: 'COMPLETE',
      receiptType: 'final',
      eligibility: { state: 'ELIGIBLE' },
      artifact: { sha256: SHA },
    },
    evidence: {
      schemaVersion: 'decision-evidence/v1',
      evidenceId: 'ev-1',
      idempotencyKey: 'idem:ev-1',
      runId: 'run-qc',
      projectId: 'proj-1',
      scenarioId: 'scene-1',
      roleId: 'clinical.qc',
      target: { objectType: 'artifact', businessObjectId: 'k-1', version: 'v1', revision: 3, sha256: SHA },
      knowledgeRef: { entryId: 'k-1', revision: 2, contentDigest: SHA, scope: 'plugin' },
      decision: 'ADOPTED',
      reasonCode: 'APPLICABLE',
      rationale: '历史评审采纳记录',
      nextRoundCheck: { plannedRoundId: 'R2', criterionId: 'c1', status: 'PASSED' },
      usageEvents: [],
      observedAt: '2026-12-22T01:00:00.000Z',
      sourceEventId: 'event:ev-1',
      state: 'ACTIVE',
    },
    pattern: {
      schemaVersion: 'experience-pattern/v1',
      patternId: 'pat-1',
      revision: 2,
      scope: SCOPE,
      riskLevel: 'LOW',
      status: 'CANDIDATE',
      condition: { edc: 'edc-1' },
      evidenceRefs: [{ evidenceId: 'ev-1', digest: SHA }, { evidenceId: 'ev-2', digest: SHA_B }],
      counterexamples: ['完整日期才校验先后'],
      invalidWhen: ['标准变更'],
      conflictsWith: [],
      topic: 'date-partial',
    },
    corrections: [],
    ...overrides,
  };
}

test('EL-12 正向：证据齐备的 LOW 候选进入自动验证路径', () => {
  const bound = bindAcceptanceEvidence(fixtures());
  assert.equal(bound.ok, true);
  const route = routeActivation(fixtures());
  assert.equal(route.route, 'AUTO_VALIDATION');
  assert.equal(route.event, null);
});

test('EL-12 反向：缺回执/证据/反例/失效条件、拒绝或 PARTIAL 均不得进入验证或激活', () => {
  assert.equal(bindAcceptanceEvidence(fixtures({ receipt: null })).ok, false);
  assert.equal(bindAcceptanceEvidence(fixtures({ evidence: null })).ok, false);
  assert.equal(bindAcceptanceEvidence(fixtures({
    receipt: { ...fixtures().receipt, terminalState: 'PARTIAL' },
  })).ok, false);
  assert.equal(bindAcceptanceEvidence(fixtures({
    receipt: { ...fixtures().receipt, state: 'REVOKED' },
  })).ok, false);
  assert.equal(bindAcceptanceEvidence(fixtures({
    evidence: { ...fixtures().evidence, decision: 'REJECTED' },
  })).ok, false);
  assert.equal(bindAcceptanceEvidence(fixtures({
    evidence: { ...fixtures().evidence, nextRoundCheck: { status: 'PLANNED' } },
  })).ok, false);
  assert.equal(bindAcceptanceEvidence(fixtures({
    pattern: { ...fixtures().pattern, counterexamples: [] },
  })).ok, false);
  assert.equal(bindAcceptanceEvidence(fixtures({
    pattern: { ...fixtures().pattern, invalidWhen: [] },
  })).ok, false);
  assert.equal(bindAcceptanceEvidence(fixtures({
    pattern: { ...fixtures().pattern, evidenceRefs: [] },
  })).ok, false);
  assert.equal(bindAcceptanceEvidence(fixtures({
    corrections: [{ state: 'PENDING' }],
  })).ok, false);
  assert.equal(bindAcceptanceEvidence(fixtures({
    corrections: [{ state: 'CORRECTED', operator: 'op-1', operatorKind: 'model' }],
  })).ok, false);
  assert.equal(bindAcceptanceEvidence(fixtures({
    corrections: [{ state: 'CORRECTED' }],
  })).ok, false, '缺操作者的纠错不得默认放行');
  // 正向：真实 ClinicalCorrectionRecord 形状（state=CORRECTED + operator=actorId）
  const withRealCorrection = fixtures({ corrections: [{ state: 'CORRECTED', operator: 'op-1' }] });
  assert.equal(bindAcceptanceEvidence(withRealCorrection).ok, true);
  assert.equal(routeActivation(withRealCorrection).route, 'AUTO_VALIDATION');
  assert.equal(bindAcceptanceEvidence(fixtures({
    corrections: [{ state: 'CORRECTED', operator: 'op-1', operatorKind: 'operator' }],
  })).ok, true);
  // 非 artifact 目标同样必须带合法 sha256
  assert.equal(bindAcceptanceEvidence(fixtures({
    evidence: { ...fixtures().evidence, target: { objectType: 'field', revision: 1, businessObjectId: 'visit1.form1.a' } },
  })).ok, false);
  // 非 ADOPTED / 已撤回证据 / 缺 sha / revision 0 一律不得进入验收
  for (const decision of ['DEFERRED', 'NOT_USED', 'REJECTED']) {
    assert.equal(bindAcceptanceEvidence(fixtures({
      evidence: { ...fixtures().evidence, decision },
    })).ok, false);
  }
  assert.equal(bindAcceptanceEvidence(fixtures({
    evidence: { ...fixtures().evidence, state: 'RETRACTED' },
  })).ok, false);
  assert.equal(bindAcceptanceEvidence(fixtures({
    evidence: { ...fixtures().evidence, target: { objectType: 'artifact', revision: 2, businessObjectId: 'a1' } },
  })).ok, false);
  assert.equal(bindAcceptanceEvidence(fixtures({
    evidence: { ...fixtures().evidence, target: { objectType: 'artifact', revision: 0, sha256: 'a'.repeat(64), businessObjectId: 'a1' } },
  })).ok, false);
  assert.throws(() => routeActivation(fixtures({ receipt: null })), /ACCEPTANCE_EVIDENCE_INCOMPLETE/);
});

test('EL-12 ADR-0015：MEDIUM/HIGH 不自动激活，冲突保持候选，旧状态不可原地改写', () => {
  const medium = routeActivation(fixtures({ pattern: { ...fixtures().pattern, riskLevel: 'MEDIUM' } }));
  assert.equal(medium.route, 'MANUAL_REVIEW');
  assert.equal(medium.event, 'AUTO_VALIDATION_WITHHELD_RISK');
  const high = routeActivation(fixtures({ pattern: { ...fixtures().pattern, riskLevel: 'HIGH' } }));
  assert.equal(high.route, 'MANUAL_REVIEW');
  const conflict = routeActivation(fixtures({
    activePatterns: [{
      patternId: 'pat-old', revision: 1, status: 'ACTIVE', scope: SCOPE,
      condition: { edc: 'edc-1' }, conflictsWith: [],
    }],
  }));
  assert.equal(conflict.route, 'HOLD_CANDIDATE');
  assert.equal(conflict.event, 'KNOWLEDGE_CONFLICT_SUSPECTED');
  assert.throws(() => routeActivation(fixtures({
    pattern: { ...fixtures().pattern, status: 'ACTIVE' },
  })), /ACCEPTANCE_RECORD_IMMUTABLE/);
});

test('EL-12 证据绑定：模式引用编号与回执必须匹配', () => {
  const { pattern, evidence } = fixtures();
  assert.equal(assertEvidenceBinding({ pattern, evidence, digest: SHA }).ok, true);
  assert.throws(() => assertEvidenceBinding({
    pattern: { ...pattern, evidenceRefs: [{ evidenceId: 'ev-other', digest: SHA }, { evidenceId: 'ev-2', digest: SHA_B }] },
    evidence,
    digest: SHA,
  }), /ACCEPTANCE_EVIDENCE_MISMATCH/);
  assert.throws(() => assertEvidenceBinding({
    pattern,
    evidence,
    digest: SHA,
    boundRefs: new Map([['ev-1', SHA_C], ['ev-2', SHA_B]]),
  }), /ACCEPTANCE_EVIDENCE_MISMATCH/);
});

test('AP17c/AP17d：activePatterns 非数组容器拒绝，省略/空数组合法；缺失/null/矛盾/非 ACTIVE 状态一律显式拒绝不得静默跳过', () => {
  for (const bad of [null, {}, 'active', 1]) {
    assert.throws(() => routeActivation(fixtures({ activePatterns: bad })),
      (error) => error.code === 'ACTIVE_PATTERN_CONTAINER_INVALID');
  }
  assert.equal(routeActivation(fixtures({ activePatterns: undefined })).route, 'AUTO_VALIDATION');
  assert.equal(routeActivation(fixtures({ activePatterns: [] })).route, 'AUTO_VALIDATION');
  const ghost = { patternId: 'pat-ghost', revision: 1, scope: SCOPE, condition: { edc: 'edc-1' }, conflictsWith: [] };
  const stateInvalid = (activePatterns) => assert.throws(
    () => routeActivation(fixtures({ activePatterns })),
    (error) => error.code === 'ACTIVE_PATTERN_STATE_INVALID',
  );
  // ghost：无 state/status、state:undefined、null 均拒绝，不得静默跳过进入 AUTO。
  stateInvalid([ghost]);
  stateInvalid([{ ...ghost, state: undefined }]);
  stateInvalid([{ ...ghost, state: null }]);
  stateInvalid([{ ...ghost, status: null }]);
  // 矛盾/未知/非 ACTIVE 一律拒绝（不再过滤后 AUTO）。
  stateInvalid([{ ...ghost, state: 'ACTIVE', status: 'CANDIDATE' }]);
  stateInvalid([{ ...ghost, state: 'CANDIDATE', status: 'ACTIVE' }]);
  stateInvalid([{ ...ghost, state: 'active' }]);
  stateInvalid([{ ...ghost, state: 'CANDIDATE' }]);
  stateInvalid([{ ...ghost, status: 'UNKNOWN' }]);
  // 合法状态：自有 status ACTIVE / state ACTIVE / 两者均为 ACTIVE 保留判定（同题冲突 HOLD）。
  assert.equal(routeActivation(fixtures({ activePatterns: [{ ...ghost, status: 'ACTIVE' }] })).route, 'HOLD_CANDIDATE');
  assert.equal(routeActivation(fixtures({ activePatterns: [{ ...ghost, state: 'ACTIVE' }] })).route, 'HOLD_CANDIDATE');
  assert.equal(routeActivation(fixtures({ activePatterns: [{ ...ghost, state: 'ACTIVE', status: 'ACTIVE' }] })).route, 'HOLD_CANDIDATE');
  // 跨域合法 ACTIVE 条目仍不参与冲突。
  const cross = { ...ghost, patternId: 'pat-other', state: 'ACTIVE', scope: { ...SCOPE, projectId: 'proj-other' } };
  assert.equal(routeActivation(fixtures({ activePatterns: [cross] })).route, 'AUTO_VALIDATION');
});

test('AP17f/KENG02：五端口方法统一同步边界（throw/thenable/rejected→端口错误不泄密）；撤回仅严格 false/true 合法', async () => {
  const mkRec = (evidenceId) => ({ schemaVersion: 'decision-evidence/v1', evidenceId, idempotencyKey: `idem:${evidenceId}`, runId: 'run-qc', projectId: 'proj-1', scenarioId: 'scene-1', roleId: 'clinical.qc', target: { objectType: 'artifact', businessObjectId: 'k-1', version: 'v1', revision: 3, sha256: SHA }, knowledgeRef: { entryId: 'k-1', revision: 2, contentDigest: SHA, scope: 'plugin' }, decision: 'ADOPTED', reasonCode: 'APPLICABLE', rationale: 'r', nextRoundCheck: { plannedRoundId: 'R2', criterionId: 'c1', status: 'PASSED' }, usageEvents: [], observedAt: '2026-12-22T01:00:00.000Z', sourceEventId: `event:${evidenceId}`, state: 'ACTIVE' });
  const records = new Map([['ev-1', mkRec('ev-1')], ['ev-2', mkRec('ev-2')]]);
  const pattern = { ...fixtures().pattern, evidenceRefs: [...records].map(([evidenceId, rec]) => ({ evidenceId, digest: candidateEvidenceDigest(rec) })) };
  const basePort = () => ({ _records: records, decisionEvidenceGet(id) { return this._records.get(id) ?? null; }, decisionEvidenceRetracted() { return false; }, nextRoundReceiptsFor(id) { return [{ evidenceId: id, plannedRoundId: 'R2', criterionId: 'c1', outcome: 'IMPROVED', receiptId: `next:${id}`, observedAt: '2026-12-22T03:00:00.000Z' }]; }, knowledgeRevisionGet() { return { revision: 2, contentDigest: SHA, scope: 'plugin' }; }, evidenceReceiptLinkGet(id) { return { evidenceId: id, receiptId: 'rcpt-1' }; } });
  const bind = (overrides = {}) => bindTrustedPatternEvidence({ pattern, trustedPort: { ...basePort(), ...overrides }, candidateKnowledgeId: 'k-1', candidateRevision: 2, reviewRunId: 'run-qc', currentRoundId: 'R3', receiptId: 'rcpt-1', auditedRevision: 3, auditedSha: SHA });
  assert.deepEqual(bind().blockers, []); // 基线通过并验证 this 保留
  const expectError = (overrides, label) => {
    const verdict = bind(overrides);
    assert.equal(verdict.ok, false, label);
    assert.ok(verdict.blockers.includes('ACCEPTANCE_TRUSTED_PORT_ERROR'), label + ' ' + JSON.stringify(verdict.blockers));
    assert.equal(JSON.stringify(verdict).includes('secret-leak'), false, label);
  };
  let unhandled = 0;
  const onUnhandled = () => { unhandled += 1; };
  process.on('unhandledRejection', onUnhandled);
  try {
    for (const method of ['decisionEvidenceGet', 'decisionEvidenceRetracted', 'nextRoundReceiptsFor', 'knowledgeRevisionGet', 'evidenceReceiptLinkGet']) {
      expectError({ [method]: () => Promise.resolve(false) }, `${method}/resolve`);
      expectError({ [method]: () => Promise.reject(new Error('secret-leak')) }, `${method}/reject`);
      expectError({ [method]: () => { throw new Error('secret-leak'); } }, `${method}/throw`);
    }
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(unhandled, 0, '不得有未处理拒绝');
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
  const retracted = bind({ decisionEvidenceRetracted: () => true });
  assert.equal(retracted.ok, false);
  assert.ok(retracted.blockers.includes('DECISION_EVIDENCE_RETRACTED'));
  assert.equal(bind({ decisionEvidenceRetracted: () => false }).ok, true);
  for (const bad of [undefined, null, '', 0, 1, 'false', {}, []]) {
    expectError({ decisionEvidenceRetracted: () => bad }, `retracted/${JSON.stringify(bad)}`);
  }
});

test('AP17g/KENG02：共享域候选无冲突亦保守 HOLD_CANDIDATE（覆盖不足），普通不共享维持 AUTO', () => {
  const sharedPattern = { ...fixtures().pattern, scope: { ...SCOPE, shared: true } };
  const held = routeActivation(fixtures({ pattern: sharedPattern }));
  assert.equal(held.route, 'HOLD_CANDIDATE');
  assert.equal(held.event, 'SHARED_DOMAIN_COVERAGE_INCOMPLETE');
  assert.equal(held.reason, 'SHARED_DOMAIN_COVERAGE_INCOMPLETE');
  assert.equal(JSON.stringify(held).includes('proj-other'), false);
  assert.equal(routeActivation(fixtures()).route, 'AUTO_VALIDATION');
  // 已有同域显式冲突保留原更严冲突事件。
  const conflict = routeActivation(fixtures({
    pattern: sharedPattern,
    activePatterns: [{ patternId: 'pat-old', revision: 1, state: 'ACTIVE', scope: { ...SCOPE, shared: true }, condition: { edc: 'edc-1' }, conflictsWith: [] }],
  }));
  assert.equal(conflict.route, 'HOLD_CANDIDATE');
  assert.equal(conflict.event, 'KNOWLEDGE_CONFLICT_SUSPECTED');
});

test('AP17P2：次轮回执唯一六键/每决策一条/跨证据复用次轮ID与混用正式ID拒绝；多证据共享正式回执合法', () => {
  const mkRec = (evidenceId) => ({ schemaVersion: 'decision-evidence/v1', evidenceId, idempotencyKey: `idem:${evidenceId}`, runId: 'run-qc', projectId: 'proj-1', scenarioId: 'scene-1', roleId: 'clinical.qc', target: { objectType: 'artifact', businessObjectId: 'k-1', version: 'v1', revision: 3, sha256: SHA }, knowledgeRef: { entryId: 'k-1', revision: 2, contentDigest: SHA, scope: 'plugin' }, decision: 'ADOPTED', reasonCode: 'APPLICABLE', rationale: 'r', nextRoundCheck: { plannedRoundId: 'R2', criterionId: 'c1', status: 'PASSED' }, usageEvents: [], observedAt: '2026-12-22T01:00:00.000Z', sourceEventId: `event:${evidenceId}`, state: 'ACTIVE' });
  const records = new Map([['ev-1', mkRec('ev-1')], ['ev-2', mkRec('ev-2')]]);
  const pattern = { ...fixtures().pattern, evidenceRefs: [...records].map(([evidenceId, rec]) => ({ evidenceId, digest: candidateEvidenceDigest(rec) })) };
  const nextOf = (id, overrides = {}) => ({ evidenceId: id, plannedRoundId: 'R2', criterionId: 'c1', outcome: 'IMPROVED', receiptId: `next:${id}`, observedAt: '2026-12-22T03:00:00.000Z', ...overrides });
  const port = ({ receipts = {}, links = {} } = {}) => {
    const calls = [];
    return {
      calls,
      decisionEvidenceGet(id) { return records.get(id) ?? null; },
      decisionEvidenceRetracted() { return false; },
      nextRoundReceiptsFor(id) { calls.push(['next', arguments.length, id]); return Object.prototype.hasOwnProperty.call(receipts, id) ? receipts[id] : [nextOf(id)]; },
      knowledgeRevisionGet() { return { revision: 2, contentDigest: SHA, scope: 'plugin' }; },
      evidenceReceiptLinkGet(id) { calls.push(['link', arguments.length, id]); return Object.prototype.hasOwnProperty.call(links, id) ? links[id] : { evidenceId: id, receiptId: 'rcpt-1' }; },
    };
  };
  const bindWith = (p, overrides = {}) => bindTrustedPatternEvidence({ pattern, trustedPort: p, candidateKnowledgeId: 'k-1', candidateRevision: 2, reviewRunId: 'run-qc', currentRoundId: 'R3', receiptId: 'rcpt-1', auditedRevision: 3, auditedSha: SHA, ...overrides });
  // 正向：两个决策各自唯一一条次轮回执、正式回执 rcpt-1 被两条证据合法共享；端口仅单参独立读。
  const okPort = port();
  assert.deepEqual(bindWith(okPort).blockers, []);
  assert.deepEqual(okPort.calls, [['next', 1, 'ev-1'], ['link', 1, 'ev-1'], ['next', 1, 'ev-2'], ['link', 1, 'ev-2']]);
  // 多条/重复/混入他证据条目 → MISMATCH；缺失保留 MISSING。
  for (const [label, receipts] of [
    ['多条不同ID', [nextOf('ev-1'), nextOf('ev-1', { receiptId: 'next:ev-1-b' })]],
    ['两条同ID', [nextOf('ev-1'), nextOf('ev-1')]],
    ['混入他证据', [nextOf('ev-1'), nextOf('ev-2', { receiptId: 'next:ev-2-b' })]],
    ['多七键', [nextOf('ev-1', { reason: 'secret-leak' })]],
  ]) {
    const verdict = bindWith(port({ receipts: { 'ev-1': receipts } }));
    assert.equal(verdict.ok, false, label);
    assert.ok(verdict.blockers.includes('NEXT_ROUND_RECEIPT_MISMATCH'), label + ' ' + JSON.stringify(verdict.blockers));
    assert.equal(JSON.stringify(verdict).includes('secret-leak'), false, label + ' 不泄原值');
  }
  const { receiptId: _omitted, ...withoutReceiptId } = nextOf('ev-1');
  assert.ok(bindWith(port({ receipts: { 'ev-1': [withoutReceiptId] } })).blockers.includes('NEXT_ROUND_RECEIPT_MISMATCH'));
  assert.ok(bindWith(port({ receipts: { 'ev-1': [] } })).blockers.includes('NEXT_ROUND_RECEIPT_MISSING'));
  assert.ok(bindWith(port({ receipts: { 'ev-1': [nextOf('ev-1', { outcome: 'FAILED' })] } })).blockers.includes('NEXT_ROUND_NOT_IMPROVED'));
  // 跨证据复用次轮 receiptId（PK 唯一）→ MISMATCH。
  const reuse = bindWith(port({ receipts: { 'ev-1': [nextOf('ev-1', { receiptId: 'next:shared' })], 'ev-2': [nextOf('ev-2', { receiptId: 'next:shared' })] } }));
  assert.equal(reuse.ok, false);
  assert.ok(reuse.blockers.includes('NEXT_ROUND_RECEIPT_MISMATCH'));
  // 次轮ID混用本次正式ID（含 receiptId 参数缺省时按正式 link 回执ID）→ ACCEPTANCE_RECEIPT_BINDING_MISMATCH。
  const sameFormal = bindWith(port({ receipts: { 'ev-1': [nextOf('ev-1', { receiptId: 'rcpt-1' })] } }));
  assert.equal(sameFormal.ok, false);
  assert.ok(sameFormal.blockers.includes('ACCEPTANCE_RECEIPT_BINDING_MISMATCH'));
  const sameLink = bindWith(port({ receipts: { 'ev-1': [nextOf('ev-1', { receiptId: 'rcpt-1' })] } }), { receiptId: null });
  assert.ok(sameLink.blockers.includes('ACCEPTANCE_RECEIPT_BINDING_MISMATCH'));
});

test('AP17P4：无ID候选逐条按 knowledgeRef.entryId 核当前版；有ID双层约束保留', () => {
  const SHA_D = 'd'.repeat(64);
  const mkRec = (evidenceId, entryId = 'k-1', targetId = entryId) => ({
    schemaVersion: 'decision-evidence/v1', evidenceId, idempotencyKey: `idem:${evidenceId}`, runId: 'run-qc',
    projectId: 'proj-1', scenarioId: 'scene-1', roleId: 'clinical.qc',
    target: { objectType: 'artifact', businessObjectId: targetId, version: 'v1', revision: 3, sha256: SHA },
    knowledgeRef: { entryId, revision: 2, contentDigest: SHA, scope: 'plugin' },
    decision: 'ADOPTED', reasonCode: 'APPLICABLE', rationale: 'r',
    nextRoundCheck: { plannedRoundId: 'R2', criterionId: 'c1', status: 'PASSED' },
    usageEvents: [], observedAt: '2026-12-22T01:00:00.000Z', sourceEventId: `event:${evidenceId}`, state: 'ACTIVE',
  });
  const portOf = (records, overrides = {}) => {
    const derived = (entryId) => {
      const rec = [...records.values()].find((item) => item.knowledgeRef.entryId === entryId);
      return rec ? { revision: rec.knowledgeRef.revision, contentDigest: rec.knowledgeRef.contentDigest, scope: rec.knowledgeRef.scope } : undefined;
    };
    return {
      decisionEvidenceGet: (id) => records.get(id) ?? null,
      decisionEvidenceRetracted: () => false,
      nextRoundReceiptsFor: (id) => [{ evidenceId: id, plannedRoundId: 'R2', criterionId: 'c1', outcome: 'IMPROVED', receiptId: `next:${id}`, observedAt: '2026-12-22T03:00:00.000Z' }],
      knowledgeRevisionGet: (entryId) => derived(entryId),
      evidenceReceiptLinkGet: (id) => ({ evidenceId: id, receiptId: 'rcpt-1' }),
      ...overrides,
    };
  };
  const setup = (recs) => {
    const records = new Map(recs.map((rec) => [rec.evidenceId, rec]));
    const pattern = { ...fixtures().pattern, evidenceRefs: recs.map((rec) => ({ evidenceId: rec.evidenceId, digest: candidateEvidenceDigest(rec) })) };
    return { records, pattern };
  };
  const bind = ({ records, pattern }, { overrides = {}, ...candidate } = {}) => bindTrustedPatternEvidence({
    pattern, trustedPort: portOf(records, overrides), candidateKnowledgeId: null, candidateRevision: null,
    reviewRunId: 'run-qc', currentRoundId: 'R3', receiptId: 'rcpt-1', auditedRevision: 3, auditedSha: SHA, ...candidate,
  });
  const base = setup([mkRec('ev-1'), mkRec('ev-2')]);
  // 缺ID正：候选无 ID 亦按各决策 knowledgeRef 核当前版通过。
  assert.deepEqual(bind(base).blockers, []);
  // 旧版、摘要/域不符、当前知识缺证 → 沿用 DECISION_EVIDENCE_KNOWLEDGE_MISMATCH；端口异常 → ACCEPTANCE_TRUSTED_PORT_ERROR。
  for (const current of [
    { revision: 1, contentDigest: SHA, scope: 'plugin' },
    { revision: 2, contentDigest: SHA_D, scope: 'plugin' },
    { revision: 2, contentDigest: SHA, scope: 'shared' },
    undefined, null, {},
  ]) {
    const verdict = bind(base, { overrides: { knowledgeRevisionGet: () => current } });
    assert.ok(verdict.blockers.includes('DECISION_EVIDENCE_KNOWLEDGE_MISMATCH'), JSON.stringify(current));
  }
  const thrown = bind(base, { overrides: { knowledgeRevisionGet: () => { throw new Error('secret-leak'); } } });
  assert.ok(thrown.blockers.includes('ACCEPTANCE_TRUSTED_PORT_ERROR'));
  assert.equal(JSON.stringify(thrown).includes('secret-leak'), false);
  // 不同条目仅第二条当前版失配：第一条通过、第二条报不匹配且逐条调用各自 entryId。
  const cross = setup([mkRec('ev-1', 'k-1'), mkRec('ev-2', 'k-2')]);
  const seen = [];
  const crossVerdict = bind(cross, { overrides: { knowledgeRevisionGet: (entryId) => { seen.push(entryId); return entryId === 'k-1' ? { revision: 2, contentDigest: SHA, scope: 'plugin' } : { revision: 1, contentDigest: SHA, scope: 'plugin' }; } } });
  assert.deepEqual(seen, ['k-1', 'k-2']);
  assert.deepEqual(crossVerdict.blockers, ['DECISION_EVIDENCE_KNOWLEDGE_MISMATCH']);
  assert.equal(crossVerdict.primaryEvidence.evidenceId, 'ev-1');
  // 有ID保留双层冲突ID与修订约束：target.businessObjectId / knowledgeRef.entryId / candidateRevision 任一不符均 ACCEPTANCE_EVIDENCE_MISMATCH。
  assert.deepEqual(bind(base, { candidateKnowledgeId: 'k-1', candidateRevision: 2 }).blockers, []);
  assert.ok(bind(base, { candidateKnowledgeId: 'k-other', candidateRevision: 2 }).blockers.includes('ACCEPTANCE_EVIDENCE_MISMATCH'));
  assert.ok(bind(base, { candidateKnowledgeId: 'k-1', candidateRevision: 3 }).blockers.includes('ACCEPTANCE_EVIDENCE_MISMATCH'));
  const targetConflict = setup([mkRec('ev-1', 'k-1', 'k-other'), mkRec('ev-2', 'k-1', 'k-other')]);
  assert.ok(bind(targetConflict, { candidateKnowledgeId: 'k-1', candidateRevision: 2 }).blockers.includes('ACCEPTANCE_EVIDENCE_MISMATCH'));
});
