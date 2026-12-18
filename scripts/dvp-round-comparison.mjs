#!/usr/bin/env node
// ============================================================================
// scripts/dvp-round-comparison.mjs — 轮末三口径比对器（docs/DVP-RULE-COUNTING-SPEC.md §4）
//
// 已交付 DVP（事后锚）vs 本轮生成件：按各页的结构化身份键做多重集比对，
// 产出差异集 manifest（dvp-round-diff）+ 逐条差异 NDJSON + 差异百分比 Excel 台账 + 训练记录日志。
// 产物是 dm_dvp_knowledge_capture 的必带输入（缺陷 g：对比先于沉淀）。
//
// 百分比口径：matchRate = matched / 并集行集（baseline + generated - matched），
// diffRate = 1 - matchRate；默认目标 90%（--target），低于目标退出码 1。
// Excel 台账（默认 <out>/DVP-训练比对台账.xlsx）每次运行追加「轮次记录/分页明细」两页；
// 训练记录日志（默认台账同目录 training-record.log）逐行追加 JSON。
//
// 纯 Node ES 模块零第三方依赖（xlsx 读写=内置 zlib 手写 ZIP 解析）；--selftest 用内嵌
// 最小 xlsx 写出器构造合成夹具自证；不读真实项目内容（路径由调用方给出，本脚本只读这两个文件）。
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
import { inflateRawSync } from 'node:zlib';
import { createHash } from 'node:crypto';

