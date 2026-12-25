/** 角色评测（TRN-01）控制面 HTTP 路由：只做「方法 + 路径 → 服务调用 → 状态码与响应体」，
 *  不含业务判断；鉴权、入参校验、修订号比对与落库全在 role-evaluation-service.ts。
 *
 *  合同（工作台面板按此先行实现）：
 *    GET   /api/role-evaluation/sets?roleId=&scenarioId=          → 200 { items: PublicRoleEvaluationSet[] }
 *    POST  /api/role-evaluation/sets                              → 201 PublicRoleEvaluationSet
 *    GET   /api/role-evaluation/sets/:id                          → 200 PublicRoleEvaluationSet
 *    PATCH /api/role-evaluation/sets/:id                          → 200 PublicRoleEvaluationSet
 *    POST  /api/role-evaluation/sets/:id/lock                     → 200 PublicRoleEvaluationSet
 *    POST  /api/role-evaluation/sets/:id/evaluate                 → 200 PromotionVerdict
 *    GET   /api/role-evaluation/sets/:id/runs                     → 200 { items: RoleEvaluationRunView[] }
 *    GET   /api/role-evaluation/verdicts?roleId=&scenarioId=      → 200 { verdict: PromotionVerdict | null }
 *    GET   /api/role-evaluation/promotion-gate?roleId=&scenarioId= → 200 PromotionGate
 *  PlatformError 原样抛出，状态码由挂接方按 http-error-status.ts 的例外表映射。
 *  http.ts 的挂接由后续任务完成。 */
import { PlatformError } from '../registry.js';
import { AuthorizationError, type PlatformAction, type Principal, type ResourceScope } from '../policy.js';
import type { EvaluationCase, EvaluationRun, PromotionVerdict } from './evaluation-set.js';
import type {
  CreateRoleEvaluationSetInput,
  EditRoleEvaluationSetInput,
  RoleEvaluationScope,
  RoleEvaluationService,
} from './role-evaluation-service.js';
import type { RoleEvaluationRunRecord, RoleEvaluationSetRecord } from './role-evaluation-store.js';
import { gatePublicVerdict, roleEvaluationGateRuntime, type RoleEvaluationGateInput } from './role-evaluation-gate.js';
import { evalPreregV1Enabled } from './preregistration.js';
import { handleRoleEvaluationExecutionRequest } from './role-evaluation-execution-routes.js';
import type { RoleEvaluationPreregistrations } from './role-evaluation-preregistration.js';

/** 封闭的操作名：每个 op 对应一条方法与路径，路由匹配只产出这里列出的值。 */
export type RoleEvaluationRouteOp =
  | 'set.list'
  | 'set.create'
  | 'set.get'
  | 'set.edit'
  | 'set.lock'
  | 'set.evaluate'
  | 'set.runs'
  | 'verdict.latest'
  | 'gate.get'
  | 'prereg.create'
  | 'prereg.get';

/** 路径参数：集合 id 只在集合域出现。 */
export interface RoleEvaluationRouteParams {
  setId?: string;
}

export interface RoleEvaluationRouteMatch {
  op: RoleEvaluationRouteOp;
  params: RoleEvaluationRouteParams;
}

/** 路由匹配：入参是 pathname 的分段（可带 `api` 前缀），不是角色评测路由即返回 null。 */
export const matchRoleEvaluationRoute = (
  method: string,
  segments: readonly string[],
): RoleEvaluationRouteMatch | null => {
  const rest = segments[0] === 'api' ? segments.slice(1) : segments;
  if (rest[0] !== 'role-evaluation') return null;
  const [, domain, id, action] = rest;

  if (domain === 'sets') {
    if (rest.length === 2) {
      if (method === 'GET') return { op: 'set.list', params: {} };
      if (method === 'POST') return { op: 'set.create', params: {} };
      return null;
    }
    if (id === undefined) return null;
    if (rest.length === 3) {
      if (method === 'GET') return { op: 'set.get', params: { setId: id } };
      if (method === 'PATCH') return { op: 'set.edit', params: { setId: id } };
      return null;
    }
    if (rest.length === 4 && action !== undefined) {
      if (method === 'POST' && action === 'lock') return { op: 'set.lock', params: { setId: id } };
      if (method === 'POST' && action === 'evaluate') return { op: 'set.evaluate', params: { setId: id } };
      if (method === 'GET' && action === 'runs') return { op: 'set.runs', params: { setId: id } };
    }
    return null;
  }

  if (domain === 'preregistrations' && rest.length === 3 && id !== undefined && method === 'GET') {
    return { op: 'prereg.get', params: { setId: id } };
  }
  if (rest.length !== 2) return null;
  if (domain === 'verdicts' && method === 'GET') return { op: 'verdict.latest', params: {} };
  if (domain === 'promotion-gate' && method === 'GET') return { op: 'gate.get', params: {} };
  if (domain === 'preregistrations' && method === 'POST') return { op: 'prereg.create', params: {} };
  return null;
};

