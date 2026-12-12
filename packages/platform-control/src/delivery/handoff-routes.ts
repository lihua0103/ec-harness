/** 外部系统交接与回流的 HTTP 路由（DLV-08）：只做方法与路径匹配、入参解析与响应形状；五阶段推进、
 *  回流核验与对账全在 handoff-service.ts 与内核，本模块不装配服务、不读库。
 *
 *  合同（工作台面板按此先行实现）：
 *    GET  /api/works/:workId/handoffs?limit=&offset= → { items: HandoffView[], total }
 *    POST /api/works/:workId/handoffs            → 201 HandoffView（新建）/ 200 HandoffView + reused: true（复用未完成交接）
 *    GET  /api/handoffs/:id                      → HandoffView
 *    POST /api/handoffs/:id/stages               → HandoffView
 *    POST /api/handoffs/:id/return-verification  → { verdict, record: HandoffView }
 *    GET  /api/handoffs/:id/reconciliation       → HandoffReconciliation
 *    POST /api/handoffs/:id/export               → 导出文档（只回 JSON，不写文件系统）
 *    POST /api/handoffs/:id/import               → HandoffView（受控手工导入对方回执）
 *  每条路由在动作鉴权之后都校验主体对该 Work 的访问权；无权一律按 HANDOFF_NOT_FOUND 拒绝，不泄露存在性。
 *  PlatformError 原样抛出，状态码由挂接方按 http-error-status.ts 映射。
 *  http.ts 的挂接由后续任务完成。 */
import { randomUUID } from 'node:crypto';
import {
  HANDOFF_STAGES,
  handoffReconciliation,
  type HandoffReconciliation,
  type HandoffRecord,
  type HandoffStage,
} from '@ec-clinical/platform-runtime';
import { PlatformError } from '../registry.js';
import type { Principal } from '../policy.js';
import { redactForExport, type DataSecurityConfig } from '../security/data-security.js';
import type { HandoffInit, HandoffService, HandoffStageEvidence } from './handoff-service.js';

/** 封闭的操作名：每个 op 对应一条方法与路径，路由匹配只产出这里列出的值。 */
export type HandoffRouteOp =
  | 'handoff.list'
  | 'handoff.create'
  | 'handoff.get'
  | 'handoff.stage.record'
  | 'handoff.return.verify'
  | 'handoff.reconcile'
  | 'handoff.export'
  | 'handoff.import';

/** 路径参数：Work 下的列表与创建带 workId，单条交接带 handoffId。 */
export interface HandoffRouteParams {
  workId?: string;
  handoffId?: string;
}

export interface HandoffRouteMatch {
  op: HandoffRouteOp;
  params: HandoffRouteParams;
}

/** 交接记录对外的完整视图：记录全部字段 + 五阶段对账；不另造「已写入」类结论。 */
export interface HandoffView extends HandoffRecord {
  reconciliation: HandoffReconciliation;
}

/** 导出文档的 schema 标识：对方按同一份事实核对，逐字比对。 */
export const HANDOFF_EXPORT_SCHEMA = 'dsh.external-handoff-export/1';
/** 对方回执文档的 schema 标识：导入时逐字比对。 */
export const HANDOFF_RECEIPT_SCHEMA = 'dsh.external-handoff-receipt/1';

/** 导出文档：整条交接记录加上导出时刻，供对方系统按同一份事实核对。 */
export interface HandoffExportDocument {
  schema: typeof HANDOFF_EXPORT_SCHEMA;
  handoff: HandoffRecord;
  exportedAt: string;
}

/** 对方回执文档：对方侧的接收与处理事实，schema 逐字比对后才入库；at 是回执里的阶段发生时刻。
 *  FAL-06：可选的 schemaVersion / sourceRevision / currentRevision / reviewRevision 随回执
 *  声明，接收侧按信封校验；未声明保持既有行为。 */
export interface HandoffReceipt {
  schema: typeof HANDOFF_RECEIPT_SCHEMA;
  handoffId: string;
  counterpart: string;
  artifactDigest: string;
  stage: HandoffStage;
  at: string;
  note?: string;
  schemaVersion?: number;
  sourceRevision?: number;
  currentRevision?: number;
  reviewRevision?: number;
}

