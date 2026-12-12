import assert from 'node:assert/strict';
import test from 'node:test';
import type { ExecutionEnvironmentInput } from '../src/view-models/execution-environment.js';
import { executionEnvironmentView } from '../src/view-models/execution-environment.js';
import type { KnowledgeCitationInput } from '../src/view-models/knowledge-citation.js';
import { isCitationComplete, knowledgeCitationView } from '../src/view-models/knowledge-citation.js';
import {
  ISSUE_CATEGORIES,
  ISSUE_REVISION_CONFLICT,
  IssueRevisionConflictError,
  answerIssue,
  classifyIssue,
  humanTodoEntries,
} from '../src/view-models/issues.js';
import type { IssueCategory, IssueOwningSide, WorkbenchIssue } from '../src/view-models/issues.js';
import type { ModelRouteState } from '../src/view-models/model-route.js';
import { modelRouteState } from '../src/view-models/model-route.js';
import type { PlanActivityInput } from '../src/view-models/plan-activity.js';
import { buildPlanActivityView } from '../src/view-models/plan-activity.js';
import type { ViewModelLang } from '../src/view-models/view-model-strings.js';
import {
  ROLE_LABEL_STRINGS,
  SCENARIO_LABEL_STRINGS,
  VIEW_MODEL_STRINGS,
  roleLabelKeys,
  scenarioLabelKeys,
  translateRoleLabel,
  translateScenarioLabel,
  translateViewModelString,
  viewModelStringKeys,
} from '../src/view-models/view-model-strings.js';

const ENV_FIELDS: readonly (keyof ExecutionEnvironmentInput)[] = [
  'node',
  'location',
  'workDirectory',
  'executionDirectory',
  'materialReferences',
  'outputPath',
];

const fullEnv: ExecutionEnvironmentInput = {
  node: 'dsh-runner-1',
  location: 'zone-cn-1',
  workDirectory: '/srv/runs/w1',
  executionDirectory: '/srv/exec/w1',
  materialReferences: ['/data/protocol.pdf', '/data/batch.csv'],
  outputPath: '/srv/out/w1',
};

const withoutEnvField = (omitted: keyof ExecutionEnvironmentInput): ExecutionEnvironmentInput => {
  const rest: ExecutionEnvironmentInput = { ...fullEnv };
  delete rest[omitted];
  return rest;
};

const fullCitation: KnowledgeCitationInput = {
  source: 'SOP-7 §3',
  applicability: '常温片剂',
  counterExamples: ['冷冻保存片剂'],
  validationScope: '2024-Q3 批次',
};

const CITATION_FIELDS: readonly (keyof KnowledgeCitationInput)[] = [
  'source',
  'applicability',
  'counterExamples',
  'validationScope',
];

const makeIssue = (overrides: Partial<WorkbenchIssue> = {}): WorkbenchIssue => ({
  id: 'issue',
  category: 'clarification',
  revision: 2,
  ...overrides,
});

const conflictIsIssueRevision = (error: unknown): boolean =>
  error instanceof IssueRevisionConflictError && error.code === ISSUE_REVISION_CONFLICT;

test('WB-08: all six execution-environment items are shown when recorded', () => {
  const view = executionEnvironmentView(fullEnv);
  assert.deepEqual(
    view.map((field) => field.key),
    ['env.node', 'env.location', 'env.workDirectory', 'env.executionDirectory', 'env.materialReferences', 'env.outputPath'],
  );
  assert.deepEqual(
    view.map((field) => field.value),
    ['dsh-runner-1', 'zone-cn-1', '/srv/runs/w1', '/srv/exec/w1', '/data/protocol.pdf; /data/batch.csv', '/srv/out/w1'],
  );
});

test('WB-08: the execution directory is its own field, distinct from location and the work directory', () => {
  // 控制面只给目录事实：executionDirectory 单独成行，location 不传就如实为 null。
  const view = executionEnvironmentView({
    workDirectory: '/srv/runs/w9',
    executionDirectory: '/srv/exec/w9',
  });
  assert.equal(view.find((field) => field.key === 'env.executionDirectory')?.value, '/srv/exec/w9');
  assert.equal(view.find((field) => field.key === 'env.workDirectory')?.value, '/srv/runs/w9');
  assert.equal(view.find((field) => field.key === 'env.location')?.value, null);
});

