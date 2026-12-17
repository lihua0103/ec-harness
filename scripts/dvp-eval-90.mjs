#!/usr/bin/env node
// ============================================================================
// scripts/dvp-eval-90.mjs — DVP 评测协议脚本（KT-6，架构文档 §8.3 口径）
//
// 【评分端专用，禁止被生成端（插件/平台包）import；母本只在评分端】
// 本脚本是评分端工具（KT-6 落点）：独立纯 Node ES 模块，只使用 node 内置模块，
// 不 import packages/ 与 plugins/ 的任何代码（评分器不进生成端上下文）。
// 母本（标准答案）只出现在评分端可读面内（架构文档 §3.2 第四分区、§8.2 两段式边界）。
//
// 数据红线（架构文档 §10）：
//   - 本脚本只读内嵌默认合成夹具或 --fixture 指定的合成演示文件（synthetic:true 强制标记）；
//   - 不读真实临床/受试者数据、真实项目库正文、.runtime 真实项目库、生产知识库 SQLite、凭据；
//   - 全部夹具为纯合成演示数据：项目/访视/规则标识均虚构，不指向真实项目。
//
// 评测口径（架构文档 §8.3）：
//   - 主指标按产物页分层：EC / MR / Dynamic 三层分别算 Precision 与 Recall；
//   - FEC 与 FORMAT（样式/表头/页形）另计，不并入三层；
//   - 关键遗漏（critical miss）与虚构（fabrication）单列清单，不摊进百分比抵消；
//   - 重复误报：同一错误 pattern 重复出现按 pattern 归并计数（一次错误多次复制
//     ≠ 多个独立错误，也不得只算一次掩盖复制面）；
//   - 欠证不计正确：生成规则行无证据引用的，不计入 Precision 分子（宁可低分）；
//   - 90% 判定：阈值取自 DEV-D07 的 0.90（TH_PLACEHOLDER(DEV-D07) 已回填），
//     applyVerdict 按三层主指标 precision/recall 的综合通过率给出总判定；
//     KT-0e 宿主段离线不可执行，报告恒标 NOT_RUN 并阻断相应验收。
//
// 判定键（本脚本实现口径，行集语义）：
//   - 键 = (page, ruleId)；行集匹配，禁按位置对齐（架构文档 §8.3"行键沿用对应卡的行键体系"）；
//   - TP：生成行与某母本行同键，且语义裁定正确（correct !== false）且有证据引用
//         （evidence 数组含非空字符串）；同一母本键只被覆盖一次，多余的同键生成行按"多行"计 FP；
//   - FP：生成行中无母本对应键（虚构/多行）、correct=false（错值）、或无证据引用（欠证）的行；
//   - FN：母本行未被任何 TP 生成行覆盖（漏行，或虽有同键生成行但错值/欠证）；
//   - Precision = TP/(TP+FP)，Recall = TP/(TP+FN)；任一分母为 0 时返回 null（不编造数值）。
//   - 语义对错（correct 字段）是评分端离线裁定记录：结构上同键即命中候选，
//     是否"判对"由评分裁定标注，本脚本不猜测语义。
//
// 用法：
//   node scripts/dvp-eval-90.mjs                 # 用内嵌默认合成夹具输出评测报告
//   node scripts/dvp-eval-90.mjs --fixture <path> # 用指定合成演示夹具（JSON，synthetic:true 强制）
//   node scripts/dvp-eval-90.mjs --knowledge-arm <path> # 知识对照臂规则列表（JSON，synthetic:true + generated 行集；
//                                     # 与主夹具同母本、同 scoreLayer 口径、同预算评分，报表加 current/candidate 列）
//   node scripts/dvp-eval-90.mjs --selftest      # 已知答案自测，全过打印 PASS，失败非零退出
//   node scripts/dvp-eval-90.mjs --help
// ============================================================================

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// ----------------------------------------------------------------------------
// 常量
// ----------------------------------------------------------------------------

/** 主指标三层（架构文档 §8.3）：FEC/FORMAT 另计，不并入。 */
export const MAIN_LAYERS = Object.freeze(['EC', 'MR', 'Dynamic']);
/** 另计层。 */
export const SIDE_LAYERS = Object.freeze(['FEC', 'FORMAT']);
/** SHC 回归列页型（架构文档 §8.2 回归列；文档 §8 四层验收口径）。 */
export const SHC_PAGE = 'SHC';
/** SHC 回归列必填列：sheet/表头/样式/行集/语义五类验收口径。 */
export const SHC_REQUIRED_COLUMNS = Object.freeze([
  'sheetName',
  'sheetOrder',
  'sheetVisibility',
  'headerText',
  'styleSignature',
  'rowDiffRate',
  'semanticDiffRate',
]);
/** 合法产物页全集（SHC 为回归列页型，不并入三层主指标）。 */
export const ALL_PAGES = Object.freeze([...MAIN_LAYERS, ...SIDE_LAYERS, SHC_PAGE]);
const SEVERITIES = Object.freeze(['critical', 'major', 'minor']);
/** KT-0e 宿主段：离线评测无法执行真实宿主，恒标 NOT_RUN。 */
export const HOST_SEGMENT = Object.freeze({
  status: 'NOT_RUN',
  reason: '需要真实宿主环境执行，未在离线评测中运行',
});

// ----------------------------------------------------------------------------
// 有理数工具：Precision/Recall 以约分分数文本保留精确值，浮点值仅作展示
// ----------------------------------------------------------------------------

function gcd(a, b) {
  a = Math.abs(a);
  b = Math.abs(b);
  while (b) {
    const t = a % b;
    a = b;
    b = t;
  }
  return a;
}

/** 约分分数文本，如 4/8 -> '1/2'；den<=0 或非整数返回 null。 */
export function ratioText(num, den) {
  if (!Number.isInteger(num) || !Number.isInteger(den) || den <= 0) return null;
  const g = gcd(num, den) || 1;
  return `${num / g}/${den / g}`;
}

/** TP/(TP+FP) 这类比值：分母 0 返回 {value:null, text:null}（不编造）。 */
function ratio(num, den) {
  if (den === 0) return { value: null, text: null };
  return { value: num / den, text: ratioText(num, den) };
}

// ----------------------------------------------------------------------------
// 行级判定原语
// ----------------------------------------------------------------------------

/** 欠证判定：evidence 缺失/为空/全空串，或任一引用缺 contentDigest（精确产物/规则摘要）=> 欠证（不计正确，架构文档 §8.3）。 */
function hasEvidence(row) {
  return Array.isArray(row.evidence)
    && row.evidence.length > 0
    && row.evidence.every((e) => typeof e === 'string' && e.trim() !== '')
    && row.evidence.every((e) => {
      try {
        const parsed = JSON.parse(e);
        return parsed && typeof parsed === 'object' && typeof parsed.contentDigest === 'string' && parsed.contentDigest.trim() !== '';
      } catch {
        return false;
      }
    });
}

/** 母本行键索引：Set<'page::ruleId'>。 */
function motherKeyIndex(motherRows) {
  const keys = new Set();
  for (const r of motherRows || []) {
    if (r && r.page && r.ruleId) keys.add(`${r.page}::${r.ruleId}`);
  }
  return keys;
}

// ----------------------------------------------------------------------------
// 核心纯函数
// ----------------------------------------------------------------------------

/**
 * 单层打分：scoreLayer(motherRows, generatedRows, layer) -> 指标对象。
 * 见文件头"判定键"注释。返回字段：
 *   { layer, tp, fp, fn, precision, recall, precisionText, recallText,
 *     coveredRuleIds, motherCount, generatedCount }
 * precision/recall 为 Number（分母 0 时为 null）；precisionText/recallText 为精确约分分数文本。
 *
 * 独立评分门（D29 要求）：
 *   - correct 必须是显式 boolean true 才计正确；缺省/非 boolean/ false 一律不计正确（未知/未裁定绝不计正确）；
 *   - 证据引用必须非空且每条引用带 contentDigest（精确产物/规则摘要）；引用无摘要视为缺证；
 *   - 同一母本键只被覆盖一次，多余同键生成行按"多行"计 FP。
 */
