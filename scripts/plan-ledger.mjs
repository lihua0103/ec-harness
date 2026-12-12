#!/usr/bin/env node
/** 需求证据台账（plan-ledger）· build / verify / status。
 *
 *  用途：从需求书与开发计划两份定稿机器解析全部 208 项需求的证据槽（不手写需求清单），
 *  做三方一致性校验（需求行 × §6 批次表 × 21 个工作包），按回执与签署分类汇总出每项需求的
 *  本轮证据状态，生成 evidence/wp-03/requirements-ledger.json 与 .md。台账是后续各工作包
 *  登记证据的唯一入口。
 *
 *  用法：
 *    node scripts/plan-ledger.mjs build    # 解析 + 校验 + 汇总回执，写出/覆盖台账 JSON 与 MD
 *    node scripts/plan-ledger.mjs verify   # 结构校验（208 槽 + 规程/负责方/状态）并与已存台账比对（忽略 generatedAt/gitHead/evidence）
 *    node scripts/plan-ledger.mjs status   # 读台账，重新汇总回执，打印 counts 与 receiptErrors
 *
 *  证据等级：E=ENGINEERING_VERIFIED（本仓库可执行的测试/脚本回执，机器取得）；T、Qᴮ、Pᴬ
 *  只能由具名主体签署取得（与 scripts/accept-enterprise-harness.mjs §177 的级别串逐字一致）。
 *  状态口径（PLT-08/NFR-12 不伪造）：未执行写 NOT_RUN，证据不完整写 UNKNOWN，两者都不计通过。
 *
 *  回执约定：evidence/wp-<两位数>/receipts/<名称>.json，schema dsh.plan-receipt/1；
 *  签署约定：evidence/wp-<两位数>/signoff.json（本脚本只读其 levels 记为「已声明等级」，不校验有效性）。
 *
 *  退出码：0 = 通过；1 = 一致性/回执/漂移问题；2 = 用法错误。
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve, dirname, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseRequirements, parseBatchTable, parseDevPlan, checkConsistency, VALID_BATCHES } from './lib/plan-docs.mjs';
import { classifyRequirement } from './lib/plan-signoff-classification.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REQUIREMENTS_REL = 'docs/clinical-doc/02-详细需求说明书.md';
const DEV_PLAN_REL = 'docs/clinical-doc/03-详细开发计划.md';
const LEDGER_DIR_REL = 'evidence/wp-03';
const EVIDENCE_DIR = join(ROOT, 'evidence');
const LEDGER_SCHEMA = 'dsh.plan-ledger/1';
const RECEIPT_SCHEMA = 'dsh.plan-receipt/1';
const CASE_STATUSES = ['PASS', 'FAIL', 'NOT_RUN', 'UNKNOWN'];
const STATUS_KEYS = ['PASS', 'FAIL', 'PARTIAL', 'NOT_RUN', 'UNKNOWN'];
const RECEIPT_REQUIRED_FIELDS = ['id', 'wp', 'gate', 'command', 'exitCode', 'startedAt', 'finishedAt', 'codeVersion', 'executor', 'origin', 'covers', 'cases'];
const CURRENT_ROUND = 'current-round';
const EXPECTED_SLOT_COUNT = 208; // 需求书共 208 项需求；槽数必须齐全，少一项即视为台账缺槽。

const toPosix = (p) => p.split(/[\\/]/).join('/');
const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
const gitHead = () => {
  try {
    return spawnSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).stdout.trim() || 'unknown';
  } catch {
    return 'unknown';
  }
};

/** 读取并解析两份定稿；返回解析结果与文档指纹。 */
export function loadDocs(rootDir = ROOT) {
  const requirementsText = readFileSync(join(rootDir, REQUIREMENTS_REL), 'utf8');
  const devPlanText = readFileSync(join(rootDir, DEV_PLAN_REL), 'utf8');
  return {
    requirements: parseRequirements(requirementsText),
    batchTable: parseBatchTable(requirementsText),
    plan: parseDevPlan(devPlanText),
    docs: {
      requirements: { path: REQUIREMENTS_REL, sha256: sha256(join(rootDir, REQUIREMENTS_REL)) },
      devPlan: { path: DEV_PLAN_REL, sha256: sha256(join(rootDir, DEV_PLAN_REL)) },
    },
  };
}

