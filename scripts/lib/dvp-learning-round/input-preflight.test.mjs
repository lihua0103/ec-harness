/** input-preflight DVP9R2 纯函数单测：只用宿主式普通值快照与注入样本，无 fs、无探针、
 *  不触碰文件系统；机械断言状态 0/1/2 语义、offlineMatch 仅 0 真、trainingAuthorized 恒
 *  false、输出不回显路径与文件名、快照绑定后不可变、请求自证（额外字段/访问器/继承/
 *  调用方摘要/伪清单/伪探针）一律 2、非符号链接重解析与硬链逐级拒。 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DVP_INPUT_APPROVED_CATEGORIES,
  DVP_INPUT_CANONICAL_DIR_BY_CATEGORY,
  DVP_INPUT_CANONICAL_SUFFIX_BY_CATEGORY,
  DVP_INPUT_EXPLICIT_APPROVAL_CATEGORIES,
  DVP_INPUT_FIXED_ROOT,
  DVP_INPUT_OFFLINE_MATCH_STATUS,
  DVP_INPUT_TRUSTED_PROJECTS,
  createInputPreflight,
} from './input-preflight.mjs';

const PROJECT = '2021-CP101-DVP-DSH';
const ROUND = 'R1';
const SHA_PLAN = 'a'.repeat(64);
const SHA_ALS = 'c'.repeat(64);
const SHA_CRF = 'b'.repeat(64);
const PLAN_NAME = 'dvp-desens-plan-r1.csv';
const ALS_NAME = 'dvp-als-map-r1.csv';
const CRF_NAME = 'dvp-blank-crf-r1.pdf';

function dirLevel(name) {
  return { kind: 'dir', name, reparsePoint: false };
}

function fileLevel(name) {
  return { hardLinks: 1, kind: 'file', name, reparsePoint: false, regular: true };
}

function approvalSnapshot(overrides = {}) {
  return {
    files: [
      { approved: true, category: 'desensitize-plan', dir: 'desensitize-plan', name: PLAN_NAME, sha256: SHA_PLAN },
      { approved: false, category: 'als', dir: 'als', name: ALS_NAME, sha256: SHA_ALS },
      { approved: true, category: 'blank-crf', dir: 'blank-crf', name: CRF_NAME, sha256: SHA_CRF },
    ],
    fixedRoot: DVP_INPUT_FIXED_ROOT,
    project: PROJECT,
    round: ROUND,
    ...overrides,
  };
}

function observationRecord(name, category, project = PROJECT, round = ROUND) {
  return {
    levels: [dirLevel(project), dirLevel(round), dirLevel(DVP_INPUT_CANONICAL_DIR_BY_CATEGORY[category]), fileLevel(name)],
    name,
    project,
    round,
  };
}

function observationSnapshot(project = PROJECT) {
  return Object.freeze([
    observationRecord(PLAN_NAME, 'desensitize-plan', project),
    observationRecord(ALS_NAME, 'als', project),
    observationRecord(CRF_NAME, 'blank-crf', project),
  ]);
}

function boundMatch(overridesApproval, overridesObservation) {
  return createInputPreflight(overridesApproval ?? approvalSnapshot(), overridesObservation ?? observationSnapshot());
}

function matchRequest(files, overrides = {}) {
  return boundMatch()({ files, project: PROJECT, round: ROUND, ...overrides });
}

function withFileEntry(index, patch, removeKeys = []) {
  const files = approvalSnapshot().files.map((entry, at) => {
    if (at !== index) return { ...entry };
    const patched = { ...entry, ...patch };
    for (const key of removeKeys) delete patched[key];
    return patched;
  });
  return approvalSnapshot({ files });
}

function withLevels(mutate) {
  const records = observationSnapshot().map((record) => ({
    ...record,
    levels: record.levels.map((level) => ({ ...level })),
  }));
  mutate(records[0].levels);
  return records;
}

test('口径常量：固定根/九名/三类/显式批准两类/状态码 0-1-2/规范目录与后缀', () => {
  assert.equal(DVP_INPUT_FIXED_ROOT, 'D:/project/company/epro/Project/EC-DVP-DSH');
  assert.deepEqual([...DVP_INPUT_TRUSTED_PROJECTS], [
    '2021-CP101-DVP-DSH',
    '3486-DVP-DSH',
    'ADG126-DVP-DSH',
    'BMD-J-001',
    'DXP-604-DSH',
    'GL-GZR-DVP-DSH',
    'HMM0110',
    'SHC-DVP-DSH',
    'zs-01-DVP-DSH',
  ]);
  assert.deepEqual([...DVP_INPUT_APPROVED_CATEGORIES], ['blank-crf', 'desensitize-plan', 'als']);
  assert.deepEqual([...DVP_INPUT_EXPLICIT_APPROVAL_CATEGORIES], ['blank-crf', 'desensitize-plan']);
  assert.deepEqual({ ...DVP_INPUT_OFFLINE_MATCH_STATUS }, { MATCHED: 0, MALFORMED: 2, UNMATCHED: 1 });
  assert.deepEqual({ ...DVP_INPUT_CANONICAL_DIR_BY_CATEGORY }, {
    'blank-crf': 'blank-crf',
    'desensitize-plan': 'desensitize-plan',
    als: 'als',
  });
  assert.deepEqual({ ...DVP_INPUT_CANONICAL_SUFFIX_BY_CATEGORY }, {
    'blank-crf': '.pdf',
    'desensitize-plan': '.csv',
    als: '.csv',
  });
  for (const constant of [DVP_INPUT_TRUSTED_PROJECTS, DVP_INPUT_APPROVED_CATEGORIES, DVP_INPUT_EXPLICIT_APPROVAL_CATEGORIES, DVP_INPUT_OFFLINE_MATCH_STATUS]) {
    assert.equal(Object.isFrozen(constant), true);
  }
});

test('绑定：合法双快照返回冻结匹配函数；缺一/含函数/访问器绑定即抛', () => {
  const match = boundMatch();
  assert.equal(typeof match, 'function');
  assert.equal(Object.isFrozen(match), true);
  assert.throws(() => createInputPreflight(approvalSnapshot(), undefined), /BIND_REJECTED:OBSERVATION:/);
  assert.throws(() => createInputPreflight(null, observationSnapshot()), /BIND_REJECTED:APPROVAL:/);
  assert.throws(() => createInputPreflight(approvalSnapshot(), { probePath() {} }), /BIND_REJECTED:OBSERVATION:/);
  assert.throws(() => createInputPreflight(() => {}, observationSnapshot()), /BIND_REJECTED:APPROVAL:/);
  const accessor = approvalSnapshot();
  Object.defineProperty(accessor, 'project', { get() { return PROJECT; } });
  assert.throws(() => createInputPreflight(accessor, observationSnapshot()), /BIND_REJECTED:APPROVAL:/);
});

test('正向：显式批准+独立观察齐备才 0 匹配', () => {
  const decision = matchRequest([{ category: 'desensitize-plan', name: PLAN_NAME }]);
  assert.deepEqual({ ...decision }, { offlineMatch: true, reasons: [], status: 0, trainingAuthorized: false });
  assert.equal(Object.isFrozen(decision), true);
  assert.equal(Object.isFrozen(decision.reasons), true);
  assert.equal(matchRequest([{ category: 'blank-crf', name: CRF_NAME }]).status, 0);
  const both = matchRequest([
    { category: 'blank-crf', name: CRF_NAME },
    { category: 'desensitize-plan', name: PLAN_NAME },
  ]);
  assert.equal(both.status, 0);
  assert.deepEqual(both.reasons, []);
});

test('九名：逐一绑定并正向匹配', () => {
  for (const project of DVP_INPUT_TRUSTED_PROJECTS) {
    const match = createInputPreflight(approvalSnapshot({ project }), observationSnapshot(project));
    const decision = match({ files: [{ category: 'desensitize-plan', name: PLAN_NAME }], project, round: ROUND });
    assert.equal(decision.status, 0, project);
  }
});

test('反向：错项目/错轮次=1 完整但不匹配且 offlineMatch 为假', () => {
  const wrongProject = matchRequest([{ category: 'desensitize-plan', name: PLAN_NAME }], { project: '9999-UNKNOWN-DVP-DSH' });
  assert.equal(wrongProject.status, 1);
  assert.ok(wrongProject.reasons.includes('PROJECT_NOT_BOUND'));
  const wrongRound = matchRequest([{ category: 'desensitize-plan', name: PLAN_NAME }], { round: 'R2' });
  assert.equal(wrongRound.status, 1);
  assert.ok(wrongRound.reasons.includes('ROUND_NOT_BOUND'));
  assert.equal(wrongRound.offlineMatch, false);
  assert.equal(wrongRound.trainingAuthorized, false);
});

test('反向：请求自证与畸形一律 2（额外字段/访问器/继承/调用方摘要/伪清单/伪探针/路径逃逸/保留别名）', () => {
  const match = boundMatch();
  const filesCases = [
    [{ category: 'desensitize-plan', name: PLAN_NAME, sha256: SHA_PLAN }],
    [{ category: 'desensitize-plan', manifest: {}, name: PLAN_NAME }],
    [{ category: 'desensitize-plan', name: PLAN_NAME, probePath() {} }],
    [{ category: 'desensitize-plan', name: '../escape.csv' }],
    [{ category: 'desensitize-plan', name: 'a\\b.csv' }],
    [{ category: 'desensitize-plan', name: 'C:evil.csv' }],
    [{ category: 'desensitize-plan', name: 'plan..r1.csv' }],
    [{ category: 'desensitize-plan', name: 'CON.csv' }],
    [{ category: 'desensitize-plan', name: 'trailing.csv.' }],
    [{ category: 'desensitize-plan', name: 123 }],
    [{ name: PLAN_NAME }],
    'not-array',
    [],
  ];
  for (const files of filesCases) {
    const decision = match({ files, project: PROJECT, round: ROUND });
    assert.equal(decision.status, 2, JSON.stringify(decision.reasons));
    assert.equal(decision.offlineMatch, false);
    assert.equal(decision.trainingAuthorized, false);
  }
  const extraField = match({ extra: 'x', files: [{ category: 'desensitize-plan', name: PLAN_NAME }], project: PROJECT, round: ROUND });
  assert.equal(extraField.status, 2);
  const inherited = Object.create({ inject: true });
  inherited.project = PROJECT;
  inherited.round = ROUND;
  inherited.files = [{ category: 'desensitize-plan', name: PLAN_NAME }];
  assert.equal(match(inherited).status, 2);
  const accessorRequest = {};
  Object.defineProperty(accessorRequest, 'project', { get() { return PROJECT; } });
  accessorRequest.round = ROUND;
  accessorRequest.files = [{ category: 'desensitize-plan', name: PLAN_NAME }];
  assert.equal(match(accessorRequest).status, 2);
  const empty = match({ files: [], project: PROJECT, round: ROUND });
  assert.equal(empty.status, 2);
  assert.ok(empty.reasons.includes('FILES_EMPTY'));
  const missingFields = match({});
  assert.equal(missingFields.status, 2);
});

test('反向：伪批准快照绑定即抛，报文仅含稳定码不回显数据', () => {
  const bindCases = [
    approvalSnapshot({ fixedRoot: 'D:/evil/root' }),
    approvalSnapshot({ project: '9999-UNKNOWN-DVP-DSH' }),
    approvalSnapshot({ round: '../R1' }),
    approvalSnapshot({ files: approvalSnapshot().files.slice(0, 2) }),
    approvalSnapshot({ extra: 1 }),
    withFileEntry(1, { approved: true }),
    withFileEntry(0, { sha256: SHA_PLAN.toUpperCase() }),
    withFileEntry(0, { sha256: 'nothex' }),
    withFileEntry(0, { dir: 'evil-dir' }),
    withFileEntry(0, { name: 'dvp-desens-plan-r1.txt' }),
    withFileEntry(0, { name: '../evil.csv' }),
    withFileEntry(0, { category: 'raw-eeg' }),
    withFileEntry(0, {}, ['approved']),
    withFileEntry(0, { approved: 'yes' }),
    withFileEntry(0, { extraKey: 1 }),
  ];
  for (const snapshot of bindCases) {
    assert.throws(() => createInputPreflight(snapshot, observationSnapshot()), (error) => {
      assert.match(error.message, /^DVP_INPUT_PREFLIGHT_BIND_REJECTED:APPROVAL:[A-Z0-9_,]+$/);
      assert.equal(/evil|9999|D:\//.test(error.message), false, error.message);
      return true;
    });
  }
});

test('反向：伪观察快照结构畸形绑定即抛（含未声明 reparse/重复身份）', () => {
  function recordMissingReparse() {
    const record = observationRecord(PLAN_NAME, 'desensitize-plan');
    record.levels = record.levels.map((level) => {
      const copy = { ...level };
      delete copy.reparsePoint;
      return copy;
    });
    return record;
  }
  const bindCases = [
    'not-array',
    [{ levels: [], name: PLAN_NAME, project: PROJECT, round: ROUND }],
    [{ name: PLAN_NAME, project: PROJECT, round: ROUND }],
    recordMissingReparse(),
    withLevels((levels) => { delete levels[3].hardLinks; }),
    withLevels((levels) => { levels[3].regular = 'yes'; }),
    withLevels((levels) => { levels[3].hardLinks = 0; }),
    [...observationSnapshot(), observationRecord(PLAN_NAME, 'desensitize-plan')],
  ];
  for (const snapshot of bindCases) {
    assert.throws(() => createInputPreflight(approvalSnapshot(), snapshot), /^Error: DVP_INPUT_PREFLIGHT_BIND_REJECTED:OBSERVATION:[A-Z0-9_,]+$/);
  }
});

test('反向：观察不合格=1（缺记录/重解析含非符号链接/硬链/非普通文件/路径链不符/层型不符）', () => {
  const request = { files: [{ category: 'desensitize-plan', name: PLAN_NAME }], project: PROJECT, round: ROUND };
  const scenarios = [
    [createInputPreflight(approvalSnapshot(), observationSnapshot().slice(1)), 'OBSERVATION_MISSING'],
    [createInputPreflight(approvalSnapshot(), withLevels((levels) => { levels[0].reparsePoint = true; })), 'OBSERVATION_REPARSE'],
    [createInputPreflight(approvalSnapshot(), withLevels((levels) => { levels[2].reparsePoint = true; })), 'OBSERVATION_REPARSE'],
    [createInputPreflight(approvalSnapshot(), withLevels((levels) => { levels[3].hardLinks = 2; })), 'OBSERVATION_HARDLINK'],
    [createInputPreflight(approvalSnapshot(), withLevels((levels) => { levels[3].regular = false; })), 'OBSERVATION_NOT_REGULAR'],
    [createInputPreflight(approvalSnapshot(), withLevels((levels) => { levels[2].name = 'wrong-dir'; })), 'OBSERVATION_PATH_MISMATCH'],
    [createInputPreflight(approvalSnapshot(), withLevels((levels) => { levels[1].kind = 'file'; })), 'OBSERVATION_LEVELS_INVALID'],
  ];
  for (const [match, code] of scenarios) {
    const decision = match(request);
    assert.equal(decision.status, 1, code);
    assert.ok(decision.reasons.includes(code), code);
    assert.equal(decision.offlineMatch, false);
  }
});

test('反向：批准不合格=1（未声明文件/非显式批准/类别不符/类别越白名单）', () => {
  const match = boundMatch();
  const scenarios = [
    [[{ category: 'desensitize-plan', name: 'undeclared-file.csv' }], 'FILE_NOT_DECLARED'],
    [[{ category: 'als', name: ALS_NAME }], 'APPROVAL_NOT_EXPLICIT'],
    [[{ category: 'blank-crf', name: PLAN_NAME }], 'CATEGORY_MISMATCH'],
    [[{ category: 'raw-eeg', name: PLAN_NAME }], 'CATEGORY_NOT_WHITELISTED'],
  ];
  for (const [files, code] of scenarios) {
    const decision = matchRequest(files);
    assert.equal(decision.status, 1, `${code} ${JSON.stringify(decision)}`);
    assert.ok(decision.reasons.includes(code), `${code} ${JSON.stringify(decision)}`);
    assert.equal(decision.trainingAuthorized, false);
  }
});

test('快照变更：绑定后改原对象不影响判定（内部深拷贝冻结）', () => {
  const approval = approvalSnapshot();
  const observation = observationSnapshot();
  const match = createInputPreflight(approval, observation);
  const request = { files: [{ category: 'desensitize-plan', name: PLAN_NAME }], project: PROJECT, round: ROUND };
  const before = match(request);
  assert.equal(before.status, 0);
  approval.files[0].approved = false;
  approval.round = 'RX';
  observation[0].levels[3].hardLinks = 9;
  const after = match(request);
  assert.equal(after.status, 0);
  assert.deepEqual({ ...after }, { ...before });
});

test('输出纪律：不回显路径与文件名、键固定、offlineMatch 仅 0 真、恒不授权', () => {
  const scenarios = [
    matchRequest([{ category: 'desensitize-plan', name: PLAN_NAME }]),
    matchRequest([{ category: 'desensitize-plan', name: 'ghost.csv' }]),
    matchRequest([{ category: 'desensitize-plan', name: '../escape.csv' }]),
    matchRequest([], {}),
  ];
  assert.equal(scenarios[0].status, 0);
  assert.equal(scenarios[1].status, 1);
  assert.equal(scenarios[2].status, 2);
  assert.equal(scenarios[3].status, 2);
  for (const decision of scenarios) {
    const text = JSON.stringify(decision);
    assert.equal(/[\\/]|D:/.test(text), false, text);
    assert.deepEqual(Object.keys(decision).sort(), ['offlineMatch', 'reasons', 'status', 'trainingAuthorized']);
    assert.equal(decision.trainingAuthorized, false);
    assert.equal(decision.offlineMatch, decision.status === DVP_INPUT_OFFLINE_MATCH_STATUS.MATCHED);
    assert.ok(decision.reasons.every((reason) => /^[A-Z0-9_]+$/.test(reason)), text);
  }
});
