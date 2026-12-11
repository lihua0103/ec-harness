/** KNW-16：shared 与 project 范围的受控写入口（作用域提升）。
 *  从 project/plugin 范围提升到 shared/project 时**另建新 ID、落为候选**：
 *  原记录及其历史版本、受众一字不改；非 operator 一律被拒；带具名授权与幂等台账。
 *  受限受众（audience ≠ 'default'）的现行发布不得借换范围跨域；shared 目标必须去项目化，
 *  规范正文残留源项目 id 即拒绝。模块是纯编排：取记录、写新记录、写事件、读现行发布受众
 *  全部经端口注入（KnowledgeStore 与端口面结构兼容，service 只做委托）。 */
import { createHash } from 'node:crypto';
import type { KnowledgePrincipal } from '../identity-scope.js';
import { canonical, digest, identifier, normalizeDraft, type KnowledgeDraft, type KnowledgeRecord } from '../schema.js';

/** 端口面：提升编排只经这些端口触碰库（与 KnowledgeStore 同名方法结构兼容）。 */
export interface ScopePromotionPorts {
  get(knowledgeId: string, revision?: number): KnowledgeRecord | undefined;
  transaction<T>(action: () => T): T;
  insert(value: KnowledgeDraft, expectedRevision: number): KnowledgeRecord;
  event(id: string, revision: number, operation: string, details: unknown): void;
  releasePointer(pluginId: string, tenant: { orgId?: string; region?: string }): { releaseId: string } | undefined;
  releaseGet(releaseId: string): { audience: string; entries: ReadonlyArray<{ knowledgeId: string; revision: number }> } | undefined;
  optionalSnapshot(id: string): unknown;
  saveSnapshot(id: string, body: unknown): void;
}

/** 提升目标：shared（去项目化）或指定项目。project → project 是原地扩大，另行拒绝。 */
export type ScopePromotionTarget = { scope: 'shared' } | { scope: 'project'; projectId: string };

export interface ScopePromotionInput {
  knowledgeId: string;
  revision: number;
  target: ScopePromotionTarget;
  idempotencyKey: string;
  /** 具名授权：谁批准、为什么（只进事件留据，不进记录正文）。 */
  authorization: { approvedBy: string; note: string };
}

export interface ScopePromotionResult {
  created: KnowledgeRecord;
  source: KnowledgeRecord;
}

/** 请求形状校验：必填文本去空白后为空、目标形状不合法 → KNOWLEDGE_PROMOTION_REQUEST_INVALID。
 *  返回去空白后的请求（留据与幂等键都用归一后的值）。 */
function parseRequest(
  input: ScopePromotionInput,
): { knowledgeId: string; revision: number; target: ScopePromotionTarget; idempotencyKey: string; approvedBy: string; note: string } {
  const raw = input as unknown as Record<string, unknown>;
  const target = raw?.target as Record<string, unknown> | undefined;
  const authorization = raw?.authorization as Record<string, unknown> | undefined;
  const approvedBy = typeof authorization?.approvedBy === 'string' ? authorization.approvedBy.trim() : '';
  const note = typeof authorization?.note === 'string' ? authorization.note.trim() : '';
  const idempotencyKey = typeof raw?.idempotencyKey === 'string' ? raw.idempotencyKey.trim() : '';
  const scope = target?.scope;
  const shared = scope === 'shared';
  const projectId = target?.projectId;
  if (
    !raw || typeof raw !== 'object' ||
    typeof raw.knowledgeId !== 'string' || !raw.knowledgeId.trim() ||
    !Number.isSafeInteger(raw.revision) || (raw.revision as number) < 1 ||
    !target || typeof target !== 'object' || (scope !== 'shared' && scope !== 'project') ||
    (shared && projectId !== undefined) ||
    (scope === 'project' && (typeof projectId !== 'string' || !projectId.trim())) ||
    !approvedBy || !note || !idempotencyKey
  )
    throw new Error('KNOWLEDGE_PROMOTION_REQUEST_INVALID');
  identifier(raw.knowledgeId);
  if (scope === 'project') identifier(projectId as string);
  return {
    knowledgeId: raw.knowledgeId,
    revision: raw.revision as number,
    target: shared ? { scope: 'shared' } : { scope: 'project', projectId: projectId as string },
    idempotencyKey,
    approvedBy,
    note,
  };
}

/** 掩蔽取源：不存在与越权对调用方不可区分（租户/区域不匹配按 KNOWLEDGE_NOT_FOUND）。 */
function visibleSource(ports: ScopePromotionPorts, principal: KnowledgePrincipal, knowledgeId: string, revision: number): KnowledgeRecord {
  const source = ports.get(knowledgeId, revision);
  if (
    !source ||
    (source.orgId !== undefined && source.orgId !== principal.orgId) ||
    (source.region !== undefined && source.region !== principal.region)
  )
    throw new Error('KNOWLEDGE_NOT_FOUND');
  return source;
}

/** 现行发布受众：源修订在 (插件, 租户) 当前指针清单里才返回受众；不在任何现行发布 → undefined。 */
function audienceOf(ports: ScopePromotionPorts, source: KnowledgeRecord): string | undefined {
  if (source.pluginId === undefined) return undefined;
  const pointer = ports.releasePointer(source.pluginId, { orgId: source.orgId, region: source.region });
  const release = pointer ? ports.releaseGet(pointer.releaseId) : undefined;
  if (!release) return undefined;
  const listed = release.entries.some((entry) => entry.knowledgeId === source.knowledgeId && entry.revision === source.revision);
  return listed ? release.audience : undefined;
}

