/** 工作协作控制面 HTTP 路由（WB-09）：只做方法与路径匹配、入参解析与响应形状；鉴权、业务规则与
 *  修订号比对全在 work-collab-service.ts，本模块不读台账、不自行造视图。
 *
 *  合同（工作台面板按此先行实现）：
 *    PATCH /api/works/:id           → WorkCollabView（标题与目标，body 带 expectedRevision）
 *    POST  /api/works/:id/assign    → WorkCollabView（负责人，body 带 expectedRevision）
 *    GET   /api/works/:id/share     → WorkShareView（共享范围）
 *    POST  /api/works/:id/share     → WorkShareView（共享范围，body 带 scope 与 expectedRevision）
 *    POST  /api/works/:id/transfer  → WorkCollabView（转交，body 带 toActor 与 expectedRevision）
 *    GET   /api/works/:id/comments  → { items: WorkCommentView[] }
 *    POST  /api/works/:id/comments  → 201 WorkCommentView
 *  PlatformError 原样抛出，状态码由挂接方按 http-error-status.ts 的例外表映射。
 *  http.ts 的挂接由后续任务完成。 */
import { PlatformError } from '../registry.js';
import type { Principal } from '../policy.js';
import type {
  AddWorkCommentInput,
  AssignWorkInput,
  ShareWorkInput,
  TransferWorkInput,
  UpdateWorkInput,
  WorkCollabService,
} from './work-collab-service.js';

/** 封闭的操作名：每个 op 对应一条方法与路径，路由匹配只产出这里列出的值。 */
export type WorkCollabRouteOp =
  | 'work.update' | 'work.assign' | 'work.share.read' | 'work.share'
  | 'work.transfer' | 'comment.list' | 'comment.add';

export interface WorkCollabRouteMatch {
  op: WorkCollabRouteOp;
  params: { workId: string };
}

/** 路由匹配：入参是 pathname 的分段（可带 `api` 前缀），不是工作协作路由即返回 null。 */
export const matchWorkCollabRoute = (
  method: string,
  segments: readonly string[],
): WorkCollabRouteMatch | null => {
  const rest = segments[0] === 'api' ? segments.slice(1) : segments;
  if (rest[0] !== 'works') return null;
  const [, workId, action] = rest;
  if (workId === undefined || workId === '') return null;

  if (rest.length === 2 && method === 'PATCH') return { op: 'work.update', params: { workId } };
  if (rest.length === 3) {
    if (action === 'assign' && method === 'POST') return { op: 'work.assign', params: { workId } };
    if (action === 'share' && method === 'GET') return { op: 'work.share.read', params: { workId } };
    if (action === 'share' && method === 'POST') return { op: 'work.share', params: { workId } };
    if (action === 'transfer' && method === 'POST') return { op: 'work.transfer', params: { workId } };
    if (action === 'comments' && method === 'GET') return { op: 'comment.list', params: { workId } };
    if (action === 'comments' && method === 'POST') return { op: 'comment.add', params: { workId } };
  }
  return null;
};

/** 挂接方给的最小请求描述：只取路由要用的部分，不绑定 IncomingMessage。 */
export interface WorkCollabRouteRequest {
  method: string;
  segments: readonly string[];
  query: URLSearchParams;
  readJsonBody(): Promise<unknown>;
  principal: Principal;
}

/** 路由结果：状态码与 JSON 正文；null 由入口函数表示「不是工作协作路由」。 */
export interface WorkCollabRouteResult {
  status: number;
  body: unknown;
}

/** 入参形状不符：与服务层同一个失败码，挂接方映射 400。 */
const invalid = (detail: string): PlatformError => new PlatformError('WORK_INVALID', detail);

/** 请求体必须是对象；数组、null、标量都按入参非法拒绝。 */
const bodyOf = async (request: WorkCollabRouteRequest): Promise<Record<string, unknown>> => {
  const body = await request.readJsonBody();
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw invalid('请求体必须是对象');
  return body as Record<string, unknown>;
};

/** 路径参数取值：缺省给空串，由服务层的必填校验统一报 WORK_INVALID。 */
const pathId = (value: string | undefined): string => value ?? '';

const assignInputOf = (body: Record<string, unknown>): AssignWorkInput => ({
  assignee: body.assignee as string | null,
  expectedRevision: body.expectedRevision as number,
});

/** 修改入参：只透传真的给了的字段，goal 的 null 是「清空」而不是未给。 */
const updateInputOf = (body: Record<string, unknown>): UpdateWorkInput => ({
  ...(body.title === undefined ? {} : { title: body.title as string }),
  ...(body.goal === undefined ? {} : { goal: body.goal as string | null }),
  expectedRevision: body.expectedRevision as number,
});

const commentInputOf = (body: Record<string, unknown>): AddWorkCommentInput => ({
  text: body.text as string,
  ...(body.expectedRevision === undefined ? {} : { expectedRevision: body.expectedRevision as number }),
});

const shareInputOf = (body: Record<string, unknown>): ShareWorkInput => ({
  scope: body.scope as ShareWorkInput['scope'],
  expectedRevision: body.expectedRevision as number,
});

const transferInputOf = (body: Record<string, unknown>): TransferWorkInput => ({
  toActor: body.toActor as string,
  expectedRevision: body.expectedRevision as number,
});

const ok = (body: unknown): WorkCollabRouteResult => ({ status: 200, body });
const created = (body: unknown): WorkCollabRouteResult => ({ status: 201, body });

type RouteHandler = (
  service: WorkCollabService,
  workId: string,
  request: WorkCollabRouteRequest,
) => Promise<WorkCollabRouteResult>;

/** 分发表：每个 op 一个短处理函数，只做「取入参 → 调服务 → 定状态码」。 */
const ROUTE_HANDLERS: Readonly<Record<WorkCollabRouteOp, RouteHandler>> = {
  'work.update': async (service, workId, request) =>
    ok(service.update(request.principal, workId, updateInputOf(await bodyOf(request)))),
  'work.assign': async (service, workId, request) =>
    ok(service.assign(request.principal, workId, assignInputOf(await bodyOf(request)))),
  'work.share.read': async (service, workId, request) => ok(service.shareScope(request.principal, workId)),
  'work.share': async (service, workId, request) =>
    ok(service.share(request.principal, workId, shareInputOf(await bodyOf(request)))),
  'work.transfer': async (service, workId, request) =>
    ok(service.transfer(request.principal, workId, transferInputOf(await bodyOf(request)))),
  'comment.list': async (service, workId, request) => ok(service.comments(request.principal, workId)),
  'comment.add': async (service, workId, request) =>
    created(service.addComment(request.principal, workId, commentInputOf(await bodyOf(request)))),
};

/** 入口：匹配不到工作协作路由返回 null；匹配到就分发，错误原样抛给挂接方。 */
export const handleWorkCollabRequest = async (
  service: WorkCollabService,
  request: WorkCollabRouteRequest,
): Promise<WorkCollabRouteResult | null> => {
  const match = matchWorkCollabRoute(request.method, request.segments);
  if (match === null) return null;
  return ROUTE_HANDLERS[match.op](service, pathId(match.params.workId), request);
};
