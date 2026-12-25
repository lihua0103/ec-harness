#!/usr/bin/env node
// ============================================================================
// scripts/dvp-round-comparison.mjs — 轮末三口径比对器（docs/DVP-RULE-COUNTING-SPEC.md §4）
//
// 已交付 DVP（事后锚）vs 本轮生成件：对账核心委托 dm-dvp 插件的统一对照引擎
// （plugins/dm-dvp/lib/index.js 的 compareRound），产出差异集 manifest（dvp-round-diff）、
// capture/manifest、逐条差异 NDJSON、归因模板与完整对照 Excel；本脚本保留原命令行、
// 差异百分比台账与训练记录日志追加行为。
//
// 百分比口径：matchRate = matched / 并集行集（baseline + generated - matched），
// diffRate = 1 - matchRate；默认目标 90%（--target），低于目标退出码 1。
// Excel 台账（默认 <out>/DVP-训练比对台账.xlsx）每次运行追加「轮次记录/分页明细」两页；
// 训练记录日志（默认台账同目录 training-record.log）逐行追加 JSON。
//
// 用法：
//   node scripts/dvp-round-comparison.mjs --baseline <已交付.xlsx> --generated <生成.xlsx> \
//        --round-id R2 --run-id <run> --out <dir> [--write-receipt <receipt.json>] [--target 0.9] \
//        [--ledger <台账.xlsx>] [--log <训练记录.log>]
//   node scripts/dvp-round-comparison.mjs --selftest
// ============================================================================
'use strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve as resolvePath } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
// 默认从 plugins/dm-dvp/lib/index.js 加载已构建比较器；设 DM_DVP_COMPARE_FROM_SRC=1 时
// 改为动态 import plugins/dm-dvp/src/index.ts（需用 tsx loader 运行，例如
// node --import ./packages/platform-control/node_modules/tsx/dist/loader.mjs ...）。
const compareModuleUrl = process.env.DM_DVP_COMPARE_FROM_SRC === '1'
  ? new URL('../plugins/dm-dvp/src/index.ts', import.meta.url).href
  : new URL('../plugins/dm-dvp/lib/index.js', import.meta.url).href;
const {
  compareRound, readWorkbookGrids, writeMinimalXlsx,
  buildFieldDictionary, extractRules, comparePage, pageOfSheet,
} = await import(compareModuleUrl);

export {
  compareRound, readWorkbookGrids, writeMinimalXlsx, buildFieldDictionary, extractRules, comparePage, pageOfSheet,
};

const PAGE_ORDER = ['FieldEditChecks', 'EditChecks', 'ManualReview', 'Dynamic'];
const sha256Hex = (bytes) => createHash('sha256').update(bytes).digest('hex');
const pctText = (v) => (v === null || v === undefined ? 'NA' : `${(v * 100).toFixed(2)}%`);

// ── 写簿回执护栏（--write-receipt --guardrail）──────────────────────
function coverageGuardrail(receipt, generatedBytes, threshold) {
  const rows = receipt?.coverage?.rows;
  if (receipt && (receipt.sha256 !== sha256Hex(generatedBytes) || !Array.isArray(rows)
    || rows.length !== PAGE_ORDER.length || !/^[0-9a-f]{64}$/.test(receipt.coverage.manifestSha256 ?? ''))) {
    throw new Error('WRITE_RECEIPT_INVALID: 需要与本轮生成件摘要一致且含 coverage 的写簿回执');
  }
  const byPage = new Map();
  for (const row of rows ?? []) {
    if (!row || !PAGE_ORDER.includes(row.page) || byPage.has(row.page)
      || ![row.anchors, row.written, row.matched].every((n) => Number.isSafeInteger(n) && n >= 0)
      || row.matched > Math.min(row.anchors, row.written)) {
      throw new Error('WRITE_RECEIPT_INVALID: coverage.rows 页名或计数非法');
    }
    byPage.set(row.page, row);
  }
  const guardrailRows = PAGE_ORDER.map((page) => {
    const { anchors = 0, written = 0, matched = 0 } = byPage.get(page) ?? {};
    const ratio = anchors ? written / anchors : null;
    return { page, anchors, written, matched, ratio, verdict: ratio === null ? 'NA' : ratio < threshold ? 'FAIL' : 'PASS' };
  });
  const fail = guardrailRows.some((row) => row.verdict === 'FAIL');
  const assessed = guardrailRows.some((row) => row.verdict !== 'NA');
  return { ratio: threshold, rows: guardrailRows, fail, verdict: fail ? 'FAIL' : assessed ? 'PASS' : 'NA' };
}

