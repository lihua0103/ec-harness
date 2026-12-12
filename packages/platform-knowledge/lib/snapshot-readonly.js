// src/snapshot-readonly.ts
import { DatabaseSync } from "node:sqlite";
import { existsSync } from "node:fs";

// src/schema.ts
import { createHash } from "node:crypto";
var digest = (value) => createHash("sha256").update(canonical(value)).digest("hex");
function canonical(value) {
  if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    return "{" + Object.keys(value).sort().map((k) => JSON.stringify(k) + ":" + canonical(value[k])).join(",") + "}";
  }
  throw new Error("KNOWLEDGE_NON_JSON_VALUE");
}
function identifier(value) {
  if (typeof value !== "string" || !value || value.length > 160 || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/.test(value))
    throw new Error("KNOWLEDGE_ID_INVALID");
}
function validateContext(context) {
  identifier(context.pluginId);
  if (context.projectId !== void 0) identifier(context.projectId);
  if (context.scenario !== void 0) identifier(context.scenario);
  if (context.edc !== void 0) identifier(context.edc);
  if (context.orgId !== void 0) identifier(context.orgId);
  if (context.region !== void 0) identifier(context.region);
  if (context.locale !== void 0 && (typeof context.locale !== "string" || !/^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})?$/.test(context.locale)))
    throw new Error("KNOWLEDGE_LOCALE_INVALID");
}

