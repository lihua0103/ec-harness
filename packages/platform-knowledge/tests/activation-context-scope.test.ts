// AP15/KENG03：服务端 buildActivationContext 投影官方 PatternScope 必要字段，
// 经真实客户端 parseActivationContext 非空契约校验；非法作用域 fail-closed，跨域不外泄。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ACTIVATION_CONTEXT_UNAVAILABLE, buildActivationContext } from '../src/feedback/activation-context.js';
import { KnowledgeService } from '../src/service.js';
import { parseActivationContext } from '../../../scripts/lib/learning-acceptance/authority-context.mjs';

const VALID_SCOPE = { orgId: 'org-1', regionId: 'region-1', projectId: 'proj-1', shared: false, sceneId: 'scene-1', roleScope: ['clinical.dm'] };
const INPUT = { knowledgeId: 'k-1', runId: 'run-qc', orgId: 'org-1', region: 'region-1', projectId: 'proj-1' };

function portWith(patterns: unknown[]) {
  return {
    get: (id: string, revision?: number) => (revision === undefined
      ? { knowledgeId: id, revision: 2 }
      : { knowledgeId: id, revision, state: 'ACTIVE' }),
    experiencePatternList: () => patterns,
  };
}

function activeRow(overrides: Record<string, unknown> = {}) {
  return {
    patternId: 'pat-live',
    revision: 2,
    state: 'ACTIVE',
    scope: VALID_SCOPE,
    condition: { edc: 'edc-1' },
    conflictsWith: [{ patternId: 'pat-prev', revision: 1 }],
    ...overrides,
  };
}

test('AP15/KENG03：真实 buildActivationContext → parseActivationContext 非空契约输出完整 scope/revision/冲突字段', () => {
  const context = buildActivationContext(portWith([activeRow()]), INPUT);
  assert.equal(context.activePatterns.length, 1);
  const parsed = parseActivationContext(context, { knowledgeId: 'k-1', runId: 'run-qc' });
  assert.equal(parsed.activePatterns.length, 1);
  assert.deepEqual(parsed.activePatterns[0], {
    patternId: 'pat-live',
    revision: 2,
    state: 'ACTIVE',
    scope: VALID_SCOPE,
    condition: { edc: 'edc-1' },
    conflictsWith: [{ patternId: 'pat-prev', revision: 1 }],
  });
  // 仅白名单字段投影，不扩散原始记录里未授权/多余字段。
  const raw = activeRow({ why: '敏感说明', operator: 'someone', evidenceRefs: [{ evidenceId: 'e-1', digest: 'a'.repeat(64) }] });
  const projected = buildActivationContext(portWith([raw]), INPUT);
  const entry = projected.activePatterns[0] as unknown as Record<string, unknown>;
  assert.deepEqual(Object.keys(entry).sort(), ['condition', 'conflictsWith', 'patternId', 'revision', 'scope', 'state']);
  assert.equal(JSON.stringify(projected).includes('敏感说明'), false);
});

test('AP15/KENG03：作用域非法（缺/非法 scope、缺 shared、空 roleScope、非法 token）fail-closed 拒绝不静默跳过', () => {
  const badRows: unknown[] = [
    activeRow({ scope: undefined }),
    activeRow({ scope: { ...VALID_SCOPE, shared: undefined } }),
    activeRow({ scope: { ...VALID_SCOPE, shared: 'no' } }),
    activeRow({ scope: { ...VALID_SCOPE, roleScope: [] } }),
    activeRow({ scope: { ...VALID_SCOPE, orgId: ' org-1' } }),
    activeRow({ scope: { ...VALID_SCOPE, sceneId: undefined } }),
    activeRow({ revision: undefined }),
    activeRow({ revision: 0 }),
    activeRow({ condition: undefined }),
    activeRow({ conflictsWith: undefined }),
  ];
  for (const row of badRows) {
    assert.throws(
      () => buildActivationContext(portWith([row]), INPUT),
      (error: unknown) => (error as Error).message === ACTIVATION_CONTEXT_UNAVAILABLE,
      JSON.stringify(row),
    );
  }
});

