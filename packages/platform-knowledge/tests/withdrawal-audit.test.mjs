// EL-12 G8/G9 自检：真实撤回审计事实（knowledge_events）与重评路径（旧撤回事实 + 新修订权威
// 重验证回执）。真实 KnowledgeService 工厂 + 合成存储端口；不连 PG、不读真实库、不发外网；合成数据。
// 只读核对 verify-evidence.revocationBlockers 的实际消费（G9 后它委托 reEvaluationPathOf）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { KnowledgeService } from '../src/service.ts';
import {
  createWithdrawalAuditEventsFor,
  withdrawalAuditFactsOf,
  reEvaluationPathOf,
  REVOCATION_BLOCKERS,
  WITHDRAWAL_AUDIT_PAGE_LIMIT,
} from '../src/feedback/withdrawal-audit.ts';
import { revocationBlockers } from '../../../scripts/lib/learning-acceptance/verify-evidence.mjs';

const SHA = 'a'.repeat(64);
const WITHDRAWN_AT = '2026-12-22T00:01:00.000Z';
const RECEIPT_CREATED_AT = '2026-12-22T02:00:00.000Z';

// 真实验证回执 ReceiptRecord 形状（store.ts:306-317）：无 org/region/run，不能证明撤回归属。
const validationReceipt = (id, revision) => ({
  receiptDigest: `receipt-${revision}`, requestId: `req-${revision}`, pluginId: 'dm-dvp',
  knowledgeId: id, revision, executorId: 'exec-1', outcome: 'ACTIVATED',
  validationScope: 'CONTENT_CLAIMS', detail: {}, appliedAt: WITHDRAWN_AT,
});

// 真实审计事件行形状（audit-chain.event 写入 knowledge_events）：无 run/主体/回执标识。
const auditRow = (sequence, id, revision, operation, details = { reason: 'REVIEW_REVOKED', code: 'SAFETY' }) => ({
  sequence, id, revision, operation, details, createdAt: WITHDRAWN_AT,
});

// 真实 FinalReceipt v1 形状（final-receipt.ts）+ AP9C 审定绑定（verify-evidence.mjs:165-174）。
const freshFormalInput = (overrides = {}) => ({
  mode: 'authoritative',
  receiptId: 'rcpt-new',
  revision: 2,
  auditedRevision: 2,
  serialRevision: 2,
  parentReceiptId: 'rcpt-parent',
  sha256: SHA,
  auditedSha256: SHA,
  verifiedArtifact: { sha256: SHA, artifactId: 'artifact-1', revision: 2 },
  receipt: {
    schemaVersion: 'final-receipt/v1',
    receiptId: 'rcpt-new',
    state: 'ACTIVE',
    terminalState: 'COMPLETE',
    receiptType: 'final',
    revision: 2,
    artifactId: 'artifact-1',
    parentReceiptId: 'rcpt-parent',
    identity: { tenantId: 't-1', projectId: 'proj-1', artifactId: 'artifact-1', revision: 2 },
    scope: { orgId: 'org-1', regionId: 'region-1', projectId: 'proj-1', sceneId: 'scene-1', formationVersion: 'v1' },
    eligibility: { state: 'ELIGIBLE' },
    artifact: { sha256: SHA, path: '4-DVP/final.xlsx' },
    createdAt: RECEIPT_CREATED_AT,
  },
  ...overrides,
});

const candidateContent = (overrides = {}) => ({
  knowledgeId: 'knw-1',
  revision: 2,
  state: 'CANDIDATE',
  pattern: { scope: { orgId: 'org-1', regionId: 'region-1', projectId: 'proj-1' } },
  ...overrides,
});

const realWithdrawal = (overrides = {}) => ({
  knowledgeId: 'knw-1', revision: 1, state: 'REVOKED', auditSequence: 5, withdrawnAt: WITHDRAWN_AT, ...overrides,
});