// ── 最小 ZIP/XLSX 读取（只支持本脚本所需子集）────────────────────────
function readZipEntries(bytes) {
  // EOCD 从尾部扫描（支持注释）；central directory 逐条取 name/method/sizes/offset。
  const eocdSig = 0x06054b50;
  let eocd = -1;
  for (let i = bytes.length - 22; i >= 0 && i > bytes.length - 66_000; i--) {
    if (bytes.readUInt32LE(i) === eocdSig) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('XLSX_BAD_ZIP:no-eocd');
  const count = bytes.readUInt16LE(eocd + 10);
  let ptr = bytes.readUInt32LE(eocd + 16);
  const entries = new Map();
  for (let n = 0; n < count; n++) {
    if (bytes.readUInt32LE(ptr) !== 0x02014b50) throw new Error('XLSX_BAD_ZIP:central-dir');
    const method = bytes.readUInt16LE(ptr + 10);
    const compressedSize = bytes.readUInt32LE(ptr + 20);
    const nameLen = bytes.readUInt16LE(ptr + 28);
    const extraLen = bytes.readUInt16LE(ptr + 30);
    const commentLen = bytes.readUInt16LE(ptr + 32);
    const localOffset = bytes.readUInt32LE(ptr + 42);
    const name = bytes.toString('utf8', ptr + 46, ptr + 46 + nameLen);
    // local header：跳过其 name/extra（长度可能与 central 目录不同）。
    const localNameLen = bytes.readUInt16LE(localOffset + 26);
    const localExtraLen = bytes.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const raw = bytes.subarray(dataStart, dataStart + compressedSize);
    entries.set(name, method === 0 ? Buffer.from(raw) : inflateRawSync(raw));
    ptr += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function xmlText(xml, tag) {
  // 提取 <tag ...>text</tag>（不递归）；XML 数字实体解码（&#NNNN;/&#xHHHH;，已交付件中文存数字实体坑）。
  const out = [];
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([^<]*)</${tag}>`, 'g');
  let m;
  while ((m = re.exec(xml)) !== null) out.push(decodeXmlEntities(m[1]));
  return out;
}

function decodeXmlEntities(text) {
  return text.replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&apos;/g, "'");
}

function colIndex(ref) {
  // A1 → 0；AA1 → 26。只取字母部分。
  const m = /^([A-Za-z]+)\d+$/.exec(ref || '');
  if (!m) return -1;
  let idx = 0;
  for (const ch of m[1].toUpperCase()) idx = idx * 26 + (ch.charCodeAt(0) - 64);
  return idx - 1;
}

/** 读 xlsx → Map<sheetName, string[][]>（行号→列值数组；空单元占位 ''）。 */
export function readWorkbookGrids(bytes) {
  const zip = readZipEntries(bytes);
  const shared = zip.get('xl/sharedStrings.xml');
  const sharedStrings = shared ? xmlText(shared.toString('utf8'), 't') : [];
  const workbook = zip.get('xl/workbook.xml')?.toString('utf8') ?? '';
  const rels = zip.get('xl/_rels/workbook.xml.rels')?.toString('utf8') ?? '';
  const relById = new Map();
  for (const m of rels.matchAll(/<Relationship\b[^>]*>/g)) {
    const id = /Id="([^"]+)"/.exec(m[0])?.[1];
    const target = /Target="([^"]+)"/.exec(m[0])?.[1];
    if (id && target) relById.set(id, target.replace(/^\/?xl\//, '').replace(/^\//, ''));
  }
  const grids = new Map();
  for (const m of workbook.matchAll(/<sheet\b[^>]*>/g)) {
    const name = /name="([^"]+)"/.exec(m[0])?.[1];
    const rid = /r:id="([^"]+)"/.exec(m[0])?.[1];
    if (!name || !rid) continue;
    const target = relById.get(rid);
    const sheetXml = target ? zip.get(`xl/${target}`)?.toString('utf8') : undefined;
    if (!sheetXml) continue;
    const grid = [];
    for (const rowM of sheetXml.matchAll(/<row\b[^>]*r="(\d+)"[^>]*>([\s\S]*?)<\/row>/g)) {
      const rowIdx = parseInt(rowM[1], 10) - 1;
      const cells = [];
      for (const cellM of rowM[2].matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/g)) {
        const attrs = cellM[1];
        const ref = /r="([A-Za-z]+\d+)"/.exec(attrs)?.[1];
        const type = /t="([^"]+)"/.exec(attrs)?.[1];
        const col = colIndex(ref);
        if (col < 0) continue;
        let value = '';
        const body = cellM[2];
        if (type === 'inlineStr') {
          value = xmlText(body, 't').join('');
        } else {
          const v = xmlText(body, 'v')[0] ?? '';
          value = type === 's' ? (sharedStrings[parseInt(v, 10)] ?? '') : v;
        }
        cells[col] = value;
      }
      grid[rowIdx] = cells;
    }
    for (let i = 0; i < grid.length; i++) if (!grid[i]) grid[i] = [];
    grids.set(name, grid);
  }
  return grids;
}

// ── 页识别与三元组对齐（口径 §2）────────────────────────────────────
// 顺序即优先级：Field 最具体先判；Dynamic 用整名锚定（防 'Dynamic Search list' 之类误入）。
const PAGE_SHEET_MATCHERS = [
  // "Field Edit Checks"（field 在前）与 "Edit Checks Rave"（rave 在后）都要命中，不能只按一种词序。
  { page: 'FieldEditChecks', match: (n) => /field\s*edit\s*checks?/i.test(n) || /edit\s*checks?.*(field|rave)/i.test(n) || /^field\s*level/i.test(n) || /\brave\b/i.test(n) },
  { page: 'EditChecks', match: (n) => /^edit\s*checks?/i.test(n.trim()) },
  { page: 'ManualReview', match: (n) => /manual\s*review/i.test(n) },
  { page: 'Dynamic', match: (n) => /^dynamics?$/i.test(n.trim()) },
];

export function pageOfSheet(name) {
  return PAGE_SHEET_MATCHERS.find((p) => p.match(name))?.page ?? null;
}

const norm = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();

/** 字段字典：从字段级页（Field Edit Checks / Rave / Field Level）读「中文标签 → FieldOID」与
 *  「FormName → FormOID」。交付件常写中文标签、生成件写 OID，不归一就永远对不上。 */
export function buildFieldDictionary(grids) {
  const byLabel = new Map();
  const byForm = new Map();
  const fieldOids = new Set();
  const byFormLabel = new Map();
  const dict = { byLabel, byForm, byFormLabel, fieldOids };
  // A collision stays ambiguous even if later rows repeat one of its values.
  const putUnique = (map, key, value) => map.set(key, map.has(key) && map.get(key) !== value ? null : value);
  const fecSheet = [...grids.keys()].find((n) => pageOfSheet(n) === 'FieldEditChecks');
  if (!fecSheet) return dict;
  const grid = grids.get(fecSheet);
  if (!grid || grid.length < 2) return dict;
  const header = grid[0].map(norm);
  const col = (preds) => header.findIndex((h) => preds.some((p) => p.test(h)));
  const formOidCol = col([/^form.*oid$/i]);
  const formNameCol = col([/^form\s*name$/i, /^表单名?$/]);
  const fieldOidCol = col([/^field.*oid$/i]);
  const preTextCol = col([/^(pre\s*text|field\s*name|字段名?|字段)$/i]);
  if (fieldOidCol < 0) return dict;
  for (let r = 1; r < grid.length; r++) {
    const cells = grid[r] ?? [];
    const at = (i) => (i >= 0 ? norm(cells[i]) : '');
    const fieldOid = at(fieldOidCol);
    if (!fieldOid) continue;
    fieldOids.add(fieldOid.toLowerCase());
    const formOid = at(formOidCol);
    const formName = at(formNameCol);
    const preText = at(preTextCol);
    if (formOid) fieldOids.add(`${formOid}.${fieldOid}`.toLowerCase());
    const formKey = (formOid || formName).toLowerCase();
    if (formOid && formName) putUnique(byForm, formName.toLowerCase(), formKey);
    if (preText) {
      const label = preText.toLowerCase();
      putUnique(byLabel, label, fieldOid.toLowerCase());
      if (formKey) putUnique(byFormLabel, keyOf([formKey, label]), fieldOid.toLowerCase());
    }
  }
  return dict;
}

/** 仅剥离字段字典确认的 OID。单位或标签中的 ASCII 说明属于业务内容。 */
function stripOidAnnotation(value, dict) {
  return String(value ?? '').replace(/(?:\(\s*([A-Za-z][A-Za-z0-9_.]*)\s*\)|（\s*([A-Za-z][A-Za-z0-9_.]*)\s*）)/g,
    (original, ascii, fullWidth) => {
      const oid = (ascii ?? fullWidth).toLowerCase();
      return dict?.fieldOids?.has(oid) ? '' : original;
    });
}

/** 目标字段归一：交付侧中文标签/表单名 → OID；生成侧已是 OID 时统一小写。 */
function normalizeTarget(value, dict, separateForm = '') {
  const raw = norm(stripOidAnnotation(value, dict)).toLowerCase();
  if (!raw || !dict) return raw.replace(/\s+/g, '');
  const dot = raw.indexOf('.');
  const inline = dot > 0 ? raw.slice(0, dot).trim() : '';
  const field = dot > 0 ? raw.slice(dot + 1).trim() : raw;
  const inlineForm = dict.byForm.get(inline) ?? inline;
  if (inline && dict.byForm.get(inline) === null) return null;
  if (inlineForm && separateForm && inlineForm !== separateForm) return null;
  const form = inlineForm || separateForm;
  const scoped = form ? dict.byFormLabel?.get(keyOf([form, field])) : dict.byLabel.get(field);
  if (scoped === null) return null;
  const target = scoped ?? field;
  return (inlineForm && !separateForm ? inlineForm + '.' + target : target).replace(/\s+/g, '');
}

const keyOf = (values) => sha256(JSON.stringify(values));
const normalizeLogic = (value) => String(value ?? '')
  .split(/("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/g)
  .map((part, i) => i % 2 ? part : part
    .replace(/\s+/g, ' ')
    .replace(/\b(?:and|or|not|is|missing)\b/gi, (keyword) => keyword.toUpperCase())
    .replace(/[≤≥≠]|<>/g, (op) => ({ '≤': '<=', '≥': '>=', '≠': '!=', '<>': '!=' })[op])
    .replace(/\s*(<=|>=|!=|==|[=<>])\s*/g, '$1'))
  .join('').trim();

/** 抽取覆盖键与可独立核对的判定条件。编号和文案不构成覆盖身份。 */
export function extractRules(grid, page, dict) {
  if (!grid || grid.length < 1) return { headerRow: -1, rules: [] };
  const header = grid[0].map(norm);
  const findCol = (preds) => header.findIndex((h) => preds.some((p) => p.test(h)));
  const headerIdx = {};
  // 交付/生成两侧表头（英文母本模板）：Unique ID / Query Targeted Field / Logic / Condition / Field Name…
  headerIdx.id = findCol([/^unique\s*id/i, /^规则编号$/, /^id$/i, /^编号$/, /check.*id/i, /^序号$/]);
  headerIdx.target = findCol([/^query\s*targeted\s*field$/i, /^(检查变量|目标字段)$/, /^target.*field$/i, /^field\s*name$/i, /^field$/i, /^变量$/, /^字段$/, /^field.*oid$/i]);
  headerIdx.logic = findCol([/^(判定逻辑|逻辑|核查逻辑)$/, /^logic$/i, /fire\s*when/i, /^condition\b/i, /^report\s*description$/i, /^条件$/]);
  const descCol = findCol([/^discrepancy\s*text/i, /^(报告描述|差异描述|描述)$/, /descrip/i, /discrepan/i]);
  const formCol = findCol([/^form\s*name$/i, /^(表单|域)$/, /^form/i, /^domain$/i]);
  const formOidCol = findCol([/^form.*oid$/i]);
  const fieldOidCol = findCol([/^field.*oid$/i]);
  const domainCol = findCol([/^crf\s*page/i, /^domain/i]);
  const queryTypeCol = findCol([/^query\s*type/i]);
  const typeCol = findCol([/^type$/i]);
  const visitCol = findCol([/^visits?(?:\(s\))?(?:\s+applied\s+to|\s+oid)?$/i, /^访视(?:名称|编号)?$/]);
  const requiredCol = findCol([/^(?:is\s*)?(?:required|mandatory)$/i, /^(是否)?必填(?:项)?$/]);
  const rows = [];
  for (let r = 1; r < grid.length; r++) {
    const cells = grid[r] ?? [];
    const at = (i) => (i >= 0 ? norm(cells[i]) : '');
    const id = at(headerIdx.id);
    const targetLabel = at(page === 'FieldEditChecks' && fieldOidCol >= 0 ? fieldOidCol : headerIdx.target);
    const logic = headerIdx.logic >= 0 ? String(cells[headerIdx.logic] ?? '') : '';
    const desc = at(descCol);
    const formLabel = at(formOidCol) || at(formCol);
    const form = (dict?.byForm?.get(formLabel.toLowerCase()) ?? formLabel).toLowerCase();
    const domainLabel = at(domainCol);
    const domain = (dict?.byForm?.get(domainLabel.toLowerCase()) ?? domainLabel).toLowerCase();
    const scope = page === 'Dynamic' ? domain : form;
    let target = normalizeTarget(targetLabel, dict, scope);
    const ambiguous = target === null || dict?.byForm?.get((page === 'Dynamic' ? domainLabel : formLabel).toLowerCase()) === null;
    const visit = at(visitCol).toLowerCase();
    const required = at(requiredCol).toLowerCase();
    const queryType = at(queryTypeCol).toLowerCase();
    const type = at(typeCol).toLowerCase();
    // 字段级页按 FormOID.FieldOID 归一键；Dynamic 按 域/页名.字段 归一键（跨表单同名字段不串）。
    if (page === 'FieldEditChecks' && form && target && !target.includes('.')) target = `${form}.${target}`.toLowerCase();
    if (page === 'Dynamic' && domain && target && !target.includes('.')) target = `${domain}.${target}`.toLowerCase();
    // 空行/说明行不计（无编号且无逻辑且无描述）。
    if (!id && !logic && !desc && !targetLabel) continue;
    // 语义键不带 Unique ID：交付件编号由 DBD 事后分配（含空/NA/一格里多个编号），
    // 编号不同不代表核查语义不同；按 表单/域名/字段/类型 对齐才是业务覆盖口径。
    // 结构键只记录业务身份；文本完整性参与内容对账。
    const semantic = page === 'FieldEditChecks'
      ? [form, target]
      : page === 'EditChecks'
        ? [form, target, queryTypeCol < 0 ? null : queryType]
        : page === 'ManualReview'
          ? [form, target]
          : [domain, target, type];
    const hasLogic = logic.trim() !== '';
    rows.push({
      row: r + 1,
      id,
      key: keyOf(semantic),
      ambiguous, visit, required,
      textPresent: hasLogic || Boolean(desc),
      entityKey: keyOf(page === 'EditChecks' || page === 'Dynamic' ? semantic.slice(0, 2) : semantic),
      logicKey: hasLogic && (page === 'EditChecks' || page === 'Dynamic') ? sha256(normalizeLogic(logic)) : null,
    });
  }
  return { headerRow: 1, rules: rows };
}

const sha256 = (s) => createHash('sha256').update(s, 'utf8').digest('hex');

export function comparePage(page, baselineRules, generatedRules) {
  // 同一覆盖键内先对齐可机械核对的条件，多重集保留每条规则的计数。
  const exactKey = (rule) => JSON.stringify([rule.key, rule.textPresent, rule.logicKey, rule.visit, rule.required]);
  const generatedByCondition = new Map();
  for (const [index, rule] of generatedRules.entries()) {
    if (rule.ambiguous) continue;
    const key = exactKey(rule);
    const group = generatedByCondition.get(key) ?? [];
    group.push(index);
    generatedByCondition.set(key, group);
  }
  const used = new Set();
  const unmatchedBaseline = [];
  for (const rule of baselineRules) {
    const counterpart = rule.ambiguous ? undefined : generatedByCondition.get(exactKey(rule))?.pop();
    if (counterpart !== undefined) used.add(counterpart);
    else unmatchedBaseline.push(rule);
  }
  const matched = used.size;
  const unmatchedGenerated = generatedRules.filter((_, index) => !used.has(index));
  const baselineKeys = new Set(baselineRules.map((rule) => rule.key));
  const generatedKeys = new Set(generatedRules.filter(rule => !rule.ambiguous).map((rule) => rule.key));
  const covered = [...baselineKeys].filter((key) => generatedKeys.has(key)).length;
  const coverage = {
    baseline: baselineKeys.size,
    generated: generatedKeys.size,
    covered,
    missing: baselineKeys.size - covered,
    extra: generatedKeys.size - covered,
  };
  const otherKeys = (rules) => ({
    structural: new Set(rules.map((rule) => rule.key)),
    visit: new Set(rules.map(rule => JSON.stringify([rule.key, rule.visit]))),
    required: new Set(rules.map(rule => JSON.stringify([rule.key, rule.required]))),
    text: new Set(rules.map((rule) => JSON.stringify([rule.key, rule.textPresent]))),
    entities: new Set(rules.map((rule) => rule.entityKey)),
  });
  const explain = (rules, other, direction) => rules.map((rule) => ({
    row: rule.row,
    keyHash: rule.key.slice(0, 12),
    dimension: rule.ambiguous ? 'AMBIGUOUS_TARGET'
      : other.structural.has(rule.key) && !other.visit.has(JSON.stringify([rule.key, rule.visit])) ? 'VISIT_MISMATCH'
      : other.structural.has(rule.key) && !other.required.has(JSON.stringify([rule.key, rule.required])) ? 'REQUIRED_MISMATCH'
      : other.structural.has(rule.key)
      ? other.text.has(JSON.stringify([rule.key, rule.textPresent])) ? 'CONDITION_OR_MULTIPLICITY' : 'REQUIRED_TEXT'
      : other.entities.has(rule.entityKey) ? 'TYPE_MISMATCH' : direction,
  }));
  const baselineMissing = explain(unmatchedBaseline, otherKeys(generatedRules), 'COVERAGE_MISSING');
  const extra = explain(unmatchedGenerated, otherKeys(baselineRules), 'COVERAGE_EXTRA');
  const dimensions = { AMBIGUOUS_TARGET: 0, VISIT_MISMATCH: 0, REQUIRED_MISMATCH: 0, COVERAGE_MISSING: 0, COVERAGE_EXTRA: 0, TYPE_MISMATCH: 0, REQUIRED_TEXT: 0, CONDITION_OR_MULTIPLICITY: 0 };
  for (const { dimension } of [...baselineMissing, ...extra]) dimensions[dimension]++;
  const union = baselineRules.length + generatedRules.length - matched;
  const matchRate = union > 0 ? matched / union : null;
  // 结构键覆盖率：只问"基线规则的身份键有没有出现在生成侧"，不看条件文本是否严格等价。
  // 与差异率并列输出——否则严格口径 100% 差异会把"已覆盖但措辞不同"误读成"完全未覆盖"（R3 教训）。
  const structuralCoverageRate = coverage.baseline > 0 ? coverage.covered / coverage.baseline : null;
  return {
    page,
    baselineRows: baselineRules.length,
    generatedRows: generatedRules.length,
    matched,
    differing: union - matched,
    union,
    matchRate,
    diffRate: matchRate === null ? null : 1 - matchRate,
    structuralCoverageRate,
    baselineOnly: baselineMissing.length,
    generatedOnly: extra.length,
    coverage,
    detail: { matched, coverage, baselineMissing, extra, dimensions },
  };
}

// ── 主流程 ─────────────────────────────────────────────────────────
function coverageGuardrail(receipt, generatedBytes, threshold) {
  const rows = receipt?.coverage?.rows;
  if (receipt && (receipt.sha256 !== sha256Hex(generatedBytes) || !Array.isArray(rows)
    || rows.length !== PAGE_SHEET_MATCHERS.length || !/^[0-9a-f]{64}$/.test(receipt.coverage.manifestSha256 ?? ''))) {
    throw new Error('WRITE_RECEIPT_INVALID: 需要与本轮生成件摘要一致且含 coverage 的写簿回执');
  }
  const byPage = new Map();
  for (const row of rows ?? []) {
    if (!row || !PAGE_SHEET_MATCHERS.some(({ page }) => page === row.page) || byPage.has(row.page)
      || ![row.anchors, row.written, row.matched].every((n) => Number.isSafeInteger(n) && n >= 0)
      || row.matched > Math.min(row.anchors, row.written)) {
      throw new Error('WRITE_RECEIPT_INVALID: coverage.rows 页名或计数非法');
    }
    byPage.set(row.page, row);
  }
  const guardrailRows = PAGE_SHEET_MATCHERS.map(({ page }) => {
    const { anchors = 0, written = 0, matched = 0 } = byPage.get(page) ?? {};
    const ratio = anchors ? written / anchors : null;
    return { page, anchors, written, matched, ratio, verdict: ratio === null ? 'NA' : ratio < threshold ? 'FAIL' : 'PASS' };
  });
  const fail = guardrailRows.some((row) => row.verdict === 'FAIL');
  const assessed = guardrailRows.some((row) => row.verdict !== 'NA');
  return { ratio: threshold, rows: guardrailRows, fail, verdict: fail ? 'FAIL' : assessed ? 'PASS' : 'NA' };
}

function compareWorkbooks(baselineBytes, generatedBytes, { guardrail = 0.5, target = 0.9, writeReceipt } = {}) {
  const baseGrids = readWorkbookGrids(baselineBytes);
  const genGrids = readWorkbookGrids(generatedBytes);
  // 字段字典优先取交付侧（中文标签最全）；交付侧缺 FEC 时退回生成侧。
  const dict = buildFieldDictionary(baseGrids);
  if (!dict.byLabel.size) Object.assign(dict, buildFieldDictionary(genGrids));
  const pages = [];
  for (const { page } of PAGE_SHEET_MATCHERS) {
    const baseSheet = [...baseGrids.keys()].find((n) => pageOfSheet(n) === page);
    const genSheet = [...genGrids.keys()].find((n) => pageOfSheet(n) === page);
    const baseRules = baseSheet ? extractRules(baseGrids.get(baseSheet), page, dict).rules : [];
    const genRules = genSheet ? extractRules(genGrids.get(genSheet), page, dict).rules : [];
    const row = comparePage(page, baseRules, genRules);
    // 缺页如实标注（不静默当 0）。
    row.sheets = { baseline: baseSheet ?? null, generated: genSheet ?? null };
    // 百分比门：并集行集里命中占比；空页 NA，不编造数值。
    row.percentVerdict = row.matchRate === null ? 'NA' : row.matchRate >= target ? 'PASS' : 'FAIL';
    pages.push(row);
  }
  const differingTotal = pages.reduce((s, p) => s + p.differing, 0);
  const unionTotal = pages.reduce((s, p) => s + p.union, 0);
  const matchedTotal = pages.reduce((s, p) => s + p.matched, 0);
  const matchRate = unionTotal > 0 ? matchedTotal / unionTotal : null;
  const diffRate = matchRate === null ? null : 1 - matchRate;
  const structural = pages.reduce(
    (acc, p) => ({ baseline: acc.baseline + p.coverage.baseline, covered: acc.covered + p.coverage.covered }),
    { baseline: 0, covered: 0 },
  );
  const structuralCoverageRate = structural.baseline > 0 ? structural.covered / structural.baseline : null;
  const percentFail = matchRate === null || matchRate < target || pages.some((p) => p.percentVerdict === 'FAIL');
  return {
    pages,
    differingTotal,
    unionTotal,
    matchedTotal,
    matchRate,
    diffRate,
    structuralCoverageRate,
    structural,
    target,
    percentFail,
    guardrail: coverageGuardrail(writeReceipt, generatedBytes, guardrail),
  };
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

const pctText = (v) => (v === null || v === undefined ? 'NA' : `${(v * 100).toFixed(2)}%`);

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
  const baselineBytes = readFileSync(resolvePath(baselinePath));
  const generatedBytes = readFileSync(resolvePath(generatedPath));
  const target = Number(argValue('target') ?? '0.9');
  const guardrail = Number(argValue('guardrail') ?? '0.5');
  if (![target, guardrail].every((ratio) => Number.isFinite(ratio) && ratio >= 0 && ratio <= 1)) {
    throw new Error('RATIO_INVALID: --target 与 --guardrail 必须介于 0 和 1');
  }
  const writeReceiptPath = argValue('write-receipt');
  const writeReceipt = writeReceiptPath ? JSON.parse(readFileSync(resolvePath(writeReceiptPath), 'utf8')) : undefined;
  if (writeReceiptPath && !writeReceipt) throw new Error('WRITE_RECEIPT_INVALID: 回执必须为对象');
  const result = compareWorkbooks(baselineBytes, generatedBytes, { guardrail, target, writeReceipt });
  const manifest = {
    schemaVersion: 1,
    kind: 'dvp-round-diff',
    roundId,
    runId,
    baseline: { path: resolvePath(baselinePath), sha256: sha256Hex(baselineBytes) },
    generated: { path: resolvePath(generatedPath), sha256: sha256Hex(generatedBytes) },
    pages: result.pages.map(({ page, baselineRows, generatedRows, matched, differing, coverage, structuralCoverageRate, detail }) => ({
      page, baselineRows, generatedRows, matched, differing, coverage, structuralCoverageRate,
      observedDifferences: detail.dimensions,
    })),
    // 差异维度是机械观察。根因归因保留给有独立证据的后续复核。
    attribution: { t1: 0, t2: 0, t3: 0, templateDrift: 0, pluginDefect: 0, unclassified: result.differingTotal },
  };
  const rulesNdjson = result.pages.map((p) => JSON.stringify({ page: p.page, ...p.detail })).join('\n') + '\n';
  const rulesSha256 = sha256(Buffer.from(rulesNdjson, 'utf8'));
  manifest.rulesRef = join(outDir, `round-${roundId}-rules.ndjson`).replaceAll('\\', '/');
  manifest.rulesSha256 = rulesSha256;
  mkdirSync(outDir, { recursive: true });
  const manifestFile = join(outDir, `round-${roundId}-diff.json`);
  writeFileSync(manifestFile, JSON.stringify(manifest, null, 2));
  writeFileSync(join(outDir, `round-${roundId}-rules.ndjson`), rulesNdjson);
  // capture 合同只接受固定键：pages 仅五键、arm 仅 path/sha256。完整 manifest 供报告用，
  // 另出一份 capture 可直接消费的形状，避免外部验证方手工裁剪键。
  const captureManifest = {
    schemaVersion: 1,
    kind: 'dvp-round-diff',
    roundId,
    runId,
    baseline: manifest.baseline,
    generated: manifest.generated,
    pages: manifest.pages.map(({ page, baselineRows, generatedRows, matched, differing }) => ({
      page, baselineRows, generatedRows, matched, differing,
    })),
    attribution: manifest.attribution,
    rulesRef: manifest.rulesRef,
    rulesSha256: manifest.rulesSha256,
  };
  const captureManifestFile = join(outDir, `round-${roundId}-capture.json`);
  writeFileSync(captureManifestFile, JSON.stringify(captureManifest, null, 2));

  // ── 差异百分比台账（Excel，每次运行追加）──────────────────────────
  const at = new Date().toISOString();
  const ledgerFile = resolvePath(argValue('ledger') ?? join(outDir, 'DVP-训练比对台账.xlsx'));
  const logFile = resolvePath(argValue('log') ?? join(dirname(ledgerFile), 'training-record.log'));
  const baselineTotal = result.pages.reduce((s, p) => s + p.baselineRows, 0);
  const generatedTotal = result.pages.reduce((s, p) => s + p.generatedRows, 0);
  const verdict = result.percentFail || result.guardrail.fail ? 'FAIL' : 'PASS';
  const runRow = [
    at, roundId, runId,
    resolvePath(baselinePath), sha256Hex(baselineBytes),
    resolvePath(generatedPath), sha256Hex(generatedBytes),
    baselineTotal, generatedTotal, result.matchedTotal, result.differingTotal, result.unionTotal,
    pctText(result.matchRate), pctText(result.diffRate), pctText(target),
    verdict, result.guardrail.verdict, generatedBytes.length,
    `${result.structural.covered}/${result.structural.baseline}`, pctText(result.structuralCoverageRate),
  ];
  const pageRows = result.pages.map((p) => [
    at, roundId, runId, p.page,
    p.baselineRows, p.generatedRows, p.matched, p.differing, p.baselineOnly, p.generatedOnly, p.union,
    pctText(p.matchRate), pctText(p.diffRate), p.percentVerdict,
    `${p.coverage.covered}/${p.coverage.baseline}`, pctText(p.structuralCoverageRate),
  ]);
  const ledgerState = appendLedger(ledgerFile, runRow, pageRows);
  const logRecord = {
    at, roundId, runId,
    matchRate: result.matchRate, diffRate: result.diffRate, target,
    structuralCoverageRate: result.structuralCoverageRate,
    baselineRows: baselineTotal, generatedRows: generatedTotal,
    matched: result.matchedTotal, differing: result.differingTotal, union: result.unionTotal,
    verdict, guardrailFail: result.guardrail.fail, guardrailVerdict: result.guardrail.verdict,
    baselineSha256: sha256Hex(baselineBytes), generatedSha256: sha256Hex(generatedBytes),
    manifestFile, ledgerFile,
    pages: result.pages.map((p) => ({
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
    matchRate: result.matchRate,
    diffRate: result.diffRate,
    structuralCoverageRate: result.structuralCoverageRate,
    target,
    verdict,
    differingTotal: result.differingTotal,
    pages: manifest.pages.map((p, i) => ({
      ...p,
      dimensions: result.pages[i].detail.dimensions,
      matchRate: result.pages[i].matchRate,
      diffRate: result.pages[i].diffRate,
      structuralCoverageRate: result.pages[i].structuralCoverageRate,
      verdict: result.pages[i].percentVerdict,
    })),
    guardrail: result.guardrail,
    note: '差异百分比按并集行集计：matchRate=matched/(baseline+generated-matched)；结构键覆盖率=covered/baseline（只问身份键是否出现，不看条件文本严格等价）；台账与训练日志均按运行追加。attribution 初值=全量 unclassified，逐条归因后用 capture 提交。',
  };
  console.log(JSON.stringify(summary, null, 2));
  process.exitCode = result.guardrail.fail || result.percentFail ? 1 : 0;
}

function sha256Hex(bytes) { return createHash('sha256').update(bytes).digest('hex'); }

// ── 自测（内嵌最小 xlsx 写出器构造合成夹具）────────────────────────
function crc32(buf) {
  let table = crc32.table;
  if (!table) {
    table = crc32.table = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c;
    }
  }
  let crc = -1;
  for (const b of buf) crc = (crc >>> 8) ^ table[(crc ^ b) & 0xff];
  return (crc ^ -1) >>> 0;
}

/** 最小 xlsx 写出（STORED 不压缩；sheetN.xml + sharedStrings + workbook/rels）。 */
export function writeMinimalXlsx(sheets) {
  // 固定合法 DOS 时间戳（2026-12-06 00:00:00）：同一输入产出确定字节。
  // 不能留 0——Excel 会把 version=0 / 日期=0 的 ZIP 判成损坏文件（openpyxl 与 OPC 能读，Excel 不能）。
  const DOS_TIME = 0;
  const DOS_DATE = ((2026 - 1980) << 9) | (12 << 5) | 6;
  const sharedStrings = [];
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const sharedIndex = (s) => {
    const i = sharedStrings.indexOf(s);
    if (i >= 0) return i;
    sharedStrings.push(s);
    return sharedStrings.length - 1;
  };
  const colLetter = (i) => { let s = ''; i += 1; while (i > 0) { s = String.fromCharCode(65 + ((i - 1) % 26)) + s; i = Math.floor((i - 1) / 26); } return s; };
  const sheetFiles = sheets.map((sheet, si) => {
    const rowsXml = sheet.rows.map((cells, ri) => {
      const cellsXml = cells.map((v, ci) => v === '' || v === undefined ? '' : `<c r="${colLetter(ci)}${ri + 1}" t="s"><v>${sharedIndex(String(v))}</v></c>`).join('');
      return `<row r="${ri + 1}">${cellsXml}</row>`;
    }).join('');
    return { name: sheet.name, xml: `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rowsXml}</sheetData></worksheet>` };
  });
  const files = new Map();
  files.set('[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>${sheetFiles.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')}</Types>`);
  files.set('_rels/.rels', `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`);
  files.set('xl/workbook.xml', `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${sheetFiles.map((s, i) => `<sheet name="${esc(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>`);
  files.set('xl/_rels/workbook.xml.rels', `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheetFiles.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}<Relationship Id="rId${sheetFiles.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/></Relationships>`);
  files.set('xl/sharedStrings.xml', `<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${sharedStrings.length}" uniqueCount="${sharedStrings.length}">${sharedStrings.map((s) => `<si><t>${esc(s)}</t></si>`).join('')}</sst>`);
  sheetFiles.forEach((s, i) => files.set(`xl/worksheets/sheet${i + 1}.xml`, s.xml));
  // STORED zip 装箱。
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const [name, content] of files) {
    const data = Buffer.from(content, 'utf8');
    const nameBytes = Buffer.from(name, 'utf8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(DOS_TIME, 10); local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    chunks.push(local, nameBytes, data);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0, 8); cd.writeUInt16LE(0, 10);
    cd.writeUInt16LE(DOS_TIME, 12); cd.writeUInt16LE(DOS_DATE, 14);
    cd.writeUInt32LE(crc32(data), 16);
    cd.writeUInt32LE(data.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(nameBytes.length, 28);
    cd.writeUInt32LE(offset, 42);
    central.push(cd, nameBytes);
    offset += 30 + nameBytes.length + data.length;
  }
  const centralBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.size, 8);
  eocd.writeUInt16LE(files.size, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, centralBuf, eocd]);
}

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
  // ① 读取器：页名识别 + 共享字符串解码 + ZIP 头对 Excel 的兼容性。
  const grids = readWorkbookGrids(baseline);
  ok(baseline.readUInt16LE(4) === 20, 'ZIP 本地头 version needed 必须为 20（Excel 兼容）');
  ok(baseline.readUInt16LE(12) !== 0, 'ZIP 本地头 DOS 日期不能为 0（Excel 兼容）');
  ok(grids.get('Edit Checks')?.[1]?.[0] === 'EC-001', '最小 xlsx 读取：共享字符串取值正确');
  ok(pageOfSheet('Edit Checks') === 'EditChecks' && pageOfSheet('Edit Checks Rave') === 'FieldEditChecks' && pageOfSheet('Manual Review') === 'ManualReview' && pageOfSheet('Dynamic') === 'Dynamic', '四页识别');
  // ② 对齐：同键 1（EC-001）、锚漏写 2（EC-002/003）、锚外写 1（EC-009）、Dynamic matched 1。
  const result = compareWorkbooks(baseline, generated, { guardrail: 0.5 });
  const ec = result.pages.find((p) => p.page === 'EditChecks');
  ok(ec.baselineRows === 3 && ec.generatedRows === 2, `行数口径（基线 3 / 生成 2，实得 ${ec.baselineRows}/${ec.generatedRows}）`);
  ok(ec.matched === 1, `同键 matched=1（实得 ${ec.matched}）`);
  ok(ec.differing === 3, `差异行数=并集4−命中1=3（实得 ${ec.differing}）`);
  ok(ec.baselineOnly === 2, `锚漏写=2（实得 ${ec.baselineOnly}）`);
  ok(ec.generatedOnly === 1, `锚外写=1（实得 ${ec.generatedOnly}）`);
  const dy = result.pages.find((p) => p.page === 'Dynamic');
  ok(dy.matched === 1 && dy.differing === 0, 'Dynamic 同键命中');
  ok(ec.structuralCoverageRate === 1 / 3, `结构键覆盖率与差异率并列（EC 实得 ${ec.structuralCoverageRate}）`);
  ok(result.structuralCoverageRate === 0.5, `整体结构键覆盖率（实得 ${result.structuralCoverageRate}）`);
  // ③ 护栏来自与生成件绑定的写簿回执，基线行数只影响得分。
  ok(result.guardrail.verdict === 'NA' && !result.guardrail.fail, '无回执时护栏不评估');
  const sparse = writeMinimalXlsx([{ name: 'Edit Checks', rows: [EC_HEADERS, row('EC-001', 'AE.AE_STARTAT', 'AE.AE_STARTAT <= AE.AE_ENDAT', '日期先后')] }]);
  const receipt = (anchors) => ({
    sha256: sha256Hex(sparse),
    coverage: {
      manifestSha256: 'a'.repeat(64),
      rows: PAGE_SHEET_MATCHERS.map(({ page }) => page === 'EditChecks'
        ? { page, anchors, matched: 1, written: 1 }
        : { page, anchors: 0, matched: 0, written: 0 }),
    },
  });
  const strict = compareWorkbooks(baseline, sparse, { writeReceipt: receipt(3) });
  ok(strict.guardrail.fail, '项目声明 3 个锚点只写 1 条时护栏失败');
  const scoped = compareWorkbooks(baseline, sparse, { writeReceipt: receipt(1) });
  ok(scoped.guardrail.verdict === 'PASS' && scoped.percentFail, '项目锚点全写时护栏通过，基线差距仍计入评分');
  let badReceipt = false;
  try { compareWorkbooks(baseline, generated, { writeReceipt: receipt(1) }); }
  catch (error) { badReceipt = error.message.startsWith('WRITE_RECEIPT_INVALID'); }
  ok(badReceipt, '不同生成件的回执不可复用');
  // ④ manifest 自洽：attribution 合计 == differing 合计（capture 合同）。
  const differingTotal = strict.differingTotal;
  const attr = { t1: 0, t2: 0, t3: 0, templateDrift: 0, pluginDefect: 0, unclassified: differingTotal };
  ok(Object.values(attr).reduce((s, v) => s + v, 0) === differingTotal, 'attribution 初值机械自洽');

  // ⑤ 页名匹配：Field Edit Checks（field 在前）必须识别为字段级页。
  ok(pageOfSheet('Field Edit Checks') === 'FieldEditChecks', 'Field Edit Checks 页名命中');

  // ⑥ 标签→OID 归一：交付侧中文标签与生成侧 OID 应命中同一条规则。
  const FEC_HEADERS = ['FormOID', 'Form Name', 'FieldOID', 'PreText'];
  const dictBaseline = writeMinimalXlsx([
    { name: 'Field Edit Checks', rows: [FEC_HEADERS, ['AE', '不良事件', 'AE_STARTAT', '开始日期']] },
    { name: 'Edit Checks', rows: [EC_HEADERS, row('EC-001', '不良事件.开始日期', '日期先后', 'x')] },
  ]);
  const dictGenerated = writeMinimalXlsx([
    { name: 'Edit Checks', rows: [EC_HEADERS, row('EC-001', 'AE.AE_STARTAT', '日期先后', 'x')] },
  ]);
  const dictResult = compareWorkbooks(dictBaseline, dictGenerated, { guardrail: 0.5, target: 0.9 });
  const dictEc = dictResult.pages.find((p) => p.page === 'EditChecks');
  ok(dictEc.matched === 1, `中文标签→OID 归一后应命中 1（实得 ${dictEc.matched}）`);
  ok(Math.abs(dictEc.matchRate - 1) < 1e-9, `归一后 matchRate=1（实得 ${dictEc.matchRate}）`);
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
  ok(normalizeTarget('压力(mmHg)', dict) !== normalizeTarget('压力', dict), '括号内单位保留');

  // ⑦ Excel 台账追加 + 训练记录日志追加。
  const tmp = mkdtempSync(join(tmpdir(), 'dvp-ledger-selftest-'));
  try {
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
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  console.log(`round-comparison selftest passed (differingTotal=${differingTotal})`);
}

// 仅作为 CLI 直接执行时跑主流程；被测试 import 时不触发。
if (process.argv[1] && import.meta.url === pathToFileURL(resolvePath(process.argv[1])).href) main();
