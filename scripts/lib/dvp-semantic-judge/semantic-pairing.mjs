// ============================================================================
// scripts/lib/dvp-semantic-judge/semantic-pairing.mjs — 评分端保守语义配对层
//
// 只读评分侧配对：在不改生成输入、不改上游引擎的前提下，为非同键但可能对应
// 同一表单/字段/规则类型的 baseline 与 generated 规则建立候选对，交模型判定。
// 规则（全部可审计，写入每对 pairingBasis 与 summary.pairing）：
//  1) 字段/表单字典：baseline FieldEditChecks 的 FormOID/Form Name/FieldOID/PreText
//     + 可选项目 ALS（Forms.OID/DraftFormName、Fields.FormOID/FieldOID/DraftFieldName）。
//     仅唯一映射可用（冲突标 null，不猜）。
//  2) Dynamic：domain(OID) + field(OID) + Type 语义别名（Dynamic Page↔Add Event、
//     Subject Status↔Participant Status）；别名/类型差异写入 pairingBasis 交模型判定；
//     非别名的类型错置不视为等价（代码护栏 RULE_TYPE_MISMATCH 或保持单侧 L3）；
//     依次按三档保守配对，一个条目只进一档，前档未配上才进后档：
//     ① 字段级：Field Name 为分号分隔 OID 列表时按成员扇出为多条目（同一行号、带成员序号与原串），
//        再按 fieldKey 配对（dynamic-domain-field-oid）；
//     ② 标签级：两侧 Field Name 均非 OID 字面量/N-A 时按「表单 + 归一化标签文本」配对，
//        不要求标签解出唯一 OID（dynamic-field-label）；
//     ③ 表单+类型级：非字段级规则（Dynamic Page/Visit/Subject Status/Add Event 或 Field Name=N/A）
//        按「表单 OID + canonical Type」配对，忽略 Field Name 是 N/A 还是 OID（dynamic-form-type）。
//     任一档同一键任一侧多条全部保留未配对（AMBIGUOUS）。
//  3) ManualReview：listing 级 baseline 与字段级 generated 按表单主题/listing ID
//     与字段范围候选配对；强制标记 scope='listing-vs-field'（scopeMismatch=true），
//     不得在未看差异时判 L1（scopeMismatch/visitDiff 随提示交模型逐条裁定，代码不再降级）。生成侧 Query Targeted Field
//     命中 All fields 口径时按「表单 + 全字段」与基线 allFieldsScope listing 配对
//     （manual-review-all-fields）；任一侧同一表单多条全字段行全部保留未配对（AMBIGUOUS）。
// 本模块不读写文件、不发网络请求。
// ============================================================================

import { canonicalRuleType, collapseWs, normalizeLabel } from './core.mjs';

export const PAIRING_RULES = Object.freeze([
  {
    id: 'dynamic-domain-field-oid',
    page: 'Dynamic',
    description: 'domain 归一为 FormOID + field 中文标签/别名经字典归一为 FieldOID（生成侧 OID 直接归一；Field Name 为分号分隔 OID 列表时按成员扇出为多条目），再按 canonical Type 配对；差异写入 pairingBasis 交模型判定。',
  },
  {
    id: 'manual-review-listing-form',
    page: 'ManualReview',
    description: 'baseline listing 级按表单主题/listing ID 与目标字段范围（All field 或字段清单）匹配 generated 字段级规则；标记 listing-vs-field 页义差异。',
  },
  {
    id: 'dynamic-field-label',
    page: 'Dynamic',
    description: '两侧 Field Name 均非 OID 字面量/N-A（中文标签）时按「表单 OID + 归一化标签文本」配对，不要求标签解出唯一 FieldOID；任一侧同一(表单,标签)多条全部保留未配对（AMBIGUOUS）。',
  },
  {
    id: 'dynamic-form-type',
    page: 'Dynamic',
    description: '非字段级规则（Dynamic Page/Visit/Subject Status/Add Event 或 Field Name=N/A）按「表单 OID + canonical Type」配对，忽略 Field Name 是 N/A 还是 OID；任一侧同一(表单,Type)多条全部保留未配对（AMBIGUOUS）。',
  },
  {
    id: 'manual-review-all-fields',
    page: 'ManualReview',
    description: '生成侧 Query Targeted Field 命中 All fields 口径时按「表单 + 全字段」与基线 allFieldsScope listing 配对（表单 OID 或中文表单名认同）；任一侧同一表单多条全字段行全部保留未配对（AMBIGUOUS）。',
  },
]);

