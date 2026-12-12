/** 训练控制面 HTTP 路由（U-01～U-04）：只做方法与路径匹配、入参解析与响应形状；鉴权、业务规则与
 *  修订号比对全在 training-http-service.ts，本模块不读台账、不自行造视图。
 *
 *  合同（工作台面板按此先行实现）：
 *    GET  /api/training/projects                        → { items: ProjectView[] }
 *    POST /api/training/projects                        → 201 ProjectView
 *    GET  /api/training/projects/:id                    → ProjectView
 *    POST /api/training/projects/:id/baseline           → ProjectView
 *    POST /api/training/projects/:id/baseline/recompute → ProjectView
 *    POST /api/training/projects/:id/transition         → ProjectView
 *    POST /api/training/projects/:id/als-exemption      → ProjectView（U-01 ALS 豁免裁定）
 *    GET  /api/training/rounds?projectId=               → { items: RoundView[] }
 *    POST /api/training/rounds                          → 201 RoundView
 *    GET  /api/training/rounds/:id                      → RoundView（带 missingGates）
 *    POST /api/training/rounds/:id/transition|stop|acceptance|process-audit|classification-coverage → RoundView
 *    GET  /api/training/rounds/:id/classification-items  → { items: ClassificationItem[] }（U-04 差异复盘清单）
 *    POST /api/training/rounds/:id/classification-items  → RoundView（录一条，itemId 重复即覆盖）
 *    GET  /api/training/rounds/:id/score-report          → ScoreReport（U-06 评分报告：三列/分层/误报/门）
 *    POST /api/training/rounds/:id/arms                 → 201 ArmView
 *    POST /api/training/arms/:id/bind|transition|score  → ArmView
 *    GET  /api/training/rounds/:id/delta?metric=        → ArmDelta
 *  PlatformError 与 TrainingError 原样抛出，状态码由挂接方按 http-error-status.ts 的例外表映射。
 *  http.ts 的挂接由后续任务完成。 */
import { PlatformError } from '../registry.js';
import type { Principal } from '../policy.js';
import type { ArmMode, ArmState, BaselineItem, RoundKind, ScoreColumn, TrainingRoundState, TrainingProjectState } from '../training.js';
import type {
  ArmBinding,
  ArmPlanSpec,
  RegisterProjectInput,
  TrainingService,
} from './training-http-service.js';

/** 封闭的操作名：每个 op 对应一条方法与路径，路由匹配只产出这里列出的值。 */
export type TrainingRouteOp =
  | 'project.list'
  | 'project.get'
  | 'project.register'
  | 'project.baseline.freeze'
  | 'project.baseline.recompute'
  | 'project.transition'
  | 'project.alsExemption'
  | 'round.list'
  | 'round.get'
  | 'round.create'
  | 'round.transition'
  | 'round.stop'
  | 'round.acceptance'
  | 'round.processAudit'
  | 'round.classificationCoverage'
  | 'round.classificationItems.list'
  | 'round.classificationItems.record'
  | 'round.scoreReport'
  | 'round.armPlan'
  | 'round.delta'
  | 'arm.bind'
  | 'arm.transition'
  | 'arm.score';

/** 路径参数：哪个域带哪个 id，由匹配结果决定。 */
export interface TrainingRouteParams {
  projectId?: string;
  roundId?: string;
  armId?: string;
}

export interface TrainingRouteMatch {
  op: TrainingRouteOp;
  params: TrainingRouteParams;
}

/** 轮次下的 POST 子动作：只收写动作，delta 单独按 GET 匹配。 */
const ROUND_ACTIONS: Readonly<Record<string, TrainingRouteOp>> = {
  transition: 'round.transition',
  stop: 'round.stop',
  acceptance: 'round.acceptance',
  'process-audit': 'round.processAudit',
  'classification-coverage': 'round.classificationCoverage',
  'classification-items': 'round.classificationItems.record',
  arms: 'round.armPlan',
};

/** 臂下的 POST 子动作。 */
const ARM_ACTIONS: Readonly<Record<string, TrainingRouteOp>> = {
  bind: 'arm.bind',
  transition: 'arm.transition',
  score: 'arm.score',
};