/** 新 ID 确定且可重放：`shared-`/`project-` 前缀 + sha256(源 id、修订、目标、幂等键) 前 32 位十六进制。 */
function promotedId(source: KnowledgeRecord, target: ScopePromotionTarget, idempotencyKey: string): string {
  const hash = createHash('sha256')
    .update(canonical({ knowledgeId: source.knowledgeId, revision: source.revision, target, idempotencyKey }))
    .digest('hex');
  return (target.scope === 'shared' ? 'shared-' : 'project-') + hash.slice(0, 32);
}

/** 去项目化草稿：shared 丢弃插件/项目身份；project 写入目标项目；租户/区域沿用源（不许换，
 *  跨区开放不在此入口）。状态一律由 store.insert 落为 CANDIDATE（重新验证后才能单独发布）。 */
function promotedDraft(source: KnowledgeRecord, target: ScopePromotionTarget, knowledgeId: string): KnowledgeDraft {
  const shared = target.scope === 'shared';
  return normalizeDraft({
    knowledgeId,
    scope: target.scope,
    ...(shared ? {} : { pluginId: source.pluginId, projectId: target.projectId }),
    ...(source.orgId !== undefined ? { orgId: source.orgId } : {}),
    ...(source.region !== undefined ? { region: source.region } : {}),
    ...(source.i18n !== undefined ? { i18n: source.i18n } : {}),
    ...(source.eventRef !== undefined ? { eventRef: source.eventRef } : {}),
    kind: source.kind,
    title: source.title,
    problemSignal: source.problemSignal,
    cause: source.cause,
    method: source.method,
    scenarios: [...source.scenarios],
    edc: [...source.edc],
    topics: [...source.topics],
    preconditions: [...source.preconditions],
    notApplicable: [...source.notApplicable],
    counterexamples: [...source.counterexamples],
    sources: [...source.sources],
    ...(source.claims !== undefined ? { claims: [...source.claims] } : {}),
    ...(source.cardMeta !== undefined ? { cardMeta: source.cardMeta } : {}),
    ...(source.authority !== undefined ? { authority: source.authority } : {}),
    // derivedFrom 分隔符用 ':'：schema 的 identifier() 不放行 '@'（<id>:<revision> 即来源修订）。
    derivedFrom: `${source.knowledgeId}:${source.revision}`,
  });
}

/** 去项目化核验：去掉派生字段后的规范 JSON 仍出现源项目 id → 拒（受限方法不得借换范围跨域泄漏）。 */
function assertDeprojected(draft: KnowledgeDraft, source: KnowledgeRecord): void {
  if (source.projectId === undefined) return;
  const body: Record<string, unknown> = { ...draft };
  delete body.derivedFrom;
  if (canonical(body).includes(source.projectId)) throw new Error('KNOWLEDGE_PROMOTION_PROJECT_REFERENCE');
}

/** 受控提升主流程：① operator 闸与请求校验 → ② 幂等重放 → ③ 掩蔽取源、拒原地扩大
 *  → ④ 拒受限受众 → ⑤ 去项目化落候选 → ⑥ 事件留据与幂等台账（同一事务）。
 *  同一幂等键同请求重放返回同一结果（不产生第二条记录或事件）；同键异请求显式冲突。 */
export function promoteScope(
  ports: ScopePromotionPorts,
  principal: KnowledgePrincipal,
  input: ScopePromotionInput,
): ScopePromotionResult {
  if ((principal.kind ?? '') !== 'operator') throw new Error('KNOWLEDGE_SCOPE_WRITE_FORBIDDEN');
  const request = parseRequest(input);
  const fingerprint = digest({ knowledgeId: request.knowledgeId, revision: request.revision, target: request.target });
  const ledgerKey = 'scope-promotion:' + digest({ idempotencyKey: request.idempotencyKey, orgId: principal.orgId ?? '', region: principal.region ?? '' });
  const replay = (): ScopePromotionResult | undefined => {
    const existing = ports.optionalSnapshot(ledgerKey) as { fingerprint: string; result: ScopePromotionResult } | undefined;
    if (!existing) return undefined;
    if (existing.fingerprint !== fingerprint) throw new Error('KNOWLEDGE_PROMOTION_IDEMPOTENCY_CONFLICT');
    return existing.result;
  };
  const hit = replay();
  if (hit) return hit;
  const source = visibleSource(ports, principal, request.knowledgeId, request.revision);
  if (source.scope === request.target.scope) throw new Error('KNOWLEDGE_SCOPE_IN_PLACE_CHANGE_REFUSED');
  const audience = audienceOf(ports, source);
  if (audience !== undefined && audience !== 'default') throw new Error('KNOWLEDGE_PROMOTION_AUDIENCE_RESTRICTED');
  const draft = promotedDraft(source, request.target, promotedId(source, request.target, request.idempotencyKey));
  assertDeprojected(draft, source);
  return ports.transaction(() => {
    const again = replay();
    if (again) return again;
    const created = ports.insert(draft, 0);
    ports.event(created.knowledgeId, created.revision, 'SCOPE_PROMOTED', {
      source: { knowledgeId: source.knowledgeId, revision: source.revision, scope: source.scope },
      target: {
        knowledgeId: created.knowledgeId,
        revision: created.revision,
        scope: created.scope,
        ...(created.projectId !== undefined ? { projectId: created.projectId } : {}),
      },
      approvedBy: request.approvedBy,
      note: request.note,
      idempotencyKey: request.idempotencyKey,
    });
    const result = { created, source };
    ports.saveSnapshot(ledgerKey, { fingerprint, result });
    return result;
  });
}
