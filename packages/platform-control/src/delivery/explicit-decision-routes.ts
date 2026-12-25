/** DEC1C2 普通显式决策记录/撤回 HTTP 路由（EL-09/DEC1A 显式账的生产入口）：
 *  - POST /api/delivery/explicit-decisions             记录
 *  - POST /api/delivery/explicit-decisions/:id/retract 撤回（最小原件定位+幂等+原因）
 *  本层只做封闭 DTO 校验、拒 model/无权、实域授权：orgId/projectId 由窄类型锚点端口从真实
 *  目标解析，绝不采信请求自报；粗授权与实域授权都通过后才进入端口（端口内异步预读与事务内
 *  锚点重核由后续生产桥 C3 落实）。受信域（岗位/时刻/决策ID/sha/scope/status/usageEvents/
 *  correctionId）一律不收：键出现即拒，即使值非字符串（exactKeys 封闭键校验）。
 *  撤回不依赖知识仍可用：命令与端口入参均无知识字段，也不做知识预读。
 *  校验复用同包 explicit-decision-codec 的封闭键与值集（内部 codec，非外部 DTO 口径）；rationale
 *  安全口径（控制符/12位数字/绝对路径，拒绝不回显）同样复用 codec 导出的 safeRationale；
 *  生产挂载（http.ts delivery 族）由生产桥接线另行处理，本文件不触 http.ts。
 */
import { AuthorizationError, type PlatformAction, type Principal } from '../policy.js';
import {
  EXPLICIT_DECISION_REASON_CODES,
  EXPLICIT_DECISION_VALUES,
  exactKeys,
  invalid,
  isPlainRecord,
  nonEmptyText,
  positiveInteger,
  safeRationale,
  type ExplicitDecisionReasonCode,
  type ExplicitDecisionState,
  type ExplicitDecisionValue,
} from './explicit-decision-codec.js';

/** 服务端解析出的真实租户/项目域（进入授权资源与端口命令，绝不来自请求）。 */
export interface ExplicitDecisionScope {
  orgId: string;
  projectId: string;
}

/** DEC1C3D2A1：已验 operator 主体的只读快照——仅摘这五项并冻结，端口拿不到主体其他属性。 */
export interface ExplicitDecisionPrincipal {
  readonly kind: 'operator';
  readonly actorId: string;
  readonly orgId: string;
  readonly region: string;
  readonly role: string;
}

/** 记录 DTO：封闭键集；目标只收 artifactId+revision，知识引用只收 entryId+revision。 */
export interface ExplicitDecisionRecordBody {
  runId: string;
  target: { artifactId: string; revision: number };
  knowledgeRef: { entryId: string; revision: number };
  decision: ExplicitDecisionValue;
  reasonCode: ExplicitDecisionReasonCode;
  rationale: string;
  nextRoundCheck: { plannedRoundId: string; criterionId: string };
  idempotencyKey: string;
}

/** 撤回 DTO：最小原件定位走路径 :id，正文只收幂等键与原因。 */
export interface ExplicitDecisionRetractBody {
  idempotencyKey: string;
  rationale?: string;
}

/** 记录命令：scope/actorId/principal 为服务端受信域；端口实现须先实域预读、再在事务内重核锚点。
 *  DEC1C3D2A1：principal 仅含只读五项快照，actorId 恒等于 principal.actorId，绝不取自请求体。 */
export interface ExplicitDecisionRecordCommand {
  actorId: string;
  principal: ExplicitDecisionPrincipal;
  scope: ExplicitDecisionScope;
  body: ExplicitDecisionRecordBody;
}

export interface ExplicitDecisionRetractCommand {
  actorId: string;
  principal: ExplicitDecisionPrincipal;
  scope: ExplicitDecisionScope;
  retractsEvidenceId: string;
  body: ExplicitDecisionRetractBody;
}

export interface ExplicitDecisionRoutesDeps {
  /** 与 final-receipt-routes 相同的授权契约：同步 void（返回 undefined，抛错即拒绝）。 */
  authorize: (
    principal: Principal,
    action: PlatformAction,
    resource?: { projectId?: string; orgId?: string },
  ) => void;
  /** 窄类型锚点端口：只按服务端权威记录解析真实租户/项目域；解析不到返回 undefined。 */
  resolveScope: (query: { runId?: string; evidenceId?: string }) => ExplicitDecisionScope | undefined;
  /** 生产桥（C3）：异步预读与事务内锚点重核在本端口实现，失败显式抛错（零写）。 */
  record: (command: ExplicitDecisionRecordCommand) => Promise<{ evidenceId: string; state: ExplicitDecisionState }>;
  /** 生产桥（C3）：撤回不得依赖知识仍可用；事务内重核原件锚点。 */
  retract: (command: ExplicitDecisionRetractCommand) => Promise<{ evidenceId: string; state: ExplicitDecisionState }>;
}