test('WB-08: any missing execution-environment item is honestly null, not fabricated', () => {
  for (const omitted of ENV_FIELDS) {
    const view = executionEnvironmentView(withoutEnvField(omitted));
    const missing = view.find((field) => field.value === null);
    assert.ok(missing, `omitting ${omitted} must leave exactly one null field`);
    assert.equal(missing.key, `env.${omitted}`);
    assert.equal(view.filter((field) => field.value !== null).length, 5);
  }
  const emptyList = executionEnvironmentView({ ...fullEnv, materialReferences: [] });
  assert.equal(emptyList.find((field) => field.key === 'env.materialReferences')?.value, null);
});

test('WB-08: client-supplied paths are display-only — no authorization verdict exists', () => {
  const clientInput: ExecutionEnvironmentInput = {
    node: 'client-claims-node',
    location: 'client-claims-zone',
    workDirectory: 'C:\\Users\\ops\\runs',
    materialReferences: ['C:\\secret\\protocol.pdf'],
    outputPath: 'D:\\out\\w1',
  };
  const view = executionEnvironmentView(clientInput);
  assert.equal(view.length, 6);
  for (const field of view) {
    assert.deepEqual(Object.keys(field).sort(), ['key', 'value']);
    assert.ok(!field.key.toLowerCase().includes('auth'), `unexpected authorization field: ${field.key}`);
  }
  // 同一客户端输入重复求值结果一致：不存在随调用变化的授权结论。
  assert.deepEqual(executionEnvironmentView(clientInput), view);
});

test('KNW-17: a citation with all four elements is complete and every element is known', () => {
  const view = knowledgeCitationView(fullCitation);
  assert.equal(view.length, 4);
  assert.deepEqual(
    view.map((element) => element.key),
    ['citation.source', 'citation.applicability', 'citation.counterExamples', 'citation.validationScope'],
  );
  assert.ok(view.every((element) => element.known && element.value !== null));
  assert.equal(isCitationComplete(view), true);
});

test('KNW-17: each missing citation element is honestly unknown and breaks completeness', () => {
  for (const omitted of CITATION_FIELDS) {
    const rest: KnowledgeCitationInput = { ...fullCitation };
    delete rest[omitted];
    const view = knowledgeCitationView(rest);
    const unknown = view.find((element) => !element.known);
    assert.ok(unknown, `omitting ${omitted} must leave one unknown element`);
    assert.equal(unknown.value, null);
    assert.equal(isCitationComplete(view), false);
  }
});

test('WB-02: each of the four issue categories resolves to its own owning side and owner', () => {
  const expected: Record<IssueCategory, IssueOwningSide> = {
    'clarification': 'asking-operator',
    'native-authorization': 'platform-administrator',
    'environment-failure': 'environment-operator',
    'business-review': 'business-reviewer',
  };
  for (const category of ISSUE_CATEGORIES) {
    const classified = classifyIssue(makeIssue({ category, workId: 'w1', runId: 'r1' }));
    assert.equal(classified.category, category);
    assert.equal(classified.owningSide, expected[category]);
    assert.ok(classified.owner !== '');
  }
  assert.equal(classifyIssue(makeIssue({ category: 'environment-failure', assignee: 'ops-wang' })).owner, 'ops-wang');
  assert.equal(classifyIssue(makeIssue({ category: 'environment-failure' })).owner, 'environment-operator');
});

test('WB-02: only business-review tier A1 reaches the human to-do list', () => {
  const issues = [
    makeIssue({ id: 'a1', category: 'business-review', tier: 'A1' }),
    makeIssue({ id: 'a2', category: 'business-review', tier: 'A2' }),
    makeIssue({ id: 'a3', category: 'business-review', tier: 'A3' }),
    makeIssue({ id: 'no-tier', category: 'business-review' }),
    makeIssue({ id: 'clarify', category: 'clarification' }),
    makeIssue({ id: 'auth', category: 'native-authorization' }),
    makeIssue({ id: 'env', category: 'environment-failure' }),
  ];
  assert.deepEqual(
    humanTodoEntries(issues).map((entry) => entry.id),
    ['a1'],
  );
});