/** 合成端口：120 条事件分两页（100 + 20），rev1/rev2 撤回事件位于第一页尾与第二页。 */
const makeAuditStore = ({ drift = false, missingRecent = false } = {}) => {
  const calls = { recentEvents: [], receiptsFor: 0 };
  const rows = [];
  for (let sequence = 1; sequence <= 120; sequence += 1) {
    const revision = sequence <= 20 ? 1 : (sequence <= 60 ? 2 : 3);
    const operation = sequence === 1 ? 'REVOKED' : (sequence === 21 ? 'SUPERSEDED' : 'CANDIDATE_CAPTURED');
    const details = sequence === 1 ? { reason: 'REVIEW_REVOKED', code: 'SAFETY' }
      : (sequence === 21 ? { replacementKnowledgeId: 'knw-2', replacementRevision: 1 } : { reason: 'captured' });
    rows.push(auditRow(sequence, 'knw-1', revision, operation, details));
  }
  const ordered = rows.sort((a, b) => b.sequence - a.sequence);
  const states = { 1: 'REVOKED', 2: 'SUPERSEDED', 3: 'ACTIVE' };
  const store = {
    get: (id, revision) => {
      if (revision === undefined) return { knowledgeId: id, revision: 3, state: 'ACTIVE' };
      return states[revision] !== undefined ? { knowledgeId: id, revision, state: states[revision] } : undefined;
    },
    receiptsFor: () => {
      calls.receiptsFor += 1;
      return [validationReceipt('knw-1', 1)];
    },
    experiencePatternList: () => [
      { schemaVersion: 'experience-pattern/v1', patternId: 'pat-active', revision: 1, status: 'ACTIVE',
        scope: { orgId: 'acme', regionId: 'eu', projectId: 'p1', shared: false, sceneId: 'scene-1', roleScope: ['dm'] },
        condition: { edc: 'Rave' }, conflictsWith: [] },
      { schemaVersion: 'experience-pattern/v1', patternId: 'pat-other', revision: 1, status: 'ACTIVE',
        scope: { orgId: 'other', regionId: 'eu', projectId: 'p1', shared: false, sceneId: 'scene-1', roleScope: ['dm'] },
        condition: { edc: 'Rave' }, conflictsWith: [] },
    ],
  };
  if (!missingRecent) {
    store.recentEvents = (id, offset, limit, namespace) => {
      calls.recentEvents.push({ id, offset, limit, namespace });
      if (drift && offset > 0) return [auditRow(50, id, 2, 'CANDIDATE_CAPTURED', { reason: 'drift' })];
      return ordered.slice(offset, offset + limit);
    };
  }
  return { store, calls };
};

const makeService = (store) => {
  const service = new KnowledgeService(store);
  service.setRunBindingResolver((runId) => (runId === 'run-1' ? { context: { orgId: 'acme', region: 'eu', projectId: 'p1' } } : undefined));
  return service;
};

test('G9：真实服务 + 合成端口——每请求一次一致读取，多修订复用同一审计快照；不读 receiptsFor', () => {
  const { store, calls } = makeAuditStore();
  const service = makeService(store);
  const result = service.learningActivationContext({ knowledgeId: 'knw-1', runId: 'run-1', orgId: 'acme', region: 'eu' });
  // rev1 撤回事件（第 2 页）与 rev2 SUPERSEDED 事件（第 1 页）均为真实旧撤回事实：带审计序号与时刻，无 receiptId。
  assert.deepEqual(result.revokedHistory, [
    { knowledgeId: 'knw-1', revision: 1, state: 'REVOKED', auditSequence: 1, withdrawnAt: WITHDRAWN_AT },
    { knowledgeId: 'knw-1', revision: 2, state: 'SUPERSEDED', auditSequence: 21, withdrawnAt: WITHDRAWN_AT },
  ]);
  assert.equal(calls.receiptsFor, 0, '验证回执 ReceiptRecord 不得被当撤回证据读取');
  // 两个被撤回修订共用一次完整分页读取（120 条 = 2 页），不按每次撤回重复全表 OFFSET。
  assert.equal(calls.recentEvents.length, 2);
  assert.equal(calls.recentEvents[0].limit, WITHDRAWAL_AUDIT_PAGE_LIMIT);
  assert.deepEqual(calls.recentEvents[0].namespace, { orgId: 'acme', region: 'eu' });
  // 第二次请求重新读取（不共享跨请求缓存）。
  service.learningActivationContext({ knowledgeId: 'knw-1', runId: 'run-1', orgId: 'acme', region: 'eu' });
  assert.equal(calls.recentEvents.length, 4);
});

