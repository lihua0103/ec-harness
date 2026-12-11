/** 输入变更事件内核（FAL-08 / R08）：区分来源新版、显式替换、改范围与强制失效。资料库新增版本
 *  不改变已冻结 Work；显式替换或改范围建新基线代次并封存旧代；强制失效立即围堵消费、暂停在途
 *  步骤并登记已交付影响。已花预算不退（budgetRefunded 恒为 0、spentBudget 只增不减），旧代成果
 *  以事件与代次记录保留审计引用。所有更新先复制再改写，入参永不变动，结果一律以冻结的新对象返回。 */

/** 输入变更种类：来源新版 / 显式替换 / 改范围 / 强制失效。 */
export type InputChangeKind = 'SOURCE_NEW_VERSION' | 'EXPLICIT_REPLACE' | 'SCOPE_CHANGE' | 'FORCE_INVALIDATE';

/** 输入变更事件：每个事件都带源修订、目标 Work、代次与生效序号。 */
export interface InputChangeEvent {
  eventId: string;
  kind: InputChangeKind;
  sourceRevision: string;
  targetWorkId: string;
  generation: number;
  effectiveSeq: number;
  at: string;
  actorId: string;
  reason?: string;
  /** 强制失效时要暂停的在途步骤清单；其余种类忽略。 */
  affectedStepIds?: readonly string[];
  /** 强制失效时要登记追踪的已交付项清单；其余种类忽略。 */
  delivered?: readonly { packageId: string; version: string }[];
}

/** 输入代次：一次显式替换或改范围建立的新基线；旧代封存或失效后仅保留审计引用。 */
export interface InputGeneration {
  generation: number;
  baselineDigest: string;
  state: 'ACTIVE' | 'SEALED' | 'INVALIDATED';
  createdAt: string;
  sealedAt?: string;
  supersededBy?: number;
}

/** 被暂停的在途步骤：所属代次与步骤号成对记录。 */
export interface InputChangePausedStep {
  generation: number;
  stepId: string;
}

/** 已交付影响：强制失效后按项追踪，trace 由 PENDING 收口为 TRACED。 */
export interface InputChangeDeliveredImpact {
  generation: number;
  packageId: string;
  version: string;
  trace: 'PENDING' | 'TRACED';
}

/** 输入变更状态：按 Work 维度持有代次表、事件流、暂停步骤、花费与已交付影响。 */
export interface InputChangeState {
  workId: string;
  activeGeneration: number;
  generations: readonly InputGeneration[];
  events: readonly InputChangeEvent[];
  lastEffectiveSeq: number;
  pausedSteps: readonly InputChangePausedStep[];
  /** 已花费预算，只增不减；任何输入变更都不退还。 */
  spentBudget: number;
  deliveredImpact: readonly InputChangeDeliveredImpact[];
}

/** 输入变更错误码：事件序、目标不符、代次过期、事件重复、花费金额非法，消费/放行围堵与合并拦截。 */
export type InputChangeErrorCode =
  | 'INPUT_CHANGE_EVENT_OUT_OF_ORDER' | 'INPUT_CHANGE_TARGET_MISMATCH' | 'INPUT_CHANGE_GENERATION_STALE'
  | 'INPUT_CHANGE_EVENT_DUPLICATE' | 'INPUT_CHANGE_SPEND_INVALID'
  | 'INPUT_GENERATION_INACTIVE' | 'INPUT_STEP_PAUSED' | 'INPUT_RESULT_MERGE_BLOCKED'
  | 'INPUT_RELEASE_BLOCKED' | 'INPUT_RELEASE_CAS_STALE';

/** 输入变更错误：携带稳定 code，供上层按码分支；message 缺省时等于 code。 */
export class InputChangeError extends Error {
  constructor(readonly code: string, message?: string) {
    super(message ?? code);
  }
}

export type InputChangeCheck =
  | { ok: true }
  | { ok: false; code: InputChangeErrorCode };

/** 一次输入变更落地的效果：是否换代、封存了哪一代、围堵与暂停清单；预算退还恒为 0。 */
export interface InputChangeEffects {
  generationChanged: boolean;
  sealedGeneration?: number;
  consumptionBlockedGenerations: readonly number[];
  pausedSteps: readonly InputChangePausedStep[];
  budgetRefunded: 0;
  notices: readonly string[];
}