test('AP15/KENG03：跨域条目（他项目/他租户）不纳入且不外泄；本域条目正常投影', () => {
  const foreign = [
    activeRow({ patternId: 'pat-foreign-proj', scope: { ...VALID_SCOPE, projectId: 'proj-other' } }),
    activeRow({ patternId: 'pat-foreign-org', scope: { ...VALID_SCOPE, orgId: 'org-other' } }),
    activeRow({ patternId: 'pat-foreign-region', scope: { ...VALID_SCOPE, regionId: 'region-other' } }),
  ];
  const onlyForeign = buildActivationContext(portWith(foreign), INPUT);
  assert.equal(onlyForeign.activePatterns.length, 0);
  const serialized = JSON.stringify(onlyForeign);
  assert.equal(serialized.includes('pat-foreign'), false);
  assert.equal(serialized.includes('proj-other'), false);
  const mixed = buildActivationContext(portWith([...foreign, activeRow()]), INPUT);
  assert.equal(mixed.activePatterns.length, 1);
  const parsed = parseActivationContext(mixed, { knowledgeId: 'k-1', runId: 'run-qc' });
  assert.equal((parsed.activePatterns[0] as { patternId: string }).patternId, 'pat-live');
});

import { routeActivation } from '../../../scripts/lib/learning-acceptance/evidence-binder.mjs';

const PK_SHA = 'a'.repeat(64);
function candidatePatternOf(conflictsWith: unknown[] = []) {
  return {
    schemaVersion: 'experience-pattern/v1',
    patternId: 'pat-cand',
    revision: 2,
    sourceCaseIds: ['case-1'],
    scope: VALID_SCOPE,
    riskLevel: 'LOW',
    condition: { edc: 'edc-1' },
    why: 'why-1',
    how: 'how-1',
    counterexamples: ['反例-1'],
    invalidWhen: ['失效条件-1'],
    validFrom: '2026-12-01T00:00:00Z',
    expiresAt: '2027-12-01T00:00:00Z',
    evidenceRefs: [{ evidenceId: 'ev-1', digest: PK_SHA }, { evidenceId: 'ev-2', digest: 'b'.repeat(64) }],
    conflictsWith,
    correctionMapping: { field: 'field-1', from: 'a', to: 'b', reasonCode: 'APPLICABLE', evidenceRef: 'ev-1' },
    validationStrategy: 'suite-default',
    limitations: ['limitation-1'],
    syntheticCases: [{ input: 'in-1', expected: 'out-1' }],
    status: 'CANDIDATE',
  };
}
const ROUTE_RECEIPT = {
  schemaVersion: 'final-receipt/v1', state: 'ACTIVE', terminalState: 'COMPLETE', receiptType: 'final',
  receiptId: 'rcpt-1', eligibility: { state: 'ELIGIBLE' }, artifact: { sha256: PK_SHA },
};
const ROUTE_EVIDENCE = {
  schemaVersion: 'decision-evidence/v1', evidenceId: 'ev-1', idempotencyKey: 'idem:ev-1', runId: 'run-qc',
  projectId: 'proj-1', scenarioId: 'scene-1', roleId: 'clinical.qc',
  target: { objectType: 'artifact', businessObjectId: 'k-1', version: 'v1', revision: 3, sha256: PK_SHA },
  knowledgeRef: { entryId: 'k-1', revision: 2, contentDigest: PK_SHA, scope: 'plugin' },
  decision: 'ADOPTED', reasonCode: 'APPLICABLE', rationale: '采纳记录',
  nextRoundCheck: { plannedRoundId: 'next-round:r2', criterionId: 'criterion-1', status: 'PASSED' },
  usageEvents: [], observedAt: '2026-12-22T01:00:00.000Z', sourceEventId: 'evt:ev-1', state: 'ACTIVE',
};
function routeWith(patterns: unknown[], candidate = candidatePatternOf()) {
  const context = buildActivationContext(portWith(patterns), INPUT);
  const parsed = parseActivationContext(context, { knowledgeId: 'k-1', runId: 'run-qc' });
  return routeActivation({ receipt: ROUTE_RECEIPT, evidence: ROUTE_EVIDENCE, pattern: candidate, activePatterns: parsed.activePatterns });
}

