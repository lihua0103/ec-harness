/** 队形映射（formation-mapping）：runtime 的 Formation 与控制面 formations / formation_steps 表行
 *  互转，并求两次队形状态之间的步骤补丁与新开始的尝试。模块只做纯数据转换，不读写存储、不调
 *  运行时更新函数。formations 头行的第 5 级编排列（plan_id 等 7 列）以原始列值随 FormationRecord
 *  携带，坏列判定在这里完成。 */

import type {
  Formation, FormationDegradation, FormationResolution, FormationStep, StepKind, StepState,
} from '@ec-clinical/platform-runtime';
import type {
  FormationRecord, FormationSnapshot, FormationStepPatch, FormationStepRecord, FormationStepState,
} from '../formation-store.js';
import type { FormationId } from '../scenarios/formations.js';
import type { Principal } from '../policy.js';

/** 步骤状态的封闭枚举，与 formation-store 的 decode 同域；读回越界即抛 FORMATION_ROW_INVALID。 */
const STEP_STATES: readonly StepState[] = [
  'PENDING', 'RUNNING', 'UNKNOWN', 'DONE', 'FAILED', 'CANCELLED', 'SKIPPED', 'DEGRADED',
];

/** 步骤种类的封闭枚举；读回越界即抛 FORMATION_ROW_INVALID。 */
const STEP_KINDS: readonly StepKind[] = ['lead', 'contribution', 'integration', 'review'];

/** 处置方式的封闭枚举；读回越界即抛 FORMATION_ROW_INVALID。 */
const RESOLUTION_DISPOSITIONS: readonly FormationResolution['disposition'][] = ['FAILED', 'DONE'];

/** 用途：取当前时刻的 ISO 文本，作为新建行与补丁的 updated_at。
 *  返回：UTC ISO 8601 字符串。 */
const nowIso = (): string => new Date().toISOString();

/** 用途：判定值是否为非数组的普通对象记录（类型守卫）。
 *  参数：value 为任意待判定值。
 *  返回：是非数组对象为 true。 */
const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** 用途：按 UTF-16 码元比较字符串，供同位次步骤的稳定排序。
 *  参数：left、right 为待比较字符串。
 *  返回：负数表示 left 在前，0 表示相等，正数表示 left 在后。 */
const compareText = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

/** 用途：安全解析 JSON 文本列；语法错误统一抛 FORMATION_ROW_INVALID。
 *  参数：column 为列名，text 为列文本。
 *  返回：解析后的 unknown 值。 */
const parseJsonColumn = (column: string, text: string): unknown => {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed;
  } catch {
    throw new Error(`FORMATION_ROW_INVALID ${column}`);
  }
};

/** 用途：从 JSON 条目取必填文本字段；缺失或类型不符抛 FORMATION_ROW_INVALID。
 *  参数：record 为条目对象，column 为列名，key 为字段名。
 *  返回：字段文本。 */
const requiredText = (record: Readonly<Record<string, unknown>>, column: string, key: string): string => {
  const value = record[key];
  if (typeof value !== 'string') throw new Error(`FORMATION_ROW_INVALID ${column}`);
  return value;
};

/** 用途：解析 degradable 列（JSON 对象文本）为步骤号到补位角色号的映射。
 *  参数：text 为记录里的 degradable 列文本。
 *  返回：新对象；形状不符抛 FORMATION_ROW_INVALID。 */
const degradableOf = (text: string): Readonly<Record<string, string>> => {
  const parsed = parseJsonColumn('degradable', text);
  if (!isRecord(parsed)) throw new Error('FORMATION_ROW_INVALID degradable');
  const entries = Object.entries(parsed).map(([key, value]): [string, string] => {
    if (typeof value !== 'string') throw new Error('FORMATION_ROW_INVALID degradable');
    return [key, value];
  });
  return Object.fromEntries(entries);
};

/** 用途：解析一条降级记录；形状不符抛 FORMATION_ROW_INVALID。
 *  参数：value 为 degradations 数组的一项。
 *  返回：降级记录。 */
const degradationOf = (value: unknown): FormationDegradation => {
  if (!isRecord(value)) throw new Error('FORMATION_ROW_INVALID degradations');
  const vacancyNoted = value.vacancyNoted;
  if (typeof vacancyNoted !== 'boolean') throw new Error('FORMATION_ROW_INVALID degradations');
  return {
    stepId: requiredText(value, 'degradations', 'stepId'),
    fromRoleId: requiredText(value, 'degradations', 'fromRoleId'),
    degradedTo: requiredText(value, 'degradations', 'degradedTo'),
    vacancyNoted,
  };
};

