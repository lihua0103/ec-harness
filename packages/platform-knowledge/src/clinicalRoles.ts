import { createHash } from 'node:crypto';
import { identifier } from './schema.js';
import { manifestDigest, type ClinicalRoleDeclaration, type KnowledgeManifest } from './manifest.js';
import { parseClinicalRoleSnapshotV2, type ClinicalRoleSnapshotV2 } from './role-cards/snapshot-v2.js';

export interface ClinicalRoleCandidate extends Omit<ClinicalRoleDeclaration, 'topics' | 'capabilities'> {
  readonly topics: readonly string[];
  readonly capabilities: readonly string[];
  provider: {
    pluginId: string;
    pluginVersion: string;
    agentVersion: string;
    manifestDigest: string;
  };
}
export interface ClinicalRoleRequirement {
  pluginId: string;
  id: string;
  version: string;
}
export interface ClinicalRoleSnapshot {
  version: '1';
  digest: string;
  roles: readonly ClinicalRoleCandidate[];
  requirements: readonly ClinicalRoleRequirement[];
}
export interface ClinicalRoleDiagnostic {
  code: string;
  id?: string;
  version?: string;
  pluginId?: string;
  message: string;
}
export interface ClinicalRoleSelection {
  diagnostics: readonly ClinicalRoleDiagnostic[];
  matches: readonly ClinicalRoleCandidate[];
}
export interface ClinicalRoleManifestInput {
  manifest: KnowledgeManifest;
  pluginVersion: string;
}

/** 规范化 JSON（对象键排序、递归）：摘要不随存储/序列化键序漂移。 */
const canonical = (value: unknown): string => {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
};
const digest = (value: unknown): string => createHash('sha256').update(canonical(value)).digest('hex');

export function createClinicalRoleSnapshot(manifests: readonly ClinicalRoleManifestInput[]): ClinicalRoleSnapshot {
  const sources = manifests.map(({ manifest, pluginVersion }) => ({
    manifest,
    pluginVersion,
    manifestDigest: manifestDigest(manifest),
  })).sort((a, b) => a.manifest.pluginId.localeCompare(b.manifest.pluginId)
    || a.pluginVersion.localeCompare(b.pluginVersion)
    || a.manifest.agent.version.localeCompare(b.manifest.agent.version)
    || a.manifestDigest.localeCompare(b.manifestDigest));
  const roles: ClinicalRoleCandidate[] = [];
  const requirements: ClinicalRoleRequirement[] = [];
  for (const source of sources) {
    for (const role of source.manifest.clinicalRoles ?? []) {
      roles.push({
        ...role,
        topics: [...role.topics],
        capabilities: [...role.capabilities],
        provider: {
          pluginId: source.manifest.pluginId,
          pluginVersion: source.pluginVersion,
          agentVersion: source.manifest.agent.version,
          manifestDigest: source.manifestDigest,
        },
      });
    }
    for (const requirement of source.manifest.clinicalRoleRequirements ?? []) {
      requirements.push({ pluginId: source.manifest.pluginId, ...requirement });
    }
  }
  roles.sort((a, b) => a.id.localeCompare(b.id) || a.version.localeCompare(b.version)
    || b.priority - a.priority || a.provider.pluginId.localeCompare(b.provider.pluginId));
  requirements.sort((a, b) => a.pluginId.localeCompare(b.pluginId)
    || a.id.localeCompare(b.id) || a.version.localeCompare(b.version));
  const frozenRoles = Object.freeze(roles.map((role) => Object.freeze({
    ...role,
    topics: Object.freeze([...role.topics]),
    capabilities: Object.freeze([...role.capabilities]),
    provider: Object.freeze({ ...role.provider }),
  })));
  const frozenRequirements = Object.freeze(requirements.map((item) => Object.freeze({ ...item })));
  const content = { version: '1' as const, roles: frozenRoles, requirements: frozenRequirements };
  return Object.freeze({ ...content, digest: digest(content) });
}

