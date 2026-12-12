// TRN-04：角色卡知识镜头按 EDC 族选择——edc-builder 卡声明 rave/zelta，他族收窄为空。
import test from 'node:test';
import assert from 'node:assert/strict';
import { ROLE_CARD_EDC_BUILDER_V2, knowledgeLensForFamily } from '../lib/role-cards/index.js';

const throwsCode = (fn, code) => {
  assert.throws(fn, (error) => error.code === code);
};

test('TRN-04: edc-builder 卡的知识镜头声明 rave 与 zelta', () => {
  assert.deepEqual(ROLE_CARD_EDC_BUILDER_V2.knowledgeLens.edcFamilies, ['rave', 'zelta']);
});

test('TRN-04: 目标族在声明内时保留原镜头', () => {
  const lens = knowledgeLensForFamily(ROLE_CARD_EDC_BUILDER_V2, 'zelta');
  assert.equal(lens, ROLE_CARD_EDC_BUILDER_V2.knowledgeLens);
  assert.deepEqual(lens.topics, ['database-design', 'edc-build']);
  assert.equal(knowledgeLensForFamily(ROLE_CARD_EDC_BUILDER_V2, ' RAVE '), ROLE_CARD_EDC_BUILDER_V2.knowledgeLens);
});

test('TRN-04: 声明外族收窄为空镜头，其余字段保留', () => {
  const lens = knowledgeLensForFamily(ROLE_CARD_EDC_BUILDER_V2, 'cims');
  assert.deepEqual(lens.topics, []);
  assert.deepEqual(lens.pageSets, []);
  assert.deepEqual(lens.edcFamilies, ['rave', 'zelta']);
  assert.deepEqual(lens.scenarioFamilies, []);
});

test('TRN-04: 未声明族或声明 any 时保留原镜头', () => {
  const emptyDeclared = { knowledgeLens: { topics: ['x'], scenarioFamilies: [], pageSets: ['visits'], edcFamilies: [] } };
  const anyDeclared = { knowledgeLens: { topics: ['x'], scenarioFamilies: [], pageSets: ['visits'], edcFamilies: ['Any'] } };
  assert.equal(knowledgeLensForFamily(emptyDeclared, 'cims'), emptyDeclared.knowledgeLens);
  assert.equal(knowledgeLensForFamily(anyDeclared, 'cims'), anyDeclared.knowledgeLens);
});

test('TRN-04: 未知族抛 EDC_FAMILY_UNKNOWN', () => {
  throwsCode(() => knowledgeLensForFamily(ROLE_CARD_EDC_BUILDER_V2, 'veeva'), 'EDC_FAMILY_UNKNOWN');
});