/** 用途：解析一条 UNKNOWN 处置记录；形状不符抛 FORMATION_ROW_INVALID。
 *  参数：value 为 resolutions 数组的一项。
 *  返回：处置记录。 */
const resolutionOf = (value: unknown): FormationResolution => {
  if (!isRecord(value)) throw new Error('FORMATION_ROW_INVALID resolutions');
  const raw = value.disposition;
  if (typeof raw !== 'string') throw new Error('FORMATION_ROW_INVALID resolutions');
  const disposition = RESOLUTION_DISPOSITIONS.find((item) => item === raw);
  if (disposition === undefined) throw new Error('FORMATION_ROW_INVALID resolutions');
  return {
    stepId: requiredText(value, 'resolutions', 'stepId'),
    disposition,
    evidenceRef: requiredText(value, 'resolutions', 'evidenceRef'),
  };
};

/** 用途：解析 JSON 数组列并逐项转换；非数组抛 FORMATION_ROW_INVALID。
 *  参数：column 为列名，text 为记录里的列文本，itemOf 为单项转换函数。
 *  返回：转换后的数组。 */
const arrayColumnOf = <T>(column: string, text: string, itemOf: (value: unknown) => T): T[] => {
  const parsed = parseJsonColumn(column, text);
  if (!Array.isArray(parsed)) throw new Error(`FORMATION_ROW_INVALID ${column}`);
  return parsed.map(itemOf);
};

/** 用途：把行里的步骤状态收敛到封闭枚举；越界值显式报错。
 *  参数：value 为行里的 state 文本。
 *  返回：合法的步骤状态。 */
const stepStateOf = (value: string): FormationStepState => {
  const hit = STEP_STATES.find((item) => item === value);
  if (hit === undefined) throw new Error(`FORMATION_ROW_INVALID state=${value}`);
  return hit;
};

/** 用途：把行里的步骤种类收敛到封闭枚举；越界值显式报错。
 *  参数：value 为行里的 kind 文本。
 *  返回：合法的步骤种类。 */
const stepKindOf = (value: string): StepKind => {
  const hit = STEP_KINDS.find((item) => item === value);
  if (hit === undefined) throw new Error(`FORMATION_ROW_INVALID kind=${value}`);
  return hit;
};

/** 用途：拷贝依赖列表并校验元素均为文本；结构不符抛 FORMATION_ROW_INVALID。
 *  参数：value 为行里的 dependsOn 数组。
 *  返回：保持原顺序的新数组。 */
const dependenciesOf = (value: readonly string[]): string[] => {
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
    throw new Error('FORMATION_ROW_INVALID depends_on');
  }
  return [...value];
};

/** 步骤行上的升级级别、预算与凭据不属于 runtime 内核的步骤字段：映射层以交叉类型携带，
 *  读侧按它窄化。budgetJson 在建队形时由计划步骤预算序列化写入，credentialRef 预留给派发侧。 */
export type FormationStepWithLevel = FormationStep & {
  readonly escalationLevel?: string;
  readonly budgetJson?: string;
  readonly credentialRef?: string;
};

/** 用途：取步骤携带的升级级别。
 *  参数：step 为 runtime 步骤（可能带映射层附加的级别）。
 *  返回：级别文本；未定级返回 undefined。 */
export const escalationLevelOf = (step: FormationStep): string | undefined =>
  (step as FormationStepWithLevel).escalationLevel;

/** 用途：取步骤携带的计划预算 JSON 文本。
 *  参数：step 为 runtime 步骤（可能带映射层附加的预算）。
 *  返回：JSON 文本；未携带返回 undefined。 */
export const budgetJsonOf = (step: FormationStep): string | undefined =>
  (step as FormationStepWithLevel).budgetJson;

/** 用途：取步骤携带的角色级凭据引用。
 *  参数：step 为 runtime 步骤（可能带映射层附加的凭据引用）。
 *  返回：凭据引用；未携带返回 undefined。 */
export const credentialRefOf = (step: FormationStep): string | undefined =>
  (step as FormationStepWithLevel).credentialRef;

/** 用途：把一条 formation_steps 行还原成 runtime 步骤；缺省可选字段不写键。
 *  参数：record 为步骤行。
 *  返回：runtime 步骤对象。 */
