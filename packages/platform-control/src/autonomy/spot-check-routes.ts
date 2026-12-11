/** 抽检控制面 HTTP 路由：把请求适配到抽检误判处置服务与样本列表读口——只做方法与路径匹配、
 *  入参归一与响应形状；鉴权与业务规则全在注入的服务方法里，本模块不装配服务、不读库。
 *
 *  合同（工作台面板按此先行实现）：
 *    GET  /api/spot-checks?state=&sourceKind=&limit=&offset= → { items: SpotCheckView[], total: number }
 *    POST /api/spot-checks/:id/verdict                       → { sample: SpotCheckView, applied: MisjudgmentApplied | null }
 *    POST /api/spot-checks/:id/apply                         → MisjudgmentApplied
 *    GET  /api/spot-checks/:id/affected                      → AffectedScope
 *  PlatformError 原样抛出，状态码由挂接方按 http-error-status.ts 映射。
 *  http.ts 的挂接由后续任务完成。 */
import { PlatformError } from '../registry.js';
import type { Principal } from '../policy.js';
import type {
  AffectedScope,
  MisjudgmentApplied,
  SpotCheckMisjudgmentAction,
  SpotCheckVerdictRequest,
  SpotCheckVerdictResult,
} from './spot-check-misjudgment.js';
import type {
  SpotCheckListFilter,
  SpotCheckPage,
  SpotCheckReason,
  SpotCheckRecord,
  SpotCheckSourceKind,
  SpotCheckStatus,
} from './spot-check-store.js';

/** 封闭的操作名：每个 op 对应一条方法与路径，路由匹配只产出这里列出的值。 */
export type SpotCheckRouteOp = 'sample.list' | 'sample.verdict' | 'sample.apply' | 'sample.affected';

/** 路径参数：样本号只有一条，由匹配结果决定。 */
export interface SpotCheckRouteParams {
  sampleId?: string;
}

export interface SpotCheckRouteMatch {
  op: SpotCheckRouteOp;
  params: SpotCheckRouteParams;
}

/** 样本下的 POST 子动作。 */
const POST_ACTIONS: Readonly<Record<string, SpotCheckRouteOp>> = {
  verdict: 'sample.verdict',
  apply: 'sample.apply',
};

/** 样本下的 GET 子动作。 */
const GET_ACTIONS: Readonly<Record<string, SpotCheckRouteOp>> = {
  affected: 'sample.affected',
};

/** 路径 id 解码：百分号编码解不开按入参非法拒绝，不把编码串原样带进服务。 */
const decodePathId = (value: string): string => {
  try {
    return decodeURIComponent(value);
  } catch {
    throw invalid(`sampleId=${value}`);
  }
};

/** 路由匹配：入参是 pathname 的分段（可带 `api` 前缀），不是抽检路由即返回 null。 */
export const matchSpotCheckRoute = (method: string, segments: readonly string[]): SpotCheckRouteMatch | null => {
  const rest = segments[0] === 'api' ? segments.slice(1) : segments;
  if (rest[0] !== 'spot-checks') return null;
  if (rest.length === 1) return method === 'GET' ? { op: 'sample.list', params: {} } : null;
  const [, id, action] = rest;
  if (rest.length !== 3 || id === undefined || action === undefined) return null;
  const table = method === 'POST' ? POST_ACTIONS : method === 'GET' ? GET_ACTIONS : undefined;
  const op = table?.[action];
  return op === undefined ? null : { op, params: { sampleId: decodePathId(id) } };
};

/** 挂接方给的最小请求描述：只取路由要用的部分，不绑定 IncomingMessage。 */
export interface SpotCheckRouteRequest {
  method: string;
  segments: readonly string[];
  query: URLSearchParams;
  readJsonBody(): Promise<unknown>;
  principal: Principal;
}

/** 路由结果：状态码与 JSON 正文；null 由入口函数表示「不是抽检路由」。 */
export interface SpotCheckRouteResult {
  status: number;
  body: unknown;
}

