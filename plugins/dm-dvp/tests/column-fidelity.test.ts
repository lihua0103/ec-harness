// 填列义务门禁（孤儿列防线，2026-12 EC 访视适用列整列静默空教训）：
// 模板声明了的列必须有结果边界信号——columnFidelity 按列回报空值率与空值行标识，
// ALL_EMPTY/PARTIAL 升级 FILL_COLUMN_* notice。写簿本身不硬拒（CANDIDATE 纪律），
// 处置责任在调用方：回填、给待确认清单或说明依据。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeDvpWorkbook } from '../src/write.js';
import type { WriteResult } from '../src/write.js';

function withTempDir(): string {
  return mkdtempSync(join(tmpdir(), 'dm-dvp-fidelity-'));
}

function ecRow(id: string, visits: unknown): Record<string, unknown> {
  return {
    id, changeMark: 'Add/V1.0', visits,
    formName: 'Adverse Event', targetField: 'AE End Date',
    relatedFields: ['AE Start Date'], queryType: 'Date',
    discrepancyText: 'End date precedes start date.',
    logic: 'fire when AE End Date < AE Start Date',
  };
}

const VISIT_SHEETS = ['Edit Checks', 'Manual Review', 'Manual Review for Programming', 'Dynamic'];

function fidelityFor(result: WriteResult, sheet: string): WriteResult['columnFidelity'][number] {
  const entry = result.columnFidelity.find((f) => f.sheet === sheet);
  assert.ok(entry, `${sheet} 应产出填列义务列报告`);
  return entry;
}