const formationStepOf = (record: FormationStepRecord): FormationStepWithLevel => ({
  stepId: record.stepId,
  roleId: record.roleId,
  kind: stepKindOf(record.kind),
  dependsOn: dependenciesOf(record.dependsOn),
  state: stepStateOf(record.state),
  attempts: record.attempts,
  ...(record.activeRunId !== undefined ? { activeRunId: record.activeRunId } : {}),
  ...(record.outputRevision !== undefined ? { outputRevision: record.outputRevision } : {}),
  ...(record.inputRevision !== undefined ? { inputRevision: record.inputRevision } : {}),
  ...(record.degradedTo !== undefined ? { degradedTo: record.degradedTo } : {}),
  ...(record.escalationLevel !== undefined ? { escalationLevel: record.escalationLevel } : {}),
});

/** 用途：新建一条 formations 行，填基础 9 列、第 5 级编排列与发起人两列；state 取进行中的既有取值 ACTIVE。
 *  参数：formationId 为队形实例标识（同时作 run_id，一个队形即一个 Run 域），workId 为所属 Work，
 *  formation 为 runtime 队形，formationKind 为调用方判定的队形种类（七队形之一），
 *  initiator 为队形发起人（后续队形内步骤 Run 都以它作创建主体）。
 *  返回：可直接交 formationInsert 的完整行（时间取当前时刻，JSON 列已序列化）。 */
export function formationRecordOf(
  formationId: string, workId: string, formation: Formation, formationKind: FormationId,
  initiator: { actorId: string; kind: Principal['kind'] },
): FormationRecord {
  const now = nowIso();
  return {
    formationId,
    workId,
    runId: formationId,
    scenarioId: formation.scenarioId,
    formationKind,
    planRevision: formation.planVersion,
    state: 'ACTIVE',
    initiatedBy: initiator.actorId,
    initiatorKind: initiator.kind,
    createdAt: now,
    updatedAt: now,
    planId: formation.planId,
    planVersion: formation.planVersion,
    maxConcurrency: formation.maxConcurrency,
    degradable: JSON.stringify(formation.degradable),
    degradations: JSON.stringify(formation.degradations),
    resolutions: JSON.stringify(formation.resolutions),
    cancelRequested: formation.cancelRequested ? 1 : 0,
  };
}

/** 用途：把一条 runtime 步骤转成 formation_steps 行；position 由调用方按数组下标给定。
 *  参数：formationId 为队形实例标识，step 为 runtime 步骤，position 为下标，updatedAt 为行时刻。
 *  返回：步骤行。 */
const stepRecordOf = (
  formationId: string, step: FormationStep, position: number, updatedAt: string,
): FormationStepRecord => ({
  formationId,
  stepId: step.stepId,
  roleId: step.roleId,
  kind: step.kind,
  dependsOn: [...step.dependsOn],
  position,
  state: step.state,
  attempts: step.attempts,
  ...(step.activeRunId !== undefined ? { activeRunId: step.activeRunId } : {}),
  ...(step.outputRevision !== undefined ? { outputRevision: step.outputRevision } : {}),
  ...(step.inputRevision !== undefined ? { inputRevision: step.inputRevision } : {}),
  ...(step.degradedTo !== undefined ? { degradedTo: step.degradedTo } : {}),
  ...(escalationLevelOf(step) !== undefined ? { escalationLevel: escalationLevelOf(step) } : {}),
  ...(budgetJsonOf(step) !== undefined ? { budgetJson: budgetJsonOf(step) } : {}),
  ...(credentialRefOf(step) !== undefined ? { credentialRef: credentialRefOf(step) } : {}),
  updatedAt,
});

/** 用途：把 runtime 队形的全部步骤转成行，position 取数组下标。
 *  参数：formationId 为队形实例标识，formation 为 runtime 队形。
 *  返回：保持原顺序的步骤行数组（时间取当前时刻）。 */
export function stepRecordsOf(formationId: string, formation: Formation): FormationStepRecord[] {
  const updatedAt = nowIso();
  return formation.steps.map((step, position) => stepRecordOf(formationId, step, position, updatedAt));
}

/** 用途：把快照（队形头行加步骤行）还原成 runtime 队形；步骤按 position、stepId 稳定排序，
 *  dependsOn 按原顺序拷贝；枚举越界或 JSON 列损坏抛 FORMATION_ROW_INVALID。
 *  参数：snapshot 为 formationGet 的返回。
 *  返回：runtime 队形对象，steps 为携带升级级别的步骤。 */