test('AP16/CR01：真实服务→客户端→路由 ACTIVE 侧反向显式冲突 HOLD；正向冲突 HOLD；同 id 异版；跨域不泄露', () => {
  // ACTIVE 侧反向声明（候选 conflictsWith 为空，服务端投影 ACTIVE 的 conflictsWith）→ HOLD。
  const reverse = routeWith([activeRow({ conflictsWith: [{ patternId: 'pat-cand', revision: 2 }] })]);
  assert.equal(reverse.route, 'HOLD_CANDIDATE');
  assert.equal(reverse.event, 'KNOWLEDGE_CONFLICT_SUSPECTED');
  assert.deepEqual(reverse.conflicts, ['pat-live']);
  // 正向：候选侧显式冲突 → HOLD。
  const forward = routeWith([activeRow({ conflictsWith: [] })], candidatePatternOf([{ patternId: 'pat-live', revision: 2 }]));
  assert.equal(forward.route, 'HOLD_CANDIDATE');
  assert.deepEqual(forward.conflicts, ['pat-live']);
  // 同 id 不同 revision：ACTIVE(rev1) 引用候选 rev2 → 不被同记录跳过，显式冲突 HOLD。
  const sameIdOtherRev = routeWith([activeRow({ patternId: 'pat-cand', revision: 1, conflictsWith: [{ patternId: 'pat-cand', revision: 2 }] })]);
  assert.equal(sameIdOtherRev.route, 'HOLD_CANDIDATE');
  assert.deepEqual(sameIdOtherRev.conflicts, ['pat-cand']);
  // 同 id 异版且引用异版、条件不交叠 → 不误判，AUTO。
  const noMatch = routeWith([activeRow({ patternId: 'pat-cand', revision: 1, condition: { edc: 'edc-other' }, conflictsWith: [{ patternId: 'pat-cand', revision: 3 }] })]);
  assert.equal(noMatch.route, 'AUTO_VALIDATION');
  // 跨项目 ACTIVE 条目不得泄露/参与冲突；本域条目正常判定。
  const cross = routeWith([activeRow({ patternId: 'pat-foreign', scope: { ...VALID_SCOPE, projectId: 'proj-other' }, conflictsWith: [{ patternId: 'pat-cand', revision: 2 }] })]);
  assert.equal(cross.route, 'AUTO_VALIDATION');
  const mixed = routeWith([
    activeRow({ patternId: 'pat-foreign', scope: { ...VALID_SCOPE, projectId: 'proj-other' } }),
    activeRow({ conflictsWith: [{ patternId: 'pat-cand', revision: 2 }] }),
  ]);
  assert.equal(mixed.route, 'HOLD_CANDIDATE');
  // 非法冲突引用/缺 revision 不静默漏判：服务端与客户端均显式拒绝。
  assert.throws(
    () => buildActivationContext(portWith([activeRow({ conflictsWith: [{ patternId: 'pat-cand' }] })]), INPUT),
    (error: unknown) => (error as Error).message === ACTIVATION_CONTEXT_UNAVAILABLE,
  );
  assert.throws(
    () => parseActivationContext({ knowledgeId: 'k-1', runId: 'run-qc', revokedHistory: [], activePatterns: [{ patternId: 'pat-x', revision: 1, state: 'ACTIVE', scope: VALID_SCOPE, conflictsWith: [{ patternId: 'pat-cand' }] }] }, { knowledgeId: 'k-1', runId: 'run-qc' }),
    (error: unknown) => (error as { code?: string }).code === 'ACTIVATION_CONTEXT_INVALID',
  );
  assert.throws(
    () => routeActivation({ receipt: ROUTE_RECEIPT, evidence: ROUTE_EVIDENCE, pattern: candidatePatternOf(), activePatterns: [{ patternId: 'pat-x', state: 'ACTIVE', scope: VALID_SCOPE, condition: { edc: 'edc-1' }, conflictsWith: [] }] }),
    (error: unknown) => (error as { code?: string }).code === 'ACTIVE_PATTERN_REVISION_INVALID',
  );
});