export const emptyPairingStats = () => ({
  candidatePairs: 0,
  semanticPairs: 0,
  aliasPairs: 0,
  typeMismatchPairs: 0,
  scopeMismatchPairs: 0,
  noFormMapping: 0,
  noFieldMapping: 0,
  outOfScope: 0,
  themeUnmatched: 0,
  ambiguousMultiplicity: 0,
  dynamicFieldPairs: 0,
  dynamicLabelPairs: 0,
  dynamicFormTypePairs: 0,
  dynamicFanOutEntries: 0,
  manualAllFieldPairs: 0,
});

export function mergePairingStats(target, source) {
  if (!source) return target;
  for (const key of Object.keys(target)) {
    if (typeof source[key] === 'number') target[key] += source[key];
  }
  return target;
}

const cellOf = (grid, row, col) => (col >= 0 && row >= 0 ? collapseWs(grid[row]?.[col]) : '');
const findCol = (header, preds) => header.findIndex((h) => preds.some((p) => p.test(h)));
const headerOf = (grid) => (grid?.[0] ?? []).map((h) => collapseWs(h).toLowerCase());

function putUnique(map, key, value) {
  if (!key || !value) return;
  if (map.has(key) && map.get(key) !== value) map.set(key, null);
  else if (!map.has(key)) map.set(key, value);
}

const findSheet = (grids, preds) => {
  if (!grids) return null;
  for (const [name, grid] of grids.entries()) {
    if (preds.some((p) => p.test(String(name ?? '')))) return grid;
  }
  return null;
};

/** 构建表单/字段字典索引：baseline 字段级页 + 可选 ALS。 */
export function buildSemanticIndex({ baselineGrids, alsGrids } = {}) {
  const forms = new Map();
  const fieldsByForm = new Map();
  const fieldsByLabel = new Map();
  const fieldsByFormList = new Map();
  const addField = (formOid, label, fieldOid) => {
    if (!fieldOid) return;
    const fo = String(formOid ?? '').toLowerCase();
    const key = normalizeLabel(label);
    if (!key) return;
    if (fo) putUnique(fieldsByForm, `${fo}|${key}`, fieldOid);
    putUnique(fieldsByLabel, key, fieldOid);
    if (fo) {
      const list = fieldsByFormList.get(fo) ?? [];
      if (!list.some(([k]) => k === key)) list.push([key, fieldOid]);
      fieldsByFormList.set(fo, list);
    }
  };
  const fieldGrid = findSheet(baselineGrids, [/^field\s*edit\s*checks/i, /edit\s*checks?\s*rave/i, /^items?$/i, /^edit\s*checks?\s*als$/i]);
  let sources = 0;
  if (fieldGrid) {
    const header = headerOf(fieldGrid);
    const formOidCol = findCol(header, [/^form.*oid$/]);
    const formNameCol = findCol(header, [/^form\s*name$/]);
    const fieldOidCol = findCol(header, [/^field.*oid$/]);
    const preTextCol = findCol(header, [/^pre\s*text$/]);
    if (fieldOidCol >= 0) {
      for (let r = 1; r < fieldGrid.length; r += 1) {
        const formOid = cellOf(fieldGrid, r, formOidCol).toLowerCase();
        const formName = cellOf(fieldGrid, r, formNameCol);
        const fieldOid = cellOf(fieldGrid, r, fieldOidCol).toLowerCase();
        const preText = cellOf(fieldGrid, r, preTextCol);
        if (formOid && formName) putUnique(forms, normalizeLabel(formName), formOid);
        addField(formOid || formName, preText, fieldOid);
      }
      sources += 1;
    }
  }
  if (alsGrids) {
    const alsForms = findSheet(alsGrids, [/^forms$/i]);
    if (alsForms) {
      const header = headerOf(alsForms);
      const oidCol = findCol(header, [/^oid$/]);
      const nameCol = findCol(header, [/^draftformname$/]);
      if (oidCol >= 0 && nameCol >= 0) {
        for (let r = 1; r < alsForms.length; r += 1) {
          const oid = cellOf(alsForms, r, oidCol).toLowerCase();
          const name = cellOf(alsForms, r, nameCol);
          if (oid && name) putUnique(forms, normalizeLabel(name), oid);
        }
        sources += 1;
      }
    }
    const alsFields = findSheet(alsGrids, [/^fields$/i]);
    if (alsFields) {
      const header = headerOf(alsFields);
      const formOidCol = findCol(header, [/^form.*oid$/]);
      const fieldOidCol = findCol(header, [/^field.*oid$/]);
      const nameCol = findCol(header, [/^draftfieldname$/]);
      if (fieldOidCol >= 0 && nameCol >= 0) {
        for (let r = 1; r < alsFields.length; r += 1) {
          const formOid = cellOf(alsFields, r, formOidCol).toLowerCase();
          const fieldOid = cellOf(alsFields, r, fieldOidCol).toLowerCase();
          const name = cellOf(alsFields, r, nameCol);
          if (!fieldOid) continue;
          if (name && normalizeLabel(name) !== fieldOid) addField(formOid, name, fieldOid);
        }
        sources += 1;
      }
    }
  }
  return {
    forms,
    fieldsByForm,
    fieldsByLabel,
    fieldsByFormList,
    stats: {
      sources,
      forms: forms.size,
      fieldsByForm: fieldsByForm.size,
      fieldsByLabel: fieldsByLabel.size,
    },
  };
}

