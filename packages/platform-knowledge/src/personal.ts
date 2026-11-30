/** L2 个人偏好与个人草稿（§4 LearningBinding / §5 私人记录行为合同）。
 *  从 KnowledgeService 抽出的内聚簇：本人偏好读写/暂停/删除、Run 受限引用、私人草稿 CRUD。
 *  仅依赖 KnowledgeStore 与调用方主体，不触碰 capture 等核心写入路径；类方法委托到此处，行为不变。 */
import { randomUUID } from 'node:crypto';
import type { KnowledgeStore } from './store.js';
import type { KnowledgePrincipal } from './identity-scope.js';
import type { PersonalDraftRecord, PersonalSettingRecord, PreferenceRef } from './preferences.js';
import { preferenceSchema, validatePreferenceValue } from './preferences.js';
import { digest, identifier } from './schema.js';
import { principalTenant } from './release.js';

/** 旧经验写入一律拒绝（与 KnowledgeService.rejectLegacyExperienceWrite 同语义）。 */
function rejectLegacyExperienceWrite(): void {
  throw new Error('KNOWLEDGE_SAFE_ABSTRACT_REQUIRED');
}

/** 本人偏好清单：乙永远查不到甲的条目——查询键里的 owner 来自身份，API 没有 owner 参数可传。 */
export function preferencesGetMine(
  store: KnowledgeStore,
  principal: KnowledgePrincipal,
  options: { pluginId?: string } = {},
): PersonalSettingRecord[] {
  const items = store.personalSettingsForOwner(principalTenant(principal), principal.actorId);
  if (!options.pluginId) return items;
  identifier(options.pluginId);
  return items.filter((item) => item.pluginKey === '' || item.pluginKey === options.pluginId);
}

/** 保存偏好：值按封闭注册表 schema 校验；版本比较更新（同键过期修订拒绝，不用最后写入覆盖）。
 *  暂停中的键再次保存即恢复 ACTIVE（本人明确选择）。 */
export function preferencesSetMine(
  store: KnowledgeStore,
  principal: KnowledgePrincipal,
  input: { key: string; value: unknown; pluginId?: string; expectedRevision: number },
): PersonalSettingRecord {
  const schema = preferenceSchema(input.key);
  const value = validatePreferenceValue(schema, input.value);
  let pluginKey = '';
  if (input.pluginId !== undefined) {
    identifier(input.pluginId);
    if (!schema.pluginScopeAllowed) throw new Error('PREFERENCE_PLUGIN_SCOPE_INVALID');
    pluginKey = input.pluginId;
  }
  if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0)
    throw new Error('PREFERENCE_REVISION_INVALID');
  const tenant = principalTenant(principal);
  return store.personalSettingUpsert(
    { ...tenant, owner: principal.actorId, pluginKey, key: schema.key, value },
    input.expectedRevision,
  );
}

export function preferencesPauseMine(
  store: KnowledgeStore,
  principal: KnowledgePrincipal,
  key: string,
  pluginId?: string,
): PersonalSettingRecord {
  return preferenceTransition(store, principal, key, pluginId, 'PAUSED');
}

/** 删除=墓碑（值清理、备份恢复先重放墓碑）；重复删除幂等返回原墓碑。 */
export function preferencesDeleteMine(
  store: KnowledgeStore,
  principal: KnowledgePrincipal,
  key: string,
  pluginId?: string,
): PersonalSettingRecord {
  return preferenceTransition(store, principal, key, pluginId, 'DELETED');
}

function preferenceTransition(
  store: KnowledgeStore,
  principal: KnowledgePrincipal,
  key: string,
  pluginId: string | undefined,
  state: 'PAUSED' | 'DELETED',
): PersonalSettingRecord {
  const schema = preferenceSchema(key);
  let pluginKey = '';
  if (pluginId !== undefined) {
    identifier(pluginId);
    if (!schema.pluginScopeAllowed) throw new Error('PREFERENCE_PLUGIN_SCOPE_INVALID');
    pluginKey = pluginId;
  }
  return store.personalSettingSetState(principalTenant(principal), principal.actorId, pluginKey, schema.key, state);
}

