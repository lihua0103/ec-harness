import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  SUBJECT_ID_PATTERNS,
  detectSubjectLevelData,
} from '../src/failure/subject-data-guard.js';
import type { SubjectDataGuardResult } from '../src/failure/subject-data-guard.js';

const expectQuarantined = (text: string, excerpts: readonly string[]): SubjectDataGuardResult => {
  const result = detectSubjectLevelData(text);
  assert.equal(result.clean, false, `期望命中，实际未命中：${text}`);
  if (result.clean) {
    assert.fail('探测结果应为命中');
  }
  const disposition = result.disposition;
  assert.equal(disposition.stopStep, true);
  assert.equal(disposition.alertTo, 'data-protection-owner');
  assert.equal(disposition.autonomyLevel, 'A0');
  assert.equal(disposition.audit, true);
  assert.equal(disposition.writeToArtifact, false);
  assert.equal(disposition.writeToKnowledge, false);
  assert.equal(disposition.quarantinedRanges.length, excerpts.length);
  excerpts.forEach((excerpt, index) => {
    const range = disposition.quarantinedRanges[index];
    assert.equal(text.slice(range.start, range.end), excerpt);
  });
  return result;
};

const expectClean = (text: string): void => {
  assert.deepEqual(detectSubjectLevelData(text), { clean: true }, `期望放行，实际命中：${text}`);
};

test('FAL-11 中心号-受试者号被拦下：停步、隔离、告警数据保护负责人（A0）、不写产物与知识', () => {
  const text = '随访记录：受试者 08-113 于本周完成第 2 次访视。';
  expectQuarantined(text, ['08-113']);
});

test('FAL-11 字母前缀编号被拦下：处置字段齐全且告警审计各一条', () => {
  const text = '样本标签 SUBJ-1042 已登记，另见编号 A20481 的合成示例。';
  expectQuarantined(text, ['SUBJ-1042', 'A20481']);
});

test('FAL-11 日期加特征组合被拦下：隔离片段不落产物与知识', () => {
  const text = '2024-03-01：受试者 42岁，男，完成访视。';
  const result = detectSubjectLevelData(text);
  assert.equal(result.clean, false);
  if (result.clean) {
    assert.fail('日期加特征组合应命中');
  }
  const range = result.disposition.quarantinedRanges[0];
  const quarantined = text.slice(range.start, range.end);
  assert.ok(quarantined.startsWith('2024-03-01'), `隔离片段应从日期开始，实际 ${quarantined}`);
  assert.ok(quarantined.includes('42岁'), '隔离片段应覆盖年龄特征');
  assert.ok(quarantined.includes('男'), '隔离片段应覆盖性别特征');
});

test('FAL-11 无受试者级形态的文本放行：clean 为 true，无处置对象', () => {
  const clean = detectSubjectLevelData('数据锁定于 3 月完成，进度正常，无需告警。');
  assert.deepEqual(clean, { clean: true });
  const datedOnly = detectSubjectLevelData('2024-03-01 完成数据锁定，进度正常。');
  assert.deepEqual(datedOnly, { clean: true });
  assert.equal('disposition' in datedOnly, false);
});

test('ARCH-09 误报收敛：规则编号/元数据编号在无受试者上下文时放行', () => {
  const samples = [
    'contribution-2.json checkId:"DBD-01-field-level-population" 检查项已通过。',
    'STAT-01 结论：字段级人群逻辑一致。',
    'id:"MR-001" 对应修改请求已在评审中登记。',
    'PC-01、PG-02、MED-03、INT-05、ARCH-09、FAL-11 均已核对。',
  ];
  samples.forEach((text) => expectClean(text));
});

test('ARCH-09 误报收敛：方案/文档编号前缀（PROTO/SOP/CRF/SAP/DVP）在无受试者上下文时放行', () => {
  const samples = [
    '方案排除标准 EC-PROTO-01、EC-PROTO-02 已核对。',
    'SOP-12、CRF-03、SAP-04、DVP-05 均已归档。',
  ];
  samples.forEach((text) => expectClean(text));
});

test('ARCH-09 误报收敛：DVP 质疑项/受试者状态 UAT 用例/选项编号（QC/SS/OPT/UAT）放行，受试者语境仍拦截', () => {
  expectClean('QC-01 跨表单引用已修复；状态终值以 SS-01~SS-06 UAT 实测为准；OPT-05 选项已核对。');
  expectClean('本轮 UAT-01 用例复核通过，UAT-02 待补证据。');
  expectQuarantined('受试者编号 QC-01 已登记', ['QC-01']);
  expectQuarantined('受试者编号 UAT-01 已登记', ['UAT-01']);
});

