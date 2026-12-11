import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OrchestratorProposalError, parseProposal, validateProposal, suggestEvidenceAction,
  type OrchestratorProposal, type ProposalRejectionCode, type ProposalValidationContext,
  type EvidenceActionSuggestion,
} from '../src/orchestration/index.js';

const baseProposal = (overrides: Partial<OrchestratorProposal> = {}): OrchestratorProposal => ({
  kind: 'tool-selection',
  stepRef: 'step.vitals',
  expectedPlanRevision: 2,
  triggerObservationRef: 'observation.chart.v2',
  rationale: '体温字段来源明确，需用获准抽取工具核验数值',
  expectedObservation: '核验后的体温记录证据',
  evidenceRefs: ['observation.chart.v2'],
  target: { toolId: 'tool.chart-extract' },
  ...overrides,
});

const baseContext = (overrides: Partial<ProposalValidationContext> = {}): ProposalValidationContext => ({
  allowedTools: ['tool.chart-extract', 'tool.lab-retrieve'],
  consultableRoles: ['role.reviewer', 'clinical.dbd'],
  evidenceExists: (ref) => ref === 'observation.chart.v2',
  currentPlanRevision: 2,
  usage: { toolCalls: 1, consults: 0, tokensUsed: 4000 },
  caps: { maxToolCalls: 3, maxConsults: 2, maxTokens: 20_000 },
  ...overrides,
});

const rejectionCode = (verdict: ReturnType<typeof validateProposal>): ProposalRejectionCode | undefined =>
  verdict.accepted ? undefined : verdict.code;

// ---------- 验收场景：字段证据缺口 → 下一步动作 ----------

test('字段来源明确：给第一个获准抽取工具核验', () => {
  const suggestion = suggestEvidenceAction({
    fieldSource: 'explicit',
    extractionTools: ['tool.chart-extract', 'tool.lab-retrieve'],
    consultableRoles: [],
  });
  assert.deepEqual(suggestion, { action: 'verify-with-extraction-tool', toolId: 'tool.chart-extract' });
});

test('别名冲突：允许数据库设计师时给出核对依据加会诊', () => {
  const suggestion = suggestEvidenceAction({
    fieldSource: 'alias-conflict',
    extractionTools: ['tool.chart-extract'],
    consultableRoles: ['role.reviewer', 'clinical.dbd'],
  });
  assert.deepEqual(suggestion, { action: 'request-basis-or-consult', consultRoleId: 'clinical.dbd' });
});

test('别名冲突：无数据库设计师时只提出核对依据', () => {
  const suggestion = suggestEvidenceAction({
    fieldSource: 'alias-conflict',
    extractionTools: ['tool.chart-extract'],
    consultableRoles: ['role.reviewer'],
  });
  assert.deepEqual(suggestion, { action: 'request-basis-or-consult' });
});

test('来源未知：待补证，不给出任何工具或会诊', () => {
  const suggestion = suggestEvidenceAction({
    fieldSource: 'unknown',
    extractionTools: ['tool.chart-extract'],
    consultableRoles: ['clinical.dbd'],
  });
  assert.deepEqual(suggestion, { action: 'pending-evidence' });
});

test('字段来源明确但没有获准抽取工具：落待补证', () => {
  const suggestion = suggestEvidenceAction({
    fieldSource: 'explicit',
    extractionTools: [],
    consultableRoles: ['clinical.dbd'],
  });
  assert.deepEqual(suggestion, { action: 'pending-evidence' });
});

test('待补证建议不含工具或会诊字段', () => {
  const suggestion: EvidenceActionSuggestion = suggestEvidenceAction({
    fieldSource: 'unknown', extractionTools: [], consultableRoles: [],
  });
  assert.equal('toolId' in suggestion, false);
  assert.equal('consultRoleId' in suggestion, false);
});

// ---------- 建议结构：parseProposal ----------

test('解析三种合法建议', () => {
  assert.deepEqual(parseProposal(baseProposal()), baseProposal());
  assert.deepEqual(
    parseProposal({
      kind: 'knowledge-retrieval', stepRef: 'step.vitals', expectedPlanRevision: 2,
      triggerObservationRef: 'observation.chart.v2', rationale: '缺过敏史', expectedObservation: '过敏史检索结果',
      evidenceRefs: ['observation.chart.v2'], target: { retrievalQuery: '青霉素过敏史' },
    }),
    {
      kind: 'knowledge-retrieval', stepRef: 'step.vitals', expectedPlanRevision: 2,
      triggerObservationRef: 'observation.chart.v2', rationale: '缺过敏史', expectedObservation: '过敏史检索结果',
      evidenceRefs: ['observation.chart.v2'], target: { retrievalQuery: '青霉素过敏史' },
    },
  );
  assert.equal(parseProposal(baseProposal({ kind: 'consult', target: { consultRoleId: 'clinical.dbd' } })).kind, 'consult');
});

const assertInvalid = (value: unknown): void => {
  assert.throws(() => parseProposal(value), (error: unknown) => {
    return error instanceof OrchestratorProposalError && error.code === 'PROPOSAL_INVALID';
  });
};

