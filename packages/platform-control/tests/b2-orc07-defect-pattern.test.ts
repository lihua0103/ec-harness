/** 批次 2 ORC-07：QC 发现 → 缺陷模式候选（同类反复出现）→ 独立验证 → 责任岗位预检清单。
 *  纯内核用例已在 defect-pattern.test 覆盖；这里只打服务入口与队形泵的真实注入。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OrchestrationPlan, PlanStep } from '@ec-clinical/platform-runtime';
import { PlatformControlService, type RunExecutor, type RunLaunch, type RunOutcome } from '../src/service.js';
import { verifyCandidate } from '../src/review/defect-pattern.js';
import { PlatformError } from '../src/registry.js';
import type { Principal } from '../src/policy.js';
import { parseScenario, type Scenario } from '../src/scenarios/scenario-schema.js';
import { createScenarioRegistry } from '../src/scenarios/scenario-registry.js';
import { draft } from './helpers.js';

const operator: Principal = { actorId: 'session:orc07', kind: 'operator' };
const supervisor: Principal = { actorId: 'service:orc07', kind: 'service' };

class FindingExecutor implements RunExecutor {
  readonly kind = 'b2-orc07-findings';
  async dispatch(input: { launchId?: string; fencingToken?: number }): Promise<RunLaunch> {
    const outcome: RunOutcome = {
      status: 'succeeded',
      exitProven: true,
      cleanedUp: true,
      finishReason: 'completed',
      descendantsDone: true,
      consumedThrough: 1,
      findings: [
        { key: 'AE.S01', kind: 'issue', severity: 'error', summary: 'AE 起止日期缺失时未拦截' },
        { key: 'AE.I01', kind: 'issue', severity: 'info', summary: '可补充说明' },
      ],
    };
    return {
      launchId: input.launchId ?? 'launch-orc07',
      fencingToken: input.fencingToken ?? 1,
      outcome: Promise.resolve(outcome),
    };
  }
  async cancel(): Promise<boolean> {
    return true;
  }
}

const waitForTerminal = async (service: PlatformControlService, runId: string): Promise<string> => {
  for (let attempt = 0; attempt < 300; attempt++) {
    const state = service.getRun(runId, operator).snapshot.state;
    if (['SUCCEEDED', 'FAILED', 'CANCELLED', 'UNKNOWN'].includes(state)) return state;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('run did not reach a terminal state');
};

const codeOf = (action: () => unknown): string => {
  try {
    action();
  } catch (error) {
    assert.ok(error instanceof PlatformError);
    return error.code;
  }
  throw new Error('expected PlatformError');
};

const scenarioOf = (id: string): Scenario => parseScenario({
  id,
  apps: ['ec.dvp'],
  inputArtifacts: ['case'],
  deliverables: ['report'],
  defaultFormation: 'single-direct',
  requiredRoles: ['clinical.dm'],
  riskLevel: 'D20',
  verification: { status: 'pending' },
});

const stepOf = (stepId: string): PlanStep => ({
  stepId,
  roleId: 'clinical.dm',
  dependsOn: [],
  inputs: ['case'],
  outputs: ['report'],
  alternativeTools: [],
  evidenceRefs: [],
  doneWhen: { predicateIds: [`p-${stepId}`] },
  budget: { tokens: 100, durationMs: 1000 },
  started: false,
});

const planOf = (scenarioId: string): OrchestrationPlan => ({
  schema: 'dsh.orchestration-plan/1',
  planId: 'plan-orc07',
  version: 1,
  scenarioId,
  predicateRegistryRevision: 'control-generated/1',
  steps: [stepOf('execute')],
  budget: { maxSteps: 4, maxTokens: 10000, maxDurationMs: 60000, maxRetries: 1, maxConcurrency: 1 },
});

const setup = async () => {
  const root = await mkdtemp(join(tmpdir(), 'b2-orc07-'));
  const registry = createScenarioRegistry({ roleExists: () => true });
  const scenario = scenarioOf('scenario.orc07');
  registry.register(scenario, { purpose: 'evaluation' });
  const service = new PlatformControlService(join(root, 'control.sqlite'), new FindingExecutor(), undefined, {
    scenarios: registry,
    requireArtifacts: false,
  });
  service.registerApp(draft('ec.dvp'), operator);
  service.setDefaultRelease('ec.dvp', '1.0.0', { expectedRevision: null }, operator);
  service.setFormationEnabled(true);
  const work = service.createWork(
    { projectId: 'SYN-B2', appId: 'ec.dvp', appVersion: '1.0.0', title: '缺陷模式' },
    operator,
  );
  return { root, service, work, scenario };
};

test('ORC-07: 候选需同类反复出现才可验证，验证后的模式进入责任岗位预检清单', async () => {
  const { root, service, work } = await setup();
  try {
    const first = service.createWorkRun(work.workId, { goal: '第一次' }, operator);
    await service.dispatchRun(first.runId, first.snapshot.revision, supervisor);
    assert.equal(await waitForTerminal(service, first.runId), 'SUCCEEDED');
    const proposed = service.proposeDefectPatterns(first.runId, { ownerRoleId: 'clinical.dm' }, operator);
    assert.equal(proposed.items.length, 1, '只有 error 级发现成为候选');
    const pattern = proposed.items[0]!;
    assert.equal(pattern.occurrences, 1);
    assert.equal(pattern.state, 'CANDIDATE');
    // 只出现一次：不允许验证；自证由内核拒绝（C-43：服务端已不再接收自填 verifierRoleId，
    // 独立岗位约束在内核层断言）。
    assert.equal(codeOf(() => service.verifyDefectPattern(pattern.patternId, {
      accepted: true, note: '同意',
    }, operator)), 'DEFECT_PATTERN_NOT_RECURRING');
    assert.equal(codeOf(() => verifyCandidate({
      id: 'synthetic-1', status: 'CANDIDATE', findingKey: 'AE.S01', kind: 'error', summary: 's',
      ownerRoleId: 'clinical.dm', sourceRunId: 'synthetic-run', proposedAt: '2026-12-21T00:00:00.000Z',
    }, { verifierRoleId: 'clinical.dm', accepted: false, note: '误报', at: '2026-12-21T00:00:01.000Z' })),
    'DEFECT_PATTERN_SELF_VERIFIED');
    // 同类再次出现：同一发现键累加发生次数。
    const second = service.createWorkRun(work.workId, { goal: '第二次' }, operator);
    await service.dispatchRun(second.runId, second.snapshot.revision, supervisor);
    assert.equal(await waitForTerminal(service, second.runId), 'SUCCEEDED');
    const again = service.proposeDefectPatterns(second.runId, { ownerRoleId: 'clinical.dm' }, operator);
    assert.equal(again.items[0]?.patternId, pattern.patternId, '同类候选复用同一行');
    assert.equal(again.items[0]?.occurrences, 2);
    const verified = service.verifyDefectPattern(pattern.patternId, {
      accepted: true, note: '同类复现，接受为模式',
    }, operator);
    assert.equal(verified.state, 'VERIFIED');
    assert.equal(verified.verifiedBy, operator.role ?? operator.actorId, '验证人取服务端主体，不取请求体');
    const precheck = service.defectPrecheck('clinical.dm', operator);
    assert.equal(precheck.length, 1);
    assert.equal(precheck[0]?.findingKey, 'AE.S01');
    assert.deepEqual(service.defectPrecheck('clinical.qc', operator), [], '其他岗位的清单不受影响');
    const actions = service.audit(0, 100, operator).items.map((item) => item.action);
    assert.ok(actions.includes('DEFECT_PATTERN_PROPOSED'));
    assert.ok(actions.includes('DEFECT_PATTERN_VERIFIED'));
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('ORC-07: 队形泵把已验证模式作为责任岗位预检清单注入步骤 Run 输入', async () => {
  const { root, service, work, scenario } = await setup();
  try {
    const run = service.createWorkRun(work.workId, { goal: '产出一个发现' }, operator);
    await service.dispatchRun(run.runId, run.snapshot.revision, supervisor);
    await waitForTerminal(service, run.runId);
    const pattern = service.proposeDefectPatterns(run.runId, { ownerRoleId: 'clinical.dm' }, operator).items[0]!;
    const second = service.createWorkRun(work.workId, { goal: '再产出一个发现' }, operator);
    await service.dispatchRun(second.runId, second.snapshot.revision, supervisor);
    await waitForTerminal(service, second.runId);
    service.proposeDefectPatterns(second.runId, { ownerRoleId: 'clinical.dm' }, operator);
    service.verifyDefectPattern(pattern.patternId, {
      accepted: true, note: '同类复现',
    }, operator);

    service.startWorkFormation(work.workId, { scenarioId: scenario.id, plan: planOf(scenario.id) }, operator);
    const pumped = await service.pumpFormations(operator);
    assert.equal(pumped.launched, 1);
    const view = service.getWorkFormation(work.workId, operator);
    const stepRunId = view.steps[0]?.activeRunId;
    assert.ok(stepRunId !== undefined);
    const input = service.getRun(stepRunId!, operator).input as {
      contextSegments?: Array<{ kind?: string; roleId?: string; items?: Array<{ patternId?: string }> }>;
    };
    assert.ok(Array.isArray(input.contextSegments));
    const precheckEntry = input.contextSegments!.find((entry) => entry.kind === 'precheck');
    assert.ok(precheckEntry !== undefined, '预检条目应随步骤 Run 输入冻结');
    assert.equal(precheckEntry?.roleId, 'clinical.dm');
    assert.equal(precheckEntry?.items?.[0]?.patternId, pattern.patternId);
    assert.ok(service.audit(0, 100, operator).items.some((item) => item.action === 'FORMATION_PRECHECK_INJECTED'));
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});
