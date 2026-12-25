/** W5D 角色评测（EL-16）真实执行控制面路由：POST 受控命令 + 授权后只读取证摘要。
 *
 *  - 只做「方法与路径匹配 → 主体/租户只取鉴权 Principal → 复用既有 evaluation.read / evaluation.manage
 *    授权（先主体动作、再资源域 projectId/orgId，不新增权限动作）→ 同单例运行时调用 → 最小响应」。
 *  - 作用域一律以预登记登记反查真实域（tenantId/projectId/setId）并与请求申报坐标核对冲突；
 *    空主体、未知/未授权登记统一按 ROLE_EVALUATION_PREREG_NOT_FOUND 拒绝，不泄露存在性。
 *  - 执行端口与五口受信读口来自组合根注册的同一运行时单例（roleEvaluationGateRuntime），不建第二套；
 *    开关关态或运行时未接线对一切新操作显式拒绝（fail-closed）。
 *  - POST body.command 原样交 W5B 领域严格校验：本模块不解析命令、不改写、不代写 evaluate；
 *    评分命令只回本次最小 scoringReceipts，非评分只回最小成功标记，不输出领域内部证据与敏感数据。
 *  - 只读取证经独立作用域读口生成评测申报必需坐标与最小评分回执（receiptId/sampleId/armId/runId/score?），
 *    不回传盲集正文与污染/安全闸详情。 */
import { PlatformError } from '../registry.js';
import { AuthorizationError, type PlatformAction, type Principal, type ResourceScope } from '../policy.js';
import type { RoleEvaluationSetRecord } from './role-evaluation-store.js';
import {
  roleEvaluationGateRuntime,
  type ActualScoringReceiptFact,
  type RoleEvaluationExecutionPorts,
  type RoleEvaluationExecutionRuntime,
  type RoleEvaluationExecutionScope,
} from './role-evaluation-gate.js';
import type { ActualCommandScoringReceiptPort } from './role-evaluation-fact-ports.js';
import type { RoleEvaluationPreregistrations } from './role-evaluation-preregistration.js';
import { evalPreregV1Enabled } from './preregistration.js';
import type {
  RoleEvaluationRouteRequest,
  RoleEvaluationRouteResult,
} from './role-evaluation-routes.js';

/** 封闭操作名：每条对应一条方法与路径；不覆盖旧 role-evaluation 路径。 */
export type RoleEvaluationExecutionRouteOp = 'execution.command' | 'execution.evidence';

export interface RoleEvaluationExecutionRouteMatch {
  readonly op: RoleEvaluationExecutionRouteOp;
  readonly preregistrationId: string;
}

/** 路由依赖：沿用既有路由层的集合读口/授权口径；预登记留档缺省取同一运行时端口，不另建。 */
export interface RoleEvaluationExecutionRouteDeps {
  get(setId: string): RoleEvaluationSetRecord | undefined;
  authorize(principal: Principal, action: PlatformAction, resource?: ResourceScope): void;
  /** CR01：已认证租户事务；提供时仅包裹鉴权与读体之后的同步执行阶段，未知路径不进入。 */
  transaction?<T>(principal: Principal, action: () => T): T;
  preregistrations?: RoleEvaluationPreregistrations;
}

const SCOPE_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/;
const REPORTED_FIELDS = ['tenantId', 'orgId', 'projectId', 'evaluationSetId'] as const;
const COMMAND_BODY_FIELDS: readonly string[] = ['command', 'evaluationSetId', 'tenantId', 'orgId', 'projectId'];

const invalid = (detail: string): PlatformError => new PlatformError('ROLE_EVALUATION_INPUT_INVALID', detail);
const notFound = (preregistrationId: string): PlatformError =>
  new PlatformError('ROLE_EVALUATION_PREREG_NOT_FOUND', `预登记 ${preregistrationId} 不存在`);
const unavailable = (detail: string): PlatformError =>
  new PlatformError('ROLE_EVALUATION_EXECUTION_UNAVAILABLE', detail);

