/** 预算账本（ORC-06）：原子预留、硬停止、不可静默扩限。状态是不可变对象，每个操作
 *  返回冻结的新状态，入参状态永不变动；预留余额不足即 BUDGET_EXHAUSTED 且原状态不变
 *  （不留半笔）。扩限必须携带审计记录，否则 BUDGET_EXTENSION_UNAUDITED，绝不静默扩限；
 *  生效的扩限在 state.extensions 留痕。容量口径：已提交 + 预留中的合计不得超过上限，
 *  释放即归还额度。 */

import { CostAmount } from './scenario-budget.js';

export type ReservationStatus = 'reserved' | 'committed' | 'released';

export interface LedgerReservation {
  readonly id: string;
  readonly scope: string;
  readonly amount: CostAmount;
  readonly status: ReservationStatus;
}

/** 一次扩限的留痕：审计引用、批准人与增量。 */
export interface BudgetExtensionRecord {
  readonly auditRef: string;
  readonly approvedBy: string;
  readonly additionalTokens: number;
  readonly additionalMilliseconds: number;
}

export interface BudgetLedgerState {
  readonly scenarioId: string;
  readonly caps: CostAmount;
  readonly reserved: CostAmount;
  readonly committed: CostAmount;
  readonly reservations: readonly LedgerReservation[];
  readonly extensions: readonly BudgetExtensionRecord[];
}

/** 扩限请求：上限的增量（tokens 与毫秒，均须为不小于 0 的整数）。 */
export interface BudgetExtensionRequest {
  readonly additionalTokens: number;
  readonly additionalMilliseconds: number;
}

/** 扩限的审计记录：auditRef 与 approvedBy 均须为非空字符串，缺任一即视为无审计。 */
export interface BudgetExtensionAudit {
  readonly auditRef: string;
  readonly approvedBy: string;
}

export class BudgetLedgerError extends Error {
  constructor(readonly code: string, message?: string) {
    super(message ?? code);
  }
}

export type LedgerErrorCode =
  | 'BUDGET_EXHAUSTED' | 'BUDGET_AMOUNT_INVALID' | 'BUDGET_SCOPE_ALREADY_RESERVED'
  | 'RESERVATION_NOT_FOUND' | 'RESERVATION_ALREADY_SETTLED'
  | 'BUDGET_EXTENSION_UNAUDITED';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

const requireNonNegativeInt = (value: number, label: string): number => {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new BudgetLedgerError('BUDGET_AMOUNT_INVALID', `${label} 必须是不小于 0 的整数`);
  }
  return value;
};

const requireAmount = (amount: CostAmount, label: string): CostAmount => ({
  tokens: requireNonNegativeInt(amount.tokens, `${label}.tokens`),
  milliseconds: requireNonNegativeInt(amount.milliseconds, `${label}.milliseconds`),
});

const freezeAmount = (amount: CostAmount): CostAmount => Object.freeze({ ...amount });

const freezeState = (state: BudgetLedgerState): BudgetLedgerState => {
  Object.freeze(state.caps);
  Object.freeze(state.reserved);
  Object.freeze(state.committed);
  for (const reservation of state.reservations) Object.freeze(reservation);
  Object.freeze(state.reservations);
  for (const record of state.extensions) Object.freeze(record);
  Object.freeze(state.extensions);
  return Object.freeze(state);
};

const addAmount = (left: CostAmount, right: CostAmount): CostAmount => ({
  tokens: left.tokens + right.tokens,
  milliseconds: left.milliseconds + right.milliseconds,
});

const subtractAmount = (left: CostAmount, right: CostAmount): CostAmount => ({
  tokens: left.tokens - right.tokens,
  milliseconds: left.milliseconds - right.milliseconds,
});

const sumOf = (status: ReservationStatus, reservations: readonly LedgerReservation[]): CostAmount =>
  reservations.reduce(
    (sum, reservation) =>
      reservation.status === status
        ? { tokens: sum.tokens + reservation.amount.tokens, milliseconds: sum.milliseconds + reservation.amount.milliseconds }
        : sum,
    { tokens: 0, milliseconds: 0 },
  );

/** 建账：上限来自场景预算的 maxCost，初始零预留、零提交、无扩限记录。 */
export function createBudgetLedger(scenarioId: string, caps: CostAmount): BudgetLedgerState {
  const checked = requireAmount(caps, 'caps');
  return freezeState({
    scenarioId,
    caps: freezeAmount(checked),
    reserved: freezeAmount({ tokens: 0, milliseconds: 0 }),
    committed: freezeAmount({ tokens: 0, milliseconds: 0 }),
    reservations: [],
    extensions: [],
  });
}

const findReservation = (state: BudgetLedgerState, reservationId: string): LedgerReservation | undefined =>
  state.reservations.find((reservation) => reservation.id === reservationId);

