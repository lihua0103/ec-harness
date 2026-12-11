/** 发现项回答的路由（issue-answer-routes）：纯路由模块，不持 http 服务器、不挂路由表。
 *
 *  只负责路径匹配、请求体形状校验、鉴权与调用注入的读/写端口；HTTP 状态与正文的映射由调用方
 *  按 http-error-status 的例外表处理（本模块只抛带 code 的 PlatformError）。
 *  成功返回与 GET /api/issues 条目同形的发现项，便于工作台就地替换。
 */
import { PlatformError } from '../registry.js';
import type { Principal } from '../policy.js';
import type { RunRecord } from '../store.js';
import type { RunFinding } from '../service.js';
import { issuesOfRun, type IssueAnswerRecord, type WorkbenchIssue } from './issues.js';

/** 匹配到的一条回答路由：路径里的 runId 与 findingKey 已解码。 */
export interface IssueRouteMatch {
  /** 发现项所属的 Run。 */
  readonly runId: string;
  /** 发现项的业务键。 */
  readonly findingKey: string;
}

/** 请求的抽象：调用方把方法、已切分的路径段、已解析的请求体与主体交给本模块。 */
export interface IssueRequest {
  readonly method: string;
  /** 已按 `/` 切分并去掉空段的路径段，形如 ['api','runs','run-1','findings','k-1','answer']。 */
  readonly segments: readonly string[];
  readonly body: unknown;
  readonly principal: Principal;
}

/** 处理结果：状态码与 JSON 正文；未匹配到本模块路由时返回 null，由调用方继续往下走。 */
export interface IssueResponse {
  readonly status: number;
  readonly body: unknown;
}

/** 回答路由需要的端口：鉴权、Run/发现项读口、回答读写与类别声明/工作创建人。 */
export interface IssueRouteDeps {
  authorize(principal: Principal, action: 'run.review'): void;
  getRun(runId: string, principal: Principal): RunRecord;
  findings(runId: string): RunFinding[];
  answersOf(runId: string): Readonly<Record<string, readonly IssueAnswerRecord[]>>;
  appendAnswer(input: {
    runId: string;
    findingKey: string;
    expectedRevision: number;
    answer: string;
    answeredBy: string;
    answeredAt: string;
  }): number;
  declaredIssueCategoriesOf?(appId: string): Readonly<Record<string, string>>;
  workCreatedByOf?(workId: string): string | null;
  /** 作答时刻来源；缺省用当前时间，测试可注入固定值。 */
  now?(): string;
}

/** 回答路由的固定路径形状：POST /api/runs/:runId/findings/:key/answer。 */
const ANSWER_SEGMENTS = 6;

/** 匹配回答路由：方法与路径形状都对上时返回解码后的 runId 与 findingKey，否则 null。
 *  路径段里的 key 按 decodeURIComponent 解码；解码失败抛 ISSUE_NOT_FOUND（路径里的键不可用）。 */
export function matchIssueRoute(method: string, segments: readonly string[]): IssueRouteMatch | null {
  if (method !== 'POST') return null;
  if (segments.length !== ANSWER_SEGMENTS) return null;
  if (segments[0] !== 'api' || segments[1] !== 'runs' || segments[3] !== 'findings' || segments[5] !== 'answer') return null;
  try {
    return {
      runId: decodeURIComponent(segments[2] ?? ''),
      findingKey: decodeURIComponent(segments[4] ?? ''),
    };
  } catch {
    throw new PlatformError('ISSUE_NOT_FOUND', '路径里的发现项键无法解码');
  }
}

/** 请求体校验：answer 必须是非空字符串、expectedRevision 必须是非负整数；不合法抛
 *  ISSUE_ANSWER_INVALID / ISSUE_REVISION_INVALID，不进入写口。 */
const answerInputOf = (body: unknown): { answer: string; expectedRevision: number } => {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new PlatformError('REQUEST_JSON_INVALID');
  const record = body as Record<string, unknown>;
  if (typeof record.answer !== 'string' || record.answer.trim() === '') {
    throw new PlatformError('ISSUE_ANSWER_INVALID', 'answer 必须是非空字符串');
  }
  if (typeof record.expectedRevision !== 'number' || !Number.isSafeInteger(record.expectedRevision) || record.expectedRevision < 0) {
    throw new PlatformError('ISSUE_REVISION_INVALID', 'expectedRevision 必须是非负整数');
  }
  return { answer: record.answer, expectedRevision: record.expectedRevision };
};

/** 处理一条回答请求：匹配 → 鉴权 run.review → 取 Run 与发现项 → 写回答 → 用最新回答重建该条目。
 *  未匹配返回 null。发现项不在该 Run 下由写口抛 ISSUE_NOT_FOUND。 */
export function handleIssueRequest(deps: IssueRouteDeps, request: IssueRequest): IssueResponse | null {
  const match = matchIssueRoute(request.method, request.segments);
  if (match === null) return null;
  deps.authorize(request.principal, 'run.review');
  const run = deps.getRun(match.runId, request.principal);
  const input = answerInputOf(request.body);
  const finding = deps.findings(run.runId).find((item) => item.key === match.findingKey);
  if (finding === undefined) throw new PlatformError('ISSUE_NOT_FOUND', `${run.runId}:${match.findingKey}`);
  deps.appendAnswer({
    runId: run.runId,
    findingKey: match.findingKey,
    expectedRevision: input.expectedRevision,
    answer: input.answer,
    answeredBy: request.principal.actorId,
    answeredAt: (deps.now ?? (() => new Date().toISOString()))(),
  });
  const [item] = issuesOfRun({
    runId: run.runId,
    workId: run.workId ?? '',
    revision: run.snapshot.revision,
    findings: [finding],
    answers: deps.answersOf(run.runId),
    ...(deps.declaredIssueCategoriesOf !== undefined
      ? { declaredCategories: deps.declaredIssueCategoriesOf(run.appId) }
      : {}),
    owner: { workCreatedBy: deps.workCreatedByOf?.(run.workId ?? '') ?? null },
  });
  return { status: 200, body: item as WorkbenchIssue };
}
