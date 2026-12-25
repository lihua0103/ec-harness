// Phase 0 自动验证/激活边界 + 冲突检测 + role 维度检索（KNOWLEDGE-UPGRADE-PLAN-20261221 P0 K-01/02/05、QA-2）。
// 覆盖：显式风险分级默认口径、scenario_method 不自动激活、新旧知识冲突怀疑不自动激活、
// 撤回后冲突解除可重新入队、自动 ACTIVE 事件可查询、role 过滤正反例与未覆盖显式降级、
// 重复落库幂等、任务租约并发冲突与执行器中断恢复一致性。
// 全部使用合成字符串与临时库，不涉及任何临床/业务数据。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService } from '../src/service.ts';
import { AUTO_VALIDATION_SUITE_ID, createAutoKnowledgeValidatorFactory } from '../src/auto-validation.ts';
import { enqueueValidationTask } from '../src/validation-task.ts';
import { autoActivationEligible, classifyKnowledgeRisk, riskReasonOf } from '../src/applicability/risk.ts';
import { roleFilterMeta, roleVerdict } from '../src/applicability/role-narrowing.ts';
import { edcTagsFromBinding } from '../src/learning/edc-tagging.ts';

const context = { pluginId: 'synthetic', orgId: 'org-synthetic', region: 'region-synthetic' };
const scopeCtx = { ...context, projectId: 'project-synthetic' };
const operator = { actorId: 'operator-synthetic', kind: 'operator', orgId: context.orgId, region: context.region };

function fixture(t, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'pk-risk-role-'));
  const service = new KnowledgeService(join(root, 'db.sqlite'), { safetyChecker: () => 'ALLOW', ...options });
  t.after(() => { service.close(); rmSync(root, { recursive: true, force: true }); });
  service.registerDefaultValidatorFactory(AUTO_VALIDATION_SUITE_ID, createAutoKnowledgeValidatorFactory());
  return service;
}

const baseDraft = (knowledgeId, overrides = {}) => ({
  knowledgeId,
  scope: 'plugin',
  pluginId: context.pluginId,
  orgId: context.orgId,
  region: context.region,
  kind: 'technical_method',
  title: 'Synthetic candidate',
  problemSignal: 'Synthetic problem signal',
  cause: 'Synthetic cause',
  method: 'Trim synthetic whitespace',
  scenarios: [],
  edc: [],
  topics: ['retrieval'],
  preconditions: ['Synthetic precondition'],
  notApplicable: [],
  counterexamples: [JSON.stringify({ input: ' a ', expected: 'a' })],
  sources: ['safe-abstraction/synthetic-cases'],
  claims: ['Trimmed synthetic strings equal their trimmed form'],
  ...overrides,
});

const insertCandidate = (service, draft) => {
  const record = service.store.insert(draft, 0);
  assert.equal(record.state, 'CANDIDATE');
  const queued = enqueueValidationTask(service.store, {
    context,
    record,
    validatorId: AUTO_VALIDATION_SUITE_ID,
    approvedValidatorIds: [AUTO_VALIDATION_SUITE_ID],
  });
  assert.equal(queued, true, '任务入队');
  return record;
};

let openCaseSeq = 0;
// learningCaseOpen 按 (pluginId, eventId, hypothesisKey) 幂等重放同一案子；这里每个用例各自要
// 独立的 PENDING 个案，eventId/runId 必须逐次唯一，否则第二次 open 复用已 PROPOSED 的案子，
// captureSafeAbstract 报 LEARNING_CASE_ALREADY_PROPOSED。
const openCase = (service) => {
  openCaseSeq += 1;
  const eventId = `run-synthetic-${openCaseSeq}`;
  return service.learningCaseOpen(scopeCtx, {
    sourceEvent: { eventId, contributor: 'platform-control', projectionVersion: '1', kind: 'run.failed', runId: eventId },
    hypothesisKey: 'PENDING_ANALYSIS',
  }).case.caseId;
};

const payload = (caseId, overrides = {}) => ({
  schemaVersion: 1,
  idempotencyKey: randomUUID(),
  sourceCaseId: caseId,
  topics: ['retrieval', 'governance'],
  abstraction: {
    applicability: ['Synthetic whitespace strings'],
    method: 'Trim whitespace',
    validationStrategy: 'Trimmed synthetic strings equal their trimmed form',
    limitations: ['Not a semantic validator'],
    syntheticCases: [{ input: ' a ', expected: 'a' }],
    version: '1.0.0',
  },
  ...overrides,
});

