// ============================================================================
// scripts/lib/dvp-semantic-judge/core.mjs — 评分端 AI 语义等价判定纯逻辑
//
// 边界与口径（团队 ARCH-08 裁定）：
//  - L0 精确匹配由代码给出；L1 语义等价（计通过，必须有双侧原文证据）；
//    L2 部分等价；L3 缺失/多余/冲突（含确定性退化护栏）。
//  - 模型只允许输出 L1/L2/L3 严格 JSON；缺字段/越级/非法 JSON 一律整批
//    fail-closed，标 unjudged，绝不当 L1 通过；证据未落锚只标记不拒绝
//    （evidenceGrounded=false 留痕）。代码护栏不直接判 L3：确定性差异以
//    guardFlags 进提示交模型裁定（用户裁定：代码只标差异与留痕，语义由模型判）。
//  - 确定性差异标注（guardFlags，随提示交模型逐条裁定）：类型误用、访视/
//    必填不符、逻辑/描述丢失、relatedFields 变空、缺失判断简化、运算符/
//    阈值改变、否定极性改变；代码只标差异与留痕，不再直接判级。
//  - 本模块不读写文件、不发网络请求，可在无 io 环境单测。
// ============================================================================

import { createHash } from 'node:crypto';

export const SCHEMA_VERSION = 1;
export const KIND = 'dvp-semantic-judge';
export const PROMPT_VERSION = 'dvp-semantic-judge-v4';
export const PAGE_ORDER = Object.freeze(['FieldEditChecks', 'EditChecks', 'ManualReview', 'Dynamic']);
export const VERDICTS = Object.freeze(['L1', 'L2', 'L3']);
export const DEFAULT_MIN_CONFIDENCE = 0.75;
export const DEFAULT_BATCH_SIZE = 8;
/** 长文本页默认更小批量（大批次长文本易超时）：Dynamic/ManualReview。 */
export const DEFAULT_BATCH_SIZE_BY_PAGE = Object.freeze({ Dynamic: 4, ManualReview: 4 });
export const DEFAULT_CONCURRENCY = 2;
export const DEFAULT_TIMEOUT_MS = 120000;
const MAX_SIDE_TEXT = 4000;
const MAX_REASON_LOG = 300;

export const sha256Hex = (value) => createHash('sha256').update(value).digest('hex');
export const round6 = (v) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 1e6) / 1e6 : v);
export const collapseWs = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();
/** 标签归一键：全角转半角、小写、去空白/下划线/连字符/中点（仅供字典匹配，不改原文）。 */
export const normalizeLabel = (value) => String(value ?? '')
  .replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
  .replace(/\u3000/g, ' ')
  .toLowerCase()
  .replace(/[\s_\-·]/g, '')
  .trim();

/** 证据落锚归一（仅用于“模型引用 vs 对应侧原文”的等价比较，不改原文）：
 *  去零宽字符、全角转半角、英文小写、折叠连续空白；归一后做子串包含判断。 */
export function normalizeEvidenceText(value) {
  return String(value ?? '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
    .replace(/\u3000/g, ' ')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/** 规则类型语义别名（可审计；仅用于 Dynamic 等名称映射不同的页面）。 */
export const RULE_TYPE_ALIAS_RULES = Object.freeze([
  Object.freeze({
    page: 'Dynamic',
    canonical: 'dynamic-page|add-event',
    aliases: Object.freeze(['dynamic page', 'add event']),
    note: 'Rave Dynamic Page 与 Add Event 为同一动态页挂载机制的跨项目命名差异',
  }),
  Object.freeze({
    page: 'Dynamic',
    canonical: 'subject-status|participant-status',
    aliases: Object.freeze(['subject status', 'participant status']),
    note: 'Subject Status 与 Participant Status 为受试者状态动态呈现的跨项目命名差异',
  }),
]);

export function canonicalRuleType(ruleType, page) {
  const key = collapseWs(ruleType).toLowerCase();
  if (!key) return '';
  for (const rule of RULE_TYPE_ALIAS_RULES) {
    if (page && rule.page !== page) continue;
    if (rule.aliases.includes(key)) return rule.canonical;
  }
  return key;
}

/** 访视归一键：中文“全部访视”与 All 等价；Dynamic 的 N/A 视为未指定（由模型判定）。 */
export function canonicalVisit(value, page) {
  const s = collapseWs(String(value ?? '').replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0)));
  if (!s) return '';
  if (page === 'ManualReview') {
    if (/^all(?:\s*visits?)?$/i.test(s)) return 'ALL';
    if (/^(?:全部访视|所有访视|全部)/.test(s)) return 'ALL';
    return s.replace(/\s+/g, '').toLowerCase();
  }
  return s.toLowerCase();
}

