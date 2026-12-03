#!/usr/bin/env node
// KT-5：列回归 harness —— KT-0f 写回栅栏的实现（纯 Node ES 模块，仅用 node 内置模块，无第三方依赖）。
//
// 合同（docs/DVP-KNOWLEDGE-TRANSFER-DEVELOPMENT.md §KT-0f / §KT-5）：
//  - 列回归批次只接受携带**当前批次制品摘要**（worker `runtimeBundleDigest` 或插件 `buildDigest`）的回执；
//  - 摘要缺失 → 拒收（MISSING_ARTIFACT_DIGEST）；摘要不匹配 → 拒收并计数（STALE_WORKER_WRITEBACK_REJECTED）；
//    旧 worker 可以跑，但其回执不得混入当前批次指标；
//  - 指标（metrics）只统计当批（accepted）回执：按页聚合 columnFidelity（FILLED/PARTIAL/ALL_EMPTY 计数、行数）
//    与 batch 内回执数；rejected 汇总带逐 reason 计数；
//  - fixture 全部内嵌合成数据，本票不接真实项目。
//
// 用法：
//   node scripts/dvp-column-regression-harness.mjs --selftest   合成回执流自测（本票验收入口）
//   node scripts/dvp-column-regression-harness.mjs --help
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

/** 拒收 reason 常量。MISSING_ARTIFACT_DIGEST / STALE_WORKER_WRITEBACK_REJECTED 来自 KT-0f 合同；
 *  WRITE_RECEIPT_MISMATCH 对齐开发文档 §3 错误码表既有语义（回执声明的页不在最终文件中）。 */
export const REJECT_REASONS = Object.freeze({
  MISSING_ARTIFACT_DIGEST: 'MISSING_ARTIFACT_DIGEST',
  STALE_WORKER_WRITEBACK_REJECTED: 'STALE_WORKER_WRITEBACK_REJECTED',
  WRITE_RECEIPT_MISMATCH: 'WRITE_RECEIPT_MISMATCH',
});

/** 回执上允许携带制品摘要的字段（KT-0f：只能由部署/宿主身份通道填充，不提供调用方自报入口）。 */
const DIGEST_FIELDS = ['runtimeBundleDigest', 'buildDigest'];

/** 读取回执携带的制品摘要。空串/空白/非字符串一律视为"未携带"——栅栏宁可错拒，不替回执补摘要
 *  （对齐 KT-0f：未填充保持缺省、不编造）。 */
function receiptDigests(receipt) {
  if (!receipt || typeof receipt !== 'object') return [];
  const found = [];
  for (const field of DIGEST_FIELDS) {
    const value = receipt[field];
    if (typeof value === 'string' && value.trim() !== '') found.push({ source: field, value });
  }
  return found;
}

function emptyStatusTally() {
  return { FILLED: 0, PARTIAL: 0, ALL_EMPTY: 0 };
}

function countRows(value) {
  return Number.isFinite(value) ? value : 0;
}

/** 聚合 accepted 回执的 columnFidelity：按页给出义务列计数（按状态）、filled/total 行数，
 *  外加 batch 内 accepted 回执数与全批 totals。只被喂 accepted 回执，天然不含旧 worker 数据。 */
export function aggregateMetrics(acceptedReceipts) {
  const receipts = Array.isArray(acceptedReceipts) ? acceptedReceipts : [];
  const sheetMap = new Map();
  const totals = { columns: 0, byStatus: emptyStatusTally(), filledRows: 0, totalRows: 0 };
  for (const receipt of receipts) {
    const fidelity = Array.isArray(receipt?.columnFidelity) ? receipt.columnFidelity : [];
    for (const entry of fidelity) {
      if (!entry || typeof entry !== 'object') continue;
      const sheetName = typeof entry.sheet === 'string' ? entry.sheet : 'UNSPECIFIED';
      if (!sheetMap.has(sheetName)) {
        sheetMap.set(sheetName, { columns: 0, byStatus: emptyStatusTally(), filledRows: 0, totalRows: 0 });
      }
      const sheet = sheetMap.get(sheetName);
      const statusKey = typeof entry.status === 'string' && entry.status !== '' ? entry.status : 'UNSPECIFIED';
      sheet.columns += 1;
      sheet.byStatus[statusKey] = (sheet.byStatus[statusKey] ?? 0) + 1;
      sheet.filledRows += countRows(entry.filled);
      sheet.totalRows += countRows(entry.total);
      totals.columns += 1;
      totals.byStatus[statusKey] = (totals.byStatus[statusKey] ?? 0) + 1;
      totals.filledRows += countRows(entry.filled);
      totals.totalRows += countRows(entry.total);
    }
  }
  // 页名排序输出，保证同一批回执在任意顺序下 metrics 形状稳定。
  const sheets = {};
  for (const name of [...sheetMap.keys()].sort()) sheets[name] = sheetMap.get(name);
  return { receipts: receipts.length, sheets, totals };
}