export function toFormation(
  snapshot: FormationSnapshot,
): Formation & { readonly steps: readonly FormationStepWithLevel[] } {
  const steps = [...snapshot.steps]
    .sort((left, right) => left.position - right.position || compareText(left.stepId, right.stepId))
    .map(formationStepOf);
  const formation = snapshot.formation;
  return {
    scenarioId: formation.scenarioId,
    planId: formation.planId,
    planVersion: formation.planVersion,
    maxConcurrency: formation.maxConcurrency,
    degradable: degradableOf(formation.degradable),
    steps,
    degradations: arrayColumnOf('degradations', formation.degradations, degradationOf),
    resolutions: arrayColumnOf('resolutions', formation.resolutions, resolutionOf),
    cancelRequested: formation.cancelRequested === 1,
  };
}

/** 用途：以 stepId 建步骤索引，供两版队形按步骤号对齐。
 *  参数：formation 为 runtime 队形。
 *  返回：stepId 到步骤的映射。 */
const indexSteps = (formation: Formation): ReadonlyMap<string, FormationStep> =>
  new Map(formation.steps.map((step): [string, FormationStep] => [step.stepId, step]));

/** 用途：求单步的增量补丁；只带取值变化的列，updatedAt 必带。
 *  参数：before、after 为同一步骤的变更前后形态，updatedAt 为本次补丁时刻。
 *  返回：有变化时返回补丁，无变化返回 undefined（修订列只增不清，清空不可表达故忽略）。 */
const stepPatchOf = (
  before: FormationStep, after: FormationStep, updatedAt: string,
): FormationStepPatch | undefined => {
  const patch: FormationStepPatch = { updatedAt };
  let changed = false;
  if (before.state !== after.state) {
    patch.state = after.state;
    changed = true;
  }
  if (before.activeRunId !== after.activeRunId) {
    patch.activeRunId = after.activeRunId ?? null;
    changed = true;
  }
  if (after.outputRevision !== undefined && after.outputRevision !== before.outputRevision) {
    patch.outputRevision = after.outputRevision;
    changed = true;
  }
  if (after.inputRevision !== undefined && after.inputRevision !== before.inputRevision) {
    patch.inputRevision = after.inputRevision;
    changed = true;
  }
  if (after.degradedTo !== undefined && after.degradedTo !== before.degradedTo) {
    patch.degradedTo = after.degradedTo;
    changed = true;
  }
  const beforeLevel = escalationLevelOf(before);
  const afterLevel = escalationLevelOf(after);
  if (afterLevel !== undefined && afterLevel !== beforeLevel) {
    patch.escalationLevel = afterLevel;
    changed = true;
  }
  if (after.attempts !== before.attempts) {
    patch.attempts = after.attempts;
    changed = true;
  }
  return changed ? patch : undefined;
};

/** 用途：比较两版队形的同号步骤，只输出有变化的步骤与只含变化列的补丁。
 *  参数：formationId 为补丁将要落入的队形实例标识（本函数不写库；签名与账本对齐），
 *  before、after 为变更前后队形。
 *  返回：按 after 数组顺序排列的 { stepId, patch } 数组；无变化为空数组。 */
export function stepPatches(
  formationId: string, before: Formation, after: Formation,
): Array<{ stepId: string; patch: FormationStepPatch }> {
  const beforeIndex = indexSteps(before);
  const updatedAt = nowIso();
  const patches: Array<{ stepId: string; patch: FormationStepPatch }> = [];
  for (const step of after.steps) {
    const previous = beforeIndex.get(step.stepId);
    if (previous === undefined) continue;
    const patch = stepPatchOf(previous, step, updatedAt);
    if (patch !== undefined) patches.push({ stepId: step.stepId, patch });
  }
  return patches;
}

/** 用途：找出从非 RUNNING 变为 RUNNING 且带 activeRunId 的步骤，各产出一条新尝试。
 *  参数：formationId 为队形实例标识，before、after 为变更前后队形。
 *  返回：按 after 数组顺序排列的尝试数组；同一步维持 RUNNING 时不再产出。 */
export function attemptsStarted(
  formationId: string, before: Formation, after: Formation,
): Array<{ formationId: string; stepId: string; attempt: number; runId: string }> {
  const beforeIndex = indexSteps(before);
  const started: Array<{ formationId: string; stepId: string; attempt: number; runId: string }> = [];
  for (const step of after.steps) {
    if (step.state !== 'RUNNING' || step.activeRunId === undefined) continue;
    if (beforeIndex.get(step.stepId)?.state === 'RUNNING') continue;
    started.push({ formationId, stepId: step.stepId, attempt: step.attempts, runId: step.activeRunId });
  }
  return started;
}