/** 路由匹配：入参是 pathname 分段（可带 `api` 前缀），不是真实执行路由返回 null。
 *  POST /api/role-evaluation/executions/:preregistrationId/commands
 *  GET  /api/role-evaluation/executions/:preregistrationId/evidence?evaluationSetId= */
export const matchRoleEvaluationExecutionRoute = (
  method: string,
  segments: readonly string[],
): RoleEvaluationExecutionRouteMatch | null => {
  const rest = segments[0] === 'api' ? segments.slice(1) : segments;
  if (rest.length !== 4 || rest[0] !== 'role-evaluation' || rest[1] !== 'executions') return null;
  const [, , preregistrationId, action] = rest;
  if (preregistrationId === undefined || preregistrationId === '') return null;
  if (action === 'commands' && method === 'POST') {
    return { op: 'execution.command', preregistrationId };
  }
  if (action === 'evidence' && method === 'GET') {
    return { op: 'execution.evidence', preregistrationId };
  }
  return null;
};

const actorOf = (principal: Principal): string => {
  if (typeof principal.actorId !== 'string' || principal.actorId.trim() === '') {
    throw new PlatformError('ROLE_EVALUATION_SCOPE_ACCESS_DENIED', '缺少鉴权主体');
  }
  return principal.actorId;
};

const tenantOf = (principal: Principal): string => {
  const orgId = principal.orgId;
  if (typeof orgId !== 'string' || !SCOPE_TOKEN.test(orgId)) {
    throw new PlatformError('ROLE_EVALUATION_SCOPE_ACCESS_DENIED', '缺少鉴权主体租户');
  }
  return orgId;
};

/** 执行运行时只从组合根注册的同一单例读取；开关关态/无运行时显式拒绝。 */
const executionRuntimeOf = (): RoleEvaluationExecutionRuntime => {
  if (!evalPreregV1Enabled()) throw unavailable('真实执行开关未开启');
  const execution = roleEvaluationGateRuntime()?.execution;
  if (execution === undefined || typeof execution.execute !== 'function' || execution.ports === undefined) {
    throw unavailable('真实执行运行时未接线');
  }
  return execution;
};

interface RegisteredPreregistration {
  readonly tenantId: string;
  readonly projectId: string;
  readonly setId: string;
  readonly roleId: string;
  readonly scenarioId: string;
}

/** 以登记反查真实绑定域；未知、缺绑定与未授权同一拒码，不泄露存在性。 */
const registrationOf = (
  deps: RoleEvaluationExecutionRouteDeps,
  preregistrationId: string,
): RegisteredPreregistration => {
  const port = deps.preregistrations ?? roleEvaluationGateRuntime()?.preregistrations;
  if (port === undefined) {
    throw new PlatformError('ROLE_EVALUATION_PREREG_UNAVAILABLE', '预登记留档端口未接线');
  }
  const record = port.get(preregistrationId);
  if (record === undefined
      || typeof record.tenantId !== 'string' || record.tenantId === ''
      || typeof record.projectId !== 'string' || record.projectId === ''
      || typeof record.setId !== 'string' || record.setId === ''
      || typeof record.roleId !== 'string' || typeof record.scenarioId !== 'string') {
    throw notFound(preregistrationId);
  }
  return {
    tenantId: record.tenantId,
    projectId: record.projectId,
    setId: record.setId,
    roleId: record.roleId,
    scenarioId: record.scenarioId,
  };
};

/** 请求申报的租户/项目/评测集坐标只用于与登记反查值核对冲突，绝不作为作用域来源。 */
const assertReported = (
  reported: Record<string, unknown>,
  expected: { readonly tenantId: string; readonly projectId: string; readonly evaluationSetId: string },
): void => {
  for (const field of REPORTED_FIELDS) {
    const value = reported[field];
    if (value === undefined || value === null) continue;
    const target = field === 'tenantId' || field === 'orgId'
      ? expected.tenantId
      : field === 'projectId' ? expected.projectId : expected.evaluationSetId;
    if (typeof value !== 'string' || value !== target) {
      throw new PlatformError('PREREGISTRATION_MISMATCH', `请求申报 ${field} 与登记绑定不一致`);
    }
  }
};

