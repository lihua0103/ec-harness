// src/store.ts
import { DatabaseSync } from "node:sqlite";
import { createHash as createHash4, randomUUID as randomUUID2 } from "node:crypto";
import { existsSync, mkdirSync, lstatSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

// src/schema.ts
import { createHash } from "node:crypto";

// src/safety.ts
var CARD_SCENARIO_FAMILIES = [
  "visit-applicability",
  "date-window",
  "visit-design",
  "form-design",
  "field-design",
  "rule-design"
];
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
function exactWithOptional(value, required2, optionalKeys, opaqueOptional = []) {
  if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) return false;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const own = Reflect.ownKeys(value);
  if (own.length > required2.length + optionalKeys.length + opaqueOptional.length) return false;
  if (!required2.every((key) => descriptors[key] !== void 0 && "value" in descriptors[key])) return false;
  return own.every((key) => {
    const name = String(key);
    if (required2.includes(name)) return true;
    const descriptor = descriptors[name];
    if (opaqueOptional.includes(name)) return descriptor !== void 0 && "value" in descriptor;
    return optionalKeys.includes(name) && descriptor !== void 0 && "value" in descriptor && typeof descriptor.value === "string";
  });
}

// src/authority/authority-meta.ts
var AUTHORITY_CATEGORIES = [
  "regulation",
  "sop",
  "template",
  "method",
  "project-decision",
  "defect-pattern"
];
var AUTHORITY_CONDITION_FIELDS = [
  "jurisdiction",
  "projectId",
  "edcFamily",
  "edcVersion",
  "studyType",
  "phase",
  "design",
  "therapeuticArea",
  "deliveryLanguage",
  "protocolVersion",
  "alsVersion"
];
var AUTHORITY_KEYS = [
  "category",
  "authority",
  "jurisdiction",
  "effectiveFrom",
  "expiresAt",
  "currency",
  "conditions",
  "supportedActions",
  "evidence",
  "templateSlots"
];
var DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
function fail(code) {
  throw new Error(code);
}
function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
}
function parseStringList(value, key, maxItems, maxLength, codePrefix = "KNOWLEDGE_AUTHORITY_INVALID") {
  if (!Array.isArray(value) || !value.length || value.length > maxItems) fail(`${codePrefix}:${key}`);
  return value.map((item) => {
    if (typeof item !== "string" || !item.trim() || item.length > maxLength) fail(`${codePrefix}:${key}`);
    return item;
  });
}
function parseAuthorityDate(value, key) {
  if (typeof value !== "string" || !DATE_PATTERN.test(value)) fail(`KNOWLEDGE_AUTHORITY_DATES_INVALID:${key}`);
  const parsed = /* @__PURE__ */ new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) fail(`KNOWLEDGE_AUTHORITY_DATES_INVALID:${key}`);
  return value;
}
function parseAuthorityCondition(value) {
  if (!isPlainObject(value) || Object.keys(value).sort().join(",") !== "field,op,value")
    fail("KNOWLEDGE_AUTHORITY_CONDITION_INVALID");
  const field = AUTHORITY_CONDITION_FIELDS.find((candidate) => candidate === value.field);
  if (!field) fail("KNOWLEDGE_AUTHORITY_CONDITION_INVALID:field");
  if (value.op === "eq") {
    if (typeof value.value !== "string" || !value.value.trim() || value.value.length > 200)
      fail("KNOWLEDGE_AUTHORITY_CONDITION_INVALID:value");
    return { field, op: "eq", value: value.value };
  }
  if (value.op === "in") {
    const values = parseStringList(value.value, "value", 32, 200, "KNOWLEDGE_AUTHORITY_CONDITION_INVALID");
    return { field, op: "in", value: values };
  }
  return fail("KNOWLEDGE_AUTHORITY_CONDITION_INVALID:op");
}
function parseKnowledgeAuthority(value) {
  if (!isPlainObject(value)) fail("KNOWLEDGE_AUTHORITY_INVALID");
  const unknownKey = Object.keys(value).find((key) => !AUTHORITY_KEYS.includes(key));
  if (unknownKey !== void 0) fail(`KNOWLEDGE_AUTHORITY_INVALID:${unknownKey}`);
  const category = AUTHORITY_CATEGORIES.find((candidate) => candidate === value.category);
  if (!category) fail("KNOWLEDGE_AUTHORITY_INVALID:category");
  if (typeof value.authority !== "string" || !value.authority.trim() || value.authority.length > 200)
    fail("KNOWLEDGE_AUTHORITY_INVALID:authority");
  const result = { category, authority: value.authority };
  if (value.jurisdiction !== void 0) result.jurisdiction = parseStringList(value.jurisdiction, "jurisdiction", 32, 64);
  const effectiveFrom = value.effectiveFrom === void 0 ? void 0 : parseAuthorityDate(value.effectiveFrom, "effectiveFrom");
  const expiresAt = value.expiresAt === void 0 ? void 0 : parseAuthorityDate(value.expiresAt, "expiresAt");
  if (effectiveFrom !== void 0 && expiresAt !== void 0 && effectiveFrom > expiresAt)
    fail("KNOWLEDGE_AUTHORITY_DATES_INVALID:order");
  if (effectiveFrom !== void 0) result.effectiveFrom = effectiveFrom;
  if (expiresAt !== void 0) result.expiresAt = expiresAt;
  if (value.currency !== void 0) {
    const currency = value.currency === "verified" ? "verified" : value.currency === "unknown" ? "unknown" : fail("KNOWLEDGE_AUTHORITY_INVALID:currency");
    result.currency = currency;
  }
  if (value.conditions !== void 0) {
    if (!Array.isArray(value.conditions) || value.conditions.length > 64) fail("KNOWLEDGE_AUTHORITY_CONDITION_INVALID");
    result.conditions = value.conditions.map(parseAuthorityCondition);
  }
  if (value.supportedActions !== void 0)
    result.supportedActions = parseStringList(value.supportedActions, "supportedActions", 32, 200);
  if (value.evidence !== void 0) result.evidence = parseStringList(value.evidence, "evidence", 64, 512);
  if (value.templateSlots !== void 0) result.templateSlots = parseStringList(value.templateSlots, "templateSlots", 64, 200);
  if (category === "template" && !result.templateSlots) fail("KNOWLEDGE_AUTHORITY_INVALID:templateSlots");
  return result;
}

// src/applicability/evidence-tags.ts
function tagValue(value) {
  return value.normalize("NFKC").trim().toLowerCase().replace(/\s+/g, "-");
}
function evidenceTagError(tag, identifier2) {
  return Object.assign(new Error(`\u8BC1\u636E\u6807\u7B7E\u542B\u9879\u76EE\u8EAB\u4EFD\u4FE1\u606F: ${tag}\uFF08\u547D\u4E2D ${identifier2}\uFF09`), {
    code: "EVIDENCE_TAG_PROJECT_IDENTITY"
  });
}
function buildEvidenceTags(input) {
  const tags = [];
  if (typeof input.edcFamily === "string" && input.edcFamily.trim() !== "") {
    tags.push(`edc-family:${tagValue(input.edcFamily)}`);
  }
  if (typeof input.phase === "string" && input.phase.trim() !== "") {
    tags.push(`phase:${tagValue(input.phase)}`);
  }
  if (typeof input.studyType === "string" && input.studyType.trim() !== "") {
    tags.push(`study-type:${tagValue(input.studyType)}`);
  }
  return tags;
}
var ATTRIBUTE_KEYS = ["edcFamily", "phase", "studyType"];
var PROJECT_CODE_IN_TAG = /(?:^|[^a-z0-9])[a-z]{2,8}-\d{3,}(?:-[a-z0-9]{1,8})*|(?:^|[^a-z0-9])[a-z]{2,8}-\d{2}(?:-[a-z0-9]{1,8})+/;
function attributesError(key) {
  return Object.assign(new Error(`\u8BC1\u636E\u5C5E\u6027\u975E\u6CD5: ${key ?? ""}`), {
    code: key === void 0 ? "EVIDENCE_ATTRIBUTES_INVALID" : `EVIDENCE_ATTRIBUTES_INVALID:${key}`
  });
}
function parseEvidenceAttributes(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) {
    throw attributesError(void 0);
  }
  const record = value;
  const unknownKey = Object.keys(record).find((key) => !ATTRIBUTE_KEYS.includes(key));
  if (unknownKey !== void 0) throw attributesError(unknownKey);
  const attributes = {};
  for (const key of ATTRIBUTE_KEYS) {
    const raw = record[key];
    if (raw === void 0) continue;
    if (typeof raw !== "string" || raw.trim() === "" || raw.length > 128) throw attributesError(key);
    const trimmed = raw.trim();
    if (PROJECT_CODE_IN_TAG.test(tagValue(trimmed))) throw evidenceTagError(trimmed, key);
    attributes[key] = trimmed;
  }
  return { attributes, tags: buildEvidenceTags(attributes) };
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
      if (!translation || typeof translation !== "object" || !/^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})?$/.test(translation.fromLocale ?? "") || !Number.isSafeInteger(translation.fromRevision) || translation.fromRevision < 1 || !["authored", "translated", "stale"].includes(translation.state) || translation.sourceDigest !== void 0 && !/^[a-f0-9]{64}$/.test(translation.sourceDigest))
        throw new Error("KNOWLEDGE_I18N_INVALID");
      result.i18n.translation = {
        fromLocale: translation.fromLocale,
        fromRevision: translation.fromRevision,
        state: translation.state,
        ...translation.sourceDigest !== void 0 ? { sourceDigest: translation.sourceDigest } : {}
      };
    }
  }
  if (value.eventRef !== void 0) {
    const ref = value.eventRef;
    if (!ref || typeof ref !== "object" || ![
      "run.failed",
      "run.unknown",
      "program.revised",
      "qc.completed",
      "business.clarified",
      "run.succeeded",
      "decision.approved",
      "revision.manual_edited",
      "review.commented"
    ].includes(ref.kind) || typeof ref.runId !== "string" || !ref.runId || ref.runId.length > 160 || ref.inputDigest !== void 0 && !/^[a-f0-9]{64}$/.test(ref.inputDigest) || ref.artifactDigest !== void 0 && !/^[a-f0-9]{64}$/.test(ref.artifactDigest) || ref.at !== void 0 && !Number.isFinite(Date.parse(ref.at)))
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
  if (value.authority !== void 0 && value.authority !== null) {
    result.authority = parseKnowledgeAuthority(value.authority);
  }
  if (value.evidenceAttributes !== void 0 && value.evidenceAttributes !== null) {
    const parsed = parseEvidenceAttributes(value.evidenceAttributes);
    if (Object.keys(parsed.attributes).length) {
      result.evidenceAttributes = parsed.attributes;
      result.evidenceTags = parsed.tags;
    }
  }
  if (canonical(result).length > 2e5) throw new Error("KNOWLEDGE_DRAFT_TOO_LARGE");
  return result;
}

// src/sources/registry.ts
var SOURCE_FIELDS = /* @__PURE__ */ new Set(["sourceId", "revision", "category", "authority", "locator", "owner", "rights", "bodyClass", "shared", "supersedes", "derivedFrom"]);
function sourceError(code, message) {
  return Object.assign(new Error(message), { code });
}
function assertClosedKeys(input, allowed, code) {
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) throw sourceError(code, `\u672A\u77E5\u5B57\u6BB5: ${key}`);
  }
}
function requireTexts(checks, code) {
  for (const [value, field] of checks) {
    if (typeof value !== "string" || value.trim().length === 0) throw sourceError(code, `\u7F3A\u5C11\u5FC5\u586B\u5B57\u6BB5: ${field}`);
  }
}
function validateLocator(locator) {
  if (locator === null || typeof locator !== "object" || Array.isArray(locator)) throw sourceError("SOURCE_FIELD_MISSING", "locator \u5FC5\u987B\u662F JSON \u5BF9\u8C61");
  if (Object.keys(locator).length === 0) throw sourceError("SOURCE_FIELD_MISSING", "locator \u4E0D\u80FD\u4E3A\u7A7A");
}
function validateRights(rights) {
  const missing = rights === null || typeof rights !== "object" || Array.isArray(rights) || typeof rights.purpose !== "string" || rights.purpose.trim().length === 0 || typeof rights.audience !== "string" || rights.audience.trim().length === 0 || typeof rights.license !== "string" || rights.license.trim().length === 0;
  if (missing) throw sourceError("SOURCE_RIGHTS_MISSING", "\u6765\u6E90\u6743\u5229\u5FC5\u987B\u5305\u542B\u7528\u9014\u3001\u53D7\u4F17\u4E0E\u8BB8\u53EF\u8BC1");
}
function validateRegistration(source, actor) {
  assertClosedKeys(source, SOURCE_FIELDS, "SOURCE_FIELD_UNKNOWN");
  requireTexts(
    [
      [source.category, "category"],
      [source.authority, "authority"],
      [source.owner, "owner"],
      [actor, "actor"]
    ],
    "SOURCE_FIELD_MISSING"
  );
  if (source.bodyClass !== "generic" && source.bodyClass !== "project") throw sourceError("SOURCE_FIELD_MISSING", "bodyClass \u5FC5\u987B\u662F generic \u6216 project");
  if (typeof source.shared !== "boolean") throw sourceError("SOURCE_FIELD_MISSING", "shared \u5FC5\u987B\u662F\u5E03\u5C14\u503C");
  if (source.sourceId !== void 0 && (typeof source.sourceId !== "string" || source.sourceId.trim().length === 0)) {
    throw sourceError("SOURCE_FIELD_MISSING", "sourceId \u63D0\u4F9B\u65F6\u5FC5\u987B\u662F\u975E\u7A7A\u5B57\u7B26\u4E32");
  }
  if (source.revision !== void 0 && (!Number.isInteger(source.revision) || source.revision < 1)) {
    throw sourceError("SOURCE_REVISION_INVALID", "revision \u5FC5\u987B\u662F\u6B63\u6574\u6570");
  }
  validateLocator(source.locator);
  validateRights(source.rights);
  if (source.bodyClass === "project" && source.shared) throw sourceError("SOURCE_PROJECT_BODY_REJECTED", "\u643A\u5E26\u9879\u76EE\u6B63\u6587\u7684\u6765\u6E90\u4E0D\u5F97\u5199\u5165\u5171\u4EAB\u4F5C\u7528\u57DF");
}
function maxRevision(db, sourceId) {
  const row = db.prepare("SELECT MAX(revision) AS highest FROM knowledge_sources WHERE source_id=?").get(sourceId);
  const highest = row === void 0 ? void 0 : row.highest;
  return typeof highest === "number" ? highest : 0;
}
function insertSourceRow(db, source, actor, sourceId, revision, locatorDigest) {
  db.prepare(
    `INSERT INTO knowledge_sources(
      source_id, revision, category, authority, locator, locator_digest, owner, rights, body_class, supersedes, derived_from, registered_by, registered_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`
  ).run(
    sourceId,
    revision,
    source.category,
    source.authority,
    JSON.stringify(source.locator),
    locatorDigest,
    source.owner,
    JSON.stringify(source.rights),
    source.bodyClass,
    source.supersedes === void 0 ? null : source.supersedes,
    source.derivedFrom === void 0 ? null : source.derivedFrom,
    actor,
    (/* @__PURE__ */ new Date()).toISOString()
  );
  return { sourceId, revision, created: true };
}
function registerAutoSource(db, source, actor, locatorDigest) {
  const hit = db.prepare("SELECT source_id FROM knowledge_sources WHERE category=? AND authority=? AND locator_digest=? ORDER BY source_id LIMIT 1").get(source.category, source.authority, locatorDigest);
  if (hit !== void 0) {
    const sourceId2 = String(hit.source_id);
    return { sourceId: sourceId2, revision: maxRevision(db, sourceId2), created: false };
  }
  const sourceId = "src-" + digest([source.category, source.authority, source.locator]).slice(0, 24);
  return insertSourceRow(db, source, actor, sourceId, 1, locatorDigest);
}
function notifySourceChanged(impact, sourceId, actor) {
  if (impact === void 0) return;
  for (const link of impact.knowledgeLinkedToSource(sourceId)) {
    impact.recordChangeImpact({
      knowledgeId: link.knowledgeId,
      revision: link.revision,
      changeKind: "SOURCE_CHANGED",
      actor
    });
  }
}
function registerPinnedSource(db, source, actor, locatorDigest, sourceId, revision, impact) {
  const highest = maxRevision(db, sourceId);
  if (revision === void 0) {
    if (highest > 0) return { sourceId, revision: highest, created: false };
    return insertSourceRow(db, source, actor, sourceId, 1, locatorDigest);
  }
  const existing = db.prepare("SELECT 1 FROM knowledge_sources WHERE source_id=? AND revision=?").get(sourceId, revision);
  if (existing !== void 0) throw sourceError("SOURCE_REVISION_EXISTS", `\u4FEE\u8BA2\u5DF2\u767B\u8BB0: ${sourceId}@${revision}`);
  if (highest > 0 && revision <= highest) throw sourceError("SOURCE_REVISION_BACKWARD", `\u4FEE\u8BA2\u53F7\u5FC5\u987B\u9012\u589E: ${revision} <= ${highest}`);
  const result = insertSourceRow(db, source, actor, sourceId, revision, locatorDigest);
  if (highest > 0) notifySourceChanged(impact, sourceId, actor);
  return result;
}
function registerSource(db, source, actor, impact) {
  validateRegistration(source, actor);
  const locatorDigest = digest(source.locator);
  if (source.sourceId === void 0) return registerAutoSource(db, source, actor, locatorDigest);
  return registerPinnedSource(db, source, actor, locatorDigest, source.sourceId, source.revision, impact);
}

// src/taxonomy/terms.ts
var TERM_FIELDS = /* @__PURE__ */ new Set(["taxonomyVersion", "namespace", "termId", "dimension", "parentTermId", "primaryLanguage", "names", "aliases", "owner"]);
var RESOLVE_FIELDS = /* @__PURE__ */ new Set(["taxonomyVersion", "namespace", "alias", "dimension"]);
var LIST_FIELDS = /* @__PURE__ */ new Set(["taxonomyVersion", "namespace"]);
function taxonomyError(code, message) {
  return Object.assign(new Error(message), { code });
}
function termKey(value) {
  return value.normalize("NFKC").trim().toLowerCase();
}
function assertClosedKeys2(input, allowed, code) {
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) throw taxonomyError(code, `\u672A\u77E5\u5B57\u6BB5: ${key}`);
  }
}
function requireTexts2(checks, code) {
  for (const [value, field] of checks) {
    if (typeof value !== "string" || value.trim().length === 0) throw taxonomyError(code, `\u7F3A\u5C11\u5FC5\u586B\u5B57\u6BB5: ${field}`);
  }
}
function parseNameValues(raw) {
  if (typeof raw !== "string") return [];
  const parsed = JSON.parse(raw);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return [];
  const values = [];
  for (const value of Object.values(parsed)) {
    if (typeof value === "string" && value.length > 0) values.push(value);
  }
  return values;
}
function parseAliasValues(raw) {
  if (typeof raw !== "string") return [];
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed)) return [];
  const values = [];
  for (const value of parsed) {
    if (typeof value === "string" && value.length > 0) values.push(value);
  }
  return values;
}
function loadNamespaceTerms(db, taxonomyVersion, namespace) {
  const rows = namespace === void 0 ? db.prepare("SELECT namespace, term_id, dimension, names, aliases FROM taxonomy_terms WHERE taxonomy_version=?").all(taxonomyVersion) : db.prepare("SELECT namespace, term_id, dimension, names, aliases FROM taxonomy_terms WHERE taxonomy_version=? AND namespace=?").all(taxonomyVersion, namespace);
  const result = [];
  for (const row of rows) {
    const termId = String(row.term_id);
    const keys = [...parseNameValues(row.names), ...parseAliasValues(row.aliases), termId].map(termKey);
    result.push({ namespace: String(row.namespace), termId, dimension: String(row.dimension), keys });
  }
  return result;
}
function termKeys(term) {
  return [...Object.values(term.names), ...term.aliases, term.termId].map(termKey);
}
function validateNames(names) {
  if (names === null || typeof names !== "object" || Array.isArray(names)) {
    throw taxonomyError("TAXONOMY_TERM_FIELD_MISSING", "names \u5FC5\u987B\u662F\u8BED\u8A00\u2192\u540D\u79F0\u5BF9\u8C61");
  }
  if (Object.keys(names).length === 0) throw taxonomyError("TAXONOMY_TERM_FIELD_MISSING", "names \u81F3\u5C11\u9700\u8981\u4E00\u4E2A\u8BED\u8A00\u540D\u79F0");
  for (const name of Object.values(names)) {
    if (typeof name !== "string" || name.trim().length === 0) throw taxonomyError("TAXONOMY_TERM_FIELD_MISSING", "names \u7684\u540D\u79F0\u5FC5\u987B\u662F\u975E\u7A7A\u5B57\u7B26\u4E32");
  }
}
function validateAliases(aliases) {
  if (!Array.isArray(aliases)) throw taxonomyError("TAXONOMY_TERM_FIELD_MISSING", "aliases \u5FC5\u987B\u662F\u5B57\u7B26\u4E32\u6570\u7EC4");
  for (const alias of aliases) {
    if (typeof alias !== "string" || alias.trim().length === 0) throw taxonomyError("TAXONOMY_TERM_FIELD_MISSING", "\u522B\u540D\u5FC5\u987B\u662F\u975E\u7A7A\u5B57\u7B26\u4E32");
  }
}
function validateTermInput(term, actor) {
  assertClosedKeys2(term, TERM_FIELDS, "TAXONOMY_TERM_FIELD_UNKNOWN");
  requireTexts2(
    [
      [term.taxonomyVersion, "taxonomyVersion"],
      [term.namespace, "namespace"],
      [term.termId, "termId"],
      [term.dimension, "dimension"],
      [term.primaryLanguage, "primaryLanguage"],
      [term.owner, "owner"],
      [actor, "actor"]
    ],
    "TAXONOMY_TERM_FIELD_MISSING"
  );
  if (term.parentTermId !== void 0 && (typeof term.parentTermId !== "string" || term.parentTermId.trim().length === 0)) {
    throw taxonomyError("TAXONOMY_TERM_FIELD_MISSING", "parentTermId \u63D0\u4F9B\u65F6\u5FC5\u987B\u662F\u975E\u7A7A\u5B57\u7B26\u4E32");
  }
  validateNames(term.names);
  validateAliases(term.aliases);
}
function assertTermAbsent(db, term) {
  const row = db.prepare("SELECT 1 FROM taxonomy_terms WHERE taxonomy_version=? AND namespace=? AND term_id=?").get(term.taxonomyVersion, term.namespace, term.termId);
  if (row !== void 0) throw taxonomyError("TAXONOMY_TERM_EXISTS", `\u672F\u8BED\u5DF2\u767B\u8BB0: ${term.namespace}/${term.termId}@${term.taxonomyVersion}`);
}
function assertAliasesFree(db, term) {
  const claimed = /* @__PURE__ */ new Map();
  for (const row of loadNamespaceTerms(db, term.taxonomyVersion, term.namespace)) {
    for (const key of row.keys) claimed.set(key, row.termId);
  }
  for (const key of termKeys(term)) {
    const holder = claimed.get(key);
    if (holder !== void 0) throw taxonomyError("TAXONOMY_ALIAS_CONFLICT", `\u522B\u540D\u51B2\u7A81: \u300C${key}\u300D\u5DF2\u5F52\u5C5E ${holder}`);
  }
}
function insertTerm(db, term, actor) {
  db.prepare(
    `INSERT INTO taxonomy_terms(
      taxonomy_version, namespace, term_id, dimension, parent_term_id, primary_language, names, aliases, status, replaced_by, owner, issued_by
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`
  ).run(
    term.taxonomyVersion,
    term.namespace,
    term.termId,
    term.dimension,
    term.parentTermId === void 0 ? null : term.parentTermId,
    term.primaryLanguage,
    JSON.stringify(term.names),
    JSON.stringify([...term.aliases]),
    "active",
    null,
    term.owner,
    actor
  );
}
function registerTaxonomyTerm(db, term, actor) {
  validateTermInput(term, actor);
  assertTermAbsent(db, term);
  assertAliasesFree(db, term);
  insertTerm(db, term, actor);
}
function listTaxonomyTerms(db, query) {
  assertClosedKeys2(query, LIST_FIELDS, "TAXONOMY_LIST_FIELD_UNKNOWN");
  requireTexts2([[query.taxonomyVersion, "taxonomyVersion"]], "TAXONOMY_TERM_FIELD_MISSING");
  if (query.namespace !== void 0) requireTexts2([[query.namespace, "namespace"]], "TAXONOMY_TERM_FIELD_MISSING");
  const rows = query.namespace === void 0 ? db.prepare(
    "SELECT taxonomy_version,namespace,term_id,dimension,parent_term_id,primary_language,names,aliases,status,replaced_by,owner,issued_by FROM taxonomy_terms WHERE taxonomy_version=? ORDER BY namespace,term_id"
  ).all(query.taxonomyVersion) : db.prepare(
    "SELECT taxonomy_version,namespace,term_id,dimension,parent_term_id,primary_language,names,aliases,status,replaced_by,owner,issued_by FROM taxonomy_terms WHERE taxonomy_version=? AND namespace=? ORDER BY term_id"
  ).all(query.taxonomyVersion, query.namespace);
  return rows.map((row) => {
    const names = JSON.parse(String(row.names));
    return {
      taxonomyVersion: String(row.taxonomy_version),
      namespace: String(row.namespace),
      termId: String(row.term_id),
      dimension: String(row.dimension),
      ...row.parent_term_id === null ? {} : { parentTermId: String(row.parent_term_id) },
      primaryLanguage: String(row.primary_language),
      names,
      aliases: parseAliasValues(row.aliases),
      status: row.status === "deprecated" ? "deprecated" : "active",
      ...row.replaced_by === null ? {} : { replacedBy: String(row.replaced_by) },
      owner: String(row.owner),
      issuedBy: String(row.issued_by)
    };
  });
}
function resolveTerm(db, query) {
  assertClosedKeys2(query, RESOLVE_FIELDS, "TAXONOMY_RESOLVE_FIELD_UNKNOWN");
  requireTexts2(
    [
      [query.taxonomyVersion, "taxonomyVersion"],
      [query.alias, "alias"]
    ],
    "TAXONOMY_TERM_FIELD_MISSING"
  );
  let matches = loadNamespaceTerms(db, query.taxonomyVersion, query.namespace).filter((row) => row.keys.includes(termKey(query.alias)));
  if (query.dimension !== void 0) matches = matches.filter((row) => row.dimension === query.dimension);
  const candidates = [...new Set(matches.map((row) => row.termId))].sort();
  if (candidates.length === 1) return { status: "resolved", termId: candidates[0] };
  if (candidates.length === 0) return { status: "unknown" };
  return { status: "ambiguous", candidates };
}

