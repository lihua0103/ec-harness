// 对照口径真实语义等价归一：多行英文表头不截断、字段标签↔OID（唯一映射）、ManualReview 合并表单覆盖键、
// 基线歧义键与生成侧同口径排除。只做语义等价归一，不放宽真实差异。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildFieldDictionary, comparePage, extractRules, fieldReferenceCell, firstLineHeader,
} from '../src/compare/index.js';
import { normCodeHeader } from '../src/compare/normalize.js';

test('多行英文表头保留区分行：Query Future Date 与 Query Nok 不再截断成同一列', () => {
  assert.equal(normCodeHeader('Query\nFuture\nDate\n(True / False)'), 'futuredate');
  assert.equal(normCodeHeader('Query\nNok;156a4g0e21h\n(True / False)'), 'querynok;156a4g0e21h');
  assert.equal(normCodeHeader('Is\nRequired\n(True/False)'), 'required');
  // 双语表头仍取英文首行
  assert.equal(normCodeHeader('Form Name\n表单名'), 'formname');
});

test('firstLineHeader 保留多行英文细节行，丢弃纯中文翻译行', () => {
  const header = firstLineHeader([
    ['Form Name\n表单名', 'Query\nFuture\nDate\n(True/False)', 'FieldOID\n字段OID'],
    ['a', 'TRUE', 'X'],
  ]);
  assert.deepEqual(header[0], ['Form Name', 'Query Future Date (True/False)', 'FieldOID']);
});

test('基线歧义规则与生成侧同口径排除出覆盖基数', () => {
  // ManualReview 目标为空 → ambiguous；基线/生成同口径不进覆盖基数
  const base = extractRules([['Form Name', 'Query Targeted Field', 'Visits Applied To'], ['受试者入组', '', 'All']], 'ManualReview').rules;
  const gen = extractRules([['Form Name', 'Query Targeted Field', 'Visits Applied To'], ['受试者入组', '', 'All']], 'ManualReview').rules;
  const cmp = comparePage('ManualReview', base, gen);
  assert.equal(cmp.coverage.baseline, base.filter((r) => !r.ambiguous).length);
  assert.equal(cmp.coverage.covered, cmp.coverage.baseline);
});

test('ManualReview 一行合并多张表单时，为每张表单独计覆盖键', () => {
  const baseRules = extractRules([
    ['Form Name', 'Query Targeted Field', 'Visits Applied To'],
    ['甲表单', '甲表单 All field', 'All'],
    ['乙表单', '乙表单 All field', 'All'],
  ], 'ManualReview').rules;
  const genRules = extractRules([
    ['Form Name', 'Query Targeted Field', 'Visits Applied To'],
    ['甲表单、乙表单', '甲表单、乙表单 + All field', 'All'],
  ], 'ManualReview').rules;
  assert.equal(genRules[0]?.extraKeys?.length, 2);
  const cmp = comparePage('ManualReview', baseRules, genRules);
  assert.equal(cmp.coverage.baseline, 2);
  assert.equal(cmp.coverage.covered, 2);
  assert.equal(cmp.coverage.missing, 0);
});

test('字段引用单元归一：唯一映射标签↔OID 等价，未知标签与不同字段仍不等价', () => {
  const fec = [['FormOID', 'Form Name', 'FieldOID', 'PreText'],
    ['EX', '研究药物给药', 'EXDOSGRO', '剂量组'],
    ['RM', '受试者入组', 'RMGROUP', '剂量组'],
    ['OE', '眼科检查', 'OEODSIG', '眼压检查结果（右眼）临床意义判定']];
  const dict = buildFieldDictionary(new Map([['FieldEditChecks', fec]]));
  // 同标签经表单限定映射到各自 OID；生成侧 OID 原样小写并带同一表单限定
  assert.equal(fieldReferenceCell('剂量组', dict, '研究药物给药'), 'ex.exdosgro');
  assert.equal(fieldReferenceCell('EXDOSGRO', dict, '研究药物给药'), 'ex.exdosgro');
  assert.equal(fieldReferenceCell('剂量组', dict, '受试者入组'), 'rm.rmgroup');
  assert.notEqual(fieldReferenceCell('剂量组', dict, '研究药物给药'), fieldReferenceCell('RMGROUP', dict, '研究药物给药'));
  // 带 OID 注释的标签剥注释后归一
  assert.equal(fieldReferenceCell('眼压检查结果（右眼）临床意义判定(OEODSIG)', dict, '眼科检查'), 'oe.oeodsig');
  // 未识别标签不猜测；与真实 OID 仍不等价（不放宽真实差异）
  const unknown = fieldReferenceCell('不存在的字段', dict, '研究药物给药');
  assert.notEqual(unknown, 'ex.exdosgro');
  assert.notEqual(fieldReferenceCell('RMGROUP', dict, '研究药物给药'), fieldReferenceCell('EXDOSGRO', dict, '研究药物给药'));
});
