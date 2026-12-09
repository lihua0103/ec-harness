// plan-ledger 自测：真实两份定稿的解析与一致性、签署分类、状态推导（合成回执）、漂移检测。
// 不是业务验收。临时文件一律放 os.tmpdir() 下并在 finally 清理。
import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseRequirements, parseBatchTable, parseDevPlan, checkConsistency, expandIdField } from './lib/plan-docs.mjs';
import { classifyRequirement, classifyWorkPackage, LEVEL_ORDER } from './lib/plan-signoff-classification.mjs';
import { collectReceipts, computeSlots, deriveWorkPackageStatus, computeCounts, diffLedger, normalizeLedgerForCompare } from './plan-ledger.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(here, '..');
const REQUIREMENTS_TEXT = readFileSync(join(ROOT, 'docs', 'clinical-doc', '02-详细需求说明书.md'), 'utf8');
const DEV_PLAN_TEXT = readFileSync(join(ROOT, 'docs', 'clinical-doc', '03-详细开发计划.md'), 'utf8');
const REQUIREMENTS = parseRequirements(REQUIREMENTS_TEXT);
const BATCH_TABLE = parseBatchTable(REQUIREMENTS_TEXT);
const PLAN = parseDevPlan(DEV_PLAN_TEXT);
const KNOWN_IDS = new Set(REQUIREMENTS.map((req) => req.id));

/** 在临时目录里建一份回执；root 是伪仓库根（evidence 与 fixtures 都在其下）。 */
function makeTmpRoot() {
  return mkdtempSync(join(tmpdir(), 'plan-ledger-test-'));
}
function writeReceipt(root, wpDir, name, receipt) {
  const dir = join(root, 'evidence', wpDir, 'receipts');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), `${JSON.stringify(receipt, null, 2)}\n`);
}
const baseReceipt = (overrides = {}) => ({
  schema: 'dsh.plan-receipt/1',
  id: 'receipt-1',
  wp: 'WP-02',
  gate: 'B0',
  command: 'node --test scripts/plan-ledger.test.mjs',
  exitCode: 0,
  startedAt: '2026-12-09T00:00:00Z',
  finishedAt: '2026-12-09T00:01:00Z',
  codeVersion: 'test',
  executor: 'ci',
  origin: 'current-round',
  covers: ['STG-01'],
  cases: [],
  ...overrides,
});
/** 汇总临时回执并推导 slots。 */
function slotsWith(root, receipts) {
  for (const [wpDir, name, receipt] of receipts) writeReceipt(root, wpDir, name, receipt);
  const agg = collectReceipts(join(root, 'evidence'), KNOWN_IDS, root);
  const declared = new Map(PLAN.wps.map((wp) => [wp.id, []]));
  return { agg, slots: computeSlots(REQUIREMENTS, PLAN, agg, declared) };
}
const slotOf = (slots, id) => slots.find((slot) => slot.id === id);

test('真实两份定稿：208 项；批次 24/52/43/27/40/17/5；P0/P1/P2=126/74/8；21 个工作包构成 208 的划分', () => {
  assert.equal(REQUIREMENTS.length, 208);
  const byBatch = {};
  const byPriority = { P0: 0, P1: 0, P2: 0 };
  for (const req of REQUIREMENTS) {
    byBatch[req.batch] = (byBatch[req.batch] ?? 0) + 1;
    byPriority[req.priority] += 1;
  }
  assert.deepEqual(byBatch, { B0: 24, B1a: 52, B1b: 43, B1c: 27, B2: 40, B3: 17, B4: 5 });
  assert.deepEqual(byPriority, { P0: 126, P1: 74, P2: 8 });
  assert.equal(BATCH_TABLE.total, 208);
  assert.deepEqual(BATCH_TABLE.totalPriorities, [126, 74, 8]);
  assert.equal(PLAN.wps.length, 21);
  const covered = PLAN.wps.flatMap((wp) => wp.mainRequirements);
  assert.equal(covered.length, 208);
  assert.equal(new Set(covered).size, 208, '主责需求并集无重复');
  assert.deepEqual([...new Set(covered)].sort(), REQUIREMENTS.map((req) => req.id).sort(), '主责需求并集恰为全部需求 ID');
  for (const wp of PLAN.wps) assert.equal(wp.mainRequirements.length, wp.declaredCount, `${wp.id} 声明数与解析数一致`);
  assert.deepEqual(checkConsistency(REQUIREMENTS, BATCH_TABLE, PLAN), []);
});

