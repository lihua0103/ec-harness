/** 项目档案确认与审计清单（PRJ-05/PRJ-07）的 PG 版：confirmProjectProfile / profileAuditRows。
 *
 *  语义与 SQLite 口 profile/confirm.ts（store.ts:3735 转发）和 profile/correction.ts profileAudit
 *  逐条对齐：只有最新修订可确认；确认人不得是产出人；已确认幂等原样返回（不新增审计行）；
 *  成功时同一事务置 status='confirmed' 并写一条 action='confirm'、field='' 的 profile_audit 行。
 *  profile_audit 的 sequence 在 PG 侧是 IDENTITY（knowledge-schema.sql:599），排序口径不变。
 */
import { identifier } from '../../schema.js';
import { parseProjectProfile } from '../../profile/project-profile.js';
import type { ProfileRevisionRecord } from '../../profile/register.js';
import type { ProfileConfirmInput } from '../../profile/confirm.js';
import type { PgKnowledgeConn, PgRow } from './connection.js';

/** 审计行类型：PG 驱动返回的原始行（不按 SQLite 的 SQLOutputValue 收窄）。 */
export type PgProfileAuditRow = Record<string, unknown>;

function profileConfirmError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

function rowToRecord(projectId: string, revision: number, row: PgRow): ProfileRevisionRecord {
  let document: unknown;
  try {
    document = JSON.parse(String(row.document));
  } catch {
    throw profileConfirmError('PROFILE_DOCUMENT_CORRUPT', `档案修订 ${projectId}@${revision} 文档不可解析`);
  }
  return {
    projectId,
    revision,
    document: parseProjectProfile(document),
    inputDigest: String(row.input_digest),
    protocolVersion: String(row.protocol_version),
    alsVersion: String(row.als_version),
    status: row.status === 'confirmed' ? 'confirmed' : 'draft',
    actor: String(row.actor),
    createdAt: String(row.created_at),
  };
}

/** 读固定修订：修订不存在返回 undefined（文档损坏在 rowToRecord 抛 PROFILE_DOCUMENT_CORRUPT）。 */
function readRevision(conn: PgKnowledgeConn, projectId: string, revision: number): ProfileRevisionRecord | undefined {
  const row = conn.query(
    'SELECT document,input_digest,protocol_version,als_version,status,actor,created_at FROM project_profiles WHERE project_id=? AND revision=?',
    [projectId, revision],
  )[0];
  return row ? rowToRecord(projectId, revision, row) : undefined;
}

/** 确认项目档案修订（store.ts confirmProjectProfile 同契约）：修订不存在→ PROFILE_REVISION_NOT_FOUND；
 *  非该项目最新修订→ PROFILE_REVISION_NOT_LATEST；确认人与修订产出人相同→ PROFILE_CONFIRM_SELF_APPROVAL。 */
export function confirmProjectProfile(conn: PgKnowledgeConn, input: ProfileConfirmInput): ProfileRevisionRecord {
  identifier(input.projectId);
  identifier(input.actor);
  if (!Number.isSafeInteger(input.revision) || input.revision < 1)
    throw profileConfirmError('PROFILE_REVISION_INVALID', 'revision 必须为正整数');
  if (typeof input.reason !== 'string' || !input.reason.trim() || input.reason.length > 512)
    throw profileConfirmError('PROFILE_INVALID', '确认原因必须为非空且不超过 512 字符的字符串');
  // K-15：修订存在性、最新修订与自审校验全部移入事务，UPDATE 加 status='draft' CAS 守卫——
  // 检查与写入同事务，消除「事务外检查 + 事务内无条件 UPDATE」的 TOCTOU。
  let confirmedInTx: ProfileRevisionRecord | undefined;
  conn.transaction(() => {
    const existing = readRevision(conn, input.projectId, input.revision);
    if (!existing) throw profileConfirmError('PROFILE_REVISION_NOT_FOUND', `档案修订不存在: ${input.projectId}@${input.revision}`);
    const maxRevision = Number(conn.query('SELECT COALESCE(MAX(revision),0) AS max_revision FROM project_profiles WHERE project_id=?', [input.projectId])[0]?.max_revision ?? 0);
    if (input.revision !== maxRevision)
      throw profileConfirmError('PROFILE_REVISION_NOT_LATEST', `只有最新修订可确认: ${input.projectId}@${input.revision}`);
    if (existing.actor === input.actor) throw profileConfirmError('PROFILE_CONFIRM_SELF_APPROVAL', '本人不能确认自己产出的档案修订');
    if (existing.status === 'confirmed') {
      confirmedInTx = existing; // 幂等：已确认原样返回，不新增审计行。
      return;
    }
    const updated = conn.execute(
      "UPDATE project_profiles SET status='confirmed' WHERE project_id=? AND revision=? AND status='draft'",
      [input.projectId, input.revision],
    );
    if (updated !== 1) throw profileConfirmError('PROFILE_CONFIRM_CONFLICT', `档案修订状态已变化，确认被拒绝: ${input.projectId}@${input.revision}`);
    conn.execute(
      'INSERT INTO profile_audit(project_id,revision,action,field,actor,reason,created_at) VALUES(?,?,?,?,?,?,?)',
      [input.projectId, input.revision, 'confirm', '', input.actor, input.reason, new Date().toISOString()],
    );
  });
  const confirmed = confirmedInTx ?? readRevision(conn, input.projectId, input.revision);
  if (!confirmed) throw profileConfirmError('PROFILE_REVISION_NOT_FOUND', `档案修订不存在: ${input.projectId}@${input.revision}`);
  return confirmed;
}

/** 审计清单（store.ts profileAuditRows 同契约）：字段级更正留痕按序号倒序，limit 夹取 [1,200]。 */
export function profileAuditRows(conn: PgKnowledgeConn, projectId: string, options: { limit?: number } = {}): PgProfileAuditRow[] {
  identifier(projectId);
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 50), 1), 200);
  return conn.query('SELECT * FROM profile_audit WHERE project_id=? ORDER BY sequence DESC LIMIT ?', [projectId, limit]);
}