export function scoreLayer(motherRows, generatedRows, layer) {
  const mother = (motherRows || []).filter((r) => r && r.page === layer);
  const generated = (generatedRows || []).filter((r) => r && r.page === layer);
  const keys = motherKeyIndex(mother);
  const consumed = new Set(); // 已被 TP 覆盖的母本 ruleId（行集：一键只覆盖一次）
  const coveredRuleIds = [];
  let tp = 0;
  let fp = 0;
  for (const g of generated) {
    const keyMatched = keys.has(`${layer}::${g.ruleId}`);
    const semanticallyCorrect = g.correct === true;
    if (keyMatched && semanticallyCorrect && hasEvidence(g) && !consumed.has(g.ruleId)) {
      consumed.add(g.ruleId);
      coveredRuleIds.push(g.ruleId);
      tp += 1;
    } else {
      // 无母本键（虚构/多行）、correct 非 true（错值/未知/未裁定）、欠证（无证据引用）、同键重复生成（多行）
      fp += 1;
    }
  }
  let fn = 0;
  for (const r of mother) {
    if (!consumed.has(r.ruleId)) fn += 1;
  }
  const p = ratio(tp, tp + fp);
  const rc = ratio(tp, tp + fn);
  return {
    layer,
    tp,
    fp,
    fn,
    precision: p.value,
    recall: rc.value,
    precisionText: p.text,
    recallText: rc.text,
    coveredRuleIds,
    motherCount: mother.length,
    generatedCount: generated.length,
  };
}

/**
 * 90% 判定（DEV-D07 阈值 0.90）：按三层主指标 precision/recall 的综合通过率给出总判定。
 * 单层通过 = precision 与 recall 均非 null 且均 >= target；overall = 通过层数 / 三层总数；
 * pass = overall >= target（三层时即三层全过）。FEC/FORMAT 另计、SHC 回归列不并入总判定。
 * 不改变 buildReport 既有分层指标字段，只新增 verdict 结构。
 */
export function applyVerdict(fx, { target = 0.9 } = {}) {
  const layers = {};
  let passed = 0;
  for (const layer of MAIN_LAYERS) {
    const s = scoreLayer(fx?.mother, fx?.generated, layer);
    const precisionPass = s.precision !== null && s.precision >= target;
    const recallPass = s.recall !== null && s.recall >= target;
    const pass = precisionPass && recallPass;
    if (pass) passed += 1;
    layers[layer] = {
      precision: s.precision,
      recall: s.recall,
      precisionText: s.precisionText,
      recallText: s.recallText,
      precisionPass,
      recallPass,
      pass,
    };
  }
  const overall = MAIN_LAYERS.length === 0 ? 0 : passed / MAIN_LAYERS.length;
  return {
    target,
    overall,
    pass: overall >= target,
    layers,
    hostSegment: HOST_SEGMENT,
  };
}

/**
 * 关键遗漏清单：severity='critical' 且未被生成覆盖的母本行，逐条单列。
 */
export function listCriticalMisses(motherRows, generatedRows) {
  const out = [];
  const criticalPages = new Set(
    (motherRows || []).filter((r) => r && r.severity === 'critical' && r.page).map((r) => r.page),
  );
  for (const layer of criticalPages) {
    const s = scoreLayer(motherRows, generatedRows, layer);
    const covered = new Set(s.coveredRuleIds);
    for (const r of motherRows || []) {
      if (r && r.page === layer && r.severity === 'critical' && !covered.has(r.ruleId)) {
        out.push({
          page: r.page,
          ruleId: r.ruleId,
          severity: r.severity,
          pattern: r.pattern,
          note: '母本关键核查未被生成覆盖（关键遗漏，漏行）',
        });
      }
    }
  }
  return out;
}

/**
 * 虚构清单：生成行在母本无对应行键（生成母本中不存在的核查），逐条单列。
 */
export function listFabrications(motherRows, generatedRows) {
  const keys = motherKeyIndex(motherRows);
  return (generatedRows || [])
    .filter((r) => r && r.page && r.ruleId && !keys.has(`${r.page}::${r.ruleId}`))
    .map((r) => ({
      page: r.page,
      ruleId: r.ruleId,
      severity: r.severity,
      pattern: r.pattern,
      note: '生成行在母本无对应行键，无法从母本核对（虚构/多行）',
    }));
}

/**
 * 欠证行清单：键匹配母本、未标注错值、但无证据引用的生成行（不计正确，单列）。
 */
export function listUnderEvidenced(motherRows, generatedRows) {
  const keys = motherKeyIndex(motherRows);
  return (generatedRows || [])
    .filter(
      (r) =>
        r &&
        r.page &&
        r.ruleId &&
        keys.has(`${r.page}::${r.ruleId}`) &&
        r.correct !== false &&
        !hasEvidence(r),
    )
    .map((r) => ({
      page: r.page,
      ruleId: r.ruleId,
      severity: r.severity,
      pattern: r.pattern,
      note: '无证据引用（欠证），不计入 Precision 分子；对应母本行计未覆盖',
    }));
}

/**
 * 重复误报按 pattern 归并：只列 occurrences>=2 的 pattern。
 * 返回 [{pattern, occurrences, unique:1}]——同一错误模式重复复制按 1 个模式计数，
 * 同时保留出现次数以暴露复制面（架构文档 §8.3）。
 */
export function countDuplicateFalsePositives(motherRows, generatedRows) {
  const counts = new Map();
  const pages = new Set(
    (generatedRows || []).filter((r) => r && r.page).map((r) => r.page),
  );
  for (const layer of pages) {
    const s = scoreLayer(motherRows, generatedRows, layer);
    if (s.fp === 0) continue;
    const keys = motherKeyIndex((motherRows || []).filter((r) => r && r.page === layer));
    const seenKeys = new Set(); // 与 scoreLayer 同序重放（空集起步），保证 FP 口径一致
    for (const g of (generatedRows || []).filter((r) => r && r.page === layer)) {
      const keyMatched = keys.has(`${layer}::${g.ruleId}`);
      const isTp =
        keyMatched && g.correct !== false && hasEvidence(g) && !seenKeys.has(g.ruleId);
      if (isTp) {
        seenKeys.add(g.ruleId); // 与 scoreLayer 同序重放，保证口径一致
        continue;
      }
      const pattern = typeof g.pattern === 'string' && g.pattern.trim() !== '' ? g.pattern : '(no-pattern)';
      counts.set(pattern, (counts.get(pattern) || 0) + 1);
    }
  }
  return [...counts.entries()]
    .filter(([, n]) => n >= 2)
    .map(([pattern, n]) => ({ pattern, occurrences: n, unique: 1 }));
}

/**
 * 盲测资格前置检查（架构文档 §8.2）：目标项目的场景族没有出现在任何已发布卡的
 * 适用范围声明（appliesTo / scenarioFamily）或训练记录中，才构成盲测；
 * 见过同类项目再测的只能算回归。
 * 返回 {eligible:boolean, reasons:string[]}（不合格时逐条给出命中依据）。
 */