/** KT-0f 栅栏：对一批回执做当批摘要判定，产出 { accepted, rejected, metrics }。
 *  - accepted：当批摘要匹配且通过结构检查的回执（原对象，不复制不修改）；
 *  - rejected：{ total, counts（逐 reason 计数）, entries（逐条留痕：index/reason/摘要来源或幽灵页） }；
 *  - metrics：只由 accepted 聚合（见 aggregateMetrics）。
 *
 *  判定顺序（两道栅栏）：
 *  第 1 关 摘要栅栏（KT-0f）：缺任一有效摘要 → MISSING_ARTIFACT_DIGEST；
 *    携带 runtimeBundleDigest 或 buildDigest 之一等于当前 batchDigest 即算当批（合同是"或"）；
 *    都不匹配 → STALE_WORKER_WRITEBACK_REJECTED。
 *  第 2 关 回执=最终文件（KT-0c 语义：保真不得覆盖不存在的页）：columnFidelity 声明的页必须出现在
 *    回执 sheets（最终文件页名单）里，幽灵页条目按**拒收**处理（reason=WRITE_RECEIPT_MISMATCH）。
 *    这里选"拒收"而不是"忽略"：栅栏的职责是让违约回执留痕计数，静默忽略会让污染入口不可见，
 *    且 §3 错误码表本就规定"回执声明的页不在最终文件中 → 拒"。 */
export function evaluateReceipts(batchDigest, receipts) {
  const list = Array.isArray(receipts) ? receipts : [];
  const accepted = [];
  const entries = [];
  const counts = {};
  const reject = (index, reason, detail = {}) => {
    counts[reason] = (counts[reason] ?? 0) + 1;
    entries.push({ index, reason, ...detail });
  };

  list.forEach((receipt, index) => {
    // 第 1 关：批次制品摘要（KT-0f）。
    const digests = receiptDigests(receipt);
    if (digests.length === 0) {
      reject(index, REJECT_REASONS.MISSING_ARTIFACT_DIGEST);
      return;
    }
    const onBatch = digests.some((digest) => digest.value === batchDigest);
    if (!onBatch) {
      reject(index, REJECT_REASONS.STALE_WORKER_WRITEBACK_REJECTED, { digestSource: digests[0].source });
      return;
    }
    // 第 2 关：保真不得覆盖不存在的页（KT-0c；见函数头注释的"拒收 vs 忽略"取舍说明）。
    const finalSheets = new Set();
    if (Array.isArray(receipt.sheets)) {
      for (const sheet of receipt.sheets) {
        if (sheet && typeof sheet.name === 'string') finalSheets.add(sheet.name);
      }
    }
    const fidelity = Array.isArray(receipt.columnFidelity) ? receipt.columnFidelity : [];
    const ghost = fidelity.find(
      (entry) => entry && typeof entry === 'object' && typeof entry.sheet === 'string' && !finalSheets.has(entry.sheet),
    );
    if (ghost) {
      reject(index, REJECT_REASONS.WRITE_RECEIPT_MISMATCH, { sheet: ghost.sheet });
      return;
    }
    accepted.push(receipt);
  });

  return {
    accepted,
    rejected: { total: entries.length, counts, entries },
    metrics: aggregateMetrics(accepted),
  };
}

// ---------------------------------------------------------------------------
// --selftest：全内嵌合成回执流（不读任何文件，不触真实项目数据）。
// ---------------------------------------------------------------------------

const BATCH_DIGEST = 'synthetic-runtime-bundle-digest-current';
const STALE_DIGEST = 'synthetic-runtime-bundle-digest-stale';
const NEXT_DIGEST = 'synthetic-runtime-bundle-digest-next';

/** 六条合成回执（WriteResult 形状，字段全部合成）：① 3 条当批正常 ② 1 条缺摘要 ③ 1 条旧摘要（负例）
 *  ④ 1 条当批但保真引用不存在的页。每次调用返回全新对象，避免两次评估间共享可变状态。 */