test('AP17a/QA01：三层一致：ACTIVE 缺/null/非法冲突清单或 revision 一律拒绝，空数组正常', () => {
  const badRows: unknown[] = [
    activeRow({ conflictsWith: undefined }),
    activeRow({ conflictsWith: null }),
    activeRow({ conflictsWith: [{ patternId: 'pat-cand' }] }),
    activeRow({ conflictsWith: 'pat-cand' }),
    activeRow({ revision: undefined }),
    activeRow({ revision: null }),
    activeRow({ revision: 0 }),
  ];
  for (const row of badRows) {
    const record = row as Record<string, unknown>;
    const expected = record.revision === undefined || record.revision === null || record.revision === 0
      ? 'ACTIVE_PATTERN_REVISION_INVALID' : 'ACTIVE_PATTERN_CONFLICT_REF_INVALID';
    assert.throws(() => buildActivationContext(portWith([row]), INPUT),
      (error: unknown) => (error as Error).message === ACTIVATION_CONTEXT_UNAVAILABLE, JSON.stringify(row));
    assert.throws(() => parseActivationContext(
      { knowledgeId: 'k-1', runId: 'run-qc', revokedHistory: [], activePatterns: [row] },
      { knowledgeId: 'k-1', runId: 'run-qc' },
    ), (error: unknown) => (error as { code?: string }).code === 'ACTIVATION_CONTEXT_INVALID', JSON.stringify(row));
    assert.throws(() => routeActivation({
      receipt: ROUTE_RECEIPT, evidence: ROUTE_EVIDENCE, pattern: candidatePatternOf(), activePatterns: [row],
    }), (error: unknown) => (error as { code?: string }).code === expected, JSON.stringify(row));
  }
  // 跨域 / 同 id 同版：缺/非法冲突清单不得被跳过或默认为 []。
  for (const row of [
    activeRow({ scope: { ...VALID_SCOPE, projectId: 'proj-other' }, conflictsWith: undefined }),
    activeRow({ patternId: 'pat-cand', revision: 2, conflictsWith: null }),
  ]) {
    assert.throws(() => routeActivation({
      receipt: ROUTE_RECEIPT, evidence: ROUTE_EVIDENCE, pattern: candidatePatternOf(), activePatterns: [row],
    }), (error: unknown) => (error as { code?: string }).code === 'ACTIVE_PATTERN_CONFLICT_REF_INVALID');
  }
  // 空冲突数组合法：服务端投影 → authority 解析 → binder 路由正常。
  const empty = activeRow({ condition: { edc: 'edc-other' }, conflictsWith: [] });
  const projected = buildActivationContext(portWith([empty]), INPUT);
  const parsed = parseActivationContext(projected, { knowledgeId: 'k-1', runId: 'run-qc' });
  assert.deepEqual((parsed.activePatterns[0] as { conflictsWith: unknown[] }).conflictsWith, []);
  const routed = routeActivation({
    receipt: ROUTE_RECEIPT, evidence: ROUTE_EVIDENCE, pattern: candidatePatternOf(), activePatterns: parsed.activePatterns,
  });
  assert.equal(routed.route, 'AUTO_VALIDATION');
  // AP17c/QA02：activePatterns 非数组容器三层拒绝；省略/[] 合法；非 ACTIVE 不冒充 ACTIVE。
  for (const container of [null, {}, 'active', 1]) {
    assert.throws(() => parseActivationContext(
      { knowledgeId: 'k-1', runId: 'run-qc', revokedHistory: [], activePatterns: container },
      { knowledgeId: 'k-1', runId: 'run-qc' },
    ), (error: unknown) => (error as { code?: string }).code === 'ACTIVATION_CONTEXT_INVALID');
    assert.throws(() => routeActivation({
      receipt: ROUTE_RECEIPT, evidence: ROUTE_EVIDENCE, pattern: candidatePatternOf(), activePatterns: container,
    }), (error: unknown) => (error as { code?: string }).code === 'ACTIVE_PATTERN_CONTAINER_INVALID');
  }
  assert.equal(routeActivation({
    receipt: ROUTE_RECEIPT, evidence: ROUTE_EVIDENCE, pattern: candidatePatternOf(),
  }).route, 'AUTO_VALIDATION');
  assert.equal(routeActivation({
    receipt: ROUTE_RECEIPT, evidence: ROUTE_EVIDENCE, pattern: candidatePatternOf(), activePatterns: [],
  }).route, 'AUTO_VALIDATION');
  // AP17d/CR：ghost（无/缺失/null/矛盾状态）一律显式拒绝，不得静默跳过进入 AUTO；合法 status/state ACTIVE 保留。
  const ghost = { patternId: 'pat-ghost', revision: 1, scope: VALID_SCOPE, condition: { edc: 'edc-1' }, conflictsWith: [] };
  const badStates: unknown[] = [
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
    assert.throws(() => routeActivation({
      receipt: ROUTE_RECEIPT, evidence: ROUTE_EVIDENCE, pattern: candidatePatternOf(), activePatterns: [active],
    }), (error: unknown) => (error as { code?: string }).code === 'ACTIVE_PATTERN_STATE_INVALID', JSON.stringify(active));
    assert.throws(() => parseActivationContext(
      { knowledgeId: 'k-1', runId: 'run-qc', revokedHistory: [], activePatterns: [active] },
      { knowledgeId: 'k-1', runId: 'run-qc' },
    ), (error: unknown) => (error as { code?: string }).code === 'ACTIVATION_CONTEXT_INVALID', JSON.stringify(active));
  }
  for (const valid of [{ ...ghost, status: 'ACTIVE' }, { ...ghost, state: 'ACTIVE' }, { ...ghost, state: 'ACTIVE', status: 'ACTIVE' }]) {
    assert.equal(routeActivation({
      receipt: ROUTE_RECEIPT, evidence: ROUTE_EVIDENCE, pattern: candidatePatternOf(), activePatterns: [valid],
    }).route, 'HOLD_CANDIDATE', JSON.stringify(valid));
    assert.equal(parseActivationContext(
      { knowledgeId: 'k-1', runId: 'run-qc', revokedHistory: [], activePatterns: [valid] },
      { knowledgeId: 'k-1', runId: 'run-qc' },
    ).activePatterns.length, 1, JSON.stringify(valid));
  }
  // 服务最终投影确有合法 state='ACTIVE' 且可供三入口消费（投影→解析→路由）。
  const liveProjected = buildActivationContext(portWith([activeRow({ conflictsWith: [{ patternId: 'pat-cand', revision: 2 }] })]), INPUT);
  assert.equal((liveProjected.activePatterns[0] as unknown as { state: string }).state, 'ACTIVE');
  const liveParsed = parseActivationContext(liveProjected, { knowledgeId: 'k-1', runId: 'run-qc' });
  assert.equal(routeActivation({
    receipt: ROUTE_RECEIPT, evidence: ROUTE_EVIDENCE, pattern: candidatePatternOf(), activePatterns: liveParsed.activePatterns,
  }).route, 'HOLD_CANDIDATE');
});

