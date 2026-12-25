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