/** 汇总 evidence/wp-XX/receipts 目录下的回执 JSON。
 *  只汇总 origin='current-round' 的回执（历史结果不得混入）；PASS 用例必须带存在的证据文件，
 *  否则降级为 UNKNOWN 并记 receiptErrors。返回 { receipts, errors, skippedHistorical }。 */
export function collectReceipts(evidenceDir, knownIds, rootDir = ROOT) {
  const receipts = [];
  const errors = [];
  let skippedHistorical = 0;
  if (!existsSync(evidenceDir)) return { receipts, errors, skippedHistorical };
  const receiptIds = new Map();
  for (const wpDir of readdirSync(evidenceDir).sort()) {
    if (!/^wp-\d{2}$/.test(wpDir)) continue;
    const receiptsDir = join(evidenceDir, wpDir, 'receipts');
    if (!existsSync(receiptsDir)) continue;
    for (const name of readdirSync(receiptsDir).sort()) {
      if (!name.endsWith('.json')) continue;
      const file = join(receiptsDir, name);
      const rel = toPosix(relative(rootDir, file));
      let parsed;
      try {
        parsed = JSON.parse(readFileSync(file, 'utf8'));
      } catch (error) {
        errors.push(`回执解析失败 ${rel}：${error.message}`);
        continue;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        errors.push(`回执 ${rel}：顶层必须是对象`);
        continue;
      }
      if (parsed.schema !== RECEIPT_SCHEMA) {
        errors.push(`回执 ${rel}：schema 应为 ${RECEIPT_SCHEMA}，实际 ${JSON.stringify(parsed.schema ?? null)}`);
        continue;
      }
      const missing = RECEIPT_REQUIRED_FIELDS.filter((field) => parsed[field] === undefined);
      if (missing.length) {
        errors.push(`回执 ${rel}：缺字段 ${missing.join('、')}`);
        continue;
      }
      if (parsed.origin !== CURRENT_ROUND) { skippedHistorical += 1; continue; } // 历史结果不参与汇总。
      if (receiptIds.has(parsed.id)) {
        errors.push(`回执 id 重复：${parsed.id}（${receiptIds.get(parsed.id)} 与 ${rel}）`);
        continue;
      }
      receiptIds.set(parsed.id, rel);
      const covers = Array.isArray(parsed.covers) ? parsed.covers : null;
      if (!covers) { errors.push(`回执 ${rel}：covers 必须是数组`); continue; }
      const unknownCovers = covers.filter((id) => !knownIds.has(id));
      if (unknownCovers.length) errors.push(`回执 ${rel}：covers 含未登记需求 ID：${unknownCovers.join('、')}`);
      if (!Array.isArray(parsed.cases)) { errors.push(`回执 ${rel}：cases 必须是数组`); continue; }
      const cases = [];
      for (const raw of parsed.cases) {
        const caseId = raw && typeof raw === 'object' ? String(raw.id ?? '') : '';
        if (!raw || typeof raw !== 'object' || !caseId) {
          errors.push(`回执 ${rel}：存在缺 id 的用例条目`);
          continue;
        }
        const caseCovers = Array.isArray(raw.covers) ? raw.covers : null;
        if (!caseCovers) { errors.push(`回执 ${rel}：用例 ${caseId} 缺 covers 数组`); continue; }
        const unknownCaseCovers = caseCovers.filter((id) => !knownIds.has(id));
        if (unknownCaseCovers.length) errors.push(`回执 ${rel}：用例 ${caseId} 的 covers 含未登记需求 ID：${unknownCaseCovers.join('、')}`);
        const status = CASE_STATUSES.includes(raw.status) ? raw.status : null;
        if (!status) { errors.push(`回执 ${rel}：用例 ${caseId} 的 status 须为 ${CASE_STATUSES.join('/')}，实际 ${JSON.stringify(raw.status ?? null)}`); continue; }
        const reason = typeof raw.reason === 'string' && raw.reason.trim() ? raw.reason.trim() : null;
        if (status === 'NOT_RUN' && !reason) errors.push(`回执 ${rel}：用例 ${caseId} 为 NOT_RUN 但缺少非空 reason`);
        let evidence = typeof raw.evidence === 'string' && raw.evidence.trim() ? raw.evidence.trim() : null;
        let caseStatus = status;
        if (status === 'PASS') {
          const evidencePath = evidence && (isAbsolute(evidence) ? evidence : join(rootDir, evidence));
          if (!evidence || !existsSync(evidencePath)) {
            caseStatus = 'UNKNOWN'; // 声称 PASS 却拿不出证据文件：降级并留痕，不补零。
            errors.push(`回执 ${rel}：用例 ${caseId} 声称 PASS 但证据不存在（evidence: ${evidence ?? '（缺）'}），已降级为 UNKNOWN`);
          }
        }
        cases.push({
          id: caseId,
          covers: caseCovers,
          status: caseStatus,
          reason,
          detail: typeof raw.detail === 'string' ? raw.detail : null,
          evidence,
        });
      }
      receipts.push({
        file: rel,
        id: parsed.id,
        wp: parsed.wp,
        gate: parsed.gate,
        command: parsed.command,
        exitCode: parsed.exitCode,
        startedAt: parsed.startedAt,
        finishedAt: parsed.finishedAt,
        codeVersion: parsed.codeVersion,
        executor: parsed.executor,
        origin: parsed.origin,
        covers,
        cases,
      });
    }
  }
  return { receipts, errors, skippedHistorical };
}

