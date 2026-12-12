// WP-03 登记校验的合成自测：只用构造数据做反例，不读真实登记、不执行真实样例命令。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { judgeSampleRun, validateDecisionSwitches, validateInvariantSamples } from './lib/wp03-registries.mjs';

const ALL_SLOT_IDS = ['PLT-03', 'PLT-04', 'PLT-05', 'PLT-06', 'PLT-07', 'PLT-08', 'PLT-09', 'PLT-10'];
const WORK_PACKAGE_IDS = ['WP-08', 'WP-09', 'WP-10', 'WP-12', 'WP-16', 'WP-18', 'WP-21'];
const SLOT_WP_BY_ID = { 'KNW-01': 'WP-08', 'KNW-08': 'WP-09', 'KNW-09': 'WP-09', 'KNW-12': 'WP-10', 'KNW-13': 'WP-12', 'KNW-14': 'WP-11', 'KNW-16': 'WP-18', 'PRJ-03': 'WP-08', 'I18-02': 'WP-21', 'REL-05': 'WP-18', 'STG-08': 'WP-16', 'STG-12': 'WP-16' };
const SWITCH_CONTEXT = { workPackageIds: WORK_PACKAGE_IDS, slotWpById: SLOT_WP_BY_ID };

function executableEntry(id) {
  return {
    id,
    violation: `${id} 的违反原文`,
    verifiedInBatch: 'WP-03',
    samples: [{ sampleId: `${id}-S1`, kind: 'test', title: `${id} 反例`, package: '.', command: 'node --version', expectOutput: 'v25', rejection: `${id} 的拒绝信号` }],
  };
}

function deferredEntry(id, batch) {
  return {
    id,
    violation: `${id} 的违反原文`,
    verifiedInBatch: batch,
    samples: [{ sampleId: `${id}-N1`, kind: 'not-run', title: `${id} 反例（待 ${batch}）`, rejection: `${id} 的拒绝信号`, batch, owner: '控制面' }],
  };
}

function validInvariantSamples() {
  return ['PLT-03', 'PLT-04', 'PLT-05', 'PLT-07', 'PLT-08'].map(executableEntry)
    .concat([['PLT-06', 'B1c'], ['PLT-09', 'B1a'], ['PLT-10', 'B1c']].map(([id, batch]) => deferredEntry(id, batch)));
}

function switchEntry(id, latestDecisionPoint, relatedRequirements, otherSourceIds = []) {
  return {
    id,
    title: `${id} 的标题`,
    adr: id === 'P-O' ? null : `ADR for ${id}`,
    decision: `${id} 的决定原文`,
    activation: `${id} 的生效原文`,
    ownerRoles: ['知识负责人'],
    relatedRequirements,
    otherSourceIds,
    latestDecisionPoint,
    switch: { name: `${id.toLowerCase()}.toggle`, default: 'off', enforcedBy: null, enforcementNote: '已强制（packages/platform-control/src/autonomy/decision-policy.ts:196-200）' },
  };
}

function validSwitches() {
  return [
    switchEntry('P-K', 'WP-09', ['KNW-08', 'KNW-09', 'KNW-13']),
    switchEntry('P-B', 'WP-10', ['KNW-12']),
    switchEntry('P-O', 'WP-10', []),
    switchEntry('P-T', 'WP-16', ['STG-08', 'STG-12'], ['REG-13']),
    switchEntry('P-X', 'WP-08', ['KNW-01', 'KNW-14', 'PRJ-03']),
    switchEntry('P-R', 'WP-18', ['REL-05'], ['GOV-03']),
    switchEntry('P-G', 'WP-18', ['KNW-16', 'I18-02']),
  ];
}

test('完整的合成样例登记与开关登记都无问题', () => {
  assert.deepEqual(validateInvariantSamples(validInvariantSamples(), { slotIds: ALL_SLOT_IDS }), []);
  assert.deepEqual(validateDecisionSwitches(validSwitches(), SWITCH_CONTEXT), []);
});

test('反例：缺一条 PLT 被指出', () => {
  const broken = validInvariantSamples().filter((entry) => entry.id !== 'PLT-07');
  const problems = validateInvariantSamples(broken, { slotIds: ALL_SLOT_IDS });
  assert.ok(problems.some((problem) => problem.includes('缺少不变量 PLT-07')), problems.join('；'));
});