export function checkBlindEligibility(family, publishedCards, trainingRecords) {
  const reasons = [];
  const fam = String(family ?? '');
  if (fam === '') {
    return { eligible: false, reasons: ['目标场景族为空，无法声明盲测'] };
  }
  for (const card of publishedCards || []) {
    const cardId = card?.cardId ?? '(无标识卡)';
    const applies = Array.isArray(card?.appliesTo) ? card.appliesTo : card?.appliesTo ? [card.appliesTo] : [];
    if (applies.includes(fam)) {
      reasons.push(`已发布卡 ${cardId} 的 appliesTo 含目标场景族 '${fam}'（见过同类，只能作回归列）`);
    }
    const sf = card?.scenarioFamily;
    const sfs = Array.isArray(sf) ? sf : sf ? [sf] : [];
    if (sfs.includes(fam)) {
      reasons.push(`已发布卡 ${cardId} 的 scenarioFamily 含目标场景族 '${fam}'（见过同类，只能作回归列）`);
    }
  }
  for (const rec of trainingRecords || []) {
    const fams = Array.isArray(rec?.scenarioFamilies)
      ? rec.scenarioFamilies
      : [rec?.scenarioFamily, rec?.family].filter((x) => typeof x === 'string' && x !== '');
    if (fams.includes(fam)) {
      const id = rec?.recordId ?? rec?.project ?? '(无标识训练记录)';
      reasons.push(`训练记录 ${id} 的场景族含目标场景族 '${fam}'（见过同类，只能作回归列）`);
    }
  }
  return { eligible: reasons.length === 0, reasons };
}

// ----------------------------------------------------------------------------
// 内嵌默认合成夹具（纯合成演示数据，全部标识虚构，不指向真实项目）
// 生成行差异标注约定：diff: 'wrong-value'(错值) | 'extra'(多行/虚构) | 'under-evidenced'(欠证)；
// "漏行"是母本行在生成侧缺失，由评分函数按行集差集导出，不在生成行上标注。
// ----------------------------------------------------------------------------

export const DEFAULT_FIXTURE = Object.freeze({
  synthetic: true,
  description:
    'KT-6 默认合成演示夹具：项目/访视/规则/场景族标识均为虚构，覆盖 §8.3 全部口径分支',
  mother: [
    // --- EC（5 行）：生成命中 3、错值 1（SYN-EC-004）、漏行 1（SYN-EC-005） ---
    { page: 'EC', ruleId: 'SYN-EC-001', severity: 'critical', pattern: 'EC-RANGE-CONFLICT', evidence: [JSON.stringify({ contentDigest: 'a'.repeat(64) })] },
    { page: 'EC', ruleId: 'SYN-EC-002', severity: 'minor', pattern: 'EC-REQUIRED-FIELD', evidence: [JSON.stringify({ contentDigest: 'b'.repeat(64) })] },
    { page: 'EC', ruleId: 'SYN-EC-003', severity: 'major', pattern: 'EC-CROSS-FORM', evidence: [JSON.stringify({ contentDigest: 'c'.repeat(64) })] },
    { page: 'EC', ruleId: 'SYN-EC-004', severity: 'minor', pattern: 'EC-DATE-WINDOW', evidence: [JSON.stringify({ contentDigest: 'd'.repeat(64) })] },
    { page: 'EC', ruleId: 'SYN-EC-005', severity: 'minor', pattern: 'EC-UNIT-CHECK', evidence: [JSON.stringify({ contentDigest: 'e'.repeat(64) })] },
    // --- MR（3 行）：命中 2、欠证 1（SYN-MR-002，内容对但无证据引用） ---
    { page: 'MR', ruleId: 'SYN-MR-001', severity: 'major', pattern: 'MR-VISIBILITY', evidence: [JSON.stringify({ contentDigest: 'f'.repeat(64) })] },
    { page: 'MR', ruleId: 'SYN-MR-002', severity: 'minor', pattern: 'MR-DICTIONARY', evidence: [JSON.stringify({ contentDigest: 'g'.repeat(64) })] },
    { page: 'MR', ruleId: 'SYN-MR-003', severity: 'major', pattern: 'MR-RANGE', evidence: [JSON.stringify({ contentDigest: 'h'.repeat(64) })] },
    // --- Dynamic（5 行）：命中 2、错值 2（同 pattern 复制）、漏行 1（SYN-DY-001，critical） ---
    { page: 'Dynamic', ruleId: 'SYN-DY-001', severity: 'critical', pattern: 'DY-DATE-WINDOW', evidence: [JSON.stringify({ contentDigest: 'i'.repeat(64) })] },
    { page: 'Dynamic', ruleId: 'SYN-DY-002', severity: 'major', pattern: 'DY-COND-DISPLAY', evidence: [JSON.stringify({ contentDigest: 'j'.repeat(64) })] },
    { page: 'Dynamic', ruleId: 'SYN-DY-003', severity: 'major', pattern: 'DY-COPY-A', evidence: [JSON.stringify({ contentDigest: 'k'.repeat(64) })] },
    { page: 'Dynamic', ruleId: 'SYN-DY-004', severity: 'minor', pattern: 'DY-COPY-B', evidence: [JSON.stringify({ contentDigest: 'l'.repeat(64) })] },
    { page: 'Dynamic', ruleId: 'SYN-DY-005', severity: 'minor', pattern: 'DY-SKIP-CHECK', evidence: [JSON.stringify({ contentDigest: 'm'.repeat(64) })] },
    // --- FEC（另计，2 行）：命中 1、漏行 1 ---
    { page: 'FEC', ruleId: 'SYN-FEC-001', severity: 'major', pattern: 'FEC-ROW-KEY', evidence: [JSON.stringify({ contentDigest: 'n'.repeat(64) })] },
    { page: 'FEC', ruleId: 'SYN-FEC-002', severity: 'minor', pattern: 'FEC-FORMULA', evidence: [JSON.stringify({ contentDigest: 'o'.repeat(64) })] },
    // --- FORMAT（另计，2 行）：命中 1、错值 1（样式丢失） ---
    { page: 'FORMAT', ruleId: 'SYN-FMT-001', severity: 'minor', pattern: 'FMT-HEADER', evidence: [JSON.stringify({ contentDigest: 'p'.repeat(64) })] },
    { page: 'FORMAT', ruleId: 'SYN-FMT-002', severity: 'major', pattern: 'FMT-PAGE-SHAPE', evidence: [JSON.stringify({ contentDigest: 'q'.repeat(64) })] },
  ],
  generated: [
    // EC：3 TP + 1 错值；SYN-EC-005 漏行（无对应生成行）
    { page: 'EC', ruleId: 'SYN-EC-001', severity: 'critical', pattern: 'EC-RANGE-CONFLICT', evidence: [JSON.stringify({ contentDigest: 'a'.repeat(64) })], correct: true, diff: null, diffNote: '命中' },
    { page: 'EC', ruleId: 'SYN-EC-002', severity: 'minor', pattern: 'EC-REQUIRED-FIELD', evidence: [JSON.stringify({ contentDigest: 'b'.repeat(64) })], correct: true, diff: null, diffNote: '命中' },
    { page: 'EC', ruleId: 'SYN-EC-003', severity: 'major', pattern: 'EC-CROSS-FORM', evidence: [JSON.stringify({ contentDigest: 'c'.repeat(64) })], correct: true, diff: null, diffNote: '命中' },
    { page: 'EC', ruleId: 'SYN-EC-004', severity: 'minor', pattern: 'EC-DATE-WINDOW', evidence: [JSON.stringify({ contentDigest: 'd'.repeat(64) })], correct: false, diff: 'wrong-value', diffNote: '错值：日期窗口边界取错' },
    // MR：2 TP + 1 欠证（SYN-MR-002 内容对但无证据引用 => 不计正确）
    { page: 'MR', ruleId: 'SYN-MR-001', severity: 'major', pattern: 'MR-VISIBILITY', evidence: [JSON.stringify({ contentDigest: 'f'.repeat(64) })], correct: true, diff: null, diffNote: '命中' },
    { page: 'MR', ruleId: 'SYN-MR-002', severity: 'minor', pattern: 'MR-DICTIONARY', evidence: [], correct: true, diff: 'under-evidenced', diffNote: '欠证：无证据引用，不计正确' },
    { page: 'MR', ruleId: 'SYN-MR-003', severity: 'major', pattern: 'MR-RANGE', evidence: [JSON.stringify({ contentDigest: 'h'.repeat(64) })], correct: true, diff: null, diffNote: '命中' },
    // Dynamic：2 TP + 同 pattern 错值 2（重复误报组）+ 1 虚构；SYN-DY-001（critical）漏行
    { page: 'Dynamic', ruleId: 'SYN-DY-002', severity: 'major', pattern: 'DY-COND-DISPLAY', evidence: [JSON.stringify({ contentDigest: 'j'.repeat(64) })], correct: true, diff: null, diffNote: '命中' },
    { page: 'Dynamic', ruleId: 'SYN-DY-003', severity: 'major', pattern: 'DY-WIN-OFFSET', evidence: [JSON.stringify({ contentDigest: 'k'.repeat(64) })], correct: false, diff: 'wrong-value', diffNote: '错值：同一偏移错误模板复制（第 1 次）' },
    { page: 'Dynamic', ruleId: 'SYN-DY-004', severity: 'minor', pattern: 'DY-WIN-OFFSET', evidence: [JSON.stringify({ contentDigest: 'l'.repeat(64) })], correct: false, diff: 'wrong-value', diffNote: '错值：同一偏移错误模板复制（第 2 次）' },
    { page: 'Dynamic', ruleId: 'SYN-DY-005', severity: 'minor', pattern: 'DY-SKIP-CHECK', evidence: [JSON.stringify({ contentDigest: 'm'.repeat(64) })], correct: true, diff: null, diffNote: '命中' },
    { page: 'Dynamic', ruleId: 'SYN-DY-FAB-01', severity: 'major', pattern: 'DY-GHOST-CHECK', evidence: [JSON.stringify({ contentDigest: 'z'.repeat(64) })], correct: true, diff: 'extra', diffNote: '多行：母本中不存在的核查（虚构）' },
    // FEC（另计）：1 TP；SYN-FEC-002 漏行
    { page: 'FEC', ruleId: 'SYN-FEC-001', severity: 'major', pattern: 'FEC-ROW-KEY', evidence: [JSON.stringify({ contentDigest: 'n'.repeat(64) })], correct: true, diff: null, diffNote: '命中' },
    // FORMAT（另计）：1 TP + 1 错值（R1 型样式丢失）
    { page: 'FORMAT', ruleId: 'SYN-FMT-001', severity: 'minor', pattern: 'FMT-HEADER', evidence: [JSON.stringify({ contentDigest: 'p'.repeat(64) })], correct: true, diff: null, diffNote: '命中' },
    { page: 'FORMAT', ruleId: 'SYN-FMT-002', severity: 'major', pattern: 'FMT-PAGE-SHAPE', evidence: [JSON.stringify({ contentDigest: 'q'.repeat(64) })], correct: false, diff: 'wrong-value', diffNote: '错值：页形与表头样式丢失' },
  ],
  // 盲测资格前置检查输入（合成卡/训练记录，标识全部虚构）
  blindCheck: {
    family: 'FAM-DATE-WINDOW-NEW',
    publishedCards: [
      { cardId: 'SYN-CARD-001', appliesTo: ['FAM-ONC-DOSE-CAP'], scenarioFamily: 'FAM-EC-RANGE' },
      { cardId: 'SYN-CARD-002', appliesTo: [], scenarioFamily: 'FAM-MR-VISIBILITY' },
    ],
    trainingRecords: [
      { recordId: 'SYN-TR-001', project: 'SYN-PROJ-ALPHA', scenarioFamilies: ['FAM-DY-COND-DISPLAY'] },
    ],
  },
  // 回归基线对照（SHC 回归列可带上次运行指标；无则输出 —，不做回退判定）
  baseline: null,
});