test('批次表「主验编号」展开后与需求行批次逐 ID 相等', () => {
  assert.deepEqual(expandIdField('PLT-01 至 PLT-10、STG-01 至 STG-02、STG-10、ENG-01 至 ENG-05'), [
    'PLT-01', 'PLT-02', 'PLT-03', 'PLT-04', 'PLT-05', 'PLT-06', 'PLT-07', 'PLT-08', 'PLT-09', 'PLT-10',
    'STG-01', 'STG-02', 'STG-10', 'ENG-01', 'ENG-02', 'ENG-03', 'ENG-04', 'ENG-05',
  ]);
  for (const row of BATCH_TABLE) {
    const reqIds = REQUIREMENTS.filter((req) => req.batch === row.batch).map((req) => req.id).sort();
    assert.equal(row.ids.length, row.count, `${row.batch} 主验编号展开数 = 需求数`);
    assert.deepEqual([...new Set(row.ids)].sort(), reqIds, `${row.batch} 集合逐 ID 相等`);
  }
});

test('签署分类：class 枚举、levels 非空含 E 且按序、抽查 STG-01/PLT-12/DLV-02', () => {
  const sortedCheck = (levels) => LEVEL_ORDER.filter((level) => levels.includes(level));
  for (const req of REQUIREMENTS) {
    const { class: klass, levels, roles } = classifyRequirement(req);
    assert.ok(['machine', 'signed'].includes(klass), `${req.id} class 枚举`);
    assert.ok(levels.length > 0 && levels.includes('E'), `${req.id} levels 非空且含 E`);
    assert.deepEqual(levels, sortedCheck(levels), `${req.id} levels 按 E、T、Qᴮ、Pᴬ 排序`);
    assert.ok(levels.every((level) => LEVEL_ORDER.includes(level)), `${req.id} levels 取值合法`);
    assert.ok(Array.isArray(roles));
  }
  assert.deepEqual(classifyRequirement(REQUIREMENTS.find((req) => req.id === 'STG-01')), { class: 'machine', levels: ['E'], roles: [] });
  const plt12 = classifyRequirement(REQUIREMENTS.find((req) => req.id === 'PLT-12'));
  assert.equal(plt12.class, 'signed');
  assert.ok(plt12.levels.includes('T') && plt12.levels.includes('Pᴬ'), 'PLT-12（B2）signed 且含 T 与 Pᴬ');
  const dlv02 = classifyRequirement(REQUIREMENTS.find((req) => req.id === 'DLV-02'));
  assert.ok(dlv02.levels.includes('Qᴮ'), 'DLV-02 含「受监管」故含 Qᴮ');
  const merged = classifyWorkPackage([
    { class: 'machine', levels: ['E'] },
    { class: 'signed', levels: ['E', 'T'] },
  ]);
  assert.deepEqual(merged, { class: 'signed', levels: ['E', 'T'] });
  assert.deepEqual(classifyWorkPackage([{ class: 'machine', levels: ['E'] }]), { class: 'machine', levels: ['E'] });
});

