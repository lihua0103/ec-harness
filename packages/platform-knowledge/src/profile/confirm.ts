/** 项目档案确认（PRJ-07）：确认规则（谁能确认、哪一版可确认、幂等）与「检索用哪一版档案」的选择。
 *  只有最新修订可确认；确认人不得是产出该修订的登记/更正人（本人不确认自己）；已确认再确认幂等返回。
 *  检索口径：最新 confirmed 修订优先，无 confirmed 用最新修订并如实记为 draft（有更新修订时带 pendingRevision）。
 *  持 db，不碰 HTTP。 */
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