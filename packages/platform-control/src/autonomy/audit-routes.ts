/** 审计控制面 HTTP 路由（OPS-02 检索与审计链完整性）：只做方法与路径匹配、query 归一与响应形状；
 *  鉴权、读库与链计算全在注入的端口后面，本模块不装配、不开数据库。
 *
 *  合同（工作台面板按此先行实现）：
 *    GET /api/audit?action=&target=&limit=&offset= → { items: AuditEntryView[], total }
 *    GET /api/audit/integrity[?full=1]              → { continuous, entries, headDigest, firstBrokenSequence, anchorConfirmed,
 *                                                       verifiedThroughSequence, asOf, pending }
 *      （缺省读最近已验证检查点；full=1 触发后台全量重算，本次响应形状不变；pending=true 时 continuous=false）
 *    GET /api/audit/autonomy?type=&actor=&action=&traceId=&from=&to=&limit=&offset= → { items, total }
 *    GET /api/audit/completeness?type=&from=&to=    → { total, complete, ratio | null }
 *  四个 op 的鉴权动作都是 'audit.read'。PlatformError 原样抛出，状态码由挂接方按
 *  http-error-status.ts 的例外表映射。http.ts 的挂接由后续任务完成。 */
import { PlatformError } from '../registry.js';
import type { Principal, ResourceScope } from '../policy.js';
import type { AuditEntry } from '../store.js';
import type { AutonomyAuditRow } from '../autonomy-audit-store.js';
import type { AuditIntegrity } from './audit-integrity.js';
import { isKnownAutonomyAuditType } from './autonomy-audit-events.js';

/** 封闭的操作名：每个 op 对应一条方法与路径，路由匹配只产出这里列出的值。 */
export type AuditRouteOp = 'audit.list' | 'audit.integrity' | 'audit.autonomy' | 'audit.completeness';

export interface AuditRouteMatch {
  op: AuditRouteOp;
}

/** 带尾段的路径先查这张表，'/api/audit' 本身最后兜底。 */
const TAIL_OPS: Readonly<Record<string, AuditRouteOp>> = {
  integrity: 'audit.integrity',
  autonomy: 'audit.autonomy',
  completeness: 'audit.completeness',
};

/** 路由匹配：入参是 pathname 的分段（可带 `api` 前缀），不是审计路由即返回 null。 */
export const matchAuditRoute = (method: string, segments: readonly string[]): AuditRouteMatch | null => {
  if (method !== 'GET') return null;
  const rest = segments[0] === 'api' ? segments.slice(1) : segments;
  if (rest[0] !== 'audit') return null;
  if (rest.length === 1) return { op: 'audit.list' };
  if (rest.length !== 2) return null;
  const op = TAIL_OPS[rest[1]];
  return op === undefined ? null : { op };
};

/** 挂接方给的最小请求描述：只取路由要用的部分，不绑定 IncomingMessage。 */
export interface AuditRouteRequest {
  method: string;
  segments: readonly string[];
  query: URLSearchParams;
  readJsonBody(): Promise<unknown>;
  principal: Principal;
}

/** 路由结果：状态码与 JSON 正文；null 由入口函数表示「不是审计路由」。 */
export interface AuditRouteResult {
  status: number;
  body: unknown;
}

/** 操作审计读口入参：action/target 缺省即不过滤，total 是过滤后的总数。 */
export interface AuditListQuery {
  action?: string;
  target?: string;
  limit: number;
  offset: number;
}

/** 操作审计读口返回：按序号倒序的一页（store.auditList 同口径的条目）。 */
export interface AuditListPage {
  items: readonly AuditEntry[];
  total: number;
}

/** 自治审计过滤条件：eventTypes 是展开后的事件类型清单，空表示不过滤。
 *  C-13：tenantId 由路由按主体归属补齐后随查询下推（齐全率统计同样强制租户范围）。 */
export interface AutonomyAuditFilterQuery {
  eventTypes?: readonly string[];
  actor?: string;
  action?: string;
  traceId?: string;
  tenantId?: string;
  from?: string;
  to?: string;
}

/** 自治审计读口入参：过滤条件加分页；tenantId 由路由按主体归属补齐，行形状即
 *  autonomy_audit_events 的读回行。 */
export interface AutonomyAuditPageQuery extends AutonomyAuditFilterQuery {
  tenantId: string;
  limit: number;
  offset: number;
}

/** 自治审计读口返回：按序号倒序的一页与过滤后的总数。 */
export interface AutonomyAuditPage {
  items: readonly AutonomyAuditRow[];
  total: number;
}

/** 四要素统计：与 autonomyAuditCompleteness 的 total/complete/ratio/corrupted 同口径。 */
export interface AutonomyAuditCompletenessView {
  total: number;
  complete: number;
  ratio: number;
  corrupted: number;
}

/** 审计链完整性端口的扩展结论：旧端口可只给 AuditIntegrity，新端口补验证进度字段；
 *  路由按 fail-closed 映射缺省值并不改写既有字段语义。 */