export const clip = (value, max = MAX_REASON_LOG) => {
  const s = String(value ?? '');
  return s.length > max ? `${s.slice(0, max)}…` : s;
};
export const stableStringify = (value) => {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
};

/** 与 plugins/dm-dvp/src/compare/rules.ts 的 normalizeLogic 同口径（仅用于谓词展示与护栏，不替代引擎 logicKey）。 */
export function normalizeLogicText(value) {
  return String(value ?? '')
    .split(/("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/g)
    .map((part, i) => (i % 2 ? part : part
      .replace(/\s+/g, ' ')
      .replace(/\b(?:and|or|not|is|missing)\b/gi, (keyword) => keyword.toUpperCase())
      .replace(/[≤≥≠]|<>/g, (op) => ({ '≤': '<=', '≥': '>=', '≠': '!=', '<>': '!=' })[op] ?? op)
      .replace(/\s*(<=|>=|!=|==|[=<>])\s*/g, '$1')))
    .join('').trim();
}

const unquote = (text) => String(text ?? '').replace(/("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/g, ' ');
const numberSet = (text) => [...new Set(unquote(text).match(/-?\d+(?:\.\d+)?/g) ?? [])].sort();
const operatorSet = (text) => {
  const normalized = normalizeLogicText(text);
  const ops = normalized.match(/<=|>=|!=|==|[=<>]/g) ?? [];
  return [...new Set(ops.map((op) => (op === '==' ? '=' : op)))].sort();
};
const hasAndOr = (text) => /\b(?:AND|OR)\b/.test(normalizeLogicText(text));
const missingKind = (text) => {
  const upper = normalizeLogicText(text).toUpperCase();
  if (!upper) return null;
  if (/\bIS\s+NOT\s+MISSING\b|\bNOT\s+MISSING\b|非空|不为空|不缺失/.test(upper)) return 'not-missing';
  if (/\bIS\s+MISSING\b|\bMISSING\s*CHECK\b|为空|缺失检查/.test(upper) && !/\bIS\s+NOT\s+MISSING\b/.test(upper)) return 'missing';
  return null;
};

/** 确定性差异检测（v4）：命中不再判级，仅用于生成 guardFlags 标注随提示交模型裁定。 */
export function codeGuard(pair) {
  const b = pair.baseline ?? {};
  const g = pair.generated ?? {};
  if (b.ambiguous || g.ambiguous) return { reason: 'AMBIGUOUS_TARGET' };
  const bt = canonicalRuleType(b.ruleType, pair.page);
  const gt = canonicalRuleType(g.ruleType, pair.page);
  if (bt !== gt) return { reason: 'RULE_TYPE_MISMATCH' };
  // 语义配对候选（带 pairingBasis）：页义/访视/逻辑数值差异同样只生成 guardFlags
  // 标注交模型裁定；非别名类型错置生成 RULE_TYPE_MISMATCH 标注（不再硬拦截）。
  const semanticPair = pair.tier === 'semantic' && Boolean(pair.pairingBasis?.method);
  const bv = canonicalVisit(b.visit, pair.page);
  const gv = canonicalVisit(g.visit, pair.page);
  const dynamicUnsetVisit = pair.page === 'Dynamic' && ((bv === 'n/a' && gv !== '') || (gv === 'n/a' && bv !== ''));
  if (bv !== gv && !dynamicUnsetVisit && !semanticPair) return { reason: 'VISIT_MISMATCH' };
  if (collapseWs(b.required).toLowerCase() !== collapseWs(g.required).toLowerCase()) return { reason: 'REQUIRED_MISMATCH' };
  const bLogicRaw = String(b.logic ?? '').trim();
  const bLogic = pair.page === 'ManualReview' && /^raw\s*data\b/i.test(collapseWs(bLogicRaw)) ? '' : bLogicRaw;
  const gLogic = String(g.logic ?? '').trim();
  const bDesc = String(b.description ?? '').trim();
  const gDesc = String(g.description ?? '').trim();
  if (bLogic && !gLogic) return { reason: 'LOGIC_DROPPED' };
  if (bDesc && !gDesc) return { reason: 'DESCRIPTION_DROPPED' };
  if (String(b.relatedField ?? '').trim() && !String(g.relatedField ?? '').trim()) return { reason: 'RELATED_FIELDS_DROPPED' };
  if (b.textPresent && !g.textPresent) return { reason: 'TEXT_DROPPED' };
  const deferLogicDelta = semanticPair && pair.page === 'ManualReview';
  if (bLogic && gLogic && !deferLogicDelta) {
    const bKind = missingKind(bLogic);
    const gKind = missingKind(gLogic);
    if (bKind && gKind && bKind !== gKind) return { reason: 'NEGATION_CHANGED' };
    const gOps = operatorSet(gLogic);
    const bOps = operatorSet(bLogic);
    const gNums = numberSet(gLogic);
    const bNums = numberSet(bLogic);
    const gCompound = gOps.length > 0 || hasAndOr(gLogic) || gNums.length > 0;
    const bCompound = bOps.length > 0 || hasAndOr(bLogic) || bNums.length > 0;
    if (gKind && !gCompound && bCompound) return { reason: 'CONDITION_SIMPLIFIED_TO_MISSING' };
    if (bOps.length > 0 && gOps.length > 0 && bOps.join(',') !== gOps.join(',')) return { reason: 'OPERATOR_CHANGED' };
    if (bNums.length > 0 && gNums.length > 0 && bNums.join(',') !== gNums.join(',')) return { reason: 'THRESHOLD_CHANGED' };
    if (bOps.length > 0 && gOps.length === 0 && !gKind) return { reason: 'OPERATOR_DROPPED' };
    if (bNums.length > 0 && gNums.length === 0) return { reason: 'THRESHOLD_DROPPED' };
  }
  return null;
}

/** 护栏差异提示（用户裁定新口径）：代码护栏不再直接判 L3，检测到的确定性差异以 guardFlags
 *  随 pair 进提示交模型裁定（同义/更具体/部分等价/实质不同），并写入判定记录留痕。 */
export function guardFlagsOf(pair, reason) {
  const fired = reason ?? codeGuard(pair)?.reason;
  if (!fired) return [];
  const b = pair.baseline ?? {};
  const g = pair.generated ?? {};
  const shown = (v) => (collapseWs(v) || '（空）');
  switch (fired) {
    case 'AMBIGUOUS_TARGET':
      return [`ambiguous-target: 基线=${b.ambiguous ? '是' : '否'}，生成=${g.ambiguous ? '是' : '否'}；目标字段无法归一`];
    case 'RULE_TYPE_MISMATCH':
      return [`ruleType: 基线=${shown(b.ruleType)}，生成=${shown(g.ruleType)}`];
    case 'VISIT_MISMATCH':
      return [`visit: 基线=${shown(canonicalVisit(b.visit, pair.page))}，生成=${shown(canonicalVisit(g.visit, pair.page))}`];
    case 'REQUIRED_MISMATCH':
      return [`required: 基线=${shown(b.required)}，生成=${shown(g.required)}`];
    case 'RELATED_FIELDS_DROPPED':
      return [`relatedField: 基线=${shown(b.relatedField)}，生成=${shown(g.relatedField)}；生成侧关联字段变空`];
    case 'LOGIC_DROPPED':
      return ['logic: 基线有判定逻辑，生成为空'];
    case 'DESCRIPTION_DROPPED':
      return ['description: 基线有描述，生成为空'];
    case 'TEXT_DROPPED':
      return ['text: 基线有原文片段，生成侧缺失'];
    case 'NEGATION_CHANGED':
      return [`negation: 基线=${missingKind(b.logic) ?? '未知'}，生成=${missingKind(g.logic) ?? '未知'}；否定极性改变`];
    case 'CONDITION_SIMPLIFIED_TO_MISSING':
      return [`condition: 基线=${clip(normalizeLogicText(b.logic), 120) || '（空）'}，生成=${clip(normalizeLogicText(g.logic), 120) || '（空）'}；条件疑似简化为缺失检查`];
    case 'OPERATOR_CHANGED':
      return [`operator: 基线=${operatorSet(b.logic).join(',') || '（空）'}，生成=${operatorSet(g.logic).join(',') || '（空）'}；比较运算符改变`];
    case 'OPERATOR_DROPPED':
      return [`operator: 基线=${operatorSet(b.logic).join(',') || '（空）'}，生成为空；比较运算符丢失`];
    case 'THRESHOLD_CHANGED':
      return [`threshold: 基线=${numberSet(b.logic).join(',') || '（空）'}，生成=${numberSet(g.logic).join(',') || '（空）'}；阈值改变`];
    case 'THRESHOLD_DROPPED':
      return [`threshold: 基线=${numberSet(b.logic).join(',') || '（空）'}，生成为空；阈值丢失`];
    default:
      return [`${fired}: 基线与生成存在确定性差异`];
  }
}

/** 组装单侧可展示/可取证记录（原文片段 + 归一实体/谓词）。 */
export function makeSide(rule, raw = {}) {
  const cells = {};
  for (const [k, v] of Object.entries(raw.cells ?? {})) {
    const text = collapseWs(v);
    if (text) cells[collapseWs(k)] = clip(text, 600);
  }
  const text = clip(raw.text ?? Object.values(cells).join('\n'), MAX_SIDE_TEXT);
  return {
    row: rule.row ?? raw.row ?? null,
    id: collapseWs(rule.id ?? raw.id ?? ''),
    ruleType: collapseWs(rule.ruleType ?? raw.ruleType ?? ''),
    visit: collapseWs(rule.visit ?? raw.visit ?? ''),
    required: collapseWs(rule.required ?? raw.required ?? ''),
    textPresent: rule.textPresent ?? raw.textPresent ?? Boolean(String(raw.logic ?? '').trim() || String(raw.description ?? '').trim()),
    ambiguous: Boolean(rule.ambiguous ?? raw.ambiguous ?? false),
    entityKey: String(rule.entityKey ?? raw.entityKey ?? '').slice(0, 16),
    key: String(rule.key ?? raw.key ?? '').slice(0, 16),
    logicKey: rule.logicKey ?? raw.logicKey ?? null,
    form: collapseWs(raw.form ?? ''),
    target: collapseWs(raw.target ?? ''),
    logic: clip(String(raw.logic ?? ''), 1500),
    description: clip(String(raw.description ?? ''), 800),
    relatedField: clip(collapseWs(raw.relatedField ?? ''), 400),
    cells,
    text,
  };
}

export function makeNormalizedEntity(page, baseline, generated) {
  const bLabel = [baseline.form, baseline.target].filter(Boolean).join('::');
  const gLabel = [generated.form, generated.target].filter(Boolean).join('::');
  const label = (bLabel || gLabel).toLowerCase().replace(/\s+/g, '');
  return {
    page,
    label: label || `entity:${String(baseline.entityKey || generated.entityKey || '').slice(0, 12)}`,
    baselineEntityKey: baseline.entityKey || '',
    generatedEntityKey: generated.entityKey || '',
  };
}

export function makePredicate(side) {
  return {
    ruleType: side.ruleType,
    logicKey: side.logicKey,
    logicNormalized: normalizeLogicText(side.logic).slice(0, 800),
  };
}

export function inputHashOfPair(pair) {
  return sha256Hex(stableStringify({
    page: pair.page,
    tier: pair.tier,
    pairingBasis: pair.pairingBasis ?? null,
    guardFlags: pair.guardFlags ?? null,
    baseline: pair.baseline,
    generated: pair.generated,
  }));
}

export function cacheKeyOf({ promptVersion, model, inputHash }) {
  return sha256Hex(stableStringify({ promptVersion, model, inputHash }));
}

/** 构造 pair 对象（把规则与原始行文本绑定）。 */
export function makePair({ page, tier, baselineRule, generatedRule, baselineRaw, generatedRaw, pairingBasis }) {
  const baseline = makeSide(baselineRule, baselineRaw ?? {});
  const generated = makeSide(generatedRule, generatedRaw ?? {});
  const normalizedEntity = makeNormalizedEntity(page, baseline, generated);
  const pairId = sha256Hex([
    page, tier, baseline.row, generated.row, baseline.key, generated.key,
    baseline.logicKey ?? '', generated.logicKey ?? '', baseline.entityKey, generated.entityKey,
  ].join('|')).slice(0, 16);
  const pair = {
    pairId,
    page,
    tier,
    pairingBasis: pairingBasis ?? null,
    normalizedEntity,
    predicate: { baseline: makePredicate(baseline), generated: makePredicate(generated) },
    baseline,
    generated,
  };
  // v4：确定性差异只标注不判级，guardFlags 随提示交模型并计入 inputHash（缓存键随之变化）
  pair.guardFlags = guardFlagsOf(pair);
  pair.inputHash = inputHashOfPair(pair);
  return pair;
}

/** 把 --fixture 输入规整为内部 pair；缺字段显式报错（fail-closed）。 */
export function normalizeFixturePair(raw, index = 0) {
  if (!raw || typeof raw !== 'object') throw new Error(`fixture pair #${index} 非对象`);
  const page = String(raw.page ?? '').trim();
  if (!PAGE_ORDER.includes(page)) throw new Error(`fixture pair #${index} page 非法：${page}`);
  const bRaw = raw.baseline ?? {};
  const gRaw = raw.generated ?? {};
  for (const [name, side] of [['baseline', bRaw], ['generated', gRaw]]) {
    if (!side || typeof side !== 'object') throw new Error(`fixture pair #${index} 缺 ${name}`);
    if (typeof side.row !== 'number') throw new Error(`fixture pair #${index} ${name}.row 必须是数字`);
  }
  const toRule = (side) => ({
    row: side.row,
    id: side.id ?? '',
    key: side.key ?? sha256Hex(stableStringify([side.form ?? '', side.target ?? ''])).slice(0, 16),
    ambiguous: Boolean(side.ambiguous),
    visit: side.visit ?? '',
    required: side.required ?? '',
    textPresent: side.textPresent ?? Boolean(String(side.logic ?? '').trim() || String(side.description ?? '').trim()),
    entityKey: side.entityKey ?? sha256Hex(stableStringify([side.form ?? '', side.target ?? ''])).slice(0, 16),
    logicKey: side.logicKey ?? (String(side.logic ?? '').trim() ? sha256Hex(normalizeLogicText(side.logic)) : null),
    page,
    ruleType: side.ruleType ?? '',
  });
  const pair = makePair({
    page,
    tier: raw.tier ?? 'fixture',
    baselineRule: toRule(bRaw),
    generatedRule: toRule(gRaw),
    baselineRaw: bRaw,
    generatedRaw: gRaw,
  });
  if (raw.pairId) pair.pairId = String(raw.pairId);
  pair.inputHash = inputHashOfPair(pair);
  return pair;
}

export const SYSTEM_PROMPT = `你是 DVP（Data Validation Plan）数据核查规则的语义等价评审员（${PROMPT_VERSION}）。
你只评审“候选规则对”是否语义等价，不改写规则、不补充缺失信息、不猜测。
分工口径：语义等价由你判定；程序只做 L0 精确匹配、结构校验与差异留痕。输入 pair 里的 guardFlags 是程序标注的确定性差异提示，不是结论，必须由你逐条裁定。
判定等级（只能输出以下三种，禁止输出 L0；L0 由程序精确匹配给出）：
- L1 语义等价：触发条件、目标字段、访视、必填属性、类型与质疑条件语义相同；仅措辞/语序/等价写法不同。
- L2 部分等价：核心意图相同，但条件分支、边界、字段范围或触发条件有部分缺失/多余。
- L3 不等价/冲突：逻辑被改变、条件被简化或丢失、阈值/运算符/否定极性改变、类型或页义不符、相关字段丢失，或任何真实退化。
硬性要求：
1) evidence 至少 2 条；L1 必须至少有 1 条 side="baseline" 与 1 条 side="generated" 的证据。quote 只能逐字引用该侧展示出来的某个字段的值（不要带字段名前缀、不要跨字段拼接），不得改写、不得编造；不确定时引用最短的连续片段。程序会对引用做逐字落锚比对：未落锚不否决判定，但会标记 evidenceGrounded=false 留痕，仍应尽力逐字引用。
2) 若 pair 带 guardFlags，必须在 reason 里逐条回应每个差异，说明它是「同义 / 更具体 / 部分等价 / 实质不同」中的哪一种，再据此给出 L1/L2/L3 与置信度；不得忽略或照抄 guardFlags。
3) 任何条件、阈值、运算符、字段范围、类型、页义差异，证据支持时判 L2 或 L3；不得判 L1。
4) pairingBasis 描述候选对如何建立：若含 scope="listing-vs-field" / scopeMismatch=true（ManualReview listing 级 vs 字段级）、typeMatch="alias"/"mismatch"（规则类型名称别名或错置）、visitDiff（访视差异），必须把这些差异作为证据如实判定，不得仅因配对成功就判 L1。
5) 不要输出任何解释性文字，只输出一个 JSON 对象，且每个输入 pairId 恰好出现一次。
严格 Schema：
{"results":[{"pairId":"<输入 pairId>","verdict":"L1|L2|L3","confidence":0.0,"evidence":[{"side":"baseline|generated|both","quote":"原文片段"}],"reason":"简述判定依据"}]}`;

/** toPromptPair 的 context 展示口径：排除这些键的 cell（evidenceBasis 落锚基准与之保持同一视图）。 */
const PROMPT_CONTEXT_EXCLUDED_KEY = /^(logic|discrepancy|report description|condition)/i;

/** context 展示串（key: value 以 " | " 拼接）；模型所见与证据落锚基准保持同一形态。 */
const contextTextOf = (side) => clip(Object.entries(side.cells ?? {})
  .filter(([k]) => !PROMPT_CONTEXT_EXCLUDED_KEY.test(k))
  .map(([k, v]) => `${k}: ${v}`).join(' | '), 1200);

export function toPromptPair(pair) {
  const side = (s) => ({
    row: s.row,
    id: s.id,
    ruleType: s.ruleType,
    visit: s.visit,
    required: s.required,
    target: s.target,
    form: s.form,
    logic: s.logic,
    description: s.description,
    relatedField: s.relatedField,
    context: contextTextOf(s),
  });
  const basis = pair.pairingBasis;
  return {
    pairId: pair.pairId,
    page: pair.page,
    tier: pair.tier,
    pairingBasis: basis ? {
      method: basis.method,
      confidence: basis.confidence,
      scope: basis.scope ?? null,
      scopeMismatch: Boolean(basis.scopeMismatch),
      typeMatch: basis.typeMatch ?? null,
      typeAlias: basis.typeAlias ?? null,
      visitDiff: basis.visitDiff ?? null,
      formOid: basis.formOid ?? null,
      fieldOid: basis.fieldOid ?? null,
      explicitField: basis.explicitField ?? null,
      themeOverlap: basis.themeOverlap ?? null,
    } : null,
    normalizedEntity: pair.normalizedEntity.label,
    guardFlags: pair.guardFlags ?? null,
    baseline: side(pair.baseline),
    generated: side(pair.generated),
  };
}

/** 证据落锚基准：与 toPromptPair 同一模型视图——各展示字段原值 + context 展示串 + 各 context cell 的键/值原值，
 *  逐个归一后返回（空值不参与）；模型引用其中任一连续片段（含 "key: value" 展示形态）均可落锚。 */
export function evidenceBasis(side) {
  const fields = [
    side.id, side.ruleType, side.visit, side.required, side.target, side.form,
    side.logic, side.description, side.relatedField,
  ];
  const cells = Object.entries(side.cells ?? {})
    .filter(([k]) => !PROMPT_CONTEXT_EXCLUDED_KEY.test(k))
    .flatMap(([k, v]) => [k, v]);
  return [...fields, ...cells, contextTextOf(side)]
    .map((value) => normalizeEvidenceText(value)).filter((value) => value.length > 0);
}

export function buildMessages(pairs) {
  const payload = { promptVersion: PROMPT_VERSION, pairs: pairs.map(toPromptPair) };
  return [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: JSON.stringify(payload) },
  ];
}

export const EVIDENCE_QUOTE_RULE = 'quote 必须逐字引用对应侧展示出来的某个字段的值（不要带字段名、不要跨字段拼接），不得改写；不确定时引用最短的连续片段';

/** 单对修复重试消息：在原提示后附上次校验错误要点与证据逐字引用要求，仍只输出同一 schema 的 JSON。 */
export function buildRepairMessages(pair, errorHint) {
  return [
    ...buildMessages([pair]),
    { role: 'user', content: `上一次输出未通过程序校验（错误要点：${clip(String(errorHint ?? ''), 300)}）。请只针对该 pairId 重新输出判定 JSON，${EVIDENCE_QUOTE_RULE}。` },
  ];
}

/** 解析模型 content 为严格 JSON 对象；允许整段 ```json 围栏，其它文本一律非法。 */
export function parseModelContent(content) {
  if (typeof content !== 'string' || !content.trim()) return { ok: false, error: 'EMPTY_CONTENT' };
  let text = content.trim();
  const fence = text.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fence) text = fence[1].trim();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return { ok: false, error: `INVALID_JSON: ${clip(error.message, 120)}` };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray(parsed.results)) {
    return { ok: false, error: 'SCHEMA_MISSING_RESULTS_ARRAY' };
  }
  return { ok: true, parsed };
}

const RESULT_KEYS = ['pairId', 'verdict', 'confidence', 'evidence', 'reason'];
const EVIDENCE_KEYS = ['side', 'quote'];
const SIDES = ['baseline', 'generated', 'both'];

function exactKeys(obj, keys) {
  const own = Object.keys(obj).sort();
  const expected = [...keys].sort();
  return own.length === expected.length && own.every((k, i) => k === expected[i]);
}

/** 校验单条模型判定（严格 schema + 结构校验 + L1 双侧证据条数 + 禁止 L0）。
 *  v4 用户裁定：证据逐字落锚只做软标记——未落锚不拒绝、不否决模型结论，
 *  返回 evidenceGrounded=false 留痕；落锚基准与模型所见展示视图同一形态。 */
export function validateJudgmentForPair(pair, item) {
  const errors = [];
  if (!item || typeof item !== 'object' || Array.isArray(item) || !exactKeys(item, RESULT_KEYS)) {
    return { ok: false, errors: ['SCHEMA_RESULT_KEYS_INVALID'], evidenceGrounded: false };
  }
  if (typeof item.pairId !== 'string' || item.pairId !== pair.pairId) errors.push('PAIR_ID_MISMATCH');
  if (typeof item.verdict !== 'string' || !VERDICTS.includes(item.verdict)) {
    errors.push(item.verdict === 'L0' ? 'L0_FORBIDDEN' : 'VERDICT_INVALID');
  }
  if (typeof item.confidence !== 'number' || !Number.isFinite(item.confidence) || item.confidence < 0 || item.confidence > 1) {
    errors.push('CONFIDENCE_INVALID');
  }
  if (typeof item.reason !== 'string' || collapseWs(item.reason).length < 4) errors.push('REASON_INVALID');
  if (!Array.isArray(item.evidence) || item.evidence.length < 1 || item.evidence.length > 20) {
    errors.push('EVIDENCE_ARRAY_INVALID');
    return { ok: false, errors, evidenceGrounded: false };
  }
  const bBasis = evidenceBasis(pair.baseline);
  const gBasis = evidenceBasis(pair.generated);
  const groundedIn = (basis, quote) => basis.some((text) => text.includes(quote));
  let evidenceGrounded = true;
  item.evidence.forEach((ev, index) => {
    if (!ev || typeof ev !== 'object' || Array.isArray(ev) || !exactKeys(ev, EVIDENCE_KEYS)) {
      errors.push(`EVIDENCE_KEYS_INVALID#${index}`);
      return;
    }
    if (!SIDES.includes(ev.side)) {
      errors.push(`EVIDENCE_SIDE_INVALID#${index}`);
      return;
    }
    const quote = normalizeEvidenceText(ev.quote);
    if (quote.length < 2) {
      errors.push(`EVIDENCE_QUOTE_TOO_SHORT#${index}`);
      return;
    }
    if (ev.side === 'baseline' || ev.side === 'both') {
      if (!groundedIn(bBasis, quote)) evidenceGrounded = false;
    }
    if (ev.side === 'generated' || ev.side === 'both') {
      if (!groundedIn(gBasis, quote)) evidenceGrounded = false;
    }
  });
  if (item.verdict === 'L1' && item.evidence.length < 2) errors.push('L1_REQUIRES_TWO_EVIDENCE');
  return { ok: errors.length === 0, errors, evidenceGrounded: errors.length === 0 ? evidenceGrounded : false };
}

/** 整批严格校验：数量/重复/未知 pairId 或任一条非法 → 整批 fail-closed。 */
export function validateBatchOutput(parsed, requestedPairs) {
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.results)) {
    return { ok: false, errors: ['SCHEMA_MISSING_RESULTS_ARRAY'], judgments: new Map() };
  }
  const byId = new Map(requestedPairs.map((p) => [p.pairId, p]));
  const errors = [];
  const judgments = new Map();
  if (parsed.results.length !== requestedPairs.length) {
    errors.push(`RESULT_COUNT_MISMATCH:${parsed.results.length}!=${requestedPairs.length}`);
  }
  for (const item of parsed.results) {
    const pairId = item && typeof item === 'object' ? item.pairId : undefined;
    if (typeof pairId !== 'string' || !byId.has(pairId)) {
      errors.push(`UNKNOWN_PAIR_ID:${clip(pairId, 40)}`);
      continue;
    }
    if (judgments.has(pairId)) {
      errors.push(`DUPLICATE_PAIR_ID:${pairId}`);
      continue;
    }
    const pair = byId.get(pairId);
    const verdict = validateJudgmentForPair(pair, item);
    if (!verdict.ok) {
      errors.push(`${pairId}:${verdict.errors.join('+')}`);
      continue;
    }
    judgments.set(pairId, { ...item, evidenceGrounded: verdict.evidenceGrounded === true });
  }
  for (const pair of requestedPairs) if (!judgments.has(pair.pairId)) errors.push(`MISSING_PAIR_ID:${pair.pairId}`);
  if (errors.length > 0) return { ok: false, errors, judgments: new Map() };
  return { ok: true, errors: [], judgments };
}