test('状态推导：无回执 NOT_RUN；全 PASS → PASS；FAIL → FAIL；NOT_RUN 缺 reason 记 receiptErrors；PASS 缺证据降级 UNKNOWN', () => {
  // 无回执。
  {
    const root = makeTmpRoot();
    try {
      const { agg, slots } = slotsWith(root, []);
      assert.equal(agg.receipts.length, 0);
      assert.equal(agg.errors.length, 0);
      assert.equal(slotOf(slots, 'STG-01').evidence.status, 'NOT_RUN');
      assert.equal(slotOf(slots, 'STG-01').evidence.machineStatus, 'NOT_RUN');
      assert.equal(slotOf(slots, 'STG-01').evidence.reason, 'NOT_RUN:no-receipt');
      assert.deepEqual(slotOf(slots, 'STG-01').evidence.obtainedLevels, []);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
  // 全 PASS（证据文件真实存在于伪仓库根）。
  {
    const root = makeTmpRoot();
    try {
      mkdirSync(join(root, 'fixtures'), { recursive: true });
      writeFileSync(join(root, 'fixtures', 'proof.txt'), 'exit 0\n');
      const { agg, slots } = slotsWith(root, [['wp-02', 'pass.json', baseReceipt({
        cases: [{ id: 'stg01-case', covers: ['STG-01'], status: 'PASS', evidence: 'fixtures/proof.txt' }],
      })]]);
      assert.equal(agg.errors.length, 0);
      const slot = slotOf(slots, 'STG-01');
      assert.equal(slot.evidence.machineStatus, 'PASS');
      assert.equal(slot.evidence.status, 'PASS'); // STG-01 是 machine ['E']，机器 PASS 即 PASS。
      assert.deepEqual(slot.evidence.obtainedLevels, ['E']);
      assert.deepEqual(slot.evidence.cases, ['stg01-case']);
      assert.deepEqual(slot.evidence.receipts, ['evidence/wp-02/receipts/pass.json']);
      const counts = computeCounts(slots, PLAN.wps);
      assert.equal(counts.byStatus.PASS, 1);
      assert.equal(counts.workPackageStatus['WP-02'], 'PARTIAL'); // WP-02 只有 STG-01 PASS，其余主责需求 NOT_RUN。
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
  // 含 FAIL。
  {
    const root = makeTmpRoot();
    try {
      const { agg, slots } = slotsWith(root, [['wp-02', 'fail.json', baseReceipt({
        cases: [{ id: 'stg01-case', covers: ['STG-01'], status: 'FAIL', reason: '合同用例红' }],
      })]]);
      assert.equal(agg.errors.length, 0);
      assert.equal(slotOf(slots, 'STG-01').evidence.status, 'FAIL');
      assert.equal(computeCounts(slots, PLAN.wps).workPackageStatus['WP-02'], 'FAIL');
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
  // NOT_RUN 用例缺 reason：记 receiptErrors。
  {
    const root = makeTmpRoot();
    try {
      const { agg, slots } = slotsWith(root, [['wp-02', 'noreason.json', baseReceipt({
        cases: [{ id: 'stg01-case', covers: ['STG-01'], status: 'NOT_RUN' }],
      })]]);
      assert.ok(agg.errors.some((error) => error.includes('NOT_RUN') && error.includes('reason')), `receiptErrors 记缺 reason：${agg.errors[0]}`);
      assert.equal(slotOf(slots, 'STG-01').evidence.machineStatus, 'NOT_RUN');
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
  // PASS 但证据文件不存在：降级 UNKNOWN 并记 receiptErrors。
  {
    const root = makeTmpRoot();
    try {
      const { agg, slots } = slotsWith(root, [['wp-02', 'ghost.json', baseReceipt({
        cases: [{ id: 'stg01-case', covers: ['STG-01'], status: 'PASS', evidence: 'fixtures/missing.txt' }],
      })]]);
      assert.ok(agg.errors.some((error) => error.includes('降级为 UNKNOWN')), `receiptErrors 记降级：${agg.errors[0]}`);
      assert.equal(slotOf(slots, 'STG-01').evidence.machineStatus, 'UNKNOWN');
      assert.equal(slotOf(slots, 'STG-01').evidence.status, 'UNKNOWN');
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

test('不伪造：回执 cases 为空时，即使 exitCode=0 且 covers 声明了需求，需求状态也不得为 PASS', () => {
  const root = makeTmpRoot();
  try {
    const { agg, slots } = slotsWith(root, [['wp-02', 'empty.json', baseReceipt({ exitCode: 0, cases: [] })]]);
    assert.equal(agg.receipts.length, 1);
    assert.equal(agg.errors.length, 0);
    const slot = slotOf(slots, 'STG-01');
    assert.equal(slot.evidence.machineStatus, 'NOT_RUN');
    assert.equal(slot.evidence.status, 'NOT_RUN');
    assert.deepEqual(slot.evidence.cases, []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('漂移检测：把需求书复制到临时目录并改动某行批次，重新解析后一致性校验必须报错', () => {
  const root = makeTmpRoot();
  try {
    const copy = join(root, 'requirements-drift.md');
    copyFileSync(join(ROOT, 'docs', 'clinical-doc', '02-详细需求说明书.md'), copy);
    const drifted = readFileSync(copy, 'utf8').replace(
      '| STG-01 | 控制面 schema 版本阶梯与迁移工具 | P0 | B0 |',
      '| STG-01 | 控制面 schema 版本阶梯与迁移工具 | P0 | B1a |',
    );
    assert.notEqual(drifted, REQUIREMENTS_TEXT, '漂移必须真的改动了文件');
    writeFileSync(copy, drifted);
    const driftedReqs = parseRequirements(readFileSync(copy, 'utf8'));
    const errors = checkConsistency(driftedReqs, parseBatchTable(readFileSync(copy, 'utf8')), PLAN);
    assert.ok(errors.length > 0, '改动批次后必须报一致性错误');
    assert.ok(errors.some((error) => error.includes('B0') || error.includes('B1a')), `错误指明批次：${errors[0]}`);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('origin 非 current-round 的回执不参与汇总', () => {
  const root = makeTmpRoot();
  try {
    mkdirSync(join(root, 'fixtures'), { recursive: true });
    writeFileSync(join(root, 'fixtures', 'old-proof.txt'), 'exit 0\n');
    const { agg, slots } = slotsWith(root, [['wp-02', 'history.json', baseReceipt({
      origin: 'previous-round',
      cases: [{ id: 'stg01-case', covers: ['STG-01'], status: 'PASS', evidence: 'fixtures/old-proof.txt' }],
    })]]);
    assert.equal(agg.receipts.length, 0, '非本轮回执不进入汇总');
    assert.equal(agg.skippedHistorical, 1);
    assert.equal(agg.errors.length, 0);
    assert.equal(slotOf(slots, 'STG-01').evidence.status, 'NOT_RUN');
    assert.equal(slotOf(slots, 'STG-01').evidence.reason, 'NOT_RUN:no-receipt');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('verify 工具函数：normalizeLedgerForCompare 忽略 generatedAt/gitHead/evidence，diffLedger 能报差异', () => {
  const a = { generatedAt: 'x', gitHead: 'h', slots: [{ id: 'A', evidence: { status: 'NOT_RUN' } }], counts: { total: 1 } };
  const b = { generatedAt: 'y', gitHead: 'g', slots: [{ id: 'A', evidence: { status: 'PASS' } }], counts: { total: 1 } };
  assert.deepEqual(diffLedger(normalizeLedgerForCompare(a), normalizeLedgerForCompare(b)), []);
  const c = { generatedAt: 'y', gitHead: 'g', slots: [{ id: 'A', evidence: { status: 'PASS' } }], counts: { total: 2 } };
  const diffs = diffLedger(normalizeLedgerForCompare(a), normalizeLedgerForCompare(c));
  assert.equal(diffs.length, 1);
  assert.ok(diffs[0].includes('counts.total'));
});