function buildSyntheticReceipts() {
  const base = (overrides) => ({
    outputPath: 'synthetic/candidate.xlsx',
    sha256: 'synthetic-sha256',
    sheets: [],
    issues: {},
    notices: [],
    columnFidelity: [],
    ...overrides,
  });
  return [
    // ① 当批正常回执 A：worker 通道摘要（runtimeBundleDigest）。
    base({
      outputPath: 'synthetic/out-a.xlsx',
      sha256: 'syn-sha-000a',
      sheets: [{ name: 'DM Check', rows: 10 }],
      columnFidelity: [
        { sheet: 'DM Check', column: 'Manual Review', filled: 10, total: 10, status: 'FILLED', emptyKeys: [] },
      ],
      runtimeBundleDigest: BATCH_DIGEST,
    }),
    // ① 当批正常回执 B：插件通道摘要（buildDigest）——合同允许"或"，验证另一条通道。
    base({
      outputPath: 'synthetic/out-b.xlsx',
      sha256: 'syn-sha-000b',
      sheets: [{ name: 'Subject Status', rows: 8 }],
      columnFidelity: [
        { sheet: 'Subject Status', column: 'Status Comment', filled: 6, total: 8, status: 'PARTIAL', emptyKeys: ['S-003', 'S-007'] },
        { sheet: 'Subject Status', column: 'Listing Check', filled: 8, total: 8, status: 'FILLED', emptyKeys: [] },
      ],
      buildDigest: BATCH_DIGEST,
    }),
    // ① 当批正常回执 C：双通道摘要一致。
    base({
      outputPath: 'synthetic/out-c.xlsx',
      sha256: 'syn-sha-000c',
      sheets: [{ name: 'Dynamic', rows: 5 }],
      columnFidelity: [
        { sheet: 'Dynamic', column: 'Dynamic Rule', filled: 0, total: 5, status: 'ALL_EMPTY', emptyKeys: ['D-001', 'D-002', 'D-003', 'D-004', 'D-005'] },
      ],
      runtimeBundleDigest: BATCH_DIGEST,
      buildDigest: BATCH_DIGEST,
    }),
    // ② 缺摘要回执：KT-0f 约定字段缺省不编造 → 栅栏按 MISSING_ARTIFACT_DIGEST 拒收。
    base({
      outputPath: 'synthetic/out-missing.xlsx',
      sha256: 'syn-sha-00m0',
      sheets: [{ name: 'AE Listing', rows: 4 }],
      columnFidelity: [
        { sheet: 'AE Listing', column: 'AE Flag', filled: 4, total: 4, status: 'FILLED', emptyKeys: [] },
      ],
    }),
    // ③ 旧批次摘要回执（KT-5 fixture 必含负例）：旧 worker 可跑，但回执不得混入当批指标。
    base({
      outputPath: 'synthetic/out-stale.xlsx',
      sha256: 'syn-sha-0st4le',
      sheets: [{ name: 'Manual Review', rows: 6 }],
      columnFidelity: [
        { sheet: 'Manual Review', column: 'DM Decision', filled: 3, total: 6, status: 'PARTIAL', emptyKeys: ['M-004'] },
      ],
      runtimeBundleDigest: STALE_DIGEST,
    }),
    // ④ 当批摘要匹配、但 columnFidelity 引用不存在的页（KT-0c：保真不得覆盖不存在的页）。
    //    处置选择：**拒收**（reason=WRITE_RECEIPT_MISMATCH），不选"忽略"——取舍依据见
    //    evaluateReceipts 第 2 关注释：栅栏要让违约留痕计数，且错误码表既有"回执声明的页不在
    //    最终文件中 → 拒"的语义。
    base({
      outputPath: 'synthetic/out-ghost.xlsx',
      sha256: 'syn-sha-0gh0st',
      sheets: [{ name: 'Cross Field', rows: 7 }],
      columnFidelity: [
        { sheet: 'Ghost Page', column: 'Phantom Column', filled: 7, total: 7, status: 'FILLED', emptyKeys: [] },
      ],
      runtimeBundleDigest: BATCH_DIGEST,
    }),
  ];
}