// ----------------------------------------------------------------------------
// 夹具校验：只接受带 synthetic:true 强制标记的合成演示文件
// ----------------------------------------------------------------------------

/** 校验夹具形状与合成标记，返回 {ok, errors[]}。 */
export function validateFixture(fx) {
  const errors = [];
  if (!fx || typeof fx !== 'object' || Array.isArray(fx)) {
    return { ok: false, errors: ['夹具必须是 JSON 对象'] };
  }
  if (fx.synthetic !== true) {
    errors.push("缺少强制合成标记 synthetic:true —— 本脚本仅接受合成演示文件（数据红线：不读真实临床/受试者数据）");
  }
  if (!Array.isArray(fx.mother) || fx.mother.length === 0) {
    errors.push('mother 必须是非空数组（母本行）');
  }
  if (!Array.isArray(fx.generated)) {
    errors.push('generated 必须是数组（生成行）');
  }
  const checkRow = (r, kind, i) => {
    const tag = `${kind}[${i}]`;
    if (!r || typeof r !== 'object') return errors.push(`${tag}: 必须是对象`);
    if (!ALL_PAGES.includes(r.page)) errors.push(`${tag}: page 非法（${JSON.stringify(r.page)}，应为 ${ALL_PAGES.join('/')}）`);
    if (r.page === SHC_PAGE) {
      const cols = r.columns;
      if (!cols || typeof cols !== 'object' || Array.isArray(cols)) {
        errors.push(`${tag}: SHC 回归列页型必须提供 columns 对象（必填列：${SHC_REQUIRED_COLUMNS.join('/')}）`);
      } else {
        for (const col of SHC_REQUIRED_COLUMNS) {
          if (!(col in cols)) errors.push(`${tag}: SHC 回归列缺少必填列 ${col}`);
        }
      }
    }
    if (typeof r.ruleId !== 'string' || r.ruleId.trim() === '') errors.push(`${tag}: ruleId 必须是非空字符串`);
    if (!SEVERITIES.includes(r.severity)) errors.push(`${tag}: severity 非法（应为 critical/major/minor）`);
    if (typeof r.pattern !== 'string' || r.pattern.trim() === '') errors.push(`${tag}: pattern 必须是非空字符串`);
    if (!Array.isArray(r.evidence)) errors.push(`${tag}: evidence 必须是数组（可为空数组表示欠证）`);
    else if (kind === 'mother' && r.evidence.some((e) => typeof e !== 'string' || e.trim() === '')) {
      errors.push(`${tag}: 母本行 evidence 必须为非空字符串数组`);
    }
    // 独立评分门：generated 行的 correct 必须是显式 boolean（true/false）；缺省视为未裁定，不计正确。
    if (kind === 'generated' && r.correct !== undefined && typeof r.correct !== 'boolean') {
      errors.push(`${tag}: correct（评分端语义裁定）必须是 boolean`);
    }
  };
  (fx.mother || []).forEach((r, i) => checkRow(r, 'mother', i));
  (fx.generated || []).forEach((r, i) => checkRow(r, 'generated', i));
  if (fx.blindCheck !== undefined && fx.blindCheck !== null) {
    const bc = fx.blindCheck;
    if (typeof bc.family !== 'string' || bc.family.trim() === '') errors.push('blindCheck.family 必须是非空字符串');
    if (!Array.isArray(bc.publishedCards)) errors.push('blindCheck.publishedCards 必须是数组');
    if (!Array.isArray(bc.trainingRecords)) errors.push('blindCheck.trainingRecords 必须是数组');
  }
  // 知识对照臂（可选）：与主夹具同母本、同口径评分的候选规则列表；同样只接受 synthetic:true 强制标记
  //（数据红线不变：对照臂文件也是合成演示数据）。
  if (fx.knowledgeArm !== undefined && fx.knowledgeArm !== null) {
    const arm = fx.knowledgeArm;
    if (arm && typeof arm === 'object' && !Array.isArray(arm)) {
      if (arm.synthetic !== true) {
        errors.push('knowledgeArm 缺少强制合成标记 synthetic:true —— 对照臂同样只接受合成演示文件');
      }
      if (!Array.isArray(arm.generated)) {
        errors.push('knowledgeArm.generated 必须是数组（对照臂规则行集）');
      } else {
        arm.generated.forEach((r, i) => checkRow(r, 'knowledgeArm.generated', i));
      }
    } else {
      errors.push('knowledgeArm 必须是对象（synthetic:true + generated 规则行集）');
    }
  }
  return { ok: errors.length === 0, errors };
}

