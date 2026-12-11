/** 交付四轴事实的 HTTP 路由（DLV-03）：只做方法与路径匹配、入参解析与响应形状；鉴权、按轴校验与
 *  落库全在 delivery-facts-service.ts，本模块不读库、不自行造视图。
 *
 *  合同（工作台面板按此先行实现）：
 *    GET /api/delivery-packages/:id/facts            → DeliveryFactsView（四轴各自可缺、无总体结论）
 *    PUT /api/delivery-packages/:id/facts/:axis      → DeliveryFactsView（请求体即该轴的状态与证据）
 *    GET /api/delivery-facts?axis=&state=&offset=&limit= → { items, total }
 *  PlatformError 原样抛出，状态码由挂接方按 http-error-status.ts 的例外表映射。
 *  http.ts 的挂接由后续任务完成。 */
import { PlatformError } from '../registry.js';
import type { Principal } from '../policy.js';
import type { DeliveryFactInput, DeliveryFactsService } from './delivery-facts-service.js';

/** 封闭的操作名：每个 op 对应一条方法与路径，路由匹配只产出这里列出的值。 */
export type DeliveryFactsRouteOp = 'facts.get' | 'facts.record' | 'facts.byAxis';

/** 路径参数：包 id 与轴名，由匹配结果决定。 */
export interface DeliveryFactsRouteParams {
  packageId?: string;
  axis?: string;
}

export interface DeliveryFactsRouteMatch {
  op: DeliveryFactsRouteOp;
  params: DeliveryFactsRouteParams;
}

/** 路由匹配：入参是 pathname 的分段（可带 `api` 前缀），不是交付事实路由即返回 null。 */
export const matchDeliveryFactsRoute = (
  method: string,
  segments: readonly string[],
): DeliveryFactsRouteMatch | null => {
  const rest = segments[0] === 'api' ? segments.slice(1) : segments;
  const [domain, id, action, tail] = rest;

  // 按轴列包：GET /api/delivery-facts?axis=&state=
  if (domain === 'delivery-facts' && rest.length === 1) {
    return method === 'GET' ? { op: 'facts.byAxis', params: {} } : null;
  }

  if (domain !== 'delivery-packages' || id === undefined) return null;
  // 某包四轴视图：GET /api/delivery-packages/:id/facts
  if (rest.length === 3 && action === 'facts' && method === 'GET') {
    return { op: 'facts.get', params: { packageId: id } };
  }
  // 分轴录入：PUT /api/delivery-packages/:id/facts/:axis
  if (rest.length === 4 && action === 'facts' && tail !== undefined && method === 'PUT') {
    return { op: 'facts.record', params: { packageId: id, axis: tail } };
  }
  return null;
};

/** 挂接方给的最小请求描述：只取路由要用的部分，不绑定 IncomingMessage。 */
export interface DeliveryFactsRouteRequest {
  method: string;
  segments: readonly string[];
  query: URLSearchParams;
  readJsonBody(): Promise<unknown>;
  principal: Principal;
}

/** 路由结果：状态码与 JSON 正文；null 由入口函数表示「不是交付事实路由」。 */
export interface DeliveryFactsRouteResult {
  status: number;
  body: unknown;
}

/** 请求体必须是对象；数组、null、标量都按入参非法拒绝。 */
const bodyOf = async (request: DeliveryFactsRouteRequest): Promise<DeliveryFactInput> => {
  const body = await request.readJsonBody();
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new PlatformError('DELIVERY_FACT_INVALID', '请求体必须是对象');
  }
  return body as DeliveryFactInput;
};

/** query 文本：缺失与空串都按未给处理。 */
const queryText = (query: URLSearchParams, name: string): string | undefined => {
  const value = query.get(name);
  return value === null || value === '' ? undefined : value;
};

/** query 整数：未给返回 undefined，给了就必须是十进制整数，否则按分页参数非法拒绝。 */
const queryNumber = (query: URLSearchParams, name: string): number | undefined => {
  const text = queryText(query, name);
  if (text === undefined) return undefined;
  const value = Number(text);
  if (!Number.isInteger(value)) throw new PlatformError('DELIVERY_FACT_QUERY_INVALID', name);
  return value;
};

/** 入口：匹配不到交付事实路由返回 null；匹配到就分发，错误原样抛给挂接方。 */
export const handleDeliveryFactsRequest = async (
  service: DeliveryFactsService,
  request: DeliveryFactsRouteRequest,
): Promise<DeliveryFactsRouteResult | null> => {
  const match = matchDeliveryFactsRoute(request.method, request.segments);
  if (match === null) return null;
  const { packageId, axis } = match.params;
  switch (match.op) {
    case 'facts.get':
      return { status: 200, body: service.factsOf(packageId ?? '', request.principal) };
    case 'facts.record':
      return {
        status: 200,
        body: service.record(packageId ?? '', axis ?? '', await bodyOf(request), request.principal),
      };
    case 'facts.byAxis': {
      const state = queryText(request.query, 'state');
      if (state === undefined) throw new PlatformError('DELIVERY_FACT_QUERY_INVALID', 'state');
      const limit = queryNumber(request.query, 'limit');
      const offset = queryNumber(request.query, 'offset');
      return {
        status: 200,
        body: service.byAxis(
          queryText(request.query, 'axis') ?? '',
          state,
          request.principal,
          { ...(limit === undefined ? {} : { limit }), ...(offset === undefined ? {} : { offset }) },
        ),
      };
    }
  }
};
