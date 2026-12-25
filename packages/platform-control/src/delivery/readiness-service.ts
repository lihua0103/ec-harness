/** 完整性分母与就绪条件服务（DLV-07）：应用登记带版本的就绪条件，工作按条目记录观察，
 *  评估时分母来自已登记的条件；没登记就不输出百分比。
 *
 *  只依赖注入的最小端口（库、Work 归属、鉴权与时钟），不持 PlatformStore。每个方法先鉴权再动作；
 *  条件登记后不可改，再登记就是新版本，旧版本原样保留。观察只追加，评估只看每个条目的最新一条。
 *  就绪判定走内核 assessReadiness；内核的 ready 只看 uncovered，所以「该收但从未有观察」的必需项
 *  由本服务以原因 NOT_RECEIVED 并进 uncovered，避免没收到也能判就绪。
 *  动作名收在本模块（'delivery.read' / 'work.delivery'），两者已在 PlatformAction 里。
 *  http.ts 与 service.ts 的挂接由后续任务完成。 */
import type { PgConnection } from '../pg/pg-connection.js';
import {
  assessReadiness,
  type ReadinessCounts,
  type ReadyCondition,
  type UncoveredEntry,
} from '@ec-clinical/platform-runtime';
import { PlatformError } from '../registry.js';
import type { Principal, ResourceScope } from '../policy.js';
import {
  READINESS_OBSERVATION_STATES,
  type ReadinessObservationState,
} from './readiness-schema.js';
import {
  openReadinessStore,
  type ReadyConditionException,
  type ReadyConditionRow,
  type ReadinessObservationRow,
  type ReadinessStore,
} from './readiness-store.js';
import {
  COMPLETENESS_INVALID,
  completenessOf,
  type CompletenessAxes,
  type CompletenessSummary,
  type DenominatorSource,
} from './completeness-denominator.js';

/** 本模块使用的授权动作，均已在 PlatformAction 里，本文件不改 policy.ts。 */
export type ReadinessAction = 'delivery.read' | 'work.delivery';

/** 必需项从未有观察时的未覆盖原因：与真实的 UNCOVERED 原因区分开。 */
const NOT_RECEIVED_REASON = 'NOT_RECEIVED';

/** 旧数据里 UNCOVERED 缺原因时的报告原因：不冒充 NOT_RECEIVED。 */
const REASON_MISSING_REASON = 'REASON_MISSING';

/** 登记条件入参：required 是必需条目名数组，approvedExceptions 是可选的获准例外。 */
export interface ReadyConditionInput {
  required?: unknown;
  approvedExceptions?: unknown;
}

/** 记观察入参：条目、状态与可空原因。 */
export interface ReadinessObservationInput {
  item?: unknown;
  state?: unknown;
  reason?: unknown;
}

/** 对外条件视图：应用、版本、必需条目与获准例外条目名。 */
export interface ReadyConditionView {
  appId: string;
  version: number;
  required: string[];
  approvedExceptions: string[];
}

/** 对外就绪视图：条件可空；没登记时 expected 为 null、比例与就绪均为否。 */
export interface ReadinessView {
  workId: string;
  condition: ReadyConditionView | null;
  expected: number | null;
  received: number;
  checked: number;
  uncovered: UncoveredEntry[];
  notReceived: string[];
  denominatorKnown: boolean;
  showPercentage: boolean;
  expectedRate: number | null;
  checkedRate: number | null;
  unmet: UncoveredEntry[];
  ready: boolean;
  /** 完整性四轴与分母判定（FR-20）；分母未知时 percent 为 null，不显示 0% 也不显示 100%。 */
  completeness?: CompletenessSummary;
}

