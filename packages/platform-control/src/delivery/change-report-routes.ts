/** 差异报告的 HTTP 路由（DLV-06）：只做方法与路径匹配、入参解析与响应形状；事实构造与分类全在
 *  change-report-service.ts，本模块不读库、不自行造视图。
 *
 *  合同（工作台面板按此先行实现）：
 *    GET /api/runs/:runId/change-report?against=<runId> → 200 ChangeReportView
 *  PlatformError 原样抛出，状态码由挂接方按 http-error-status.ts 的例外表映射。
 *  http.ts 的挂接由后续任务完成。 */
import { PlatformError } from '../registry.js';
import type { PlatformAction, Principal } from '../policy.js';
import type { ChangeReportService, ChangeReportView } from './change-report-service.js';

/** 路由匹配结果：只有 runId 一个路径参数。 */
export interface ChangeReportRouteParams {
  runId?: string;
}

export interface ChangeReportRouteMatch {
  params: ChangeReportRouteParams;
}

/** 路由匹配：入参是 pathname 的分段（可带 `api` 前缀），不是差异报告路由即返回 null。
 *  只认 GET /api/runs/:runId/change-report；方法与形状不符一律不匹配。 */
export const matchChangeReportRoute = (
  method: string,
  segments: readonly string[],
): ChangeReportRouteMatch | null => {
  const rest = segments[0] === 'api' ? segments.slice(1) : segments;
  const [domain, runId, action] = rest;
  if (rest.length !== 3 || domain !== 'runs' || runId === undefined || action !== 'change-report') return null;
  if (method !== 'GET') return null;
  return { params: { runId } };
};

/** 挂接方给的最小请求描述：只取路由要用的部分，不绑定 IncomingMessage。 */
export interface ChangeReportRouteRequest {
  method: string;
  segments: readonly string[];
  query: URLSearchParams;
  readJsonBody(): Promise<unknown>;
  principal: Principal;
}

/** 路由结果：状态码与 JSON 正文；null 由入口函数表示「不是差异报告路由」。 */
export interface ChangeReportRouteResult {
  status: number;
  body: unknown;
}

/** 路由依赖：报告服务与鉴权口；鉴权先于任何 Run 读取。 */
export interface ChangeReportRouteDeps {
  service: ChangeReportService;
  authorize(principal: Principal, action: PlatformAction): void;
}

/** query 文本：缺失与空串都按未给处理。 */
const queryText = (query: URLSearchParams, name: string): string | undefined => {
  const value = query.get(name);
  return value === null || value === '' ? undefined : value;
};

/** 缺 against：报告要有比较对象，缺省即请求不完整。 */
const targetRequired = (): PlatformError => new PlatformError('CHANGE_REPORT_TARGET_REQUIRED', 'against');

/** 自己和自己比没有意义，也掩盖了调用方取错 id：按入参不合法（400）拒绝，不落到 409。 */
const targetSame = (runId: string): PlatformError => new PlatformError('CHANGE_REPORT_TARGET_INVALID', runId);

/** 入口：匹配不到差异报告路由返回 null；匹配到就鉴权、取 against、调服务，错误原样抛给挂接方。 */
export const handleChangeReportRequest = async (
  deps: ChangeReportRouteDeps,
  request: ChangeReportRouteRequest,
): Promise<ChangeReportRouteResult | null> => {
  const match = matchChangeReportRoute(request.method, request.segments);
  if (match === null) return null;
  deps.authorize(request.principal, 'run.read');
  const runId = match.params.runId ?? '';
  const against = queryText(request.query, 'against');
  if (against === undefined) throw targetRequired();
  if (against === runId) throw targetSame(runId);
  const body: ChangeReportView = deps.service.report(runId, against, request.principal);
  return { status: 200, body };
};