// src/profile/correction.ts
import { randomUUID } from "node:crypto";

// src/profile/project-profile.ts
var PROFILE_FIELD_KEYS = [
  "edcFamily",
  "edcVersion",
  "studyType",
  "phase",
  "design",
  "visitStructureSummary",
  "therapeuticArea",
  "deliveryLanguage",
  "protocolVersion",
  "alsVersion"
];
function profileError(code, message) {
  return Object.assign(new Error(message), { code });
}
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function assertClosedKeys3(value, allowed) {
  const expected = [...allowed].sort().join(",");
  const actual = Object.keys(value).sort().join(",");
  if (actual !== expected) throw profileError("PROFILE_INVALID", `\u6863\u6848\u952E\u5C01\u95ED\uFF08\u671F\u671B ${expected}\uFF0C\u5B9E\u9645 ${actual || "\u7A7A"}\uFF09`);
}
function parseProfileEvidence(value) {
  if (!Array.isArray(value)) throw profileError("PROFILE_INVALID", "\u6863\u6848\u5B57\u6BB5\u8BC1\u636E\u5FC5\u987B\u4E3A\u6570\u7EC4");
  return value.map((item) => {
    if (!isRecord(item)) throw profileError("PROFILE_INVALID", "\u6863\u6848\u8BC1\u636E\u6761\u76EE\u5FC5\u987B\u4E3A\u5BF9\u8C61");
    assertClosedKeys3(item, ["kind", "locator", "digest"]);
    if (item.kind !== "protocol" && item.kind !== "als") throw profileError("PROFILE_INVALID", "\u6863\u6848\u8BC1\u636E kind \u53EA\u5141\u8BB8 protocol/als");
    if (typeof item.locator !== "string" || !item.locator.trim()) throw profileError("PROFILE_INVALID", "\u6863\u6848\u8BC1\u636E locator \u5FC5\u987B\u4E3A\u975E\u7A7A\u5B57\u7B26\u4E32");
    if (typeof item.digest !== "string" || !item.digest.trim()) throw profileError("PROFILE_INVALID", "\u6863\u6848\u8BC1\u636E digest \u5FC5\u987B\u4E3A\u975E\u7A7A\u5B57\u7B26\u4E32");
    return { kind: item.kind, locator: item.locator, digest: item.digest };
  });
}
function parseField(key, value) {
  if (!isRecord(value)) throw profileError("PROFILE_INVALID", `\u6863\u6848\u5B57\u6BB5 ${key} \u5FC5\u987B\u4E3A\u5BF9\u8C61`);
  assertClosedKeys3(value, ["value", "confidence", "evidence"]);
  if (typeof value.value !== "string" && value.value !== null) throw profileError("PROFILE_INVALID", `\u6863\u6848\u5B57\u6BB5 ${key} \u7684 value \u975E\u5B57\u7B26\u4E32`);
  if (value.confidence !== "high" && value.confidence !== "low" && value.confidence !== "unknown")
    throw profileError("PROFILE_INVALID", `\u6863\u6848\u5B57\u6BB5 ${key} \u7684\u7F6E\u4FE1\u5EA6\u975E\u679A\u4E3E`);
  return { value: value.value, confidence: value.confidence, evidence: parseProfileEvidence(value.evidence) };
}
function parseProjectProfile(document) {
  if (!isRecord(document)) throw profileError("PROFILE_INVALID", "\u9879\u76EE\u6863\u6848\u5FC5\u987B\u4E3A\u5BF9\u8C61");
  assertClosedKeys3(document, PROFILE_FIELD_KEYS);
  return {
    edcFamily: parseField("edcFamily", document.edcFamily),
    edcVersion: parseField("edcVersion", document.edcVersion),
    studyType: parseField("studyType", document.studyType),
    phase: parseField("phase", document.phase),
    design: parseField("design", document.design),
    visitStructureSummary: parseField("visitStructureSummary", document.visitStructureSummary),
    therapeuticArea: parseField("therapeuticArea", document.therapeuticArea),
    deliveryLanguage: parseField("deliveryLanguage", document.deliveryLanguage),
    protocolVersion: parseField("protocolVersion", document.protocolVersion),
    alsVersion: parseField("alsVersion", document.alsVersion)
  };
}

// src/profile/correction.ts
function profileError2(code, message) {
  return Object.assign(new Error(message), { code });
}
var CORRECTION_PLUGIN_ID = "project-profile";
var CORRECTION_PROJECTION_VERSION = "profile-correction-v1";
function maxRevision2(db, projectId) {
  const row = db.prepare("SELECT COALESCE(MAX(revision),0) AS max_revision FROM project_profiles WHERE project_id=?").get(projectId);
  return row && typeof row.max_revision === "number" ? row.max_revision : 0;
}
function learningCaseId(db, eventId) {
  const row = db.prepare("SELECT case_id FROM learning_cases WHERE event_id=?").get(eventId);
  if (!row || typeof row.case_id !== "string" || !row.case_id) throw profileError2("PROFILE_LEARNING_SIGNAL_MISSING", "\u5B66\u4E60\u4FE1\u53F7\u5199\u5165\u5931\u8D25");
  return row.case_id;
}
function correctionInputDigest(baseRevision, field, value, evidence) {
  return digest({ baseRevision, field, value, evidence });
}
function existingCorrection(db, projectId, revision) {
  const audit = db.prepare("SELECT sequence FROM profile_audit WHERE project_id=? AND revision=? AND action='correct' ORDER BY sequence DESC LIMIT 1").get(projectId, revision);
  const learning = db.prepare("SELECT case_id FROM learning_cases WHERE event_id=?").get(`profile-correction:${projectId}:${revision}`);
  return {
    projectId,
    revision,
    auditSequence: audit && typeof audit.sequence === "number" ? audit.sequence : 0,
    learningCaseId: learning && typeof learning.case_id === "string" ? learning.case_id : ""
  };
}
function insertLearningCase(db, input, eventId, inputDigest, now) {
  const sourceEvent = {
    eventId,
    contributor: input.actor,
    projectionVersion: CORRECTION_PROJECTION_VERSION,
    kind: "business.clarified",
    runId: eventId,
    inputDigest
  };
  db.prepare(
    "INSERT INTO learning_cases(case_id,org_id,region,plugin_id,project_id,event_id,source_event,hypothesis_key,category,status,proposal,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)"
  ).run(
    randomUUID(),
    "",
    "",
    CORRECTION_PLUGIN_ID,
    input.projectId,
    eventId,
    canonical(sourceEvent),
    `field-correction:${input.field}`,
    "project-profile-correction",
    "PENDING",
    null,
    now,
    now
  );
}
function applyCorrection(db, input) {
  identifier(input.projectId);
  identifier(input.actor);
  if (!PROFILE_FIELD_KEYS.includes(input.field)) throw profileError2("PROFILE_FIELD_INVALID", `\u672A\u77E5\u6863\u6848\u5B57\u6BB5: ${String(input.field)}`);
  if (typeof input.value !== "string" || !input.value.trim() || input.value.length > 512)
    throw profileError2("PROFILE_INVALID", "\u66F4\u6B63\u503C\u5FC5\u987B\u4E3A\u975E\u7A7A\u4E14\u4E0D\u8D85\u8FC7 512 \u5B57\u7B26\u7684\u5B57\u7B26\u4E32");
  if (typeof input.reason !== "string" || !input.reason.trim() || input.reason.length > 512)
    throw profileError2("PROFILE_INVALID", "\u66F4\u6B63\u539F\u56E0\u5FC5\u987B\u4E3A\u975E\u7A7A\u4E14\u4E0D\u8D85\u8FC7 512 \u5B57\u7B26\u7684\u5B57\u7B26\u4E32");
  const evidence = parseProfileEvidence(input.evidence);
  if (!evidence.length) throw profileError2("PROFILE_INVALID", "\u66F4\u6B63\u5FC5\u987B\u5E26\u81F3\u5C11\u4E00\u6761\u8BC1\u636E\u4F4D\u7F6E");
  if (!Number.isSafeInteger(input.baseRevision) || input.baseRevision < 1)
    throw profileError2("PROFILE_REVISION_INVALID", "baseRevision \u5FC5\u987B\u4E3A\u6B63\u6574\u6570");
  const inputDigest = correctionInputDigest(input.baseRevision, input.field, input.value, evidence);
  db.exec("BEGIN IMMEDIATE");
  try {
    const existing = db.prepare("SELECT revision FROM project_profiles WHERE project_id=? AND input_digest=?").get(input.projectId, inputDigest);
    if (existing && typeof existing === "object" && "revision" in existing)
      return existingCorrection(db, input.projectId, Number(existing.revision));
    const base = db.prepare("SELECT document,protocol_version,als_version FROM project_profiles WHERE project_id=? AND revision=?").get(input.projectId, input.baseRevision);
    if (!base || typeof base.document !== "string") throw profileError2("PROFILE_REVISION_NOT_FOUND", `\u57FA\u7EBF\u4FEE\u8BA2\u4E0D\u5B58\u5728: ${input.projectId}@${input.baseRevision}`);
    let baseRaw;
    try {
      baseRaw = JSON.parse(String(base.document));
    } catch {
      throw profileError2("PROFILE_DOCUMENT_CORRUPT", `\u6863\u6848\u4FEE\u8BA2 ${input.projectId}@${input.baseRevision} \u6587\u6863\u4E0D\u53EF\u89E3\u6790`);
    }
    const baseDocument = parseProjectProfile(baseRaw);
    const nextRevision = maxRevision2(db, input.projectId) + 1;
    const document = { ...baseDocument, [input.field]: { value: input.value, confidence: "high", evidence } };
    const now = (/* @__PURE__ */ new Date()).toISOString();
    db.prepare(
      "INSERT INTO project_profiles(project_id,revision,document,input_digest,protocol_version,als_version,status,actor,created_at) VALUES(?,?,?,?,?,?,?,?,?)"
    ).run(
      input.projectId,
      nextRevision,
      canonical(document),
      inputDigest,
      typeof base.protocol_version === "string" ? base.protocol_version : "",
      typeof base.als_version === "string" ? base.als_version : "",
      "draft",
      input.actor,
      now
    );
    const audit = db.prepare("INSERT INTO profile_audit(project_id,revision,action,field,actor,reason,created_at) VALUES(?,?,?,?,?,?,?)").run(input.projectId, nextRevision, "correct", input.field, input.actor, input.reason, now);
    const eventId = `profile-correction:${input.projectId}:${nextRevision}`;
    insertLearningCase(db, input, eventId, inputDigest, now);
    db.exec("COMMIT");
    return {
      projectId: input.projectId,
      revision: nextRevision,
      auditSequence: typeof audit.lastInsertRowid === "number" ? audit.lastInsertRowid : Number(audit.lastInsertRowid),
      learningCaseId: learningCaseId(db, eventId)
    };
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
function profileAudit(db, projectId, options = {}) {
  identifier(projectId);
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 50), 1), 200);
  return db.prepare("SELECT * FROM profile_audit WHERE project_id=? ORDER BY sequence DESC LIMIT ?").all(projectId, limit);
}

// src/schema-governance.ts
function createTaxonomyTerms(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS taxonomy_terms(
    taxonomy_version TEXT NOT NULL,
    namespace TEXT NOT NULL,
    term_id TEXT NOT NULL,
    dimension TEXT NOT NULL,
    parent_term_id TEXT,
    primary_language TEXT NOT NULL,
    names TEXT NOT NULL,
    aliases TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('active','deprecated')),
    replaced_by TEXT,
    owner TEXT NOT NULL,
    issued_by TEXT NOT NULL,
    PRIMARY KEY(taxonomy_version, namespace, term_id)
  ) STRICT;`);
}
function createTaxonomyBindings(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS taxonomy_bindings(
    namespace TEXT NOT NULL,
    term_id TEXT NOT NULL,
    taxonomy_version TEXT NOT NULL,
    ref_kind TEXT NOT NULL,
    ref_id TEXT NOT NULL,
    PRIMARY KEY(namespace, term_id, taxonomy_version, ref_kind, ref_id)
  ) STRICT;`);
}
function createKnowledgeSources(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS knowledge_sources(
    source_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    category TEXT NOT NULL,
    authority TEXT NOT NULL,
    locator TEXT NOT NULL,
    locator_digest TEXT NOT NULL,
    owner TEXT NOT NULL,
    rights TEXT NOT NULL,
    body_class TEXT NOT NULL CHECK(body_class IN ('generic','project')),
    supersedes TEXT,
    derived_from TEXT,
    registered_by TEXT NOT NULL,
    registered_at TEXT NOT NULL,
    PRIMARY KEY(source_id, revision)
  ) STRICT;`);
}
function createKnowledgeSourceLinks(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS knowledge_source_links(
    chunk_id INTEGER NOT NULL,
    source_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    PRIMARY KEY(chunk_id, source_id, revision)
  ) STRICT;`);
}
function applyGovernanceSchema(db) {
  createTaxonomyTerms(db);
  createTaxonomyBindings(db);
  createKnowledgeSources(db);
  createKnowledgeSourceLinks(db);
}

// src/schema-profile.ts
function createProjectProfiles(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS project_profiles(
    project_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    document TEXT NOT NULL,
    input_digest TEXT NOT NULL,
    protocol_version TEXT NOT NULL,
    als_version TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('draft','confirmed')),
    actor TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY(project_id, revision)
  ) STRICT;`);
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS pp_input_digest ON project_profiles(project_id, input_digest);`);
  db.exec(`CREATE INDEX IF NOT EXISTS pp_project_revision ON project_profiles(project_id, revision DESC);`);
}
function createProfileAudit(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS profile_audit(
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    action TEXT NOT NULL,
    field TEXT NOT NULL,
    actor TEXT NOT NULL,
    reason TEXT NOT NULL,
    created_at TEXT NOT NULL
  ) STRICT;`);
}
function applyProfileSchema(db) {
  createProjectProfiles(db);
  createProfileAudit(db);
}

// src/schema-consumption.ts
function createRevisionLifecycles(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS revision_lifecycles(
    knowledge_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    lifecycle TEXT NOT NULL CHECK(lifecycle IN ('CANDIDATE','ACTIVE','WITHDRAWN')),
    activation TEXT,
    decided_by TEXT,
    decision_ref TEXT,
    decided_at TEXT,
    PRIMARY KEY(knowledge_id, revision)
  ) STRICT;`);
}
function createConsumptionLicenses(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS consumption_licenses(
    license_id TEXT PRIMARY KEY,
    knowledge_id TEXT,
    revision INTEGER,
    subject TEXT,
    role TEXT,
    purpose TEXT,
    region TEXT,
    project_id TEXT,
    not_before TEXT,
    not_after TEXT,
    document TEXT NOT NULL,
    created_at TEXT NOT NULL
  ) STRICT;`);
  db.exec(`CREATE INDEX IF NOT EXISTS consumption_licenses_by_revision ON consumption_licenses(knowledge_id, revision);`);
}
function applyConsumptionSchema(db) {
  createRevisionLifecycles(db);
  createConsumptionLicenses(db);
}

// src/consumption/consumption-store.ts
import { createHash as createHash2 } from "node:crypto";
function toLifecycleRecord(row) {
  return {
    knowledgeId: String(row.knowledge_id),
    revision: Number(row.revision),
    lifecycle: String(row.lifecycle),
    activation: row.activation === null ? null : JSON.parse(String(row.activation)),
    decidedBy: String(row.decided_by),
    decisionRef: String(row.decision_ref),
    decidedAt: String(row.decided_at)
  };
}
function toLicenseRecord(row) {
  return {
    licenseId: String(row.license_id),
    knowledgeId: String(row.knowledge_id),
    revision: Number(row.revision),
    license: JSON.parse(String(row.document)),
    createdAt: String(row.created_at)
  };
}
function licenseIdOf(document) {
  return createHash2("sha256").update(document).digest("hex");
}
function createConsumptionStore(db) {
  const putLifecycle = db.prepare(
    `INSERT INTO revision_lifecycles(knowledge_id,revision,lifecycle,activation,decided_by,decision_ref,decided_at)
     VALUES(?,?,?,?,?,?,?)
     ON CONFLICT(knowledge_id,revision) DO UPDATE SET
       lifecycle=excluded.lifecycle,activation=excluded.activation,
       decided_by=excluded.decided_by,decision_ref=excluded.decision_ref,decided_at=excluded.decided_at`
  );
  const getLifecycle = db.prepare("SELECT * FROM revision_lifecycles WHERE knowledge_id=? AND revision=?");
  const hasLicense = db.prepare("SELECT 1 AS present FROM consumption_licenses WHERE license_id=?");
  const insertLicense = db.prepare(
    `INSERT INTO consumption_licenses(license_id,knowledge_id,revision,subject,role,purpose,region,project_id,not_before,not_after,document,created_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`
  );
  const listLicenses = db.prepare(
    "SELECT * FROM consumption_licenses WHERE knowledge_id=? AND revision=? ORDER BY created_at, license_id"
  );
  return {
    lifecyclePut(record) {
      putLifecycle.run(
        record.knowledgeId,
        record.revision,
        record.lifecycle,
        record.activation === null ? null : canonical(record.activation),
        record.decidedBy,
        record.decisionRef,
        record.decidedAt
      );
    },
    lifecycleGet(knowledgeId, revision) {
      const row = getLifecycle.get(knowledgeId, revision);
      return row === void 0 ? void 0 : toLifecycleRecord(row);
    },
    licenseInsert(knowledgeId, license, createdAt) {
      const document = canonical(license);
      const licenseId = licenseIdOf(document);
      if (hasLicense.get(licenseId) !== void 0) return { licenseId, inserted: false };
      insertLicense.run(
        licenseId,
        knowledgeId,
        license.revision,
        license.subject,
        license.role,
        license.purpose,
        license.region,
        license.projectId ?? null,
        license.notBefore,
        license.notAfter,
        document,
        createdAt
      );
      return { licenseId, inserted: true };
    },
    licenseList(knowledgeId, revision) {
      return listLicenses.all(knowledgeId, revision).map(toLicenseRecord);
    }
  };
}

// src/schema-business-owners.ts
function applyBusinessOwnerSchema(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS business_owner_bindings(
    binding_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    owner TEXT NOT NULL,
    purpose TEXT NOT NULL DEFAULT '',
    org_id TEXT NOT NULL DEFAULT '',
    region TEXT NOT NULL DEFAULT '',
    bound_by TEXT NOT NULL,
    bound_at TEXT NOT NULL,
    valid_until TEXT,
    revoked_at TEXT
  ) STRICT;`);
  db.exec("CREATE INDEX IF NOT EXISTS bob_project_purpose ON business_owner_bindings(project_id,purpose);");
}