function runSelftest() {
  const checks = [];
  const check = (name, fn) => checks.push([name, fn]);
  const receipts = buildSyntheticReceipts();
  const result = evaluateReceipts(BATCH_DIGEST, receipts);

  check('当批摘要匹配：accepted 恰 3 条，且恰为三条正常回执', () => {
    assert.equal(result.accepted.length, 3);
    assert.deepEqual(result.accepted.map((receipt) => receipt.sha256), ['syn-sha-000a', 'syn-sha-000b', 'syn-sha-000c']);
  });
  check('拒收计数：STALE_WORKER_WRITEBACK_REJECTED 恰 1', () => {
    assert.equal(result.rejected.counts.STALE_WORKER_WRITEBACK_REJECTED, 1);
  });
  check('拒收计数：MISSING_ARTIFACT_DIGEST 恰 1', () => {
    assert.equal(result.rejected.counts.MISSING_ARTIFACT_DIGEST, 1);
  });
  check('拒收计数：WRITE_RECEIPT_MISMATCH 恰 1，幽灵页逐条留痕（KT-0c）', () => {
    assert.equal(result.rejected.counts.WRITE_RECEIPT_MISMATCH, 1);
    const entry = result.rejected.entries.find((item) => item.reason === REJECT_REASONS.WRITE_RECEIPT_MISMATCH);
    assert.equal(entry.sheet, 'Ghost Page');
    assert.notEqual(entry.index, undefined);
  });
  check('metrics 只来自 accepted：receipts=3 且 totals 逐项对账', () => {
    assert.equal(result.metrics.receipts, 3);
    assert.deepEqual(result.metrics.totals, {
      columns: 4,
      byStatus: { FILLED: 2, PARTIAL: 1, ALL_EMPTY: 1 },
      filledRows: 24, // 10 + (6 + 8) + 0
      totalRows: 31, // 10 + (8 + 8) + 5
    });
    assert.deepEqual(result.metrics.sheets, {
      'DM Check': { columns: 1, byStatus: { FILLED: 1, PARTIAL: 0, ALL_EMPTY: 0 }, filledRows: 10, totalRows: 10 },
      'Subject Status': { columns: 2, byStatus: { FILLED: 1, PARTIAL: 1, ALL_EMPTY: 0 }, filledRows: 14, totalRows: 16 },
      Dynamic: { columns: 1, byStatus: { FILLED: 0, PARTIAL: 0, ALL_EMPTY: 1 }, filledRows: 0, totalRows: 5 },
    });
  });
  check('被拒回执的页不混入 metrics（旧 worker 与幽灵页隔离）', () => {
    for (const foreign of ['Manual Review', 'AE Listing', 'Ghost Page']) {
      assert.ok(!(foreign in result.metrics.sheets), `${foreign} 不应出现在 metrics.sheets`);
    }
    assert.equal(result.rejected.total, 3);
  });
  check('更换 batchDigest 后同一批回执全部拒收（栅栏确实认摘要）', () => {
    const rotated = evaluateReceipts(NEXT_DIGEST, buildSyntheticReceipts());
    assert.equal(rotated.accepted.length, 0);
    assert.equal(rotated.rejected.total, receipts.length);
    assert.equal(rotated.rejected.counts.STALE_WORKER_WRITEBACK_REJECTED, 5); // 3 正常 + 1 旧 + 1 幽灵页
    assert.equal(rotated.rejected.counts.MISSING_ARTIFACT_DIGEST, 1); // 缺摘要与批次无关，仍按缺摘要拒
    assert.equal(rotated.metrics.receipts, 0);
    assert.deepEqual(rotated.metrics.totals.byStatus, { FILLED: 0, PARTIAL: 0, ALL_EMPTY: 0 });
    assert.deepEqual(rotated.metrics.totals, { columns: 0, byStatus: { FILLED: 0, PARTIAL: 0, ALL_EMPTY: 0 }, filledRows: 0, totalRows: 0 });
  });

  let failed = 0;
  for (const [name, fn] of checks) {
    try {
      fn();
      process.stdout.write(`ok   ${name}\n`);
    } catch (error) {
      failed += 1;
      process.stdout.write(`FAIL ${name}\n     ${error instanceof Error ? error.message : String(error)}\n`);
    }
  }
  const formatCounts = (evaluation) => {
    const counts = evaluation.rejected.counts;
    const parts = Object.keys(counts).sort().map((reason) => `${reason}=${counts[reason]}`);
    return `${parts.length ? parts.join(' ') : '(none)'} (total=${evaluation.rejected.total})`;
  };
  if (failed > 0) {
    process.stdout.write(`SELFTEST FAIL ${checks.length - failed}/${checks.length} checks passed\n`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`PASS ${checks.length}/${checks.length} checks\n`);
  process.stdout.write(`rejected counts: ${formatCounts(result)}\n`);
}

function printUsage() {
  process.stdout.write(
    [
      'usage: dvp-column-regression-harness.mjs --selftest',
      '       dvp-column-regression-harness.mjs --batch <digest> (--receipts <file.ndjson|file.json> | --stdin) [--out <metrics.json>]',
      '  KT-5 列回归 harness（KT-0f 写回栅栏）。--selftest 用全内嵌合成回执流验收栅栏与指标口径；',
      '  P2-P0：真实回执流接入——回执文件（NDJSON 或 JSON 数组）/stdin 管道 + 当前批次制品摘要入栅栏。',
      '  回执只含结构元数据（页/行/列计数与摘要），绝不回显单元格内容；不读真实项目正文。',
      '',
    ].join('\n'),
  );
}

function parseArgs(argv) {
  const options = { selftest: false, batch: undefined, receipts: undefined, stdin: false, out: undefined };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--selftest') options.selftest = true;
    else if (arg === '--batch') options.batch = argv[++i];
    else if (arg === '--receipts') options.receipts = argv[++i];
    else if (arg === '--stdin') options.stdin = true;
    else if (arg === '--out') options.out = argv[++i];
    else if (arg === '--help' || arg === '-h') {
      printUsage();
      process.exit(0);
    } else {
      process.stderr.write(`unknown argument: ${arg}\n`);
      printUsage();
      process.exit(2);
    }
  }
  if (options.batch === undefined && !options.selftest && !options.receipts && !options.stdin) return options;
  if ((options.receipts !== undefined || options.stdin) && !options.batch) {
    process.stderr.write('--batch <当前批次制品摘要> 必填（栅栏判定键）\n');
    printUsage();
    process.exit(2);
  }
  if (options.batch !== undefined && !options.receipts && !options.stdin && !options.selftest) {
    process.stderr.write('--batch 需要 --receipts <file> 或 --stdin 提供回执流\n');
    printUsage();
    process.exit(2);
  }
  return options;
}

