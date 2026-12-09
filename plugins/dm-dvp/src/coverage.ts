/** 锚点驱动的「应写清单」与对账门禁（缺陷 f；口径见 docs/DVP-RULE-COUNTING-SPEC.md）。
 *
 *  评判标准 = 锚点覆盖率，不是绝对条数：生成前先产出应写清单（锚点工件），写簿前对账——
 *  锚漏写（清单有、簿上无）/ 锚外写（簿上有、清单无）/ 漏锚（ALS 消化不足，清单侧看管）三分账；
 *  量级护栏先于逐条对账：写簿条数 vs 锚点数比率低于阈值直接 FAIL，抓「40 条 vs 300 条」式巨差。
 *  T1 统一规则 = 固定模式（pattern）锚点由插件确定性物化成规则 IR（带 anchorRef），不经模型判断。
 *
 *  纪律：锚点内容来自方案/ALS 消化（模型读输入产出结构化工件），插件只做封闭形状校验与机械对账，
 *  不代锚点内容做判断；物化只覆盖声明的固定模式，未声明 pattern 的锚点一律视为需模型编写。 */
import { DvpError } from './parse.js';
import type { CrossFieldRule, DynamicSpec, ManualReviewRule } from './rules.js';

export type CoveragePage = 'EditChecks' | 'FieldEditChecks' | 'ManualReview' | 'Dynamic';
export type AnchorSource = 'ALS' | 'PROTOCOL' | 'FORM_VISIT' | 'UNIVERSAL';

/** T1 固定模式：插件可确定性物化为规则 IR 的统一规则模式。 */
export type UniversalPatternKind = 'MISSING_REQUIRED' | 'DATE_ORDER' | 'FUTURE_DATE' | 'RANGE_NUMERIC';

export interface UniversalPattern {
  kind: UniversalPatternKind;
  /** 目标字段（域.变量 记法）。 */
  field: string;
  /** DATE_ORDER：先后字段对中的另一字段；operator 为其与 field 的比较关系（默认 '<='）。 */
  secondField?: string;
  operator?: string;
  /** RANGE_NUMERIC：闭区间。 */
  min?: number;
  max?: number;
}

export interface CoverageAnchor {
  anchorId: string;
  page: CoveragePage;
  source: AnchorSource;
  /** 锚点出处引用：ALS 检查 id / 方案章节号 / 矩阵格 / 统一规则模式 id。 */
  ref: string;
  title: string;
  /** T1 固定模式声明；缺省 = 需模型编写（T2/T3 空间）。 */
  pattern?: UniversalPattern;
}

export interface CoverageManifest {
  schemaVersion: 1;
  kind: 'dvp-coverage-manifest';
  roundId?: string;
  anchors: CoverageAnchor[];
}

export const COVERAGE_MANIFEST_KIND = 'dvp-coverage-manifest';

const PAGE_SET: ReadonlySet<string> = new Set(['EditChecks', 'FieldEditChecks', 'ManualReview', 'Dynamic']);
const SOURCE_SET: ReadonlySet<string> = new Set(['ALS', 'PROTOCOL', 'FORM_VISIT', 'UNIVERSAL']);
const PATTERN_KIND_SET: ReadonlySet<string> = new Set(['MISSING_REQUIRED', 'DATE_ORDER', 'FUTURE_DATE', 'RANGE_NUMERIC']);
const MANIFEST_KEYS = new Set(['schemaVersion', 'kind', 'roundId', 'anchors']);
const ANCHOR_KEYS = new Set(['anchorId', 'page', 'source', 'ref', 'title', 'pattern']);
const PATTERN_KEYS = new Set(['kind', 'field', 'secondField', 'operator', 'min', 'max']);
const DATE_ORDER_VIOLATION = new Map([
  ['<', '>='], ['<=', '>'], ['>', '<='], ['>=', '<'], ['=', '!='], ['!=', '='],
]);
const MAX_ANCHORS = 5000;

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : value === undefined || value === null ? '' : String(value).trim();
}