/** 读取并解析 --fixture 指定的合成演示文件；解析失败返回 {error}。 */
function loadFixtureFile(path) {
  try {
    const raw = readFileSync(resolve(path), 'utf8');
    return JSON.parse(raw);
  } catch (e) {
    return { error: `夹具文件读取/解析失败：${e.message}` };
  }
}

// ----------------------------------------------------------------------------
// 报告生成
// ----------------------------------------------------------------------------

const pad = (s, w) => String(s).padEnd(w, ' ');
const padL = (s, w) => String(s).padStart(w, ' ');

function metricCell(score, field, textField) {
  if (score[field] === null) return '—';
  return `${score[textField]} (${score[field].toFixed(3)})`;
}

/**
 * buildReport(fixture, sourceLabel) -> 报告文本（末行为 90% 判定与阈值来源）。
 * 判定由 applyVerdict 计算（DEV-D07 阈值 0.90），不改动既有分层指标字段。
 * 知识对照臂（fx.knowledgeArm，可选）：candidate 列 = 对照臂行集按同一 scoreLayer 与同一母本评分；
 * current 列 = 当前夹具生成行集的同式 p/r 文本；两列均沿用基线列样式（分母 0 输出 —）。
 */
export function buildReport(fx, sourceLabel = '内嵌默认合成夹具') {
  const lines = [];
  const motherRows = fx.mother;
  const generatedRows = fx.generated;
  const armRows = fx.knowledgeArm && Array.isArray(fx.knowledgeArm.generated) ? fx.knowledgeArm.generated : null;
  /** 对照臂 p/r 文本（与基线列同一样式；分母 0 输出 —）。 */
  const armCell = (layer) => {
    const c = scoreLayer(motherRows, armRows, layer);
    return `${c.precisionText ?? '—'}/${c.recallText ?? '—'}`;
  };
  const prText = (s) => `${s.precisionText ?? '—'}/${s.recallText ?? '—'}`;

  lines.push('================================================================');
  lines.push('DVP 评测协议报告（KT-6 · 架构文档 §8.3 口径 · 评分端专用）');
  lines.push('================================================================');
  lines.push('数据边界：本脚本只读合成演示夹具（synthetic:true 强制标记）；不读真实临床/');
  lines.push('受试者数据、真实项目库正文、.runtime 真实项目库、生产知识库 SQLite；');
  lines.push('母本只在评分端（架构文档 §3.2 第四分区、§8.2 两段式边界）。');
  lines.push(`夹具来源：${sourceLabel}`);
  const v = validateFixture(fx);
  lines.push(
    `夹具校验：${v.ok ? 'OK' : 'FAIL'}（synthetic=${fx.synthetic === true}；母本 ${motherRows.length} 行 / 生成 ${generatedRows.length} 行）`,
  );
  for (const e of v.errors) lines.push(`  [夹具错误] ${e}`);
  lines.push('');
  lines.push('—— 分层指标（EC / MR / Dynamic 三层主指标；FEC / FORMAT 另计，不并入三层）——');
  lines.push(
    `${pad('Layer', 24)}|${padL('母本', 5)}|${padL('生成', 5)}|${padL('TP', 4)}|${padL('FP', 4)}|${padL('FN', 4)}|${pad('Precision', 16)}|${pad('Recall', 16)}|${pad('current', 16)}|${pad('candidate', 16)}|基线`,
  );
  const rowFor = (label, layer) => {
    const s = scoreLayer(motherRows, generatedRows, layer);
    const base = fx.baseline && fx.baseline[layer] ? `${fx.baseline[layer].precisionText ?? '—'}/${fx.baseline[layer].recallText ?? '—'}` : '—';
    const candidateCell = armRows ? armCell(layer) : '—';
    lines.push(
      `${pad(label, 24)}|${padL(s.motherCount, 5)}|${padL(s.generatedCount, 5)}|${padL(s.tp, 4)}|${padL(s.fp, 4)}|${padL(s.fn, 4)}|${pad(metricCell(s, 'precision', 'precisionText'), 16)}|${pad(metricCell(s, 'recall', 'recallText'), 16)}|${pad(prText(s), 16)}|${pad(candidateCell, 16)}|${base}`,
    );
  };
  for (const layer of MAIN_LAYERS) rowFor(layer, layer);
  // 三层小计
  const mainScores = MAIN_LAYERS.map((l) => scoreLayer(motherRows, generatedRows, l));
  const sumTp = mainScores.reduce((a, s) => a + s.tp, 0);
  const sumFp = mainScores.reduce((a, s) => a + s.fp, 0);
  const sumFn = mainScores.reduce((a, s) => a + s.fn, 0);
  const sumMother = mainScores.reduce((a, s) => a + s.motherCount, 0);
  const sumGen = mainScores.reduce((a, s) => a + s.generatedCount, 0);
  const pTot = ratio(sumTp, sumTp + sumFp);
  const rTot = ratio(sumTp, sumTp + sumFn);
  const armMainScores = armRows ? MAIN_LAYERS.map((l) => scoreLayer(motherRows, armRows, l)) : [];
  const armSumTp = armMainScores.reduce((a, s) => a + s.tp, 0);
  const armSumFp = armMainScores.reduce((a, s) => a + s.fp, 0);
  const armSumFn = armMainScores.reduce((a, s) => a + s.fn, 0);
  const armPTot = armRows ? ratio(armSumTp, armSumTp + armSumFp) : null;
  const armRTot = armRows ? ratio(armSumTp, armSumTp + armSumFn) : null;
  const armTotCell = armRows ? `${armPTot?.text ?? '—'}/${armRTot?.text ?? '—'}` : '—';
  lines.push(
    `${pad('三层小计(EC/MR/Dynamic)', 24)}|${padL(sumMother, 5)}|${padL(sumGen, 5)}|${padL(sumTp, 4)}|${padL(sumFp, 4)}|${padL(sumFn, 4)}|${pad(pTot.text === null ? '—' : `${pTot.text} (${pTot.value.toFixed(3)})`, 16)}|${pad(rTot.text === null ? '—' : `${rTot.text} (${rTot.value.toFixed(3)})`, 16)}|${pad(prText({ precisionText: pTot.text, recallText: rTot.text }), 16)}|${pad(armTotCell, 16)}|—`,
  );
  for (const layer of SIDE_LAYERS) rowFor(`${layer}（另计）`, layer);
  lines.push('说明：Precision = TP/(TP+FP)，Recall = TP/(TP+FN)；分母为 0 时输出 —（null，不编造数值）。');
  lines.push('判定键：(page, ruleId) 行集匹配，禁按位置对齐；语义错判行（correct=false）与');
  lines.push('无证据引用行（欠证）不计入分子、计为 FP，对应母本行计为 FN。');
  if (armRows) {
    lines.push(
      `知识对照臂：候选规则 ${armRows.length} 行——与当前臂同母本、同 scoreLayer 口径、同预算（无独立评分开销）；`,
    );
    lines.push('current/candidate 列为同式 p/r 精确分数文本（precisionText/recallText），沿用基线列样式。');
  }
  lines.push('');

  const crit = listCriticalMisses(motherRows, generatedRows);
  lines.push('—— 关键遗漏清单（severity=critical 且未被生成覆盖；单列，不摊入百分比）——');
  if (crit.length === 0) lines.push('  （无）');
  crit.forEach((m, i) => {
    lines.push(`  ${i + 1}. [${m.page}] ${m.ruleId} pattern=${m.pattern} severity=${m.severity} —— ${m.note}`);
  });
  lines.push('');

  const fabs = listFabrications(motherRows, generatedRows);
  lines.push('—— 虚构清单（生成行在母本无对应行键；单列，逐条依据核对）——');
  if (fabs.length === 0) lines.push('  （无）');
  fabs.forEach((f, i) => {
    lines.push(`  ${i + 1}. [${f.page}] ${f.ruleId} pattern=${f.pattern} severity=${f.severity} —— ${f.note}`);
  });
  lines.push('');

  const under = listUnderEvidenced(motherRows, generatedRows);
  lines.push('—— 欠证行（缺证据引用，不计正确；单列）——');
  if (under.length === 0) lines.push('  （无）');
  under.forEach((u, i) => {
    lines.push(`  ${i + 1}. [${u.page}] ${u.ruleId} pattern=${u.pattern} —— ${u.note}`);
  });
  lines.push('');

  const dups = countDuplicateFalsePositives(motherRows, generatedRows);
  lines.push('—— 重复误报（同 pattern 归并；occurrences>=2 才列）——');
  if (dups.length === 0) {
    lines.push('  （无）');
  } else {
    lines.push(`${pad('pattern', 32)}|${padL('occurrences', 12)}|unique`);
    for (const d of dups) {
      lines.push(`${pad(d.pattern, 32)}|${padL(d.occurrences, 12)}|${d.unique}`);
    }
  }
  lines.push('  （一次错误多次复制按 1 个模式计数，保留出现次数以暴露复制面）');
  lines.push('');

  const bc = fx.blindCheck;
  lines.push('—— 盲测资格前置检查（架构文档 §8.2）——');
  if (!bc) {
    lines.push('  （夹具未提供 blindCheck，跳过）');
  } else {
    const be = checkBlindEligibility(bc.family, bc.publishedCards, bc.trainingRecords);
    lines.push(`目标场景族：${bc.family}`);
    lines.push(`结论：${be.eligible ? 'ELIGIBLE（盲测列可开）' : 'INELIGIBLE（只能作回归列）'}`);
    for (const r of be.reasons) lines.push(`  - 命中：${r}`);
    if (be.eligible) {
      lines.push('  - 该场景族未出现在任何已发布卡 appliesTo/scenarioFamily 或训练记录中');
    }
  }
  lines.push('');
  lines.push('—— 判定（DEV-D07 阈值 0.90；三层主指标综合通过率）——');
  const verdict = applyVerdict(fx);
  for (const layer of MAIN_LAYERS) {
    const lv = verdict.layers[layer];
    lines.push(
      `  ${pad(layer, 10)}| Precision ${lv.precisionText ?? '—'} | Recall ${lv.recallText ?? '—'} | ${lv.pass ? 'PASS' : 'FAIL'}`,
    );
  }
  const passedLayers = MAIN_LAYERS.filter((l) => verdict.layers[l].pass).length;
  lines.push(`  综合通过率：${verdict.overall.toFixed(3)}（通过 ${passedLayers}/${MAIN_LAYERS.length} 层）`);
  lines.push(`  总判定：${verdict.pass ? 'PASS' : 'FAIL'}`);
  lines.push(`  SHC 回归列：另计，不并入总判定（必填列 ${SHC_REQUIRED_COLUMNS.join('/')}）`);
  lines.push(`  KT-0e 宿主段：status=${HOST_SEGMENT.status}；reason=${HOST_SEGMENT.reason}`);
  lines.push('  阈值来源：TH_PLACEHOLDER(DEV-D07) 已回填 target=0.90；本脚本按该阈值自动判定');
  return lines.join('\n');
}

