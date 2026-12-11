// 平台级岗位角色字典的注册边界（架构 §4.3）：封闭键、requiredRoleIds 必须都命中字典、
// 审批三要素齐全；任何畸形以 ROLE_DICTIONARY_INVALID 拒绝。
import { identifier } from '../schema.js';
import { ROLE_DICTIONARY_V1 } from './role-dictionary.v1.js';

export type RolePhase = 'R1' | 'R2' | 'R3' | 'excluded';
export interface RoleDictionaryEntryV1 {
  readonly id: string;
  readonly names: { readonly zh: string; readonly en: string };
  readonly phase: RolePhase;
  readonly digitization: string;
  readonly note: string;
}
export interface RoleDictionaryV1 {
  readonly schema: 'dsh.role-dictionary/1';
  readonly version: string;
  readonly owner: string;
  readonly approval: { readonly business: string; readonly qa: string; readonly status: string };
  readonly requiredRoleIds: readonly string[];
  readonly roles: readonly RoleDictionaryEntryV1[];
}

function fail(detail: string): never { throw new Error(`ROLE_DICTIONARY_INVALID:${detail}`); }
const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value)
  && Object.getPrototypeOf(value) === Object.prototype;
const closedKeys = (record: Record<string, unknown>, keys: readonly string[], detail: string): void => {
  for (const key of Object.keys(record)) if (!keys.includes(key)) fail(`${detail}:${key}`);
};
const text = (value: unknown, detail: string, max: number): string => {
  if (typeof value !== 'string' || !value.trim() || value.length > max) fail(detail);
  return value;
};
const strings = (value: unknown, detail: string): readonly string[] => {
  if (!Array.isArray(value) || value.length > 128) fail(detail);
  return Object.freeze(value.map((item: unknown) => text(item, detail, 160)));
};
const roleIdentifier = (value: unknown, detail: string): string => {
  if (typeof value !== 'string') fail(detail);
  try { identifier(value); } catch { fail(detail); }
  return value;
};
const phaseOf = (value: unknown): RolePhase => {
  if (value !== 'R1' && value !== 'R2' && value !== 'R3' && value !== 'excluded') fail('role:phase');
  return value;
};

const entryOf = (value: unknown): RoleDictionaryEntryV1 => {
  if (!isPlainObject(value)) fail('role');
  closedKeys(value, ['id', 'names', 'phase', 'digitization', 'note'], 'role');
  if (!isPlainObject(value.names)) fail('role:names');
  closedKeys(value.names, ['zh', 'en'], 'role:names');
  return Object.freeze({
    id: roleIdentifier(value.id, 'role:id'),
    names: Object.freeze({ zh: text(value.names.zh, 'role:names', 160), en: text(value.names.en, 'role:names', 160) }),
    phase: phaseOf(value.phase),
    digitization: text(value.digitization, 'role:digitization', 64),
    note: text(value.note, 'role:note', 512),
  });
};

/** 契约：解析岗位角色字典——封闭键、审批三要素（业务岗位、QA 岗位、状态）齐全、
 *  requiredRoleIds 与角色 id 双向闭合（必都在 roles 里）；否则抛 ROLE_DICTIONARY_INVALID。 */
export function parseRoleDictionary(value: unknown): RoleDictionaryV1 {
  if (!isPlainObject(value)) fail('root');
  closedKeys(value, ['schema', 'version', 'owner', 'approval', 'requiredRoleIds', 'roles'], 'unknown-field');
  if (value.schema !== 'dsh.role-dictionary/1') fail('schema');
  if (!isPlainObject(value.approval)) fail('approval');
  closedKeys(value.approval, ['business', 'qa', 'status'], 'approval');
  if (!Array.isArray(value.roles) || !value.roles.length) fail('roles');
  const roles = Object.freeze(value.roles.map((entry: unknown) => entryOf(entry)));
  const ids = new Set(roles.map((role) => role.id));
  if (ids.size !== roles.length) fail('duplicate-id');
  const requiredRoleIds = strings(value.requiredRoleIds, 'required-role-ids');
  for (const id of requiredRoleIds) {
    if (!ids.has(id)) fail(`required-role-id:${id}`);
  }
  return Object.freeze({
    schema: 'dsh.role-dictionary/1',
    version: text(value.version, 'version', 32),
    owner: roleIdentifier(value.owner, 'owner'),
    approval: Object.freeze({
      business: roleIdentifier(value.approval.business, 'approval:business'),
      qa: roleIdentifier(value.approval.qa, 'approval:qa'),
      status: text(value.approval.status, 'approval:status', 32),
    }),
    requiredRoleIds,
    roles,
  });
}

/** 契约：返回解析后的内置岗位字典（ROLE_DICTIONARY_V1 的封闭键校验视图）。 */
export function loadRoleDictionary(): RoleDictionaryV1 {
  return parseRoleDictionary(ROLE_DICTIONARY_V1);
}
