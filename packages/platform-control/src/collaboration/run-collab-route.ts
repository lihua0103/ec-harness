/** run 协作视图 HTTP 路由（EL-13）：只做方法与路径匹配与响应装配；鉴权（run/work 同租户读取、
 *  work.edit）与权威记录读取全在挂接方注入的 access 内完成，本模块不读库、不自行造数据。
 *
 *  合同（工作台 api.ts runCollabView 先行实现）：
 *    GET /api/runs/:id/collab-view → 200 {runId, workId, canCorrect, collabEnabled, summary}
 *  错误原样抛出，状态码由挂接方按 http-error-status.ts 的例外表映射。
 */
import type { Principal } from '../policy.js';
import {
  buildRunCollabViewResponse,
  type RunCollabViewRecords,
  type RunCollabViewResponse,
} from './run-collab-view.js';

/** 封闭匹配结果：只含路径参数。 */
export interface RunCollabViewRouteMatch {
  runId: string;
}

/** 路由匹配：入参是 pathname 的分段（可带 `api` 前缀），不是 run 协作视图路由即返回 null。 */
export const matchRunCollabViewRoute = (
  method: string,
  segments: readonly string[],
): RunCollabViewRouteMatch | null => {
  const rest = segments[0] === 'api' ? segments.slice(1) : segments;
  if (method !== 'GET' || rest.length !== 3 || rest[0] !== 'runs' || rest[2] !== 'collab-view') return null;
  const runId = rest[1];
  return typeof runId === 'string' && runId !== '' ? { runId } : null;
};

/** 挂接方注入的读取面：服务端同租户读取授权与权威记录装配，不可见/越权按既有错误原样抛出。 */
export interface RunCollabViewAccess {
  recordsOf(principal: Principal, runId: string): RunCollabViewRecords;
}

/** 挂接方给的最小请求描述：只取路由要用的部分，不绑定 IncomingMessage。 */
export interface RunCollabViewRouteRequest {
  principal: Principal;
}

/** 路由结果：固定 200（越权/不存在按异常走错误表，不落入本形状）。 */
export interface RunCollabViewRouteResult {
  status: number;
  body: RunCollabViewResponse;
}

/** 入口：匹配不到 run 协作视图路由返回 null；匹配到就装配，错误原样抛给挂接方。 */
export const handleRunCollabViewRequest = (
  access: RunCollabViewAccess,
  runId: string,
  request: RunCollabViewRouteRequest,
  env: NodeJS.ProcessEnv = process.env,
): RunCollabViewRouteResult => ({
  status: 200,
  body: buildRunCollabViewResponse(access.recordsOf(request.principal, runId), env),
});
