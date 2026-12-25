/** KG5 r1 AC3 候选修订可逆隔离：按（租户，精确修订）旁表标记，不改 knowledge_revisions 原状态。
 *
 *  边界（计划 §9 独立模块，HTTP 接线/候选列表批量查询/RLS 登记由接线方另行负责）：
 *  - 隔离（held=true）仅允许明确租户内「当前 CANDIDATE」修订；ACTIVE/终态/历史修订/种子
 *    （knowledge_seed_states 已登记）一律拒绝；不触发布、不改任何权限。
 *  - 恢复（held=false）只解除标记，不复活任何知识状态、不改知识终态；要求存在该精确修订。
 *    KG5-TX r3：历史修订上的既有精确标记同样可解除（旧标记不可释放缺陷修复）——恢复落到
 *    hold 行 CAS：无生效行一律 KNOWLEDGE_HOLD_NOT_HELD，不得借此重隔离历史修订。
 *  - 幂等 CAS：隔离行 version 单调递增，expectedVersion 不符一律 KNOWLEDGE_HOLD_VERSION_STALE
 *    （防 ABA/陈旧重放）；同版本同目标重放返回 changed:false，不重复写审计。
 *  - 审计：SET/RELEASE 与标记写入同一事务经 store.event 落 knowledge_events 哈希链，可追溯。
 *  - 身份：写侧 actor 只从可信 context 取（服务端从已验证主体派生后并入），绝不来自 input/body；
 *    只读 isRevisionHeld 不要求身份，也不假造身份。 */
import { identifier } from './schema.js';
import type { KnowledgeContext, KnowledgeRecord } from './schema.js';
import type { KnowledgeStore } from './store.js';

/** 隔离原因封闭词表：不接受自由正文。 */
export type RevisionHoldReasonCode =
  | 'TEST_ARTIFACT'
  | 'EMPTY_PAYLOAD'
  | 'VERIFIED_DUPLICATE'
  | 'DISPROVED'
  | 'RELEASE_HOLD';

/** KG5-TX r3：封闭词表导出——service/http 层校验与本模块共用同一词表，禁止手抄副本
 *  （原 service.ts 同步副本以此为唯一真源；新增码只改这里）。 */
export const REVISION_HOLD_REASON_CODES: readonly RevisionHoldReasonCode[] = [
  'TEST_ARTIFACT',
  'EMPTY_PAYLOAD',
  'VERIFIED_DUPLICATE',
  'DISPROVED',
  'RELEASE_HOLD',
];

/** service/http 共用判定：reasonCode 是否在封闭词表内（fail-closed，未知/非字符串一律 false）。 */
export function isRevisionHoldReasonCode(value: unknown): value is RevisionHoldReasonCode {
  return typeof value === 'string' && (REVISION_HOLD_REASON_CODES as readonly string[]).includes(value);
}

/** 内部证据编号封闭格式（导出常量与判定，service/http 同式共用，禁止手抄副本）：
 *  字母数字开头，仅允许点/下划线/连字符——天然拒绝路径分隔、网址、邮箱与空白。 */
export const REVISION_HOLD_EVIDENCE_REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;

/** service/http 共用判定：evidenceRef 是否符合封闭格式。 */
export function isRevisionHoldEvidenceRef(value: unknown): value is string {
  return typeof value === 'string' && REVISION_HOLD_EVIDENCE_REF_PATTERN.test(value);
}

/** 可信写侧上下文：租户沿 KnowledgeContext；actorId 由服务端并入，缺失/非法 fail-closed。 */
export type RevisionHoldContext = KnowledgeContext & { actorId: string };

export interface RevisionHoldInput {
  knowledgeId: string;
  /** 精确修订号：held=true 必须等于该知识当前修订（历史修订拒绝）；held=false 允许历史修订
   *  （仅当该精确修订存在——解除其既有标记，见文件头 r3 说明）。 */
  revision: number;
  /** 隔离行 CAS 版本：无行时必须为 0，有行时必须等于当前 version。 */
  expectedVersion: number;
  /** true=隔离；false=恢复。 */
  held: boolean;
  reasonCode: RevisionHoldReasonCode;
  /** 内部证据编号（封闭格式），禁止路径/网址/邮箱/凭据/自由正文。 */
  evidenceRef: string;
}

export interface RevisionHoldResult {
  held: boolean;
  /** 写入后的隔离行版本；幂等重放时为当前版本。 */
  version: number;
  /** false=幂等重放（同版本同目标），未写库未写审计。 */
  changed: boolean;
}

