/** 测试用例候选生成：正例（应触发）/反例（不应触发）/恰边界（边界期望写进 rationale）。
 *  推导只依据规则 IR 的结构化逻辑；解析不出的逻辑降级 unresolved，不硬造用例。
 *  纪律：产物全部是候选（CANDIDATE）——从未在任何 EDC 或 UAT 环境执行，不构成验证证据。 */
import { parseLogic, collectComparisons, operandText, type Comparison } from './firewhen.js';
import { parseDateWindow, type DateWindowSpec } from './date-window.js';
import { parseTemporal, type TemporalSpec } from './time-window.js';
import type { CrossFieldRule } from './rules.js';

export interface CaseAssignment { field: string; value: string; }
export interface CaseCandidate {
  ruleId: string;
  kind: 'positive' | 'negative' | 'boundary' | 'unresolved';
  caseName: string;
  assignments: CaseAssignment[];
  rationale: string;
  confidence: 'structural' | 'heuristic';
  note?: string;
}
export interface CaseReport {
  ruleId: string; queryType: string;
  logicStatus: 'structured' | 'freeform' | 'absent';
  candidates: CaseCandidate[];
}
export interface CaseResult {
  reports: CaseReport[];
  totals: { rules: number; candidates: number; unresolved: number };
  notices: string[];
}

const NOTICES = [
  '全部用例为候选（CANDIDATE）：从未在任何 EDC 或 UAT 环境执行，不构成验证证据；UAT 用例由项目团队在 Manual Review for Programming 行内留档执行。',
  '复合 AND/OR/NOT 逻辑不会拆成单比较候选；无法证明整规则期望时返回 unresolved。',
  '取值占位（VALUE_A/RULE_SPECIFIC 等）需按项目数据规范替换为真实合规值。',
];

function below(n: number): string { return Number.isInteger(n) ? String(n - 1) : String(Number((n - 0.1).toFixed(6))); }
function above(n: number): string { return Number.isInteger(n) ? String(n + 1) : String(Number((n + 0.1).toFixed(6))); }