/** 登记绑定的评测集必须真实存在且角色/场景一致；缺集或错配按不可见处理。 */
const assertSetMatches = (
  deps: RoleEvaluationExecutionRouteDeps,
  registration: RegisteredPreregistration,
  preregistrationId: string,
): void => {
  const set = deps.get(registration.setId);
  if (set === undefined || set.roleId !== registration.roleId || set.scenarioId !== registration.scenarioId) {
    throw notFound(preregistrationId);
  }
};

const authorizeResource = (
  deps: RoleEvaluationExecutionRouteDeps,
  principal: Principal,
  action: PlatformAction,
  registration: RegisteredPreregistration,
  tenantId: string,
  preregistrationId: string,
): void => {
  try {
    deps.authorize(principal, action, { projectId: registration.projectId, orgId: tenantId });
  } catch (error) {
    // 资源域/租户未授权统一按不可见处理（与不存在同码同文案），不因 403 差异暴露留档。
    if (error instanceof AuthorizationError) throw notFound(preregistrationId);
    throw error;
  }
};

const bodyOf = async (request: RoleEvaluationRouteRequest): Promise<Record<string, unknown>> => {
  const body = await request.readJsonBody();
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw invalid('请求体必须是对象');
  return body as Record<string, unknown>;
};

const reportedOfQuery = (query: URLSearchParams): Record<string, unknown> => {
  const reported: Record<string, unknown> = {};
  for (const field of REPORTED_FIELDS) {
    const value = query.get(field);
    if (value !== null) reported[field] = value;
  }
  return reported;
};

const sortedUnique = (values: readonly string[]): string[] => [...new Set(values)].sort();

interface MinimalScoringReceipt {
  readonly receiptId: string;
  readonly sampleId: string;
  readonly armId: string;
  readonly runId: string;
  readonly score?: number;
}

/** 最小评分回执投影：只保留 receiptId/sampleId/armId/runId/score?，丢弃额外与敏感字段。 */
const minimalScoringReceiptOf = (item: ActualScoringReceiptFact): MinimalScoringReceipt => {
  const { receiptId, sampleId, armId, runId, score } = item;
  if (typeof receiptId !== 'string' || receiptId === ''
      || typeof sampleId !== 'string' || sampleId === ''
      || typeof armId !== 'string' || armId === ''
      || typeof runId !== 'string' || runId === ''
      || (score !== undefined && (typeof score !== 'number' || !Number.isFinite(score)))) {
    throw unavailable('受信评分回执事实不合法');
  }
  return {
    receiptId,
    sampleId,
    armId,
    runId,
    ...(score === undefined ? {} : { score }),
  };
};

/** 评分命令返回本次最小回执：以领域结果回执标识经受信独立命令回执读口在同域精确绑定
 *  receiptId+sample/arm/run/attempt（不吃仅首试的统计读口，不得以统计口代替），缺失/串用冲突即抛错
 *  由同一事务回滚；非评分命令返回 undefined，不回传领域内部返回值。 */