test('G9：审计事件 details 自报回执/主体/run 是自证——只取 auditSequence/withdrawnAt，绝不产生 receiptId', () => {
  const { store } = makeAuditStore();
  // 在 rev1 的 REVOKED 事件里塞自报 receiptDigest/runId/orgId：仍只能作为撤回事实，不得成为 receiptId。
  store.get = (id, revision) => {
    if (revision === undefined) return { knowledgeId: id, revision: 2, state: 'ACTIVE' };
    if (revision === 1) return { knowledgeId: id, revision: 1, state: 'REVOKED' };
    return { knowledgeId: id, revision, state: 'ACTIVE' };
  };
  store.recentEvents = (id, offset, limit) => {
    const rows = [
      auditRow(3, 'knw-1', 2, 'ACTIVE', { reason: 'active' }),
      auditRow(2, 'knw-1', 1, 'REVOKED', {
        orgId: 'acme', region: 'eu', runId: 'run-1', receiptDigest: 'rcpt-self-attested', reason: 'REVIEW_REVOKED',
      }),
      auditRow(1, 'knw-1', 1, 'REVOKED', { reason: 'older' }),
    ];
    return rows.slice(offset, offset + limit);
  };
  const result = makeService(store).learningActivationContext({ knowledgeId: 'knw-1', runId: 'run-1', orgId: 'acme', region: 'eu' });
  assert.deepEqual(result.revokedHistory, [
    { knowledgeId: 'knw-1', revision: 1, state: 'REVOKED', auditSequence: 2, withdrawnAt: WITHDRAWN_AT },
  ]);
  assert.equal(Object.hasOwn(result.revokedHistory[0], 'receiptId'), false);
});

test('G9：端口缺失/读不完整/形状不可证实一律失败关闭，绝不把部分 recent 当完整', () => {
  assert.throws(() => createWithdrawalAuditEventsFor(undefined), /ACTIVATION_CONTEXT_UNAVAILABLE/);
  assert.throws(() => createWithdrawalAuditEventsFor({}), /ACTIVATION_CONTEXT_UNAVAILABLE/);
  assert.throws(
    () => makeService(makeAuditStore({ missingRecent: true }).store).learningActivationContext({ knowledgeId: 'knw-1', runId: 'run-1', orgId: 'acme', region: 'eu' }),
    /ACTIVATION_CONTEXT_UNAVAILABLE/,
  );
  assert.throws(
    () => makeService(makeAuditStore({ drift: true }).store).learningActivationContext({ knowledgeId: 'knw-1', runId: 'run-1', orgId: 'acme', region: 'eu' }),
    /ACTIVATION_CONTEXT_UNAVAILABLE/,
  );
  for (const bad of [
    () => null,
    () => [auditRow(1, 'knw-1', 1, 'REVOKED'), { sequence: 'bad', id: 'knw-1', revision: 1, operation: 'REVOKED', details: {}, createdAt: 'x' }],
    () => [auditRow(1, 'knw-other', 1, 'REVOKED')],
  ]) {
    assert.throws(() => createWithdrawalAuditEventsFor({ recentEvents: bad })('knw-1', 1, { orgId: 'acme', region: 'eu' }), /ACTIVATION_CONTEXT_UNAVAILABLE/);
  }
  const { store, calls } = makeAuditStore();
  createWithdrawalAuditEventsFor(store)('knw-1', 1, { orgId: 'acme', region: '' });
  assert.deepEqual(calls.recentEvents[0].namespace, { orgId: 'acme', region: '' });
});

test('G9：真实撤回审计事实名实相符——审计序号/时刻标识，忽略 details 回执类自报字段', () => {
  const facts = withdrawalAuditFactsOf([
    auditRow(10, 'knw-1', 1, 'REVOKED', { reason: 'REVIEW_REVOKED', code: 'SAFETY', receiptDigest: 'rcpt-self', runId: 'r-x' }),
    auditRow(9, 'knw-1', 1, 'SUPERSEDED', { replacementKnowledgeId: 'knw-2', replacementRevision: 1 }),
    auditRow(8, 'knw-1', 1, 'ACTIVE', { reason: 'not-withdrawal' }),
    auditRow(7, 'knw-1', 2, 'REVOKED', { reason: 'other-revision' }),
    auditRow(6, 'knw-other', 1, 'REVOKED', { reason: 'other-knowledge' }),
    { sequence: 'bad', id: 'knw-1', revision: 1, operation: 'REVOKED' },
  ], { knowledgeId: 'knw-1', revision: 1 });
  assert.deepEqual(facts, [
    { knowledgeId: 'knw-1', revision: 1, state: 'REVOKED', auditSequence: 10, recordedAt: WITHDRAWN_AT, reason: 'REVIEW_REVOKED', code: 'SAFETY' },
    { knowledgeId: 'knw-1', revision: 1, state: 'SUPERSEDED', auditSequence: 9, recordedAt: WITHDRAWN_AT, replacementKnowledgeId: 'knw-2', replacementRevision: 1 },
  ]);
  for (const fact of facts) assert.equal(Object.hasOwn(fact, 'receiptId'), false);
  assert.throws(() => withdrawalAuditFactsOf(null, { knowledgeId: 'knw-1', revision: 1 }), /ACTIVATION_CONTEXT_UNAVAILABLE/);
});

