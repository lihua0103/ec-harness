// KNW-01/02/15 回归：EDC 族注册表与别名归一、EDC 适用收窄、去项目化证据标签。纯函数级断言。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  EDC_FAMILIES_V1,
  createEdcFamilyRegistry,
  narrowByEdc,
  filterKnowledgeByEdc,
  buildEvidenceTags,
  assertNoProjectIdentity,
} from '../lib/applicability/index.js';

const throwsCode = (fn, code) => {
  assert.throws(fn, (error) => error.code === code);
};

test('KNW-02: 同族不同写法（大小写、全角半角）归一到同一规范 ID', () => {
  const registry = createEdcFamilyRegistry(EDC_FAMILIES_V1);
  assert.equal(registry.normalize('Rave'), 'rave');
  assert.equal(registry.normalize('ＲＡＶＥ'), 'rave');
  assert.equal(registry.normalize('  RAVE '), 'rave');
  assert.equal(registry.normalize('太美'), 'taimei');
  assert.equal(registry.normalize('Medidata Rave'), 'rave');
  assert.equal(registry.normalize('CIMS'), 'cims');
  assert.equal(registry.normalize('百奥知'), 'baiaozhi');
  assert.equal(registry.normalize('商略达'), 'shanglvda');
  assert.equal(registry.normalize('OpenClinica'), 'openclinica');
  assert.equal(registry.normalize('clinflash'), 'clinflash');
});

test('KNW-02: any 是保留通配符', () => {
  const registry = createEdcFamilyRegistry(EDC_FAMILIES_V1);
  assert.equal(registry.normalize('Any'), 'any');
  assert.equal(registry.isWildcard('ANY'), true);
  assert.equal(registry.isWildcard('rave'), false);
});

test('KNW-02: 别名冲突与通配保留字被拒（未知族写入被拒）', () => {
  const registry = createEdcFamilyRegistry(EDC_FAMILIES_V1);
  throwsCode(() => registry.register({ id: 'other', aliases: ['rave'] }), 'EDC_FAMILY_ALIAS_CONFLICT');
  throwsCode(() => registry.register({ id: 'rave', aliases: [] }), 'EDC_FAMILY_ALIAS_CONFLICT');
  throwsCode(() => registry.register({ id: 'wild', aliases: ['any'] }), 'EDC_FAMILY_ALIAS_CONFLICT');
  throwsCode(() => registry.normalize('medidata'), 'EDC_FAMILY_UNKNOWN');
});

test('KNW-01: 族命中、通配命中、排除三种情形', () => {
  const project = { edcFamily: 'zelta' };
  assert.deepEqual(narrowByEdc({ appliesTo: { edcFamilies: ['zelta'] } }, project), {
    applicable: true,
    reason: 'FAMILY_MATCH',
  });
  assert.deepEqual(narrowByEdc({ appliesTo: { edcFamilies: ['rave', 'any'] } }, project), {
    applicable: true,
    reason: 'WILDCARD_ANY',
  });
  assert.deepEqual(narrowByEdc({ appliesTo: { edcFamilies: ['rave'] } }, project), {
    applicable: false,
    reason: 'EDC_NOT_APPLICABLE',
  });
});

test('KNW-01: 排除后为零如实为零', () => {
  const records = [
    { id: 'a', appliesTo: { edcFamilies: ['rave'] } },
    { id: 'b', appliesTo: { edcFamilies: ['taimei'] } },
  ];
  const result = filterKnowledgeByEdc(records, { edcFamily: 'zelta' });
  assert.deepEqual(result.kept.map((record) => record.id), []);
  assert.deepEqual(result.excluded.map((entry) => entry.reason), ['EDC_NOT_APPLICABLE', 'EDC_NOT_APPLICABLE']);
  const mixed = filterKnowledgeByEdc(
    [{ id: 'a', appliesTo: { edcFamilies: ['rave'] } }, { id: 'b', appliesTo: { edcFamilies: ['zelta'] } }],
    { edcFamily: 'zelta' },
  );
  assert.deepEqual(mixed.kept.map((record) => record.id), ['b']);
  assert.equal(mixed.excluded[0].reason, 'EDC_NOT_APPLICABLE');
});

