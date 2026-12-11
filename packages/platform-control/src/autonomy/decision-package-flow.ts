/** 决定包流转：把 runtime 的决定包内核接到控制面存储端口上的薄胶水。
 *  本文件只做「取行 → 调内核 → 回写 → 审计」；状态机、校验与错误码全部以内核为准，
 *  内核抛出的 DecisionPackageError 原样透传，不捕获、不包装、不做 instanceof 判断。
 *  时间一律由调用方传入（建包 createdAt、决定/撤回/分派 at、到期推进 now），不读系统时钟。 */
import {
  advancePackage,
  buildDecisionPackage,
  decidePackage,
  ESCALATION_POSTS,
  expiryDisposition,
  reassignManual,
  resolveRoute,
  toEpochMs,
  withdrawPackage,
  type BuildDecisionPackageInput,
  type DecidePackageInput,
  type DecisionPackage,
  type DecisionPackageOption,
  type DecisionPackageStatus,
  type DecisionRoute,
  type EvidenceRef,
  type ExpiryDisposition,
  type ManualDispatch,
  type PackageDecision,
  type ReassignManualInput,
  type RoutingInput,
  type WaitPolicy,
  type WithdrawPackageInput,
} from '@ec-clinical/platform-runtime';
import type { DecisionPackageRecord } from '../decision-package-store.js';
import { PlatformError } from '../registry.js';

/** 决定包流转端口：行存取、到期查询、路由上下文与审计都由调用方注入，本文件不直接碰 db。
 *  compareAndSave / transaction / duePage 是可选的强化写口：不提供时退回 save / 逐条 due。 */
export interface DecisionPackageFlowPorts {
  insert(record: DecisionPackageRecord): void;
  save(record: DecisionPackageRecord): boolean;
  /** 带 status/level 比对的写回；命中 0 行时由实现抛 CLOSED 或 CHANGED。 */
  compareAndSave?(
    record: DecisionPackageRecord,
    expected: { status: DecisionPackageStatus; level: number },
  ): 'SAVED';
  get(packageId: string): DecisionPackageRecord | undefined;
  due(now: string, limit: number): DecisionPackageRecord[];
  /** 到期候选键集分页：updated_at 不晚于 staleBefore 的未决行，按 updatedAt/packageId 续读。 */
  duePage?(
    staleBefore: string,
    after: { updatedAt: string; packageId: string } | null,
    limit: number,
  ): DecisionPackageRecord[];
  /** 把一组写口包进同一事务；不提供时逐条自动提交。 */
  transaction?<T>(action: () => T): T;
  /** 按包的场景/Run/工作解析路由环境；now 由端口闭包持有，本模块只传业务上下文。 */
  routing(context: { scenarioId: string; runId: string | null; workId: string | null }): RoutingInput;
  audit(event: unknown): void;
}

/** 流转审计事件：只记事实（谁、何时、哪个包、变成什么状态），供 autonomy_audit_events 追加。
 *  level 是自主档位（决定包流转恒为 A1），包所在路由层级记在 object.version；
 *  tenantId / traceId / actor 等调用方未给出的要素由端口层补全。 */
interface DecisionPackageAuditEvent {
  type:
    | 'DECISION_PACKAGE_OPENED'
    | 'DECISION_PACKAGE_DECIDED'
    | 'DECISION_PACKAGE_WITHDRAWN'
    | 'DECISION_PACKAGE_REASSIGNED'
    | 'DECISION_PACKAGE_ADVANCED'
    | 'DECISION_PACKAGE_EXPIRED';
  packageId: string;
  runId: string;
  workId: string | null;
  scenarioId: string;
  status: DecisionPackageStatus;
  object: { kind: 'decision-package'; id: string; version: string };
  evidenceRefs: string[];
  basis: string[];
  outcome: string;
  action: string;
  level: 'A1';
  at: string;
  disposition?: ExpiryDisposition;
  actor?: string;
  tenantId?: string;
  traceId?: string;
}

const DECISION_STATUSES: readonly DecisionPackageStatus[] = ['PENDING', 'ESCALATED', 'DECIDED', 'EXPIRED', 'WITHDRAWN'];

/** 类型守卫：非数组的普通对象记录。 */
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isText = (value: unknown): value is string => typeof value === 'string';

const isTextArray = (value: unknown): value is string[] => Array.isArray(value) && value.every(isText);

const isEvidenceRef = (value: unknown): value is EvidenceRef =>
  isRecord(value) && isText(value.ref) && (value.label === undefined || isText(value.label));