function comparisonCases(comp: Comparison, ruleId: string): CaseCandidate[] {
  // 函数操作数（如 DateDiffDays(...)）保留完整调用文本作字段名；其余非字段左值维持 '(表达式)' 占位。
  const fieldName = comp.left.kind === 'field' ? comp.left.text : comp.left.kind === 'function' ? operandText(comp.left) : '(表达式)';
  const mk = (kind: CaseCandidate['kind'], caseName: string, assignments: CaseAssignment[], rationale: string, note?: string): CaseCandidate =>
    ({ ruleId, kind, caseName, assignments, rationale, confidence: 'structural', ...(note ? { note } : {}) });

  // 缺失语义：is missing / is not missing / not null。
  if (comp.right?.kind === 'null') {
    if (comp.op === '=') {
      return [
        mk('positive', 'FIELD_MISSING_TRIGGER', [{ field: fieldName, value: '(留空)' }], `${fieldName} 缺失时规则应触发。`),
        mk('negative', 'FIELD_POPULATED_NO_TRIGGER', [{ field: fieldName, value: '(填写任意合规值)' }], `${fieldName} 有值时不应触发。`),
      ];
    }
    if (comp.op === '!=') {
      return [
        mk('positive', 'FIELD_POPULATED_TRIGGER', [{ field: fieldName, value: '(填写任意合规值)' }], `${fieldName} 有值时规则应触发。`),
        mk('negative', 'FIELD_MISSING_NO_TRIGGER', [{ field: fieldName, value: '(留空)' }], `${fieldName} 缺失时不应触发。`),
      ];
    }
  }
  if (!comp.right) {
    return [mk('unresolved', 'NO_RIGHT_OPERAND', [{ field: fieldName, value: 'RULE_SPECIFIC' }], '比较缺少右操作数，无法推导取值。')];
  }
  switch (comp.right.kind) {
    case 'number': {
      const n = Number(comp.right.text);
      const low = below(n), high = above(n);
      switch (comp.op) {
        case '>':
          return [
            mk('positive', 'ABOVE_THRESHOLD_TRIGGER', [{ field: fieldName, value: high }], `${fieldName} 大于 ${n} 时应触发。`, 'PER_COMPARISON'),
            mk('boundary', 'AT_BOUNDARY_NO_TRIGGER', [{ field: fieldName, value: String(n) }], `等于 ${n} 时严格大于（>）不应触发——恰边界。`, 'PER_COMPARISON'),
            mk('negative', 'BELOW_THRESHOLD_NO_TRIGGER', [{ field: fieldName, value: low }], `${fieldName} 小于 ${n} 时不应触发。`, 'PER_COMPARISON'),
          ];
        case '>=':
          return [
            mk('boundary', 'AT_THRESHOLD_TRIGGER', [{ field: fieldName, value: String(n) }], `等于 ${n} 时应触发——含边界比较，边界值本身就是正例。`, 'PER_COMPARISON'),
            mk('negative', 'BELOW_THRESHOLD_NO_TRIGGER', [{ field: fieldName, value: low }], `${fieldName} 低于 ${n} 时不应触发。`, 'PER_COMPARISON'),
          ];
        case '<':
          return [
            mk('positive', 'BELOW_THRESHOLD_TRIGGER', [{ field: fieldName, value: low }], `${fieldName} 小于 ${n} 时应触发。`, 'PER_COMPARISON'),
            mk('boundary', 'AT_BOUNDARY_NO_TRIGGER', [{ field: fieldName, value: String(n) }], `等于 ${n} 时严格小于（<）不应触发——恰边界。`, 'PER_COMPARISON'),
            mk('negative', 'ABOVE_THRESHOLD_NO_TRIGGER', [{ field: fieldName, value: high }], `${fieldName} 大于 ${n} 时不应触发。`, 'PER_COMPARISON'),
          ];
        case '<=':
          return [
            mk('boundary', 'AT_THRESHOLD_TRIGGER', [{ field: fieldName, value: String(n) }], `等于 ${n} 时应触发——含边界比较。`, 'PER_COMPARISON'),
            mk('negative', 'ABOVE_THRESHOLD_NO_TRIGGER', [{ field: fieldName, value: high }], `${fieldName} 高于 ${n} 时不应触发。`, 'PER_COMPARISON'),
          ];
        case '=':
          return [
            mk('positive', 'EQUAL_TRIGGER', [{ field: fieldName, value: String(n) }], `${fieldName} 等于 ${n} 时应触发。`, 'PER_COMPARISON'),
            mk('negative', 'DIFFERENT_NO_TRIGGER', [{ field: fieldName, value: above(n) }], `${fieldName} 不等于 ${n} 时不应触发。`, 'PER_COMPARISON'),
          ];
        case '!=':
          return [
            mk('positive', 'DIFFERENT_TRIGGER', [{ field: fieldName, value: above(n) }], `${fieldName} 不等于 ${n} 时应触发。`, 'PER_COMPARISON'),
            mk('negative', 'EQUAL_NO_TRIGGER', [{ field: fieldName, value: String(n) }], `${fieldName} 等于 ${n} 时不应触发。`, 'PER_COMPARISON'),
          ];
        default:
          return [mk('unresolved', 'UNKNOWN_OPERATOR', [{ field: fieldName, value: 'RULE_SPECIFIC' }], `无法识别的比较符 ${comp.op}。`)];
      }
    }
    case 'string': {
      const s = comp.right.text;
      if (comp.op === '=') {
        return [
          mk('positive', 'MATCH_TRIGGER', [{ field: fieldName, value: s }], `${fieldName} 等于该值时应触发。`, 'PER_COMPARISON'),
          mk('negative', 'MISMATCH_NO_TRIGGER', [{ field: fieldName, value: 'ALT_VALUE' }], `${fieldName} 为不同值时不应触发。`, 'PER_COMPARISON'),
        ];
      }
      if (comp.op === '!=') {
        return [
          mk('positive', 'MISMATCH_TRIGGER', [{ field: fieldName, value: 'ALT_VALUE' }], `${fieldName} 为不同值时应触发。`, 'PER_COMPARISON'),
          mk('negative', 'MATCH_NO_TRIGGER', [{ field: fieldName, value: s }], `${fieldName} 等于该值时不应触发。`, 'PER_COMPARISON'),
        ];
      }
      return [mk('unresolved', 'STRING_WITH_ORDER_OPERATOR', [{ field: fieldName, value: 'RULE_SPECIFIC' }], `字符串参与 ${comp.op} 比较，取值与期望需按项目编码列表人工判定。`)];
    }
    case 'field':
      return [mk('unresolved', 'FIELD_PAIR_NEEDS_PROJECT_DATA',
        [{ field: fieldName, value: 'VALUE_A' }, { field: comp.right.text, value: 'VALUE_B' }],
        '字段间比较（如日期先后）需按项目数据规范取具体值，结构已识别、取值待项目数据。', 'PER_COMPARISON · 结构化推导')];
    case 'boolean': {
      const b = comp.right.text;
      const opposite = b === 'true' ? 'false' : 'true';
      if (comp.op === '=') {
        return [
          mk('positive', 'BOOLEAN_MATCH_TRIGGER', [{ field: fieldName, value: b }], `${fieldName} 为 ${b} 时应触发。`, 'PER_COMPARISON'),
          mk('negative', 'BOOLEAN_MISMATCH_NO_TRIGGER', [{ field: fieldName, value: opposite }], `${fieldName} 为 ${opposite} 时不应触发。`, 'PER_COMPARISON'),
        ];
      }
      if (comp.op === '!=') {
        return [
          mk('positive', 'BOOLEAN_MISMATCH_TRIGGER', [{ field: fieldName, value: opposite }], `${fieldName} 为 ${opposite} 时应触发。`, 'PER_COMPARISON'),
          mk('negative', 'BOOLEAN_MATCH_NO_TRIGGER', [{ field: fieldName, value: b }], `${fieldName} 为 ${b} 时不应触发。`, 'PER_COMPARISON'),
        ];
      }
      return [mk('unresolved', 'BOOLEAN_WITH_ORDER_OPERATOR', [{ field: fieldName, value: 'RULE_SPECIFIC' }], `布尔量参与 ${comp.op} 比较，需人工判定。`)];
    }
    default:
      return [mk('unresolved', 'UNSUPPORTED_OPERAND', [{ field: fieldName, value: 'RULE_SPECIFIC' }], '右操作数类型不支持自动取值。')];
  }
}