export interface ExplicitDecisionRouteReply {
  status: number;
  body: unknown;
}

const isThenable = (value: unknown): value is PromiseLike<unknown> => {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return false;
  try {
    return typeof (value as { then?: unknown }).then === 'function';
  } catch {
    return false;
  }
};

/** 授权统一契约：authorize 必须同步 void；false/异步/thenable/任何非 undefined 返回一律
 *  fail-closed 拒绝（仿 final-receipt-routes.ts:142-159 同一契约）。 */
const authorizeOrThrow = (
  deps: ExplicitDecisionRoutesDeps,
  principal: Principal,
  action: PlatformAction,
  resource?: { projectId?: string; orgId?: string },
): void => {
  const result: unknown = resource === undefined
    ? deps.authorize(principal, action)
    : deps.authorize(principal, action, resource);
  if (result !== undefined) {
    if (isThenable(result)) {
      try { result.then(undefined, () => {}); } catch { /* 忽略 thenable 自身异常，按拒绝处理 */ }
    }
    throw new AuthorizationError('PLATFORM_AUTHORIZATION_DENIED', `authorize:contract:${action}`);
  }
};

const selectionTextOf = (value: unknown, field: string): string => {
  if (!nonEmptyText(value)) throw invalid(field);
  return value;
};

const revisionOf = (value: unknown, field: string): number => {
  if (!positiveInteger(value)) throw invalid(`${field}.revision`);
  return value;
};

const decisionValueOf = (value: unknown): ExplicitDecisionValue => {
  if (!(EXPLICIT_DECISION_VALUES as readonly unknown[]).includes(value)) throw invalid('decision');
  return value as ExplicitDecisionValue;
};

const reasonCodeOf = (value: unknown): ExplicitDecisionReasonCode => {
  if (!(EXPLICIT_DECISION_REASON_CODES as readonly unknown[]).includes(value)) throw invalid('reasonCode');
  return value as ExplicitDecisionReasonCode;
};

/** 封闭解析：任何未知键（含受信域 scope/actorId/observedAt/evidenceId/correctionId/usageEvents/
 *  state/sha256 等）出现即拒，值类型不影响判定。 */
export const parseRecordBody = (value: unknown): ExplicitDecisionRecordBody => {
  if (!isPlainRecord(value)) throw invalid('body');
  if (!exactKeys(value, [
    'runId', 'target', 'knowledgeRef', 'decision', 'reasonCode', 'rationale', 'nextRoundCheck', 'idempotencyKey',
  ])) throw invalid('body.keys');
  const target = value.target;
  if (!isPlainRecord(target) || !exactKeys(target, ['artifactId', 'revision'])) throw invalid('target.keys');
  const knowledgeRef = value.knowledgeRef;
  if (!isPlainRecord(knowledgeRef) || !exactKeys(knowledgeRef, ['entryId', 'revision'])) throw invalid('knowledgeRef.keys');
  const nextRoundCheck = value.nextRoundCheck;
  if (!isPlainRecord(nextRoundCheck) || !exactKeys(nextRoundCheck, ['plannedRoundId', 'criterionId'])) {
    throw invalid('nextRoundCheck.keys');
  }
  return {
    runId: selectionTextOf(value.runId, 'runId'),
    target: {
      artifactId: selectionTextOf(target.artifactId, 'target.artifactId'),
      revision: revisionOf(target.revision, 'target'),
    },
    knowledgeRef: {
      entryId: selectionTextOf(knowledgeRef.entryId, 'knowledgeRef.entryId'),
      revision: revisionOf(knowledgeRef.revision, 'knowledgeRef'),
    },
    decision: decisionValueOf(value.decision),
    reasonCode: reasonCodeOf(value.reasonCode),
    rationale: safeRationale(value.rationale),
    nextRoundCheck: {
      plannedRoundId: selectionTextOf(nextRoundCheck.plannedRoundId, 'nextRoundCheck.plannedRoundId'),
      criterionId: selectionTextOf(nextRoundCheck.criterionId, 'nextRoundCheck.criterionId'),
    },
    idempotencyKey: selectionTextOf(value.idempotencyKey, 'idempotencyKey'),
  };
};