export function selectClinicalRoles(
  snapshot: ClinicalRoleSnapshot,
  input: {
    topics?: readonly string[];
    capabilities?: readonly string[];
    roles?: readonly { id: string; version: string }[];
    /** 条件扩展（目标 §3）：true 时显式角色是选角下限（无条件保留），其余候选按主题/能力
     *  条件叠加；false 时只返回显式角色（精确指定语义）。默认 false。 */
    extend?: boolean;
  },
): ClinicalRoleSelection {
  const diagnostics: ClinicalRoleDiagnostic[] = [];
  const explicit = input.roles ?? [];
  const requested = new Set(explicit.map((role) => `${role.id}@${role.version}`));
  for (const role of explicit) {
    if (!snapshot.roles.some((candidate) => candidate.id === role.id && candidate.version === role.version)) {
      diagnostics.push({ code: 'ROLE_VERSION_NOT_FOUND', ...role, message: `No provider for ${role.id}@${role.version}.` });
    }
  }
  for (const requirement of snapshot.requirements) {
    if (!snapshot.roles.some((candidate) => candidate.id === requirement.id && candidate.version === requirement.version)) {
      diagnostics.push({
        code: 'ROLE_REQUIREMENT_UNMET', ...requirement,
        message: `${requirement.pluginId} requires ${requirement.id}@${requirement.version}.`,
      });
    }
  }
  const topics = new Set(input.topics ?? []);
  const capabilities = new Set(input.capabilities ?? []);
  const extend = input.extend === true;
  const matches = snapshot.roles.filter((role) => {
    if (requested.size && requested.has(`${role.id}@${role.version}`)) return true;
    if (requested.size && !extend) return false;
    if (topics.size && !role.topics.some((topic) => topics.has(topic))) return false;
    if (capabilities.size && !role.capabilities.some((capability) => capabilities.has(capability))) return false;
    return true;
  }).sort((a, b) => b.priority - a.priority);
  if (!matches.length && (requested.size || topics.size || capabilities.size)
    && !diagnostics.some((item) => item.code === 'ROLE_VERSION_NOT_FOUND')) {
    diagnostics.push({ code: 'ROLE_NO_MATCH', message: 'No clinical role matches the task criteria.' });
  }
  return Object.freeze({ diagnostics: Object.freeze(diagnostics), matches: Object.freeze(matches) });
}

const ROLE_DIGEST_HEX = /^[a-f0-9]{64}$/;
const snapshotFail = (code: string): never => { throw new Error(code); };
const snapshotIdentifier = (value: unknown, code: string): string => {
  if (typeof value !== 'string') snapshotFail(code);
  try { identifier(value); } catch { snapshotFail(code); }
  return value as string;
};
const snapshotText = (value: unknown, code: string, max: number): string => {
  if (typeof value !== 'string' || !value.trim() || value.length > max) snapshotFail(code);
  return value as string;
};
const snapshotIdentifiers = (value: unknown, code: string): readonly string[] => {
  if (!Array.isArray(value) || value.length > 128) snapshotFail(code);
  return Object.freeze((value as unknown[]).map((item) => snapshotIdentifier(item, code)));
};

/** 普通对象守卫：与 manifest/快照各解析器同一判定，供版本分派安全读取 version 键。 */
const isSnapshotRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value)
  && Object.getPrototypeOf(value) === Object.prototype;

/** 注册边界合同：按快照版本分派——'1' 走下方 v1 原有逻辑（行为不变），'2' 交给 v2 解析器
 *  （role-cards/snapshot-v2.ts，同一封闭键加摘要复算原则）；返回两种快照的联合类型。 */
export function parseClinicalRoleSnapshot(value: unknown): ClinicalRoleSnapshot | ClinicalRoleSnapshotV2 {
  if (isSnapshotRecord(value) && value.version === '2') {
    return parseClinicalRoleSnapshotV2(value);
  }
  return parseClinicalRoleSnapshotV1(value);
}

/** v1 注册边界合同：只接受由 createClinicalRoleSnapshot 产出的完整快照。未知字段、畸形角色、
 *  以及任何 body 与 digest 不一致的手工改动一律拒绝——与发布封套同一原则：摘要绝不取信于调用方。
 *  错误以 Error(code) 抛出，调用方（如平台控制面登记）负责映射为各自的错误类型。 */
