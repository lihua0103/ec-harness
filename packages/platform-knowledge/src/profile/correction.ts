/** 项目档案人工更正（PRJ-05）：一次更正产生一个新修订 + 一条 profile_audit 留痕 + 一条学习信号。
 *  更正后的字段为高置信并带证据；其余字段自基线修订原样继承（含其置信度）。
 *  同一更正请求重放幂等：按更正请求本身的输入联合摘要去重（与登记共用 pp_input_digest 唯一索引），
 *  重放直接返回既有修订，不新增任何行。
 *  SQLite 直连实现已随文件口退役：本文件只保留更正请求/结果的合同类型与纯校验。 */
import { randomUUID } from 'node:crypto';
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

function correctionInputDigest(baseRevision: number, field: ProfileFieldKey, value: string, evidence: ProfileEvidence[]): string {
  return digest({ baseRevision, field, value, evidence });
}

/** 重放幂等返回：既有修订 + 其首提时的审计序号与学习个案 ID（首提同事务已写入；
 *  修订非本入口创建时留痕缺失，按 0/空串如实返回，不抛错、不补行）。 */