const OID_LIKE = /^[a-z][a-z0-9_]*$/i;
/** 全字段口径（基线与生成侧共用同一正则）。 */
const ALL_FIELDS_SCOPE_RE = /all\s*(?:field|fields|feild|items?)/i;
/** Dynamic 非字段级类型（canonical）：不要求字段标识，可按表单+类型配对。 */
const NON_FIELD_CANONICAL_TYPES = new Set(['dynamic-page|add-event', 'subject-status|participant-status', 'dynamic visit']);

function pushToMap(map, key, value) {
  const list = map.get(key) ?? [];
  list.push(value);
  map.set(key, list);
}

/** 表单认同键集合：可解析为 FormOID 的中文/OID 标签归一为 OID，其余保留归一化名（同名列相等即可认同）。 */
function canonFormKeys(index, oids, labels) {
  const keys = new Set();
  for (const oid of oids ?? []) {
    if (oid) keys.add(String(oid).toLowerCase());
  }
  for (const label of labels ?? []) {
    const raw = collapseWs(label);
    if (!raw) continue;
    keys.add(resolveFormOid(index, raw) ?? normalizeLabel(raw));
  }
  return keys;
}

/** 表单标签 → FormOID（仅字典唯一映射或 OID 字面量）。 */
export function resolveFormOid(index, label) {
  const raw = collapseWs(label);
  if (!raw) return null;
  const hit = index?.forms?.get(normalizeLabel(raw));
  if (hit) return hit;
  if (hit === null) return null;
  return OID_LIKE.test(raw) ? raw.toLowerCase() : null;
}

/** 字段标签 → FieldOID（优先 form 作用域，再全局标签；仅唯一映射或 OID 字面量）。 */
export function resolveFieldOid(index, formOid, label) {
  const raw = collapseWs(label);
  if (!raw) return null;
  const key = normalizeLabel(raw);
  if (formOid) {
    const scoped = index?.fieldsByForm?.get(`${String(formOid).toLowerCase()}|${key}`);
    if (scoped) return scoped;
    if (scoped === null) return null;
  }
  const global = index?.fieldsByLabel?.get(key);
  if (global) return global;
  if (global === null) return null;
  return OID_LIKE.test(raw) ? raw.toLowerCase() : null;
}

/** 从一段文本中解析所有可唯一映射的表单 OID（长标签优先，避免短标签误命中）。 */
function resolveFormsFromText(index, text) {
  const found = new Set();
  const raw = collapseWs(text);
  if (!raw) return found;
  const direct = resolveFormOid(index, raw);
  if (direct) {
    found.add(direct);
    return found;
  }
  const normalized = normalizeLabel(raw);
  const entries = [...(index?.forms?.entries() ?? [])]
    .filter(([k, v]) => v && k.length >= 2)
    .sort((a, b) => b[0].length - a[0].length);
  let remaining = normalized;
  for (const [labelKey, oid] of entries) {
    if (remaining.includes(labelKey)) {
      found.add(oid);
      remaining = remaining.split(labelKey).join(' ');
    }
  }
  const tokens = raw.split(/[\s,，;；、/|()（）]+/).filter(Boolean);
  for (const token of tokens) {
    const hit = resolveFormOid(index, token);
    if (hit) found.add(hit);
  }
  return found;
}

const LISTING_ID_RE = /listing[_\s-]*([a-z0-9]+)[_\s-]*\d+/i;

