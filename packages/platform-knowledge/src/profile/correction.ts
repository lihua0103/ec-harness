/** 项目档案人工更正（PRJ-05）：一次更正产生一个新修订 + 一条 profile_audit 留痕 + 一条学习信号。
 *  更正后的字段为高置信并带证据；其余字段自基线修订原样继承（含其置信度）。
 *  同一更正请求重放幂等：按更正请求本身的输入联合摘要去重（与登记共用 pp_input_digest 唯一索引），
 *  重放直接返回既有修订，不新增任何行。
 *  学习信号写入 learning_cases（business.clarified）：与 store.learningCaseInsert 同构的最小 insert——
 *  learningCaseOpen 需要 KnowledgeStore 实例，而本入口只持有 DatabaseSync，故在此按同一列约定落行。 */
import { randomUUID } from 'node:crypto';
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import { canonical, digest, identifier } from '../schema.js';
import {
  parseProjectProfile,
  parseProfileEvidence,
  PROFILE_FIELD_KEYS,
  type ProfileEvidence,
  type ProfileFieldKey,
} from './project-profile.js';

export interface ProfileCorrectionInput {
  projectId: string;
  /** 更正基线：新修订自该修订继承未更正字段；基线不存在→ PROFILE_REVISION_NOT_FOUND。 */
  baseRevision: number;
  field: ProfileFieldKey;
  /** 人工确认后的字段值（非空字符串）。 */
  value: string;
  /** 更正依据：方案页码或 ALS 单元格等受控证据位置。 */
  evidence: ProfileEvidence[];
  actor: string;
  reason: string;
}

/** 更正结果：新（或重放命中的既有）修订号 + 该修订同事务写入的审计序号与学习个案 ID。 */
export interface ProfileCorrectionResult {
  projectId: string;
  revision: number;
  auditSequence: number;
  learningCaseId: string;
}

function profileError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

/** 学习信号的固定来源标注：个案语义见 learning.ts；projectionVersion 随本入口的落行约定走版本号。 */
const CORRECTION_PLUGIN_ID = 'project-profile';
const CORRECTION_PROJECTION_VERSION = 'profile-correction-v1';

function maxRevision(db: DatabaseSync, projectId: string): number {
  const row = db.prepare('SELECT COALESCE(MAX(revision),0) AS max_revision FROM project_profiles WHERE project_id=?').get(projectId);
  return row && typeof row.max_revision === 'number' ? row.max_revision : 0;
}

/** 更正后按 event_id 反查学习个案 ID（同事务已写入，缺失即内部不一致）。 */
function learningCaseId(db: DatabaseSync, eventId: string): string {
  const row = db.prepare('SELECT case_id FROM learning_cases WHERE event_id=?').get(eventId);
  if (!row || typeof row.case_id !== 'string' || !row.case_id) throw profileError('PROFILE_LEARNING_SIGNAL_MISSING', '学习信号写入失败');
  return row.case_id;
}

/** 更正请求的输入联合摘要（与登记的 inputDigest 同语义，共用 pp_input_digest 唯一索引）：
 *  对 baseRevision + 更正字段/值 + 证据引用取 canonical SHA-256，同一更正请求必得同一摘要。
 *  actor/reason 是留痕文案，不参与摘要；纯函数。 */
function correctionInputDigest(baseRevision: number, field: ProfileFieldKey, value: string, evidence: ProfileEvidence[]): string {
  return digest({ baseRevision, field, value, evidence });
}

/** 重放幂等返回：既有修订 + 其首提时的审计序号与学习个案 ID（首提同事务已写入；
 *  修订非本入口创建时留痕缺失，按 0/空串如实返回，不抛错、不补行）。 */
function existingCorrection(db: DatabaseSync, projectId: string, revision: number): ProfileCorrectionResult {
  const audit = db
    .prepare("SELECT sequence FROM profile_audit WHERE project_id=? AND revision=? AND action='correct' ORDER BY sequence DESC LIMIT 1")
    .get(projectId, revision);
  const learning = db.prepare('SELECT case_id FROM learning_cases WHERE event_id=?').get(`profile-correction:${projectId}:${revision}`);
  return {
    projectId,
    revision,
    auditSequence: audit && typeof audit.sequence === 'number' ? audit.sequence : 0,
    learningCaseId: learning && typeof learning.case_id === 'string' ? learning.case_id : '',
  };
}

/** 学习信号落行（business.clarified）：与 applyCorrection 主流程同事务的固定形状 insert。 */
function insertLearningCase(db: DatabaseSync, input: ProfileCorrectionInput, eventId: string, inputDigest: string, now: string): void {
  const sourceEvent = {
    eventId,
    contributor: input.actor,
    projectionVersion: CORRECTION_PROJECTION_VERSION,
    kind: 'business.clarified' as const,
    runId: eventId,
    inputDigest,
  };
  db.prepare(
    'INSERT INTO learning_cases(case_id,org_id,region,plugin_id,project_id,event_id,source_event,hypothesis_key,category,status,proposal,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',
  ).run(
    randomUUID(),
    '',
    '',
    CORRECTION_PLUGIN_ID,
    input.projectId,
    eventId,
    canonical(sourceEvent),
    `field-correction:${input.field}`,
    'project-profile-correction',
    'PENDING',
    null,
    now,
    now,
  );
}

