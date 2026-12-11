/** 项目档案确认（PRJ-07）：确认规则（谁能确认、哪一版可确认、幂等）与「检索用哪一版档案」的选择。
 *  只有最新修订可确认；确认人不得是产出该修订的登记/更正人（本人不确认自己）；已确认再确认幂等返回。
 *  检索口径：最新 confirmed 修订优先，无 confirmed 用最新修订并如实记为 draft（有更新修订时带 pendingRevision）。
 *  持 db，不碰 HTTP。 */
import type { DatabaseSync } from 'node:sqlite';
import { identifier } from '../schema.js';
import { parseProjectProfile, type ProjectProfile } from './project-profile.js';
import type { ProfileRevisionRecord } from './register.js';

/** 检索用档案（PRJ-07）：所选修订的档案文档与元数据；status='draft' 表示依据的是未确认草稿。 */
export interface RetrievalProfile {
  profile: ProjectProfile;
  revision: number;
  status: 'draft' | 'confirmed';
  /** 所选修订之后还有更新的（未确认）修订时给出其修订号。 */
  pendingRevision?: number;
}

export interface ProfileConfirmInput {
  projectId: string;
  revision: number;
  /** 确认人：不得与该修订的登记人/更正人相同。 */
  actor: string;
  reason: string;
}

function profileConfirmError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

/** 该项目现存最大修订号：无修订为 0。 */
function maxRevisionOf(db: DatabaseSync, projectId: string): number {
  const row = db
    .prepare('SELECT COALESCE(MAX(revision),0) AS max_revision FROM project_profiles WHERE project_id=?')
    .get(projectId);
  return row && typeof row === 'object' && 'max_revision' in row ? Number(row.max_revision) : 0;
}

function rowToRecord(projectId: string, revision: number, row: Record<string, unknown>): ProfileRevisionRecord {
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
function readRevision(db: DatabaseSync, projectId: string, revision: number): ProfileRevisionRecord | undefined {
  const row = db
    .prepare('SELECT document,input_digest,protocol_version,als_version,status,actor,created_at FROM project_profiles WHERE project_id=? AND revision=?')
    .get(projectId, revision);
  if (!row || typeof row !== 'object') return undefined;
  return rowToRecord(projectId, revision, row);
}

/** 确认项目档案修订（PRJ-07）：修订不存在→ PROFILE_REVISION_NOT_FOUND；非该项目最新修订→ PROFILE_REVISION_NOT_LATEST；
 *  确认人与修订产出人（actor 列）相同→ PROFILE_CONFIRM_SELF_APPROVAL。已 confirmed 幂等原样返回（不新增审计行）；
 *  成功时同一事务置 status='confirmed' 并写一条 action='confirm'、field='' 的 profile_audit 行。 */
export function confirmProfile(db: DatabaseSync, input: ProfileConfirmInput): ProfileRevisionRecord {
  identifier(input.projectId);
  identifier(input.actor);
  if (!Number.isSafeInteger(input.revision) || input.revision < 1)
    throw profileConfirmError('PROFILE_REVISION_INVALID', 'revision 必须为正整数');
  if (typeof input.reason !== 'string' || !input.reason.trim() || input.reason.length > 512)
    throw profileConfirmError('PROFILE_INVALID', '确认原因必须为非空且不超过 512 字符的字符串');
  const existing = readRevision(db, input.projectId, input.revision);
  if (!existing) throw profileConfirmError('PROFILE_REVISION_NOT_FOUND', `档案修订不存在: ${input.projectId}@${input.revision}`);
  if (input.revision !== maxRevisionOf(db, input.projectId))
    throw profileConfirmError('PROFILE_REVISION_NOT_LATEST', `只有最新修订可确认: ${input.projectId}@${input.revision}`);
  if (existing.actor === input.actor) throw profileConfirmError('PROFILE_CONFIRM_SELF_APPROVAL', '本人不能确认自己产出的档案修订');
  if (existing.status === 'confirmed') return existing;
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare("UPDATE project_profiles SET status='confirmed' WHERE project_id=? AND revision=?").run(input.projectId, input.revision);
    db.prepare('INSERT INTO profile_audit(project_id,revision,action,field,actor,reason,created_at) VALUES(?,?,?,?,?,?,?)').run(
      input.projectId,
      input.revision,
      'confirm',
      '',
      input.actor,
      input.reason,
      new Date().toISOString(),
    );
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  const confirmed = readRevision(db, input.projectId, input.revision);
  if (!confirmed) throw profileConfirmError('PROFILE_REVISION_NOT_FOUND', `档案修订不存在: ${input.projectId}@${input.revision}`);
  return confirmed;
}

/** 检索用档案选择（PRJ-07）：取最新 confirmed 修订；没有 confirmed 则取最新修订（status 记 'draft'）；
 *  最新修订号大于所选修订号时带 pendingRevision。项目没有任何修订返回 undefined。 */
export function resolveRetrievalProfile(db: DatabaseSync, projectId: string): RetrievalProfile | undefined {
  identifier(projectId);
  const latest = maxRevisionOf(db, projectId);
  if (latest === 0) return undefined;
  const confirmedRow = db
    .prepare("SELECT revision FROM project_profiles WHERE project_id=? AND status='confirmed' ORDER BY revision DESC LIMIT 1")
    .get(projectId);
  const confirmedRevision =
    confirmedRow && typeof confirmedRow === 'object' && 'revision' in confirmedRow ? Number(confirmedRow.revision) : 0;
  const chosenRevision = confirmedRevision > 0 ? confirmedRevision : latest;
  const record = readRevision(db, projectId, chosenRevision);
  if (!record) throw profileConfirmError('PROFILE_REVISION_NOT_FOUND', `档案修订不存在: ${projectId}@${chosenRevision}`);
  return {
    profile: record.document,
    revision: chosenRevision,
    status: record.status,
    ...(chosenRevision < latest ? { pendingRevision: latest } : {}),
  };
}
