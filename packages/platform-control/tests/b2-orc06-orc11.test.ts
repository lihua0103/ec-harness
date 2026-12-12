/** 批次 2：ORC-06（场景最大深度 + 受审计扩限）与 ORC-11（片段来源固定 + 摘要守卫）。
 *  纯内核用例覆盖深度/来源/摘要三项判定；服务用例只打真实入口（extendWorkBudget /
 *  recordRunContextSummary），验证写入、拒绝与审计。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OrchestrationPlan, PlanStep } from '@ec-clinical/platform-runtime';
import { PlatformControlService, type RunExecutor, type RunLaunch } from '../src/service.js';
import { PlatformError } from '../src/registry.js';
import type { Principal } from '../src/policy.js';
import { planDepthOf, depthLimitViolation } from '../src/orchestration/plan-depth.js';
import { pinSegmentSource } from '../src/orchestration/context-source.js';
import { guardContextSummary } from '../src/orchestration/summary-guard.js';
import { mergeBudgetExtension, workBudgetExtensionOf } from '../src/autonomy/budget-extension.js';
import { parseScenario } from '../src/scenarios/scenario-schema.js';
import { draft } from './helpers.js';

const operator: Principal = { actorId: 'session:b2', kind: 'operator' };
const codeOf = (action: () => void): string => {
  try {
    action();
  } catch (error) {
    assert.ok(error instanceof PlatformError);
    return error.code;
  }
  throw new Error('expected PlatformError');
};

const stepOf = (stepId: string, dependsOn: readonly string[] = []): PlanStep => ({
  stepId,
  roleId: 'role.producer',
  dependsOn,
  inputs: [],
  outputs: [`out-${stepId}`],
  alternativeTools: [],
  evidenceRefs: [],
  doneWhen: { predicateIds: [`p-${stepId}`] },
  budget: { tokens: 100, durationMs: 1000 },
  started: false,
});

const planOf = (steps: readonly PlanStep[]): Pick<OrchestrationPlan, 'steps'> => ({ steps });

class NoopExecutor implements RunExecutor {
  readonly kind = 'b2-noop';
  async dispatch(input: { launchId?: string; fencingToken?: number }): Promise<RunLaunch> {
    return {
      launchId: input.launchId ?? 'launch-b2',
      fencingToken: input.fencingToken ?? 1,
    };
  }
  async cancel(): Promise<boolean> {
    return true;
  }
}

test('ORC-06: 计划深度按依赖链计最长链，超场景最大深度给出违反事实', () => {
  assert.equal(planDepthOf(planOf([stepOf('a')])), 1);
  assert.equal(planDepthOf(planOf([stepOf('a'), stepOf('b', ['a']), stepOf('c', ['b'])])), 3);
  assert.equal(planDepthOf(planOf([stepOf('a'), stepOf('b', ['a']), stepOf('c', ['a'])])), 2);
  assert.equal(depthLimitViolation(planOf([stepOf('a'), stepOf('b', ['a'])]), undefined), null);
  assert.deepEqual(depthLimitViolation(planOf([stepOf('a'), stepOf('b', ['a'])]), 1), { depth: 2, maxDepth: 1 });
  assert.equal(depthLimitViolation(planOf([stepOf('a')]), 1), null);
});

const codeOfType = (action: () => void): string => {
  try {
    action();
  } catch (error) {
    return String((error as { code?: unknown }).code);
  }
  throw new Error('expected error');
};

test('ORC-06: 场景预算的 maxDepth 可声明、必须为正整数', () => {
  const base = {
    id: 'scenario.depth',
    apps: ['app.depth'],
    inputArtifacts: ['case'],
    deliverables: ['report'],
    defaultFormation: 'single-direct',
    requiredRoles: ['role.producer'],
    riskLevel: 'D20',
    verification: { status: 'pending' },
  } as const;
  const parsed = parseScenario({
    ...base,
    budget: { maxTokensPerStep: 500, maxTotalTokens: 1200, maxWallMs: 30000, maxDepth: 2 },
  });
  assert.equal(parsed.budget?.maxDepth, 2);
  for (const maxDepth of [0, -1, 1.5]) {
    assert.equal(codeOfType(() => parseScenario({
      ...base,
      budget: { maxTokensPerStep: 500, maxTotalTokens: 1200, maxWallMs: 30000, maxDepth },
    })), 'SCENARIO_INVALID');
  }
});

test('ORC-11: 片段来源必须可固定（文档 + 修订 + 摘要）；缺一即不可装入', () => {
  const digest = 'a'.repeat(64);
  assert.deepEqual(pinSegmentSource(undefined), { ok: false, code: 'CONTEXT_SEGMENT_SOURCE_MISSING' });
  assert.equal(pinSegmentSource({ documentId: ' ', revision: 1, digest }).ok, false);
  assert.equal(pinSegmentSource({ documentId: 'doc-1', revision: 0, digest }).ok, false);
  assert.equal(pinSegmentSource({ documentId: 'doc-1', revision: 1, digest: 'not-a-digest' }).ok, false);
  assert.deepEqual(pinSegmentSource({ documentId: 'doc-1', revision: 2, digest }), {
    ok: true,
    source: { documentId: 'doc-1', revision: 2, digest },
  });
});

test('ORC-11: 摘要缺任一强制内容即拒绝，只给获准索引且不驱动判定', () => {
  const complete = {
    forbiddenConditions: ['不得写入受监管记录'],
    counterexamples: ['上一轮误把候选当定稿'],
    license: '内部使用',
    missingEvidenceAction: '标明缺证并升级 A1',
    resumeFrom: 'doc-1@rev2#seg3',
  };
  const accepted = guardContextSummary(complete);
  assert.equal(accepted.accepts, true);
  const rejected = guardContextSummary({ ...complete, counterexamples: [], resumeFrom: '  ' });
  assert.equal(rejected.accepts, false);
  if (!rejected.accepts) {
    assert.deepEqual(rejected.missing, ['counterexamples', 'resumeFrom']);
    assert.equal(rejected.display, 'APPROVED_INDEX_ONLY');
    assert.equal(rejected.drivesJudgement, false);
  }
});

test('ORC-06: 扩限只上调、必带原因，写入登记并留审计', async () => {
  const root = await mkdtemp(join(tmpdir(), 'b2-ext-'));
  const service = new PlatformControlService(
    join(root, 'control.sqlite'),
    new NoopExecutor(),
    undefined,
    { requireArtifacts: false },
  );
  try {
    service.registerApp(draft(), operator);
    service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operator);
    const work = service.createWork(
      { projectId: 'SYN-B2', appId: 'listing', appVersion: '1.0.0', title: '扩限' },
      operator,
    );
    const result = service.extendWorkBudget(work.workId, { maxTokens: 200000 }, '实测确认需要更多 token', operator);
    assert.equal(result.records.length, 1);
    assert.equal(result.records[0]?.field, 'maxTokens');
    assert.equal(result.records[0]?.next, 200000);
    assert.deepEqual(workBudgetExtensionOf(service.database, work.workId), { maxTokens: 200000 });
    assert.ok(service.audit(0, 100, operator).items.some((item) => item.action === 'WORK_BUDGET_EXTENDED'));
    // 只允许上调：下调或原地不动都拒绝，且不新增登记。
    assert.equal(codeOf(() => service.extendWorkBudget(work.workId, { maxTokens: 100 }, '下调', operator)), 'BUDGET_EXTENSION_INVALID');
    assert.equal(codeOf(() => service.extendWorkBudget(work.workId, { maxTokens: 200000 }, '原地', operator)), 'BUDGET_EXTENSION_INVALID');
    assert.equal(codeOf(() => service.extendWorkBudget(work.workId, {}, '空维度', operator)), 'BUDGET_EXTENSION_INVALID');
    assert.equal(codeOf(() => service.extendWorkBudget(work.workId, { maxSteps: 99 }, '  ', operator)), 'BUDGET_EXTENSION_INVALID');
    assert.deepEqual(workBudgetExtensionOf(service.database, work.workId), { maxTokens: 200000 });
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('ORC-11: 摘要登记入口拒绝不完整摘要并留审计，完整摘要按 Run 落库', async () => {
  const root = await mkdtemp(join(tmpdir(), 'b2-summary-'));
  const service = new PlatformControlService(
    join(root, 'control.sqlite'),
    new NoopExecutor(),
    undefined,
    { requireArtifacts: false },
  );
  try {
    service.registerApp(draft(), operator);
    service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operator);
    const work = service.createWork(
      { projectId: 'SYN-B2', appId: 'listing', appVersion: '1.0.0', title: '摘要' },
      operator,
    );
    const run = service.createWorkRun(work.workId, { goal: '产出' }, operator);
    assert.equal(codeOf(() => service.recordRunContextSummary(run.runId, {
      forbiddenConditions: ['不得写入受监管记录'],
      counterexamples: [],
      license: '',
      missingEvidenceAction: '',
      resumeFrom: '',
    }, operator)), 'CONTEXT_SUMMARY_INCOMPLETE');
    const actions = service.audit(0, 100, operator).items.map((item) => item.action);
    assert.ok(actions.includes('RUN_CONTEXT_SUMMARY_REJECTED'));
    assert.ok(!actions.includes('RUN_CONTEXT_SUMMARY_ACCEPTED'));
    const accepted = service.recordRunContextSummary(run.runId, {
      forbiddenConditions: ['不得写入受监管记录'],
      counterexamples: ['候选被当定稿'],
      license: '内部使用',
      missingEvidenceAction: '标明缺证并升级 A1',
      resumeFrom: 'doc-1@rev2#seg3',
    }, operator);
    assert.equal(accepted.accepted, true);
    const row = service.database.prepare('SELECT body FROM run_context_summaries WHERE run_id=?').get(run.runId);
    assert.ok(row !== undefined);
    assert.match(String(row.body), /resumeFrom/);
    assert.ok(service.audit(0, 100, operator).items.some((item) => item.action === 'RUN_CONTEXT_SUMMARY_ACCEPTED'));
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('ORC-06: 合并扩限只抬高不降低，缺登记时原样返回', () => {
  const base = { maxSteps: 8, maxTokens: 1000, maxDurationMs: 60000, maxRetries: 1, maxConcurrency: 2 };
  assert.deepEqual(mergeBudgetExtension(base, undefined), base);
  assert.equal(mergeBudgetExtension(base, { maxTokens: 5000 }).maxTokens, 5000);
  assert.equal(mergeBudgetExtension(base, { maxTokens: 1 }).maxTokens, 1000);
  assert.equal(mergeBudgetExtension(base, { maxSteps: 10 }).maxSteps, 10);
});