/** 注入 Run 的受限引用：只含 key/pluginKey/revision，永不携带值（LearningBinding §4）。
 *  仅 ACTIVE 参与（PAUSED/DELETED 不注入）；全局键与插件覆盖都适用。 */
export function preferencesForRunBinding(
  store: KnowledgeStore,
  principal: KnowledgePrincipal,
  pluginId: string,
): PreferenceRef[] {
  identifier(pluginId);
  return store
    .personalSettingsForOwner(principalTenant(principal), principal.actorId)
    .filter((item) => item.state === 'ACTIVE' && (item.pluginKey === '' || item.pluginKey === pluginId))
    .map((item) => ({ key: item.key, pluginKey: item.pluginKey, revision: item.revision }));
}

// ================= L2 私人方法草稿：私有记录，不当作事实或组织标准 =================
export function personalDraftCreate(
  store: KnowledgeStore,
  principal: KnowledgePrincipal,
  input: { pluginId?: string; title: string; body: string },
): PersonalDraftRecord {
  rejectLegacyExperienceWrite();
  const tenant = principalTenant(principal);
  if (typeof input.title !== 'string' || !input.title.trim() || input.title.length > 200)
    throw new Error('PERSONAL_DRAFT_INVALID');
  if (typeof input.body !== 'string' || !input.body.trim() || input.body.length > 50000)
    throw new Error('PERSONAL_DRAFT_INVALID');
  if (input.pluginId !== undefined) identifier(input.pluginId);
  const body = {
    title: input.title,
    body: input.body,
    ...(input.pluginId !== undefined ? { pluginId: input.pluginId } : {}),
  };
  return store.personalDraftInsert({
    draftId: randomUUID(),
    ...tenant,
    owner: principal.actorId,
    ...(input.pluginId !== undefined ? { pluginId: input.pluginId } : {}),
    title: input.title,
    body: input.body,
    digest: digest(body),
  });
}

export function personalDraftsListMine(store: KnowledgeStore, principal: KnowledgePrincipal): PersonalDraftRecord[] {
  return store.personalDraftsForOwner(principalTenant(principal), principal.actorId);
}

export function personalDraftUpdateMine(
  store: KnowledgeStore,
  principal: KnowledgePrincipal,
  draftId: string,
  expectedRevision: number,
  patch: { title?: string; body?: string },
): PersonalDraftRecord {
  rejectLegacyExperienceWrite();
  identifier(draftId);
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) throw new Error('PERSONAL_DRAFT_REVISION_INVALID');
  const existing = store.personalDraftGet(draftId);
  // 越权与不存在对无权限方不可区分（§5）：owner 不符一律 NOT_FOUND，不泄露存在性。
  const tenant = principalTenant(principal);
  if (!existing || existing.owner !== principal.actorId || existing.state !== 'ACTIVE' ||
      existing.orgId !== (tenant.orgId ?? '') || existing.region !== (tenant.region ?? ''))
    throw new Error('PERSONAL_DRAFT_NOT_FOUND');
  const title = patch.title ?? existing.title;
  const body = patch.body ?? existing.body;
  if (typeof title !== 'string' || !title.trim() || title.length > 200) throw new Error('PERSONAL_DRAFT_INVALID');
  if (typeof body !== 'string' || !body.trim() || body.length > 50000) throw new Error('PERSONAL_DRAFT_INVALID');
  return store.personalDraftUpdate(tenant, draftId, principal.actorId, expectedRevision, {
    title,
    body,
    digest: digest({
      title,
      body,
      ...(existing.pluginId !== undefined ? { pluginId: existing.pluginId } : {}),
    }),
  });
}

export function personalDraftDeleteMine(
  store: KnowledgeStore,
  principal: KnowledgePrincipal,
  draftId: string,
): PersonalDraftRecord {
  identifier(draftId);
  return store.personalDraftDelete(principalTenant(principal), draftId, principal.actorId);
}