test('显式风险分级默认口径：technical/edc 为 LOW，scenario 为 MEDIUM，project_decision 与未知 kind 为 HIGH', () => {
  assert.equal(classifyKnowledgeRisk({ kind: 'technical_method' }), 'LOW');
  assert.equal(classifyKnowledgeRisk({ kind: 'edc_method' }), 'LOW');
  assert.equal(classifyKnowledgeRisk({ kind: 'scenario_method' }), 'MEDIUM');
  assert.equal(classifyKnowledgeRisk({ kind: 'project_decision' }), 'HIGH');
  // 未知/缺失 kind 失败关闭：绝不静默当低风险。
  assert.equal(classifyKnowledgeRisk({ kind: 'mystery_kind' }), 'HIGH');
  assert.equal(classifyKnowledgeRisk({}), 'HIGH');
  assert.equal(riskReasonOf({ kind: 'mystery_kind' }), 'KIND_UNKNOWN');
  assert.equal(autoActivationEligible({ kind: 'technical_method' }), true);
  assert.equal(autoActivationEligible({ kind: 'edc_method' }), true);
  assert.equal(autoActivationEligible({ kind: 'scenario_method' }), false);
  assert.equal(autoActivationEligible({ kind: 'project_decision' }), false);
  // role 判定纯函数：UNTAGGED 对任何岗位适用。
  assert.equal(roleVerdict({}, 'role-dm').verdict, 'UNTAGGED');
  assert.equal(roleVerdict({ roles: ['role-dm'] }, 'role-dm').verdict, 'APPLICABLE');
  assert.equal(roleVerdict({ roles: ['role-stat'] }, 'role-dm').verdict, 'ROLE_MISMATCH');
  // 元数据：tagged=0 显式降级标记（不静默），固化字段名。
  assert.deepEqual(roleFilterMeta('role-dm', { tagged: 0, untagged: 2, mismatch: 0 }), {
    requested: 'role-dm', applied: false, taggedScanned: 0, untaggedScanned: 2, excluded: 0,
    degraded: 'ROLE_DIMENSION_NOT_COVERED',
  });
  // kind 不再恒 technical_method：Run 绑定带 EDC 时推导 edc_method（存量空绑定仍 technical_method）。
  assert.equal(edcTagsFromBinding({ edc: 'rave' }).kind, 'edc_method');
  assert.equal(edcTagsFromBinding(undefined).kind, undefined);
});

test('scenario_method 候选被自动激活风险边界拒绝：任务 DEAD、候选保持 CANDIDATE、留风险边界事件', async (t) => {
  const service = fixture(t);
  const record = insertCandidate(service, baseDraft('synthetic.scenario-method', { kind: 'scenario_method' }));
  const drained = await service.drainValidationTasks({ limit: 5, maxAttempts: 1 });
  assert.deepEqual(drained, { claimed: 1, activated: 0, notActivated: 0, retried: 0, dead: 1 });
  assert.equal(service.get(context, record.knowledgeId).state, 'CANDIDATE');
  const task = service.validationTasks(operator)[0];
  assert.equal(task.state, 'DEAD');
  assert.equal(task.reason, 'KNOWLEDGE_AUTO_ACTIVATION_RISK_GATE');
  const events = service.events(context, record.knowledgeId).items;
  const gate = events.find((event) => event.operation === 'KNOWLEDGE_AUTO_ACTIVATION_RISK_GATE');
  assert.ok(gate, '留存风险边界事件');
  assert.equal(gate.details.risk, 'MEDIUM');
  assert.equal(gate.details.reason, 'KIND_SCENARIO_METHOD');
});

test('新旧知识冲突怀疑：同题名 ACTIVE 在场时候选不自动激活并留冲突事件；撤回旧知识后可重新入队激活', async (t) => {
  const service = fixture(t);
  const first = insertCandidate(service, baseDraft('synthetic.conflict-first'));
  const drainedFirst = await service.drainValidationTasks({ limit: 5 });
  assert.equal(drainedFirst.activated, 1);
  assert.equal(service.get(context, first.knowledgeId).state, 'ACTIVE');
  // 自动 ACTIVE 落 knowledge_events 且可查询（executor 标识可追溯到自动泵）。
  const activation = service.events(context, first.knowledgeId).items.find((event) => event.operation === 'ACTIVE');
  assert.ok(activation, 'ACTIVE 事件可查询');
  assert.equal(activation.details.executorId, 'validator:platform-auto');

  const second = insertCandidate(service, baseDraft('synthetic.conflict-second'));
  const drainedSecond = await service.drainValidationTasks({ limit: 5 });
  assert.deepEqual(drainedSecond, { claimed: 1, activated: 0, notActivated: 1, retried: 0, dead: 0 });
  assert.equal(service.get(context, second.knowledgeId).state, 'CANDIDATE');
  const task = service.validationTasks(operator).find((row) => row.knowledgeId === second.knowledgeId);
  assert.equal(task.state, 'COMPLETED');
  assert.equal(task.outcome, 'NOT_ACTIVATED');
  assert.equal(task.detail.reason, 'CONFLICT_SUSPECTED');
  const conflictEvent = service.events(context, second.knowledgeId).items
    .find((event) => event.operation === 'KNOWLEDGE_CONFLICT_SUSPECTED');
  assert.ok(conflictEvent, '留存冲突怀疑事件');
  assert.deepEqual(conflictEvent.details.conflictWith,
    [{ knowledgeId: first.knowledgeId, revision: first.revision, title: first.title, basis: 'SAME_TITLE' }]);

  // 一键撤回复用既有状态机：旧知识 REVOKED 留撤回事件；冲突解除后新的同题候选可正常自动激活。
  service.setState(context, first.knowledgeId, first.revision, 'REVOKED', 'Synthetic revoke');
  assert.equal(service.get(context, first.knowledgeId).state, 'REVOKED');
  assert.ok(service.events(context, first.knowledgeId).items.some((event) => event.operation === 'REVOKED'), '撤回事件可查询');
  const third = insertCandidate(service, baseDraft('synthetic.conflict-third'));
  const drainedThird = await service.drainValidationTasks({ limit: 5 });
  assert.deepEqual(drainedThird, { claimed: 1, activated: 1, notActivated: 0, retried: 0, dead: 0 });
  assert.equal(service.get(context, third.knowledgeId).state, 'ACTIVE');
});