test('WB-02: answering is protected by revision — stale submissions conflict, current ones apply', () => {
  const open = makeIssue({ id: 'q1', category: 'business-review', tier: 'A1', revision: 2 });
  assert.throws(() => answerIssue(open, { expectedRevision: 1, revision: 2, answer: '过期的回答' }), conflictIsIssueRevision);
  assert.throws(() => answerIssue(open, { expectedRevision: 2, revision: 3, answer: '过期的回答' }), conflictIsIssueRevision);
  assert.equal(open.revision, 2);
  const answered = answerIssue(open, { expectedRevision: 2, revision: 2, answer: '同意放行' });
  assert.equal(answered.revision, 3);
  assert.deepEqual(answered.answers, [{ revision: 2, answer: '同意放行' }]);
  assert.throws(() => answerIssue(answered, { expectedRevision: 2, revision: 2, answer: '再次过期' }), conflictIsIssueRevision);
});

test('MDL-01: the four model-route states are distinguishable and empty facts stay unknown', () => {
  assert.equal(modelRouteState({ declared: true }), 'declared');
  assert.equal(modelRouteState({ declared: true, configured: true }), 'configured');
  assert.equal(modelRouteState({ declared: true, configured: true, probed: true }), 'probed');
  assert.equal(modelRouteState({ declared: true, configured: true, probed: true, succeeded: true }), 'succeeded');
  assert.equal(modelRouteState({}), 'unknown');
  assert.equal(modelRouteState({ declared: false, configured: false, probed: false, succeeded: false }), 'unknown');
  assert.equal(modelRouteState({ succeeded: true }), 'succeeded');
  const states: readonly ModelRouteState[] = ['declared', 'configured', 'probed', 'succeeded', 'unknown'];
  assert.equal(new Set(states).size, 5);
});

test('I18-01/NFR-10: every view-model string key exists in both zh and en with no strays', () => {
  const keys = viewModelStringKeys();
  assert.equal(keys.length, 37);
  for (const key of keys) {
    assert.equal(typeof VIEW_MODEL_STRINGS.zh[key], 'string', `missing zh copy: ${key}`);
    assert.equal(typeof VIEW_MODEL_STRINGS.en[key], 'string', `missing en copy: ${key}`);
    assert.equal(translateViewModelString('zh', key).fallback, false, `zh served with fallback: ${key}`);
    assert.equal(translateViewModelString('en', key).fallback, false, `en served with fallback: ${key}`);
  }
  const langs: readonly ViewModelLang[] = ['zh', 'en'];
  for (const lang of langs) {
    for (const key of Object.keys(VIEW_MODEL_STRINGS[lang])) {
      assert.ok(keys.includes(key), `stray copy key not in the key list: ${key}`);
    }
  }
});

test('I18-01/NFR-10: every view field, issue category and route state has a copy key', () => {
  for (const field of executionEnvironmentView(fullEnv)) {
    assert.equal(translateViewModelString('zh', field.key).fallback, false);
  }
  for (const element of knowledgeCitationView(fullCitation)) {
    assert.equal(translateViewModelString('en', element.key).fallback, false);
  }
  for (const category of ISSUE_CATEGORIES) {
    assert.equal(translateViewModelString('zh', `issue.category.${category}`).fallback, false);
  }
  const routeStateKeys: readonly string[] = [
    'model.route.declared',
    'model.route.configured',
    'model.route.probed',
    'model.route.succeeded',
    'model.route.unknown',
  ];
  for (const key of routeStateKeys) {
    assert.equal(translateViewModelString('en', key).fallback, false);
  }
});

