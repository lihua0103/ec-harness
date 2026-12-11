/** 自治决定审计事件：自动放行、激活、升档、降档与自动处置的可检索事件，OPS-02 四要素齐全率与条件检索。
 *  纯函数：不改入参；校验返回结果对象而不抛错；本文件不碰档位判定与存储。 */
import type { AutonomyLevel } from './decision-policy.js';

/** 自治审计事件类型：前五类为档位自动决定（放行、激活、升档、降档、自动处置），
 *  后八类为决定包生命周期与全局停止开关事件。 */
export type AutonomyAuditType =
  | 'AUTO_RELEASE' | 'AUTO_ACTIVATION' | 'AUTO_UPGRADE' | 'AUTO_DOWNGRADE' | 'AUTO_DISPOSITION'
  | 'DECISION_PACKAGE_OPENED' | 'DECISION_PACKAGE_DECIDED' | 'DECISION_PACKAGE_WITHDRAWN'
  | 'DECISION_PACKAGE_REASSIGNED' | 'DECISION_PACKAGE_ADVANCED' | 'DECISION_PACKAGE_EXPIRED'
  | 'GLOBAL_STOP_TRIGGERED' | 'GLOBAL_STOP_RELEASED';

/** 全部合法的自治审计事件类型，按枚举顺序排列；校验器直接以本清单为准。 */
export const AUTONOMY_AUDIT_TYPES: readonly AutonomyAuditType[] = [
  'AUTO_RELEASE', 'AUTO_ACTIVATION', 'AUTO_UPGRADE', 'AUTO_DOWNGRADE', 'AUTO_DISPOSITION',
  'DECISION_PACKAGE_OPENED', 'DECISION_PACKAGE_DECIDED', 'DECISION_PACKAGE_WITHDRAWN',
  'DECISION_PACKAGE_REASSIGNED', 'DECISION_PACKAGE_ADVANCED', 'DECISION_PACKAGE_EXPIRED',
  'GLOBAL_STOP_TRIGGERED', 'GLOBAL_STOP_RELEASED',
];

/** 审计事件的被作用对象：kind 为对象种类（如 run、artifact），id 为对象标识，version 为对象版本。 */
export interface AutonomyAuditObject { kind: string; id: string; version: string }

/** 自治审计事件本体：OPS-02 四要素为 actor（执行主体）、basis（依据）、level（档位）、outcome（结果）。 */
export interface AutonomyAuditEvent {
  type: AutonomyAuditType;
  tenantId: string;
  region?: string;
  actor: string;
  assertionDigest: string;
  role: string;
  policyVersion?: number;
  basis: string[];
  level: AutonomyLevel;
  action: string;
  object: AutonomyAuditObject;
  epoch: number;
  outcome: string;
  evidenceRefs: string[];
  traceId: string;
  at: string;
}

/** 事件校验结果：ok 为 true 带解析出的事件；为 false 时 missing 列缺失字段、invalid 列类型不对的字段。 */
export type ValidationResult =
  | { ok: true; event: AutonomyAuditEvent }
  | { ok: false; missing: string[]; invalid: string[] };

/** OPS-02 四要素字段名：执行主体、依据、档位、结果；齐全率只按这四项判定。 */
export const OPS_02_ELEMENTS = ['actor', 'basis', 'level', 'outcome'] as const;

/** 检索条件：各字段全部满足才入选；from/to 为 ISO 字符串闭区间；region 为事件上的区域值。 */
export interface AutonomyAuditQuery {
  type?: AutonomyAuditType;
  tenantId?: string;
  region?: string;
  objectId?: string;
  traceId?: string;
  from?: string;
  to?: string;
}

const LEVELS: readonly AutonomyLevel[] = ['A0', 'A1', 'A2', 'A3'];

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** 校验中累积的缺字段与类型错误清单。 */
interface Problems { missing: string[]; invalid: string[] }

const readString = (container: Record<string, unknown>, key: string, required: boolean, problems: Problems): string | undefined => {
  const field = container[key];
  if (field === undefined || field === null) {
    if (required) problems.missing.push(key);
    return undefined;
  }
  if (typeof field !== 'string') {
    problems.invalid.push(key);
    return undefined;
  }
  return field;
};

const readEnum = <T extends string>(container: Record<string, unknown>, key: string, allowed: readonly T[], problems: Problems): T | undefined => {
  const field = readString(container, key, true, problems);
  if (field === undefined) return undefined;
  const matched = allowed.find((candidate) => candidate === field);
  if (matched === undefined) {
    problems.invalid.push(key);
    return undefined;
  }
  return matched;
};

const readStringArray = (container: Record<string, unknown>, key: string, problems: Problems): string[] | undefined => {
  const field = container[key];
  if (field === undefined || field === null) {
    problems.missing.push(key);
    return undefined;
  }
  if (!Array.isArray(field) || !field.every((item) => typeof item === 'string')) {
    problems.invalid.push(key);
    return undefined;
  }
  return field;
};

const readEpoch = (container: Record<string, unknown>, key: string, problems: Problems): number | undefined => {
  const field = container[key];
  if (field === undefined || field === null) {
    problems.missing.push(key);
    return undefined;
  }
  if (typeof field !== 'number' || !Number.isInteger(field) || field < 0) {
    problems.invalid.push(key);
    return undefined;
  }
  return field;
};

const readOptionalNumber = (container: Record<string, unknown>, key: string, problems: Problems): number | undefined => {
  const field = container[key];
  if (field === undefined) return undefined;
  if (typeof field !== 'number') {
    problems.invalid.push(key);
    return undefined;
  }
  return field;
};