/** 路由依赖：处置服务的四个方法、列表读口与鉴权；由挂接方注入。 */
export interface SpotCheckRouteDeps {
  /** 路由层鉴权：read 给列表与受影响范围，verdict 给裁决与处置。 */
  authorize(principal: Principal, action: SpotCheckMisjudgmentAction): void;
  recordVerdict(
    sampleId: string,
    request: SpotCheckVerdictRequest,
    principal: Principal,
  ): Promise<SpotCheckVerdictResult>;
  apply(sampleId: string, principal: Principal): Promise<MisjudgmentApplied>;
  affected(sampleId: string, principal: Principal): AffectedScope;
  /** 样本列表读口：过滤条件已归一（含缺省与上限），挂接方直接交给 store。 */
  listSamples(filter: SpotCheckListFilter): SpotCheckPage;
}

/** 入参形状不符：服务层没有专门码，统一用控制面入参非法。 */
const invalid = (detail: string): PlatformError => new PlatformError('SPOT_CHECK_INPUT_INVALID', detail);

/** 请求体必须是对象；数组、null、标量都按入参非法拒绝。 */
const bodyOf = async (request: SpotCheckRouteRequest): Promise<Record<string, unknown>> => {
  const body = await request.readJsonBody();
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw invalid('请求体必须是对象');
  return body as Record<string, unknown>;
};

/** query 文本：缺失与空串都按未给处理。 */
const queryText = (query: URLSearchParams, name: string): string | undefined => {
  const value = query.get(name);
  return value === null || value === '' ? undefined : value;
};

/** 路径参数取值：缺省给空串，由服务层的必填校验统一报错。 */
const pathId = (value: string | undefined): string => value ?? '';

/** 列表窗口的缺省值与上限：limit 超出上限按上限截断，offset 超出上限按入参非法拒绝。 */
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const MAX_OFFSET = 1_000_000;

const STATES: readonly SpotCheckStatus[] = ['PENDING', 'CORRECT', 'MISJUDGED'];
const SOURCE_KINDS: readonly SpotCheckSourceKind[] = ['DECISION_AUDIT', 'DECISION_PACKAGE', 'AUTO_DISPOSITION'];

/** query 的封闭域取值：越界按入参非法拒绝，不悄悄忽略过滤条件。 */
const oneOfQuery = <T extends string>(value: string, allowed: readonly T[], field: string): T => {
  const hit = allowed.find((item) => item === value);
  if (hit === undefined) throw invalid(`${field}=${value}`);
  return hit;
};

/** query 的非负整数：缺失给缺省值，非整数或越界按入参非法拒绝。 */
const intOf = (query: URLSearchParams, name: string, fallback: number, min: number, max: number): number => {
  const value = queryText(query, name);
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) throw invalid(`${name}=${value}`);
  return parsed;
};

/** 列表过滤条件：state → status、sourceKind 原样，窗口按缺省与上限归一（limit 超出按上限截断，
 *  offset 超出上界按入参非法拒绝，避免把越界值交给 SQL）。 */
const listFilterOf = (query: URLSearchParams): SpotCheckListFilter => {
  const state = queryText(query, 'state');
  const sourceKind = queryText(query, 'sourceKind');
  return {
    ...(state === undefined ? {} : { status: oneOfQuery(state, STATES, 'state') }),
    ...(sourceKind === undefined ? {} : { sourceKind: oneOfQuery(sourceKind, SOURCE_KINDS, 'sourceKind') }),
    limit: Math.min(intOf(query, 'limit', DEFAULT_LIMIT, 1, Number.MAX_SAFE_INTEGER), MAX_LIMIT),
    offset: intOf(query, 'offset', 0, 0, MAX_OFFSET),
  };
};

/** 证据与下游对象：给了就必须是字符串数组，避免把标量当数组带进处置计划。 */
const stringListOf = (value: unknown, field: string): string[] => {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw invalid(`${field} 必须是字符串数组`);
  }
  return value as string[];
};

/** 自由文本字段的最大长度。 */
const MAX_TEXT_LENGTH = 2000;

/** 可选文本字段：null 与缺省同按未给（可空语义不变），给了就必须是不超过 2000 字的字符串，
 *  落库之前拒绝，避免在裁决已写入后才报错。 */
const optionalTextOf = (value: unknown, field: string): string | undefined => {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || value.length > MAX_TEXT_LENGTH) {
    throw invalid(`${field} 必须是不超过 ${MAX_TEXT_LENGTH} 字的字符串`);
  }
  return value;
};

