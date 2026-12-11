/** 候选工件来源登记的 HTTP 路由（DLV-04）：只做方法与路径匹配、路径参数解码与响应形状；
 *  八段判定、存取与鉴权全在 candidate-provenance-service.ts，本模块不读库、不自行造视图。
 *
 *  合同（工作台面板按此先行实现）：
 *    GET /api/runs/:runId/artifacts/:name/provenance → CandidateProvenanceView（八段各自状态与逐段完备度）
 *  路径参数逐个 decodeURIComponent，解不出即 CANDIDATE_PROVENANCE_INPUT_INVALID。
 *  PlatformError 原样抛出，状态码由挂接方按 http-error-status.ts 的例外表映射。
 *  http.ts 的挂接由后续任务完成。 */
import { PlatformError } from '../registry.js';
import type { Principal } from '../policy.js';
import type { CandidateProvenanceService } from './candidate-provenance-service.js';

/** 封闭的操作名：每个 op 对应一条方法与路径，路由匹配只产出这里列出的值。 */
export type CandidateProvenanceRouteOp = 'provenance.get';

/** 路径参数：运行 id 与工件名，解码后的原文。 */
export interface CandidateProvenanceRouteParams {
  runId?: string;
  artifactName?: string;
}

export interface CandidateProvenanceRouteMatch {
  op: CandidateProvenanceRouteOp;
  params: CandidateProvenanceRouteParams;
}

/** 路由匹配：入参是 pathname 的分段（可带 `api` 前缀），不是本路由即返回 null；参数保持编码原文。 */
export const matchCandidateProvenanceRoute = (
  method: string,
  segments: readonly string[],
): CandidateProvenanceRouteMatch | null => {
  const rest = segments[0] === 'api' ? segments.slice(1) : segments;
  const [domain, runId, artifacts, artifactName, tail] = rest;
  if (domain !== 'runs' || rest.length !== 5) return null;
  if (artifacts !== 'artifacts' || tail !== 'provenance' || method !== 'GET') return null;
  if (runId === undefined || artifactName === undefined) return null;
  return { op: 'provenance.get', params: { runId, artifactName } };
};

/** 挂接方给的最小请求描述：只取路由要用的部分，不绑定 IncomingMessage。 */
export interface CandidateProvenanceRouteRequest {
  method: string;
  segments: readonly string[];
  query: URLSearchParams;
  readJsonBody(): Promise<unknown>;
  principal: Principal;
}

/** 路由结果：状态码与 JSON 正文；null 由入口函数表示「不是本路由」。 */
export interface CandidateProvenanceRouteResult {
  status: number;
  body: unknown;
}

/** 路径参数解码：解不出即入参非法，错误带字段名。 */
const decodeParam = (value: string, field: string): string => {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new PlatformError('CANDIDATE_PROVENANCE_INPUT_INVALID', field);
  }
};

/** 入口：匹配不到本路由返回 null；匹配到就分发，错误原样抛给挂接方。 */
export const handleCandidateProvenanceRequest = (
  service: CandidateProvenanceService,
  request: CandidateProvenanceRouteRequest,
): CandidateProvenanceRouteResult | null => {
  const match = matchCandidateProvenanceRoute(request.method, request.segments);
  if (match === null) return null;
  // 先鉴权再碰路径参数：未认证的调用方拿不到解码结果与解码错误。
  service.authorizeRead(request.principal);
  const runId = decodeParam(match.params.runId ?? '', 'runId');
  const artifactName = decodeParam(match.params.artifactName ?? '', 'artifactName');
  return { status: 200, body: service.provenanceOf(runId, artifactName, request.principal) };
};