/** 就绪服务的依赖：库、Work 归属、鉴权与时钟，由调用方注入。 */
export interface ReadinessServiceDeps {
  db: PgConnection;
  /** Work 归属：取不到返回 null；生产可直接接 PlatformStore 的 Work 读取。C-03 修复后
   *  projectId 随归属保留（Work 行反查），鉴权按 { appId, projectId, workId } 资源域判域。 */
  workAppOf(workId: string): { appId: string; projectId?: string } | null;
  /** DEV-01：appId→项目归属（该应用全部 Work 行反查去重，不由请求提交）。应用级登记与
   *  读条件按这些项目逐域判权；无 Work 的应用返回空数组。 */
  appProjectsOf(appId: string): readonly string[];
  /** 鉴权：按动作、再按已解析的资源域各判一次；不带域的动作级判定只看角色是否持该动作。 */
  authorize(principal: Principal, action: ReadinessAction, resource?: ResourceScope): void;
  now(): string;
}

/** 就绪服务：登记条件、读条件、记观察、评估就绪。 */
export interface ReadinessService {
  /** 只做写权限鉴权，不读库不改库；供路由在读请求体之前前置拒绝。 */
  authorizeWrite(principal: Principal): void;
  /** 只做读权限鉴权，不读库不改库；供路由在读查询参数之前前置拒绝。 */
  authorizeRead(principal: Principal): void;
  registerCondition(appId: string, input: ReadyConditionInput, principal: Principal): ReadyConditionView;
  conditionOf(appId: string, principal: Principal, version?: number): ReadyConditionView | null;
  recordObservation(workId: string, input: ReadinessObservationInput, principal: Principal): ReadinessObservationRow;
  readinessOf(workId: string, principal: Principal, version?: number): ReadinessView;
}

/** required 非法：非数组、空、含重复或含空白项，一律 READY_CONDITION_REQUIRED_INVALID。 */
const requiredInvalid = (detail: string): PlatformError =>
  new PlatformError('READY_CONDITION_REQUIRED_INVALID', detail);

/** 例外非法：条目不是带非空 item / reason 的对象，一律 READY_CONDITION_EXCEPTION_INVALID。 */
const exceptionInvalid = (detail: string): PlatformError =>
  new PlatformError('READY_CONDITION_EXCEPTION_INVALID', detail);

/** 观察非法：item 或 state 缺失、类型不对或不在封闭枚举里。 */
const observationInvalid = (detail: string): PlatformError =>
  new PlatformError('READINESS_OBSERVATION_INVALID', detail);

/** 非空文本：去掉首尾空白后仍非空才算给了值。 */
const isText = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';

/** 必需条目校验：非空、无重复、无空白项的字符串数组；逐项 trim 后校验并按 trim 值落库。
 *  不合法即抛码，不落库。 */
function requiredOf(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0) throw requiredInvalid('required');
  const required: string[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (!isText(entry)) throw requiredInvalid('required');
    const item = entry.trim();
    if (seen.has(item)) throw requiredInvalid(`required=${item}`);
    seen.add(item);
    required.push(item);
  }
  return required;
}

/** 例外校验：每条必须是带非空 item / reason 的对象，且 item 必须出现在 required 里；
 *  approvedBy 缺省记登记人，approvedAt 取当前时刻。 */
function exceptionsOf(
  value: unknown,
  required: readonly string[],
  principal: Principal,
  now: string,
): ReadyConditionException[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw exceptionInvalid('approvedExceptions');
  const exceptions: ReadyConditionException[] = [];
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw exceptionInvalid('approvedExceptions');
    }
    const source = entry as Record<string, unknown>;
    if (!isText(source.item) || !isText(source.reason)) throw exceptionInvalid('approvedExceptions');
    const item = source.item.trim();
    if (!required.includes(item)) throw exceptionInvalid(`approvedExceptions=${item}`);
    const approvedBy = isText(source.approvedBy) ? source.approvedBy : principal.actorId;
    exceptions.push({ item, reason: source.reason, approvedBy, approvedAt: now });
  }
  return exceptions;
}

/** 观察条目校验：必须是非空文本；返回 trim 后的条目名。 */
function itemOf(value: unknown): string {
  if (!isText(value)) throw observationInvalid('item');
  return value.trim();
}

/** 观察状态校验：必须命中 RECEIVED / CHECKED / UNCOVERED。 */
function observationStateOf(value: unknown): ReadinessObservationState {
  const text = typeof value === 'string' ? value : '';
  const hit = READINESS_OBSERVATION_STATES.find((item) => item === text);
  if (hit === undefined) throw observationInvalid(`state=${text}`);
  return hit;
}

