// EL-12 D3 + CR04/CR05 + G7/G9 + EL-10 T6 自检：受信激活上下文服务端查询（fail-closed、同租户受权、
// 按可信 Run 项目限定、真实修订状态、真实旧撤回事实以审计序号/时刻标识而非验证回执或自报回执号）。
// 学习面受信岗位解析器（单工厂 + 同实例权威登记）见 learning-role-binding.test.mjs 与 trusted-role-http.test.mjs。
// 纯函数级：不起真实服务、不读库、不发外网、不连 PG。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildActivationContext,
  validateActivationContextInput,
  assertAuthorizedActivationRun,
  ACTIVATION_CONTEXT_RUN_UNAUTHORIZED,
} from '../src/feedback/activation-context.ts';
import { requireLearningActivationContext } from '../src/http.ts';

// 真实验证回执 ReceiptRecord 形状（store.ts:306-317）：无 orgId/region/runId，不能证明撤回归属。
const validationReceipt = (id, revision) => ({
  receiptDigest: `receipt-${revision}`,
  requestId: `req-${revision}`,
  pluginId: 'dm-dvp',
  knowledgeId: id,
  revision,
  executorId: 'exec-1',
  outcome: 'ACTIVATED',
  validationScope: 'CONTENT_CLAIMS',
  detail: {},
  appliedAt: '2026-12-22T00:00:00.000Z',
});

// 真实撤回审计事件形状（core-crud.setState:228-238 → audit-chain.event:41-90）：operation=state；
// 真实 details（service.setState/review/supersede/feedback auto recall）均无 run/主体/回执。
const revokedAuditEvent = (id, revision, operation, details = { reason: 'REVIEW_REVOKED', code: 'SAFETY' }, sequence = revision * 10) => ({
  sequence,
  id,
  revision,
  operation,
  details,
  createdAt: '2026-12-22T00:01:00.000Z',
});

// T6：模式条目真实形状（ExperiencePatternV1：scope 内含完整域 org/region/project，status 严格 ACTIVE）。
const patternScope = (over = {}) => ({ orgId: 'acme', regionId: 'eu', projectId: 'proj-1', ...over });

const INPUT = { knowledgeId: 'knw-1', runId: 'run-1', orgId: 'acme', region: 'eu', projectId: 'proj-1' };

const port = (overrides = {}) => ({
  get: (id, revision) => {
    const states = { 1: 'REVOKED', 2: 'SUPERSEDED', 3: 'ACTIVE' };
    if (revision === undefined) return { knowledgeId: id, revision: 3, state: 'ACTIVE' };
    return states[revision] !== undefined ? { knowledgeId: id, revision, state: states[revision] } : undefined;
  },
  receiptsFor: (id, revision) => (revision === 1 ? [validationReceipt(id, 1)] : []),
  auditEventsFor: (id, revision) => {
    if (revision === 1) return [revokedAuditEvent(id, 1, 'REVOKED')];
    if (revision === 2) return [revokedAuditEvent(id, 2, 'SUPERSEDED', { replacementKnowledgeId: 'knw-2', replacementRevision: 1 })];
    return [];
  },
  experiencePatternList: () => [
    { patternId: 'pat-active', status: 'ACTIVE', scope: patternScope(), topic: 'topics' },
    { patternId: 'pat-cand', status: 'CANDIDATE', scope: patternScope() },
    { patternId: 'pat-other', status: 'ACTIVE', scope: patternScope({ orgId: 'other' }) },
    { patternId: 'pat-other-project', status: 'ACTIVE', scope: patternScope({ projectId: 'proj-2' }) },
    { patternId: 'pat-other-region', status: 'ACTIVE', scope: patternScope({ regionId: 'us' }) },
  ],
  ...overrides,
});

