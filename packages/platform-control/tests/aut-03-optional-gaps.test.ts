/** AUT-03 用例：四类缺口 → 四种处置的正确配对，以及「缺可选信息可带标注继续草拟」在生产路径
 *  （队形启动 → 计划草拟）上真的落地：可选缺口不转等待、不误拒，标注随审计留存。
 *  另三类处置的既有证据在 decision-gate / fal-07-decision-wait 用例里，这里只钉住配对关系。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DECISION_GAP_DISPOSITION,
  dispositionOf,
  optionalGapContinuation,
  optionalScenarioGaps,
} from '../src/autonomy/decision-gap.js';
import { createScenarioRegistry, type ScenarioRegistry } from '../src/scenarios/scenario-registry.js';
import { parseScenario, type Scenario } from '../src/scenarios/scenario-schema.js';
import { PlatformControlService, type RunExecutor } from '../src/service.js';
import type { Principal } from '../src/policy.js';
import { draft, withDescriptor } from './helpers.js';

const operator: Principal = { actorId: 'session:aut-03', kind: 'operator' };

const scenarioOf = (id: string, extra: Record<string, unknown> = {}): Scenario => parseScenario({
  id,
  apps: ['ec.dvp'],
  inputArtifacts: ['case'],
  deliverables: ['report'],
  defaultFormation: 'single-direct',
  requiredRoles: ['clinical.dm'],
  riskLevel: 'D20',
  verification: { status: 'pending' },
  ...extra,
});

/** 录音执行器：派发即返回在途句柄，不产生结局，用例只关心建 Run 与审计。 */
const recordingExecutor: RunExecutor = {
  kind: 'recording',
  async dispatch(input) {
    return { launchId: input.launchId ?? 'launch', fencingToken: input.fencingToken ?? 1 };
  },
  async cancel() {
    return true;
  },
};

test('AUT-03: 四类缺口与四种处置一一对应（可选→继续、禁止→拒绝、缺授权→关闭、业务判断→等待）', () => {
  assert.equal(dispositionOf('optional'), 'continue');
  assert.equal(dispositionOf('forbidden'), 'reject');
  assert.equal(dispositionOf('authority_unavailable'), 'close');
  assert.equal(dispositionOf('business_judgement'), 'wait');
  // 对照表本身也钉住：把可选缺口映射成等待或拒绝等于新开一条超时放行路径，必须当场暴露。
  assert.deepEqual({ ...DECISION_GAP_DISPOSITION }, {
    optional: 'continue',
    forbidden: 'reject',
    authority_unavailable: 'close',
    business_judgement: 'wait',
  });
});

test('AUT-03: 场景未声明的可选字段给出缺口与双语标注，声明齐全时为空', () => {
  const bare = optionalScenarioGaps(scenarioOf('scenario.aut03.bare'));
  assert.deepEqual(bare.map((gap) => gap.code), [
    'scenario.allowedRoles',
    'scenario.defaultAutonomy',
    'scenario.budget',
    'scenario.notes',
    'scenario.independenceConstraints',
    'scenario.knowledgePolicy',
  ]);
  for (const gap of bare) {
    assert.ok(gap.zh.trim().length > 0, `${gap.code} 缺中文标注`);
    assert.ok(gap.en.trim().length > 0, `${gap.code} 缺英文标注`);
  }

  const declared = optionalScenarioGaps(scenarioOf('scenario.aut03.full', {
    allowedRoles: ['clinical.dm', 'clinical.qc'],
    defaultAutonomy: 'A2',
    budget: { maxTokensPerStep: 500, maxTotalTokens: 1200, maxWallMs: 30000 },
    notes: '合成场景：无可核验事项',
    independenceConstraints: { reviewerMustDifferFromWritingRoles: true, reviewerMustBePeerRun: true },
    knowledgePolicy: { allowedTopics: [], candidatesExcluded: true, citationsRequired: true },
  }));
  assert.deepEqual(declared, []);
});