function coercePattern(raw: unknown, anchorId: string): UniversalPattern {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new DvpError('COVERAGE_MANIFEST_INVALID', `锚点 ${anchorId} 的 pattern 必须是对象`);
  const rec = raw as Record<string, unknown>;
  for (const k of Object.keys(rec)) if (!PATTERN_KEYS.has(k)) throw new DvpError('COVERAGE_MANIFEST_INVALID', `锚点 ${anchorId}.pattern 未识别键：${k}`);
  const kind = text(rec.kind);
  if (!PATTERN_KIND_SET.has(kind)) throw new DvpError('COVERAGE_MANIFEST_INVALID', `锚点 ${anchorId} pattern.kind 不在固定模式枚举：${kind}`);
  const field = text(rec.field);
  if (!field) throw new DvpError('COVERAGE_MANIFEST_INVALID', `锚点 ${anchorId} pattern.field 必填`);
  const pattern: UniversalPattern = { kind: kind as UniversalPattern['kind'], field };
  if (rec.secondField !== undefined) {
    const secondField = text(rec.secondField);
    if (!secondField) throw new DvpError('COVERAGE_MANIFEST_INVALID', `锚点 ${anchorId} pattern.secondField 非空字符串`);
    pattern.secondField = secondField;
  }
  if (rec.operator !== undefined) {
    const operator = text(rec.operator);
    if (!operator) throw new DvpError('COVERAGE_MANIFEST_INVALID', `锚点 ${anchorId} pattern.operator 非空字符串`);
    pattern.operator = operator;
  }
  for (const bound of ['min', 'max'] as const) {
    if (rec[bound] !== undefined) {
      if (typeof rec[bound] !== 'number' || !Number.isFinite(rec[bound])) throw new DvpError('COVERAGE_MANIFEST_INVALID', `锚点 ${anchorId} pattern.${bound} 必须是数字`);
      pattern[bound] = rec[bound] as number;
    }
  }
  if (kind === 'DATE_ORDER' && !pattern.secondField) throw new DvpError('COVERAGE_MANIFEST_INVALID', `锚点 ${anchorId} DATE_ORDER 需要 secondField`);
  if (kind === 'DATE_ORDER' && pattern.operator && !DATE_ORDER_VIOLATION.has(pattern.operator))
    throw new DvpError('COVERAGE_MANIFEST_INVALID', `锚点 ${anchorId} DATE_ORDER 比较符无效`);
  if (kind === 'RANGE_NUMERIC' && pattern.min === undefined && pattern.max === undefined) throw new DvpError('COVERAGE_MANIFEST_INVALID', `锚点 ${anchorId} RANGE_NUMERIC 需要 min/max`);
  if (kind === 'RANGE_NUMERIC' && pattern.min !== undefined && pattern.max !== undefined && pattern.min > pattern.max)
    throw new DvpError('COVERAGE_MANIFEST_INVALID', `锚点 ${anchorId} RANGE_NUMERIC 的 min 大于 max`);
  return pattern;
}

/** 封闭形状解析应写清单：未知键硬拒（锚点工件是门禁依据，宽容归一会掩盖锚点缺口）。 */
export function parseCoverageManifest(raw: unknown): CoverageManifest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new DvpError('COVERAGE_MANIFEST_INVALID', '清单必须是对象');
  const rec = raw as Record<string, unknown>;
  for (const k of Object.keys(rec)) if (!MANIFEST_KEYS.has(k)) throw new DvpError('COVERAGE_MANIFEST_INVALID', `清单未识别键：${k}`);
  if (rec.schemaVersion !== 1) throw new DvpError('COVERAGE_MANIFEST_INVALID', `schemaVersion 必须 1（收到 ${String(rec.schemaVersion)}）`);
  if (rec.kind !== COVERAGE_MANIFEST_KIND) throw new DvpError('COVERAGE_MANIFEST_INVALID', `kind 必须 ${COVERAGE_MANIFEST_KIND}`);
  if (!Array.isArray(rec.anchors) || rec.anchors.length === 0) throw new DvpError('COVERAGE_MANIFEST_INVALID', 'anchors 必须是非空数组');
  if (rec.anchors.length > MAX_ANCHORS) throw new DvpError('COVERAGE_MANIFEST_INVALID', `锚点数超上限 ${MAX_ANCHORS}`);
  const seen = new Set<string>();
  const anchors = rec.anchors.map((item, i) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new DvpError('COVERAGE_MANIFEST_INVALID', `anchors[${i}] 必须是对象`);
    const a = item as Record<string, unknown>;
    for (const k of Object.keys(a)) if (!ANCHOR_KEYS.has(k)) throw new DvpError('COVERAGE_MANIFEST_INVALID', `anchors[${i}] 未识别键：${k}`);
    const anchorId = text(a.anchorId);
    if (!anchorId) throw new DvpError('COVERAGE_MANIFEST_INVALID', `anchors[${i}] anchorId 必填`);
    if (seen.has(anchorId)) throw new DvpError('COVERAGE_MANIFEST_INVALID', `anchorId 重复：${anchorId}`);
    seen.add(anchorId);
    const page = text(a.page);
    if (!PAGE_SET.has(page)) throw new DvpError('COVERAGE_MANIFEST_INVALID', `锚点 ${anchorId} page 不在枚举：${page}`);
    const source = text(a.source);
    if (!SOURCE_SET.has(source)) throw new DvpError('COVERAGE_MANIFEST_INVALID', `锚点 ${anchorId} source 不在枚举：${source}`);
    const ref = text(a.ref);
    if (!ref) throw new DvpError('COVERAGE_MANIFEST_INVALID', `锚点 ${anchorId} ref 必填`);
    const title = text(a.title);
    if (!title) throw new DvpError('COVERAGE_MANIFEST_INVALID', `锚点 ${anchorId} title 必填`);
    if (a.pattern !== undefined && page !== 'EditChecks')
      throw new DvpError('COVERAGE_MANIFEST_INVALID', `锚点 ${anchorId} 的 T1 固定模式只生成 EditChecks`);
    return {
      anchorId,
      page: page as CoveragePage,
      source: source as AnchorSource,
      ref,
      title,
      ...(a.pattern !== undefined ? { pattern: coercePattern(a.pattern, anchorId) } : {}),
    };
  });
  return {
    schemaVersion: 1,
    kind: COVERAGE_MANIFEST_KIND,
    ...(text(rec.roundId) ? { roundId: text(rec.roundId) } : {}),
    anchors,
  };
}