test('D3/T6：输入校验——knowledgeId/runId/orgId/region/projectId 缺失或占位、未授权字段即拒绝', () => {
  validateActivationContextInput({ ...INPUT });
  assert.throws(() => validateActivationContextInput({ ...INPUT, knowledgeId: '' }), /ACTIVATION_CONTEXT_INPUT_INVALID/);
  assert.throws(() => validateActivationContextInput({ ...INPUT, runId: 'scoring' }), /ACTIVATION_CONTEXT_INPUT_INVALID/);
  assert.throws(() => validateActivationContextInput({ ...INPUT, runId: '' }), /ACTIVATION_CONTEXT_INPUT_INVALID/);
  assert.throws(() => validateActivationContextInput({ ...INPUT, orgId: '' }), /ACTIVATION_CONTEXT_INPUT_INVALID/);
  const { region: _region, ...withoutRegion } = INPUT;
  assert.throws(() => validateActivationContextInput(withoutRegion), /ACTIVATION_CONTEXT_INPUT_INVALID/, '缺 region 拒绝');
  assert.throws(() => validateActivationContextInput({ ...INPUT, region: '' }), /ACTIVATION_CONTEXT_INPUT_INVALID/);
  const { projectId: _project, ...withoutProject } = INPUT;
  assert.throws(() => validateActivationContextInput(withoutProject), /ACTIVATION_CONTEXT_INPUT_INVALID/, '缺可信项目拒绝');
  assert.throws(() => validateActivationContextInput({ ...INPUT, projectId: '' }), /ACTIVATION_CONTEXT_INPUT_INVALID/);
  assert.throws(() => validateActivationContextInput({ ...INPUT, tenant: 'x' }), /ACTIVATION_CONTEXT_INPUT_INVALID/, '未授权字段拒绝');
});

test('D3/G9/T6：真实修订状态查询——撤回历史带真实审计序号/时刻；ACTIVE 不进；模式按租户+项目受权', () => {
  const result = buildActivationContext(port(), INPUT);
  assert.deepEqual(result.revokedHistory, [
    { knowledgeId: 'knw-1', revision: 1, state: 'REVOKED', auditSequence: 10, withdrawnAt: '2026-12-22T00:01:00.000Z' },
    { knowledgeId: 'knw-1', revision: 2, state: 'SUPERSEDED', auditSequence: 20, withdrawnAt: '2026-12-22T00:01:00.000Z' },
  ]);
  assert.deepEqual(result.activePatterns, [{ patternId: 'pat-active', topic: 'topics', state: 'ACTIVE' }]);
  assert.equal(result.knowledgeId, 'knw-1');
  assert.equal(result.runId, 'run-1');
});

test('G9（CR-G1）：撤回历史绝不产生 receiptId——不借验证回执、不认审计事件 details 自报回执号', () => {
  // 端口提供 ReceiptRecord（含 receiptDigest/requestId）也绝不被借作撤回证据。
  const forgedReceipts = port({
    receiptsFor: (id, revision) => (revision === 1
      ? [{ ...validationReceipt(id, 1), orgId: 'acme', region: 'eu', runId: 'run-1' }]
      : []),
  });
  assert.deepEqual(
    buildActivationContext(forgedReceipts, INPUT).revokedHistory[0],
    { knowledgeId: 'knw-1', revision: 1, state: 'REVOKED', auditSequence: 10, withdrawnAt: '2026-12-22T00:01:00.000Z' },
  );
  // details 自报 orgId/region/runId/receiptDigest 属自证：只留真实审计序号/时刻，不附 receiptId。
  const selfAttested = port({
    auditEventsFor: (id, revision) => (revision === 1 ? [
      revokedAuditEvent(id, 1, 'REVOKED', {
        orgId: 'acme', region: 'eu', runId: 'run-1', receiptDigest: 'rcpt-self-attested', reason: 'REVIEW_REVOKED',
      }, 11),
    ] : []),
  });
  const entry = buildActivationContext(selfAttested, INPUT).revokedHistory[0];
  assert.deepEqual(entry, { knowledgeId: 'knw-1', revision: 1, state: 'REVOKED', auditSequence: 11, withdrawnAt: '2026-12-22T00:01:00.000Z' });
  assert.equal(Object.hasOwn(entry, 'receiptId'), false);
});