// ── Excel 台账 + 训练记录日志（每次运行追加）────────────────────────
const LEDGER_RUN_HEADERS = [
  '记录时间', '轮次', 'runId', '基线文件', '基线sha256', '产物文件', '产物sha256',
  '基线行数', '生成行数', '匹配行数', '差异行数', '并集行数', '匹配率', '差异率', '目标',
  '总判定', '护栏判定', '产物字节', '结构键覆盖', '结构键覆盖率',
];
const LEDGER_PAGE_HEADERS = [
  '记录时间', '轮次', 'runId', '页', '基线行数', '生成行数', '匹配行数', '差异行数',
  '基线独有', '生成独有', '并集行数', '匹配率', '差异率', '页面判定', '结构键覆盖', '结构键覆盖率',
];

function readLedger(ledgerPath) {
  if (!existsSync(ledgerPath)) return { runs: [], pages: [] };
  const grids = readWorkbookGrids(readFileSync(ledgerPath));
  const clean = (grid) => (grid ?? []).map((row) => (row ?? []).map((v) => String(v ?? '')));
  return { runs: clean(grids.get('轮次记录')), pages: clean(grids.get('分页明细')) };
}

/** 台账表头合并：既有台账可能缺少新增列（如结构键覆盖率）。保留既有列序，
 *  把新列补到末尾，并把既有行按列名重排——追加不因报表升级而错列。 */
function mergeLedgerSheet(rows, canonicalHeaders, appendedRows) {
  const existingHeader = rows[0] ?? [];
  const header = [...existingHeader];
  for (const name of canonicalHeaders) if (!header.includes(name)) header.push(name);
  const body = rows.slice(1).map((row) => header.map((name) => {
    const index = existingHeader.indexOf(name);
    return index >= 0 ? row[index] ?? '' : '';
  }));
  const added = appendedRows.map((row) => header.map((name) => {
    const index = canonicalHeaders.indexOf(name);
    return index >= 0 ? row[index] ?? '' : '';
  }));
  return [header, ...body, ...added];
}

/** 台账追加：读回既有工作簿的「轮次记录/分页明细」，追加本轮行后重写；首次创建写表头。
 *  纯值工作簿（无样式），保证任何机器都能读回再追加。表头按列名合并，兼容旧台账。 */
export function appendLedger(ledgerPath, runRow, pageRows) {
  const existing = readLedger(ledgerPath);
  const runs = mergeLedgerSheet(existing.runs, LEDGER_RUN_HEADERS, [runRow]);
  const pages = mergeLedgerSheet(existing.pages, LEDGER_PAGE_HEADERS, pageRows);
  mkdirSync(dirname(ledgerPath), { recursive: true });
  writeFileSync(ledgerPath, writeMinimalXlsx([
    { name: '轮次记录', rows: runs },
    { name: '分页明细', rows: pages },
  ]));
  return { runCount: runs.length - 1, pageCount: pages.length - 1 };
}

/** 训练记录日志追加：一行一条 JSON（roundId/runId/百分比/判定/台账路径），可长期累积。 */
export function appendTrainingLog(logPath, record) {
  mkdirSync(dirname(logPath), { recursive: true });
  const existing = existsSync(logPath) ? readFileSync(logPath, 'utf8') : '';
  writeFileSync(logPath, existing + JSON.stringify(record) + '\n');
  return logPath;
}