/** 路由匹配：入参是 pathname 的分段（可带 `api` 前缀），不是训练路由即返回 null。 */
export const matchTrainingRoute = (method: string, segments: readonly string[]): TrainingRouteMatch | null => {
  const rest = segments[0] === 'api' ? segments.slice(1) : segments;
  if (rest[0] !== 'training') return null;
  const [, domain, id, action, tail] = rest;

  if (domain === 'projects') {
    if (rest.length === 2) {
      if (method === 'GET') return { op: 'project.list', params: {} };
      if (method === 'POST') return { op: 'project.register', params: {} };
      return null;
    }
    if (id === undefined) return null;
    if (rest.length === 3 && method === 'GET') return { op: 'project.get', params: { projectId: id } };
    if (rest.length === 4 && method === 'POST') {
      if (action === 'baseline') return { op: 'project.baseline.freeze', params: { projectId: id } };
      if (action === 'transition') return { op: 'project.transition', params: { projectId: id } };
      if (action === 'als-exemption') return { op: 'project.alsExemption', params: { projectId: id } };
      return null;
    }
    if (rest.length === 5 && action === 'baseline' && tail === 'recompute' && method === 'POST') {
      return { op: 'project.baseline.recompute', params: { projectId: id } };
    }
    return null;
  }

  if (domain === 'rounds') {
    if (rest.length === 2) {
      if (method === 'GET') return { op: 'round.list', params: {} };
      if (method === 'POST') return { op: 'round.create', params: {} };
      return null;
    }
    if (id === undefined) return null;
    if (rest.length === 3 && method === 'GET') return { op: 'round.get', params: { roundId: id } };
    if (rest.length === 4 && action !== undefined) {
      if (method === 'GET' && action === 'delta') return { op: 'round.delta', params: { roundId: id } };
      if (method === 'GET' && action === 'classification-items') {
        return { op: 'round.classificationItems.list', params: { roundId: id } };
      }
      if (method === 'GET' && action === 'score-report') {
        return { op: 'round.scoreReport', params: { roundId: id } };
      }
      if (method === 'POST') {
        const op = ROUND_ACTIONS[action];
        if (op !== undefined) return { op, params: { roundId: id } };
      }
    }
    return null;
  }

  if (domain === 'arms' && rest.length === 4 && id !== undefined && action !== undefined && method === 'POST') {
    const op = ARM_ACTIONS[action];
    if (op !== undefined) return { op, params: { armId: id } };
  }
  return null;
};

/** 挂接方给的最小请求描述：只取路由要用的部分，不绑定 IncomingMessage。 */
export interface TrainingRouteRequest {
  method: string;
  segments: readonly string[];
  query: URLSearchParams;
  readJsonBody(): Promise<unknown>;
  principal: Principal;
}

/** 路由结果：状态码与 JSON 正文；null 由入口函数表示「不是训练路由」。 */
export interface TrainingRouteResult {
  status: number;
  body: unknown;
}

/** 入参形状不符：与服务层同一个失败码，挂接方映射 400。 */
const invalid = (detail: string): PlatformError => new PlatformError('TRAINING_INPUT_INVALID', detail);

/** 请求体必须是对象；数组、null、标量都按入参非法拒绝。 */
const bodyOf = async (request: TrainingRouteRequest): Promise<Record<string, unknown>> => {
  const body = await request.readJsonBody();
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw invalid('请求体必须是对象');
  return body as Record<string, unknown>;
};

/** query 文本：缺失与空串都按未给处理（列表不带 projectId 即全部）。 */
const queryText = (query: URLSearchParams, name: string): string | undefined => {
  const value = query.get(name);
  return value === null || value === '' ? undefined : value;
};

/** 路径参数取值：缺省给空串，由服务层的必填校验统一报 TRAINING_INPUT_INVALID。 */
const pathId = (value: string | undefined): string => value ?? '';

const registerInputOf = (body: Record<string, unknown>): RegisterProjectInput => ({
  codeName: body.codeName as string,
  controlledDir: body.controlledDir as string,
  inputs: body.inputs as RegisterProjectInput['inputs'],
  ...(body.masterDigest === undefined ? {} : { masterDigest: body.masterDigest as string }),
  ...(body.alsExemption === undefined ? {} : { alsExemption: body.alsExemption as RegisterProjectInput['alsExemption'] }),
});

