/** 场景判定卡的可机读判据（KT-1）。
 *
 *  两张卡（访视适用填列 / 日期窗锚点-单位-边界）的主体逻辑留在知识卡正文，这里只实现卡声明的
 *  **可复现窄声明**：给合成输入得到确定输出，供已安装验证套件逐例复现。输入输出均为合成夹具形状，
 *  不含项目名、访视名实例、受试者级数据或任何运行标识。
 *
 *  纪律（与卡正文一致）：
 *  - 证据缺失不猜：矩阵缺行 → 留空并产出待确认条目，不编造访视名，也不整列放弃；
 *  - 锚点缺失不虚构区间：不产出越界结论，只产出待确认条目；
 *  - 单位纪律：窗宽以输入声明的单位表达，断言里保留原单位与偏移量，不内联换算后的数字。
 */

export interface VisitMatrixEvidence {
  /** 合成矩阵：表单 → 采集该表单的访视名（调用方给的真实名原件，这里只做集合运算）。 */
  matrix: Record<string, readonly string[]>;
  field: {
    form: string;
    /** 显示条件命中的访视（缺省 = 该字段无显示条件，对所有采集访视适用）。 */
    displayVisits?: readonly string[];
    required: boolean;
  };
}

export interface VisitApplicability {
  /** 需要在该访视填"适用"的访视清单；证据不足时为空。 */
  visits: string[];
  /** 必填属性为否：判定不产生本卡范围的规则行（排除边界生效）。 */
  excluded: boolean;
  /** 证据不足的待确认条目（只给表单与原因类别，不猜值）。 */
  pending: Array<{ form: string; reason: 'matrix_missing' }>;
}

/** 卡 A：条件显示 + 必填同时成立时，访视适用列填该访视；矩阵缺该表单行时留空并进待确认清单。 */
export function resolveConditionalRequiredVisits(input: VisitMatrixEvidence): VisitApplicability {
  const form = input.field.form;
  if (!input.field.required) return { visits: [], excluded: true, pending: [] };
  const visits = input.matrix[form];
  if (!Array.isArray(visits)) return { visits: [], excluded: false, pending: [{ form, reason: 'matrix_missing' }] };
  const collected = [...new Set(visits.filter((visit) => typeof visit === 'string' && visit.trim().length > 0))];
  const display = input.field.displayVisits;
  const applicable = display === undefined
    ? collected
    : collected.filter((visit) => display.includes(visit));
  return { visits: applicable, excluded: false, pending: [] };
}

export type WindowUnit = 'day' | 'hour';

export interface DateWindowSpec {
  /** 相对锚点的偏移量（原单位）：下界 from、上界 to；±48 小时写作 from=-48, to=48。 */
  from: number;
  to: number;
  unit: WindowUnit;
  /** 端点是否包含（按方案原文）；含端点则边界值本身判为窗内。 */
  includeEndpoints: boolean;
}

export interface DateWindowCheck {
  /** 锚点访视日期（ISO 日期或日期时间；合成输入）。 */
  anchorDate?: string;
  window: DateWindowSpec;
  collectedDate?: string;
}

export interface DateWindowAssertion {
  kind: 'lower' | 'upper' | 'anchor-missing';
  unit?: WindowUnit;
  offset?: number;
}

export interface DateWindowResult {
  /** 能否对采集日期做出越界判定；缺锚点或采集日期时为 false。 */
  evaluated: boolean;
  unit: WindowUnit;
  assertions: DateWindowAssertion[];
  pending: Array<{ reason: 'anchor_missing' | 'collected_missing' }>;
  lower?: string;
  upper?: string;
  verdict?: 'within' | 'before-lower' | 'after-upper';
}

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

function toEpoch(value: string, unit: WindowUnit): number | undefined {
  if (unit === 'day') {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
    if (!match) return undefined;
    return Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function fromEpoch(epoch: number, unit: WindowUnit): string {
  return unit === 'day' ? new Date(epoch).toISOString().slice(0, 10) : new Date(epoch).toISOString();
}

/** 卡 B：以锚点访视为基准、按方案原单位产出上下边界断言；缺锚点不虚构区间，单位不内联换算。 */
export function resolveDateWindow(input: DateWindowCheck): DateWindowResult {
  const { unit } = input.window;
  const step = unit === 'day' ? DAY_MS : HOUR_MS;
  const anchor = input.anchorDate === undefined ? undefined : toEpoch(input.anchorDate, unit);
  if (anchor === undefined) {
    return {
      evaluated: false,
      unit,
      assertions: [{ kind: 'anchor-missing' }],
      pending: [{ reason: 'anchor_missing' }],
    };
  }
  const lowerEpoch = anchor + input.window.from * step;
  const upperEpoch = anchor + input.window.to * step;
  const assertions: DateWindowAssertion[] = [
    { kind: 'lower', unit, offset: input.window.from },
    { kind: 'upper', unit, offset: input.window.to },
  ];
  const collected = input.collectedDate === undefined ? undefined : toEpoch(input.collectedDate, unit);
  const lower = fromEpoch(lowerEpoch, unit);
  const upper = fromEpoch(upperEpoch, unit);
  // 键序与验证用例的 expected 逐字节一致：插件自检按 JSON.stringify 比对（不排序键），
  // 平台激活路径按 canonical 比对。两种口径都必须通过，所以这里固定构造顺序。
  if (collected === undefined) {
    return { evaluated: false, unit, assertions, pending: [{ reason: 'collected_missing' }], lower, upper };
  }
  const withinLower = input.window.includeEndpoints ? collected >= lowerEpoch : collected > lowerEpoch;
  const withinUpper = input.window.includeEndpoints ? collected <= upperEpoch : collected < upperEpoch;
  const verdict = !withinLower ? 'before-lower' : !withinUpper ? 'after-upper' : 'within';
  return { evaluated: true, unit, assertions, pending: [], lower, upper, verdict };
}
