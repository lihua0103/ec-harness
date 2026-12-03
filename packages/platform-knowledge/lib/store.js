// src/store.ts
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, lstatSync } from "node:fs";
import { dirname } from "node:path";

// src/schema.ts
import { createHash } from "node:crypto";

// src/safety.ts
var CARD_SCENARIO_FAMILIES = ["visit-applicability", "date-window"];
var CARD_PAGES = ["EC", "FEC", "MR", "Dynamic", "FORMAT"];
var CARD_CONFLICT_RELATIONS = ["conflicts", "refines", "variant-of"];
var CARD_SLOT_MISSING_BEHAVIORS = ["leave_blank_and_flag", "exclude_rule_from_this_card_scope"];
var KNOWLEDGE_CARD_META_INVALID = "KNOWLEDGE_CARD_META_INVALID";
var CARD_TOKEN = /^[a-z][a-z0-9._:-]{0,63}$/;
var CARD_META_KEYS = ["scenarioFamily", "appliesTo", "evidenceSlots", "triage", "conflictsWith"];
var CARD_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,159}$/;
function cardToken(value) {
  return typeof value === "string" && CARD_TOKEN.test(value) ? value : void 0;
}
function cardTokens(value, max) {
  if (!Array.isArray(value) || !value.length || value.length > max) return void 0;
  const out = [];
  for (const item of value) {
    const token = cardToken(item);
    if (!token || out.includes(token)) return void 0;
    out.push(token);
  }
  return out;
}
function cardPages(value) {
  if (!Array.isArray(value) || !value.length || value.length > CARD_PAGES.length) return void 0;
  const out = [];
  for (const item of value) {
    if (typeof item !== "string" || !CARD_PAGES.includes(item) || out.includes(item))
      return void 0;
    out.push(item);
  }
  return out;
}
function parseCardMeta(value) {
  if (value === null) return null;
  const invalid = () => {
    throw new Error(KNOWLEDGE_CARD_META_INVALID);
  };
  if (!exact(value, CARD_META_KEYS)) return invalid();
  const meta = value;
  if (!CARD_SCENARIO_FAMILIES.includes(meta.scenarioFamily)) invalid();
  const appliesTo = meta.appliesTo;
  if (!exact(appliesTo, ["pageSet", "edcFamilies"])) invalid();
  const applies = appliesTo;
  const pageSet = cardPages(applies.pageSet);
  const edcFamilies = cardTokens(applies.edcFamilies, 16);
  if (!pageSet || !edcFamilies) invalid();
  const rawSlots = meta.evidenceSlots;
  if (!Array.isArray(rawSlots) || !rawSlots.length || rawSlots.length > 16) invalid();
  const slots = [];
  for (const raw of rawSlots) {
    if (!exactWithOptional(raw, ["slot", "sourcePriority", "requiredWhen"], ["onMissing"])) invalid();
    const entry = raw;
    const slot = cardToken(entry.slot);
    const sourcePriority = cardTokens(entry.sourcePriority, 16);
    const requiredWhen = cardToken(entry.requiredWhen);
    if (!slot || !sourcePriority || !requiredWhen || slots.some((held) => held.slot === slot)) invalid();
    if (entry.onMissing !== void 0 && !CARD_SLOT_MISSING_BEHAVIORS.includes(entry.onMissing)) invalid();
    slots.push(Object.freeze({
      slot,
      sourcePriority: Object.freeze(sourcePriority),
      requiredWhen,
      ...entry.onMissing !== void 0 ? { onMissing: entry.onMissing } : {}
    }));
  }
  const rawTriage = meta.triage;
  if (!Array.isArray(rawTriage) || !rawTriage.length || rawTriage.length > 16) invalid();
  const triage = [];
  for (const raw of rawTriage) {
    if (!exactWithOptional(raw, ["page", "rule"], ["when"])) invalid();
    const entry = raw;
    const page = typeof entry.page === "string" && CARD_PAGES.includes(entry.page) ? entry.page : void 0;
    const rule = cardToken(entry.rule);
    const when = entry.when === void 0 ? void 0 : cardToken(entry.when);
    if (!page || !rule || entry.when !== void 0 && !when || triage.some((held) => held.page === page && held.rule === rule)) invalid();
    triage.push(Object.freeze({ page, rule, ...when !== void 0 ? { when } : {} }));
  }
  const rawConflicts = meta.conflictsWith;
  if (!Array.isArray(rawConflicts) || rawConflicts.length > 16) invalid();
  const conflictsWith = [];
  for (const raw of rawConflicts) {
    if (!exact(raw, ["knowledgeId", "relation"])) invalid();
    const entry = raw;
    const knowledgeId = typeof entry.knowledgeId === "string" && CARD_ID.test(entry.knowledgeId) ? entry.knowledgeId : void 0;
    if (!knowledgeId || !CARD_CONFLICT_RELATIONS.includes(entry.relation)) invalid();
    if (conflictsWith.some((held) => held.knowledgeId === knowledgeId)) invalid();
    conflictsWith.push(Object.freeze({ knowledgeId, relation: entry.relation }));
  }
  return Object.freeze({
    scenarioFamily: meta.scenarioFamily,
    appliesTo: Object.freeze({ pageSet: Object.freeze(pageSet), edcFamilies: Object.freeze(edcFamilies) }),
    evidenceSlots: Object.freeze(slots),
    triage: Object.freeze(triage),
    conflictsWith: Object.freeze(conflictsWith)
  });
}
function exact(value, keys) {
  if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) return false;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  return Reflect.ownKeys(value).length === keys.length && keys.every((key) => descriptors[key] !== void 0 && "value" in descriptors[key]);
}
function exactWithOptional(value, required, optionalKeys, opaqueOptional = []) {
  if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) return false;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const own = Reflect.ownKeys(value);
  if (own.length > required.length + optionalKeys.length + opaqueOptional.length) return false;
  if (!required.every((key) => descriptors[key] !== void 0 && "value" in descriptors[key])) return false;
  return own.every((key) => {
    const name = String(key);
    if (required.includes(name)) return true;
    const descriptor = descriptors[name];
    if (opaqueOptional.includes(name)) return descriptor !== void 0 && "value" in descriptor;
    return optionalKeys.includes(name) && descriptor !== void 0 && "value" in descriptor && typeof descriptor.value === "string";
  });
}

// src/schema.ts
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
function tenantFields(value, result) {
  if (value.orgId !== void 0) {
    identifier(value.orgId);
    result.orgId = value.orgId;
  }
  if (value.region !== void 0) {
    identifier(value.region);
    result.region = value.region;
  }
  if (value.i18n !== void 0) {
    const i18n = value.i18n;
    if (!i18n || typeof i18n !== "object" || Array.isArray(i18n)) throw new Error("KNOWLEDGE_I18N_INVALID");
    if (!/^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})?$/.test(i18n.primaryLocale ?? "")) throw new Error("KNOWLEDGE_I18N_INVALID");
    if (!Array.isArray(i18n.locales) || i18n.locales.length > 32 || i18n.locales.some((l) => typeof l !== "string" || !/^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})?$/.test(l)))
      throw new Error("KNOWLEDGE_I18N_INVALID");
    if (!i18n.aliases || typeof i18n.aliases !== "object" || Array.isArray(i18n.aliases)) throw new Error("KNOWLEDGE_I18N_INVALID");
    const aliases = {};
    for (const [locale, values] of Object.entries(i18n.aliases)) {
      if (!/^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})?$/.test(locale) || !Array.isArray(values) || values.length > 128 || values.some((v) => typeof v !== "string" || !v.trim() || v.length > 256))
        throw new Error("KNOWLEDGE_I18N_INVALID");
      aliases[locale] = [...new Set(values)];
    }
    result.i18n = { primaryLocale: i18n.primaryLocale, locales: [...new Set(i18n.locales)], aliases };
    if (i18n.translation !== void 0) {
      const translation = i18n.translation;
      if (!translation || typeof translation !== "object" || !/^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})?$/.test(translation.fromLocale ?? "") || !Number.isSafeInteger(translation.fromRevision) || translation.fromRevision < 1 || !["authored", "translated", "stale"].includes(translation.state))
        throw new Error("KNOWLEDGE_I18N_INVALID");
      result.i18n.translation = { ...translation };
    }
  }
  if (value.eventRef !== void 0) {
    const ref = value.eventRef;
    if (!ref || typeof ref !== "object" || !["run.failed", "program.revised", "qc.completed", "business.clarified"].includes(ref.kind) || typeof ref.runId !== "string" || !ref.runId || ref.runId.length > 160 || ref.inputDigest !== void 0 && !/^[a-f0-9]{64}$/.test(ref.inputDigest) || ref.artifactDigest !== void 0 && !/^[a-f0-9]{64}$/.test(ref.artifactDigest) || ref.at !== void 0 && !Number.isFinite(Date.parse(ref.at)))
      throw new Error("KNOWLEDGE_EVENT_REF_INVALID");
    result.eventRef = {
      kind: ref.kind,
      runId: ref.runId,
      ...ref.inputDigest !== void 0 ? { inputDigest: ref.inputDigest } : {},
      ...ref.artifactDigest !== void 0 ? { artifactDigest: ref.artifactDigest } : {},
      ...ref.at !== void 0 ? { at: ref.at } : {}
    };
  }
}
function normalizeDraft(value) {
  if (!value || typeof value !== "object") throw new Error("KNOWLEDGE_DRAFT_INVALID");
  identifier(value.knowledgeId);
  if (!["shared", "plugin", "project"].includes(value.scope) || !["technical_method", "edc_method", "scenario_method", "project_decision"].includes(value.kind))
    throw new Error("KNOWLEDGE_SCOPE_INVALID");
  if (value.scope === "shared") {
    if (value.pluginId !== void 0 || value.projectId !== void 0) throw new Error("KNOWLEDGE_SCOPE_INVALID");
  } else {
    identifier(value.pluginId);
    if (value.scope === "project") identifier(value.projectId);
    else if (value.projectId !== void 0) throw new Error("KNOWLEDGE_SCOPE_INVALID");
  }
  if (value.kind === "project_decision" && value.scope !== "project")
    throw new Error("KNOWLEDGE_DECISION_SCOPE_INVALID");
  const result = { knowledgeId: value.knowledgeId, scope: value.scope, kind: value.kind };
  if (value.pluginId !== void 0) result.pluginId = value.pluginId;
  if (value.projectId !== void 0) result.projectId = value.projectId;
  tenantFields(value, result);
  for (const key of ["title", "problemSignal", "cause", "method"]) {
    const text = value[key];
    if (typeof text !== "string" || !text.trim() || text.length > 5e4) throw new Error("KNOWLEDGE_TEXT_INVALID");
    result[key] = text;
  }
  for (const key of [
    "scenarios",
    "edc",
    "topics",
    "preconditions",
    "notApplicable",
    "counterexamples",
    "sources"
  ]) {
    const list = value[key];
    if (!Array.isArray(list) || list.length > 128 || list.some((v) => typeof v !== "string" || !v.trim() || v.length > 4096))
      throw new Error("KNOWLEDGE_LIST_INVALID");
    result[key] = [...new Set(list)];
  }
  if (value.claims !== void 0) {
    const claims = value.claims;
    if (!Array.isArray(claims) || claims.length > 64 || claims.some((c) => typeof c !== "string" || !c.trim() || c.length > 512))
      throw new Error("KNOWLEDGE_CLAIMS_INVALID");
    const unique = [...new Set(claims.map((c) => c.trim()))];
    if (unique.length) result.claims = unique;
  }
  if (value.derivedFrom !== void 0) {
    identifier(value.derivedFrom);
    result.derivedFrom = value.derivedFrom;
  }
  if (value.cardMeta !== void 0 && value.cardMeta !== null) {
    const cardMeta = parseCardMeta(value.cardMeta);
    if (cardMeta) result.cardMeta = cardMeta;
  }
  if (canonical(result).length > 2e5) throw new Error("KNOWLEDGE_DRAFT_TOO_LARGE");
  return result;
}