test('AP17g/KENG02：真实服务投影（仅本项目）→解析→路由：shared 候选无冲突也保守 HOLD，不共享维持 AUTO 且不泄露他项目', () => {
  const sharedCandidate = { ...candidatePatternOf(), scope: { ...VALID_SCOPE, shared: true } };
  const context = buildActivationContext(portWith([]), INPUT);
  const parsed = parseActivationContext(context, { knowledgeId: 'k-1', runId: 'run-qc' });
  const held = routeActivation({ receipt: ROUTE_RECEIPT, evidence: ROUTE_EVIDENCE, pattern: sharedCandidate, activePatterns: parsed.activePatterns });
  assert.equal(held.route, 'HOLD_CANDIDATE');
  assert.equal(held.event, 'SHARED_DOMAIN_COVERAGE_INCOMPLETE');
  assert.equal(held.reason, 'SHARED_DOMAIN_COVERAGE_INCOMPLETE');
  assert.equal(JSON.stringify(held).includes('proj-other'), false);
  // 本域无冲突且非共享候选维持 AUTO，不误伤普通候选。
  const plain = routeActivation({ receipt: ROUTE_RECEIPT, evidence: ROUTE_EVIDENCE, pattern: candidatePatternOf(), activePatterns: parsed.activePatterns });
  assert.equal(plain.route, 'AUTO_VALIDATION');
  // shared 候选已有同域显式冲突保留原 KNOWLEDGE_CONFLICT_SUSPECTED（更严不降级）。
  const conflicted = routeActivation({
    receipt: ROUTE_RECEIPT, evidence: ROUTE_EVIDENCE, pattern: sharedCandidate,
    activePatterns: [{ ...activeRow({ conflictsWith: [{ patternId: 'pat-cand', revision: 2 }] }), scope: { ...VALID_SCOPE, shared: true } }],
  });
  assert.equal(conflicted.route, 'HOLD_CANDIDATE');
  assert.equal(conflicted.event, 'KNOWLEDGE_CONFLICT_SUSPECTED');
});