function main() {
  const args = process.argv.slice(2);
  if (args.includes('--selftest')) { selftest(); return; }
  const argValue = (name) => {
    const i = args.indexOf(`--${name}`);
    if (i < 0) return undefined;
    if (!args[i + 1] || args[i + 1].startsWith('--')) throw new Error(`ARGUMENT_REQUIRED: --${name}`);
    return args[i + 1];
  };
  const baselinePath = argValue('baseline');
  const generatedPath = argValue('generated');
  const roundId = argValue('round-id');
  const runId = argValue('run-id');
  const outDir = argValue('out');
  if (!baselinePath || !generatedPath || !roundId || !runId || !outDir) {
    console.error('用法：--baseline <已交付.xlsx> --generated <生成.xlsx> --round-id <id> --run-id <id> --out <dir> '
      + '[--write-receipt <receipt.json>] [--guardrail 0.5] [--target 0.9] [--ledger <台账.xlsx>] [--log <训练记录.log>] | --selftest');
    process.exit(2);
  }
  const baselineAbs = resolvePath(baselinePath);
  const generatedAbs = resolvePath(generatedPath);
  const target = Number(argValue('target') ?? '0.9');
  const guardrailThreshold = Number(argValue('guardrail') ?? '0.5');
  if (![target, guardrailThreshold].every((ratio) => Number.isFinite(ratio) && ratio >= 0 && ratio <= 1)) {
    throw new Error('RATIO_INVALID: --target 与 --guardrail 必须介于 0 和 1');
  }
  const writeReceiptPath = argValue('write-receipt');
  const writeReceipt = writeReceiptPath ? JSON.parse(readFileSync(resolvePath(writeReceiptPath), 'utf8')) : undefined;
  if (writeReceiptPath && !writeReceipt) throw new Error('WRITE_RECEIPT_INVALID: 回执必须为对象');
  const generatedBytes = readFileSync(generatedAbs);
  const guardrail = coverageGuardrail(writeReceipt, generatedBytes, guardrailThreshold);

  const result = compareRound({ baselinePath: baselineAbs, generatedPath: generatedAbs, roundId, runId, outDir, target });
  const manifest = result.manifest;
  const metrics = result.metrics;
  const pages = metrics.pages;
  const manifestFile = result.files.manifestPath;
  const captureManifestFile = result.files.capturePath;
  const percentFail = metrics.matchRate === null || metrics.matchRate < target
    || pages.some((p) => p.percentVerdict === 'FAIL');
  const verdict = percentFail || guardrail.fail ? 'FAIL' : 'PASS';

  // ── 差异百分比台账（Excel，每次运行追加）──────────────────────────
  const at = new Date().toISOString();
  const ledgerFile = resolvePath(argValue('ledger') ?? join(outDir, 'DVP-训练比对台账.xlsx'));
  const logFile = resolvePath(argValue('log') ?? join(dirname(ledgerFile), 'training-record.log'));
  const baselineTotal = pages.reduce((s, p) => s + p.baselineRows, 0);
  const generatedTotal = pages.reduce((s, p) => s + p.generatedRows, 0);
  const unionTotal = metrics.totals.union;
  const differingTotal = manifest.attribution.unclassified;
  const runRow = [
    at, roundId, runId,
    baselineAbs, manifest.baseline.sha256,
    generatedAbs, manifest.generated.sha256,
    baselineTotal, generatedTotal, metrics.totals.matched, differingTotal, unionTotal,
    pctText(metrics.matchRate), pctText(metrics.diffRate), pctText(target),
    verdict, guardrail.verdict, generatedBytes.length,
    `${metrics.coveredAll}/${metrics.baselineKeysAll}`, pctText(metrics.structuralCoverageRate),
  ];
  const pageRows = pages.map((p) => [
    at, roundId, runId, p.page,
    p.baselineRows, p.generatedRows, p.matched, p.differing, p.baselineOnly, p.generatedOnly, p.union,
    pctText(p.matchRate), pctText(p.diffRate), p.percentVerdict,
    `${p.coverage.covered}/${p.coverage.baseline}`, pctText(p.structuralCoverageRate),
  ]);
  const ledgerState = appendLedger(ledgerFile, runRow, pageRows);
  const logRecord = {
    at, roundId, runId,
    matchRate: metrics.matchRate, diffRate: metrics.diffRate, target,
    structuralCoverageRate: metrics.structuralCoverageRate,
    baselineRows: baselineTotal, generatedRows: generatedTotal,
    matched: metrics.totals.matched, differing: differingTotal, union: unionTotal,
    verdict, guardrailFail: guardrail.fail, guardrailVerdict: guardrail.verdict,
    baselineSha256: manifest.baseline.sha256, generatedSha256: manifest.generated.sha256,
    manifestFile, ledgerFile,
    pages: pages.map((p) => ({
      page: p.page, matchRate: p.matchRate, diffRate: p.diffRate,
      structuralCoverageRate: p.structuralCoverageRate, verdict: p.percentVerdict,
    })),
  };
  appendTrainingLog(logFile, logRecord);
  const summary = {
    manifestFile,
    captureManifestFile,
    ledgerFile,
    trainingLogFile: logFile,
    ledgerRecords: ledgerState,
    matchRate: metrics.matchRate,
    diffRate: metrics.diffRate,
    structuralCoverageRate: metrics.structuralCoverageRate,
    target,
    verdict,
    differingTotal,
    pages: manifest.pages.map((p, i) => ({
      ...p,
      dimensions: pages[i].dimensions,
      matchRate: pages[i].matchRate,
      diffRate: pages[i].diffRate,
      structuralCoverageRate: pages[i].structuralCoverageRate,
      verdict: pages[i].percentVerdict,
    })),
    guardrail,
    note: '差异百分比按并集行集计：matchRate=matched/(baseline+generated-matched)；结构键覆盖率=covered/baseline（只问身份键是否出现，不看条件文本严格等价）；台账与训练日志均按运行追加。attribution 初值=全量 unclassified，逐条归因后用 capture 提交。',
  };
  console.log(JSON.stringify(summary, null, 2));
  process.exitCode = guardrail.fail || percentFail ? 1 : 0;
}