/** 对方侧可回报的阶段：接收与对方处理；生成、发送、回流核验只能由本方留痕。 */
export const COUNTERPARTY_STAGES: readonly HandoffStage[] = ['RECEIVED', 'COUNTERPARTY_PROCESSED'];

/** 路由鉴权动作：读用 work.read，写（含推进阶段与导出留痕）用 work.delivery。 */
export type HandoffRouteAction = 'work.read' | 'work.delivery';

/** 路由依赖：交接服务实例、单条记录的读口、id 与时间源、鉴权与 Work 访问判定；由挂接方注入。
 *  get 对应 handoff-store 的 handoffGet（record 列解出的整条记录），缺记录按 HANDOFF_NOT_FOUND 拒绝。
 *  canAccessWork 在主体无权访问该 Work 时抛错（控制面由服务层按 Work 归属判定，路由层不自造规则）。 */
export interface HandoffRouteDeps {
  service: HandoffService;
  get(handoffId: string): HandoffRecord | undefined;
  /** 新交接的 id 生成器；缺省用随机 UUID。 */
  newId?(): string;
  /** 业务时刻源；缺省用系统当前时间。 */
  now?(): string;
  authorize(principal: Principal, action: HandoffRouteAction): void;
  /** 主体能否访问该 Work：无权时抛错；路由随后按 HANDOFF_NOT_FOUND 拒绝，不泄露存在性。 */
  canAccessWork(principal: Principal, workId: string): void;
  /** R03：调用者是否为授权整合岗——由接线方复用既有判定（队形 integration 步骤或角色）给出；
   *  未注入或判定抛错一律按未授权处理（失败关闭），交接摘要的阈值改写不可见。 */
  isIntegrationAuthorized?(principal: Principal, workId: string): boolean;
  /** R03：交接摘要的阈值改写被屏蔽时记一条审计（只记入口与屏蔽条数，不落原文）；缺省不记。 */
  audit?(actorId: string, event: string, subject: string, detail: Record<string, unknown>): void;
  /** 出口脱敏开关（ENG-04）：缺省等同关闭，导出文档原样返回。 */
  dataSecurity?: DataSecurityConfig;
}

/** 挂接方给的最小请求描述：只取路由要用的部分，不绑定 IncomingMessage。 */
export interface HandoffRouteRequest {
  method: string;
  segments: readonly string[];
  query: URLSearchParams;
  readJsonBody(): Promise<unknown>;
  principal: Principal;
}

/** 路由结果：状态码与 JSON 正文；null 由入口函数表示「不是交接路由」。 */
export interface HandoffRouteResult {
  status: number;
  body: unknown;
}

/** 路由匹配：入参是 pathname 的分段（可带 `api` 前缀），不是交接路由即返回 null。 */
export const matchHandoffRoute = (method: string, segments: readonly string[]): HandoffRouteMatch | null => {
  const rest = segments[0] === 'api' ? segments.slice(1) : segments;
  const [domain, id, action] = rest;

  // Work 下的交接台账：GET 列表、POST 新建。
  if (domain === 'works' && rest.length === 3 && id !== undefined && action === 'handoffs') {
    if (method === 'GET') return { op: 'handoff.list', params: { workId: id } };
    if (method === 'POST') return { op: 'handoff.create', params: { workId: id } };
    return null;
  }

  if (domain !== 'handoffs' || id === undefined) return null;
  if (rest.length === 2) return method === 'GET' ? { op: 'handoff.get', params: { handoffId: id } } : null;
  if (rest.length !== 3 || action === undefined) return null;
  if (method === 'POST') {
    if (action === 'stages') return { op: 'handoff.stage.record', params: { handoffId: id } };
    if (action === 'return-verification') return { op: 'handoff.return.verify', params: { handoffId: id } };
    if (action === 'import') return { op: 'handoff.import', params: { handoffId: id } };
    if (action === 'export') return { op: 'handoff.export', params: { handoffId: id } };
    return null;
  }
  if (method === 'GET') {
    if (action === 'reconciliation') return { op: 'handoff.reconcile', params: { handoffId: id } };
  }
  return null;
};

/** 入参形状不符：与服务层同一个失败码，挂接方映射 400。 */
const invalid = (detail: string): PlatformError => new PlatformError('HANDOFF_INPUT_INVALID', detail);

/** 回执不符：导入文档与台账事实不一致时一律此码，且不写任何阶段。 */
const importInvalid = (detail: string): PlatformError => new PlatformError('HANDOFF_IMPORT_INVALID', detail);