const readObject = (container: Record<string, unknown>, key: string, problems: Problems): Record<string, unknown> | undefined => {
  const field = container[key];
  if (field === undefined || field === null) {
    problems.missing.push(key);
    return undefined;
  }
  if (!isPlainObject(field)) {
    problems.invalid.push(key);
    return undefined;
  }
  return field;
};

/** 校验一条自治审计事件：逐字段 typeof 校验必填与可选字段；合法返回解析事件，否则返回 missing/invalid 清单。 */
export function validateAutonomyAuditEvent(value: unknown): ValidationResult {
  const problems: Problems = { missing: [], invalid: [] };
  if (!isPlainObject(value)) return { ok: false, missing: ['event'], invalid: [] };

  const type = readEnum(value, 'type', AUTONOMY_AUDIT_TYPES, problems);
  const tenantId = readString(value, 'tenantId', true, problems);
  const region = readString(value, 'region', false, problems);
  const actor = readString(value, 'actor', true, problems);
  const assertionDigest = readString(value, 'assertionDigest', true, problems);
  const role = readString(value, 'role', true, problems);
  const policyVersion = readOptionalNumber(value, 'policyVersion', problems);
  const basis = readStringArray(value, 'basis', problems);
  const level = readEnum(value, 'level', LEVELS, problems);
  const action = readString(value, 'action', true, problems);
  const outcome = readString(value, 'outcome', true, problems);
  const evidenceRefs = readStringArray(value, 'evidenceRefs', problems);
  const traceId = readString(value, 'traceId', true, problems);
  const at = readString(value, 'at', true, problems);
  const epoch = readEpoch(value, 'epoch', problems);
  const objectSource = readObject(value, 'object', problems);
  const objectKind = objectSource === undefined ? undefined : readString(objectSource, 'kind', true, problems);
  const objectId = objectSource === undefined ? undefined : readString(objectSource, 'id', true, problems);
  const objectVersion = objectSource === undefined ? undefined : readString(objectSource, 'version', true, problems);

  if (problems.missing.length > 0 || problems.invalid.length > 0
    || type === undefined || tenantId === undefined || actor === undefined || assertionDigest === undefined
    || role === undefined || level === undefined || action === undefined || outcome === undefined
    || traceId === undefined || at === undefined || epoch === undefined
    || basis === undefined || basis.length === 0 || evidenceRefs === undefined
    || objectKind === undefined || objectId === undefined || objectVersion === undefined) {
    if (basis !== undefined && basis.length === 0 && !problems.invalid.includes('basis')) problems.invalid.push('basis');
    return { ok: false, missing: problems.missing, invalid: problems.invalid };
  }

  const object: AutonomyAuditObject = { kind: objectKind, id: objectId, version: objectVersion };

  return {
    ok: true,
    event: {
      type, tenantId,
      ...(region !== undefined ? { region } : {}),
      actor, assertionDigest, role,
      ...(policyVersion !== undefined ? { policyVersion } : {}),
      basis, level, action, object, epoch, outcome, evidenceRefs, traceId, at,
    },
  };
}

/** 事件的某个四要素是否齐全：字符串要素须非空串，basis 须至少一项。 */
const elementPresent = (event: AutonomyAuditEvent, element: (typeof OPS_02_ELEMENTS)[number]): boolean => {
  const field: unknown = event[element];
  if (Array.isArray(field)) return field.length > 0;
  return typeof field === 'string' && field.length > 0;
};

/** 统计 OPS-02 四要素齐全率：只看 actor/basis/level/outcome；ratio 保留四位小数，零事件时 ratio 为 1。 */
export function autonomyAuditCompleteness(events: readonly AutonomyAuditEvent[]): {
  total: number; complete: number; ratio: number; incomplete: Array<{ traceId: string; missing: string[] }>;
} {
  const incomplete: Array<{ traceId: string; missing: string[] }> = [];
  let complete = 0;
  for (const event of events) {
    const missing = OPS_02_ELEMENTS.filter((element) => !elementPresent(event, element));
    if (missing.length === 0) complete += 1;
    else incomplete.push({ traceId: event.traceId, missing });
  }
  const total = events.length;
  const ratio = total === 0 ? 1 : Math.round((complete / total) * 10000) / 10000;
  return { total, complete, ratio, incomplete };
}

const matchesQuery = (event: AutonomyAuditEvent, query: AutonomyAuditQuery): boolean =>
  (query.type === undefined || event.type === query.type)
  && (query.tenantId === undefined || event.tenantId === query.tenantId)
  && (query.region === undefined || event.region === query.region)
  && (query.objectId === undefined || event.object.id === query.objectId)
  && (query.traceId === undefined || event.traceId === query.traceId)
  && (query.from === undefined || event.at >= query.from)
  && (query.to === undefined || event.at <= query.to);

const byAtThenTraceId = (a: AutonomyAuditEvent, b: AutonomyAuditEvent): number => {
  if (a.at !== b.at) return a.at < b.at ? -1 : 1;
  if (a.traceId !== b.traceId) return a.traceId < b.traceId ? -1 : 1;
  return 0;
};

/** 按条件检索审计事件：全部条件满足才入选，时间为闭区间；结果按 at 升序、同刻按 traceId 字典序，不改入参。 */
export function selectAutonomyAuditEvents(events: readonly AutonomyAuditEvent[], query: AutonomyAuditQuery): AutonomyAuditEvent[] {
  return [...events].filter((event) => matchesQuery(event, query)).sort(byAtThenTraceId);
}