/** 观察原因：UNCOVERED 必须有非空原因；其余状态有就给、没有就 null。 */
function observationReasonOf(state: ReadinessObservationState, value: unknown): string | null {
  if (state === 'UNCOVERED') {
    if (!isText(value)) throw new PlatformError('READINESS_REASON_REQUIRED', 'reason');
    return value;
  }
  if (value === undefined || value === null) return null;
  if (!isText(value)) throw observationInvalid('reason');
  return value;
}

/** 条件行 → 对外视图：例外只带条目名。 */
const conditionViewOf = (row: ReadyConditionRow): ReadyConditionView => ({
  appId: row.appId,
  version: row.version,
  required: row.required,
  approvedExceptions: row.exceptions.map((exception) => exception.item),
});

/** 没登记条件的视图：分母未知、不显示百分比、不就绪，计数如实为空。 */
function unknownReadiness(workId: string): ReadinessView {
  return {
    workId,
    condition: null,
    expected: null,
    received: 0,
    checked: 0,
    uncovered: [],
    notReceived: [],
    denominatorKnown: false,
    showPercentage: false,
    expectedRate: null,
    checkedRate: null,
    unmet: [],
    ready: false,
  };
}

/** 按必需项与每个条目的最新观察折出计数：已收、已查、未覆盖与从未有观察的条目分开。 */
function countsOf(required: readonly string[], latest: readonly ReadinessObservationRow[]): {
  counts: ReadinessCounts;
  uncovered: UncoveredEntry[];
  notReceived: string[];
} {
  const byItem = new Map(latest.map((row) => [row.item, row]));
  const uncovered: UncoveredEntry[] = [];
  const notReceived: string[] = [];
  let received = 0;
  let checked = 0;
  for (const item of required) {
    const observation = byItem.get(item);
    if (observation === undefined) {
      notReceived.push(item);
      continue;
    }
    if (observation.state === 'UNCOVERED') {
      // 旧数据可能缺原因，按 REASON_MISSING 报，不冒充 NOT_RECEIVED。
      uncovered.push({ item, reason: observation.reason ?? REASON_MISSING_REASON });
      continue;
    }
    received += 1;
    if (observation.state === 'CHECKED') checked += 1;
  }
  return {
    counts: {
      expected: required.length,
      received,
      checked,
      uncovered: [...uncovered, ...notReceived.map((item) => ({ item, reason: NOT_RECEIVED_REASON }))],
    },
    uncovered,
    notReceived,
  };
}

/** 取条件：给了 version 就取该版本，该版本不存在抛 READY_CONDITION_VERSION_NOT_FOUND；
 *  没给 version 取最新，没登记返回 null。 */
const conditionFor = (store: ReadinessStore, appId: string, version?: number): ReadyConditionRow | null => {
  if (version === undefined) return store.latestCondition(appId);
  const row = store.conditionAt(appId, version);
  if (row === null) throw new PlatformError('READY_CONDITION_VERSION_NOT_FOUND', `version=${version}`);
  return row;
};

/** 分母来源：条件行带登记来源（必需条目非空且有登记人与登记时刻）时按目标与来源合同算，
 *  缺来源信息的历史行不猜，记未知。 */
const denominatorSourceOf = (row: ReadyConditionRow): DenominatorSource =>
  row.required.length > 0 && row.registeredBy.trim() !== '' && row.registeredAt.trim() !== ''
    ? 'target-and-source-contract'
    : 'unknown';

/** 未覆盖原因归集：UNCOVERED 按原因分组计数，从未收到的必需项归到 not-received。 */
function uncoveredReasonsOf(
  uncovered: readonly UncoveredEntry[],
  notReceived: readonly string[],
): Record<string, number> {
  const reasons: Record<string, number> = {};
  for (const entry of uncovered) {
    const reason = entry.reason.trim() === '' ? REASON_MISSING_REASON : entry.reason;
    reasons[reason] = (reasons[reason] ?? 0) + 1;
  }
  if (notReceived.length > 0) reasons['not-received'] = notReceived.length;
  return reasons;
}