/** 请求体必须是对象；数组、null、标量都按入参非法拒绝。 */
const bodyOf = async (request: HandoffRouteRequest): Promise<Record<string, unknown>> => {
  const body = await request.readJsonBody();
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw invalid('请求体必须是对象');
  return body as Record<string, unknown>;
};

/** 路径参数取值：缺省给空串，由服务层的必填校验统一报错。 */
const pathId = (value: string | undefined): string => value ?? '';

/** 业务时刻：挂接方给了 now 就用它，否则系统当前时间。 */
const nowOf = (deps: HandoffRouteDeps): string => deps.now?.() ?? new Date().toISOString();

/** 新交接 id：挂接方给了 newId 就用它，否则随机 UUID。 */
const newIdOf = (deps: HandoffRouteDeps): string => deps.newId?.() ?? randomUUID();

/** 必填文本：undefined 与纯空白都视为缺。 */
const hasText = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';

/** FAL-06：可选的修订/版本号——给了就必须是正整数，缺省返回 undefined（不补默认值）。 */
const optionalPositiveInt = (value: unknown, field: string): number | undefined => {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw invalid(field);
  return value;
};

/** ISO 8601 时刻：能被 Date 解析且带 T 与 Z/偏移的文本才算，其余按入参非法。 */
const isIsoTime = (value: string): boolean =>
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.test(value)
  && !Number.isNaN(Date.parse(value));

/** 必填 ISO 时刻：缺失、非文本、格式不符都按入参非法拒绝。 */
const timeOf = (value: unknown, field: string): string => {
  if (!hasText(value) || !isIsoTime(value)) throw invalid(field);
  return value;
};

/** 分页参数：缺省 limit=50、offset=0；给了就必须是十进制整数且在界内。 */
const pageOf = (query: URLSearchParams): { limit: number; offset: number } => {
  const read = (name: string, fallback: number, min: number, max: number): number => {
    const text = query.get(name);
    if (text === null || text === '') return fallback;
    if (!/^\d+$/.test(text)) throw invalid(name);
    const value = Number(text);
    if (!Number.isSafeInteger(value) || value < min || value > max) throw invalid(name);
    return value;
  };
  return { limit: read('limit', 50, 1, 200), offset: read('offset', 0, 0, Number.MAX_SAFE_INTEGER) };
};

/** 按 id 读当前记录；台账里没有就是 404 语义的 HANDOFF_NOT_FOUND。只读。 */
const loadRecord = (deps: HandoffRouteDeps, handoffId: string): HandoffRecord => {
  const record = deps.get(handoffId);
  if (record === undefined) throw new PlatformError('HANDOFF_NOT_FOUND', handoffId);
  return record;
};

/** 主体对该 Work 的访问判定：无权时 canAccessWork 抛错，这里统一转成 HANDOFF_NOT_FOUND，
 *  与「交接不存在」同一个响应，不泄露存在性。 */
const assertWorkAccess = (deps: HandoffRouteDeps, principal: Principal, workId: string, handoffId: string): void => {
  try {
    deps.canAccessWork(principal, workId);
  } catch {
    throw new PlatformError('HANDOFF_NOT_FOUND', handoffId);
  }
};

/** R03：调用者是否为授权整合岗。判定由接线方注入（复用既有队形/角色判定）；未注入或判定抛错
 *  一律按未授权处理（失败关闭），与 handoff-service 的缺省口径一致。 */
const integrationAuthorizedOf = (deps: HandoffRouteDeps, principal: Principal, workId: string): boolean => {
  try {
    return deps.isIntegrationAuthorized?.(principal, workId) === true;
  } catch {
    return false;
  }
};

/** R03：交接摘要的阈值改写被屏蔽时的审计回调；同一请求最多回调一次，只记入口与屏蔽条数。 */
const thresholdAuditOf = (
  deps: HandoffRouteDeps,
  principal: Principal,
  handoffId: string,
): ((hitCount: number) => void) => (hitCount) => {
  deps.audit?.(principal.actorId, 'THRESHOLD_REWRITE_BLOCKED', handoffId, {
    entry: 'handoff-summary',
    hitCount,
  });
};

/** 记录 → 对外视图：原样带出全部字段，对账只按这一条记录算。 */
const viewOf = (record: HandoffRecord): HandoffView => ({
  ...record,
  reconciliation: handoffReconciliation([record]),
});