/** 读取各工作包 evidence/wp-<两位数>/signoff.json 的 levels，记为「已声明等级」（不校验有效性）。 */
export function readDeclaredSignoffs(evidenceDir, wps, rootDir = ROOT) {
  const declared = new Map();
  const errors = [];
  for (const wp of wps) {
    const dirName = `wp-${wp.id.split('-')[1]}`;
    const file = join(evidenceDir, dirName, 'signoff.json');
    if (!existsSync(file)) { declared.set(wp.id, []); continue; }
    const rel = toPosix(relative(rootDir, file));
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(file, 'utf8'));
    } catch (error) {
      errors.push(`signoff 解析失败 ${rel}：${error.message}`);
      declared.set(wp.id, []);
      continue;
    }
    if (!Array.isArray(parsed?.levels)) errors.push(`signoff ${rel}：levels 应为数组`);
    declared.set(wp.id, Array.isArray(parsed?.levels) ? parsed.levels.filter((level) => typeof level === 'string') : []);
  }
  return { declared, errors };
}

const joinReasons = (cases, status) => {
  const reasons = cases.filter((c) => c.status === status && c.reason).map((c) => `${c.id}:${c.reason}`);
  return reasons.length ? reasons.join('；') : null;
};

/** 机器口径状态：覆盖用例任一 FAIL → FAIL；有用例且全 PASS → PASS；有 UNKNOWN → UNKNOWN；否则 NOT_RUN。 */
function machineOutcome(cases) {
  if (cases.some((c) => c.status === 'FAIL')) return { status: 'FAIL', reason: joinReasons(cases, 'FAIL') };
  if (cases.length > 0 && cases.every((c) => c.status === 'PASS')) return { status: 'PASS', reason: null };
  if (cases.some((c) => c.status === 'UNKNOWN')) return { status: 'UNKNOWN', reason: joinReasons(cases, 'UNKNOWN') };
  if (cases.length > 0 && cases.every((c) => c.status === 'NOT_RUN')) return { status: 'NOT_RUN', reason: joinReasons(cases, 'NOT_RUN') ?? 'NOT_RUN:用例未给原因' };
  return { status: 'NOT_RUN', reason: 'NOT_RUN:no-receipt' };
}

