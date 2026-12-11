/** 按角色的上下文预算：每个角色 Run 有输入规模上限与分段策略；超过上限强制分段或改用抽取工具，
 *  绝不整篇读入。预算压缩产出的摘要必须保留五项强制条件（否定条件、反例、许可、缺证动作、续读位置），
 *  缺任一项拒绝该摘要（CONTEXT_SUMMARY_INCOMPLETE）。 */

export interface RoleContextBudget {
  roleId: string;
  maxInputBytes: number;
  maxSingleLineBytes: number;
  strategy: 'segment' | 'extract';
  chunkBytes: number;
}

export interface ContextLoadInput {
  totalBytes: number;
  maxLineBytes: number;
}

export interface ContextSegment {
  offsetBytes: number;
  lengthBytes: number;
}

export interface ContextLoadPlan {
  mode: 'inline' | 'segment' | 'extract';
  segments?: readonly ContextSegment[];
  reason?: string;
}

/** 预算压缩摘要的五项强制条件：缺任一项该摘要不可作为恢复上下文使用。 */
export interface ContextSummary {
  negativeConditions: readonly string[];
  counterExamples: readonly string[];
  permissions: readonly string[];
  unprovenActions: readonly string[];
  resumePoint: string;
}

export class ContextBudgetError extends Error {
  constructor(readonly code: string, message?: string) {
    super(message ?? code);
  }
}

const SUMMARY_REQUIREMENTS: readonly { key: keyof Omit<ContextSummary, 'resumePoint'>; label: string }[] = [
  { key: 'negativeConditions', label: '否定条件' },
  { key: 'counterExamples', label: '反例' },
  { key: 'permissions', label: '许可' },
  { key: 'unprovenActions', label: '缺证动作' },
];

const assertBudgetShape = (budget: RoleContextBudget): void => {
  const positive = (value: number, label: string): void => {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
      throw new ContextBudgetError('CONTEXT_BUDGET_INVALID', `${label} 必须是正整数`);
    }
  };
  positive(budget.maxInputBytes, 'maxInputBytes');
  positive(budget.maxSingleLineBytes, 'maxSingleLineBytes');
  positive(budget.chunkBytes, 'chunkBytes');
};

const assertInputShape = (input: ContextLoadInput): void => {
  const nonNegative = (value: number, label: string): void => {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
      throw new ContextBudgetError('CONTEXT_BUDGET_INVALID', `${label} 必须是不小于 0 的整数`);
    }
  };
  nonNegative(input.totalBytes, 'totalBytes');
  nonNegative(input.maxLineBytes, 'maxLineBytes');
};

const overTotalLimit = (budget: RoleContextBudget, input: ContextLoadInput): boolean =>
  input.totalBytes > budget.maxInputBytes;

const overSingleLineLimit = (budget: RoleContextBudget, input: ContextLoadInput): boolean =>
  input.maxLineBytes > budget.maxSingleLineBytes;

const segmentBoundBytes = (budget: RoleContextBudget): number =>
  Math.min(budget.chunkBytes, budget.maxSingleLineBytes);

const segmentInput = (budget: RoleContextBudget, input: ContextLoadInput): ContextSegment[] => {
  const bound = segmentBoundBytes(budget);
  const segments: ContextSegment[] = [];
  for (let offset = 0; offset < input.totalBytes; offset += bound) {
    segments.push({ offsetBytes: offset, lengthBytes: Math.min(bound, input.totalBytes - offset) });
  }
  return segments;
};

/** 按角色预算决定加载方式：上限内 inline；超总量或单行超限则按策略强制分段（segment）或改抽取（extract），
 *  绝不返回整篇读入；分段片段同时受 chunkBytes 与单行上限约束。 */
export function planContextLoad(budget: RoleContextBudget, input: ContextLoadInput): ContextLoadPlan {
  assertBudgetShape(budget);
  assertInputShape(input);
  const totalExceeded = overTotalLimit(budget, input);
  const lineExceeded = overSingleLineLimit(budget, input);
  if (!totalExceeded && !lineExceeded) return { mode: 'inline' };
  if (budget.strategy === 'extract') {
    const why = totalExceeded ? `输入总量 ${input.totalBytes} 超过角色上限 ${budget.maxInputBytes}`
      : `单行 ${input.maxLineBytes} 超过角色上限 ${budget.maxSingleLineBytes}`;
    return { mode: 'extract', reason: `改用抽取工具，不读全文：${why}` };
  }
  const why = [
    totalExceeded ? `输入总量 ${input.totalBytes} 超过角色上限 ${budget.maxInputBytes}` : undefined,
    lineExceeded ? `单行 ${input.maxLineBytes} 超过角色上限 ${budget.maxSingleLineBytes}` : undefined,
  ].filter((item) => item !== undefined).join('；');
  return {
    mode: 'segment',
    segments: segmentInput(budget, input),
    reason: `强制分段，不读全文：${why}`,
  };
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isNonEmptyStringArray = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.length > 0
  && value.every((item) => typeof item === 'string' && item.trim().length > 0);

const isNonEmptyText = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;

/** 校验预算压缩摘要是否保留全部五项强制条件；缺或空抛 CONTEXT_SUMMARY_INCOMPLETE，指明缺失项。 */
export function assertSummaryRetains(summary: unknown): void {
  if (!isPlainObject(summary)) {
    throw new ContextBudgetError('CONTEXT_SUMMARY_INCOMPLETE', '摘要必须是对象');
  }
  const missing: string[] = [];
  for (const requirement of SUMMARY_REQUIREMENTS) {
    if (!isNonEmptyStringArray(summary[requirement.key])) missing.push(requirement.label);
  }
  if (!isNonEmptyText(summary.resumePoint)) missing.push('续读位置');
  if (missing.length > 0) {
    throw new ContextBudgetError('CONTEXT_SUMMARY_INCOMPLETE', `摘要缺少强制条件 ${missing.join('、')}`);
  }
}