/** ALS 豁免裁定入参：状态与理由的形状校验由服务层做，路由只透传。 */
const alsExemptionOf = (body: Record<string, unknown>): unknown => ({
  status: body.status,
  ...(body.reason === undefined ? {} : { reason: body.reason }),
});

const baselineOf = (body: Record<string, unknown>): Record<string, BaselineItem> =>
  body.baseline as Record<string, BaselineItem>;

const projectTransitionOf = (body: Record<string, unknown>): { to: TrainingProjectState; expectedRevision: string } => ({
  to: body.to as TrainingProjectState,
  expectedRevision: body.expectedRevision as string,
});

const roundCreateOf = (body: Record<string, unknown>): { projectId: string; kind: RoundKind } => ({
  projectId: body.projectId as string,
  kind: body.kind as RoundKind,
});

const roundTransitionOf = (body: Record<string, unknown>): { to: TrainingRoundState; expectedRevision: string } => ({
  to: body.to as TrainingRoundState,
  expectedRevision: body.expectedRevision as string,
});

const roundStopOf = (body: Record<string, unknown>): { event: string; expectedRevision: string } => ({
  event: body.event as string,
  expectedRevision: body.expectedRevision as string,
});

const acceptanceOf = (body: Record<string, unknown>): { key: string; verdict: string; expectedRevision: string } => ({
  key: body.key as string,
  verdict: body.verdict as string,
  expectedRevision: body.expectedRevision as string,
});

const processAuditOf = (body: Record<string, unknown>): { done: boolean; expectedRevision: string } => ({
  done: body.done as boolean,
  expectedRevision: body.expectedRevision as string,
});

const coverageOf = (body: Record<string, unknown>): { coverage: number; expectedRevision: string } => ({
  coverage: body.coverage as number,
  expectedRevision: body.expectedRevision as string,
});

/** 差异复盘入参：分类/处置白名单与 itemId 必填由服务层校验，路由只透传。 */
const classificationItemOf = (body: Record<string, unknown>): unknown => ({
  itemId: body.itemId,
  category: body.category,
  disposition: body.disposition,
  ...(body.evidenceRef === undefined ? {} : { evidenceRef: body.evidenceRef }),
});

const armPlanOf = (body: Record<string, unknown>): { knowledgeMode: ArmMode; spec: ArmPlanSpec } => ({
  knowledgeMode: body.knowledgeMode as ArmMode,
  // 合同里 spec 可选：缺省即不带任何冻结项，交给服务层的规格归一。
  spec: (body.spec ?? {}) as ArmPlanSpec,
});

/** 绑定入参：合同把五项指纹直接放在请求体里（没有再包一层 binding）。 */
const armBindingOf = (body: Record<string, unknown>): ArmBinding => body as unknown as ArmBinding;

const armTransitionOf = (body: Record<string, unknown>): { to: ArmState; expectedRevision: string } => ({
  to: body.to as ArmState,
  expectedRevision: body.expectedRevision as string,
});

/** 臂评分入参：score 之外可带 column 归列（U-06），形状校验由服务层做。 */
const armScoreOf = (body: Record<string, unknown>): { score: Record<string, number | null>; column?: ScoreColumn } => ({
  score: body.score as Record<string, number | null>,
  ...(body.column === undefined ? {} : { column: body.column as ScoreColumn }),
});

const ok = (body: unknown): TrainingRouteResult => ({ status: 200, body });
const created = (body: unknown): TrainingRouteResult => ({ status: 201, body });

type RouteHandler = (
  service: TrainingService,
  params: TrainingRouteParams,
  request: TrainingRouteRequest,
) => Promise<TrainingRouteResult>;