// src/snapshot-readonly.ts
function tableExists(db, name) {
  return db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name) !== void 0;
}
function visibleRow(row, context) {
  const unassigned = (value) => value === null || value === void 0 || value === "";
  if (!unassigned(row.org_id) && row.org_id !== (context.orgId ?? null)) return false;
  if (!unassigned(row.region) && row.region !== (context.region ?? null)) return false;
  return row.scope === "shared" || row.plugin_id === context.pluginId && (row.scope === "plugin" || row.project_id === (context.projectId ?? null));
}
function snapshotFromRelease(db, context, tenantKey) {
  if (!tableExists(db, "knowledge_release_pointers") || !tableExists(db, "knowledge_releases")) return void 0;
  const pointer = db.prepare("SELECT release_id FROM knowledge_release_pointers WHERE plugin_id=? AND org_id=? AND region=?").get(context.pluginId, tenantKey.orgId, tenantKey.region);
  if (!pointer) return void 0;
  const release = db.prepare("SELECT entries FROM knowledge_releases WHERE release_id=?").get(String(pointer.release_id));
  if (!release) return null;
  let entries;
  try {
    entries = JSON.parse(String(release.entries));
  } catch {
    return null;
  }
  if (!Array.isArray(entries)) return null;
  if (entries.length === 0) return [];
  const withdrawnTable = tableExists(db, "knowledge_release_withdrawals");
  const withdrawn = db.prepare("SELECT 1 FROM knowledge_release_withdrawals WHERE knowledge_id=? AND revision=?");
  const revalidationTable = tableExists(db, "knowledge_revalidation_requests");
  const revalidationOpen = revalidationTable ? db.prepare("SELECT 1 FROM knowledge_revalidation_requests WHERE knowledge_id=? AND revision=? AND state='OPEN'") : void 0;
  const byRevision = db.prepare(
    `SELECT id,revision,digest,state,scope,plugin_id,project_id,org_id,region FROM knowledge_revisions
       WHERE id=? AND revision=?
         AND (org_id IS NULL OR org_id='' OR org_id=?) AND (region IS NULL OR region='' OR region=?)`
  );
  const refs = [];
  const seen = /* @__PURE__ */ new Set();
  let allWithdrawn = true;
  for (const entry of entries) {
    if (typeof entry?.knowledgeId !== "string" || !Number.isSafeInteger(entry?.revision)) {
      allWithdrawn = false;
      continue;
    }
    if (seen.has(entry.knowledgeId)) continue;
    seen.add(entry.knowledgeId);
    if (withdrawnTable && withdrawn.get(entry.knowledgeId, entry.revision)) continue;
    allWithdrawn = false;
    const row = byRevision.get(entry.knowledgeId, entry.revision, tenantKey.orgId, tenantKey.region);
    if (!row) continue;
    if (row.state !== "ACTIVE" || row.digest !== entry.contentDigest) continue;
    if (!visibleRow(row, context)) continue;
    if (revalidationOpen?.get(entry.knowledgeId, entry.revision)) continue;
    refs.push({ knowledgeId: row.id, revision: row.revision, contentDigest: row.digest });
  }
  if (context.projectId !== void 0 && tableExists(db, "knowledge_revisions")) {
    const projectRows = db.prepare(
      `SELECT id, revision, digest FROM knowledge_revisions r WHERE r.state='ACTIVE'
           AND r.scope='project' AND r.plugin_id=? AND r.project_id=?
           AND (r.org_id IS NULL OR r.org_id='' OR r.org_id=?) AND (r.region IS NULL OR r.region='' OR r.region=?)
           AND NOT EXISTS (
             SELECT 1 FROM knowledge_revisions newer WHERE newer.id=r.id AND newer.revision>r.revision
               AND newer.state='ACTIVE' AND newer.scope='project' AND newer.plugin_id=r.plugin_id
               AND newer.project_id=r.project_id AND (newer.org_id IS NULL OR newer.org_id='' OR newer.org_id=?)
               AND (newer.region IS NULL OR newer.region='' OR newer.region=?))
           ORDER BY r.id`
    ).all(
      context.pluginId,
      context.projectId,
      tenantKey.orgId,
      tenantKey.region,
      tenantKey.orgId,
      tenantKey.region
    );
    for (const row of projectRows) {
      if (seen.has(String(row.id))) continue;
      seen.add(String(row.id));
      refs.push({ knowledgeId: String(row.id), revision: Number(row.revision), contentDigest: String(row.digest) });
    }
  }
  if (refs.length === 0 && !allWithdrawn) return null;
  return refs;
}
function readSnapshot(path, context) {
  validateContext(context);
  if (!existsSync(path)) return void 0;
  let db;
  try {
    db = new DatabaseSync(path, { readOnly: true, allowExtension: false });
  } catch {
    return void 0;
  }
  try {
    if (!tableExists(db, "knowledge_revisions")) return void 0;
    const tenantKey = { orgId: context.orgId ?? "", region: context.region ?? "" };
    const releaseRefs = snapshotFromRelease(db, context, tenantKey);
    if (releaseRefs === null) return void 0;
    if (releaseRefs) {
      const cleanContext2 = Object.fromEntries(Object.entries(context).filter(([, v]) => v !== void 0));
      const body2 = { context: cleanContext2, records: releaseRefs };
      return { snapshotDigest: digest(body2), total: releaseRefs.length, context, records: releaseRefs };
    }
    const columns = new Set(
      db.prepare("PRAGMA table_info(knowledge_revisions)").all().map((row) => row.name)
    );
    const tenants = [];
    const args = [context.pluginId, context.pluginId, context.projectId ?? ""];
    if (columns.has("org_id") && context.orgId !== void 0) {
      tenants.push("(r.org_id=? OR r.org_id IS NULL OR r.org_id='')");
      args.push(context.orgId);
    }
    if (columns.has("region") && context.region !== void 0) {
      tenants.push("(r.region=? OR r.region IS NULL OR r.region='')");
      args.push(context.region);
    }
    const tenantClause = tenants.length ? `AND ${tenants.join(" AND ")}` : "";
    const innerTenants = [];
    const innerArgs = [];
    if (columns.has("org_id") && context.orgId !== void 0) {
      innerTenants.push("(newer.org_id=? OR newer.org_id IS NULL OR newer.org_id='')");
      innerArgs.push(context.orgId);
    }
    if (columns.has("region") && context.region !== void 0) {
      innerTenants.push("(newer.region=? OR newer.region IS NULL OR newer.region='')");
      innerArgs.push(context.region);
    }
    const innerTenantClause = innerTenants.length ? `AND ${innerTenants.join(" AND ")}` : "";
    const revalExclude = tableExists(db, "knowledge_revalidation_requests") ? `AND NOT EXISTS (SELECT 1 FROM knowledge_revalidation_requests rr
           WHERE rr.knowledge_id=r.id AND rr.revision=r.revision AND rr.state='OPEN')` : "";
    const rows = db.prepare(
      `SELECT id, revision, digest FROM knowledge_revisions r WHERE r.state='ACTIVE' AND (
          r.scope='shared' OR (r.plugin_id=? AND r.scope='plugin')
          OR (r.plugin_id=? AND r.project_id=? AND r.scope='project'))
        ${tenantClause}
        ${revalExclude}
        AND NOT EXISTS (
          SELECT 1 FROM knowledge_revisions newer WHERE newer.id = r.id AND newer.revision > r.revision
          AND newer.state='ACTIVE' AND (newer.scope='shared' OR (newer.plugin_id=? AND newer.scope='plugin')
          OR (newer.plugin_id=? AND newer.project_id=? AND newer.scope='project'))
          ${innerTenantClause})
        ORDER BY CASE r.scope WHEN 'project' THEN 0 WHEN 'plugin' THEN 1 ELSE 2 END, r.id`
    ).all(
      ...args,
      context.pluginId,
      context.pluginId,
      context.projectId ?? "",
      ...innerArgs
    );
    const cleanContext = Object.fromEntries(Object.entries(context).filter(([, v]) => v !== void 0));
    const records = rows.map((row) => ({
      knowledgeId: String(row.id),
      revision: Number(row.revision),
      contentDigest: String(row.digest)
    }));
    const body = { context: cleanContext, records };
    return { snapshotDigest: digest(body), total: rows.length, context, records };
  } catch {
    return void 0;
  } finally {
    db.close();
  }
}
function readReleasePointer(path, pluginId, tenant) {
  if (!existsSync(path)) return void 0;
  let db;
  try {
    db = new DatabaseSync(path, { readOnly: true, allowExtension: false });
  } catch {
    return void 0;
  }
  try {
    if (!tableExists(db, "knowledge_release_pointers")) return void 0;
    const row = db.prepare(
      `SELECT p.release_id AS release_id, p.version AS version, r.manifest_digest AS manifest_digest
         FROM knowledge_release_pointers p JOIN knowledge_releases r ON r.release_id=p.release_id
         WHERE p.plugin_id=? AND p.org_id=? AND p.region=?`
    ).get(pluginId, tenant.orgId ?? "", tenant.region ?? "");
    return row ? { releaseId: String(row.release_id), version: Number(row.version), manifestDigest: String(row.manifest_digest) } : void 0;
  } catch {
    return void 0;
  } finally {
    db.close();
  }
}
function readActivePreferenceRefs(path, tenant, owner, pluginId) {
  if (!existsSync(path)) return [];
  let db;
  try {
    db = new DatabaseSync(path, { readOnly: true, allowExtension: false });
  } catch {
    return [];
  }
  try {
    if (!tableExists(db, "personal_settings")) return [];
    const rows = db.prepare(
      "SELECT key, plugin_key, revision FROM personal_settings WHERE org_id=? AND region=? AND owner=? AND state='ACTIVE' AND (plugin_key='' OR plugin_key=?) ORDER BY plugin_key,key"
    ).all(tenant.orgId ?? "", tenant.region ?? "", owner, pluginId);
    return rows.map((row) => ({
      key: String(row.key),
      pluginKey: String(row.plugin_key),
      revision: Number(row.revision)
    }));
  } catch {
    return [];
  } finally {
    db.close();
  }
}
function computeSnapshotDigest(path, context) {
  return readSnapshot(path, context);
}
function verifySnapshotDigest(snapshot) {
  if (!snapshot || typeof snapshot !== "object" || !Array.isArray(snapshot.records)) return false;
  const cleanContext = Object.fromEntries(Object.entries(snapshot.context ?? {}).filter(([, v]) => v !== void 0));
  const body = {
    context: cleanContext,
    records: snapshot.records.map((ref) => ({
      knowledgeId: ref.knowledgeId,
      revision: ref.revision,
      contentDigest: ref.contentDigest
    }))
  };
  return digest(body) === snapshot.snapshotDigest;
}
export {
  computeSnapshotDigest,
  readActivePreferenceRefs,
  readReleasePointer,
  readSnapshot,
  verifySnapshotDigest
};
//# sourceMappingURL=snapshot-readonly.js.map