// src/store.ts
var APPLICATION_ID = 1162038091;
var SCHEMA_VERSION = 10;
function searchText(record) {
  const parts = [
    record.knowledgeId,
    record.scope,
    record.kind,
    record.pluginId,
    record.projectId,
    record.title,
    record.problemSignal,
    record.cause,
    record.method,
    ...record.scenarios,
    ...record.edc,
    ...record.topics,
    ...record.preconditions,
    ...record.notApplicable,
    ...record.counterexamples,
    ...record.sources,
    ...record.claims ?? [],
    // 多语言面（KA09）：别名、语言标记进入全文索引，使跨语言查询可召回同一条方法。
    record.i18n?.primaryLocale,
    ...record.i18n?.locales ?? [],
    ...Object.values(record.i18n?.aliases ?? {}).flat()
  ];
  return parts.filter((value) => typeof value === "string" && value.length > 0).join("\n").normalize("NFKC").toLocaleLowerCase();
}
var TAG_FACETS = ["scenarios", "edc", "topics"];
function prefixClause(prefixes) {
  if (!prefixes?.length) return { clause: "", args: [] };
  return {
    clause: ` AND (${prefixes.map(() => "doc_path LIKE ? ESCAPE '\\'").join(" OR ")})`,
    args: prefixes.map((prefix) => `${prefix.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`)
  };
}
function insertTags(write, id, revision, body) {
  for (const facet of TAG_FACETS) for (const value of body[facet]) write(id, revision, facet, value);
}
function decodeProjection(row) {
  return {
    projectionKey: String(row.projection_key),
    pluginId: String(row.plugin_id),
    eventId: String(row.event_id),
    contributor: String(row.contributor),
    projectionVersion: String(row.projection_version),
    outcome: String(row.outcome),
    ...row.knowledge_id === null ? {} : { knowledgeId: String(row.knowledge_id) },
    detail: JSON.parse(String(row.detail)),
    createdAt: String(row.created_at),
    ...row.claimed_at !== null && row.claimed_at !== void 0 ? { claimedAt: String(row.claimed_at) } : {},
    ...row.claimant !== null && row.claimant !== void 0 ? { claimant: String(row.claimant) } : {}
  };
}
function decodeReceipt(row) {
  return {
    receiptDigest: String(row.receipt_digest),
    requestId: String(row.request_id),
    pluginId: String(row.plugin_id),
    knowledgeId: String(row.knowledge_id),
    revision: Number(row.revision),
    executorId: String(row.executor_id),
    outcome: String(row.outcome),
    validationScope: String(row.validation_scope),
    detail: JSON.parse(String(row.detail)),
    appliedAt: String(row.applied_at)
  };
}
function decodeFeedback(row) {
  return {
    feedbackId: String(row.feedback_id),
    orgId: String(row.org_id),
    region: String(row.region),
    pluginId: String(row.plugin_id),
    knowledgeId: String(row.knowledge_id),
    revision: Number(row.revision),
    kind: String(row.kind),
    ...row.run_id !== null ? { runId: String(row.run_id) } : {},
    ...row.correction_code !== null ? { correctionCode: String(row.correction_code) } : {},
    recordedBy: String(row.recorded_by),
    recordedAt: String(row.recorded_at)
  };
}
function decodeRevalidation(row) {
  return {
    requestId: String(row.request_id),
    orgId: String(row.org_id),
    region: String(row.region),
    pluginId: String(row.plugin_id),
    knowledgeId: String(row.knowledge_id),
    revision: Number(row.revision),
    reasonCode: String(row.reason_code),
    ...row.note !== null && row.note !== void 0 ? { note: String(row.note) } : {},
    requestedBy: String(row.requested_by),
    state: String(row.state),
    createdAt: String(row.created_at),
    ...row.closed_at !== null && row.closed_at !== void 0 ? { closedAt: String(row.closed_at) } : {}
  };
}
function decodeValidationRequest(row) {
  return {
    requestId: String(row.request_id),
    idempotencyKey: String(row.idempotency_key),
    pluginId: String(row.plugin_id),
    orgId: String(row.org_id),
    region: String(row.region),
    ...row.project_id !== null ? { projectId: String(row.project_id) } : {},
    knowledgeId: String(row.knowledge_id),
    revision: Number(row.revision),
    candidateDigest: String(row.candidate_digest),
    validatorId: String(row.validator_id),
    validatorVersion: String(row.validator_version),
    validatorDigest: String(row.validator_digest),
    caseSetDigest: String(row.case_set_digest),
    executionEpoch: Number(row.execution_epoch),
    issuedAt: String(row.issued_at),
    body: JSON.parse(String(row.body))
  };
}
function decodeReceiptPermission(row) {
  return {
    permissionId: String(row.permission_id),
    requestId: String(row.request_id),
    issuedTo: String(row.issued_to),
    executionEpoch: Number(row.execution_epoch),
    nonce: String(row.nonce),
    issuedAt: String(row.issued_at),
    expiresAt: String(row.expires_at),
    ...row.consumed_by !== null ? { consumedBy: String(row.consumed_by) } : {},
    ...row.consumed_at !== null ? { consumedAt: String(row.consumed_at) } : {}
  };
}
function decodeSetting(row) {
  return {
    orgId: String(row.org_id),
    region: String(row.region),
    owner: String(row.owner),
    pluginKey: String(row.plugin_key),
    key: String(row.key),
    revision: Number(row.revision),
    value: row.value_json === null ? null : JSON.parse(String(row.value_json)),
    state: String(row.state),
    updatedAt: String(row.updated_at)
  };
}
function decodeDraft(row) {
  const body = JSON.parse(String(row.body));
  return {
    draftId: String(row.draft_id),
    orgId: String(row.org_id),
    region: String(row.region),
    owner: String(row.owner),
    ...body.pluginId !== void 0 ? { pluginId: body.pluginId } : {},
    revision: Number(row.revision),
    title: body.title,
    body: body.body,
    digest: String(row.digest),
    state: String(row.state),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at)
  };
}
function decodeCase(row) {
  return {
    caseId: String(row.case_id),
    orgId: String(row.org_id),
    region: String(row.region),
    pluginId: String(row.plugin_id),
    ...row.project_id === null ? {} : { projectId: String(row.project_id) },
    sourceEvent: JSON.parse(String(row.source_event)),
    hypothesisKey: String(row.hypothesis_key),
    ...row.category === null || row.category === void 0 ? {} : { category: String(row.category) },
    status: String(row.status),
    ...row.proposal === null ? {} : { proposal: JSON.parse(String(row.proposal)) },
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at)
  };
}
function decodeRelease(row) {
  return {
    releaseId: String(row.release_id),
    pluginId: String(row.plugin_id),
    orgId: String(row.org_id),
    region: String(row.region),
    audience: String(row.audience),
    entries: JSON.parse(String(row.entries)),
    manifestDigest: String(row.manifest_digest),
    ...row.eval_report_ref === null || row.eval_report_ref === void 0 ? {} : { evalReportRef: String(row.eval_report_ref) },
    approver: String(row.approver),
    ...row.prev_release_id === null ? {} : { prevReleaseId: String(row.prev_release_id) },
    state: String(row.state),
    createdAt: String(row.created_at)
  };
}
var KnowledgeStore = class {
  db;
  dbPath;
  closed = false;
  /** FTS5 + trigram 是否可用（运行时探测；不可用时检索降级为作用域子串扫描并如实上报）。 */
  ftsEnabled;
  /** 文档语料 FTS 是否可用。 */
  chunksFtsEnabled;
  constructor(path) {
    this.dbPath = path;
    mkdirSync(dirname(path), { recursive: true });
    let existing = false;
    try {
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("KNOWLEDGE_STORE_PATH_INVALID");
      existing = true;
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
    const identity = (db) => {
      const version = Number(db.prepare("PRAGMA user_version").get().user_version), id = Number(db.prepare("PRAGMA application_id").get().application_id);
      if (version === 0 && id === 0 && db.prepare("SELECT name FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'").all().length === 0)
        return;
      if (id !== APPLICATION_ID || version < 1 || version > SCHEMA_VERSION) throw new Error("KNOWLEDGE_STORE_IDENTITY_MISMATCH");
    };
    if (existing) {
      const probe = new DatabaseSync(path, { readOnly: true, allowExtension: false });
      try {
        identity(probe);
      } finally {
        probe.close();
      }
    }
    this.db = new DatabaseSync(path, { allowExtension: false });
    try {
      this.db.exec("PRAGMA busy_timeout=5000");
      identity(this.db);
      this.db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; BEGIN IMMEDIATE");
      identity(this.db);
      this.db.exec(`CREATE TABLE IF NOT EXISTS knowledge_revisions(
        id TEXT NOT NULL,revision INTEGER NOT NULL,digest TEXT NOT NULL,state TEXT NOT NULL,
        scope TEXT NOT NULL,plugin_id TEXT,project_id TEXT,body TEXT NOT NULL,created_at TEXT NOT NULL,
        PRIMARY KEY(id,revision),CHECK(state IN ('CANDIDATE','ACTIVE','CONFLICT','SUPERSEDED','REVOKED'))
      ) STRICT;
      CREATE TABLE IF NOT EXISTS knowledge_events(sequence INTEGER PRIMARY KEY,id TEXT NOT NULL,revision INTEGER NOT NULL,operation TEXT NOT NULL,details TEXT NOT NULL,created_at TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS knowledge_validations(id TEXT PRIMARY KEY,knowledge_id TEXT NOT NULL,revision INTEGER NOT NULL,candidate_digest TEXT NOT NULL,body TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS knowledge_seed_imports(plugin_id TEXT NOT NULL,package_version TEXT NOT NULL,digest TEXT NOT NULL,PRIMARY KEY(plugin_id,package_version)) STRICT;
      CREATE TABLE IF NOT EXISTS knowledge_seed_states(plugin_id TEXT NOT NULL,knowledge_id TEXT NOT NULL,digest TEXT NOT NULL,package_version TEXT NOT NULL,PRIMARY KEY(plugin_id,knowledge_id)) STRICT;
      CREATE TABLE IF NOT EXISTS knowledge_snapshots(id TEXT PRIMARY KEY,body TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS knowledge_projections(
        projection_key TEXT PRIMARY KEY,
        plugin_id TEXT NOT NULL,
        event_id TEXT NOT NULL,
        contributor TEXT NOT NULL,
        projection_version TEXT NOT NULL,
        outcome TEXT NOT NULL,
        knowledge_id TEXT,
        detail TEXT NOT NULL,
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS kp_event ON knowledge_projections(plugin_id,event_id,contributor,projection_version);
      CREATE TABLE IF NOT EXISTS knowledge_receipts(
        receipt_digest TEXT PRIMARY KEY,
        request_id TEXT NOT NULL,
        plugin_id TEXT NOT NULL,
        knowledge_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        executor_id TEXT NOT NULL,
        outcome TEXT NOT NULL,
        validation_scope TEXT NOT NULL,
        detail TEXT NOT NULL,
        applied_at TEXT NOT NULL
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS krq_request ON knowledge_receipts(request_id);
      CREATE TABLE IF NOT EXISTS knowledge_validation_requests(
        request_id TEXT PRIMARY KEY,
        idempotency_key TEXT NOT NULL,
        plugin_id TEXT NOT NULL,
        org_id TEXT NOT NULL,
        region TEXT NOT NULL,
        project_id TEXT,
        knowledge_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        candidate_digest TEXT NOT NULL,
        validator_id TEXT NOT NULL,
        validator_version TEXT NOT NULL,
        validator_digest TEXT NOT NULL,
        case_set_digest TEXT NOT NULL,
        execution_epoch INTEGER NOT NULL,
        issued_at TEXT NOT NULL,
        body TEXT NOT NULL
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS kvrq_idempotency ON knowledge_validation_requests(idempotency_key);
      CREATE TABLE IF NOT EXISTS knowledge_receipt_permissions(
        permission_id TEXT PRIMARY KEY,
        request_id TEXT NOT NULL,
        issued_to TEXT NOT NULL,
        execution_epoch INTEGER NOT NULL,
        nonce TEXT NOT NULL,
        issued_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        consumed_by TEXT,
        consumed_at TEXT
      ) STRICT;
      CREATE INDEX IF NOT EXISTS krp_request ON knowledge_receipt_permissions(request_id,execution_epoch);
      CREATE TABLE IF NOT EXISTS knowledge_validation_outcomes(
        sequence INTEGER PRIMARY KEY,
        idempotency_key TEXT NOT NULL UNIQUE,
        plugin_id TEXT NOT NULL,
        knowledge_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        candidate_digest TEXT NOT NULL,
        kind TEXT NOT NULL,
        receipt_digest TEXT,
        reason TEXT,
        detail TEXT NOT NULL,
        recorded_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS kvo_target ON knowledge_validation_outcomes(knowledge_id,revision);
      CREATE TABLE IF NOT EXISTS knowledge_citations(
        run_id TEXT NOT NULL,
        snapshot_digest TEXT NOT NULL,
        knowledge_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        digest TEXT NOT NULL,
        cited_by TEXT NOT NULL,
        cited_at TEXT NOT NULL,
        PRIMARY KEY(run_id,knowledge_id,revision,digest)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS knowledge_tags(
        id TEXT NOT NULL,revision INTEGER NOT NULL,facet TEXT NOT NULL,value TEXT NOT NULL,
        PRIMARY KEY(id,revision,facet,value)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS kr_scope ON knowledge_revisions(scope);
      CREATE INDEX IF NOT EXISTS kr_plugin ON knowledge_revisions(plugin_id,scope);
      CREATE INDEX IF NOT EXISTS kr_project ON knowledge_revisions(plugin_id,project_id,scope);
      CREATE INDEX IF NOT EXISTS kt_lookup ON knowledge_tags(facet,value);`);
      this.db.exec(`CREATE TABLE IF NOT EXISTS knowledge_chunks(
        chunk_id INTEGER PRIMARY KEY,
        doc_path TEXT NOT NULL,
        doc_digest TEXT NOT NULL,
        line_start INTEGER NOT NULL,
        line_end INTEGER NOT NULL,
        heading TEXT NOT NULL,
        heading_path TEXT NOT NULL,
        body TEXT NOT NULL,
        locale TEXT NOT NULL,
        indexed_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS kc_doc ON knowledge_chunks(doc_path);`);
      const revisionColumns = new Set(
        this.db.prepare("PRAGMA table_info(knowledge_revisions)").all().map((row) => row.name)
      );
      if (!revisionColumns.has("org_id")) this.db.exec("ALTER TABLE knowledge_revisions ADD COLUMN org_id TEXT");
      if (!revisionColumns.has("region")) this.db.exec("ALTER TABLE knowledge_revisions ADD COLUMN region TEXT");
      this.db.exec("CREATE INDEX IF NOT EXISTS kr_tenant ON knowledge_revisions(org_id,region,plugin_id,scope);");
      const projectionColumns = new Set(
        this.db.prepare("PRAGMA table_info(knowledge_projections)").all().map((row) => row.name)
      );
      if (!projectionColumns.has("claimed_at")) this.db.exec("ALTER TABLE knowledge_projections ADD COLUMN claimed_at TEXT");
      if (!projectionColumns.has("claimant")) this.db.exec("ALTER TABLE knowledge_projections ADD COLUMN claimant TEXT");
      this.db.exec(`CREATE TABLE IF NOT EXISTS personal_settings(
        org_id TEXT NOT NULL DEFAULT '',
        region TEXT NOT NULL DEFAULT '',
        owner TEXT NOT NULL,
        plugin_key TEXT NOT NULL DEFAULT '',
        key TEXT NOT NULL,
        revision INTEGER NOT NULL,
        value_json TEXT,
        state TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY(org_id,region,owner,plugin_key,key),
        CHECK(state IN ('ACTIVE','PAUSED','DELETED'))
      ) STRICT;
      CREATE INDEX IF NOT EXISTS ps_owner ON personal_settings(org_id,region,owner);
      -- \u79C1\u4EBA\u65B9\u6CD5\u8349\u7A3F\uFF1A\u4EC5\u672C\u4EBA\u53EF\u8BFB\u5199\uFF1B\u4E0D\u5165 knowledge_fts\u3001\u4E0D\u8FDB\u5FEB\u7167\uFF0C\u4E0D\u5F53\u4F5C\u4E8B\u5B9E\u6216\u7EC4\u7EC7\u6807\u51C6\u3002
      CREATE TABLE IF NOT EXISTS personal_drafts(
        draft_id TEXT NOT NULL,
        org_id TEXT NOT NULL DEFAULT '',
        region TEXT NOT NULL DEFAULT '',
        owner TEXT NOT NULL,
        plugin_id TEXT,
        revision INTEGER NOT NULL,
        body TEXT NOT NULL,
        digest TEXT NOT NULL,
        state TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY(draft_id,revision),
        CHECK(state IN ('ACTIVE','DELETED'))
      ) STRICT;
      CREATE INDEX IF NOT EXISTS pd_owner ON personal_drafts(org_id,region,owner,state);
      -- \u5B66\u4E60\u4E2A\u6848\uFF1A\u540C (tenant, pluginId, eventId, hypothesisKey) \u552F\u4E00\uFF1B\u6765\u6E90\u4E8B\u4EF6\u4E0E\u6295\u5F71\u53F0\u8D26\u540C\u6807\u8BC6\u3002
      CREATE TABLE IF NOT EXISTS learning_cases(
        case_id TEXT PRIMARY KEY,
        org_id TEXT NOT NULL DEFAULT '',
        region TEXT NOT NULL DEFAULT '',
        plugin_id TEXT NOT NULL,
        project_id TEXT,
        event_id TEXT NOT NULL,
        source_event TEXT NOT NULL,
        hypothesis_key TEXT NOT NULL,
        category TEXT,
        status TEXT NOT NULL,
        proposal TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        CHECK(status IN ('PENDING','NO_REUSABLE','PROPOSED','CONFLICT'))
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS lc_event ON learning_cases(org_id,region,plugin_id,event_id,hypothesis_key);
      -- \u5B66\u4E60\u63D0\u6848\u5E42\u7B49\u53F0\u8D26\uFF08\xA75\uFF1A\u540C\u5E42\u7B49\u952E\u540C\u5185\u5BB9\u2192\u539F\u56DE\u6267\uFF1B\u4E0D\u540C\u5185\u5BB9\u2192\u51B2\u7A81\uFF0C\u4E0D\u7528\u6700\u540E\u5199\u5165\u8986\u76D6\uFF09\u3002
      CREATE TABLE IF NOT EXISTS learning_proposals(
        org_id TEXT NOT NULL DEFAULT '',
        region TEXT NOT NULL DEFAULT '',
        idempotency_key TEXT NOT NULL,
        case_id TEXT NOT NULL,
        knowledge_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        content_digest TEXT NOT NULL,
        draft_digest TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY(org_id,region,idempotency_key)
      ) STRICT;
      -- \u4E0D\u53EF\u53D8\u53D1\u5E03\u6E05\u5355\uFF1A\u884C\u5185\u5BB9\u4E00\u7ECF\u5199\u5165\u4E0D\u53EF\u6539\uFF08manifest \u5185\u5BB9\u5BFB\u5740\uFF09\u3002
      CREATE TABLE IF NOT EXISTS knowledge_releases(
        release_id TEXT PRIMARY KEY,
        plugin_id TEXT NOT NULL,
        org_id TEXT NOT NULL DEFAULT '',
        region TEXT NOT NULL DEFAULT '',
        audience TEXT NOT NULL,
        entries TEXT NOT NULL,
        manifest_digest TEXT NOT NULL,
        eval_report_ref TEXT,
        approver TEXT NOT NULL,
        prev_release_id TEXT,
        state TEXT NOT NULL DEFAULT 'CURRENT',
        created_at TEXT NOT NULL,
        CHECK(state IN ('CURRENT','WITHDRAWN'))
      ) STRICT;
      CREATE INDEX IF NOT EXISTS krl_plugin ON knowledge_releases(plugin_id,org_id,region,state);
      -- \u5F53\u524D\u6307\u9488\uFF1AexpectedVersion \u539F\u5B50\u5207\u6362\uFF08RELEASE_VERSION_STALE\uFF09\u3002
      CREATE TABLE IF NOT EXISTS knowledge_release_pointers(
        plugin_id TEXT NOT NULL,
        org_id TEXT NOT NULL DEFAULT '',
        region TEXT NOT NULL DEFAULT '',
        release_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY(plugin_id,org_id,region)
      ) STRICT;
      -- \u64A4\u56DE\u53F0\u8D26\uFF1A\u64A4\u56DE\u662F\u9010 (release, knowledgeId, revision) \u7684\u663E\u5F0F\u5931\u6548\uFF1B\u56DE\u6EDA\u5207\u6362\u6307\u9488\u4E5F\u4E0D\u590D\u6D3B\u8FD9\u4E9B\u6761\u76EE\u3002
      CREATE TABLE IF NOT EXISTS knowledge_release_withdrawals(
        release_id TEXT NOT NULL,
        knowledge_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        reason TEXT NOT NULL,
        withdrawn_at TEXT NOT NULL,
        PRIMARY KEY(release_id,knowledge_id,revision)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS krw_entry ON knowledge_release_withdrawals(knowledge_id,revision);
      -- L01-B/C\uFF1A\u7ECF\u9A8C\u53CD\u9988\u8D26\u672C\u53EA\u5B58\u679A\u4E3E\u4E0E\u6807\u8BC6\uFF08\u65E0\u81EA\u7531\u6587\u672C\u901A\u9053\uFF09\uFF1B\u540C (tenant,plugin,\u76EE\u6807,kind,run)
      -- \u5E42\u7B49\uFF0C\u91CD\u590D\u8BB0\u5F55\u8FD4\u56DE\u539F\u884C\u3002VALIDATED \u53EA\u80FD\u7531\u5DF2\u5E94\u7528\u7684 ACTIVE \u56DE\u6267\u6D3E\u751F\u3002
      CREATE TABLE IF NOT EXISTS knowledge_feedback(
        feedback_id TEXT PRIMARY KEY,
        org_id TEXT NOT NULL DEFAULT '',
        region TEXT NOT NULL DEFAULT '',
        plugin_id TEXT NOT NULL,
        knowledge_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('RETRIEVED','USED','VALIDATED','CORRECTED')),
        run_id TEXT,
        correction_code TEXT,
        recorded_by TEXT NOT NULL,
        recorded_at TEXT NOT NULL
      ) STRICT;
      -- \u5E42\u7B49\u952E\u5305\u542B\u8BB0\u5F55\u8005\uFF1A\u4E0D\u540C\u64CD\u4F5C\u8005\u5BF9\u540C\u4E00\u76EE\u6807\u7684\u72EC\u7ACB\u7EA0\u6B63\u5404\u81EA\u6210\u884C\uFF08\u9608\u503C\u53EC\u56DE\u8BED\u4E49\u4F9D\u8D56\u8FD9\u4E00\u70B9\uFF09\uFF1B
      -- \u540C\u4E00\u8BB0\u5F55\u8005\u7684\u91CD\u590D\u63D0\u4EA4\u4ECD\u5E42\u7B49\u8FD4\u56DE\u539F\u884C\u3002
      CREATE UNIQUE INDEX IF NOT EXISTS kfb_idempotency ON knowledge_feedback(
        org_id,region,plugin_id,knowledge_id,revision,kind,COALESCE(run_id,''),recorded_by);
      CREATE INDEX IF NOT EXISTS kfb_target ON knowledge_feedback(knowledge_id,revision,kind);
      -- \u5B66\u4E60\u8FD0\u884C\u65F6\u5F00\u5173\uFF08\u9ED8\u8BA4\u5F00\u542F\uFF1B\u884C\u4E0D\u5B58\u5728=ENABLED\uFF09\u3002\u505C\u7528\u53EA\u5173\u5B66\u4E60\u5199\u5165\uFF0C\u4E0D\u963B\u65AD\u68C0\u7D22/\u9A8C\u8BC1/\u6D88\u8D39\u3002
      CREATE TABLE IF NOT EXISTS knowledge_runtime_flags(
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL CHECK(value IN ('ENABLED','DISABLED')),
        code TEXT,
        updated_by TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS knowledge_runtime_flag_events(
        sequence INTEGER PRIMARY KEY,
        key TEXT NOT NULL,
        value TEXT NOT NULL,
        code TEXT,
        actor TEXT NOT NULL,
        created_at TEXT NOT NULL
      ) STRICT;
      -- L01-B/C \u6536\u53E3\uFF1A\u518D\u9A8C\u8BC1\u8BF7\u6C42\uFF08\u6CBB\u7406\u52A8\u4F5C\uFF0C\u9644\u7740\u5230\u5177\u4F53\u4FEE\u8BA2\uFF1B\u65B0\u4FEE\u8BA2\u6FC0\u6D3B\u65F6\u65E7\u8BF7\u6C42\u81EA\u52A8\u5173\u95ED\uFF09\u3002
      CREATE TABLE IF NOT EXISTS knowledge_revalidation_requests(
        request_id TEXT PRIMARY KEY,
        org_id TEXT NOT NULL DEFAULT '',
        region TEXT NOT NULL DEFAULT '',
        plugin_id TEXT NOT NULL,
        knowledge_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        reason_code TEXT NOT NULL CHECK(reason_code IN ('INCORRECT','MISAPPLIED','OUTDATED','SCOPE_MISMATCH','OTHER')),
        note TEXT,
        requested_by TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('OPEN','DONE')),
        created_at TEXT NOT NULL,
        closed_at TEXT
      ) STRICT;
      CREATE INDEX IF NOT EXISTS krr_target ON knowledge_revalidation_requests(knowledge_id,revision,state);
      -- \u8FD0\u884C\u2192\u77E5\u8BC6\u7248\u672C\u7684\u805A\u5408\u4F7F\u7528\u8D26\uFF08\u53EA\u6709 runId/\u76EE\u6807/\u7ED3\u5C40\u679A\u4E3E\uFF1B\u65E0\u4E1A\u52A1\u5185\u5BB9\u3001\u65E0\u9879\u76EE\u6807\u8BC6\uFF09\u3002
      -- \u63A7\u5236\u9762\u5728 Run \u7EC8\u6001\u65F6\u63A8\u9001\uFF0C\u8BC4\u4F30\u62A5\u544A\u636E\u6B64\u8BA1\u7B97\u5931\u8D25\u7387\uFF0C\u4E0D\u518D\u8C0E\u79F0\u9700\u8981\u201C\u672A\u8BFB\u7684\u5386\u53F2\u201D\u3002
      CREATE TABLE IF NOT EXISTS knowledge_run_usage(
        run_id TEXT NOT NULL,
        knowledge_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        outcome TEXT NOT NULL CHECK(outcome IN ('SUCCEEDED','FAILED','CANCELLED','UNKNOWN')),
        recorded_at TEXT NOT NULL,
        PRIMARY KEY(run_id,knowledge_id,revision)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS kru_target ON knowledge_run_usage(knowledge_id,revision);
      -- KT-3\uFF1A\u89C4\u5219\u7EA7\u91C7\u7528\u8D26\uFF08\u5BF9\u8D26\u56DB\u5143\u7EC4\u7684\u843D\u8D26\u9762\uFF09\u3002\u4EC5\u6807\u8BC6 + \u6458\u8981\uFF1A\u89C4\u5219 id\u3001\u77E5\u8BC6\u76EE\u6807\u4E0E\u5185\u5BB9\u6458\u8981\u3001
      -- \u4EA7\u7269 sha256/page/rowKey\u3001\u77E9\u9635\u6458\u8981\u3002\u4E0D\u5B58\u89C4\u5219\u6B63\u6587\u3001\u4E0D\u5B58\u4EA7\u7269\u5185\u5BB9\u3001\u4E0D\u505A\u6A21\u578B\u81EA\u62A5\u5165\u53E3\u3002
      CREATE TABLE IF NOT EXISTS knowledge_run_rule_usage(
        run_id TEXT NOT NULL,
        rule_id TEXT NOT NULL,
        matrix_digest TEXT NOT NULL,
        artifact_sha256 TEXT,
        page TEXT,
        row_key TEXT,
        knowledge_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        content_digest TEXT NOT NULL,
        recorded_at TEXT NOT NULL,
        PRIMARY KEY(run_id,rule_id,knowledge_id,revision)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS krru_target ON knowledge_run_rule_usage(knowledge_id,revision);
      CREATE INDEX IF NOT EXISTS krru_run ON knowledge_run_rule_usage(run_id);`);
      const withdrawalColumns = new Set(
        this.db.prepare("PRAGMA table_info(knowledge_release_withdrawals)").all().map((row) => row.name)
      );
      if (!withdrawalColumns.has("code")) this.db.exec("ALTER TABLE knowledge_release_withdrawals ADD COLUMN code TEXT");
      const ftsExisted = this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='knowledge_fts'").get() !== void 0;
      let fts = true;
      try {
        this.db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_fts USING fts5(
          id UNINDEXED,revision UNINDEXED,text,tokenize = 'trigram')`);
      } catch {
        fts = false;
      }
      this.ftsEnabled = fts;
      let chunksFts = true;
      try {
        this.db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_chunks_fts USING fts5(text, tokenize = 'trigram')`);
      } catch {
        chunksFts = false;
      }
      this.chunksFtsEnabled = chunksFts;
      const tagsExisted = this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='knowledge_tags'").get() !== void 0;
      if (fts && !ftsExisted || !tagsExisted) {
        const rows = this.db.prepare("SELECT id,revision,body FROM knowledge_revisions").all();
        const insertFts = this.db.prepare("INSERT INTO knowledge_fts(id,revision,text) VALUES(?,?,?)");
        const tagStmt = this.db.prepare("INSERT OR IGNORE INTO knowledge_tags(id,revision,facet,value) VALUES(?,?,?,?)");
        const insertTag = (id, revision, facet, value) => tagStmt.run(id, revision, facet, value);
        for (const row of rows) {
          const body = normalizeDraft(JSON.parse(String(row.body)));
          if (fts && !ftsExisted) insertFts.run(row.id, Number(row.revision), searchText(body));
          if (!tagsExisted) insertTags(insertTag, row.id, Number(row.revision), body);
        }
      }
      this.db.exec(`PRAGMA application_id=${APPLICATION_ID}; PRAGMA user_version=${SCHEMA_VERSION}; COMMIT;`);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }
  close() {
    if (!this.closed) {
      this.db.close();
      this.closed = true;
    }
  }
  /** 库文件路径：快照公式共用（service.createSnapshot 委托 snapshot-readonly.readSnapshot 保证逐字节一致）。 */
  get path() {
    return this.dbPath;
  }
  /** 事务（可重入）：外层 BEGIN IMMEDIATE，内层 SAVEPOINT——嵌套失败只回滚到保存点，外层仍可选择继续或整体回滚。
   *  （ADR-0005 D3：候选落库与个案推进 PROPOSED 必须同事务，而 learningCaseUpdateStatus 自带事务。） */
  txDepth = 0;
  transaction(action) {
    if (this.txDepth > 0) {
      this.db.exec("SAVEPOINT nested");
      try {
        const r = action();
        this.db.exec("RELEASE nested");
        return r;
      } catch (error) {
        this.db.exec("ROLLBACK TO nested");
        throw error;
      }
    }
    this.db.exec("BEGIN IMMEDIATE");
    this.txDepth++;
    try {
      const r = action();
      this.db.exec("COMMIT");
      return r;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    } finally {
      this.txDepth--;
    }
  }
  event(id, revision, operation, details) {
    this.db.prepare("INSERT INTO knowledge_events(id,revision,operation,details,created_at) VALUES(?,?,?,?,?)").run(id, revision, operation, canonical(details), (/* @__PURE__ */ new Date()).toISOString());
  }
  decode(row) {
    const body = normalizeDraft(JSON.parse(String(row.body)));
    if (digest(body) !== row.digest || body.knowledgeId !== row.id || body.scope !== row.scope || (body.pluginId ?? null) !== row.plugin_id || (body.projectId ?? null) !== row.project_id || (body.orgId ?? null) !== (row.org_id ?? null) || (body.region ?? null) !== (row.region ?? null))
      throw new Error("KNOWLEDGE_RECORD_CHANGED");
    return {
      ...body,
      revision: Number(row.revision),
      contentDigest: String(row.digest),
      state: String(row.state),
      createdAt: String(row.created_at)
    };
  }
  get(id, revision) {
    const row = revision === void 0 ? this.db.prepare("SELECT * FROM knowledge_revisions WHERE id=? ORDER BY revision DESC LIMIT 1").get(id) : this.db.prepare("SELECT * FROM knowledge_revisions WHERE id=? AND revision=?").get(id, revision);
    return row ? this.decode(row) : void 0;
  }
  /** Scope filtering occurs in SQL before bodies are loaded or text searched. */
  scoped(pluginId, projectId, tenant) {
    const orgClause = tenant?.orgId !== void 0 ? "AND (r.org_id=? OR r.org_id IS NULL)" : "";
    const regionClause = tenant?.region !== void 0 ? "AND (r.region=? OR r.region IS NULL)" : "";
    const args = [pluginId, pluginId, projectId ?? ""];
    if (tenant?.orgId !== void 0) args.push(tenant.orgId);
    if (tenant?.region !== void 0) args.push(tenant.region);
    return this.db.prepare(
      `SELECT r.* FROM knowledge_revisions r WHERE (r.scope='shared' OR
      (r.plugin_id=? AND r.scope='plugin') OR (r.plugin_id=? AND r.project_id=? AND r.scope='project'))
      ${orgClause} ${regionClause} ORDER BY r.id,r.revision DESC`
    ).all(...args).map((row) => this.decode(row));
  }
  /**
   * 全文检索：匹配、作用域、状态、标签过滤、按 id 取最新命中修订、排序（作用域级别 → bm25 → id）
   * 与分页全部在 SQL 内完成；只解码当前页正文。命中语义 = trigram 短语包含于记录字段值
   * （searchText 覆盖全部字段值，不含 JSON 结构记号）；降级路径保持 v1 的 canonical 子串语义。
   */
  ftsPage(match, states, pluginId, projectId, facets, offset, limit, tenant) {
    if (!this.ftsEnabled) return { items: [], total: 0, refs: [] };
    const stateList = [...new Set(states)];
    const args = [match, ...stateList, pluginId, pluginId, projectId ?? ""];
    const tenantClause = (tenant?.orgId !== void 0 ? " AND (r.org_id=? OR r.org_id IS NULL)" : "") + (tenant?.region !== void 0 ? " AND (r.region=? OR r.region IS NULL)" : "");
    if (tenant?.orgId !== void 0) args.push(tenant.orgId);
    if (tenant?.region !== void 0) args.push(tenant.region);
    const statePlaceholders = stateList.map(() => "?").join(",");
    const facetClauses = [];
    for (const facet of TAG_FACETS) {
      const values = facets[facet];
      if (!values?.length) continue;
      const inList = values.map(() => "?").join(",");
      facetClauses.push(
        `AND (NOT EXISTS(SELECT 1 FROM knowledge_tags t WHERE t.id=f.id AND t.revision=f.revision AND t.facet='${facet}')
          OR EXISTS(SELECT 1 FROM knowledge_tags t WHERE t.id=f.id AND t.revision=f.revision AND t.facet='${facet}' AND t.value IN (${inList})))`
      );
      args.push(...values);
    }
    const cte = `WITH matched AS (
        SELECT f.id AS id, f.revision AS revision, bm25(knowledge_fts) AS rank
        FROM knowledge_fts f JOIN knowledge_revisions r ON r.id=f.id AND r.revision=f.revision
        WHERE knowledge_fts MATCH ? AND r.state IN (${statePlaceholders}) AND (
          r.scope='shared' OR (r.plugin_id=? AND r.scope='plugin')
          OR (r.plugin_id=? AND r.project_id=? AND r.scope='project'))${tenantClause}
        ${facetClauses.join("\n")}
      ),
      newest AS (SELECT id, MAX(revision) AS revision FROM matched GROUP BY id)`;
    const order = `ORDER BY CASE r.scope WHEN 'project' THEN 0 WHEN 'plugin' THEN 1 ELSE 2 END, x.rank, r.id`;
    const refRows = this.db.prepare(
      `${cte}
        SELECT r.id AS id, r.revision AS revision, r.digest AS digest, r.state AS state
        FROM matched x JOIN newest n ON x.id=n.id AND x.revision=n.revision
        JOIN knowledge_revisions r ON r.id=x.id AND r.revision=n.revision
        ${order}`
    ).all(...args);
    const refs = refRows.map((row) => ({
      id: String(row.id),
      revision: Number(row.revision),
      digest: String(row.digest),
      state: String(row.state)
    }));
    const items = refs.slice(offset, offset + limit).map((ref) => this.get(ref.id, ref.revision)).filter((record) => record !== void 0);
    return { items, total: refs.length, refs };
  }
  /** 文档语料：按文档整体替换分片（幂等重导）。FTS rowid 与 chunk_id 对齐。 */
  replaceDocChunks(docPath, docDigest, chunks) {
    return this.transaction(() => {
      this.db.prepare(
        "DELETE FROM knowledge_chunks_fts WHERE rowid IN (SELECT chunk_id FROM knowledge_chunks WHERE doc_path=?)"
      ).run(docPath);
      this.db.prepare("DELETE FROM knowledge_chunks WHERE doc_path=?").run(docPath);
      const insertChunk = this.db.prepare(
        "INSERT INTO knowledge_chunks(chunk_id,doc_path,doc_digest,line_start,line_end,heading,heading_path,body,locale,indexed_at) VALUES(?,?,?,?,?,?,?,?,?,?)"
      );
      const insertFts = this.db.prepare("INSERT INTO knowledge_chunks_fts(rowid,text) VALUES(?,?)");
      let chunkId = 1 + Number(
        this.db.prepare("SELECT COALESCE(MAX(chunk_id),0) AS max FROM knowledge_chunks").get().max
      );
      const indexedAt = (/* @__PURE__ */ new Date()).toISOString();
      for (const chunk of chunks) {
        insertChunk.run(
          chunkId,
          docPath,
          docDigest,
          chunk.lineStart,
          chunk.lineEnd,
          chunk.heading,
          chunk.headingPath.join(" / "),
          chunk.body,
          chunk.locale,
          indexedAt
        );
        if (this.chunksFtsEnabled)
          insertFts.run(chunkId, `${chunk.heading}
${chunk.body}`.normalize("NFKC").toLocaleLowerCase());
        chunkId++;
      }
      return { docPath, docDigest, chunks: chunks.length };
    });
  }
  /** 语料当前状态：每文档 digest 与分片数（重导前比对，避免无谓重写）。 */
  corpusDocState(docPath) {
    const row = this.db.prepare("SELECT doc_digest, COUNT(*) AS chunks FROM knowledge_chunks WHERE doc_path=? GROUP BY doc_digest").get(docPath);
    return row ? { docDigest: String(row.doc_digest), chunks: Number(row.chunks) } : void 0;
  }
  /** 语料检索：bm25 排序，引用（doc_path/行号/标题路径/digest）随行返回。 */
  searchChunksFts(match, offset, limit, docPrefixes) {
    if (!this.chunksFtsEnabled) return { items: [], total: 0 };
    const prefix = prefixClause(docPrefixes);
    const rows = this.db.prepare(
      `SELECT c.*, f.rank AS fts_rank FROM knowledge_chunks_fts f
        JOIN knowledge_chunks c ON c.chunk_id = f.rowid
        WHERE knowledge_chunks_fts MATCH ?${prefix.clause}
        ORDER BY f.rank, c.doc_path, c.line_start LIMIT ? OFFSET ?`
    ).all(match, ...prefix.args, limit, offset);
    const total = Number(
      this.db.prepare(
        `SELECT COUNT(*) AS total FROM knowledge_chunks_fts f
            JOIN knowledge_chunks c ON c.chunk_id = f.rowid WHERE knowledge_chunks_fts MATCH ?${prefix.clause}`
      ).get(match, ...prefix.args).total
    );
    return { items: rows, total };
  }
  /** 短词降级：SQL LIKE 扫描语料正文（不折叠 NFKC，语义弱于 FTS 路径，searchMode 如实区分）。多词按 AND 组合。 */
  searchChunksLike(terms, offset, limit, docPrefixes) {
    if (!terms.length) return { items: [], total: 0 };
    const clauses = terms.map(() => `lower(body) LIKE ? ESCAPE '\\'`);
    const args = terms.map((term) => `%${term.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`);
    const prefix = prefixClause(docPrefixes);
    const where = `WHERE ${clauses.join(" AND ")}${prefix.clause}`;
    const all = [...args, ...prefix.args];
    const rows = this.db.prepare(`SELECT * FROM knowledge_chunks ${where} ORDER BY doc_path, line_start LIMIT ? OFFSET ?`).all(...all, limit, offset);
    const total = Number(
      this.db.prepare(`SELECT COUNT(*) AS total FROM knowledge_chunks ${where}`).get(...all).total
    );
    return { items: rows, total };
  }
  insert(value, expectedRevision) {
    const body = normalizeDraft(value), previous = this.get(body.knowledgeId);
    if ((previous?.revision ?? 0) !== expectedRevision) throw new Error("KNOWLEDGE_REVISION_STALE");
    if (previous && (previous.scope !== body.scope || previous.pluginId !== body.pluginId || previous.projectId !== body.projectId || previous.orgId !== body.orgId || previous.region !== body.region))
      throw new Error("KNOWLEDGE_PROMOTION_REQUIRES_NEW_ID");
    const hash = digest(body);
    if (previous?.contentDigest === hash) return previous;
    const revision = expectedRevision + 1, createdAt = (/* @__PURE__ */ new Date()).toISOString();
    this.db.prepare(
      "INSERT INTO knowledge_revisions(id,revision,digest,state,scope,plugin_id,project_id,body,created_at,org_id,region) VALUES(?,?,?,'CANDIDATE',?,?,?,?,?,?,?)"
    ).run(
      body.knowledgeId,
      revision,
      hash,
      body.scope,
      body.pluginId ?? null,
      body.projectId ?? null,
      canonical(body),
      createdAt,
      body.orgId ?? null,
      body.region ?? null
    );
    if (this.ftsEnabled)
      this.db.prepare("INSERT INTO knowledge_fts(id,revision,text) VALUES(?,?,?)").run(body.knowledgeId, revision, searchText(body));
    const tagStmt = this.db.prepare("INSERT OR IGNORE INTO knowledge_tags(id,revision,facet,value) VALUES(?,?,?,?)");
    insertTags((id, revision2, facet, value2) => tagStmt.run(id, revision2, facet, value2), body.knowledgeId, revision, body);
    this.event(body.knowledgeId, revision, "CANDIDATE_CAPTURED", { contentDigest: hash });
    return { ...body, revision, contentDigest: hash, state: "CANDIDATE", createdAt };
  }
  setState(id, revision, state, details) {
    const record = this.get(id, revision);
    if (!record) throw new Error("KNOWLEDGE_NOT_FOUND");
    this.db.prepare("UPDATE knowledge_revisions SET state=? WHERE id=? AND revision=?").run(state, id, revision);
    this.event(id, revision, state, details);
  }
  supersedeActive(id, exceptRevision) {
    for (const row of this.db.prepare("SELECT revision FROM knowledge_revisions WHERE id=? AND state='ACTIVE' AND revision!=?").all(id, exceptRevision)) {
      this.setState(id, Number(row.revision), "SUPERSEDED", { replacement: exceptRevision });
    }
    this.db.prepare("UPDATE knowledge_revalidation_requests SET state='DONE', closed_at=? WHERE knowledge_id=? AND state='OPEN' AND revision<?").run((/* @__PURE__ */ new Date()).toISOString(), id, exceptRevision);
  }
  validation(id, record, body) {
    this.db.prepare("INSERT INTO knowledge_validations(id,knowledge_id,revision,candidate_digest,body) VALUES(?,?,?,?,?)").run(id, record.knowledgeId, record.revision, record.contentDigest, canonical(body));
  }
  countEvents(id) {
    const row = this.db.prepare("SELECT COUNT(*) AS total FROM knowledge_events WHERE id=?").get(id);
    return Number(row?.total ?? 0);
  }
  /** Newest-first event feed for one knowledge id; the caller owns visibility checks. */
  recentEvents(id, offset, limit) {
    return this.db.prepare("SELECT * FROM knowledge_events WHERE id=? ORDER BY sequence DESC LIMIT ? OFFSET ?").all(id, limit, offset).map((row) => ({
      sequence: Number(row.sequence),
      id: String(row.id),
      revision: Number(row.revision),
      operation: String(row.operation),
      details: JSON.parse(String(row.details)),
      createdAt: String(row.created_at)
    }));
  }
  /** L01-B/C：反馈账本幂等写入；重复 (tenant,plugin,目标,kind,run) 返回原行，不追加第二条事实。 */
  feedbackInsert(value) {
    const result = this.db.prepare(
      "INSERT OR IGNORE INTO knowledge_feedback(feedback_id,org_id,region,plugin_id,knowledge_id,revision,kind,run_id,correction_code,recorded_by,recorded_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)"
    ).run(
      value.feedbackId,
      value.orgId,
      value.region,
      value.pluginId,
      value.knowledgeId,
      value.revision,
      value.kind,
      value.runId ?? null,
      value.correctionCode ?? null,
      value.recordedBy,
      value.recordedAt
    );
    if (Number(result.changes) === 1) return { record: value, duplicate: false };
    const row = this.db.prepare(
      "SELECT * FROM knowledge_feedback WHERE org_id=? AND region=? AND plugin_id=? AND knowledge_id=? AND revision=? AND kind=? AND COALESCE(run_id,'')=? AND recorded_by=?"
    ).get(
      value.orgId,
      value.region,
      value.pluginId,
      value.knowledgeId,
      value.revision,
      value.kind,
      value.runId ?? "",
      value.recordedBy
    );
    if (!row) throw new Error("KNOWLEDGE_FEEDBACK_CONFLICT");
    return { record: decodeFeedback(row), duplicate: true };
  }
  /** Newest-first feedback feed; callers own visibility checks. */
  feedbackList(knowledgeId, options = {}) {
    const { revision, offset = 0, limit = 50 } = options;
    const total = Number(
      (revision === void 0 ? this.db.prepare("SELECT COUNT(*) AS total FROM knowledge_feedback WHERE knowledge_id=?").get(knowledgeId) : this.db.prepare("SELECT COUNT(*) AS total FROM knowledge_feedback WHERE knowledge_id=? AND revision=?").get(knowledgeId, revision))?.total ?? 0
    );
    const rows = revision === void 0 ? this.db.prepare("SELECT * FROM knowledge_feedback WHERE knowledge_id=? ORDER BY recorded_at DESC, feedback_id DESC LIMIT ? OFFSET ?").all(knowledgeId, limit, offset) : this.db.prepare("SELECT * FROM knowledge_feedback WHERE knowledge_id=? AND revision=? ORDER BY recorded_at DESC, feedback_id DESC LIMIT ? OFFSET ?").all(knowledgeId, revision, limit, offset);
    return { items: rows.map((row) => decodeFeedback(row)), total };
  }
  feedbackCounts(knowledgeId, revision) {
    const counts = { RETRIEVED: 0, USED: 0, VALIDATED: 0, CORRECTED: 0 };
    for (const row of this.db.prepare("SELECT kind, COUNT(*) AS total FROM knowledge_feedback WHERE knowledge_id=? AND revision=? GROUP BY kind").all(knowledgeId, revision)) {
      const kind = String(row.kind);
      if (kind in counts) counts[kind] = Number(row.total);
    }
    return counts;
  }
  flags(key) {
    const row = this.db.prepare("SELECT * FROM knowledge_runtime_flags WHERE key=?").get(key);
    return row ? {
      value: String(row.value),
      ...row.code !== null ? { code: String(row.code) } : {},
      updatedBy: String(row.updated_by),
      updatedAt: String(row.updated_at)
    } : void 0;
  }
  flagSet(key, value, actor, at, code) {
    this.db.prepare(
      "INSERT INTO knowledge_runtime_flags(key,value,code,updated_by,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,code=excluded.code,updated_by=excluded.updated_by,updated_at=excluded.updated_at"
    ).run(key, value, code ?? null, actor, at);
    this.db.prepare("INSERT INTO knowledge_runtime_flag_events(key,value,code,actor,created_at) VALUES(?,?,?,?,?)").run(key, value, code ?? null, actor, at);
  }
  flagEvents(key, limit = 50) {
    return this.db.prepare("SELECT * FROM knowledge_runtime_flag_events WHERE key=? ORDER BY sequence DESC LIMIT ?").all(key, limit).map((row) => ({
      value: String(row.value),
      ...row.code !== null ? { code: String(row.code) } : {},
      actor: String(row.actor),
      createdAt: String(row.created_at)
    }));
  }
  // ── L01-B/C 收口：再验证请求 + 运行使用聚合 ──────────────────────────────
  revalidationInsert(value) {
    const existing = this.db.prepare("SELECT * FROM knowledge_revalidation_requests WHERE knowledge_id=? AND revision=? AND state='OPEN'").get(value.knowledgeId, value.revision);
    if (existing) return { record: decodeRevalidation(existing), duplicate: true };
    this.db.prepare("INSERT INTO knowledge_revalidation_requests(request_id,org_id,region,plugin_id,knowledge_id,revision,reason_code,note,requested_by,state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)").run(
      value.requestId,
      value.orgId,
      value.region,
      value.pluginId,
      value.knowledgeId,
      value.revision,
      value.reasonCode,
      value.note ?? null,
      value.requestedBy,
      value.state,
      value.createdAt
    );
    return { record: value, duplicate: false };
  }
  revalidationList(knowledgeId, state, limit = 100) {
    const clauses = [];
    const args = [];
    if (knowledgeId !== void 0) {
      clauses.push("knowledge_id=?");
      args.push(knowledgeId);
    }
    if (state !== void 0) {
      clauses.push("state=?");
      args.push(state);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db.prepare(`SELECT * FROM knowledge_revalidation_requests ${where} ORDER BY created_at DESC, request_id DESC LIMIT ?`).all(...args, limit);
    return rows.map(decodeRevalidation);
  }
  /** 'id@rev' keys among the given targets that still have an OPEN request. */
  revalidationOpenTargets(keys) {
    const open = /* @__PURE__ */ new Set();
    const stmt = this.db.prepare("SELECT 1 FROM knowledge_revalidation_requests WHERE knowledge_id=? AND revision=? AND state='OPEN'");
    for (const key of keys) {
      if (stmt.get(key.knowledgeId, key.revision)) open.add(`${key.knowledgeId}@${key.revision}`);
    }
    return open;
  }
  revalidationClose(requestId, at) {
    const result = this.db.prepare("UPDATE knowledge_revalidation_requests SET state='DONE', closed_at=? WHERE request_id=? AND state='OPEN'").run(at, requestId);
    if (Number(result.changes) !== 1) throw new Error("KNOWLEDGE_REVALIDATION_NOT_OPEN");
  }
  runUsageUpsert(rows) {
    const stmt = this.db.prepare(
      "INSERT INTO knowledge_run_usage(run_id,knowledge_id,revision,outcome,recorded_at) VALUES(?,?,?,?,?) ON CONFLICT(run_id,knowledge_id,revision) DO UPDATE SET outcome=excluded.outcome, recorded_at=excluded.recorded_at"
    );
    for (const row of rows) {
      stmt.run(row.runId, row.knowledgeId, row.revision, row.outcome, row.recordedAt);
    }
  }
  runUsageFor(knowledgeId, revision) {
    const counts = { runs: 0, succeeded: 0, failed: 0, cancelled: 0, unknown: 0 };
    for (const item of this.db.prepare("SELECT outcome, COUNT(*) AS total FROM knowledge_run_usage WHERE knowledge_id=? AND revision=? GROUP BY outcome").all(knowledgeId, revision)) {
      counts.runs += Number(item.total);
      if (item.outcome === "SUCCEEDED") counts.succeeded = Number(item.total);
      else if (item.outcome === "FAILED") counts.failed = Number(item.total);
      else if (item.outcome === "CANCELLED") counts.cancelled = Number(item.total);
      else if (item.outcome === "UNKNOWN") counts.unknown = Number(item.total);
    }
    counts.failureRate = counts.runs > 0 ? counts.failed / counts.runs : null;
    return counts;
  }
  /** KT-3：规则级采用账写入（幂等：同一 run×rule×目标 重复写只更新矩阵/产物 locator 与时刻）。 */
  runRuleUsageUpsert(rows) {
    const stmt = this.db.prepare(
      "INSERT INTO knowledge_run_rule_usage(run_id,rule_id,matrix_digest,artifact_sha256,page,row_key,knowledge_id,revision,content_digest,recorded_at) VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(run_id,rule_id,knowledge_id,revision) DO UPDATE SET matrix_digest=excluded.matrix_digest, artifact_sha256=excluded.artifact_sha256, page=excluded.page, row_key=excluded.row_key, content_digest=excluded.content_digest, recorded_at=excluded.recorded_at"
    );
    for (const row of rows) {
      stmt.run(
        row.runId,
        row.ruleId,
        row.matrixDigest,
        row.artifactSha256,
        row.page,
        row.rowKey,
        row.knowledgeId,
        row.revision,
        row.contentDigest,
        row.recordedAt
      );
    }
  }
  /** KT-3：某 Run 的规则级采用账（评审者从规则行回查"用了哪版知识、落在哪个文件哪一格"）。 */
  runRuleUsageFor(runId) {
    return this.db.prepare(
      "SELECT run_id,rule_id,matrix_digest,artifact_sha256,page,row_key,knowledge_id,revision,content_digest,recorded_at FROM knowledge_run_rule_usage WHERE run_id=? ORDER BY rule_id,knowledge_id,revision"
    ).all(runId).map((row) => ({
      runId: String(row.run_id),
      ruleId: String(row.rule_id),
      matrixDigest: String(row.matrix_digest),
      artifactSha256: row.artifact_sha256 === null ? null : String(row.artifact_sha256),
      page: row.page === null ? null : String(row.page),
      rowKey: row.row_key === null ? null : String(row.row_key),
      knowledgeId: String(row.knowledge_id),
      revision: Number(row.revision),
      contentDigest: String(row.content_digest),
      recordedAt: String(row.recorded_at)
    }));
  }
  /** Applied receipts for one target; VALIDATED feedback derives from an ACTIVATED row here. */
  receiptsFor(knowledgeId, revision) {
    const rows = revision === void 0 ? this.db.prepare("SELECT * FROM knowledge_receipts WHERE knowledge_id=? ORDER BY applied_at").all(knowledgeId) : this.db.prepare("SELECT * FROM knowledge_receipts WHERE knowledge_id=? AND revision=? ORDER BY applied_at").all(knowledgeId, revision);
    return rows.map((row) => decodeReceipt(row));
  }
  seedImport(pluginId, version, hash) {
    const row = this.db.prepare("SELECT digest FROM knowledge_seed_imports WHERE plugin_id=? AND package_version=?").get(pluginId, version);
    if (row) {
      if (row.digest !== hash) throw new Error("KNOWLEDGE_SEED_VERSION_CHANGED");
      return "existing";
    }
    this.db.prepare("INSERT INTO knowledge_seed_imports(plugin_id,package_version,digest) VALUES(?,?,?)").run(pluginId, version, hash);
    return "new";
  }
  seedState(pluginId, knowledgeId) {
    const row = this.db.prepare("SELECT digest,package_version FROM knowledge_seed_states WHERE plugin_id=? AND knowledge_id=?").get(pluginId, knowledgeId);
    return row ? { digest: String(row.digest), packageVersion: String(row.packageVersion) } : void 0;
  }
  setSeedState(pluginId, knowledgeId, digest2, packageVersion) {
    this.db.prepare(
      "INSERT INTO knowledge_seed_states(plugin_id,knowledge_id,digest,package_version) VALUES(?,?,?,?) ON CONFLICT(plugin_id,knowledge_id) DO UPDATE SET digest=excluded.digest,package_version=excluded.package_version"
    ).run(pluginId, knowledgeId, digest2, packageVersion);
  }
  saveSnapshot(id, body) {
    const json = canonical(body), previous = this.db.prepare("SELECT body FROM knowledge_snapshots WHERE id=?").get(id);
    if (previous && previous.body !== json) throw new Error("KNOWLEDGE_SNAPSHOT_IMMUTABLE");
    if (!previous) this.db.prepare("INSERT INTO knowledge_snapshots(id,body) VALUES(?,?)").run(id, json);
  }
  /** Optional lookup distinguishes absence from storage/JSON failures. */
  optionalSnapshot(id) {
    const row = this.db.prepare("SELECT body FROM knowledge_snapshots WHERE id=?").get(id);
    return row ? JSON.parse(String(row.body)) : void 0;
  }
  /** Called under BEGIN IMMEDIATE; persisted epochs remain unique across instances/restarts. */
  nextBindingEpoch(releaseVersion) {
    const row = this.db.prepare(
      "SELECT MAX(json_extract(body, '$.bindingEpoch')) AS epoch FROM knowledge_snapshots WHERE id LIKE 'binding:%'"
    ).get();
    const epoch = Math.max(Number(row?.epoch ?? 0) + 1, releaseVersion * 1e5 + 1);
    if (!Number.isSafeInteger(epoch)) throw new Error("KNOWLEDGE_BIND_REQUEST_INVALID");
    return epoch;
  }
  snapshot(id) {
    const row = this.db.prepare("SELECT body FROM knowledge_snapshots WHERE id=?").get(id);
    if (!row) throw new Error("KNOWLEDGE_SNAPSHOT_NOT_FOUND");
    return JSON.parse(String(row.body));
  }
  /** 事件投影台账：同一 (eventId, contributor, projectionVersion) 只产生一个结局。 */
  projection(key) {
    const row = this.db.prepare("SELECT * FROM knowledge_projections WHERE projection_key=?").get(key);
    return row ? decodeProjection(row) : void 0;
  }
  /** 按插件的投影台账（M2-02 智能体侧读取）：最近在前，可按结局过滤。 */
  projectionsFor(pluginId, limit, outcome) {
    const rows = outcome ? this.db.prepare("SELECT * FROM knowledge_projections WHERE plugin_id=? AND outcome=? ORDER BY created_at DESC, projection_key DESC LIMIT ?").all(pluginId, outcome, limit) : this.db.prepare("SELECT * FROM knowledge_projections WHERE plugin_id=? ORDER BY created_at DESC, projection_key DESC LIMIT ?").all(pluginId, limit);
    return rows.map((row) => decodeProjection(row));
  }
  recordProjection(value) {
    this.db.prepare(
      "INSERT INTO knowledge_projections(projection_key,plugin_id,event_id,contributor,projection_version,outcome,knowledge_id,detail,created_at,claimed_at,claimant) VALUES(?,?,?,?,?,?,?,?,?,?,?)"
    ).run(
      value.projectionKey,
      value.pluginId,
      value.eventId,
      value.contributor,
      value.projectionVersion,
      value.outcome,
      value.knowledgeId ?? null,
      canonical(value.detail),
      value.createdAt,
      value.claimedAt ?? null,
      value.claimant ?? null
    );
  }
  /** R5：认领一条待分析投影（幂等：已认领返回原认领，不覆盖）。 */
  claimProjection(projectionKey, claimant, claimedAt) {
    const row = this.db.prepare("SELECT claimant FROM knowledge_projections WHERE projection_key=?").get(projectionKey);
    if (!row) return false;
    if (row.claimant !== null && row.claimant !== void 0) return true;
    this.db.prepare("UPDATE knowledge_projections SET claimant=?, claimed_at=? WHERE projection_key=? AND claimant IS NULL").run(claimant, claimedAt, projectionKey);
    return true;
  }
  /** R5 指标：按插件聚合投影台账的投递/待分析/已认领/候选产出/明确不产出计数。 */
  projectionMetrics(pluginId) {
    const row = this.db.prepare(
      `SELECT
         COUNT(*) AS delivered,
         SUM(CASE WHEN outcome='PENDING_ANALYSIS' AND claimant IS NULL THEN 1 ELSE 0 END) AS pending_analysis,
         SUM(CASE WHEN claimant IS NOT NULL THEN 1 ELSE 0 END) AS claimed,
         SUM(CASE WHEN outcome='CANDIDATE' THEN 1 ELSE 0 END) AS candidate,
         SUM(CASE WHEN outcome='NO_REUSABLE_CONCLUSION' THEN 1 ELSE 0 END) AS no_reusable
       FROM knowledge_projections WHERE plugin_id=?`
    ).get(pluginId);
    return {
      delivered: Number(row.delivered ?? 0),
      pendingAnalysis: Number(row.pending_analysis ?? 0),
      claimed: Number(row.claimed ?? 0),
      candidate: Number(row.candidate ?? 0),
      noReusable: Number(row.no_reusable ?? 0)
    };
  }
  receiptByDigest(receipt) {
    const row = this.db.prepare("SELECT * FROM knowledge_receipts WHERE receipt_digest=?").get(receipt);
    return row ? decodeReceipt(row) : void 0;
  }
  receiptByRequest(requestId) {
    const row = this.db.prepare("SELECT * FROM knowledge_receipts WHERE request_id=?").get(requestId);
    return row ? decodeReceipt(row) : void 0;
  }
  recordReceipt(value) {
    this.db.prepare(
      "INSERT INTO knowledge_receipts(receipt_digest,request_id,plugin_id,knowledge_id,revision,executor_id,outcome,validation_scope,detail,applied_at) VALUES(?,?,?,?,?,?,?,?,?,?)"
    ).run(
      value.receiptDigest,
      value.requestId,
      value.pluginId,
      value.knowledgeId,
      value.revision,
      value.executorId,
      value.outcome,
      value.validationScope,
      canonical(value.detail),
      value.appliedAt
    );
  }
  /** V-01：请求签发记录（唯一写者是中心服务；body 为 canonical 的 ValidationRequestV2）。 */
  validationRequestInsert(value) {
    this.db.prepare(
      "INSERT INTO knowledge_validation_requests(request_id,idempotency_key,plugin_id,org_id,region,project_id,knowledge_id,revision,candidate_digest,validator_id,validator_version,validator_digest,case_set_digest,execution_epoch,issued_at,body) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)"
    ).run(
      value.requestId,
      value.idempotencyKey,
      value.pluginId,
      value.orgId,
      value.region,
      value.projectId ?? null,
      value.knowledgeId,
      value.revision,
      value.candidateDigest,
      value.validatorId,
      value.validatorVersion,
      value.validatorDigest,
      value.caseSetDigest,
      value.executionEpoch,
      value.issuedAt,
      canonical(value.body)
    );
  }
  validationRequest(requestId) {
    const row = this.db.prepare("SELECT * FROM knowledge_validation_requests WHERE request_id=?").get(requestId);
    return row ? decodeValidationRequest(row) : void 0;
  }
  validationRequestByKey(idempotencyKey) {
    const row = this.db.prepare("SELECT * FROM knowledge_validation_requests WHERE idempotency_key=?").get(idempotencyKey);
    return row ? decodeValidationRequest(row) : void 0;
  }
  /** 一次性回执权限：服务端签发、绑定请求与执行实例；consume 只成功一次（UPDATE ... WHERE consumed_by IS NULL）。 */
  receiptPermissionInsert(value) {
    this.db.prepare(
      "INSERT INTO knowledge_receipt_permissions(permission_id,request_id,issued_to,execution_epoch,nonce,issued_at,expires_at) VALUES(?,?,?,?,?,?,?)"
    ).run(value.permissionId, value.requestId, value.issuedTo, value.executionEpoch, value.nonce, value.issuedAt, value.expiresAt);
  }
  receiptPermission(permissionId) {
    const row = this.db.prepare("SELECT * FROM knowledge_receipt_permissions WHERE permission_id=?").get(permissionId);
    return row ? decodeReceiptPermission(row) : void 0;
  }
  receiptPermissionByRequest(requestId, executionEpoch) {
    const row = this.db.prepare("SELECT * FROM knowledge_receipt_permissions WHERE request_id=? AND execution_epoch=?").get(requestId, executionEpoch);
    return row ? decodeReceiptPermission(row) : void 0;
  }
  consumeReceiptPermission(permissionId, receiptDigestValue, at) {
    const result = this.db.prepare("UPDATE knowledge_receipt_permissions SET consumed_by=?,consumed_at=? WHERE permission_id=? AND consumed_by IS NULL").run(receiptDigestValue, at, permissionId);
    return Number(result.changes) === 1;
  }
  /** 结局投影：幂等键唯一，只追加不改写（D05 §3.4）。 */
  validationOutcomeAppend(value) {
    const result = this.db.prepare(
      "INSERT OR IGNORE INTO knowledge_validation_outcomes(idempotency_key,plugin_id,knowledge_id,revision,candidate_digest,kind,receipt_digest,reason,detail,recorded_at) VALUES(?,?,?,?,?,?,?,?,?,?)"
    ).run(
      value.idempotencyKey,
      value.pluginId,
      value.knowledgeId,
      value.revision,
      value.candidateDigest,
      value.kind,
      value.receiptDigest ?? null,
      value.reason ?? null,
      canonical(value.detail),
      value.recordedAt
    );
    return Number(result.changes) === 1;
  }
  validationOutcomes(knowledgeId, revision) {
    const rows = revision === void 0 ? this.db.prepare("SELECT * FROM knowledge_validation_outcomes WHERE knowledge_id=? ORDER BY sequence").all(knowledgeId) : this.db.prepare("SELECT * FROM knowledge_validation_outcomes WHERE knowledge_id=? AND revision=? ORDER BY sequence").all(knowledgeId, revision);
    return rows.map((row) => ({
      sequence: Number(row.sequence),
      idempotencyKey: String(row.idempotency_key),
      pluginId: String(row.plugin_id),
      knowledgeId: String(row.knowledge_id),
      revision: Number(row.revision),
      candidateDigest: String(row.candidate_digest),
      kind: String(row.kind),
      ...row.receipt_digest !== null ? { receiptDigest: String(row.receipt_digest) } : {},
      ...row.reason !== null ? { reason: String(row.reason) } : {},
      detail: JSON.parse(String(row.detail)),
      recordedAt: String(row.recorded_at)
    }));
  }
  /** 引用台账：同一 Run 对同一修订的引用幂等。 */
  recordCitation(value) {
    const result = this.db.prepare(
      "INSERT OR IGNORE INTO knowledge_citations(run_id,snapshot_digest,knowledge_id,revision,digest,cited_by,cited_at) VALUES(?,?,?,?,?,?,?)"
    ).run(value.runId, value.snapshotDigest, value.knowledgeId, value.revision, value.contentDigest, value.citedBy, value.citedAt);
    return Number(result.changes) ? "new" : "existing";
  }
  citationsForRun(runId) {
    return this.db.prepare("SELECT * FROM knowledge_citations WHERE run_id=? ORDER BY knowledge_id,revision").all(runId).map((row) => ({
      runId: String(row.run_id),
      snapshotDigest: String(row.snapshot_digest),
      knowledgeId: String(row.knowledge_id),
      revision: Number(row.revision),
      contentDigest: String(row.digest),
      citedBy: String(row.cited_by),
      citedAt: String(row.cited_at)
    }));
  }
  // ---------- L2 个人偏好：owner 由服务层从可信身份派生；唯一 (tenant, owner, plugin-or-global, key) ----------
  personalSetting(tenant, owner, pluginKey, key) {
    const row = this.db.prepare("SELECT * FROM personal_settings WHERE org_id=? AND region=? AND owner=? AND plugin_key=? AND key=?").get(tenant.orgId ?? "", tenant.region ?? "", owner, pluginKey, key);
    return row ? decodeSetting(row) : void 0;
  }
  /** 未删除（ACTIVE/PAUSED）的全部本人偏好；墓碑不出现。 */
  personalSettingsForOwner(tenant, owner) {
    return this.db.prepare(
      "SELECT * FROM personal_settings WHERE org_id=? AND region=? AND owner=? AND state!='DELETED' ORDER BY plugin_key,key"
    ).all(tenant.orgId ?? "", tenant.region ?? "", owner).map(decodeSetting);
  }
  /** 版本比较更新（§5）：同键不同 expectedRevision 拒绝，不用最后写入覆盖。
   *  墓碑上的重写是一次显式新选择，必须 expectedRevision=0 从修订 1 重新开始。 */
  personalSettingUpsert(input, expectedRevision) {
    return this.transaction(() => {
      const now = (/* @__PURE__ */ new Date()).toISOString();
      const existing = this.personalSetting(input, input.owner, input.pluginKey, input.key);
      if (existing) {
        if (existing.state === "DELETED") {
          if (expectedRevision !== 0) throw new Error("PREFERENCE_REVISION_STALE");
        } else if (existing.revision !== expectedRevision) throw new Error("PREFERENCE_REVISION_STALE");
        const revision = existing.state === "DELETED" ? 1 : existing.revision + 1;
        this.db.prepare(
          "UPDATE personal_settings SET revision=?, value_json=?, state='ACTIVE', updated_at=? WHERE org_id=? AND region=? AND owner=? AND plugin_key=? AND key=?"
        ).run(
          revision,
          canonical(input.value),
          now,
          input.orgId ?? "",
          input.region ?? "",
          input.owner,
          input.pluginKey,
          input.key
        );
        return {
          orgId: input.orgId ?? "",
          region: input.region ?? "",
          owner: input.owner,
          pluginKey: input.pluginKey,
          key: input.key,
          revision,
          value: input.value,
          state: "ACTIVE",
          updatedAt: now
        };
      }
      if (expectedRevision !== 0) throw new Error("PREFERENCE_REVISION_STALE");
      this.db.prepare(
        "INSERT INTO personal_settings(org_id,region,owner,plugin_key,key,revision,value_json,state,updated_at) VALUES(?,?,?,?,?,1,?,'ACTIVE',?)"
      ).run(input.orgId ?? "", input.region ?? "", input.owner, input.pluginKey, input.key, canonical(input.value), now);
      return {
        orgId: input.orgId ?? "",
        region: input.region ?? "",
        owner: input.owner,
        pluginKey: input.pluginKey,
        key: input.key,
        revision: 1,
        value: input.value,
        state: "ACTIVE",
        updatedAt: now
      };
    });
  }
  /** 暂停/恢复保留值与修订；删除写墓碑（state DELETED、值清空、修订+1）。重复同状态幂等返回原记录。 */
  personalSettingSetState(tenant, owner, pluginKey, key, state) {
    return this.transaction(() => {
      const existing = this.personalSetting(tenant, owner, pluginKey, key);
      if (!existing) throw new Error("PREFERENCE_NOT_FOUND");
      if (existing.state === state) return existing;
      const now = (/* @__PURE__ */ new Date()).toISOString();
      if (state === "DELETED") {
        this.db.prepare(
          "UPDATE personal_settings SET state='DELETED', value_json=NULL, revision=revision+1, updated_at=? WHERE org_id=? AND region=? AND owner=? AND plugin_key=? AND key=?"
        ).run(now, tenant.orgId ?? "", tenant.region ?? "", owner, pluginKey, key);
      } else {
        this.db.prepare(
          "UPDATE personal_settings SET state=?, updated_at=? WHERE org_id=? AND region=? AND owner=? AND plugin_key=? AND key=?"
        ).run(state, now, tenant.orgId ?? "", tenant.region ?? "", owner, pluginKey, key);
      }
      return this.personalSetting(tenant, owner, pluginKey, key);
    });
  }
  // ---------- L2 私人方法草稿：仅本人可见；不入检索面、不进快照 ----------
  personalDraftInsert(input) {
    const now = (/* @__PURE__ */ new Date()).toISOString();
    this.db.prepare(
      "INSERT INTO personal_drafts(draft_id,org_id,region,owner,plugin_id,revision,body,digest,state,created_at,updated_at) VALUES(?,?,?,?,?,1,?,?,'ACTIVE',?,?)"
    ).run(
      input.draftId,
      input.orgId ?? "",
      input.region ?? "",
      input.owner,
      input.pluginId ?? null,
      canonical({ title: input.title, body: input.body, ...input.pluginId !== void 0 ? { pluginId: input.pluginId } : {} }),
      input.digest,
      now,
      now
    );
    return this.personalDraftGet(input.draftId);
  }
  personalDraftGet(draftId) {
    const row = this.db.prepare("SELECT * FROM personal_drafts WHERE draft_id=?").get(draftId);
    return row ? decodeDraft(row) : void 0;
  }
  personalDraftsForOwner(tenant, owner) {
    return this.db.prepare(
      "SELECT * FROM personal_drafts WHERE org_id=? AND region=? AND owner=? AND state='ACTIVE' ORDER BY updated_at DESC,draft_id"
    ).all(tenant.orgId ?? "", tenant.region ?? "", owner).map(decodeDraft);
  }
  personalDraftUpdate(tenant, draftId, owner, expectedRevision, patch) {
    return this.transaction(() => {
      const existing = this.personalDraftGet(draftId);
      if (!existing || existing.owner !== owner || existing.state !== "ACTIVE" || existing.orgId !== (tenant.orgId ?? "") || existing.region !== (tenant.region ?? "")) throw new Error("PERSONAL_DRAFT_NOT_FOUND");
      if (existing.revision !== expectedRevision) throw new Error("PERSONAL_DRAFT_REVISION_STALE");
      const now = (/* @__PURE__ */ new Date()).toISOString();
      const body = canonical({
        title: patch.title,
        body: patch.body,
        ...existing.pluginId !== void 0 ? { pluginId: existing.pluginId } : {}
      });
      this.db.prepare("UPDATE personal_drafts SET revision=revision+1, body=?, digest=?, updated_at=? WHERE draft_id=?").run(body, patch.digest, now, draftId);
      return this.personalDraftGet(draftId);
    });
  }
  /** 删除=墓碑（state DELETED）；重复删除幂等。备份恢复先重放墓碑（T03）。 */
  personalDraftDelete(tenant, draftId, owner) {
    return this.transaction(() => {
      const existing = this.personalDraftGet(draftId);
      if (!existing || existing.owner !== owner || existing.orgId !== (tenant.orgId ?? "") || existing.region !== (tenant.region ?? "")) throw new Error("PERSONAL_DRAFT_NOT_FOUND");
      if (existing.state === "DELETED") return existing;
      this.db.prepare("UPDATE personal_drafts SET state='DELETED', updated_at=? WHERE draft_id=?").run((/* @__PURE__ */ new Date()).toISOString(), draftId);
      return this.personalDraftGet(draftId);
    });
  }
  // ---------- L3 学习个案：幂等键 (tenant, pluginId, eventId, hypothesisKey) ----------
  learningCaseInsert(record) {
    this.db.prepare(
      "INSERT INTO learning_cases(case_id,org_id,region,plugin_id,project_id,event_id,source_event,hypothesis_key,category,status,proposal,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)"
    ).run(
      record.caseId,
      record.orgId,
      record.region,
      record.pluginId,
      record.projectId ?? null,
      record.sourceEvent.eventId,
      canonical(record.sourceEvent),
      record.hypothesisKey,
      record.category ?? null,
      record.status,
      record.proposal ? canonical(record.proposal) : null,
      record.createdAt,
      record.updatedAt
    );
  }
  learningCaseByEventKey(tenant, pluginId, eventId, hypothesisKey) {
    const row = this.db.prepare("SELECT * FROM learning_cases WHERE org_id=? AND region=? AND plugin_id=? AND event_id=? AND hypothesis_key=?").get(tenant.orgId ?? "", tenant.region ?? "", pluginId, eventId, hypothesisKey);
    return row ? decodeCase(row) : void 0;
  }
  learningCaseGet(caseId) {
    const row = this.db.prepare("SELECT * FROM learning_cases WHERE case_id=?").get(caseId);
    return row ? decodeCase(row) : void 0;
  }
  learningCasesList(tenant, pluginId, options = {}) {
    const limit = Math.min(Math.max(Math.trunc(options.limit ?? 50), 1), 200);
    const rows = options.status ? this.db.prepare(
      "SELECT * FROM learning_cases WHERE org_id=? AND region=? AND plugin_id=? AND project_id IS ? AND status=? ORDER BY created_at DESC,case_id LIMIT ?"
    ).all(tenant.orgId ?? "", tenant.region ?? "", pluginId, tenant.projectId ?? null, options.status, limit) : this.db.prepare(
      "SELECT * FROM learning_cases WHERE org_id=? AND region=? AND plugin_id=? AND project_id IS ? ORDER BY created_at DESC,case_id LIMIT ?"
    ).all(tenant.orgId ?? "", tenant.region ?? "", pluginId, tenant.projectId ?? null, limit);
    return rows.map(decodeCase);
  }
  learningCaseUpdateStatus(caseId, status, proposal) {
    return this.transaction(() => {
      const existing = this.learningCaseGet(caseId);
      if (!existing) throw new Error("LEARNING_CASE_NOT_FOUND");
      this.db.prepare("UPDATE learning_cases SET status=?, proposal=?, updated_at=? WHERE case_id=?").run(status, proposal ? canonical(proposal) : existing.proposal ? canonical(existing.proposal) : null, (/* @__PURE__ */ new Date()).toISOString(), caseId);
      return this.learningCaseGet(caseId);
    });
  }
  // ---------- L3 提案幂等台账：同幂等键同内容返回原回执，不同内容冲突 ----------
  learningProposalGet(tenant, idempotencyKey) {
    const row = this.db.prepare("SELECT * FROM learning_proposals WHERE org_id=? AND region=? AND idempotency_key=?").get(tenant.orgId ?? "", tenant.region ?? "", idempotencyKey);
    if (!row) return void 0;
    return {
      caseId: String(row.case_id),
      knowledgeId: String(row.knowledge_id),
      revision: Number(row.revision),
      contentDigest: String(row.content_digest),
      draftDigest: String(row.draft_digest)
    };
  }
  learningProposalInsert(input) {
    this.db.prepare(
      "INSERT INTO learning_proposals(org_id,region,idempotency_key,case_id,knowledge_id,revision,content_digest,draft_digest,created_at) VALUES(?,?,?,?,?,?,?,?,?)"
    ).run(
      input.orgId ?? "",
      input.region ?? "",
      input.idempotencyKey,
      input.caseId,
      input.knowledgeId,
      input.revision,
      input.contentDigest,
      input.draftDigest,
      (/* @__PURE__ */ new Date()).toISOString()
    );
  }
  // ---------- L3 发布清单：不可变清单 + expectedVersion 指针 + 撤回台账 ----------
  releaseInsert(record) {
    this.db.prepare(
      "INSERT INTO knowledge_releases(release_id,plugin_id,org_id,region,audience,entries,manifest_digest,eval_report_ref,approver,prev_release_id,state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,'CURRENT',?)"
    ).run(
      record.releaseId,
      record.pluginId,
      record.orgId,
      record.region,
      record.audience,
      canonical(record.entries),
      record.manifestDigest,
      record.evalReportRef ?? null,
      record.approver,
      record.prevReleaseId ?? null,
      record.createdAt
    );
  }
  releaseGet(releaseId) {
    const row = this.db.prepare("SELECT * FROM knowledge_releases WHERE release_id=?").get(releaseId);
    return row ? decodeRelease(row) : void 0;
  }
  releasesList(tenant, pluginId, options = {}) {
    const limit = Math.min(Math.max(Math.trunc(options.limit ?? 50), 1), 200);
    const rows = options.state ? this.db.prepare(
      "SELECT * FROM knowledge_releases WHERE org_id=? AND region=? AND plugin_id=? AND state=? ORDER BY created_at DESC,release_id LIMIT ?"
    ).all(tenant.orgId ?? "", tenant.region ?? "", pluginId, options.state, limit) : this.db.prepare(
      "SELECT * FROM knowledge_releases WHERE org_id=? AND region=? AND plugin_id=? ORDER BY created_at DESC,release_id LIMIT ?"
    ).all(tenant.orgId ?? "", tenant.region ?? "", pluginId, limit);
    return rows.map(decodeRelease);
  }
  releasePointer(pluginId, tenant) {
    const row = this.db.prepare(
      `SELECT p.release_id AS release_id, p.version AS version, r.manifest_digest AS manifest_digest
         FROM knowledge_release_pointers p JOIN knowledge_releases r ON r.release_id=p.release_id
         WHERE p.plugin_id=? AND p.org_id=? AND p.region=?`
    ).get(pluginId, tenant.orgId ?? "", tenant.region ?? "");
    if (!row) return void 0;
    return { releaseId: String(row.release_id), version: Number(row.version), manifestDigest: String(row.manifest_digest) };
  }
  /** expectedVersion 原子切换（§4：当前版本指针带 expectedVersion）。无指针时 expectedVersion 必须 0。
   *  不自开事务：publishRelease 在外层事务内调用；CAS 由 UPDATE ... WHERE version=? 单语句保证。 */
  releasePointerSwitch(pluginId, tenant, releaseId, manifestDigest, expectedVersion) {
    const now = (/* @__PURE__ */ new Date()).toISOString();
    if (expectedVersion === 0) {
      const existing = this.releasePointer(pluginId, tenant);
      if (existing) throw new Error("RELEASE_VERSION_STALE");
      this.db.prepare("INSERT INTO knowledge_release_pointers(plugin_id,org_id,region,release_id,version,updated_at) VALUES(?,?,?,?,1,?)").run(pluginId, tenant.orgId ?? "", tenant.region ?? "", releaseId, now);
      return { releaseId, version: 1, manifestDigest };
    }
    const result = this.db.prepare(
      "UPDATE knowledge_release_pointers SET release_id=?, version=version+1, updated_at=? WHERE plugin_id=? AND org_id=? AND region=? AND version=?"
    ).run(releaseId, now, pluginId, tenant.orgId ?? "", tenant.region ?? "", expectedVersion);
    if (Number(result.changes) !== 1) throw new Error("RELEASE_VERSION_STALE");
    return { releaseId, version: expectedVersion + 1, manifestDigest };
  }
  /** 撤回：发布置 WITHDRAWN，条目逐条入台账（先阻止新取用，T06/§5 release.withdraw）。 */
  releaseWithdraw(releaseId, entries, reason, code = "OTHER") {
    this.transaction(() => {
      const withdrawnAt = (/* @__PURE__ */ new Date()).toISOString();
      this.db.prepare("UPDATE knowledge_releases SET state='WITHDRAWN' WHERE release_id=? AND state='CURRENT'").run(releaseId);
      const row = this.db.prepare("SELECT state FROM knowledge_releases WHERE release_id=?").get(releaseId);
      if (!row || String(row.state) !== "WITHDRAWN") throw new Error("RELEASE_WITHDRAW_CONFLICT");
      const insert = this.db.prepare(
        "INSERT OR IGNORE INTO knowledge_release_withdrawals(release_id,knowledge_id,revision,reason,code,withdrawn_at) VALUES(?,?,?,?,?,?)"
      );
      for (const entry of entries) insert.run(releaseId, entry.knowledgeId, entry.revision, reason, code, withdrawnAt);
    });
  }
  /** 撤回台账查询：任何发布撤回过该 (knowledgeId, revision) 即失效——同一记录在同一租户内是同一事实。 */
  releaseWithdrawal(knowledgeId, revision) {
    const row = this.db.prepare("SELECT release_id,reason,code FROM knowledge_release_withdrawals WHERE knowledge_id=? AND revision=? LIMIT 1").get(knowledgeId, revision);
    return row ? { releaseId: String(row.release_id), reason: String(row.reason), code: row.code === null ? "OTHER" : String(row.code) } : void 0;
  }
  /** KA16：事务一致备份到新文件（SQLite VACUUM INTO），不修改源库。 */
  backup(targetPath) {
    this.db.exec(`VACUUM INTO '${targetPath.replace(/'/g, "''")}'`);
  }
};
export {
  KnowledgeStore,
  searchText
};
//# sourceMappingURL=store.js.map