/** 对账输入：每页的已写规则（id + anchorRef）。锚点匹配规则两条路：规则 anchorRef=锚点 anchorId，
 *  或规则 id=锚点 ref（显式编号对齐）。 */
export interface PageRules {
  EditChecks?: Array<{ id: string; anchorRef?: string }>;
  FieldEditChecks?: Array<{ id: string; anchorRef?: string }>;
  ManualReview?: Array<{ id: string; anchorRef?: string }>;
  Dynamic?: Array<{ id: string; anchorRef?: string }>;
}

export interface ReconcileRow {
  page: CoveragePage;
  anchors: number;
  written: number;
  matched: number;
  /** 锚漏写：清单有、簿上无（执行缺陷）。 */
  anchorMissing: string[];
  /** 锚外写：簿上有、清单无对应锚点（过度生成/编造，需说明来源或剔除）。 */
  uncovered: string[];
  ratio: number | null;
  guardrail: 'PASS' | 'FAIL' | 'NA';
}

export interface ReconcileResult {
  rows: ReconcileRow[];
  guardrailFail: boolean;
  totals: { anchors: number; written: number; matched: number; anchorMissing: number; uncovered: number; materialized: number };
  notices: string[];
}

/** 从写簿各区 IR 抽取对账规则行（id + anchorRef）。 */
export function pageRulesFromSections(sections: {
  crossField?: CrossFieldRule[];
  fieldLevel?: Array<{ fieldOid: string; anchorRef?: string }>;
  manualReview?: ManualReviewRule[];
  manualReviewProgramming?: ManualReviewRule[];
  dynamic?: DynamicSpec[];
}): PageRules {
  return {
    EditChecks: (sections.crossField ?? []).map((r) => ({ id: r.id, ...(r.anchorRef !== undefined ? { anchorRef: r.anchorRef } : {}) })),
    // 字段级页没有业务 id：以 fieldOid 作对账标识（ALS 字段天然唯一）。
    FieldEditChecks: (sections.fieldLevel ?? []).map((s) => ({ id: s.fieldOid, ...(s.anchorRef !== undefined ? { anchorRef: s.anchorRef } : {}) })),
    ManualReview: [...(sections.manualReview ?? []), ...(sections.manualReviewProgramming ?? [])].map((r) => ({ id: r.id, ...(r.anchorRef !== undefined ? { anchorRef: r.anchorRef } : {}) })),
    Dynamic: (sections.dynamic ?? []).map((r) => ({ id: r.id, ...(r.anchorRef !== undefined ? { anchorRef: r.anchorRef } : {}) })),
  };
}