// src/consumption/business-owners.ts
import { createHash as createHash3 } from "node:crypto";
function bindingIdOf(input, purpose, orgId, region) {
  return createHash3("sha256").update(canonical({ projectId: input.projectId, owner: input.owner, purpose, orgId, region })).digest("hex");
}
function bindingError(code) {
  return Object.assign(new Error(code), { code });
}
function required(value, field) {
  if (typeof value !== "string" || value.trim() === "" || value.length > 160) {
    throw bindingError(`KNOWLEDGE_BUSINESS_OWNER_INVALID:${field}`);
  }
  return value.trim();
}
function optional(value, field) {
  if (value === void 0) return "";
  if (typeof value !== "string" || value.trim() === "" || value.length > 160) {
    throw bindingError(`KNOWLEDGE_BUSINESS_OWNER_INVALID:${field}`);
  }
  return value.trim();
}
function decode(row) {
  return {
    bindingId: String(row.binding_id),
    projectId: String(row.project_id),
    owner: String(row.owner),
    purpose: String(row.purpose),
    orgId: String(row.org_id),
    region: String(row.region),
    boundBy: String(row.bound_by),
    boundAt: String(row.bound_at),
    ...row.valid_until === null || row.valid_until === void 0 ? {} : { validUntil: String(row.valid_until) },
    ...row.revoked_at === null || row.revoked_at === void 0 ? {} : { revokedAt: String(row.revoked_at) }
  };
}
function createBusinessOwnerBindingStore(db) {
  const upsert = db.prepare(
    `INSERT INTO business_owner_bindings(binding_id,project_id,owner,purpose,org_id,region,bound_by,bound_at,valid_until,revoked_at)
     VALUES(?,?,?,?,?,?,?,?,?,NULL)
     ON CONFLICT(binding_id) DO UPDATE SET
       bound_by=excluded.bound_by,bound_at=excluded.bound_at,valid_until=excluded.valid_until,revoked_at=NULL`
  );
  const revokeStmt = db.prepare(
    "UPDATE business_owner_bindings SET revoked_at=? WHERE project_id=? AND owner=? AND purpose=? AND revoked_at IS NULL"
  );
  const byProject = db.prepare(
    `SELECT DISTINCT owner FROM business_owner_bindings
     WHERE project_id=? AND revoked_at IS NULL AND (valid_until IS NULL OR valid_until>=?) ORDER BY owner`
  );
  const byProjectPurpose = db.prepare(
    `SELECT DISTINCT owner FROM business_owner_bindings
     WHERE project_id=? AND revoked_at IS NULL AND (valid_until IS NULL OR valid_until>=?)
       AND (purpose='' OR purpose=?) ORDER BY owner`
  );
  const selectAll = db.prepare(
    "SELECT * FROM business_owner_bindings ORDER BY project_id,purpose,owner"
  );
  const ownersFor = (projectId, purpose) => {
    const today = (/* @__PURE__ */ new Date()).toISOString().slice(0, 10);
    const rows = purpose === void 0 ? byProject.all(projectId, today) : byProjectPurpose.all(projectId, today, purpose);
    return rows.length ? rows.map((row) => String(row.owner)) : void 0;
  };
  return {
    bind(input, at) {
      const projectId = required(input.projectId, "projectId");
      const owner = required(input.owner, "owner");
      const boundBy = required(input.boundBy, "boundBy");
      const purpose = optional(input.purpose, "purpose");
      const orgId = optional(input.orgId, "orgId");
      const region = optional(input.region, "region");
      if (input.validUntil !== void 0 && Number.isNaN(Date.parse(input.validUntil))) {
        throw bindingError("KNOWLEDGE_BUSINESS_OWNER_INVALID:validUntil");
      }
      const validUntil = input.validUntil === void 0 ? null : input.validUntil;
      const bindingId = bindingIdOf(input, purpose, orgId, region);
      upsert.run(bindingId, projectId, owner, purpose, orgId, region, boundBy, at, validUntil);
      return {
        bindingId,
        projectId,
        owner,
        purpose,
        orgId,
        region,
        boundBy,
        boundAt: at,
        ...validUntil === null ? {} : { validUntil }
      };
    },
    revoke(projectId, owner, purpose, at) {
      return Number(revokeStmt.run(at, projectId, owner, purpose).changes) === 1;
    },
    ownersFor,
    list(filter = {}) {
      return selectAll.all().map(decode).filter((row) => (filter.projectId === void 0 || row.projectId === filter.projectId) && (filter.purpose === void 0 || row.purpose === filter.purpose || row.purpose === ""));
    },
    resolver() {
      return ownersFor;
    }
  };
}

// src/usage/usage-facts.ts
var USAGE_FACT_KINDS = /* @__PURE__ */ new Set([
  "RECALLED",
  "CANDIDATE_SELECTED",
  "CONTEXT_LOADED",
  "CITED",
  "ARTIFACT_ADOPTED",
  "HUMAN_CORRECTED",
  "FINAL_OUTCOME"
]);
function isBlank(value) {
  return value.trim() === "";
}
function deepFreeze(value) {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}
function buildUsageFact(input) {
  if (!USAGE_FACT_KINDS.has(input.kind)) return null;
  if (isBlank(input.factId) || isBlank(input.runId) || isBlank(input.roleId)) return null;
  const knowledge = input.knowledge === void 0 ? void 0 : { knowledgeId: input.knowledge.knowledgeId, revision: input.knowledge.revision };
  const artifact = input.artifact === void 0 ? void 0 : { artifactId: input.artifact.artifactId, revision: input.artifact.revision };
  const scope = input.scope === void 0 ? void 0 : {
    ...input.scope.scenarioId !== void 0 && !isBlank(input.scope.scenarioId) ? { scenarioId: input.scope.scenarioId } : {},
    ...input.scope.edcFamily !== void 0 && !isBlank(input.scope.edcFamily) ? { edcFamily: input.scope.edcFamily } : {},
    ...input.scope.purpose !== void 0 && !isBlank(input.scope.purpose) ? { purpose: input.scope.purpose } : {}
  };
  const observation = input.observation.observed ? { observed: true, at: input.observation.at, evidenceRef: input.observation.evidenceRef } : { observed: false };
  return deepFreeze({
    factId: input.factId,
    kind: input.kind,
    runId: input.runId,
    roleId: input.roleId,
    knowledge,
    artifact,
    ...scope === void 0 || Object.keys(scope).length === 0 ? {} : { scope },
    observation
  });
}

// src/usage/usage-fact-ledger.ts
var USAGE_FACT_KINDS2 = /* @__PURE__ */ new Set([
  "RECALLED",
  "CANDIDATE_SELECTED",
  "CONTEXT_LOADED",
  "CITED",
  "ARTIFACT_ADOPTED",
  "HUMAN_CORRECTED",
  "FINAL_OUTCOME"
]);
function applyUsageFactLedgerSchema(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS knowledge_usage_facts(
    fact_id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK(kind IN ('RECALLED','CANDIDATE_SELECTED','CONTEXT_LOADED','CITED','ARTIFACT_ADOPTED','HUMAN_CORRECTED','FINAL_OUTCOME')),
    run_id TEXT NOT NULL,
    role_id TEXT NOT NULL,
    knowledge_id TEXT NOT NULL DEFAULT '',
    knowledge_revision INTEGER NOT NULL DEFAULT 0,
    artifact_id TEXT NOT NULL DEFAULT '',
    artifact_revision INTEGER NOT NULL DEFAULT 0,
    observed INTEGER NOT NULL CHECK(observed IN (0,1)),
    observed_at TEXT,
    evidence_ref TEXT,
    created_at TEXT NOT NULL
  ) STRICT;
  CREATE UNIQUE INDEX IF NOT EXISTS kuf_natural
    ON knowledge_usage_facts(run_id,kind,role_id,knowledge_id,knowledge_revision,artifact_id,artifact_revision);
  CREATE INDEX IF NOT EXISTS kuf_run ON knowledge_usage_facts(run_id);
  -- KNW-13\uFF1A\u8FD0\u884C\u8303\u56F4\u7EF4\u5EA6\u72EC\u7ACB\u6210\u8868\uFF08\u573A\u666F/EDC \u65CF/\u7528\u9014\uFF09\uFF1B\u7F3A\u89C2\u6D4B\u843D\u7A7A\u4E32\uFF0C\u8BFB\u56DE\u4E0D\u8865\u503C\u3002
  CREATE TABLE IF NOT EXISTS knowledge_usage_fact_scope(
    fact_id TEXT PRIMARY KEY,
    scenario_id TEXT NOT NULL DEFAULT '',
    edc_family TEXT NOT NULL DEFAULT '',
    purpose TEXT NOT NULL DEFAULT ''
  );`);
}
function isBlank2(value) {
  return value.trim() === "";
}
function createUsageFactLedger(db, options = {}) {
  applyUsageFactLedgerSchema(db);
  const now = options.now ?? (() => (/* @__PURE__ */ new Date()).toISOString());
  return {
    record(fact) {
      if (!fact || !USAGE_FACT_KINDS2.has(fact.kind)) throw new Error("USAGE_FACT_INVALID");
      if (isBlank2(fact.factId) || isBlank2(fact.runId) || isBlank2(fact.roleId)) throw new Error("USAGE_FACT_INVALID");
      const result = db.prepare(
        "INSERT OR IGNORE INTO knowledge_usage_facts(fact_id,kind,run_id,role_id,knowledge_id,knowledge_revision,artifact_id,artifact_revision,observed,observed_at,evidence_ref,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)"
      ).run(
        fact.factId,
        fact.kind,
        fact.runId,
        fact.roleId,
        fact.knowledge?.knowledgeId ?? "",
        fact.knowledge?.revision ?? 0,
        fact.artifact?.artifactId ?? "",
        fact.artifact?.revision ?? 0,
        fact.observation.observed ? 1 : 0,
        fact.observation.observed ? fact.observation.at : null,
        fact.observation.observed ? fact.observation.evidenceRef : null,
        now()
      );
      db.prepare(
        "INSERT OR IGNORE INTO knowledge_usage_fact_scope(fact_id,scenario_id,edc_family,purpose) VALUES(?,?,?,?)"
      ).run(
        fact.factId,
        fact.scope?.scenarioId ?? "",
        fact.scope?.edcFamily ?? "",
        fact.scope?.purpose ?? ""
      );
      return Number(result.changes) === 1;
    },
    list(runId) {
      if (isBlank2(runId)) throw new Error("USAGE_FACT_INVALID");
      const rows = db.prepare(
        `SELECT f.*, s.scenario_id AS scope_scenario_id, s.edc_family AS scope_edc_family,
             s.purpose AS scope_purpose
           FROM knowledge_usage_facts f
           LEFT JOIN knowledge_usage_fact_scope s ON s.fact_id = f.fact_id
           WHERE f.run_id=? ORDER BY f.created_at, f.fact_id`
      ).all(runId);
      const facts = [];
      for (const row of rows) {
        const observed = Number(row.observed) === 1;
        const scope = {
          ...String(row.scope_scenario_id ?? "") !== "" ? { scenarioId: String(row.scope_scenario_id) } : {},
          ...String(row.scope_edc_family ?? "") !== "" ? { edcFamily: String(row.scope_edc_family) } : {},
          ...String(row.scope_purpose ?? "") !== "" ? { purpose: String(row.scope_purpose) } : {}
        };
        const fact = buildUsageFact({
          factId: String(row.fact_id),
          kind: String(row.kind),
          runId: String(row.run_id),
          roleId: String(row.role_id),
          ...String(row.knowledge_id) !== "" ? { knowledge: { knowledgeId: String(row.knowledge_id), revision: Number(row.knowledge_revision) } } : {},
          ...String(row.artifact_id) !== "" ? { artifact: { artifactId: String(row.artifact_id), revision: Number(row.artifact_revision) } } : {},
          ...Object.keys(scope).length === 0 ? {} : { scope },
          observation: observed ? { observed: true, at: String(row.observed_at), evidenceRef: String(row.evidence_ref) } : { observed: false }
        });
        if (fact) facts.push(fact);
      }
      return facts;
    }
  };
}

// src/role-cards/role-dictionary.v1.ts
var ROLE_DICTIONARY_V1 = {
  schema: "dsh.role-dictionary/1",
  version: "1.0.0",
  owner: "platform.knowledge-curator",
  approval: { business: "clinical.pm", qa: "clinical.qa", status: "pending" },
  requiredRoleIds: ["clinical.dbd", "clinical.dm", "clinical.stats", "clinical.medical", "clinical.pm"],
  roles: [
    {
      id: "clinical.pm",
      names: { zh: "\u4E34\u5E8A\u9879\u76EE\u7ECF\u7406", en: "Clinical Project Manager" },
      phase: "R1",
      digitization: "digital",
      note: "\u9996\u671F\u7531\u7F16\u6392\u8005\u517C\u4EFB"
    },
    {
      id: "clinical.dm-lead",
      names: { zh: "\u6570\u636E\u7BA1\u7406\u8D1F\u8D23\u4EBA", en: "Data Management Lead" },
      phase: "R1",
      digitization: "digital",
      note: "\u9996\u671F\u65B0\u589E"
    },
    {
      id: "clinical.dm",
      names: { zh: "\u6570\u636E\u7BA1\u7406\u5458", en: "Clinical Data Manager" },
      phase: "R1",
      digitization: "digital",
      note: "\u9996\u671F\u6CBF\u7528"
    },
    {
      id: "clinical.dm-programmer",
      names: { zh: "\u6570\u636E\u7F16\u7A0B\u5458", en: "DM Applications Programmer" },
      phase: "R1",
      digitization: "digital",
      note: "\u9996\u671F\u65B0\u589E\uFF0C\u751F\u4EA7\u8005"
    },
    {
      id: "clinical.dbd",
      names: { zh: "\u6570\u636E\u5E93\u8BBE\u8BA1\u5E08", en: "Database Designer" },
      phase: "R1",
      digitization: "digital",
      note: "\u9996\u671F\u6CBF\u7528\uFF1B\u516C\u53F8\u5168\u79F0\u5F85\u786E\u8BA4\uFF08eCRF/CRF\uFF09\uFF0C\u4E0D\u5F97\u6309\u7F29\u5199\u5206\u914D\u6743\u9650"
    },
    {
      id: "clinical.qc",
      names: { zh: "\u72EC\u7ACB QC", en: "Independent QC Programmer" },
      phase: "R1",
      digitization: "digital",
      note: "\u9996\u671F\u65B0\u589E"
    },
    {
      id: "clinical.stats",
      names: { zh: "\u751F\u7269\u7EDF\u8BA1\u5E08", en: "Biostatistician" },
      phase: "R1",
      digitization: "digital",
      note: "\u9996\u671F\u6CBF\u7528\uFF0C\u4F1A\u8BCA"
    },
    {
      id: "clinical.medical",
      names: { zh: "\u533B\u5B66\u5BA1\u6838\u5458", en: "Medical Monitor" },
      phase: "R1",
      digitization: "digital",
      note: "\u9996\u671F\u6CBF\u7528\uFF1B\u4EBA\u7684\u88C1\u5B9A\u4FDD\u7559"
    },
    {
      id: "clinical.edc-builder",
      names: { zh: "EDC \u6784\u5EFA\u5E08", en: "EDC Build Programmer" },
      phase: "R2",
      digitization: "digital",
      note: "\u4E8C\u671F\uFF0C\u968F EDC \u9002\u914D\u5668"
    },
    {
      id: "clinical.stat-programmer",
      names: { zh: "\u7EDF\u8BA1\u7F16\u7A0B\u5458", en: "Statistical Programmer" },
      phase: "R2",
      digitization: "digital",
      note: "\u4E8C\u671F"
    },
    {
      id: "clinical.coder",
      names: { zh: "\u533B\u5B66\u7F16\u7801\u5458", en: "Medical Coder" },
      phase: "R3",
      digitization: "digital",
      note: "\u4E09\u671F"
    },
    {
      id: "clinical.medical-writer",
      names: { zh: "\u533B\u5B66\u64B0\u5199", en: "Medical Writer" },
      phase: "R3",
      digitization: "digital",
      note: "\u4E09\u671F"
    },
    {
      id: "clinical.qa",
      names: { zh: "\u8D28\u91CF\u4FDD\u8BC1", en: "QA" },
      phase: "R1",
      digitization: "human",
      note: "\u4EBA\uFF1B\u6570\u5B57\u4FA7\u53EA\u505A\u53EF\u8FFD\u6EAF\u6027\u9884\u68C0"
    },
    {
      id: "clinical.pv",
      names: { zh: "\u836F\u7269\u8B66\u6212", en: "Pharmacovigilance" },
      phase: "excluded",
      digitization: "excluded",
      note: "\u4E0D\u7EB3\u5165\uFF08\u72EC\u7ACB\u6743\u9650\uFF0C\u89C1\u89D2\u8272\u57FA\u7EBF\uFF09"
    },
    {
      id: "platform.orchestrator",
      names: { zh: "\u7F16\u6392\u8005", en: "Orchestrator" },
      phase: "R1",
      digitization: "platform-role",
      note: "\u8BFB\u76EE\u6807\u4E0E\u8F93\u5165\uFF0C\u51FA\u7F16\u6392\u8BA1\u5212\uFF1B\u5BF9\u7528\u6237\u662F\u552F\u4E00\u7684\u58F0\u97F3\uFF0C\u8BA1\u5212\u4EA4\u63A7\u5236\u9762\u6821\u9A8C\u5E76\u6267\u884C"
    },
    {
      id: "platform.knowledge-curator",
      names: { zh: "\u77E5\u8BC6\u5DE5\u7A0B\u5E08", en: "Knowledge Curator" },
      phase: "R1",
      digitization: "platform-role",
      note: "\u8D77\u8349\u89D2\u8272\u7ECF\u9A8C\u3001\u5206\u8BCA\u5019\u9009\u3001\u63D0\u51FA\u8986\u76D6\u7F3A\u53E3\uFF1B\u7528\u4F8B\u767B\u8BB0\u987B\u5177\u540D\u4EBA\u5DE5\u6279\u51C6\u5E76\u7B7E\u7248\u672C"
    },
    {
      id: "platform.validator",
      names: { zh: "\u72EC\u7ACB\u9A8C\u8BC1\u6267\u884C\u4F53", en: "Validator" },
      phase: "R1",
      digitization: "platform-role",
      note: "\u8DD1\u5957\u4EF6\u3001\u51FA\u56DE\u6267"
    },
    {
      id: "platform.release-manager",
      names: { zh: "\u53D1\u5E03\u7BA1\u7406", en: "Release Manager" },
      phase: "R1",
      digitization: "platform-role",
      note: "\u5E94\u7528\u6FC0\u6D3B\u540E\u5728\u5DF2\u6279\u51C6\u8303\u56F4\u5185\u7F6E\u9ED8\u8BA4\u6307\u9488\u3001\u7070\u5EA6\u3001\u56DE\u6EDA"
    }
  ]
};

// src/retrieval/retrieval-call-ledger.ts
var RETRIEVAL_DICTIONARY_VERSION = ROLE_DICTIONARY_V1.schema;
var RETRIEVAL_CALL_INVALID = "RETRIEVAL_CALL_INVALID";
var isBlank3 = (value) => value.trim() === "";
function applyRetrievalCallSchema(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS knowledge_retrieval_calls(
    call_id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    role_id TEXT NOT NULL,
    bind_id TEXT NOT NULL DEFAULT '',
    snapshot_digest TEXT NOT NULL,
    query TEXT NOT NULL DEFAULT '',
    filters TEXT NOT NULL DEFAULT '{}',
    dictionary_version TEXT NOT NULL,
    retrieval_version TEXT NOT NULL,
    result_digest TEXT NOT NULL,
    hits TEXT NOT NULL DEFAULT '[]',
    loaded TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS krc_run ON knowledge_retrieval_calls(run_id);`);
}
function createRetrievalCallLedger(db) {
  applyRetrievalCallSchema(db);
  return {
    record(call) {
      if (!call || isBlank3(call.callId) || isBlank3(call.runId) || isBlank3(call.roleId)) {
        throw new Error(RETRIEVAL_CALL_INVALID);
      }
      const result = db.prepare(
        "INSERT OR IGNORE INTO knowledge_retrieval_calls(call_id,run_id,role_id,bind_id,snapshot_digest,query,filters,dictionary_version,retrieval_version,result_digest,hits,loaded,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)"
      ).run(
        call.callId,
        call.runId,
        call.roleId,
        call.bindId ?? "",
        call.snapshotDigest,
        call.query ?? "",
        call.filters,
        call.dictionaryVersion,
        call.retrievalVersion,
        call.resultDigest,
        JSON.stringify(call.hits),
        JSON.stringify(call.loaded),
        call.at
      );
      return Number(result.changes) === 1;
    },
    list(runId) {
      if (isBlank3(runId)) throw new Error(RETRIEVAL_CALL_INVALID);
      const rows = db.prepare("SELECT * FROM knowledge_retrieval_calls WHERE run_id=? ORDER BY created_at,call_id").all(runId);
      return rows.map((row) => ({
        callId: String(row.call_id),
        runId: String(row.run_id),
        roleId: String(row.role_id),
        ...String(row.bind_id) !== "" ? { bindId: String(row.bind_id) } : {},
        snapshotDigest: String(row.snapshot_digest),
        query: String(row.query),
        filters: String(row.filters),
        dictionaryVersion: String(row.dictionary_version),
        retrievalVersion: String(row.retrieval_version),
        resultDigest: String(row.result_digest),
        hits: JSON.parse(String(row.hits)),
        loaded: JSON.parse(String(row.loaded)),
        at: String(row.created_at)
      }));
    }
  };
}