/** 裁决入参：字段名与服务入参一致；verdict 必填且只能是两种结论之一。 */
const verdictRequestOf = (body: Record<string, unknown>): SpotCheckVerdictRequest => {
  const verdict = body.verdict;
  if (verdict !== 'CORRECT' && verdict !== 'MISJUDGED') throw invalid(`verdict=${String(verdict)}`);
  const note = optionalTextOf(body.note, 'note');
  const rootCause = optionalTextOf(body.rootCause, 'rootCause');
  return {
    verdict,
    ...(note === undefined ? {} : { note }),
    ...(rootCause === undefined ? {} : { rootCause }),
    ...(body.downstreamObjectIds === undefined
      ? {}
      : { downstreamObjectIds: stringListOf(body.downstreamObjectIds, 'downstreamObjectIds') }),
    ...(body.evidenceRefs === undefined ? {} : { evidenceRefs: stringListOf(body.evidenceRefs, 'evidenceRefs') }),
  };
};

const ok = (body: unknown): SpotCheckRouteResult => ({ status: 200, body });

/** 样本的对外视图：只给概要字段，不带 planJson（内含证据引用、根因与决定号）。 */
export interface SpotCheckView {
  sampleId: string;
  sourceKind: SpotCheckSourceKind;
  sourceRef: string;
  subject: string;
  level: string;
  reason: SpotCheckReason;
  status: SpotCheckStatus;
  verdictBy: string | null;
  verdictAt: string | null;
  verdictNote: string | null;
  sampledAt: string;
  appliedAt: string | null;
}

/** 契约：把一条样本记录收敛成对外视图，不展开处置计划。 */
export const spotCheckViewOf = (record: SpotCheckRecord): SpotCheckView => ({
  sampleId: record.sampleId,
  sourceKind: record.sourceKind,
  sourceRef: record.sourceRef,
  subject: record.subject,
  level: record.level,
  reason: record.reason,
  status: record.status,
  verdictBy: record.verdictBy,
  verdictAt: record.verdictAt,
  verdictNote: record.verdictNote,
  sampledAt: record.sampledAt,
  appliedAt: record.appliedAt,
});

type RouteHandler = (
  deps: SpotCheckRouteDeps,
  params: SpotCheckRouteParams,
  request: SpotCheckRouteRequest,
) => Promise<SpotCheckRouteResult>;

/** 裁决响应：样本走对外视图，处置汇总原样。 */
export interface SpotCheckVerdictView {
  sample: SpotCheckView;
  applied: MisjudgmentApplied | null;
}

/** 分发表：每个 op 一个短处理函数，只做「鉴权 → 取入参 → 调服务 → 定状态码」。 */
const ROUTE_HANDLERS: Readonly<Record<SpotCheckRouteOp, RouteHandler>> = {
  'sample.list': async (deps, _params, request) => {
    deps.authorize(request.principal, 'spot-check.read');
    const page = deps.listSamples(listFilterOf(request.query));
    return ok({ items: page.items.map(spotCheckViewOf), total: page.total });
  },
  'sample.verdict': async (deps, params, request) => {
    deps.authorize(request.principal, 'spot-check.verdict');
    const body = verdictRequestOf(await bodyOf(request));
    const result = await deps.recordVerdict(pathId(params.sampleId), body, request.principal);
    return ok({ sample: spotCheckViewOf(result.sample), applied: result.applied });
  },
  'sample.apply': async (deps, params, request) => {
    deps.authorize(request.principal, 'spot-check.verdict');
    return ok(await deps.apply(pathId(params.sampleId), request.principal));
  },
  'sample.affected': async (deps, params, request) => {
    deps.authorize(request.principal, 'spot-check.read');
    return ok(deps.affected(pathId(params.sampleId), request.principal));
  },
};

/** 入口：匹配不到抽检路由返回 null；匹配到就分发，错误原样抛给挂接方。 */
export const handleSpotCheckRequest = async (
  deps: SpotCheckRouteDeps,
  request: SpotCheckRouteRequest,
): Promise<SpotCheckRouteResult | null> => {
  const match = matchSpotCheckRoute(request.method, request.segments);
  if (match === null) return null;
  return ROUTE_HANDLERS[match.op](deps, match.params, request);
};