export const parseRetractBody = (value: unknown): ExplicitDecisionRetractBody => {
  if (!isPlainRecord(value)) throw invalid('body');
  if (!exactKeys(value, ['idempotencyKey'], ['rationale'])) throw invalid('body.keys');
  const rationale = value.rationale === undefined ? undefined : safeRationale(value.rationale);
  return {
    idempotencyKey: selectionTextOf(value.idempotencyKey, 'idempotencyKey'),
    ...(rationale !== undefined ? { rationale } : {}),
  };
};

/** DEC1C3D2A1：只允许已验 operator 且上下文完整（actorId/orgId/region/role 非空）的主体；
 *  service/model/缺上下文/自报一律拒绝，且只摘只读五项快照，不泄漏主体其余属性。 */
// DEC1C3D2A1R：五项身份字符串必须非空且无首尾空白，不 trim 造身份以免与授权主体分叉。
const nonBlankText = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() !== '' && value === value.trim() ? value : undefined;

const operatorPrincipalOf = (principal: Principal): ExplicitDecisionPrincipal => {
  const raw = principal as unknown as Record<string, unknown>;
  if (raw === null || typeof raw !== 'object' || raw.kind !== 'operator') {
    throw new AuthorizationError('PLATFORM_AUTHORIZATION_DENIED', 'delivery.explicit-decisions');
  }
  const actorId = nonBlankText(raw.actorId);
  const orgId = nonBlankText(raw.orgId);
  const region = nonBlankText(raw.region);
  const role = nonBlankText(raw.role);
  if (actorId === undefined || orgId === undefined || region === undefined || role === undefined) {
    throw new AuthorizationError('PLATFORM_AUTHORIZATION_DENIED', 'delivery.explicit-decisions');
  }
  return Object.freeze({ kind: 'operator' as const, actorId, orgId, region, role });
};

export function createExplicitDecisionRoutes(deps: ExplicitDecisionRoutesDeps): {
  handle(
    method: string,
    segments: readonly string[],
    query: URLSearchParams,
    readBody: () => Promise<unknown>,
    principal: Principal,
  ): Promise<ExplicitDecisionRouteReply | null>;
} {
  const resolveTrustedScope = (query: { runId?: string; evidenceId?: string }): ExplicitDecisionScope => {
    const found = deps.resolveScope(query);
    if (found === undefined || !nonEmptyText(found.orgId) || !nonEmptyText(found.projectId)) {
      throw invalid('anchor:unresolved');
    }
    return found;
  };
  return {
    async handle(method, segments, _query, readBody, principal) {
      const rest = segments[0] === 'api' ? segments.slice(1) : segments;
      if (rest[0] !== 'delivery' || rest[1] !== 'explicit-decisions') return null;
      // DEC1C3D2A1：仅已验 operator 且上下文完整；service/model/缺身份在任何授权与端口前拒绝。
      const snapshot = operatorPrincipalOf(principal);
      // POST 记录：粗授权 → 封闭解析 → 锚点端口解析真实域 → 实域授权 → 端口（预读+事务重核）。
      if (rest.length === 2 && method === 'POST') {
        authorizeOrThrow(deps, principal, 'work.delivery');
        const body = parseRecordBody(await readBody());
        const scope = resolveTrustedScope({ runId: body.runId });
        authorizeOrThrow(deps, principal, 'work.delivery', { orgId: scope.orgId, projectId: scope.projectId });
        const result = await deps.record({ actorId: snapshot.actorId, principal: snapshot, scope, body });
        return { status: 201, body: { evidenceId: result.evidenceId, state: result.state } };
      }
      // POST 撤回：粗授权 → 封闭解析 → 按原件定位解析真实域 → 实域授权 → 端口（事务重核）。
      if (rest.length === 4 && rest[3] === 'retract' && method === 'POST') {
        authorizeOrThrow(deps, principal, 'work.delivery');
        const retractsEvidenceId = rest[2];
        if (!nonEmptyText(retractsEvidenceId)) throw invalid('retractsEvidenceId');
        const body = parseRetractBody(await readBody());
        const scope = resolveTrustedScope({ evidenceId: retractsEvidenceId });
        authorizeOrThrow(deps, principal, 'work.delivery', { orgId: scope.orgId, projectId: scope.projectId });
        const result = await deps.retract({ actorId: snapshot.actorId, principal: snapshot, scope, retractsEvidenceId, body });
        return { status: 200, body: { evidenceId: result.evidenceId, state: result.state } };
      }
      return null;
    },
  };
}
