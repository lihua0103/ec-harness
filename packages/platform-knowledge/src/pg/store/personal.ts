/** 个人偏好与私人草稿域（L1/L2）：personalSetting / personalSettingsForOwner / personalSettingUpsert /
 *  personalSettingSetState / personalDraftInsert / personalDraftGet / personalDraftsForOwner /
 *  personalDraftUpdate / personalDraftDelete。
 *
 *  从 store.ts 的同名方法搬移（store.ts:3112-3264），SQL 未改语义；PG 侧差异只有
 *  `INSERT OR IGNORE` → `ON CONFLICT DO NOTHING` 与行解码统一走 PgRow。表 personal_settings /
 *  personal_drafts 由 pg/knowledge-schema.sql 建出。
 */
import { canonical } from '../../schema.js';
import type { PersonalDraftRecord, PersonalSettingRecord } from '../../preferences.js';
import type { PgKnowledgeConn, PgRow } from './connection.js';

function decodeSetting(row: PgRow): PersonalSettingRecord {
  return {
    orgId: String(row.org_id),
    region: String(row.region),
    owner: String(row.owner),
    pluginKey: String(row.plugin_key),
    key: String(row.key),
    revision: Number(row.revision),
    value: row.value_json === null ? null : (JSON.parse(String(row.value_json)) as string | boolean),
    state: String(row.state) as PersonalSettingRecord['state'],
    updatedAt: String(row.updated_at),
  };
}