/** 挂接方给的最小请求描述：只取路由要用的部分，不绑定 IncomingMessage。 */
export interface RoleEvaluationRouteRequest {
  method: string;
  segments: readonly string[];
  query: URLSearchParams;
  readJsonBody(): Promise<unknown>;
  principal: Principal;
}

/** 路由结果：状态码与 JSON 正文；null 由入口函数表示「不是角色评测路由」。 */
export interface RoleEvaluationRouteResult {
  status: number;
  body: unknown;
}

/** 运行记录的公开视图：verdict 由库里的 JSON 字符串还原成结论对象，不含评分母本引用。 */
export interface RoleEvaluationRunView {
  runId: string;
  setId: string;
  setRevision: number;
  roleId: string;
  scenarioId: string;
  samples: number | null;
  passRate: number | null;
  verdict: PromotionVerdict | ReturnType<typeof gatePublicVerdict>;
  actor: string;
  createdAt: string;
}

/** 路由依赖：服务对象 + 集合/运行记录的读口 + 鉴权函数；服务实例由挂接方装配，本模块不建。 */
export interface RoleEvaluationRouteDeps {
  service: RoleEvaluationService;
  get(setId: string): RoleEvaluationSetRecord | undefined;
  list(filter: { roleId?: string; scenarioId?: string }): RoleEvaluationSetRecord[];
  runListFor(setId: string): RoleEvaluationRunRecord[];
  transaction?<T>(principal: Principal, action: () => T): T;
  /** 资源域鉴权：带 projectId/orgId 时由策略核对主体项目权限与租户一致（CR01）。 */
  authorize(principal: Principal, action: PlatformAction, resource?: ResourceScope): void;
  /** EL-16 预登记登记端口；缺省取组合根注册的运行时端口，两处都没有时预登记路由显式拒绝。 */
  preregistrations?: RoleEvaluationPreregistrations;
}

/** 入参形状不符：与服务层同一个失败码，挂接方映射 400。 */
const invalid = (detail: string): PlatformError => new PlatformError('ROLE_EVALUATION_INPUT_INVALID', detail);

/** 请求体必须是对象；数组、null、标量都按入参非法拒绝。 */
const bodyOf = async (request: RoleEvaluationRouteRequest): Promise<Record<string, unknown>> => {
  const body = await request.readJsonBody();
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw invalid('请求体必须是对象');
  return body as Record<string, unknown>;
};

/** query 文本：缺失与空串都按未给处理（列表不带过滤条件即全部）。 */
const queryText = (query: URLSearchParams, name: string): string | undefined => {
  const value = query.get(name);
  return value === null || value === '' ? undefined : value;
};

/** 路径参数取值：缺省给空串，由服务层的必填校验统一报 ROLE_EVALUATION_INPUT_INVALID。 */
const pathId = (value: string | undefined): string => value ?? '';

const SCOPE_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/;

/** 租户/项目标识 token 校验：缺失或形状不合法按入参非法拒绝。 */
const requireScopeToken = (value: unknown, field: string): string => {
  if (typeof value !== 'string' || !SCOPE_TOKEN.test(value)) throw invalid(`${field} 必须是合法 token`);
  return value;
};

const createInputOf = (body: Record<string, unknown>): CreateRoleEvaluationSetInput => ({
  roleId: body.roleId as string,
  scenarioId: body.scenarioId as string,
  cases: body.cases as readonly EvaluationCase[],
  holdoutCaseIds: body.holdoutCaseIds as readonly string[],
  minPassRate: body.minPassRate as number,
  minSamples: body.minSamples as number,
  masterDigest: body.masterDigest as string,
});

/** 修改入参：三个可选字段只在请求体里出现时才带，缺省交给服务沿用当前值。 */
const editInputOf = (body: Record<string, unknown>): EditRoleEvaluationSetInput => ({
  cases: body.cases as readonly EvaluationCase[],
  holdoutCaseIds: body.holdoutCaseIds as readonly string[],
  ...(body.minPassRate === undefined ? {} : { minPassRate: body.minPassRate as number }),
  ...(body.minSamples === undefined ? {} : { minSamples: body.minSamples as number }),
  ...(body.masterDigest === undefined ? {} : { masterDigest: body.masterDigest as string }),
  expectedRevision: body.expectedRevision as number,
});