const isOption = (value: unknown): value is DecisionPackageOption =>
  isRecord(value) && isText(value.id) && isText(value.summary);

const isWaitPolicy = (value: unknown): value is WaitPolicy =>
  isRecord(value)
  && Array.isArray(value.levelTimeoutSeconds)
  && value.levelTimeoutSeconds.every((seconds) => typeof seconds === 'number')
  && (value.onExpiry === 'hold' || value.onExpiry === 'reject');

const isManualDispatch = (value: unknown): value is ManualDispatch =>
  isRecord(value) && isText(value.actor) && isText(value.at) && isText(value.reason);

const isRoute = (value: unknown): value is DecisionRoute =>
  isRecord(value)
  && isText(value.postId)
  && typeof value.level === 'number'
  && isTextArray(value.assignees)
  && isTextArray(value.escalatedAt)
  && (value.manualDispatch === undefined || isManualDispatch(value.manualDispatch));

const isDecision = (value: unknown): value is PackageDecision =>
  isRecord(value)
  && (value.outcome === 'approve' || value.outcome === 'reject')
  && isText(value.actor)
  && isText(value.note)
  && isText(value.at)
  && typeof value.level === 'number';

const isDecisionPackage = (value: unknown): value is DecisionPackage =>
  isRecord(value)
  && isText(value.packageId)
  && isText(value.subject)
  && isText(value.scenarioId)
  && Array.isArray(value.evidence)
  && value.evidence.every(isEvidenceRef)
  && Array.isArray(value.options)
  && value.options.every(isOption)
  && isText(value.recommendation)
  && Array.isArray(value.counterEvidence)
  && value.counterEvidence.every(isEvidenceRef)
  && isTextArray(value.rejectedOptions)
  && isText(value.validUntil)
  && isWaitPolicy(value.waitPolicy)
  && DECISION_STATUSES.some((status) => status === value.status)
  && isRoute(value.routing)
  && value.defaultAction === 'view-evidence'
  && isText(value.createdAt)
  && (value.decision === undefined || isDecision(value.decision));

/** 包内已由内核记录的最后时刻：建包、各级升级、人工分派与决定；撤回不记时刻，沿用之前的值。 */
const latestRecordedAt = (pkg: DecisionPackage): string => {
  const times = [pkg.createdAt, ...pkg.routing.escalatedAt];
  if (pkg.routing.manualDispatch !== undefined) times.push(pkg.routing.manualDispatch.at);
  if (pkg.decision !== undefined) times.push(pkg.decision.at);
  return times.reduce((latest, item) => (Date.parse(item) > Date.parse(latest) ? item : latest));
};

/** 内核对象 + 归属 → 存储行；updatedAt 用调用方给出的本次动作时刻。 */
const recordAt = (
  pkg: DecisionPackage,
  runId: string,
  workId: string | null,
  updatedAt: string,
): DecisionPackageRecord => ({
  packageId: pkg.packageId,
  runId,
  workId,
  scenarioId: pkg.scenarioId,
  subject: pkg.subject,
  status: pkg.status,
  level: pkg.routing.level,
  validUntil: pkg.validUntil,
  document: JSON.stringify(pkg),
  createdAt: pkg.createdAt,
  updatedAt,
});

/** 行 → 内核对象：document 是权威正文；JSON 非法、字段不合契约或行号不一致都抛
 *  DECISION_PACKAGE_DOCUMENT_INVALID（这是本模块自己的错误，不是内核错误）。 */
export function toDecisionPackage(record: DecisionPackageRecord): DecisionPackage {
  let parsed: unknown;
  try {
    parsed = JSON.parse(record.document);
  } catch {
    throw new PlatformError('DECISION_PACKAGE_DOCUMENT_INVALID', record.packageId);
  }
  if (!isDecisionPackage(parsed) || parsed.packageId !== record.packageId) {
    throw new PlatformError('DECISION_PACKAGE_DOCUMENT_INVALID', record.packageId);
  }
  return parsed;
}

/** 内核对象 + 归属 → 存储行：document 存规范化 JSON；runId 不可为空（decision_packages.run_id
 *  是 NOT NULL），为空抛 DECISION_PACKAGE_RUN_REQUIRED。updatedAt 取包内最后记录时刻。 */
export function toDecisionPackageRecord(
  pkg: DecisionPackage,
  runId: string | null,
  workId: string | null,
): DecisionPackageRecord {
  if (runId === null) throw new PlatformError('DECISION_PACKAGE_RUN_REQUIRED', pkg.packageId);
  return recordAt(pkg, runId, workId, latestRecordedAt(pkg));
}

