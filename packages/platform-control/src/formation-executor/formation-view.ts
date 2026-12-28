/** 队形视图：把 runtime 的 Formation 压成可比较、递归冻结的纯数据视图，并计算一次状态变更中
 *  步骤级与队形级的字段差异。模块只做数据转换，不读写存储、不调用运行时更新函数。 */

import type {
  Formation, FormationDegradation, FormationResolution, FormationStep, StepKind, StepState,
} from '@ec-clinical/platform-runtime';
import { escalationLevelOf } from './formation-mapping.js';

/** 步骤视图：缺省的可选字段统一落成 null，依赖列表拷贝并按字典序排序，便于逐键比较。 */
export interface FormationStepView {
  readonly stepId: string;
  readonly roleId: string;
  readonly kind: StepKind;
  readonly dependsOn: readonly string[];
  readonly state: StepState;
  readonly activeRunId: string | null;
  /** 该步最近一次 Run 的 runId；无 Run 为 null（队形视图端点按 Run 历史补齐）。 */
  readonly runId: string | null;
  /** 该步最近一次 Run 的 snapshot.reason；无 Run 或没有原因时为 null。 */
  readonly lastReason: string | null;
  readonly attempts: number;
  readonly outputRevision: string | null;
  readonly inputRevision: string | null;
  readonly degradedTo: string | null;
  readonly escalationLevel: string | null;
}

/** 队形视图：可降级角色表按键排序，步骤按 stepId 排序，降级与处置记录深拷冻结。 */
export interface FormationView {
  /** 真实队形号（创建时分配，POST/GET 由选定快照透传）；纯 runtime 转换缺省不带，不伪造。 */
  readonly formationId?: string;
  readonly scenarioId: string;
  readonly planId: string;
  readonly planVersion: number;
  /** AC05-A：已接受持久计划的真实摘要（服务侧按 work+planId+version 核对持久记录后附加）；
   *  缺记录、跨 Work、错版或空摘要时不带，不伪造。 */
  readonly planDigest?: string;
  readonly maxConcurrency: number;
  readonly degradable: readonly (readonly [string, string])[];
  readonly cancelRequested: boolean;
  readonly steps: readonly FormationStepView[];
  readonly degradations: readonly FormationDegradation[];
  readonly resolutions: readonly FormationResolution[];
}

/** 步骤变更：updated 带变更前后视图与取值不同的键名，added/removed 只带存在的一侧。 */
export type StepViewChange =
  | {
    readonly kind: 'updated';
    readonly stepId: string;
    readonly before: FormationStepView;
    readonly after: FormationStepView;
    readonly fields: readonly string[];
  }
  | { readonly kind: 'added'; readonly stepId: string; readonly after: FormationStepView }
  | { readonly kind: 'removed'; readonly stepId: string; readonly before: FormationStepView };

/** 队形级变更：fields 为 FormationView 顶层取值不同的键名（不含 steps），按键名排序。 */
export interface FormationViewChange {
  readonly fields: readonly string[];
}

/** 用途：按 UTF-16 码元比较字符串，得到稳定的字典序且不受区域设置影响。
 *  参数：left、right 为待比较字符串。
 *  返回：负数表示 left 在前，0 表示相等，正数表示 left 在后。 */
const compareText = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

/** 用途：判定值是否为数组（类型守卫）。
 *  参数：value 为任意待判定值。
 *  返回：是数组为 true。 */
const isUnknownArray = (value: unknown): value is readonly unknown[] => Array.isArray(value);

/** 用途：判定值是否为非数组的普通对象记录（类型守卫）。
 *  参数：value 为任意待判定值。
 *  返回：是非数组对象为 true。 */
const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !isUnknownArray(value);

/** 用途：按内容比较两个视图值，数组逐项比较、对象按键名排序后逐键比较，与键顺序无关。
 *  参数：left、right 为任意视图值。
 *  返回：内容相同为 true。 */
const deepEqual = (left: unknown, right: unknown): boolean => {
  if (Object.is(left, right)) return true;
  if (isUnknownArray(left) && isUnknownArray(right)) {
    if (left.length !== right.length) return false;
    return left.every((item, index) => deepEqual(item, right[index]));
  }
  if (isRecord(left) && isRecord(right)) {
    const leftKeys = Object.keys(left).sort(compareText);
    const rightKeys = Object.keys(right).sort(compareText);
    if (leftKeys.length !== rightKeys.length) return false;
    return leftKeys.every((key, index) => rightKeys[index] === key && deepEqual(left[key], right[key]));
  }
  return false;
};

const STEP_VIEW_FIELDS: readonly (keyof FormationStepView)[] = [
  'stepId', 'roleId', 'kind', 'dependsOn', 'state',
  'activeRunId', 'runId', 'lastReason', 'attempts', 'outputRevision', 'inputRevision', 'degradedTo', 'escalationLevel',
];

const FORMATION_VIEW_FIELDS: readonly (keyof Omit<FormationView, 'steps'>)[] = [
  'scenarioId', 'planId', 'planVersion', 'planDigest', 'maxConcurrency',
  'degradable', 'cancelRequested', 'degradations', 'resolutions',
];

/** 用途：把单个 runtime 步骤压成视图，缺省字段落 null、依赖排序，并冻结对象与依赖数组。
 *  参数：step 为 runtime 队形步骤。
 *  返回：冻结的步骤视图。 */