/** S8 公开判词唯一入口：统一走服务持久权威复验（损坏闸/开关开旧口径最小拒绝，缺依赖不回落结构）。 */
const recheckVerdictOf = (
  deps: RoleEvaluationRouteDeps,
  record: RoleEvaluationRunRecord,
): PromotionVerdict | ReturnType<typeof gatePublicVerdict> => {
  const service = deps.service as Partial<Pick<RoleEvaluationService, 'recheckRunVerdict'>>;
  if (typeof service.recheckRunVerdict !== 'function') {
    return { ok: false, code: 'EVALUATION_EVIDENCE_REQUIRED' };
  }
  try {
    return service.recheckRunVerdict(record.setId, record);
  } catch {
    return { ok: false, code: 'EVALUATION_EVIDENCE_REQUIRED' };
  }
};

const runViewOf = (deps: RoleEvaluationRouteDeps, record: RoleEvaluationRunRecord): RoleEvaluationRunView => ({
  runId: record.runId,
  setId: record.setId,
  setRevision: record.setRevision,
  roleId: record.roleId,
  scenarioId: record.scenarioId,
  samples: record.samples,
  passRate: record.passRate,
  verdict: recheckVerdictOf(deps, record),
  actor: record.actor,
  createdAt: record.createdAt,
});

const ok = (body: unknown): RoleEvaluationRouteResult => ({ status: 200, body });
const created = (body: unknown): RoleEvaluationRouteResult => ({ status: 201, body });

type RouteHandler = (
  deps: RoleEvaluationRouteDeps,
  params: RoleEvaluationRouteParams,
  request: RoleEvaluationRouteRequest,
  body: Record<string, unknown>,
) => RoleEvaluationRouteResult;

/** EL-16 预登记登记端口：路由依赖缺省时取组合根注册的运行时端口；都没有显式拒绝，不静默。 */
const preregPortOf = (deps: RoleEvaluationRouteDeps): RoleEvaluationPreregistrations => {
  const port = deps.preregistrations ?? roleEvaluationGateRuntime()?.preregistrations;
  if (port === undefined) {
    throw new PlatformError('ROLE_EVALUATION_PREREG_UNAVAILABLE', '预登记留档端口未接线');
  }
  return port;
};

