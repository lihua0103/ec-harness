/** 项目档案登记（PRJ-02/04）：执行域插件抽取的档案文档经控制面校验后按修订登记。
 *  同 input_digest 重复登记幂等（不建新修订）；方案或 ALS 换版（input_digest 不同）产生新修订，
 *  旧修订原样保留；profileRevision 读固定修订，在途 Run 引用不漂移。 */
import type { DatabaseSync } from 'node:sqlite';
import { canonical, identifier } from '../schema.js';
import { parseProjectProfile, type ProjectProfile } from './project-profile.js';

/** 已登记档案修订：元数据 + 解析回的档案文档。 */
export interface ProfileRevisionRecord {
  projectId: string;
  revision: number;
  document: ProjectProfile;
  inputDigest: string;
  protocolVersion: string;
  alsVersion: string;
  status: 'draft' | 'confirmed';
  actor: string;
  createdAt: string;
}

export interface ProfileRegistrationInput {
  projectId: string;
  /** 方案与 ALS 输入的联合摘要（64 位十六进制）：同摘要幂等，换版新修订。 */
  inputDigest: string;
  protocolVersion: string;
  alsVersion: string;
  /** 已抽取的档案文档：登记前经封闭键与置信度校验（PROFILE_INVALID 拒收）。 */
  document: ProjectProfile;
  actor: string;
}

/** KNW-26：输入协议换版的影响记录口——由调用方注入知识库写入口（store.recordChangeImpact），
 *  本模块只负责识别「同项目 protocolVersion 变化」，不直接依赖存储实现。 */
export interface ProfileImpactRecorder {
  recordChangeImpact(input: {
    knowledgeId: string;
    revision: number;
    changeKind: 'INPUT_PROTOCOL_CHANGED';
    actor: string;
  }): boolean;
}

function profileError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

/** 版本字符串：非空、去首尾空白、≤160 字符。 */
function requireVersion(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 160)
    throw profileError('PROFILE_INVALID', `${field} 必须为非空且不超过 160 字符的字符串`);
  return value.trim();
}

/** 按项目取下一修订号：现存最大修订 + 1；首修订为 1。 */
function nextRevision(db: DatabaseSync, projectId: string): number {
  const row = db.prepare('SELECT COALESCE(MAX(revision),0) AS max_revision FROM project_profiles WHERE project_id=?').get(projectId);
  const current = row && typeof row === 'object' && 'max_revision' in row ? Number(row.max_revision) : 0;
  return current + 1;
}

function rowToRecord(projectId: string, revision: number, row: Record<string, unknown>): ProfileRevisionRecord {
  let document: unknown;
  try {
    document = JSON.parse(String(row.document));
  } catch {
    throw profileError('PROFILE_DOCUMENT_CORRUPT', `档案修订 ${projectId}@${revision} 文档不可解析`);
  }
  const status = row.status === 'confirmed' ? 'confirmed' : 'draft';
  return {
    projectId,
    revision,
    document: parseProjectProfile(document),
    inputDigest: String(row.input_digest),
    protocolVersion: String(row.protocol_version),
    alsVersion: String(row.als_version),
    status,
    actor: String(row.actor),
    createdAt: String(row.created_at),
  };
}

/** 登记项目档案（PRJ-02/04）：同 (projectId, inputDigest) 幂等返回原修订；换版建新修订，旧行不动。
 *  抽取登记一律为 draft——低置信项只进草稿，确认走单独的确认流程。
 *  KNW-26：同项目 protocolVersion 变化（首次登记不触发）对该项目下已有知识记 INPUT_PROTOCOL_CHANGED，
 *  影响记录口由调用方注入（impact 缺省时不记，读/写档案本身不受影响）。 */
export function registerProfileExtraction(
  db: DatabaseSync,
  input: ProfileRegistrationInput,
  impact?: ProfileImpactRecorder,
): {
  projectId: string;
  revision: number;
  created: boolean;
} {
  identifier(input.projectId);
  identifier(input.actor);
  if (typeof input.inputDigest !== 'string' || !/^[a-f0-9]{64}$/.test(input.inputDigest))
    throw profileError('PROFILE_INPUT_DIGEST_INVALID', 'inputDigest 必须为 64 位十六进制摘要');
  const protocolVersion = requireVersion(input.protocolVersion, 'protocolVersion');
  const alsVersion = requireVersion(input.alsVersion, 'alsVersion');
  const document = parseProjectProfile(input.document);
  const existing = db
    .prepare('SELECT revision FROM project_profiles WHERE project_id=? AND input_digest=?')
    .get(input.projectId, input.inputDigest);
  if (existing && typeof existing === 'object' && 'revision' in existing) {
    return { projectId: input.projectId, revision: Number(existing.revision), created: false };
  }
  const prior = db
    .prepare('SELECT protocol_version FROM project_profiles WHERE project_id=? ORDER BY revision DESC LIMIT 1')
    .get(input.projectId);
  const protocolChanged =
    prior !== undefined && typeof prior === 'object' && 'protocol_version' in prior &&
    String(prior.protocol_version) !== protocolVersion;
  const revision = nextRevision(db, input.projectId);
  db.prepare(
    'INSERT INTO project_profiles(project_id,revision,document,input_digest,protocol_version,als_version,status,actor,created_at) VALUES(?,?,?,?,?,?,?,?,?)',
  ).run(
    input.projectId,
    revision,
    canonical(document),
    input.inputDigest,
    protocolVersion,
    alsVersion,
    'draft',
    input.actor,
    new Date().toISOString(),
  );
  // KNW-26：换版只影响登记前已存在的知识（每个 knowledge 取当前最高修订）；首次登记不触发。
  if (protocolChanged && impact !== undefined) {
    const targets = db
      .prepare('SELECT id, MAX(revision) AS revision FROM knowledge_revisions WHERE project_id=? GROUP BY id')
      .all(input.projectId);
    for (const target of targets) {
      if (!target || typeof target !== 'object' || !('id' in target) || !('revision' in target)) continue;
      impact.recordChangeImpact({
        knowledgeId: String(target.id),
        revision: Number(target.revision),
        changeKind: 'INPUT_PROTOCOL_CHANGED',
        actor: input.actor,
      });
    }
  }
  return { projectId: input.projectId, revision, created: true };
}

/** 读固定修订（PRJ-04）：修订不存在返回 undefined，绝不回落到最新修订（在途 Run 引用不漂移）。 */
export function profileRevision(db: DatabaseSync, projectId: string, revision: number): ProfileRevisionRecord | undefined {
  identifier(projectId);
  if (!Number.isSafeInteger(revision) || revision < 1) throw profileError('PROFILE_REVISION_INVALID', 'revision 必须为正整数');
  const row = db
    .prepare('SELECT document,input_digest,protocol_version,als_version,status,actor,created_at FROM project_profiles WHERE project_id=? AND revision=?')
    .get(projectId, revision);
  if (!row || typeof row !== 'object') return undefined;
  return rowToRecord(projectId, revision, row);
}