/** review 同款租户命名空间：缺省折叠为未声明命名空间（''），可见性按记录精确比对。 */
function holdNamespace(context: KnowledgeContext): { orgId: string; region: string } {
  if (context.orgId !== undefined) identifier(context.orgId);
  if (context.region !== undefined) identifier(context.region);
  return { orgId: context.orgId ?? '', region: context.region ?? '' };
}

function tenantVisible(context: KnowledgeContext, record: KnowledgeRecord): boolean {
  return context.orgId === record.orgId && context.region === record.region;
}

function requireHoldRevision(revision: number): void {
  if (!Number.isSafeInteger(revision) || revision < 1) throw new Error('KNOWLEDGE_REVISION_INVALID');
}

/**
 * 设置/解除候选精确修订的隔离标记（幂等 CAS，单事务：行锁 + 旁表写入 + 哈希链审计）。
 * 隔离仅限明确租户内当前 CANDIDATE；恢复只解除标记、不复活知识状态、不限知识当前状态。
 * 错误码：KNOWLEDGE_HOLD_ACTOR_INVALID / KNOWLEDGE_HOLD_INPUT_INVALID / KNOWLEDGE_HOLD_EVIDENCE_INVALID /
 * KNOWLEDGE_REVISION_INVALID / KNOWLEDGE_NOT_FOUND（不存在或租户不可见） /
 * KNOWLEDGE_HOLD_REVISION_NOT_CURRENT（隔离非当前修订 / 修订不存在；历史修订恢复走 hold 行 CAS）/
 * KNOWLEDGE_HOLD_STATE_INVALID（非 CANDIDATE）/
 * KNOWLEDGE_HOLD_SEED_REJECTED（种子登记）/ KNOWLEDGE_HOLD_VERSION_STALE（CAS 陈旧/ABA）/
 * KNOWLEDGE_HOLD_NOT_HELD（恢复时无生效隔离行）/ KNOWLEDGE_HOLD_STORE_UNSUPPORTED（无底层连接）。
 */