/** 日期窗口整规则用例：规则触发 = 两守卫非空 AND 差越界（<下界 或 >上界，开闭由 spec 表达）。
 *  取值用 BASE 占位（任一完整合规基准日期），日差显式写进取值文本——窗口数值来自规则逻辑本身，
 *  本模块不含项目常量；非完整日期不当完整日期（守卫缺失/残缺 → 不触发）。 */
function dateWindowCases(spec: DateWindowSpec, ruleId: string): CaseCandidate[] {
  const mk = (kind: CaseCandidate['kind'], caseName: string, assignments: CaseAssignment[], rationale: string, note?: string): CaseCandidate =>
    ({ ruleId, kind, caseName, assignments, rationale, confidence: 'structural', ...(note ? { note } : {}) });
  const diff = (days: number): CaseAssignment[] => [
    { field: spec.start, value: '(BASE=任一完整合规日期)' },
    { field: spec.end, value: `(BASE${days >= 0 ? '+' : ''}${days}日，完整合规日期)` },
  ];
  const cases: CaseCandidate[] = [
    mk('negative', 'WINDOW_GUARD_MISSING_NO_TRIGGER',
      [{ field: spec.start, value: '(留空)' }, { field: spec.end, value: '(填写完整合规日期)' }],
      `${spec.start} 缺失时差值未定义（非完整日期不当完整日期），不应触发。`, 'WHOLE_RULE'),
    mk(spec.minInclusive ? 'boundary' : 'positive', 'WINDOW_LOWER_BOUND', diff(spec.min),
      `差=${spec.min}${spec.minInclusive ? '，含下界，不应触发' : '，不含下界，应触发'}。`, 'WHOLE_RULE'),
    mk('positive', 'WINDOW_BELOW_LOWER', diff(spec.min - 1),
      `差=${spec.min - 1} 低于下界，应触发。`, 'WHOLE_RULE'),
    mk(spec.maxInclusive ? 'boundary' : 'positive', 'WINDOW_UPPER_BOUND', diff(spec.max),
      `差=${spec.max}${spec.maxInclusive ? '，含上界，不应触发' : '，不含上界，应触发'}。`, 'WHOLE_RULE'),
    mk('positive', 'WINDOW_ABOVE_UPPER', diff(spec.max + 1),
      `差=${spec.max + 1} 高于上界，应触发。`, 'WHOLE_RULE'),
  ];
  if (spec.max - spec.min >= 2) {
    cases.push(mk('negative', 'WINDOW_INTERIOR_NO_TRIGGER', diff(spec.min + 1),
      `差=${spec.min + 1} 位于窗内，不应触发。`, 'WHOLE_RULE'));
  }
  return cases;
}