/** 锚点对账 + 量级护栏（先护栏后逐条）。ratio=written/anchors；anchors=0 的页 NA 不对账。 */
export function reconcileCoverage(manifest: CoverageManifest, rules: PageRules, options: { guardrailRatio?: number } = {}): ReconcileResult {
  const guardrailRatio = options.guardrailRatio ?? 0.5;
  const notices: string[] = [];
  const pages: CoveragePage[] = ['EditChecks', 'FieldEditChecks', 'ManualReview', 'Dynamic'];
  const rows: ReconcileRow[] = pages.map((page) => {
    const anchors = manifest.anchors.filter((a) => a.page === page);
    const written = rules[page] ?? [];
    if (anchors.length === 0) {
      if (written.length > 0) {
        notices.push(`COVERAGE_NO_ANCHORS:${page}（清单未声明该页锚点，本页 ${written.length} 行未参与对账——确认是有意不锚定，还是 ALS 消化漏锚）`);
      }
      return { page, anchors: 0, written: written.length, matched: 0, anchorMissing: [], uncovered: [], ratio: null, guardrail: 'NA' };
    }
    const anchorIds = new Set(anchors.map((a) => a.anchorId));
    const refs = new Set(anchors.map((a) => a.ref));
    const matchedRules = new Set<string>();
    const anchorMissing: string[] = [];
    for (const anchor of anchors) {
      const hit = written.some((r) => (r.anchorRef !== undefined && r.anchorRef === anchor.anchorId) || r.id === anchor.ref);
      if (hit) matchedRules.add(anchor.anchorId);
      else anchorMissing.push(anchor.anchorId);
    }
    const uncovered = written.filter((r) => {
      if (r.anchorRef !== undefined && anchorIds.has(r.anchorRef)) return false;
      return !refs.has(r.id);
    }).map((r) => r.id);
    const ratio = written.length / anchors.length;
    return {
      page,
      anchors: anchors.length,
      written: written.length,
      matched: matchedRules.size,
      anchorMissing,
      uncovered,
      ratio,
      guardrail: ratio < guardrailRatio ? 'FAIL' : 'PASS',
    };
  });
  const guardrailFail = rows.some((r) => r.guardrail === 'FAIL');
  const totals = {
    anchors: rows.reduce((s, r) => s + r.anchors, 0),
    written: rows.reduce((s, r) => s + r.written, 0),
    matched: rows.reduce((s, r) => s + r.matched, 0),
    anchorMissing: rows.reduce((s, r) => s + r.anchorMissing.length, 0),
    uncovered: rows.reduce((s, r) => s + r.uncovered.length, 0),
    materialized: manifest.anchors.filter((a) => a.pattern !== undefined).length,
  };
  return { rows, guardrailFail, totals, notices };
}

/** T1 物化：pattern 锚点 → 确定性规则 IR（fire-when 方言 Logic，带 anchorRef）。
 *  只物化声明了固定模式的锚点；未声明 pattern 的锚点一律留在 unmaterialized（模型编写空间）。 */
export function materializeUniversalRules(manifest: CoverageManifest): {
  rules: Array<CrossFieldRule & { anchorRef: string }>;
  unmaterialized: string[];
} {
  const rules: Array<CrossFieldRule & { anchorRef: string }> = [];
  const unmaterialized: string[] = [];
  for (const anchor of manifest.anchors) {
    if (!anchor.pattern) {
      unmaterialized.push(anchor.anchorId);
      continue;
    }
    const p = anchor.pattern;
    let logic = '';
    let queryType: CrossFieldRule['queryType'] = 'Custom';
    let discrepancy = '';
    switch (p.kind) {
      case 'MISSING_REQUIRED':
        logic = `${p.field} is missing`;
        queryType = 'Missing';
        discrepancy = `${p.field} 为必填项但缺失，请核查`;
        break;
      case 'DATE_ORDER': {
        const violation = DATE_ORDER_VIOLATION.get(p.operator ?? '<=');
        if (!violation) throw new DvpError('COVERAGE_MANIFEST_INVALID', `锚点 ${anchor.anchorId} DATE_ORDER 比较符无效`);
        logic = `${p.field} ${violation} ${p.secondField}`;
        queryType = 'Date';
        discrepancy = `${p.field} 与 ${p.secondField} 日期先后不符合要求，请核查`;
        break;
      }
      case 'FUTURE_DATE':
        logic = `${p.field} > TODAY()`;
        queryType = 'Range';
        discrepancy = `${p.field} 晚于当前日期，请核查`;
        break;
      case 'RANGE_NUMERIC': {
        const parts: string[] = [];
        if (p.min !== undefined) parts.push(`${p.field} < ${p.min}`);
        if (p.max !== undefined) parts.push(`${p.field} > ${p.max}`);
        logic = parts.join(' OR ');
        queryType = 'Range';
        discrepancy = `${p.field} 超出合理区间 [${p.min ?? '-∞'}, ${p.max ?? '+∞'}]，请核查`;
        break;
      }
    }
    rules.push({
      id: `U-${anchor.anchorId}`,
      changeMark: { action: 'Add', version: '1.0' },
      visits: '',
      formName: '',
      targetField: p.field,
      relatedFields: p.secondField !== undefined ? [p.secondField] : [],
      queryType,
      discrepancyText: discrepancy,
      logic,
      anchorRef: anchor.anchorId,
      issues: ['UNIVERSAL_TEMPLATE:在并入正式规则前需按项目补齐 formName/visits/差异文本口径'],
    });
  }
  return { rules, unmaterialized };
}