function parseClinicalRoleSnapshotV1(value: unknown): ClinicalRoleSnapshot {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) {
    snapshotFail('CLINICAL_ROLE_SNAPSHOT_INVALID');
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== 'version' && key !== 'digest' && key !== 'roles' && key !== 'requirements') {
      snapshotFail(`CLINICAL_ROLE_SNAPSHOT_UNKNOWN_FIELD:${key}`);
    }
  }
  if (record.version !== '1') snapshotFail('CLINICAL_ROLE_SNAPSHOT_VERSION_INVALID');
  const rawDigest = typeof record.digest === 'string' && ROLE_DIGEST_HEX.test(record.digest)
    ? record.digest : snapshotFail('CLINICAL_ROLE_SNAPSHOT_DIGEST_INVALID');
  const rawRoles = Array.isArray(record.roles) && record.roles.length <= 1024
    ? record.roles as unknown[] : snapshotFail('CLINICAL_ROLE_SNAPSHOT_ROLES_INVALID');
  const roles = Object.freeze(rawRoles.map((entry: unknown): ClinicalRoleCandidate => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) || Object.getPrototypeOf(entry) !== Object.prototype) {
      snapshotFail('CLINICAL_ROLE_SNAPSHOT_ROLE_INVALID');
    }
    const role = entry as Record<string, unknown>;
    for (const key of Object.keys(role)) {
      if (key !== 'id' && key !== 'version' && key !== 'topics' && key !== 'capabilities'
        && key !== 'priority' && key !== 'guidance' && key !== 'provider') {
        snapshotFail('CLINICAL_ROLE_SNAPSHOT_ROLE_INVALID');
      }
    }
    if (!Number.isSafeInteger(role.priority)) snapshotFail('CLINICAL_ROLE_SNAPSHOT_ROLE_INVALID');
    if (!role.provider || typeof role.provider !== 'object' || Array.isArray(role.provider)
      || Object.getPrototypeOf(role.provider) !== Object.prototype) {
      snapshotFail('CLINICAL_ROLE_SNAPSHOT_ROLE_INVALID');
    }
    const provider = role.provider as Record<string, unknown>;
    for (const key of Object.keys(provider)) {
      if (key !== 'pluginId' && key !== 'pluginVersion' && key !== 'agentVersion' && key !== 'manifestDigest') {
        snapshotFail('CLINICAL_ROLE_SNAPSHOT_ROLE_INVALID');
      }
    }
    if (typeof provider.manifestDigest !== 'string' || !ROLE_DIGEST_HEX.test(provider.manifestDigest)) {
      snapshotFail('CLINICAL_ROLE_SNAPSHOT_ROLE_INVALID');
    }
    // 键序必须与 createClinicalRoleSnapshot 的产出一致，摘要复算才可比对。
    return Object.freeze({
      id: snapshotIdentifier(role.id, 'CLINICAL_ROLE_SNAPSHOT_ROLE_INVALID'),
      version: snapshotIdentifier(role.version, 'CLINICAL_ROLE_SNAPSHOT_ROLE_INVALID'),
      topics: snapshotIdentifiers(role.topics, 'CLINICAL_ROLE_SNAPSHOT_ROLE_INVALID'),
      capabilities: snapshotIdentifiers(role.capabilities, 'CLINICAL_ROLE_SNAPSHOT_ROLE_INVALID'),
      priority: role.priority as number,
      guidance: snapshotText(role.guidance, 'CLINICAL_ROLE_SNAPSHOT_ROLE_INVALID', 4096),
      provider: Object.freeze({
        pluginId: snapshotIdentifier(provider.pluginId, 'CLINICAL_ROLE_SNAPSHOT_ROLE_INVALID'),
        pluginVersion: snapshotIdentifier(provider.pluginVersion, 'CLINICAL_ROLE_SNAPSHOT_ROLE_INVALID'),
        agentVersion: snapshotIdentifier(provider.agentVersion, 'CLINICAL_ROLE_SNAPSHOT_ROLE_INVALID'),
        manifestDigest: provider.manifestDigest as string,
      }),
    });
  }));
  const rawRequirements = Array.isArray(record.requirements) && record.requirements.length <= 1024
    ? record.requirements as unknown[] : snapshotFail('CLINICAL_ROLE_SNAPSHOT_REQUIREMENTS_INVALID');
  const requirements = Object.freeze(rawRequirements.map((entry: unknown): ClinicalRoleRequirement => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) || Object.getPrototypeOf(entry) !== Object.prototype) {
      snapshotFail('CLINICAL_ROLE_SNAPSHOT_REQUIREMENT_INVALID');
    }
    const requirement = entry as Record<string, unknown>;
    for (const key of Object.keys(requirement)) {
      if (key !== 'pluginId' && key !== 'id' && key !== 'version') snapshotFail('CLINICAL_ROLE_SNAPSHOT_REQUIREMENT_INVALID');
    }
    return Object.freeze({
      pluginId: snapshotIdentifier(requirement.pluginId, 'CLINICAL_ROLE_SNAPSHOT_REQUIREMENT_INVALID'),
      id: snapshotIdentifier(requirement.id, 'CLINICAL_ROLE_SNAPSHOT_REQUIREMENT_INVALID'),
      version: snapshotIdentifier(requirement.version, 'CLINICAL_ROLE_SNAPSHOT_REQUIREMENT_INVALID'),
    });
  }));
  const recomputed = digest({ version: '1' as const, roles, requirements });
  if (recomputed !== rawDigest) snapshotFail('CLINICAL_ROLE_SNAPSHOT_DIGEST_MISMATCH');
  return Object.freeze({ version: '1' as const, digest: rawDigest, roles, requirements });
}