export function setRevisionHold(
  store: KnowledgeStore,
  context: RevisionHoldContext,
  input: RevisionHoldInput,
): RevisionHoldResult {
  if (typeof context.actorId !== 'string' || !context.actorId.trim()) {
    throw new Error('KNOWLEDGE_HOLD_ACTOR_INVALID');
  }
  identifier(context.actorId);
  identifier(input.knowledgeId);
  const namespace = holdNamespace(context);
  requireHoldRevision(input.revision);
  if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 0) {
    throw new Error('KNOWLEDGE_HOLD_INPUT_INVALID');
  }
  if (typeof input.held !== 'boolean') throw new Error('KNOWLEDGE_HOLD_INPUT_INVALID');
  if (!isRevisionHoldReasonCode(input.reasonCode)) throw new Error('KNOWLEDGE_HOLD_INPUT_INVALID');
  if (!isRevisionHoldEvidenceRef(input.evidenceRef)) throw new Error('KNOWLEDGE_HOLD_EVIDENCE_INVALID');
  return store.transaction(() => {
    const conn = store.getConnection?.();
    if (!conn) throw new Error('KNOWLEDGE_HOLD_STORE_UNSUPPORTED');
    // KG5-TX r3：锁序统一为「修订行 → hold 行」，与 core-crud.insert / setState / review 同序串行。
    // FOR UPDATE 精确锁本次目标修订行；READ COMMITTED 下等锁返回后的每条语句取新快照，
    // 因此 target 必须在锁后再读——等锁期间被并发 capture 推进的版本不落旧快照判定。
    const locked = conn.query(
      'SELECT revision FROM knowledge_revisions WHERE id=? AND revision=?' +
        " AND COALESCE(org_id,'')=? AND COALESCE(region,'')=? FOR UPDATE",
      [input.knowledgeId, input.revision, namespace.orgId, namespace.region],
    );
    const target = store.get(input.knowledgeId, undefined, namespace);
    if (!target || !tenantVisible(context, target)) throw new Error('KNOWLEDGE_NOT_FOUND');
    // 修订不存在仍拒绝；隔离（held=true）仍只允许当前修订。恢复（held=false）放宽到历史修订：
    // 只解除既有精确标记、不改知识状态（不复活/不改终态），无生效行由下方 NOT_HELD 拒绝。
    if (locked.length === 0) throw new Error('KNOWLEDGE_HOLD_REVISION_NOT_CURRENT');
    if (input.held && input.revision !== target.revision) throw new Error('KNOWLEDGE_HOLD_REVISION_NOT_CURRENT');
    if (input.held) {
      if (target.state !== 'CANDIDATE') throw new Error('KNOWLEDGE_HOLD_STATE_INVALID');
      // KG5-TX r3：种子判定按 knowledge_seed_states 主键（plugin_id,knowledge_id）用目标记录
      // 落库的真实值精确对齐，不信外输——跨插件/无插件的同名 knowledge_id 不再误判为种子。
      const seeded = conn.query(
        'SELECT 1 AS marked FROM knowledge_seed_states WHERE plugin_id=? AND knowledge_id=? LIMIT 1',
        [target.pluginId ?? null, input.knowledgeId],
      );
      if (seeded.length > 0) throw new Error('KNOWLEDGE_HOLD_SEED_REJECTED');
    }
    const rows = conn.query(
      'SELECT held, version FROM knowledge_revision_holds' +
        ' WHERE org_id=? AND region=? AND knowledge_id=? AND revision=? FOR UPDATE',
      [namespace.orgId, namespace.region, input.knowledgeId, input.revision],
    );
    const current = rows[0] as { held: unknown; version: unknown } | undefined;
    const currentVersion = current ? Number(current.version) : 0;
    if (currentVersion !== input.expectedVersion) throw new Error('KNOWLEDGE_HOLD_VERSION_STALE');
    if (current && Boolean(current.held) === input.held) {
      return { held: input.held, version: currentVersion, changed: false };
    }
    const nextVersion = currentVersion + 1;
    const at = new Date().toISOString();
    if (input.held) {
      conn.execute(
        'INSERT INTO knowledge_revision_holds' +
          '(org_id,region,knowledge_id,revision,held,version,reason_code,evidence_ref,held_by,held_at,released_by,released_at)' +
          " VALUES(?,?,?,?,TRUE,?,?,?,?,?,NULL,NULL)" +
          ' ON CONFLICT(org_id,region,knowledge_id,revision) DO UPDATE SET' +
          ' held=TRUE, version=EXCLUDED.version, reason_code=EXCLUDED.reason_code, evidence_ref=EXCLUDED.evidence_ref,' +
          ' held_by=EXCLUDED.held_by, held_at=EXCLUDED.held_at, released_by=NULL, released_at=NULL',
        [
          namespace.orgId,
          namespace.region,
          input.knowledgeId,
          input.revision,
          nextVersion,
          input.reasonCode,
          input.evidenceRef,
          context.actorId,
          at,
        ],
      );
    } else {
      if (!current) throw new Error('KNOWLEDGE_HOLD_NOT_HELD');
      conn.execute(
        'UPDATE knowledge_revision_holds SET held=FALSE, version=?, released_by=?, released_at=?' +
          ' WHERE org_id=? AND region=? AND knowledge_id=? AND revision=?',
        [nextVersion, context.actorId, at, namespace.orgId, namespace.region, input.knowledgeId, input.revision],
      );
    }
    store.event(
      input.knowledgeId,
      input.revision,
      input.held ? 'REVISION_HOLD_SET' : 'REVISION_HOLD_RELEASED',
      {
        held: input.held,
        version: nextVersion,
        reasonCode: input.reasonCode,
        evidenceRef: input.evidenceRef,
        actorId: context.actorId,
        previousHeld: current ? Boolean(current.held) : false,
      },
      namespace,
    );
    return { held: input.held, version: nextVersion, changed: true };
  });
}

/**
 * 只读判定：指定租户的精确修订是否处于隔离。不要求身份、不假造身份；租户字段缺省按
 * 未声明命名空间（''）精确匹配，与 store 读面口径一致。查询失败显式抛错，不静默。
 */
export function isRevisionHeld(
  store: KnowledgeStore,
  context: KnowledgeContext,
  knowledgeId: string,
  revision: number,
): boolean {
  identifier(knowledgeId);
  const namespace = holdNamespace(context);
  requireHoldRevision(revision);
  const conn = store.getConnection?.();
  if (!conn) throw new Error('KNOWLEDGE_HOLD_STORE_UNSUPPORTED');
  const rows = conn.query(
    'SELECT held FROM knowledge_revision_holds WHERE org_id=? AND region=? AND knowledge_id=? AND revision=?',
    [namespace.orgId, namespace.region, knowledgeId, revision],
  );
  const row = rows[0] as { held: unknown } | undefined;
  return row !== undefined && Boolean(row.held);
}