/** 已鉴权的同步分发表。所有数据库操作在同一个租户事务内完成。 */
const ROUTE_HANDLERS: Readonly<Record<RoleEvaluationRouteOp, RouteHandler>> = {
  /** 入参：query roleId?/scenarioId?。返回：200 { items: PublicRoleEvaluationSet[] }。失败码：ROLE_EVALUATION_INPUT_INVALID。 */
  'set.list': (deps, _params, request) => {
    const roleId = queryText(request.query, 'roleId');
    const scenarioId = queryText(request.query, 'scenarioId');
    return ok({
      items: deps.list({
        ...(roleId === undefined ? {} : { roleId }),
        ...(scenarioId === undefined ? {} : { scenarioId }),
      }).map((record) => deps.service.publicSetOf(record)),
    });
  },

  /** 入参：CreateRoleEvaluationSetInput。返回：201 PublicRoleEvaluationSet。失败码：ROLE_EVALUATION_INPUT_INVALID、
   *  ROLE_EVALUATION_SET_EXISTS、EVALUATION_SET_*。 */
  'set.create': (deps, _params, request, body) => {
    const input = createInputOf(body);
    return created(deps.service.createSet(input, request.principal.actorId));
  },

  /** 入参：路径 setId。返回：200 PublicRoleEvaluationSet。失败码：ROLE_EVALUATION_SET_NOT_FOUND。 */
  'set.get': (deps, params, request) => {
    const setId = pathId(params.setId);
    const record = deps.get(setId);
    if (record === undefined) {
      throw new PlatformError('ROLE_EVALUATION_SET_NOT_FOUND', `评测集 ${setId} 不存在`);
    }
    return ok(deps.service.publicSetOf(record));
  },

  /** 入参：EditRoleEvaluationSetInput（expectedRevision 必填）。返回：200 PublicRoleEvaluationSet。
   *  失败码：ROLE_EVALUATION_INPUT_INVALID、ROLE_EVALUATION_SET_NOT_FOUND、ROLE_EVALUATION_REVISION_STALE、EVALUATION_SET_*。 */
  'set.edit': (deps, params, request, body) => {
    const input = editInputOf(body);
    return ok(deps.service.editSet(pathId(params.setId), input, request.principal.actorId));
  },

  /** 入参：{ expectedRevision: number }。返回：200 PublicRoleEvaluationSet。失败码：
   *  ROLE_EVALUATION_INPUT_INVALID、ROLE_EVALUATION_SET_NOT_FOUND、ROLE_EVALUATION_REVISION_STALE、EVALUATION_SET_*。 */
  'set.lock': (deps, params, request, body) => {
    return ok(
      deps.service.lockSet(pathId(params.setId), body.expectedRevision as number, request.principal.actorId),
    );
  },

  /** 入参：{ runs: EvaluationRun[], gate?: EL-16 评测闸输入 }。返回：200 PromotionVerdict。
   *  EVAL_PREREG_V1 开启时 gate 必带（preregistrationId、actual、armSnapshots 等），
   *  缺失由服务层按 ROLE_EVALUATION_GATE_INPUT_REQUIRED 拒绝；预登记只认服务端留档。
   *  gate.attempts 仅为请求申报，不作为可信证据：服务端评测闸按真实执行记录逐项对账，篡改/遗漏即拒。
   *  CR01：评测上下文取鉴权主体租户 + 服务端预登记留档绑定项目，先按主体项目权限授权再交服务层。 */
  'set.evaluate': (deps, params, request, body) => {
    // 开态：请求体 gate 仅作申报材料；attempt 不视为可信证据，由服务端评测闸按真实执行记录对账。
    // 关态保持旧行为不变（不解析 gate，不改变判定口径）。
    if (body.gate !== undefined && evalPreregV1Enabled()
        && (body.gate === null || typeof body.gate !== 'object' || Array.isArray(body.gate))) {
      throw invalid('gate 必须是对象');
    }
    const gateInput = body.gate === undefined
      ? undefined
      : body.gate as RoleEvaluationGateInput;
    let scope: RoleEvaluationScope | undefined;
    if (evalPreregV1Enabled()) {
      const principal = request.principal;
      const tenantId = typeof principal.orgId === 'string' && SCOPE_TOKEN.test(principal.orgId)
        ? principal.orgId
        : undefined;
      if (tenantId === undefined) {
        throw new PlatformError('ROLE_EVALUATION_SCOPE_ACCESS_DENIED', '评测缺少鉴权主体租户');
      }
      const preregistrationId = gateInput !== null && typeof gateInput === 'object'
        ? (gateInput as { preregistrationId?: unknown }).preregistrationId
        : undefined;
      if (typeof preregistrationId === 'string' && SCOPE_TOKEN.test(preregistrationId)) {
        const port = deps.preregistrations ?? roleEvaluationGateRuntime()?.preregistrations;
        const record = port?.get(preregistrationId);
        // 留档缺绑定（历史行）不在此授权，交服务层按 PREREGISTRATION_MISMATCH 拒绝并留审计。
        if (record !== undefined
            && typeof record.tenantId === 'string' && record.tenantId !== ''
            && typeof record.projectId === 'string' && record.projectId !== '') {
          deps.authorize(principal, 'evaluation.manage', { projectId: record.projectId, orgId: record.tenantId });
          scope = { tenantId, projectId: record.projectId };
        }
      }
    }
    return ok(
      deps.service.evaluate(
        pathId(params.setId),
        body.runs as readonly EvaluationRun[],
        request.principal.actorId,
        gateInput,
        scope,
      ),
    );
  },

  /** EL-16 预登记登记端口：路由依赖缺省时取组合根注册的运行时端口；都没有显式拒绝。
   *  入参：预登记字段（setId/roleId/scenarioId/projectId + 评测集、臂、δ、种子、B 等）。
   *  CR01：租户只取鉴权主体 orgId，项目按主体项目权限授权后传入登记端口绑定留档。
   *  返回：201 PublicRoleEvaluationPreregistration。失败码：PREREGISTRATION_INVALID、
   *  INSUFFICIENT_EVIDENCE、ROLE_EVALUATION_PREREG_UNAVAILABLE、ROLE_EVALUATION_SCOPE_ACCESS_DENIED。 */
  'prereg.create': (deps, _params, request, body) => {
    const principal = request.principal;
    const tenantId = typeof principal.orgId === 'string' && SCOPE_TOKEN.test(principal.orgId)
      ? principal.orgId
      : undefined;
    if (tenantId === undefined) {
      throw new PlatformError('ROLE_EVALUATION_SCOPE_ACCESS_DENIED', '预登记需要鉴权主体租户');
    }
    for (const field of ['tenantId', 'orgId'] as const) {
      const reported = body[field];
      if (reported !== undefined && reported !== null && reported !== tenantId) {
        throw new PlatformError('PREREGISTRATION_MISMATCH', '预登记租户与鉴权主体不一致');
      }
    }
    const projectId = requireScopeToken(body.projectId, 'projectId');
    deps.authorize(principal, 'evaluation.manage', { projectId, orgId: tenantId });
    return created(preregPortOf(deps).register(body, principal.actorId, { tenantId, projectId }));
  },

  /** 入参：路径 preregistrationId。返回：200 PublicRoleEvaluationPreregistration。
   *  CR01/B7：读取同样按留档绑定租户/项目授权主体；未授权（含主体无租户、历史缺绑定留档或
   *  资源域拒绝）与留档不存在统一返回同一 ROLE_EVALUATION_PREREG_NOT_FOUND，不泄露存在性。
   *  失败码：ROLE_EVALUATION_PREREG_NOT_FOUND、ROLE_EVALUATION_PREREG_UNAVAILABLE。 */
  'prereg.get': (deps, params, request) => {
    const preregistrationId = pathId(params.setId);
    const notFound = (): PlatformError =>
      new PlatformError('ROLE_EVALUATION_PREREG_NOT_FOUND', `预登记 ${preregistrationId} 不存在`);
    const record = preregPortOf(deps).get(preregistrationId);
    if (record === undefined) throw notFound();
    const principal = request.principal;
    if (typeof record.tenantId !== 'string' || record.tenantId === ''
        || typeof record.projectId !== 'string' || record.projectId === ''
        || typeof principal.orgId !== 'string' || !SCOPE_TOKEN.test(principal.orgId)) {
      throw notFound();
    }
    try {
      deps.authorize(principal, 'evaluation.read', { projectId: record.projectId, orgId: record.tenantId });
    } catch (error) {
      // 资源域/租户未授权统一按不可见处理（与不存在同码同文案），不因 403/400 差异暴露留档。
      if (error instanceof AuthorizationError) throw notFound();
      throw error;
    }
    return ok(record);
  },

  /** 入参：路径 setId。返回：200 { items: RoleEvaluationRunView[] }。失败码：ROLE_EVALUATION_SET_NOT_FOUND。 */
  'set.runs': (deps, params, request) => {
    const setId = pathId(params.setId);
    if (deps.get(setId) === undefined) {
      throw new PlatformError('ROLE_EVALUATION_SET_NOT_FOUND', `评测集 ${setId} 不存在`);
    }
    return ok({ items: deps.runListFor(setId).map((record) => runViewOf(deps, record)) });
  },

  /** 入参：query roleId/scenarioId 必填。返回：200 { verdict: PromotionVerdict | null }。
   *  失败码：ROLE_EVALUATION_INPUT_INVALID。 */
  'verdict.latest': (deps, _params, request) => {
    const roleId = queryText(request.query, 'roleId') ?? '';
    const scenarioId = queryText(request.query, 'scenarioId') ?? '';
    return ok({ verdict: deps.service.latestVerdict(roleId, scenarioId) ?? null });
  },

  /** 入参：query roleId/scenarioId 必填。返回：200 PromotionGate。失败码：ROLE_EVALUATION_INPUT_INVALID。 */
  'gate.get': (deps, _params, request) => {
    const roleId = queryText(request.query, 'roleId') ?? '';
    const scenarioId = queryText(request.query, 'scenarioId') ?? '';
    return ok(deps.service.promotionGate(roleId, scenarioId));
  },
};

/** 入口：匹配不到角色评测路由返回 null；匹配到就分发，错误原样抛给挂接方。 */
export const handleRoleEvaluationRequest = async (
  deps: RoleEvaluationRouteDeps,
  request: RoleEvaluationRouteRequest,
): Promise<RoleEvaluationRouteResult | null> => {
  const match = matchRoleEvaluationRoute(request.method, request.segments);
  // W5D：旧路径匹配不到时交给真实执行路由（新路径独立，不覆盖旧 role-evaluation 路径）。
  // CR01：执行路由在鉴权与读体后自行进入 deps.transaction 的已认证租户事务；未知路径直接返回 null 不入事务。
  if (match === null) return handleRoleEvaluationExecutionRequest(deps, request);
  // 先鉴权、再读取请求体。事务仅包裹同步执行阶段，不能跨 await 占用连接。
  const readOnly = request.method === 'GET';
  deps.authorize(request.principal, readOnly ? 'evaluation.read' : 'evaluation.manage');
  const body = readOnly ? {} : await bodyOf(request);
  const execute = () => ROUTE_HANDLERS[match.op](deps, match.params, request, body);
  return deps.transaction ? deps.transaction(request.principal, execute) : execute();
};