/** 分发表：每个 op 一个短处理函数，只做「取入参 → 调服务 → 定状态码」。 */
const ROUTE_HANDLERS: Readonly<Record<TrainingRouteOp, RouteHandler>> = {
  'project.list': async (service, _params, request) => ok({ items: service.listProjects(request.principal) }),
  'project.get': async (service, params, request) =>
    ok(service.getProject(pathId(params.projectId), request.principal)),
  'project.register': async (service, _params, request) =>
    created(service.registerProject(registerInputOf(await bodyOf(request)), request.principal)),
  'project.baseline.freeze': async (service, params, request) =>
    ok(service.freezeBaseline(pathId(params.projectId), baselineOf(await bodyOf(request)), request.principal)),
  'project.baseline.recompute': async (service, params, request) =>
    ok(service.recomputeBaseline(pathId(params.projectId), baselineOf(await bodyOf(request)), request.principal)),
  'project.transition': async (service, params, request) => {
    const body = projectTransitionOf(await bodyOf(request));
    return ok(service.transitionProject(pathId(params.projectId), body.to, body.expectedRevision, request.principal));
  },
  'project.alsExemption': async (service, params, request) =>
    ok(service.setAlsExemption(pathId(params.projectId), alsExemptionOf(await bodyOf(request)), request.principal)),
  'round.list': async (service, _params, request) =>
    ok({ items: service.listRounds(queryText(request.query, 'projectId'), request.principal) }),
  'round.get': async (service, params, request) => ok(service.getRound(pathId(params.roundId), request.principal)),
  'round.create': async (service, _params, request) => {
    const body = roundCreateOf(await bodyOf(request));
    return created(service.createRound(body.projectId, body.kind, request.principal));
  },
  'round.transition': async (service, params, request) => {
    const body = roundTransitionOf(await bodyOf(request));
    return ok(service.transitionRound(pathId(params.roundId), body.to, body.expectedRevision, request.principal));
  },
  'round.stop': async (service, params, request) => {
    const body = roundStopOf(await bodyOf(request));
    return ok(service.stopRound(pathId(params.roundId), body.event, body.expectedRevision, request.principal));
  },
  'round.acceptance': async (service, params, request) => {
    const body = acceptanceOf(await bodyOf(request));
    return ok(service.setAcceptance(pathId(params.roundId), body.key, body.verdict, body.expectedRevision, request.principal));
  },
  'round.processAudit': async (service, params, request) => {
    const body = processAuditOf(await bodyOf(request));
    return ok(service.markProcessAudit(pathId(params.roundId), body.done, body.expectedRevision, request.principal));
  },
  'round.classificationCoverage': async (service, params, request) => {
    const body = coverageOf(await bodyOf(request));
    return ok(service.setClassificationCoverage(pathId(params.roundId), body.coverage, body.expectedRevision, request.principal));
  },
  'round.classificationItems.list': async (service, params, request) =>
    ok({ items: service.listClassificationItems(pathId(params.roundId), request.principal) }),
  'round.classificationItems.record': async (service, params, request) => {
    const body = classificationItemOf(await bodyOf(request));
    return ok(service.recordClassificationItem(pathId(params.roundId), body, request.principal));
  },
  'round.scoreReport': async (service, params, request) =>
    ok(service.getScoreReport(pathId(params.roundId), request.principal)),
  'round.armPlan': async (service, params, request) => {
    const body = armPlanOf(await bodyOf(request));
    return created(service.planArms(pathId(params.roundId), body.knowledgeMode, body.spec, request.principal));
  },
  'round.delta': async (service, params, request) => {
    const delta = service.armDelta(pathId(params.roundId), queryText(request.query, 'metric') ?? '', request.principal);
    // 台账缺一臂分时给 undefined；对外统一成「三项皆 null」的增量视图，不把缺分伪装成 0。
    return ok(delta ?? { off: null, on: null, delta: null });
  },
  'arm.bind': async (service, params, request) =>
    ok(service.bindArm(pathId(params.armId), armBindingOf(await bodyOf(request)), request.principal)),
  'arm.transition': async (service, params, request) => {
    const body = armTransitionOf(await bodyOf(request));
    return ok(service.transitionArm(pathId(params.armId), body.to, body.expectedRevision, request.principal));
  },
  'arm.score': async (service, params, request) => {
    const body = armScoreOf(await bodyOf(request));
    return ok(service.scoreArm(pathId(params.armId), body.score, request.principal, body.column === undefined ? {} : { column: body.column }));
  },
};

/** 入口：匹配不到训练路由返回 null；匹配到就分发，错误原样抛给挂接方。 */
export const handleTrainingRequest = async (
  service: TrainingService,
  request: TrainingRouteRequest,
): Promise<TrainingRouteResult | null> => {
  const match = matchTrainingRoute(request.method, request.segments);
  if (match === null) return null;
  return ROUTE_HANDLERS[match.op](service, match.params, request);
};