test('EL10M1：真实 KnowledgeService.learningActivationContext 经可信 Run 解析并保留 store 接收者（this 依赖桩）', () => {
  const patternRows = [activeRow({ conflictsWith: [] })];
  const store = {
    seenFilter: undefined as unknown,
    patternRows,
    get(id: string, revision?: number) {
      return revision === undefined
        ? { knowledgeId: id, revision: 1 }
        : { knowledgeId: id, revision, state: 'ACTIVE' };
    },
    recentEvents() { return []; },
    experiencePatternList(filter: unknown) {
      // 方法依赖 this：若 service 提取方法后裸调用，this 丢失即 TypeError（fail-closed 拒）。
      this.seenFilter = filter;
      return this.patternRows;
    },
  };
  const service = new KnowledgeService(store as never);
  (service as unknown as { runBindingResolver: (runId: string) => unknown }).runBindingResolver =
    (runId: string) => (runId === 'run-qc'
      ? { context: { orgId: 'org-1', region: 'region-1', projectId: 'proj-1' } }
      : undefined);
  const context = service.learningActivationContext(INPUT);
  assert.equal(context.activePatterns.length, 1);
  assert.equal(context.activePatterns[0].patternId, 'pat-live');
  assert.deepEqual(store.seenFilter, { orgId: 'org-1', regionId: 'region-1', projectId: 'proj-1' });
});

test('EL10M1：真实 KnowledgeService 缺模式端口或端口异常仍 fail-closed 拒绝', () => {
  const makeService = (store: Record<string, unknown>) => {
    const service = new KnowledgeService(store as never);
    (service as unknown as { runBindingResolver: (runId: string) => unknown }).runBindingResolver =
      (runId: string) => (runId === 'run-qc'
        ? { context: { orgId: 'org-1', region: 'region-1', projectId: 'proj-1' } }
        : undefined);
    return service;
  };
  const base = {
    get(id: string, revision?: number) {
      return revision === undefined
        ? { knowledgeId: id, revision: 1 }
        : { knowledgeId: id, revision, state: 'ACTIVE' };
    },
    recentEvents() { return []; },
  };
  assert.throws(
    () => makeService({ ...base }).learningActivationContext(INPUT),
    (error: unknown) => (error as Error).message === ACTIVATION_CONTEXT_UNAVAILABLE,
  );
  assert.throws(
    () => makeService({ ...base, experiencePatternList() { throw new Error('port-down'); } }).learningActivationContext(INPUT),
    (error: unknown) => (error as Error).message === ACTIVATION_CONTEXT_UNAVAILABLE,
  );
});