function logicTokens(text) {
  const s = collapseWs(text).toLowerCase();
  const tokens = new Set();
  for (const word of s.match(/[a-z][a-z0-9_.]+/g) ?? []) if (word.length >= 2) tokens.add(word);
  const cjk = s.replace(/[^\u4e00-\u9fff]+/g, ' ');
  for (const chunk of cjk.split(/\s+/).filter(Boolean)) {
    for (let i = 0; i + 2 <= chunk.length; i += 1) tokens.add(chunk.slice(i, i + 2));
  }
  return tokens;
}

function tokenOverlap(a, b) {
  const ta = logicTokens(a);
  const tb = logicTokens(b);
  let shared = 0;
  for (const token of ta) if (tb.has(token)) shared += 1;
  return shared;
}

const visitNoteOf = (bRaw, gRaw) => {
  const bv = collapseWs(bRaw.visit);
  const gv = collapseWs(gRaw.visit);
  return bv === gv ? null : { baseline: bv, generated: gv };
};

/** 单个 Field Name（或 OID 列表成员）的字段解析：generated FORM.FIELD 点号 → OID 字面量 → 字典标签。 */
function resolveDynamicField(target, formOid, side, index) {
  const dot = target.indexOf('.');
  if (side === 'generated' && dot > 0 && OID_LIKE.test(target.slice(0, dot)) && target.slice(dot + 1)) {
    return { formOid: target.slice(0, dot).toLowerCase(), fieldOid: target.slice(dot + 1).toLowerCase() };
  }
  if (OID_LIKE.test(target)) {
    // Field Name 是该表单下的 OID → 直接用（优先于字典标签解析）
    return { formOid, fieldOid: target.toLowerCase() };
  }
  return { formOid, fieldOid: resolveFieldOid(index, formOid, target) };
}

/** Field Name 分号列表（全角/半角）→ 去重后的 OID 字面量成员；非 OID 列表（含无分号）返回 null。 */
function splitOidListMembers(target) {
  if (!/[;；]/.test(target)) return null;
  const seen = new Set();
  const members = [];
  for (const part of target.split(/[;；]/)) {
    const member = collapseWs(part);
    if (!member || !OID_LIKE.test(member)) continue;
    const key = member.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    members.push(member);
  }
  return members.length > 0 ? members : null;
}

/** Dynamic 行 → 配对条目数组；uid 在扇出时按成员唯一，配对占用（used*）均以 uid 计。 */
function makeDynamicEntries(entry, index, side) {
  const { rule, raw, index: arrayIndex } = entry;
  const canonicalType = canonicalRuleType(raw.ruleType, 'Dynamic');
  const rawType = collapseWs(raw.ruleType).toLowerCase();
  const baseFormOid = resolveFormOid(index, raw.form);
  const target = collapseWs(raw.target);
  const fieldIsNa = /^n\/?a$/i.test(target);
  const listMembers = splitOidListMembers(target);
  if (listMembers) {
    // 分号 OID 列表扇出：每个 OID 成员各生成一个条目（同一行号、带成员序号与原整串）。
    return listMembers.map((member, ordinal) => {
      const { formOid, fieldOid } = resolveDynamicField(member, baseFormOid, side, index);
      return {
        rule,
        raw,
        arrayIndex,
        uid: `${arrayIndex}#${ordinal}`,
        fanOut: { ordinal, count: listMembers.length, fieldList: target },
        formOid,
        fieldOid,
        fieldKey: formOid && fieldOid ? `${formOid}.${fieldOid}` : null,
        labelKey: null,
        formTypeKey: formOid && NON_FIELD_CANONICAL_TYPES.has(canonicalType) ? `${formOid}|${canonicalType}` : null,
        canonicalType,
        rawType,
      };
    });
  }
  const { formOid, fieldOid } = resolveDynamicField(target, baseFormOid, side, index);
  return [{
    rule,
    raw,
    arrayIndex,
    uid: `${arrayIndex}`,
    fanOut: null,
    formOid,
    fieldOid,
    fieldKey: formOid && fieldOid ? `${formOid}.${fieldOid}` : null,
    labelKey: formOid && !fieldOid && !fieldIsNa && !NON_FIELD_CANONICAL_TYPES.has(canonicalType)
      ? `${formOid}|${normalizeLabel(target)}`
      : null,
    formTypeKey: formOid && (NON_FIELD_CANONICAL_TYPES.has(canonicalType) || (!fieldOid && fieldIsNa))
      ? `${formOid}|${canonicalType}`
      : null,
    canonicalType,
    rawType,
  }];
}