/** 汇总出每个需求槽的证据字段。 */
export function computeSlots(requirements, plan, receiptAgg, declaredLevelsByWp) {
  const wpByReq = new Map();
  for (const wp of plan.wps) for (const id of wp.mainRequirements) wpByReq.set(id, wp);
  const casesByReq = new Map();
  const receiptFilesByReq = new Map();
  const coverCase = (caseEntry, receipt) => {
    for (const id of caseEntry.covers) {
      if (!casesByReq.has(id)) casesByReq.set(id, []);
      casesByReq.get(id).push(caseEntry);
      if (!receiptFilesByReq.has(id)) receiptFilesByReq.set(id, new Set());
      receiptFilesByReq.get(id).add(receipt.file);
    }
  };
  for (const receipt of receiptAgg.receipts) {
    for (const caseEntry of receipt.cases) coverCase(caseEntry, receipt);
    for (const id of receipt.covers) {
      if (!receiptFilesByReq.has(id)) receiptFilesByReq.set(id, new Set());
      receiptFilesByReq.get(id).add(receipt.file);
    }
  }
  return requirements.map((req) => {
    const wp = wpByReq.get(req.id);
    const signoff = classifyRequirement(req);
    const cases = casesByReq.get(req.id) ?? [];
    const machine = machineOutcome(cases);
    let status;
    if (machine.status === 'FAIL') status = 'FAIL';
    else if (machine.status === 'PASS' && signoff.levels.length === 1 && signoff.levels[0] === 'E') status = 'PASS';
    else if (machine.status === 'PASS') status = 'PARTIAL'; // 机器证据齐但签署等级未取得。
    else status = machine.status;
    return {
      id: req.id,
      domain: req.domain,
      text: req.text,
      priority: req.priority,
      batch: req.batch,
      historicalStatus: req.historicalStatus,
      acceptance: req.acceptance,
      wp: wp ? wp.id : null,
      wpOwner: wp ? wp.owner : null,
      signoff,
      evidence: {
        status,
        machineStatus: machine.status,
        obtainedLevels: status === 'PASS' || status === 'PARTIAL' ? ['E'] : [], // 签署等级本次不计入已取得。
        declaredSignoffLevels: declaredLevelsByWp.get(wp?.id) ?? [],
        receipts: [...(receiptFilesByReq.get(req.id) ?? [])].sort(),
        cases: cases.map((c) => c.id),
        reason: machine.reason,
      },
    };
  });
}

/** 工作包状态：任一主责需求 FAIL → FAIL；全部 PASS → PASS；有 PASS/PARTIAL → PARTIAL；否则 NOT_RUN。 */
export function deriveWorkPackageStatus(wp, slotsById) {
  const statuses = wp.mainRequirements.map((id) => slotsById.get(id)?.evidence.status).filter(Boolean);
  if (statuses.includes('FAIL')) return 'FAIL';
  if (statuses.length > 0 && statuses.every((status) => status === 'PASS')) return 'PASS';
  if (statuses.some((status) => status === 'PASS' || status === 'PARTIAL')) return 'PARTIAL';
  return 'NOT_RUN';
}