export interface AuditIntegrityPortResult extends AuditIntegrity {
  verifiedThroughSequence?: number;
  asOf?: string | null;
  pending?: boolean;
}

/** GET /api/audit/integrity 响应合同：既有五字段保留，追加验证进度三字段。 */
export interface AuditIntegrityResponse {
  continuous: boolean;
  entries: number;
  headDigest: string;
  firstBrokenSequence: number | null;
  anchorConfirmed: boolean;
  verifiedThroughSequence: number;
  asOf: string | null;
  pending: boolean;
}

/** 挂接方注入的端口：本模块只按这些签名调用，不自行装配存储与策略。 */
export interface AuditRouteDeps {
  /** 鉴权：四个 op 都传 'audit.read'；租户检索另把租户作为 resource 交给策略比对。 */
  authorize(principal: Principal, action: 'audit.read', resource?: ResourceScope): void;
  /** 操作审计：action/target 过滤后倒序分页，total 为过滤后的总数。 */
  auditList(query: AuditListQuery): AuditListPage;
  /** 审计链结论：挂接方按最近已验证检查点给；options.full 为 true 时触发后台全量重算（异步，不改本次返回形状）。 */
  integrity(options?: { full?: boolean }): AuditIntegrityPortResult;
  /** 自治审计事件：过滤后倒序分页，eventTypes 为空按不过滤。 */
  autonomyQuery(query: AutonomyAuditPageQuery): AutonomyAuditPage;
  /** 四要素齐全率：同过滤条件下按 autonomyAuditCompletenessOf 统计。 */
  completeness(query: AutonomyAuditFilterQuery): AutonomyAuditCompletenessView;
}

/** 每页缺省条数。 */
const DEFAULT_LIMIT = 50;
/** 每页上限：超出按上限收，不拒绝请求。 */
const MAX_LIMIT = 200;

/** 分页参数非法：与服务层同一个失败码，挂接方映射 400。 */
const pageInvalid = (detail: string): PlatformError => new PlatformError('AUDIT_PAGE_INVALID', detail);

/** 自治审计查询非法：与 autonomy-audit-store 的查询校验同码，挂接方映射 400。 */
const auditQueryInvalid = (detail: string): PlatformError =>
  new PlatformError('AUTONOMY_AUDIT_QUERY_INVALID', detail);

/** query 文本：缺失与空串都按未给处理。 */
const queryText = (query: URLSearchParams, name: string): string | undefined => {
  const value = query.get(name);
  return value === null || value === '' ? undefined : value;
};

/** limit：缺省 50，正整数安全范围内按上限 200 截断，其余按分页非法拒绝。 */
const pageLimit = (query: URLSearchParams): number => {
  const raw = query.get('limit');
  if (raw === null || raw === '') return DEFAULT_LIMIT;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) throw pageInvalid('query 参数 limit 必须是正整数');
  return Math.min(value, MAX_LIMIT);
};

/** offset：缺省 0，只收非负安全整数。 */
const pageOffset = (query: URLSearchParams): number => {
  const raw = query.get('offset');
  if (raw === null || raw === '') return 0;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) throw pageInvalid('query 参数 offset 必须是非负整数');
  return value;
};

/** type 允许逗号分隔多个事件类型；去空白、去空段并按首次出现去重，全空按未给处理。 */
const eventTypesOf = (query: URLSearchParams): readonly string[] | undefined => {
  const raw = queryText(query, 'type');
  if (raw === undefined) return undefined;
  const types = raw.split(',')
    .map((item) => item.trim())
    .filter((item) => item !== '');
  const unique = [...new Set(types)];
  if (unique.length === 0) return undefined;
  const unknown = unique.find((type) => !isKnownAutonomyAuditType(type));
  if (unknown !== undefined) throw auditQueryInvalid(`type=${unknown}`);
  return unique;
};

/** 自治审计的租户：主体带归属时按归属，否则落到单租户部署的 'default'。 */
const tenantOf = (principal: Principal): string => principal.orgId ?? 'default';

/** 时间过滤：给了就必须能被 Date 解析成合法时刻，否则按查询非法拒绝。 */
const timeOf = (query: URLSearchParams, name: string): string | undefined => {
  const value = queryText(query, name);
  if (value === undefined) return undefined;
  if (Number.isNaN(Date.parse(value))) throw auditQueryInvalid(`${name}=${value}`);
  return value;
};

/** 操作审计条目对外只给工作台合同的六个字段，correlationId 不外发。 */
const auditEntryViewOf = (entry: AuditEntry): {
  sequence: number;
  actor: string;
  action: string;
  target: string;
  details: unknown;
  createdAt: string;
} => ({
  sequence: entry.sequence,
  actor: entry.actor,
  action: entry.action,
  target: entry.target,
  details: entry.details,
  createdAt: entry.createdAt,
});

/** 自治审计条目对外视图：在库内读回行上补 `level`（列 autonomy_level 的别名）并把 basis 统一给值
 *  （旧记录 basis 列为 NULL 时给 null），四要素 actor/basis/level/outcome 恒在；其余字段原样保留。 */
