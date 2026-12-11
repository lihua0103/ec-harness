/** 完整性分母与就绪条件的 HTTP 路由（DLV-07）：只做方法与路径匹配、入参解析与响应形状；鉴权、
 *  校验与落库全在 readiness-service.ts，本模块不读库、不自行造视图。
 *
 *  合同（工作台面板按此先行实现）：
 *    POST /api/apps/:appId/ready-conditions            → 201 { condition }
 *    GET  /api/apps/:appId/ready-conditions?version=   → 200 { condition }
 *    GET  /api/works/:workId/readiness?version=        → 200 ReadinessView
 *    POST /api/works/:workId/readiness/observations    → 201 { observation }
 *  路径参数按 decodeURIComponent 解码，解码失败抛 READY_INPUT_INVALID。
 *  PlatformError 原样抛出，状态码由挂接方按 http-error-status.ts 的例外表映射。
 *  http.ts 的挂接由后续任务完成。 */
import { PlatformError } from '../registry.js';
import type { Principal } from '../policy.js';
import type {
  ReadinessObservationInput,
  ReadinessService,
  ReadyConditionInput,
} from './readiness-service.js';

/** 封闭的操作名：每个 op 对应一条方法与路径，路由匹配只产出这里列出的值。 */
export type ReadinessRouteOp =
  | 'condition.register'
  | 'condition.get'
  | 'readiness.get'
  | 'readiness.observe';

/** 路径参数：应用 id 或 Work id，由匹配结果决定。 */
export interface ReadinessRouteParams {
  appId?: string;
  workId?: string;
}

export interface ReadinessRouteMatch {
  op: ReadinessRouteOp;
  params: ReadinessRouteParams;
}

/** 挂接方给的最小请求描述：只取路由要用的部分，不绑定 IncomingMessage。 */
export interface ReadinessRouteRequest {
  method: string;
  segments: readonly string[];
  query: URLSearchParams;
  readJsonBody(): Promise<unknown>;
  principal: Principal;
}

/** 路由结果：状态码与 JSON 正文；null 由入口函数表示「不是就绪路由」。 */
export interface ReadinessRouteResult {
  status: number;
  body: unknown;
}

/** 路由匹配：入参是 pathname 的分段（可带 `api` 前缀），不是就绪路由即返回 null。 */
export const matchReadinessRoute = (
  method: string,
  segments: readonly string[],
): ReadinessRouteMatch | null => {
  const rest = segments[0] === 'api' ? segments.slice(1) : segments;
  const [domain, id, action, tail] = rest;

  // 应用的就绪条件：POST 登记新版本、GET 取某版本或最新。
  if (domain === 'apps' && rest.length === 3 && id !== undefined && action === 'ready-conditions') {
    if (method === 'POST') return { op: 'condition.register', params: { appId: id } };
    if (method === 'GET') return { op: 'condition.get', params: { appId: id } };
    return null;
  }

  if (domain !== 'works' || id === undefined || action !== 'readiness') return null;
  // Work 的就绪评估：GET 取当前或指定版本条件的评估结果。
  if (rest.length === 3 && method === 'GET') return { op: 'readiness.get', params: { workId: id } };
  // Work 的观察追加：POST 记一条按条目的观察。
  if (rest.length === 4 && tail === 'observations' && method === 'POST') {
    return { op: 'readiness.observe', params: { workId: id } };
  }
  return null;
};

/** 路径参数解码：非法百分号编码按入参非法拒绝。 */
const decodeParam = (value: string): string => {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new PlatformError('READY_INPUT_INVALID', '路径参数解码失败');
  }
};

/** query 文本：缺失与空串都按未给处理。 */
const queryText = (query: URLSearchParams, name: string): string | undefined => {
  const value = query.get(name);
  return value === null || value === '' ? undefined : value;
};

/** query 版本号：未给返回 undefined；给了就必须是正整数，否则按入参非法拒绝。 */
const queryVersion = (query: URLSearchParams): number | undefined => {
  const text = queryText(query, 'version');
  if (text === undefined) return undefined;
  const value = Number(text);
  if (!Number.isInteger(value) || value < 1) throw new PlatformError('READY_INPUT_INVALID', 'version');
  return value;
};

/** 请求体必须是对象；数组、null、标量都按入参非法拒绝。 */
const bodyOf = async <T>(request: ReadinessRouteRequest): Promise<T> => {
  const body = await request.readJsonBody();
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new PlatformError('READY_INPUT_INVALID', '请求体必须是对象');
  }
  return body as T;
};

/** 入口：匹配不到就绪路由返回 null；匹配到就分发，错误原样抛给挂接方。 */
export const handleReadinessRequest = async (
  service: ReadinessService,
  request: ReadinessRouteRequest,
): Promise<ReadinessRouteResult | null> => {
  const match = matchReadinessRoute(request.method, request.segments);
  if (match === null) return null;
  const { appId, workId } = match.params;
  switch (match.op) {
    case 'condition.register': {
      service.authorizeWrite(request.principal);
      const input = await bodyOf<ReadyConditionInput>(request);
      const condition = service.registerCondition(decodeParam(appId ?? ''), input, request.principal);
      return { status: 201, body: { condition } };
    }
    case 'condition.get': {
      service.authorizeRead(request.principal);
      const condition = service.conditionOf(
        decodeParam(appId ?? ''), request.principal, queryVersion(request.query),
      );
      return { status: 200, body: { condition } };
    }
    case 'readiness.get': {
      service.authorizeRead(request.principal);
      return {
        status: 200,
        body: service.readinessOf(decodeParam(workId ?? ''), request.principal, queryVersion(request.query)),
      };
    }
    case 'readiness.observe': {
      service.authorizeWrite(request.principal);
      const input = await bodyOf<ReadinessObservationInput>(request);
      return {
        status: 201,
        body: { observation: service.recordObservation(decodeParam(workId ?? ''), input, request.principal) },
      };
    }
    default:
      // 匹配只产出上面列出的 op；走到这里说明 op 不认识，按入参非法拒绝。
      throw new PlatformError('READY_INPUT_INVALID', `op=${String(match.op)}`);
  }
};