/** counts 全部由 slots 现算，不引入任何手写数字。 */
export function computeCounts(slots, wps) {
  const byBatch = Object.fromEntries(VALID_BATCHES.map((batch) => [batch, 0]));
  const byPriority = { P0: 0, P1: 0, P2: 0 };
  const byStatus = Object.fromEntries(STATUS_KEYS.map((key) => [key, 0]));
  const byMachineStatus = Object.fromEntries(STATUS_KEYS.map((key) => [key, 0]));
  let machineClass = 0;
  let signedClass = 0;
  for (const slot of slots) {
    byBatch[slot.batch] = (byBatch[slot.batch] ?? 0) + 1;
    if (byPriority[slot.priority] !== undefined) byPriority[slot.priority] += 1;
    byStatus[slot.evidence.status] += 1;
    byMachineStatus[slot.evidence.machineStatus] += 1;
    if (slot.signoff.class === 'machine') machineClass += 1; else signedClass += 1;
  }
  const slotsById = new Map(slots.map((slot) => [slot.id, slot]));
  const workPackageStatus = Object.fromEntries(wps.map((wp) => [wp.id, deriveWorkPackageStatus(wp, slotsById)]));
  return { total: slots.length, byBatch, byPriority, byStatus, byMachineStatus, machineClass, signedClass, workPackageStatus };
}

/** 组装台账对象（不含 generatedAt/gitHead，由调用方补齐）。 */
export function assembleLedger(loaded, receiptAgg, declaredLevelsByWp) {
  const slots = computeSlots(loaded.requirements, loaded.plan, receiptAgg, declaredLevelsByWp);
  const slotsById = new Map(slots.map((slot) => [slot.id, slot]));
  const workPackages = loaded.plan.wps.map((wp) => ({
    id: wp.id,
    title: wp.title,
    batch: wp.batch,
    owner: wp.owner,
    schedule: wp.schedule,
    dependencies: wp.dependencies,
    mainRequirements: wp.mainRequirements,
    declaredCount: wp.declaredCount,
    closeCondition: wp.closeCondition,
    status: deriveWorkPackageStatus(wp, slotsById),
  }));
  return {
    schema: LEDGER_SCHEMA,
    plan: { devPlan: loaded.docs.devPlan, requirements: loaded.docs.requirements },
    workPackages,
    slots,
    receiptErrors: [...receiptAgg.errors],
    counts: computeCounts(slots, loaded.plan.wps),
  };
}

function buildLedger(rootDir = ROOT) {
  const loaded = loadDocs(rootDir);
  const consistencyErrors = checkConsistency(loaded.requirements, loaded.batchTable, loaded.plan);
  if (consistencyErrors.length) return { loaded, consistencyErrors, ledger: null };
  const knownIds = new Set(loaded.requirements.map((req) => req.id));
  const receiptAgg = collectReceipts(join(rootDir, 'evidence'), knownIds, rootDir);
  const signoffs = readDeclaredSignoffs(join(rootDir, 'evidence'), loaded.plan.wps, rootDir);
  const ledger = assembleLedger(loaded, { ...receiptAgg, errors: [...receiptAgg.errors, ...signoffs.errors] }, signoffs.declared);
  return { loaded, consistencyErrors: [], ledger };
}

const countLine = (tally, keys) => keys.map((key) => `${key}=${tally[key] ?? 0}`).join(' ');

function printSummary(label, ledger, receiptAgg) {
  console.log(`${label} total=${ledger.counts.total}；批次：${countLine(ledger.counts.byBatch, Object.keys(ledger.counts.byBatch))}`);
  console.log(`状态（本轮）：${countLine(ledger.counts.byStatus, STATUS_KEYS)}；机器口径：${countLine(ledger.counts.byMachineStatus, STATUS_KEYS)}`);
  console.log(`签署分类：machine=${ledger.counts.machineClass} signed=${ledger.counts.signedClass}`);
  console.log(`回执：本轮回执 ${receiptAgg.receipts.length} 份（忽略非本轮 ${receiptAgg.skippedHistorical} 份）；receiptErrors=${ledger.receiptErrors.length} 条`);
}

/** verify 用：深比较两份规范化台账，返回差异路径列表。 */
export function normalizeLedgerForCompare(ledger) {
  const clone = JSON.parse(JSON.stringify(ledger));
  delete clone.generatedAt;
  delete clone.gitHead;
  for (const slot of clone.slots ?? []) delete slot.evidence;
  return clone;
}