/** 完整性摘要：内核判入参非法时返回 undefined，由调用方省略该字段，不让整个就绪视图失败。 */
function completenessFor(
  counts: ReadinessCounts,
  uncovered: readonly UncoveredEntry[],
  notReceived: readonly string[],
  row: ReadyConditionRow,
): CompletenessSummary | undefined {
  const axes: CompletenessAxes = {
    // 本服务里 expected 恒为必需条目数；真为空时按 0 交给内核，内核据此给分母未知，不猜。
    receivable: counts.expected ?? 0,
    received: counts.received,
    reviewed: counts.checked,
    uncoveredReasons: uncoveredReasonsOf(uncovered, notReceived),
  };
  try {
    return completenessOf(axes, denominatorSourceOf(row));
  } catch (error) {
    if (error instanceof Error && error.message.includes(COMPLETENESS_INVALID)) return undefined;
    throw error;
  }
}

/** 评估某 Work 在某条件下的就绪视图；条件行已取出。 */
function assess(store: ReadinessStore, workId: string, row: ReadyConditionRow): ReadinessView {
  const { counts, uncovered, notReceived } = countsOf(row.required, store.latestObservations(workId));
  const condition: ReadyCondition = {
    version: String(row.version),
    required: row.required,
    approvedExceptions: row.exceptions.map((exception) => exception.item),
  };
  const report = assessReadiness(counts, condition);
  const completeness = completenessFor(counts, uncovered, notReceived, row);
  return {
    workId,
    condition: conditionViewOf(row),
    expected: counts.expected,
    received: counts.received,
    checked: counts.checked,
    uncovered,
    notReceived,
    denominatorKnown: report.denominatorKnown,
    showPercentage: report.showPercentage,
    expectedRate: report.expectedRate,
    checkedRate: report.checkedRate,
    unmet: report.unmet,
    ready: report.ready,
    ...(completeness === undefined ? {} : { completeness }),
  };
}

/** 就绪条件的应用域资源：条件按应用登记，应用域鉴权带 appId（与 app.approve 等应用域动作
 *  同口径）；Work 域的动作再由调用方并入 Work 行反查的 projectId 与 workId。 */
const appScopeOf = (appId: string): ResourceScope => ({ appId });

/** DEV-01：应用级动作的项目域判权——项目归属从 Work 行反查（不由请求提交），逐项目以
 *  { appId, projectId } 判域（与 workScopeOf 同口径）。条件按应用登记、对该应用全部项目的
 *  Work 生效，故要求主体对每个项目都有授权（fail-closed）；反查不到任何项目时显式拒绝
 *  （READINESS_SCOPE_UNKNOWN），不省略 projectId 放行受限主体。 */
function authorizeAppProjectScopes(
  deps: ReadinessServiceDeps,
  principal: Principal,
  action: ReadinessAction,
  appId: string,
): void {
  const projects = deps.appProjectsOf(appId);
  if (projects.length === 0) throw new PlatformError('READINESS_SCOPE_UNKNOWN', `appId=${appId}`);
  for (const projectId of projects) deps.authorize(principal, action, { appId, projectId });
}

/** Work 域资源：appId + Work 行反查的项目归属 + workId；项目归属不猜、不由请求提交。
 *  QA-01：Work 行缺失或 projectId 为 NULL 时显式拒绝，不省略字段放行受限主体。 */
const workScopeOf = (work: { appId: string; projectId?: string }, workId: string): ResourceScope => {
  if (work.projectId === undefined) {
    throw new PlatformError('READINESS_SCOPE_UNKNOWN', workId);
  }
  return { appId: work.appId, projectId: work.projectId, workId };
};