test('ARCH-09 误报收敛：工簿行号/合并区范围（rows 88-101、405-452）放行，受试者语境仍拦截', () => {
  expectClean('dm_dvp_read_workbook(sheet-7) rows 88-101、405-452：确认合并区 rows 405-452；ADA 四行 410-413 未合并。');
  expectClean('写后实物复核：最终 xlsx sheet-7 rows 440-452 读取记录；合并区 447-449 已核对。');
  expectQuarantined('受试者编号 08-113，另见 88-101。', ['08-113', '88-101']);
});

test('方案/文档编号前缀不越过受试者语境：带受试者标签或未知前缀仍拦截（fail-closed）', () => {
  expectQuarantined('受试者编号 PROTO-01', ['PROTO-01']);
  expectQuarantined('受试者 SUBJ-1042', ['SUBJ-1042']);
  expectQuarantined('AB-1234', ['AB-1234']);
});

test('ARCH-09 误报收敛：长 slug 中间段（后跟 -字母）放行', () => {
  expectClean('checkId:"CHK-12-field-level-population" 已核对。');
  expectClean('checkId:"DBD-01-field-level-population" 已核对。');
});

test('ARCH-09 误报收敛：完整标准 UUID（含大写）及其中片段不误中', () => {
  const uuids = [
    '00a56b63-5620-4f93-83c4-d06974c4a1b2',
    '00a56b63-5620-a568-45c4-d06974c4a1b2',
    '00a56b63-5620-4f93-d069-74c4a1b2c3d4',
  ];
  for (const uuid of uuids) {
    expectClean(`工件标识 ${uuid} 已登记。`);
    expectClean(`工件标识 ${uuid.toUpperCase()} 已登记。`);
    expectClean(`路径 out/${uuid}.json 已产出。`);
  }
});

test('受试者级数据兜底不放行：脱离完整 UUID 的疑似编号片段仍命中（fail-closed）', () => {
  for (const fragment of ['93-83', '68-45', '069-74']) {
    expectQuarantined(`片段 ${fragment} 需复核。`, [fragment]);
  }
});

test('受试者级数据兜底不放行：未知前缀与未知形态编号仍命中（fail-closed）', () => {
  expectQuarantined('编号 ABC-123 待核对。', ['ABC-123']);
  expectQuarantined('标签 Z123456 待核对。', ['Z123456']);
  expectQuarantined('记录 12-3456 待核对。', ['12-3456']);
});

test('fail-closed：显式受试者编号上下文中的规则编号与 UUID 仍命中', () => {
  const mr = detectSubjectLevelData('受试者编号 MR-001 已登记。');
  assert.equal(mr.clean, false);
  if (!mr.clean) {
    assert.equal(mr.disposition.quarantinedRanges[0].rule, SUBJECT_ID_PATTERNS[1]);
  }
  const uuid = detectSubjectLevelData('受试者编号：00a56b63-5620-4f93-83c4-d06974c4a1b2');
  assert.equal(uuid.clean, false);
  if (!uuid.clean) {
    assert.equal(uuid.disposition.quarantinedRanges.some((hit) => hit.rule === SUBJECT_ID_PATTERNS[0]), true);
  }
});

test('混合文本：UUID 与规则编号放行，真阳性仍被隔离', () => {
  const text =
    'checkId:"DBD-01-field-level-population" STAT-01 id:"MR-001" ' +
    '工件 00a56b63-5620-4f93-83c4-d06974c4a1b2；受试者 08-113 与 SUBJ-1042、A20481。';
  expectQuarantined(text, ['08-113', 'SUBJ-1042', 'A20481']);
});

test('ARCH-09 误报收敛：数值区间/时间窗口（天/周/岁/月/行/页/范围）在无受试者语境时放行', () => {
  const samples = [
    '终止治疗访视窗口 21-35 天（与 … 第2554-2555行 …）。',
    '访视窗口 21-35 天窗口，给药 10-20周 后复查。',
    '访视窗口 21-35天；计划随访 10-20 周，年龄 2-4 岁，剂量误差 ±7。',
    '参考第 2554-2555 行与第 12-15 页的流程说明。',
    '日期区间 2024-03-01 至 2024-04-01，覆盖 12-18 个月随访。',
    '标称范围 21-35 mg，区间 10-20 例。',
    '窗口 21-35 为计划访视时间。',
  ];
  samples.forEach((text) => expectClean(text));
});