/** 取行；不存在抛 DECISION_PACKAGE_NOT_FOUND（控制面自己的错误）。 */
const requireRecord = (ports: DecisionPackageFlowPorts, packageId: string): DecisionPackageRecord => {
  const record = ports.get(packageId);
  if (record === undefined) throw new PlatformError('DECISION_PACKAGE_NOT_FOUND', packageId);
  return record;
};

/** 回写一行：端口提供 compareAndSave 时带改动前的 status/level 比对写入（并发裁决后到者收到
 *  CLOSED/CHANGED 而不是覆盖前者）；否则退回 save 并在写后重读核对状态与层级。 */
const persistPackage = (
  ports: DecisionPackageFlowPorts,
  next: DecisionPackageRecord,
  before: DecisionPackageRecord,
): void => {
  if (ports.compareAndSave !== undefined) {
    ports.compareAndSave(next, { status: before.status, level: before.level });
    return;
  }
  if (!ports.save(next)) throw new PlatformError('DECISION_PACKAGE_NOT_FOUND', next.packageId);
  const stored = ports.get(next.packageId);
  if (stored === undefined || stored.status !== next.status || stored.level !== next.level) {
    throw new PlatformError('DECISION_PACKAGE_CHANGED', next.packageId);
  }
};

/** 同事务地「写回 + 审计」：端口提供 transaction 时两笔一起提交，任一步失败整笔回滚；
 *  端口没有 transaction 时逐笔自动提交（比对冲突仍由 persistPackage 抛错拦住）。 */
const commitPackage = (
  ports: DecisionPackageFlowPorts,
  next: DecisionPackageRecord,
  before: DecisionPackageRecord,
  audit: () => void,
): void => {
  const write = (): void => {
    persistPackage(ports, next, before);
    audit();
  };
  if (ports.transaction === undefined) write();
  else ports.transaction(write);
};

/** 同事务地「插行 + 审计」：口径同 commitPackage，用于建包。 */
const insertAtomic = (
  ports: DecisionPackageFlowPorts,
  record: DecisionPackageRecord,
  audit: () => void,
): void => {
  const write = (): void => {
    ports.insert(record);
    audit();
  };
  if (ports.transaction === undefined) write();
  else ports.transaction(write);
};

/** 到期后不得再流转：包设了 validUntil 且 at 已达它（Date.parse 比较、闭区间，与内核 reachValidUntil
 *  逐字同口径）即抛 DECISION_PACKAGE_EXPIRED，零写入。validUntil 缺失或不可解析时不拦，交给内核判。 */
const assertNotDue = (record: DecisionPackageRecord, at: string): void => {
  if (record.validUntil === null) return;
  if (toEpochMs(at) >= toEpochMs(record.validUntil)) {
    throw new PlatformError('DECISION_PACKAGE_EXPIRED', record.packageId);
  }
};

/** 调用方是否显式做了人工指派：routing.manualDispatch 带齐 actor/at/reason 才算。 */
const manualDispatchOf = (input: BuildDecisionPackageInput): ManualDispatch | undefined => {
  const value = (input.routing as { manualDispatch?: unknown }).manualDispatch;
  return isManualDispatch(value) ? value : undefined;
};

/** 按目录定开包层级：本岗位有合格处理人就留在第 0 级，否则依次试项目负责人、平台负责人，落到第一个
 *  有合格对象的层级；每级都用内核 resolveRoute 求解（把探针包的层级改成目标层级），
 *  合格口径「岗位现任 ∩ 项目成员」与过渡映射到期判定因此与内核逐字一致，不在这里重写一遍。
 *  三级都无合格对象抛 NO_QUALIFIED_ROUTE。 */
const routeForOpening = (pkg: DecisionPackage, routing: RoutingInput): { level: number; assignees: string[] } => {
  for (let level = 0; level < ESCALATION_POSTS.length; level += 1) {
    const resolution = resolveRoute({ ...pkg, routing: { ...pkg.routing, level } }, routing);
    if (resolution.ok) return { level: resolution.level, assignees: resolution.assignees };
  }
  throw new PlatformError('NO_QUALIFIED_ROUTE', pkg.packageId);
};

/** 把新包放到命中的层级：第 0 级只换处理人；更高层级置 ESCALATED 并把此前各级记进 escalatedAt
 *  （内核按 escalatedAt[level] 起算该级等待时长，缺项会退回 createdAt）。 */