test('G9：同修订/同终态事件取最高审计序号；错事件/错修订/错知识/形状非法不装配；缺端口不附事实字段', () => {
  const mixed = port({
    auditEventsFor: (id, revision) => (revision === 1 ? [
      revokedAuditEvent(id, 1, 'REVOKED', { reason: 'older' }, 5),
      revokedAuditEvent(id, 1, 'SUPERSEDED', { reason: 'wrong-op' }, 99),
      revokedAuditEvent(id, 2, 'REVOKED', { reason: 'wrong-rev' }, 98),
      revokedAuditEvent('knw-other', 1, 'REVOKED', { reason: 'wrong-id' }, 97),
      { sequence: 96, id, revision: 1, operation: 'REVOKED', details: {} },
      revokedAuditEvent(id, 1, 'REVOKED', { reason: 'newest' }, 12),
    ] : []),
  });
  assert.deepEqual(
    buildActivationContext(mixed, INPUT).revokedHistory[0],
    { knowledgeId: 'knw-1', revision: 1, state: 'REVOKED', auditSequence: 12, withdrawnAt: '2026-12-22T00:01:00.000Z' },
  );
  // 端口未装配 auditEventsFor → 撤回条目仍保留（供拒用），但不附审计事实字段。
  const { auditEventsFor, ...withoutAudit } = port();
  assert.deepEqual(
    buildActivationContext(withoutAudit, INPUT).revokedHistory,
    [
      { knowledgeId: 'knw-1', revision: 1, state: 'REVOKED' },
      { knowledgeId: 'knw-1', revision: 2, state: 'SUPERSEDED' },
    ],
  );
});

test('G7/G9：真实修订状态 fail-closed——中间修订不可读/串号/状态非法/事件端口非数组即拒绝，不当未撤回', () => {
  const baseGet = port().get;
  for (const bad of [
    (id, revision) => (revision === 2 ? undefined : baseGet(id, revision)),
    (id, revision) => (revision === 2 ? { knowledgeId: id, revision: 1, state: 'ACTIVE' } : baseGet(id, revision)),
    (id, revision) => (revision === 2 ? { knowledgeId: 'knw-other', revision: 2, state: 'ACTIVE' } : baseGet(id, revision)),
    (id, revision) => (revision === 2 ? { knowledgeId: id, revision: 2, state: '' } : baseGet(id, revision)),
  ]) {
    assert.throws(() => buildActivationContext(port({ get: bad }), INPUT), /ACTIVATION_CONTEXT_UNAVAILABLE/);
  }
  assert.throws(
    () => buildActivationContext(port({ auditEventsFor: () => null }), INPUT),
    /ACTIVATION_CONTEXT_UNAVAILABLE/,
  );
});

test('G13：修订状态归一——大小写/空白归一后仍判撤回态；未知非法状态 fail-closed 绝不当未撤回', () => {
  const baseGet = port().get;
  const normalized = port({
    get: (id, revision) => (revision === 1 ? { knowledgeId: id, revision: 1, state: ' revoked ' } : baseGet(id, revision)),
  });
  assert.deepEqual(
    buildActivationContext(normalized, INPUT).revokedHistory[0],
    { knowledgeId: 'knw-1', revision: 1, state: 'REVOKED', auditSequence: 10, withdrawnAt: '2026-12-22T00:01:00.000Z' },
  );
  const spacedActive = port({
    get: (id, revision) => (revision === 3 ? { knowledgeId: id, revision: 3, state: ' active ' } : baseGet(id, revision)),
  });
  assert.equal(buildActivationContext(spacedActive, INPUT).revokedHistory.length, 2);
  for (const bad of ['BOGUS', 'REJECTED', 'ACTIVE-ISH']) {
    assert.throws(() => buildActivationContext(port({
      get: (id, revision) => (revision === 2 ? { knowledgeId: id, revision: 2, state: bad } : baseGet(id, revision)),
    }), INPUT), /ACTIVATION_CONTEXT_UNAVAILABLE/);
  }
});

test('D3：fail-closed——知识缺失/缺模式端口/租户不可证实/形状非法一律抛错，绝不伪造空数组', () => {
  assert.throws(() => buildActivationContext(port({ get: () => undefined }), INPUT), /ACTIVATION_CONTEXT_UNAVAILABLE/);
  const { experiencePatternList, ...rest } = port();
  assert.throws(() => buildActivationContext(rest, INPUT), /ACTIVATION_CONTEXT_UNAVAILABLE/);
  assert.throws(() => buildActivationContext(port({ experiencePatternList: () => [{ patternId: 'p1', status: 'ACTIVE' }] }), INPUT), /ACTIVATION_CONTEXT_UNAVAILABLE/);
  assert.throws(() => buildActivationContext(port({ experiencePatternList: () => [{ patternId: '', status: 'ACTIVE', orgId: 'acme', regionId: 'eu', projectId: 'proj-1' }] }), INPUT), /ACTIVATION_CONTEXT_UNAVAILABLE/);
  assert.throws(() => buildActivationContext(port({ get: (id, revision) => (revision === undefined ? { revision: 0 } : undefined) }), INPUT), /ACTIVATION_CONTEXT_UNAVAILABLE/);
});