/** Dynamic 保守语义配对：①字段 OID（含分号列表扇出）②中文标签文本 ③表单+类型；一个条目只进一档。 */
export function pairDynamicSemantic({ baselineEntries, generatedEntries, index }) {
  const stats = emptyPairingStats();
  const pairs = [];
  const genEntries = generatedEntries.flatMap((entry) => makeDynamicEntries(entry, index, 'generated'));
  const baseEntries = baselineEntries.flatMap((entry) => makeDynamicEntries(entry, index, 'baseline'));
  // 扇出条目数：分号 OID 列表拆出的成员条目（两侧合计；行计数仍按行，见 extract 的 baselineRules/generatedRules）。
  for (const e of [...genEntries, ...baseEntries]) {
    if (e.fanOut) stats.dynamicFanOutEntries += 1;
  }
  const usedGen = new Set();
  const usedBase = new Set();
  // ① 字段级：同 fieldKey 即候选；Type 差异不在此拦截（exact > alias > mismatch），交既有护栏 RULE_TYPE_MISMATCH。
  const gByKey = new Map();
  for (const g of genEntries) if (g.fieldKey) pushToMap(gByKey, g.fieldKey, g);
  for (const b of baseEntries) {
    if (!b.fieldKey) continue;
    const candidates = (gByKey.get(b.fieldKey) ?? []).filter((g) => !usedGen.has(g.uid));
    if (candidates.length === 0) continue;
    const exact = candidates.filter((g) => g.rawType === b.rawType);
    const alias = candidates.filter((g) => g.rawType !== b.rawType && g.canonicalType === b.canonicalType);
    const mismatch = candidates.filter((g) => g.canonicalType !== b.canonicalType);
    const pool = exact.length > 0 ? exact : alias.length > 0 ? alias : mismatch;
    const typeMatch = exact.length > 0 ? 'exact' : alias.length > 0 ? 'alias' : 'mismatch';
    const scoreOf = (g) => tokenOverlap(b.raw.logic || b.raw.text, g.raw.logic || g.raw.text);
    const sorted = [...pool].sort((x, y) => (scoreOf(y) - scoreOf(x)) || (x.rule.row - y.rule.row));
    const pick = sorted[0];
    usedGen.add(pick.uid);
    usedBase.add(b.uid);
    if (pool.length > 1) stats.ambiguousMultiplicity += 1;
    if (typeMatch === 'alias') stats.aliasPairs += 1;
    if (typeMatch === 'mismatch') stats.typeMismatchPairs += 1;
    stats.dynamicFieldPairs += 1;
    const unique = pool.length === 1;
    const confidence = typeMatch === 'exact' ? (unique ? 0.95 : 0.8)
      : typeMatch === 'alias' ? (unique ? 0.85 : 0.7) : 0.6;
    const aliasRule = typeMatch === 'alias'
      ? { baseline: collapseWs(b.raw.ruleType), generated: collapseWs(pick.raw.ruleType), canonical: b.canonicalType }
      : null;
    const visitDiff = visitNoteOf(b.raw, pick.raw);
    pairs.push({
      baseline: b,
      generated: pick,
      tier: 'semantic',
      pairingBasis: {
        method: 'dynamic-domain-field-oid',
        confidence,
        formOid: b.formOid,
        fieldOid: b.fieldOid,
        fieldKey: b.fieldKey,
        fieldFrom: 'baseline-label->dictionary / generated-oid',
        fanOutMember: pick.fanOut ?? b.fanOut ?? null,
        typeMatch,
        typeAlias: aliasRule,
        multiplicity: pool.length,
        visitDiff,
        rules: ['RULE_TYPE_ALIASES', 'FIELD_LABEL_OID_DICTIONARY'],
      },
    });
  }
  // ② 标签级：两侧 Field Name 均非 OID 字面量/N-A（中文标签）按「表单 + 归一化标签文本」配对，
  //    不要求标签解出唯一 OID；任一侧同一键多条全部保留未配对（AMBIGUOUS）。
  const gByLabel = new Map();
  const bByLabel = new Map();
  for (const g of genEntries) if (g.labelKey && !usedGen.has(g.uid)) pushToMap(gByLabel, g.labelKey, g);
  for (const b of baseEntries) if (b.labelKey && !usedBase.has(b.uid)) pushToMap(bByLabel, b.labelKey, b);
  for (const [labelKey, bList] of bByLabel) {
    const gList = gByLabel.get(labelKey) ?? [];
    if (gList.length === 0) continue;
    if (bList.length > 1 || gList.length > 1) {
      stats.ambiguousMultiplicity += bList.length + gList.length;
      continue;
    }
    const b = bList[0];
    const g = gList[0];
    usedGen.add(g.uid);
    usedBase.add(b.uid);
    const typeMatch = b.rawType === g.rawType ? 'exact' : (b.canonicalType === g.canonicalType ? 'alias' : 'mismatch');
    if (typeMatch === 'alias') stats.aliasPairs += 1;
    if (typeMatch === 'mismatch') stats.typeMismatchPairs += 1;
    stats.dynamicLabelPairs += 1;
    const aliasRule = typeMatch === 'alias'
      ? { baseline: collapseWs(b.raw.ruleType), generated: collapseWs(g.raw.ruleType), canonical: b.canonicalType }
      : null;
    pairs.push({
      baseline: b,
      generated: g,
      tier: 'semantic',
      pairingBasis: {
        method: 'dynamic-field-label',
        confidence: typeMatch === 'exact' ? 0.8 : typeMatch === 'alias' ? 0.7 : 0.6,
        formOid: b.formOid,
        fieldOid: null,
        fieldKey: null,
        labelKey,
        baselineLabel: collapseWs(b.raw.target),
        generatedLabel: collapseWs(g.raw.target),
        typeMatch,
        typeAlias: aliasRule,
        multiplicity: 1,
        visitDiff: visitNoteOf(b.raw, g.raw),
        rules: ['FIELD_LABEL_TEXT_MATCH', 'RULE_TYPE_ALIASES'],
      },
    });
  }
  // ③ 表单+类型级：非字段级规则按 (表单OID, canonical Type) 配对，忽略 Field Name 是 N/A 还是 OID；
  //    任一侧同一键多条 → 全部保留未配对（AMBIGUOUS）。
  const gByFormType = new Map();
  const bByFormType = new Map();
  for (const g of genEntries) if (g.formTypeKey && !usedGen.has(g.uid)) pushToMap(gByFormType, g.formTypeKey, g);
  for (const b of baseEntries) if (b.formTypeKey && !usedBase.has(b.uid)) pushToMap(bByFormType, b.formTypeKey, b);
  for (const [formTypeKey, bList] of bByFormType) {
    const gList = gByFormType.get(formTypeKey) ?? [];
    if (gList.length === 0) continue;
    if (bList.length > 1 || gList.length > 1) {
      stats.ambiguousMultiplicity += bList.length + gList.length;
      continue;
    }
    const b = bList[0];
    const g = gList[0];
    usedGen.add(g.uid);
    usedBase.add(b.uid);
    const typeMatch = b.rawType === g.rawType ? 'exact' : 'alias';
    if (typeMatch === 'alias') stats.aliasPairs += 1;
    stats.dynamicFormTypePairs += 1;
    const aliasRule = typeMatch === 'alias'
      ? { baseline: collapseWs(b.raw.ruleType), generated: collapseWs(g.raw.ruleType), canonical: b.canonicalType }
      : null;
    pairs.push({
      baseline: b,
      generated: g,
      tier: 'semantic',
      pairingBasis: {
        method: 'dynamic-form-type',
        confidence: typeMatch === 'exact' ? 0.8 : 0.7,
        formOid: b.formOid,
        fieldOid: null,
        fieldKey: null,
        formTypeKey,
        generatedFieldOid: g.fieldOid ?? null,
        typeMatch,
        typeAlias: aliasRule,
        multiplicity: 1,
        visitDiff: visitNoteOf(b.raw, g.raw),
        rules: ['DYNAMIC_FORM_TYPE_KEY', 'RULE_TYPE_ALIASES'],
      },
    });
  }
  // 未配上条目计入 noFormMapping/noFieldMapping（按条目计；扇出行按成员计）。
  const countUnpaired = (entries, used) => {
    for (const e of entries) {
      if (used.has(e.uid)) continue;
      if (!e.formOid) stats.noFormMapping += 1;
      else stats.noFieldMapping += 1;
    }
  };
  countUnpaired(genEntries, usedGen);
  countUnpaired(baseEntries, usedBase);
  stats.semanticPairs = pairs.length;
  return { pairs, stats, genEntries, baseEntries };
}