/** 人工更正（PRJ-05）：基线修订 + 更正字段 → 新修订；同事务写 profile_audit 一条与学习个案一条。
 *  同一更正请求重放（input_digest 命中既有修订）直接返回该修订及其原留痕，不新增行、不抛错；
 *  基线文档损坏→ PROFILE_DOCUMENT_CORRUPT。 */
export function applyCorrection(db: DatabaseSync, input: ProfileCorrectionInput): ProfileCorrectionResult {
  identifier(input.projectId);
  identifier(input.actor);
  if (!PROFILE_FIELD_KEYS.includes(input.field)) throw profileError('PROFILE_FIELD_INVALID', `未知档案字段: ${String(input.field)}`);
  if (typeof input.value !== 'string' || !input.value.trim() || input.value.length > 512)
    throw profileError('PROFILE_INVALID', '更正值必须为非空且不超过 512 字符的字符串');
  if (typeof input.reason !== 'string' || !input.reason.trim() || input.reason.length > 512)
    throw profileError('PROFILE_INVALID', '更正原因必须为非空且不超过 512 字符的字符串');
  const evidence = parseProfileEvidence(input.evidence);
  if (!evidence.length) throw profileError('PROFILE_INVALID', '更正必须带至少一条证据位置');
  if (!Number.isSafeInteger(input.baseRevision) || input.baseRevision < 1)
    throw profileError('PROFILE_REVISION_INVALID', 'baseRevision 必须为正整数');
  const inputDigest = correctionInputDigest(input.baseRevision, input.field, input.value, evidence);

  db.exec('BEGIN IMMEDIATE');
  try {
    // 同一更正请求重放：input_digest 命中既有修订即幂等返回，不新增修订/审计/学习信号。
    const existing = db
      .prepare('SELECT revision FROM project_profiles WHERE project_id=? AND input_digest=?')
      .get(input.projectId, inputDigest);
    if (existing && typeof existing === 'object' && 'revision' in existing)
      return existingCorrection(db, input.projectId, Number(existing.revision));
    const base = db
      .prepare('SELECT document,protocol_version,als_version FROM project_profiles WHERE project_id=? AND revision=?')
      .get(input.projectId, input.baseRevision);
    if (!base || typeof base.document !== 'string') throw profileError('PROFILE_REVISION_NOT_FOUND', `基线修订不存在: ${input.projectId}@${input.baseRevision}`);
    let baseRaw: unknown;
    try {
      baseRaw = JSON.parse(String(base.document));
    } catch {
      throw profileError('PROFILE_DOCUMENT_CORRUPT', `档案修订 ${input.projectId}@${input.baseRevision} 文档不可解析`);
    }
    const baseDocument = parseProjectProfile(baseRaw);
    const nextRevision = maxRevision(db, input.projectId) + 1;
    const document = { ...baseDocument, [input.field]: { value: input.value, confidence: 'high' as const, evidence } };
    const now = new Date().toISOString();
    db.prepare(
      'INSERT INTO project_profiles(project_id,revision,document,input_digest,protocol_version,als_version,status,actor,created_at) VALUES(?,?,?,?,?,?,?,?,?)',
    ).run(
      input.projectId,
      nextRevision,
      canonical(document),
      inputDigest,
      typeof base.protocol_version === 'string' ? base.protocol_version : '',
      typeof base.als_version === 'string' ? base.als_version : '',
      'draft',
      input.actor,
      now,
    );
    const audit = db
      .prepare('INSERT INTO profile_audit(project_id,revision,action,field,actor,reason,created_at) VALUES(?,?,?,?,?,?,?)')
      .run(input.projectId, nextRevision, 'correct', input.field, input.actor, input.reason, now);
    const eventId = `profile-correction:${input.projectId}:${nextRevision}`;
    insertLearningCase(db, input, eventId, inputDigest, now);
    db.exec('COMMIT');
    return {
      projectId: input.projectId,
      revision: nextRevision,
      auditSequence: typeof audit.lastInsertRowid === 'number' ? audit.lastInsertRowid : Number(audit.lastInsertRowid),
      learningCaseId: learningCaseId(db, eventId),
    };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/** 审计行形状：profile_audit 全列（sequence/project_id/revision/action/field/actor/reason/created_at）。 */
export type ProfileAuditRow = Record<string, SQLOutputValue>;

/** 审计清单（PRJ-05）：字段级更正留痕按序号倒序，供回溯与复核。 */
export function profileAudit(db: DatabaseSync, projectId: string, options: { limit?: number } = {}): ProfileAuditRow[] {
  identifier(projectId);
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 50), 1), 200);
  return db
    .prepare('SELECT * FROM profile_audit WHERE project_id=? ORDER BY sequence DESC LIMIT ?')
    .all(projectId, limit);
}
