// 2.0 角色卡快照（架构 §4.4）：version 从 1 升到 2，roles 为规范化后的角色卡。
// 摘要算法与 v1 相同——对 { version, roles, requirements } 的 JSON 取 sha256，
// 注册边界保持封闭键加摘要复算：摘要绝不取信于调用方。
import { createHash } from 'node:crypto';
import { identifier } from '../schema.js';
import type { ClinicalRoleRequirement } from '../clinicalRoles.js';
import { normalizeCardV2, type ClinicalRoleCardV2 } from './card-v2.js';

export interface ClinicalRoleSnapshotV2 {
  version: '2';
  digest: string;
  roles: readonly ClinicalRoleCardV2[];
  requirements: readonly ClinicalRoleRequirement[];
}

const canonical = (value: unknown): string => JSON.stringify(value);
const digest = (value: unknown): string => createHash('sha256').update(canonical(value)).digest('hex');
const ROLE_DIGEST_HEX = /^[a-f0-9]{64}$/;
function fail(code: string): never { throw new Error(code); }
const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value)
  && Object.getPrototypeOf(value) === Object.prototype;
const snapshotIdentifier = (value: unknown, code: string): string => {
  if (typeof value !== 'string') fail(code);
  try { identifier(value); } catch { fail(code); }
  return value;
};

const requirementOf = (entry: unknown): ClinicalRoleRequirement => {
  if (!isPlainObject(entry)) fail('CLINICAL_ROLE_SNAPSHOT_REQUIREMENT_INVALID');
  for (const key of Object.keys(entry)) {
    if (key !== 'pluginId' && key !== 'id' && key !== 'version') fail('CLINICAL_ROLE_SNAPSHOT_REQUIREMENT_INVALID');
  }
  return Object.freeze({
    pluginId: snapshotIdentifier(entry.pluginId, 'CLINICAL_ROLE_SNAPSHOT_REQUIREMENT_INVALID'),
    id: snapshotIdentifier(entry.id, 'CLINICAL_ROLE_SNAPSHOT_REQUIREMENT_INVALID'),
    version: snapshotIdentifier(entry.version, 'CLINICAL_ROLE_SNAPSHOT_REQUIREMENT_INVALID'),
  });
};
const requirementAt = (value: Record<string, unknown>, key: string): readonly ClinicalRoleRequirement[] => {
  const raw = value[key];
  if (!Array.isArray(raw) || raw.length > 1024) fail('CLINICAL_ROLE_SNAPSHOT_REQUIREMENTS_INVALID');
  return Object.freeze(raw.map((entry: unknown) => requirementOf(entry)));
};

/** 契约：由 2.0 角色卡与插件角色需求构造快照——卡先规范化、按 id/version 排序，需求按
 *  pluginId/id/version 排序，摘要对排序后的 { version, roles, requirements } 复算，产出不可变对象。 */
export function createClinicalRoleSnapshotV2(
  cards: readonly ClinicalRoleCardV2[],
  requirements: readonly ClinicalRoleRequirement[],
): ClinicalRoleSnapshotV2 {
  const roles = cards.map((card) => normalizeCardV2(card))
    .sort((a, b) => a.id.localeCompare(b.id) || a.version.localeCompare(b.version));
  const frozenRequirements = Object.freeze(requirements
    .map((item) => Object.freeze({ ...item }))
    .sort((a, b) => a.pluginId.localeCompare(b.pluginId)
      || a.id.localeCompare(b.id) || a.version.localeCompare(b.version)));
  const content = { version: '2' as const, roles, requirements: frozenRequirements };
  return Object.freeze({ ...content, digest: digest(content) });
}

/** 注册边界合同：只接受由 createClinicalRoleSnapshotV2 产出的完整快照。未知字段、畸形角色卡
 *  以及任何 body 与 digest 不一致的手工改动一律拒绝——与 v1 同一原则：摘要绝不取信于调用方。
 *  卡结构错误以 ROLE_CARD_INVALID:* 抛出，其余以 CLINICAL_ROLE_SNAPSHOT_* 抛出，
 *  调用方负责映射为各自的错误类型。 */
export function parseClinicalRoleSnapshotV2(value: unknown): ClinicalRoleSnapshotV2 {
  if (!isPlainObject(value)) fail('CLINICAL_ROLE_SNAPSHOT_INVALID');
  for (const key of Object.keys(value)) {
    if (key !== 'version' && key !== 'digest' && key !== 'roles' && key !== 'requirements') {
      fail(`CLINICAL_ROLE_SNAPSHOT_UNKNOWN_FIELD:${key}`);
    }
  }
  if (value.version !== '2') fail('CLINICAL_ROLE_SNAPSHOT_VERSION_INVALID');
  if (typeof value.digest !== 'string' || !ROLE_DIGEST_HEX.test(value.digest)) {
    fail('CLINICAL_ROLE_SNAPSHOT_DIGEST_INVALID');
  }
  if (!Array.isArray(value.roles) || value.roles.length > 1024) fail('CLINICAL_ROLE_SNAPSHOT_ROLES_INVALID');
  const roles = Object.freeze(value.roles.map((entry: unknown) => normalizeCardV2(entry)));
  const requirements = requirementAt(value, 'requirements');
  const recomputed = digest({ version: '2' as const, roles, requirements });
  if (recomputed !== value.digest) fail('CLINICAL_ROLE_SNAPSHOT_DIGEST_MISMATCH');
  return Object.freeze({ version: '2' as const, digest: value.digest, roles, requirements });
}