export type InputChangeResult =
  | { ok: true; state: InputChangeState; effects: InputChangeEffects }
  | { ok: false; code: InputChangeErrorCode };

/** 按代次号查代次记录；不存在返回 undefined。 */
export const findInputGeneration = (state: InputChangeState, generation: number): InputGeneration | undefined =>
  state.generations.find((record) => record.generation === generation);

/** 复制事件及其嵌套数组（affectedStepIds、delivered）：状态与外部入参永不共享可变数组。
 *  @param event 待登记事件，函数不修改它
 *  @returns 深拷贝了嵌套数组与数组元素的新事件
 *  @throws 无 */
const copyInputChangeEvent = (event: InputChangeEvent): InputChangeEvent => ({
  ...event,
  ...(event.affectedStepIds ? { affectedStepIds: [...event.affectedStepIds] } : {}),
  ...(event.delivered ? { delivered: event.delivered.map((item) => ({ ...item })) } : {}),
});

/** 递归冻结事件的嵌套数组与元素；此后任何外部改写都影响不到已登记事件。
 *  @param event 已复制的待冻结事件
 *  @returns 同一事件对象（已冻结）
 *  @throws 无 */
const freezeInputChangeEvent = (event: InputChangeEvent): InputChangeEvent => {
  if (event.affectedStepIds) {
    Object.freeze(event.affectedStepIds);
  }
  if (event.delivered) {
    for (const item of event.delivered) Object.freeze(item);
    Object.freeze(event.delivered);
  }
  return Object.freeze(event);
};

/** 复制输入变更状态（含全部嵌套对象与事件内嵌数组）：更新函数先复制再改写，入参永不变动。
 *  @param state 待复制的状态，函数不修改它
 *  @returns 全部字段与嵌套对象均为新引用的状态 */
export const copyInputChangeState = (state: InputChangeState): InputChangeState => ({
  ...state,
  generations: state.generations.map((record) => ({ ...record })),
  events: state.events.map(copyInputChangeEvent),
  pausedSteps: state.pausedSteps.map((step) => ({ ...step })),
  deliveredImpact: state.deliveredImpact.map((item) => ({ ...item })),
});

/** 冻结输入变更状态及其全部嵌套对象（含事件内嵌数组）；打开与每次变更结果都以冻结对象返回。
 *  @param state 待冻结的状态（通常由复制得到）
 *  @returns 同一状态对象（已冻结）
 *  @throws 无 */
export const freezeInputChangeState = (state: InputChangeState): InputChangeState => {
  for (const record of state.generations) Object.freeze(record);
  Object.freeze(state.generations);
  for (const event of state.events) freezeInputChangeEvent(event);
  Object.freeze(state.events);
  for (const step of state.pausedSteps) Object.freeze(step);
  Object.freeze(state.pausedSteps);
  for (const item of state.deliveredImpact) Object.freeze(item);
  Object.freeze(state.deliveredImpact);
  Object.freeze(state);
  return state;
};

/** 记录一笔输入变更处置花费：金额须为非负有限数，累加进 spentBudget，其余字段不变。
 *  @param state 当前输入变更状态，函数不修改它
 *  @param amount 本次花费金额（非负有限数）
 *  @returns 冻结的新状态
 *  @throws InputChangeError code=INPUT_CHANGE_SPEND_INVALID 当金额不是非负有限数（状态零写入） */
export function recordInputSpend(state: InputChangeState, amount: number): InputChangeState {
  if (!Number.isFinite(amount) || amount < 0) {
    throw new InputChangeError('INPUT_CHANGE_SPEND_INVALID', String(amount));
  }
  return freezeInputChangeState({ ...copyInputChangeState(state), spentBudget: state.spentBudget + amount });
}

/** 打开资料库 Work 的第 1 个输入代次：ACTIVE、以给定基线摘要为冻结输入起点，事件序号从 0 起。 */
export function openInputGeneration(input: { workId: string; baselineDigest: string; at: string }): InputChangeState {
  const state: InputChangeState = {
    workId: input.workId,
    activeGeneration: 1,
    generations: [{
      generation: 1,
      baselineDigest: input.baselineDigest,
      state: 'ACTIVE',
      createdAt: input.at,
    }],
    events: [],
    lastEffectiveSeq: 0,
    pausedSteps: [],
    spentBudget: 0,
    deliveredImpact: [],
  };
  return freezeInputChangeState(state);
}