const scoringReceiptsOfResult = (
  execution: RoleEvaluationExecutionRuntime,
  scope: RoleEvaluationExecutionScope,
  result: unknown,
): readonly MinimalScoringReceipt[] | undefined => {
  if (typeof result !== 'object' || result === null) return undefined;
  const record = result as Record<string, unknown>;
  if (record.kind !== 'SCORE') return undefined;
  const receiptId = record.receiptId;
  const runId = record.runId;
  if (typeof receiptId !== 'string' || receiptId === '' || typeof runId !== 'string' || runId === '') {
    throw unavailable('本次评分领域结果缺少回执标识');
  }
  const ports = execution.ports;
  if (ports === undefined) throw unavailable('真实执行取证读口未接线');
  const readCommandReceipt = (ports as {
    readonly actualCommandScoringReceipt?: ActualCommandScoringReceiptPort;
  }).actualCommandScoringReceipt;
  if (typeof readCommandReceipt !== 'function') throw unavailable('本次命令评分回执读口未接线');
  let receipt: unknown;
  try {
    receipt = readCommandReceipt({
      preregistrationId: scope.preregistrationId,
      tenantId: scope.tenantId,
      projectId: scope.projectId,
      evaluationSetId: scope.evaluationSetId,
      receiptId,
      runId,
    });
  } catch (error) {
    if (error instanceof PlatformError) throw error;
    throw unavailable('本次命令评分回执读口异常');
  }
  if (receipt === undefined) throw unavailable('本次评分回执事实缺失');
  if (typeof receipt !== 'object' || receipt === null) throw unavailable('本次评分回执事实不合法');
  const fact = receipt as Record<string, unknown>;
  if (fact.receiptId !== receiptId
      || typeof fact.sampleId !== 'string' || fact.sampleId === ''
      || typeof fact.armId !== 'string' || fact.armId === ''
      || typeof fact.runId !== 'string' || fact.runId === ''
      || typeof fact.attempt !== 'number' || !Number.isSafeInteger(fact.attempt) || fact.attempt < 1
      || typeof fact.score !== 'number' || !Number.isFinite(fact.score)) {
    throw unavailable('本次命令评分回执事实不合法');
  }
  if (fact.runId !== runId) throw unavailable('本次评分回执 Run 与领域结果不一致');
  return [minimalScoringReceiptOf(fact as unknown as ActualScoringReceiptFact)];
};

/** 只读取证摘要：经受信五口中的执行事实读口按独立作用域取证，输出评测申报必需坐标
 *  （样本/臂/Run 坐标与受信 attempt 事实、臂快照摘要）与最小评分回执字段
 *  （receiptId/sampleId/armId/runId/score?，丢弃额外字段）；不读取/不回传污染簇属性、
 *  盲集正文或安全闸详情。缺证显式拒绝（fail-closed）。 */
const evidenceOf = (ports: RoleEvaluationExecutionPorts, scope: RoleEvaluationExecutionScope) => {
  const query = {
    preregistrationId: scope.preregistrationId,
    tenantId: scope.tenantId,
    projectId: scope.projectId,
    evaluationSetId: scope.evaluationSetId,
  };
  const attempts = ports.actualAttempts(query);
  if (!Array.isArray(attempts) || attempts.length === 0) throw unavailable('受信 attempt 执行事实缺失');
  const receipts = ports.actualScoringReceipts(query);
  if (!Array.isArray(receipts) || receipts.length === 0) throw unavailable('受信评分回执事实缺失');
  const snapshots = ports.actualArmSnapshots(query);
  if (!Array.isArray(snapshots) || snapshots.length === 0) throw unavailable('受信臂快照事实缺失');
  const scoringReceipts = [...receipts]
    .map(minimalScoringReceiptOf)
    .sort((left, right) => (left.receiptId < right.receiptId ? -1 : left.receiptId > right.receiptId ? 1 : 0));
  return {
    scope: {
      tenantId: scope.tenantId,
      projectId: scope.projectId,
      preregistrationId: scope.preregistrationId,
      evaluationSetId: scope.evaluationSetId,
    },
    coordinates: {
      arms: sortedUnique(attempts.map((item) => item.armId)),
      runIds: sortedUnique([...attempts.map((item) => item.runId), ...receipts.map((item) => item.runId)]),
      sampleIds: sortedUnique(attempts.map((item) => item.caseId)),
    },
    attempts: attempts.map((item) => ({
      sourceFamilyId: item.sourceFamilyId,
      caseId: item.caseId,
      inputDigest: item.inputDigest,
      template: item.template,
      scenario: item.scenario,
      armId: item.armId,
      clusterId: item.clusterId,
      attempt: item.attempt,
      outcome: item.outcome,
      passed: item.passed === true,
      technicalFailure: item.technicalFailure === true,
      clinicalDegradation: item.clinicalDegradation === true,
      clinicalCriticalError: item.clinicalCriticalError === true,
      runId: item.runId,
    })),
    armSnapshots: snapshots.map((item) => ({
      armId: item.armId,
      kind: item.kind,
      snapshotDigest: item.snapshotDigest,
    })),
    scoringReceipts,
  };
};

