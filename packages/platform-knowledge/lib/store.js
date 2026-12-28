// src/schema.ts
import { createHash } from "node:crypto";

// src/safety.ts
function isCardScenarioFamily(value) {
  return typeof value === "string" && /^[a-z][a-z0-9._:-]{0,63}$/.test(value);
}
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
    const token5 = cardToken(item);
    if (!token5 || out.includes(token5)) return void 0;
    out.push(token5);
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
  const invalid4 = () => {
    throw new Error(KNOWLEDGE_CARD_META_INVALID);
  };
  if (!exact(value, CARD_META_KEYS)) return invalid4();
  const meta = value;
  if (!isCardScenarioFamily(meta.scenarioFamily)) invalid4();
  const appliesTo = meta.appliesTo;
  if (!exact(appliesTo, ["pageSet", "edcFamilies"])) invalid4();
  const applies = appliesTo;
  const pageSet = cardPages(applies.pageSet);
  const edcFamilies = cardTokens(applies.edcFamilies, 16);
  if (!pageSet || !edcFamilies) invalid4();
  const rawSlots = meta.evidenceSlots;
  if (!Array.isArray(rawSlots) || !rawSlots.length || rawSlots.length > 16) invalid4();
  const slots = [];
  for (const raw of rawSlots) {
    if (!exactWithOptional(raw, ["slot", "sourcePriority", "requiredWhen"], ["onMissing"])) invalid4();
    const entry = raw;
    const slot = cardToken(entry.slot);
    const sourcePriority = cardTokens(entry.sourcePriority, 16);
    const requiredWhen = cardToken(entry.requiredWhen);
    if (!slot || !sourcePriority || !requiredWhen || slots.some((held) => held.slot === slot)) invalid4();
    if (entry.onMissing !== void 0 && !CARD_SLOT_MISSING_BEHAVIORS.includes(entry.onMissing)) invalid4();
    slots.push(Object.freeze({
      slot,
      sourcePriority: Object.freeze(sourcePriority),
      requiredWhen,
      ...entry.onMissing !== void 0 ? { onMissing: entry.onMissing } : {}
    }));
  }
  const rawTriage = meta.triage;
  if (!Array.isArray(rawTriage) || !rawTriage.length || rawTriage.length > 16) invalid4();
  const triage = [];
  for (const raw of rawTriage) {
    if (!exactWithOptional(raw, ["page", "rule"], ["when"])) invalid4();
    const entry = raw;
    const page = typeof entry.page === "string" && CARD_PAGES.includes(entry.page) ? entry.page : void 0;
    const rule = cardToken(entry.rule);
    const when = entry.when === void 0 ? void 0 : cardToken(entry.when);
    if (!page || !rule || entry.when !== void 0 && !when || triage.some((held) => held.page === page && held.rule === rule)) invalid4();
    triage.push(Object.freeze({ page, rule, ...when !== void 0 ? { when } : {} }));
  }
  const rawConflicts = meta.conflictsWith;
  if (!Array.isArray(rawConflicts) || rawConflicts.length > 16) invalid4();
  const conflictsWith = [];
  for (const raw of rawConflicts) {
    if (!exact(raw, ["knowledgeId", "relation"])) invalid4();
    const entry = raw;
    const knowledgeId = typeof entry.knowledgeId === "string" && CARD_ID.test(entry.knowledgeId) ? entry.knowledgeId : void 0;
    if (!knowledgeId || !CARD_CONFLICT_RELATIONS.includes(entry.relation)) invalid4();
    if (conflictsWith.some((held) => held.knowledgeId === knowledgeId)) invalid4();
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

// src/feedback/next-round-authority.ts
var NEXT_ROUND_AUTHORITY_UNWIRED = "NEXT_ROUND_AUTHORITY_UNWIRED";
var NEXT_ROUND_AUTHORITY_INVALID = "NEXT_ROUND_AUTHORITY_INVALID";
var TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/;
var SHA256 = /^[a-f0-9]{64}$/i;
var ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;
var OBJECT_TYPES = ["artifact", "field", "rule", "case"];
var SCOPES = ["shared", "plugin", "project"];
var OUTCOMES = ["IMPROVED", "NOT_IMPROVED", "INCONCLUSIVE"];
var STATUSES = ["VALID", "REVOKED"];
var TARGET_REQUIRED = ["objectType", "businessObjectId", "version", "revision", "sha256"];
var TARGET_OPTIONAL = ["visitId", "formId", "fieldName"];
var KNOWLEDGE_KEYS = ["entryId", "revision", "contentDigest", "scope"];
var AUTHORITY_KEYS2 = [
  "receiptId",
  "evidenceId",
  "projectId",
  "orgId",
  "regionId",
  "target",
  "knowledgeRef",
  "runId",
  "plannedRoundId",
  "criterionId",
  "outcome",
  "observedAt",
  "source",
  "status"
];
function fail2(code) {
  throw new Error(code);
}
function isPlain(value) {
  return !!value && typeof value === "object" && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
}
function exactKeys(value, required2, optional2 = []) {
  const own = Reflect.ownKeys(value);
  const allowed = /* @__PURE__ */ new Set([...required2, ...optional2]);
  const descriptors = Object.getOwnPropertyDescriptors(value);
  for (const key of own) {
    if (typeof key !== "string" || !allowed.has(key)) return false;
    const descriptor = descriptors[key];
    if (!descriptor || !("value" in descriptor) || descriptor.value === void 0) return false;
  }
  return required2.every((key) => descriptors[key] !== void 0);
}
function token(value) {
  return typeof value === "string" && TOKEN.test(value);
}
function tokenOrEmpty(value) {
  return value === "" || token(value);
}
function sha256(value) {
  return typeof value === "string" && SHA256.test(value);
}
function positiveInteger(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}
function timestamp(value) {
  return typeof value === "string" && value.length <= 40 && ISO_TIME.test(value) && !Number.isNaN(Date.parse(value));
}
function freeze(value) {
  if (value && typeof value === "object") {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}
function parseAuthorityTarget(value) {
  if (!isPlain(value) || !exactKeys(value, TARGET_REQUIRED, TARGET_OPTIONAL)) fail2(NEXT_ROUND_AUTHORITY_INVALID);
  if (!OBJECT_TYPES.includes(value.objectType)) fail2(NEXT_ROUND_AUTHORITY_INVALID);
  if (!token(value.businessObjectId) || !token(value.version) || !positiveInteger(value.revision) || !sha256(value.sha256))
    fail2(NEXT_ROUND_AUTHORITY_INVALID);
  for (const key of TARGET_OPTIONAL) {
    if (value[key] !== void 0 && !token(value[key])) fail2(NEXT_ROUND_AUTHORITY_INVALID);
  }
  return freeze({
    objectType: value.objectType,
    businessObjectId: value.businessObjectId,
    version: value.version,
    revision: value.revision,
    sha256: value.sha256.toLowerCase(),
    ...value.visitId !== void 0 ? { visitId: value.visitId } : {},
    ...value.formId !== void 0 ? { formId: value.formId } : {},
    ...value.fieldName !== void 0 ? { fieldName: value.fieldName } : {}
  });
}
function parseAuthorityKnowledgeRef(value) {
  if (!isPlain(value) || !exactKeys(value, KNOWLEDGE_KEYS)) fail2(NEXT_ROUND_AUTHORITY_INVALID);
  if (!token(value.entryId) || !positiveInteger(value.revision) || !sha256(value.contentDigest)) fail2(NEXT_ROUND_AUTHORITY_INVALID);
  if (!SCOPES.includes(value.scope)) fail2(NEXT_ROUND_AUTHORITY_INVALID);
  return freeze({
    entryId: value.entryId,
    revision: value.revision,
    contentDigest: value.contentDigest.toLowerCase(),
    scope: value.scope
  });
}
function parseAuthorityRecord(value) {
  if (!isPlain(value) || !exactKeys(value, AUTHORITY_KEYS2)) fail2(NEXT_ROUND_AUTHORITY_INVALID);
  if (!token(value.receiptId) || !token(value.evidenceId) || !token(value.projectId)) fail2(NEXT_ROUND_AUTHORITY_INVALID);
  if (!tokenOrEmpty(value.orgId) || !tokenOrEmpty(value.regionId)) fail2(NEXT_ROUND_AUTHORITY_INVALID);
  if (!token(value.runId) || !token(value.plannedRoundId) || !token(value.criterionId) || !token(value.source))
    fail2(NEXT_ROUND_AUTHORITY_INVALID);
  if (!OUTCOMES.includes(value.outcome)) fail2(NEXT_ROUND_AUTHORITY_INVALID);
  if (!STATUSES.includes(value.status)) fail2(NEXT_ROUND_AUTHORITY_INVALID);
  if (!timestamp(value.observedAt)) fail2(NEXT_ROUND_AUTHORITY_INVALID);
  return freeze({
    receiptId: value.receiptId,
    evidenceId: value.evidenceId,
    projectId: value.projectId,
    orgId: value.orgId,
    regionId: value.regionId,
    target: parseAuthorityTarget(value.target),
    knowledgeRef: parseAuthorityKnowledgeRef(value.knowledgeRef),
    runId: value.runId,
    plannedRoundId: value.plannedRoundId,
    criterionId: value.criterionId,
    outcome: value.outcome,
    observedAt: value.observedAt,
    source: value.source,
    status: value.status
  });
}
function sameTarget(a, b) {
  return a.objectType === b.objectType && a.businessObjectId === b.businessObjectId && a.version === b.version && a.revision === b.revision && a.sha256.toLowerCase() === b.sha256.toLowerCase() && (a.visitId ?? "") === (b.visitId ?? "") && (a.formId ?? "") === (b.formId ?? "") && (a.fieldName ?? "") === (b.fieldName ?? "");
}
function sameKnowledgeRef(a, b) {
  return a.entryId === b.entryId && a.revision === b.revision && a.contentDigest.toLowerCase() === b.contentDigest.toLowerCase() && a.scope === b.scope;
}
function isNextRoundAuthorityShape(value) {
  if (value === void 0) return true;
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  return typeof value.lookupReceipt === "function";
}
function verifyNextRoundAuthority(authority, expected) {
  if (authority === void 0 || !isNextRoundAuthorityShape(authority)) fail2(NEXT_ROUND_AUTHORITY_UNWIRED);
  if (!tokenOrEmpty(expected.orgId) || !tokenOrEmpty(expected.regionId)) fail2(NEXT_ROUND_AUTHORITY_INVALID);
  const { decision, receipt } = expected;
  const looked = authority.lookupReceipt(receipt.receiptId);
  if (looked === void 0 || looked === null) fail2(NEXT_ROUND_AUTHORITY_INVALID);
  if ((typeof looked === "object" || typeof looked === "function") && typeof looked.then === "function") {
    void Promise.resolve(looked).catch(() => void 0);
    fail2(NEXT_ROUND_AUTHORITY_INVALID);
  }
  const record = parseAuthorityRecord(looked);
  if (record.status !== "VALID") fail2(NEXT_ROUND_AUTHORITY_INVALID);
  if (receipt.evidenceId !== decision.evidenceId) fail2(NEXT_ROUND_AUTHORITY_INVALID);
  if (record.receiptId !== receipt.receiptId || record.evidenceId !== decision.evidenceId) fail2(NEXT_ROUND_AUTHORITY_INVALID);
  if (record.projectId !== decision.projectId) fail2(NEXT_ROUND_AUTHORITY_INVALID);
  if (record.orgId !== expected.orgId || record.regionId !== expected.regionId) fail2(NEXT_ROUND_AUTHORITY_INVALID);
  if (!sameTarget(record.target, decision.target)) fail2(NEXT_ROUND_AUTHORITY_INVALID);
  if (!sameKnowledgeRef(record.knowledgeRef, decision.knowledgeRef)) fail2(NEXT_ROUND_AUTHORITY_INVALID);
  if (record.plannedRoundId !== decision.nextRoundCheck.plannedRoundId || record.plannedRoundId !== receipt.plannedRoundId) fail2(NEXT_ROUND_AUTHORITY_INVALID);
  if (record.criterionId !== decision.nextRoundCheck.criterionId || record.criterionId !== receipt.criterionId) fail2(NEXT_ROUND_AUTHORITY_INVALID);
  if (record.runId === decision.runId) fail2(NEXT_ROUND_AUTHORITY_INVALID);
  if (record.outcome !== receipt.outcome) fail2(NEXT_ROUND_AUTHORITY_INVALID);
  if (record.observedAt !== receipt.observedAt) fail2(NEXT_ROUND_AUTHORITY_INVALID);
  if (Date.parse(record.observedAt) < Date.parse(decision.observedAt)) fail2(NEXT_ROUND_AUTHORITY_INVALID);
  if (record.source === decision.sourceEventId) fail2(NEXT_ROUND_AUTHORITY_INVALID);
  return record;
}
function hasValidNextRoundAuthority(authority, expected) {
  try {
    verifyNextRoundAuthority(authority, expected);
    return true;
  } catch (error) {
    if (error instanceof Error && (error.message === NEXT_ROUND_AUTHORITY_UNWIRED || error.message === NEXT_ROUND_AUTHORITY_INVALID)) return false;
    throw error;
  }
}

// src/feedback/decision-evidence-v1.ts
var DECISION_EVIDENCE_SCHEMA_VERSION = "decision-evidence/v1";
var DECISION_EVIDENCE_INVALID = "DECISION_EVIDENCE_INVALID";
var IDEMPOTENCY_KEY_REUSED = "IDEMPOTENCY_KEY_REUSED";
var DECISION_RATIONALE_MAX = 2e3;
var DECISION_OBJECT_TYPES = ["artifact", "field", "rule", "case"];
var DECISION_VALUES = ["ADOPTED", "REJECTED", "DEFERRED", "NOT_USED"];
var DECISION_REASON_CODES = [
  "APPLICABLE",
  "CONDITION_MISMATCH",
  "PROJECT_SPECIFIC",
  "OUT_OF_SCOPE",
  "WRONG_VERSION",
  "CONFLICT",
  "INSUFFICIENT_EVIDENCE",
  "OTHER"
];
var DECISION_USAGE_KINDS = ["RETRIEVED", "USED"];
var DECISION_KNOWLEDGE_SCOPES = ["shared", "plugin", "project"];
var DECISION_NEXT_ROUND_STATUSES = ["PENDING", "PASSED", "FAILED", "NOT_RUN"];
var DECISION_NEW_SUBMIT_STATUS = "PENDING";
var DECISION_STATES = ["ACTIVE", "RETRACTED"];
var NEXT_ROUND_OUTCOMES = ["IMPROVED", "NOT_IMPROVED", "INCONCLUSIVE"];
function parseTrustedRegionContext(value) {
  if (value === void 0) return void 0;
  if (!isPlain2(value) || !exactKeys2(value, [], ["trustedRegion"])) invalid();
  const region = value.trustedRegion;
  if (region === void 0) return void 0;
  if (!token2(region)) invalid();
  return region;
}
function tokenOrEmpty2(value) {
  return value === "" || token2(value);
}
function resolveDecisionDomain(orgId, regionId) {
  const org = orgId ?? "";
  const region = regionId ?? "";
  if (typeof org !== "string" || typeof region !== "string" || !tokenOrEmpty2(org) || !tokenOrEmpty2(region)) invalid();
  return Object.freeze({ orgId: org, regionId: region });
}
function matchesDecisionDomain(storedOrgId, storedRegionId, expected) {
  return typeof storedOrgId === "string" && typeof storedRegionId === "string" && storedOrgId === expected.orgId && storedRegionId === expected.regionId;
}
var TOKEN2 = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/;
var VERSION_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,79}$/;
var SHA2562 = /^[a-f0-9]{64}$/i;
var ISO_TIME2 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;
var ABSOLUTE_PATH = /(?:^|[\s"'`(])(?:[A-Za-z]:\\|\/(?:home|users|var|tmp|etc|opt|mnt|root)\/)/i;
var CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/;
function invalid() {
  throw new Error(DECISION_EVIDENCE_INVALID);
}
function isPlain2(value) {
  return !!value && typeof value === "object" && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
}
function exactKeys2(value, required2, optional2 = []) {
  const own = Reflect.ownKeys(value);
  const allowed = /* @__PURE__ */ new Set([...required2, ...optional2]);
  const descriptors = Object.getOwnPropertyDescriptors(value);
  for (const key of own) {
    if (typeof key !== "string" || !allowed.has(key)) return false;
    const descriptor = descriptors[key];
    if (!descriptor || !("value" in descriptor) || descriptor.value === void 0) return false;
  }
  return required2.every((key) => descriptors[key] !== void 0);
}
function token2(value, max) {
  if (typeof value !== "string") return false;
  if (max !== void 0 && value.length > max) return false;
  return TOKEN2.test(value);
}
function versionToken(value) {
  return typeof value === "string" && VERSION_TOKEN.test(value);
}
function sha2562(value) {
  return typeof value === "string" && SHA2562.test(value);
}
function positiveInteger2(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}
function timestamp2(value) {
  return typeof value === "string" && value.length <= 40 && ISO_TIME2.test(value) && !Number.isNaN(Date.parse(value));
}
function nowMs(value) {
  if (value === void 0) return Date.now();
  const parsed = value instanceof Date ? value.getTime() : typeof value === "string" ? Date.parse(value) : NaN;
  if (!Number.isFinite(parsed)) invalid();
  return parsed;
}
function safeFreeText(value, max) {
  if (typeof value !== "string") invalid();
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max) invalid();
  if (CONTROL_CHARS.test(trimmed) || /\d{12,}/.test(trimmed) || ABSOLUTE_PATH.test(trimmed)) invalid();
  return trimmed;
}
function parseTarget(value) {
  if (!isPlain2(value)) invalid();
  if (!exactKeys2(
    value,
    ["objectType", "businessObjectId", "version", "revision", "sha256"],
    ["visitId", "formId", "fieldName"]
  )) invalid();
  if (!DECISION_OBJECT_TYPES.includes(value.objectType)) invalid();
  if (!token2(value.businessObjectId) || !versionToken(value.version) || !positiveInteger2(value.revision) || !sha2562(value.sha256))
    invalid();
  for (const key of ["visitId", "formId", "fieldName"]) {
    if (value[key] !== void 0 && !token2(value[key])) invalid();
  }
  return freeze2({
    objectType: value.objectType,
    businessObjectId: value.businessObjectId,
    version: value.version,
    revision: value.revision,
    sha256: value.sha256.toLowerCase(),
    ...value.visitId !== void 0 ? { visitId: value.visitId } : {},
    ...value.formId !== void 0 ? { formId: value.formId } : {},
    ...value.fieldName !== void 0 ? { fieldName: value.fieldName } : {}
  });
}
function parseKnowledgeRef(value) {
  if (!isPlain2(value) || !exactKeys2(value, ["entryId", "revision", "contentDigest", "scope"])) invalid();
  if (!token2(value.entryId) || !positiveInteger2(value.revision) || !sha2562(value.contentDigest)) invalid();
  if (!DECISION_KNOWLEDGE_SCOPES.includes(value.scope)) invalid();
  return freeze2({
    entryId: value.entryId,
    revision: value.revision,
    contentDigest: value.contentDigest.toLowerCase(),
    scope: value.scope
  });
}
function parseNextRoundCheck(value) {
  if (!isPlain2(value) || !exactKeys2(value, ["plannedRoundId", "criterionId", "status"])) invalid();
  if (!token2(value.plannedRoundId) || !token2(value.criterionId)) invalid();
  if (!DECISION_NEXT_ROUND_STATUSES.includes(value.status)) invalid();
  return freeze2({
    plannedRoundId: value.plannedRoundId,
    criterionId: value.criterionId,
    status: value.status
  });
}
function parseUsageEvents(value) {
  if (!Array.isArray(value) || value.length > 64) invalid();
  const out = [];
  for (const raw of value) {
    if (!isPlain2(raw) || !exactKeys2(raw, ["kind", "eventId", "runId"])) invalid();
    if (!DECISION_USAGE_KINDS.includes(raw.kind)) invalid();
    if (!token2(raw.eventId) || !token2(raw.runId)) invalid();
    out.push(freeze2({ kind: raw.kind, eventId: raw.eventId, runId: raw.runId }));
  }
  return Object.freeze(out);
}
function resolveRationaleLimit(options) {
  const limit = options.maxRationaleLength ?? DECISION_RATIONALE_MAX;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > DECISION_RATIONALE_MAX) invalid();
  return limit;
}
function resolveTrustedRole(options) {
  if (!isPlain2(options)) invalid();
  if (!token2(options.trustedRole)) invalid();
  if (options.trustedProjectId !== void 0 && !token2(options.trustedProjectId)) invalid();
  if (options.trustedRegion !== void 0 && !token2(options.trustedRegion)) invalid();
  return {
    trustedRole: options.trustedRole,
    ...options.trustedProjectId !== void 0 ? { trustedProjectId: options.trustedProjectId } : {},
    ...options.trustedRegion !== void 0 ? { trustedRegion: options.trustedRegion } : {}
  };
}
var REQUIRED_KEYS = [
  "schemaVersion",
  "evidenceId",
  "idempotencyKey",
  "runId",
  "projectId",
  "scenarioId",
  "target",
  "knowledgeRef",
  "decision",
  "reasonCode",
  "rationale",
  "nextRoundCheck",
  "usageEvents",
  "observedAt",
  "sourceEventId",
  "state"
];
function validateDecisionEvidence(input, options) {
  if (!isPlain2(options)) invalid();
  const trusted = resolveTrustedRole(options);
  const limit = resolveRationaleLimit(options);
  const clock = nowMs(options.now);
  if (!isPlain2(input) || !exactKeys2(input, REQUIRED_KEYS, ["correctionId"])) invalid();
  const raw = input;
  if (raw.schemaVersion !== DECISION_EVIDENCE_SCHEMA_VERSION) invalid();
  if (!token2(raw.evidenceId) || !token2(raw.idempotencyKey)) invalid();
  if (!token2(raw.runId) || !token2(raw.projectId) || !token2(raw.scenarioId)) invalid();
  if (trusted.trustedProjectId !== void 0 && trusted.trustedProjectId !== raw.projectId) invalid();
  const target = parseTarget(raw.target);
  const knowledgeRef = parseKnowledgeRef(raw.knowledgeRef);
  if (!DECISION_VALUES.includes(raw.decision)) invalid();
  if (!DECISION_REASON_CODES.includes(raw.reasonCode)) invalid();
  const rationale = safeFreeText(raw.rationale, limit);
  const nextRoundCheck = parseNextRoundCheck(raw.nextRoundCheck);
  const usageEvents = parseUsageEvents(raw.usageEvents);
  if (raw.correctionId !== void 0 && !token2(raw.correctionId)) invalid();
  if (!timestamp2(raw.observedAt)) invalid();
  if (Date.parse(raw.observedAt) > clock) invalid();
  if (!token2(raw.sourceEventId)) invalid();
  if (!DECISION_STATES.includes(raw.state)) invalid();
  return freeze2({
    schemaVersion: DECISION_EVIDENCE_SCHEMA_VERSION,
    evidenceId: raw.evidenceId,
    idempotencyKey: raw.idempotencyKey,
    runId: raw.runId,
    projectId: raw.projectId,
    scenarioId: raw.scenarioId,
    roleId: trusted.trustedRole,
    target,
    knowledgeRef,
    decision: raw.decision,
    reasonCode: raw.reasonCode,
    rationale,
    nextRoundCheck,
    usageEvents,
    ...raw.correctionId !== void 0 ? { correctionId: raw.correctionId } : {},
    observedAt: raw.observedAt,
    sourceEventId: raw.sourceEventId,
    state: raw.state
  });
}
function assertNewDecisionInitialState(record) {
  if (record.nextRoundCheck.status !== DECISION_NEW_SUBMIT_STATUS) invalid();
}
function freeze2(value) {
  if (value && typeof value === "object") {
    Object.values(value).forEach(freeze2);
    Object.freeze(value);
  }
  return value;
}
function contentFingerprint(record) {
  const { evidenceId: _evidenceId, ...rest } = record;
  return JSON.stringify(rest);
}
function parseReceipt(value) {
  if (!isPlain2(value) || !exactKeys2(value, ["evidenceId", "plannedRoundId", "criterionId", "outcome", "receiptId", "observedAt"]))
    invalid();
  if (!token2(value.evidenceId) || !token2(value.plannedRoundId) || !token2(value.criterionId) || !token2(value.receiptId))
    invalid();
  if (!NEXT_ROUND_OUTCOMES.includes(value.outcome)) invalid();
  if (!timestamp2(value.observedAt)) invalid();
  return freeze2({
    evidenceId: value.evidenceId,
    plannedRoundId: value.plannedRoundId,
    criterionId: value.criterionId,
    outcome: value.outcome,
    receiptId: value.receiptId,
    observedAt: value.observedAt
  });
}
function decisionEvidenceV1Enabled(env = process.env) {
  const value = env.DECISION_EVIDENCE_V1;
  return value === "1" || value === "true";
}

// src/experience/pattern-v1.ts
var EXPERIENCE_PATTERN_SCHEMA_VERSION = "experience-pattern/v1";
var PATTERN_SCHEMA_UNSUPPORTED = "PATTERN_SCHEMA_UNSUPPORTED";
var PATTERN_SCHEMA_INVALID = "PATTERN_SCHEMA_INVALID";
var KNOWLEDGE_CONFLICT_SUSPECTED = "KNOWLEDGE_CONFLICT_SUSPECTED";
var PATTERN_TEXT_MAX = 2e3;
var PATTERN_ITEM_TEXT_MAX = 1e3;
var PATTERN_LIST_MAX = 16;
var PATTERN_EVIDENCE_MAX = 32;
var PATTERN_RISK_LEVELS = ["LOW", "MEDIUM", "HIGH"];
var PATTERN_STATUSES = ["CANDIDATE", "ACTIVE", "REVOKED", "SUPERSEDED", "CONFLICT"];
var PATTERN_CONDITION_KEYS = ["edc", "version", "visit", "form", "field", "rule"];
var TOKEN3 = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/;
var SHA2563 = /^[a-f0-9]{64}$/i;
var ISO_TIME3 = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(?:Z|([+-])(\d{2}):(\d{2}))$/;
var MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
var ABSOLUTE_PATH2 = /(?:^|[\s"'`(])(?:[A-Za-z]:\\|\/(?:home|users|var|tmp|etc|opt|mnt|root)\/)/i;
var CONTROL_CHARS2 = /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/;
function schemaInvalid() {
  throw new Error(PATTERN_SCHEMA_INVALID);
}
function isPlain3(value) {
  return !!value && typeof value === "object" && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
}
function exactKeys3(value, required2, optional2 = []) {
  const own = Reflect.ownKeys(value);
  const allowed = /* @__PURE__ */ new Set([...required2, ...optional2]);
  const descriptors = Object.getOwnPropertyDescriptors(value);
  for (const key of own) {
    if (typeof key !== "string" || !allowed.has(key)) return false;
    const descriptor = descriptors[key];
    if (!descriptor || !("value" in descriptor) || descriptor.value === void 0) return false;
  }
  return required2.every((key) => descriptors[key] !== void 0);
}
function token3(value) {
  return typeof value === "string" && TOKEN3.test(value);
}
function positiveInteger3(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}
function timestamp3(value) {
  if (typeof value !== "string" || value.length > 40) return false;
  const match = ISO_TIME3.exec(value);
  if (match === null) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (month < 1 || month > 12 || day < 1) return false;
  const leap = year % 4 === 0 && year % 100 !== 0 || year % 400 === 0;
  const maxDay = month === 2 && leap ? 29 : MONTH_DAYS[month - 1] ?? 0;
  if (day > maxDay || hour > 23 || minute > 59 || second > 59) return false;
  if (match[8] !== void 0 && (Number(match[9]) > 23 || Number(match[10]) > 59)) return false;
  return true;
}
function boundedText(value, max = PATTERN_ITEM_TEXT_MAX) {
  if (typeof value !== "string") schemaInvalid();
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max) schemaInvalid();
  if (CONTROL_CHARS2.test(trimmed) || /\d{12,}/.test(trimmed) || ABSOLUTE_PATH2.test(trimmed)) schemaInvalid();
  return trimmed;
}
function stringList(value, max, required2) {
  if (!Array.isArray(value) || value.length > max || required2 && value.length === 0) schemaInvalid();
  return Object.freeze(value.map((item) => boundedText(item)));
}
function parseScope(value) {
  if (!isPlain3(value) || !exactKeys3(value, ["orgId", "regionId", "projectId", "shared", "sceneId", "roleScope"]))
    schemaInvalid();
  if (!token3(value.orgId) || !token3(value.regionId) || !token3(value.projectId) || !token3(value.sceneId)) schemaInvalid();
  if (typeof value.shared !== "boolean") schemaInvalid();
  const roles = stringList(value.roleScope, PATTERN_LIST_MAX, true);
  if (roles.some((role) => !token3(role))) schemaInvalid();
  return Object.freeze({
    orgId: value.orgId,
    regionId: value.regionId,
    projectId: value.projectId,
    shared: value.shared,
    sceneId: value.sceneId,
    roleScope: Object.freeze([...new Set(roles)])
  });
}
function parseCondition(value) {
  if (!isPlain3(value)) schemaInvalid();
  const keys = Object.keys(value);
  if (keys.length === 0 || keys.length > PATTERN_CONDITION_KEYS.length) schemaInvalid();
  const out = {};
  for (const key of keys) {
    if (!PATTERN_CONDITION_KEYS.includes(key)) schemaInvalid();
    if (!token3(value[key])) schemaInvalid();
    out[key] = value[key];
  }
  return Object.freeze(out);
}
function parseEvidenceRefs(value) {
  if (!Array.isArray(value) || value.length === 0 || value.length > PATTERN_EVIDENCE_MAX) schemaInvalid();
  const out = [];
  const seen = /* @__PURE__ */ new Set();
  for (const raw of value) {
    if (!isPlain3(raw) || !exactKeys3(raw, ["evidenceId", "digest"])) schemaInvalid();
    if (!token3(raw.evidenceId) || typeof raw.digest !== "string" || !SHA2563.test(raw.digest)) schemaInvalid();
    if (seen.has(raw.evidenceId)) schemaInvalid();
    seen.add(raw.evidenceId);
    out.push(Object.freeze({ evidenceId: raw.evidenceId, digest: raw.digest.toLowerCase() }));
  }
  return Object.freeze(out);
}
function parseConflictsWith(value) {
  if (!Array.isArray(value) || value.length > PATTERN_LIST_MAX) schemaInvalid();
  const out = [];
  for (const raw of value) {
    if (!isPlain3(raw) || !exactKeys3(raw, ["patternId", "revision"])) schemaInvalid();
    if (!token3(raw.patternId) || !positiveInteger3(raw.revision)) schemaInvalid();
    if (out.some((held) => held.patternId === raw.patternId && held.revision === raw.revision)) schemaInvalid();
    out.push(Object.freeze({ patternId: raw.patternId, revision: raw.revision }));
  }
  return Object.freeze(out);
}
function parseCorrectionMapping(value, evidenceIds) {
  if (!isPlain3(value) || !exactKeys3(value, ["field", "from", "to", "reasonCode", "evidenceRef"])) schemaInvalid();
  if (!token3(value.field)) schemaInvalid();
  const from = boundedText(value.from);
  const to = boundedText(value.to);
  if (!DECISION_REASON_CODES.includes(value.reasonCode)) schemaInvalid();
  if (!token3(value.evidenceRef) || !evidenceIds.has(value.evidenceRef)) schemaInvalid();
  return Object.freeze({
    field: value.field,
    from,
    to,
    reasonCode: value.reasonCode,
    evidenceRef: value.evidenceRef
  });
}
function parseSyntheticCases(value) {
  if (!Array.isArray(value) || value.length === 0 || value.length > PATTERN_LIST_MAX) schemaInvalid();
  const out = [];
  for (const raw of value) {
    if (!isPlain3(raw) || !exactKeys3(raw, ["input", "expected"])) schemaInvalid();
    const input = boundedText(raw.input, 1024);
    const expected = boundedText(raw.expected, 1024);
    out.push(Object.freeze({ input, expected }));
  }
  return Object.freeze(out);
}
var REQUIRED_KEYS2 = [
  "schemaVersion",
  "patternId",
  "revision",
  "sourceCaseIds",
  "scope",
  "riskLevel",
  "condition",
  "why",
  "how",
  "counterexamples",
  "invalidWhen",
  "validFrom",
  "expiresAt",
  "evidenceRefs",
  "conflictsWith",
  "correctionMapping",
  "validationStrategy",
  "limitations",
  "syntheticCases",
  "status"
];
function parseExperiencePatternV1(value) {
  if (!isPlain3(value)) schemaInvalid();
  if (value.schemaVersion === void 0) schemaInvalid();
  if (value.schemaVersion !== EXPERIENCE_PATTERN_SCHEMA_VERSION) throw new Error(PATTERN_SCHEMA_UNSUPPORTED);
  if (!exactKeys3(value, REQUIRED_KEYS2)) schemaInvalid();
  if (!token3(value.patternId) || !positiveInteger3(value.revision)) schemaInvalid();
  const sourceCaseIds = stringList(value.sourceCaseIds, PATTERN_LIST_MAX, true);
  if (sourceCaseIds.some((id) => !token3(id))) schemaInvalid();
  const scope = parseScope(value.scope);
  if (!PATTERN_RISK_LEVELS.includes(value.riskLevel)) schemaInvalid();
  const condition = parseCondition(value.condition);
  const why = boundedText(value.why, PATTERN_TEXT_MAX);
  const how = boundedText(value.how, PATTERN_TEXT_MAX);
  const counterexamples = stringList(value.counterexamples, PATTERN_LIST_MAX, true);
  const invalidWhen = stringList(value.invalidWhen, PATTERN_LIST_MAX, true);
  if (!timestamp3(value.validFrom) || !timestamp3(value.expiresAt)) schemaInvalid();
  if (Date.parse(value.expiresAt) <= Date.parse(value.validFrom)) schemaInvalid();
  const evidenceRefs = parseEvidenceRefs(value.evidenceRefs);
  const conflictsWith = parseConflictsWith(value.conflictsWith);
  const correctionMapping = parseCorrectionMapping(
    value.correctionMapping,
    new Set(evidenceRefs.map((ref) => ref.evidenceId))
  );
  const validationStrategy = boundedText(value.validationStrategy);
  const limitations = stringList(value.limitations, PATTERN_LIST_MAX, true);
  const syntheticCases = parseSyntheticCases(value.syntheticCases);
  if (!PATTERN_STATUSES.includes(value.status)) schemaInvalid();
  return freeze3({
    schemaVersion: EXPERIENCE_PATTERN_SCHEMA_VERSION,
    patternId: value.patternId,
    revision: value.revision,
    sourceCaseIds: Object.freeze([...new Set(sourceCaseIds)]),
    scope,
    riskLevel: value.riskLevel,
    condition,
    why,
    how,
    counterexamples,
    invalidWhen,
    validFrom: value.validFrom,
    expiresAt: value.expiresAt,
    evidenceRefs,
    conflictsWith,
    correctionMapping,
    validationStrategy,
    limitations,
    syntheticCases,
    status: value.status
  });
}
function freeze3(value) {
  if (value && typeof value === "object") {
    Object.values(value).forEach(freeze3);
    Object.freeze(value);
  }
  return value;
}
function isEligibleForValidation(pattern, now) {
  const reasons = [];
  if (!isPlain3(pattern)) return Object.freeze({ eligible: false, reasons: Object.freeze(["INVALID_RECORD"]) });
  const condition = pattern.condition;
  if (!isPlain3(condition) || Object.keys(condition).length === 0) reasons.push("CONDITION_MISSING");
  const evidenceRefs = pattern.evidenceRefs;
  if (!Array.isArray(evidenceRefs) || evidenceRefs.length === 0 || !evidenceRefs.every((ref) => isPlain3(ref) && token3(ref.evidenceId) && typeof ref.digest === "string" && SHA2563.test(ref.digest)))
    reasons.push("EVIDENCE_MISSING");
  if (!Array.isArray(pattern.invalidWhen) || pattern.invalidWhen.length === 0) reasons.push("INVALID_WHEN_MISSING");
  if (!Array.isArray(pattern.counterexamples) || pattern.counterexamples.length === 0) reasons.push("COUNTEREXAMPLES_MISSING");
  if (pattern.status !== "CANDIDATE") reasons.push("STATUS_NOT_CANDIDATE");
  const expiresAt = pattern.expiresAt;
  if (!timestamp3(expiresAt)) reasons.push("EXPIRES_INVALID");
  const parsedNow = now === void 0 ? Date.now() : now instanceof Date ? now.getTime() : timestamp3(now) ? Date.parse(now) : Number.NaN;
  if (!Number.isFinite(parsedNow)) reasons.push("CLOCK_INVALID");
  else if (timestamp3(expiresAt) && Date.parse(expiresAt) <= parsedNow) reasons.push("EXPIRED");
  return Object.freeze({ eligible: reasons.length === 0, reasons: Object.freeze(reasons) });
}
function conditionOverlap(a, b) {
  return PATTERN_CONDITION_KEYS.some((key) => a[key] !== void 0 && b[key] !== void 0 && a[key] === b[key]);
}
function samePatternDomain(a, b) {
  if (!isPlain3(a) || !isPlain3(b)) return false;
  const left = a.scope;
  const right = b.scope;
  if (!isPlain3(left) || !isPlain3(right)) return false;
  if (left.orgId !== right.orgId || left.regionId !== right.regionId) return false;
  return left.projectId === right.projectId || left.shared === true && right.shared === true;
}
function sameTopic(pattern, active) {
  if (pattern.scope.sceneId !== active.scope.sceneId) return false;
  const leftRoles = new Set(pattern.scope.roleScope);
  if (!active.scope.roleScope.some((role) => leftRoles.has(role))) return false;
  return conditionOverlap(pattern.condition, active.condition);
}
function explicitConflict(pattern, active) {
  return pattern.conflictsWith.some((ref) => ref.patternId === active.patternId && ref.revision === active.revision) || Array.isArray(active.conflictsWith) && active.conflictsWith.some((ref) => ref && ref.patternId === pattern.patternId && ref.revision === pattern.revision);
}
function applyConflictCheck(pattern, activePatterns) {
  if (!isPlain3(pattern)) schemaInvalid();
  const against = [];
  let explicit = false;
  for (const active of activePatterns) {
    if (!isPlain3(active) || active.status !== "ACTIVE") continue;
    if (active.patternId === pattern.patternId && active.revision === pattern.revision) continue;
    const candidate = active;
    if (!samePatternDomain(pattern, candidate)) continue;
    if (explicitConflict(pattern, candidate)) {
      explicit = true;
      against.push(Object.freeze({ patternId: candidate.patternId, revision: candidate.revision }));
    } else if (isPlain3(candidate.scope) && isPlain3(candidate.condition) && sameTopic(pattern, candidate)) {
      against.push(Object.freeze({ patternId: candidate.patternId, revision: candidate.revision }));
    }
  }
  if (!against.length) return Object.freeze({ pattern, conflict: false, event: null });
  const event2 = freeze3({
    code: KNOWLEDGE_CONFLICT_SUSPECTED,
    patternId: pattern.patternId,
    revision: pattern.revision,
    reason: explicit ? "EXPLICIT" : "SAME_TOPIC",
    against: Object.freeze(against)
  });
  const nextStatus = pattern.status === "ACTIVE" ? "CANDIDATE" : pattern.status;
  return Object.freeze({
    pattern: Object.freeze({ ...pattern, status: nextStatus }),
    conflict: true,
    event: event2
  });
}
function clonePlain(value) {
  if (value === null || typeof value !== "object") {
    if (typeof value === "function" || typeof value === "symbol" || typeof value === "bigint") schemaInvalid();
    return value;
  }
  if (Array.isArray(value)) return Object.freeze(value.map(clonePlain));
  if (!isPlain3(value)) schemaInvalid();
  const out = {};
  for (const [key, item] of Object.entries(value)) out[key] = clonePlain(item);
  return Object.freeze(out);
}
function toLegacyView(record) {
  if (!isPlain3(record)) schemaInvalid();
  return freeze3({
    legacy: true,
    readOnly: true,
    status: "LEGACY",
    schemaVersion: null,
    activatable: false,
    eligibleForValidation: false,
    record: clonePlain(record)
  });
}
function experiencePatternV1Enabled(env = process.env) {
  const value = env.EXPERIENCE_PATTERN_V1;
  return value === "1" || value === "true";
}

// src/experience/candidate-pattern.ts
function parseCandidatePattern(value) {
  const parsed = parseExperiencePatternV1(value);
  const eligibility = isEligibleForValidation(parsed);
  if (!eligibility.eligible) throw new Error(PATTERN_SCHEMA_INVALID);
  return parsed;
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
  if (value.roles !== void 0) {
    const roles = value.roles;
    if (!Array.isArray(roles) || roles.length > 32 || roles.some((r) => typeof r !== "string" || !r || r.length > 160 || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/.test(r)))
      throw new Error("KNOWLEDGE_ROLES_INVALID");
    const unique = [...new Set(roles)].sort();
    if (unique.length) result.roles = unique;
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
  if (value.pattern !== void 0) {
    result.pattern = parseCandidatePattern(value.pattern);
  }
  if (canonical(result).length > 2e5) throw new Error("KNOWLEDGE_DRAFT_TOO_LARGE");
  return result;
}

// src/pg/pg-knowledge-store.ts
import { randomUUID as randomUUID6 } from "node:crypto";
import { MessageChannel, Worker, receiveMessageOnPort } from "node:worker_threads";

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
function assertClosedKeys(value, allowed) {
  const expected = [...allowed].sort().join(",");
  const actual = Object.keys(value).sort().join(",");
  if (actual !== expected) throw profileError("PROFILE_INVALID", `\u6863\u6848\u952E\u5C01\u95ED\uFF08\u671F\u671B ${expected}\uFF0C\u5B9E\u9645 ${actual || "\u7A7A"}\uFF09`);
}
function parseProfileEvidence(value) {
  if (!Array.isArray(value)) throw profileError("PROFILE_INVALID", "\u6863\u6848\u5B57\u6BB5\u8BC1\u636E\u5FC5\u987B\u4E3A\u6570\u7EC4");
  return value.map((item) => {
    if (!isRecord(item)) throw profileError("PROFILE_INVALID", "\u6863\u6848\u8BC1\u636E\u6761\u76EE\u5FC5\u987B\u4E3A\u5BF9\u8C61");
    assertClosedKeys(item, ["kind", "locator", "digest"]);
    if (item.kind !== "protocol" && item.kind !== "als") throw profileError("PROFILE_INVALID", "\u6863\u6848\u8BC1\u636E kind \u53EA\u5141\u8BB8 protocol/als");
    if (typeof item.locator !== "string" || !item.locator.trim()) throw profileError("PROFILE_INVALID", "\u6863\u6848\u8BC1\u636E locator \u5FC5\u987B\u4E3A\u975E\u7A7A\u5B57\u7B26\u4E32");
    if (typeof item.digest !== "string" || !item.digest.trim()) throw profileError("PROFILE_INVALID", "\u6863\u6848\u8BC1\u636E digest \u5FC5\u987B\u4E3A\u975E\u7A7A\u5B57\u7B26\u4E32");
    return { kind: item.kind, locator: item.locator, digest: item.digest };
  });
}
function parseField(key, value) {
  if (!isRecord(value)) throw profileError("PROFILE_INVALID", `\u6863\u6848\u5B57\u6BB5 ${key} \u5FC5\u987B\u4E3A\u5BF9\u8C61`);
  assertClosedKeys(value, ["value", "confidence", "evidence"]);
  if (typeof value.value !== "string" && value.value !== null) throw profileError("PROFILE_INVALID", `\u6863\u6848\u5B57\u6BB5 ${key} \u7684 value \u975E\u5B57\u7B26\u4E32`);
  if (value.confidence !== "high" && value.confidence !== "low" && value.confidence !== "unknown")
    throw profileError("PROFILE_INVALID", `\u6863\u6848\u5B57\u6BB5 ${key} \u7684\u7F6E\u4FE1\u5EA6\u975E\u679A\u4E3E`);
  return { value: value.value, confidence: value.confidence, evidence: parseProfileEvidence(value.evidence) };
}
function parseProjectProfile(document) {
  if (!isRecord(document)) throw profileError("PROFILE_INVALID", "\u9879\u76EE\u6863\u6848\u5FC5\u987B\u4E3A\u5BF9\u8C61");
  assertClosedKeys(document, PROFILE_FIELD_KEYS);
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

// src/profile/register.ts
function profileError2(code, message) {
  return Object.assign(new Error(message), { code });
}
function requireVersion(value, field) {
  if (typeof value !== "string" || !value.trim() || value.length > 160)
    throw profileError2("PROFILE_INVALID", `${field} \u5FC5\u987B\u4E3A\u975E\u7A7A\u4E14\u4E0D\u8D85\u8FC7 160 \u5B57\u7B26\u7684\u5B57\u7B26\u4E32`);
  return value.trim();
}
function rowToRecord(projectId, revision, row) {
  let document;
  try {
    document = JSON.parse(String(row.document));
  } catch {
    throw profileError2("PROFILE_DOCUMENT_CORRUPT", `\u6863\u6848\u4FEE\u8BA2 ${projectId}@${revision} \u6587\u6863\u4E0D\u53EF\u89E3\u6790`);
  }
  const status = row.status === "confirmed" ? "confirmed" : "draft";
  return {
    projectId,
    revision,
    document: parseProjectProfile(document),
    inputDigest: String(row.input_digest),
    protocolVersion: String(row.protocol_version),
    alsVersion: String(row.als_version),
    status,
    actor: String(row.actor),
    createdAt: String(row.created_at)
  };
}
function registerProfileExtraction(conn, input, impact) {
  identifier(input.projectId);
  identifier(input.actor);
  if (typeof input.inputDigest !== "string" || !/^[a-f0-9]{64}$/.test(input.inputDigest))
    throw profileError2("PROFILE_INPUT_DIGEST_INVALID", "inputDigest \u5FC5\u987B\u4E3A 64 \u4F4D\u5341\u516D\u8FDB\u5236\u6458\u8981");
  const protocolVersion = requireVersion(input.protocolVersion, "protocolVersion");
  const alsVersion = requireVersion(input.alsVersion, "alsVersion");
  const document = parseProjectProfile(input.document);
  return conn.transaction(() => {
    const existing = conn.query("SELECT revision FROM project_profiles WHERE project_id=? AND input_digest=?", [
      input.projectId,
      input.inputDigest
    ])[0];
    if (existing) return { projectId: input.projectId, revision: Number(existing.revision), created: false };
    const prior = conn.query(
      "SELECT protocol_version FROM project_profiles WHERE project_id=? ORDER BY revision DESC LIMIT 1",
      [input.projectId]
    )[0];
    const protocolChanged = prior !== void 0 && String(prior.protocol_version) !== protocolVersion;
    const revision = Number(conn.query("SELECT COALESCE(MAX(revision),0) AS max_revision FROM project_profiles WHERE project_id=?", [input.projectId])[0]?.max_revision ?? 0) + 1;
    conn.execute(
      "INSERT INTO project_profiles(project_id,revision,document,input_digest,protocol_version,als_version,status,actor,created_at) VALUES(?,?,?,?,?,?,?,?,?)",
      [
        input.projectId,
        revision,
        canonical(document),
        input.inputDigest,
        protocolVersion,
        alsVersion,
        "draft",
        input.actor,
        (/* @__PURE__ */ new Date()).toISOString()
      ]
    );
    if (protocolChanged && impact !== void 0) {
      const targets = conn.query("SELECT id, MAX(revision) AS revision FROM knowledge_revisions WHERE project_id=? GROUP BY id", [
        input.projectId
      ]);
      for (const target of targets) {
        impact.recordChangeImpact({
          knowledgeId: String(target.id),
          revision: Number(target.revision),
          changeKind: "INPUT_PROTOCOL_CHANGED",
          actor: input.actor
        });
      }
    }
    return { projectId: input.projectId, revision, created: true };
  });
}
function profileRevision(conn, projectId, revision) {
  identifier(projectId);
  if (!Number.isSafeInteger(revision) || revision < 1) throw profileError2("PROFILE_REVISION_INVALID", "revision \u5FC5\u987B\u4E3A\u6B63\u6574\u6570");
  const row = conn.query(
    "SELECT document,input_digest,protocol_version,als_version,status,actor,created_at FROM project_profiles WHERE project_id=? AND revision=?",
    [projectId, revision]
  )[0];
  if (!row) return void 0;
  return rowToRecord(projectId, revision, row);
}

// src/pg/pg-store-options.ts
import { existsSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
function resolvePgConnectionString(options = {}) {
  const connectionString = options.connectionString ?? process.env.KNOWLEDGE_PG_URL ?? process.env.DATABASE_URL;
  if (!connectionString) throw new Error("KNOWLEDGE_PG_CONNECTION_REQUIRED");
  return connectionString;
}
function resolvePgModulePath(explicit) {
  if (explicit) {
    if (!existsSync(explicit)) throw new Error("KNOWLEDGE_PG_MODULE_NOT_FOUND");
    return explicit;
  }
  try {
    return createRequire(import.meta.url).resolve("pg");
  } catch {
  }
  const packageRoot = findPackageRoot();
  const candidates = [
    join(packageRoot, "../platform-control/node_modules/pg"),
    join(packageRoot, "../../node_modules/pg")
  ];
  for (const candidate of candidates) {
    if (existsSync(join(candidate, "package.json"))) return candidate;
  }
  throw new Error("KNOWLEDGE_PG_MODULE_NOT_FOUND");
}
function findPackageRoot() {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (; ; ) {
    if (existsSync(join(dir, "package.json"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) throw new Error("KNOWLEDGE_PG_MODULE_NOT_FOUND");
    dir = parent;
  }
}
function toPgPlaceholders(sql) {
  let out = "";
  let parameter = 0;
  let state = "code";
  let dollarTag = "";
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (state === "code") {
      if (ch === "'") {
        state = "single";
        out += ch;
        continue;
      }
      if (ch === '"') {
        state = "double";
        out += ch;
        continue;
      }
      if (ch === "-" && next === "-") {
        state = "line-comment";
        out += ch;
        continue;
      }
      if (ch === "/" && next === "*") {
        state = "block-comment";
        out += ch;
        continue;
      }
      if (ch === "$") {
        const match = /^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/.exec(sql.slice(i));
        if (match) {
          dollarTag = match[0];
          state = "dollar";
          out += dollarTag;
          i += dollarTag.length - 1;
          continue;
        }
      }
      if (ch === "?") {
        parameter++;
        out += `$${parameter}`;
        continue;
      }
      out += ch;
      continue;
    }
    if (state === "single") {
      out += ch;
      if (ch === "'" && next === "'") {
        out += next;
        i++;
        continue;
      }
      if (ch === "'") state = "code";
      continue;
    }
    if (state === "double") {
      out += ch;
      if (ch === '"' && next === '"') {
        out += next;
        i++;
        continue;
      }
      if (ch === '"') state = "code";
      continue;
    }
    if (state === "line-comment") {
      out += ch;
      if (ch === "\n") state = "code";
      continue;
    }
    if (state === "block-comment") {
      out += ch;
      if (ch === "*" && next === "/") {
        out += next;
        i++;
        state = "code";
      }
      continue;
    }
    if (ch === "$" && sql.startsWith(dollarTag, i)) {
      out += dollarTag;
      i += dollarTag.length - 1;
      state = "code";
      continue;
    }
    out += ch;
  }
  return out;
}

// src/pg/bootstrap.ts
import { createHash as createHash3 } from "node:crypto";
import { existsSync as existsSync2, readFileSync } from "node:fs";
import { dirname as dirname2, join as join2 } from "node:path";
import { fileURLToPath as fileURLToPath2 } from "node:url";

// src/pg/store-target.ts
import { createHash as createHash2, randomUUID } from "node:crypto";
import { isAbsolute, resolve } from "node:path";
var DB_MAP_ENV = "KNOWLEDGE_PG_DB_MAP";
var KNOWLEDGE_PG_DATABASE_PREFIX = "ecpknw_";
var STABLE_DATABASE_PATTERN = /^ecpknw_[0-9a-f]{24}$/;
var DATABASE_NAME_PATTERN = /^[a-z][a-z0-9_]{0,62}$/;
function resolveKnowledgePgBase(env = process.env) {
  const base = env.KNOWLEDGE_PG_URL ?? env.EC_CLINICAL_PG_URL ?? env.DATABASE_URL;
  if (!base) throw new Error("KNOWLEDGE_PG_URL_REQUIRED");
  return base;
}
function readKnowledgePgDbMap(env = process.env) {
  let parsed;
  try {
    parsed = JSON.parse(env[DB_MAP_ENV] ?? "{}");
  } catch {
    throw new Error("KNOWLEDGE_PG_DB_MAP_INVALID_JSON");
  }
  const map = {};
  for (const [key, value] of Object.entries(parsed)) if (typeof value === "string") map[key] = value;
  return map;
}
function isValidKnowledgePgDatabaseName(database) {
  return DATABASE_NAME_PATTERN.test(database);
}
function isStableKnowledgePgDatabase(database) {
  return STABLE_DATABASE_PATTERN.test(database);
}
function stableKnowledgePgDatabase(absolutePath) {
  const hash = createHash2("sha256").update(absolutePath).digest("hex");
  return `${KNOWLEDGE_PG_DATABASE_PREFIX}${hash.slice(0, 24)}`;
}
function legacyKnowledgePgCandidatePrefix(stableDatabase) {
  const sha8 = stableDatabase.slice(KNOWLEDGE_PG_DATABASE_PREFIX.length, KNOWLEDGE_PG_DATABASE_PREFIX.length + 8);
  return `${KNOWLEDGE_PG_DATABASE_PREFIX}${sha8}_`;
}
function isLegacyKnowledgePgCandidate(stableDatabase, name) {
  return new RegExp(`^${legacyKnowledgePgCandidatePrefix(stableDatabase)}\\d+$`).test(name);
}
function resolveKnowledgePgDatabaseName(path2, env = process.env) {
  if (path2 === ":memory:" || path2.endsWith(":memory:")) {
    return `${KNOWLEDGE_PG_DATABASE_PREFIX}mem_${randomUUID().slice(0, 8)}`;
  }
  const absolute = isAbsolute(path2) ? path2 : resolve(path2);
  const mapped = readKnowledgePgDbMap(env)[absolute];
  if (mapped !== void 0) {
    if (!isValidKnowledgePgDatabaseName(mapped)) throw new Error("KNOWLEDGE_PG_DB_MAP_INVALID_NAME");
    return mapped;
  }
  return stableKnowledgePgDatabase(absolute);
}
function withKnowledgePgDatabase(connectionString, database) {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(connectionString)) {
    const url = new URL(connectionString);
    url.pathname = `/${database}`;
    return url.toString();
  }
  if (/\bdbname\s*=/i.test(connectionString)) {
    return connectionString.replace(/(\bdbname\s*=)\s*(?:'[^']*'|\S+)/i, (_match, lead) => `${lead}${database}`);
  }
  return `${connectionString.trim()} dbname=${database}`;
}

// src/pg/bootstrap.ts
var TEMPLATE_PREFIX = "ecknw_tmpl_";
var TEMPLATE_LOCK_KEY = 735710001;
var SCHEMA_APPLY_LOCK_SQL = "SELECT pg_advisory_lock(hashtextextended(current_schema() || ':knowledge-schema-apply', 0))";
var SCHEMA_APPLY_UNLOCK_SQL = "SELECT pg_advisory_unlock(hashtextextended(current_schema() || ':knowledge-schema-apply', 0))";
var CLONE_RETRIES = 6;
var CLONE_BACKOFF_CAP_MS = 3200;
function syncSleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
function deriveKnowledgePgDatabase(path2) {
  return resolveKnowledgePgDatabaseName(path2);
}
function pgPackageRoot() {
  let dir = dirname2(fileURLToPath2(import.meta.url));
  for (; ; ) {
    if (existsSync2(join2(dir, "package.json"))) return dir;
    const parent = dirname2(dir);
    if (parent === dir) throw new Error("KNOWLEDGE_PG_SCHEMA_NOT_FOUND");
    dir = parent;
  }
}
function pgSchemaPath() {
  return join2(pgPackageRoot(), "pg", "knowledge-schema.sql");
}
function pgSearchIndexPath() {
  return join2(pgPackageRoot(), "pg", "search-indexes.sql");
}
function pgAssetBytesPath() {
  return join2(pgPackageRoot(), "pg", "asset-bytes.sql");
}
function pgEl09DecisionEvidencePath() {
  return join2(pgPackageRoot(), "pg", "migrations", "el-09-decision-evidence.sql");
}
function pgEl09DecisionScopePath() {
  return join2(pgPackageRoot(), "pg", "migrations", "el-09-decision-scope.sql");
}
function pgEl10ExperiencePatternPath() {
  return join2(pgPackageRoot(), "pg", "migrations", "el-10-experience-pattern.sql");
}
function pgUk01UnifiedKnowledgePath() {
  return join2(pgPackageRoot(), "pg", "migrations", "uk-01-unified-knowledge.sql");
}
function pgUk02UnifiedScopeRiskPath() {
  return join2(pgPackageRoot(), "pg", "migrations", "uk-02-unified-scope-risk.sql");
}
function pgUk03UnifiedCandidatePath() {
  return join2(pgPackageRoot(), "pg", "migrations", "uk-03-unified-candidate.sql");
}
function pgUk04UnifiedSignalIntakePath() {
  return join2(pgPackageRoot(), "pg", "migrations", "uk-04-unified-signal-intake.sql");
}
function pgUk05UnifiedReusePath() {
  return join2(pgPackageRoot(), "pg", "migrations", "uk-05-unified-reuse.sql");
}
function pgSchemaDigest() {
  const hash = createHash3("sha256").update(readFileSync(pgSchemaPath()));
  hash.update("\n--search-indexes\n").update(readFileSync(pgSearchIndexPath()));
  hash.update("\n--asset-bytes\n").update(readFileSync(pgAssetBytesPath()));
  hash.update("\n--el-09-decision-evidence\n").update(readFileSync(pgEl09DecisionEvidencePath()));
  hash.update("\n--el-09-decision-scope\n").update(readFileSync(pgEl09DecisionScopePath()));
  hash.update("\n--el-10-experience-pattern\n").update(readFileSync(pgEl10ExperiencePatternPath()));
  hash.update("\n--uk-01-unified-knowledge\n").update(readFileSync(pgUk01UnifiedKnowledgePath()));
  hash.update("\n--uk-02-unified-scope-risk\n").update(readFileSync(pgUk02UnifiedScopeRiskPath()));
  hash.update("\n--uk-03-unified-candidate\n").update(readFileSync(pgUk03UnifiedCandidatePath()));
  hash.update("\n--uk-04-unified-signal-intake\n").update(readFileSync(pgUk04UnifiedSignalIntakePath()));
  hash.update("\n--uk-05-unified-reuse\n").update(readFileSync(pgUk05UnifiedReusePath()));
  return hash.digest("hex").slice(0, 8);
}
function databaseExists(admin, database) {
  return admin.call("query", {
    // 直连 worker 桥不经主类的 toPgPlaceholders：占位符按 PG 原生 $1 写。
    sql: "SELECT 1 AS present FROM pg_database WHERE datname=$1",
    params: [database]
  }).rows.length > 0;
}
var REQUIRED_EXISTING_TABLES = ["knowledge_audit_meta", "knowledge_revisions", "knowledge_events"];
var IDENTITY_COMPAT_MAX_VERSION = 24;
function validateExistingSchema(pgPath, target) {
  const bridge = new PgWorkerBridge(pgPath, target);
  try {
    const probe = bridge.call("query", {
      sql: `SELECT ${REQUIRED_EXISTING_TABLES.map((name) => `to_regclass('${name}') AS ${name}`).join(", ")}, to_regclass('store_identity') AS store_identity`
    }).rows;
    const present = probe[0];
    if (!present || REQUIRED_EXISTING_TABLES.some((name) => present[name] === null || present[name] === void 0)) {
      throw new Error("KNOWLEDGE_PG_SCHEMA_MISSING");
    }
    const index = bridge.call("query", {
      sql: "SELECT 1 AS present FROM pg_indexes WHERE schemaname=current_schema() AND indexname='knowledge_events_prev_hash'"
    }).rows;
    if (index.length === 0) throw new Error("KNOWLEDGE_PG_SCHEMA_MISSING");
    if (present.store_identity === null || present.store_identity === void 0) return;
    const identity = bridge.call("query", {
      sql: "SELECT schema_version FROM store_identity WHERE store_kind='platform-knowledge'"
    }).rows;
    const version = identity[0]?.schema_version;
    if (typeof version !== "number" || !Number.isInteger(version) || version > IDENTITY_COMPAT_MAX_VERSION) {
      throw new Error("KNOWLEDGE_PG_IDENTITY_INCOMPATIBLE");
    }
  } finally {
    bridge.close();
  }
}
function assertExistingCoreStructure(bridge) {
  const probe = bridge.call("query", {
    sql: "SELECT to_regclass('knowledge_revisions') AS knowledge_revisions, to_regclass('knowledge_audit_meta') AS knowledge_audit_meta"
  }).rows[0];
  if (!probe || probe.knowledge_revisions === null || probe.knowledge_revisions === void 0 || probe.knowledge_audit_meta === null || probe.knowledge_audit_meta === void 0) {
    throw new Error("KNOWLEDGE_PG_SCHEMA_MISSING");
  }
}
function applySchemaIfMissing(bridge) {
  bridge.call("sql", { sql: SCHEMA_APPLY_LOCK_SQL });
  try {
    bridge.call("sql", { sql: stripPsqlMeta(readFileSync(pgSchemaPath(), "utf8")) });
    bridge.call("sql", { sql: stripPsqlMeta(readFileSync(pgSearchIndexPath(), "utf8")) });
    bridge.call("sql", { sql: stripPsqlMeta(readFileSync(pgAssetBytesPath(), "utf8")) });
    bridge.call("sql", { sql: stripPsqlMeta(readFileSync(pgEl09DecisionEvidencePath(), "utf8")) });
    bridge.call("sql", { sql: stripPsqlMeta(readFileSync(pgEl09DecisionScopePath(), "utf8")) });
    bridge.call("sql", { sql: stripPsqlMeta(readFileSync(pgEl10ExperiencePatternPath(), "utf8")) });
    bridge.call("sql", { sql: stripPsqlMeta(readFileSync(pgUk01UnifiedKnowledgePath(), "utf8")) });
    bridge.call("sql", { sql: stripPsqlMeta(readFileSync(pgUk02UnifiedScopeRiskPath(), "utf8")) });
    bridge.call("sql", { sql: stripPsqlMeta(readFileSync(pgUk03UnifiedCandidatePath(), "utf8")) });
    bridge.call("sql", { sql: stripPsqlMeta(readFileSync(pgUk04UnifiedSignalIntakePath(), "utf8")) });
    bridge.call("sql", { sql: stripPsqlMeta(readFileSync(pgUk05UnifiedReusePath(), "utf8")) });
  } finally {
    try {
      bridge.call("sql", { sql: "ROLLBACK" });
    } catch {
    }
    try {
      bridge.call("sql", { sql: SCHEMA_APPLY_UNLOCK_SQL });
    } catch {
    }
  }
}
function stripPsqlMeta(sql) {
  return sql.split("\n").filter((line) => !line.trimStart().startsWith("\\")).join("\n");
}
function ensureTemplateDatabase(admin, pgPath, base) {
  const template = `${TEMPLATE_PREFIX}${pgSchemaDigest()}`;
  admin.call("sql", { sql: `SELECT pg_advisory_lock(${TEMPLATE_LOCK_KEY})` });
  try {
    if (!databaseExists(admin, template)) {
      admin.call("sql", { sql: `CREATE DATABASE "${template}"` });
    }
    const loader = new PgWorkerBridge(pgPath, withKnowledgePgDatabase(base, template));
    try {
      applySchemaIfMissing(loader);
    } finally {
      loader.close();
    }
  } finally {
    admin.call("sql", { sql: `SELECT pg_advisory_unlock(${TEMPLATE_LOCK_KEY})` });
  }
  return template;
}
function cloneFromTemplate(admin, database, template) {
  for (let attempt = 0; ; attempt++) {
    try {
      admin.call("sql", { sql: `CREATE DATABASE "${database}" TEMPLATE "${template}"` });
      return;
    } catch (error) {
      const code = error.code;
      const retriable = code === "55006" || code === "55004";
      if (attempt >= CLONE_RETRIES || !retriable) throw error;
      syncSleep(Math.min(200 * 2 ** attempt, CLONE_BACKOFF_CAP_MS));
    }
  }
}
var ensuredDatabases = /* @__PURE__ */ new Set();
function ensureCacheKey(base, database) {
  return createHash3("sha256").update(`${base}
${database}`).digest("hex");
}
function ensurePgKnowledgeDatabase(database) {
  const pgPath = resolvePgModulePath();
  const base = resolveKnowledgePgBase();
  const target = withKnowledgePgDatabase(base, database);
  const cacheKey = ensureCacheKey(base, database);
  if (ensuredDatabases.has(cacheKey)) return target;
  const mappedNames = new Set(Object.values(readKnowledgePgDbMap()));
  const admin = new PgWorkerBridge(pgPath, withKnowledgePgDatabase(base, "postgres"));
  try {
    if (databaseExists(admin, database)) {
      const bootstrapping = new PgWorkerBridge(pgPath, target);
      try {
        assertExistingCoreStructure(bootstrapping);
        applySchemaIfMissing(bootstrapping);
      } finally {
        bootstrapping.close();
      }
      validateExistingSchema(pgPath, target);
      ensuredDatabases.add(cacheKey);
      return target;
    }
    if (process.env.NODE_ENV === "production") throw new Error("KNOWLEDGE_CONFIG_INVALID:instanceOrg");
    if (mappedNames.has(database)) {
      throw new Error("KNOWLEDGE_PG_MAP_TARGET_MISSING");
    }
    if (isStableKnowledgePgDatabase(database)) {
      const rows = admin.call("query", {
        sql: "SELECT datname FROM pg_database WHERE datname LIKE $1",
        params: [`${legacyKnowledgePgCandidatePrefix(database)}%`]
      }).rows;
      const legacy = rows.map((row) => String(row.datname)).find((name) => isLegacyKnowledgePgCandidate(database, name));
      if (legacy !== void 0) throw new Error("KNOWLEDGE_PG_LEGACY_DATABASE_PRESENT");
    }
    const template = ensureTemplateDatabase(admin, pgPath, base);
    cloneFromTemplate(admin, database, template);
  } finally {
    admin.close();
  }
  const bridge = new PgWorkerBridge(pgPath, target);
  try {
    applySchemaIfMissing(bridge);
  } finally {
    bridge.close();
  }
  ensuredDatabases.add(cacheKey);
  return target;
}

// src/pg/store/instance-org.ts
var AUTHORITY_STORE_SCHEMA_VERSION = "1";
function resolveInstanceOrg(conn, configured) {
  const invalid4 = () => new Error("KNOWLEDGE_CONFIG_INVALID:instanceOrg");
  const production = process.env.NODE_ENV === "production";
  if (production) {
    const [access] = conn.query(`SELECT current_schema()='public'
      AND to_regclass('public.store_identity') IS NOT NULL
      AND EXISTS (SELECT FROM pg_catalog.pg_class WHERE oid=to_regclass('public.knowledge_events')
                  AND relrowsecurity AND relforcerowsecurity)
      AND to_regclass('public.knowledge_audit_meta') IS NOT NULL
      AND NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname IN (session_user,current_user)
                      AND (rolsuper OR rolbypassrls))
      AND pg_catalog.pg_has_role(current_user, 'ec_knowledge_writer', 'USAGE')
      AND current_setting('row_security')='on' AS eligible`);
    if (!access?.eligible || !configured) throw invalid4();
    const rows = conn.query("SELECT store_kind,schema_version FROM public.store_identity");
    if (rows.length !== 1 || rows[0].store_kind !== "platform-knowledge" || Number(rows[0].schema_version) !== 24)
      throw invalid4();
  }
  const [state] = conn.query(`SELECT c.relrowsecurity AS secured,
      (SELECT value FROM knowledge_audit_meta WHERE key='audit_instance_org_id') AS pinned,
      nullif(current_setting('app.org_id', true),'') AS current_org
    FROM pg_catalog.pg_class c WHERE c.oid=to_regclass('knowledge_events')`);
  if (!production && state?.secured === false && state.pinned === null && configured === void 0) return void 0;
  if (state?.secured !== true || !configured || configured !== state.pinned || state.current_org !== null && state.current_org !== configured) throw invalid4();
  try {
    identifier(configured);
  } catch {
    throw invalid4();
  }
  const [evidence] = conn.query(`SELECT count(*) AS total,
      bool_or(l.table_name='knowledge_events' AND c.oid=to_regclass('knowledge_events')) AS events,
      count(*) FILTER (WHERE c.relrowsecurity AND c.relforcerowsecurity AND k.convalidated
        AND pg_catalog.pg_get_expr(k.conbin, k.conrelid) =
          pg_catalog.format('((org_id IS NOT NULL) AND (org_id = %L::text))', ?::text)) AS checked
    FROM app.rls_ledger l
    LEFT JOIN pg_catalog.pg_class c ON c.oid=to_regclass(pg_catalog.format('public.%I',l.table_name))
    LEFT JOIN pg_catalog.pg_constraint k ON k.conrelid=c.oid AND k.conname='knowledge_instance_org_check' AND k.contype='c'
    WHERE l.store_kind='knowledge' AND l.rls_enabled`, [configured]);
  if (Number(evidence?.total) !== 25 || Number(evidence.checked) !== 25 || evidence.events !== true) throw invalid4();
  const [identity] = conn.query(`SELECT
      (SELECT value FROM knowledge_audit_meta WHERE key='authority_schema_version') AS version,
      (SELECT value FROM knowledge_audit_meta WHERE key='authority_id') AS id`);
  if (identity?.version !== AUTHORITY_STORE_SCHEMA_VERSION) throw new Error("AUTHORITY_STORE_HANDSHAKE_FAILED:SCHEMA_VERSION_MISMATCH");
  if (typeof identity.id !== "string" || !identity.id.trim())
    throw new Error("AUTHORITY_STORE_HANDSHAKE_FAILED:AUTHORITY_ID_UNAVAILABLE");
  return configured;
}
function assertInstanceAuditContext(conn) {
  if (conn.instanceOrgId === void 0) return;
  const [row] = conn.query("SELECT current_setting('app.org_id', true) AS org_id");
  if (row?.org_id !== conn.instanceOrgId) throw new Error("KNOWLEDGE_SCOPE_ESCALATION");
}

// src/pg/store/audit-meta.ts
function lockAuditChain(conn) {
  assertInstanceAuditContext(conn);
  conn.query("SELECT pg_advisory_xact_lock(hashtextextended(current_schema() || ':knowledge-audit-chain', 0))");
}
function versionKey(base, version) {
  if (!Number.isSafeInteger(version) || version < 0) throw new Error("KNOWLEDGE_AUDIT_META_INVALID");
  return base + ":v1:" + String(version).padStart(16, "0");
}
function latest(conn, base) {
  const row = conn.query(
    "SELECT key,value FROM knowledge_audit_meta WHERE key>=? AND key<=? ORDER BY key DESC LIMIT 1",
    [versionKey(base, 0), base + ":v1:9999999999999999"]
  )[0];
  if (!row) return;
  const version = Number(String(row.key).slice(-16));
  if (row.key !== versionKey(base, version)) throw new Error("KNOWLEDGE_AUDIT_META_INVALID");
  return { version, value: String(row.value) };
}
function auditHighWater(conn, base) {
  const legacy = String(conn.query("SELECT value FROM knowledge_audit_meta WHERE key=?", [base])[0]?.value ?? "0");
  const floor = Number(legacy);
  const entry = latest(conn, base);
  if (!/^\d+$/.test(legacy) || !Number.isSafeInteger(floor) || entry && entry.value !== String(entry.version)) {
    throw new Error("KNOWLEDGE_AUDIT_META_INVALID");
  }
  return Math.max(floor, entry?.version ?? 0);
}
function appendHighWater(conn, base, next) {
  conn.execute("INSERT INTO knowledge_audit_meta(key,value) VALUES(?,?)", [versionKey(base, next), String(next)]);
}
function externalTailValue(conn) {
  return latest(conn, "audit_external_tail")?.value ?? conn.query("SELECT value FROM knowledge_audit_meta WHERE key='audit_external_tail'")[0]?.value;
}
function appendExternalTail(conn, value) {
  const next = (latest(conn, "audit_external_tail")?.version ?? 0) + 1;
  conn.execute("INSERT INTO knowledge_audit_meta(key,value) VALUES(?,?)", [versionKey("audit_external_tail", next), value]);
}
function hasPrevHashIndex(conn) {
  return conn.query(
    `SELECT 1 FROM pg_catalog.pg_index i
     JOIN pg_catalog.pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=i.indkey[0]
     WHERE i.indrelid=to_regclass('knowledge_events') AND i.indexrelid=to_regclass('knowledge_events_prev_hash')
       AND i.indisunique AND i.indisvalid AND i.indnkeyatts=1 AND i.indpred IS NULL AND a.attname='prev_hash'`
  ).length > 0;
}

// src/pg/store/tenant.ts
var LEGACY_TENANT_KEY = "default";
function normalizeTenantKey(value) {
  return value === null || value === void 0 || value === "" ? LEGACY_TENANT_KEY : String(value);
}
function normalizeNamespace(namespace) {
  return { orgId: normalizeTenantKey(namespace?.orgId), region: normalizeTenantKey(namespace?.region) };
}
function feedbackTenantKey(namespace) {
  return {
    orgId: namespace.orgId === LEGACY_TENANT_KEY ? "" : String(namespace.orgId),
    region: namespace.region === LEGACY_TENANT_KEY ? "" : String(namespace.region)
  };
}

// src/pg/audit-hash.ts
import { createHash as createHash4 } from "node:crypto";
var AUDIT_GENESIS = createHash4("sha256").update("knowledge-audit-genesis-v12").digest("hex");
function auditEventHash(prevHash, id, revision, operation, details, createdAt) {
  return createHash4("sha256").update(`${prevHash}|${id}|${revision}|${operation}|${details}|${createdAt}`).digest("hex");
}

// src/pg/store/anchors.ts
import { randomUUID as randomUUID2 } from "node:crypto";
var ANCHOR_FAULT_CODES = /* @__PURE__ */ new Set([
  "KNOWLEDGE_AUDIT_ANCHOR_FILE_UNREADABLE",
  "KNOWLEDGE_AUDIT_ANCHOR_FILE_BROKEN",
  "KNOWLEDGE_AUDIT_ANCHOR_STORE_MISMATCH",
  "KNOWLEDGE_AUDIT_ANCHOR_REPLAY",
  "KNOWLEDGE_AUDIT_ANCHOR_FILE_TRUNCATED",
  "KNOWLEDGE_AUDIT_ANCHOR_FILE_REWRITTEN"
]);
function anchorFaultCode(error) {
  const code = error instanceof Error ? error.message : "";
  return ANCHOR_FAULT_CODES.has(code) ? code : "KNOWLEDGE_AUDIT_ANCHOR_UNWRITABLE";
}
function entryFingerprint(entry) {
  return JSON.stringify([
    entry.kind,
    entry.storeId,
    entry.at,
    entry.kind === "anchor" && entry.anchor ? entry.anchor.anchorId : null,
    entry.ticket ?? null,
    entry.reason
  ]);
}
function readExternalTail(conn) {
  const value = externalTailValue(conn);
  if (value === void 0) return { n: 0, last: null };
  try {
    const parsed = JSON.parse(String(value));
    if (parsed && Number.isSafeInteger(parsed.n) && parsed.n >= 0) {
      return { n: parsed.n, last: typeof parsed.last === "string" ? parsed.last : null };
    }
  } catch {
  }
  return { n: Number.NaN, last: null };
}
function peekAuditStoreId(conn, state) {
  if (state.storeId) return state.storeId;
  const row = conn.query("SELECT value FROM knowledge_audit_meta WHERE key='audit_store_id'")[0];
  return row ? String(row.value) : null;
}
function auditStoreId(conn, state) {
  let id = peekAuditStoreId(conn, state);
  if (id === null) {
    conn.execute("INSERT INTO knowledge_audit_meta(key,value) VALUES('audit_store_id',?) ON CONFLICT(key) DO NOTHING", [randomUUID2()]);
    id = peekAuditStoreId(conn, state);
  }
  if (!id) throw new Error("KNOWLEDGE_AUDIT_META_INVALID");
  state.storeId = id;
  return id;
}
function anchorFileState(conn, entries, storeId) {
  const tail = readExternalTail(conn);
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
function readAuditChainHead(conn) {
  const row = conn.query("SELECT sequence,id,revision,operation,details,created_at,prev_hash FROM knowledge_events ORDER BY sequence DESC LIMIT 1")[0];
  const total = Number(conn.query("SELECT COUNT(*) AS n FROM knowledge_events")[0]?.n ?? 0);
  const headHash = row ? auditEventHash(String(row.prev_hash ?? AUDIT_GENESIS), String(row.id), Number(row.revision), String(row.operation), String(row.details), String(row.created_at)) : null;
  return { headSequence: row ? Number(row.sequence) : 0, headHash, total };
}
function emitExternalAnchor(conn, state, entry) {
  const sink = state.sink;
  if (!sink) return;
  state.pending = state.pending ?? [];
  state.pending.push(entry);
}
function flushExternalAnchors(conn, state) {
  const pending = state.pending ?? [];
  if (pending.length === 0) return;
  const sink = state.sink;
  if (!sink) {
    state.pending = void 0;
    return;
  }
  const rebaselining = pending.some((entry) => entry.kind === "rebaseline");
  state.pending = void 0;
  try {
    const entries = sink.list();
    const fileState = anchorFileState(conn, entries, auditStoreId(conn, state));
    if (fileState.foreign) throw new Error("KNOWLEDGE_AUDIT_ANCHOR_STORE_MISMATCH");
    if (!rebaselining) {
      if (fileState.truncated) throw new Error("KNOWLEDGE_AUDIT_ANCHOR_FILE_TRUNCATED");
      if (fileState.rewritten) throw new Error("KNOWLEDGE_AUDIT_ANCHOR_FILE_REWRITTEN");
    }
    let maxAnchorId = fileState.maxAnchorId;
    for (const entry of pending) {
      if (entry.kind === "anchor" && entry.anchor && entry.anchor.anchorId <= maxAnchorId)
        throw new Error("KNOWLEDGE_AUDIT_ANCHOR_REPLAY");
      sink.append(entry);
      if (entry.kind === "anchor" && entry.anchor) maxAnchorId = Math.max(maxAnchorId, entry.anchor.anchorId);
    }
    appendExternalTail(conn, JSON.stringify({ n: entries.length + pending.length, last: entryFingerprint(pending[pending.length - 1]) }));
  } catch (error) {
    throw new Error(anchorFaultCode(error));
  }
}
function assertAuditWritable(state) {
  if (state.startProblem) throw new Error(state.startProblem);
}
function insertAuditAnchor(conn, state, reason) {
  assertAuditWritable(state);
  lockAuditChain(conn);
  const head = readAuditChainHead(conn);
  const recordedAt = (/* @__PURE__ */ new Date()).toISOString();
  const highWater = auditHighWater(conn, "audit_anchor_max_id");
  const dbMax = Number(conn.query("SELECT COALESCE(MAX(anchor_id),0) AS n FROM knowledge_audit_anchors")[0]?.n ?? 0);
  const anchorId = Math.max(highWater, dbMax) + 1;
  conn.query(
    "INSERT INTO knowledge_audit_anchors(anchor_id,head_sequence,head_hash,total,recorded_at,reason) VALUES(?,?,?,?,?,?) RETURNING anchor_id",
    [anchorId, head.headSequence, head.headHash, head.total, recordedAt, reason]
  );
  appendHighWater(conn, "audit_anchor_max_id", anchorId);
  const record = {
    storeId: auditStoreId(conn, state),
    anchorId,
    ...head,
    recordedAt,
    reason
  };
  const { storeId, ...anchor } = record;
  emitExternalAnchor(conn, state, { kind: "anchor", storeId, at: recordedAt, reason, anchor });
  return { anchorId: record.anchorId, headSequence: head.headSequence, headHash: head.headHash, total: head.total, recordedAt, reason };
}
function setExternalAuditAnchorSink(conn, state, sink) {
  if ((state.pending ?? []).length > 0) throw new Error("KNOWLEDGE_AUDIT_ANCHOR_PENDING");
  state.sink = sink;
  state.startProblem = void 0;
  if (!sink) return;
  try {
    const fileState = anchorFileState(conn, sink.list(), auditStoreId(conn, state));
    state.startProblem = fileState.foreign ? "KNOWLEDGE_AUDIT_ANCHOR_STORE_MISMATCH" : fileState.truncated ? "KNOWLEDGE_AUDIT_ANCHOR_FILE_TRUNCATED" : fileState.rewritten ? "KNOWLEDGE_AUDIT_ANCHOR_FILE_REWRITTEN" : void 0;
  } catch (error) {
    state.startProblem = anchorFaultCode(error);
  }
}
function auditWitnessState(state) {
  return state.sink === void 0 ? { configured: false } : { configured: true, ...state.startProblem ? { problem: state.startProblem } : {} };
}
function auditChainHead(conn, state) {
  return conn.transaction(() => {
    const record = insertAuditAnchor(conn, state, "chain_head");
    return { headSequence: record.headSequence, headHash: record.headHash, total: record.total };
  });
}
function recordAuditAnchor(conn, state, reason) {
  if (typeof reason !== "string" || !reason.trim()) throw new Error("KNOWLEDGE_AUDIT_ANCHOR_REASON_INVALID");
  return conn.transaction(() => insertAuditAnchor(conn, state, reason.trim()));
}
function externalAnchorDiff(conn, state) {
  const empty = {
    entries: 0,
    live: 0,
    missing: [],
    mismatched: [],
    superseded: [],
    foreignStore: false,
    fileTruncated: false,
    fileRewritten: false,
    maxSequence: 0,
    maxTotal: 0,
    maxAnchorIdInFile: 0
  };
  const sink = state.sink;
  if (!sink) return empty;
  const entries = sink.list();
  const fileState = anchorFileState(conn, entries, peekAuditStoreId(conn, state));
  const superseded = /* @__PURE__ */ new Set();
  for (const entry of entries) {
    if (entry.kind === "rebaseline") for (const anchorId of entry.superseded ?? []) superseded.add(anchorId);
  }
  const result = {
    ...empty,
    entries: entries.length,
    superseded: [...superseded],
    foreignStore: fileState.foreign,
    fileTruncated: fileState.truncated,
    fileRewritten: fileState.rewritten,
    maxAnchorIdInFile: fileState.maxAnchorId
  };
  const storeId = peekAuditStoreId(conn, state);
  for (const entry of entries) {
    if (entry.storeId !== storeId) continue;
    if (entry.kind !== "anchor" || !entry.anchor) continue;
    const { anchorId, headSequence, headHash, total } = entry.anchor;
    if (superseded.has(anchorId)) continue;
    result.maxSequence = Math.max(result.maxSequence, headSequence);
    result.maxTotal = Math.max(result.maxTotal, total);
    const row = conn.query("SELECT head_sequence,head_hash,total FROM knowledge_audit_anchors WHERE anchor_id=?", [anchorId])[0];
    if (!row) result.missing.push(anchorId);
    else if (Number(row.head_sequence) !== headSequence || row.head_hash !== headHash || Number(row.total) !== total) result.mismatched.push(anchorId);
    else result.live += 1;
  }
  return result;
}
function externalAnchorProblems(diff, headSequence, total) {
  const problems = [];
  if (diff.foreignStore) problems.push("EXTERNAL_ANCHOR_STORE_MISMATCH");
  if (diff.fileTruncated) problems.push("EXTERNAL_ANCHOR_FILE_TRUNCATED");
  if (diff.fileRewritten) problems.push("EXTERNAL_ANCHOR_FILE_REWRITTEN");
  if (diff.missing.length) problems.push("EXTERNAL_ANCHOR_MISSING_IN_DB");
  if (diff.mismatched.length) problems.push("EXTERNAL_ANCHOR_MISMATCH");
  if (headSequence < diff.maxSequence || total < diff.maxTotal) problems.push("TRUNCATED_BELOW_EXTERNAL_ANCHOR");
  return problems;
}
function auditAnchorRebaseline(conn, state, reason, ticket) {
  if (!state.sink) throw new Error("KNOWLEDGE_AUDIT_ANCHOR_NOT_CONFIGURED");
  if (typeof reason !== "string" || !reason.trim() || reason.length > 500) throw new Error("KNOWLEDGE_AUDIT_ANCHOR_REASON_INVALID");
  if (typeof ticket !== "string" || !ticket.trim() || ticket.length > 160) throw new Error("KNOWLEDGE_AUDIT_ANCHOR_TICKET_REQUIRED");
  return conn.transaction(() => {
    lockAuditChain(conn);
    const diff = externalAnchorDiff(conn, state);
    if (diff.foreignStore) throw new Error("KNOWLEDGE_AUDIT_ANCHOR_STORE_MISMATCH");
    const head = readAuditChainHead(conn);
    const superseded = [.../* @__PURE__ */ new Set([...diff.missing, ...diff.mismatched])];
    const at = (/* @__PURE__ */ new Date()).toISOString();
    emitExternalAnchor(conn, state, {
      kind: "rebaseline",
      storeId: auditStoreId(conn, state),
      at,
      reason: reason.trim(),
      ticket: ticket.trim(),
      superseded,
      head,
      fileEntries: diff.entries
    });
    const dbMax = Number(conn.query("SELECT COALESCE(MAX(anchor_id),0) AS n FROM knowledge_audit_anchors")[0]?.n ?? 0);
    const target = Math.max(dbMax, diff.maxAnchorIdInFile);
    if (target > auditHighWater(conn, "audit_anchor_max_id")) {
      appendHighWater(conn, "audit_anchor_max_id", target);
    }
    if (state.startProblem === "KNOWLEDGE_AUDIT_ANCHOR_FILE_TRUNCATED" || state.startProblem === "KNOWLEDGE_AUDIT_ANCHOR_FILE_REWRITTEN") {
      state.startProblem = void 0;
    }
    return { superseded, head, fileEntries: diff.entries };
  });
}

// src/pg/store/audit-chain.ts
var AUDIT_ANCHOR_INTERVAL = 128;
function auditLegacyWatermark(conn) {
  const row = conn.query("SELECT value FROM knowledge_audit_meta WHERE key='audit_legacy_watermark'")[0];
  return row ? Number(row.value) : 0;
}
function isRetryableAuditConflict(error) {
  const candidate = error;
  if (candidate?.code === "40P01" || candidate?.code === "40001") return true;
  if (candidate?.code !== "23505") return false;
  return !candidate.constraint || candidate.constraint === "knowledge_events_prev_hash" || candidate.constraint === "knowledge_events_sequence" || candidate.constraint === "knowledge_events_pkey";
}
function event(conn, anchorState, id, revision, operation, details, namespace) {
  assertAuditWritable(anchorState);
  const encoded = canonical(details);
  for (let attempt = 0; ; attempt++) {
    try {
      conn.transaction(() => {
        lockAuditChain(conn);
        const tenants = namespace ? conn.query("SELECT org_id,region FROM knowledge_revisions WHERE id=? AND revision=? AND COALESCE(org_id,'')=? AND COALESCE(region,'')=?", [id, revision, namespace.orgId, namespace.region]) : conn.query("SELECT org_id,region FROM knowledge_revisions WHERE id=? AND revision=? LIMIT 2", [id, revision]);
        if (tenants.length > 1 || namespace && !tenants.length) throw new Error("KNOWLEDGE_NOT_FOUND");
        const tenantRow = tenants[0];
        const orgId = normalizeTenantKey(tenantRow?.org_id);
        if (conn.instanceOrgId !== void 0 && conn.instanceOrgId !== orgId) throw new Error("KNOWLEDGE_SCOPE_ESCALATION");
        const region = normalizeTenantKey(tenantRow?.region);
        const duplicate = conn.query("SELECT 1 AS d FROM knowledge_events WHERE org_id=? AND region=? AND id=? AND revision=? AND operation=? AND details=? LIMIT 1", [
          orgId,
          region,
          id,
          revision,
          operation,
          encoded
        ]);
        if (duplicate.length > 0) return;
        const prev = conn.query("SELECT id,revision,operation,details,created_at,prev_hash FROM knowledge_events ORDER BY sequence DESC LIMIT 1 FOR UPDATE")[0];
        const prevHash = prev ? auditEventHash(String(prev.prev_hash ?? AUDIT_GENESIS), String(prev.id), Number(prev.revision), String(prev.operation), String(prev.details), String(prev.created_at)) : AUDIT_GENESIS;
        let now = (/* @__PURE__ */ new Date()).toISOString();
        if (prev && now <= String(prev.created_at)) {
          const bumped = Date.parse(String(prev.created_at));
          if (Number.isFinite(bumped)) now = new Date(bumped + 1).toISOString();
        }
        const highWater = auditHighWater(conn, "audit_max_sequence");
        const maxSequence = Number(conn.query("SELECT COALESCE(MAX(sequence),0) AS n FROM knowledge_events")[0]?.n ?? 0);
        const sequence = Math.max(highWater, maxSequence) + 1;
        conn.execute(
          "INSERT INTO knowledge_events(org_id,region,sequence,id,revision,operation,details,created_at,prev_hash) VALUES(?,?,?,?,?,?,?,?,?)",
          [orgId, region, sequence, id, revision, operation, encoded, now, prevHash]
        );
        appendHighWater(conn, "audit_max_sequence", sequence);
        if (sequence % AUDIT_ANCHOR_INTERVAL === 0) insertAuditAnchor(conn, anchorState, "interval");
      });
      return;
    } catch (error) {
      if (attempt < conn.auditRetryLimit && isRetryableAuditConflict(error)) continue;
      throw error;
    }
  }
}
function verifyAuditChain(conn, anchorState) {
  assertInstanceAuditContext(conn);
  const rows = conn.query("SELECT sequence,id,revision,operation,details,created_at,prev_hash FROM knowledge_events ORDER BY sequence ASC");
  const watermark = auditLegacyWatermark(conn);
  const breaks = [];
  const problems = [];
  const computedBySequence = /* @__PURE__ */ new Map();
  let runningHash = AUDIT_GENESIS;
  let legacyRows = 0;
  for (const row of rows) {
    const computedHash = auditEventHash(
      String(row.prev_hash ?? AUDIT_GENESIS),
      String(row.id),
      Number(row.revision),
      String(row.operation),
      String(row.details),
      String(row.created_at)
    );
    computedBySequence.set(Number(row.sequence), computedHash);
    if (row.prev_hash === null) {
      if (Number(row.sequence) <= watermark) {
        legacyRows++;
      } else {
        problems.push("NULL_ANCHOR_AFTER_WATERMARK");
        breaks.push({ sequence: Number(row.sequence), id: String(row.id), expectedPrevHash: runningHash, actualPrevHash: null });
      }
    } else if (String(row.prev_hash) !== runningHash) {
      breaks.push({ sequence: Number(row.sequence), id: String(row.id), expectedPrevHash: runningHash, actualPrevHash: String(row.prev_hash) });
    }
    runningHash = computedHash;
  }
  const headSequence = rows.length ? Number(rows[rows.length - 1].sequence) : 0;
  const total = rows.length;
  const aggregate = conn.query("SELECT MAX(head_sequence) AS max_sequence, MAX(total) AS max_total, COUNT(*) AS n FROM knowledge_audit_anchors")[0];
  let anchor = null;
  if (Number(aggregate.n) > 0) {
    const strictest = conn.query(
      `SELECT anchor_id,head_sequence,head_hash,total FROM knowledge_audit_anchors
       WHERE head_sequence=(SELECT MAX(head_sequence) FROM knowledge_audit_anchors)
       ORDER BY total DESC, anchor_id DESC LIMIT 1`
    )[0];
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
  if (headSequence < auditHighWater(conn, "audit_max_sequence")) problems.push("TRUNCATED_BELOW_HIGH_WATER");
  const external = {
    configured: anchorState?.sink !== void 0,
    entries: 0,
    live: 0,
    missing: [],
    mismatched: [],
    superseded: [],
    problems: []
  };
  if (anchorState?.sink) {
    try {
      const diff = externalAnchorDiff(conn, anchorState);
      const externalProblems = externalAnchorProblems(diff, headSequence, total);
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
  if (!hasPrevHashIndex(conn)) problems.push("PREV_HASH_UNIQUE_INDEX_UNAVAILABLE");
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
function auditExport(conn) {
  assertInstanceAuditContext(conn);
  const rows = conn.query("SELECT sequence,id,revision,operation,details,created_at,prev_hash FROM knowledge_events ORDER BY sequence ASC");
  const watermark = auditLegacyWatermark(conn);
  let runningHash = AUDIT_GENESIS;
  const out = [];
  for (const row of rows) {
    const computedHash = auditEventHash(
      String(row.prev_hash ?? AUDIT_GENESIS),
      String(row.id),
      Number(row.revision),
      String(row.operation),
      String(row.details),
      String(row.created_at)
    );
    const legacy = row.prev_hash === null && Number(row.sequence) <= watermark;
    const ok = row.prev_hash === null ? legacy : String(row.prev_hash) === runningHash;
    out.push({
      sequence: Number(row.sequence),
      id: String(row.id),
      revision: Number(row.revision),
      operation: String(row.operation),
      details: JSON.parse(String(row.details)),
      createdAt: String(row.created_at),
      prevHash: row.prev_hash === null ? null : String(row.prev_hash),
      computedHash,
      ok,
      legacy
    });
    runningHash = computedHash;
  }
  return out;
}
function countEvents(conn, id) {
  return Number(conn.query("SELECT COUNT(*) AS total FROM knowledge_events WHERE id=?", [id])[0]?.total ?? 0);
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

// src/pg/store/core-crud.ts
var TAG_FACETS = ["scenarios", "edc", "topics"];
function decode(row) {
  const body = normalizeDraft(JSON.parse(String(row.body)));
  if (digest(body) !== row.digest || body.knowledgeId !== row.id || body.scope !== row.scope || (body.pluginId ?? null) !== row.plugin_id || (body.projectId ?? null) !== row.project_id || (body.orgId ?? null) !== (row.org_id ?? null) || (body.region ?? null) !== (row.region ?? null) || (body.evidenceAttributes?.edcFamily ?? null) !== (row.edc_family ?? null) || (body.evidenceAttributes?.phase ?? null) !== (row.phase ?? null) || (body.evidenceAttributes?.studyType ?? null) !== (row.study_type ?? null))
    throw new Error("KNOWLEDGE_RECORD_CHANGED");
  return {
    ...body,
    revision: Number(row.revision),
    contentDigest: String(row.digest),
    state: String(row.state),
    createdAt: String(row.created_at)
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
function get(conn, id, revision, namespace) {
  const orgClause = namespace?.orgId !== void 0 ? " AND COALESCE(org_id,'')=?" : "";
  const regionClause = namespace?.region !== void 0 ? " AND COALESCE(region,'')=?" : "";
  const namespaceArgs = [
    ...namespace?.orgId !== void 0 ? [namespace.orgId] : [],
    ...namespace?.region !== void 0 ? [namespace.region] : []
  ];
  const rows = revision === void 0 ? conn.query(
    `SELECT * FROM knowledge_revisions WHERE id=?${orgClause}${regionClause} ORDER BY revision DESC LIMIT 1`,
    [id, ...namespaceArgs]
  ) : conn.query(
    `SELECT * FROM knowledge_revisions WHERE id=? AND revision=?${orgClause}${regionClause}`,
    [id, revision, ...namespaceArgs]
  );
  const row = rows.filter(
    (candidate) => (namespace?.orgId === void 0 || String(candidate.org_id ?? "") === namespace.orgId) && (namespace?.region === void 0 || String(candidate.region ?? "") === namespace.region)
  )[0];
  return row ? decode(row) : void 0;
}
function listByStates(conn, states, tenant, limit = 500, page) {
  const stateList = [...new Set(states)];
  if (stateList.length === 0) return [];
  const clauses = [];
  const args = [...stateList];
  if (page) {
    const orgId = tenant?.orgId ?? "";
    const region = tenant?.region ?? "";
    clauses.push("AND COALESCE(r.org_id,'')=? AND COALESCE(r.region,'')=?");
    args.push(orgId, region);
    if (page.pluginId !== void 0) {
      clauses.push("AND r.plugin_id=?");
      args.push(page.pluginId);
    }
    if (page.projectId !== void 0) {
      clauses.push("AND r.project_id=?");
      args.push(page.projectId);
    }
    if (page.after) {
      clauses.push('AND (r.id COLLATE "C" > ? OR (r.id=? AND r.revision<?))');
      args.push(page.after.knowledgeId, page.after.knowledgeId, page.after.revision);
    }
  } else {
    if (tenant?.orgId !== void 0) {
      clauses.push("AND COALESCE(r.org_id,'')=?");
      args.push(tenant.orgId);
    }
    if (tenant?.region !== void 0) {
      clauses.push("AND COALESCE(r.region,'')=?");
      args.push(tenant.region);
    }
  }
  args.push(limit);
  return conn.query(
    `SELECT r.* FROM knowledge_revisions r WHERE r.state IN (${stateList.map(() => "?").join(",")})
      ${clauses.join(" ")} ORDER BY r.id${page ? ' COLLATE "C"' : ""},r.revision DESC LIMIT ?`,
    args
  ).map(decode);
}
function feedbackList(conn, knowledgeId, options = {}) {
  const { revision, offset = 0, limit = 50, namespace } = options;
  const tenant = namespace ? feedbackTenantKey(namespace) : void 0;
  const tenantClause = tenant ? " AND org_id=? AND region=?" : "";
  const tenantArgs = tenant ? [tenant.orgId, tenant.region] : [];
  const total = Number(
    revision === void 0 ? conn.query(`SELECT COUNT(*) AS total FROM knowledge_feedback WHERE knowledge_id=?${tenantClause}`, [knowledgeId, ...tenantArgs])[0]?.total ?? 0 : conn.query(`SELECT COUNT(*) AS total FROM knowledge_feedback WHERE knowledge_id=? AND revision=?${tenantClause}`, [knowledgeId, revision, ...tenantArgs])[0]?.total ?? 0
  );
  const rows = revision === void 0 ? conn.query(`SELECT * FROM knowledge_feedback WHERE knowledge_id=?${tenantClause} ORDER BY recorded_at DESC, feedback_id DESC LIMIT ? OFFSET ?`, [knowledgeId, ...tenantArgs, limit, offset]) : conn.query(`SELECT * FROM knowledge_feedback WHERE knowledge_id=? AND revision=?${tenantClause} ORDER BY recorded_at DESC, feedback_id DESC LIMIT ? OFFSET ?`, [knowledgeId, revision, ...tenantArgs, limit, offset]);
  return { items: rows.map((row) => decodeFeedback(row)), total };
}
function insert(conn, value, expectedRevision) {
  const body = normalizeDraft(value);
  const namespace = { orgId: body.orgId ?? "", region: body.region ?? "" };
  const readLatest = () => get(conn, body.knowledgeId, void 0, namespace);
  let previous = readLatest();
  if (previous) {
    lockRevisionRow(conn, body.knowledgeId, expectedRevision >= 1 ? expectedRevision : previous.revision, namespace);
    previous = readLatest();
  }
  if (previous?.orgId !== void 0 && body.orgId !== void 0 && previous.orgId !== body.orgId)
    throw new Error("KNOWLEDGE_TENANT_CONFLICT");
  if ((previous?.revision ?? 0) !== expectedRevision) throw new Error("KNOWLEDGE_REVISION_STALE");
  if (previous && (previous.scope !== body.scope || previous.pluginId !== body.pluginId || previous.projectId !== body.projectId || previous.orgId !== body.orgId || previous.region !== body.region))
    throw new Error("KNOWLEDGE_PROMOTION_REQUIRES_NEW_ID");
  if (previous && !sameApplicabilityBoundary(previous, body)) throw new Error("KNOWLEDGE_VARIANT_REQUIRES_NEW_ID");
  const hash = digest(body);
  if (previous?.contentDigest === hash) return previous;
  const revision = expectedRevision + 1;
  const createdAt = (/* @__PURE__ */ new Date()).toISOString();
  conn.execute(
    "INSERT INTO knowledge_revisions(id,revision,digest,state,scope,plugin_id,project_id,body,created_at,org_id,region,edc_family,phase,study_type) VALUES(?,?,?,'CANDIDATE',?,?,?,?,?,?,?,?,?,?)",
    [
      body.knowledgeId,
      revision,
      hash,
      body.scope,
      body.pluginId ?? null,
      body.projectId ?? null,
      canonical(body),
      createdAt,
      body.orgId ?? null,
      body.region ?? null,
      body.evidenceAttributes?.edcFamily ?? null,
      body.evidenceAttributes?.phase ?? null,
      body.evidenceAttributes?.studyType ?? null
    ]
  );
  for (const facet of TAG_FACETS)
    for (const value2 of body[facet])
      conn.execute("INSERT INTO knowledge_tags(org_id,region,id,revision,facet,value) VALUES(?,?,?,?,?,?) ON CONFLICT DO NOTHING", [
        body.orgId ?? "default",
        body.region ?? "default",
        body.knowledgeId,
        revision,
        facet,
        value2
      ]);
  event(conn, conn.anchorState, body.knowledgeId, revision, "CANDIDATE_CAPTURED", { contentDigest: hash }, namespace);
  return { ...body, revision, contentDigest: hash, state: "CANDIDATE", createdAt };
}
function writeNamespace(conn, id, revision, namespace) {
  if (namespace) return namespace;
  const rows = conn.query("SELECT org_id,region FROM knowledge_revisions WHERE id=? AND revision=? LIMIT 2", [id, revision]);
  if (rows.length !== 1) throw new Error("KNOWLEDGE_NOT_FOUND");
  return { orgId: String(rows[0].org_id ?? ""), region: String(rows[0].region ?? "") };
}
function lockRevisionRow(conn, id, revision, tenant) {
  conn.query(
    "SELECT revision FROM knowledge_revisions WHERE id=? AND revision=? AND COALESCE(org_id,'')=? AND COALESCE(region,'')=? FOR UPDATE",
    [id, revision, tenant.orgId, tenant.region]
  );
}
function setState(conn, id, revision, state, details, namespace) {
  const tenant = writeNamespace(conn, id, revision, namespace);
  lockRevisionRow(conn, id, revision, tenant);
  const record = get(conn, id, revision, tenant);
  if (!record) throw new Error("KNOWLEDGE_NOT_FOUND");
  const updated = conn.execute(
    "UPDATE knowledge_revisions SET state=? WHERE id=? AND revision=? AND COALESCE(org_id,'')=? AND COALESCE(region,'')=? AND state=?",
    [state, id, revision, tenant.orgId, tenant.region, record.state]
  );
  if (updated !== 1) throw new Error("KNOWLEDGE_REVISION_STALE");
  event(conn, conn.anchorState, id, revision, state, details, tenant);
}
function supersedeActive(conn, id, exceptRevision, namespace) {
  const { orgId, region } = writeNamespace(conn, id, exceptRevision, namespace);
  const activeRevisions = conn.query(
    "SELECT revision FROM knowledge_revisions WHERE id=? AND state='ACTIVE' AND revision<>? AND COALESCE(org_id,'')=? AND COALESCE(region,'')=? ORDER BY revision",
    [id, exceptRevision, orgId, region]
  ).map((row) => Number(row.revision));
  for (const revision of activeRevisions) setState(conn, id, revision, "SUPERSEDED", { replacement: exceptRevision }, { orgId, region });
  conn.execute(
    "UPDATE knowledge_revalidation_requests SET state='DONE', closed_at=? WHERE knowledge_id=? AND state='OPEN' AND revision<? AND org_id=? AND region=?",
    [(/* @__PURE__ */ new Date()).toISOString(), id, exceptRevision, orgId, region]
  );
}
function feedbackInsert(conn, value) {
  const changes = conn.execute(
    "INSERT INTO knowledge_feedback(feedback_id,org_id,region,plugin_id,knowledge_id,revision,kind,run_id,correction_code,recorded_by,recorded_at) VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING",
    [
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
    ]
  );
  if (changes === 1) return { record: value, duplicate: false };
  const row = conn.query(
    "SELECT * FROM knowledge_feedback WHERE org_id=? AND region=? AND plugin_id=? AND knowledge_id=? AND revision=? AND kind=? AND COALESCE(run_id,'')=? AND recorded_by=?",
    [value.orgId, value.region, value.pluginId, value.knowledgeId, value.revision, value.kind, value.runId ?? "", value.recordedBy]
  )[0];
  if (!row) throw new Error("KNOWLEDGE_FEEDBACK_CONFLICT");
  return { record: decodeFeedback(row), duplicate: true };
}
function saveSnapshot(conn, id, body) {
  const json = canonical(body);
  const inserted = conn.execute("INSERT INTO knowledge_snapshots(id,body) VALUES(?,?) ON CONFLICT(id) DO NOTHING", [id, json]);
  if (inserted > 0) return;
  const row = conn.query("SELECT body FROM knowledge_snapshots WHERE id=?", [id])[0];
  if (!row) throw new Error("KNOWLEDGE_SNAPSHOT_UNWRITABLE");
  if (String(row.body) !== json) throw new Error("KNOWLEDGE_SNAPSHOT_IMMUTABLE");
}

// src/pg/store/validation.ts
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
function validationTaskInsert(conn, value) {
  const changes = conn.execute(
    `INSERT INTO knowledge_validation_tasks
     (task_id,idempotency_key,plugin_id,org_id,region,project_id,knowledge_id,revision,candidate_digest,validator_id,state,attempt,execution_epoch,next_attempt_at,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,0,?,?,?,?) ON CONFLICT DO NOTHING`,
    [
      value.taskId,
      value.idempotencyKey,
      value.pluginId,
      value.orgId,
      value.region,
      value.projectId ?? null,
      value.knowledgeId,
      value.revision,
      value.candidateDigest,
      value.validatorId,
      value.state,
      value.executionEpoch,
      value.nextAttemptAt,
      value.createdAt,
      value.updatedAt
    ]
  );
  return changes === 1;
}
function validationTask(conn, taskId) {
  const row = conn.query("SELECT * FROM knowledge_validation_tasks WHERE task_id=?", [taskId])[0];
  return row ? decodeValidationTask(row) : void 0;
}
function validationTaskByKey(conn, idempotencyKey) {
  const row = conn.query("SELECT * FROM knowledge_validation_tasks WHERE idempotency_key=?", [idempotencyKey])[0];
  return row ? decodeValidationTask(row) : void 0;
}
function validationTaskClaim(conn, executorId, now, leaseExpiresAt) {
  const row = conn.query(
    `UPDATE knowledge_validation_tasks
     SET state='LEASED',attempt=attempt+1,execution_epoch=execution_epoch+1,executor_id=?,lease_expires_at=?,updated_at=?
     WHERE task_id=(SELECT task_id FROM knowledge_validation_tasks
       WHERE (state IN ('QUEUED','RETRY') AND next_attempt_at<=?) OR (state='LEASED' AND lease_expires_at<=?)
       ORDER BY next_attempt_at,created_at,task_id LIMIT 1)
       AND ((state IN ('QUEUED','RETRY') AND next_attempt_at<=?) OR (state='LEASED' AND lease_expires_at<=?))
     RETURNING *`,
    [executorId, leaseExpiresAt, now, now, now, now, now]
  )[0];
  return row ? decodeValidationTask(row) : void 0;
}
function validationTaskUpdateLease(conn, taskId, executorId, epoch, leaseExpiresAt, updatedAt) {
  return conn.execute(
    "UPDATE knowledge_validation_tasks SET lease_expires_at=?,updated_at=? WHERE task_id=? AND state='LEASED' AND executor_id=? AND execution_epoch=?",
    [leaseExpiresAt, updatedAt, taskId, executorId, epoch]
  ) === 1;
}
function validationTaskComplete(conn, taskId, executorId, epoch, requestId, outcome, detail, updatedAt) {
  return conn.execute(
    "UPDATE knowledge_validation_tasks SET state='COMPLETED',request_id=?,outcome=?,detail=?,lease_expires_at=NULL,updated_at=? WHERE task_id=? AND state='LEASED' AND executor_id=? AND execution_epoch=?",
    [requestId, outcome, canonical(detail), updatedAt, taskId, executorId, epoch]
  ) === 1;
}
function validationTaskRetry(conn, taskId, executorId, epoch, nextAttemptAt, reason, dead, updatedAt) {
  return conn.execute(
    "UPDATE knowledge_validation_tasks SET state=?,reason=?,next_attempt_at=?,lease_expires_at=NULL,updated_at=? WHERE task_id=? AND state='LEASED' AND executor_id=? AND execution_epoch=?",
    [dead ? "DEAD" : "RETRY", reason, nextAttemptAt, updatedAt, taskId, executorId, epoch]
  ) === 1;
}
function validationTasks(conn, limit = 100) {
  return conn.query("SELECT * FROM knowledge_validation_tasks ORDER BY created_at LIMIT ?", [limit]).map(decodeValidationTask);
}
function validationOutcomeAppend(conn, value) {
  const changes = conn.execute(
    `INSERT INTO knowledge_validation_outcomes
     (idempotency_key,plugin_id,knowledge_id,revision,candidate_digest,kind,receipt_digest,reason,detail,recorded_at)
     VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT (idempotency_key) DO NOTHING`,
    [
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
    ]
  );
  return changes === 1;
}
function validationOutcomes(conn, knowledgeId, revision) {
  const rows = revision === void 0 ? conn.query("SELECT * FROM knowledge_validation_outcomes WHERE knowledge_id=? ORDER BY sequence", [knowledgeId]) : conn.query("SELECT * FROM knowledge_validation_outcomes WHERE knowledge_id=? AND revision=? ORDER BY sequence", [knowledgeId, revision]);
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

// src/pg/store/release.ts
import { randomUUID as randomUUID3 } from "node:crypto";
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
function releaseInsert(conn, record) {
  conn.execute(
    "INSERT INTO knowledge_releases(release_id,plugin_id,org_id,region,audience,entries,manifest_digest,eval_report_ref,approver,prev_release_id,state,stage,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,'CURRENT','STAGED',?)",
    [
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
    ]
  );
}
function releaseGet(conn, releaseId, includeWithdrawals = false) {
  const sql = includeWithdrawals ? `
    SELECT r.*, COALESCE((
      SELECT jsonb_agg(jsonb_build_object('knowledgeId', e.item->>'knowledgeId', 'revision', e.item->'revision') ORDER BY e.pos)
        FROM jsonb_array_elements(r.entries::jsonb) WITH ORDINALITY AS e(item, pos)
       WHERE EXISTS (
         SELECT 1 FROM knowledge_release_withdrawals w
          WHERE w.knowledge_id = e.item->>'knowledgeId' AND w.revision = (e.item->>'revision')::bigint
            AND w.org_id = r.org_id AND w.region = r.region
       )
    ), '[]'::jsonb)::text AS withdrawn_entries
    FROM knowledge_releases r WHERE r.release_id=?` : "SELECT * FROM knowledge_releases WHERE release_id=?";
  const row = conn.query(sql, [releaseId])[0];
  if (!row) return void 0;
  const release = decodeRelease(row);
  if (includeWithdrawals) release.withdrawnEntries = JSON.parse(String(row.withdrawn_entries));
  return release;
}
function releasesList(conn, tenant, pluginId, options = {}) {
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 50), 1), 200);
  const args = [tenant.orgId ?? "", tenant.region ?? "", pluginId];
  let where = "org_id=? AND region=? AND plugin_id=?";
  if (options.state) {
    where += " AND state=?";
    args.push(options.state);
  }
  if (options.after) {
    where += " AND (created_at < ? OR (created_at = ? AND release_id > ?))";
    args.push(options.after.createdAt, options.after.createdAt, options.after.releaseId);
  }
  const rows = conn.query(
    `SELECT * FROM knowledge_releases WHERE ${where} ORDER BY created_at DESC,release_id ASC LIMIT ?`,
    [...args, limit]
  );
  return rows.map((row) => decodeRelease(row));
}
function releasePointer(conn, pluginId, tenant) {
  const row = conn.query(
    `SELECT p.release_id AS release_id, p.version AS version, r.manifest_digest AS manifest_digest
     FROM knowledge_release_pointers p JOIN knowledge_releases r ON r.release_id=p.release_id
     WHERE p.plugin_id=? AND p.org_id=? AND p.region=?`,
    [pluginId, tenant.orgId ?? "", tenant.region ?? ""]
  )[0];
  if (!row) return void 0;
  return { releaseId: String(row.release_id), version: Number(row.version), manifestDigest: String(row.manifest_digest) };
}
function releasePointerSwitch(conn, pluginId, tenant, releaseId, manifestDigest, expectedVersion) {
  const now = (/* @__PURE__ */ new Date()).toISOString();
  if (expectedVersion === 0) {
    const inserted = conn.execute(
      "INSERT INTO knowledge_release_pointers(plugin_id,org_id,region,release_id,version,updated_at) VALUES(?,?,?,?,1,?) ON CONFLICT DO NOTHING",
      [pluginId, tenant.orgId ?? "", tenant.region ?? "", releaseId, now]
    );
    if (inserted !== 1) throw new Error("RELEASE_VERSION_STALE");
    return { releaseId, version: 1, manifestDigest };
  }
  const changes = conn.execute(
    "UPDATE knowledge_release_pointers SET release_id=?, version=version+1, updated_at=? WHERE plugin_id=? AND org_id=? AND region=? AND version=?",
    [releaseId, now, pluginId, tenant.orgId ?? "", tenant.region ?? "", expectedVersion]
  );
  if (changes !== 1) throw new Error("RELEASE_VERSION_STALE");
  return { releaseId, version: expectedVersion + 1, manifestDigest };
}
function releaseWithdraw(conn, releaseId, entries, reason, code = "OTHER") {
  conn.transaction(() => {
    const withdrawnAt = (/* @__PURE__ */ new Date()).toISOString();
    conn.execute("UPDATE knowledge_releases SET state='WITHDRAWN' WHERE release_id=? AND state='CURRENT'", [releaseId]);
    const row = conn.query("SELECT state,org_id,region,audience FROM knowledge_releases WHERE release_id=?", [releaseId])[0];
    if (!row || String(row.state) !== "WITHDRAWN") throw new Error("RELEASE_WITHDRAW_CONFLICT");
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
      conn.execute(
        "INSERT INTO knowledge_release_withdrawals(release_id,org_id,region,knowledge_id,revision,reason,code,withdrawn_at) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING",
        [releaseId, orgId, region, entry.knowledgeId, entry.revision, reason, code, withdrawnAt]
      );
      const maxRev = conn.query(
        "SELECT MAX(revision) AS rev FROM knowledge_revisions WHERE id=? AND COALESCE(org_id,'')=? AND COALESCE(region,'')=?",
        [entry.knowledgeId, orgId, region]
      )[0];
      const watermark = maxRev?.rev === null || maxRev?.rev === void 0 ? entry.revision : Number(maxRev.rev);
      conn.execute(
        "INSERT INTO knowledge_release_tombstones(tombstone_id,release_id,org_id,region,audience,knowledge_id,revision,watermark,recipients,in_flight_blocks,cache_invalidated,reason,code,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING",
        [
          randomUUID3(),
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
        ]
      );
    }
  });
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
    cacheInvalidated: row.cache_invalidated === true || Number(row.cache_invalidated) === 1,
    reason: String(row.reason),
    code: String(row.code),
    createdAt: String(row.created_at)
  };
}
function releaseTombstones(conn, releaseId) {
  return (releaseId === void 0 ? conn.query("SELECT * FROM knowledge_release_tombstones ORDER BY created_at DESC,tombstone_id", []) : conn.query("SELECT * FROM knowledge_release_tombstones WHERE release_id=? ORDER BY tombstone_id", [releaseId])).map(decodeReleaseTombstone);
}
function releaseWithdrawal(conn, knowledgeId, revision, tenant) {
  const sql = tenant === void 0 ? "SELECT release_id,reason,code FROM knowledge_release_withdrawals WHERE knowledge_id=? AND revision=? LIMIT 1" : "SELECT release_id,reason,code FROM knowledge_release_withdrawals WHERE knowledge_id=? AND revision=? AND org_id=? AND region=? LIMIT 1";
  const args = tenant === void 0 ? [knowledgeId, revision] : [knowledgeId, revision, tenant.orgId ?? "", tenant.region ?? ""];
  const row = conn.query(sql, args)[0];
  return row ? { releaseId: String(row.release_id), reason: String(row.reason), code: row.code === null ? "OTHER" : String(row.code) } : void 0;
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
function impactIndexInsert(conn, value) {
  const revisionTenant = value.orgId === void 0 || value.region === void 0 ? conn.query("SELECT org_id,region FROM knowledge_revisions WHERE id=? AND revision=? LIMIT 1", [value.knowledgeId, value.revision])[0] : void 0;
  const orgId = value.orgId ?? (revisionTenant?.org_id === null || revisionTenant?.org_id === void 0 ? "default" : String(revisionTenant.org_id));
  const region = value.region ?? (revisionTenant?.region === null || revisionTenant?.region === void 0 ? "default" : String(revisionTenant.region));
  const existing = conn.query(
    "SELECT * FROM knowledge_impact_index WHERE org_id=? AND knowledge_id=? AND revision=? AND change_kind=? LIMIT 1",
    [orgId, value.knowledgeId, value.revision, value.changeKind]
  )[0];
  if (existing) return { record: decodeImpactIndex(existing), duplicate: true };
  conn.execute(
    "INSERT INTO knowledge_impact_index(org_id,region,impact_id,knowledge_id,revision,change_kind,scope,affected_release_ids,status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
    [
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
    ]
  );
  return { record: { ...value, orgId, region }, duplicate: false };
}
function impactIndexList(conn, options = {}) {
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
  return conn.query(
    `SELECT * FROM knowledge_impact_index ${where} ORDER BY created_at DESC, impact_id DESC LIMIT ?`,
    [...args, options.limit ?? 100]
  ).map(decodeImpactIndex);
}

// src/read-facts/citation-facts.ts
function validationBinding(record) {
  return digest({
    orgId: record.orgId ?? "",
    region: record.region ?? "",
    pluginId: record.pluginId ?? "",
    projectId: record.projectId ?? "",
    knowledgeId: record.knowledgeId,
    revision: record.revision,
    candidateDigest: record.contentDigest
  });
}

// src/pg/store/citations.ts
function revisionTenantClause(alias, tenant) {
  return `AND EXISTS (SELECT 1 FROM knowledge_revisions kr WHERE kr.id=${alias}.knowledge_id AND kr.revision=${alias}.revision AND COALESCE(kr.org_id,'')=? AND COALESCE(kr.region,'')=?)`;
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
function recordCitation(conn, value, tenant = {}) {
  const changes = conn.execute(
    "INSERT INTO knowledge_citations(org_id,region,run_id,snapshot_digest,knowledge_id,revision,digest,cited_by,cited_at) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING",
    [
      normalizeTenantKey(tenant.orgId),
      normalizeTenantKey(tenant.region),
      value.runId,
      value.snapshotDigest,
      value.knowledgeId,
      value.revision,
      value.contentDigest,
      value.citedBy,
      value.citedAt
    ]
  );
  return changes ? "new" : "existing";
}
function citationsForRun(conn, runId, tenant = {}) {
  const clauses = ["run_id=?"];
  const args = [runId];
  if (tenant.orgId !== void 0) {
    clauses.push("org_id=?");
    args.push(normalizeTenantKey(tenant.orgId));
  }
  if (tenant.region !== void 0) {
    clauses.push("region=?");
    args.push(normalizeTenantKey(tenant.region));
  }
  return conn.query(`SELECT * FROM knowledge_citations WHERE ${clauses.join(" AND ")} ORDER BY knowledge_id,revision`, args).map((row) => ({
    runId: String(row.run_id),
    snapshotDigest: String(row.snapshot_digest),
    knowledgeId: String(row.knowledge_id),
    revision: Number(row.revision),
    contentDigest: String(row.digest),
    citedBy: String(row.cited_by),
    citedAt: String(row.cited_at)
  }));
}
function validation(conn, id, record, body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("KNOWLEDGE_VALIDATION_INVALID");
  const evidence = { recordedAt: (/* @__PURE__ */ new Date()).toISOString(), ...body, reviewBinding: validationBinding(record) };
  conn.execute(
    "INSERT INTO knowledge_validations(id,knowledge_id,revision,candidate_digest,body) VALUES(?,?,?,?,?)",
    [id, record.knowledgeId, record.revision, record.contentDigest, canonical(evidence)]
  );
}
function validationsFor(conn, knowledgeId, revision, namespace) {
  const tenantClause = namespace ? revisionTenantClause("v", namespace) : "";
  const tenantArgs = namespace ? [namespace.orgId, namespace.region] : [];
  return conn.query(`SELECT v.id, v.body, v.candidate_digest, r.applied_at
    FROM knowledge_validations v LEFT JOIN knowledge_receipts r ON r.receipt_digest=v.id
    AND r.knowledge_id=v.knowledge_id AND r.revision=v.revision
    WHERE v.knowledge_id=? AND v.revision=? ${tenantClause} ORDER BY v.id`, [
    knowledgeId,
    revision,
    ...tenantArgs
  ]).map((row) => {
    let body = {};
    try {
      body = JSON.parse(String(row.body));
    } catch {
      body = {};
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) body = {};
    const recordedAt = body.recordedAt ?? row.applied_at ?? body.finishedAt;
    const crossProcess = body.source === "cross-process" || row.applied_at != null;
    const binding = typeof body.reviewBinding === "string" ? body.reviewBinding : "";
    const consistent = (body.candidateDigest === void 0 || body.candidateDigest === row.candidate_digest) && (body.candidateId === void 0 || body.candidateId === knowledgeId) && (body.revision === void 0 || body.revision === revision) && (body.source === void 0 || body.source === "in-process" || body.source === "cross-process");
    const expiresAt = body.expiresAt ?? body.validUntil;
    return {
      ...recordedAt !== void 0 ? { recordedAt: String(recordedAt) } : {},
      ...expiresAt !== void 0 ? { expiresAt: String(expiresAt) } : {},
      id: String(row.id),
      digest: String(row.candidate_digest),
      binding: consistent ? binding : "",
      passed: body.passed === true && consistent,
      source: crossProcess ? "cross-process" : "in-process",
      receiptDigest: crossProcess ? String(row.id) : digest({ id: String(row.id), body }),
      ...typeof body.requestId === "string" ? { requestId: body.requestId } : {},
      ...typeof body.requestDigest === "string" ? { requestDigest: body.requestDigest } : {},
      ...typeof body.executorId === "string" ? { executorId: body.executorId } : {},
      ...typeof body.executionEpoch === "number" ? { executionEpoch: body.executionEpoch } : {},
      ...typeof body.revalidationRequestId === "string" ? { revalidationRequestId: body.revalidationRequestId } : {},
      ...typeof body.permissionId === "string" ? { permissionId: body.permissionId } : {},
      ...body.finishedAt !== void 0 ? { finishedAt: String(body.finishedAt) } : {},
      scope: String(body.validationScope ?? "")
    };
  });
}
function receiptsFor(conn, knowledgeId, revision, namespace) {
  const tenantClause = namespace ? revisionTenantClause("k", namespace) : "";
  const tenantArgs = namespace ? [namespace.orgId, namespace.region] : [];
  const rows = revision === void 0 ? conn.query(`SELECT * FROM knowledge_receipts k WHERE k.knowledge_id=? ${tenantClause} ORDER BY k.applied_at`, [knowledgeId, ...tenantArgs]) : conn.query(`SELECT * FROM knowledge_receipts k WHERE k.knowledge_id=? AND k.revision=? ${tenantClause} ORDER BY k.applied_at`, [knowledgeId, revision, ...tenantArgs]);
  return rows.map(decodeReceipt);
}
function validationRequest(conn, requestId) {
  const row = conn.query("SELECT * FROM knowledge_validation_requests WHERE request_id=?", [requestId])[0];
  return row ? decodeValidationRequest(row) : void 0;
}
function validationRequestInsert(conn, value) {
  conn.execute(
    "INSERT INTO knowledge_validation_requests(request_id,idempotency_key,plugin_id,org_id,region,project_id,knowledge_id,revision,candidate_digest,validator_id,validator_version,validator_digest,case_set_digest,execution_epoch,issued_at,body) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
    [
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
    ]
  );
}
function validationRequestByKey(conn, idempotencyKey) {
  const row = conn.query("SELECT * FROM knowledge_validation_requests WHERE idempotency_key=?", [idempotencyKey])[0];
  return row ? decodeValidationRequest(row) : void 0;
}
function receiptPermissionInsert(conn, value) {
  conn.execute(
    "INSERT INTO knowledge_receipt_permissions(permission_id,request_id,issued_to,execution_epoch,nonce,issued_at,expires_at) VALUES(?,?,?,?,?,?,?)",
    [value.permissionId, value.requestId, value.issuedTo, value.executionEpoch, value.nonce, value.issuedAt, value.expiresAt]
  );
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
    ...row.consumed_by !== null && row.consumed_by !== void 0 ? { consumedBy: String(row.consumed_by) } : {},
    ...row.consumed_at !== null && row.consumed_at !== void 0 ? { consumedAt: String(row.consumed_at) } : {}
  };
}
function receiptPermission(conn, permissionId) {
  const row = conn.query("SELECT * FROM knowledge_receipt_permissions WHERE permission_id=?", [permissionId])[0];
  return row ? decodeReceiptPermission(row) : void 0;
}
function receiptPermissionByRequest(conn, requestId, executionEpoch) {
  const row = conn.query("SELECT * FROM knowledge_receipt_permissions WHERE request_id=? AND execution_epoch=?", [requestId, executionEpoch])[0];
  return row ? decodeReceiptPermission(row) : void 0;
}
function consumeReceiptPermission(conn, permissionId, receiptDigestValue, at) {
  return conn.execute(
    "UPDATE knowledge_receipt_permissions SET consumed_by=?,consumed_at=? WHERE permission_id=? AND consumed_by IS NULL",
    [receiptDigestValue, at, permissionId]
  ) === 1;
}
function receiptByDigest(conn, receiptDigestValue) {
  const row = conn.query("SELECT * FROM knowledge_receipts WHERE receipt_digest=?", [receiptDigestValue])[0];
  return row ? decodeReceipt(row) : void 0;
}
function receiptByRequest(conn, requestId) {
  const row = conn.query("SELECT * FROM knowledge_receipts WHERE request_id=?", [requestId])[0];
  return row ? decodeReceipt(row) : void 0;
}
function recordReceipt(conn, value) {
  conn.execute(
    "INSERT INTO knowledge_receipts(receipt_digest,request_id,plugin_id,knowledge_id,revision,executor_id,outcome,validation_scope,detail,applied_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
    [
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
    ]
  );
}

// src/pg/store/corpus.ts
function escapeLike(value) {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}
function bodyPredicate(column, term) {
  if ([...term].length === 1) return { sql: `${column}_chars @> ARRAY[?]::text[]`, args: [term] };
  if ([...term].length === 2) return { sql: `${column}_bigrams @> ARRAY[?]::text[]`, args: [term] };
  return { sql: `${column} ILIKE ? ESCAPE '\\'`, args: [`%${escapeLike(term)}%`] };
}
function searchTerms(match) {
  const quoted = [...match.matchAll(/"([^"]*)"/g)].map((m) => m[1]).filter(Boolean);
  return quoted.length > 0 ? quoted : match.split(/\s+/).filter(Boolean);
}
function prefixClause(prefixes) {
  if (!prefixes?.length) return { clause: "", args: [] };
  return {
    clause: ` AND (${prefixes.map(() => "c.doc_path LIKE ? ESCAPE '\\'").join(" OR ")})`,
    args: prefixes.map((prefix) => `${escapeLike(prefix)}%`)
  };
}
var CHUNK_COLUMNS = "c.chunk_id, c.doc_path, c.doc_digest, c.line_start, c.line_end, c.heading, c.heading_path, c.body, c.locale, c.indexed_at";
function stripCount(row) {
  const { total_count: _totalCount, ...rest } = row;
  return rest;
}
function replaceDocChunks(conn, docPath, docDigest, chunks) {
  return conn.transaction(() => {
    conn.execute("DELETE FROM knowledge_chunks WHERE doc_path=?", [docPath]);
    const maxRow = conn.query("SELECT COALESCE(MAX(chunk_id),0) AS max FROM knowledge_chunks")[0];
    let chunkId = 1 + Number(maxRow ? maxRow.max : 0);
    const indexedAt = (/* @__PURE__ */ new Date()).toISOString();
    for (const chunk of chunks) {
      conn.execute(
        `INSERT INTO knowledge_chunks
         (chunk_id,doc_path,doc_digest,line_start,line_end,heading,heading_path,body,locale,indexed_at,body_bigrams,body_chars)
         VALUES(?,?,?,?,?,?,?,?,?,?,zh_bigrams(?),zh_chars(?))`,
        [
          chunkId,
          docPath,
          docDigest,
          chunk.lineStart,
          chunk.lineEnd,
          chunk.heading,
          chunk.headingPath.join(" / "),
          chunk.body,
          chunk.locale,
          indexedAt,
          chunk.body,
          chunk.body
        ]
      );
      chunkId++;
    }
    return { docPath, docDigest, chunks: chunks.length };
  });
}
function corpusDocState(conn, docPath) {
  const row = conn.query(
    "SELECT doc_digest, COUNT(*) AS chunks FROM knowledge_chunks WHERE doc_path=? GROUP BY doc_digest",
    [docPath]
  )[0];
  return row ? { docDigest: String(row.doc_digest), chunks: Number(row.chunks) } : void 0;
}
function searchChunksFts(conn, match, offset, limit, docPrefixes) {
  const terms = searchTerms(match);
  if (terms.length === 0) return { items: [], total: 0 };
  const args = [];
  const predicates = terms.map((term) => {
    const predicate = bodyPredicate("c.body", term);
    args.push(...predicate.args);
    return `(${predicate.sql})`;
  });
  const prefix = prefixClause(docPrefixes);
  const where = `WHERE ${predicates.join(" AND ")}${prefix.clause}`;
  const all = [...args, ...prefix.args];
  const rows = conn.query(
    `SELECT ${CHUNK_COLUMNS}, COUNT(*) OVER () AS total_count FROM knowledge_chunks c ${where}
     ORDER BY char_length(c.body), c.doc_path, c.line_start LIMIT ? OFFSET ?`,
    [...all, limit, offset]
  );
  const total = rows.length > 0 ? Number(rows[0].total_count) : Number(conn.query(`SELECT COUNT(*) AS total FROM knowledge_chunks c ${where}`, all)[0]?.total ?? 0);
  return { items: rows.map(stripCount), total };
}
function searchChunksLike(conn, terms, offset, limit, docPrefixes) {
  if (!terms.length) return { items: [], total: 0 };
  const clauses = terms.map(() => `lower(c.body) LIKE ? ESCAPE '\\'`);
  const args = terms.map((term) => `%${escapeLike(term)}%`);
  const prefix = prefixClause(docPrefixes);
  const where = `WHERE ${clauses.join(" AND ")}${prefix.clause}`;
  const all = [...args, ...prefix.args];
  const rows = conn.query(
    `SELECT ${CHUNK_COLUMNS}, COUNT(*) OVER () AS total_count FROM knowledge_chunks c ${where}
     ORDER BY c.doc_path, c.line_start LIMIT ? OFFSET ?`,
    [...all, limit, offset]
  );
  const total = rows.length > 0 ? Number(rows[0].total_count) : Number(conn.query(`SELECT COUNT(*) AS total FROM knowledge_chunks c ${where}`, all)[0]?.total ?? 0);
  return { items: rows.map(stripCount), total };
}
function pgvectorAvailable(conn) {
  return conn.query("SELECT 1 AS ok FROM pg_extension WHERE extname='vector'").length > 0;
}
function parseVector(json, dim, chunkId) {
  let parsed;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new Error(`KNOWLEDGE_EMBEDDING_VECTOR_CORRUPT:chunk=${chunkId}`);
  }
  if (!Array.isArray(parsed) || parsed.length !== dim || parsed.some((v) => typeof v !== "number" || !Number.isFinite(v)))
    throw new Error(`KNOWLEDGE_EMBEDDING_VECTOR_CORRUPT:chunk=${chunkId}`);
  return parsed;
}
function mapEmbeddingRow(row) {
  const dim = Number(row.dim);
  return {
    chunkId: Number(row.chunk_id),
    orgId: String(row.org_id ?? ""),
    region: String(row.region ?? ""),
    knowledgeId: String(row.knowledge_id ?? ""),
    revision: Number(row.revision ?? 0),
    modelId: String(row.model_id),
    dim,
    modelVersion: String(row.model_version),
    contentSha256: String(row.content_sha256),
    contextText: String(row.context_text ?? ""),
    vector: parseVector(String(row.vector_json), dim, Number(row.chunk_id))
  };
}
function loadChunkEmbeddings(conn, filters) {
  return conn.query(
    `SELECT chunk_id, org_id, region, knowledge_id, revision, model_id, dim, model_version,
              content_sha256, context_text, vector_json
       FROM knowledge_chunk_embeddings
       WHERE org_id=? AND region=? AND model_id=? AND model_version=? AND knowledge_id<>''
       ORDER BY chunk_id LIMIT ?`,
    [filters.orgId, filters.region, filters.modelId, filters.modelVersion, filters.candidateCap]
  ).map(mapEmbeddingRow);
}
function searchChunkEmbeddingsPgvector(conn, queryVector, filters) {
  return conn.query(
    `SELECT chunk_id, org_id, region, knowledge_id, revision, model_id, dim, model_version,
              content_sha256, context_text, vector_json
       FROM knowledge_chunk_embeddings
       WHERE org_id=? AND region=? AND model_id=? AND model_version=? AND knowledge_id<>'' AND vector IS NOT NULL
       ORDER BY vector <=> ?::vector LIMIT ?`,
    [filters.orgId, filters.region, filters.modelId, filters.modelVersion, `[${queryVector.join(",")}]`, filters.topK]
  ).map(mapEmbeddingRow);
}
function upsertChunkEmbeddings(conn, rows) {
  if (rows.length === 0) return { written: 0 };
  return conn.transaction(() => {
    let written = 0;
    for (const row of rows) {
      conn.execute(
        `INSERT INTO knowledge_chunk_embeddings
           (chunk_id, org_id, region, knowledge_id, revision, model_id, dim, model_version,
            content_sha256, context_text, vector_json, vector_real, embedded_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT (org_id, region, chunk_id, model_id, model_version) DO UPDATE SET
           knowledge_id=excluded.knowledge_id, revision=excluded.revision, dim=excluded.dim,
           content_sha256=excluded.content_sha256, context_text=excluded.context_text,
           vector_json=excluded.vector_json, vector_real=excluded.vector_real, embedded_at=excluded.embedded_at`,
        [
          row.chunkId,
          row.orgId,
          row.region,
          row.knowledgeId,
          row.revision,
          row.modelId,
          row.dim,
          row.modelVersion,
          row.contentSha256,
          row.contextText,
          JSON.stringify(row.vector),
          [...row.vector],
          (/* @__PURE__ */ new Date()).toISOString()
        ]
      );
      written += 1;
    }
    return { written };
  });
}
function upsertKnowledgeRecordEmbeddings(conn, rows) {
  if (rows.length === 0) return { written: 0 };
  return conn.transaction(() => {
    let written = 0;
    for (const row of rows) {
      const existing = conn.query(
        `SELECT chunk_id FROM knowledge_chunk_embeddings
         WHERE org_id=? AND region=? AND knowledge_id=? AND revision=? AND model_id=? AND model_version=?
         LIMIT 1`,
        [row.orgId, row.region, row.knowledgeId, row.revision, row.modelId, row.modelVersion]
      )[0];
      let chunkId;
      if (existing !== void 0) {
        chunkId = Number(existing.chunk_id);
      } else {
        const maxRow = conn.query("SELECT COALESCE(MAX(chunk_id),0) AS max FROM knowledge_chunk_embeddings")[0];
        chunkId = 1 + Number(maxRow ? maxRow.max : 0);
      }
      conn.execute(
        `INSERT INTO knowledge_chunk_embeddings
           (chunk_id, org_id, region, knowledge_id, revision, model_id, dim, model_version,
            content_sha256, context_text, vector_json, vector_real, embedded_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT (org_id, region, chunk_id, model_id, model_version) DO UPDATE SET
           knowledge_id=excluded.knowledge_id, revision=excluded.revision, dim=excluded.dim,
           content_sha256=excluded.content_sha256, context_text=excluded.context_text,
           vector_json=excluded.vector_json, vector_real=excluded.vector_real, embedded_at=excluded.embedded_at`,
        [
          chunkId,
          row.orgId,
          row.region,
          row.knowledgeId,
          row.revision,
          row.modelId,
          row.dim,
          row.modelVersion,
          row.contentSha256,
          row.text,
          JSON.stringify(row.vector),
          [...row.vector],
          (/* @__PURE__ */ new Date()).toISOString()
        ]
      );
      written += 1;
    }
    return { written };
  });
}
function docChunksForEmbedding(conn, docPath) {
  return conn.query("SELECT chunk_id, body, context_text FROM knowledge_chunks WHERE doc_path=? ORDER BY chunk_id", [docPath]).map((row) => {
    const body = String(row.body ?? "");
    const contextText = row.context_text === null || row.context_text === void 0 ? null : String(row.context_text);
    return { chunkId: Number(row.chunk_id), body, contextText, embeddingText: contextText !== null && contextText !== "" ? contextText : body };
  });
}

// src/pg/store/events.ts
function recentEvents(conn, id, offset, limit, namespace) {
  const tenant = namespace ? normalizeNamespace(namespace) : void 0;
  const rows = tenant ? conn.query("SELECT * FROM knowledge_events WHERE id=? AND org_id=? AND region=? ORDER BY sequence DESC LIMIT ? OFFSET ?", [id, tenant.orgId, tenant.region, limit, offset]) : conn.query("SELECT * FROM knowledge_events WHERE id=? ORDER BY sequence DESC LIMIT ? OFFSET ?", [id, limit, offset]);
  return rows.map((row) => ({
    sequence: Number(row.sequence),
    id: String(row.id),
    revision: Number(row.revision),
    operation: String(row.operation),
    details: JSON.parse(String(row.details)),
    createdAt: String(row.created_at)
  }));
}
function feedbackCounts(conn, knowledgeId, revision, namespace) {
  const counts = { RETRIEVED: 0, USED: 0, VALIDATED: 0, CORRECTED: 0 };
  const tenant = namespace ? feedbackTenantKey(namespace) : void 0;
  const tenantClause = tenant ? " AND org_id=? AND region=?" : "";
  const args = tenant ? [knowledgeId, revision, tenant.orgId, tenant.region] : [knowledgeId, revision];
  for (const row of conn.query(`SELECT kind, COUNT(*) AS total FROM knowledge_feedback WHERE knowledge_id=? AND revision=?${tenantClause} GROUP BY kind`, args)) {
    const kind = String(row.kind);
    if (kind in counts) counts[kind] = Number(row.total);
  }
  return counts;
}

// src/pg/store/flags.ts
function flags(conn, key) {
  const row = conn.query("SELECT * FROM knowledge_runtime_flags WHERE key=?", [key])[0];
  return row ? {
    value: String(row.value),
    ...row.code !== null ? { code: String(row.code) } : {},
    updatedBy: String(row.updated_by),
    updatedAt: String(row.updated_at)
  } : void 0;
}
function flagSet(conn, key, value, actor, at, code) {
  conn.execute(
    "INSERT INTO knowledge_runtime_flags(key,value,code,updated_by,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,code=excluded.code,updated_by=excluded.updated_by,updated_at=excluded.updated_at",
    [key, value, code ?? null, actor, at]
  );
  conn.execute(
    "INSERT INTO knowledge_runtime_flag_events(sequence,key,value,code,actor,created_at) VALUES((SELECT COALESCE(MAX(sequence),0)+1 FROM knowledge_runtime_flag_events),?,?,?,?,?)",
    [key, value, code ?? null, actor, at]
  );
}
function flagEvents(conn, key, limit = 50) {
  return conn.query("SELECT * FROM knowledge_runtime_flag_events WHERE key=? ORDER BY sequence DESC LIMIT ?", [key, limit]).map((row) => ({
    value: String(row.value),
    ...row.code !== null ? { code: String(row.code) } : {},
    actor: String(row.actor),
    createdAt: String(row.created_at)
  }));
}

// src/pg/store/misc.ts
import { createHash as createHash5 } from "node:crypto";
function nextBindingEpoch(conn, releaseVersion) {
  let max = 0;
  for (const row of conn.query("SELECT body FROM knowledge_snapshots WHERE id LIKE 'binding:%'")) {
    let parsed;
    try {
      parsed = JSON.parse(String(row.body));
    } catch {
      continue;
    }
    if (parsed?.bindingEpoch === void 0 || parsed?.bindingEpoch === null) continue;
    const epochValue = Number(parsed.bindingEpoch);
    if (!Number.isSafeInteger(epochValue)) continue;
    max = Math.max(max, epochValue);
  }
  const epoch = Math.max(max + 1, releaseVersion * 1e5 + 1);
  if (!Number.isSafeInteger(epoch)) throw new Error("KNOWLEDGE_BIND_REQUEST_INVALID");
  return epoch;
}
function revalidationOpenTargets(conn, keys) {
  const open = /* @__PURE__ */ new Set();
  for (const key of keys) {
    const row = conn.query(
      "SELECT 1 AS open FROM knowledge_revalidation_requests WHERE knowledge_id=? AND revision=? AND state='OPEN' LIMIT 1",
      [key.knowledgeId, key.revision]
    )[0];
    if (row) open.add(`${key.knowledgeId}@${key.revision}`);
  }
  return open;
}
function revalidationInsert(conn, value) {
  const keys = [value.knowledgeId, value.revision, value.orgId, value.region];
  conn.query("SELECT id FROM knowledge_revisions WHERE id=? AND revision=? AND COALESCE(org_id,'')=? AND COALESCE(region,'')=? FOR UPDATE", keys);
  const existing = conn.query(
    "SELECT * FROM knowledge_revalidation_requests WHERE knowledge_id=? AND revision=? AND org_id=? AND region=? AND state='OPEN'",
    keys
  )[0];
  if (existing) return { record: decodeRevalidation(existing), duplicate: true };
  conn.execute(
    "INSERT INTO knowledge_revalidation_requests(request_id,org_id,region,plugin_id,knowledge_id,revision,reason_code,note,requested_by,state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
    [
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
    ]
  );
  return { record: value, duplicate: false };
}
function revalidationList(conn, knowledgeId, state, limit = 100) {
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
  return conn.query(`SELECT * FROM knowledge_revalidation_requests ${where} ORDER BY created_at DESC, request_id DESC LIMIT ?`, [...args, limit]).map((row) => decodeRevalidation(row));
}
function revalidationClose(conn, requestId, at) {
  const changed = conn.execute(
    "UPDATE knowledge_revalidation_requests SET state='DONE', closed_at=? WHERE request_id=? AND state='OPEN'",
    [at, requestId]
  );
  if (changed !== 1) throw new Error("KNOWLEDGE_REVALIDATION_NOT_OPEN");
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
function releaseSetStage(conn, releaseId, from, to) {
  return conn.execute("UPDATE knowledge_releases SET stage=? WHERE release_id=? AND stage=?", [to, releaseId, from]) === 1;
}
function path(conn) {
  const row = conn.query("SELECT COALESCE(host(inet_server_addr()),'local') AS host, inet_server_port() AS port, current_database() AS db")[0];
  if (!row) return "postgresql://";
  return `postgresql://${String(row.host)}:${String(row.port)}/${String(row.db)}`;
}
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
  return createHash5("sha256").update(document).digest("hex");
}
function consumption(conn) {
  return {
    lifecyclePut(record) {
      conn.execute(
        `INSERT INTO revision_lifecycles(knowledge_id,revision,lifecycle,activation,decided_by,decision_ref,decided_at)
         VALUES(?,?,?,?,?,?,?)
         ON CONFLICT(knowledge_id,revision) DO UPDATE SET
           lifecycle=excluded.lifecycle,activation=excluded.activation,
           decided_by=excluded.decided_by,decision_ref=excluded.decision_ref,decided_at=excluded.decided_at`,
        [
          record.knowledgeId,
          record.revision,
          record.lifecycle,
          record.activation === null ? null : canonical(record.activation),
          record.decidedBy,
          record.decisionRef,
          record.decidedAt
        ]
      );
    },
    lifecycleGet(knowledgeId, revision) {
      const row = conn.query("SELECT * FROM revision_lifecycles WHERE knowledge_id=? AND revision=?", [knowledgeId, revision])[0];
      return row === void 0 ? void 0 : toLifecycleRecord(row);
    },
    licenseInsert(knowledgeId, license, createdAt) {
      const document = canonical(license);
      const licenseId = licenseIdOf(document);
      const present = conn.query("SELECT 1 AS present FROM consumption_licenses WHERE license_id=?", [licenseId])[0];
      if (present !== void 0) return { licenseId, inserted: false };
      conn.execute(
        `INSERT INTO consumption_licenses(license_id,knowledge_id,revision,subject,role,purpose,region,project_id,not_before,not_after,document,created_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
        [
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
        ]
      );
      return { licenseId, inserted: true };
    },
    licenseList(knowledgeId, revision) {
      return conn.query("SELECT * FROM consumption_licenses WHERE knowledge_id=? AND revision=? ORDER BY created_at, license_id", [
        knowledgeId,
        revision
      ]).map(toLicenseRecord);
    }
  };
}

// src/pg/store/search.ts
var TAG_FACETS2 = ["scenarios", "edc", "topics"];
function decode2(row) {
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
function escapeLike2(value) {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}
function tenantVisibility(alias, hasOrg, hasRegion) {
  const parts = [];
  if (hasOrg) parts.push(`COALESCE(${alias}.org_id,'')=?`);
  if (hasRegion) parts.push(`COALESCE(${alias}.region,'')=?`);
  if (parts.length === 0) return "";
  const seed = ` OR (${alias}.scope='plugin' AND ${alias}.org_id IS NULL AND ${alias}.region IS NULL AND EXISTS (SELECT 1 FROM knowledge_seed_states s WHERE s.plugin_id=${alias}.plugin_id AND s.knowledge_id=${alias}.id))`;
  return ` AND ((${parts.join(" AND ")})${seed})`;
}
function bodyPredicate2(column, term) {
  if ([...term].length === 1) return { sql: `${column}_chars @> ARRAY[?]::text[]`, args: [term] };
  if ([...term].length === 2) return { sql: `${column}_bigrams @> ARRAY[?]::text[]`, args: [term] };
  return { sql: `${column} ILIKE ? ESCAPE '\\'`, args: [`%${escapeLike2(term)}%`] };
}
function searchTerms2(match) {
  const quoted = [...match.matchAll(/"([^"]*)"/g)].map((m) => m[1]).filter(Boolean);
  return quoted.length > 0 ? quoted : match.split(/\s+/).filter(Boolean);
}
function ftsEnabled(_conn) {
  return true;
}
function chunksFtsEnabled(_conn) {
  return true;
}
function profileForRetrieval(conn, projectId, asOf) {
  identifier(projectId);
  if (asOf !== void 0) {
    if (!Number.isFinite(Date.parse(asOf))) throw new Error("KNOWLEDGE_BIND_STALE");
    const historical = conn.query(`SELECT p.revision, p.document,
      MAX(p.revision) OVER () AS latest,
      EXISTS(SELECT 1 FROM profile_audit a WHERE a.project_id=p.project_id AND a.revision=p.revision
        AND a.action='confirm' AND a.created_at<=?) AS confirmed
      FROM project_profiles p WHERE p.project_id=? AND p.created_at<=?
      ORDER BY confirmed DESC, p.revision DESC LIMIT 1`, [asOf, projectId, asOf])[0];
    if (!historical) return void 0;
    return {
      profile: parseProjectProfile(JSON.parse(String(historical.document))),
      revision: Number(historical.revision),
      status: historical.confirmed === true ? "confirmed" : "draft",
      ...Number(historical.latest) > Number(historical.revision) ? { pendingRevision: Number(historical.latest) } : {}
    };
  }
  const maxRow = conn.query("SELECT COALESCE(MAX(revision),0) AS max_revision FROM project_profiles WHERE project_id=?", [projectId])[0];
  const latest2 = maxRow ? Number(maxRow.max_revision) : 0;
  if (latest2 === 0) return void 0;
  const confirmedRow = conn.query(
    "SELECT revision FROM project_profiles WHERE project_id=? AND status='confirmed' ORDER BY revision DESC LIMIT 1",
    [projectId]
  )[0];
  const confirmedRevision = confirmedRow ? Number(confirmedRow.revision) : 0;
  const chosenRevision = confirmedRevision > 0 ? confirmedRevision : latest2;
  const row = conn.query("SELECT document,status FROM project_profiles WHERE project_id=? AND revision=?", [
    projectId,
    chosenRevision
  ])[0];
  if (!row)
    throw Object.assign(new Error(`\u6863\u6848\u4FEE\u8BA2\u4E0D\u5B58\u5728: ${projectId}@${chosenRevision}`), { code: "PROFILE_REVISION_NOT_FOUND" });
  let document;
  try {
    document = JSON.parse(String(row.document));
  } catch {
    throw Object.assign(new Error(`\u6863\u6848\u4FEE\u8BA2 ${projectId}@${chosenRevision} \u6587\u6863\u4E0D\u53EF\u89E3\u6790`), { code: "PROFILE_DOCUMENT_CORRUPT" });
  }
  return {
    profile: parseProjectProfile(document),
    revision: chosenRevision,
    status: row.status === "confirmed" ? "confirmed" : "draft",
    ...chosenRevision < latest2 ? { pendingRevision: latest2 } : {}
  };
}
function scoped(conn, pluginId, projectId, tenant) {
  const orgClause = tenantVisibility("r", tenant?.orgId !== void 0, tenant?.region !== void 0);
  const args = [pluginId, pluginId, projectId ?? ""];
  if (tenant?.orgId !== void 0) args.push(tenant.orgId);
  if (tenant?.region !== void 0) args.push(tenant.region);
  return conn.query(
    `SELECT r.* FROM knowledge_revisions r WHERE (r.scope='shared' OR
      (r.plugin_id=? AND r.scope='plugin') OR (r.plugin_id=? AND r.project_id=? AND r.scope='project'))
      ${orgClause} ORDER BY r.id,r.revision DESC`,
    args
  ).map(decode2);
}
function ftsPage(conn, match, states, pluginId, projectId, facets, offset, limit, tenant, probes) {
  const terms = searchTerms2(match);
  const stateList = [...new Set(states)];
  const probeList = probes !== void 0 && probes.length > 0 ? [...probes] : [];
  if (probeList.length > 0) {
    const seenProbeIds = /* @__PURE__ */ new Set();
    for (const probe of probeList) {
      if (seenProbeIds.has(probe.id)) throw new Error("KNOWLEDGE_PROBE_DUP_ID");
      seenProbeIds.add(probe.id);
    }
  }
  if (terms.length === 0 || stateList.length === 0)
    return {
      items: [],
      total: 0,
      refs: [],
      ...probeList.length > 0 ? { rankData: { probeRanks: probeList.map((probe) => ({ id: probe.id, revision: probe.revision, rank: null })), windowRefs: [] } } : {}
    };
  const args = [];
  const predicates = terms.map((term) => {
    const predicate = bodyPredicate2("r.body", term);
    args.push(...predicate.args);
    return `(${predicate.sql})`;
  });
  args.push(...stateList, pluginId, pluginId, projectId ?? "");
  const tenantClause = tenantVisibility("r", tenant?.orgId !== void 0, tenant?.region !== void 0);
  if (tenant?.orgId !== void 0) args.push(tenant.orgId);
  if (tenant?.region !== void 0) args.push(tenant.region);
  const statePlaceholders = stateList.map(() => "?").join(",");
  const facetClauses = [];
  for (const facet of TAG_FACETS2) {
    const values = facets[facet];
    if (!values?.length) continue;
    const inList = values.map(() => "?").join(",");
    facetClauses.push(
      `AND (NOT EXISTS(SELECT 1 FROM knowledge_tags t WHERE t.id=r.id AND t.revision=r.revision AND t.facet='${facet}' AND t.org_id=COALESCE(r.org_id,'default') AND t.region=COALESCE(r.region,'default'))
        OR EXISTS(SELECT 1 FROM knowledge_tags t WHERE t.id=r.id AND t.revision=r.revision AND t.facet='${facet}' AND t.org_id=COALESCE(r.org_id,'default') AND t.region=COALESCE(r.region,'default') AND t.value IN (${inList})))`
    );
    args.push(...values);
  }
  const refRows = conn.query(
    `WITH matched AS (
      SELECT r.id AS id, r.revision AS revision, r.org_id AS org_id, r.region AS region
      FROM knowledge_revisions r
      WHERE ${predicates.join(" AND ")} AND r.state IN (${statePlaceholders}) AND (
        r.scope='shared' OR (r.plugin_id=? AND r.scope='plugin')
        OR (r.plugin_id=? AND r.project_id=? AND r.scope='project'))${tenantClause}
      ${facetClauses.join("\n")}
    ),
    newest AS (SELECT id, MAX(revision) AS revision FROM matched GROUP BY id)
    SELECT r.id AS id, r.revision AS revision, r.digest AS digest, r.state AS state, r.org_id AS org_id, r.region AS region
    FROM matched x JOIN newest n ON x.id=n.id AND x.revision=n.revision
    JOIN knowledge_revisions r ON r.id=x.id AND r.revision=n.revision
      AND r.org_id IS NOT DISTINCT FROM x.org_id AND r.region IS NOT DISTINCT FROM x.region
    ORDER BY CASE r.scope WHEN 'project' THEN 0 WHEN 'plugin' THEN 1 ELSE 2 END, char_length(r.body), r.id`,
    args
  );
  const refs = refRows.map((row) => ({
    id: String(row.id),
    revision: Number(row.revision),
    digest: String(row.digest),
    state: String(row.state),
    tenant: `${row.org_id ?? ""}\0${row.region ?? ""}\0`
  }));
  const page = refs.slice(offset, offset + limit);
  let items = [];
  if (page.length > 0) {
    const placeholders = page.map(() => "(?,?)").join(",");
    const bodyArgs = page.flatMap((ref) => [ref.id, ref.revision]);
    const bodyTenantClause = tenantVisibility("kr", tenant?.orgId !== void 0, tenant?.region !== void 0);
    if (tenant?.orgId !== void 0) bodyArgs.push(tenant.orgId);
    if (tenant?.region !== void 0) bodyArgs.push(tenant.region);
    const bodyRows = conn.query(
      `SELECT * FROM knowledge_revisions kr WHERE (kr.id, kr.revision) IN (${placeholders})${bodyTenantClause}`,
      bodyArgs
    );
    const byRef = new Map(
      bodyRows.map((row) => [`${row.org_id ?? ""}\0${row.region ?? ""}\0${String(row.id)}:${Number(row.revision)}`, decode2(row)])
    );
    items = page.map((ref) => byRef.get(`${ref.tenant}${ref.id}:${ref.revision}`)).filter((record) => record !== void 0);
  }
  let rankData;
  if (probeList.length > 0) {
    const rankByKey = /* @__PURE__ */ new Map();
    refs.forEach((ref, index) => rankByKey.set(`${ref.id}\0${ref.revision}`, index));
    const start = Math.max(0, offset - probeList.length);
    rankData = {
      probeRanks: probeList.map((probe) => ({
        id: probe.id,
        revision: probe.revision,
        rank: rankByKey.get(`${probe.id}\0${probe.revision}`) ?? null
      })),
      windowRefs: refs.slice(start, Math.min(refs.length, offset + limit)).map(({ id, revision, digest: digest2, state }) => ({ id, revision, digest: digest2, state }))
    };
  }
  return {
    items,
    total: refs.length,
    refs: refs.map(({ id, revision, digest: digest2, state }) => ({ id, revision, digest: digest2, state })),
    ...rankData !== void 0 ? { rankData } : {}
  };
}
function recordsForEmbeddingRefs(conn, refs, options) {
  const stateList = [...new Set(options.states)];
  if (refs.length === 0 || stateList.length === 0) return [];
  const args = [];
  const tupleClauses = refs.map((ref) => {
    args.push(ref.knowledgeId, ref.revision, ref.orgId, ref.region);
    return "(r.id=? AND r.revision=? AND r.org_id IS NOT DISTINCT FROM ? AND r.region IS NOT DISTINCT FROM ?)";
  });
  args.push(...stateList, options.pluginId, options.pluginId, options.projectId ?? "");
  if (options.orgId !== void 0) args.push(options.orgId);
  if (options.region !== void 0) args.push(options.region);
  const tenantClause = tenantVisibility("r", options.orgId !== void 0, options.region !== void 0);
  const statePlaceholders = stateList.map(() => "?").join(",");
  const rows = conn.query(
    `SELECT r.* FROM knowledge_revisions r WHERE (${tupleClauses.join(" OR ")})
     AND r.state IN (${statePlaceholders}) AND (r.scope='shared' OR (r.plugin_id=? AND r.scope='plugin')
     OR (r.plugin_id=? AND r.project_id=? AND r.scope='project'))${tenantClause}`,
    args
  );
  const byKey = /* @__PURE__ */ new Map();
  for (const row of rows) {
    const record = decode2(row);
    byKey.set(`${record.knowledgeId}@${record.revision}`, record);
  }
  return refs.map((ref) => byKey.get(`${ref.knowledgeId}@${ref.revision}`)).filter((record) => record !== void 0);
}

// src/pg/store/live-search.ts
var LIVE_FTS_EXCLUSION_CAP = 200;
function liveFtsPage(conn, match, states, pluginId, projectId, facets, offset, limit, tenant, probes) {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1)
    throw new Error("KNOWLEDGE_PAGE_INVALID");
  const terms = searchTerms2(match);
  const stateList = [...new Set(states)];
  const probeList = probes && probes.length > 0 ? [...probes] : [];
  if (probeList.length > 0) {
    const seenProbeIds = /* @__PURE__ */ new Set();
    for (const probe of probeList) {
      if (seenProbeIds.has(probe.id)) throw new Error("KNOWLEDGE_PROBE_DUP_ID");
      seenProbeIds.add(probe.id);
    }
  }
  if (terms.length === 0 || stateList.length === 0)
    return {
      items: [],
      total: 0,
      refs: [],
      excluded: [],
      excludedTruncated: false,
      ...probeList.length > 0 ? { rankData: { probeRanks: probeList.map((probe) => ({ id: probe.id, revision: probe.revision, rank: null })), windowRefs: [] } } : {}
    };
  const orgId = tenant.orgId ?? "";
  const region = tenant.region ?? "";
  const args = [];
  const predicates = terms.map((term) => {
    const predicate = bodyPredicate2("r.body", term);
    args.push(...predicate.args);
    return `(${predicate.sql})`;
  });
  args.push(...stateList, pluginId, pluginId, projectId ?? "");
  args.push(orgId, region);
  const statePlaceholders = stateList.map(() => "?").join(",");
  const facetClauses = [];
  for (const facet of TAG_FACETS2) {
    const values = facets[facet];
    if (!values?.length) continue;
    const inList = values.map(() => "?").join(",");
    facetClauses.push(
      `AND (NOT EXISTS(SELECT 1 FROM knowledge_tags t WHERE t.id=r.id AND t.revision=r.revision AND t.facet='${facet}' AND t.org_id=COALESCE(r.org_id,'default') AND t.region=COALESCE(r.region,'default'))
        OR EXISTS(SELECT 1 FROM knowledge_tags t WHERE t.id=r.id AND t.revision=r.revision AND t.facet='${facet}' AND t.org_id=COALESCE(r.org_id,'default') AND t.region=COALESCE(r.region,'default') AND t.value IN (${inList})))`
    );
    args.push(...values);
  }
  args.push(orgId, region);
  args.push(orgId, region);
  args.push(limit, offset, LIVE_FTS_EXCLUSION_CAP + 1);
  const rankWindowStart = Math.max(0, offset - probeList.length);
  if (probeList.length > 0) {
    args.push(rankWindowStart, offset + limit);
    for (const probe of probeList) args.push(probe.id, probe.revision);
  }
  const rankCte = probeList.length > 0 ? `,
    ranked AS (
      SELECT v.*, ROW_NUMBER() OVER (ORDER BY CASE v.scope WHEN 'project' THEN 0 WHEN 'plugin' THEN 1 ELSE 2 END, char_length(v.body), v.id) AS abs_rank
      FROM valid v
    )` : "";
  const rankTail = probeList.length > 0 ? ", NULL::bigint AS abs_rank" : "";
  const rankProbeBranches = probeList.length > 0 ? `
    UNION ALL
    SELECT 'window' AS kind, w.id AS id, w.revision AS revision, w.digest AS digest, w.state AS state,
      NULL::text AS created_at, NULL::text AS body, NULL::text AS scope, NULL::text AS plugin_id,
      NULL::text AS project_id, NULL::text AS org_id, NULL::text AS region, NULL::text AS live_exclusion,
      NULL::bigint AS total, w.abs_rank AS abs_rank
    FROM (
      SELECT id, revision, digest, state, abs_rank FROM ranked
      WHERE abs_rank > ? AND abs_rank <= ? ORDER BY abs_rank
    ) w
    UNION ALL
    SELECT 'probe' AS kind, p.id AS id, p.revision AS revision, NULL::text AS digest,
      NULL::text AS state, NULL::text AS created_at, NULL::text AS body, NULL::text AS scope,
      NULL::text AS plugin_id, NULL::text AS project_id, NULL::text AS org_id, NULL::text AS region,
      NULL::text AS live_exclusion, NULL::bigint AS total, rk.abs_rank AS abs_rank
    FROM (VALUES ${probeList.map(() => "(?, CAST(? AS bigint))").join(",")}) AS p(id, revision)
    LEFT JOIN ranked rk ON rk.id=p.id AND rk.revision=p.revision` : "";
  const rows = conn.query(
    `WITH matched AS (
      SELECT r.id AS id, r.revision AS revision, r.org_id AS org_id, r.region AS region
      FROM knowledge_revisions r
      WHERE ${predicates.join(" AND ")} AND r.state IN (${statePlaceholders}) AND (
        r.scope='shared' OR (r.plugin_id=? AND r.scope='plugin')
        OR (r.plugin_id=? AND r.project_id=? AND r.scope='project'))
        AND COALESCE(r.org_id,'')=? AND COALESCE(r.region,'')=?
      ${facetClauses.join("\n")}
    ),
    newest AS (SELECT id, MAX(revision) AS revision FROM matched GROUP BY id),
    hits AS (
      SELECT r.id AS id, r.revision AS revision, r.digest AS digest, r.state AS state,
        r.created_at AS created_at, r.body AS body, r.scope AS scope, r.plugin_id AS plugin_id,
        r.project_id AS project_id, r.org_id AS org_id, r.region AS region
      FROM matched x JOIN newest n ON x.id=n.id AND x.revision=n.revision
      JOIN knowledge_revisions r ON r.id=x.id AND r.revision=n.revision
        AND r.org_id IS NOT DISTINCT FROM x.org_id AND r.region IS NOT DISTINCT FROM x.region
    ),
    latest AS (
      SELECT k.id AS id, k.revision AS revision, k.state AS state FROM (
        SELECT k2.id AS id, k2.revision AS revision, k2.state AS state,
          ROW_NUMBER() OVER (PARTITION BY k2.id ORDER BY k2.revision DESC) AS rn
        FROM knowledge_revisions k2
        WHERE COALESCE(k2.org_id,'')=? AND COALESCE(k2.region,'')=?
          AND k2.id IN (SELECT h.id FROM hits h)
      ) k WHERE k.rn=1
    ),
    classified AS (
      SELECT h.id AS id, h.revision AS revision, h.digest AS digest, h.state AS state,
        h.created_at AS created_at, h.body AS body, h.scope AS scope, h.plugin_id AS plugin_id,
        h.project_id AS project_id, h.org_id AS org_id, h.region AS region,
        CASE
          WHEN h.state IN ('REVOKED','CONFLICT','SUPERSEDED') THEN h.state
          WHEN lt.state IN ('REVOKED','CONFLICT') THEN lt.state
          WHEN lt.state='ACTIVE' AND lt.revision > h.revision THEN 'SUPERSEDED'
          WHEN EXISTS (SELECT 1 FROM knowledge_release_withdrawals w
                       WHERE w.knowledge_id=h.id AND w.revision=h.revision
                         AND w.org_id=? AND w.region=?) THEN 'WITHDRAWN'
          ELSE NULL
        END AS live_exclusion
      FROM hits h JOIN latest lt ON lt.id=h.id
    ),
    valid AS (SELECT * FROM classified WHERE live_exclusion IS NULL)${rankCte},
    page AS (
      SELECT id, revision, digest, state, created_at, body, scope, plugin_id, project_id, org_id, region
      FROM valid
      ORDER BY CASE scope WHEN 'project' THEN 0 WHEN 'plugin' THEN 1 ELSE 2 END, char_length(body), id
      LIMIT ? OFFSET ?
    ),
    excluded AS (
      SELECT id, revision, live_exclusion FROM classified WHERE live_exclusion IS NOT NULL
      ORDER BY CASE scope WHEN 'project' THEN 0 WHEN 'plugin' THEN 1 ELSE 2 END, char_length(body), id
      LIMIT ?
    )
    SELECT 'meta' AS kind, NULL::text AS id, NULL::bigint AS revision, NULL::text AS digest,
      NULL::text AS state, NULL::text AS created_at, NULL::text AS body, NULL::text AS scope,
      NULL::text AS plugin_id, NULL::text AS project_id, NULL::text AS org_id, NULL::text AS region,
      NULL::text AS live_exclusion, (SELECT COUNT(*) AS total FROM valid) AS total${rankTail}
    UNION ALL
    SELECT 'excluded' AS kind, e.id AS id, e.revision AS revision, NULL::text AS digest,
      NULL::text AS state, NULL::text AS created_at, NULL::text AS body, NULL::text AS scope,
      NULL::text AS plugin_id, NULL::text AS project_id, NULL::text AS org_id, NULL::text AS region,
      e.live_exclusion AS live_exclusion, NULL::bigint AS total${rankTail}
    FROM excluded e${rankProbeBranches}
    UNION ALL
    SELECT 'page' AS kind, p.id AS id, p.revision AS revision, p.digest AS digest,
      p.state AS state, p.created_at AS created_at, p.body AS body, p.scope AS scope,
      p.plugin_id AS plugin_id, p.project_id AS project_id, p.org_id AS org_id, p.region AS region,
      NULL::text AS live_exclusion, NULL::bigint AS total${rankTail}
    FROM page p`,
    args
  );
  let total = 0;
  const excluded = [];
  const items = [];
  const refs = [];
  const windowRows = [];
  const probeRankByKey = /* @__PURE__ */ new Map();
  for (const row of rows) {
    const kind = String(row.kind);
    if (kind === "meta") {
      total = Number(row.total) || 0;
    } else if (kind === "excluded") {
      excluded.push({
        knowledgeId: String(row.id),
        revision: Number(row.revision),
        reason: String(row.live_exclusion)
      });
    } else if (kind === "window") {
      windowRows.push({
        id: String(row.id),
        revision: Number(row.revision),
        digest: String(row.digest),
        state: String(row.state),
        absRank: Number(row.abs_rank)
      });
    } else if (kind === "probe") {
      const rawRank = row.abs_rank;
      probeRankByKey.set(
        `${String(row.id)}\0${Number(row.revision)}`,
        rawRank === null || rawRank === void 0 ? null : Number(rawRank) - 1
      );
    } else if (kind === "page") {
      const record = decode2({
        id: row.id,
        revision: row.revision,
        digest: row.digest,
        state: row.state,
        created_at: row.created_at,
        body: row.body,
        scope: row.scope,
        plugin_id: row.plugin_id,
        project_id: row.project_id,
        org_id: row.org_id,
        region: row.region
      });
      items.push(record);
      refs.push({ id: record.knowledgeId, revision: record.revision, digest: record.contentDigest, state: record.state });
    }
  }
  const excludedTruncated = excluded.length > LIVE_FTS_EXCLUSION_CAP;
  const rankData = probeList.length > 0 ? {
    windowRefs: windowRows.sort((a, b) => a.absRank - b.absRank).map((w) => ({ id: w.id, revision: w.revision, digest: w.digest, state: w.state })),
    probeRanks: probeList.map((probe) => ({
      id: probe.id,
      revision: probe.revision,
      rank: probeRankByKey.get(`${probe.id}\0${probe.revision}`) ?? null
    }))
  } : void 0;
  return {
    items,
    total,
    refs,
    excluded: excludedTruncated ? excluded.slice(0, LIVE_FTS_EXCLUSION_CAP) : excluded,
    excludedTruncated,
    ...rankData !== void 0 ? { rankData } : {}
  };
}

// src/pg/store/seeds.ts
function seedImport(conn, pluginId, version, hash) {
  const row = conn.query("SELECT digest FROM knowledge_seed_imports WHERE plugin_id=? AND package_version=?", [pluginId, version])[0];
  if (row) {
    if (String(row.digest) !== hash) throw new Error("KNOWLEDGE_SEED_VERSION_CHANGED");
    return "existing";
  }
  conn.execute("INSERT INTO knowledge_seed_imports(plugin_id,package_version,digest) VALUES(?,?,?)", [pluginId, version, hash]);
  return "new";
}
function seedState(conn, pluginId, knowledgeId) {
  const row = conn.query("SELECT digest,package_version FROM knowledge_seed_states WHERE plugin_id=? AND knowledge_id=?", [
    pluginId,
    knowledgeId
  ])[0];
  return row ? { digest: String(row.digest), packageVersion: String(row.package_version) } : void 0;
}
function setSeedState(conn, pluginId, knowledgeId, digest2, packageVersion) {
  conn.execute(
    "INSERT INTO knowledge_seed_states(plugin_id,knowledge_id,digest,package_version) VALUES(?,?,?,?) ON CONFLICT(plugin_id,knowledge_id) DO UPDATE SET digest=excluded.digest,package_version=excluded.package_version",
    [pluginId, knowledgeId, digest2, packageVersion]
  );
}

// src/pg/store/snapshots.ts
function optionalSnapshot(conn, id) {
  const row = conn.query("SELECT body FROM knowledge_snapshots WHERE id=?", [id])[0];
  return row ? JSON.parse(String(row.body)) : void 0;
}
function snapshot(conn, id) {
  const row = conn.query("SELECT body FROM knowledge_snapshots WHERE id=?", [id])[0];
  if (!row) throw new Error("KNOWLEDGE_SNAPSHOT_NOT_FOUND");
  return JSON.parse(String(row.body));
}

// src/sources/registry.ts
var SOURCE_FIELDS = /* @__PURE__ */ new Set(["sourceId", "revision", "category", "authority", "locator", "owner", "rights", "bodyClass", "shared", "supersedes", "derivedFrom"]);
function sourceError(code, message) {
  return Object.assign(new Error(message), { code });
}
function assertClosedKeys2(input, allowed, code) {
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
  assertClosedKeys2(source, SOURCE_FIELDS, "SOURCE_FIELD_UNKNOWN");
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

// src/pg/store/sources.ts
function linkKnowledgeSource(conn, input) {
  conn.execute(
    `INSERT INTO knowledge_source_record_links(knowledge_id,revision,source_id,source_revision,linked_at) VALUES(?,?,?,?,?)
      ON CONFLICT(knowledge_id,revision,source_id) DO UPDATE SET source_revision=EXCLUDED.source_revision, linked_at=EXCLUDED.linked_at`,
    [input.knowledgeId, input.revision, input.sourceId, input.sourceRevision, (/* @__PURE__ */ new Date()).toISOString()]
  );
}
function knowledgeLinkedToSource(conn, sourceId) {
  return conn.query("SELECT knowledge_id, revision FROM knowledge_source_record_links WHERE source_id=? ORDER BY knowledge_id, revision", [sourceId]).map((row) => ({ knowledgeId: String(row.knowledge_id), revision: Number(row.revision) }));
}
function maxRevision(conn, sourceId) {
  const row = conn.query("SELECT MAX(revision) AS highest FROM knowledge_sources WHERE source_id=?", [sourceId])[0];
  const highest = row === void 0 ? void 0 : row.highest;
  return typeof highest === "number" ? highest : Number(highest ?? 0);
}
function insertSourceRow(conn, source, actor, sourceId, revision, locatorDigest) {
  conn.execute(
    `INSERT INTO knowledge_sources(
      source_id, revision, category, authority, locator, locator_digest, owner, rights, body_class, supersedes, derived_from, registered_by, registered_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [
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
    ]
  );
  return { sourceId, revision, created: true };
}
function registerAutoSource(conn, source, actor, locatorDigest) {
  const hit = conn.query(
    "SELECT source_id FROM knowledge_sources WHERE category=? AND authority=? AND locator_digest=? ORDER BY source_id LIMIT 1",
    [source.category, source.authority, locatorDigest]
  )[0];
  if (hit !== void 0) {
    const sourceId2 = String(hit.source_id);
    return { sourceId: sourceId2, revision: maxRevision(conn, sourceId2), created: false };
  }
  const sourceId = "src-" + digest([source.category, source.authority, source.locator]).slice(0, 24);
  return insertSourceRow(conn, source, actor, sourceId, 1, locatorDigest);
}
function registerPinnedSource(conn, source, actor, locatorDigest, sourceId, revision, impact) {
  const highest = maxRevision(conn, sourceId);
  if (revision === void 0) {
    if (highest > 0) return { sourceId, revision: highest, created: false };
    return insertSourceRow(conn, source, actor, sourceId, 1, locatorDigest);
  }
  const existing = conn.query("SELECT 1 FROM knowledge_sources WHERE source_id=? AND revision=?", [sourceId, revision]);
  if (existing.length > 0) throw sourceError("SOURCE_REVISION_EXISTS", `\u4FEE\u8BA2\u5DF2\u767B\u8BB0: ${sourceId}@${revision}`);
  if (highest > 0 && revision <= highest) throw sourceError("SOURCE_REVISION_BACKWARD", `\u4FEE\u8BA2\u53F7\u5FC5\u987B\u9012\u589E: ${revision} <= ${highest}`);
  const result = insertSourceRow(conn, source, actor, sourceId, revision, locatorDigest);
  if (highest > 0) notifySourceChanged(impact, sourceId, actor);
  return result;
}
function registerSource(conn, source, actor, impact) {
  validateRegistration(source, actor);
  const locatorDigest = digest(source.locator);
  if (source.sourceId === void 0) return registerAutoSource(conn, source, actor, locatorDigest);
  return registerPinnedSource(conn, source, actor, locatorDigest, source.sourceId, source.revision, impact);
}

// src/pg/store/templates.ts
var TEMPLATE_MEDIA_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
function templateInsert(conn, record) {
  if (!/^[a-f0-9]{64}$/.test(record.sha256)) throw new Error("ASSET_ID_INVALID");
  const hasBytes = record.asset !== void 0 && record.asset !== null;
  return conn.transaction(() => {
    const existing = conn.query(
      "SELECT version FROM knowledge_asset_versions WHERE owner_plugin_id=? AND org_id=? AND region=? AND asset_id=?",
      [record.pluginId, record.orgId, record.region, record.sha256]
    )[0];
    if (existing) return { version: Number(existing.version), duplicate: true };
    const head = conn.query(
      "SELECT MAX(version) AS head FROM knowledge_asset_versions WHERE owner_plugin_id=? AND org_id=? AND region=?",
      [record.pluginId, record.orgId, record.region]
    )[0];
    const version = Number(head?.head ?? 0) + 1;
    conn.execute(
      `INSERT INTO knowledge_assets(asset_id,sha256,byte_size,media_type,relative_path,created_at${hasBytes ? ",bytes" : ""}) VALUES(?,?,?,?,?,?${hasBytes ? ",?" : ""}) ON CONFLICT DO NOTHING`,
      [
        record.sha256,
        record.sha256,
        hasBytes ? record.asset.length : 0,
        TEMPLATE_MEDIA_TYPE,
        `knowledge-assets/${record.sha256}.bin`,
        record.registeredAt,
        ...hasBytes ? [record.asset] : []
      ]
    );
    conn.execute(
      "INSERT INTO knowledge_asset_versions(owner_plugin_id,org_id,region,version,asset_id,source_project,note,registered_by,registered_at,pinned) VALUES(?,?,?,?,?,?,?,?,?,0)",
      [
        record.pluginId,
        record.orgId,
        record.region,
        version,
        record.sha256,
        record.sourceProject ?? null,
        record.note ?? null,
        record.registeredBy ?? null,
        record.registeredAt
      ]
    );
    return { version, duplicate: false };
  });
}
function assetVersionRow(conn, tenant, pluginId, predicate, value) {
  const row = conn.query(
    `SELECT v.*, a.bytes AS asset_bytes FROM knowledge_asset_versions v
       LEFT JOIN knowledge_assets a ON a.asset_id=v.asset_id
      WHERE v.owner_plugin_id=? AND v.org_id=? AND v.region=? AND ${predicate}`,
    [pluginId, tenant.orgId ?? "", tenant.region ?? "", value]
  )[0];
  if (!row) return void 0;
  if (row.asset_bytes === null || row.asset_bytes === void 0) throw new Error("KNOWLEDGE_ASSET_BYTES_UNAVAILABLE");
  const asset = Buffer.isBuffer(row.asset_bytes) ? row.asset_bytes : Buffer.from(row.asset_bytes);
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
function templateByDigest(conn, tenant, pluginId, sha2563) {
  return assetVersionRow(conn, tenant, pluginId, "v.asset_id=?", sha2563);
}
function templateGetVersion(conn, tenant, pluginId, version) {
  return assetVersionRow(conn, tenant, pluginId, "v.version=?", version);
}
function templateResolveLatest(conn, tenant, pluginId) {
  const orgId = tenant.orgId ?? "";
  const region = tenant.region ?? "";
  const pinned = conn.query(
    "SELECT version FROM knowledge_asset_versions WHERE owner_plugin_id=? AND org_id=? AND region=? AND pinned=1",
    [pluginId, orgId, region]
  )[0];
  const pinnedExists = pinned ? conn.query(
    "SELECT 1 AS present FROM knowledge_asset_versions WHERE owner_plugin_id=? AND org_id=? AND region=? AND version=?",
    [pluginId, orgId, region, Number(pinned.version)]
  ).length > 0 : false;
  let version;
  let pinnedVersion = null;
  if (pinnedExists) {
    version = Number(pinned.version);
    pinnedVersion = version;
  } else {
    const head = conn.query(
      "SELECT MAX(version) AS head FROM knowledge_asset_versions WHERE owner_plugin_id=? AND org_id=? AND region=?",
      [pluginId, orgId, region]
    )[0];
    if (head?.head === null || head?.head === void 0) return void 0;
    version = Number(head.head);
  }
  const row = conn.query(
    `SELECT v.*, a.bytes AS asset_bytes FROM knowledge_asset_versions v
       LEFT JOIN knowledge_assets a ON a.asset_id=v.asset_id
      WHERE v.owner_plugin_id=? AND v.org_id=? AND v.region=? AND v.version=?`,
    [pluginId, orgId, region, version]
  )[0];
  if (!row) return void 0;
  if (row.asset_bytes === null || row.asset_bytes === void 0) throw new Error("KNOWLEDGE_ASSET_BYTES_UNAVAILABLE");
  const asset = Buffer.isBuffer(row.asset_bytes) ? row.asset_bytes : Buffer.from(row.asset_bytes);
  return {
    record: {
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
    },
    pinnedVersion
  };
}
function templateList(conn, tenant, pluginId) {
  return conn.query(
    "SELECT version,asset_id,source_project,note,registered_by,registered_at,pinned FROM knowledge_asset_versions WHERE owner_plugin_id=? AND org_id=? AND region=? ORDER BY version",
    [pluginId, tenant.orgId ?? "", tenant.region ?? ""]
  ).map((row) => ({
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
function templateSetPin(conn, tenant, pluginId, version) {
  conn.transaction(() => {
    conn.execute(
      "UPDATE knowledge_asset_versions SET pinned=0 WHERE owner_plugin_id=? AND org_id=? AND region=? AND pinned=1",
      [pluginId, tenant.orgId ?? "", tenant.region ?? ""]
    );
    if (version !== null) {
      const exists = conn.query(
        "SELECT 1 AS present FROM knowledge_asset_versions WHERE owner_plugin_id=? AND org_id=? AND region=? AND version=?",
        [pluginId, tenant.orgId ?? "", tenant.region ?? "", version]
      )[0];
      if (!exists) throw new Error("TEMPLATE_VERSION_NOT_FOUND");
      conn.execute(
        "UPDATE knowledge_asset_versions SET pinned=1 WHERE owner_plugin_id=? AND org_id=? AND region=? AND version=?",
        [pluginId, tenant.orgId ?? "", tenant.region ?? "", version]
      );
    }
    return true;
  });
}

// src/pg/store/usage.ts
function runUsageUpsert(conn, rows) {
  for (const row of rows) {
    conn.execute(
      "INSERT INTO knowledge_run_usage(run_id,knowledge_id,revision,outcome,recorded_at) VALUES(?,?,?,?,?) ON CONFLICT(run_id,knowledge_id,revision) DO UPDATE SET outcome=excluded.outcome, recorded_at=excluded.recorded_at",
      [row.runId, row.knowledgeId, row.revision, row.outcome, row.recordedAt]
    );
  }
}
function runUsageFor(conn, knowledgeId, revision) {
  const counts = { runs: 0, succeeded: 0, failed: 0, cancelled: 0, unknown: 0, failureRate: null };
  for (const item of conn.query("SELECT outcome, COUNT(*) AS total FROM knowledge_run_usage WHERE knowledge_id=? AND revision=? GROUP BY outcome", [
    knowledgeId,
    revision
  ])) {
    const total = Number(item.total);
    counts.runs += total;
    if (item.outcome === "SUCCEEDED") counts.succeeded = total;
    else if (item.outcome === "FAILED") counts.failed = total;
    else if (item.outcome === "CANCELLED") counts.cancelled = total;
    else if (item.outcome === "UNKNOWN") counts.unknown = total;
  }
  counts.failureRate = counts.runs > 0 ? counts.failed / counts.runs : null;
  return counts;
}
function runRuleUsageUpsert(conn, rows) {
  for (const row of rows) {
    conn.execute(
      "INSERT INTO knowledge_run_rule_usage(run_id,rule_id,matrix_digest,artifact_sha256,page,row_key,knowledge_id,revision,content_digest,recorded_at) VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(run_id,rule_id,knowledge_id,revision) DO UPDATE SET matrix_digest=excluded.matrix_digest, artifact_sha256=excluded.artifact_sha256, page=excluded.page, row_key=excluded.row_key, content_digest=excluded.content_digest, recorded_at=excluded.recorded_at",
      [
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
      ]
    );
  }
}
function runRuleUsageFor(conn, runId) {
  return conn.query(
    "SELECT run_id,rule_id,matrix_digest,artifact_sha256,page,row_key,knowledge_id,revision,content_digest,recorded_at FROM knowledge_run_rule_usage WHERE run_id=? ORDER BY rule_id,knowledge_id,revision",
    [runId]
  ).map((row) => ({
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

// src/pg/store/usage-facts.ts
var USAGE_FACT_KINDS2 = /* @__PURE__ */ new Set([
  "RECALLED",
  "CANDIDATE_SELECTED",
  "CONTEXT_LOADED",
  "CITED",
  "ARTIFACT_ADOPTED",
  "HUMAN_CORRECTED",
  "FINAL_OUTCOME"
]);
function isBlank2(value) {
  return value.trim() === "";
}
function usageFactRecord(conn, fact) {
  if (!fact || !USAGE_FACT_KINDS2.has(fact.kind)) throw new Error("USAGE_FACT_INVALID");
  if (isBlank2(fact.factId) || isBlank2(fact.runId) || isBlank2(fact.roleId)) throw new Error("USAGE_FACT_INVALID");
  const changes = conn.execute(
    "INSERT INTO knowledge_usage_facts(fact_id,kind,run_id,role_id,knowledge_id,knowledge_revision,artifact_id,artifact_revision,observed,observed_at,evidence_ref,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING",
    [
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
      (/* @__PURE__ */ new Date()).toISOString()
    ]
  );
  if (changes === 0) return false;
  conn.execute(
    "INSERT INTO knowledge_usage_fact_scope(fact_id,scenario_id,edc_family,purpose) VALUES(?,?,?,?) ON CONFLICT DO NOTHING",
    [fact.factId, fact.scope?.scenarioId ?? "", fact.scope?.edcFamily ?? "", fact.scope?.purpose ?? ""]
  );
  return changes === 1;
}
function usageFactsFor(conn, runId) {
  if (isBlank2(runId)) throw new Error("USAGE_FACT_INVALID");
  const facts = [];
  for (const row of conn.query(
    "SELECT f.*, s.scenario_id AS scope_scenario_id, s.edc_family AS scope_edc_family, s.purpose AS scope_purpose FROM knowledge_usage_facts f LEFT JOIN knowledge_usage_fact_scope s ON s.fact_id = f.fact_id WHERE f.run_id=? ORDER BY f.created_at,f.fact_id",
    [runId]
  )) {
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

// src/pg/store/decision-evidence.ts
import { randomUUID as randomUUID4 } from "node:crypto";

// src/feedback/feedback-inbox.ts
import { createHash as createHash6 } from "node:crypto";
var FEEDBACK_INBOX_INVALID = "FEEDBACK_INBOX_INVALID";
var INBOX_PAYLOAD_CONFLICT = "INBOX_PAYLOAD_CONFLICT";
var TOKEN4 = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/;
var CANONICAL_MAX = 65536;
function invalid2() {
  throw new Error(FEEDBACK_INBOX_INVALID);
}
function isPlain4(value) {
  return !!value && typeof value === "object" && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
}
function token4(value) {
  return typeof value === "string" && TOKEN4.test(value);
}
function canonical2(value) {
  if (value === void 0 || typeof value === "function" || typeof value === "symbol" || typeof value === "bigint")
    invalid2();
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? invalid2();
  if (Array.isArray(value)) return `[${value.map(canonical2).join(",")}]`;
  if (!isPlain4(value)) invalid2();
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical2(value[key])}`).join(",")}}`;
}
function inboxPayloadDigest(payload) {
  const text = canonical2(payload);
  if (text.length > CANONICAL_MAX) invalid2();
  return createHash6("sha256").update(text).digest("hex");
}
function parseFeedbackInboxDelivery(value) {
  if (!isPlain4(value)) invalid2();
  const own = Reflect.ownKeys(value);
  const allowed = /* @__PURE__ */ new Set(["eventId", "idempotencyKey", "sourceService", "projectId", "payload"]);
  if (own.some((key) => typeof key !== "string" || !allowed.has(key))) invalid2();
  if (!token4(value.eventId) || !token4(value.idempotencyKey) || !token4(value.sourceService)) invalid2();
  if (value.projectId !== void 0 && !token4(value.projectId)) invalid2();
  const payload = value.payload;
  if (payload === void 0) invalid2();
  return {
    eventId: value.eventId,
    idempotencyKey: value.idempotencyKey,
    sourceService: value.sourceService,
    ...value.projectId !== void 0 ? { projectId: value.projectId } : {},
    payloadDigest: inboxPayloadDigest(payload),
    payload
  };
}
function decideInboxDelivery(parsed, existing) {
  if (existing === void 0) {
    return { action: "APPLY", duplicate: false, reason: "NEW", payloadDigest: parsed.payloadDigest };
  }
  if (existing.payloadDigest !== parsed.payloadDigest) {
    return {
      action: "REJECT",
      duplicate: false,
      reason: "PAYLOAD_CONFLICT",
      payloadDigest: parsed.payloadDigest,
      errorCode: INBOX_PAYLOAD_CONFLICT
    };
  }
  if (existing.state === "APPLIED") {
    return { action: "CONFIRM", duplicate: true, reason: "REDELIVERY", payloadDigest: parsed.payloadDigest };
  }
  if (existing.state === "REJECTED") {
    return {
      action: "REJECT",
      duplicate: false,
      reason: "REDELIVERY",
      payloadDigest: parsed.payloadDigest,
      ...existing.errorCode ? { errorCode: existing.errorCode } : {}
    };
  }
  return { action: "APPLY", duplicate: true, reason: "REDELIVERY", payloadDigest: parsed.payloadDigest };
}

// src/feedback/correction-delivery.ts
var CORRECTION_FACT_INVALID = "CORRECTION_FACT_INVALID";
var CorrectionDeterministicRejection = class extends Error {
  deterministicRejection = true;
  code;
  constructor(code) {
    super(code);
    this.name = "CorrectionDeterministicRejection";
    this.code = code;
  }
};
function isCorrectionDeterministicRejection(value) {
  return value instanceof CorrectionDeterministicRejection && value.deterministicRejection === true && typeof value.code === "string";
}
var isNonEmptyString = (value) => typeof value === "string" && value.trim() !== "";
var isPlain5 = (value) => !!value && typeof value === "object" && !Array.isArray(value);
var FACT_KEYS = [
  "schemaVersion",
  "outboxMessageId",
  "state",
  "note",
  "idempotencyKey",
  "runId",
  "projectId",
  "target",
  "scope",
  "reasonCode",
  "evidenceDigest",
  "operatorRef",
  "confirmedAt",
  "effect"
];
function parseCorrectionFact(payload) {
  const invalid4 = () => {
    throw new CorrectionDeterministicRejection(CORRECTION_FACT_INVALID);
  };
  if (!isPlain5(payload)) throw new CorrectionDeterministicRejection(CORRECTION_FACT_INVALID);
  const keys = Object.keys(payload);
  if (keys.some((key) => !FACT_KEYS.includes(key))) invalid4();
  const text = (key) => {
    const value = payload[key];
    if (!isNonEmptyString(value)) throw new CorrectionDeterministicRejection(CORRECTION_FACT_INVALID);
    return value;
  };
  if (text("schemaVersion") !== "decision-evidence/v1") invalid4();
  if (text("state") !== "PENDING_DELIVERY") invalid4();
  if (payload.effect !== void 0 && payload.effect !== "NOT_PROVEN") invalid4();
  const targetRaw = payload.target;
  if (!isPlain5(targetRaw)) throw new CorrectionDeterministicRejection(CORRECTION_FACT_INVALID);
  if (!isPlain5(payload.scope)) throw new CorrectionDeterministicRejection(CORRECTION_FACT_INVALID);
  if (Object.keys(targetRaw).some((key) => !["objectType", "businessObjectId", "version", "revision", "sha256"].includes(key)))
    invalid4();
  const targetText = (key) => {
    const value = targetRaw[key];
    if (!isNonEmptyString(value)) throw new CorrectionDeterministicRejection(CORRECTION_FACT_INVALID);
    return value;
  };
  if (targetText("objectType") !== "artifact") invalid4();
  const revision = targetRaw.revision;
  if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1)
    throw new CorrectionDeterministicRejection(CORRECTION_FACT_INVALID);
  return {
    correctionMessageId: text("outboxMessageId"),
    idempotencyKey: text("idempotencyKey"),
    runId: text("runId"),
    projectId: text("projectId"),
    target: {
      objectType: targetText("objectType"),
      businessObjectId: targetText("businessObjectId"),
      version: targetText("version"),
      revision,
      sha256: targetText("sha256")
    },
    scope: payload.scope,
    reasonCode: text("reasonCode"),
    evidenceDigest: text("evidenceDigest"),
    operatorRef: text("operatorRef"),
    confirmedAt: text("confirmedAt"),
    effect: "NOT_PROVEN"
  };
}
var RECORD_KEYS = [
  "correctionMessageId",
  "idempotencyKey",
  "runId",
  "projectId",
  "target",
  "scope",
  "reasonCode",
  "evidenceDigest",
  "operatorRef",
  "confirmedAt",
  "effect"
];
function normalizeCorrectionFact(input) {
  if (isPlain5(input) && "correctionMessageId" in input) {
    const keys = Object.keys(input);
    if (keys.some((key) => !RECORD_KEYS.includes(key)))
      throw new CorrectionDeterministicRejection(CORRECTION_FACT_INVALID);
    if (input.effect !== void 0 && input.effect !== "NOT_PROVEN")
      throw new CorrectionDeterministicRejection(CORRECTION_FACT_INVALID);
    return parseCorrectionFact({
      schemaVersion: "decision-evidence/v1",
      outboxMessageId: input.correctionMessageId,
      state: "PENDING_DELIVERY",
      idempotencyKey: input.idempotencyKey,
      runId: input.runId,
      projectId: input.projectId,
      target: input.target,
      scope: input.scope,
      reasonCode: input.reasonCode,
      evidenceDigest: input.evidenceDigest,
      operatorRef: input.operatorRef,
      confirmedAt: input.confirmedAt
    });
  }
  return parseCorrectionFact(input);
}

// src/pg/store/correction-facts.ts
var CORRECTION_FACT_CONFLICT = "CORRECTION_FACT_CONFLICT";
var COLUMNS = `correction_message_id, idempotency_key, run_id, project_id, target_object_type,
  target_business_object_id, target_version, target_revision, target_sha256, scope, reason_code,
  evidence_digest, operator_ref, confirmed_at, effect`;
function stableJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) {
    return `[${value.map((item) => item === void 0 || typeof item === "function" || typeof item === "symbol" ? "null" : stableJson(item)).join(",")}]`;
  }
  const record = value;
  const keys = Object.keys(record).filter((key) => record[key] !== void 0).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(",")}}`;
}
function factParams(fact) {
  return [
    fact.correctionMessageId,
    fact.idempotencyKey,
    fact.runId,
    fact.projectId,
    fact.target.objectType,
    fact.target.businessObjectId,
    fact.target.version,
    fact.target.revision,
    fact.target.sha256,
    stableJson(fact.scope),
    fact.reasonCode,
    fact.evidenceDigest,
    fact.operatorRef,
    fact.confirmedAt,
    fact.effect
  ];
}
function contentFingerprint2(fact) {
  return stableJson({
    correctionMessageId: fact.correctionMessageId,
    idempotencyKey: fact.idempotencyKey,
    runId: fact.runId,
    projectId: fact.projectId,
    target: {
      objectType: fact.target.objectType,
      businessObjectId: fact.target.businessObjectId,
      version: fact.target.version,
      revision: fact.target.revision,
      sha256: fact.target.sha256
    },
    scope: fact.scope,
    reasonCode: fact.reasonCode,
    evidenceDigest: fact.evidenceDigest,
    operatorRef: fact.operatorRef,
    confirmedAt: fact.confirmedAt,
    effect: fact.effect
  });
}
function rowToFact(row) {
  const scope = typeof row.scope === "string" ? JSON.parse(row.scope) : row.scope && typeof row.scope === "object" ? row.scope : {};
  return {
    correctionMessageId: String(row.correction_message_id),
    idempotencyKey: String(row.idempotency_key),
    runId: String(row.run_id),
    projectId: String(row.project_id),
    target: {
      objectType: String(row.target_object_type),
      businessObjectId: String(row.target_business_object_id),
      version: String(row.target_version),
      revision: Number(row.target_revision),
      sha256: String(row.target_sha256)
    },
    scope,
    reasonCode: String(row.reason_code),
    evidenceDigest: String(row.evidence_digest),
    operatorRef: String(row.operator_ref),
    confirmedAt: String(row.confirmed_at),
    effect: "NOT_PROVEN"
  };
}
function recordCorrectionFact(conn, input) {
  const fact = normalizeCorrectionFact(input);
  const existing = conn.query(
    "SELECT * FROM knowledge_correction_facts WHERE correction_message_id = ? OR idempotency_key = ? FOR UPDATE",
    [fact.correctionMessageId, fact.idempotencyKey]
  );
  for (const row of existing) {
    const held = rowToFact(row);
    if (contentFingerprint2(held) !== contentFingerprint2(fact))
      throw new CorrectionDeterministicRejection(CORRECTION_FACT_CONFLICT);
  }
  if (existing.length > 0) {
    const held = rowToFact(existing[0]);
    return { record: held, duplicate: true };
  }
  conn.execute(
    `INSERT INTO knowledge_correction_facts(${COLUMNS}) VALUES(${COLUMNS.split(",").map(() => "?").join(",")})`,
    factParams(fact)
  );
  return { record: fact, duplicate: false };
}
function verifyCorrectionFact(conn, input) {
  const fact = normalizeCorrectionFact(input);
  const rows = conn.query(
    "SELECT * FROM knowledge_correction_facts WHERE correction_message_id = ? OR idempotency_key = ?",
    [fact.correctionMessageId, fact.idempotencyKey]
  );
  if (rows.length === 0) return { verified: false, reason: "MISSING" };
  const expected = contentFingerprint2(fact);
  for (const row of rows) {
    const held = rowToFact(row);
    if (contentFingerprint2(held) === expected) return { verified: true, record: held };
  }
  return { verified: false, reason: "CONTENT_MISMATCH" };
}

// src/pg/store/decision-evidence.ts
function invalid3() {
  throw new Error(DECISION_EVIDENCE_INVALID);
}
function isPlain6(value) {
  return !!value && typeof value === "object" && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
}
function asString(value) {
  return typeof value === "string" ? value : String(value);
}
function asNumber(value) {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isSafeInteger(parsed)) invalid3();
  return parsed;
}
function asList(value) {
  if (typeof value === "string") {
    try {
      return JSON.parse(value);
    } catch {
      return invalid3();
    }
  }
  return Array.isArray(value) ? value : invalid3();
}
function rowToRecord2(row) {
  const target = {
    objectType: asString(row.target_object_type),
    businessObjectId: asString(row.target_business_object_id),
    version: asString(row.target_version),
    revision: asNumber(row.target_revision),
    sha256: asString(row.target_sha256),
    ...row.target_visit_id !== null && row.target_visit_id !== void 0 ? { visitId: asString(row.target_visit_id) } : {},
    ...row.target_form_id !== null && row.target_form_id !== void 0 ? { formId: asString(row.target_form_id) } : {},
    ...row.target_field_name !== null && row.target_field_name !== void 0 ? { fieldName: asString(row.target_field_name) } : {}
  };
  const knowledgeRef = {
    entryId: asString(row.knowledge_entry_id),
    revision: asNumber(row.knowledge_revision),
    contentDigest: asString(row.knowledge_content_digest),
    scope: asString(row.knowledge_scope)
  };
  const usageEvents = asList(row.usage_events).map((raw) => {
    const item = isPlain6(raw) ? raw : invalid3();
    return { kind: asString(item.kind), eventId: asString(item.eventId), runId: asString(item.runId) };
  });
  return {
    schemaVersion: asString(row.schema_version),
    evidenceId: asString(row.evidence_id),
    idempotencyKey: asString(row.idempotency_key),
    runId: asString(row.run_id),
    projectId: asString(row.project_id),
    scenarioId: asString(row.scenario_id),
    roleId: asString(row.role_id),
    target,
    knowledgeRef,
    decision: asString(row.decision),
    reasonCode: asString(row.reason_code),
    rationale: asString(row.rationale),
    nextRoundCheck: {
      plannedRoundId: asString(row.next_round_planned_round_id),
      criterionId: asString(row.next_round_criterion_id),
      status: asString(row.next_round_status)
    },
    usageEvents,
    ...row.correction_id !== null && row.correction_id !== void 0 ? { correctionId: asString(row.correction_id) } : {},
    observedAt: asString(row.observed_at),
    sourceEventId: asString(row.source_event_id),
    state: asString(row.state)
  };
}
function rowDomain(row) {
  if (typeof row.org_id !== "string" || typeof row.region_id !== "string") return void 0;
  return resolveDecisionDomain(row.org_id, row.region_id);
}
function currentDomain(conn, trustedRegion) {
  return resolveDecisionDomain(conn.instanceOrgId, trustedRegion);
}
function assertBoundDomain(row, expected) {
  const stored = rowDomain(row);
  if (!stored || !matchesDecisionDomain(row.org_id, row.region_id, expected)) invalid3();
  return stored;
}
var FILTER_COLUMNS = {
  projectId: "project_id",
  runId: "run_id",
  roleId: "role_id",
  objectType: "target_object_type",
  businessObjectId: "target_business_object_id",
  version: "target_version",
  revision: "target_revision",
  sha256: "target_sha256",
  visitId: "target_visit_id",
  formId: "target_form_id",
  fieldName: "target_field_name",
  decision: "decision",
  state: "state",
  knowledgeEntryId: "knowledge_entry_id"
};
function filterWhere(filter) {
  const clauses = [];
  const params = [];
  for (const [key, column] of Object.entries(FILTER_COLUMNS)) {
    const value = filter[key];
    if (value === void 0) continue;
    clauses.push(`${column} = ?`);
    params.push(key === "sha256" ? asString(value).toLowerCase() : value);
  }
  return { clause: clauses.length ? ` WHERE ${clauses.join(" AND ")}` : "", params };
}
var EVIDENCE_COLUMNS = `schema_version, evidence_id, idempotency_key, run_id, project_id, scenario_id, role_id,
  target_object_type, target_business_object_id, target_version, target_revision, target_sha256,
  target_visit_id, target_form_id, target_field_name, knowledge_entry_id, knowledge_revision,
  knowledge_content_digest, knowledge_scope, decision, reason_code, rationale,
  next_round_planned_round_id, next_round_criterion_id, next_round_status, usage_events,
  correction_id, retracts_evidence_id, observed_at, source_event_id, state, org_id, region_id`;
function evidenceParams(record, domain, retractsEvidenceId) {
  return [
    record.schemaVersion,
    record.evidenceId,
    record.idempotencyKey,
    record.runId,
    record.projectId,
    record.scenarioId,
    record.roleId,
    record.target.objectType,
    record.target.businessObjectId,
    record.target.version,
    record.target.revision,
    record.target.sha256,
    record.target.visitId ?? null,
    record.target.formId ?? null,
    record.target.fieldName ?? null,
    record.knowledgeRef.entryId,
    record.knowledgeRef.revision,
    record.knowledgeRef.contentDigest,
    record.knowledgeRef.scope,
    record.decision,
    record.reasonCode,
    record.rationale,
    record.nextRoundCheck.plannedRoundId,
    record.nextRoundCheck.criterionId,
    record.nextRoundCheck.status,
    JSON.stringify(record.usageEvents),
    record.correctionId ?? null,
    retractsEvidenceId ?? null,
    record.observedAt,
    record.sourceEventId,
    record.state,
    domain.orgId,
    domain.regionId
  ];
}
function storeRecord(conn, record, domain, retractsEvidenceId) {
  const existing = conn.query(
    "SELECT * FROM knowledge_decision_evidence WHERE idempotency_key = ? FOR UPDATE",
    [record.idempotencyKey]
  )[0];
  if (existing !== void 0 && existing !== null) {
    assertBoundDomain(existing, domain);
    const held = rowToRecord2(existing);
    if (held.projectId !== record.projectId || held.roleId !== record.roleId) invalid3();
    const heldTarget = existing.retracts_evidence_id === null || existing.retracts_evidence_id === void 0 ? void 0 : asString(existing.retracts_evidence_id);
    if (heldTarget !== retractsEvidenceId)
      throw new CorrectionDeterministicRejection(IDEMPOTENCY_KEY_REUSED);
    if (contentFingerprint(held) !== contentFingerprint(record))
      throw new CorrectionDeterministicRejection(IDEMPOTENCY_KEY_REUSED);
    return {
      record: held,
      duplicate: true,
      ...heldTarget !== void 0 ? { retractsEvidenceId: heldTarget } : {}
    };
  }
  if (conn.query("SELECT 1 AS present FROM knowledge_decision_evidence WHERE evidence_id = ?", [record.evidenceId]).length > 0)
    invalid3();
  conn.execute(
    `INSERT INTO knowledge_decision_evidence(${EVIDENCE_COLUMNS}) VALUES(${EVIDENCE_COLUMNS.split(",").map(() => "?").join(",")})`,
    evidenceParams(record, domain, retractsEvidenceId)
  );
  return { record, duplicate: false, ...retractsEvidenceId !== void 0 ? { retractsEvidenceId } : {} };
}
function verifyKnowledge(resolver, record) {
  if (!resolver) invalid3();
  const authoritative = resolver(record.knowledgeRef.entryId);
  if (!authoritative) invalid3();
  if (authoritative.revision !== record.knowledgeRef.revision || authoritative.contentDigest.toLowerCase() !== record.knowledgeRef.contentDigest || authoritative.scope !== record.knowledgeRef.scope) invalid3();
}
function authorityExpectation(conn, decision, receipt, domain) {
  const ref = decision.knowledgeRef;
  const rows = conn.query(
    "SELECT 1 AS present FROM knowledge_revisions WHERE id=? AND revision=? AND COALESCE(org_id,'')=? AND COALESCE(region,'')=? AND lower(digest)=? AND scope=? AND (scope <> 'project' OR project_id = ?)",
    [ref.entryId, ref.revision, domain.orgId, domain.regionId, ref.contentDigest, ref.scope, decision.projectId]
  );
  if (rows.length !== 1) return void 0;
  return { decision, receipt, orgId: domain.orgId, regionId: domain.regionId };
}
function verifyArchivedKnowledge(conn, ref, domain, projectId) {
  const projectClause = projectId === void 0 ? "" : " AND (scope <> 'project' OR project_id = ?)";
  const rows = conn.query(
    `SELECT digest, scope FROM knowledge_revisions WHERE id=? AND revision=? AND COALESCE(org_id,'')=? AND COALESCE(region,'')=?${projectClause}`,
    projectId === void 0 ? [ref.entryId, ref.revision, domain.orgId, domain.regionId] : [ref.entryId, ref.revision, domain.orgId, domain.regionId, projectId]
  );
  if (rows.length !== 1) invalid3();
  if (String(rows[0].digest).toLowerCase() !== ref.contentDigest) invalid3();
  if (String(rows[0].scope) !== ref.scope) invalid3();
}
function submitEvidence(conn, input, options, resolver) {
  return conn.transaction(() => {
    if (!isPlain6(input)) invalid3();
    const withId = input.evidenceId === void 0 ? { ...input, evidenceId: randomUUID4() } : input;
    const record = validateDecisionEvidence(withId, options);
    if (record.state !== "ACTIVE") invalid3();
    const domain = currentDomain(conn, options.trustedRegion);
    const existing = conn.query(
      "SELECT * FROM knowledge_decision_evidence WHERE idempotency_key = ? FOR UPDATE",
      [record.idempotencyKey]
    )[0];
    if (existing !== void 0 && existing !== null) {
      const heldDomain = assertBoundDomain(existing, domain);
      const held = rowToRecord2(existing);
      if (held.projectId !== record.projectId || held.roleId !== record.roleId) invalid3();
      if (existing.retracts_evidence_id !== null && existing.retracts_evidence_id !== void 0)
        throw new CorrectionDeterministicRejection(IDEMPOTENCY_KEY_REUSED);
      if (contentFingerprint(held) !== contentFingerprint(record))
        throw new CorrectionDeterministicRejection(IDEMPOTENCY_KEY_REUSED);
      verifyArchivedKnowledge(conn, held.knowledgeRef, heldDomain, held.projectId);
      return { record: held, duplicate: true };
    }
    assertNewDecisionInitialState(record);
    verifyKnowledge(resolver, record);
    verifyArchivedKnowledge(conn, record.knowledgeRef, domain, record.projectId);
    return storeRecord(conn, record, domain);
  });
}
function retractEvidence(conn, evidenceId, input, options) {
  return conn.transaction(() => {
    const originalRow = conn.query("SELECT * FROM knowledge_decision_evidence WHERE evidence_id = ? FOR UPDATE", [evidenceId])[0];
    if (originalRow === void 0 || originalRow === null) invalid3();
    const original = rowToRecord2(originalRow);
    const rawTrustedRegion = options?.trustedRegion;
    const domain = currentDomain(conn, rawTrustedRegion);
    const originalDomain = assertBoundDomain(originalRow, domain);
    const trustedRole = options.trustedRole;
    if (typeof trustedRole !== "string" || trustedRole !== original.roleId) invalid3();
    const trustedProjectId = options.trustedProjectId;
    if (trustedProjectId !== void 0 && trustedProjectId !== original.projectId) invalid3();
    if (!isPlain6(input)) invalid3();
    if (!exactKeys2(input, ["idempotencyKey", "sourceEventId", "observedAt"], ["rationale", "correctionId"])) invalid3();
    const copy = {
      schemaVersion: original.schemaVersion,
      evidenceId: randomUUID4(),
      idempotencyKey: input.idempotencyKey,
      runId: original.runId,
      projectId: original.projectId,
      scenarioId: original.scenarioId,
      target: original.target,
      knowledgeRef: original.knowledgeRef,
      decision: original.decision,
      reasonCode: original.reasonCode,
      rationale: input.rationale ?? original.rationale,
      nextRoundCheck: original.nextRoundCheck,
      usageEvents: original.usageEvents,
      ...input.correctionId !== void 0 ? { correctionId: input.correctionId } : original.correctionId !== void 0 ? { correctionId: original.correctionId } : {},
      observedAt: input.observedAt,
      sourceEventId: input.sourceEventId,
      state: "RETRACTED"
    };
    const record = validateDecisionEvidence(copy, options);
    verifyArchivedKnowledge(conn, record.knowledgeRef, originalDomain);
    return storeRecord(conn, record, originalDomain, evidenceId);
  });
}
function recordNextRoundReceipt(conn, receiptValue, authority, trustedContext) {
  return conn.transaction(() => {
    const trustedRegion = parseTrustedRegionContext(trustedContext);
    const domain = currentDomain(conn, trustedRegion);
    const receipt = parseReceipt(receiptValue);
    const row = conn.query("SELECT * FROM knowledge_decision_evidence WHERE evidence_id = ? FOR UPDATE", [receipt.evidenceId])[0];
    if (row === void 0 || row === null) invalid3();
    assertBoundDomain(row, domain);
    const record = rowToRecord2(row);
    if (record.state !== "ACTIVE") invalid3();
    if (conn.query(
      "SELECT 1 AS hit FROM knowledge_decision_evidence WHERE retracts_evidence_id = ? AND org_id = ? AND region_id = ? LIMIT 1",
      [receipt.evidenceId, domain.orgId, domain.regionId]
    ).length > 0) invalid3();
    if (record.nextRoundCheck.plannedRoundId !== receipt.plannedRoundId || record.nextRoundCheck.criterionId !== receipt.criterionId) invalid3();
    if (Date.parse(receipt.observedAt) < Date.parse(record.observedAt)) invalid3();
    const expected = authorityExpectation(conn, record, receipt, domain);
    if (expected === void 0) invalid3();
    const existing = conn.query(
      "SELECT outcome, receipt_id, observed_at, org_id, region_id FROM knowledge_decision_receipt WHERE evidence_id = ? AND planned_round_id = ? AND criterion_id = ? FOR UPDATE",
      [receipt.evidenceId, receipt.plannedRoundId, receipt.criterionId]
    )[0];
    if (existing !== void 0 && existing !== null) {
      if (!matchesDecisionDomain(existing.org_id, existing.region_id, domain)) invalid3();
      if (asString(existing.outcome) !== receipt.outcome || asString(existing.receipt_id) !== receipt.receiptId || asString(existing.observed_at) !== receipt.observedAt)
        throw new CorrectionDeterministicRejection(IDEMPOTENCY_KEY_REUSED);
      verifyNextRoundAuthority(authority, expected);
      return receipt;
    }
    verifyNextRoundAuthority(authority, expected);
    conn.execute(
      "INSERT INTO knowledge_decision_receipt(evidence_id, planned_round_id, criterion_id, outcome, receipt_id, observed_at, org_id, region_id) VALUES(?,?,?,?,?,?,?,?)",
      [receipt.evidenceId, receipt.plannedRoundId, receipt.criterionId, receipt.outcome, receipt.receiptId, receipt.observedAt, domain.orgId, domain.regionId]
    );
    return receipt;
  });
}
function fetchRecords(conn, filter, domain) {
  const { clause, params } = filterWhere(filter);
  const scope = "org_id = ? AND region_id = ?";
  const where = clause ? `${clause} AND ${scope}` : ` WHERE ${scope}`;
  return conn.query(
    `SELECT ${EVIDENCE_COLUMNS} FROM knowledge_decision_evidence${where} ORDER BY created_at, evidence_id`,
    [...params, domain.orgId, domain.regionId]
  ).map(rowToRecord2);
}
function effectView(conn, filter = {}, authority, trustedContext) {
  const trustedRegion = parseTrustedRegionContext(trustedContext);
  const domain = currentDomain(conn, trustedRegion);
  const retractedIds = new Set(
    conn.query(
      "SELECT DISTINCT retracts_evidence_id AS id FROM knowledge_decision_evidence WHERE retracts_evidence_id IS NOT NULL AND org_id = ? AND region_id = ?",
      [domain.orgId, domain.regionId]
    ).map((row) => asString(row.id))
  );
  return fetchRecords(conn, filter, domain).map((record) => {
    const receiptRow = conn.query(
      "SELECT outcome, receipt_id, observed_at FROM knowledge_decision_receipt WHERE evidence_id = ? AND planned_round_id = ? AND criterion_id = ? AND org_id = ? AND region_id = ?",
      [record.evidenceId, record.nextRoundCheck.plannedRoundId, record.nextRoundCheck.criterionId, domain.orgId, domain.regionId]
    )[0];
    const receipt = receiptRow === void 0 || receiptRow === null ? null : {
      evidenceId: record.evidenceId,
      plannedRoundId: record.nextRoundCheck.plannedRoundId,
      criterionId: record.nextRoundCheck.criterionId,
      outcome: asString(receiptRow.outcome),
      receiptId: asString(receiptRow.receipt_id),
      observedAt: asString(receiptRow.observed_at)
    };
    const isRetracted = retractedIds.has(record.evidenceId) || record.state === "RETRACTED";
    const expected = receipt === null ? void 0 : authorityExpectation(conn, record, receipt, domain);
    const proofValid = receipt !== null && expected !== void 0 && hasValidNextRoundAuthority(authority, expected);
    const improved = !isRetracted && record.decision === "ADOPTED" && receipt !== null && proofValid && receipt.outcome === "IMPROVED";
    const notImproved = !isRetracted && record.decision === "ADOPTED" && receipt !== null && proofValid && receipt.outcome === "NOT_IMPROVED";
    const effect = improved ? "IMPROVED" : notImproved ? "NOT_IMPROVED" : "NOT_PROVEN";
    return {
      evidenceId: record.evidenceId,
      projectId: record.projectId,
      runId: record.runId,
      roleId: record.roleId,
      decision: record.decision,
      reasonCode: record.reasonCode,
      knowledgeRef: record.knowledgeRef,
      target: record.target,
      usageEventKinds: Object.freeze(record.usageEvents.map((event2) => event2.kind)),
      nextRoundCheck: record.nextRoundCheck,
      receipt,
      retracted: isRetracted,
      effect,
      effectNotProven: !improved && !notImproved,
      ...record.correctionId !== void 0 ? { correctionId: record.correctionId } : {}
    };
  });
}
function getEvidence(conn, evidenceId, trustedContext) {
  const trustedRegion = parseTrustedRegionContext(trustedContext);
  const domain = currentDomain(conn, trustedRegion);
  const row = conn.query(
    `SELECT ${EVIDENCE_COLUMNS} FROM knowledge_decision_evidence WHERE evidence_id = ? AND org_id = ? AND region_id = ?`,
    [evidenceId, domain.orgId, domain.regionId]
  )[0];
  return row === void 0 || row === null ? void 0 : rowToRecord2(row);
}
function queryEvidence(conn, filter = {}, trustedContext) {
  const trustedRegion = parseTrustedRegionContext(trustedContext);
  return fetchRecords(conn, filter, currentDomain(conn, trustedRegion));
}
function isEvidenceRetracted(conn, evidenceId, trustedContext) {
  const trustedRegion = parseTrustedRegionContext(trustedContext);
  const domain = currentDomain(conn, trustedRegion);
  const rows = conn.query(
    "SELECT 1 AS hit FROM knowledge_decision_evidence AS r JOIN knowledge_decision_evidence AS o ON o.evidence_id = r.retracts_evidence_id AND o.org_id = r.org_id AND o.region_id = r.region_id WHERE r.retracts_evidence_id = ? AND r.org_id = ? AND r.region_id = ? LIMIT 1",
    [evidenceId, domain.orgId, domain.regionId]
  );
  return rows.length > 0;
}
var TRUSTED_SCOPE_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/;
var TRUSTED_RECEIPT_PROJECTION_SQL = `
SELECT e.*,
  r.receipt_id AS receipt_receipt_id,
  r.outcome AS receipt_outcome,
  r.observed_at AS receipt_observed_at,
  r.planned_round_id AS receipt_planned_round_id,
  r.criterion_id AS receipt_criterion_id,
  (SELECT COUNT(*) FROM knowledge_decision_receipt AS r2
    WHERE r2.evidence_id = e.evidence_id
      AND r2.planned_round_id = e.next_round_planned_round_id
      AND r2.criterion_id = e.next_round_criterion_id
      AND r2.org_id = e.org_id AND r2.region_id = e.region_id) AS receipt_count,
  (SELECT COUNT(*) FROM knowledge_revisions AS k
    WHERE k.id = e.knowledge_entry_id AND k.revision = e.knowledge_revision
      AND COALESCE(k.org_id, '') = e.org_id AND COALESCE(k.region, '') = e.region_id
      AND lower(k.digest) = lower(e.knowledge_content_digest) AND k.scope = e.knowledge_scope
      AND (k.scope <> 'project' OR k.project_id = e.project_id)) AS knowledge_count,
  (SELECT COUNT(*) FROM knowledge_decision_evidence AS x
    WHERE x.retracts_evidence_id = e.evidence_id
      AND x.org_id = e.org_id AND x.region_id = e.region_id) AS retract_count
FROM knowledge_decision_evidence AS e
LEFT JOIN knowledge_decision_receipt AS r
  ON r.evidence_id = e.evidence_id
  AND r.planned_round_id = e.next_round_planned_round_id
  AND r.criterion_id = e.next_round_criterion_id
  AND r.org_id = e.org_id AND r.region_id = e.region_id
WHERE e.evidence_id = ?
  AND e.org_id = ? AND e.region_id = ?
  AND e.project_id = ?
  AND e.state = 'ACTIVE'
  AND e.decision = 'ADOPTED'
  AND e.retracts_evidence_id IS NULL
`.trim();
function readTrustedNextRoundReceipts(conn, evidenceId, projectId, domain, authority) {
  const rows = conn.query(TRUSTED_RECEIPT_PROJECTION_SQL, [evidenceId, domain.orgId, domain.regionId, projectId]);
  if (rows.length !== 1) return Object.freeze([]);
  const row = rows[0];
  if (asNumber(row.receipt_count) !== 1 || asNumber(row.knowledge_count) !== 1 || asNumber(row.retract_count) !== 0)
    return Object.freeze([]);
  const record = rowToRecord2(row);
  if (record.evidenceId !== evidenceId || record.projectId !== projectId || record.state !== "ACTIVE" || record.decision !== "ADOPTED" || !matchesDecisionDomain(row.org_id, row.region_id, domain)) return Object.freeze([]);
  if (typeof row.receipt_receipt_id !== "string" || typeof row.receipt_outcome !== "string" || typeof row.receipt_observed_at !== "string" || typeof row.receipt_planned_round_id !== "string" || typeof row.receipt_criterion_id !== "string")
    return Object.freeze([]);
  const receipt = parseReceipt({
    evidenceId: record.evidenceId,
    plannedRoundId: row.receipt_planned_round_id,
    criterionId: row.receipt_criterion_id,
    outcome: row.receipt_outcome,
    receiptId: row.receipt_receipt_id,
    observedAt: row.receipt_observed_at
  });
  if (receipt.evidenceId !== evidenceId || receipt.plannedRoundId !== record.nextRoundCheck.plannedRoundId || receipt.criterionId !== record.nextRoundCheck.criterionId) return Object.freeze([]);
  if (Date.parse(receipt.observedAt) < Date.parse(record.observedAt)) return Object.freeze([]);
  const expected = {
    decision: record,
    receipt,
    orgId: domain.orgId,
    regionId: domain.regionId
  };
  if (!hasValidNextRoundAuthority(authority, expected)) return Object.freeze([]);
  return Object.freeze([receipt]);
}
function bindTrustedNextRoundReceiptReader(conn, scope, authority) {
  if (!isPlain6(scope) || !exactKeys2(scope, ["projectId", "trustedRegion"])) invalid3();
  const projectId = scope.projectId;
  const trustedRegion = scope.trustedRegion;
  if (typeof projectId !== "string" || !TRUSTED_SCOPE_TOKEN.test(projectId)) invalid3();
  if (typeof trustedRegion !== "string" || !TRUSTED_SCOPE_TOKEN.test(trustedRegion)) invalid3();
  const domain = resolveDecisionDomain(conn.instanceOrgId, trustedRegion);
  return (evidenceId) => {
    if (typeof evidenceId !== "string" || !TRUSTED_SCOPE_TOKEN.test(evidenceId)) invalid3();
    return readTrustedNextRoundReceipts(conn, evidenceId, projectId, domain, authority);
  };
}
function knowledgeOwnedByTrustedProject(record, trustedProjectId) {
  if (record.scope !== "project") return true;
  return typeof trustedProjectId === "string" && trustedProjectId !== "" && record.projectId === trustedProjectId;
}
var TRUSTED_KNOWLEDGE_SCOPES = ["shared", "plugin", "project"];
function bindTrustedProjectKnowledgeReader(conn, scope) {
  if (!isPlain6(scope) || !exactKeys2(scope, ["projectId", "trustedRegion"])) invalid3();
  const projectId = scope.projectId;
  const trustedRegion = scope.trustedRegion;
  if (typeof projectId !== "string" || !TRUSTED_SCOPE_TOKEN.test(projectId)) invalid3();
  if (typeof trustedRegion !== "string" || !TRUSTED_SCOPE_TOKEN.test(trustedRegion)) invalid3();
  const domain = resolveDecisionDomain(conn.instanceOrgId, trustedRegion);
  return (entryId) => {
    if (typeof entryId !== "string" || !TRUSTED_SCOPE_TOKEN.test(entryId)) invalid3();
    const row = conn.query(
      "SELECT revision, digest, scope, project_id, org_id, region FROM knowledge_revisions WHERE id = ? AND COALESCE(org_id, '') = ? AND COALESCE(region, '') = ? AND (scope <> 'project' OR project_id = ?) ORDER BY revision DESC LIMIT 1",
      [entryId, domain.orgId, domain.regionId, projectId]
    )[0];
    if (row === void 0 || row === null) return void 0;
    const recordScope = String(row.scope);
    if (!TRUSTED_KNOWLEDGE_SCOPES.includes(recordScope)) return void 0;
    if (recordScope === "project" && String(row.project_id ?? "") !== projectId) return void 0;
    if (String(row.org_id ?? "") !== domain.orgId || String(row.region ?? "") !== domain.regionId) return void 0;
    const revision = Number(row.revision);
    if (!Number.isSafeInteger(revision) || revision < 1) return void 0;
    return Object.freeze({
      revision,
      contentDigest: String(row.digest),
      scope: recordScope
    });
  };
}
var INBOX_PERSISTENT_REJECT_CODES = /* @__PURE__ */ new Set([
  CORRECTION_FACT_CONFLICT,
  CORRECTION_FACT_INVALID,
  IDEMPOTENCY_KEY_REUSED
]);
function applyFeedbackInboxDelivery(conn, delivery, apply) {
  return conn.transaction(() => {
    const parsed = parseFeedbackInboxDelivery(delivery);
    const keyRow = conn.query("SELECT event_id FROM feedback_inbox WHERE idempotency_key = ? FOR UPDATE", [parsed.idempotencyKey])[0];
    if (keyRow !== void 0 && keyRow !== null && asString(keyRow.event_id) !== parsed.eventId) {
      return {
        eventId: parsed.eventId,
        idempotencyKey: parsed.idempotencyKey,
        payloadDigest: parsed.payloadDigest,
        duplicate: false,
        applied: false,
        state: "REJECTED",
        errorCode: INBOX_PAYLOAD_CONFLICT
      };
    }
    const existing = conn.query("SELECT payload_digest, state, error_code FROM feedback_inbox WHERE event_id = ? FOR UPDATE", [parsed.eventId])[0];
    const decision = decideInboxDelivery(
      parsed,
      existing === void 0 || existing === null ? void 0 : {
        eventId: parsed.eventId,
        payloadDigest: asString(existing.payload_digest),
        state: asString(existing.state),
        ...existing.error_code !== null && existing.error_code !== void 0 ? { errorCode: asString(existing.error_code) } : {}
      }
    );
    if (decision.action === "REJECT") {
      return {
        eventId: parsed.eventId,
        idempotencyKey: parsed.idempotencyKey,
        payloadDigest: parsed.payloadDigest,
        duplicate: decision.duplicate,
        applied: false,
        state: "REJECTED",
        ...decision.errorCode ? { errorCode: decision.errorCode } : {}
      };
    }
    if (decision.action === "CONFIRM") {
      return {
        eventId: parsed.eventId,
        idempotencyKey: parsed.idempotencyKey,
        payloadDigest: parsed.payloadDigest,
        duplicate: true,
        applied: true,
        state: "APPLIED"
      };
    }
    if (existing === void 0 || existing === null) {
      conn.execute(
        "INSERT INTO feedback_inbox(event_id, idempotency_key, source_service, project_id, payload_digest, state) VALUES(?,?,?,?,?,?)",
        [parsed.eventId, parsed.idempotencyKey, parsed.sourceService, parsed.projectId ?? null, parsed.payloadDigest, "RECEIVED"]
      );
    }
    try {
      apply(parsed.payload);
      conn.execute("UPDATE feedback_inbox SET state = 'APPLIED', applied_at = now(), error_code = NULL WHERE event_id = ?", [parsed.eventId]);
      return {
        eventId: parsed.eventId,
        idempotencyKey: parsed.idempotencyKey,
        payloadDigest: parsed.payloadDigest,
        duplicate: decision.duplicate,
        applied: true,
        state: "APPLIED"
      };
    } catch (error) {
      if (!isCorrectionDeterministicRejection(error) || !INBOX_PERSISTENT_REJECT_CODES.has(error.code)) throw error;
      const errorCode = error.code.slice(0, 120);
      conn.execute("UPDATE feedback_inbox SET state = 'REJECTED', error_code = ? WHERE event_id = ?", [errorCode, parsed.eventId]);
      return {
        eventId: parsed.eventId,
        idempotencyKey: parsed.idempotencyKey,
        payloadDigest: parsed.payloadDigest,
        duplicate: decision.duplicate,
        applied: false,
        state: "REJECTED",
        errorCode
      };
    }
  });
}

// src/pg/store/experience-pattern.ts
var PATTERN_REVISION_CONFLICT = "PATTERN_REVISION_CONFLICT";
var PATTERN_SCOPE_REQUIRED = "PATTERN_SCOPE_REQUIRED";
var EXPERIENCE_PATTERN_VERSION = "experience-pattern/v1";
function patternInvalid() {
  throw new Error(PATTERN_SCHEMA_INVALID);
}
function asString2(value) {
  return typeof value === "string" ? value : String(value);
}
function asNumber2(value) {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isSafeInteger(parsed)) patternInvalid();
  return parsed;
}
function jsonValue(value) {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return patternInvalid();
  }
}
var PATTERN_PHYSICAL_NAMESPACE = "#epv1#";
function encodePhysicalPatternId(scope, patternId) {
  return `${PATTERN_PHYSICAL_NAMESPACE}${scope.orgId}#${scope.regionId}#${scope.projectId}#${patternId}`;
}
function legacyEncodedPatternId(scope, patternId, shared) {
  return `${PATTERN_PHYSICAL_NAMESPACE}${shared ? "S" : "P"}#${scope.orgId}#${scope.regionId}#${scope.projectId}#${patternId}`;
}
function decodePhysicalPatternId(storedId, scope) {
  if (!storedId.startsWith(PATTERN_PHYSICAL_NAMESPACE)) return storedId;
  const parts = storedId.slice(PATTERN_PHYSICAL_NAMESPACE.length).split("#");
  let orgId;
  let regionId;
  let projectId;
  let businessId;
  if (parts.length === 5 && (parts[0] === "S" || parts[0] === "P")) {
    const [mode, org, region, project, business] = parts;
    if (mode === "S" !== (scope.shared === true)) patternInvalid();
    [orgId, regionId, projectId, businessId] = [org, region, project, business];
  } else if (parts.length === 4) {
    [orgId, regionId, projectId, businessId] = parts;
  } else {
    patternInvalid();
  }
  if (!orgId || !regionId || !projectId || !businessId || orgId !== scope.orgId || regionId !== scope.regionId || projectId !== scope.projectId) {
    patternInvalid();
  }
  return businessId;
}
function scopeColumnsOf(row) {
  return {
    orgId: asString2(row.scope_org_id),
    regionId: asString2(row.scope_region_id),
    projectId: asString2(row.scope_project_id),
    shared: row.scope_shared === true
  };
}
function sameIdentityDomain(rowScope, pattern) {
  return rowScope.orgId === pattern.scope.orgId && rowScope.regionId === pattern.scope.regionId && rowScope.projectId === pattern.scope.projectId;
}
function rowToPattern(row) {
  const columns = scopeColumnsOf(row);
  const scope = {
    orgId: columns.orgId,
    regionId: columns.regionId,
    projectId: columns.projectId,
    shared: columns.shared,
    sceneId: asString2(row.scope_scene_id),
    roleScope: jsonValue(row.role_scope)
  };
  const correctionMapping = jsonValue(row.correction_mapping);
  return {
    schemaVersion: asString2(row.schema_version),
    patternId: decodePhysicalPatternId(asString2(row.pattern_id), columns),
    revision: asNumber2(row.revision),
    sourceCaseIds: jsonValue(row.source_case_ids),
    scope,
    riskLevel: asString2(row.risk_level),
    condition: jsonValue(row.condition),
    why: asString2(row.why),
    how: asString2(row.how),
    counterexamples: jsonValue(row.counterexamples),
    invalidWhen: jsonValue(row.invalid_when),
    validFrom: asString2(row.valid_from),
    expiresAt: asString2(row.expires_at),
    evidenceRefs: jsonValue(row.evidence_refs),
    conflictsWith: jsonValue(row.conflicts_with),
    correctionMapping,
    validationStrategy: asString2(row.validation_strategy),
    limitations: jsonValue(row.limitations),
    syntheticCases: jsonValue(row.synthetic_cases),
    status: asString2(row.status)
  };
}
function patternRowKind(row) {
  const schema = row.schema_version;
  if (schema === void 0 || schema === null || typeof schema !== "string" || schema.trim() === "") patternInvalid();
  if (schema !== EXPERIENCE_PATTERN_VERSION) throw new Error(PATTERN_SCHEMA_UNSUPPORTED);
  const legacy = row.legacy;
  if (typeof legacy !== "boolean") patternInvalid();
  return legacy ? "legacy" : "v1";
}
var PATTERN_COLUMNS = `schema_version, pattern_id, revision, source_case_ids, scope_org_id, scope_region_id,
  scope_project_id, scope_shared, scope_scene_id, role_scope, risk_level, condition, why, how,
  counterexamples, invalid_when, valid_from, expires_at, evidence_refs, conflicts_with,
  correction_mapping, validation_strategy, limitations, synthetic_cases, status, legacy`;
function patternParams(pattern, legacy) {
  return [
    pattern.schemaVersion,
    encodePhysicalPatternId(pattern.scope, pattern.patternId),
    pattern.revision,
    JSON.stringify(pattern.sourceCaseIds),
    pattern.scope.orgId,
    pattern.scope.regionId,
    pattern.scope.projectId,
    pattern.scope.shared,
    pattern.scope.sceneId,
    JSON.stringify(pattern.scope.roleScope),
    pattern.riskLevel,
    JSON.stringify(pattern.condition),
    pattern.why,
    pattern.how,
    JSON.stringify(pattern.counterexamples),
    JSON.stringify(pattern.invalidWhen),
    pattern.validFrom,
    pattern.expiresAt,
    JSON.stringify(pattern.evidenceRefs),
    JSON.stringify(pattern.conflictsWith),
    JSON.stringify(pattern.correctionMapping),
    pattern.validationStrategy,
    JSON.stringify(pattern.limitations),
    JSON.stringify(pattern.syntheticCases),
    pattern.status,
    legacy
  ];
}
function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
}
function physicalIdentityKeys(pattern) {
  return [
    encodePhysicalPatternId(pattern.scope, pattern.patternId),
    legacyEncodedPatternId(pattern.scope, pattern.patternId, false),
    legacyEncodedPatternId(pattern.scope, pattern.patternId, true),
    pattern.patternId
  ];
}
function insertPattern(conn, input) {
  return conn.transaction(() => {
    const pattern = parseExperiencePatternV1(input);
    const keys = physicalIdentityKeys(pattern);
    const selectSql = `SELECT * FROM knowledge_experience_patterns WHERE pattern_id IN (${keys.map(() => "?").join(", ")}) AND revision = ? ORDER BY pattern_id = ? DESC FOR UPDATE`;
    const selectParams = [...keys, pattern.revision, keys[0]];
    const resolve2 = (rows) => {
      let matched;
      for (const row of rows) {
        if (!sameIdentityDomain(scopeColumnsOf(row), pattern)) continue;
        if (patternRowKind(row) === "legacy") throw new Error(PATTERN_REVISION_CONFLICT);
        const held = rowToPattern(row);
        if (canonicalJson(held) !== canonicalJson(pattern)) throw new Error(PATTERN_REVISION_CONFLICT);
        matched ??= held;
      }
      return matched !== void 0 ? { record: matched, duplicate: true } : void 0;
    };
    const existing = resolve2(conn.query(selectSql, selectParams));
    if (existing) return existing;
    const inserted = conn.execute(
      `INSERT INTO knowledge_experience_patterns(${PATTERN_COLUMNS}) VALUES(${PATTERN_COLUMNS.split(",").map(() => "?").join(",")}) ON CONFLICT (pattern_id, revision) DO NOTHING`,
      patternParams(pattern, false)
    );
    if (inserted === 1) return { record: pattern, duplicate: false };
    const raced = resolve2(conn.query(selectSql, selectParams));
    if (raced) return raced;
    throw new Error(PATTERN_REVISION_CONFLICT);
  });
}
var PATTERN_FILTER_KEYS = /* @__PURE__ */ new Set(["orgId", "regionId", "patternId", "sceneId", "projectId", "shared", "status"]);
function listPatterns(conn, filter) {
  if (!filter || typeof filter !== "object" || Array.isArray(filter)) throw new Error(PATTERN_SCOPE_REQUIRED);
  for (const key of Object.keys(filter)) {
    if (!PATTERN_FILTER_KEYS.has(key)) patternInvalid();
  }
  if (typeof filter.orgId !== "string" || filter.orgId.trim() === "" || typeof filter.regionId !== "string" || filter.regionId.trim() === "" || typeof filter.projectId !== "string" || filter.projectId.trim() === "") {
    throw new Error(PATTERN_SCOPE_REQUIRED);
  }
  const clauses = ["scope_org_id = ?", "scope_region_id = ?", "scope_project_id = ?"];
  const params = [filter.orgId, filter.regionId, filter.projectId];
  const optionalColumns = [
    ["sceneId", "scope_scene_id"],
    ["status", "status"]
  ];
  for (const [key, column] of optionalColumns) {
    const value = filter[key];
    if (value === void 0) continue;
    if (typeof value !== "string" || value.trim() === "") throw new Error(PATTERN_SCOPE_REQUIRED);
    clauses.push(`${column} = ?`);
    params.push(value);
  }
  if (filter.shared !== void 0) {
    if (typeof filter.shared !== "boolean") throw new Error(PATTERN_SCOPE_REQUIRED);
    clauses.push("scope_shared = ?");
    params.push(filter.shared);
  }
  const rows = conn.query(
    `SELECT ${PATTERN_COLUMNS} FROM knowledge_experience_patterns WHERE ${clauses.join(" AND ")} ORDER BY pattern_id, revision`,
    params
  );
  const out = [];
  const seen = /* @__PURE__ */ new Map();
  for (const row of rows) {
    const columnsOfRow = scopeColumnsOf(row);
    if (columnsOfRow.orgId !== filter.orgId || columnsOfRow.regionId !== filter.regionId || columnsOfRow.projectId !== filter.projectId) continue;
    if (filter.sceneId !== void 0 && asString2(row.scope_scene_id) !== filter.sceneId) continue;
    if (filter.status !== void 0 && asString2(row.status) !== filter.status) continue;
    if (filter.shared !== void 0 && columnsOfRow.shared !== filter.shared) continue;
    const stored = asString2(row.pattern_id);
    const businessId = stored.startsWith(PATTERN_PHYSICAL_NAMESPACE) ? decodePhysicalPatternId(stored, columnsOfRow) : stored;
    if (filter.patternId !== void 0 && businessId !== filter.patternId) continue;
    const identity = `${columnsOfRow.orgId}|${columnsOfRow.regionId}|${columnsOfRow.projectId}|${businessId}|${asString2(row.revision)}`;
    const kind = patternRowKind(row);
    const value = () => kind === "v1" ? rowToPattern(row) : toLegacyView({ ...row, source_case_ids: jsonValue(row.source_case_ids) });
    if (seen.has(identity)) {
      const index = seen.get(identity);
      if (stored === encodePhysicalPatternId(columnsOfRow, businessId)) out[index] = value();
      continue;
    }
    seen.set(identity, out.length);
    out.push(value());
  }
  return out;
}
function conflictCheck(conn, input) {
  const pattern = parseExperiencePatternV1(input);
  const active = [];
  for (const row of conn.query(
    `SELECT ${PATTERN_COLUMNS} FROM knowledge_experience_patterns WHERE status = 'ACTIVE' AND scope_org_id = ? AND scope_region_id = ? AND (scope_project_id = ? OR (scope_shared = true AND ? = true)) ORDER BY pattern_id, revision`,
    [pattern.scope.orgId, pattern.scope.regionId, pattern.scope.projectId, pattern.scope.shared === true]
  )) {
    if (patternRowKind(row) === "legacy") continue;
    active.push(rowToPattern(row));
  }
  return applyConflictCheck(pattern, active);
}

// src/pg/store/backup.ts
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync as existsSync3, readdirSync, statSync as statSync2 } from "node:fs";
import { join as join3 } from "node:path";
var pgBinEnv = "EC_CLINICAL_PG_BIN";
var cachedBinDir;
function pgBinDir() {
  if (cachedBinDir !== void 0) return cachedBinDir;
  const configured = process.env[pgBinEnv] ?? process.env.PG_BIN;
  const exe = process.platform === "win32" ? "pg_dump.exe" : "pg_dump";
  if (configured && existsSync3(join3(configured, exe))) {
    cachedBinDir = configured;
    return configured;
  }
  try {
    execFileSync(exe, ["--version"], { stdio: "ignore" });
    cachedBinDir = "";
    return "";
  } catch {
  }
  if (process.platform === "win32") {
    const root = "C:/Program Files/PostgreSQL";
    const versions = existsSync3(root) ? readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort((left, right) => right.localeCompare(left, void 0, { numeric: true })) : [];
    for (const version of versions) {
      const candidate = join3(root, version, "bin");
      if (existsSync3(join3(candidate, exe))) {
        cachedBinDir = candidate;
        return candidate;
      }
    }
  }
  throw new Error(`KNOWLEDGE_BACKUP_PG_TOOL_NOT_FOUND: pg_dump not found on PATH; set ${pgBinEnv} to the PostgreSQL bin directory`);
}
var pgTool = (name) => {
  const dir = pgBinDir();
  const exe = process.platform === "win32" ? `${name}.exe` : name;
  return dir === "" ? exe : join3(dir, exe);
};
function isDirectoryTarget(targetPath) {
  try {
    return statSync2(targetPath).isDirectory();
  } catch {
    return /[\\/]$/.test(targetPath);
  }
}
function splitConnectionString(connectionString) {
  const parts = [];
  let password;
  let rest = connectionString;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(connectionString)) {
    const url = new URL(connectionString);
    if (url.hostname) parts.push(`host=${url.hostname}`);
    if (url.port) parts.push(`port=${url.port}`);
    if (url.username) parts.push(`user=${decodeURIComponent(url.username)}`);
    if (url.password) password = decodeURIComponent(url.password);
    const database = url.pathname.replace(/^\//, "");
    if (database) parts.push(`dbname=${database}`);
    for (const [key, value] of url.searchParams) {
      if (key === "password") password = value;
      else parts.push(`${key}=${value}`);
    }
    return { conninfo: parts.join(" "), password };
  }
  rest = connectionString.replace(/(^|\s)password\s*=\s*('([^']*)'|[^\s]*)/i, (_match, lead, raw, quoted) => {
    password = quoted ?? raw.replace(/^'|'$/g, "");
    return lead;
  });
  return { conninfo: rest.trim().replace(/\s+/g, " "), password };
}
function backup(_conn, targetPath, connectionString) {
  const url = connectionString ?? process.env.KNOWLEDGE_PG_URL ?? process.env.DATABASE_URL;
  if (!url) throw new Error("KNOWLEDGE_BACKUP_CONNECTION_REQUIRED");
  const { conninfo, password } = splitConnectionString(url);
  const format = isDirectoryTarget(targetPath) ? "directory" : "custom";
  const env = password ? { ...process.env, PGPASSWORD: password } : process.env;
  const result = spawnSync(
    pgTool("pg_dump"),
    [`--format=${format}`, "--no-owner", "--no-privileges", "--file", targetPath, "--dbname", conninfo],
    { env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }
  );
  if (result.error) throw new Error(`KNOWLEDGE_BACKUP_PG_DUMP_FAILED: ${result.error.message}`);
  if (result.status !== 0) {
    const stderr = (result.stderr ?? "").trim().split(/\r?\n/).slice(-10).join("\n");
    throw new Error(`KNOWLEDGE_BACKUP_PG_DUMP_FAILED: ${stderr || `exit ${result.status}`}`);
  }
}

// src/pg/store/taxonomy.ts
var TERM_FIELDS = /* @__PURE__ */ new Set(["taxonomyVersion", "namespace", "termId", "dimension", "parentTermId", "primaryLanguage", "names", "aliases", "owner"]);
var RESOLVE_FIELDS = /* @__PURE__ */ new Set(["taxonomyVersion", "namespace", "alias", "dimension"]);
var LIST_FIELDS = /* @__PURE__ */ new Set(["taxonomyVersion", "namespace"]);
function taxonomyError(code, message) {
  return Object.assign(new Error(message), { code });
}
function termKey(value) {
  return value.normalize("NFKC").trim().toLowerCase();
}
function assertClosedKeys3(input, allowed, code) {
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
function loadNamespaceTerms(conn, taxonomyVersion, namespace) {
  const rows = namespace === void 0 ? conn.query("SELECT namespace, term_id, dimension, names, aliases FROM taxonomy_terms WHERE taxonomy_version=?", [taxonomyVersion]) : conn.query("SELECT namespace, term_id, dimension, names, aliases FROM taxonomy_terms WHERE taxonomy_version=? AND namespace=?", [taxonomyVersion, namespace]);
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
  assertClosedKeys3(term, TERM_FIELDS, "TAXONOMY_TERM_FIELD_UNKNOWN");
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
function assertTermAbsent(conn, term) {
  const row = conn.query("SELECT 1 FROM taxonomy_terms WHERE taxonomy_version=? AND namespace=? AND term_id=?", [term.taxonomyVersion, term.namespace, term.termId])[0];
  if (row !== void 0) throw taxonomyError("TAXONOMY_TERM_EXISTS", `\u672F\u8BED\u5DF2\u767B\u8BB0: ${term.namespace}/${term.termId}@${term.taxonomyVersion}`);
}
function assertAliasesFree(conn, term) {
  const claimed = /* @__PURE__ */ new Map();
  for (const row of loadNamespaceTerms(conn, term.taxonomyVersion, term.namespace)) {
    for (const key of row.keys) claimed.set(key, row.termId);
  }
  for (const key of termKeys(term)) {
    const holder = claimed.get(key);
    if (holder !== void 0) throw taxonomyError("TAXONOMY_ALIAS_CONFLICT", `\u522B\u540D\u51B2\u7A81: \u300C${key}\u300D\u5DF2\u5F52\u5C5E ${holder}`);
  }
}
function registerTaxonomyTerm(conn, term, actor) {
  validateTermInput(term, actor);
  conn.transaction(() => {
    conn.query("SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?))", [term.taxonomyVersion, term.namespace]);
    assertTermAbsent(conn, term);
    assertAliasesFree(conn, term);
    conn.execute(
      `INSERT INTO taxonomy_terms(
        taxonomy_version, namespace, term_id, dimension, parent_term_id, primary_language, names, aliases, status, replaced_by, owner, issued_by
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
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
      ]
    );
  });
}
function listTaxonomyTerms(conn, query) {
  assertClosedKeys3(query, LIST_FIELDS, "TAXONOMY_LIST_FIELD_UNKNOWN");
  requireTexts2([[query.taxonomyVersion, "taxonomyVersion"]], "TAXONOMY_TERM_FIELD_MISSING");
  if (query.namespace !== void 0) requireTexts2([[query.namespace, "namespace"]], "TAXONOMY_TERM_FIELD_MISSING");
  const rows = query.namespace === void 0 ? conn.query(
    "SELECT taxonomy_version,namespace,term_id,dimension,parent_term_id,primary_language,names,aliases,status,replaced_by,owner,issued_by FROM taxonomy_terms WHERE taxonomy_version=? ORDER BY namespace,term_id",
    [query.taxonomyVersion]
  ) : conn.query(
    "SELECT taxonomy_version,namespace,term_id,dimension,parent_term_id,primary_language,names,aliases,status,replaced_by,owner,issued_by FROM taxonomy_terms WHERE taxonomy_version=? AND namespace=? ORDER BY term_id",
    [query.taxonomyVersion, query.namespace]
  );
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
function resolveTaxonomyTerm(conn, query) {
  assertClosedKeys3(query, RESOLVE_FIELDS, "TAXONOMY_RESOLVE_FIELD_UNKNOWN");
  requireTexts2(
    [
      [query.taxonomyVersion, "taxonomyVersion"],
      [query.alias, "alias"]
    ],
    "TAXONOMY_TERM_FIELD_MISSING"
  );
  let matches = loadNamespaceTerms(conn, query.taxonomyVersion, query.namespace).filter((row) => row.keys.includes(termKey(query.alias)));
  if (query.dimension !== void 0) matches = matches.filter((row) => row.dimension === query.dimension);
  const candidates = [...new Set(matches.map((row) => row.termId))].sort();
  if (candidates.length === 1) return { status: "resolved", termId: candidates[0] };
  if (candidates.length === 0) return { status: "unknown" };
  return { status: "ambiguous", candidates };
}

// src/pg/store/profile-correction.ts
function profileError3(code, message) {
  return Object.assign(new Error(message), { code });
}
function correctionInputDigest(baseRevision, field, value, evidence) {
  return digest({ baseRevision, field, value, evidence });
}
function existingCorrection(conn, projectId, revision) {
  const audit = conn.query(
    "SELECT sequence FROM profile_audit WHERE project_id=? AND revision=? AND action='correct' ORDER BY sequence DESC LIMIT 1",
    [projectId, revision]
  )[0];
  return {
    projectId,
    revision,
    auditSequence: audit ? Number(audit.sequence) : 0,
    learningCaseId: ""
  };
}
function applyProfileCorrection(conn, input) {
  identifier(input.projectId);
  identifier(input.actor);
  if (!PROFILE_FIELD_KEYS.includes(input.field)) throw profileError3("PROFILE_FIELD_INVALID", `\u672A\u77E5\u6863\u6848\u5B57\u6BB5: ${String(input.field)}`);
  if (typeof input.value !== "string" || !input.value.trim() || input.value.length > 512)
    throw profileError3("PROFILE_INVALID", "\u66F4\u6B63\u503C\u5FC5\u987B\u4E3A\u975E\u7A7A\u4E14\u4E0D\u8D85\u8FC7 512 \u5B57\u7B26\u7684\u5B57\u7B26\u4E32");
  if (typeof input.reason !== "string" || !input.reason.trim() || input.reason.length > 512)
    throw profileError3("PROFILE_INVALID", "\u66F4\u6B63\u539F\u56E0\u5FC5\u987B\u4E3A\u975E\u7A7A\u4E14\u4E0D\u8D85\u8FC7 512 \u5B57\u7B26\u7684\u5B57\u7B26\u4E32");
  const evidence = parseProfileEvidence(input.evidence);
  if (!evidence.length) throw profileError3("PROFILE_INVALID", "\u66F4\u6B63\u5FC5\u987B\u5E26\u81F3\u5C11\u4E00\u6761\u8BC1\u636E\u4F4D\u7F6E");
  if (!Number.isSafeInteger(input.baseRevision) || input.baseRevision < 1)
    throw profileError3("PROFILE_REVISION_INVALID", "baseRevision \u5FC5\u987B\u4E3A\u6B63\u6574\u6570");
  const inputDigest = correctionInputDigest(input.baseRevision, input.field, input.value, evidence);
  return conn.transaction(() => {
    const existing = conn.query("SELECT revision FROM project_profiles WHERE project_id=? AND input_digest=?", [input.projectId, inputDigest])[0];
    if (existing) return existingCorrection(conn, input.projectId, Number(existing.revision));
    const base = conn.query(
      "SELECT document,protocol_version,als_version FROM project_profiles WHERE project_id=? AND revision=?",
      [input.projectId, input.baseRevision]
    )[0];
    if (!base || typeof base.document !== "string") throw profileError3("PROFILE_REVISION_NOT_FOUND", `\u57FA\u7EBF\u4FEE\u8BA2\u4E0D\u5B58\u5728: ${input.projectId}@${input.baseRevision}`);
    let baseRaw;
    try {
      baseRaw = JSON.parse(String(base.document));
    } catch {
      throw profileError3("PROFILE_DOCUMENT_CORRUPT", `\u6863\u6848\u4FEE\u8BA2 ${input.projectId}@${input.baseRevision} \u6587\u6863\u4E0D\u53EF\u89E3\u6790`);
    }
    const baseDocument = parseProjectProfile(baseRaw);
    const nextRevision = Number(conn.query("SELECT COALESCE(MAX(revision),0) AS max_revision FROM project_profiles WHERE project_id=?", [input.projectId])[0]?.max_revision ?? 0) + 1;
    const document = { ...baseDocument, [input.field]: { value: input.value, confidence: "high", evidence } };
    const now = (/* @__PURE__ */ new Date()).toISOString();
    conn.execute(
      "INSERT INTO project_profiles(project_id,revision,document,input_digest,protocol_version,als_version,status,actor,created_at) VALUES(?,?,?,?,?,?,?,?,?)",
      [
        input.projectId,
        nextRevision,
        canonical(document),
        inputDigest,
        typeof base.protocol_version === "string" ? base.protocol_version : "",
        typeof base.als_version === "string" ? base.als_version : "",
        "draft",
        input.actor,
        now
      ]
    );
    const auditSequence = Number(
      conn.query(
        "INSERT INTO profile_audit(project_id,revision,action,field,actor,reason,created_at) VALUES(?,?,?,?,?,?,?) RETURNING sequence",
        [input.projectId, nextRevision, "correct", input.field, input.actor, input.reason, now]
      )[0]?.sequence ?? 0
    );
    return {
      projectId: input.projectId,
      revision: nextRevision,
      auditSequence,
      // V2.1：旧学习个案已删除，更正不再写学习个案。
      learningCaseId: ""
    };
  });
}

// src/pg/store/revocation-watermark.ts
function regionRevocationState(conn, orgId, region) {
  const row = conn.query(
    "SELECT COUNT(*) AS revocations, COALESCE(MAX(watermark),0) AS floor FROM knowledge_release_tombstones WHERE org_id=? AND region=?",
    [orgId, region]
  )[0];
  const recorded = conn.query("SELECT watermark FROM knowledge_region_watermarks WHERE org_id=? AND region=?", [orgId, region])[0];
  return {
    revocations: Number(row?.revocations ?? 0),
    floor: Number(row?.floor ?? 0),
    ...recorded !== void 0 ? { watermark: Number(recorded.watermark) } : {},
    enrolled: recorded !== void 0
  };
}
function regionWatermarkRecord(conn, orgId, region, watermark, recordedAt) {
  if (!Number.isSafeInteger(watermark) || watermark < 0) throw new Error("KNOWLEDGE_WATERMARK_INVALID");
  const raised = conn.execute(
    "INSERT INTO knowledge_region_watermarks(org_id,region,watermark,recorded_at) VALUES(?,?,?,?) ON CONFLICT(org_id,region) DO UPDATE SET watermark=excluded.watermark, recorded_at=excluded.recorded_at WHERE excluded.watermark > knowledge_region_watermarks.watermark",
    [orgId, region, watermark, recordedAt]
  ) === 1;
  const current = conn.query("SELECT watermark FROM knowledge_region_watermarks WHERE org_id=? AND region=?", [orgId, region])[0];
  return { watermark: Number(current?.watermark ?? watermark), raised };
}

// src/pg/store/retrieval-calls.ts
var RETRIEVAL_CALL_INVALID = "RETRIEVAL_CALL_INVALID";
function isBlank3(value) {
  return value.trim() === "";
}
function retrievalCallRecord(conn, call, tenant) {
  if (!call || isBlank3(call.callId) || isBlank3(call.runId) || isBlank3(call.roleId)) {
    throw new Error(RETRIEVAL_CALL_INVALID);
  }
  const changes = conn.execute(
    "INSERT INTO knowledge_retrieval_calls(call_id,org_id,region,run_id,role_id,bind_id,snapshot_digest,query,filters,dictionary_version,retrieval_version,result_digest,hits,loaded,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(call_id) DO NOTHING",
    [
      call.callId,
      tenant?.orgId ?? "",
      tenant?.region ?? "",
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
    ]
  );
  return changes === 1;
}
function retrievalCallsFor(conn, runId, tenant) {
  if (isBlank3(runId)) throw new Error(RETRIEVAL_CALL_INVALID);
  const sql = tenant === void 0 ? "SELECT * FROM knowledge_retrieval_calls WHERE run_id=? ORDER BY created_at,call_id" : "SELECT * FROM knowledge_retrieval_calls WHERE run_id=? AND org_id=? AND region=? ORDER BY created_at,call_id";
  return conn.query(sql, tenant === void 0 ? [runId] : [runId, tenant.orgId ?? "", tenant.region ?? ""]).map((row) => ({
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

// src/pg/store/change-impact.ts
import { randomUUID as randomUUID5 } from "node:crypto";
function recordChangeImpact(conn, input) {
  const record = get(conn, input.knowledgeId, input.revision);
  if (!record) return false;
  const namespace = { orgId: record.orgId ?? "", region: record.region ?? "" };
  const affectedReleaseIds = record.pluginId === void 0 ? [] : conn.query(
    "SELECT release_id, entries FROM knowledge_releases WHERE org_id=? AND region=? AND plugin_id=? AND state='CURRENT' ORDER BY created_at DESC,release_id LIMIT 50",
    [record.orgId ?? "", record.region ?? "", record.pluginId]
  ).filter((row) => {
    const entries = JSON.parse(String(row.entries));
    return entries.some((entry) => entry.knowledgeId === input.knowledgeId && entry.revision === (input.affectedRevision ?? input.revision));
  }).map((row) => String(row.release_id));
  return conn.transaction(() => {
    const written = impactIndexInsert(conn, {
      orgId: record.orgId ?? "default",
      region: record.region ?? "default",
      impactId: randomUUID5(),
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
      const request = {
        requestId: randomUUID5(),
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
      };
      const existing = conn.query(
        "SELECT request_id FROM knowledge_revalidation_requests WHERE knowledge_id=? AND revision=? AND org_id=? AND region=? AND state='OPEN'",
        [input.knowledgeId, input.revision, namespace.orgId, namespace.region]
      )[0];
      if (existing === void 0) {
        conn.execute(
          "INSERT INTO knowledge_revalidation_requests(request_id,org_id,region,plugin_id,knowledge_id,revision,reason_code,note,requested_by,state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
          [
            request.requestId,
            request.orgId,
            request.region,
            request.pluginId,
            request.knowledgeId,
            request.revision,
            request.reasonCode,
            request.note ?? null,
            request.requestedBy,
            request.state,
            request.createdAt
          ]
        );
        event(conn, conn.anchorState, input.knowledgeId, input.revision, "REVALIDATION_REQUESTED", {
          requestId: request.requestId,
          reasonCode: "OUTDATED",
          requestedBy: input.actor
        }, namespace);
      }
    }
    return !written.duplicate;
  });
}

// src/pg/store/business-owners.ts
import { createHash as createHash7 } from "node:crypto";
function bindingIdOf(input, purpose, orgId, region) {
  return createHash7("sha256").update(canonical({ projectId: input.projectId, owner: input.owner, purpose, orgId, region })).digest("hex");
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
function decode3(row) {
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
function createBusinessOwnerBindingStore(conn) {
  const ownersFor = (projectId, purpose) => {
    const today = (/* @__PURE__ */ new Date()).toISOString().slice(0, 10);
    const rows = purpose === void 0 ? conn.query(
      `SELECT DISTINCT owner FROM business_owner_bindings
         WHERE project_id=? AND revoked_at IS NULL AND (valid_until IS NULL OR valid_until>=?) ORDER BY owner`,
      [projectId, today]
    ) : conn.query(
      `SELECT DISTINCT owner FROM business_owner_bindings
         WHERE project_id=? AND revoked_at IS NULL AND (valid_until IS NULL OR valid_until>=?)
           AND (purpose='' OR purpose=?) ORDER BY owner`,
      [projectId, today, purpose]
    );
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
      conn.execute(
        `INSERT INTO business_owner_bindings(binding_id,project_id,owner,purpose,org_id,region,bound_by,bound_at,valid_until,revoked_at)
         VALUES(?,?,?,?,?,?,?,?,?,NULL)
         ON CONFLICT(binding_id) DO UPDATE SET
           bound_by=excluded.bound_by,bound_at=excluded.bound_at,valid_until=excluded.valid_until,revoked_at=NULL`,
        [bindingId, projectId, owner, purpose, orgId, region, boundBy, at, validUntil]
      );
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
      return conn.execute(
        "UPDATE business_owner_bindings SET revoked_at=? WHERE project_id=? AND owner=? AND purpose=? AND revoked_at IS NULL",
        [at, projectId, owner, purpose]
      ) === 1;
    },
    ownersFor,
    list(filter = {}) {
      return conn.query("SELECT * FROM business_owner_bindings ORDER BY project_id,purpose,owner").map(decode3).filter((row) => (filter.projectId === void 0 || row.projectId === filter.projectId) && (filter.purpose === void 0 || row.purpose === filter.purpose || row.purpose === ""));
    },
    resolver() {
      return ownersFor;
    }
  };
}

// src/pg/store/list-states.ts
function listStatesLean(conn, states, tenant) {
  const stateList = [...new Set(states)];
  if (stateList.length === 0) return [];
  const orgClause = tenant?.orgId !== void 0 ? "AND COALESCE(r.org_id,'')=?" : "";
  const regionClause = tenant?.region !== void 0 ? "AND COALESCE(r.region,'')=?" : "";
  const args = [...stateList];
  if (tenant?.orgId !== void 0) args.push(tenant.orgId);
  if (tenant?.region !== void 0) args.push(tenant.region);
  const rows = conn.query(
    `SELECT r.id,r.revision,r.state,r.plugin_id,r.body FROM knowledge_revisions r WHERE r.state IN (${stateList.map(() => "?").join(",")})
      ${orgClause} ${regionClause} ORDER BY r.id,r.revision DESC`,
    args
  );
  return rows.map((row) => {
    let cardMeta = null;
    try {
      const parsed = JSON.parse(String(row.body));
      cardMeta = parsed?.cardMeta === void 0 ? null : parsed.cardMeta;
    } catch {
      cardMeta = null;
    }
    return {
      pluginId: String(row.plugin_id ?? ""),
      knowledgeId: String(row.id),
      revision: Number(row.revision),
      state: String(row.state),
      cardMeta
    };
  });
}

// src/pg/store/personal.ts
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
function personalSetting(conn, tenant, owner, pluginKey, key) {
  const row = conn.query(
    "SELECT * FROM personal_settings WHERE org_id=? AND region=? AND owner=? AND plugin_key=? AND key=?",
    [tenant.orgId ?? "", tenant.region ?? "", owner, pluginKey, key]
  )[0];
  return row ? decodeSetting(row) : void 0;
}
function personalSettingsForOwner(conn, tenant, owner) {
  return conn.query(
    "SELECT * FROM personal_settings WHERE org_id=? AND region=? AND owner=? AND state!='DELETED' ORDER BY plugin_key,key",
    [tenant.orgId ?? "", tenant.region ?? "", owner]
  ).map((row) => decodeSetting(row));
}
function personalSettingUpsert(conn, input, expectedRevision) {
  return conn.transaction(() => {
    const now = (/* @__PURE__ */ new Date()).toISOString();
    const existing = personalSetting(conn, input, input.owner, input.pluginKey, input.key);
    if (existing) {
      if (existing.state === "DELETED") {
        if (expectedRevision !== 0) throw new Error("PREFERENCE_REVISION_STALE");
      } else if (existing.revision !== expectedRevision) throw new Error("PREFERENCE_REVISION_STALE");
      const revision = existing.state === "DELETED" ? 1 : existing.revision + 1;
      conn.execute(
        "UPDATE personal_settings SET revision=?, value_json=?, state='ACTIVE', updated_at=? WHERE org_id=? AND region=? AND owner=? AND plugin_key=? AND key=?",
        [revision, canonical(input.value), now, input.orgId ?? "", input.region ?? "", input.owner, input.pluginKey, input.key]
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
    conn.execute(
      "INSERT INTO personal_settings(org_id,region,owner,plugin_key,key,revision,value_json,state,updated_at) VALUES(?,?,?,?,?,1,?,'ACTIVE',?)",
      [input.orgId ?? "", input.region ?? "", input.owner, input.pluginKey, input.key, canonical(input.value), now]
    );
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
function personalSettingSetState(conn, tenant, owner, pluginKey, key, state) {
  return conn.transaction(() => {
    const existing = personalSetting(conn, tenant, owner, pluginKey, key);
    if (!existing) throw new Error("PREFERENCE_NOT_FOUND");
    if (existing.state === state) return existing;
    const now = (/* @__PURE__ */ new Date()).toISOString();
    if (state === "DELETED") {
      conn.execute(
        "UPDATE personal_settings SET state='DELETED', value_json=NULL, revision=revision+1, updated_at=? WHERE org_id=? AND region=? AND owner=? AND plugin_key=? AND key=?",
        [now, tenant.orgId ?? "", tenant.region ?? "", owner, pluginKey, key]
      );
    } else {
      conn.execute(
        "UPDATE personal_settings SET state=?, updated_at=? WHERE org_id=? AND region=? AND owner=? AND plugin_key=? AND key=?",
        [state, now, tenant.orgId ?? "", tenant.region ?? "", owner, pluginKey, key]
      );
    }
    return personalSetting(conn, tenant, owner, pluginKey, key);
  });
}
function personalDraftInsert(conn, input) {
  const now = (/* @__PURE__ */ new Date()).toISOString();
  conn.execute(
    "INSERT INTO personal_drafts(draft_id,org_id,region,owner,plugin_id,revision,body,digest,state,created_at,updated_at) VALUES(?,?,?,?,?,1,?,?,'ACTIVE',?,?)",
    [
      input.draftId,
      input.orgId ?? "",
      input.region ?? "",
      input.owner,
      input.pluginId ?? null,
      canonical({ title: input.title, body: input.body, ...input.pluginId !== void 0 ? { pluginId: input.pluginId } : {} }),
      input.digest,
      now,
      now
    ]
  );
  return personalDraftGet(conn, input.draftId);
}
function personalDraftGet(conn, draftId) {
  const row = conn.query("SELECT * FROM personal_drafts WHERE draft_id=?", [draftId])[0];
  return row ? decodeDraft(row) : void 0;
}
function personalDraftsForOwner(conn, tenant, owner) {
  return conn.query(
    "SELECT * FROM personal_drafts WHERE org_id=? AND region=? AND owner=? AND state='ACTIVE' ORDER BY updated_at DESC,draft_id",
    [tenant.orgId ?? "", tenant.region ?? "", owner]
  ).map((row) => decodeDraft(row));
}
function personalDraftUpdate(conn, tenant, draftId, owner, expectedRevision, patch) {
  return conn.transaction(() => {
    const existing = personalDraftGet(conn, draftId);
    if (!existing || existing.owner !== owner || existing.state !== "ACTIVE" || existing.orgId !== (tenant.orgId ?? "") || existing.region !== (tenant.region ?? "")) throw new Error("PERSONAL_DRAFT_NOT_FOUND");
    if (existing.revision !== expectedRevision) throw new Error("PERSONAL_DRAFT_REVISION_STALE");
    const now = (/* @__PURE__ */ new Date()).toISOString();
    const body = canonical({
      title: patch.title,
      body: patch.body,
      ...existing.pluginId !== void 0 ? { pluginId: existing.pluginId } : {}
    });
    conn.execute("UPDATE personal_drafts SET revision=revision+1, body=?, digest=?, updated_at=? WHERE draft_id=?", [body, patch.digest, now, draftId]);
    return personalDraftGet(conn, draftId);
  });
}
function personalDraftDelete(conn, tenant, draftId, owner) {
  return conn.transaction(() => {
    const existing = personalDraftGet(conn, draftId);
    if (!existing || existing.owner !== owner || existing.orgId !== (tenant.orgId ?? "") || existing.region !== (tenant.region ?? "")) throw new Error("PERSONAL_DRAFT_NOT_FOUND");
    if (existing.state === "DELETED") return existing;
    conn.execute("UPDATE personal_drafts SET state='DELETED', updated_at=? WHERE draft_id=?", [(/* @__PURE__ */ new Date()).toISOString(), draftId]);
    return personalDraftGet(conn, draftId);
  });
}

// src/pg/store/profile-confirm.ts
function profileConfirmError(code, message) {
  return Object.assign(new Error(message), { code });
}
function rowToRecord3(projectId, revision, row) {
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
function readRevision(conn, projectId, revision) {
  const row = conn.query(
    "SELECT document,input_digest,protocol_version,als_version,status,actor,created_at FROM project_profiles WHERE project_id=? AND revision=?",
    [projectId, revision]
  )[0];
  return row ? rowToRecord3(projectId, revision, row) : void 0;
}
function confirmProjectProfile(conn, input) {
  identifier(input.projectId);
  identifier(input.actor);
  if (!Number.isSafeInteger(input.revision) || input.revision < 1)
    throw profileConfirmError("PROFILE_REVISION_INVALID", "revision \u5FC5\u987B\u4E3A\u6B63\u6574\u6570");
  if (typeof input.reason !== "string" || !input.reason.trim() || input.reason.length > 512)
    throw profileConfirmError("PROFILE_INVALID", "\u786E\u8BA4\u539F\u56E0\u5FC5\u987B\u4E3A\u975E\u7A7A\u4E14\u4E0D\u8D85\u8FC7 512 \u5B57\u7B26\u7684\u5B57\u7B26\u4E32");
  let confirmedInTx;
  conn.transaction(() => {
    const existing = readRevision(conn, input.projectId, input.revision);
    if (!existing) throw profileConfirmError("PROFILE_REVISION_NOT_FOUND", `\u6863\u6848\u4FEE\u8BA2\u4E0D\u5B58\u5728: ${input.projectId}@${input.revision}`);
    const maxRevision2 = Number(conn.query("SELECT COALESCE(MAX(revision),0) AS max_revision FROM project_profiles WHERE project_id=?", [input.projectId])[0]?.max_revision ?? 0);
    if (input.revision !== maxRevision2)
      throw profileConfirmError("PROFILE_REVISION_NOT_LATEST", `\u53EA\u6709\u6700\u65B0\u4FEE\u8BA2\u53EF\u786E\u8BA4: ${input.projectId}@${input.revision}`);
    if (existing.actor === input.actor) throw profileConfirmError("PROFILE_CONFIRM_SELF_APPROVAL", "\u672C\u4EBA\u4E0D\u80FD\u786E\u8BA4\u81EA\u5DF1\u4EA7\u51FA\u7684\u6863\u6848\u4FEE\u8BA2");
    if (existing.status === "confirmed") {
      confirmedInTx = existing;
      return;
    }
    const updated = conn.execute(
      "UPDATE project_profiles SET status='confirmed' WHERE project_id=? AND revision=? AND status='draft'",
      [input.projectId, input.revision]
    );
    if (updated !== 1) throw profileConfirmError("PROFILE_CONFIRM_CONFLICT", `\u6863\u6848\u4FEE\u8BA2\u72B6\u6001\u5DF2\u53D8\u5316\uFF0C\u786E\u8BA4\u88AB\u62D2\u7EDD: ${input.projectId}@${input.revision}`);
    conn.execute(
      "INSERT INTO profile_audit(project_id,revision,action,field,actor,reason,created_at) VALUES(?,?,?,?,?,?,?)",
      [input.projectId, input.revision, "confirm", "", input.actor, input.reason, (/* @__PURE__ */ new Date()).toISOString()]
    );
  });
  const confirmed = confirmedInTx ?? readRevision(conn, input.projectId, input.revision);
  if (!confirmed) throw profileConfirmError("PROFILE_REVISION_NOT_FOUND", `\u6863\u6848\u4FEE\u8BA2\u4E0D\u5B58\u5728: ${input.projectId}@${input.revision}`);
  return confirmed;
}
function profileAuditRows(conn, projectId, options = {}) {
  identifier(projectId);
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 50), 1), 200);
  return conn.query("SELECT * FROM profile_audit WHERE project_id=? ORDER BY sequence DESC LIMIT ?", [projectId, limit]);
}

// src/pg/pg-knowledge-store.ts
function translationIdentity(value) {
  return value.i18n?.translation === void 0 ? "" : canonical(value.i18n.translation);
}
var PROBE_SLICE_MS = 50;
var DEAD_FLAG = -1;
var WORKER_SOURCE = `
const { workerData } = require('node:worker_threads');
const { createRequire } = require('node:module');
const flag = new Int32Array(workerData.shared);
// \u4E3B\u7EBF\u7A0B\u963B\u585E\u5728 Atomics.wait \u65F6\u4E0D\u80FD\u5904\u7406 Worker \u7684 exit \u4E8B\u4EF6\u3002\u9A71\u52A8\u52A0\u8F7D\u5931\u8D25\u4E5F\u8981\u5524\u9192\u5B83\u3002
process.on('exit', () => {
  Atomics.store(flag, 0, ${DEAD_FLAG});
  Atomics.notify(flag, 0);
});
let sequence = 0;
const { Client } = createRequire(workerData.baseFile)(workerData.pgPath);
const port = workerData.port;
let client = null;
function serializeError(error) {
  return {
    message: error instanceof Error ? error.message : String(error),
    code: error && typeof error === 'object' ? error.code : undefined,
    constraint: error && typeof error === 'object' ? error.constraint : undefined,
    detail: error && typeof error === 'object' ? error.detail : undefined,
  };
}
async function run(op, payload) {
  switch (op) {
    case 'connect': {
      client = new Client({ connectionString: payload.connectionString });
      await client.connect();
      return true;
    }
    case 'query': {
      const result = await client.query(payload.sql, payload.params ?? []);
      return { rows: result.rows, rowCount: result.rowCount ?? 0, command: result.command };
    }
    case 'sql': {
      // \u65E0\u53C2\u6570\u7684\u7B80\u5355\u67E5\u8BE2\u534F\u8BAE\uFF1A\u5141\u8BB8\u4E00\u6761\u8C03\u7528\u643A\u5E26\u591A\u6761\u8BED\u53E5\uFF08bootstrap \u5EFA\u5E93/\u5E94\u7528 schema \u7528\uFF09\u3002
      const result = await client.query(payload.sql);
      return { rows: result.rows, rowCount: result.rowCount ?? 0, command: result.command };
    }
    case 'begin': await client.query('BEGIN'); return true;
    case 'commit': await client.query('COMMIT'); return true;
    case 'rollback': await client.query('ROLLBACK'); return true;
    case 'savepoint': await client.query('SAVEPOINT ' + payload.name); return true;
    case 'releaseSavepoint': await client.query('RELEASE SAVEPOINT ' + payload.name); return true;
    case 'rollbackToSavepoint': await client.query('ROLLBACK TO SAVEPOINT ' + payload.name); return true;
    case 'close': if (client) await client.end(); client = null; return true;
    default: throw new Error('unknown pg bridge op: ' + op);
  }
}
let queue = Promise.resolve();
port.on('message', (message) => {
  queue = queue.then(async () => {
    let reply;
    try { reply = { ok: true, result: await run(message.op, message.payload ?? {}) }; }
    catch (error) { reply = { ok: false, error: serializeError(error) }; }
    // \u5148\u5165\u961F\u518D\u901A\u77E5\u3002\u4E24\u79CD\u56DE\u5305\u90FD\u9012\u589E\u5E8F\u53F7\uFF1B31 \u4F4D\u5FAA\u73AF\uFF0C\u6C38\u4E0D\u4E0E\u6B7B\u4EA1\u6807\u8BB0 -1 \u91CD\u53E0\u3002
    port.postMessage(reply);
    sequence = (sequence + 1) & 0x7fffffff;
    Atomics.store(flag, 0, sequence);
    Atomics.notify(flag, 0);
  });
});
port.start();
`;
var DEFAULT_BRIDGE_TIMEOUT_MS = Number(process.env.PG_BRIDGE_TIMEOUT_MS) || 6e4;
var WRITER_LEASE_TTL_MS = 6e4;
var PgWorkerBridge = class {
  worker;
  port;
  flag;
  dead = false;
  closed = false;
  constructor(pgPath, connectionString) {
    const channel = new MessageChannel();
    this.port = channel.port1;
    const shared = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
    this.flag = new Int32Array(shared);
    this.worker = new Worker(WORKER_SOURCE, {
      eval: true,
      workerData: { port: channel.port2, shared, pgPath, baseFile: import.meta.url },
      transferList: [channel.port2],
      execArgv: []
    });
    this.worker.unref();
    this.worker.on("error", () => this.markDead());
    this.worker.on("exit", () => this.markDead());
    try {
      this.call("connect", { connectionString });
    } catch (error) {
      this.close();
      throw error;
    }
  }
  markDead() {
    if (this.dead) return;
    this.dead = true;
    Atomics.store(this.flag, 0, DEAD_FLAG);
    Atomics.notify(this.flag, 0);
  }
  call(op, payload, timeoutMs = DEFAULT_BRIDGE_TIMEOUT_MS) {
    if (this.closed) throw bridgeError("PG_BRIDGE_DEAD", "pg bridge is closed");
    if (this.dead) throw bridgeError("PG_BRIDGE_DEAD", "pg worker is no longer running");
    const deadline = Date.now() + timeoutMs;
    this.port.postMessage({ op, payload });
    for (; ; ) {
      const expected = Atomics.load(this.flag, 0);
      const received = receiveMessageOnPort(this.port);
      if (received) {
        const reply = received.message;
        if (reply.ok) return reply.result;
        const info = reply.error ?? { message: "PG_BRIDGE_ERROR" };
        const error = bridgeError(info.code ?? "PG_ERROR", info.message);
        Object.assign(error, { constraint: info.constraint });
        throw error;
      }
      if (expected === DEAD_FLAG || this.dead || this.worker.threadId === -1) {
        this.markDead();
        throw bridgeError("PG_BRIDGE_DEAD", "pg worker crashed while waiting for a reply");
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        this.terminate();
        throw bridgeError("PG_BRIDGE_TIMEOUT", `pg bridge timed out after ${timeoutMs}ms on op ${op}`);
      }
      Atomics.wait(this.flag, 0, expected, Math.min(remaining, PROBE_SLICE_MS));
    }
  }
  terminate() {
    this.markDead();
    void this.worker.terminate();
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.terminate();
    this.port.close();
  }
};
function bridgeError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}
var PgKnowledgeStore = class {
  db;
  connectionString;
  auditRetryLimit;
  bridgeTimeoutMs;
  conn;
  /** DE-02：下一轮验证回执独立服务端只读查证端口（仅由可信装配注入构造参数；不从请求取认证/事实）。 */
  nextRoundAuthority;
  closed = false;
  transactionDepth = 0;
  /** 写者租约：本实例的 owner 标识（writer_lease.owner）与是否持有租约（接管/已释放时不持有）。 */
  leaseOwner = randomUUID6();
  leaseHeld = false;
  /** 库外锚点面的进程内状态（sink / 装配期问题码 / 库标识缓存），由 anchors 域读写。 */
  anchorState = {};
  constructor(options = {}) {
    const connectionString = resolvePgConnectionString(options);
    this.connectionString = connectionString;
    this.nextRoundAuthority = options.nextRoundAuthority;
    const pgPath = resolvePgModulePath(options.pgModulePath);
    this.auditRetryLimit = options.auditRetryLimit ?? 50;
    this.bridgeTimeoutMs = options.bridgeTimeoutMs ?? DEFAULT_BRIDGE_TIMEOUT_MS;
    this.db = new PgWorkerBridge(pgPath, connectionString);
    this.conn = {
      query: (sql, params) => this.query(sql, params),
      execute: (sql, params) => this.execute(sql, params),
      transaction: (action) => this.transaction(action),
      auditRetryLimit: this.auditRetryLimit,
      anchorState: this.anchorState
    };
    try {
      const production = process.env.NODE_ENV === "production";
      const ensureOpeningSchema = () => {
        const structure = this.query(
          "SELECT to_regclass('knowledge_revisions') IS NOT NULL AS revisions, to_regclass('knowledge_audit_meta') IS NOT NULL AS audit_meta"
        )[0];
        if (structure?.revisions === true || structure?.audit_meta === true) {
          assertExistingCoreStructure(this.db);
        }
        if (production) {
          const privilege = this.query(`SELECT has_schema_privilege(current_schema(), 'CREATE') AS schema_create,
            coalesce((SELECT bool_and(pg_has_role(current_user, c.relowner, 'MEMBER'))
                      FROM pg_class c
                      WHERE c.oid IN (to_regclass('knowledge_revisions'), to_regclass('knowledge_audit_meta'))), true) AS owns_core`)[0];
          if (privilege?.schema_create !== true || privilege?.owns_core !== true) return;
        }
        applySchemaIfMissing(this.db);
      };
      if (!production) ensureOpeningSchema();
      const instanceOrgId = resolveInstanceOrg(this.conn, process.env.EC_KNOWLEDGE_INSTANCE_ORG_ID);
      Object.defineProperty(this.conn, "instanceOrgId", { value: instanceOrgId });
      if (production) ensureOpeningSchema();
      this.execute("INSERT INTO knowledge_audit_meta(key,value) VALUES('audit_legacy_watermark','0') ON CONFLICT(key) DO NOTHING");
      this.execute("INSERT INTO knowledge_audit_meta(key,value) VALUES('audit_max_sequence','0') ON CONFLICT(key) DO NOTHING");
      this.execute(
        "INSERT INTO knowledge_audit_meta(key,value) VALUES('audit_prev_hash_unique',?) ON CONFLICT(key) DO NOTHING",
        [hasPrevHashIndex(this.conn) ? "ok" : "duplicates"]
      );
      this.acquireWriterLease();
    } catch (error) {
      this.close();
      throw error;
    }
  }
  /** 只读快照/控制面装配用的连接契约（与各域分批函数同一口径；不暴露主类私有 query）。 */
  getConnection() {
    return this.conn;
  }
  query(sql, params = []) {
    return this.db.call("query", { sql: toPgPlaceholders(sql), params }, this.bridgeTimeoutMs).rows;
  }
  execute(sql, params = []) {
    const result = this.db.call("query", { sql: toPgPlaceholders(sql), params }, this.bridgeTimeoutMs);
    return result.rowCount;
  }
  close() {
    if (this.closed) return;
    if (this.transactionDepth === 0) this.releaseWriterLease();
    if (this.transactionDepth === 0) {
      try {
        this.db.call("close", {}, 5e3);
      } catch {
      }
    }
    this.closed = true;
    this.db.close();
  }
  /** 事务（可重入）：外层 BEGIN，内层 SAVEPOINT——嵌套失败只回滚到保存点，外层可选择继续或整体回滚。
   *  与 KnowledgeStore.transaction / control 包 PgConnection.transaction 同语义。 */
  transaction(action) {
    const { storeId, startProblem } = this.anchorState;
    if (this.transactionDepth > 0) {
      const savepoint = `sp_${this.transactionDepth}`;
      const anchorMark = (this.anchorState.pending ?? []).length;
      this.db.call("savepoint", { name: savepoint });
      this.transactionDepth++;
      try {
        const result = action();
        this.db.call("releaseSavepoint", { name: savepoint });
        return result;
      } catch (error) {
        Object.assign(this.anchorState, { storeId, startProblem });
        if (this.anchorState.pending) this.anchorState.pending.length = Math.min(this.anchorState.pending.length, anchorMark);
        try {
          this.db.call("rollbackToSavepoint", { name: savepoint });
          this.db.call("releaseSavepoint", { name: savepoint });
        } catch {
          this.db.terminate();
        }
        throw error;
      } finally {
        this.transactionDepth--;
      }
    }
    this.db.call("begin", {});
    this.transactionDepth = 1;
    try {
      const result = action();
      flushExternalAnchors(this.conn, this.anchorState);
      try {
        this.db.call("commit", {});
      } catch (error) {
        this.db.terminate();
        throw error;
      }
      return result;
    } catch (error) {
      Object.assign(this.anchorState, { storeId, startProblem, pending: void 0 });
      try {
        this.db.call("rollback", {}, 5e3);
      } catch {
        this.db.terminate();
      }
      throw error;
    } finally {
      this.transactionDepth = 0;
    }
  }
  /** 取写者租约（writer_lease 单行）：空表取 1 代；已释放接管并 epoch+1；未释放但已过期按接管记 expired。
   *  现租约未过期则不抢（多写者共存，写路径不做租约强制），本实例照常工作。
   *  writer_lease 由 schema-ladder.sql 建出，未应用该文件的库直接跳过。 */
  acquireWriterLease() {
    const present = this.query("SELECT to_regclass('writer_lease') AS present")[0]?.present;
    if (present === null || present === void 0) return;
    const now = Date.now();
    const at = new Date(now).toISOString();
    this.transaction(() => {
      const row = this.query("SELECT owner, epoch, released_at, expires_at FROM writer_lease WHERE lease_id = 1 FOR UPDATE")[0];
      if (row === void 0) {
        const claimed = this.execute(
          "INSERT INTO writer_lease(lease_id, owner, epoch, acquired_at, heartbeat_at, expires_at, released_at) VALUES(1, ?, 1, ?, ?, ?, NULL) ON CONFLICT(lease_id) DO NOTHING",
          [this.leaseOwner, at, at, now + WRITER_LEASE_TTL_MS]
        );
        if (claimed === 0) return;
        this.insertWriterHandoff(null, this.leaseOwner, 1, "acquired", at);
        this.leaseHeld = true;
        return;
      }
      const released = row.released_at !== null && row.released_at !== void 0;
      if (!released && Number(row.expires_at) >= now) return;
      const epoch = Number(row.epoch) + 1;
      this.execute(
        "UPDATE writer_lease SET owner = ?, epoch = ?, acquired_at = ?, heartbeat_at = ?, expires_at = ?, released_at = NULL WHERE lease_id = 1",
        [this.leaseOwner, epoch, at, at, now + WRITER_LEASE_TTL_MS]
      );
      this.insertWriterHandoff(row.owner === null ? null : String(row.owner), this.leaseOwner, epoch, released ? "acquired" : "expired", at);
      this.leaseHeld = true;
    });
  }
  /** 释放写者租约：仅当行仍归本实例且未释放时写 released_at，并记一条 released 交接。 */
  releaseWriterLease() {
    if (!this.leaseHeld) return;
    const at = (/* @__PURE__ */ new Date()).toISOString();
    try {
      this.transaction(() => {
        const changed = this.execute(
          "UPDATE writer_lease SET released_at = ? WHERE lease_id = 1 AND owner = ? AND released_at IS NULL",
          [at, this.leaseOwner]
        );
        if (changed === 0) return;
        const row = this.query("SELECT epoch FROM writer_lease WHERE lease_id = 1")[0];
        this.insertWriterHandoff(this.leaseOwner, this.leaseOwner, Number(row?.epoch ?? 1), "released", at);
      });
    } catch (error) {
      console.error(`writer lease release failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.leaseHeld = false;
    }
  }
  insertWriterHandoff(fromOwner, toOwner, epoch, reason, at) {
    this.execute(
      "INSERT INTO writer_handoffs(from_owner, to_owner, epoch, reason, at) VALUES(?, ?, ?, ?, ?)",
      [fromOwner, toOwner, epoch, reason, at]
    );
  }
  /** 转发到 auditChain.event；合同说明见该文件同名函数。 */
  event(id, revision, operation, details, namespace) {
    return event(this.conn, this.anchorState, id, revision, operation, details, namespace);
  }
  /** 转发到 auditChain.verifyAuditChain；合同说明见该文件同名函数。 */
  verifyAuditChain() {
    return verifyAuditChain(this.conn, this.anchorState);
  }
  /** 转发到 auditChain.auditExport；合同说明见该文件同名函数。 */
  auditExport() {
    return auditExport(this.conn);
  }
  /** 转发到 auditChain.countEvents；合同说明见该文件同名函数。 */
  countEvents(id) {
    return countEvents(this.conn, id);
  }
  /** 转发到 coreCrud.get；合同说明见该文件同名函数。 */
  get(id, revision, namespace) {
    return get(this.conn, id, revision, namespace);
  }
  /** 转发到 coreCrud.insert；合同说明见该文件同名函数。 */
  insert(value, expectedRevision) {
    const body = normalizeDraft(value);
    const previous = get(this.conn, body.knowledgeId, void 0, { orgId: body.orgId ?? "", region: body.region ?? "" });
    const record = insert(this.conn, value, expectedRevision);
    if (previous !== void 0 && previous.revision !== record.revision && translationIdentity(previous) !== translationIdentity(record))
      recordChangeImpact(this.conn, {
        knowledgeId: body.knowledgeId,
        revision: record.revision,
        changeKind: "TRANSLATION_CHANGED",
        actor: "system:knowledge-write",
        affectedRevision: previous.revision
      });
    return record;
  }
  /** 转发到 coreCrud.setState；合同说明见该文件同名函数。 */
  setState(id, revision, state, details, namespace) {
    return setState(this.conn, id, revision, state, details, namespace);
  }
  /** 转发到 coreCrud.supersedeActive；合同说明见该文件同名函数。 */
  supersedeActive(id, exceptRevision, namespace) {
    return supersedeActive(this.conn, id, exceptRevision, namespace);
  }
  /** 转发到 coreCrud.feedbackInsert；合同说明见该文件同名函数。 */
  feedbackInsert(value) {
    return feedbackInsert(this.conn, value);
  }
  /** 转发到 coreCrud.saveSnapshot；合同说明见该文件同名函数。 */
  saveSnapshot(id, body) {
    return saveSnapshot(this.conn, id, body);
  }
  /** 转发到 validation.validationTaskInsert；合同说明见该文件同名函数。 */
  validationTaskInsert(value) {
    return validationTaskInsert(this.conn, value);
  }
  /** 转发到 validation.validationTaskClaim；合同说明见该文件同名函数。 */
  validationTaskClaim(executorId, now, leaseExpiresAt) {
    return validationTaskClaim(this.conn, executorId, now, leaseExpiresAt);
  }
  /** 转发到 validation.validationTaskUpdateLease；合同说明见该文件同名函数。 */
  validationTaskUpdateLease(taskId, executorId, epoch, leaseExpiresAt, updatedAt) {
    return validationTaskUpdateLease(this.conn, taskId, executorId, epoch, leaseExpiresAt, updatedAt);
  }
  /** 转发到 validation.validationTaskComplete；合同说明见该文件同名函数。 */
  validationTaskComplete(taskId, executorId, epoch, requestId, outcome, detail, updatedAt) {
    return validationTaskComplete(this.conn, taskId, executorId, epoch, requestId, outcome, detail, updatedAt);
  }
  /** 转发到 validation.validationTaskRetry；合同说明见该文件同名函数。 */
  validationTaskRetry(taskId, executorId, epoch, nextAttemptAt, reason, dead, updatedAt) {
    return validationTaskRetry(this.conn, taskId, executorId, epoch, nextAttemptAt, reason, dead, updatedAt);
  }
  // ===== EL-09/EL-10（REV-DSH r2-H）：学习证据、收件箱与经验模式。开关 DECISION_EVIDENCE_V1 /
  // EXPERIENCE_PATTERN_V1 默认关；关闭时写路径抛 <开关>_DISABLED，读路径保留（历史数据只读可查）。=====
  assertLearningEvidenceGate(envName, enabled) {
    if (!enabled) throw new Error(`${envName}_DISABLED`);
  }
  /** CR02 + DE04/CR01-03：受信知识解析器——本库真实修订查询（coreCrud.get 最新修订），命名空间贯穿服务端
   *  权威 org+region：org 只取连接实例组织（conn.instanceOrgId，未绑定归 '' 命名空间）；region 只取服务端
   *  受信 options.trustedRegion（请求体/客户端自报 region 由封闭校验拒绝），缺省为合法 '' 无区域域。
   *  新写不再按当前知识跨区唯一切换命名空间、不猜历史；同 org 多区域同 ID 各自独立，错区/缺档返回
   *  undefined 由 verifyKnowledge 以 DECISION_EVIDENCE_INVALID 拒绝。
   *  scope 只认 shared/plugin/project（与 DECISION_KNOWLEDGE_SCOPES 同表）；查无绝不默认通过。 */
  knowledgeResolver(options) {
    return (entryId) => {
      const orgId = this.conn.instanceOrgId ?? "";
      const trusted = options;
      const trustedRegion = trusted?.trustedRegion ?? "";
      const record = get(this.conn, entryId, void 0, { orgId, region: trustedRegion });
      if (!record) return void 0;
      if (!knowledgeOwnedByTrustedProject(record, trusted?.trustedProjectId)) return void 0;
      return { revision: record.revision, contentDigest: record.contentDigest, scope: record.scope };
    };
  }
  /** EL-09 提交决策证据：幂等键唯一，同键同内容返回原记录与原编号，同键异内容 IDEMPOTENCY_KEY_REUSED；
   *  知识条目修订/摘要/范围按本库真实修订精确核验（CR02，服务端权威 org+region）。 */
  decisionEvidenceSubmit(input, options) {
    this.assertLearningEvidenceGate("DECISION_EVIDENCE_V1", decisionEvidenceV1Enabled());
    return submitEvidence(this.conn, input, options, this.knowledgeResolver(options));
  }
  /** EL-09 撤回：追加 RETRACTED 新行并引用被撤行（retracts_evidence_id），原行不改不删；效果视图随之重算；
   *  CR04：撤回按原已验证存档的精确 revision+digest+scope 核实（不取最新修订），知识升级后旧版证据仍可撤回，
   *  撤回不恢复使用资格；入参未知键一律拒绝（CR03）。 */
  decisionEvidenceRetract(evidenceId, input, options) {
    this.assertLearningEvidenceGate("DECISION_EVIDENCE_V1", decisionEvidenceV1Enabled());
    return retractEvidence(this.conn, evidenceId, input, options);
  }
  /** EL-09 下一轮验证回执：同键同内容幂等返回，异内容 IDEMPOTENCY_KEY_REUSED；效果只在决策+回执齐备时可查。
   *  DE-02：写入核独立查证端口（仅由构造装配注入 nextRoundAuthority）；未接/失效/撤回/冒报拒写。 */
  decisionEvidenceReceipt(receipt, trusted) {
    this.assertLearningEvidenceGate("DECISION_EVIDENCE_V1", decisionEvidenceV1Enabled());
    return recordNextRoundReceipt(this.conn, receipt, this.nextRoundAuthority, trusted);
  }
  decisionEvidenceGet(evidenceId, trusted) {
    return getEvidence(this.conn, evidenceId, trusted);
  }
  /** EL-10 候选模式证据绑定（只读）：按 evidenceId 精确判断是否已被撤回行引用。
   *  撤回以追加 RETRACTED 新行（retracts_evidence_id）表达，原行不改，故不能只看原行 state。
   *  DE06/CR01-02：撤回查询按可信域限定（转发 isEvidenceRetracted）——撤回行与目标原行均须显式绑定同域
   *  （实例组织 + 服务端独立 trustedRegion，缺省 '' 无区）；跨域/NULL 未绑定行不命中，缺省不回退到非空区。 */
  decisionEvidenceRetracted(evidenceId, trusted) {
    return isEvidenceRetracted(this.conn, evidenceId, trusted);
  }
  decisionEvidenceQuery(filter = {}, trusted) {
    return queryEvidence(this.conn, filter, trusted);
  }
  /** EL-09 效果视图：RETRIEVED/USED 独立留存不推导效果；无回执/撤回一律 NOT_PROVEN。
   *  DE-02：效果读取同样核独立查证端口（未接/失效/撤回/旧无证回执 NOT_PROVEN）。 */
  decisionEvidenceEffectView(filter = {}, trusted) {
    return effectView(this.conn, filter, this.nextRoundAuthority, trusted);
  }
  /** AP17P1：宿主绑定受信域次轮回执只读投影——显式受信 project/region 必填非空（不取请求自报），
   *  org 只取连接实例组织；构造时捕获域标量并返回 (evidenceId) => 至多一个严格六键回执。每次读取现查
   *  现验撤回与当前 nextRoundAuthority，无证据/多义/失效不返回证明，不缓存、不吞异常、不新增写口或表。 */
  trustedNextRoundReceiptsReader(scope) {
    return bindTrustedNextRoundReceiptReader(this.conn, scope, this.nextRoundAuthority);
  }
  /** EL-09-A5：宿主绑定受信项目知识当前修订只读闭包——显式受信 project/region 必填非空（不取请求自报），
   *  org 只取连接实例组织；构造时捕获域标量并返回 (entryId) => 当前最新修订（revision/contentDigest/scope）。
   *  仅 project 条目须归属受信 projectId，shared/plugin 沿用既有范围规则；现查不缓存、不吞异常、不新增写口或表。 */
  trustedProjectKnowledgeReader(scope) {
    return bindTrustedProjectKnowledgeReader(this.conn, scope);
  }
  /** EL-09 收件箱（§4.7 outbox）：同一事务收账+应用，重投只确认不重放；同键异载荷拒（INBOX_PAYLOAD_CONFLICT）。 */
  feedbackInboxApply(delivery, apply) {
    this.assertLearningEvidenceGate("DECISION_EVIDENCE_V1", decisionEvidenceV1Enabled());
    return applyFeedbackInboxDelivery(this.conn, delivery, apply);
  }
  /** EL-11/L3 纠错事实耐久落账（反馈收件箱 apply 回调内调用，与收账同一事务）：
   *  同消息/幂等键同内容重放返回原记录 duplicate:true，异内容 CORRECTION_FACT_CONFLICT 不覆盖；
   *  effect 恒 NOT_PROVEN（纠错只证明操作发生，不意味着已采用、不产生决策回执）。 */
  recordCorrectionFact(input) {
    this.assertLearningEvidenceGate("DECISION_EVIDENCE_V1", decisionEvidenceV1Enabled());
    return recordCorrectionFact(this.conn, input);
  }
  /** EL-11/L5 纠错事实只读核实（重投确认用）：仅 SELECT 比对精确作用域/内容指纹，
   *  缺行或内容不符 verified:false；绝不写入、不自动修补审计。 */
  verifyCorrectionFact(input) {
    this.assertLearningEvidenceGate("DECISION_EVIDENCE_V1", decisionEvidenceV1Enabled());
    return verifyCorrectionFact(this.conn, input);
  }
  /** EL-10 插入经验模式：封闭校验（未知键/未知版本拒绝），同 (patternId,revision) 同内容幂等、异内容冲突拒绝。 */
  experiencePatternInsert(input) {
    this.assertLearningEvidenceGate("EXPERIENCE_PATTERN_V1", experiencePatternV1Enabled());
    return insertPattern(this.conn, input);
  }
  /** EL-10 冲突检查：与库内 ACTIVE 比对，命中保留 CANDIDATE 并返回 KNOWLEDGE_CONFLICT_SUSPECTED 事件，不覆盖不合并。 */
  experiencePatternConflictCheck(input) {
    this.assertLearningEvidenceGate("EXPERIENCE_PATTERN_V1", experiencePatternV1Enabled());
    return conflictCheck(this.conn, input);
  }
  /** EL-10 经验模式查询（只读；异版本行经 toLegacyView 只读展示，不补默认共享字段、不升级状态）。
   *  CR-T4-01/T6：必须传入受信域 filter（orgId+regionId+projectId，项目必填），缺域由 listPatterns 拒绝。 */
  experiencePatternList(filter) {
    return listPatterns(this.conn, filter);
  }
  /** 转发到 validation.validationTasks；合同说明见该文件同名函数。 */
  validationTasks(limit = 100) {
    return validationTasks(this.conn, limit);
  }
  /** 转发到 validation.validationOutcomeAppend；合同说明见该文件同名函数。 */
  validationOutcomeAppend(value) {
    return validationOutcomeAppend(this.conn, value);
  }
  /** 转发到 validation.validationOutcomes；合同说明见该文件同名函数。 */
  validationOutcomes(knowledgeId, revision) {
    return validationOutcomes(this.conn, knowledgeId, revision);
  }
  /** 转发到 release.releaseInsert；合同说明见该文件同名函数。 */
  releaseInsert(record) {
    return releaseInsert(this.conn, record);
  }
  /** 转发到 release.releaseGet；合同说明见该文件同名函数。 */
  releaseGet(releaseId, includeWithdrawals = false) {
    return releaseGet(this.conn, releaseId, includeWithdrawals);
  }
  /** 转发到 release.releasesList；合同说明见该文件同名函数。 */
  releasesList(tenant, pluginId, options = {}) {
    return releasesList(this.conn, tenant, pluginId, options);
  }
  /** 转发到 release.releasePointer；合同说明见该文件同名函数。 */
  releasePointer(pluginId, tenant) {
    return releasePointer(this.conn, pluginId, tenant);
  }
  /** 转发到 release.releasePointerSwitch；合同说明见该文件同名函数。 */
  releasePointerSwitch(pluginId, tenant, releaseId, manifestDigest, expectedVersion) {
    return releasePointerSwitch(this.conn, pluginId, tenant, releaseId, manifestDigest, expectedVersion);
  }
  /** 转发到 release.releaseWithdraw；合同说明见该文件同名函数。 */
  releaseWithdraw(releaseId, entries, reason, code = "OTHER") {
    return releaseWithdraw(this.conn, releaseId, entries, reason, code);
  }
  /** 转发到 release.releaseWithdrawal；合同说明见该文件同名函数。 */
  releaseWithdrawal(knowledgeId, revision, tenant) {
    return releaseWithdrawal(this.conn, knowledgeId, revision, tenant);
  }
  /** 转发到 release.releaseTombstones；合同说明见该文件同名函数（KNW-28）。 */
  releaseTombstones(releaseId) {
    return releaseTombstones(this.conn, releaseId);
  }
  /** 转发到 release.impactIndexInsert；合同说明见该文件同名函数（KNW-26）。 */
  impactIndexInsert(value) {
    return impactIndexInsert(this.conn, value);
  }
  /** 转发到 release.impactIndexList；合同说明见该文件同名函数（KNW-26）。 */
  impactIndexList(options = {}) {
    return impactIndexList(this.conn, options);
  }
  /** 转发到 sources.linkKnowledgeSource；合同说明见该文件同名函数（KNW-26 来源换版影响）。 */
  linkKnowledgeSource(input) {
    return linkKnowledgeSource(this.conn, input);
  }
  /** 转发到 sources.knowledgeLinkedToSource；合同说明见该文件同名函数（KNW-26 来源换版影响）。 */
  knowledgeLinkedToSource(sourceId) {
    return knowledgeLinkedToSource(this.conn, sourceId);
  }
  /** 转发到 sources.registerSource；合同说明见该文件同名函数（KNW-26 文控源登记）。 */
  registerSource(source, actor, impact) {
    return registerSource(this.conn, source, actor, impact);
  }
  /** 转发到 anchors.setExternalAuditAnchorSink；实例状态随 sink 一起落进 anchorState。 */
  setExternalAuditAnchorSink(sink) {
    return setExternalAuditAnchorSink(this.conn, this.anchorState, sink);
  }
  /** 转发到 anchors.auditWitnessState；合同说明见该文件同名函数。 */
  auditWitnessState() {
    return auditWitnessState(this.anchorState);
  }
  /** 转发到 anchors.auditChainHead；合同说明见该文件同名函数。 */
  auditChainHead() {
    return auditChainHead(this.conn, this.anchorState);
  }
  /** 转发到 anchors.recordAuditAnchor；合同说明见该文件同名函数。 */
  recordAuditAnchor(reason) {
    return recordAuditAnchor(this.conn, this.anchorState, reason);
  }
  /** 转发到 anchors.auditAnchorRebaseline；合同说明见该文件同名函数。 */
  auditAnchorRebaseline(reason, ticket) {
    return auditAnchorRebaseline(this.conn, this.anchorState, reason, ticket);
  }
  /** 转发到 citations.recordCitation；合同说明见该文件同名函数。 */
  recordCitation(value, tenant = {}) {
    return recordCitation(this.conn, value, tenant);
  }
  /** 转发到 citations.citationsForRun；合同说明见该文件同名函数。 */
  citationsForRun(runId, tenant = {}) {
    return citationsForRun(this.conn, runId, tenant);
  }
  /** 转发到 citations.validation；合同说明见该文件同名函数。 */
  validation(id, record, body) {
    return validation(this.conn, id, record, body);
  }
  /** 转发到 citations.validationRequestInsert；合同说明见该文件同名函数。 */
  validationRequestInsert(value) {
    return validationRequestInsert(this.conn, value);
  }
  /** 转发到 citations.validationRequestByKey；合同说明见该文件同名函数。 */
  validationRequestByKey(idempotencyKey) {
    return validationRequestByKey(this.conn, idempotencyKey);
  }
  /** 转发到 citations.receiptPermissionInsert；合同说明见该文件同名函数。 */
  receiptPermissionInsert(value) {
    return receiptPermissionInsert(this.conn, value);
  }
  /** 转发到 citations.receiptPermission；合同说明见该文件同名函数。 */
  receiptPermission(permissionId) {
    return receiptPermission(this.conn, permissionId);
  }
  /** 转发到 citations.consumeReceiptPermission；合同说明见该文件同名函数。 */
  consumeReceiptPermission(permissionId, receiptDigestValue, at) {
    return consumeReceiptPermission(this.conn, permissionId, receiptDigestValue, at);
  }
  /** 转发到 citations.receiptByDigest；合同说明见该文件同名函数。 */
  receiptByDigest(receiptDigestValue) {
    return receiptByDigest(this.conn, receiptDigestValue);
  }
  /** 转发到 citations.receiptByRequest；合同说明见该文件同名函数。 */
  receiptByRequest(requestId) {
    return receiptByRequest(this.conn, requestId);
  }
  /** 转发到 citations.recordReceipt；合同说明见该文件同名函数。 */
  recordReceipt(value) {
    return recordReceipt(this.conn, value);
  }
  /** 转发到 citations.validationsFor；合同说明见该文件同名函数。 */
  validationsFor(knowledgeId, revision, namespace) {
    return validationsFor(this.conn, knowledgeId, revision, namespace);
  }
  /** 转发到 citations.receiptsFor；合同说明见该文件同名函数。 */
  receiptsFor(knowledgeId, revision, namespace) {
    return receiptsFor(this.conn, knowledgeId, revision, namespace);
  }
  /** 转发到 citations.validationRequest；合同说明见该文件同名函数。 */
  validationRequest(requestId) {
    return validationRequest(this.conn, requestId);
  }
  /** 转发到 corpus.replaceDocChunks；合同说明见该文件同名函数。 */
  replaceDocChunks(docPath, docDigest, chunks) {
    return replaceDocChunks(this.conn, docPath, docDigest, chunks);
  }
  /** 转发到 corpus.corpusDocState；合同说明见该文件同名函数。 */
  corpusDocState(docPath) {
    return corpusDocState(this.conn, docPath);
  }
  /** 转发到 corpus.searchChunksFts；合同说明见该文件同名函数。 */
  searchChunksFts(match, offset, limit, docPrefixes) {
    return searchChunksFts(this.conn, match, offset, limit, docPrefixes);
  }
  /** 转发到 corpus.searchChunksLike；合同说明见该文件同名函数。 */
  searchChunksLike(terms, offset, limit, docPrefixes) {
    return searchChunksLike(this.conn, terms, offset, limit, docPrefixes);
  }
  /** 转发到 corpus.pgvectorAvailable；合同说明见该文件同名函数。 */
  pgvectorAvailable() {
    return pgvectorAvailable(this.conn);
  }
  /** 转发到 corpus.loadChunkEmbeddings（应用层余弦退路候选）；合同说明见该文件同名函数。 */
  loadChunkEmbeddings(filters) {
    return loadChunkEmbeddings(this.conn, filters);
  }
  /** 转发到 corpus.searchChunkEmbeddingsPgvector（pgvector 主路径）；合同说明见该文件同名函数。 */
  searchChunkEmbeddingsPgvector(queryVector, filters) {
    return searchChunkEmbeddingsPgvector(this.conn, queryVector, filters);
  }
  /** 转发到 corpus.upsertChunkEmbeddings（增量双写，D5 幂等 upsert）；合同说明见该文件同名函数。 */
  upsertChunkEmbeddings(rows) {
    return upsertChunkEmbeddings(this.conn, rows);
  }
  /** 转发到 corpus.docChunksForEmbedding（context_text 优先、body 回退）；合同说明见该文件同名函数。 */
  docChunksForEmbedding(docPath) {
    return docChunksForEmbedding(this.conn, docPath);
  }
  /** 转发到 corpus.upsertKnowledgeRecordEmbeddings（record 级双写，Phase 1b）；合同说明见该文件同名函数。 */
  upsertRecordEmbeddings(rows) {
    return upsertKnowledgeRecordEmbeddings(this.conn, rows);
  }
  /** 转发到 search.recordsForEmbeddingRefs（向量候选可见性过滤）；合同说明见该文件同名函数。 */
  recordsForEmbeddingRefs(refs, options) {
    return recordsForEmbeddingRefs(this.conn, refs, options);
  }
  /** EL12LIVE2A：转发到 liveSearch.liveFtsPage（§9 实时召回专用 live 分页端口，PG 下推）；合同见 live-search.ts。
   *  EL12LIVE2B2：可选 probes 探针批查 K 交集绝对名次与邻窗 refs（同单 SQL 快照，非融合旧口不受影响）。 */
  liveFtsPage(match, states, pluginId, projectId, facets, offset, limit, tenant, probes) {
    return liveFtsPage(this.conn, match, states, pluginId, projectId, facets, offset, limit, tenant, probes);
  }
  /** 转发到 events.recentEvents；合同说明见该文件同名函数。 */
  recentEvents(id, offset, limit, namespace) {
    return recentEvents(this.conn, id, offset, limit, namespace);
  }
  /** 转发到 events.feedbackCounts；合同说明见该文件同名函数。 */
  feedbackCounts(knowledgeId, revision, namespace) {
    return feedbackCounts(this.conn, knowledgeId, revision, namespace);
  }
  /** 转发到 flags.flags；合同说明见该文件同名函数。 */
  flags(key) {
    return flags(this.conn, key);
  }
  /** 转发到 flags.flagSet；合同说明见该文件同名函数。 */
  flagSet(key, value, actor, at, code) {
    return flagSet(this.conn, key, value, actor, at, code);
  }
  /** 转发到 flags.flagEvents；合同说明见该文件同名函数。 */
  flagEvents(key, limit = 50) {
    return flagEvents(this.conn, key, limit);
  }
  /** 转发到 misc.nextBindingEpoch；合同说明见该文件同名函数。 */
  nextBindingEpoch(releaseVersion) {
    return nextBindingEpoch(this.conn, releaseVersion);
  }
  /** 转发到 misc.revalidationOpenTargets；合同说明见该文件同名函数。 */
  revalidationOpenTargets(keys) {
    return revalidationOpenTargets(this.conn, keys);
  }
  /** 转发到 misc.revalidationInsert；合同说明见该文件同名函数。 */
  revalidationInsert(value) {
    return revalidationInsert(this.conn, value);
  }
  /** 转发到 misc.revalidationList；合同说明见该文件同名函数。 */
  revalidationList(knowledgeId, state, limit = 100) {
    return revalidationList(this.conn, knowledgeId, state, limit);
  }
  /** 转发到 misc.releaseSetStage；合同说明见该文件同名函数。 */
  releaseSetStage(releaseId, from, to) {
    return releaseSetStage(this.conn, releaseId, from, to);
  }
  /** 实例路径：SQLite 版是库文件路径（getter），PG 侧返回连接标识（见 misc.path）。 */
  get path() {
    return path(this.conn);
  }
  /** 消费数据面：SQLite 版是构造期建好的子库（readonly 字段），PG 侧按连接即时构造（getter）。 */
  get consumption() {
    return consumption(this.conn);
  }
  /** 转发到 search.ftsEnabled；SQLite 版是 readonly 字段，这里用 getter 保持 `store.ftsEnabled` 写法。 */
  get ftsEnabled() {
    return ftsEnabled(this.conn);
  }
  /** 转发到 search.chunksFtsEnabled；SQLite 版是 readonly 字段，这里用 getter 保持调用写法。 */
  get chunksFtsEnabled() {
    return chunksFtsEnabled(this.conn);
  }
  /** 转发到 search.profileForRetrieval；合同说明见该文件同名函数。 */
  profileForRetrieval(projectId, asOf) {
    return profileForRetrieval(this.conn, projectId, asOf);
  }
  /** 转发到 search.scoped；合同说明见该文件同名函数。 */
  scoped(pluginId, projectId, tenant) {
    return scoped(this.conn, pluginId, projectId, tenant);
  }
  /** 转发到 listStates.listStatesLean；合同说明见该文件同名函数（覆盖矩阵精简行，不分页）。 */
  listStatesLean(states, tenant) {
    return listStatesLean(this.conn, states, tenant);
  }
  /** 转发到 search.ftsPage；合同说明见该文件同名函数。
   *  EL12LIVE2B2：可选 probes 探针批查 rankData（refs 全序名次，不含实时失效闸）；旧口缺省不变。 */
  ftsPage(match, states, pluginId, projectId, facets, offset, limit, tenant, probes) {
    return ftsPage(this.conn, match, states, pluginId, projectId, facets, offset, limit, tenant, probes);
  }
  /** 转发到 seeds.seedImport；合同说明见该文件同名函数。 */
  seedImport(pluginId, version, hash) {
    return seedImport(this.conn, pluginId, version, hash);
  }
  /** 转发到 seeds.seedState；合同说明见该文件同名函数。 */
  seedState(pluginId, knowledgeId) {
    return seedState(this.conn, pluginId, knowledgeId);
  }
  /** 转发到 seeds.setSeedState；合同说明见该文件同名函数。 */
  setSeedState(pluginId, knowledgeId, digest2, packageVersion) {
    return setSeedState(this.conn, pluginId, knowledgeId, digest2, packageVersion);
  }
  /** 转发到 snapshots.optionalSnapshot；合同说明见该文件同名函数。 */
  optionalSnapshot(id) {
    return optionalSnapshot(this.conn, id);
  }
  /** 转发到 snapshots.snapshot；合同说明见该文件同名函数。 */
  snapshot(id) {
    return snapshot(this.conn, id);
  }
  /** 转发到 templates.templateInsert；合同说明见该文件同名函数。 */
  templateInsert(record) {
    return templateInsert(this.conn, record);
  }
  /** 转发到 templates.templateResolveLatest；合同说明见该文件同名函数。 */
  templateResolveLatest(tenant, pluginId) {
    return templateResolveLatest(this.conn, tenant, pluginId);
  }
  /** 转发到 templates.templateList；合同说明见该文件同名函数。 */
  templateList(tenant, pluginId) {
    return templateList(this.conn, tenant, pluginId);
  }
  /** 转发到 templates.templateSetPin；合同说明见该文件同名函数。 */
  templateSetPin(tenant, pluginId, version) {
    return templateSetPin(this.conn, tenant, pluginId, version);
  }
  /** 转发到 usage.runUsageUpsert；合同说明见该文件同名函数。 */
  runUsageUpsert(rows) {
    return runUsageUpsert(this.conn, rows);
  }
  /** 转发到 usage.runUsageFor；合同说明见该文件同名函数。 */
  runUsageFor(knowledgeId, revision) {
    return runUsageFor(this.conn, knowledgeId, revision);
  }
  /** 转发到 usage.runRuleUsageUpsert；合同说明见该文件同名函数。 */
  runRuleUsageUpsert(rows) {
    return runRuleUsageUpsert(this.conn, rows);
  }
  /** 转发到 usage.runRuleUsageFor；合同说明见该文件同名函数。 */
  runRuleUsageFor(runId) {
    return runRuleUsageFor(this.conn, runId);
  }
  /** 转发到 backup.backup；PG 侧用 pg_dump（文件 → custom，目录 → directory），合同见该文件同名函数。 */
  backup(targetPath) {
    return backup(this.conn, targetPath, this.connectionString);
  }
  // ---------- 服务面补齐（WP-A）：SQLite 口 KnowledgeStore 其余被服务依赖的成员 ----------
  /** 转发到 usageFacts.usageFactRecord；合同说明见该文件同名函数（KNW-13）。 */
  usageFactRecord(fact) {
    return usageFactRecord(this.conn, fact);
  }
  /** 转发到 retrievalCalls.retrievalCallRecord；合同说明见该文件同名函数（KNW-23）。 */
  retrievalCallRecord(call, tenant) {
    return retrievalCallRecord(this.conn, call, tenant);
  }
  /** 转发到 retrievalCalls.retrievalCallsFor；合同说明见该文件同名函数（KNW-23）。 */
  retrievalCallsFor(runId, tenant) {
    return retrievalCallsFor(this.conn, runId, tenant);
  }
  /** 转发到 revocationWatermark.regionRevocationState；合同说明见该文件同名函数（FAL-10）。 */
  regionRevocationState(orgId, region) {
    return regionRevocationState(this.conn, orgId, region);
  }
  /** 转发到 revocationWatermark.regionWatermarkRecord；合同说明见该文件同名函数（FAL-10）。 */
  regionWatermarkRecord(orgId, region, watermark, recordedAt) {
    return regionWatermarkRecord(this.conn, orgId, region, watermark, recordedAt);
  }
  /** 转发到 changeImpact.recordChangeImpact；合同说明见该文件同名函数（KNW-26）。 */
  recordChangeImpact(input) {
    return recordChangeImpact(this.conn, input);
  }
  /** 转发到 profileCorrection.applyProfileCorrection；合同说明见该文件同名函数（PRJ-05）。 */
  applyProfileCorrection(input) {
    return applyProfileCorrection(this.conn, input);
  }
  /** 转发到 register.registerProfileExtraction；合同说明见该文件同名函数（PRJ-02/04）。
   *  同 (projectId, inputDigest) 幂等返回原修订；换版建新修订并对项目下已有知识记
   *  INPUT_PROTOCOL_CHANGED（影响经调用方注入的 sink 落库）。 */
  registerProfileExtraction(input, impact) {
    return registerProfileExtraction(this.conn, input, impact);
  }
  /** 转发到 register.profileRevision；合同说明见该文件同名函数（PRJ-04 固定修订读）。 */
  profileRevision(projectId, revision) {
    return profileRevision(this.conn, projectId, revision);
  }
  /** 转发到 taxonomy.registerTaxonomyTerm；合同说明见该文件同名函数（KNW-19）。 */
  registerTaxonomyTerm(term, actor) {
    return registerTaxonomyTerm(this.conn, term, actor);
  }
  /** 转发到 taxonomy.listTaxonomyTerms；合同说明见该文件同名函数（KNW-19）。 */
  listTaxonomyTerms(query) {
    return listTaxonomyTerms(this.conn, query);
  }
  /** 转发到 taxonomy.resolveTaxonomyTerm；合同说明见该文件同名函数（KNW-19）。 */
  resolveTaxonomyTerm(query) {
    return resolveTaxonomyTerm(this.conn, query);
  }
  /** 负责人绑定面：SQLite 版构造期建好（readonly 字段），PG 侧按连接即时构造（getter）。 */
  get businessOwners() {
    return createBusinessOwnerBindingStore(this.conn);
  }
  // ---------- 既有 SQLite KnowledgeStore 方法面的收口补齐（与 store.ts 同名方法同契约） ----------
  /** 转发到 anchors.auditStoreId；合同说明见该文件同名函数（库标识首开固化）。 */
  auditStoreId() {
    return auditStoreId(this.conn, this.anchorState);
  }
  /** 转发到 coreCrud.listByStates；合同说明见该文件同名函数（review 域供数）。 */
  listByStates(states, tenant, limit = 500, page) {
    return listByStates(this.conn, states, tenant, limit, page);
  }
  /** 转发到 coreCrud.feedbackList；合同说明见该文件同名函数（反馈台账分页）。 */
  feedbackList(knowledgeId, options = {}) {
    return feedbackList(this.conn, knowledgeId, options);
  }
  /** 转发到 misc.revalidationClose；合同说明见该文件同名函数（台账关闭 CAS 语义）。 */
  revalidationClose(requestId, at) {
    return revalidationClose(this.conn, requestId, at);
  }
  /** 转发到 citations.receiptPermissionByRequest；合同说明见该文件同名函数（V-02 重复投递定位）。 */
  receiptPermissionByRequest(requestId, executionEpoch) {
    return receiptPermissionByRequest(this.conn, requestId, executionEpoch);
  }
  /** 转发到 validation.validationTask / validationTaskByKey；合同说明见各同名函数。 */
  validationTask(taskId) {
    return validationTask(this.conn, taskId);
  }
  validationTaskByKey(idempotencyKey) {
    return validationTaskByKey(this.conn, idempotencyKey);
  }
  /** 转发到 templates.templateByDigest / templateGetVersion；合同说明见各同名函数。 */
  templateByDigest(tenant, pluginId, sha2563) {
    return templateByDigest(this.conn, tenant, pluginId, sha2563);
  }
  templateGetVersion(tenant, pluginId, version) {
    return templateGetVersion(this.conn, tenant, pluginId, version);
  }
  /** 转发到 usageFacts.usageFactsFor；合同说明见该文件同名函数（KNW-13 读回）。 */
  usageFactsFor(runId) {
    return usageFactsFor(this.conn, runId);
  }
  /** 转发到 profileConfirm.confirmProjectProfile / profileAuditRows；合同说明见该文件同名函数（PRJ-05/07）。 */
  confirmProjectProfile(input) {
    return confirmProjectProfile(this.conn, input);
  }
  profileAuditRows(projectId, options = {}) {
    return profileAuditRows(this.conn, projectId, options);
  }
  /** 转发到 personal 域九法；合同说明见 store.ts 同名方法（L1 偏好 / L2 私人草稿）。 */
  personalSetting(tenant, owner, pluginKey, key) {
    return personalSetting(this.conn, tenant, owner, pluginKey, key);
  }
  personalSettingsForOwner(tenant, owner) {
    return personalSettingsForOwner(this.conn, tenant, owner);
  }
  personalSettingUpsert(input, expectedRevision) {
    return personalSettingUpsert(this.conn, input, expectedRevision);
  }
  personalSettingSetState(tenant, owner, pluginKey, key, state) {
    return personalSettingSetState(this.conn, tenant, owner, pluginKey, key, state);
  }
  personalDraftInsert(input) {
    return personalDraftInsert(this.conn, input);
  }
  personalDraftGet(draftId) {
    return personalDraftGet(this.conn, draftId);
  }
  personalDraftsForOwner(tenant, owner) {
    return personalDraftsForOwner(this.conn, tenant, owner);
  }
  personalDraftUpdate(tenant, draftId, owner, expectedRevision, patch) {
    return personalDraftUpdate(this.conn, tenant, draftId, owner, expectedRevision, patch);
  }
  personalDraftDelete(tenant, draftId, owner) {
    return personalDraftDelete(this.conn, tenant, draftId, owner);
  }
};

// src/store.ts
var AUDIT_ANCHOR_INTERVAL2 = 128;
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
var KnowledgeStore = class extends PgKnowledgeStore {
  /** 构造时收到的原始路径（store.path 合同不变：原样读回）。 */
  namespacePath;
  constructor(path2, nextRoundAuthority) {
    super({
      connectionString: ensurePgKnowledgeDatabase(deriveKnowledgePgDatabase(path2)),
      ...nextRoundAuthority !== void 0 ? { nextRoundAuthority } : {}
    });
    this.namespacePath = path2;
  }
  /** 库标识：返回构造时的原始路径字符串；派生的 PG 库名是内部实现细节。 */
  get path() {
    return this.namespacePath;
  }
};
export {
  AUDIT_ANCHOR_INTERVAL2 as AUDIT_ANCHOR_INTERVAL,
  AUDIT_GENESIS,
  KnowledgeStore,
  auditEventHash,
  searchText
};
//# sourceMappingURL=store.js.map
