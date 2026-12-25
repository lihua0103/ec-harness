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
  if (context.roleId !== void 0) identifier(context.roleId);
  if (context.roleVersion !== void 0) identifier(context.roleVersion);
  if (context.edc !== void 0) identifier(context.edc);
  if (context.orgId !== void 0) identifier(context.orgId);
  if (context.region !== void 0) identifier(context.region);
  if (context.locale !== void 0 && (typeof context.locale !== "string" || !/^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})?$/.test(context.locale)))
    throw new Error("KNOWLEDGE_LOCALE_INVALID");
}

// src/pg/snapshot-readonly.ts
function tableExists(conn, name) {
  return conn.query(
    "SELECT 1 AS present FROM information_schema.tables WHERE table_schema=current_schema() AND table_name=?",
    [name]
  ).length > 0;
}
function visibleRow(row, context) {
  if (String(row.org_id ?? "") !== String(context.orgId ?? "")) return false;
  if (String(row.region ?? "") !== String(context.region ?? "")) return false;
  return row.scope === "shared" || row.plugin_id === context.pluginId && (row.scope === "plugin" || row.project_id === (context.projectId ?? null));
}
function snapshotFromRelease(conn, context, tenantKey) {
  if (!tableExists(conn, "knowledge_release_pointers") || !tableExists(conn, "knowledge_releases")) return void 0;
  const pointer = conn.query(
    "SELECT release_id FROM knowledge_release_pointers WHERE plugin_id=? AND org_id=? AND region=?",
    [context.pluginId, tenantKey.orgId, tenantKey.region]
  )[0];
  if (!pointer) return void 0;
  const release = conn.query("SELECT entries FROM knowledge_releases WHERE release_id=?", [
    String(pointer.release_id)
  ])[0];
  if (!release) return null;
  let entries;
  try {
    entries = JSON.parse(String(release.entries));
  } catch {
    return null;
  }
  if (!Array.isArray(entries)) return null;
  if (entries.length === 0) return [];
  const withdrawnTable = tableExists(conn, "knowledge_release_withdrawals");
  const revalidationTable = tableExists(conn, "knowledge_revalidation_requests");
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
    if (withdrawnTable && conn.query(
      "SELECT 1 AS present FROM knowledge_release_withdrawals WHERE knowledge_id=? AND revision=? AND org_id=? AND region=?",
      [entry.knowledgeId, entry.revision, tenantKey.orgId, tenantKey.region]
    ).length > 0) {
      continue;
    }
    allWithdrawn = false;
    const row = conn.query(
      `SELECT id,revision,digest,state,scope,plugin_id,project_id,org_id,region FROM knowledge_revisions
       WHERE id=? AND revision=? AND COALESCE(org_id,'')=? AND COALESCE(region,'')=?`,
      [entry.knowledgeId, entry.revision, tenantKey.orgId, tenantKey.region]
    )[0];
    if (!row) continue;
    if (row.state !== "ACTIVE" || row.digest !== entry.contentDigest) continue;
    if (!visibleRow(row, context)) continue;
    if (revalidationTable && conn.query(
      "SELECT 1 AS present FROM knowledge_revalidation_requests WHERE knowledge_id=? AND revision=? AND org_id=? AND region=? AND state='OPEN'",
      [entry.knowledgeId, entry.revision, tenantKey.orgId, tenantKey.region]
    ).length > 0) {
      continue;
    }
    refs.push({ knowledgeId: row.id, revision: Number(row.revision), contentDigest: row.digest });
  }
  if (context.projectId !== void 0 && tableExists(conn, "knowledge_revisions")) {
    const withdrawExclude = withdrawnTable ? `AND NOT EXISTS (SELECT 1 FROM knowledge_release_withdrawals w
           WHERE w.knowledge_id=r.id AND w.revision=r.revision AND w.org_id=? AND w.region=?)` : "";
    const revalExclude = revalidationTable ? `AND NOT EXISTS (SELECT 1 FROM knowledge_revalidation_requests rr
           WHERE rr.knowledge_id=r.id AND rr.revision=r.revision AND rr.org_id=? AND rr.region=? AND rr.state='OPEN')` : "";
    const projectRows = conn.query(
      `SELECT id, revision, digest FROM knowledge_revisions r WHERE r.state='ACTIVE'
         AND r.scope='project' AND r.plugin_id=? AND r.project_id=?
         AND COALESCE(r.org_id,'')=? AND COALESCE(r.region,'')=?
         ${withdrawExclude}
         ${revalExclude}
         AND NOT EXISTS (
           SELECT 1 FROM knowledge_revisions newer WHERE newer.id=r.id AND newer.revision>r.revision
             AND newer.state='ACTIVE' AND newer.scope='project' AND newer.plugin_id=r.plugin_id
             AND newer.project_id=r.project_id AND COALESCE(newer.org_id,'')=?
             AND COALESCE(newer.region,'')=?)
         ORDER BY r.id`,
      [
        context.pluginId,
        context.projectId,
        tenantKey.orgId,
        tenantKey.region,
        ...withdrawExclude ? [tenantKey.orgId, tenantKey.region] : [],
        ...revalExclude ? [tenantKey.orgId, tenantKey.region] : [],
        tenantKey.orgId,
        tenantKey.region
      ]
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
function readSnapshot(conn, context) {
  validateContext(context);
  try {
    if (!tableExists(conn, "knowledge_revisions")) return void 0;
    const tenantKey = { orgId: context.orgId ?? "", region: context.region ?? "" };
    const releaseRefs = snapshotFromRelease(conn, context, tenantKey);
    if (releaseRefs === null) return void 0;
    const cleanContext = Object.fromEntries(Object.entries(context).filter(([, v]) => v !== void 0));
    if (releaseRefs) {
      return { snapshotDigest: digest({ context: cleanContext, records: releaseRefs }), total: releaseRefs.length, context, records: releaseRefs };
    }
    const columns = new Set(
      conn.query("SELECT column_name FROM information_schema.columns WHERE table_schema=current_schema() AND table_name=?", [
        "knowledge_revisions"
      ]).map((row) => String(row.column_name))
    );
    const tenants = [];
    const args = [context.pluginId, context.pluginId, context.projectId ?? ""];
    if (columns.has("org_id") && context.orgId !== void 0) {
      tenants.push("COALESCE(r.org_id,'')=?");
      args.push(context.orgId);
    }
    if (columns.has("region") && context.region !== void 0) {
      tenants.push("COALESCE(r.region,'')=?");
      args.push(context.region);
    }
    const tenantClause = tenants.length ? `AND ${tenants.join(" AND ")}` : "";
    const innerTenants = [];
    const innerArgs = [];
    if (columns.has("org_id") && context.orgId !== void 0) {
      innerTenants.push("COALESCE(newer.org_id,'')=?");
      innerArgs.push(context.orgId);
    }
    if (columns.has("region") && context.region !== void 0) {
      innerTenants.push("COALESCE(newer.region,'')=?");
      innerArgs.push(context.region);
    }
    const innerTenantClause = innerTenants.length ? `AND ${innerTenants.join(" AND ")}` : "";
    const revalExclude = tableExists(conn, "knowledge_revalidation_requests") ? `AND NOT EXISTS (SELECT 1 FROM knowledge_revalidation_requests rr
           WHERE rr.knowledge_id=r.id AND rr.revision=r.revision AND rr.state='OPEN')` : "";
    const rows = conn.query(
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
      ORDER BY CASE r.scope WHEN 'project' THEN 0 WHEN 'plugin' THEN 1 ELSE 2 END, r.id`,
      [
        ...args,
        context.pluginId,
        context.pluginId,
        context.projectId ?? "",
        ...innerArgs
      ]
    );
    const records = rows.map((row) => ({
      knowledgeId: String(row.id),
      revision: Number(row.revision),
      contentDigest: String(row.digest)
    }));
    return { snapshotDigest: digest({ context: cleanContext, records }), total: rows.length, context, records };
  } catch {
    return void 0;
  }
}
function computeSnapshotDigest(conn, context) {
  return readSnapshot(conn, context);
}

// src/snapshot-readonly.ts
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
  readSnapshot,
  verifySnapshotDigest
};
//# sourceMappingURL=snapshot-readonly.js.map