test('I18-01/NFR-10: a missing entry falls back to the other language and is marked', () => {
  const zhOnly = {
    zh: { 'citation.source': '来源' },
    en: {},
  };
  assert.deepEqual(translateViewModelString('en', 'citation.source', zhOnly), { text: '来源', fallback: true });
  assert.deepEqual(translateViewModelString('zh', 'test.neither', zhOnly), { text: 'test.neither', fallback: true });
  const enOnly = {
    zh: {},
    en: { 'citation.source': 'Source' },
  };
  assert.deepEqual(translateViewModelString('zh', 'citation.source', enOnly), { text: 'Source', fallback: true });
  assert.deepEqual(translateViewModelString('en', 'citation.source', enOnly), { text: 'Source', fallback: false });
  assert.notEqual(translateViewModelString('zh', 'citation.source').text, '');
});

test('WB-01: a server-trimmed plan-activity payload is displayed as-is — the client never trims twice', () => {
  // 服务端已按查看者裁剪：报文里只剩允许可见的目标与工件。客户端 viewer 只带角色标识、
  // 不带 visibleRoles/visibleProjectIds，所以这些可见项必须原样保留（删任何一项都是二次裁剪）。
  const input: PlanActivityInput = {
    workId: 'w-trimmed',
    roleGoals: [{ roleId: 'drafter', goal: '起草 DVP 第 3 版', projectId: 'p-1' }],
    artifacts: [{ artifactId: 'dvp-v3', revision: 3, reviewConclusion: '通过', projectId: 'p-1' }],
    decisionSummary: '映射缺失先保留已证实行',
  };
  const view = buildPlanActivityView(input, { role: 'operator' });
  assert.deepEqual(view.roleGoals.map((goal) => goal.roleId), ['drafter']);
  assert.deepEqual(view.artifacts.map((artifact) => artifact.artifactId), ['dvp-v3']);
  assert.deepEqual(view.removedKeys, [], 'server-trimmed payload must not lose visible items client-side');
  assert.equal(view.decisionSummary, '映射缺失先保留已证实行');
});

test('I18-01: role and scenario labels exist in both languages and a missing entry falls back to the id, marked', () => {
  const roles = roleLabelKeys();
  const scenarios = scenarioLabelKeys();
  assert.ok(roles.length > 0, 'role labels must not be empty');
  assert.ok(scenarios.length > 0, 'scenario labels must not be empty');
  for (const roleId of roles) {
    assert.equal(translateRoleLabel('zh', roleId).fallback, false, `missing zh role label: ${roleId}`);
    assert.equal(translateRoleLabel('en', roleId).fallback, false, `missing en role label: ${roleId}`);
  }
  for (const scenarioId of scenarios) {
    assert.equal(translateScenarioLabel('zh', scenarioId).fallback, false, `missing zh scenario label: ${scenarioId}`);
    assert.equal(translateScenarioLabel('en', scenarioId).fallback, false, `missing en scenario label: ${scenarioId}`);
  }
  // 两语言键集合一致：zh 有词而 en 缺词会被上面的 fallback 断言挡住；这里再钉住反向。
  assert.deepEqual(Object.keys(ROLE_LABEL_STRINGS.en).sort(), roles.slice().sort());
  assert.deepEqual(Object.keys(SCENARIO_LABEL_STRINGS.en).sort(), scenarios.slice().sort());
  assert.equal(translateRoleLabel('zh', 'drafter').text, '起草人');
  assert.equal(translateRoleLabel('en', 'drafter').text, 'Drafter');
  assert.equal(translateScenarioLabel('en', 'form-design').text, 'Form design');
  // 缺条目：回退 id 本身并标 fallback，不渲染空串。
  assert.deepEqual(translateRoleLabel('en', 'new-role'), { text: 'new-role', fallback: true });
  assert.deepEqual(translateScenarioLabel('zh', 'new-scenario'), { text: 'new-scenario', fallback: true });
  const zhOnlyRoles = { zh: { drafter: '起草人' }, en: {} };
  assert.deepEqual(translateRoleLabel('en', 'drafter', zhOnlyRoles), { text: '起草人', fallback: true });
});