test('G9：重评路径正向——真实旧撤回事实 + 新修订权威重验证回执，事实与证据分账', () => {
  const decision = reEvaluationPathOf({
    candidateKnowledgeId: 'knw-1',
    candidateRevision: 2,
    candidateContent: candidateContent(),
    revokedHistory: [realWithdrawal()],
    formalInput: freshFormalInput(),
  });
  assert.equal(decision.ok, true);
  assert.equal(decision.path, 'REEVALUATION_WITH_REVERIFICATION');
  assert.deepEqual(decision.blockers, []);
  assert.deepEqual(decision.withdrawalHistory, [
    { knowledgeId: 'knw-1', revision: 1, state: 'REVOKED', auditSequence: 5, withdrawnAt: WITHDRAWN_AT },
  ]);
  assert.deepEqual(decision.reVerification, {
    kind: 're-verification', mode: 'authoritative', receiptId: 'rcpt-new', revision: 2,
    auditedRevision: 2, serialRevision: 2, sha256: SHA, issuedAt: RECEIPT_CREATED_AT,
  });
  const fresh = reEvaluationPathOf({ candidateKnowledgeId: 'knw-1', candidateRevision: 2, candidateContent: candidateContent(), revokedHistory: [] });
  assert.deepEqual(fresh, { ok: true, path: 'FRESH_CANDIDATE', blockers: [], withdrawalHistory: [], reVerification: null });
});