test('区间放行不越过受试者语境：裸编号、受试者/中心/筛选/编号标签仍拦截（fail-closed）', () => {
  expectQuarantined('08-113', ['08-113']);
  expectQuarantined('第 08-113 号受试者已完成访视。', ['08-113']);
  expectQuarantined('中心 08-113 已完成入组。', ['08-113']);
  expectQuarantined('受试者编号 08-113 于本周完成第 2 次访视。', ['08-113']);
  expectQuarantined('筛选 08-113 于 21-35 天内完成访视。', ['08-113']);
  expectQuarantined('受试者编号 21-35 待核对。', ['21-35']);
  expectQuarantined('记录 21-35 待核对。', ['21-35']);
});

test('混合文本：区间/窗口放行，真阳性仍被隔离', () => {
  const text =
    '访视窗口 21-35 天（第2554-2555行）；受试者 08-113 与 SUBJ-1042、A20481；年龄 2-4 岁。';
  expectQuarantined(text, ['08-113', 'SUBJ-1042', 'A20481']);
});

test('R9 误报收敛：下划线/字母嵌入的编号不被规则 1 误判（EX_06-08 沿下划线切开）', () => {
  const samples = ['LB5_02/EX_06-08 已核对。', '规则 LB5_02、EX_06-08、EX_07-09 均已执行。', '前缀X08-113 完成。'];
  samples.forEach((text) => expectClean(text));
});

test('R9 误报收敛：编号区间端点与元数据语境中的未知前缀编号放行', () => {
  const samples = [
    'ANCH-MR-MR-01..15 锚点清单已核对。',
    '排除标准清单 [MP-01]..05 已核对。',
    'CR-01..08 规则已评审。',
    '参见报告附录 161-166 行。',
    'CR-01 规则已评审。',
    '条款 CR-09 已核对。',
  ];
  samples.forEach((text) => expectClean(text));
});

test('R9 区间/元数据放行不越过受试者语境：真阳性仍拦截（fail-closed）', () => {
  expectQuarantined('受试者编号 MP-01 已登记。', ['MP-01']);
  expectQuarantined('受试者 08-113 于本周完成访视。', ['08-113']);
  expectQuarantined('中心 08-113 已完成入组。', ['08-113']);
  expectQuarantined('样本标签 SUBJ-1042 已登记，另见编号 A20481。', ['SUBJ-1042', 'A20481']);
  expectQuarantined('AB-1234', ['AB-1234']);
  expectQuarantined('样本 MP-01..05 已登记。', ['MP-01']);
  expectQuarantined('SUBJ-1042-01 已登记。', ['SUBJ-1042']);
});

test('dm-dvp 锚点前缀放行：FEC/EC/DY/DYN 编号不再误判为受试者号；真阳性与受试者语境仍拦截', () => {
  // 归因/报告/finalResponse 中的 DVP 规则锚点编号（2026-12-22 实证误杀 curation/report run）。
  expectClean('锚点 FEC-0002 要求首次访视记录完整；规则 EC-01、DY-01、DYN-03 已核对。');
  // 其余形态仍按受试者编号拦截（fail-closed，未知前缀不放行）。
  expectQuarantined('12-34', ['12-34']);
  expectQuarantined('ABC-12345', ['ABC-12345']);
  expectQuarantined('X99999', ['X99999']);
  // 紧邻显式受试者编号语境时，已知元数据前缀也不放行（fail-closed 不越过）。
  expectQuarantined('受试者编号 FEC-0002 已登记。', ['FEC-0002']);
});

test('结构化留痕：命中带类型、依据与摘要哈希，不含原文', () => {
  const text = '样本标签 SUBJ-1042 已登记。';
  const result = detectSubjectLevelData(text);
  assert.equal(result.clean, false);
  if (result.clean) {
    assert.fail('应命中');
  }
  const hit = result.disposition.quarantinedRanges[0];
  assert.equal(hit.kind, 'SUBJECT_ID_PREFIXED');
  assert.equal(hit.basis, 'SUBJECT_ID_2');
  assert.match(hit.excerptHash ?? '', /^[0-9a-f]{16}$/);
  assert.equal(hit.excerptHash, createHash('sha256').update('SUBJ-1042').digest('hex').slice(0, 16));
  assert.equal(JSON.stringify(hit).includes('SUBJ-1042'), false);
  assert.equal(SUBJECT_ID_PATTERNS.indexOf(hit.rule), 1);

  const dateResult = detectSubjectLevelData('2024-03-01：受试者 42岁，男，完成访视。');
  assert.equal(dateResult.clean, false);
  if (!dateResult.clean) {
    const dateHit = dateResult.disposition.quarantinedRanges[0];
    assert.equal(dateHit.kind, 'DATE_WITH_SUBJECT_FEATURES');
    assert.equal(dateHit.basis, 'DATE_WITH_SUBJECT_FEATURES');
    assert.match(dateHit.excerptHash ?? '', /^[0-9a-f]{16}$/);
  }
});