const captureWithRole = (service, roleId) => {
  const caseId = openCase(service);
  return service.captureSafeAbstract({ ...scopeCtx, roleId }, payload(caseId));
};

test('capture 写入岗位 roles；同查询不同 roleId 结果可区分；未声明 roles 的记录全岗位适用', (t) => {
  const service = fixture(t);
  const dm = captureWithRole(service, 'role-dm');
  assert.equal(dm.status, 'DELIVERED');
  assert.deepEqual(service.get(scopeCtx, dm.knowledgeId).roles, ['role-dm']);
  const stat = captureWithRole(service, 'role-stat');
  assert.deepEqual(service.get(scopeCtx, stat.knowledgeId).roles, ['role-stat']);
  const shared = insertCandidate(service, baseDraft('synthetic.role-untagged'));
  assert.equal(shared.roles, undefined);

  const states = ['CANDIDATE'];
  const forDm = service.search(context, { query: '', roleId: 'role-dm', states });
  assert.equal(forDm.roleFilter.requested, 'role-dm');
  assert.equal(forDm.roleFilter.applied, true);
  assert.equal(forDm.roleFilter.degraded, undefined);
  const dmIds = forDm.items.map((item) => item.knowledgeId).sort();
  assert.deepEqual(dmIds, [dm.knowledgeId, shared.knowledgeId].sort(), '岗位匹配 + 未声明岗位都保留');
  assert.ok(forDm.excludedReasons.some((row) => row.knowledgeId === stat.knowledgeId && row.reason === 'ROLE_NOT_APPLICABLE'));

  // 正反例：同一查询换 roleId 结果可区分。
  const forStat = service.search(context, { query: '', roleId: 'role-stat', states });
  assert.deepEqual(forStat.items.map((item) => item.knowledgeId).sort(),
    [stat.knowledgeId, shared.knowledgeId].sort());
  assert.notEqual(forDm.resultDigest, forStat.resultDigest);

  // 未覆盖角色：候选池无任何 roles 声明时显式降级不过滤并标记。
  const lone = fixture(t);
  const untagged = insertCandidate(lone, baseDraft('synthetic.lone-untagged'));
  const degraded = lone.search(context, { query: '', roleId: 'role-any', states: ['CANDIDATE'] });
  assert.equal(degraded.roleFilter.applied, false);
  assert.equal(degraded.roleFilter.degraded, 'ROLE_DIMENSION_NOT_COVERED');
  assert.deepEqual(degraded.items.map((item) => item.knowledgeId), [untagged.knowledgeId]);
});

test('role 过滤在 FTS/子串两条检索路径上口径一致', (t) => {
  const service = fixture(t);
  const dm = captureWithRole(service, 'role-dm');
  const stat = captureWithRole(service, 'role-stat');
  const termOptions = { query: 'synthetic', roleId: 'role-dm', states: ['CANDIDATE'] };
  const filtered = service.search(context, termOptions);
  assert.equal(filtered.roleFilter.applied, true);
  assert.deepEqual(filtered.items.map((item) => item.knowledgeId).sort(), [dm.knowledgeId].sort());
  assert.ok(filtered.excludedReasons.some((row) => row.knowledgeId === stat.knowledgeId && row.reason === 'ROLE_NOT_APPLICABLE'));
});