const placeAtLevel = (
  pkg: DecisionPackage,
  routed: { level: number; assignees: string[] },
): DecisionPackage => (routed.level === 0
  ? { ...pkg, routing: { ...pkg.routing, assignees: [...routed.assignees] } }
  : {
    ...pkg,
    status: 'ESCALATED',
    routing: {
      ...pkg.routing,
      level: routed.level,
      assignees: [...routed.assignees],
      escalatedAt: Array.from({ length: routed.level + 1 }, () => pkg.createdAt),
    },
  });

/** 组装审计事件：流程已知的要素全部带上（对象、证据引用、依据、结果、动作、档位、操作人）；
 *  level 是自主档位（决定包流转恒为 A1），包所在路由层级记在 object.version；
 *  tenantId / actor 等调用方没有的要素由端口层补。disposition 只在到期处置时出现。
 *  traceId 按 `decision-package:<包号>:<事件类型>` 给定，同一包同一事件重放只留一行审计。 */
const auditOf = (
  type: DecisionPackageAuditEvent['type'],
  pkg: DecisionPackage,
  record: DecisionPackageRecord,
  at: string,
  extras: { action: string; actor?: string; disposition?: ExpiryDisposition },
): DecisionPackageAuditEvent => ({
  type,
  packageId: pkg.packageId,
  runId: record.runId,
  workId: record.workId,
  scenarioId: pkg.scenarioId,
  status: pkg.status,
  object: { kind: 'decision-package', id: pkg.packageId, version: String(pkg.routing.level) },
  evidenceRefs: [...pkg.evidence, ...pkg.counterEvidence].map((evidence) => evidence.ref),
  basis: pkg.evidence.map((evidence) => evidence.ref),
  outcome: pkg.decision === undefined ? extras.disposition ?? pkg.status : pkg.decision.outcome.toUpperCase(),
  action: extras.action,
  level: 'A1',
  at,
  traceId: `decision-package:${pkg.packageId}:${type}`,
  ...(extras.actor === undefined ? {} : { actor: extras.actor }),
  ...(extras.disposition === undefined ? {} : { disposition: extras.disposition }),
});

/** 建包：内核校验并生成 PENDING 包；处理人按目录重算（人工指派例外），落库与 OPENED 审计同事务。
 *  构建错误原样透传。 */
export function openDecisionPackage(
  ports: DecisionPackageFlowPorts,
  input: BuildDecisionPackageInput & { runId: string | null; workId: string | null },
): DecisionPackage {
  const built = buildDecisionPackage(input);
  const manual = manualDispatchOf(input);
  const routed = manual !== undefined && input.routing.assignees.length > 0
    ? undefined
    : routeForOpening(built, ports.routing({
      scenarioId: built.scenarioId,
      runId: input.runId,
      workId: input.workId,
    }));
  const pkg = routed === undefined ? built : placeAtLevel(built, routed);
  const record = toDecisionPackageRecord(pkg, input.runId, input.workId);
  insertAtomic(ports, record, () => ports.audit(auditOf('DECISION_PACKAGE_OPENED', pkg, record, pkg.createdAt, {
    action: 'OPEN',
  })));
  return pkg;
}

/** 就包作出决定：到期先拦（DECISION_PACKAGE_EXPIRED、零写入），其余校验交内核、错误码原样透传；
 *  成功后回写并审计（同事务）。 */
export function decideDecisionPackage(
  ports: DecisionPackageFlowPorts,
  packageId: string,
  input: DecidePackageInput,
): DecisionPackage {
  const record = requireRecord(ports, packageId);
  assertNotDue(record, input.at);
  const decided = decidePackage(toDecisionPackage(record), input);
  const next = recordAt(decided, record.runId, record.workId, input.at);
  commitPackage(ports, next, record, () => ports.audit(auditOf('DECISION_PACKAGE_DECIDED', decided, record, input.at, {
    action: 'DECIDE',
    actor: input.actor,
  })));
  return decided;
}

/** 撤回决定包：到期先拦（DECISION_PACKAGE_EXPIRED、零写入），仅 PENDING/ESCALATED 可撤，
 *  内核 DECISION_PACKAGE_CLOSED 原样透传；成功后回写并审计（同事务）。 */