// src/revocation/watermark.ts
function applyRegionWatermarkSchema(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS knowledge_region_watermarks(
    org_id TEXT NOT NULL,
    region TEXT NOT NULL,
    watermark INTEGER NOT NULL,
    recorded_at TEXT NOT NULL,
    PRIMARY KEY(org_id, region)
  ) STRICT;`);
}
function regionWatermarkState(db, orgId, region) {
  applyRegionWatermarkSchema(db);
  const row = db.prepare(
    "SELECT COUNT(*) AS revocations, COALESCE(MAX(watermark),0) AS floor FROM knowledge_release_tombstones WHERE org_id=? AND region=?"
  ).get(orgId, region);
  const recorded = db.prepare("SELECT watermark FROM knowledge_region_watermarks WHERE org_id=? AND region=?").get(orgId, region);
  return {
    revocations: Number(row?.revocations ?? 0),
    floor: Number(row?.floor ?? 0),
    ...recorded !== void 0 ? { watermark: Number(recorded.watermark) } : {},
    enrolled: recorded !== void 0
  };
}
function regionWatermarkRecord(db, orgId, region, watermark, recordedAt) {
  if (!Number.isSafeInteger(watermark) || watermark < 0) throw new Error("KNOWLEDGE_WATERMARK_INVALID");
  applyRegionWatermarkSchema(db);
  const result = db.prepare(
    "INSERT INTO knowledge_region_watermarks(org_id,region,watermark,recorded_at) VALUES(?,?,?,?) ON CONFLICT(org_id,region) DO UPDATE SET watermark=excluded.watermark, recorded_at=excluded.recorded_at WHERE excluded.watermark > knowledge_region_watermarks.watermark"
  ).run(orgId, region, watermark, recordedAt);
  const current = db.prepare("SELECT watermark FROM knowledge_region_watermarks WHERE org_id=? AND region=?").get(orgId, region);
  return { watermark: Number(current?.watermark ?? watermark), raised: Number(result.changes) === 1 };
}

// src/learning/learning-budget-schema.ts
var LEARNING_BUDGET_DEFAULT_CAP_PCT = 20;
var LEARNING_BUDGET_MAX_CAP_PCT = 100;
function applyLearningBudgetSchema(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS learning_budget(
    scope_id TEXT PRIMARY KEY,
    total_cases INTEGER NOT NULL CHECK(total_cases >= 0),
    succeeded_cases INTEGER NOT NULL CHECK(succeeded_cases >= 0),
    cap_pct INTEGER NOT NULL CHECK(cap_pct > 0 AND cap_pct <= ${LEARNING_BUDGET_MAX_CAP_PCT}),
    updated_at TEXT NOT NULL
  ) STRICT;`);
}
function readRow(db, scopeId) {
  const row = db.prepare("SELECT scope_id, total_cases, succeeded_cases, cap_pct, updated_at FROM learning_budget WHERE scope_id=?").get(scopeId);
  if (!row) return void 0;
  const totalCases = Number(row.total_cases);
  const succeededCases = Number(row.succeeded_cases);
  const capPct = Number(row.cap_pct);
  return {
    scopeId: String(row.scope_id),
    totalCases,
    succeededCases,
    capPct,
    maxSucceededCases: Math.floor(totalCases * capPct / 100),
    updatedAt: String(row.updated_at)
  };
}
function createLearningBudgetGate(db, options) {
  const scopeId = options.scopeId;
  if (typeof scopeId !== "string" || !scopeId) throw new Error("LEARNING_BUDGET_INVALID");
  if (!Number.isSafeInteger(options.totalCases) || options.totalCases < 0) throw new Error("LEARNING_BUDGET_INVALID");
  const capPct = options.capPct ?? LEARNING_BUDGET_DEFAULT_CAP_PCT;
  if (!Number.isSafeInteger(capPct) || capPct <= 0 || capPct > LEARNING_BUDGET_MAX_CAP_PCT)
    throw new Error("LEARNING_BUDGET_INVALID");
  const now = options.now ?? (() => (/* @__PURE__ */ new Date()).toISOString());
  db.prepare(
    "INSERT INTO learning_budget(scope_id, total_cases, succeeded_cases, cap_pct, updated_at) VALUES(?,?,?,?,?) ON CONFLICT(scope_id) DO NOTHING"
  ).run(scopeId, options.totalCases, 0, capPct, now());
  const current = () => {
    const row = readRow(db, scopeId);
    if (!row) throw new Error("LEARNING_BUDGET_NOT_FOUND");
    return row;
  };
  return {
    tryReserveSucceeded() {
      const row = current();
      if (row.succeededCases + 1 > row.maxSucceededCases) return false;
      const result = db.prepare("UPDATE learning_budget SET succeeded_cases=?, updated_at=? WHERE scope_id=? AND succeeded_cases=?").run(row.succeededCases + 1, now(), scopeId, row.succeededCases);
      return Number(result.changes) === 1;
    },
    releaseSucceeded() {
      const row = current();
      if (row.succeededCases <= 0) return;
      db.prepare("UPDATE learning_budget SET succeeded_cases=?, updated_at=? WHERE scope_id=? AND succeeded_cases=?").run(row.succeededCases - 1, now(), scopeId, row.succeededCases);
    },
    snapshot() {
      return current();
    }
  };
}

// src/profile/confirm.ts
function profileConfirmError(code, message) {
  return Object.assign(new Error(message), { code });
}
function maxRevisionOf(db, projectId) {
  const row = db.prepare("SELECT COALESCE(MAX(revision),0) AS max_revision FROM project_profiles WHERE project_id=?").get(projectId);
  return row && typeof row === "object" && "max_revision" in row ? Number(row.max_revision) : 0;
}
function rowToRecord(projectId, revision, row) {
  let document;
  try {
    document = JSON.parse(String(row.document));
  } catch {
    throw profileConfirmError("PROFILE_DOCUMENT_CORRUPT", `\u6863\u6848\u4FEE\u8BA2 ${projectId}@${revision} \u6587\u6863\u4E0D\u53EF\u89E3\u6790`);
  }
  return {
    projectId,
    revision,
    document: parseProjectProfile(document),
    inputDigest: String(row.input_digest),
    protocolVersion: String(row.protocol_version),
    alsVersion: String(row.als_version),
    status: row.status === "confirmed" ? "confirmed" : "draft",
    actor: String(row.actor),
    createdAt: String(row.created_at)
  };
}
function readRevision(db, projectId, revision) {
  const row = db.prepare("SELECT document,input_digest,protocol_version,als_version,status,actor,created_at FROM project_profiles WHERE project_id=? AND revision=?").get(projectId, revision);
  if (!row || typeof row !== "object") return void 0;
  return rowToRecord(projectId, revision, row);
}
function confirmProfile(db, input) {
  identifier(input.projectId);
  identifier(input.actor);
  if (!Number.isSafeInteger(input.revision) || input.revision < 1)
    throw profileConfirmError("PROFILE_REVISION_INVALID", "revision \u5FC5\u987B\u4E3A\u6B63\u6574\u6570");
  if (typeof input.reason !== "string" || !input.reason.trim() || input.reason.length > 512)
    throw profileConfirmError("PROFILE_INVALID", "\u786E\u8BA4\u539F\u56E0\u5FC5\u987B\u4E3A\u975E\u7A7A\u4E14\u4E0D\u8D85\u8FC7 512 \u5B57\u7B26\u7684\u5B57\u7B26\u4E32");
  const existing = readRevision(db, input.projectId, input.revision);
  if (!existing) throw profileConfirmError("PROFILE_REVISION_NOT_FOUND", `\u6863\u6848\u4FEE\u8BA2\u4E0D\u5B58\u5728: ${input.projectId}@${input.revision}`);
  if (input.revision !== maxRevisionOf(db, input.projectId))
    throw profileConfirmError("PROFILE_REVISION_NOT_LATEST", `\u53EA\u6709\u6700\u65B0\u4FEE\u8BA2\u53EF\u786E\u8BA4: ${input.projectId}@${input.revision}`);
  if (existing.actor === input.actor) throw profileConfirmError("PROFILE_CONFIRM_SELF_APPROVAL", "\u672C\u4EBA\u4E0D\u80FD\u786E\u8BA4\u81EA\u5DF1\u4EA7\u51FA\u7684\u6863\u6848\u4FEE\u8BA2");
  if (existing.status === "confirmed") return existing;
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare("UPDATE project_profiles SET status='confirmed' WHERE project_id=? AND revision=?").run(input.projectId, input.revision);
    db.prepare("INSERT INTO profile_audit(project_id,revision,action,field,actor,reason,created_at) VALUES(?,?,?,?,?,?,?)").run(
      input.projectId,
      input.revision,
      "confirm",
      "",
      input.actor,
      input.reason,
      (/* @__PURE__ */ new Date()).toISOString()
    );
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  const confirmed = readRevision(db, input.projectId, input.revision);
  if (!confirmed) throw profileConfirmError("PROFILE_REVISION_NOT_FOUND", `\u6863\u6848\u4FEE\u8BA2\u4E0D\u5B58\u5728: ${input.projectId}@${input.revision}`);
  return confirmed;
}
function resolveRetrievalProfile(db, projectId) {
  identifier(projectId);
  const latest = maxRevisionOf(db, projectId);
  if (latest === 0) return void 0;
  const confirmedRow = db.prepare("SELECT revision FROM project_profiles WHERE project_id=? AND status='confirmed' ORDER BY revision DESC LIMIT 1").get(projectId);
  const confirmedRevision = confirmedRow && typeof confirmedRow === "object" && "revision" in confirmedRow ? Number(confirmedRow.revision) : 0;
  const chosenRevision = confirmedRevision > 0 ? confirmedRevision : latest;
  const record = readRevision(db, projectId, chosenRevision);
  if (!record) throw profileConfirmError("PROFILE_REVISION_NOT_FOUND", `\u6863\u6848\u4FEE\u8BA2\u4E0D\u5B58\u5728: ${projectId}@${chosenRevision}`);
  return {
    profile: record.document,
    revision: chosenRevision,
    status: record.status,
    ...chosenRevision < latest ? { pendingRevision: latest } : {}
  };
}

// src/applicability/boundary.ts
function normalizeTokens(values) {
  return [...new Set(values.map((value) => value.normalize("NFKC").trim().toLowerCase()))].sort();
}
function applicabilityBoundaryOf(value) {
  const meta = value.cardMeta;
  if (!meta) return null;
  return { pageSet: normalizeTokens(meta.appliesTo.pageSet), edcFamilies: normalizeTokens(meta.appliesTo.edcFamilies) };
}
var sameTokens = (left, right) => left.length === right.length && left.every((value, index) => value === right[index]);
function sameApplicabilityBoundary(left, right) {
  const a = applicabilityBoundaryOf(left);
  const b = applicabilityBoundaryOf(right);
  if (a === null || b === null) return a === b;
  return sameTokens(a.pageSet, b.pageSet) && sameTokens(a.edcFamilies, b.edcFamilies);
}