/** 汇总：分页 L0/L1/L2/L3 计数、语义一致率、配对统计、guardFlagged/evidenceUngrounded、
 *  低置信判未判（v4：confidence < minConfidence 不计入 L1/L2/L3，计入 unjudged）、unjudged/deferred。 */
export function summarize({ pages, l0ByPage, items, minConfidence = DEFAULT_MIN_CONFIDENCE, pairingByPage = {} }) {
  const pageSet = pages.map(String);
  const perPage = new Map(pageSet.map((page) => [page, {
    page,
    baselineRules: 0,
    generatedRules: 0,
    l0: 0,
    l1: 0,
    l2: 0,
    l3: 0,
    l3Breakdown: { conflict: 0, missing: 0, extra: 0 },
    unjudged: 0,
    deferred: 0,
    total: 0,
    judged: 0,
    semanticMatchedRate: null,
    unjudgedRate: null,
    lowConfidenceCount: 0,
    guardFlagged: 0,
    evidenceUngrounded: 0,
    pairing: pairingByPage[page] ?? null,
  }]));
  const lowConfidence = [];
  const unjudged = [];
  let deferredTotal = 0;
  const bump = (page, key, n = 1) => { const p = perPage.get(String(page)); if (p) p[key] += n; };
  for (const item of items) {
    const page = String(item.page);
    if (!perPage.has(page)) continue;
    if (Array.isArray(item.guardFlags) && item.guardFlags.length > 0) bump(page, 'guardFlagged');
    if (item.evidenceGrounded === false) bump(page, 'evidenceUngrounded');
    if (item.kind === 'baseline-only') {
      bump(page, 'l3');
      perPage.get(page).l3Breakdown.missing += 1;
      continue;
    }
    if (item.kind === 'generated-only') {
      bump(page, 'l3');
      perPage.get(page).l3Breakdown.extra += 1;
      continue;
    }
    if (item.status === 'unjudged') {
      bump(page, 'unjudged');
      unjudged.push({
        pairId: item.pairId,
        page,
        tier: item.tier,
        baselineRow: item.baselineRow,
        generatedRow: item.generatedRow,
        error: clip(item.error ?? 'UNJUDGED', 300),
      });
      continue;
    }
    if (item.status === 'deferred') {
      bump(page, 'deferred');
      deferredTotal += 1;
      continue;
    }
    if (item.status === 'judged' && typeof item.confidence === 'number' && item.confidence < minConfidence) {
      // v4 用户裁定：低置信判未判——不计入 L1/L2/L3 与 semanticMatchedRate，计入 unjudged/unjudgedRate。
      bump(page, 'unjudged');
      bump(page, 'lowConfidenceCount');
      lowConfidence.push({
        pairId: item.pairId,
        page,
        tier: item.tier,
        verdict: item.verdict,
        confidence: item.confidence,
        reason: 'low_confidence',
        baselineRow: item.baselineRow,
        generatedRow: item.generatedRow,
        normalizedEntity: item.normalizedEntity?.label ?? '',
      });
      unjudged.push({
        pairId: item.pairId,
        page,
        tier: item.tier,
        baselineRow: item.baselineRow,
        generatedRow: item.generatedRow,
        error: `LOW_CONFIDENCE_UNJUDGED: confidence=${item.confidence} < minConfidence=${minConfidence}`,
      });
      continue;
    }
    if (item.verdict === 'L1') bump(page, 'l1');
    else if (item.verdict === 'L2') bump(page, 'l2');
    else {
      bump(page, 'l3');
      perPage.get(page).l3Breakdown.conflict += 1;
    }
  }
  const pageRows = [];
  for (const page of pageSet) {
    const row = perPage.get(page);
    row.l0 = Number.isInteger(l0ByPage?.[page]) ? l0ByPage[page] : 0;
    row.total = row.l0 + row.l1 + row.l2 + row.l3 + row.unjudged + row.deferred;
    row.judged = row.l0 + row.l1 + row.l2 + row.l3;
    row.semanticMatchedRate = row.total > 0 ? round6((row.l0 + row.l1) / row.total) : null;
    row.unjudgedRate = row.total > 0 ? round6(row.unjudged / row.total) : null;
    pageRows.push(row);
  }
  const sum = (key) => pageRows.reduce((acc, row) => acc + row[key], 0);
  const sumBreak = (key) => pageRows.reduce((acc, row) => acc + row.l3Breakdown[key], 0);
  const total = sum('total');
  const overall = {
    l0: sum('l0'),
    l1: sum('l1'),
    l2: sum('l2'),
    l3: sum('l3'),
    l3Breakdown: { conflict: sumBreak('conflict'), missing: sumBreak('missing'), extra: sumBreak('extra') },
    unjudged: sum('unjudged'),
    guardFlagged: sum('guardFlagged'),
    evidenceUngrounded: sum('evidenceUngrounded'),
    deferred: deferredTotal,
    total,
    judged: sum('judged'),
    semanticMatchedRate: total > 0 ? round6((sum('l0') + sum('l1')) / total) : null,
    unjudgedRate: total > 0 ? round6(sum('unjudged') / total) : null,
    failClosed: sum('unjudged') > 0,
  };
  const pairingKeys = [
    'candidatePairs', 'semanticPairs', 'aliasPairs', 'typeMismatchPairs', 'scopeMismatchPairs',
    'noFormMapping', 'noFieldMapping', 'outOfScope', 'themeUnmatched', 'ambiguousMultiplicity',
  ];
  const pairingOverall = Object.fromEntries(pairingKeys.map((k) => [k, pageRows.reduce((acc, row) => acc + (row.pairing?.[k] ?? 0), 0)]));
  overall.pairing = pairingOverall;
  const status = overall.unjudged > 0 ? 'FAIL_CLOSED' : deferredTotal > 0 ? 'INCOMPLETE' : 'COMPLETE';
  return { status, pages: pageRows, overall, lowConfidence, unjudged };
}
