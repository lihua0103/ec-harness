import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply } from '../src/cordis.ts';

const context = { pluginId: 'synthetic', orgId: 'synthetic-org', region: 'test' };
const project = 'proj-a';
const scope = { pluginId: context.pluginId, projectId: project };

/** ADR-0005 L-C 工具测试的假 ctx 与 bundle 装配（照包内 remediation-safety 同款构造）。
 *  extra 里可注入可选服务（如 skills）；返回 cleanup 以便用例先行验证撤销行为。 */
function harness(t, extra = {}, configExtra = {}) {
  const root = mkdtempSync(join(tmpdir(), 'knowledge-review-'));
  const provided = new Map(Object.entries(extra));
  const tools = new Map();
  const cleanup = [];
  apply(
    {
      get: (name) => provided.get(name),
      provide: (name, value) => provided.set(name, value),
      tools: { register: (tool) => tools.set(tool.name, tool) },
      effect: (fn) => cleanup.push(fn()),
    },
    {
      storePath: join(root, 'db.sqlite'),
      // 复盘工具面默认关闭；本文件的用例验证复盘 profile，显式开启。
      reviewTools: true,
      ...configExtra,
      scopes: [
        { pluginId: context.pluginId, orgId: context.orgId, region: context.region, projectIds: [project], locale: 'en-US' },
      ],
    },
  );
  const service = provided.get('clinicalKnowledge');
  t.after(() => {
    cleanup.forEach((fn) => fn());
    service.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { tools, service, provided, cleanup };
}

/** 控制面投影同款合成事件（run.failed + 合成标识）打开一条 PENDING 学习个案（ADR-0005 D2/L-A 通道）。 */
const openPendingCase = (service, eventId) => {
  service.captureFromProjection(
    { ...context, projectId: project },
    {
      event: { eventId, contributor: 'platform-control', projectionVersion: '1', kind: 'run.failed', runId: eventId },
      disposition: 'PENDING_ANALYSIS',
    },
  );
};

const call = async (tools, name, args) => JSON.parse(await tools.get(name).execute(args, {}));

test('L-C：三个复盘工具已注册且参数 schema 正确；search 新增 states（CANDIDATE|ACTIVE）', async (t) => {
  const { tools } = harness(t);
  const cases = tools.get('platform_knowledge_learning_cases');
  const dispose = tools.get('platform_knowledge_learning_case_dispose');
  const candidates = tools.get('platform_knowledge_candidates');
  assert.ok(cases, 'learning_cases 已注册');
  assert.ok(dispose, 'learning_case_dispose 已注册');
  assert.ok(candidates, 'candidates 已注册');
  assert.deepEqual(cases.parameters.properties.status.enum, ['PENDING', 'NO_REUSABLE', 'PROPOSED', 'CONFLICT']);
  assert.deepEqual(dispose.parameters.properties.disposition.enum, ['NO_REUSABLE', 'PENDING', 'CONFLICT']);
  for (const key of ['pluginId', 'caseId', 'disposition']) {
    assert.ok(dispose.parameters.required.includes(key), `dispose 必填 ${key}`);
  }
  const search = tools.get('platform_knowledge_search');
  assert.equal(search.parameters.properties.states.type, 'array');
  assert.deepEqual(search.parameters.properties.states.items.enum, ['CANDIDATE', 'ACTIVE']);
  // includeCandidates 行为保持：仍是可选 boolean，不进入 required。
  assert.equal(search.parameters.properties.includeCandidates.type, 'boolean');
  assert.equal(search.parameters.required.includes('includeCandidates'), false);
});

test('L-C：合成 PENDING 个案列出；dispose 记 NO_REUSABLE 后状态变化；reason 上限与非法处置拒绝', async (t) => {
  const { tools, service } = harness(t);
  openPendingCase(service, 'run-1');
  const listed = await call(tools, 'platform_knowledge_learning_cases', { ...scope, status: 'PENDING' });
  assert.equal(listed.cases.length, 1);
  assert.equal(listed.cases[0].status, 'PENDING');
  assert.equal(listed.cases[0].sourceEvent.runId, 'run-1');
  assert.equal(listed.cases[0].sourceEvent.eventId, 'run-1');
  const caseId = listed.cases[0].caseId;
  const disposed = await call(tools, 'platform_knowledge_learning_case_dispose', {
    ...scope,
    caseId,
    disposition: 'NO_REUSABLE',
  });
  assert.equal(disposed.case.status, 'NO_REUSABLE');
  const pendingAfter = await call(tools, 'platform_knowledge_learning_cases', { ...scope, status: 'PENDING' });
  assert.deepEqual(pendingAfter.cases, []);
  const noReusable = await call(tools, 'platform_knowledge_learning_cases', { ...scope, status: 'NO_REUSABLE' });
  assert.equal(noReusable.cases.length, 1);
  // reason ≤200：超限拒绝且不改变状态。
  const tooLong = await call(tools, 'platform_knowledge_learning_case_dispose', {
    ...scope,
    caseId,
    disposition: 'CONFLICT',
    reason: 'x'.repeat(201),
  });
  assert.equal(tooLong.ok, false);
  assert.equal(tooLong.error, 'LEARNING_DISPOSITION_INVALID');
  const still = await call(tools, 'platform_knowledge_learning_cases', { ...scope, status: 'CONFLICT' });
  assert.deepEqual(still.cases, []);
  // 非法处置（disposition enum）：schema 校验在工具入口直接拒绝。
  await assert.rejects(
    () => call(tools, 'platform_knowledge_learning_case_dispose', { ...scope, caseId, disposition: 'ACTIVE' }),
    /disposition" must be one of/,
  );
});

test('L-C：经 capture_safe（带 sourceCaseId）的候选，candidates 只返回元数据、无正文、不进默认检索', async (t) => {
  const { tools, service } = harness(t);
  openPendingCase(service, 'run-2');
  const listed = await call(tools, 'platform_knowledge_learning_cases', { ...scope, status: 'PENDING' });
  const caseId = listed.cases[0].caseId;
  const input = {
    schemaVersion: 1,
    idempotencyKey: randomUUID(),
    abstraction: {
      applicability: ['Synthetic strings'],
      method: 'Trim whitespace',
      validationStrategy: 'Compare trimmed synthetic strings',
      limitations: ['Not a semantic validator'],
      syntheticCases: [{ input: ' a ', expected: 'a' }],
      version: '1.0.0',
    },
  };
  const captured = await call(tools, 'platform_knowledge_capture_safe', {
    ...scope,
    sourceCaseId: caseId,
    inputJson: JSON.stringify(input),
  });
  assert.equal(captured.status, 'DELIVERED');
  const page = await call(tools, 'platform_knowledge_candidates', scope);
  assert.equal(page.records.length, 1);
  const record = page.records[0];
  assert.equal(record.knowledgeId, captured.knowledgeId);
  assert.equal(record.revision, captured.revision);
  assert.equal(record.state, 'CANDIDATE');
  assert.ok(record.contentDigest);
  assert.ok(record.createdAt);
  // 元数据白名单：绝不透传 body 正文（title/problemSignal/method/counterexamples 等）。
  const allowed = new Set(['knowledgeId', 'revision', 'state', 'contentDigest', 'createdAt', 'eventRef']);
  for (const key of Object.keys(record)) assert.ok(allowed.has(key), `unexpected metadata key: ${key}`);
  assert.equal(JSON.stringify(page).includes('Trim whitespace'), false, '响应不含方法正文');
  // 个案推进 PROPOSED；候选不进入默认检索（默认 states=['ACTIVE']）。
  const proposed = service.learningCaseVisible({ ...context, projectId: project }, caseId);
  assert.equal(proposed.status, 'PROPOSED');
  assert.equal(proposed.proposal.knowledgeId, captured.knowledgeId);
  assert.equal(service.search({ ...context, projectId: project }).total, 0);
  // 范围外项目：失败关闭（KNOWLEDGE_PROJECT_OUT_OF_SCOPE），不回传任何记录。
  const other = await call(tools, 'platform_knowledge_candidates', { pluginId: context.pluginId, projectId: 'proj-b' });
  assert.equal(other.ok, false);
  assert.equal(other.error, 'KNOWLEDGE_PROJECT_OUT_OF_SCOPE');
});

test('L-C：skills 可用时注册 knowledge-review 与 knowledge-engineer 且随 ctx.effect 撤销；不可用时 apply 不抛错', async (t) => {
  const registered = [];
  const disposals = [];
  const first = harness(t, {
    skills: {
      register: (skill) => {
        registered.push(skill);
        return () => disposals.push(skill.name);
      },
    },
  });
  assert.deepEqual(registered.map((skill) => skill.name).sort(), ['knowledge-engineer', 'knowledge-review']);
  const review = registered.find((skill) => skill.name === 'knowledge-review');
  const engineer = registered.find((skill) => skill.name === 'knowledge-engineer');
  assert.match(review.description, /ADR-0005/);
  assert.ok(review.content.includes('platform_knowledge_learning_cases'));
  // 知识库工程师技能：可执行流程（读 PENDING 个案→查重/冲突→capture_safe 或 dispose）与边界（只提交候选、不调用 validate、不伪造 ACTIVE）。
  assert.match(engineer.description, /知识库工程师/);
  for (const token of [
    'platform_knowledge_learning_cases', 'platform_knowledge_search', 'platform_knowledge_search_run',
    'platform_knowledge_get', 'platform_knowledge_capture_safe', 'platform_knowledge_learning_case_dispose',
    'sourceCaseId', 'topics', 'cardMeta', 'NO_REUSABLE', 'CONFLICT', 'PENDING',
  ]) {
    assert.ok(engineer.content.includes(token), `knowledge-engineer skill 缺少 ${token}`);
  }
  assert.ok(engineer.content.includes('绝不声称或伪造状态为 ACTIVE'));
  assert.ok(engineer.content.includes('绝不调用 platform_knowledge_validate'));
  // 召回优先原则：多 EDC 系统/项目/分期经验保留、按 scope 合规入库、不因不够通用记 NO_REUSABLE。
  assert.ok(engineer.content.includes('召回优先'));
  for (const token of ['EDC', '分期', 'project scope', 'NO_REUSABLE', 'edc / scenarios / cardMeta / topics / notApplicable / preconditions']) {
    assert.ok(engineer.content.includes(token), `knowledge-engineer skill 缺少召回优先要素 ${token}`);
  }
  // 红线：召回优先仅限已去项目化/脱敏抽象经验，不放宽卫生闸；真实项目信息不得写入。
  for (const token of ['召回优先只适用于已去项目化/脱敏的抽象经验', '真实项目名称/项目代号/方案号/研究编号/中心/受试者/患者信息', '无法安全抽象则不写入', '不得把原始材料搬入候选或 cardMeta/edc/topics/sources']) {
    assert.ok(engineer.content.includes(token), `knowledge-engineer skill 缺少红线要素 ${token}`);
  }
  // 注册的撤销挂在本 bundle 的 ctx.effect 上。
  first.cleanup.forEach((fn) => fn());
  assert.ok(disposals.includes('knowledge-review'), 'ctx.effect 执行时撤销注册');
  assert.ok(disposals.includes('knowledge-engineer'), 'ctx.effect 执行时撤销知识库工程师技能');
  // skills 未装配：apply 正常完成，复盘工具照常注册（可选探测降级）。
  const plain = harness(t);
  assert.equal(plain.provided.get('skills'), undefined);
  assert.ok(plain.tools.get('platform_knowledge_learning_cases'));
  assert.ok(plain.tools.get('platform_knowledge_learning_case_dispose'));
  assert.ok(plain.tools.get('platform_knowledge_candidates'));
});

test('R6 生成面：候选读取不能经 search 侧门绕过，projections 也只在复盘 profile 暴露', async (t) => {
  const generation = harness(t, {}, { reviewTools: false });
  const byState = await call(generation.tools, 'platform_knowledge_search', { ...scope, states: ['CANDIDATE'] });
  assert.equal(byState.ok, false);
  assert.equal(byState.error, 'KNOWLEDGE_REVIEW_SCOPE_REQUIRED');
  const includeCandidates = await call(generation.tools, 'platform_knowledge_search', { ...scope, includeCandidates: true });
  assert.equal(includeCandidates.ok, false);
  assert.equal(includeCandidates.error, 'KNOWLEDGE_REVIEW_SCOPE_REQUIRED');
  const activeOnly = await call(generation.tools, 'platform_knowledge_search', { ...scope, states: ['ACTIVE'] });
  assert.equal(activeOnly.ok, undefined, JSON.stringify(activeOnly));
  assert.ok(Array.isArray(activeOnly.items));
  const projections = await call(generation.tools, 'platform_knowledge_projections', scope);
  assert.equal(projections.ok, false);
  assert.equal(projections.error, 'KNOWLEDGE_REVIEW_SCOPE_REQUIRED');
});

test('生成面默认不暴露复盘工具：reviewTools 未开启时个案/候选/dispose 与 knowledge-review 技能都不注册', (t) => {
  const registered = [];
  const generation = harness(t, {
    skills: { register: (skill) => { registered.push(skill); return () => {}; } },
  }, { reviewTools: false });
  assert.equal(generation.tools.get('platform_knowledge_learning_cases'), undefined);
  assert.equal(generation.tools.get('platform_knowledge_learning_case_dispose'), undefined);
  assert.equal(generation.tools.get('platform_knowledge_candidates'), undefined);
  assert.equal(registered.length, 0, '生成面不注册复盘技能');
  // 普通检索与状态工具不受影响。
  assert.ok(generation.tools.get('platform_knowledge_search'));
  assert.ok(generation.tools.get('platform_knowledge_status'));
});

test('复盘投影仅返回声明范围内的单项目，缺少项目、未获授权均拒绝', async (t) => {
  const { tools, service } = harness(t);
  openPendingCase(service, 'visible-projection');
  service.captureFromProjection({ ...context, projectId: 'other' }, {
    event: { eventId: 'hidden-projection', contributor: 'platform-control', projectionVersion: '1',
      kind: 'run.failed', runId: 'hidden' },
  });
  const tool = 'platform_knowledge_projections';
  assert.ok(tools.get(tool).parameters.required.includes('projectId'));
  const result = await call(tools, tool, scope);
  assert.deepEqual(result.projections.map(row => row.eventId), ['visible-projection']);
  await assert.rejects(call(tools, tool, { pluginId: context.pluginId }), { code: 'INVALID_ARGS' });
  assert.equal((await call(tools, tool, { ...scope, projectId: 'other' })).error, 'KNOWLEDGE_PROJECT_OUT_OF_SCOPE');
});