/** 创建入参：对方系统与工件摘要必填，证据引用缺省记生成事实；workId 取自路径。 */
const createInputOf = (
  body: Record<string, unknown>,
  workId: string,
  handoffId: string,
  at: string,
): HandoffInit => {
  if (!hasText(body.counterpart)) throw invalid('counterpart');
  if (!hasText(body.artifactDigest)) throw invalid('artifactDigest');
  if (body.evidenceRef !== undefined && typeof body.evidenceRef !== 'string') throw invalid('evidenceRef');
  return {
    handoffId,
    workId,
    counterpart: body.counterpart,
    artifactDigest: body.artifactDigest,
    at,
    evidenceRef: hasText(body.evidenceRef) ? body.evidenceRef : `generate:${handoffId}`,
  };
};

/** 单阶段证据：时刻与证据引用必填，备注可选；形状不符按入参非法拒绝。 */
const stageEvidenceOf = (value: unknown): HandoffStageEvidence => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw invalid('evidence 必须是对象');
  const evidence = value as Record<string, unknown>;
  if (!hasText(evidence.at)) throw invalid('evidence.at');
  if (!hasText(evidence.evidenceRef)) throw invalid('evidence.evidenceRef');
  if (evidence.note !== undefined && typeof evidence.note !== 'string') throw invalid('evidence.note');
  return evidence.note === undefined
    ? { at: evidence.at, evidenceRef: evidence.evidenceRef }
    : { at: evidence.at, evidenceRef: evidence.evidenceRef, note: evidence.note };
};

/** 解析对方回执文档（纯函数，不写任何状态）：schema 逐字相符、三个标识与台账事实一致、
 *  阶段只能是对方侧阶段、阶段时刻必须是 ISO 8601；任一不符抛 HANDOFF_IMPORT_INVALID。 */
export const parseHandoffReceipt = (
  body: unknown,
  expected: { handoffId: string; counterpart: string; artifactDigest: string },
): HandoffReceipt => {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw importInvalid('回执必须是对象');
  const receipt = body as Record<string, unknown>;
  if (receipt.schema !== HANDOFF_RECEIPT_SCHEMA) throw importInvalid(`schema=${String(receipt.schema)}`);
  if (receipt.handoffId !== expected.handoffId) throw importInvalid(`handoffId=${String(receipt.handoffId)}`);
  if (receipt.counterpart !== expected.counterpart) throw importInvalid(`counterpart=${String(receipt.counterpart)}`);
  if (receipt.artifactDigest !== expected.artifactDigest) {
    throw importInvalid(`artifactDigest=${String(receipt.artifactDigest)}`);
  }
  const stage = receipt.stage;
  if (typeof stage !== 'string' || !COUNTERPARTY_STAGES.some((item) => item === stage)) {
    throw importInvalid(`stage=${String(stage)}`);
  }
  if (!hasText(receipt.at) || !isIsoTime(receipt.at)) throw invalid(`at=${String(receipt.at)}`);
  if (receipt.note !== undefined && typeof receipt.note !== 'string') throw importInvalid('note');
  const schemaVersion = optionalPositiveInt(receipt.schemaVersion, 'schemaVersion');
  const sourceRevision = optionalPositiveInt(receipt.sourceRevision, 'sourceRevision');
  const currentRevision = optionalPositiveInt(receipt.currentRevision, 'currentRevision');
  const reviewRevision = optionalPositiveInt(receipt.reviewRevision, 'reviewRevision');
  return {
    schema: HANDOFF_RECEIPT_SCHEMA,
    handoffId: expected.handoffId,
    counterpart: expected.counterpart,
    artifactDigest: expected.artifactDigest,
    stage: stage as HandoffStage,
    at: receipt.at,
    ...(receipt.note === undefined ? {} : { note: receipt.note }),
    ...(schemaVersion === undefined ? {} : { schemaVersion }),
    ...(sourceRevision === undefined ? {} : { sourceRevision }),
    ...(currentRevision === undefined ? {} : { currentRevision }),
    ...(reviewRevision === undefined ? {} : { reviewRevision }),
  };
};

const ok = (body: unknown): HandoffRouteResult => ({ status: 200, body });
const created = (body: unknown): HandoffRouteResult => ({ status: 201, body });