const toStepView = (step: FormationStep): FormationStepView => Object.freeze({
  stepId: step.stepId,
  roleId: step.roleId,
  kind: step.kind,
  dependsOn: Object.freeze([...step.dependsOn].sort(compareText)),
  state: step.state,
  activeRunId: step.activeRunId ?? null,
  runId: null,
  lastReason: null,
  attempts: step.attempts,
  outputRevision: step.outputRevision ?? null,
  inputRevision: step.inputRevision ?? null,
  degradedTo: step.degradedTo ?? null,
  escalationLevel: escalationLevelOf(step) ?? null,
});

/** 用途：把可降级角色表转成按键排序的只读二元组数组；每个二元组与数组本身均冻结。
 *  参数：record 为步骤号到补位角色号的映射。
 *  返回：冻结的排序二元组数组。 */
const toDegradableEntries = (
  record: Readonly<Record<string, string>>,
): readonly (readonly [string, string])[] => Object.freeze(
  Object.keys(record).sort(compareText).map((key): readonly [string, string] => {
    const pair: readonly [string, string] = [key, record[key]];
    return Object.freeze(pair);
  }),
);

/** 用途：深拷降级记录并冻结每条记录与数组本身。
 *  参数：records 为 runtime 降级记录。
 *  返回：冻结的降级记录数组。 */
const toDegradations = (records: readonly FormationDegradation[]): readonly FormationDegradation[] =>
  Object.freeze(records.map((record): FormationDegradation => Object.freeze({ ...record })));

/** 用途：深拷 UNKNOWN 处置记录并冻结每条记录与数组本身。
 *  参数：records 为 runtime 处置记录。
 *  返回：冻结的处置记录数组。 */
const toResolutions = (records: readonly FormationResolution[]): readonly FormationResolution[] =>
  Object.freeze(records.map((record): FormationResolution => Object.freeze({ ...record })));

/** 用途：把 runtime 队形压成可比较的冻结视图；视图持有全部嵌套数据的拷贝，之后改动源队形不影响视图。
 *  参数：formation 为 runtime 队形。
 *  返回：递归冻结的队形视图。 */
export function toFormationView(formation: Formation, formationId?: string): FormationView {
  const steps = formation.steps.map(toStepView).sort((left, right) => compareText(left.stepId, right.stepId));
  return Object.freeze({
    ...(formationId === undefined ? {} : { formationId }),
    scenarioId: formation.scenarioId,
    planId: formation.planId,
    planVersion: formation.planVersion,
    maxConcurrency: formation.maxConcurrency,
    degradable: toDegradableEntries(formation.degradable),
    cancelRequested: formation.cancelRequested,
    steps: Object.freeze(steps),
    degradations: toDegradations(formation.degradations),
    resolutions: toResolutions(formation.resolutions),
  });
}

/** 用途：比较两个步骤视图，列出取值不同的字段名。
 *  参数：before、after 为同一 stepId 的变更前后视图。
 *  返回：按键名排序的字段名数组（无差异为空数组）。 */
const changedStepFields = (before: FormationStepView, after: FormationStepView): readonly string[] =>
  Object.freeze(STEP_VIEW_FIELDS.filter((field) => !deepEqual(before[field], after[field])).sort(compareText));

/** 用途：以 stepId 建索引，供变更比较按步骤号对齐。
 *  参数：steps 为步骤视图数组。
 *  返回：stepId 到步骤视图的映射。 */
const indexByStepId = (steps: readonly FormationStepView[]): ReadonlyMap<string, FormationStepView> =>
  new Map(steps.map((step): [string, FormationStepView] => [step.stepId, step]));

/** 用途：计算两次队形视图之间步骤级的新增、删除与字段更新，输出按 stepId 排序且只含实际差异。
 *  参数：before、after 为变更前后队形视图。
 *  返回：冻结的步骤变更数组。 */
export function stepViewChanges(before: FormationView, after: FormationView): readonly StepViewChange[] {
  const beforeIndex = indexByStepId(before.steps);
  const afterIndex = indexByStepId(after.steps);
  const stepIds = [...new Set([...beforeIndex.keys(), ...afterIndex.keys()])].sort(compareText);
  const changes: StepViewChange[] = [];
  for (const stepId of stepIds) {
    const previous = beforeIndex.get(stepId);
    const next = afterIndex.get(stepId);
    if (previous === undefined) {
      if (next !== undefined) changes.push(Object.freeze({ kind: 'added', stepId, after: next }));
      continue;
    }
    if (next === undefined) {
      changes.push(Object.freeze({ kind: 'removed', stepId, before: previous }));
      continue;
    }
    const fields = changedStepFields(previous, next);
    if (fields.length > 0) {
      changes.push(Object.freeze({ kind: 'updated', stepId, before: previous, after: next, fields }));
    }
  }
  return Object.freeze(changes);
}

/** 用途：计算两次队形视图之间队形级字段的取值差异（不含 steps），集合类字段按内容比较。
 *  参数：before、after 为变更前后队形视图。
 *  返回：冻结的变更描述，fields 按键名排序且无差异为空数组。 */
export function formationViewChanges(before: FormationView, after: FormationView): FormationViewChange {
  const fields = FORMATION_VIEW_FIELDS
    .filter((field) => !deepEqual(before[field], after[field]))
    .sort(compareText);
  return Object.freeze({ fields: Object.freeze(fields) });
}
