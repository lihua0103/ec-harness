// 角色推理校验器单元测试：纯函数，直接以 node --test 运行，不依赖数据库或 lib 构建产物。
// 所有文本均为合成夹具，不含真实业务数据。
import test from 'node:test';
import assert from 'node:assert/strict';
import { validateRoleReasoning } from '../src/knowledge-reasoning.ts';

const SHAPE = 'KNOWLEDGE_REASONING_SHAPE_INVALID';
const NO_DECISION = 'KNOWLEDGE_REASONING_NO_DECISION';
const VERBATIM = 'KNOWLEDGE_REASONING_VERBATIM';
const IDENTIFIER = 'KNOWLEDGE_REASONING_PROJECT_IDENTIFIER';

const validInput = (overrides = {}) => ({
  applicability: ['当记录集存在共享业务键且需要标注重复成员时'],
  method:
    '当同一记录集内存在共享唯一业务键的记录时，应先按业务键分组并保留原始行序；'
    + '如果缺少业务键，则必须保留原值并回报无法判定；'
    + '为便于人工复核，应输出全部行与重复标记矩阵，避免错误合并不同记录。',
  validationStrategy: '用合成记录集复现分组结果，逐条核对重复标记与预期一致。',
  limitations: ['仅适用于具备唯一业务键且可用合成数据复现的记录集'],
  ...overrides,
});

const codesOf = (result) => result.issues.map((issue) => issue.code);

test('合格的角色推理通过全部规则', () => {
  const result = validateRoleReasoning(validInput());
  assert.deepEqual(result, { ok: true, issues: [] });
});

test('applicability 为空被拒', () => {
  const result = validateRoleReasoning(validInput({ applicability: [] }));
  assert.equal(result.ok, false);
  assert.ok(result.issues.some((issue) => issue.code === SHAPE && issue.field === 'applicability'));
});

test('method 太短被拒', () => {
  const result = validateRoleReasoning(validInput({ method: '当重复时标记重复。' }));
  assert.equal(result.ok, false);
  assert.ok(result.issues.some((issue) => issue.code === SHAPE && issue.field === 'method'));
});

test('R2 线索按条件/依据句式匹配：时间相关应用不命中，按照 CDISC 规则命中', () => {
  const methodWithoutCue =
    '对重复记录按业务键分组，标记首条以外的成员，保留原始顺序并输出全部行与重复标记矩阵，'
    + '交人工复核确认，再汇总结果并写入报告供后续分析使用；'
    + '对空白键单独归类，保留原始行号，逐列核对标记分布并记录差异摘要，供人工复核归档；'
    + '时间相关应用场景一并记录。';
  const rejected = validateRoleReasoning(validInput({ method: methodWithoutCue }));
  assert.equal(rejected.ok, false);
  assert.deepEqual(codesOf(rejected), [NO_DECISION]);
  const accepted = validateRoleReasoning(validInput({ method: `${methodWithoutCue}按照 CDISC 规则处理。` }));
  assert.equal(accepted.ok, true, JSON.stringify(accepted.issues));
});

test('没有决策线索词被拒', () => {
  const methodWithoutCue =
    '对重复记录按业务键分组，标记首条以外的成员，保留原始顺序并输出全部行与重复标记矩阵，'
    + '交人工复核确认，再汇总结果并写入报告供后续分析使用；'
    + '对空白键单独归类，保留原始行号，逐列核对标记分布并记录差异摘要，供人工复核归档。';
  const result = validateRoleReasoning(validInput({ method: methodWithoutCue }));
  assert.equal(result.ok, false);
  assert.deepEqual(codesOf(result), [NO_DECISION]);
});

test('英文线索词 should 与 must 均通过决策线索检查', () => {
  const tail = ' duplicate rows by their business key and keep the original order before emitting duplicate marks for downstream review.';
  const shouldResult = validateRoleReasoning(validInput({ method: `The operator should group${tail}` }));
  assert.equal(shouldResult.ok, true);
  const mustResult = validateRoleReasoning(validInput({ method: `The operator must group${tail}` }));
  assert.equal(mustResult.ok, true);
});

test('整段照抄参照片段（归一后长度≥30）被拒，且全角空格标点归一后仍命中', () => {
  const method =
    '当遇到订单编号ＡＢＣ１２３的合成记录时，应先按唯一业务键分组并保留原始行序；'
    + '如果缺少业务键，则必须保留原值并回报无法判定，避免错误合并不同记录并输出重复标记供人工复核确认。';
  const referenceTexts = ['当遇到订单编号ABC123的合成记录时，应先按唯一业务键分组并保留原始行序'];
  const result = validateRoleReasoning(validInput({ method }), { referenceTexts });
  assert.equal(result.ok, false);
  assert.deepEqual(codesOf(result), [VERBATIM]);
});

