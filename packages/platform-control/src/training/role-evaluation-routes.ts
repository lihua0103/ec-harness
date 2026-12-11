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
import type { PlatformAction, Principal } from '../policy.js';
import type { EvaluationCase, EvaluationRun, PromotionVerdict } from './evaluation-set.js';
import type {
  CreateRoleEvaluationSetInput,
  EditRoleEvaluationSetInput,
  RoleEvaluationService,
} from './role-evaluation-service.js';
import type { RoleEvaluationRunRecord, RoleEvaluationSetRecord } from './role-evaluation-store.js';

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
  | 'gate.get';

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

  if (rest.length !== 2) return null;
  if (domain === 'verdicts' && method === 'GET') return { op: 'verdict.latest', params: {} };
  if (domain === 'promotion-gate' && method === 'GET') return { op: 'gate.get', params: {} };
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
  verdict: PromotionVerdict;
  actor: string;
  createdAt: string;
}

/** 路由依赖：服务对象 + 集合/运行记录的读口 + 鉴权函数；服务实例由挂接方装配，本模块不建。 */
export interface RoleEvaluationRouteDeps {
  service: RoleEvaluationService;
  get(setId: string): RoleEvaluationSetRecord | undefined;
  list(filter: { roleId?: string; scenarioId?: string }): RoleEvaluationSetRecord[];
  runListFor(setId: string): RoleEvaluationRunRecord[];
  authorize(principal: Principal, action: PlatformAction): void;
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

const runViewOf = (record: RoleEvaluationRunRecord): RoleEvaluationRunView => ({
  runId: record.runId,
  setId: record.setId,
  setRevision: record.setRevision,
  roleId: record.roleId,
  scenarioId: record.scenarioId,
  samples: record.samples,
  passRate: record.passRate,
  verdict: JSON.parse(record.verdict) as PromotionVerdict,
  actor: record.actor,
  createdAt: record.createdAt,
});

const ok = (body: unknown): RoleEvaluationRouteResult => ({ status: 200, body });
const created = (body: unknown): RoleEvaluationRouteResult => ({ status: 201, body });

type RouteHandler = (
  deps: RoleEvaluationRouteDeps,
  params: RoleEvaluationRouteParams,
  request: RoleEvaluationRouteRequest,
) => Promise<RoleEvaluationRouteResult>;

/** 分发表：每个 op 一个短处理函数，只做「鉴权 → 取入参 → 调服务 → 定状态码」。
 *  读动作用 evaluation.read，写动作用 evaluation.manage。 */
const ROUTE_HANDLERS: Readonly<Record<RoleEvaluationRouteOp, RouteHandler>> = {
  /** 入参：query roleId?/scenarioId?。返回：200 { items: PublicRoleEvaluationSet[] }。失败码：ROLE_EVALUATION_INPUT_INVALID。 */
  'set.list': async (deps, _params, request) => {
    deps.authorize(request.principal, 'evaluation.read');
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
  'set.create': async (deps, _params, request) => {
    deps.authorize(request.principal, 'evaluation.manage');
    const input = createInputOf(await bodyOf(request));
    return created(deps.service.createSet(input, request.principal.actorId));
  },

  /** 入参：路径 setId。返回：200 PublicRoleEvaluationSet。失败码：ROLE_EVALUATION_SET_NOT_FOUND。 */
  'set.get': async (deps, params, request) => {
    deps.authorize(request.principal, 'evaluation.read');
    const setId = pathId(params.setId);
    const record = deps.get(setId);
    if (record === undefined) {
      throw new PlatformError('ROLE_EVALUATION_SET_NOT_FOUND', `评测集 ${setId} 不存在`);
    }
    return ok(deps.service.publicSetOf(record));
  },

  /** 入参：EditRoleEvaluationSetInput（expectedRevision 必填）。返回：200 PublicRoleEvaluationSet。
   *  失败码：ROLE_EVALUATION_INPUT_INVALID、ROLE_EVALUATION_SET_NOT_FOUND、ROLE_EVALUATION_REVISION_STALE、EVALUATION_SET_*。 */
  'set.edit': async (deps, params, request) => {
    deps.authorize(request.principal, 'evaluation.manage');
    const input = editInputOf(await bodyOf(request));
    return ok(deps.service.editSet(pathId(params.setId), input, request.principal.actorId));
  },

  /** 入参：{ expectedRevision: number }。返回：200 PublicRoleEvaluationSet。失败码：
   *  ROLE_EVALUATION_INPUT_INVALID、ROLE_EVALUATION_SET_NOT_FOUND、ROLE_EVALUATION_REVISION_STALE、EVALUATION_SET_*。 */
  'set.lock': async (deps, params, request) => {
    deps.authorize(request.principal, 'evaluation.manage');
    const body = await bodyOf(request);
    return ok(
      deps.service.lockSet(pathId(params.setId), body.expectedRevision as number, request.principal.actorId),
    );
  },

  /** 入参：{ runs: EvaluationRun[] }。返回：200 PromotionVerdict。失败码：ROLE_EVALUATION_INPUT_INVALID、
   *  ROLE_EVALUATION_SET_NOT_FOUND、EVALUATION_SET_NOT_LOCKED。 */
  'set.evaluate': async (deps, params, request) => {
    deps.authorize(request.principal, 'evaluation.manage');
    const body = await bodyOf(request);
    return ok(
      deps.service.evaluate(
        pathId(params.setId),
        body.runs as readonly EvaluationRun[],
        request.principal.actorId,
      ),
    );
  },

  /** 入参：路径 setId。返回：200 { items: RoleEvaluationRunView[] }。失败码：ROLE_EVALUATION_SET_NOT_FOUND。 */
  'set.runs': async (deps, params, request) => {
    deps.authorize(request.principal, 'evaluation.read');
    const setId = pathId(params.setId);
    if (deps.get(setId) === undefined) {
      throw new PlatformError('ROLE_EVALUATION_SET_NOT_FOUND', `评测集 ${setId} 不存在`);
    }
    return ok({ items: deps.runListFor(setId).map(runViewOf) });
  },

  /** 入参：query roleId/scenarioId 必填。返回：200 { verdict: PromotionVerdict | null }。
   *  失败码：ROLE_EVALUATION_INPUT_INVALID。 */
  'verdict.latest': async (deps, _params, request) => {
    deps.authorize(request.principal, 'evaluation.read');
    const roleId = queryText(request.query, 'roleId') ?? '';
    const scenarioId = queryText(request.query, 'scenarioId') ?? '';
    return ok({ verdict: deps.service.latestVerdict(roleId, scenarioId) ?? null });
  },

  /** 入参：query roleId/scenarioId 必填。返回：200 PromotionGate。失败码：ROLE_EVALUATION_INPUT_INVALID。 */
  'gate.get': async (deps, _params, request) => {
    deps.authorize(request.principal, 'evaluation.read');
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
  if (match === null) return null;
  return ROUTE_HANDLERS[match.op](deps, match.params, request);
};