/** 入口：匹配不到真实执行路由返回 null；匹配到就鉴权、以登记反查作用域后分发，错误原样抛给挂接方。 */
export const handleRoleEvaluationExecutionRequest = async (
  deps: RoleEvaluationExecutionRouteDeps,
  request: RoleEvaluationRouteRequest,
): Promise<RoleEvaluationRouteResult | null> => {
  const match = matchRoleEvaluationExecutionRoute(request.method, request.segments);
  if (match === null) return null;
  const principal = request.principal;
  const actorId = actorOf(principal);
  const tenantId = tenantOf(principal);
  // CR3：缺少已认证租户事务明确拒绝，且不进行任何鉴权/读体/库读写。
  const transaction = deps.transaction;
  if (typeof transaction !== 'function') {
    throw new PlatformError('ROLE_EVALUATION_SCOPE_ACCESS_DENIED', '缺少已认证租户事务，拒绝执行');
  }
  const readOnly = match.op === 'execution.evidence';
  // 先鉴权、再读取请求体；复用既有读/管动作，不新增权限。
  deps.authorize(principal, readOnly ? 'evaluation.read' : 'evaluation.manage');

  let reported: Record<string, unknown>;
  let command: unknown;
  if (readOnly) {
    reported = reportedOfQuery(request.query);
  } else {
    const body = await bodyOf(request);
    for (const key of Object.keys(body)) {
      if (!COMMAND_BODY_FIELDS.includes(key)) throw invalid(`不接受字段：${key}`);
    }
    if (!Object.prototype.hasOwnProperty.call(body, 'command')) throw invalid('缺少 command');
    reported = body;
    command = body.command;
  }

  const execute = (): RoleEvaluationRouteResult => {
    const execution = executionRuntimeOf();
    const registration = registrationOf(deps, match.preregistrationId);
    if (registration.tenantId !== tenantId) throw notFound(match.preregistrationId);
    const expectedScope = {
      tenantId,
      projectId: registration.projectId,
      evaluationSetId: registration.setId,
    };
    // CR03：先做资源域授权，再比较请求申报坐标；未授权不因申报差异暴露登记内容。
    authorizeResource(
      deps,
      principal,
      readOnly ? 'evaluation.read' : 'evaluation.manage',
      registration,
      tenantId,
      match.preregistrationId,
    );
    assertReported(reported, expectedScope);
    assertSetMatches(deps, registration, match.preregistrationId);

    const scope: RoleEvaluationExecutionScope = {
      tenantId,
      projectId: registration.projectId,
      preregistrationId: match.preregistrationId,
      evaluationSetId: registration.setId,
    };
    if (readOnly) {
      const ports = execution.ports;
      if (ports === undefined) throw unavailable('真实执行取证读口未接线');
      return { status: 200, body: evidenceOf(ports, scope) };
    }
    // body.command 原样交 W5B 领域严格校验；不变量断言、不改写、不代写 evaluate。
    const result = execution.execute(scope, actorId, command);
    const scoringReceipts = scoringReceiptsOfResult(execution, scope, result);
    if (scoringReceipts !== undefined) {
      // 评分命令只回本次最小回执；受信事实缺失已抛错，由事务回滚本次评分写入。
      return { status: 200, body: { ok: true, scoringReceipts } };
    }
    // 非评分命令不回传领域内部返回值，只回最小成功标记，不输出敏感数据。
    return { status: 200, body: { ok: true } };
  };
  // CR01：鉴权与读体之后，同步执行阶段统一进入已认证租户事务。
  return transaction(principal, execute);
};