test('KNW-01: 旧空值按未知、不通配；声明与旧值冲突进入治理', () => {
  assert.deepEqual(narrowByEdc({ legacyEdc: '' }, { edcFamily: 'rave' }), {
    applicable: false,
    reason: 'LEGACY_EMPTY_UNKNOWN',
  });
  assert.deepEqual(narrowByEdc({}, { edcFamily: 'rave' }), { applicable: false, reason: 'LEGACY_EMPTY_UNKNOWN' });
  // 旧值 any 未经治理同样不取得通配资格
  assert.deepEqual(narrowByEdc({ legacyEdc: 'any' }, { edcFamily: 'rave' }), {
    applicable: false,
    reason: 'LEGACY_EMPTY_UNKNOWN',
  });
  const conflict = narrowByEdc({ appliesTo: { edcFamilies: ['rave'] }, legacyEdc: 'zelta' }, { edcFamily: 'rave' });
  assert.equal(conflict.applicable, false);
  assert.equal(conflict.reason, 'EDC_DECLARATION_CONFLICT');
  assert.deepEqual(conflict.conflict, { declared: ['rave'], legacy: 'zelta' });
  // 大小写/空白差异不算冲突
  assert.equal(
    narrowByEdc({ appliesTo: { edcFamilies: ['rave'] }, legacyEdc: '  RAVE ' }, { edcFamily: 'rave' }).reason,
    'FAMILY_MATCH',
  );
});

test('KNW-01: 项目族未知只允许显式 any', () => {
  const project = { edcFamily: null };
  assert.deepEqual(narrowByEdc({ appliesTo: { edcFamilies: ['any'] } }, project), {
    applicable: true,
    reason: 'WILDCARD_ANY',
  });
  assert.deepEqual(narrowByEdc({ appliesTo: { edcFamilies: ['rave'] } }, project), {
    applicable: false,
    reason: 'PROJECT_EDC_UNKNOWN_NON_WILDCARD',
  });
  assert.deepEqual(narrowByEdc({ legacyEdc: 'rave' }, project), {
    applicable: false,
    reason: 'PROJECT_EDC_UNKNOWN_NON_WILDCARD',
  });
});

test('KNW-01: 无声明但旧值非空时只做本族比对，不跨范围兜底', () => {
  assert.deepEqual(narrowByEdc({ legacyEdc: 'Rave' }, { edcFamily: 'rave' }), {
    applicable: true,
    reason: 'FAMILY_MATCH',
  });
  assert.deepEqual(narrowByEdc({ legacyEdc: 'rave' }, { edcFamily: 'zelta' }), {
    applicable: false,
    reason: 'EDC_NOT_APPLICABLE',
  });
});

test('KNW-15: 证据标签只含三类去项目化属性', () => {
  const tags = buildEvidenceTags({ edcFamily: 'Rave', phase: 'Phase III', studyType: 'Randomized Controlled' });
  assert.deepEqual(tags, ['edc-family:rave', 'phase:phase-iii', 'study-type:randomized-controlled']);
  assert.deepEqual(buildEvidenceTags({}), []);
  assert.deepEqual(buildEvidenceTags({ edcFamily: '  ' }), []);
});

test('KNW-15: 标签混入项目名或编号被拒', () => {
  const tags = buildEvidenceTags({ edcFamily: 'rave', phase: 'Phase III', studyType: 'RCT' });
  assert.doesNotThrow(() => assertNoProjectIdentity(tags, ['PROJ-2026-001', '研究一部']));
  throwsCode(
    () => assertNoProjectIdentity([...tags, 'phase:p001-phase-iii'], ['P001']),
    'EVIDENCE_TAG_PROJECT_IDENTITY',
  );
  throwsCode(
    () => assertNoProjectIdentity(buildEvidenceTags({ studyType: 'PROJ-2026-001 Retrospective' }), ['proj-2026-001']),
    'EVIDENCE_TAG_PROJECT_IDENTITY',
  );
});