export function withdrawDecisionPackage(
  ports: DecisionPackageFlowPorts,
  packageId: string,
  input: WithdrawPackageInput,
): DecisionPackage {
  const record = requireRecord(ports, packageId);
  assertNotDue(record, input.at);
  const withdrawn = withdrawPackage(toDecisionPackage(record), input);
  const next = recordAt(withdrawn, record.runId, record.workId, input.at);
  commitPackage(ports, next, record, () => ports.audit(auditOf('DECISION_PACKAGE_WITHDRAWN', withdrawn, record, input.at, {
    action: 'WITHDRAW',
    actor: input.actor,
  })));
  return withdrawn;
}

/** 人工分派：到期先拦（DECISION_PACKAGE_EXPIRED、零写入），其余状态校验交内核、错误码原样透传；
 *  成功后回写并审计（同事务）。 */
export function reassignDecisionPackage(
  ports: DecisionPackageFlowPorts,
  packageId: string,
  input: ReassignManualInput,
): DecisionPackage {
  const record = requireRecord(ports, packageId);
  assertNotDue(record, input.at);
  const reassigned = reassignManual(toDecisionPackage(record), input);
  const next = recordAt(reassigned, record.runId, record.workId, input.at);
  commitPackage(ports, next, record, () => ports.audit(auditOf('DECISION_PACKAGE_REASSIGNED', reassigned, record, input.at, {
    action: 'REASSIGN',
    actor: input.actor,
  })));
  return reassigned;
}

/** 到期推进：对每条到期行先看内核的到期处置——已 EXPIRED 的按处置结果记 expired 并落库；
 *  否则调 advancePackage 按时间推进（有效期到即 EXPIRED；当前层级等待超时则逐级向上，三级都无
 *  合格对象也转 EXPIRED）。推进后出现到期处置记 expired，状态或层级有变记 advanced，其余 unchanged。
 *  有变化的行在同一事务里回写并审计；未变化不写库。
 *  候选集：端口有 duePage 时按 updated_at 键集分页读（staleBefore = now 前一秒，只取一轮开始前就
 *  没动过的行，避免把本轮刚写过的行再读一遍），每页处理完把游标推到本页最后一行，最多 20 页；
 *  端口没有 duePage 时退回 due(now, limit) 的老路径。 */
export function advanceDueDecisionPackages(
  ports: DecisionPackageFlowPorts,
  now: string,
  limit: number,
): { advanced: number; expired: number; unchanged: number } {
  const counts = { advanced: 0, expired: 0, unchanged: 0 };
  for (const record of dueCandidates(ports, now, limit)) {
    const pkg = toDecisionPackage(record);
    const routing = ports.routing({ scenarioId: pkg.scenarioId, runId: record.runId, workId: record.workId });
    const next = expiryDisposition(pkg) === undefined ? advancePackage(pkg, routing) : pkg;
    const disposition = expiryDisposition(next);
    if (disposition !== undefined) {
      commitPackage(ports, recordAt(next, record.runId, record.workId, now), record, () => ports.audit(
        auditOf('DECISION_PACKAGE_EXPIRED', next, record, now, { action: 'EXPIRE', disposition }),
      ));
      counts.expired += 1;
    } else if (next.status !== pkg.status || next.routing.level !== pkg.routing.level) {
      commitPackage(ports, recordAt(next, record.runId, record.workId, now), record, () => ports.audit(
        auditOf('DECISION_PACKAGE_ADVANCED', next, record, now, { action: 'ADVANCE' }),
      ));
      counts.advanced += 1;
    } else {
      counts.unchanged += 1;
    }
  }
  return counts;
}

/** 单轮最多的分页数：防止候选集在推进过程中不断增长时无限翻页。 */
const DUE_MAX_PAGES = 20;

/** 到期候选集：有 duePage 就键集分页读完（游标推进到本页最后一行），否则用 due 老路径。
 *  staleBefore 取 now 前一秒，使本轮自身写入的行（updated_at = now）不会在下一页被重复取到。 */
function* dueCandidates(
  ports: DecisionPackageFlowPorts,
  now: string,
  limit: number,
): Generator<DecisionPackageRecord> {
  if (ports.duePage === undefined) {
    yield* ports.due(now, limit);
    return;
  }
  const staleBefore = new Date(toEpochMs(now) - 1000).toISOString();
  let after: { updatedAt: string; packageId: string } | null = null;
  for (let page = 0; page < DUE_MAX_PAGES; page += 1) {
    const rows = ports.duePage(staleBefore, after, limit);
    yield* rows;
    if (rows.length < limit) return;
    const last = rows[rows.length - 1];
    after = { updatedAt: last.updatedAt, packageId: last.packageId };
  }
}