/** 导出时留 SENT 证据：并发导出撞上别处已留的不同证据时重读记录照常导出，不推进、不报错。
 *  副作用：未留痕时写一条 SENT 阶段。 */
const recordStageForExport = (deps: HandoffRouteDeps, handoffId: string, exportedAt: string): HandoffRecord => {
  try {
    return deps.service.recordStage(handoffId, 'SENT', { at: exportedAt, evidenceRef: 'export:manual' });
  } catch (error) {
    if (error instanceof PlatformError && error.code === 'HANDOFF_STAGE_EVIDENCE_MISMATCH') {
      return loadRecord(deps, handoffId);
    }
    throw error;
  }
};

type RouteHandler = (
  deps: HandoffRouteDeps,
  params: HandoffRouteParams,
  request: HandoffRouteRequest,
) => Promise<HandoffRouteResult>;

/** 分发表：每个 op 一个短处理函数，只做「鉴权 → Work 访问判定 → 取入参 → 调服务 → 定状态码」。 */
const ROUTE_HANDLERS: Readonly<Record<HandoffRouteOp, RouteHandler>> = {
  /** GET /api/works/:workId/handoffs：入参为路径 workId 与 query limit/offset；返回该 Work 的
   *  分页交接视图 { items, total }；鉴权 work.read，且须能访问该 Work。 */
  'handoff.list': async (deps, params, request) => {
    deps.authorize(request.principal, 'work.read');
    const workId = pathId(params.workId);
    assertWorkAccess(deps, request.principal, workId, workId);
    const { limit, offset } = pageOf(request.query);
    const records = deps.service.listForWork(workId);
    return ok({ items: records.slice(offset, offset + limit).map(viewOf), total: records.length });
  },

  /** POST /api/works/:workId/handoffs：入参 { counterpart, artifactDigest, evidenceRef? }；
   *  新建回 201，命中同 Work 同对方同摘要的未完成交接则复用并回 200（视图带 reused）；鉴权 work.delivery。 */
  'handoff.create': async (deps, params, request) => {
    deps.authorize(request.principal, 'work.delivery');
    const workId = pathId(params.workId);
    assertWorkAccess(deps, request.principal, workId, workId);
    const body = await bodyOf(request);
    const handoffId = newIdOf(deps);
    const outcome = deps.service.create(createInputOf(body, workId, handoffId, nowOf(deps)));
    const view = { ...viewOf(outcome.record), ...(outcome.reused ? { reused: true } : {}) };
    return outcome.reused ? ok(view) : created(view);
  },

  /** GET /api/handoffs/:id：入参为路径 id；返回交接视图；失败码 HANDOFF_NOT_FOUND；鉴权 work.read。 */
  'handoff.get': async (deps, params, request) => {
    deps.authorize(request.principal, 'work.read');
    const record = loadRecord(deps, pathId(params.handoffId));
    assertWorkAccess(deps, request.principal, record.workId, record.handoffId);
    return ok(viewOf(record));
  },

  /** POST /api/handoffs/:id/stages：入参 { stage, evidence: { at, evidenceRef, note? } }，stage 必须是
   *  五个阶段名之一；返回推进后的交接视图；鉴权 work.delivery。 */
  'handoff.stage.record': async (deps, params, request) => {
    deps.authorize(request.principal, 'work.delivery');
    const handoffId = pathId(params.handoffId);
    const record = loadRecord(deps, handoffId);
    assertWorkAccess(deps, request.principal, record.workId, handoffId);
    const body = await bodyOf(request);
    if (typeof body.stage !== 'string' || !HANDOFF_STAGES.some((item) => item === body.stage)) {
      throw invalid(`stage=${String(body.stage)}`);
    }
    const evidence = stageEvidenceOf(body.evidence);
    const authorized = integrationAuthorizedOf(deps, request.principal, record.workId);
    return ok(viewOf(deps.service.recordStage(
      handoffId,
      body.stage as HandoffStage,
      { ...evidence, authorized },
      thresholdAuditOf(deps, request.principal, handoffId),
    )));
  },

  /** POST /api/handoffs/:id/return-verification：入参 { artifactDigest, evidenceRef }（两者必填）；
   *  返回 { verdict, record }，evidenceRef 记入 RETURN_VERIFIED 阶段证据；鉴权 work.delivery。 */
  'handoff.return.verify': async (deps, params, request) => {
    deps.authorize(request.principal, 'work.delivery');
    const handoffId = pathId(params.handoffId);
    const record = loadRecord(deps, handoffId);
    assertWorkAccess(deps, request.principal, record.workId, handoffId);
    const body = await bodyOf(request);
    if (!hasText(body.artifactDigest)) throw invalid('artifactDigest');
    if (!hasText(body.evidenceRef) || body.evidenceRef.length > 500) throw invalid('evidenceRef');
    const verification = deps.service.verifyReturn(handoffId, {
      artifactDigest: body.artifactDigest,
      evidenceRef: body.evidenceRef,
    });
    return ok({ verdict: verification.verdict, record: viewOf(verification.record) });
  },

  /** GET /api/handoffs/:id/reconciliation：入参为路径 id；返回单条记录的对账结论
   *  { complete, awaitingCounterparty, lostReceipt }；失败码 HANDOFF_NOT_FOUND；鉴权 work.read。 */
  'handoff.reconcile': async (deps, params, request) => {
    deps.authorize(request.principal, 'work.read');
    const record = loadRecord(deps, pathId(params.handoffId));
    assertWorkAccess(deps, request.principal, record.workId, record.handoffId);
    return ok(handoffReconciliation([record]));
  },

  /** POST /api/handoffs/:id/export：入参为路径 id；返回 { schema, handoff, exportedAt }。
   *  导出是写动作（会推进台账），故只接受 POST；首次导出留 SENT 阶段，已留痕时沿用原证据、
   *  重复导出不再推进；并发导出撞上证据不一致时重读记录照常返回文档；鉴权 work.delivery。 */
  'handoff.export': async (deps, params, request) => {
    deps.authorize(request.principal, 'work.delivery');
    const handoffId = pathId(params.handoffId);
    const record = loadRecord(deps, handoffId);
    assertWorkAccess(deps, request.principal, record.workId, handoffId);
    const exportedAt = nowOf(deps);
    const sent = record.stages.SENT === undefined
      ? recordStageForExport(deps, handoffId, exportedAt)
      : record;
    return ok({
      schema: HANDOFF_EXPORT_SCHEMA,
      handoff: redactForExport(sent, deps.dataSecurity) as HandoffRecord,
      exportedAt,
    });
  },

  /** POST /api/handoffs/:id/import：入参为对方回执文档
   *  { schema, handoffId, counterpart, artifactDigest, stage, at, note? }；
   *  校验通过后按回执阶段与其 at 时刻留痕（证据记 manual-import 与备注），返回交接视图；
   *  同一份回执重复导入幂等；鉴权 work.delivery。 */
  'handoff.import': async (deps, params, request) => {
    deps.authorize(request.principal, 'work.delivery');
    const handoffId = pathId(params.handoffId);
    const record = loadRecord(deps, handoffId);
    assertWorkAccess(deps, request.principal, record.workId, handoffId);
    const body = await request.readJsonBody();
    const receipt = parseHandoffReceipt(body, {
      handoffId,
      counterpart: record.counterpart,
      artifactDigest: record.artifactDigest,
    });
    const advanced = deps.service.recordStage(handoffId, receipt.stage, {
      at: receipt.at,
      evidenceRef: 'manual-import',
      authorized: integrationAuthorizedOf(deps, request.principal, record.workId),
      ...(receipt.note === undefined ? {} : { note: receipt.note }),
      ...(receipt.schemaVersion === undefined ? {} : { schemaVersion: receipt.schemaVersion }),
      ...(receipt.sourceRevision === undefined ? {} : { sourceRevision: receipt.sourceRevision }),
      ...(receipt.currentRevision === undefined ? {} : { currentRevision: receipt.currentRevision }),
      ...(receipt.reviewRevision === undefined ? {} : { reviewRevision: receipt.reviewRevision }),
    }, thresholdAuditOf(deps, request.principal, handoffId));
    return ok(viewOf(advanced));
  },
};

/** 入口：匹配不到交接路由返回 null；匹配到就分发，错误原样抛给挂接方。 */
export const handleHandoffRequest = async (
  deps: HandoffRouteDeps,
  request: HandoffRouteRequest,
): Promise<HandoffRouteResult | null> => {
  const match = matchHandoffRoute(request.method, request.segments);
  if (match === null) return null;
  return ROUTE_HANDLERS[match.op](deps, match.params, request);
};