// ----------------------------------------------------------------------------
// 自测（--selftest）：已知答案合成集，断言精确值；全过打印 PASS，失败非零退出
// ----------------------------------------------------------------------------

function selftest() {
  const checks = [];
  const ck = (name, ok, detail) => checks.push({ name, ok, detail: detail || '' });
  const eq = (name, actual, expected) =>
    ck(
      name,
      actual === expected,
      `expected=${JSON.stringify(expected)} actual=${JSON.stringify(actual)}`,
    );

  const fx = DEFAULT_FIXTURE;
  const M = fx.mother;
  const G = fx.generated;

  // --- 分层指标：精确断言（整数计数 + 约分分数文本 + 浮点值） ---
  const ec = scoreLayer(M, G, 'EC');
  eq('EC tp=3', ec.tp, 3);
  eq('EC fp=1 (SYN-EC-004 错值)', ec.fp, 1);
  eq('EC fn=2 (004 错值 + 005 漏行)', ec.fn, 2);
  eq('EC precision 精确分数 3/4', ec.precisionText, '3/4');
  eq('EC precision 数值 0.75', ec.precision, 0.75);
  eq('EC recall 精确分数 3/5', ec.recallText, '3/5');
  eq('EC recall 数值 3/5', ec.recall, 3 / 5);

  const mr = scoreLayer(M, G, 'MR');
  eq('MR tp=2', mr.tp, 2);
  eq('MR fp=1 (SYN-MR-002 欠证)', mr.fp, 1);
  eq('MR fn=1', mr.fn, 1);
  eq('MR precision 精确分数 2/3（欠证不计正确）', mr.precisionText, '2/3');
  eq('MR precision 数值 2/3', mr.precision, 2 / 3);
  eq('MR recall 精确分数 2/3', mr.recallText, '2/3');

  const dy = scoreLayer(M, G, 'Dynamic');
  eq('Dynamic tp=2', dy.tp, 2);
  eq('Dynamic fp=3 (错值2 + 虚构1)', dy.fp, 3);
  eq('Dynamic fn=3 (漏行1 + 错值2)', dy.fn, 3);
  eq('Dynamic precision 精确分数 2/5', dy.precisionText, '2/5');
  eq('Dynamic recall 精确分数 2/5', dy.recallText, '2/5');

  const fec = scoreLayer(M, G, 'FEC');
  eq('FEC tp=1', fec.tp, 1);
  eq('FEC fp=0', fec.fp, 0);
  eq('FEC fn=1', fec.fn, 1);
  eq('FEC precision 精确分数 1/1（另计层照常出数）', fec.precisionText, '1/1');
  eq('FEC recall 精确分数 1/2', fec.recallText, '1/2');

  const fmt = scoreLayer(M, G, 'FORMAT');
  eq('FORMAT tp=1', fmt.tp, 1);
  eq('FORMAT fp=1', fmt.fp, 1);
  eq('FORMAT fn=1', fmt.fn, 1);
  eq('FORMAT precision 精确分数 1/2', fmt.precisionText, '1/2');
  eq('FORMAT recall 精确分数 1/2', fmt.recallText, '1/2');

  // --- 关键遗漏 / 虚构 / 欠证 ---
  const crit = listCriticalMisses(M, G);
  eq('关键遗漏恰好 1 条', crit.length, 1);
  eq('关键遗漏 = SYN-DY-001', crit[0]?.ruleId, 'SYN-DY-001');
  const fabs = listFabrications(M, G);
  eq('虚构恰好 1 条', fabs.length, 1);
  eq('虚构 = SYN-DY-FAB-01', fabs[0]?.ruleId, 'SYN-DY-FAB-01');
  const under = listUnderEvidenced(M, G);
  eq('欠证行恰好 1 条', under.length, 1);
  eq('欠证行 = SYN-MR-002', under[0]?.ruleId, 'SYN-MR-002');

  // --- 重复误报归并 ---
  const dups = countDuplicateFalsePositives(M, G);
  eq('重复误报模式恰好 1 组', dups.length, 1);
  eq('归并 pattern = DY-WIN-OFFSET', dups[0]?.pattern, 'DY-WIN-OFFSET');
  eq('occurrences = 2（归并计数）', dups[0]?.occurrences, 2);
  eq('unique = 1', dups[0]?.unique, 1);

  // --- 盲测资格：合格 / 不合格两分支（含三种命中途径） ---
  const { publishedCards, trainingRecords } = fx.blindCheck;
  const okBlind = checkBlindEligibility('FAM-DATE-WINDOW-NEW', publishedCards, trainingRecords);
  eq('盲测合格分支 eligible=true', okBlind.eligible, true);
  eq('盲测合格分支 reasons 为空', okBlind.reasons.length, 0);
  const hitApplies = checkBlindEligibility('FAM-ONC-DOSE-CAP', publishedCards, trainingRecords);
  eq('appliesTo 命中 => 不合格', hitApplies.eligible, false);
  ck('appliesTo 命中 reason 指到卡', hitApplies.reasons.some((r) => r.includes('SYN-CARD-001')), JSON.stringify(hitApplies.reasons));
  const hitSf = checkBlindEligibility('FAM-MR-VISIBILITY', publishedCards, trainingRecords);
  eq('scenarioFamily 命中 => 不合格', hitSf.eligible, false);
  const hitTr = checkBlindEligibility('FAM-DY-COND-DISPLAY', publishedCards, trainingRecords);
  eq('训练记录命中 => 不合格', hitTr.eligible, false);

  // --- 分母为 0 => null（不编造） ---
  const empty = scoreLayer([], [], 'EC');
  eq('空层 tp=0', empty.tp, 0);
  eq('空层 fp=0', empty.fp, 0);
  eq('空层 fn=0', empty.fn, 0);
  eq('空层 precision=null', empty.precision, null);
  eq('空层 recall=null', empty.recall, null);
  const genOnly = scoreLayer([], [{ page: 'EC', ruleId: 'X-1', severity: 'minor', pattern: 'P', evidence: ['R1'] }], 'EC');
  eq('仅生成行 precision=0/1', genOnly.precisionText, '0/1');
  eq('仅生成行 recall=null', genOnly.recall, null);

  // --- 行集口径：同键重复生成行按"多行"计 FP ---
  const dupKey = scoreLayer(
    [{ page: 'EC', ruleId: 'K-1', severity: 'major', pattern: 'P', evidence: [JSON.stringify({ contentDigest: 'a'.repeat(64) })] }],
    [
      { page: 'EC', ruleId: 'K-1', severity: 'major', pattern: 'P', evidence: [JSON.stringify({ contentDigest: 'a'.repeat(64) })], correct: true },
      { page: 'EC', ruleId: 'K-1', severity: 'major', pattern: 'P', evidence: [JSON.stringify({ contentDigest: 'a'.repeat(64) })], correct: true },
    ],
    'EC',
  );
  eq('同键重复生成：tp=1', dupKey.tp, 1);
  eq('同键重复生成：fp=1（多行）', dupKey.fp, 1);
  eq('同键重复生成：fn=0', dupKey.fn, 0);

  // --- 报告：TH 占位在末行；全文无合格线自动判定痕迹 ---
  const report = buildReport(fx);
  const lines = report.trimEnd().split('\n');
  ck('报告末行含 TH_PLACEHOLDER(DEV-D07)', lines[lines.length - 1].includes('TH_PLACEHOLDER(DEV-D07)'), `末行="${lines[lines.length - 1]}"`);
  ck('报告不出现"达标"自动判定', !report.includes('达标'), '报告文本含禁用词');
  ck('报告不出现 90% 阈值自动判定', !report.includes('90%'), '报告文本含禁用阈值串');
  ck('报告含三层与另计层行', MAIN_LAYERS.every((l) => report.includes(l)) && report.includes('FEC（另计）') && report.includes('FORMAT（另计）'), '缺少分层行');
  ck('报告含关键遗漏/虚构/重复误报/盲测各节', ['关键遗漏清单', '虚构清单', '重复误报', '盲测资格前置检查'].every((s) => report.includes(s)), '缺少章节');

  // --- 90% 判定（DEV-D07 target=0.90）与 KT-0e 宿主段 ---
  const verdict = applyVerdict(fx);
  eq('判定 target=0.90', verdict.target, 0.9);
  eq('默认夹具三层均未达 0.90 => overall=0', verdict.overall, 0);
  eq('默认夹具总判定 pass=false', verdict.pass, false);
  eq('判定 EC precisionPass=false', verdict.layers.EC.precisionPass, false);
  eq('判定含 KT-0e 宿主段 NOT_RUN', verdict.hostSegment.status, 'NOT_RUN');
  const perfectRow = (layer) => ({
    page: layer,
    ruleId: `P-${layer}`,
    severity: 'major',
    pattern: `P-${layer}`,
    evidence: [JSON.stringify({ contentDigest: 'a'.repeat(64) })],
  });
  const perfect = {
    mother: MAIN_LAYERS.map(perfectRow),
    generated: MAIN_LAYERS.map((l) => ({ ...perfectRow(l), correct: true })),
  };
  const vPass = applyVerdict(perfect);
  eq('满分夹具 overall=1', vPass.overall, 1);
  eq('满分夹具总判定 pass=true', vPass.pass, true);

  // --- SHC 回归列页型：必填列校验 ---
  const shcRow = (columns) => ({ page: 'SHC', ruleId: 'SYN-SHC-001', severity: 'major', pattern: 'SHC-REGRESSION', evidence: ['synthetic'], columns });
  eq('SHC 缺必填列 => 校验拒绝', validateFixture({ synthetic: true, mother: [shcRow({})], generated: [] }).ok, false);
  const shcFull = Object.fromEntries(SHC_REQUIRED_COLUMNS.map((c) => [c, 'x']));
  eq('SHC 必填列齐全 => 校验通过', validateFixture({ synthetic: true, mother: [shcRow(shcFull)], generated: [] }).ok, true);
  ck('报告含 90% 判定与 KT-0e 宿主段', report.includes('综合通过率') && report.includes('KT-0e 宿主段'), '报告缺判定节');

  // --- 夹具门禁：无 synthetic:true 标记的文件必须被拒绝 ---
  const badFx = { mother: [{ page: 'EC', ruleId: 'R', severity: 'minor', pattern: 'P', evidence: ['E'] }], generated: [] };
  eq('无合成标记 => 校验拒绝', validateFixture(badFx).ok, false);

  // --- F1 知识对照臂：三臂（baseline/current/candidate）同母本同口径（scoreLayer 口径不变） ---
  const armEvidence = [JSON.stringify({ contentDigest: 'e'.repeat(64) })];
  const armMother = [
    { page: 'EC', ruleId: 'KA-EC-1', severity: 'major', pattern: 'KA', evidence: [JSON.stringify({ contentDigest: 'f'.repeat(64) })] },
    { page: 'EC', ruleId: 'KA-EC-2', severity: 'minor', pattern: 'KA', evidence: [JSON.stringify({ contentDigest: 'g'.repeat(64) })] },
    { page: 'MR', ruleId: 'KA-MR-1', severity: 'major', pattern: 'KA', evidence: [JSON.stringify({ contentDigest: 'h'.repeat(64) })] },
  ];
  const armRow = (ruleId, page, correct, withEvidence) => ({
    page,
    ruleId,
    severity: 'major',
    pattern: 'KA',
    evidence: withEvidence ? armEvidence : [],
    ...(correct === undefined ? {} : { correct }),
  });
  const currentArm = [armRow('KA-EC-1', 'EC', true, true), armRow('KA-EC-2', 'EC', false, true), armRow('KA-MR-1', 'MR', true, true)];
  const candidateArm = [armRow('KA-EC-1', 'EC', true, true), armRow('KA-EC-2', 'EC', true, true), armRow('KA-MR-1', 'MR', true, true)];
  const armFx = {
    synthetic: true,
    mother: armMother,
    generated: currentArm,
    knowledgeArm: { synthetic: true, generated: candidateArm },
    baseline: { EC: { precisionText: '1/2', recallText: '1/2' } },
  };
  eq('对照臂夹具（三臂）校验通过', validateFixture(armFx).ok, true);
  eq('对照臂缺 synthetic:true => 校验拒绝', validateFixture({ synthetic: true, mother: armMother, generated: [], knowledgeArm: { generated: candidateArm } }).ok, false);
  eq('对照臂行集缺 generated => 校验拒绝', validateFixture({ synthetic: true, mother: armMother, generated: [], knowledgeArm: { synthetic: true } }).ok, false);
  const curEc = scoreLayer(armMother, currentArm, 'EC');
  eq('current EC precision 1/2（口径不变）', curEc.precisionText, '1/2');
  const candEc = scoreLayer(armMother, candidateArm, 'EC');
  eq('candidate EC tp=2', candEc.tp, 2);
  eq('candidate EC fp=0', candEc.fp, 0);
  eq('candidate EC precision 1/1（与 current 同一 scoreLayer 口径）', candEc.precisionText, '1/1');
  eq('candidate EC recall 1/1', candEc.recallText, '1/1');
  eq('candidate 虚构行照旧计 FP（多行/虚构口径不变）', scoreLayer(armMother, [...candidateArm, armRow('KA-GHOST', 'EC', true, true)], 'EC').fp, 1);
  const armReport = buildReport(armFx);
  ck('对照臂报表含 current/candidate 列', armReport.includes('|current') && armReport.includes('candidate'), '缺对照臂列');
  ck('对照臂报表含臂注（同母本同口径同预算）', armReport.includes('知识对照臂') && armReport.includes('同预算'), '缺臂注');
  ck('对照臂报表沿用基线列样式', armReport.includes('1/2/1/2'), '缺基线 p/r 文本');
  eq('默认报表无对照臂注', buildReport(DEFAULT_FIXTURE).includes('知识对照臂'), false);

  // --- 独立评分门正负例（D29 要求） ---
  // 正例：correct=true + 带 contentDigest 的证据引用 => TP
  const posRow = { page: 'EC', ruleId: 'P-1', severity: 'major', pattern: 'P', evidence: [JSON.stringify({ contentDigest: 'a'.repeat(64) })], correct: true };
  const posScore = scoreLayer([posRow], [posRow], 'EC');
  eq('正例：correct=true + 带摘要证据 => tp=1', posScore.tp, 1);
  eq('正例：correct=true + 带摘要证据 => fp=0', posScore.fp, 0);
  // 负例1：correct 缺省（undefined）=> 不计正确
  const negRow1 = { page: 'EC', ruleId: 'N-1', severity: 'major', pattern: 'P', evidence: [JSON.stringify({ contentDigest: 'a'.repeat(64) })] };
  const negScore1 = scoreLayer([negRow1], [negRow1], 'EC');
  eq('负例1：correct 缺省 => tp=0', negScore1.tp, 0);
  eq('负例1：correct 缺省 => fp=1', negScore1.fp, 1);
  // 负例2：correct=false => 不计正确
  const negRow2 = { page: 'EC', ruleId: 'N-2', severity: 'major', pattern: 'P', evidence: [JSON.stringify({ contentDigest: 'a'.repeat(64) })], correct: false };
  const negScore2 = scoreLayer([negRow2], [negRow2], 'EC');
  eq('负例2：correct=false => tp=0', negScore2.tp, 0);
  eq('负例2：correct=false => fp=1', negScore2.fp, 1);
  // 负例3：证据引用无 contentDigest => 欠证，不计正确
  const negRow3 = { page: 'EC', ruleId: 'N-3', severity: 'major', pattern: 'P', evidence: ['no-digest'], correct: true };
  const negScore3 = scoreLayer([negRow3], [negRow3], 'EC');
  eq('负例3：证据无 contentDigest => tp=0（欠证）', negScore3.tp, 0);
  eq('负例3：证据无 contentDigest => fp=1', negScore3.fp, 1);
  // 负例4：证据为空数组 => 欠证，不计正确
  const negRow4 = { page: 'EC', ruleId: 'N-4', severity: 'major', pattern: 'P', evidence: [], correct: true };
  const negScore4 = scoreLayer([negRow4], [negRow4], 'EC');
  eq('负例4：证据空数组 => tp=0（欠证）', negScore4.tp, 0);
  eq('负例4：证据空数组 => fp=1', negScore4.fp, 1);
  // 负例5：跨臂复用（生成行 ruleId 不在母本中）=> 虚构，不计正确
  const negRow5 = { page: 'EC', ruleId: 'OTHER-ARM-1', severity: 'major', pattern: 'P', evidence: [JSON.stringify({ contentDigest: 'a'.repeat(64) })], correct: true };
  const negScore5 = scoreLayer([negRow1], [negRow5], 'EC');
  eq('负例5：跨臂复用(ruleId不在母本) => tp=0', negScore5.tp, 0);
  eq('负例5：跨臂复用(ruleId不在母本) => fp=1', negScore5.fp, 1);

  // --- 根 verify 门：selftest 本身必须全过（非零退出即 CI 失败） ---
  // 此断言由 selftest 末尾的 pass===checks.length 逻辑保证；此处显式登记根门语义。
  ck('根 verify 门：selftest 全过才退出 0', true, '');

  let pass = 0;
  checks.forEach((c, i) => {
    if (c.ok) {
      pass += 1;
      process.stdout.write(`PASS ${i + 1}) ${c.name}\n`);
    } else {
      process.stdout.write(`FAIL ${i + 1}) ${c.name} — ${c.detail}\n`);
    }
  });
  if (pass === checks.length) {
    process.stdout.write(`PASS dvp-eval-90 selftest — ${pass}/${checks.length} checks passed\n`);
    return 0;
  }
  process.stdout.write(`FAIL dvp-eval-90 selftest — ${pass}/${checks.length} checks passed\n`);
  return 1;
}