export function diffLedger(a, b, path = '', out = []) {
  if (a === b) return out;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) { out.push(`${path || '（根）'}：数组长度 ${a.length} ≠ ${b.length}`); return out; }
    for (let i = 0; i < a.length; i++) diffLedger(a[i], b[i], `${path}[${i}]`, out);
    return out;
  }
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    for (const key of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) {
      diffLedger(a[key], b[key], path ? `${path}.${key}` : key, out);
    }
    return out;
  }
  out.push(`${path || '（根）'}：台账 ${JSON.stringify(a ?? null)} ≠ 复算 ${JSON.stringify(b ?? null)}`);
  return out;
}

/** 渲染 Markdown 摘要；所有数字由台账现算。 */
export function renderMarkdown(ledger) {
  const { counts } = ledger;
  const lines = [];
  lines.push('# 需求证据台账（plan-ledger）');
  lines.push('');
  lines.push(`由 \`scripts/plan-ledger.mjs build\` 机器生成，不要手改。生成时间：${ledger.generatedAt}；git HEAD：\`${ledger.gitHead}\`。`);
  lines.push('');
  lines.push('## 文档输入');
  lines.push('');
  lines.push('| 文档 | 路径 | sha256 |');
  lines.push('|---|---|---|');
  lines.push(`| 需求书 | ${ledger.plan.requirements.path} | ${ledger.plan.requirements.sha256} |`);
  lines.push(`| 开发计划 | ${ledger.plan.devPlan.path} | ${ledger.plan.devPlan.sha256} |`);
  lines.push('');
  lines.push('## 本轮证据状态（批次 × 状态）');
  lines.push('');
  lines.push('| 批次 | PASS | FAIL | PARTIAL | NOT_RUN | UNKNOWN | 合计 |');
  lines.push('|---|---:|---:|---:|---:|---:|---:|');
  for (const batch of Object.keys(counts.byBatch)) {
    const row = ledger.slots.filter((slot) => slot.batch === batch);
    const per = STATUS_KEYS.map((key) => row.filter((slot) => slot.evidence.status === key).length);
    lines.push(`| ${batch} | ${per.join(' | ')} | ${row.length} |`);
  }
  lines.push(`| 合计 | ${STATUS_KEYS.map((key) => counts.byStatus[key]).join(' | ')} | ${counts.total} |`);
  lines.push('');
  lines.push(`机器口径（machineStatus）：${countLine(counts.byMachineStatus, STATUS_KEYS)}。`);
  lines.push('');
  lines.push('## 1.0 材料报告的历史状态（不作为本轮证据）');
  lines.push('');
  const historical = {};
  for (const slot of ledger.slots) {
    const key = slot.historicalStatus === null || slot.historicalStatus === '' ? '（未记录）' : slot.historicalStatus;
    historical[key] = (historical[key] ?? 0) + 1;
  }
  lines.push('| 历史状态 | 需求数 |');
  lines.push('|---|---:|');
  for (const [key, value] of Object.entries(historical)) lines.push(`| ${key} | ${value} |`);
  lines.push(`| 合计 | ${ledger.slots.length} |`);
  lines.push('');
  lines.push('## 签署分类');
  lines.push('');
  lines.push(`machine（只有 E，可凭回执自决）${counts.machineClass} 项；signed（需要具名签署）${counts.signedClass} 项。`);
  lines.push('');
  lines.push('## 工作包');
  lines.push('');
  lines.push('| 编号 | 批次 | 主责 | 需求数 | 状态 |');
  lines.push('|---|---|---|---:|---|');
  for (const wp of ledger.workPackages) {
    lines.push(`| ${wp.id} | ${wp.batch} | ${wp.owner} | ${wp.mainRequirements.length} | ${wp.status} |`);
  }
  lines.push('');
  lines.push('## NOT_RUN 与 UNKNOWN 需求（按工作包）');
  lines.push('');
  const pending = ledger.slots.filter((slot) => slot.evidence.status === 'NOT_RUN' || slot.evidence.status === 'UNKNOWN');
  if (!pending.length) {
    lines.push('（无）');
  } else {
    const byWp = new Map();
    for (const slot of pending) {
      if (!byWp.has(slot.wp)) byWp.set(slot.wp, []);
      byWp.get(slot.wp).push(`${slot.id}（${slot.evidence.status}）`);
    }
    for (const [wp, ids] of byWp) lines.push(`- ${wp}：${ids.join('、')}`);
  }
  lines.push('');
  lines.push('## 回执问题（receiptErrors）');
  lines.push('');
  if (!ledger.receiptErrors.length) {
    lines.push('（无）');
  } else {
    for (const error of ledger.receiptErrors) lines.push(`- ${error}`);
  }
  lines.push('');
  return lines.join('\n');
}