/** 时间规则整规则用例（r10-C）：每字段一守卫、逐字段缺一负例；order/unequal 相对关系；分钟差窗外触发、
 *  时刻窗（clockRange）守卫 AND 窗内触发；部分日期/时刻只出待核不推断；全部候选不构成执行证据。
 *  clockRange 值域 [0,1440]（1440=24:00 端点），窗外负例不越值域机械 +1（无 24:01 时刻可取）。 */
function temporalCases(spec: TemporalSpec, ruleId: string): CaseCandidate[] {
  const mk = (kind: CaseCandidate['kind'], caseName: string, assignments: CaseAssignment[], rationale: string, note?: string): CaseCandidate =>
    ({ ruleId, kind, caseName, assignments, rationale, confidence: 'structural', ...(note ? { note } : {}) });
  const involved = spec.kind === 'clockRange' ? [spec.field]
    : spec.kind === 'minuteOrder' || spec.kind === 'minuteWindow' ? [...spec.fields]
      : [spec.left, spec.right];
  const cases: CaseCandidate[] = involved.map((field) => mk('negative', 'TEMPORAL_GUARD_MISSING_NO_TRIGGER',
    involved.map((f) => ({ field: f, value: f === field ? '(留空)' : '(填写完整合规值)' })),
    `${field} 缺失时差值/时刻未定义（非完整日期时间不当完整值），不应触发。`, 'WHOLE_RULE'));
  if (spec.kind === 'order' || spec.kind === 'unequal') {
    const pair = (leftValue: string, rightValue: string): CaseAssignment[] => [
      { field: spec.left, value: leftValue }, { field: spec.right, value: rightValue },
    ];
    const base = '(BASE=任一完整合规日期)';
    if (spec.kind === 'order') {
      const later = spec.op === '<' ? '(BASE+1日，完整合规日期)' : '(BASE-1日，完整合规日期)';
      const earlier = spec.op === '<' ? '(BASE-1日，完整合规日期)' : '(BASE+1日，完整合规日期)';
      cases.push(
        mk('positive', 'TEMPORAL_ORDER_TRIGGER', pair(base, later), `${spec.left} ${spec.op === '<' ? '早于' : '晚于'} ${spec.right} 时应触发。`),
        mk('negative', 'TEMPORAL_ORDER_NO_TRIGGER', pair(base, earlier), `${spec.left} ${spec.op === '<' ? '晚于' : '早于'} ${spec.right} 时不应触发。`),
        mk('boundary', 'TEMPORAL_ORDER_SAME_VALUE', pair(base, base), `两字段同值不满足严格 ${spec.op}，恰边界不触发。`),
      );
    } else {
      cases.push(
        mk('positive', 'TEMPORAL_UNEQUAL_TRIGGER', pair(base, '(BASE+1日，完整合规日期)'), `${spec.left} 与 ${spec.right} 取值不一致应触发。`),
        mk('negative', 'TEMPORAL_UNEQUAL_NO_TRIGGER', pair(base, base), `${spec.left} 与 ${spec.right} 取值一致不应触发。`),
      );
    }
  } else if (spec.kind === 'minuteOrder' || spec.kind === 'minuteWindow') {
    const minuteAssignments = (delta: number): CaseAssignment[] => [
      { field: spec.fields[0], value: '(任一完整合规结束日)' },
      { field: spec.fields[1], value: `(结束时刻，使结束-锚=${delta}分钟；跨午夜按日期进位)` },
      { field: spec.fields[2], value: '(锚日=任一完整合规日期)' },
      { field: spec.fields[3], value: '(锚时=任一合规时刻)' },
    ];
    if (spec.kind === 'minuteOrder') {
      const step = spec.op === '<' ? -1 : 1;
      cases.push(
        mk('positive', 'TEMPORAL_MINUTE_ORDER_TRIGGER', minuteAssignments(step), `分钟差=${step} ${spec.op} 0，应触发。`),
        mk('negative', 'TEMPORAL_MINUTE_ORDER_NO_TRIGGER', minuteAssignments(-step), `分钟差=${-step} 不满足 ${spec.op} 0，不应触发。`),
        mk('boundary', 'TEMPORAL_MINUTE_ORDER_AT_ZERO', minuteAssignments(0), `分钟差=0 不满足严格 ${spec.op} 0，恰边界不触发。`),
      );
    } else {
      cases.push(
        mk(spec.minInclusive ? 'boundary' : 'positive', 'TEMPORAL_MINUTE_WINDOW_LOWER_BOUND', minuteAssignments(spec.min),
          `差=${spec.min}${spec.minInclusive ? '，恰含下界，窗内不应触发' : '，不含下界，应触发'}。`),
        mk('positive', 'TEMPORAL_MINUTE_WINDOW_BELOW_LOWER', minuteAssignments(spec.min - 1), `差=${spec.min - 1} 低于下界，应触发。`),
        mk(spec.maxInclusive ? 'boundary' : 'positive', 'TEMPORAL_MINUTE_WINDOW_UPPER_BOUND', minuteAssignments(spec.max),
          `差=${spec.max}${spec.maxInclusive ? '，恰含上界，窗内不应触发' : '，不含上界，应触发'}。`),
        mk('positive', 'TEMPORAL_MINUTE_WINDOW_ABOVE_UPPER', minuteAssignments(spec.max + 1), `差=${spec.max + 1} 高于上界，应触发。`),
      );
      if (spec.max - spec.min >= 2) {
        cases.push(mk('negative', 'TEMPORAL_MINUTE_WINDOW_INTERIOR', minuteAssignments(spec.min + 1),
          `差=${spec.min + 1} 位于窗内，不应触发。`, 'CROSS_MIDNIGHT'));
      }
    }
  } else {
    const at = (value: number): CaseAssignment[] => [{ field: spec.field, value: `(任一合规日期，时刻分钟数=${value}${value === 1440 ? '，=24:00 端点' : ''})` }];
    cases.push(
      mk('positive', 'TEMPORAL_CLOCK_RANGE_INSIDE_TRIGGER', at(spec.min + 1 <= spec.max ? spec.min + 1 : spec.min),
        `时刻分钟数落入 [${spec.min}, ${spec.max}] 窗内，应触发（守卫 AND 窗内触发）。`),
      spec.minInclusive
        ? mk('boundary', 'TEMPORAL_CLOCK_RANGE_LOWER_BOUND', at(spec.min), `时刻=${spec.min} 恰含下界，应触发。`)
        : mk('negative', 'TEMPORAL_CLOCK_RANGE_EXCLUDED_LOWER', at(spec.min), `时刻=${spec.min} 不含下界，不应触发。`),
      spec.maxInclusive
        ? mk('boundary', 'TEMPORAL_CLOCK_RANGE_UPPER_BOUND', at(spec.max), `时刻=${spec.max}${spec.max === 1440 ? '，=24:00 端点' : ''} 恰含上界，应触发。`)
        : mk('negative', 'TEMPORAL_CLOCK_RANGE_EXCLUDED_UPPER', at(spec.max), `时刻=${spec.max} 不含上界，不应触发。`),
    );
    if (spec.min > 0) cases.push(mk('negative', 'TEMPORAL_CLOCK_RANGE_BELOW', at(spec.min - 1), `时刻=${spec.min - 1}（${spec.min}-1）低于下界，不应触发。`));
    // 上界越域负例只在安全值域内生成：max=1440 时不生成 1441（24:00 为端点，无 24:01 时刻可机械 +1）。
    if (spec.max < 1440) cases.push(mk('negative', 'TEMPORAL_CLOCK_RANGE_ABOVE', at(spec.max + 1), `时刻=${spec.max + 1} 高于上界，不应触发。`));
  }
  cases.push(mk('unresolved', 'TEMPORAL_PARTIAL_DATE_REVIEW',
    involved.map((field) => ({ field, value: '(部分日期/时刻，待项目核查)' })),
    '涉及字段为部分日期/时刻时触发语义不可结构推断（fail-closed PARTIAL_DATE），只出待核候选，不推断正反例。', 'PARTIAL_DATE'));
  return cases;
}