export interface AutonomyAuditEntryView extends AutonomyAuditRow {
  basis: string | null;
  level: string | null;
}

const autonomyAuditEntryViewOf = (row: AutonomyAuditRow): AutonomyAuditEntryView => ({
  ...row,
  basis: row.basis ?? null,
  level: row.autonomyLevel,
});

const ok = (body: unknown): AuditRouteResult => ({ status: 200, body });

type RouteHandler = (deps: AuditRouteDeps, request: AuditRouteRequest) => Promise<AuditRouteResult>;

const ROUTE_HANDLERS: Readonly<Record<AuditRouteOp, RouteHandler>> = {
  /** 输入：query action（可选）、target（可选）、limit、offset；返回 { items, total }；
   *  失败：AUDIT_PAGE_INVALID（400）；鉴权动作 'audit.read'。 */
  'audit.list': async (deps, request) => {
    deps.authorize(request.principal, 'audit.read');
    const page = deps.auditList({
      action: queryText(request.query, 'action'),
      target: queryText(request.query, 'target'),
      limit: pageLimit(request.query),
      offset: pageOffset(request.query),
    });
    return ok({ items: page.items.map(auditEntryViewOf), total: page.total });
  },
  /** 输入：无（?full=1 触发后台全量）；返回 { continuous, entries, headDigest, firstBrokenSequence,
   *  anchorConfirmed, verifiedThroughSequence, asOf, pending }；pending=true 时 continuous 按 fail-closed
   *  必为 false；失败：无（端口异常原样抛）；鉴权动作 'audit.read'。锚点按端口的结论如实映射，不伪造已确认。 */
  'audit.integrity': async (deps, request) => {
    deps.authorize(request.principal, 'audit.read');
    const integrity = deps.integrity({ full: request.query.get('full') === '1' });
    const pending = integrity.pending === true;
    const body: AuditIntegrityResponse = {
      continuous: integrity.chainConsistent && !pending,
      entries: integrity.count,
      headDigest: integrity.headDigest,
      firstBrokenSequence: integrity.breaks[0]?.sequence ?? null,
      anchorConfirmed: integrity.anchor === 'CONFIRMED',
      verifiedThroughSequence: integrity.verifiedThroughSequence ?? 0,
      asOf: integrity.asOf ?? null,
      pending,
    };
    return ok(body);
  },
  /** 输入：query type（可逗号分隔多个，重复项去重）、actor、action、traceId、from、to、limit、offset；
   *  租户取主体归属（缺省 'default'）并作为 resource 参与鉴权；返回 { items, total }（items 为读回行
   *  加 basis/level 的视图，四要素恒在）；失败：AUDIT_PAGE_INVALID / AUTONOMY_AUDIT_QUERY_INVALID（400）；
   *  鉴权动作 'audit.read'。 */
  'audit.autonomy': async (deps, request) => {
    const tenantId = tenantOf(request.principal);
    deps.authorize(request.principal, 'audit.read', { orgId: tenantId });
    const page = deps.autonomyQuery({
      tenantId,
      eventTypes: eventTypesOf(request.query),
      actor: queryText(request.query, 'actor'),
      action: queryText(request.query, 'action'),
      traceId: queryText(request.query, 'traceId'),
      from: timeOf(request.query, 'from'),
      to: timeOf(request.query, 'to'),
      limit: pageLimit(request.query),
      offset: pageOffset(request.query),
    });
    return ok({ items: page.items.map(autonomyAuditEntryViewOf), total: page.total });
  },
  /** 输入：query type（可逗号分隔多个）、from、to；返回 { total, complete, ratio }，total 为 0 时
   *  ratio 为 null；失败：AUTONOMY_AUDIT_QUERY_INVALID（400）；鉴权动作 'audit.read'。 */
  'audit.completeness': async (deps, request) => {
    // C-13：与 audit.autonomy 同口径——带租户 resource 鉴权，租户条件随查询下推统计，
    // 不再是无租户约束的跨租户齐全率。
    const tenantId = tenantOf(request.principal);
    deps.authorize(request.principal, 'audit.read', { orgId: tenantId });
    const stats = deps.completeness({
      tenantId,
      eventTypes: eventTypesOf(request.query),
      from: timeOf(request.query, 'from'),
      to: timeOf(request.query, 'to'),
    });
    return ok({
      total: stats.total,
      complete: stats.complete,
      ratio: stats.total === 0 ? null : stats.ratio,
      corrupted: stats.corrupted ?? 0,
    });
  },
};

/** 入口：匹配不到审计路由返回 null；匹配到就分发，错误原样抛给挂接方。 */
export const handleAuditRequest = async (
  deps: AuditRouteDeps,
  request: AuditRouteRequest,
): Promise<AuditRouteResult | null> => {
  const match = matchAuditRoute(request.method, request.segments);
  if (match === null) return null;
  return ROUTE_HANDLERS[match.op](deps, request);
};