test('英文整段照抄经大小写与空白标点归一后也命中', () => {
  const method =
    'The operator should group duplicate rows by their business key and keep the original order before emitting duplicate marks for downstream review.';
  const result = validateRoleReasoning(validInput({ method }), {
    referenceTexts: ['THE OPERATOR, SHOULD GROUP DUPLICATE ROWS BY THEIR BUSINESS KEY!'],
  });
  assert.equal(result.ok, false);
  assert.deepEqual(codesOf(result), [VERBATIM]);
});

test('三段短参照片段（归一后长度≥12）被拒，两段或重复两段通过', () => {
  const fragA = '当同一记录集内存在共享唯一业务键的记录时';
  const fragB = '应先按业务键分组并保留原始行序';
  const fragC = '则必须保留原值并回报无法判定';
  const three = validateRoleReasoning(validInput(), { referenceTexts: [fragA, fragB, fragC] });
  assert.equal(three.ok, false);
  assert.deepEqual(codesOf(three), [VERBATIM]);
  const two = validateRoleReasoning(validInput(), { referenceTexts: [fragA, fragB] });
  assert.equal(two.ok, true);
  const duplicated = validateRoleReasoning(validInput(), { referenceTexts: [fragA, fragA, fragA] });
  assert.equal(duplicated.ok, true);
});

test('R3 滑窗：100 字 reference 摘抄连续 40 字命中，摘抄连续 20 字不单独命中', () => {
  const reference = '甲乙丙丁戊己庚辛壬癸'.repeat(10);
  const forty = reference.slice(30, 70);
  const twenty = reference.slice(30, 50);
  const hit = validateRoleReasoning(validInput({ method: `${validInput().method}${forty}` }), { referenceTexts: [reference] });
  assert.equal(hit.ok, false);
  assert.deepEqual(codesOf(hit), [VERBATIM]);
  const miss = validateRoleReasoning(validInput({ method: `${validInput().method}${twenty}` }), { referenceTexts: [reference] });
  assert.equal(miss.ok, true, JSON.stringify(miss.issues));
});

test('未传或空参照文本时跳过照抄检查', () => {
  assert.equal(validateRoleReasoning(validInput()).ok, true);
  assert.equal(validateRoleReasoning(validInput(), { referenceTexts: [] }).ok, true);
});

test('点号路径标识被拒，不带点号的标准变量名通过', () => {
  const withPath = validateRoleReasoning(validInput({
    method: `${validInput().method} 并按 SUBJ.SUBJID 路径读取。`,
  }));
  assert.equal(withPath.ok, false);
  assert.deepEqual(codesOf(withPath), [IDENTIFIER]);
  const standardVars = validateRoleReasoning(validInput({
    method: `${validInput().method} 涉及标准变量名 AETERM 与 LBTEST。`,
  }));
  assert.equal(standardVars.ok, true);
});

test('R4 排除 SDTM 标准变量名，项目标识仍命中，版本号/日期/小数/缩写不误判', () => {
  const standardVars = ['AE.AETERM', 'LB.LBORRESU', 'DM.SUBJID', 'VS.VISITNUM'];
  const standards = validateRoleReasoning(validInput({
    method: `${validInput().method} 涉及 ${standardVars.join('、')} 等标准变量。`,
  }));
  assert.equal(standards.ok, true, JSON.stringify(standards.issues));
  for (const marker of ['CP101.AE', 'FORM1.FIELD_X', 'SHC-2020.AE']) {
    const hit = validateRoleReasoning(validInput({
      method: `${validInput().method} 并按 ${marker} 路径读取。`,
    }));
    assert.equal(hit.ok, false, marker);
    assert.deepEqual(codesOf(hit), [IDENTIFIER], marker);
  }
  const benign = validateRoleReasoning(validInput({
    method: `${validInput().method} 参考 SDTMIG 3.3、v1.2.3、2026.12.19、0.5 与 e.g. 示例。`,
  }));
  assert.equal(benign.ok, true, JSON.stringify(benign.issues));
});

test('多个问题同时存在时返回多个 issue', () => {
  const method =
    '对重复记录按业务键分组，标记首条以外的成员，保留原始顺序并输出全部行与重复标记矩阵，'
    + '交人工复核确认，再汇总结果并写入报告供后续分析使用；'
    + '对空白键单独归类，保留原始行号，逐列核对标记分布并记录差异摘要，供人工复核归档；并引用 SUBJ.SUBJID 路径。';
  const referenceTexts = ['对重复记录按业务键分组标记首条以外的成员保留原始顺序并输出全部行'];
  const result = validateRoleReasoning(
    { applicability: [], method, validationStrategy: '短', limitations: [] },
    { referenceTexts },
  );
  assert.equal(result.ok, false);
  assert.ok(result.issues.length >= 4);
  assert.deepEqual(new Set(codesOf(result)), new Set([SHAPE, NO_DECISION, VERBATIM, IDENTIFIER]));
  assert.ok(result.issues.filter((issue) => issue.code === SHAPE).length >= 3);
});