/** 结算预留（commit / release 共用）：仅 reserved 状态可结算；id 未知即 RESERVATION_NOT_FOUND，
 *  已结算即 RESERVATION_ALREADY_SETTLED；返回冻结新状态，原状态不变。 */
const settle = (
  state: BudgetLedgerState,
  reservationId: string,
  status: Exclude<ReservationStatus, 'reserved'>,
): BudgetLedgerState => {
  const reservation = findReservation(state, reservationId);
  if (!reservation) throw new BudgetLedgerError('RESERVATION_NOT_FOUND', `预留 ${reservationId} 不存在`);
  if (reservation.status !== 'reserved') {
    throw new BudgetLedgerError('RESERVATION_ALREADY_SETTLED', `预留 ${reservationId} 已结算`);
  }
  const next = state.reservations.map((item) => (item.id === reservationId ? { ...item, status } : item));
  const reserved = subtractAmount(state.reserved, reservation.amount);
  const committed = status === 'committed' ? addAmount(state.committed, reservation.amount) : state.committed;
  return freezeState({ ...state, reserved: freezeAmount(reserved), committed: freezeAmount(committed), reservations: next });
};

/** 原子预留：同一 scope 已有未结算预留即 BUDGET_SCOPE_ALREADY_RESERVED；任一轴的
 *  已提交+预留中合计加本笔超过上限即 BUDGET_EXHAUSTED（抛错前不产生任何新状态，
 *  原状态保持不变、不留半笔）。成功返回冻结新状态与预留记录。 */
export function reserve(
  state: BudgetLedgerState,
  scope: string,
  amount: CostAmount,
): { state: BudgetLedgerState; reservation: LedgerReservation } {
  const checked = requireAmount(amount, 'amount');
  const live = state.reservations.find((reservation) => reservation.status === 'reserved' && reservation.scope === scope);
  if (live) throw new BudgetLedgerError('BUDGET_SCOPE_ALREADY_RESERVED', `scope ${scope} 已有未结算预留`);
  const occupied = addAmount(state.committed, state.reserved);
  if (occupied.tokens + checked.tokens > state.caps.tokens || occupied.milliseconds + checked.milliseconds > state.caps.milliseconds) {
    throw new BudgetLedgerError(
      'BUDGET_EXHAUSTED',
      `预算余额不足：已占用 token ${occupied.tokens}/耗时 ${occupied.milliseconds}ms，上限 token ${state.caps.tokens}/耗时 ${state.caps.milliseconds}ms`,
    );
  }
  const reservation: LedgerReservation = Object.freeze({
    id: `res-${state.reservations.length + 1}`,
    scope,
    amount: freezeAmount(checked),
    status: 'reserved',
  });
  const next: BudgetLedgerState = {
    ...state,
    reserved: freezeAmount(addAmount(state.reserved, checked)),
    reservations: [...state.reservations, reservation],
  };
  return { state: freezeState(next), reservation };
}

/** 提交预留：预留额度转入已提交（已花预算不退），预留不再是活动占用。 */
export const commit = (state: BudgetLedgerState, reservationId: string): BudgetLedgerState =>
  settle(state, reservationId, 'committed');

/** 释放预留：额度归还（可再预留），已提交的用量不受影响。 */
export const release = (state: BudgetLedgerState, reservationId: string): BudgetLedgerState =>
  settle(state, reservationId, 'released');

/** 扩限：先核审计（审计记录缺失或 auditRef/approvedBy 非非空字符串即
 *  BUDGET_EXTENSION_UNAUDITED，不产生任何状态变化），再核增量（负数、非整数即
 *  BUDGET_AMOUNT_INVALID）；生效则上调上限并在 state.extensions 追加留痕。 */
export function extendBudget(
  state: BudgetLedgerState,
  request: BudgetExtensionRequest,
  audit: unknown,
): BudgetLedgerState {
  if (!isRecord(audit)) throw new BudgetLedgerError('BUDGET_EXTENSION_UNAUDITED', '扩限缺少审计记录');
  const auditRef = audit['auditRef'];
  const approvedBy = audit['approvedBy'];
  if (typeof auditRef !== 'string' || auditRef.length === 0 || typeof approvedBy !== 'string' || approvedBy.length === 0) {
    throw new BudgetLedgerError('BUDGET_EXTENSION_UNAUDITED', '扩限审计记录缺少 auditRef 或 approvedBy');
  }
  const additionalTokens = requireNonNegativeInt(request.additionalTokens, 'additionalTokens');
  const additionalMilliseconds = requireNonNegativeInt(request.additionalMilliseconds, 'additionalMilliseconds');
  const record: BudgetExtensionRecord = Object.freeze({
    auditRef,
    approvedBy,
    additionalTokens,
    additionalMilliseconds,
  });
  return freezeState({
    ...state,
    caps: freezeAmount({ tokens: state.caps.tokens + additionalTokens, milliseconds: state.caps.milliseconds + additionalMilliseconds }),
    extensions: [...state.extensions, record],
  });
}