/** P2-P0：读真实回执流——NDJSON（每行一对象）或 JSON 数组；空行跳过；解析失败即入口拒绝。 */
export function parseReceiptStream(text) {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[')) {
    const parsed = JSON.parse(trimmed);
    if (!Array.isArray(parsed)) throw new Error('RECEIPT_STREAM_INVALID');
    return parsed;
  }
  return trimmed.split(/\r?\n/).filter((line) => line.trim()).map((line) => {
    const parsed = JSON.parse(line);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('RECEIPT_STREAM_INVALID');
    return parsed;
  });
}

/** P2-P0 真实回执流模式：读文件/stdin → 栅栏评估 → metrics（stdout 或 --out 落盘）。
 *  回执仅结构元数据；评估失败（含 NDJSON/JSON 解析失败）按入口拒绝 exit 1。 */
async function runRealStream(options) {
  const { readFileSync, writeFileSync, mkdirSync } = await import('node:fs');
  const { dirname } = await import('node:path');
  const text = options.stdin ? readFileSync(0, 'utf8') : readFileSync(options.receipts, 'utf8');
  const receipts = parseReceiptStream(text);
  const result = evaluateReceipts(options.batch, receipts);
  const payload = {
    batchDigest: options.batch,
    received: receipts.length,
    accepted: result.accepted.length,
    metrics: result.metrics,
    rejected: result.rejected,
  };
  const rendered = JSON.stringify(payload, null, 2);
  if (options.out) {
    mkdirSync(dirname(options.out), { recursive: true });
    writeFileSync(options.out, rendered);
    process.stdout.write(`metrics written: ${options.out}\n`);
  } else {
    process.stdout.write(rendered + '\n');
  }
}

// CLI 入口只在脚本被直接执行时运行；作为模块导入（测试复用纯函数）不得触发 CLI/退出。
const invokedAsMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedAsMain) {
  const options = parseArgs(process.argv.slice(2));
  if (options.selftest) runSelftest();
  else if (options.batch !== undefined && (options.receipts !== undefined || options.stdin)) {
    runRealStream(options).catch((error) => {
      process.stderr.write(`${error && error.message ? error.message : String(error)}\n`);
      process.exit(1);
    });
  } else {
    printUsage();
    process.exit(2);
  }
}