export function suggestCases(rules: CrossFieldRule[]): CaseResult {
  const reports: CaseReport[] = rules.map((rule) => {
    const ruleId = rule.id || '(no id)';
    const queryType = String(rule.queryType || 'UNSPECIFIED');
    const parsed = rule.logicParse && rule.logicParse.ast ? rule.logicParse : rule.logic ? parseLogic(rule.logic) : undefined;
    if (!rule.logic || !parsed) {
      return {
        ruleId, queryType, logicStatus: 'absent',
        candidates: [{
          ruleId, kind: 'unresolved', caseName: 'NO_LOGIC_PROVIDED', assignments: [],
          rationale: '规则没有 Logic 内容，无法推导用例；需 DM 依据报告描述人工设计。',
          confidence: 'heuristic',
        }],
      };
    }
    if (parsed.status !== 'structured' || !parsed.ast) {
      return {
        ruleId, queryType, logicStatus: 'freeform',
        candidates: [{
          ruleId, kind: 'unresolved', caseName: 'CUSTOM_REQUIRES_MANUAL_CASES',
          assignments: [{ field: rule.targetField || '(规则域)', value: 'RULE_SPECIFIC' }],
          rationale: '逻辑未解析出结构化比较（Custom 类或叙述式），需 DM 依据描述手工设计用例。',
          confidence: 'heuristic',
          note: parsed.diagnostics.map((d) => d.code).join(','),
        }],
      };
    }
    // 跨访视日期窗口（date-window.ts 契约）：规范形状的复合逻辑按整规则产边界用例，
    // 不落入复合 unresolved；非窗口形状的复合逻辑维持 unresolved（不硬造整规则期望）。
    if (rule.logic) {
      const window = parseDateWindow(rule.logic);
      if (window) return { ruleId, queryType, logicStatus: 'structured', candidates: dateWindowCases(window, ruleId) };
    }
    // 跨字段时间规则（time-window.ts 契约）：规范形状按整规则产边界用例，不落入复合 unresolved；
    // 老 DATE_ORDER 裸比较无双守卫，不匹配 TEMPORAL 形状，维持字段对 unresolved 管线。
    if (rule.logic) {
      const temporal = parseTemporal(rule.logic);
      if (temporal) return { ruleId, queryType, logicStatus: 'structured', candidates: temporalCases(temporal, ruleId) };
    }
    if (parsed.ast.kind === 'logical') {
      return {
        ruleId, queryType, logicStatus: 'structured',
        candidates: [{
          ruleId, kind: 'unresolved', caseName: 'COMPOSITE_LOGIC_NEEDS_WHOLE_RULE_CASES', assignments: [],
          rationale: '逻辑包含 AND/OR/NOT 组合；单比较取值不能证明整条规则的触发期望，因此不生成正反例。需按完整逻辑构造并复核数据集。',
          confidence: 'structural',
          note: `LOGICAL_${parsed.ast.op.toUpperCase()}`,
        }],
      };
    }
    const comparisons = collectComparisons(parsed.ast);
    if (!comparisons.length) {
      return {
        ruleId, queryType, logicStatus: 'structured',
        candidates: [{
          ruleId, kind: 'unresolved', caseName: 'NO_COMPARISON_FOUND', assignments: [],
          rationale: 'AST 中未找到比较节点，需人工复核逻辑。', confidence: 'structural',
        }],
      };
    }
    return {
      ruleId, queryType, logicStatus: 'structured',
      candidates: comparisons.flatMap((comp) => comparisonCases(comp, ruleId)),
    };
  });
  const allCandidates = reports.flatMap((report) => report.candidates);
  return {
    reports,
    totals: {
      rules: reports.length,
      candidates: allCandidates.length,
      unresolved: allCandidates.filter((c) => c.kind === 'unresolved').length,
    },
    notices: NOTICES,
  };
}