// src/store.ts
var APPLICATION_ID = 1162038091;
var AUDIT_GENESIS = createHash4("sha256").update("knowledge-audit-genesis-v12").digest("hex");
function auditEventHash(prevHash, id, revision, operation, details, createdAt) {
  return createHash4("sha256").update(`${prevHash}|${id}|${revision}|${operation}|${details}|${createdAt}`).digest("hex");
}
var AUDIT_ANCHOR_INTERVAL = 128;
var entryFingerprint = (entry) => JSON.stringify([entry.kind, entry.storeId, entry.at, entry.kind === "anchor" && entry.anchor ? entry.anchor.anchorId : null, entry.ticket ?? null, entry.reason]);
var ANCHOR_FAULT_CODES = /* @__PURE__ */ new Set([
  "KNOWLEDGE_AUDIT_ANCHOR_FILE_UNREADABLE",
  "KNOWLEDGE_AUDIT_ANCHOR_FILE_BROKEN",
  "KNOWLEDGE_AUDIT_ANCHOR_STORE_MISMATCH",
  "KNOWLEDGE_AUDIT_ANCHOR_REPLAY",
  "KNOWLEDGE_AUDIT_ANCHOR_FILE_TRUNCATED",
  "KNOWLEDGE_AUDIT_ANCHOR_FILE_REWRITTEN"
]);
var anchorFaultCode = (error) => {
  const code = error instanceof Error ? error.message : "";
  return ANCHOR_FAULT_CODES.has(code) ? code : "KNOWLEDGE_AUDIT_ANCHOR_UNWRITABLE";
};
var SCHEMA_VERSION = 21;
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
  const orgId = body.orgId ?? "default", region = body.region ?? "default";
  for (const facet of TAG_FACETS) for (const value of body[facet]) write(orgId, region, id, revision, facet, value);
}
function translationIdentity(value) {
  return value.i18n?.translation === void 0 ? "" : canonical(value.i18n.translation);
}
function decodeValidationTask(row) {
  return {
    taskId: String(row.task_id),
    idempotencyKey: String(row.idempotency_key),
    pluginId: String(row.plugin_id),
    orgId: String(row.org_id),
    region: String(row.region),
    ...row.project_id !== null ? { projectId: String(row.project_id) } : {},
    knowledgeId: String(row.knowledge_id),
    revision: Number(row.revision),
    candidateDigest: String(row.candidate_digest),
    validatorId: String(row.validator_id),
    state: String(row.state),
    attempt: Number(row.attempt),
    executionEpoch: Number(row.execution_epoch),
    ...row.executor_id !== null ? { executorId: String(row.executor_id) } : {},
    ...row.lease_expires_at !== null ? { leaseExpiresAt: String(row.lease_expires_at) } : {},
    ...row.request_id !== null ? { requestId: String(row.request_id) } : {},
    nextAttemptAt: String(row.next_attempt_at),
    ...row.outcome !== null ? { outcome: String(row.outcome) } : {},
    ...row.reason !== null ? { reason: String(row.reason) } : {},
    ...row.detail !== null ? { detail: JSON.parse(String(row.detail)) } : {},
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at)
  };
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
function decodeImpactIndex(row) {
  return {
    orgId: String(row.org_id),
    region: String(row.region),
    impactId: String(row.impact_id),
    knowledgeId: String(row.knowledge_id),
    revision: Number(row.revision),
    changeKind: String(row.change_kind),
    scope: JSON.parse(String(row.scope)),
    affectedReleaseIds: JSON.parse(String(row.affected_release_ids)),
    status: String(row.status),
    createdAt: String(row.created_at)
  };
}
function decodeReleaseTombstone(row) {
  return {
    tombstoneId: String(row.tombstone_id),
    releaseId: String(row.release_id),
    orgId: String(row.org_id),
    region: String(row.region),
    audience: String(row.audience),
    knowledgeId: String(row.knowledge_id),
    revision: Number(row.revision),
    watermark: Number(row.watermark),
    recipients: JSON.parse(String(row.recipients)),
    inFlightBlocks: JSON.parse(String(row.in_flight_blocks)),
    cacheInvalidated: Number(row.cache_invalidated) === 1,
    reason: String(row.reason),
    code: String(row.code),
    createdAt: String(row.created_at)
  };
}
function decodeTriageDecision(row) {
  return {
    caseId: String(row.case_id),
    category: String(row.category),
    decidedBy: { subject: String(row.decided_by_subject), independent: Number(row.decided_by_independent) === 1 },
    planId: String(row.plan_id),
    reasons: JSON.parse(String(row.reasons_json)),
    deprojected: Number(row.deprojected) === 1,
    deduplicated: Number(row.deduplicated) === 1,
    independentlyVerified: Number(row.independently_verified) === 1,
    audiencePublished: Number(row.audience_published) === 1,
    at: String(row.decided_at),
    createdAt: String(row.created_at)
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
var TEMPLATE_MEDIA_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
function decodeAssetVersion(row, asset) {
  return {
    pluginId: String(row.owner_plugin_id),
    orgId: String(row.org_id),
    region: String(row.region),
    version: Number(row.version),
    sha256: String(row.asset_id),
    asset,
    ...row.source_project === null || row.source_project === void 0 ? {} : { sourceProject: String(row.source_project) },
    ...row.note === null || row.note === void 0 ? {} : { note: String(row.note) },
    registeredBy: row.registered_by === null || row.registered_by === void 0 ? "" : String(row.registered_by),
    registeredAt: String(row.registered_at),
    pinned: Number(row.pinned) === 1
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
    stage: String(row.stage ?? "STAGED"),
    createdAt: String(row.created_at)
  };
}
var KnowledgeStore = class {
  db;
  dbPath;
  closed = false;
  /** REG-12：库外内容寻址资产库（模板字节等不可变资产），与库同目录、随备份一起覆盖。 */
  assetsDir;
  /** FTS5 + trigram 是否可用（运行时探测；不可用时检索降级为作用域子串扫描并如实上报）。 */
  ftsEnabled;
  /** 文档语料 FTS 是否可用。 */
  chunksFtsEnabled;
  /** v18（KNW-22）：消费数据面读写面——修订生命周期与消费许可。 */
  consumption;
  /** KNW-11：具名业务负责人绑定通道（项目 × 用途）。 */
  businessOwners;
  constructor(path) {
    this.dbPath = path;
    this.assetsDir = join(dirname(path), "knowledge-assets");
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
        org_id TEXT NOT NULL DEFAULT '',region TEXT NOT NULL DEFAULT '',
        id TEXT NOT NULL,revision INTEGER NOT NULL,digest TEXT NOT NULL,state TEXT NOT NULL,
        scope TEXT NOT NULL,plugin_id TEXT,project_id TEXT,body TEXT NOT NULL,created_at TEXT NOT NULL,
        edc_family TEXT,phase TEXT,study_type TEXT,
        PRIMARY KEY(org_id,region,id,revision),CHECK(state IN ('CANDIDATE','ACTIVE','CONFLICT','SUPERSEDED','REVOKED'))
      ) STRICT;
      -- v19\uFF08STG-08\uFF09\uFF1A\u4E8B\u4EF6\u5E26\u79DF\u6237\u952E\uFF1Bsequence \u4ECD\u5168\u5C40\u552F\u4E00\uFF08\u5BA1\u8BA1\u94FE\u6309\u5B83\u6392\u5E8F\uFF09\uFF0C\u4E3B\u952E\u524D\u7F6E org_id\u3002
      CREATE TABLE IF NOT EXISTS knowledge_events(org_id TEXT NOT NULL DEFAULT 'default',region TEXT NOT NULL DEFAULT 'default',sequence INTEGER NOT NULL,id TEXT NOT NULL,revision INTEGER NOT NULL,operation TEXT NOT NULL,details TEXT NOT NULL,created_at TEXT NOT NULL,prev_hash TEXT,PRIMARY KEY(org_id,sequence)) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS knowledge_events_sequence ON knowledge_events(sequence);
      -- P0-5b/5c\uFF1A\u5BA1\u8BA1\u94FE\u5143\u6570\u636E\uFF08\u8FC1\u79FB\u6C34\u4F4D\u7EBF/\u5E8F\u53F7\u9AD8\u6C34\u4F4D\uFF09\u4E0E\u53EA\u589E\u6301\u4E45\u951A\u70B9\u3002
      CREATE TABLE IF NOT EXISTS knowledge_audit_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS knowledge_audit_anchors(
        anchor_id INTEGER PRIMARY KEY AUTOINCREMENT,
        head_sequence INTEGER NOT NULL,
        head_hash TEXT,
        total INTEGER NOT NULL,
        recorded_at TEXT NOT NULL,
        reason TEXT NOT NULL
      ) STRICT;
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
      CREATE TABLE IF NOT EXISTS knowledge_validation_tasks(
        task_id TEXT PRIMARY KEY,idempotency_key TEXT NOT NULL UNIQUE,plugin_id TEXT NOT NULL,org_id TEXT NOT NULL,
        region TEXT NOT NULL,project_id TEXT,knowledge_id TEXT NOT NULL,revision INTEGER NOT NULL,candidate_digest TEXT NOT NULL,
        validator_id TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('QUEUED','LEASED','RETRY','COMPLETED','DEAD')),
        attempt INTEGER NOT NULL,execution_epoch INTEGER NOT NULL,executor_id TEXT,lease_expires_at TEXT,request_id TEXT,
        next_attempt_at TEXT NOT NULL,outcome TEXT,reason TEXT,detail TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS knowledge_validation_task_requests(
        request_id TEXT PRIMARY KEY, task_id TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS kvt_ready ON knowledge_validation_tasks(state,next_attempt_at);
      CREATE INDEX IF NOT EXISTS kvt_target ON knowledge_validation_tasks(knowledge_id,revision);
      CREATE TABLE IF NOT EXISTS knowledge_citations(
        org_id TEXT NOT NULL DEFAULT 'default',
        region TEXT NOT NULL DEFAULT 'default',
        run_id TEXT NOT NULL,
        snapshot_digest TEXT NOT NULL,
        knowledge_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        digest TEXT NOT NULL,
        cited_by TEXT NOT NULL,
        cited_at TEXT NOT NULL,
        PRIMARY KEY(org_id,run_id,knowledge_id,revision,digest)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS knowledge_tags(
        org_id TEXT NOT NULL DEFAULT 'default',region TEXT NOT NULL DEFAULT 'default',
        id TEXT NOT NULL,revision INTEGER NOT NULL,facet TEXT NOT NULL,value TEXT NOT NULL,
        PRIMARY KEY(org_id,id,revision,facet,value)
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
      if (!revisionColumns.has("edc_family")) this.db.exec("ALTER TABLE knowledge_revisions ADD COLUMN edc_family TEXT");
      if (!revisionColumns.has("phase")) this.db.exec("ALTER TABLE knowledge_revisions ADD COLUMN phase TEXT");
      if (!revisionColumns.has("study_type")) this.db.exec("ALTER TABLE knowledge_revisions ADD COLUMN study_type TEXT");
      this.db.exec("CREATE INDEX IF NOT EXISTS kr_applicability ON knowledge_revisions(edc_family,phase,study_type);");
      const projectionColumns = new Set(
        this.db.prepare("PRAGMA table_info(knowledge_projections)").all().map((row) => row.name)
      );
      if (!projectionColumns.has("claimed_at")) this.db.exec("ALTER TABLE knowledge_projections ADD COLUMN claimed_at TEXT");
      if (!projectionColumns.has("claimant")) this.db.exec("ALTER TABLE knowledge_projections ADD COLUMN claimant TEXT");
      const eventColumns = new Set(
        this.db.prepare("PRAGMA table_info(knowledge_events)").all().map((row) => row.name)
      );
      if (!eventColumns.has("prev_hash")) this.db.exec("ALTER TABLE knowledge_events ADD COLUMN prev_hash TEXT");
      const eventTableSql = String(
        this.db.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name='knowledge_events'").get()?.sql ?? ""
      );
      if (!eventColumns.has("org_id") && !/AUTOINCREMENT/i.test(eventTableSql)) {
        this.db.exec(`DROP TABLE IF EXISTS knowledge_events_old;
          ALTER TABLE knowledge_events RENAME TO knowledge_events_old;
          CREATE TABLE knowledge_events(sequence INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT NOT NULL,revision INTEGER NOT NULL,operation TEXT NOT NULL,details TEXT NOT NULL,created_at TEXT NOT NULL,prev_hash TEXT) STRICT;
          INSERT INTO knowledge_events(sequence,id,revision,operation,details,created_at,prev_hash)
            SELECT sequence,id,revision,operation,details,created_at,prev_hash FROM knowledge_events_old;
          DROP TABLE knowledge_events_old;`);
      }
      const tableColumns = (table) => new Set(this.db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name));
      if (!eventColumns.has("org_id")) {
        this.db.exec(`DROP TABLE IF EXISTS knowledge_events_v18;
          ALTER TABLE knowledge_events RENAME TO knowledge_events_v18;
          CREATE TABLE knowledge_events(org_id TEXT NOT NULL DEFAULT 'default',region TEXT NOT NULL DEFAULT 'default',sequence INTEGER NOT NULL,id TEXT NOT NULL,revision INTEGER NOT NULL,operation TEXT NOT NULL,details TEXT NOT NULL,created_at TEXT NOT NULL,prev_hash TEXT,PRIMARY KEY(org_id,sequence)) STRICT;
          INSERT INTO knowledge_events(org_id,region,sequence,id,revision,operation,details,created_at,prev_hash)
            SELECT COALESCE(NULLIF(r.org_id,''),'default'),COALESCE(NULLIF(r.region,''),'default'),e.sequence,e.id,e.revision,e.operation,e.details,e.created_at,e.prev_hash
            FROM knowledge_events_v18 e LEFT JOIN knowledge_revisions r ON r.id=e.id AND r.revision=e.revision;
          DROP TABLE knowledge_events_v18;
          CREATE UNIQUE INDEX IF NOT EXISTS knowledge_events_sequence ON knowledge_events(sequence);`);
      }
      if (!tableColumns("knowledge_tags").has("org_id")) {
        this.db.exec(`DROP TABLE IF EXISTS knowledge_tags_v18;
          ALTER TABLE knowledge_tags RENAME TO knowledge_tags_v18;
          CREATE TABLE knowledge_tags(org_id TEXT NOT NULL DEFAULT 'default',region TEXT NOT NULL DEFAULT 'default',id TEXT NOT NULL,revision INTEGER NOT NULL,facet TEXT NOT NULL,value TEXT NOT NULL,PRIMARY KEY(org_id,id,revision,facet,value)) STRICT;
          INSERT INTO knowledge_tags(org_id,region,id,revision,facet,value)
            SELECT COALESCE(NULLIF(r.org_id,''),'default'),COALESCE(NULLIF(r.region,''),'default'),t.id,t.revision,t.facet,t.value
            FROM knowledge_tags_v18 t LEFT JOIN knowledge_revisions r ON r.id=t.id AND r.revision=t.revision;
          DROP TABLE knowledge_tags_v18;
          CREATE INDEX IF NOT EXISTS kt_lookup ON knowledge_tags(facet,value);`);
      }
      if (!tableColumns("knowledge_citations").has("org_id")) {
        this.db.exec(`DROP TABLE IF EXISTS knowledge_citations_v18;
          ALTER TABLE knowledge_citations RENAME TO knowledge_citations_v18;
          CREATE TABLE knowledge_citations(org_id TEXT NOT NULL DEFAULT 'default',region TEXT NOT NULL DEFAULT 'default',run_id TEXT NOT NULL,snapshot_digest TEXT NOT NULL,knowledge_id TEXT NOT NULL,revision INTEGER NOT NULL,digest TEXT NOT NULL,cited_by TEXT NOT NULL,cited_at TEXT NOT NULL,PRIMARY KEY(org_id,run_id,knowledge_id,revision,digest)) STRICT;
          INSERT INTO knowledge_citations(org_id,region,run_id,snapshot_digest,knowledge_id,revision,digest,cited_by,cited_at)
            SELECT COALESCE(NULLIF(r.org_id,''),'default'),COALESCE(NULLIF(r.region,''),'default'),c.run_id,c.snapshot_digest,c.knowledge_id,c.revision,c.digest,c.cited_by,c.cited_at
            FROM knowledge_citations_v18 c LEFT JOIN knowledge_revisions r ON r.id=c.knowledge_id AND r.revision=c.revision;
          DROP TABLE knowledge_citations_v18;`);
      }
      const revisionPkColumns = this.db.prepare("PRAGMA table_info(knowledge_revisions)").all().filter((row) => Number(row.pk) > 0).sort((a, b) => Number(a.pk) - Number(b.pk)).map((row) => row.name);
      if (revisionPkColumns.join(",") !== "org_id,region,id,revision") {
        const unscoped = Number(
          this.db.prepare("SELECT COUNT(*) AS n FROM knowledge_revisions WHERE org_id IS NULL OR region IS NULL").get().n
        );
        this.db.exec(`DROP TABLE IF EXISTS knowledge_revisions_v20;
          ALTER TABLE knowledge_revisions RENAME TO knowledge_revisions_v20;
          CREATE TABLE knowledge_revisions(
            org_id TEXT NOT NULL DEFAULT '',region TEXT NOT NULL DEFAULT '',
            id TEXT NOT NULL,revision INTEGER NOT NULL,digest TEXT NOT NULL,state TEXT NOT NULL,
            scope TEXT NOT NULL,plugin_id TEXT,project_id TEXT,body TEXT NOT NULL,created_at TEXT NOT NULL,
            edc_family TEXT,phase TEXT,study_type TEXT,
            PRIMARY KEY(org_id,region,id,revision),CHECK(state IN ('CANDIDATE','ACTIVE','CONFLICT','SUPERSEDED','REVOKED'))
          ) STRICT;
          INSERT INTO knowledge_revisions(org_id,region,id,revision,digest,state,scope,plugin_id,project_id,body,created_at,edc_family,phase,study_type)
            SELECT COALESCE(org_id,''),COALESCE(region,''),id,revision,digest,state,scope,plugin_id,project_id,body,created_at,edc_family,phase,study_type
            FROM knowledge_revisions_v20;
          DROP TABLE knowledge_revisions_v20;
          CREATE INDEX IF NOT EXISTS kr_scope ON knowledge_revisions(scope);
          CREATE INDEX IF NOT EXISTS kr_plugin ON knowledge_revisions(plugin_id,scope);
          CREATE INDEX IF NOT EXISTS kr_project ON knowledge_revisions(plugin_id,project_id,scope);
          CREATE INDEX IF NOT EXISTS kr_tenant ON knowledge_revisions(org_id,region,plugin_id,scope);
          CREATE INDEX IF NOT EXISTS kr_applicability ON knowledge_revisions(edc_family,phase,study_type);`);
        this.db.prepare(
          `INSERT INTO knowledge_audit_meta(key,value) VALUES('knowledge_revisions_unscoped_isolated',?)
             ON CONFLICT(key) DO UPDATE SET value=excluded.value`
        ).run(String(unscoped));
      }
      let prevHashUnique = "ok";
      const prevHashIndex = this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='index' AND name='knowledge_events_prev_hash'").get();
      const prevHashState = this.db.prepare("SELECT value FROM knowledge_audit_meta WHERE key='audit_prev_hash_unique'").get();
      if (prevHashIndex === void 0 && prevHashState?.value !== "duplicates") {
        try {
          this.db.exec("CREATE UNIQUE INDEX knowledge_events_prev_hash ON knowledge_events(prev_hash)");
        } catch {
          prevHashUnique = "duplicates";
        }
      } else if (prevHashIndex === void 0) {
        prevHashUnique = "duplicates";
      }
      this.db.prepare("INSERT INTO knowledge_audit_meta(key,value) VALUES('audit_prev_hash_unique',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(prevHashUnique);
      if (this.db.prepare("SELECT 1 FROM knowledge_audit_meta WHERE key='audit_legacy_watermark'").get() === void 0) {
        const firstChained = this.db.prepare("SELECT MIN(sequence) AS n FROM knowledge_events WHERE prev_hash IS NOT NULL").get();
        const watermark = Number(
          firstChained.n === null ? this.db.prepare("SELECT COALESCE(MAX(sequence),0) AS n FROM knowledge_events").get().n : this.db.prepare("SELECT COALESCE(MAX(sequence),0) AS n FROM knowledge_events WHERE prev_hash IS NULL AND sequence<?").get(Number(firstChained.n)).n
        );
        this.db.prepare("INSERT INTO knowledge_audit_meta(key,value) VALUES('audit_legacy_watermark',?)").run(String(watermark));
      }
      if (this.db.prepare("SELECT 1 FROM knowledge_audit_meta WHERE key='audit_max_sequence'").get() === void 0) {
        const highWater = Number(this.db.prepare("SELECT COALESCE(MAX(sequence),0) AS n FROM knowledge_events").get().n);
        this.db.prepare("INSERT INTO knowledge_audit_meta(key,value) VALUES('audit_max_sequence',?)").run(String(highWater));
      }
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
        stage TEXT NOT NULL DEFAULT 'STAGED',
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
      -- KNW-26\uFF1A\u53D8\u66F4\u4E8B\u4EF6\u7684\u5F71\u54CD\u7D22\u5F15\u2014\u2014\u6709\u8303\u56F4\u91CD\u8BC4\u7684\u6301\u4E45\u5316\u4F9D\u636E\uFF1B\u53D7\u5F71\u54CD\u77E5\u8BC6\u4EE5 PENDING_VALIDATION \u5F85\u9A8C\u8BC1\u3002
      CREATE TABLE IF NOT EXISTS knowledge_impact_index(
        org_id TEXT NOT NULL DEFAULT 'default',
        region TEXT NOT NULL DEFAULT 'default',
        impact_id TEXT NOT NULL,
        knowledge_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        change_kind TEXT NOT NULL,
        scope TEXT NOT NULL,
        affected_release_ids TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('PENDING_VALIDATION','REVALIDATED','DISMISSED')),
        created_at TEXT NOT NULL,
        PRIMARY KEY(org_id,impact_id)
      ) STRICT;
      -- v19\uFF1Akii_natural \u5728\u4E0B\u65B9\u79DF\u6237\u952E\u8FC1\u79FB\u540E\u91CD\u5EFA\uFF08\u65E7\u5E93\u6B64\u523B\u53EF\u80FD\u8FD8\u662F\u65E0 org_id \u7684\u65E7\u7ED3\u6784\uFF09\u3002
      CREATE INDEX IF NOT EXISTS kii_status ON knowledge_impact_index(status);
      -- KNW-28\uFF1A\u64A4\u56DE\u5893\u7891\u2014\u2014\u64A4\u56DE\u540E\u8BE5\u53D1\u5E03\u4E0D\u53EF\u518D\u8BFB\u7684\u5BA1\u8BA1\u4E8B\u5B9E\u3002\u4E00\u884C\u5BF9\u5E94\u4E00\u6761\u88AB\u5931\u6548\u7684\u53D1\u5E03\u6761\u76EE\uFF0C
      -- (release_id,knowledge_id,revision) \u552F\u4E00\uFF0C\u91CD\u590D\u64A4\u56DE\u5E42\u7B49\uFF1Bwatermark=\u64A4\u56DE\u65F6\u523B\u5E93\u5185\u8BE5\u77E5\u8BC6\u6700\u9AD8\u4FEE\u8BA2\uFF1B
      -- recipients=\u53D1\u5E03\u53D7\u4F17+\u79DF\u6237\u6807\u8BC6\uFF1Bin_flight_blocks=\u672C\u6B21\u5931\u6548\u7684\u53D1\u5E03\u6761\u76EE\u6E05\u5355\uFF08\u5E93\u5185\u770B\u4E0D\u5230 Run\uFF09\uFF1B
      -- cache_invalidated=0\uFF1A\u5E93\u5185\u65E0\u53D1\u5E03\u6307\u9488/\u6761\u76EE\u7F13\u5B58\uFF0C\u4E5F\u65E0\u6309\u53D1\u5E03\u5EFA\u7ACB\u7684\u68C0\u7D22\u7D22\u5F15\uFF0C\u64A4\u56DE\u9760\u53F0\u8D26\u8BFB\u53D6\u671F\u5931\u6548\u3002
      CREATE TABLE IF NOT EXISTS knowledge_release_tombstones(
        tombstone_id TEXT PRIMARY KEY,
        release_id TEXT NOT NULL,
        org_id TEXT NOT NULL DEFAULT '',
        region TEXT NOT NULL DEFAULT '',
        audience TEXT NOT NULL,
        knowledge_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        watermark INTEGER NOT NULL,
        recipients TEXT NOT NULL,
        in_flight_blocks TEXT NOT NULL,
        cache_invalidated INTEGER NOT NULL,
        reason TEXT NOT NULL,
        code TEXT NOT NULL,
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS krt_natural ON knowledge_release_tombstones(release_id,knowledge_id,revision);
      CREATE INDEX IF NOT EXISTS krt_release ON knowledge_release_tombstones(release_id);
      -- v20\uFF08KNW-30\uFF09\uFF1A\u5206\u8BCA\u51B3\u5B9A\u6301\u4E45\u5316\u2014\u2014\u4E2A\u6848\u5206\u8BCA\u7C7B\u522B\u3001\u5206\u8BCA\u4E3B\u4F53\u4E0E\u72EC\u7ACB\u6027\u3001\u6279\u51C6\u8BA1\u5212\u3001\u4F9D\u636E\uFF0C
      -- \u4EE5\u53CA\u91C7\u7528\u56DB\u9879\u524D\u63D0\uFF08\u7F3A\u7701 0=\u672A\u6EE1\u8DB3\uFF09\u3002case_id \u552F\u4E00\uFF1A\u91CD\u590D\u767B\u8BB0\u8986\u76D6\u6700\u65B0\u51B3\u5B9A\uFF0Ccreated_at \u4FDD\u7559\u9996\u6B21\u3002
      CREATE TABLE IF NOT EXISTS knowledge_triage_decisions(
        case_id TEXT PRIMARY KEY,
        category TEXT NOT NULL,
        decided_by_subject TEXT NOT NULL,
        decided_by_independent INTEGER NOT NULL,
        plan_id TEXT NOT NULL,
        reasons_json TEXT NOT NULL,
        deprojected INTEGER NOT NULL DEFAULT 0,
        deduplicated INTEGER NOT NULL DEFAULT 0,
        independently_verified INTEGER NOT NULL DEFAULT 0,
        audience_published INTEGER NOT NULL DEFAULT 0,
        decided_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      ) STRICT;
      -- KNW-26\uFF1A\u6587\u63A7\u6E90\u2194\u77E5\u8BC6\u8BB0\u5F55\u6620\u5C04\u2014\u2014\u5BFC\u5165/\u53D1\u5E03\u8DEF\u5F84\u767B\u8BB0\u5F15\u7528\uFF0C\u6765\u6E90\u6362\u7248\u65F6\u636E\u6B64\u53CD\u67E5\u53D7\u5F71\u54CD knowledge@revision\u3002
      -- \u4E0E knowledge_source_links\uFF08\u5206\u7247\u56DE\u94FE\uFF09\u5206\u8868\uFF1A\u672C\u8868\u6309\u77E5\u8BC6\u4FEE\u8BA2\u6302\u6765\u6E90\uFF0C\u4E3B\u952E\u5929\u7136\u5E42\u7B49\u3002
      CREATE TABLE IF NOT EXISTS knowledge_source_record_links(
        knowledge_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        source_id TEXT NOT NULL,
        source_revision INTEGER NOT NULL,
        linked_at TEXT NOT NULL,
        PRIMARY KEY(knowledge_id, revision, source_id)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS ksrl_source ON knowledge_source_record_links(source_id);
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
      CREATE INDEX IF NOT EXISTS krru_run ON knowledge_run_rule_usage(run_id);
      -- v14/REG-12\uFF1A\u901A\u7528\u4E0D\u53EF\u53D8\u8D44\u4EA7\u5F15\u7528\uFF08\u4E0D\u518D\u628A\u6A21\u677F\u5B57\u8282\u4F5C\u4E3A BLOB \u5B58\u8FDB\u516C\u5171\u5E93\uFF09\u3002
      -- \u8D44\u4EA7\u6309 sha256 \u5185\u5BB9\u5BFB\u5740\u843D\u5728\u5E93\u5916 knowledge-assets/\uFF0C\u5E93\u5185\u53EA\u8BB0\u5F52\u5C5E\u3001\u5927\u5C0F\u4E0E\u76F8\u5BF9\u8DEF\u5F84\uFF1B
      -- \u6A21\u677F\u7684\u7248\u672C/\u56FA\u5B9A\u53EA\u662F\u8BE5\u901A\u7528\u8D44\u4EA7\u7684\u4E00\u79CD\u7ED1\u5B9A\uFF08owner_plugin_id \u4E0D\u53C2\u4E0E\u516C\u5171\u77E5\u8BC6\u5206\u652F\uFF09\u3002
      CREATE TABLE IF NOT EXISTS knowledge_assets(
        asset_id TEXT PRIMARY KEY,
        sha256 TEXT NOT NULL,
        byte_size INTEGER NOT NULL,
        media_type TEXT NOT NULL,
        relative_path TEXT NOT NULL,
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS knowledge_asset_versions(
        owner_plugin_id TEXT NOT NULL,
        org_id TEXT NOT NULL DEFAULT '',
        region TEXT NOT NULL DEFAULT '',
        version INTEGER NOT NULL,
        asset_id TEXT NOT NULL,
        source_project TEXT,
        note TEXT,
        registered_by TEXT,
        registered_at TEXT NOT NULL,
        pinned INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(owner_plugin_id,org_id,region,version)
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS knowledge_asset_versions_digest
        ON knowledge_asset_versions(owner_plugin_id,org_id,region,asset_id);`);
      if (!tableColumns("knowledge_impact_index").has("org_id")) {
        this.db.exec(`DROP TABLE IF EXISTS knowledge_impact_index_v18;
          ALTER TABLE knowledge_impact_index RENAME TO knowledge_impact_index_v18;
          CREATE TABLE knowledge_impact_index(org_id TEXT NOT NULL DEFAULT 'default',region TEXT NOT NULL DEFAULT 'default',impact_id TEXT NOT NULL,knowledge_id TEXT NOT NULL,revision INTEGER NOT NULL,change_kind TEXT NOT NULL,scope TEXT NOT NULL,affected_release_ids TEXT NOT NULL,status TEXT NOT NULL CHECK(status IN ('PENDING_VALIDATION','REVALIDATED','DISMISSED')),created_at TEXT NOT NULL,PRIMARY KEY(org_id,impact_id)) STRICT;
          INSERT INTO knowledge_impact_index(org_id,region,impact_id,knowledge_id,revision,change_kind,scope,affected_release_ids,status,created_at)
            SELECT COALESCE(NULLIF(r.org_id,''),'default'),COALESCE(NULLIF(r.region,''),'default'),i.impact_id,i.knowledge_id,i.revision,i.change_kind,i.scope,i.affected_release_ids,i.status,i.created_at
            FROM knowledge_impact_index_v18 i LEFT JOIN knowledge_revisions r ON r.id=i.knowledge_id AND r.revision=i.revision;
          DROP TABLE knowledge_impact_index_v18;
          CREATE INDEX IF NOT EXISTS kii_status ON knowledge_impact_index(status);`);
      }
      this.db.exec("CREATE UNIQUE INDEX IF NOT EXISTS kii_natural ON knowledge_impact_index(org_id,knowledge_id,revision,change_kind);");
      applyUsageFactLedgerSchema(this.db);
      applyLearningBudgetSchema(this.db);
      const withdrawalColumns = new Set(
        this.db.prepare("PRAGMA table_info(knowledge_release_withdrawals)").all().map((row) => row.name)
      );
      if (!withdrawalColumns.has("code")) this.db.exec("ALTER TABLE knowledge_release_withdrawals ADD COLUMN code TEXT");
      const ftsExisted = this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='knowledge_fts'").get() !== void 0;
      const ftsHasTenantColumns = ftsExisted && this.db.prepare("PRAGMA table_info(knowledge_fts)").all().some((row) => row.name === "org_id");
      const ftsNeedsBuild = !ftsHasTenantColumns;
      let fts = true;
      try {
        if (ftsExisted && ftsNeedsBuild) this.db.exec("DROP TABLE knowledge_fts");
        this.db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_fts USING fts5(
          id UNINDEXED,revision UNINDEXED,org_id UNINDEXED,region UNINDEXED,text,tokenize = 'trigram')`);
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
      if (fts && ftsNeedsBuild || !tagsExisted) {
        const rows = this.db.prepare("SELECT org_id,region,id,revision,body FROM knowledge_revisions").all();
        const insertFts = this.db.prepare("INSERT INTO knowledge_fts(id,revision,org_id,region,text) VALUES(?,?,?,?,?)");
        const tagStmt = this.db.prepare("INSERT OR IGNORE INTO knowledge_tags(org_id,region,id,revision,facet,value) VALUES(?,?,?,?,?,?)");
        const insertTag = (orgId, region, id, revision, facet, value) => tagStmt.run(orgId, region, id, revision, facet, value);
        for (const row of rows) {
          const body = normalizeDraft(JSON.parse(String(row.body)));
          if (fts && ftsNeedsBuild) insertFts.run(row.id, Number(row.revision), String(row.org_id ?? ""), String(row.region ?? ""), searchText(body));
          if (!tagsExisted) insertTags(insertTag, row.id, Number(row.revision), body);
        }
      }
      this.migrateLegacyTemplates();
      applyGovernanceSchema(this.db);
      applyProfileSchema(this.db);
      applyConsumptionSchema(this.db);
      this.consumption = createConsumptionStore(this.db);
      applyBusinessOwnerSchema(this.db);
      this.businessOwners = createBusinessOwnerBindingStore(this.db);
      this.db.exec(`CREATE TABLE IF NOT EXISTS work_baselines(
        work_id TEXT NOT NULL,
        baseline_version INTEGER NOT NULL,
        source_run_id TEXT NOT NULL,
        edc_declaration TEXT,
        projection_digest TEXT NOT NULL,
        created_at TEXT NOT NULL,
        baseline_extra TEXT,
        PRIMARY KEY(work_id, baseline_version)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS work_baseline_bindings(
        work_id TEXT NOT NULL,
        baseline_version INTEGER NOT NULL,
        role_id TEXT NOT NULL,
        binding_ref TEXT NOT NULL,
        context_digest TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY(work_id, baseline_version, role_id)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS work_baselines_lookup
        ON work_baselines(work_id, baseline_version);`);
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
      const anchorMark = this.pendingExternalAnchors.length;
      try {
        const r = action();
        this.db.exec("RELEASE nested");
        return r;
      } catch (error) {
        this.pendingExternalAnchors.length = anchorMark;
        this.db.exec("ROLLBACK TO nested");
        throw error;
      }
    }
    this.db.exec("BEGIN IMMEDIATE");
    this.txDepth++;
    try {
      const r = action();
      this.flushExternalAnchors();
      this.db.exec("COMMIT");
      return r;
    } catch (error) {
      this.pendingExternalAnchors = [];
      try {
        this.db.exec("ROLLBACK");
      } catch {
      }
      throw error;
    } finally {
      this.txDepth--;
    }
  }
  // ---------- REG-07：独立受控锚点（库外只增写入面） ----------
  externalAnchorSink;
  pendingExternalAnchors = [];
  auditStoreIdValue;
  /** 装配时发现的锚点面问题（不可读 / 损坏 / 不属于本库 / 被截短或改写）。置位后本进程内全部审计写入
   *  失败关闭，直到重新装配（换新锚点文件或恢复正确的库）；读与校验照常，便于运维取证。 */
  anchorStartProblem;
  /** 重设基线自身的追加不受「截短/改写」守卫拦截（它正是对这两种状态的经批准处置）。 */
  anchorRebaselinePending = false;
  /** 装配库外锚点写入面（运维提供的受控位置）。未装配 = 只有库内锚点（独立审计指出的缺口仍在）。
   *  有排队中的锚点时不得更换写入面。装配即固化库标识并核对锚点文件：库外第一条记录之前库里就有
   *  storeId，任何一份之后的库副本都带同一标识（否则恢复出的旧副本会被误判为「别的库」）。 */
  setExternalAuditAnchorSink(sink) {
    if (this.pendingExternalAnchors.length > 0) throw new Error("KNOWLEDGE_AUDIT_ANCHOR_PENDING");
    this.externalAnchorSink = sink;
    this.anchorStartProblem = void 0;
    this.anchorRebaselinePending = false;
    if (!sink) return;
    this.auditStoreId();
    try {
      const state = this.anchorFileState(sink.list(), this.auditStoreId());
      this.anchorStartProblem = state.foreign ? "KNOWLEDGE_AUDIT_ANCHOR_STORE_MISMATCH" : state.truncated ? "KNOWLEDGE_AUDIT_ANCHOR_FILE_TRUNCATED" : state.rewritten ? "KNOWLEDGE_AUDIT_ANCHOR_FILE_REWRITTEN" : void 0;
    } catch (error) {
      this.anchorStartProblem = anchorFaultCode(error);
    }
  }
  /** 锚点面状态（装配期核对结果；只读）。部署装配据此决定是否拒绝启动。 */
  auditWitnessState() {
    return this.externalAnchorSink === void 0 ? { configured: false } : { configured: true, ...this.anchorStartProblem ? { problem: this.anchorStartProblem } : {} };
  }
  assertAuditWritable() {
    if (this.anchorStartProblem) throw new Error(this.anchorStartProblem);
  }
  /** 库标识的只读窥视（校验路径不借机创建标识）。 */
  peekAuditStoreId() {
    return this.auditStoreIdValue ?? this.db.prepare("SELECT value FROM knowledge_audit_meta WHERE key='audit_store_id'").get()?.value ?? null;
  }
  /** 库外见证的尾巴：库里记住「在锚点文件写到了第几条、最后一条是什么」。锚点文件被整个清空或换成
   *  空文件时，文件自身的哈希链读回是「零条记录」——没有这份库内记忆，外部见证会被静默关掉而校验照样通过。
   *  元数据缺失 = 从未写出过；元数据损坏 → n=NaN（按不可信处理）。 */
  readExternalTail() {
    const row = this.db.prepare("SELECT value FROM knowledge_audit_meta WHERE key='audit_external_tail'").get();
    if (!row) return { n: 0, last: null };
    try {
      const parsed = JSON.parse(row.value);
      if (parsed && Number.isSafeInteger(parsed.n) && parsed.n >= 0) {
        return { n: parsed.n, last: typeof parsed.last === "string" ? parsed.last : null };
      }
    } catch {
    }
    return { n: Number.NaN, last: null };
  }
  writeExternalTail(n, last) {
    this.db.prepare(
      `INSERT INTO knowledge_audit_meta(key,value) VALUES('audit_external_tail',?)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value`
    ).run(JSON.stringify({ n, last }));
  }
  /** 锚点文件 vs 库内记忆（只读）。调用方保证 sink.list() 已校验文件自身哈希链（损坏即抛）。
   *  foreign：文件里有别的库的记录（文件被挪用，或本库被换成了另一个库）；
   *  truncated：文件比库里记的短（被清空/截短/换了新路径的空文件）；
   *  rewritten：文件不短于库里记的，但第 n 条不是库里记的那条（清空后重长/中段改写），或库内记忆不可读。 */
  anchorFileState(entries, storeId) {
    const tail = this.readExternalTail();
    const intactMeta = Number.isSafeInteger(tail.n) && tail.n >= 0;
    const truncated = intactMeta && entries.length < tail.n;
    const rewritten = !intactMeta || tail.n > 0 && !truncated && (tail.last === null || entryFingerprint(entries[tail.n - 1]) !== tail.last);
    return {
      foreign: entries.some((entry) => entry.storeId !== storeId),
      truncated,
      rewritten,
      maxAnchorId: entries.reduce((max, entry) => entry.kind === "anchor" && entry.anchor ? Math.max(max, entry.anchor.anchorId) : max, 0)
    };
  }
  /** 每个库一个不可变标识（首开时生成并固化）：库外锚点记录都带上它，使一份锚点文件无法被
   *  挪去给另一个库背书——库被换成别的库 → storeId 对不上 → 校验失败。 */
  auditStoreId() {
    if (this.auditStoreIdValue) return this.auditStoreIdValue;
    const row = this.db.prepare("SELECT value FROM knowledge_audit_meta WHERE key='audit_store_id'").get();
    if (row?.value) {
      this.auditStoreIdValue = row.value;
      return row.value;
    }
    const id = randomUUID2();
    this.db.prepare("INSERT INTO knowledge_audit_meta(key,value) VALUES('audit_store_id',?)").run(id);
    this.auditStoreIdValue = id;
    return id;
  }
  emitExternalAnchor(entry) {
    if (!this.externalAnchorSink) return;
    this.pendingExternalAnchors.push(entry);
    if (this.txDepth === 0) this.flushExternalAnchors();
  }
  flushExternalAnchors() {
    if (this.pendingExternalAnchors.length === 0) return;
    const sink = this.externalAnchorSink;
    const pending = this.pendingExternalAnchors;
    const rebaselining = this.anchorRebaselinePending;
    this.anchorRebaselinePending = false;
    this.pendingExternalAnchors = [];
    try {
      const entries = sink.list();
      const state = this.anchorFileState(entries, this.auditStoreId());
      if (state.foreign) throw new Error("KNOWLEDGE_AUDIT_ANCHOR_STORE_MISMATCH");
      if (!rebaselining) {
        if (state.truncated) throw new Error("KNOWLEDGE_AUDIT_ANCHOR_FILE_TRUNCATED");
        if (state.rewritten) throw new Error("KNOWLEDGE_AUDIT_ANCHOR_FILE_REWRITTEN");
      }
      for (const entry of pending) {
        if (entry.kind === "anchor" && entry.anchor && entry.anchor.anchorId <= state.maxAnchorId) throw new Error("KNOWLEDGE_AUDIT_ANCHOR_REPLAY");
        sink.append(entry);
        if (entry.kind === "anchor" && entry.anchor) state.maxAnchorId = Math.max(state.maxAnchorId, entry.anchor.anchorId);
      }
      this.writeExternalTail(entries.length + pending.length, entryFingerprint(pending[pending.length - 1]));
    } catch (error) {
      throw new Error(anchorFaultCode(error));
    }
  }
  /** 在已有事务内落一个锚点（库内一行 + 库外一条）。 */
  insertAuditAnchor(reason) {
    this.assertAuditWritable();
    const head = this.readAuditChainHead();
    const recordedAt = (/* @__PURE__ */ new Date()).toISOString();
    const inserted = this.db.prepare("INSERT INTO knowledge_audit_anchors(head_sequence,head_hash,total,recorded_at,reason) VALUES(?,?,?,?,?)").run(head.headSequence, head.headHash, head.total, recordedAt, reason);
    const record = {
      storeId: this.auditStoreId(),
      anchorId: Number(inserted.lastInsertRowid),
      ...head,
      recordedAt,
      reason
    };
    const { storeId: _storeId, ...anchor } = record;
    this.emitExternalAnchor({ kind: "anchor", storeId: record.storeId, at: recordedAt, reason, anchor });
    return record;
  }
  /** H02-01/P0-5a：写时审计链。**读链头与追加在同一事务内**（外层调用已有事务时走 SAVEPOINT），
   *  因此并发写者不会读到同一链头；prev_hash 唯一索引让任何事务外分叉写入直接失败。
   *  首条链式事件 = GENESIS；旧链外历史（迁移前写入、prev_hash NULL 且 ≤ 水位线）在导出时明示，不重签、不伪造。 */
  event(id, revision, operation, details, tenant) {
    this.assertAuditWritable();
    const encoded = canonical(details);
    this.transaction(() => {
      const namespace = this.revisionNamespace(id, revision, tenant);
      const orgId = namespace.orgId || "default", region = namespace.region || "default";
      const duplicate = this.db.prepare("SELECT 1 FROM knowledge_events WHERE org_id=? AND id=? AND revision=? AND operation=? AND details=? LIMIT 1").get(orgId, id, revision, operation, encoded);
      if (duplicate !== void 0) return;
      const prev = this.db.prepare("SELECT id,revision,operation,details,created_at,prev_hash FROM knowledge_events ORDER BY sequence DESC LIMIT 1").get();
      const prevHash = prev ? auditEventHash(prev.prev_hash ?? AUDIT_GENESIS, prev.id, prev.revision, prev.operation, prev.details, prev.created_at) : AUDIT_GENESIS;
      let now = (/* @__PURE__ */ new Date()).toISOString();
      if (prev && now <= prev.created_at) {
        const bumped = Date.parse(prev.created_at);
        if (Number.isFinite(bumped)) now = new Date(bumped + 1).toISOString();
      }
      const highWater = Number(
        this.db.prepare("SELECT value FROM knowledge_audit_meta WHERE key='audit_max_sequence'").get()?.value ?? 0
      );
      const maxSequence = Number(this.db.prepare("SELECT COALESCE(MAX(sequence),0) AS n FROM knowledge_events").get().n);
      const sequence = Math.max(highWater, maxSequence) + 1;
      this.db.prepare("INSERT INTO knowledge_events(org_id,region,sequence,id,revision,operation,details,created_at,prev_hash) VALUES(?,?,?,?,?,?,?,?,?)").run(orgId, region, sequence, id, revision, operation, encoded, now, prevHash);
      this.db.prepare(
        `INSERT INTO knowledge_audit_meta(key,value) VALUES('audit_max_sequence',?)
           ON CONFLICT(key) DO UPDATE SET value=excluded.value
           WHERE CAST(knowledge_audit_meta.value AS INTEGER) < CAST(excluded.value AS INTEGER)`
      ).run(String(sequence));
      if (sequence % AUDIT_ANCHOR_INTERVAL === 0) this.insertAuditAnchor("interval");
    });
  }
  /** H02-01/P0-5b：迁移水位线——只有 sequence ≤ 水位线的行允许 prev_hash IS NULL（旧链外历史）。
   *  水位线在库首次以 v13 打开时固化：有链式事件则取首条链式事件之前的 NULL 行上界，否则取当前最大 sequence；
   *  固化后不再重算（否则伪造的 NULL 会被吸收进边界），水位线之后的 NULL 锚点一律判伪造。 */
  auditLegacyWatermark() {
    const row = this.db.prepare("SELECT value FROM knowledge_audit_meta WHERE key='audit_legacy_watermark'").get();
    return row ? Number(row.value) : 0;
  }
  /** P0-5c：已提交过的最大 sequence（只增）。当前最大 sequence 低于它 = 尾部被删或序号被复用。 */
  auditHighWater() {
    const row = this.db.prepare("SELECT value FROM knowledge_audit_meta WHERE key='audit_max_sequence'").get();
    return row ? Number(row.value) : 0;
  }
  /** 从当前库读出链头（只读）。链头 hash 与导出/锚点同口径：sha256(prev_hash ?? GENESIS | 行字段)。 */
  readAuditChainHead() {
    const row = this.db.prepare("SELECT sequence,id,revision,operation,details,created_at,prev_hash FROM knowledge_events ORDER BY sequence DESC LIMIT 1").get();
    const total = Number(this.db.prepare("SELECT COUNT(*) AS n FROM knowledge_events").get().n);
    const headHash = row ? auditEventHash(row.prev_hash ?? AUDIT_GENESIS, row.id, row.revision, row.operation, row.details, row.created_at) : null;
    return { headSequence: row?.sequence ?? 0, headHash, total };
  }
  /** P0-5c：持久锚点（只增）。每次链头被读取或显式记录时追加一行；
   *  锚点一旦记录不会被删除或改写，verifyAuditChain 以最严格锚点判定尾部截断/锚点行改写。 */
  recordAuditAnchor(reason) {
    if (typeof reason !== "string" || !reason.trim()) throw new Error("KNOWLEDGE_AUDIT_ANCHOR_REASON_INVALID");
    return this.transaction(() => this.insertAuditAnchor(reason.trim()));
  }
  /** H02-01：审计链头（最大 sequence 事件的计算 hash；空库返回 null）。P0-5c：读取即追加持久锚点。 */
  auditChainHead() {
    return this.transaction(() => this.insertAuditAnchor("chain_head"));
  }
  /** REG-07：库外锚点比对（只读）。返回库外锚点里库内缺失/不一致的锚点 id，供校验与重设基线共用。 */
  externalAnchorDiff() {
    const empty = { entries: 0, live: 0, missing: [], mismatched: [], superseded: [], foreignStore: false, fileTruncated: false, fileRewritten: false, maxSequence: 0, maxTotal: 0, maxAnchorIdInFile: 0 };
    if (!this.externalAnchorSink) return empty;
    const entries = this.externalAnchorSink.list();
    const storeId = this.peekAuditStoreId();
    const state = this.anchorFileState(entries, storeId);
    const superseded = /* @__PURE__ */ new Set();
    for (const entry of entries) {
      if (entry.kind === "rebaseline") for (const anchorId of entry.superseded ?? []) superseded.add(anchorId);
    }
    const byId = this.db.prepare("SELECT head_sequence,head_hash,total FROM knowledge_audit_anchors WHERE anchor_id=?");
    const result = { ...empty, entries: entries.length, superseded: [...superseded], foreignStore: state.foreign, fileTruncated: state.truncated, fileRewritten: state.rewritten, maxAnchorIdInFile: state.maxAnchorId };
    for (const entry of entries) {
      if (entry.storeId !== storeId) continue;
      if (entry.kind !== "anchor" || !entry.anchor) continue;
      const { anchorId, headSequence, headHash, total } = entry.anchor;
      if (superseded.has(anchorId)) continue;
      result.maxSequence = Math.max(result.maxSequence, headSequence);
      result.maxTotal = Math.max(result.maxTotal, total);
      const row = byId.get(anchorId);
      if (!row) result.missing.push(anchorId);
      else if (Number(row.head_sequence) !== headSequence || row.head_hash !== headHash || Number(row.total) !== total) result.mismatched.push(anchorId);
      else result.live += 1;
    }
    return result;
  }
  externalAnchorProblems(diff, headSequence, total) {
    const problems = [];
    if (diff.foreignStore) problems.push("EXTERNAL_ANCHOR_STORE_MISMATCH");
    if (diff.fileTruncated) problems.push("EXTERNAL_ANCHOR_FILE_TRUNCATED");
    if (diff.fileRewritten) problems.push("EXTERNAL_ANCHOR_FILE_REWRITTEN");
    if (diff.missing.length) problems.push("EXTERNAL_ANCHOR_MISSING_IN_DB");
    if (diff.mismatched.length) problems.push("EXTERNAL_ANCHOR_MISMATCH");
    if (headSequence < diff.maxSequence || total < diff.maxTotal) problems.push("TRUNCATED_BELOW_EXTERNAL_ANCHOR");
    return problems;
  }
  /** REG-07：经批准的恢复/回退之后重设基线。把「库外已见证、库内确认不存在」的锚点登记为不再追认
   *  （只增一条 rebaseline 记录，带批准凭据引用与当时库内链头）——截断事实保留在锚点文件里，
   *  后续校验不再把它们当问题。锚点文件曾被清空/截短/改写时同样在此经批准接受其现状（当时的文件条数记入
   *  rebaseline 记录）。没有非空的批准凭据引用不得重设基线；锚点文件不属于本库时不得借重设基线追认。 */
  auditAnchorRebaseline(reason, ticket) {
    if (!this.externalAnchorSink) throw new Error("KNOWLEDGE_AUDIT_ANCHOR_NOT_CONFIGURED");
    if (typeof reason !== "string" || !reason.trim() || reason.length > 500) throw new Error("KNOWLEDGE_AUDIT_ANCHOR_REASON_INVALID");
    if (typeof ticket !== "string" || !ticket.trim() || ticket.length > 160) throw new Error("KNOWLEDGE_AUDIT_ANCHOR_TICKET_REQUIRED");
    return this.transaction(() => {
      const diff = this.externalAnchorDiff();
      if (diff.foreignStore) throw new Error("KNOWLEDGE_AUDIT_ANCHOR_STORE_MISMATCH");
      const head = this.readAuditChainHead();
      const superseded = [.../* @__PURE__ */ new Set([...diff.missing, ...diff.mismatched])];
      const at = (/* @__PURE__ */ new Date()).toISOString();
      this.anchorRebaselinePending = true;
      this.emitExternalAnchor({
        kind: "rebaseline",
        storeId: this.auditStoreId(),
        at,
        reason: reason.trim(),
        ticket: ticket.trim(),
        superseded,
        head,
        fileEntries: diff.entries
      });
      const beyond = diff.maxAnchorIdInFile + 1;
      const bumped = this.db.prepare("UPDATE sqlite_sequence SET seq=? WHERE name='knowledge_audit_anchors' AND seq<?").run(beyond, beyond);
      if (Number(bumped.changes) === 0) {
        const current = this.db.prepare("SELECT seq FROM sqlite_sequence WHERE name='knowledge_audit_anchors'").get();
        if (!current) this.db.prepare("INSERT INTO sqlite_sequence(name,seq) VALUES('knowledge_audit_anchors',?)").run(beyond);
      }
      if (this.anchorStartProblem === "KNOWLEDGE_AUDIT_ANCHOR_FILE_TRUNCATED" || this.anchorStartProblem === "KNOWLEDGE_AUDIT_ANCHOR_FILE_REWRITTEN") {
        this.anchorStartProblem = void 0;
      }
      return { superseded, head, fileEntries: diff.entries };
    });
  }
  /** H02-01/P0-5b/P0-5c：从锚点重算写时链（只验不造）。
   *  - 每条 hash 按写者口径自洽重算：sha256(prev_hash ?? GENESIS | 行字段)；
   *  - 只有 sequence ≤ 迁移水位线的 NULL 锚点行算 legacy，水位线之后 NULL → NULL_ANCHOR_AFTER_WATERMARK；
   *  - 当前 headSequence/total 低于任一持久锚点 → TRUNCATED_BELOW_ANCHOR；
   *  - 当前最大 sequence 低于已提交高水位 → TRUNCATED_BELOW_HIGH_WATER（尾部删除/序号复用）；
   *  - 锚点行的重算 hash 与锚点记录不一致 → ANCHOR_HEAD_HASH_MISMATCH；
   *  - REG-07：装配了库外锚点面时逐条比对 → EXTERNAL_ANCHOR_MISSING_IN_DB / EXTERNAL_ANCHOR_MISMATCH /
   *    EXTERNAL_ANCHOR_STORE_MISMATCH / TRUNCATED_BELOW_EXTERNAL_ANCHOR；锚点文件被清空/截短/改写
   *    （靠库内记忆 audit_external_tail 发现）→ EXTERNAL_ANCHOR_FILE_TRUNCATED / EXTERNAL_ANCHOR_FILE_REWRITTEN；
   *    库外不可读或损坏 → EXTERNAL_ANCHOR_UNREADABLE / EXTERNAL_ANCHOR_FILE_BROKEN。 */
  verifyAuditChain() {
    const rows = this.db.prepare("SELECT sequence,id,revision,operation,details,created_at,prev_hash FROM knowledge_events ORDER BY sequence ASC").all();
    const watermark = this.auditLegacyWatermark();
    const breaks = [];
    const problems = [];
    const computedBySequence = /* @__PURE__ */ new Map();
    let runningHash = AUDIT_GENESIS;
    let legacyRows = 0;
    for (const row of rows) {
      const computedHash = auditEventHash(row.prev_hash ?? AUDIT_GENESIS, row.id, row.revision, row.operation, row.details, row.created_at);
      computedBySequence.set(Number(row.sequence), computedHash);
      if (row.prev_hash === null) {
        if (Number(row.sequence) <= watermark) {
          legacyRows++;
        } else {
          problems.push("NULL_ANCHOR_AFTER_WATERMARK");
          breaks.push({ sequence: row.sequence, id: row.id, expectedPrevHash: runningHash, actualPrevHash: null });
        }
      } else if (row.prev_hash !== runningHash) {
        breaks.push({ sequence: row.sequence, id: row.id, expectedPrevHash: runningHash, actualPrevHash: row.prev_hash });
      }
      runningHash = computedHash;
    }
    const headSequence = rows.length ? Number(rows[rows.length - 1].sequence) : 0;
    const total = rows.length;
    const aggregate = this.db.prepare("SELECT MAX(head_sequence) AS max_sequence, MAX(total) AS max_total, COUNT(*) AS n FROM knowledge_audit_anchors").get();
    let anchor = null;
    if (Number(aggregate.n) > 0) {
      const strictest = this.db.prepare(
        `SELECT anchor_id,head_sequence,head_hash,total FROM knowledge_audit_anchors
           WHERE head_sequence=(SELECT MAX(head_sequence) FROM knowledge_audit_anchors)
           ORDER BY total DESC, anchor_id DESC LIMIT 1`
      ).get();
      anchor = {
        anchorId: Number(strictest.anchor_id),
        headSequence: Number(strictest.head_sequence),
        headHash: strictest.head_hash === null ? null : String(strictest.head_hash),
        total: Number(strictest.total)
      };
      if (headSequence < Number(aggregate.max_sequence ?? 0) || total < Number(aggregate.max_total ?? 0))
        problems.push("TRUNCATED_BELOW_ANCHOR");
      if (anchor.headSequence > 0 && anchor.headHash !== null) {
        const current = computedBySequence.get(anchor.headSequence);
        if (current === void 0) {
          if (!problems.includes("TRUNCATED_BELOW_ANCHOR")) problems.push("TRUNCATED_BELOW_ANCHOR");
        } else if (current !== anchor.headHash) {
          problems.push("ANCHOR_HEAD_HASH_MISMATCH");
        }
      }
    }
    if (headSequence < this.auditHighWater()) problems.push("TRUNCATED_BELOW_HIGH_WATER");
    const external = {
      configured: this.externalAnchorSink !== void 0,
      entries: 0,
      live: 0,
      missing: [],
      mismatched: [],
      superseded: [],
      problems: []
    };
    if (this.externalAnchorSink) {
      try {
        const diff = this.externalAnchorDiff();
        const externalProblems = this.externalAnchorProblems(diff, headSequence, total);
        problems.push(...externalProblems);
        external.entries = diff.entries;
        external.live = diff.live;
        external.missing = diff.missing;
        external.mismatched = diff.mismatched;
        external.superseded = diff.superseded;
        external.problems = externalProblems;
      } catch (error) {
        const code = error instanceof Error && error.message === "KNOWLEDGE_AUDIT_ANCHOR_FILE_UNREADABLE" ? "EXTERNAL_ANCHOR_UNREADABLE" : "EXTERNAL_ANCHOR_FILE_BROKEN";
        problems.push(code);
        external.problems.push(code);
      }
    }
    const uniqueState = this.db.prepare("SELECT value FROM knowledge_audit_meta WHERE key='audit_prev_hash_unique'").get();
    if (uniqueState?.value !== "ok") problems.push("PREV_HASH_UNIQUE_INDEX_UNAVAILABLE");
    return {
      chainValid: breaks.length === 0 && problems.length === 0,
      total,
      breaks,
      problems,
      genesis: AUDIT_GENESIS,
      legacyRows,
      watermark,
      headSequence,
      anchor,
      external
    };
  }
  /** H02-01/P0-5b：审计导出（只验不造）。逐条给出 prevHash/computedHash/ok；只有水位线以内的
   *  NULL 锚点行才算 legacy（ok），水位线之后的 NULL 一律 ok=false。不改库、不补链。 */
  auditExport() {
    const rows = this.db.prepare("SELECT sequence,id,revision,operation,details,created_at,prev_hash FROM knowledge_events ORDER BY sequence ASC").all();
    const watermark = this.auditLegacyWatermark();
    let runningHash = AUDIT_GENESIS;
    const out = [];
    for (const row of rows) {
      const computedHash = auditEventHash(row.prev_hash ?? AUDIT_GENESIS, row.id, row.revision, row.operation, row.details, row.created_at);
      const legacy = row.prev_hash === null && Number(row.sequence) <= watermark;
      const ok = row.prev_hash === null ? legacy : row.prev_hash === runningHash;
      out.push({
        sequence: row.sequence,
        id: row.id,
        revision: row.revision,
        operation: row.operation,
        details: JSON.parse(row.details),
        createdAt: row.created_at,
        prevHash: row.prev_hash,
        computedHash,
        ok,
        legacy
      });
      runningHash = computedHash;
    }
    return out;
  }
  decode(row) {
    const body = normalizeDraft(JSON.parse(String(row.body)));
    const rowOrgId = row.org_id === null || row.org_id === void 0 || row.org_id === "" ? null : row.org_id;
    const rowRegion = row.region === null || row.region === void 0 || row.region === "" ? null : row.region;
    if (digest(body) !== row.digest || body.knowledgeId !== row.id || body.scope !== row.scope || (body.pluginId ?? null) !== row.plugin_id || (body.projectId ?? null) !== row.project_id || (body.orgId ?? null) !== rowOrgId || (body.region ?? null) !== rowRegion || (body.evidenceAttributes?.edcFamily ?? null) !== (row.edc_family ?? null) || (body.evidenceAttributes?.phase ?? null) !== (row.phase ?? null) || (body.evidenceAttributes?.studyType ?? null) !== (row.study_type ?? null))
      throw new Error("KNOWLEDGE_RECORD_CHANGED");
    return {
      ...body,
      revision: Number(row.revision),
      contentDigest: String(row.digest),
      state: String(row.state),
      createdAt: String(row.created_at)
    };
  }
  /** 读取修订。v21（STG-08）：给定租户时只在该租户命名空间内取（外加归属不明的旧行，
   *  与 scoped() 的 NULL 旧行可见性同口径），两个租户的同名同修订互不可见。 */
  get(id, revision, tenant) {
    const clauses = ["id=?"];
    const args = [id];
    if (tenant?.orgId !== void 0) {
      clauses.push("(org_id=? OR org_id IS NULL OR org_id='')");
      args.push(tenant.orgId);
    }
    if (tenant?.region !== void 0) {
      clauses.push("(region=? OR region IS NULL OR region='')");
      args.push(tenant.region);
    }
    if (revision !== void 0) {
      clauses.push("revision=?");
      args.push(revision);
    }
    const where = clauses.join(" AND ");
    const row = revision === void 0 ? this.db.prepare(`SELECT * FROM knowledge_revisions WHERE ${where} ORDER BY revision DESC LIMIT 1`).get(...args) : this.db.prepare(`SELECT * FROM knowledge_revisions WHERE ${where}`).get(...args);
    return row ? this.decode(row) : void 0;
  }
  /** Scope filtering occurs in SQL before bodies are loaded or text searched. */
  scoped(pluginId, projectId, tenant) {
    const orgClause = tenant?.orgId !== void 0 ? "AND (r.org_id=? OR r.org_id IS NULL OR r.org_id='')" : "";
    const regionClause = tenant?.region !== void 0 ? "AND (r.region=? OR r.region IS NULL OR r.region='')" : "";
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
   * 审核面（H03-04）：租户可见范围内指定状态的记录（跨插件；只读）。
   * 与 scoped() 的区别：不按插件收窄——审核面是租户级「独立有权评审」视图；
   * NULL 旧行仅在未提供对应过滤值时可见（与 scoped() 同口径，不猜测迁移归属）。
   */
  listByStates(states, tenant, limit = 500) {
    const stateList = [...new Set(states)];
    if (stateList.length === 0) return [];
    const orgClause = tenant?.orgId !== void 0 ? "AND (r.org_id=? OR r.org_id IS NULL OR r.org_id='')" : "";
    const regionClause = tenant?.region !== void 0 ? "AND (r.region=? OR r.region IS NULL OR r.region='')" : "";
    const args = [...stateList];
    if (tenant?.orgId !== void 0) args.push(tenant.orgId);
    if (tenant?.region !== void 0) args.push(tenant.region);
    args.push(limit);
    return this.db.prepare(
      `SELECT r.* FROM knowledge_revisions r WHERE r.state IN (${stateList.map(() => "?").join(",")})
      ${orgClause} ${regionClause} ORDER BY r.id,r.revision DESC LIMIT ?`
    ).all(...args).map((row) => this.decode(row));
  }
  /**
   * 覆盖矩阵供数（只读精简行）：指定状态的全部记录，不分页（不受 listByStates 的 500 条上限截断）；
   * 只取展开事实行所需的列，cardMeta 用 json_extract 从 body 内取切片，不整行解码。
   * 租户口径与 listByStates 相同：带归属的行必须一致，NULL 旧行在未提供对应过滤值时可见。
   */
  listStatesLean(states, tenant) {
    const stateList = [...new Set(states)];
    if (stateList.length === 0) return [];
    const orgClause = tenant?.orgId !== void 0 ? "AND (r.org_id=? OR r.org_id IS NULL OR r.org_id='')" : "";
    const regionClause = tenant?.region !== void 0 ? "AND (r.region=? OR r.region IS NULL OR r.region='')" : "";
    const args = [...stateList];
    if (tenant?.orgId !== void 0) args.push(tenant.orgId);
    if (tenant?.region !== void 0) args.push(tenant.region);
    return this.db.prepare(
      `SELECT r.id,r.revision,r.state,r.plugin_id,json_extract(r.body,'$.cardMeta') AS card_meta
      FROM knowledge_revisions r WHERE r.state IN (${stateList.map(() => "?").join(",")})
      ${orgClause} ${regionClause} ORDER BY r.id,r.revision DESC`
    ).all(...args).map((row) => ({
      pluginId: String(row.plugin_id ?? ""),
      knowledgeId: String(row.id),
      revision: Number(row.revision),
      state: String(row.state),
      cardMeta: row.card_meta === null ? null : JSON.parse(String(row.card_meta))
    }));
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
    const tenantClause = (tenant?.orgId !== void 0 ? " AND (r.org_id=? OR r.org_id IS NULL OR r.org_id='')" : "") + (tenant?.region !== void 0 ? " AND (r.region=? OR r.region IS NULL OR r.region='')" : "");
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
        SELECT f.id AS id, f.revision AS revision, f.org_id AS org_id, f.region AS region, bm25(knowledge_fts) AS rank
        FROM knowledge_fts f JOIN knowledge_revisions r
          ON r.id=f.id AND r.revision=f.revision AND r.org_id=f.org_id AND r.region=f.region
        WHERE knowledge_fts MATCH ? AND r.state IN (${statePlaceholders}) AND (
          r.scope='shared' OR (r.plugin_id=? AND r.scope='plugin')
          OR (r.plugin_id=? AND r.project_id=? AND r.scope='project'))${tenantClause}
        ${facetClauses.join("\n")}
      ),
      newest AS (SELECT org_id, region, id, MAX(revision) AS revision FROM matched GROUP BY org_id, region, id)`;
    const order = `ORDER BY CASE r.scope WHEN 'project' THEN 0 WHEN 'plugin' THEN 1 ELSE 2 END, x.rank, r.id`;
    const refRows = this.db.prepare(
      `${cte}
        SELECT r.id AS id, r.revision AS revision, r.digest AS digest, r.state AS state, r.org_id AS org_id, r.region AS region
        FROM matched x JOIN newest n ON x.id=n.id AND x.revision=n.revision AND x.org_id=n.org_id AND x.region=n.region
        JOIN knowledge_revisions r ON r.id=x.id AND r.revision=n.revision AND r.org_id=x.org_id AND r.region=x.region
        ${order}`
    ).all(...args);
    const refs = refRows.map((row) => ({
      id: String(row.id),
      revision: Number(row.revision),
      digest: String(row.digest),
      state: String(row.state)
    }));
    const items = refRows.slice(offset, offset + limit).map((row) => this.get(String(row.id), Number(row.revision), { orgId: String(row.org_id ?? ""), region: String(row.region ?? "") })).filter((record) => record !== void 0);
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
    const body = normalizeDraft(value);
    const namespace = { orgId: body.orgId ?? "", region: body.region ?? "" };
    const previous = this.get(body.knowledgeId, void 0, namespace);
    if (previous?.orgId !== void 0 && body.orgId !== void 0 && previous.orgId !== body.orgId)
      throw new Error("KNOWLEDGE_TENANT_CONFLICT");
    if ((previous?.revision ?? 0) !== expectedRevision) throw new Error("KNOWLEDGE_REVISION_STALE");
    if (previous && (previous.scope !== body.scope || previous.pluginId !== body.pluginId || previous.projectId !== body.projectId || previous.orgId !== body.orgId || previous.region !== body.region))
      throw new Error("KNOWLEDGE_PROMOTION_REQUIRES_NEW_ID");
    if (previous && !sameApplicabilityBoundary(previous, body)) throw new Error("KNOWLEDGE_VARIANT_REQUIRES_NEW_ID");
    const hash = digest(body);
    if (previous?.contentDigest === hash) return previous;
    const revision = expectedRevision + 1, createdAt = (/* @__PURE__ */ new Date()).toISOString();
    this.db.prepare(
      "INSERT INTO knowledge_revisions(org_id,region,id,revision,digest,state,scope,plugin_id,project_id,body,created_at,edc_family,phase,study_type) VALUES(?,?,?,?,?,'CANDIDATE',?,?,?,?,?,?,?,?)"
    ).run(
      namespace.orgId,
      namespace.region,
      body.knowledgeId,
      revision,
      hash,
      body.scope,
      body.pluginId ?? null,
      body.projectId ?? null,
      canonical(body),
      createdAt,
      body.evidenceAttributes?.edcFamily ?? null,
      body.evidenceAttributes?.phase ?? null,
      body.evidenceAttributes?.studyType ?? null
    );
    if (this.ftsEnabled)
      this.db.prepare("INSERT INTO knowledge_fts(id,revision,org_id,region,text) VALUES(?,?,?,?,?)").run(body.knowledgeId, revision, namespace.orgId, namespace.region, searchText(body));
    const tagStmt = this.db.prepare("INSERT OR IGNORE INTO knowledge_tags(org_id,region,id,revision,facet,value) VALUES(?,?,?,?,?,?)");
    insertTags((orgId, region, id, revision2, facet, value2) => tagStmt.run(orgId, region, id, revision2, facet, value2), body.knowledgeId, revision, body);
    this.event(body.knowledgeId, revision, "CANDIDATE_CAPTURED", { contentDigest: hash }, namespace);
    if (previous !== void 0 && translationIdentity(previous) !== translationIdentity(body))
      this.recordChangeImpact({
        knowledgeId: body.knowledgeId,
        revision,
        changeKind: "TRANSLATION_CHANGED",
        actor: "system:knowledge-write",
        affectedRevision: previous.revision
      });
    return { ...body, revision, contentDigest: hash, state: "CANDIDATE", createdAt };
  }
  setState(id, revision, state, details, tenant) {
    const namespace = this.revisionNamespace(id, revision, tenant);
    const record = this.get(id, revision, namespace);
    if (!record) throw new Error("KNOWLEDGE_NOT_FOUND");
    this.db.prepare("UPDATE knowledge_revisions SET state=? WHERE org_id=? AND region=? AND id=? AND revision=?").run(state, namespace.orgId, namespace.region, id, revision);
    this.event(id, revision, state, details, namespace);
  }
  supersedeActive(id, exceptRevision, tenant) {
    const namespace = this.revisionNamespace(id, exceptRevision, tenant);
    for (const row of this.db.prepare("SELECT revision FROM knowledge_revisions WHERE org_id=? AND region=? AND id=? AND state='ACTIVE' AND revision!=?").all(namespace.orgId, namespace.region, id, exceptRevision)) {
      this.setState(id, Number(row.revision), "SUPERSEDED", { replacement: exceptRevision }, namespace);
    }
    this.db.prepare("UPDATE knowledge_revalidation_requests SET state='DONE', closed_at=? WHERE knowledge_id=? AND state='OPEN' AND revision<?").run((/* @__PURE__ */ new Date()).toISOString(), id, exceptRevision);
  }
  /** v21（STG-08）：修订行的租户命名空间（org_id,region）。
   *  显式给定（两个分量都给了）时直接用：写入方已知自己盖章的租户。
   *  否则按 (id,revision) 唯一确定；命中多个命名空间 = 该修订在两个租户都存在，此时无租户上下文的
   *  状态/事件写入会误改别人家的行，故失败关闭 KNOWLEDGE_TENANT_AMBIGUOUS，要求调用方带租户。
   *  零命中按旧口径回 'default'（历史上事件/派生行的归属回退，不用于修订行本身）。 */
  revisionNamespace(id, revision, tenant) {
    if (tenant?.orgId !== void 0 && tenant?.region !== void 0) return { orgId: tenant.orgId, region: tenant.region };
    const rows = this.db.prepare("SELECT DISTINCT org_id,region FROM knowledge_revisions WHERE id=? AND revision=?").all(id, revision);
    if (rows.length > 1) throw new Error("KNOWLEDGE_TENANT_AMBIGUOUS");
    const base = rows.length === 1 ? { orgId: String(rows[0].org_id ?? ""), region: String(rows[0].region ?? "") } : { orgId: "default", region: "default" };
    return { orgId: tenant?.orgId ?? base.orgId, region: tenant?.region ?? base.region };
  }
  /** 某修订的全部验证证据（in-process 与 cross-process 两条路径都落在这里或 receipts 表）。
   *  QA P0-7 的重验清除需要「有合格验证证据」而不是「operator 点一下」。 */
  validationsFor(knowledgeId, revision) {
    const rows = this.db.prepare("SELECT id, body, candidate_digest FROM knowledge_validations WHERE knowledge_id=? AND revision=?").all(knowledgeId, revision);
    return rows.map((row) => {
      let body = {};
      try {
        body = JSON.parse(String(row.body));
      } catch {
        body = {};
      }
      return {
        id: String(row.id),
        digest: String(row.candidate_digest),
        passed: body.passed === true,
        scope: String(body.validationScope ?? "TOOL_REGRESSION_ONLY")
      };
    });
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
  // ── KNW-26：影响索引（有范围重评） ────────────────────────────────────────
  /** 同一 (tenant, knowledge, revision, changeKind) 只记一条影响；重复变更事件返回原行，不追加第二条事实。 */
  impactIndexInsert(value) {
    const revisionTenant = value.orgId === void 0 || value.region === void 0 ? this.db.prepare("SELECT org_id,region FROM knowledge_revisions WHERE id=? AND revision=? ORDER BY org_id,region LIMIT 1").get(value.knowledgeId, value.revision) : void 0;
    const orgId = value.orgId ?? (revisionTenant?.org_id || "default"), region = value.region ?? (revisionTenant?.region || "default");
    const existing = this.db.prepare("SELECT * FROM knowledge_impact_index WHERE org_id=? AND knowledge_id=? AND revision=? AND change_kind=?").get(orgId, value.knowledgeId, value.revision, value.changeKind);
    if (existing) return { record: decodeImpactIndex(existing), duplicate: true };
    this.db.prepare("INSERT INTO knowledge_impact_index(org_id,region,impact_id,knowledge_id,revision,change_kind,scope,affected_release_ids,status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)").run(
      orgId,
      region,
      value.impactId,
      value.knowledgeId,
      value.revision,
      value.changeKind,
      canonical(value.scope),
      canonical(value.affectedReleaseIds),
      value.status,
      value.createdAt
    );
    return { record: value, duplicate: false };
  }
  /** KNW-26：文控源登记——复用 registry 同口径校验与去重，直接写本库连接（不另开 SQLite 文件）。
   *  换版影响经 impact 交给本 store 的影响索引；未装配时只登记。 */
  registerSource(source, actor, impact) {
    return registerSource(this.db, source, actor, impact);
  }
  /** KNW-19：通用 taxonomy 写入面（登记/读取/解析）——直接写本库连接，命名空间隔离在 terms.ts。 */
  registerTaxonomyTerm(term, actor) {
    registerTaxonomyTerm(this.db, term, actor);
  }
  listTaxonomyTerms(query) {
    return listTaxonomyTerms(this.db, query);
  }
  resolveTaxonomyTerm(query) {
    return resolveTerm(this.db, query);
  }
  /** PRJ-05：项目档案人工更正——新修订 + profile_audit 留痕 + 学习信号同事务写入。 */
  applyProfileCorrection(input) {
    return applyCorrection(this.db, input);
  }
  profileAuditRows(projectId, options = {}) {
    return profileAudit(this.db, projectId, options);
  }
  /** KNW-26：文控源↔知识记录映射（KNW-20 来源登记的换版接入点）——导入/发布路径登记引用；
   *  换版时 registry.registerSource 按 sourceId 反查受影响 knowledge@revision 再落影响索引。
   *  同一 (knowledge_id, revision, source_id) 幂等 upsert，只更新 source_revision 与登记时刻。 */
  linkKnowledgeSource(input) {
    this.db.prepare(`INSERT INTO knowledge_source_record_links(knowledge_id,revision,source_id,source_revision,linked_at) VALUES(?,?,?,?,?)
        ON CONFLICT(knowledge_id,revision,source_id) DO UPDATE SET source_revision=excluded.source_revision, linked_at=excluded.linked_at`).run(input.knowledgeId, input.revision, input.sourceId, input.sourceRevision, (/* @__PURE__ */ new Date()).toISOString());
  }
  /** 读取引用某来源的全部知识修订（来源换版的影响范围）；调用方负责租户范围判定。 */
  knowledgeLinkedToSource(sourceId) {
    const rows = this.db.prepare("SELECT knowledge_id, revision FROM knowledge_source_record_links WHERE source_id=? ORDER BY knowledge_id, revision").all(sourceId);
    const links = [];
    for (const row of rows) {
      const revision = row.revision;
      if (typeof revision === "number") links.push({ knowledgeId: String(row.knowledge_id), revision });
    }
    return links;
  }
  /** KNW-26：变更事件（套件换版、翻译版本等）落影响索引并发重评请求——与 feedback-ledger.requestRevalidation
   *  写同一张 knowledge_revalidation_requests 表与同一个 REVALIDATION_REQUESTED 事件；库层没有操作者主体，
   *  requestedBy 固定为系统写者标识，不冒充操作者治理动作。影响范围取记录自身的区域/项目，
   *  受影响发布按「仍 CURRENT 且引用同一 knowledge@revision」逐条计算（与撤回同口径）。 */
  recordChangeImpact(input) {
    const record = this.get(input.knowledgeId, input.revision);
    if (!record) return false;
    const tenant = { orgId: record.orgId, region: record.region };
    const affectedReleaseIds = record.pluginId === void 0 ? [] : this.releasesList(tenant, record.pluginId, { state: "CURRENT" }).filter((other) => other.entries.some((entry) => entry.knowledgeId === input.knowledgeId && entry.revision === (input.affectedRevision ?? input.revision))).map((other) => other.releaseId);
    const written = this.impactIndexInsert({
      orgId: record.orgId ?? "default",
      region: record.region ?? "default",
      impactId: randomUUID2(),
      knowledgeId: input.knowledgeId,
      revision: input.revision,
      changeKind: input.changeKind,
      scope: {
        audiences: [],
        regions: record.region !== void 0 ? [record.region] : [],
        projects: record.projectId !== void 0 && record.projectId !== "" ? [record.projectId] : []
      },
      affectedReleaseIds,
      status: "PENDING_VALIDATION",
      createdAt: (/* @__PURE__ */ new Date()).toISOString()
    });
    if (record.pluginId !== void 0) {
      const request = this.revalidationInsert({
        requestId: randomUUID2(),
        orgId: record.orgId ?? "",
        region: record.region ?? "",
        pluginId: record.pluginId,
        knowledgeId: input.knowledgeId,
        revision: input.revision,
        reasonCode: "OUTDATED",
        note: input.changeKind,
        requestedBy: input.actor,
        state: "OPEN",
        createdAt: (/* @__PURE__ */ new Date()).toISOString()
      });
      if (!request.duplicate) {
        this.event(input.knowledgeId, input.revision, "REVALIDATION_REQUESTED", {
          requestId: request.record.requestId,
          reasonCode: "OUTDATED",
          requestedBy: input.actor
        });
      }
    }
    return !written.duplicate;
  }
  /** 影响索引查询：按租户/知识/修订/状态过滤；未给租户时保持全局视图（调用方负责租户范围判定）。 */
  impactIndexList(options = {}) {
    const clauses = [];
    const args = [];
    if (options.orgId !== void 0) {
      clauses.push("org_id=?");
      args.push(options.orgId);
    }
    if (options.region !== void 0) {
      clauses.push("region=?");
      args.push(options.region);
    }
    if (options.knowledgeId !== void 0) {
      clauses.push("knowledge_id=?");
      args.push(options.knowledgeId);
    }
    if (options.revision !== void 0) {
      clauses.push("revision=?");
      args.push(options.revision);
    }
    if (options.status !== void 0) {
      clauses.push("status=?");
      args.push(options.status);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db.prepare(`SELECT * FROM knowledge_impact_index ${where} ORDER BY created_at DESC, impact_id DESC LIMIT ?`).all(...args, options.limit ?? 100);
    return rows.map(decodeImpactIndex);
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
  /** KNW-05：学习预算闸（作用域 = 租户|区域|插件）。表按需自建；CAS 扣减见 learning-budget-schema.ts。 */
  learningBudgetGate(scopeId, totalCases, capPct = 20) {
    applyLearningBudgetSchema(this.db);
    return createLearningBudgetGate(this.db, { scopeId, totalCases, capPct });
  }
  /** KNW-13：一条知识使用事实入账（幂等：fact_id 主键 + 自然键唯一索引，重复写返回 false）。 */
  usageFactRecord(fact) {
    return createUsageFactLedger(this.db).record(fact);
  }
  /** KNW-13：按 Run 读回使用事实（只读，含缺观测的未知事实）。 */
  usageFactsFor(runId) {
    return createUsageFactLedger(this.db).list(runId);
  }
  /** KNW-23：检索调用事实入账（幂等：同 call_id 重复写返回 false）。 */
  retrievalCallRecord(call) {
    return createRetrievalCallLedger(this.db).record(call);
  }
  /** KNW-23：按 Run 读回检索调用账（query/filters/版本/绑定/命中/装入）。 */
  retrievalCallsFor(runId) {
    return createRetrievalCallLedger(this.db).list(runId);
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
  validationTaskInsert(value) {
    const result = this.db.prepare(`INSERT OR IGNORE INTO knowledge_validation_tasks
      (task_id,idempotency_key,plugin_id,org_id,region,project_id,knowledge_id,revision,candidate_digest,validator_id,state,attempt,execution_epoch,next_attempt_at,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,0,?,?,?,?)`).run(value.taskId, value.idempotencyKey, value.pluginId, value.orgId, value.region, value.projectId ?? null, value.knowledgeId, value.revision, value.candidateDigest, value.validatorId, value.state, value.executionEpoch, value.nextAttemptAt, value.createdAt, value.updatedAt);
    return Number(result.changes) === 1;
  }
  validationTask(taskId) {
    const row = this.db.prepare("SELECT * FROM knowledge_validation_tasks WHERE task_id=?").get(taskId);
    return row ? decodeValidationTask(row) : void 0;
  }
  validationTaskByKey(idempotencyKey) {
    const row = this.db.prepare("SELECT * FROM knowledge_validation_tasks WHERE idempotency_key=?").get(idempotencyKey);
    return row ? decodeValidationTask(row) : void 0;
  }
  validationTaskClaim(executorId, now, leaseExpiresAt) {
    const row = this.db.prepare(`UPDATE knowledge_validation_tasks
      SET state='LEASED',attempt=attempt+1,execution_epoch=execution_epoch+1,executor_id=?,lease_expires_at=?,updated_at=?
      WHERE task_id=(SELECT task_id FROM knowledge_validation_tasks
        WHERE (state IN ('QUEUED','RETRY') AND next_attempt_at<=?) OR (state='LEASED' AND lease_expires_at<=?)
        ORDER BY next_attempt_at,created_at,task_id LIMIT 1)
      RETURNING *`).get(executorId, leaseExpiresAt, now, now, now);
    return row ? decodeValidationTask(row) : void 0;
  }
  validationTaskUpdateLease(taskId, executorId, epoch, leaseExpiresAt, updatedAt) {
    const result = this.db.prepare(`UPDATE knowledge_validation_tasks SET lease_expires_at=?,updated_at=? WHERE task_id=? AND state='LEASED' AND executor_id=? AND execution_epoch=?`).run(leaseExpiresAt, updatedAt, taskId, executorId, epoch);
    return Number(result.changes) === 1;
  }
  validationTaskComplete(taskId, executorId, epoch, requestId, outcome, detail, updatedAt) {
    const result = this.db.prepare(`UPDATE knowledge_validation_tasks SET state='COMPLETED',request_id=?,outcome=?,detail=?,lease_expires_at=NULL,updated_at=? WHERE task_id=? AND state='LEASED' AND executor_id=? AND execution_epoch=?`).run(requestId, outcome, canonical(detail), updatedAt, taskId, executorId, epoch);
    return Number(result.changes) === 1;
  }
  validationTaskRetry(taskId, executorId, epoch, nextAttemptAt, reason, dead, updatedAt) {
    const result = this.db.prepare(`UPDATE knowledge_validation_tasks SET state=?,reason=?,next_attempt_at=?,lease_expires_at=NULL,updated_at=? WHERE task_id=? AND state='LEASED' AND executor_id=? AND execution_epoch=?`).run(dead ? "DEAD" : "RETRY", reason, nextAttemptAt, updatedAt, taskId, executorId, epoch);
    return Number(result.changes) === 1;
  }
  validationTasks(limit = 100) {
    return this.db.prepare("SELECT * FROM knowledge_validation_tasks ORDER BY created_at LIMIT ?").all(limit).map(decodeValidationTask);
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
  /** 引用台账：同一 (tenant, Run, 修订) 的引用幂等。 */
  recordCitation(value, tenant = {}) {
    const result = this.db.prepare(
      "INSERT OR IGNORE INTO knowledge_citations(org_id,region,run_id,snapshot_digest,knowledge_id,revision,digest,cited_by,cited_at) VALUES(?,?,?,?,?,?,?,?,?)"
    ).run(
      tenant.orgId ?? "default",
      tenant.region ?? "default",
      value.runId,
      value.snapshotDigest,
      value.knowledgeId,
      value.revision,
      value.contentDigest,
      value.citedBy,
      value.citedAt
    );
    return Number(result.changes) ? "new" : "existing";
  }
  citationsForRun(runId, tenant = {}) {
    const clauses = ["run_id=?"];
    const args = [runId];
    if (tenant.orgId !== void 0) {
      clauses.push("org_id=?");
      args.push(tenant.orgId);
    }
    if (tenant.region !== void 0) {
      clauses.push("region=?");
      args.push(tenant.region);
    }
    return this.db.prepare(`SELECT * FROM knowledge_citations WHERE ${clauses.join(" AND ")} ORDER BY knowledge_id,revision`).all(...args).map((row) => ({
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
  /** U-05：按候选 knowledgeId 反查来源个案（提案 JSON 内的绑定，无新列/新 schema 版本）。 */
  learningCaseByKnowledgeId(knowledgeId) {
    const row = this.db.prepare("SELECT * FROM learning_cases WHERE json_extract(proposal,'$.knowledgeId')=? LIMIT 1").get(knowledgeId);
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
  // ---------- L3 个案项目枚举（缺陷 b：capture 报错提示可用 projectId；只回标识与计数，不回个案正文） ----------
  learningCaseProjectStats(tenant, pluginId, status, projectId) {
    const projectClause = projectId !== void 0 ? " AND project_id=?" : "";
    const projectArgs = projectId !== void 0 ? [projectId] : [];
    const rows = status ? this.db.prepare(
      `SELECT project_id, COUNT(*) AS total,
                    SUM(CASE WHEN status='PENDING' THEN 1 ELSE 0 END) AS pending
             FROM learning_cases WHERE org_id=? AND region=? AND plugin_id=? AND status=? AND project_id IS NOT NULL${projectClause}
             GROUP BY project_id ORDER BY project_id`
    ).all(tenant.orgId ?? "", tenant.region ?? "", pluginId, status, ...projectArgs) : this.db.prepare(
      `SELECT project_id, COUNT(*) AS total,
                    SUM(CASE WHEN status='PENDING' THEN 1 ELSE 0 END) AS pending
             FROM learning_cases WHERE org_id=? AND region=? AND plugin_id=? AND project_id IS NOT NULL${projectClause}
             GROUP BY project_id ORDER BY project_id`
    ).all(tenant.orgId ?? "", tenant.region ?? "", pluginId, ...projectArgs);
    return rows.map((row) => ({
      projectId: String(row.project_id),
      total: Number(row.total),
      pending: Number(row.pending)
    }));
  }
  // ---------- v14 通用模板资产：版本化绑定 + 库外内容寻址资产（REG-12/REG-03③） ----------
  /** 旧 `dvp_templates`（asset BLOB）→ 通用资产引用 + 资产文件。幂等；旧表只读保留。 */
  migrateLegacyTemplates() {
    const legacy = this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='dvp_templates'").get();
    if (!legacy) return;
    const rows = this.db.prepare("SELECT plugin_id,org_id,region,version,sha256,asset,source_project,note,registered_by,registered_at,pinned FROM dvp_templates").all();
    for (const row of rows) {
      const sha256 = String(row.sha256);
      const bytes = Buffer.from(row.asset);
      if (!/^[a-f0-9]{64}$/.test(sha256) || !bytes.length) continue;
      const createdAt = String(row.registered_at);
      this.writeAsset(sha256, bytes);
      this.db.prepare("INSERT OR IGNORE INTO knowledge_assets(asset_id,sha256,byte_size,media_type,relative_path,created_at) VALUES(?,?,?,?,?,?)").run(sha256, sha256, bytes.length, TEMPLATE_MEDIA_TYPE, `knowledge-assets/${sha256}.bin`, createdAt);
      this.db.prepare("INSERT OR IGNORE INTO knowledge_asset_versions(owner_plugin_id,org_id,region,version,asset_id,source_project,note,registered_by,registered_at,pinned) VALUES(?,?,?,?,?,?,?,?,?,?)").run(
        String(row.plugin_id),
        String(row.org_id),
        String(row.region),
        Number(row.version),
        sha256,
        row.source_project === null || row.source_project === void 0 ? null : String(row.source_project),
        row.note === null || row.note === void 0 ? null : String(row.note),
        row.registered_by === null || row.registered_by === void 0 ? null : String(row.registered_by),
        createdAt,
        Number(row.pinned)
      );
    }
  }
  writeAsset(sha256, bytes) {
    if (!/^[a-f0-9]{64}$/.test(sha256)) throw new Error("ASSET_ID_INVALID");
    const target = join(this.assetsDir, `${sha256}.bin`);
    if (existsSync(target)) return;
    mkdirSync(this.assetsDir, { recursive: true });
    const tmp = `${target}.tmp-${process.pid}-${randomUUID2()}`;
    writeFileSync(tmp, bytes);
    renameSync(tmp, target);
  }
  readAsset(sha256) {
    if (!/^[a-f0-9]{64}$/.test(sha256)) return void 0;
    try {
      return readFileSync(join(this.assetsDir, `${sha256}.bin`));
    } catch {
      return void 0;
    }
  }
  templateInsert(record) {
    this.writeAsset(record.sha256, record.asset);
    return this.transaction(() => {
      const existing = this.db.prepare("SELECT version FROM knowledge_asset_versions WHERE owner_plugin_id=? AND org_id=? AND region=? AND asset_id=?").get(record.pluginId, record.orgId, record.region, record.sha256);
      if (existing) return { version: Number(existing.version), duplicate: true };
      const head = this.db.prepare("SELECT MAX(version) AS head FROM knowledge_asset_versions WHERE owner_plugin_id=? AND org_id=? AND region=?").get(record.pluginId, record.orgId, record.region);
      const version = Number(head.head ?? 0) + 1;
      this.db.prepare("INSERT OR IGNORE INTO knowledge_assets(asset_id,sha256,byte_size,media_type,relative_path,created_at) VALUES(?,?,?,?,?,?)").run(
        record.sha256,
        record.sha256,
        record.asset.length,
        TEMPLATE_MEDIA_TYPE,
        `knowledge-assets/${record.sha256}.bin`,
        record.registeredAt
      );
      this.db.prepare(
        "INSERT INTO knowledge_asset_versions(owner_plugin_id,org_id,region,version,asset_id,source_project,note,registered_by,registered_at,pinned) VALUES(?,?,?,?,?,?,?,?,?,0)"
      ).run(
        record.pluginId,
        record.orgId,
        record.region,
        version,
        record.sha256,
        record.sourceProject ?? null,
        record.note ?? null,
        record.registeredBy ?? null,
        record.registeredAt
      );
      return { version, duplicate: false };
    });
  }
  assetVersionRow(tenant, pluginId, where, value) {
    const row = this.db.prepare(
      `SELECT v.*, a.sha256 AS asset_sha256 FROM knowledge_asset_versions v JOIN knowledge_assets a ON a.asset_id=v.asset_id
         WHERE v.owner_plugin_id=? AND v.org_id=? AND v.region=? AND ${where}`
    ).get(pluginId, tenant.orgId ?? "", tenant.region ?? "", value);
    if (!row) return void 0;
    const asset = this.readAsset(String(row.asset_id));
    if (!asset) return void 0;
    return decodeAssetVersion(row, asset);
  }
  templateByDigest(tenant, pluginId, sha256) {
    return this.assetVersionRow(tenant, pluginId, "v.asset_id=?", sha256);
  }
  templateGetVersion(tenant, pluginId, version) {
    return this.assetVersionRow(tenant, pluginId, "v.version=?", version);
  }
  /** 解析生效版本：有 pin 用 pin（pin 指向的版本被删/不存在时回退最新并如实返回 pinnedVersion），否则最新版。 */
  templateResolveLatest(tenant, pluginId) {
    const pinned = this.db.prepare("SELECT version FROM knowledge_asset_versions WHERE owner_plugin_id=? AND org_id=? AND region=? AND pinned=1").get(pluginId, tenant.orgId ?? "", tenant.region ?? "");
    const byPin = pinned ? this.templateGetVersion(tenant, pluginId, Number(pinned.version)) : void 0;
    if (byPin) return { record: byPin, pinnedVersion: Number(pinned.version) };
    const head = this.db.prepare("SELECT MAX(version) AS head FROM knowledge_asset_versions WHERE owner_plugin_id=? AND org_id=? AND region=?").get(pluginId, tenant.orgId ?? "", tenant.region ?? "");
    if (head.head === null || head.head === void 0) return void 0;
    const record = this.templateGetVersion(tenant, pluginId, Number(head.head));
    return record ? { record, pinnedVersion: null } : void 0;
  }
  templateList(tenant, pluginId) {
    const rows = this.db.prepare(
      "SELECT version,asset_id,source_project,note,registered_by,registered_at,pinned FROM knowledge_asset_versions WHERE owner_plugin_id=? AND org_id=? AND region=? ORDER BY version"
    ).all(pluginId, tenant.orgId ?? "", tenant.region ?? "");
    return rows.map((row) => ({
      pluginId,
      version: Number(row.version),
      sha256: String(row.asset_id),
      ...row.source_project !== null && row.source_project !== void 0 ? { sourceProject: String(row.source_project) } : {},
      ...row.note !== null && row.note !== void 0 ? { note: String(row.note) } : {},
      registeredBy: row.registered_by === null || row.registered_by === void 0 ? "" : String(row.registered_by),
      registeredAt: String(row.registered_at),
      pinned: Number(row.pinned) === 1
    }));
  }
  templateSetPin(tenant, pluginId, version) {
    this.transaction(() => {
      this.db.prepare("UPDATE knowledge_asset_versions SET pinned=0 WHERE owner_plugin_id=? AND org_id=? AND region=? AND pinned=1").run(pluginId, tenant.orgId ?? "", tenant.region ?? "");
      if (version !== null) {
        const exists = this.db.prepare("SELECT 1 FROM knowledge_asset_versions WHERE owner_plugin_id=? AND org_id=? AND region=? AND version=?").get(pluginId, tenant.orgId ?? "", tenant.region ?? "", version);
        if (!exists) throw new Error("TEMPLATE_VERSION_NOT_FOUND");
        this.db.prepare("UPDATE knowledge_asset_versions SET pinned=1 WHERE owner_plugin_id=? AND org_id=? AND region=? AND version=?").run(pluginId, tenant.orgId ?? "", tenant.region ?? "", version);
      }
      return true;
    });
  }
  // ---------- L3 发布清单：不可变清单 + expectedVersion 指针 + 撤回台账 ----------
  releaseInsert(record) {
    this.db.prepare(
      "INSERT INTO knowledge_releases(release_id,plugin_id,org_id,region,audience,entries,manifest_digest,eval_report_ref,approver,prev_release_id,state,stage,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,'CURRENT','STAGED',?)"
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
  /** QA P0-4：把阶段推进持久化，并与库内当前阶段比对（调用方的 from 只是「它以为的当前阶段」）。 */
  releaseSetStage(releaseId, from, to) {
    const result = this.db.prepare("UPDATE knowledge_releases SET stage=? WHERE release_id=? AND stage=?").run(to, releaseId, from);
    return Number(result.changes) === 1;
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
  /** 撤回：发布置 WITHDRAWN，条目逐条入台账（先阻止新取用，T06/§5 release.withdraw）；
   *  同一事务内写 KNW-28 墓碑，记录水位、在途阻断（发布条目清单）与接收者。 */
  releaseWithdraw(releaseId, entries, reason, code = "OTHER") {
    this.transaction(() => {
      const withdrawnAt = (/* @__PURE__ */ new Date()).toISOString();
      this.db.prepare("UPDATE knowledge_releases SET state='WITHDRAWN' WHERE release_id=? AND state='CURRENT'").run(releaseId);
      const row = this.db.prepare("SELECT state,org_id,region,audience FROM knowledge_releases WHERE release_id=?").get(releaseId);
      if (!row || String(row.state) !== "WITHDRAWN") throw new Error("RELEASE_WITHDRAW_CONFLICT");
      const insert = this.db.prepare(
        "INSERT OR IGNORE INTO knowledge_release_withdrawals(release_id,knowledge_id,revision,reason,code,withdrawn_at) VALUES(?,?,?,?,?,?)"
      );
      const insertTombstone = this.db.prepare(
        "INSERT OR IGNORE INTO knowledge_release_tombstones(tombstone_id,release_id,org_id,region,audience,knowledge_id,revision,watermark,recipients,in_flight_blocks,cache_invalidated,reason,code,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)"
      );
      const watermarkStmt = this.db.prepare("SELECT MAX(revision) AS rev FROM knowledge_revisions WHERE id=?");
      const orgId = String(row.org_id ?? "");
      const region = String(row.region ?? "");
      const audience = String(row.audience);
      const recipients = Array.from(/* @__PURE__ */ new Set([
        audience,
        ...orgId ? [`org:${orgId}`] : [],
        ...region ? [`region:${region}`] : []
      ]));
      const inFlightBlocks = canonical({
        runBlocking: "UNAVAILABLE",
        releaseEntryCount: entries.length,
        releaseEntries: entries.map((entry) => ({ knowledgeId: entry.knowledgeId, revision: entry.revision }))
      });
      for (const entry of entries) {
        insert.run(releaseId, entry.knowledgeId, entry.revision, reason, code, withdrawnAt);
        const maxRev = watermarkStmt.get(entry.knowledgeId);
        const watermark = maxRev?.rev === null || maxRev?.rev === void 0 ? entry.revision : Number(maxRev.rev);
        insertTombstone.run(
          randomUUID2(),
          releaseId,
          orgId,
          region,
          audience,
          entry.knowledgeId,
          entry.revision,
          watermark,
          canonical(recipients),
          inFlightBlocks,
          0,
          reason,
          code,
          withdrawnAt
        );
      }
    });
  }
  /** FAL-10：区域撤回台账与可信水位现状（读侧守卫用；只读）。 */
  regionRevocationState(orgId, region) {
    return regionWatermarkState(this.db, orgId, region);
  }
  /** FAL-10：登记区域可信撤回水位（只升不降）。 */
  regionWatermarkRecord(orgId, region, watermark, recordedAt) {
    return regionWatermarkRecord(this.db, orgId, region, watermark, recordedAt);
  }
  /** KNW-28：撤回墓碑查询；不传 releaseId 时返回全部（按撤回时间倒序）。 */
  releaseTombstones(releaseId) {
    const rows = releaseId === void 0 ? this.db.prepare("SELECT * FROM knowledge_release_tombstones ORDER BY created_at DESC,tombstone_id").all() : this.db.prepare("SELECT * FROM knowledge_release_tombstones WHERE release_id=? ORDER BY tombstone_id").all(releaseId);
    return rows.map(decodeReleaseTombstone);
  }
  /** KNW-30：分诊决定登记（UPSERT）——同一 caseId 重复登记覆盖为最新决定；created_at 保留首次落库时刻。 */
  triageDecisionUpsert(record) {
    this.db.prepare(
      `INSERT INTO knowledge_triage_decisions(case_id,category,decided_by_subject,decided_by_independent,plan_id,reasons_json,deprojected,deduplicated,independently_verified,audience_published,decided_at,created_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(case_id) DO UPDATE SET
           category=excluded.category,
           decided_by_subject=excluded.decided_by_subject,
           decided_by_independent=excluded.decided_by_independent,
           plan_id=excluded.plan_id,
           reasons_json=excluded.reasons_json,
           deprojected=excluded.deprojected,
           deduplicated=excluded.deduplicated,
           independently_verified=excluded.independently_verified,
           audience_published=excluded.audience_published,
           decided_at=excluded.decided_at`
    ).run(
      record.caseId,
      record.category,
      record.decidedBy.subject,
      record.decidedBy.independent ? 1 : 0,
      record.planId,
      canonical(record.reasons),
      record.deprojected ? 1 : 0,
      record.deduplicated ? 1 : 0,
      record.independentlyVerified ? 1 : 0,
      record.audiencePublished ? 1 : 0,
      record.at,
      record.createdAt
    );
  }
  /** KNW-30：按个案读分诊决定；无记录时返回 undefined（调用方保持既有行为，不猜）。 */
  triageDecisionGet(caseId) {
    const row = this.db.prepare("SELECT * FROM knowledge_triage_decisions WHERE case_id=?").get(caseId);
    return row ? decodeTriageDecision(row) : void 0;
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
  // ---------- 项目档案（PRJ-07）：确认与检索用档案的薄转发 ----------
  /** 项目档案确认（PRJ-07）：转发 confirmProfile——规则校验与 confirm 审计同一事务。 */
  confirmProjectProfile(input) {
    return confirmProfile(this.db, input);
  }
  /** 检索用档案（PRJ-07）：转发 resolveRetrievalProfile——最新 confirmed 修订，无则最新 draft。 */
  profileForRetrieval(projectId) {
    return resolveRetrievalProfile(this.db, projectId);
  }
};
export {
  AUDIT_ANCHOR_INTERVAL,
  AUDIT_GENESIS,
  KnowledgeStore,
  auditEventHash,
  searchText
};
//# sourceMappingURL=store.js.map