test('整列空：四张规则页全报 ALL_EMPTY，notices 升级 FILL_COLUMN_ALL_EMPTY，emptyKeys 即待确认清单底稿', () => {
  const dir = withTempDir();
  try {
    const documentJson = JSON.stringify({
      crossField: [ecRow('EC-R01', ''), ecRow('EC-R02', '')],
      manualReview: [{ id: 'MR-R01', visits: '', formName: 'Adverse Event', reportDescription: 'Review duplicates.' }],
      manualReviewProgramming: [{ id: 'MRP-R01', visits: '', formName: 'Adverse Event', reportDescription: 'Programmed review.' }],
      dynamic: [{ id: 'DY-R01', formName: 'VS', fieldName: 'VSPOS', type: 'Dynamic Field', visits: '' }],
    });
    const result = writeDvpWorkbook(dir, 'dvp-empty-visits.xlsx', documentJson);
    // 写簿照常成功（门禁是信号不是硬拒，CANDIDATE 纪律不变）。
    assert.equal(result.sheets.length, 8);
    for (const sheet of VISIT_SHEETS) {
      const entry = fidelityFor(result, sheet);
      assert.equal(entry.status, 'ALL_EMPTY', sheet);
      assert.equal(entry.filled, 0, sheet);
      assert.equal(entry.total >= 1, true, sheet);
      assert.equal(entry.emptyKeys.length, entry.total, `${sheet} emptyKeys 应逐行给标识`);
    }
    assert.deepEqual(fidelityFor(result, 'Edit Checks').emptyKeys, ['EC-R01', 'EC-R02']);
    const allEmptyNotices = result.notices.filter((n) => n.startsWith('FILL_COLUMN_ALL_EMPTY') && /visit/i.test(n));
    assert.equal(allEmptyNotices.length, VISIT_SHEETS.length, '四页各一条访视义务列 ALL_EMPTY notice');
    assert.ok(allEmptyNotices.some((n) => n.includes('Edit Checks|Visit(s) Applied To')), 'notice 携带页名与列名');
    // 表头原文含字面 CRLF 的页，报告列名折叠空白但仍可辨认。
    assert.equal(fidelityFor(result, 'Manual Review').column, 'Visits Applied To');
    assert.equal(fidelityFor(result, 'Manual Review for Programming').column, 'Visit(s) Applied To');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('填满：全部 FILLED，不产 FILL_COLUMN notice', () => {
  const dir = withTempDir();
  try {
    const documentJson = JSON.stringify({
      crossField: [ecRow('EC-R01', 'All')],
      manualReview: [{ id: 'MR-R01', visits: 'All', formName: 'Adverse Event', relatedFields: 'AE Term', reportDescription: 'Review duplicates.', discrepancyText: 'Check duplicates.' }],
      manualReviewProgramming: [{ id: 'MRP-R01', visits: 'All', formName: 'Adverse Event', relatedFields: 'AE Term', reportDescription: 'Programmed review.', discrepancyText: 'Check duplicates.' }],
      dynamic: [{ id: 'DY-R01', formName: 'VS', fieldName: 'VSPOS', type: 'Dynamic Field', visits: 'All', discrepancyText: 'Check position.' }],
    });
    const result = writeDvpWorkbook(dir, 'dvp-filled-visits.xlsx', documentJson);
    assert.ok(result.columnFidelity.length >= VISIT_SHEETS.length);
    for (const entry of result.columnFidelity) {
      assert.equal(entry.status, 'FILLED', entry.sheet);
      assert.deepEqual(entry.emptyKeys, [], entry.sheet);
    }
    assert.equal(result.notices.some((n) => n.startsWith('FILL_COLUMN_')), false, '填满不应有保真度 notice');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('部分空：PARTIAL 且 emptyKeys 只含缺失行；同页含说明行偏移与 sourceCells 透传两形态', () => {
  const dir = withTempDir();
  try {
    const documentJson = JSON.stringify({
      crossField: [
        ecRow('EC-R01', 'All'),
        ecRow('EC-R02', ''),
        // sourceCells 透传路径：值按表头下标对齐，第 2 列（Visit(s) Applied To）留空同样要被看到。
        { id: 'EC-S01', sourceCells: ['EC-S01', 'Add/V1.0', '', 'Adverse Event', 'AE End Date', 'AE Start Date', 'Date', 'End precedes start.', 'fire when x'] },
      ],
      manualReview: [
        { id: 'MR-R01', visits: 'All', formName: 'Adverse Event', reportDescription: 'Review duplicates.' },
        { id: 'MR-R02', visits: '', formName: 'Adverse Event', reportDescription: 'Review duplicates.' },
      ],
      template: { manualReviewNote: ['给 Listing 程序员的说明行一', '给 Listing 程序员的说明行二'] },
    });
    const result = writeDvpWorkbook(dir, 'dvp-partial-visits.xlsx', documentJson);
    const ec = fidelityFor(result, 'Edit Checks');
    assert.equal(ec.status, 'PARTIAL');
    assert.equal(ec.filled, 1);
    assert.equal(ec.total, 3);
    assert.deepEqual(ec.emptyKeys, ['EC-R02', 'EC-S01']);
    // 说明行偏移：Manual Review 表头在两行说明之后，数据行数只数规则行（2），说明行/表头不混入。
    const mr = fidelityFor(result, 'Manual Review');
    assert.equal(mr.status, 'PARTIAL');
    assert.equal(mr.filled, 1);
    assert.equal(mr.total, 2, '说明行不得计入数据行');
    assert.deepEqual(mr.emptyKeys, ['MR-R02']);
    assert.ok(result.notices.some((n) => n.startsWith('FILL_COLUMN_PARTIAL:Edit Checks|')));
    assert.ok(result.notices.some((n) => n.startsWith('FILL_COLUMN_PARTIAL:Manual Review|')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('空区/无数据行不产出报告；表头被覆盖为非义务列名时不误报', () => {
  const dir = withTempDir();
  try {
    const emptySections = writeDvpWorkbook(dir, 'dvp-no-rules.xlsx', JSON.stringify({
      versionHistory: [{ version: 'V1.0', date: '2026-12-02', modifiedBy: 'DM', comments: 'Baseline.' }],
    }));
    assert.deepEqual(emptySections.columnFidelity, [], '无数据行不产出保真度报告');

    // 模板覆盖表头：列名改掉（不再声明「访视适用」语义）就不在义务口径内——按声明合同算。
    const renamed = writeDvpWorkbook(dir, 'dvp-renamed.xlsx', JSON.stringify({
      crossField: [ecRow('EC-R01', '')],
      template: { sheetHeaders: { 'Edit Checks': ['Unique ID', 'Add/Delete/Update', '适用范围（自定义）', 'Form Name', 'Field', 'Related', 'Query Type', 'Message', 'Logic'] } },
    }), { overwrite: true });
    assert.equal(renamed.columnFidelity.some((f) => f.sheet === 'Edit Checks'), false, '义务口径跟声明表头走');

    const kept = writeDvpWorkbook(dir, 'dvp-kept.xlsx', JSON.stringify({
      crossField: [ecRow('EC-R01', '')],
      template: { sheetHeaders: { 'Edit Checks': ['Unique ID', 'Add/Delete/Update', 'Visit(s) Applied To', 'Form Name', 'Field', 'Related', 'Query Type', 'Message', 'Logic'] } },
    }), { overwrite: true });
    assert.equal(fidelityFor(kept, 'Edit Checks').status, 'ALL_EMPTY', '覆盖表头保留义务列名仍检测');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