function runBuild() {
  const { consistencyErrors, ledger } = buildLedger(ROOT);
  if (consistencyErrors.length) {
    console.error(`文档一致性校验失败（${consistencyErrors.length} 条）：`);
    for (const error of consistencyErrors) console.error(`- ${error}`);
    return 1;
  }
  const outDir = join(ROOT, LEDGER_DIR_REL);
  mkdirSync(outDir, { recursive: true });
  const full = { ...ledger, generatedAt: new Date().toISOString(), gitHead: gitHead() };
  const jsonPath = join(outDir, 'requirements-ledger.json');
  const mdPath = join(outDir, 'requirements-ledger.md');
  writeFileSync(jsonPath, `${JSON.stringify(full, null, 2)}\n`);
  writeFileSync(mdPath, renderMarkdown(full));
  const receiptAgg = collectReceipts(EVIDENCE_DIR, new Set(ledger.slots.map((slot) => slot.id)), ROOT);
  console.log(`需求台账已生成：${toPosix(relative(ROOT, jsonPath))}`);
  console.log(`Markdown 摘要：${toPosix(relative(ROOT, mdPath))}`);
  printSummary('build 完成：', ledger, receiptAgg);
  return 0;
}

/** verify 用：结构校验——槽数齐全、ID 不重复，且每条需求都有验收规程/负责方/证据状态。 */
export function checkSlotStructure(slots) {
  const problems = [];
  if (slots.length !== EXPECTED_SLOT_COUNT) {
    problems.push(`槽数 ${slots.length} ≠ ${EXPECTED_SLOT_COUNT}（需求槽必须齐全）`);
  }
  const seen = new Set();
  for (const slot of slots) {
    if (seen.has(slot.id)) problems.push(`需求 ID 重复：${slot.id}`);
    seen.add(slot.id);
  }
  const missingAcceptance = slots.filter((slot) => typeof slot.acceptance !== 'string' || !slot.acceptance.trim()).map((slot) => slot.id);
  const missingOwner = slots.filter((slot) => typeof slot.wpOwner !== 'string' || !slot.wpOwner.trim()).map((slot) => slot.id);
  const missingStatus = slots.filter((slot) => !STATUS_KEYS.includes(slot.evidence?.status)).map((slot) => slot.id);
  if (missingAcceptance.length) problems.push(`缺验收规程 ${missingAcceptance.length} 项：${missingAcceptance.join('、')}`);
  if (missingOwner.length) problems.push(`缺负责方 ${missingOwner.length} 项：${missingOwner.join('、')}`);
  if (missingStatus.length) problems.push(`缺证据状态 ${missingStatus.length} 项：${missingStatus.join('、')}`);
  return {
    problems,
    total: slots.length,
    acceptance: slots.length - missingAcceptance.length,
    owner: slots.length - missingOwner.length,
    status: slots.length - missingStatus.length,
  };
}