test('G9：重评反例——缺源/自证/同版/错版/错作用域/先后颠倒/再撤回/回执撤回一律拒', () => {
  const base = {
    candidateKnowledgeId: 'knw-1', candidateRevision: 2,
    candidateContent: candidateContent(), revokedHistory: [realWithdrawal()], formalInput: freshFormalInput(),
  };
  const cases = [
    ['旧记录仅有 receiptId（借验证回执作撤回/自证）', { revokedHistory: [{ knowledgeId: 'knw-1', revision: 1, state: 'REVOKED', receiptId: 'rcpt-old' }] }, REVOCATION_BLOCKERS.withdrawalFactMissing],
    ['缺 withdrawnAt（缺源）', { revokedHistory: [{ ...realWithdrawal(), withdrawnAt: undefined }] }, REVOCATION_BLOCKERS.withdrawalFactMissing],
    ['缺 formalInput', { formalInput: null }, REVOCATION_BLOCKERS.formalInputMissing],
    ['formalInput 非权威口径', { formalInput: { ...freshFormalInput(), mode: 'legacy' } }, REVOCATION_BLOCKERS.formalInputMissing],
    ['缺 receipt 源', { formalInput: { ...freshFormalInput(), receipt: null } }, REVOCATION_BLOCKERS.receiptSourceMissing],
    ['receiptId 与 receipt 不一致（自证）', { formalInput: { ...freshFormalInput(), receiptId: 'rcpt-other' } }, REVOCATION_BLOCKERS.receiptMismatch],
    ['三轴混用旧版式（formalInput.revision 与审定 R 不一致）', { formalInput: { ...freshFormalInput(), revision: 1, receipt: { ...freshFormalInput().receipt, revision: 1, identity: { tenantId: 't-1', projectId: 'proj-1', artifactId: 'artifact-1', revision: 1 } } } }, REVOCATION_BLOCKERS.versionMismatch],
    ['错版（回执是另一修订）', { formalInput: { ...freshFormalInput(), revision: 3, receipt: { ...freshFormalInput().receipt, revision: 3 } } }, REVOCATION_BLOCKERS.versionMismatch],
    ['错版（receipt.identity.revision 不一致）', { formalInput: { ...freshFormalInput(), receipt: { ...freshFormalInput().receipt, identity: { tenantId: 't-1', projectId: 'proj-1', artifactId: 'artifact-1', revision: 1 } } } }, REVOCATION_BLOCKERS.versionMismatch],
    ['错版（摘要不一致）', { formalInput: { ...freshFormalInput(), sha256: 'b'.repeat(64) } }, REVOCATION_BLOCKERS.digestMismatch],
    ['缺摘要源', { formalInput: { ...freshFormalInput(), receipt: { ...freshFormalInput().receipt, artifact: {} } } }, REVOCATION_BLOCKERS.digestMissing],
    ['缺作用域源', { formalInput: { ...freshFormalInput(), receipt: { ...freshFormalInput().receipt, scope: null } } }, REVOCATION_BLOCKERS.scopeMissing],
    ['作用域不符（orgId）', { formalInput: { ...freshFormalInput(), receipt: { ...freshFormalInput().receipt, scope: { orgId: 'org-other', regionId: 'region-1', projectId: 'proj-1', sceneId: 's', formationVersion: 'v1' } } } }, REVOCATION_BLOCKERS.scopeMismatch],
    ['先后颠倒（回执早于撤回）', { formalInput: { ...freshFormalInput(), receipt: { ...freshFormalInput().receipt, createdAt: '2026-12-22T00:00:00.000Z' } } }, REVOCATION_BLOCKERS.orderInvalid],
    ['缺回执时刻源', { formalInput: { ...freshFormalInput(), receipt: { ...freshFormalInput().receipt, createdAt: undefined } } }, REVOCATION_BLOCKERS.receiptSourceMissing],
    ['回执已撤回（再撤回）', { formalInput: { ...freshFormalInput(), receipt: { ...freshFormalInput().receipt, state: 'REVOKED' } } }, REVOCATION_BLOCKERS.receiptNotActive],
    ['候选修订本身被撤回（再撤回/版本不复用）', { revokedHistory: [realWithdrawal({ revision: 2 })], formalInput: freshFormalInput({ revision: 2 }) }, REVOCATION_BLOCKERS.recordRevoked],
    ['候选当前已撤回', { candidateContent: candidateContent({ state: 'REVOKED' }) }, REVOCATION_BLOCKERS.recordRevoked],
    ['同知识不符', { candidateContent: candidateContent({ knowledgeId: 'knw-other' }) }, REVOCATION_BLOCKERS.knowledgeMismatch],
  ];
  for (const [label, patch, expected] of cases) {
    const decision = reEvaluationPathOf({ ...base, ...patch });
    assert.equal(decision.ok, false, label);
    assert.ok(decision.blockers.includes(expected), `${label} 期望 ${expected}，实际 ${decision.blockers}`);
  }
});

test('G9：核历史召回实际消费——verify-evidence.revocationBlockers 委托 reEvaluationPathOf 按真实撤回事实判定', () => {
  const candidate = { knowledgeId: 'knw-1', revision: 2, state: 'CANDIDATE', pattern: { scope: { orgId: 'org-1', regionId: 'region-1', projectId: 'proj-1' } } };
  // 真实旧撤回事实（auditSequence+withdrawnAt）+ 新修订权威重验证回执 → 放行重评。
  assert.deepEqual(revocationBlockers({
    candidateContent: candidate, revision: 2, revokedHistory: [realWithdrawal()], formalInput: freshFormalInput(),
  }), []);
  // 旧口径的 receiptId 记录（无真实审计事实）：不再被当撤回证据接受（缺源拒绝）。
  const legacy = revocationBlockers({
    candidateContent: candidate, revision: 2,
    revokedHistory: [{ knowledgeId: 'knw-1', revision: 1, state: 'REVOKED', receiptId: 'rcpt-old' }],
    formalInput: freshFormalInput(),
  });
  assert.ok(legacy.includes(REVOCATION_BLOCKERS.withdrawalFactMissing));
  // 同版/再撤回仍拒。
  assert.ok(revocationBlockers({
    candidateContent: candidate, revision: 2, revokedHistory: [realWithdrawal({ revision: 2 })], formalInput: freshFormalInput(),
  }).includes('ACCEPTANCE_RECORD_REVOKED'));
  assert.ok(revocationBlockers({
    candidateContent: candidate, revision: 2, revokedHistory: [realWithdrawal()], formalInput: null,
  }).includes(REVOCATION_BLOCKERS.formalInputMissing));
});