/** 登记新版本条件：先鉴权（动作 + 应用域）、先校验，再落库；校验不过不会留下任何版本。 */
function registerVersion(
  store: ReadinessStore,
  deps: ReadinessServiceDeps,
  appId: string,
  input: ReadyConditionInput,
  principal: Principal,
): ReadyConditionView {
  deps.authorize(principal, 'work.delivery');
  // C-03：条件按应用登记，鉴权带应用域资源；项目归属经 Work 域动作各自判域。
  deps.authorize(principal, 'work.delivery', appScopeOf(appId));
  // DEV-01：登记影响该应用全部项目的就绪分母，项目域在此逐项目核验，不放行跨项目主体。
  authorizeAppProjectScopes(deps, principal, 'work.delivery', appId);
  const required = requiredOf(input.required);
  const exceptions = exceptionsOf(input.approvedExceptions, required, principal, deps.now());
  const row = store.registerCondition({
    appId,
    required,
    exceptions,
    registeredBy: principal.actorId,
    registeredAt: deps.now(),
  });
  return conditionViewOf(row);
}

/** 读条件视图：先鉴权（动作 + 应用域）；没登记返回 null，不造空条件。 */
function readCondition(
  store: ReadinessStore,
  deps: ReadinessServiceDeps,
  appId: string,
  principal: Principal,
  version?: number,
): ReadyConditionView | null {
  deps.authorize(principal, 'delivery.read');
  deps.authorize(principal, 'delivery.read', appScopeOf(appId));
  // DEV-01：条件内容按应用全部项目的域读取，跨项目读条件在这里被拒。
  authorizeAppProjectScopes(deps, principal, 'delivery.read', appId);
  const row = conditionFor(store, appId, version);
  return row === null ? null : conditionViewOf(row);
}

/** 追加一条观察：先鉴权（动作）、再校验 Work 归属并按 Work 域资源判域，之后才落库。 */
function appendObservation(
  store: ReadinessStore,
  deps: ReadinessServiceDeps,
  workId: string,
  input: ReadinessObservationInput,
  principal: Principal,
): ReadinessObservationRow {
  deps.authorize(principal, 'work.delivery');
  const work = deps.workAppOf(workId);
  if (work === null) throw new PlatformError('READY_WORK_NOT_FOUND', workId);
  // C-03：项目归属取自 Work 行（不由请求提交），跨项目追加观察在这里被拒。
  deps.authorize(principal, 'work.delivery', workScopeOf(work, workId));
  const item = itemOf(input.item);
  const state = observationStateOf(input.state);
  const reason = observationReasonOf(state, input.reason);
  return store.appendObservation({
    workId,
    item,
    state,
    reason,
    actor: principal.actorId,
    recordedAt: deps.now(),
  });
}

/** 评估就绪：先鉴权（动作）与 Work 归属、按 Work 域资源判域；没登记条件时给分母未知的视图。 */
function evaluate(
  store: ReadinessStore,
  deps: ReadinessServiceDeps,
  workId: string,
  principal: Principal,
  version?: number,
): ReadinessView {
  deps.authorize(principal, 'delivery.read');
  const work = deps.workAppOf(workId);
  if (work === null) throw new PlatformError('READY_WORK_NOT_FOUND', workId);
  // C-03：项目归属取自 Work 行（不由请求提交），跨项目读取就绪评估在这里被拒。
  deps.authorize(principal, 'delivery.read', workScopeOf(work, workId));
  const row = conditionFor(store, work.appId, version);
  return row === null ? unknownReadiness(workId) : assess(store, workId, row);
}

/** 创建就绪服务：登记走条件表追加版本，评估走内核 assessReadiness。 */
export function createReadinessService(deps: ReadinessServiceDeps): ReadinessService {
  const store = openReadinessStore(deps.db);
  return {
    authorizeWrite: (principal) => deps.authorize(principal, 'work.delivery'),
    authorizeRead: (principal) => deps.authorize(principal, 'delivery.read'),
    registerCondition: (appId, input, principal) => registerVersion(store, deps, appId, input, principal),
    conditionOf: (appId, principal, version) => readCondition(store, deps, appId, principal, version),
    recordObservation: (workId, input, principal) => appendObservation(store, deps, workId, input, principal),
    readinessOf: (workId, principal, version) => evaluate(store, deps, workId, principal, version),
  };
}