test('T6：模式条目逐项完整域与 ACTIVE 严格检查——缺域/缺状态即拒绝；跨租户/区域/项目与非 ACTIVE 不纳入', () => {
  for (const badRow of [
    { patternId: 'p', status: 'ACTIVE', orgId: 'acme', projectId: 'proj-1' }, // 缺 region
    { patternId: 'p', status: 'ACTIVE', orgId: 'acme', regionId: 'eu' }, // 缺 project
    { patternId: 'p', status: 'ACTIVE', regionId: 'eu', projectId: 'proj-1' }, // 缺 org
    { patternId: 'p', orgId: 'acme', regionId: 'eu', projectId: 'proj-1' }, // 缺 state/status
    { patternId: 'p', status: '', orgId: 'acme', regionId: 'eu', projectId: 'proj-1' }, // 空状态
  ]) {
    assert.throws(
      () => buildActivationContext(port({ experiencePatternList: () => [badRow] }), INPUT),
      /ACTIVATION_CONTEXT_UNAVAILABLE/,
      `形状不可证实必须拒绝：${JSON.stringify(badRow)}`,
    );
  }
  const mixed = buildActivationContext(port({
    experiencePatternList: () => [
      { patternId: 'ok', status: 'ACTIVE', orgId: 'acme', regionId: 'eu', projectId: 'proj-1' },
      { patternId: 'scope-ok', status: 'ACTIVE', scope: patternScope(), topic: 't' },
      { patternId: 'wrong-project', status: 'ACTIVE', orgId: 'acme', regionId: 'eu', projectId: 'proj-2' },
      { patternId: 'wrong-region', status: 'ACTIVE', orgId: 'acme', regionId: 'us', projectId: 'proj-1' },
      { patternId: 'other-org', status: 'ACTIVE', orgId: 'other', regionId: 'eu', projectId: 'proj-1' },
      { patternId: 'candidate', status: 'CANDIDATE', orgId: 'acme', regionId: 'eu', projectId: 'proj-1' },
      { patternId: 'lower', status: 'active', orgId: 'acme', regionId: 'eu', projectId: 'proj-1' },
    ],
  }), INPUT);
  assert.deepEqual(mixed.activePatterns, [
    { patternId: 'ok', state: 'ACTIVE' },
    { patternId: 'scope-ok', topic: 't', state: 'ACTIVE' },
  ]);
});

test('CR05/T6：runId 经服务端 Run 绑定解析核实——未接线/未命中/租户不符/项目未知或不符拒绝，授权 run 返回可信项目', () => {
  const input = { runId: 'run-1', orgId: 'acme', region: 'eu' };
  assert.throws(() => assertAuthorizedActivationRun(undefined, input), /ACTIVATION_CONTEXT_UNAVAILABLE/);
  assert.throws(() => assertAuthorizedActivationRun(() => undefined, input), new RegExp(ACTIVATION_CONTEXT_RUN_UNAUTHORIZED));
  assert.throws(() => assertAuthorizedActivationRun(() => ({ context: { orgId: 'other', region: 'eu', projectId: 'p1' } }), input), new RegExp(ACTIVATION_CONTEXT_RUN_UNAUTHORIZED));
  assert.throws(() => assertAuthorizedActivationRun(() => ({ orgId: 'other', region: 'eu', projectId: 'p1' }), input), new RegExp(ACTIVATION_CONTEXT_RUN_UNAUTHORIZED));
  assert.equal(assertAuthorizedActivationRun(() => ({ context: { orgId: 'acme', region: 'eu', projectId: 'p1' } }), input), 'p1');
  assert.equal(assertAuthorizedActivationRun(() => ({ orgId: 'acme', region: 'eu', projectId: 'p2' }), input), 'p2');
  // 未知项目（缺字段/空串）拒绝——不 'default' 补齐。
  assert.throws(() => assertAuthorizedActivationRun(() => ({ context: { orgId: 'acme', region: 'eu' } }), input), new RegExp(ACTIVATION_CONTEXT_RUN_UNAUTHORIZED));
  assert.throws(() => assertAuthorizedActivationRun(() => ({ context: { orgId: 'acme', region: 'eu', projectId: '' } }), input), new RegExp(ACTIVATION_CONTEXT_RUN_UNAUTHORIZED));
  assert.throws(() => assertAuthorizedActivationRun(() => ({ context: {} }), { runId: 'run-1', orgId: '', region: '' }), new RegExp(ACTIVATION_CONTEXT_RUN_UNAUTHORIZED));
  // 自报 projectId 与可信 Run 项目错配拒绝；一致放行。
  assert.equal(assertAuthorizedActivationRun(() => ({ context: { orgId: 'acme', region: 'eu', projectId: 'p1' } }), { ...input, projectId: 'p1' }), 'p1');
  assert.throws(() => assertAuthorizedActivationRun(() => ({ context: { orgId: 'acme', region: 'eu', projectId: 'p1' } }), { ...input, projectId: 'p2' }), new RegExp(ACTIVATION_CONTEXT_RUN_UNAUTHORIZED));
});