test('反例：样例没有拒绝信号被指出', () => {
  const broken = validInvariantSamples();
  delete broken[0].samples[0].rejection;
  const problems = validateInvariantSamples(broken, { slotIds: ALL_SLOT_IDS });
  assert.ok(problems.some((problem) => problem.includes('拒绝信号')), problems.join('；'));
});

test('反例：not-run 样例没有批次被指出', () => {
  const broken = validInvariantSamples();
  delete broken.find((entry) => entry.id === 'PLT-06').samples[0].batch;
  const problems = validateInvariantSamples(broken, { slotIds: ALL_SLOT_IDS });
  assert.ok(problems.some((problem) => problem.includes('PLT-06') && problem.includes('batch')), problems.join('；'));
});

test('反例：id 不在需求台账被指出', () => {
  const problems = validateInvariantSamples(validInvariantSamples(), { slotIds: ALL_SLOT_IDS.filter((id) => id !== 'PLT-09') });
  assert.ok(problems.some((problem) => problem.includes('PLT-09 不在需求台账')), problems.join('；'));
});

test('反例：开关默认不是 off 被指出', () => {
  const broken = validSwitches();
  broken[0].switch.default = 'on';
  const problems = validateDecisionSwitches(broken, SWITCH_CONTEXT);
  assert.ok(problems.some((problem) => problem.includes('P-K') && problem.includes('off')), problems.join('；'));
});

test('反例：最晚决定点不是台账工作包被指出', () => {
  const broken = validSwitches();
  broken[1].latestDecisionPoint = 'WP-99';
  const problems = validateDecisionSwitches(broken, SWITCH_CONTEXT);
  assert.ok(problems.some((problem) => problem.includes('P-B') && problem.includes('WP-99')), problems.join('；'));
});

test('反例：缺负责人被指出', () => {
  const broken = validSwitches();
  broken[6].ownerRoles = [];
  const problems = validateDecisionSwitches(broken, SWITCH_CONTEXT);
  assert.ok(problems.some((problem) => problem.includes('P-G') && problem.includes('负责人')), problems.join('；'));
});

test('反例：最晚决定点不是相关需求的最小工作包被指出', () => {
  const broken = validSwitches();
  broken[0].latestDecisionPoint = 'WP-12';
  const problems = validateDecisionSwitches(broken, SWITCH_CONTEXT);
  assert.ok(problems.some((problem) => problem.includes('P-K') && problem.includes('WP-09')), problems.join('；'));
});

test('反例：relatedRequirements 含台账不存在的编号被指出，otherSourceIds 不受台账校验', () => {
  const broken = validSwitches();
  broken[3].relatedRequirements = ['STG-08', 'REG-13'];
  const problems = validateDecisionSwitches(broken, SWITCH_CONTEXT);
  assert.ok(problems.some((problem) => problem.includes('P-T') && problem.includes('REG-13') && problem.includes('不在需求台账')), problems.join('；'));
  assert.ok(!problems.some((problem) => problem.includes('GOV-03')), problems.join('；'));
});

test('不提供 slotWpById 时只查最晚决定点是否为合法工作包', () => {
  assert.deepEqual(validateDecisionSwitches(validSwitches(), { workPackageIds: WORK_PACKAGE_IDS }), []);
});

test('反例：enforcementNote 仍写「只登记」或没写代码位置被指出', () => {
  const broken = validSwitches();
  broken[2].switch.enforcementNote = '本批只登记，未在代码中强制';
  broken[3].switch.enforcementNote = '已强制';
  const problems = validateDecisionSwitches(broken, SWITCH_CONTEXT);
  assert.ok(problems.some((problem) => problem.includes('P-O') && problem.includes('enforcementNote')), problems.join('；'));
  assert.ok(problems.some((problem) => problem.includes('P-T') && problem.includes('enforcementNote')), problems.join('；'));
  assert.ok(!problems.some((problem) => problem.includes('P-K')), problems.join('；'));
});

test('样例判定：退出码 0 且命中期望输出才 PASS', () => {
  assert.deepEqual(judgeSampleRun({ exitCode: 0, outputText: '✔ 反例 (1ms)', expectOutput: '反例' }), { matched: true, status: 'PASS' });
  assert.equal(judgeSampleRun({ exitCode: 0, outputText: '✔ 其他', expectOutput: '反例' }).status, 'FAIL');
  assert.equal(judgeSampleRun({ exitCode: 1, outputText: '反例', expectOutput: '反例' }).status, 'FAIL');
});