function runVerify() {
  const { consistencyErrors, ledger } = buildLedger(ROOT);
  if (consistencyErrors.length) {
    console.error(`文档一致性校验失败（${consistencyErrors.length} 条）：`);
    for (const error of consistencyErrors) console.error(`- ${error}`);
    return 1;
  }
  const structure = checkSlotStructure(ledger.slots);
  const rate = (count) => (structure.total ? `${((count / structure.total) * 100).toFixed(1)}%` : '0.0%');
  console.log(`结构校验：槽数 ${structure.total}/${EXPECTED_SLOT_COUNT}；验收规程 ${structure.acceptance}/${structure.total}（${rate(structure.acceptance)}）；负责方 ${structure.owner}/${structure.total}（${rate(structure.owner)}）；证据状态 ${structure.status}/${structure.total}（${rate(structure.status)}）`);
  if (structure.problems.length) {
    console.error(`台账结构校验失败（${structure.problems.length} 条）：`);
    for (const problem of structure.problems) console.error(`- ${problem}`);
    return 1;
  }
  const jsonPath = join(ROOT, LEDGER_DIR_REL, 'requirements-ledger.json');
  if (!existsSync(jsonPath)) {
    console.error(`找不到已存台账 ${toPosix(relative(ROOT, jsonPath))}；先运行 node scripts/plan-ledger.mjs build`);
    return 1;
  }
  let stored;
  try {
    stored = JSON.parse(readFileSync(jsonPath, 'utf8'));
  } catch (error) {
    console.error(`已存台账解析失败：${error.message}`);
    return 1;
  }
  const fresh = { ...ledger, generatedAt: new Date().toISOString(), gitHead: gitHead() };
  const diffs = diffLedger(normalizeLedgerForCompare(stored), normalizeLedgerForCompare(fresh));
  if (diffs.length) {
    console.error(`台账漂移（${diffs.length} 处，忽略 generatedAt/gitHead/evidence）：`);
    for (const diff of diffs) console.error(`- ${diff}`);
    return 1;
  }
  console.log('verify 通过：台账与两份文档、回执汇总复算一致。');
  return 0;
}

function runStatus() {
  const jsonPath = join(ROOT, LEDGER_DIR_REL, 'requirements-ledger.json');
  if (!existsSync(jsonPath)) {
    console.error(`找不到已存台账 ${toPosix(relative(ROOT, jsonPath))}；先运行 node scripts/plan-ledger.mjs build`);
    return 1;
  }
  const { consistencyErrors, ledger } = buildLedger(ROOT);
  if (consistencyErrors.length) {
    console.error(`文档一致性校验失败（${consistencyErrors.length} 条）：`);
    for (const error of consistencyErrors) console.error(`- ${error}`);
    return 1;
  }
  const receiptAgg = collectReceipts(EVIDENCE_DIR, new Set(ledger.slots.map((slot) => slot.id)), ROOT);
  printSummary('status（重新汇总回执）：', ledger, receiptAgg);
  if (ledger.receiptErrors.length) {
    console.error(`receiptErrors（${ledger.receiptErrors.length} 条）：`);
    for (const error of ledger.receiptErrors) console.error(`- ${error}`);
  }
  const failed = ledger.slots.filter((slot) => slot.evidence.status === 'FAIL');
  if (failed.length) {
    console.error(`存在 FAIL 需求 ${failed.length} 项：${failed.map((slot) => slot.id).join('、')}`);
    return 1;
  }
  if (ledger.receiptErrors.length) return 1;
  return 0;
}

const USAGE = '用法：node scripts/plan-ledger.mjs build|verify|status';
const invokedDirectly = Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  const command = process.argv[2];
  if (command === 'build') process.exitCode = runBuild();
  else if (command === 'verify') process.exitCode = runVerify();
  else if (command === 'status') process.exitCode = runStatus();
  else {
    console.error(USAGE);
    process.exitCode = 2;
  }
}