test('kind 与 target 不对应：抛 PROPOSAL_INVALID', () => {
  assertInvalid({ ...baseProposal(), kind: 'tool-selection', target: { retrievalQuery: '体温' } });
  assertInvalid({ ...baseProposal(), target: { toolId: 'tool.chart-extract', consultRoleId: 'clinical.dbd' } });
});

test('缺理由或缺预期观察：抛 PROPOSAL_INVALID', () => {
  const { rationale: _rationale, ...noRationale } = baseProposal();
  const { expectedObservation: _expected, ...noObservation } = baseProposal();
  assertInvalid(noRationale);
  assertInvalid(noObservation);
});

test('未知键：抛 PROPOSAL_INVALID', () => {
  assertInvalid({ ...baseProposal(), guess: '凭感觉选工具' });
  assertInvalid({ ...baseProposal(), target: { toolId: 'tool.chart-extract', retrievalQuery: '体温' } });
});

test('空对象与非法修订号：抛 PROPOSAL_INVALID', () => {
  assertInvalid({});
  assertInvalid({ ...baseProposal(), expectedPlanRevision: 0 });
  assertInvalid({ ...baseProposal(), kind: 'summon' });
});

// ---------- 控制面校验：validateProposal ----------

test('全部合规：接受', () => {
  const verdict = validateProposal(baseProposal(), baseContext());
  assert.deepEqual(verdict, { accepted: true });
});

test('计划修订过期：PROPOSAL_PLAN_REVISION_STALE', () => {
  const verdict = validateProposal(baseProposal(), baseContext({ currentPlanRevision: 3 }));
  assert.equal(rejectionCode(verdict), 'PROPOSAL_PLAN_REVISION_STALE');
});

test('证据引用为空：PROPOSAL_EVIDENCE_MISSING（臆测不得替代操作）', () => {
  const verdict = validateProposal(baseProposal({ evidenceRefs: [] }), baseContext());
  assert.equal(rejectionCode(verdict), 'PROPOSAL_EVIDENCE_MISSING');
});

test('证据引用不存在：PROPOSAL_EVIDENCE_MISSING', () => {
  const verdict = validateProposal(
    baseProposal({ evidenceRefs: ['observation.chart.v2', 'observation.hallucinated'] }),
    baseContext(),
  );
  assert.equal(rejectionCode(verdict), 'PROPOSAL_EVIDENCE_MISSING');
});

test('工具不在授权范围：PROPOSAL_TOOL_OUT_OF_SCOPE', () => {
  const verdict = validateProposal(
    baseProposal({ target: { toolId: 'tool.full-chart-dump' } }),
    baseContext({ allowedTools: ['tool.chart-extract'] }),
  );
  assert.equal(rejectionCode(verdict), 'PROPOSAL_TOOL_OUT_OF_SCOPE');
});

test('会诊角色不允许：PROPOSAL_CONSULT_ROLE_NOT_ALLOWED', () => {
  const consult = baseProposal({ kind: 'consult', target: { consultRoleId: 'role.anyone' } });
  const verdict = validateProposal(consult, baseContext({ consultableRoles: ['clinical.dbd'] }));
  assert.equal(rejectionCode(verdict), 'PROPOSAL_CONSULT_ROLE_NOT_ALLOWED');
});

test('工具调用到场景上限：PROPOSAL_CAP_EXCEEDED', () => {
  const usage = { toolCalls: 3, consults: 0, tokensUsed: 1000 };
  const verdict = validateProposal(baseProposal(), baseContext({ usage, caps: { maxToolCalls: 3, maxConsults: 2, maxTokens: 20_000 } }));
  assert.equal(rejectionCode(verdict), 'PROPOSAL_CAP_EXCEEDED');
});

test('会诊次数到场景上限：PROPOSAL_CAP_EXCEEDED', () => {
  const usage = { toolCalls: 0, consults: 2, tokensUsed: 1000 };
  const consult = baseProposal({ kind: 'consult', target: { consultRoleId: 'clinical.dbd' } });
  const verdict = validateProposal(consult, baseContext({ usage, caps: { maxToolCalls: 3, maxConsults: 2, maxTokens: 20_000 } }));
  assert.equal(rejectionCode(verdict), 'PROPOSAL_CAP_EXCEEDED');
});

test('token 预算用尽：PROPOSAL_BUDGET_EXCEEDED', () => {
  const usage = { toolCalls: 0, consults: 0, tokensUsed: 20_000 };
  const verdict = validateProposal(baseProposal(), baseContext({ usage, caps: { maxToolCalls: 3, maxConsults: 2, maxTokens: 20_000 } }));
  assert.equal(rejectionCode(verdict), 'PROPOSAL_BUDGET_EXCEEDED');
});

test('次数未到上限但只剩一次额度：接受', () => {
  const usage = { toolCalls: 2, consults: 0, tokensUsed: 1000 };
  const verdict = validateProposal(baseProposal(), baseContext({ usage }));
  assert.deepEqual(verdict, { accepted: true });
});