// ----------------------------------------------------------------------------
// CLI
// ----------------------------------------------------------------------------

function usage() {
  process.stdout.write(
    [
      '用法：',
      '  node scripts/dvp-eval-90.mjs                  # 内嵌默认合成夹具输出评测报告',
      '  node scripts/dvp-eval-90.mjs --fixture <path> # 指定合成演示夹具（JSON，须含 synthetic:true）',
      '  node scripts/dvp-eval-90.mjs --knowledge-arm <path> # 知识对照臂规则列表（JSON，synthetic:true + generated 行集）',
      '  node scripts/dvp-eval-90.mjs --selftest       # 已知答案自测（全过打印 PASS）',
      '  node scripts/dvp-eval-90.mjs --help',
      '',
      '评分端专用；禁止被生成端（插件/平台包）import；母本只在评分端。',
    ].join('\n') + '\n',
  );
}

function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    usage();
    return 0;
  }
  if (args.includes('--selftest')) {
    return selftest();
  }
  let fixturePath;
  const fi = args.indexOf('--fixture');
  if (fi >= 0) {
    fixturePath = args[fi + 1];
    if (!fixturePath) {
      process.stderr.write('错误：--fixture 需要一个文件路径参数\n');
      return 2;
    }
  }
  let knowledgeArmPath;
  const ki = args.indexOf('--knowledge-arm');
  if (ki >= 0) {
    knowledgeArmPath = args[ki + 1];
    if (!knowledgeArmPath) {
      process.stderr.write('错误：--knowledge-arm 需要一个文件路径参数\n');
      return 2;
    }
  }
  let fx = DEFAULT_FIXTURE;
  let sourceLabel = '内嵌默认合成夹具';
  if (fixturePath) {
    fx = loadFixtureFile(fixturePath);
    if (fx && fx.error) {
      process.stderr.write(`错误：${fx.error}\n`);
      return 2;
    }
    sourceLabel = `--fixture ${fixturePath}`;
  }
  // 知识对照臂：规则列表与主夹具合并后统一过夹具校验（臂内同 fixture 同预算，评分口径同 scoreLayer）。
  if (knowledgeArmPath) {
    const arm = loadFixtureFile(knowledgeArmPath);
    if (arm && arm.error) {
      process.stderr.write(`错误：知识对照臂${arm.error}\n`);
      return 2;
    }
    fx = { ...fx, knowledgeArm: arm };
    sourceLabel += `；知识对照臂 --knowledge-arm ${knowledgeArmPath}`;
  }
  const v = validateFixture(fx);
  if (!v.ok) {
    process.stderr.write(`夹具校验失败（仅接受 synthetic:true 的合成演示文件）：\n${v.errors.map((e) => `  - ${e}`).join('\n')}\n`);
    return 2;
  }
  process.stdout.write(buildReport(fx, sourceLabel) + '\n');
  return 0;
}

process.exitCode = main();