function decodeDraft(row: PgRow): PersonalDraftRecord {
  const body = JSON.parse(String(row.body)) as { title: string; body: string; pluginId?: string };
  return {
    draftId: String(row.draft_id),
    orgId: String(row.org_id),
    region: String(row.region),
    owner: String(row.owner),
    ...(body.pluginId !== undefined ? { pluginId: body.pluginId } : {}),
    revision: Number(row.revision),
    title: body.title,
    body: body.body,
    digest: String(row.digest),
    state: String(row.state) as PersonalDraftRecord['state'],
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export function personalSetting(
  conn: PgKnowledgeConn,
  tenant: { orgId?: string; region?: string },
  owner: string,
  pluginKey: string,
  key: string,
): PersonalSettingRecord | undefined {
  const row = conn.query(
    'SELECT * FROM personal_settings WHERE org_id=? AND region=? AND owner=? AND plugin_key=? AND key=?',
    [tenant.orgId ?? '', tenant.region ?? '', owner, pluginKey, key],
  )[0];
  return row ? decodeSetting(row) : undefined;
}

/** 未删除（ACTIVE/PAUSED）的全部本人偏好；墓碑不出现。 */
export function personalSettingsForOwner(conn: PgKnowledgeConn, tenant: { orgId?: string; region?: string }, owner: string): PersonalSettingRecord[] {
  return conn
    .query(
      "SELECT * FROM personal_settings WHERE org_id=? AND region=? AND owner=? AND state!='DELETED' ORDER BY plugin_key,key",
      [tenant.orgId ?? '', tenant.region ?? '', owner],
    )
    .map((row) => decodeSetting(row));
}

/** 版本比较更新（§5）：同键不同 expectedRevision 拒绝，不用最后写入覆盖。
 *  墓碑上的重写是一次显式新选择，必须 expectedRevision=0 从修订 1 重新开始。 */
export function personalSettingUpsert(
  conn: PgKnowledgeConn,
  input: { orgId?: string; region?: string; owner: string; pluginKey: string; key: string; value: string | boolean },
  expectedRevision: number,
): PersonalSettingRecord {
  return conn.transaction(() => {
    const now = new Date().toISOString();
    const existing = personalSetting(conn, input, input.owner, input.pluginKey, input.key);
    if (existing) {
      if (existing.state === 'DELETED') {
        if (expectedRevision !== 0) throw new Error('PREFERENCE_REVISION_STALE');
      } else if (existing.revision !== expectedRevision) throw new Error('PREFERENCE_REVISION_STALE');
      const revision = existing.state === 'DELETED' ? 1 : existing.revision + 1;
      conn.execute(
        "UPDATE personal_settings SET revision=?, value_json=?, state='ACTIVE', updated_at=? WHERE org_id=? AND region=? AND owner=? AND plugin_key=? AND key=?",
        [revision, canonical(input.value), now, input.orgId ?? '', input.region ?? '', input.owner, input.pluginKey, input.key],
      );
      return {
        orgId: input.orgId ?? '', region: input.region ?? '', owner: input.owner,
        pluginKey: input.pluginKey, key: input.key, revision, value: input.value, state: 'ACTIVE' as const, updatedAt: now,
      };
    }
    if (expectedRevision !== 0) throw new Error('PREFERENCE_REVISION_STALE');
    conn.execute(
      "INSERT INTO personal_settings(org_id,region,owner,plugin_key,key,revision,value_json,state,updated_at) VALUES(?,?,?,?,?,1,?,'ACTIVE',?)",
      [input.orgId ?? '', input.region ?? '', input.owner, input.pluginKey, input.key, canonical(input.value), now],
    );
    return {
      orgId: input.orgId ?? '', region: input.region ?? '', owner: input.owner,
      pluginKey: input.pluginKey, key: input.key, revision: 1, value: input.value, state: 'ACTIVE' as const, updatedAt: now,
    };
  });
}

/** 暂停/恢复保留值与修订；删除写墓碑（state DELETED、值清空、修订+1）。重复同状态幂等返回原记录。 */
export function personalSettingSetState(
  conn: PgKnowledgeConn,
  tenant: { orgId?: string; region?: string },
  owner: string,
  pluginKey: string,
  key: string,
  state: 'PAUSED' | 'ACTIVE' | 'DELETED',
): PersonalSettingRecord {
  return conn.transaction(() => {
    const existing = personalSetting(conn, tenant, owner, pluginKey, key);
    if (!existing) throw new Error('PREFERENCE_NOT_FOUND');
    if (existing.state === state) return existing;
    const now = new Date().toISOString();
    if (state === 'DELETED') {
      conn.execute(
        "UPDATE personal_settings SET state='DELETED', value_json=NULL, revision=revision+1, updated_at=? WHERE org_id=? AND region=? AND owner=? AND plugin_key=? AND key=?",
        [now, tenant.orgId ?? '', tenant.region ?? '', owner, pluginKey, key],
      );
    } else {
      conn.execute(
        'UPDATE personal_settings SET state=?, updated_at=? WHERE org_id=? AND region=? AND owner=? AND plugin_key=? AND key=?',
        [state, now, tenant.orgId ?? '', tenant.region ?? '', owner, pluginKey, key],
      );
    }
    return personalSetting(conn, tenant, owner, pluginKey, key)!;
  });
}

// ---------- L2 私人方法草稿：仅本人可见；不入检索面、不进快照 ----------
export function personalDraftInsert(conn: PgKnowledgeConn, input: {
  draftId: string; orgId?: string; region?: string; owner: string; pluginId?: string; title: string; body: string; digest: string;
}): PersonalDraftRecord {
  const now = new Date().toISOString();
  conn.execute(
    "INSERT INTO personal_drafts(draft_id,org_id,region,owner,plugin_id,revision,body,digest,state,created_at,updated_at) VALUES(?,?,?,?,?,1,?,?,'ACTIVE',?,?)",
    [
      input.draftId, input.orgId ?? '', input.region ?? '', input.owner, input.pluginId ?? null,
      canonical({ title: input.title, body: input.body, ...(input.pluginId !== undefined ? { pluginId: input.pluginId } : {}) }),
      input.digest, now, now,
    ],
  );
  return personalDraftGet(conn, input.draftId)!;
}

export function personalDraftGet(conn: PgKnowledgeConn, draftId: string): PersonalDraftRecord | undefined {
  const row = conn.query('SELECT * FROM personal_drafts WHERE draft_id=?', [draftId])[0];
  return row ? decodeDraft(row) : undefined;
}

export function personalDraftsForOwner(conn: PgKnowledgeConn, tenant: { orgId?: string; region?: string }, owner: string): PersonalDraftRecord[] {
  return conn
    .query(
      "SELECT * FROM personal_drafts WHERE org_id=? AND region=? AND owner=? AND state='ACTIVE' ORDER BY updated_at DESC,draft_id",
      [tenant.orgId ?? '', tenant.region ?? '', owner],
    )
    .map((row) => decodeDraft(row));
}

export function personalDraftUpdate(
  conn: PgKnowledgeConn,
  tenant: { orgId?: string; region?: string },
  draftId: string,
  owner: string,
  expectedRevision: number,
  patch: { title: string; body: string; digest: string },
): PersonalDraftRecord {
  return conn.transaction(() => {
    const existing = personalDraftGet(conn, draftId);
    if (!existing || existing.owner !== owner || existing.state !== 'ACTIVE' || existing.orgId !== (tenant.orgId ?? '') || existing.region !== (tenant.region ?? '')) throw new Error('PERSONAL_DRAFT_NOT_FOUND');
    if (existing.revision !== expectedRevision) throw new Error('PERSONAL_DRAFT_REVISION_STALE');
    const now = new Date().toISOString();
    const body = canonical({
      title: patch.title,
      body: patch.body,
      ...(existing.pluginId !== undefined ? { pluginId: existing.pluginId } : {}),
    });
    conn.execute('UPDATE personal_drafts SET revision=revision+1, body=?, digest=?, updated_at=? WHERE draft_id=?', [body, patch.digest, now, draftId]);
    return personalDraftGet(conn, draftId)!;
  });
}

/** 删除=墓碑（state DELETED）；重复删除幂等。备份恢复先重放墓碑（T03）。 */
export function personalDraftDelete(conn: PgKnowledgeConn, tenant: { orgId?: string; region?: string }, draftId: string, owner: string): PersonalDraftRecord {
  return conn.transaction(() => {
    const existing = personalDraftGet(conn, draftId);
    if (!existing || existing.owner !== owner || existing.orgId !== (tenant.orgId ?? '') || existing.region !== (tenant.region ?? '')) throw new Error('PERSONAL_DRAFT_NOT_FOUND');
    if (existing.state === 'DELETED') return existing;
    conn.execute("UPDATE personal_drafts SET state='DELETED', updated_at=? WHERE draft_id=?", [new Date().toISOString(), draftId]);
    return personalDraftGet(conn, draftId)!;
  });
}