function parseManualBaseline(entry, index) {
  const { rule, raw, index: arrayIndex } = entry;
  const forms = new Set();
  for (const oid of resolveFormsFromText(index, raw.form)) forms.add(oid);
  const targetText = collapseWs(raw.target);
  if (targetText) {
    const directForm = resolveFormOid(index, targetText);
    if (directForm) forms.add(directForm);
    else {
      const first = targetText.split(/\s+/)[0];
      const hit = resolveFormOid(index, first);
      if (hit) forms.add(hit);
    }
    for (const oid of resolveFormsFromText(index, raw.form)) forms.add(oid);
    const normalized = normalizeLabel(targetText);
    const formEntries = [...(index?.forms?.entries() ?? [])]
      .filter(([k, v]) => v && k.length >= 2)
      .sort((a, b) => b[0].length - a[0].length);
    let remaining = normalized;
    for (const [labelKey, oid] of formEntries) {
      if (!forms.has(oid) && remaining.includes(labelKey)) {
        forms.add(oid);
        remaining = remaining.split(labelKey).join(' ');
      }
    }
  }
  const idMatch = String(raw.id ?? '').match(LISTING_ID_RE);
  if (idMatch) {
    const token = idMatch[1].toLowerCase();
    const mapped = resolveFormOid(index, token);
    if (mapped) forms.add(mapped);
  }
  const allFieldsScope = ALL_FIELDS_SCOPE_RE.test(targetText);
  const fields = new Set();
  if (!allFieldsScope) {
    const normalizedTarget = normalizeLabel(targetText);
    for (const formOid of forms) {
      for (const [labelKey, fieldOid] of index?.fieldsByFormList?.get(formOid) ?? []) {
        if (labelKey.length >= 2 && normalizedTarget.includes(labelKey)) fields.add(fieldOid);
      }
    }
    if (fields.size === 0) {
      for (const [labelKey, fieldOid] of index?.fieldsByLabel?.entries() ?? []) {
        if (fieldOid && labelKey.length >= 2 && normalizedTarget.includes(labelKey)) fields.add(fieldOid);
      }
    }
  }
  const heading = collapseWs(raw.description);
  const discrep = collapseWs(raw.cells?.['Discrepancy Text Message'] ?? '');
  return {
    rule, raw, arrayIndex,
    forms,
    formKeys: canonFormKeys(index, forms, [raw.form]),
    fields,
    allFieldsScope,
    themeText: `${heading} ${discrep}`,
    formBasis: idMatch ? 'listing-id+form/target' : 'form/target',
  };
}