// ── 自测（合成夹具）────────────────────────────────────────────────
function selftest() {
  const ok = (cond, msg) => { if (!cond) throw new Error(`SELFTEST FAIL: ${msg}`); };
  const EC_HEADERS = ['规则编号', '检查变量', '判定逻辑', '差异文本'];
  const row = (id, target, logic, text) => [id, target, logic, text];
  const baseline = writeMinimalXlsx([
    { name: 'Edit Checks', rows: [EC_HEADERS, row('EC-001', 'AE.AE_STARTAT', 'AE.AE_STARTAT <= AE.AE_ENDAT', '日期先后'), row('EC-002', 'LB.LB_TEST', 'LB.LB_TEST is missing', '缺失'), row('EC-003', 'VS.VS_RES', 'VS.VS_RES > 200', '量级')] },
    { name: 'Dynamic', rows: [['编号', '字段', '条件'], ['DY-001', 'AE.AE_SERIOUS', 'AE.AE_SERIOUS = "Y"']] },
  ]);
  const generated = writeMinimalXlsx([
    { name: 'Edit Checks', rows: [EC_HEADERS, row('EC-001', 'AE.AE_STARTAT', 'AE.AE_STARTAT <= AE.AE_ENDAT', '日期先后'), row('EC-009', 'XX.XX_F', 'XX.XX_F is missing', '锚外写')] },
    { name: 'Dynamic', rows: [['编号', '字段', '条件'], ['DY-001', 'AE.AE_SERIOUS', 'AE.AE_SERIOUS = "Y"']] },
  ]);
  const tmp = mkdtempSync(join(tmpdir(), 'dvp-round-selftest-'));
  try {
    const write = (name, bytes) => { const file = join(tmp, name); writeFileSync(file, bytes); return file; };
    const baseFile = write('baseline.xlsx', baseline);
    const genFile = write('generated.xlsx', generated);
    // ① 读取器 + 页名识别（兼容旧导出）。
    const grids = readWorkbookGrids(baseline);
    ok(grids.get('Edit Checks')?.[1]?.[0] === 'EC-001', '最小 xlsx 读取：共享字符串取值正确');
    ok(pageOfSheet('Edit Checks') === 'EditChecks' && pageOfSheet('Edit Checks Rave') === 'FieldEditChecks'
      && pageOfSheet('Manual Review') === 'ManualReview' && pageOfSheet('Dynamic') === 'Dynamic', '四页识别');
    // ② 对齐：同键 1、锚漏写 2、锚外写 1、Dynamic matched 1；manifest 形状与数值沿用旧口径。
    const first = compareRound({ baselinePath: baseFile, generatedPath: genFile, roundId: 'R-selftest', runId: 'run-selftest', outDir: join(tmp, 'out1') });
    const manifest = first.manifest;
    const ec = manifest.pages.find((p) => p.page === 'EditChecks');
    ok(ec.baselineRows === 3 && ec.generatedRows === 2, `行数口径（基线 3 / 生成 2，实得 ${ec.baselineRows}/${ec.generatedRows}）`);
    ok(ec.matched === 1, `同键 matched=1（实得 ${ec.matched}）`);
    ok(ec.differing === 3, `差异行数=并集4−命中1=3（实得 ${ec.differing}）`);
    ok(ec.coverage.missing === 2 && ec.coverage.extra === 1, '锚漏写=2 / 锚外写=1');
    const dy = manifest.pages.find((p) => p.page === 'Dynamic');
    ok(dy.matched === 1 && dy.differing === 0, 'Dynamic 同键命中');
    ok(Math.abs(ec.structuralCoverageRate - 1 / 3) < 1e-9, `结构键覆盖率与差异率并列（EC 实得 ${ec.structuralCoverageRate}）`);
    ok(Math.abs(first.metrics.structuralCoverageRate - 0.5) < 1e-9, `整体结构键覆盖率（实得 ${first.metrics.structuralCoverageRate}）`);
    const attributionTotal = Object.values(manifest.attribution).reduce((s, v) => s + v, 0);
    ok(attributionTotal === manifest.pages.reduce((s, p) => s + p.differing, 0), 'attribution 初值机械自洽');
    ok(first.attributionTemplate.items.length === first.attributionTemplate.differingTotal, '归因模板逐条齐全');
    // ③ 写簿回执护栏：与生成件绑定；项目锚点全写时护栏通过，基线差距仍计入评分。
    const receipt = (anchors) => ({
      sha256: sha256Hex(generated),
      coverage: {
        manifestSha256: 'a'.repeat(64),
        rows: PAGE_ORDER.map((page) => page === 'EditChecks'
          ? { page, anchors, matched: 1, written: 1 }
          : { page, anchors: 0, matched: 0, written: 0 }),
      },
    });
    const strict = coverageGuardrail(receipt(3), generated, 0.5);
    ok(strict.fail, '项目声明 3 个锚点只写 1 条时护栏失败');
    const scoped = coverageGuardrail(receipt(1), generated, 0.5);
    ok(scoped.verdict === 'PASS', '项目锚点全写时护栏通过');
    let badReceipt = false;
    try { coverageGuardrail(receipt(1), baseline, 0.5); } catch (error) { badReceipt = error.message.startsWith('WRITE_RECEIPT_INVALID'); }
    ok(badReceipt, '不同生成件的回执不可复用');
    // ④ 页名匹配 + 标签→OID 归一。
    ok(pageOfSheet('Field Edit Checks') === 'FieldEditChecks', 'Field Edit Checks 页名命中');
    const FEC_HEADERS = ['FormOID', 'Form Name', 'FieldOID', 'PreText'];
    const dictBaseline = writeMinimalXlsx([
      { name: 'Field Edit Checks', rows: [FEC_HEADERS, ['AE', '不良事件', 'AE_STARTAT', '开始日期']] },
      { name: 'Edit Checks', rows: [EC_HEADERS, row('EC-001', '不良事件.开始日期', '日期先后', 'x')] },
    ]);
    const dictGenerated = writeMinimalXlsx([
      { name: 'Edit Checks', rows: [EC_HEADERS, row('EC-001', 'AE.AE_STARTAT', '日期先后', 'x')] },
    ]);
    const dictResult = compareRound({
      baselinePath: write('dict-base.xlsx', dictBaseline), generatedPath: write('dict-gen.xlsx', dictGenerated),
      roundId: 'R-dict', runId: 'run-dict', outDir: join(tmp, 'out2'), target: 0.9,
    });
    const dictEc = dictResult.manifest.pages.find((p) => p.page === 'EditChecks');
    ok(dictEc.matched === 1, `中文标签→OID 归一后应命中 1（实得 ${dictEc.matched}）`);
    ok(Math.abs(dictEc.matched / ((dictEc.baselineRows + dictEc.generatedRows - dictEc.matched) || 1) - 1) < 1e-9, '归一后 matchRate=1');
    const dict = buildFieldDictionary(readWorkbookGrids(dictBaseline));
    const rulesFor = (...entries) => extractRules([EC_HEADERS, ...entries], 'EditChecks', dict).rules;
    const original = rulesFor(row('A', '不良事件.开始日期', 'AE.AE_STARTAT > "a b"', '初稿'));
    const restyled = rulesFor(row('B', '不良事件.开始日期（AE.AE_STARTAT）', 'AE.AE_STARTAT>"a b"', '另一段文案'));
    const changed = rulesFor(row('C', '不良事件.开始日期', 'AE.AE_STARTAT >= "a b"', '初稿'));
    const changedLiteral = rulesFor(row('D', '不良事件.开始日期', 'AE.AE_STARTAT > "a  b"', '初稿'));
    ok(comparePage('EditChecks', original, restyled).matched === 1, '编号、文本、OID 注解和操作符空白不影响语义匹配');
    const changedPage = comparePage('EditChecks', original, changed);
    ok(changedPage.coverage.covered === 1 && changedPage.matched === 0 && changedPage.detail.dimensions.CONDITION_OR_MULTIPLICITY === 2,
      '目标覆盖相同的变更条件仍列为待核对');
    ok(comparePage('EditChecks', original, changedLiteral).matched === 0, '字面量空白变化保留');
    const missingText = rulesFor(row('E', '不良事件.开始日期', '', ''));
    const missingTextPage = comparePage('EditChecks', original, missingText);
    ok(missingTextPage.coverage.covered === 1 && missingTextPage.matched === 0,
      '文本漏填应保留结构覆盖，且不得计入内容匹配');
    ok(comparePage('EditChecks', [...original, ...original], restyled).matched === 1, '重复身份按多重集计数');
    // ⑤ Excel 台账追加 + 训练记录日志追加。
    const ledger = join(tmp, 'DVP-训练比对台账.xlsx');
    const runRow = ['t', 'R1', 'run1', 'b.xlsx', 'a'.repeat(64), 'g.xlsx', 'b'.repeat(64), 10, 9, 8, 2, 11, '72.73%', '27.27%', '90.00%', 'FAIL', 'PASS', 123];
    const pageRow = ['t', 'R1', 'run1', 'EditChecks', 10, 9, 8, 2, 1, 1, 11, '72.73%', '27.27%', 'FAIL'];
    appendLedger(ledger, runRow, [pageRow]);
    appendLedger(ledger, runRow, [pageRow]);
    const back = readWorkbookGrids(readFileSync(ledger));
    ok(back.get('轮次记录').length === 3, `台账追加后应有 2 条记录 + 1 表头（实得 ${back.get('轮次记录').length} 行）`);
    ok(back.get('分页明细').length === 3, '分页明细追加两轮 + 1 表头');
    ok(back.get('轮次记录')[2][12] === '72.73%', '匹配率写入台账');
    const logPath = join(tmp, 'training-record.log');
    appendTrainingLog(logPath, { roundId: 'R1', matchRate: 0.7273, verdict: 'FAIL' });
    appendTrainingLog(logPath, { roundId: 'R2', matchRate: 0.91, verdict: 'PASS' });
    ok(readFileSync(logPath, 'utf8').trim().split('\n').length === 2, '训练记录日志追加两行');

    console.log(`round-comparison selftest passed (differingTotal=${manifest.attribution.unclassified})`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

// 仅作为 CLI 直接执行时跑主流程；被测试 import 时不触发。
if (process.argv[1] && import.meta.url === pathToFileURL(resolvePath(process.argv[1])).href) main();