test('AUT-03: 可选缺口一律继续草拟，重复码只留一条标注，空清单仍是继续', () => {
  const gaps = optionalScenarioGaps(scenarioOf('scenario.aut03.dedupe'));
  const single = optionalGapContinuation([gaps[0]!]);
  assert.equal(single.conclusion, 'continue');
  assert.deepEqual(single.codes, ['scenario.allowedRoles']);

  const many = optionalGapContinuation([...gaps, ...gaps]);
  assert.equal(many.conclusion, 'continue');
  assert.deepEqual(many.codes, gaps.map((gap) => gap.code));
  assert.equal(many.annotations.length, gaps.length);

  assert.deepEqual(optionalGapContinuation([]), { conclusion: 'continue', codes: [], annotations: [] });
});

test('AUT-03: 队形启动在可选字段缺省时继续草拟并把标注写进审计（不转等待、不误拒）', async () => {
  const registry: ScenarioRegistry = createScenarioRegistry({ roleExists: () => true });
  const bare = scenarioOf('scenario.aut03.bare');
  const full = scenarioOf('scenario.aut03.full', {
    allowedRoles: ['clinical.dm', 'clinical.qc'],
    defaultAutonomy: 'A2',
    budget: { maxTokensPerStep: 500, maxTotalTokens: 1200, maxWallMs: 30000 },
    notes: '合成场景：无可核验事项',
    independenceConstraints: { reviewerMustDifferFromWritingRoles: true, reviewerMustBePeerRun: true },
    knowledgePolicy: { allowedTopics: [], candidatesExcluded: true, citationsRequired: true },
  });
  registry.register(bare, { purpose: 'evaluation' });
  registry.register(full, { purpose: 'evaluation' });
  const root = await mkdtemp(join(tmpdir(), 'dsh-aut-03-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), recordingExecutor, undefined, {
    scenarios: registry,
    requireArtifacts: false,
  });
  try {
    service.registerApp(withDescriptor(draft('ec.dvp'), { defaultScenario: bare.id }), operator);
    service.setDefaultRelease('ec.dvp', '1.0.0', { expectedRevision: null }, operator);
    service.setFormationEnabled(true);

    const bareWork = service.createWork(
      { projectId: 'SYN-AUT-03', appId: 'ec.dvp', appVersion: '1.0.0', title: '可选缺口' },
      operator,
    );
    const bareView = service.startWorkFormation(bareWork.workId, { scenarioId: bare.id }, operator);
    assert.ok(bareView.steps.length > 0, '可选缺口不得阻断草拟');
    const started = service.audit(0, 100, operator).items.find((entry) => entry.action === 'FORMATION_STARTED');
    assert.ok(started !== undefined, '队形应已启动');
    const gapRows = service.audit(0, 100, operator).items
      .filter((entry) => entry.action === 'FORMATION_STARTED_WITH_OPTIONAL_GAPS');
    assert.equal(gapRows.length, 1);
    assert.equal(gapRows[0]!.target, started!.target, '可选缺口标注行应与启动行指向同一队形');
    const details = gapRows[0]!.details as { conclusion: string; gaps: string[]; annotations: Array<{ zh: string }> };
    assert.equal(details.conclusion, 'continue');
    assert.deepEqual(details.gaps, [
      'scenario.allowedRoles',
      'scenario.defaultAutonomy',
      'scenario.budget',
      'scenario.notes',
      'scenario.independenceConstraints',
      'scenario.knowledgePolicy',
    ]);
    assert.equal(details.annotations.length, details.gaps.length);

    // 声明齐全的场景：草拟照旧，但不写可选缺口行（没有缺口就不该有标注）。
    const fullWork = service.createWork(
      { projectId: 'SYN-AUT-03-FULL', appId: 'ec.dvp', appVersion: '1.0.0', title: '可选字段齐全' },
      operator,
    );
    service.startWorkFormation(fullWork.workId, { scenarioId: full.id }, operator);
    const rowsAfterFull = service.audit(0, 100, operator).items
      .filter((entry) => entry.action === 'FORMATION_STARTED_WITH_OPTIONAL_GAPS');
    assert.equal(rowsAfterFull.length, 1, '可选字段齐全时不得新增缺口标注行');
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});