function parseManualGenerated(entry, index) {
  const { rule, raw, index: arrayIndex } = entry;
  const targetText = collapseWs(raw.target);
  const allFieldsScope = ALL_FIELDS_SCOPE_RE.test(targetText);
  let formOid = null;
  let fieldOid = null;
  const dot = targetText.indexOf('.');
  if (dot > 0 && OID_LIKE.test(targetText.slice(0, dot)) && targetText.slice(dot + 1)) {
    formOid = targetText.slice(0, dot).toLowerCase();
    fieldOid = targetText.slice(dot + 1).toLowerCase();
  } else {
    formOid = resolveFormOid(index, raw.form);
    if (!allFieldsScope) fieldOid = resolveFieldOid(index, formOid, targetText);
  }
  const formKeys = canonFormKeys(
    index,
    formOid ? [formOid, ...resolveFormsFromText(index, targetText)] : resolveFormsFromText(index, targetText),
    [raw.form],
  );
  return {
    rule, raw, arrayIndex, formOid, fieldOid, allFieldsScope, formKeys,
    themeText: `${collapseWs(raw.description)} ${collapseWs(raw.cells?.['Discrepancy Text Message'] ?? '')} ${collapseWs(raw.form)}`,
  };
}

/** ManualReview listing 级 ↔ 字段级保守语义配对：全字段 listing 1:1、同表单主题 + 字段范围覆盖 + 主题词打分。 */
export function pairManualReviewSemantic({ baselineEntries, generatedEntries, index }) {
  const stats = emptyPairingStats();
  const baseEntries = baselineEntries.map((entry) => parseManualBaseline(entry, index));
  const genEntries = generatedEntries.map((entry) => parseManualGenerated(entry, index));
  const pairs = [];
  const usedBase = new Set();
  const usedGen = new Set();
  // 全字段 listing ↔ 全字段 listing：按表单键认同；同一表单双侧各仅一条才配，任一侧多条全部保留未配对（AMBIGUOUS）。
  const allFieldGroups = new Map();
  const addToGroups = (side, entry) => {
    for (const key of entry.formKeys ?? []) {
      const grp = allFieldGroups.get(key) ?? { base: [], gen: [] };
      grp[side].push(entry);
      allFieldGroups.set(key, grp);
    }
  };
  for (const b of baseEntries) if (b.allFieldsScope) addToGroups('base', b);
  for (const g of genEntries) if (g.allFieldsScope) addToGroups('gen', g);
  for (const grp of allFieldGroups.values()) {
    if (grp.base.length === 0 || grp.gen.length === 0) continue;
    if (grp.base.length > 1 || grp.gen.length > 1) {
      stats.ambiguousMultiplicity += grp.base.length + grp.gen.length;
      continue;
    }
    const b = grp.base[0];
    const g = grp.gen[0];
    if (usedBase.has(b.arrayIndex) || usedGen.has(g.arrayIndex)) {
      stats.ambiguousMultiplicity += 2;
      continue;
    }
    usedBase.add(b.arrayIndex);
    usedGen.add(g.arrayIndex);
    stats.manualAllFieldPairs += 1;
    pairs.push({
      baseline: b,
      generated: g,
      tier: 'semantic',
      pairingBasis: {
        method: 'manual-review-all-fields',
        confidence: 0.7,
        formOid: g.formOid,
        fieldOid: null,
        formMatch: b.formBasis,
        baselineScope: 'all-fields',
        generatedScope: 'all-fields',
        scope: 'listing-vs-listing',
        scopeMismatch: false,
        visitDiff: visitNoteOf(b.raw, g.raw),
        rules: ['LISTING_FORM_THEME', 'ALL_FIELDS_SCOPE'],
      },
    });
  }
  const candidates = [];
  for (const g of genEntries) {
    if (g.allFieldsScope) continue; // 全字段行由上一段处理（配对 / AMBIGUOUS / 无候选保持单侧 L3）
    if (!g.formOid || !g.fieldOid) {
      if (!g.formOid) stats.noFormMapping += 1;
      else stats.noFieldMapping += 1;
      continue;
    }
    const formBaselines = baseEntries.filter((b) => b.forms.has(g.formOid) && !usedBase.has(b.arrayIndex));
    if (formBaselines.length === 0) {
      stats.noFormMapping += 1;
      continue;
    }
    for (const b of formBaselines) {
      const inScope = b.allFieldsScope || b.fields.has(g.fieldOid)
        || (b.fields.size === 0 && !b.allFieldsScope && b.forms.size > 0);
      if (!inScope) {
        stats.outOfScope += 1;
        continue;
      }
      const explicitField = b.fields.has(g.fieldOid);
      const overlap = tokenOverlap(b.themeText, g.themeText);
      const score = (explicitField ? 20 : 0) + (b.allFieldsScope ? 2 : 0) + overlap * 3;
      candidates.push({ b, g, explicitField, overlap, score, formCount: formBaselines.length });
    }
  }
  candidates.sort((x, y) => (y.score - x.score)
    || (x.b.rule.row - y.b.rule.row)
    || (x.g.rule.row - y.g.rule.row));
  for (const c of candidates) {
    if (usedBase.has(c.b.arrayIndex) || usedGen.has(c.g.arrayIndex)) continue;
    const uniqueFormBaseline = c.formCount === 1;
    if (!c.explicitField && !uniqueFormBaseline && c.overlap === 0) {
      stats.themeUnmatched += 1;
      continue;
    }
    usedBase.add(c.b.arrayIndex);
    usedGen.add(c.g.arrayIndex);
    const confidence = c.explicitField ? 0.85 : uniqueFormBaseline ? 0.75 : 0.65;
    pairs.push({
      baseline: c.b,
      generated: c.g,
      tier: 'semantic',
      pairingBasis: {
        method: 'manual-review-listing-form',
        confidence,
        formOid: c.g.formOid,
        fieldOid: c.g.fieldOid,
        formMatch: c.b.formBasis,
        baselineScope: c.b.allFieldsScope ? 'all-fields' : (c.b.fields.size > 0 ? 'field-list' : 'form-level'),
        explicitField: c.explicitField,
        themeOverlap: c.overlap,
        scope: 'listing-vs-field',
        scopeMismatch: true,
        visitDiff: visitNoteOf(c.b.raw, c.g.raw),
        rules: ['LISTING_FORM_THEME', 'FIELD_SCOPE_COVERAGE'],
      },
    });
  }
  for (const g of genEntries) {
    if (g.allFieldsScope || !g.formOid || !g.fieldOid) continue;
    if (!usedGen.has(g.arrayIndex) && !candidates.some((c) => c.g.arrayIndex === g.arrayIndex)) {
      stats.themeUnmatched += 1;
    }
  }
  stats.semanticPairs = pairs.length;
  stats.scopeMismatchPairs = pairs.filter((p) => p.pairingBasis.scopeMismatch).length;
  return { pairs, stats, baseEntries, genEntries };
}
