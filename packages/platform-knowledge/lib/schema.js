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
    const token2 = cardToken(item);
    if (!token2 || out.includes(token2)) return void 0;
    out.push(token2);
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
  if (!isCardScenarioFamily(meta.scenarioFamily)) invalid();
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

// src/feedback/decision-evidence-v1.ts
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

// src/experience/pattern-v1.ts
var EXPERIENCE_PATTERN_SCHEMA_VERSION = "experience-pattern/v1";
var PATTERN_SCHEMA_UNSUPPORTED = "PATTERN_SCHEMA_UNSUPPORTED";
var PATTERN_SCHEMA_INVALID = "PATTERN_SCHEMA_INVALID";
var PATTERN_TEXT_MAX = 2e3;
var PATTERN_ITEM_TEXT_MAX = 1e3;
var PATTERN_LIST_MAX = 16;
var PATTERN_EVIDENCE_MAX = 32;
var PATTERN_RISK_LEVELS = ["LOW", "MEDIUM", "HIGH"];
var PATTERN_STATUSES = ["CANDIDATE", "ACTIVE", "REVOKED", "SUPERSEDED", "CONFLICT"];
var PATTERN_CONDITION_KEYS = ["edc", "version", "visit", "form", "field", "rule"];
var TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/;
var SHA256 = /^[a-f0-9]{64}$/i;
var ISO_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(?:Z|([+-])(\d{2}):(\d{2}))$/;
var MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
var ABSOLUTE_PATH = /(?:^|[\s"'`(])(?:[A-Za-z]:\\|\/(?:home|users|var|tmp|etc|opt|mnt|root)\/)/i;
var CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/;
function schemaInvalid() {
  throw new Error(PATTERN_SCHEMA_INVALID);
}
function isPlain(value) {
  return !!value && typeof value === "object" && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
}
function exactKeys(value, required, optional = []) {
  const own = Reflect.ownKeys(value);
  const allowed = /* @__PURE__ */ new Set([...required, ...optional]);
  const descriptors = Object.getOwnPropertyDescriptors(value);
  for (const key of own) {
    if (typeof key !== "string" || !allowed.has(key)) return false;
    const descriptor = descriptors[key];
    if (!descriptor || !("value" in descriptor) || descriptor.value === void 0) return false;
  }
  return required.every((key) => descriptors[key] !== void 0);
}
function token(value) {
  return typeof value === "string" && TOKEN.test(value);
}
function positiveInteger(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}
function timestamp(value) {
  if (typeof value !== "string" || value.length > 40) return false;
  const match = ISO_TIME.exec(value);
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
  if (CONTROL_CHARS.test(trimmed) || /\d{12,}/.test(trimmed) || ABSOLUTE_PATH.test(trimmed)) schemaInvalid();
  return trimmed;
}
function stringList(value, max, required) {
  if (!Array.isArray(value) || value.length > max || required && value.length === 0) schemaInvalid();
  return Object.freeze(value.map((item) => boundedText(item)));
}
function parseScope(value) {
  if (!isPlain(value) || !exactKeys(value, ["orgId", "regionId", "projectId", "shared", "sceneId", "roleScope"]))
    schemaInvalid();
  if (!token(value.orgId) || !token(value.regionId) || !token(value.projectId) || !token(value.sceneId)) schemaInvalid();
  if (typeof value.shared !== "boolean") schemaInvalid();
  const roles = stringList(value.roleScope, PATTERN_LIST_MAX, true);
  if (roles.some((role) => !token(role))) schemaInvalid();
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
  if (!isPlain(value)) schemaInvalid();
  const keys = Object.keys(value);
  if (keys.length === 0 || keys.length > PATTERN_CONDITION_KEYS.length) schemaInvalid();
  const out = {};
  for (const key of keys) {
    if (!PATTERN_CONDITION_KEYS.includes(key)) schemaInvalid();
    if (!token(value[key])) schemaInvalid();
    out[key] = value[key];
  }
  return Object.freeze(out);
}
function parseEvidenceRefs(value) {
  if (!Array.isArray(value) || value.length === 0 || value.length > PATTERN_EVIDENCE_MAX) schemaInvalid();
  const out = [];
  const seen = /* @__PURE__ */ new Set();
  for (const raw of value) {
    if (!isPlain(raw) || !exactKeys(raw, ["evidenceId", "digest"])) schemaInvalid();
    if (!token(raw.evidenceId) || typeof raw.digest !== "string" || !SHA256.test(raw.digest)) schemaInvalid();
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
    if (!isPlain(raw) || !exactKeys(raw, ["patternId", "revision"])) schemaInvalid();
    if (!token(raw.patternId) || !positiveInteger(raw.revision)) schemaInvalid();
    if (out.some((held) => held.patternId === raw.patternId && held.revision === raw.revision)) schemaInvalid();
    out.push(Object.freeze({ patternId: raw.patternId, revision: raw.revision }));
  }
  return Object.freeze(out);
}
function parseCorrectionMapping(value, evidenceIds) {
  if (!isPlain(value) || !exactKeys(value, ["field", "from", "to", "reasonCode", "evidenceRef"])) schemaInvalid();
  if (!token(value.field)) schemaInvalid();
  const from = boundedText(value.from);
  const to = boundedText(value.to);
  if (!DECISION_REASON_CODES.includes(value.reasonCode)) schemaInvalid();
  if (!token(value.evidenceRef) || !evidenceIds.has(value.evidenceRef)) schemaInvalid();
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
    if (!isPlain(raw) || !exactKeys(raw, ["input", "expected"])) schemaInvalid();
    const input = boundedText(raw.input, 1024);
    const expected = boundedText(raw.expected, 1024);
    out.push(Object.freeze({ input, expected }));
  }
  return Object.freeze(out);
}
var REQUIRED_KEYS = [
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
  if (!isPlain(value)) schemaInvalid();
  if (value.schemaVersion === void 0) schemaInvalid();
  if (value.schemaVersion !== EXPERIENCE_PATTERN_SCHEMA_VERSION) throw new Error(PATTERN_SCHEMA_UNSUPPORTED);
  if (!exactKeys(value, REQUIRED_KEYS)) schemaInvalid();
  if (!token(value.patternId) || !positiveInteger(value.revision)) schemaInvalid();
  const sourceCaseIds = stringList(value.sourceCaseIds, PATTERN_LIST_MAX, true);
  if (sourceCaseIds.some((id) => !token(id))) schemaInvalid();
  const scope = parseScope(value.scope);
  if (!PATTERN_RISK_LEVELS.includes(value.riskLevel)) schemaInvalid();
  const condition = parseCondition(value.condition);
  const why = boundedText(value.why, PATTERN_TEXT_MAX);
  const how = boundedText(value.how, PATTERN_TEXT_MAX);
  const counterexamples = stringList(value.counterexamples, PATTERN_LIST_MAX, true);
  const invalidWhen = stringList(value.invalidWhen, PATTERN_LIST_MAX, true);
  if (!timestamp(value.validFrom) || !timestamp(value.expiresAt)) schemaInvalid();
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
  return freeze({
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
function freeze(value) {
  if (value && typeof value === "object") {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}
function isEligibleForValidation(pattern, now) {
  const reasons = [];
  if (!isPlain(pattern)) return Object.freeze({ eligible: false, reasons: Object.freeze(["INVALID_RECORD"]) });
  const condition = pattern.condition;
  if (!isPlain(condition) || Object.keys(condition).length === 0) reasons.push("CONDITION_MISSING");
  const evidenceRefs = pattern.evidenceRefs;
  if (!Array.isArray(evidenceRefs) || evidenceRefs.length === 0 || !evidenceRefs.every((ref) => isPlain(ref) && token(ref.evidenceId) && typeof ref.digest === "string" && SHA256.test(ref.digest)))
    reasons.push("EVIDENCE_MISSING");
  if (!Array.isArray(pattern.invalidWhen) || pattern.invalidWhen.length === 0) reasons.push("INVALID_WHEN_MISSING");
  if (!Array.isArray(pattern.counterexamples) || pattern.counterexamples.length === 0) reasons.push("COUNTEREXAMPLES_MISSING");
  if (pattern.status !== "CANDIDATE") reasons.push("STATUS_NOT_CANDIDATE");
  const expiresAt = pattern.expiresAt;
  if (!timestamp(expiresAt)) reasons.push("EXPIRES_INVALID");
  const parsedNow = now === void 0 ? Date.now() : now instanceof Date ? now.getTime() : timestamp(now) ? Date.parse(now) : Number.NaN;
  if (!Number.isFinite(parsedNow)) reasons.push("CLOCK_INVALID");
  else if (timestamp(expiresAt) && Date.parse(expiresAt) <= parsedNow) reasons.push("EXPIRED");
  return Object.freeze({ eligible: reasons.length === 0, reasons: Object.freeze(reasons) });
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
function draftFromRecord(record) {
  return normalizeDraft(record);
}
export {
  canonical,
  digest,
  draftFromRecord,
  identifier,
  normalizeDraft,
  validateContext
};
//# sourceMappingURL=schema.js.map