test('CR-T4-01/T6：模式列表按受信域（含项目）查询、端口异常/非数组/缺 region 失败关闭', () => {
  let seenFilter;
  const capturing = port({
    experiencePatternList: (filter) => {
      seenFilter = filter;
      return port().experiencePatternList();
    },
  });
  const result = buildActivationContext(capturing, INPUT);
  assert.deepEqual(seenFilter, { orgId: 'acme', regionId: 'eu', projectId: 'proj-1' }, '必须把受信域（含项目）前置传给存储查询');
  assert.deepEqual(result.activePatterns, [{ patternId: 'pat-active', topic: 'topics', state: 'ACTIVE' }]);
  assert.throws(() => buildActivationContext(port({
    experiencePatternList: () => { throw new Error('PATTERN_SCOPE_REQUIRED'); },
  }), INPUT), /ACTIVATION_CONTEXT_UNAVAILABLE/);
  assert.throws(() => buildActivationContext(port({ experiencePatternList: () => null }), INPUT), /ACTIVATION_CONTEXT_UNAVAILABLE/);
  assert.throws(() => buildActivationContext(port(), { ...INPUT, region: '' }), /ACTIVATION_CONTEXT_INPUT_INVALID/);
  assert.throws(() => buildActivationContext(port(), { ...INPUT, projectId: '' }), /ACTIVATION_CONTEXT_INPUT_INVALID/);
});

test('CR02/T6：激活上下文端点装配——端口/可信项目解析未配置失败关闭；项目由可信 Run 解析并透传查询端口', () => {
  assert.throws(() => requireLearningActivationContext({ service: { activationRunProject: () => 'proj-1' } }), /ACTIVATION_CONTEXT_UNAVAILABLE/);
  assert.throws(() => requireLearningActivationContext({ learningActivationContext: () => ({}) }), /ACTIVATION_CONTEXT_UNAVAILABLE/);
  const seen = [];
  const projectCalls = [];
  const query = requireLearningActivationContext({
    service: {
      activationRunProject: (input) => {
        projectCalls.push(input);
        return 'proj-1';
      },
    },
    learningActivationContext: (input) => {
      seen.push(input);
      return { knowledgeId: input.knowledgeId, runId: input.runId, revokedHistory: [], activePatterns: [] };
    },
  });
  const result = query({ actorId: 'u1', kind: 'operator', orgId: 'acme', region: 'eu' }, 'knw-1', 'run-1');
  assert.equal(result.knowledgeId, 'knw-1');
  assert.deepEqual(projectCalls[0], { runId: 'run-1', orgId: 'acme', region: 'eu' });
  assert.deepEqual(seen[0], { knowledgeId: 'knw-1', runId: 'run-1', orgId: 'acme', region: 'eu', projectId: 'proj-1' });
  query({ actorId: 'u1', kind: 'operator', orgId: 'acme' }, 'knw-1', 'run-1');
  assert.equal(seen[1].region, '');
  assert.equal(seen[1].projectId, 'proj-1');
  // 可信 Run 项目解析失败（未知/未授权）时直接拒绝，不调用查询端口。
  const rejecting = requireLearningActivationContext({
    service: { activationRunProject: () => { throw new Error(ACTIVATION_CONTEXT_RUN_UNAUTHORIZED); } },
    learningActivationContext: () => { throw new Error('QUERY_MUST_NOT_RUN'); },
  });
  assert.throws(() => rejecting({ actorId: 'u1', kind: 'operator', orgId: 'acme', region: 'eu' }, 'knw-1', 'run-x'), new RegExp(ACTIVATION_CONTEXT_RUN_UNAUTHORIZED));
});
