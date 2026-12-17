/** 项目档案登记（PRJ-02/04）：执行域插件抽取的档案文档经控制面校验后按修订登记。
 *  同 input_digest 重复登记幂等（不建新修订）；方案或 ALS 换版（input_digest 不同）产生新修订，
 *  旧修订原样保留；profileRevision 读固定修订，在途 Run 引用不漂移。 */
import type { PgKnowledgeConn } from '../pg/store/connection.js';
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

/** 登记结果：新（或幂等重放命中的既有）修订号；created=false 表示同输入重放，未建新修订。 */
export interface ProfileRegistrationResult {
  projectId: string;
  revision: number;
  created: boolean;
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

/** 行 → 修订记录：文档不可解析 → PROFILE_DOCUMENT_CORRUPT。 */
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
 *  抽取登记一律为 draft——低置信项只进草稿（PRJ-03 待确认通道），确认走单独的确认流程；
 *  文档形状/置信度枚举不符经 parseProjectProfile 以 PROFILE_INVALID 拒收，未抽到的字段保持 null 不补造。
 *  KNW-26：同项目 protocolVersion 变化（首次登记不触发）对该项目下已有知识记 INPUT_PROTOCOL_CHANGED，
 *  影响记录口由调用方注入（impact 缺省时不记，读/写档案本身不受影响）。
 *  同一事务内完成幂等判定、修订插入与影响登记；表与 pp_input_digest 唯一索引由 knowledge-schema.sql 建出。 */
export function registerProfileExtraction(
  conn: PgKnowledgeConn,
  input: ProfileRegistrationInput,
  impact?: ProfileImpactRecorder,
): ProfileRegistrationResult {
  identifier(input.projectId);
  identifier(input.actor);
  if (typeof input.inputDigest !== 'string' || !/^[a-f0-9]{64}$/.test(input.inputDigest))
    throw profileError('PROFILE_INPUT_DIGEST_INVALID', 'inputDigest 必须为 64 位十六进制摘要');
  const protocolVersion = requireVersion(input.protocolVersion, 'protocolVersion');
  const alsVersion = requireVersion(input.alsVersion, 'alsVersion');
  const document = parseProjectProfile(input.document);
  return conn.transaction(() => {
    // 同一输入重放：input_digest 命中既有修订即幂等返回，不新增修订、不动旧行。
    const existing = conn.query('SELECT revision FROM project_profiles WHERE project_id=? AND input_digest=?', [
      input.projectId,
      input.inputDigest,
    ])[0];
    if (existing) return { projectId: input.projectId, revision: Number(existing.revision), created: false };
    const prior = conn.query(
      'SELECT protocol_version FROM project_profiles WHERE project_id=? ORDER BY revision DESC LIMIT 1',
      [input.projectId],
    )[0];
    const protocolChanged = prior !== undefined && String(prior.protocol_version) !== protocolVersion;
    const revision = Number(conn.query('SELECT COALESCE(MAX(revision),0) AS max_revision FROM project_profiles WHERE project_id=?', [input.projectId])[0]?.max_revision ?? 0) + 1;
    conn.execute(
      'INSERT INTO project_profiles(project_id,revision,document,input_digest,protocol_version,als_version,status,actor,created_at) VALUES(?,?,?,?,?,?,?,?,?)',
      [
        input.projectId,
        revision,
        canonical(document),
        input.inputDigest,
        protocolVersion,
        alsVersion,
        'draft',
        input.actor,
        new Date().toISOString(),
      ],
    );
    // KNW-26：换版只影响登记前已存在的知识（每个 knowledge 取当前最高修订）；首次登记不触发。
    if (protocolChanged && impact !== undefined) {
      const targets = conn.query('SELECT id, MAX(revision) AS revision FROM knowledge_revisions WHERE project_id=? GROUP BY id', [
        input.projectId,
      ]);
      for (const target of targets) {
        impact.recordChangeImpact({
          knowledgeId: String(target.id),
          revision: Number(target.revision),
          changeKind: 'INPUT_PROTOCOL_CHANGED',
          actor: input.actor,
        });
      }
    }
    return { projectId: input.projectId, revision, created: true };
  });
}

/** 读固定修订（PRJ-04）：修订不存在返回 undefined，绝不回落到最新修订（在途 Run 引用不漂移）。 */
export function profileRevision(conn: PgKnowledgeConn, projectId: string, revision: number): ProfileRevisionRecord | undefined {
  identifier(projectId);
  if (!Number.isSafeInteger(revision) || revision < 1) throw profileError('PROFILE_REVISION_INVALID', 'revision 必须为正整数');
  const row = conn.query(
    'SELECT document,input_digest,protocol_version,als_version,status,actor,created_at FROM project_profiles WHERE project_id=? AND revision=?',
    [projectId, revision],
  )[0];
  if (!row) return undefined;
  return rowToRecord(projectId, revision, row);
}