test('重复落库幂等：同一 idempotencyKey 重复捕获返回同一知识且 duplicate 标记', (t) => {
  const service = fixture(t);
  const caseId = openCase(service);
  // parseSafeCapture 只接受 UUID v4 形状的幂等键（src/safety.ts）：固定用同一合法 v4 UUID 验证重放幂等。
  const fixedKey = '123e4567-e89b-42d3-a456-426614174000';
  const first = service.captureSafeAbstract(scopeCtx, payload(caseId, { idempotencyKey: fixedKey }));
  assert.equal(first.status, 'DELIVERED');
  const second = service.captureSafeAbstract(scopeCtx, payload(caseId, { idempotencyKey: fixedKey }));
  assert.equal(second.status, 'DELIVERED');
  assert.equal(second.duplicate, true);
  assert.equal(second.knowledgeId, first.knowledgeId);
  assert.equal(service.validationTasks(operator).length, 1, '不重复入队');
});

test('自动 ACTIVE 并发冲突：任务租约互斥，第二个执行者领不到同一任务', async (t) => {
  const service = fixture(t);
  insertCandidate(service, baseDraft('synthetic.lease-race'));
  const now = new Date();
  const leaseUntil = new Date(now.getTime() + 60_000).toISOString();
  const claimed = service.store.validationTaskClaim('validator:a', now.toISOString(), leaseUntil);
  assert.ok(claimed, '第一个执行者领取成功');
  const stolen = service.store.validationTaskClaim('validator:b', now.toISOString(), leaseUntil);
  // PG 存储实现（src/pg/store/validation.ts validationTaskClaim）无任务可领时返回 undefined（非 null）。
  assert.equal(stolen, undefined, '租约期内第二个执行者领不到同一任务');
});

test('中断恢复一致性：执行器崩溃后租约过期，新执行者可接管并完成自动激活', async (t) => {
  const service = fixture(t);
  const record = insertCandidate(service, baseDraft('synthetic.crash-recovery'));
  const crashedAt = new Date();
  const leaseUntil = new Date(crashedAt.getTime() + 60_000).toISOString();
  const claimed = service.store.validationTaskClaim('validator:crashed', crashedAt.toISOString(), leaseUntil);
  assert.ok(claimed, '崩溃前任务已被领取');
  // 租约过期后由新执行者接管：候选最终 ACTIVE，一致（不丢任务、不重复激活）。
  const recovered = await service.drainValidationTasks({
    now: new Date(crashedAt.getTime() + 120_000),
    executorId: 'validator:recovered',
  });
  assert.deepEqual(recovered, { claimed: 1, activated: 1, notActivated: 0, retried: 0, dead: 0 });
  assert.equal(service.get(context, record.knowledgeId).state, 'ACTIVE');
  assert.equal(service.validationTasks(operator).length, 1);
});

test("DEV-05：任务租户谓词显式——orgId='' 的任务不跨租户扫 ACTIVE 冲突", async (t) => {
  const service = fixture(t);
  // 他租户（org-x）ACTIVE 同题名在场：冲突检测按租户命名空间隔离，空租户任务绝不可见。
  const otherCtx = { ...context, orgId: 'org-x' };
  // 候选记录必须与任务同一租户命名空间（K-14）：org-x 任务在 org-x 下找不到他租户记录只会 DEAD。
  const otherRecord = service.store.insert(baseDraft('synthetic.tenant-x-title', { orgId: 'org-x' }), 0);
  assert.equal(enqueueValidationTask(service.store, {
    context: otherCtx, record: otherRecord,
    validatorId: AUTO_VALIDATION_SUITE_ID, approvedValidatorIds: [AUTO_VALIDATION_SUITE_ID],
  }), true);
  const drainedOther = await service.drainValidationTasks({ limit: 5 });
  assert.equal(drainedOther.activated, 1);

  // 空租户任务同题名候选：旧实现把 '' 折叠成 undefined 丢租户谓词 → 误判 CONFLICT_SUSPECTED；
  // 修复后 scoped 按 K-14 显式 '' 谓词，只匹配 ''/NULL 旧行，正常自动激活。
  const blankCtx = { ...context, orgId: '' };
  // 夹具：draft.orgId 必须过 schema.identifier（'' 非法 → KNOWLEDGE_ID_INVALID），
  // 空租户行以 orgId 缺省落库（org_id NULL），scoped 的 COALESCE(org_id,'')='' 谓词按 K-14 命中。
  const blankRecord = service.store.insert(baseDraft('synthetic.tenant-blank-title', { orgId: undefined }), 0);
  assert.equal(enqueueValidationTask(service.store, {
    context: blankCtx, record: blankRecord,
    validatorId: AUTO_VALIDATION_SUITE_ID, approvedValidatorIds: [AUTO_VALIDATION_SUITE_ID],
  }), true);
  const drained = await service.drainValidationTasks({ limit: 5 });
  assert.equal(drained.activated, 1, '空租户任务不因他租户同题名被冲突怀疑拦下');
});
