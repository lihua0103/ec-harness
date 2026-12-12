// src/service.ts
import { randomUUID as randomUUID10, createHash as createHash10 } from "node:crypto";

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
var SAFE_SEED_TOPIC_LIMIT = 16;
var TOPIC = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,159}$/;
function parseSafeTopics(value) {
  if (!Array.isArray(value) || value.length > SAFE_SEED_TOPIC_LIMIT) return void 0;
  const topics = [];
  const seen = /* @__PURE__ */ new Set();
  for (const topic of value) {
    if (typeof topic !== "string" || !TOPIC.test(topic) || seen.has(topic)) return void 0;
    seen.add(topic);
    topics.push(topic);
  }
  return topics;
}
function parseSafeSeed(value) {
  try {
    if (!exact(value, ["knowledgeId", "topics", "cardMeta", "abstraction"]) || typeof value.knowledgeId !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,159}$/.test(value.knowledgeId)) return void 0;
    const topics = parseSafeTopics(value.topics);
    if (!topics) return void 0;
    const cardMeta = parseCardMeta(value.cardMeta);
    const parsed = parseSafeCapture({
      schemaVersion: 1,
      idempotencyKey: "00000000-0000-4000-8000-000000000000",
      abstraction: value.abstraction
    });
    return parsed ? Object.freeze({ knowledgeId: value.knowledgeId, topics: Object.freeze(topics), cardMeta, abstraction: parsed.abstraction }) : void 0;
  } catch (error) {
    if (error instanceof Error && error.message === KNOWLEDGE_CARD_META_INVALID) throw error;
    return void 0;
  }
}
function createApprovedAbstractionChecker(catalogue) {
  const key = (a) => JSON.stringify([
    a.applicability,
    a.method,
    a.validationStrategy,
    a.limitations,
    a.syntheticCases.map((c) => [c.input, c.expected]),
    a.version
  ]);
  const topicsKey = (topics) => JSON.stringify([...topics].sort());
  const approved = new Set(catalogue.map((entry) => {
    const isEntry = Boolean(entry) && typeof entry === "object" && "abstraction" in entry;
    const abstraction = isEntry ? entry.abstraction : entry;
    const topics = isEntry ? entry.topics ?? [] : [];
    const parsed = parseSafeCapture({
      schemaVersion: 1,
      idempotencyKey: "00000000-0000-4000-8000-000000000000",
      abstraction
    });
    const parsedTopics = parseSafeTopics(topics);
    if (!parsed || !parsedTopics) throw new Error("KNOWLEDGE_SAFE_CATALOGUE_INVALID");
    return `${key(parsed.abstraction)}|${topicsKey(parsedTopics)}`;
  }));
  return (value, topics = []) => {
    const parsedTopics = parseSafeTopics([...topics]);
    if (!parsedTopics) return "REJECT";
    return approved.has(`${key(value)}|${topicsKey(parsedTopics)}`) ? "ALLOW" : "REJECT";
  };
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
var text = (value, max) => typeof value === "string" && value.trim().length > 0 && value.length <= max;
var list = (value) => Array.isArray(value) && value.length > 0 && value.length <= 16 && value.every((item) => text(item, 512));
function freeze(value) {
  if (value && typeof value === "object") {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}
function parseSafeCapture(value) {
  try {
    if (!exactWithOptional(value, ["schemaVersion", "idempotencyKey", "abstraction"], ["sourceCaseId", "title"], ["cardMeta", "topics"]) || value.schemaVersion !== 1 || typeof value.idempotencyKey !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(value.idempotencyKey)) return void 0;
    if (value.sourceCaseId !== void 0 && (typeof value.sourceCaseId !== "string" || !value.sourceCaseId.trim() || value.sourceCaseId.length > 160)) return void 0;
    if (value.title !== void 0 && !text(value.title, 200)) return void 0;
    if (value.topics !== void 0 && parseSafeTopics(value.topics) === void 0) return void 0;
    const a = value.abstraction;
    if (!exact(a, ["applicability", "method", "validationStrategy", "limitations", "syntheticCases", "version"]) || !list(a.applicability) || !text(a.method, 4096) || !text(a.validationStrategy, 512) || !list(a.limitations) || typeof a.version !== "string" || !/^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(a.version) || !Array.isArray(a.syntheticCases) || !a.syntheticCases.length || a.syntheticCases.length > 16 || !a.syntheticCases.every((c) => exact(c, ["input", "expected"]) && text(c.input, 1024) && text(c.expected, 1024))) return void 0;
    const parsedCard = value.cardMeta === void 0 || value.cardMeta === null ? void 0 : parseCardMeta(value.cardMeta);
    const result = structuredClone(value);
    if (parsedCard === void 0) delete result.cardMeta;
    else result.cardMeta = parsedCard;
    return freeze(result);
  } catch (error) {
    if (error instanceof Error && error.message === KNOWLEDGE_CARD_META_INVALID) throw error;
    return void 0;
  }
}
function checkSafeAbstraction(value, checker, topics = []) {
  if (!checker) return "UNAVAILABLE";
  try {
    const result = checker(freeze(structuredClone(value)), freeze([...topics]));
    if (result === "ALLOW" || result === "REJECT") return result;
    if (result instanceof Promise) void result.catch(() => void 0);
    return "UNAVAILABLE";
  } catch {
    return "UNAVAILABLE";
  }
}

// src/hygiene.ts
var NOT_IN_PATH = `\\s"'<>|\uFF0C\u3002\uFF1B`;
var PATTERNS = {
  // 盘符绝对路径与类 Unix 家目录；冒号前是字母的不算（排除 http:// 这类 URL）。
  LOCAL_PATH: new RegExp(`(?<![A-Za-z])[A-Za-z]:[\\\\/][^${NOT_IN_PATH}]{3,}|(?<![\\w/.-])/(?:home|Users|mnt|media|srv|opt)/[^${NOT_IN_PATH}]{3,}`, "g"),
  UNC_PATH: /\\\\[A-Za-z0-9._-]+\\[^\s"'<>|，。；]{2,}/g,
  EMAIL: /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g,
  // 中国大陆手机号 / 18 位证件号；前后不紧邻字母数字，避免命中十六进制摘要里的数字片段。
  PHONE: /(?<![0-9A-Za-z-])1[3-9]\d{9}(?![0-9A-Za-z-])/g,
  ID_NUMBER: /(?<![0-9A-Za-z-])\d{17}[0-9Xx](?![0-9A-Za-z-])/g,
  // 项目代号形态：大写字母 + 连字符 + 数字。两位数字须再接分段（排除 ICD-10 这类标准词），三位以上直接命中。
  PROJECT_CODE: /(?<![A-Za-z0-9_-])[A-Z]{2,8}-\d{3,}(?:-[A-Z0-9]{1,8})*|(?<![A-Za-z0-9_-])[A-Z]{2,8}-\d{2}(?:-[A-Z0-9]{1,8})+(?![A-Za-z0-9_-])/g
};
var ID_CODE_SEGMENT = /(^|\.)[a-z]{2,6}\d{2,4}(?=\.|$)/gi;
var FATAL_ANY_SCOPE = /* @__PURE__ */ new Set(["LOCAL_PATH", "UNC_PATH", "EMAIL", "PHONE", "ID_NUMBER"]);
function scanSensitive(text3, knowledgeId) {
  const hits = {};
  const add = (category, count) => {
    if (count > 0) hits[category] = (hits[category] ?? 0) + count;
  };
  for (const category of Object.keys(PATTERNS)) add(category, (text3.match(PATTERNS[category]) ?? []).length);
  add("PROJECT_CODE", (knowledgeId.match(ID_CODE_SEGMENT) ?? []).length);
  return hits;
}
function createSensitiveContentHygieneChecker() {
  return (input) => {
    const hits = scanSensitive(input.text, input.knowledgeId);
    const fatal = Object.keys(PATTERNS).some(
      (category) => (hits[category] ?? 0) > 0 && (FATAL_ANY_SCOPE.has(category) || input.scope === "plugin" && category === "PROJECT_CODE")
    );
    return { decision: fatal ? "REJECT" : "ALLOW", hits };
  };
}
function abstractionText(value) {
  return [
    ...value.applicability,
    value.method,
    value.validationStrategy,
    ...value.limitations,
    ...value.syntheticCases.flatMap((testCase) => [testCase.input, testCase.expected]),
    value.version
  ].join("\n");
}

// src/store.ts
import { DatabaseSync } from "node:sqlite";
import { createHash as createHash4, randomUUID as randomUUID2 } from "node:crypto";
import { existsSync, mkdirSync, lstatSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

// src/schema.ts
import { createHash } from "node:crypto";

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
    const text3 = value[key];
    if (typeof text3 !== "string" || !text3.trim() || text3.length > 5e4) throw new Error("KNOWLEDGE_TEXT_INVALID");
    result[key] = text3;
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
    const list2 = value[key];
    if (!Array.isArray(list2) || list2.length > 128 || list2.some((v) => typeof v !== "string" || !v.trim() || v.length > 4096))
      throw new Error("KNOWLEDGE_LIST_INVALID");
    result[key] = [...new Set(list2)];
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
function toEdcProjectContext(profile) {
  const field = profile.edcFamily;
  return { edcFamily: field.confidence === "high" && field.value !== null ? field.value : null };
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

// src/claims/claim-digest.ts
var ClaimDigestError = class extends Error {
  code;
  constructor(code) {
    super(code);
    this.name = "ClaimDigestError";
    this.code = code;
  }
};
function contentDigest(body) {
  return digest(body);
}
function claimDigest(claim) {
  return digest({
    claimId: claim.claimId,
    claim: claim.claim,
    checkType: claim.checkType,
    ...claim.checkArgs !== void 0 ? { checkArgs: claim.checkArgs } : {}
  });
}
function claimSetDigest(claims) {
  if (claims.length === 0) throw new ClaimDigestError("CLAIM_SET_EMPTY");
  const claimIds = /* @__PURE__ */ new Set();
  for (const claim of claims) {
    if (typeof claim.claimId !== "string" || !claim.claimId.trim()) throw new ClaimDigestError("CLAIM_ID_INVALID");
    if (claimIds.has(claim.claimId)) throw new ClaimDigestError("CLAIM_ID_DUPLICATE");
    claimIds.add(claim.claimId);
  }
  const digests = claims.map(claimDigest).sort();
  return digest(digests);
}
function verifyClaimSetDigest(claims, expected) {
  try {
    return claimSetDigest(claims) === expected;
  } catch {
    return false;
  }
}
function coverageDigest(input) {
  return digest({
    knowledgeId: input.knowledgeId,
    candidateRevision: input.candidateRevision,
    contentDigest: input.contentDigest,
    claimSetDigest: input.claimSetDigest,
    suiteId: input.suiteId,
    suiteVersion: input.suiteVersion,
    caseIds: [...input.caseIds].sort(),
    expectedDigests: [...input.expectedDigests].sort()
  });
}

// src/consumption/consumption-store.ts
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
function usageRatio(numerator, denominator) {
  if (denominator.length === 0) return null;
  return Math.min(1, numerator.length / denominator.length);
}
function unknownFacts(facts) {
  return facts.filter((fact) => !fact.observation.observed);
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
var RETRIEVAL_PIPELINE_VERSION = "dsh.retrieval/1";
var RETRIEVAL_CALL_INVALID = "RETRIEVAL_CALL_INVALID";
var isBlank3 = (value) => value.trim() === "";
var canonical3 = (value) => JSON.stringify(value, (_key, item) => {
  if (item && typeof item === "object" && !Array.isArray(item)) {
    return Object.fromEntries(
      Object.keys(item).sort().map((key) => [key, item[key]])
    );
  }
  return item;
});
function normalizeRefs(refs) {
  const seen = /* @__PURE__ */ new Set();
  const out = [];
  for (const ref of refs) {
    if (!ref || isBlank3(ref.knowledgeId) || !Number.isSafeInteger(ref.revision) || ref.revision < 1) {
      throw new Error(RETRIEVAL_CALL_INVALID);
    }
    const key = `${ref.knowledgeId}@${ref.revision}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ knowledgeId: ref.knowledgeId, revision: ref.revision });
  }
  return out;
}
function buildRetrievalCall(input) {
  if (isBlank3(input.callId) || isBlank3(input.runId) || isBlank3(input.roleId)) throw new Error(RETRIEVAL_CALL_INVALID);
  if (isBlank3(input.snapshotDigest) || isBlank3(input.resultDigest)) throw new Error(RETRIEVAL_CALL_INVALID);
  if (isBlank3(input.at)) throw new Error(RETRIEVAL_CALL_INVALID);
  return Object.freeze({
    callId: input.callId,
    runId: input.runId,
    roleId: input.roleId,
    ...input.bindId !== void 0 && !isBlank3(input.bindId) ? { bindId: input.bindId } : {},
    snapshotDigest: input.snapshotDigest,
    query: input.query ?? "",
    filters: canonical3(input.filters ?? {}),
    resultDigest: input.resultDigest,
    hits: normalizeRefs(input.hits),
    loaded: normalizeRefs(input.loaded),
    at: input.at,
    dictionaryVersion: RETRIEVAL_DICTIONARY_VERSION,
    retrievalVersion: RETRIEVAL_PIPELINE_VERSION
  });
}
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
var REGION_WATERMARK_UNTRUSTED = "KNOWLEDGE_REGION_WATERMARK_UNTRUSTED";
function regionWatermarkVerdict(state) {
  if (state.revocations <= 0) return { status: "OPEN" };
  if (!state.enrolled) return { status: "OPEN" };
  if (state.watermark === void 0) return { status: "CLOSED", code: REGION_WATERMARK_UNTRUSTED, detail: "MISSING" };
  if (state.watermark < state.floor) return { status: "CLOSED", code: REGION_WATERMARK_UNTRUSTED, detail: "STALE" };
  return { status: "OPEN" };
}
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
  setSeedState(pluginId, knowledgeId, digest4, packageVersion) {
    this.db.prepare(
      "INSERT INTO knowledge_seed_states(plugin_id,knowledge_id,digest,package_version) VALUES(?,?,?,?) ON CONFLICT(plugin_id,knowledge_id) DO UPDATE SET digest=excluded.digest,package_version=excluded.package_version"
    ).run(pluginId, knowledgeId, digest4, packageVersion);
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
      const sha2562 = String(row.sha256);
      const bytes = Buffer.from(row.asset);
      if (!/^[a-f0-9]{64}$/.test(sha2562) || !bytes.length) continue;
      const createdAt = String(row.registered_at);
      this.writeAsset(sha2562, bytes);
      this.db.prepare("INSERT OR IGNORE INTO knowledge_assets(asset_id,sha256,byte_size,media_type,relative_path,created_at) VALUES(?,?,?,?,?,?)").run(sha2562, sha2562, bytes.length, TEMPLATE_MEDIA_TYPE, `knowledge-assets/${sha2562}.bin`, createdAt);
      this.db.prepare("INSERT OR IGNORE INTO knowledge_asset_versions(owner_plugin_id,org_id,region,version,asset_id,source_project,note,registered_by,registered_at,pinned) VALUES(?,?,?,?,?,?,?,?,?,?)").run(
        String(row.plugin_id),
        String(row.org_id),
        String(row.region),
        Number(row.version),
        sha2562,
        row.source_project === null || row.source_project === void 0 ? null : String(row.source_project),
        row.note === null || row.note === void 0 ? null : String(row.note),
        row.registered_by === null || row.registered_by === void 0 ? null : String(row.registered_by),
        createdAt,
        Number(row.pinned)
      );
    }
  }
  writeAsset(sha2562, bytes) {
    if (!/^[a-f0-9]{64}$/.test(sha2562)) throw new Error("ASSET_ID_INVALID");
    const target = join(this.assetsDir, `${sha2562}.bin`);
    if (existsSync(target)) return;
    mkdirSync(this.assetsDir, { recursive: true });
    const tmp = `${target}.tmp-${process.pid}-${randomUUID2()}`;
    writeFileSync(tmp, bytes);
    renameSync(tmp, target);
  }
  readAsset(sha2562) {
    if (!/^[a-f0-9]{64}$/.test(sha2562)) return void 0;
    try {
      return readFileSync(join(this.assetsDir, `${sha2562}.bin`));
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
  templateByDigest(tenant, pluginId, sha2562) {
    return this.assetVersionRow(tenant, pluginId, "v.asset_id=?", sha2562);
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
  releasePointerSwitch(pluginId, tenant, releaseId, manifestDigest2, expectedVersion) {
    const now = (/* @__PURE__ */ new Date()).toISOString();
    if (expectedVersion === 0) {
      const existing = this.releasePointer(pluginId, tenant);
      if (existing) throw new Error("RELEASE_VERSION_STALE");
      this.db.prepare("INSERT INTO knowledge_release_pointers(plugin_id,org_id,region,release_id,version,updated_at) VALUES(?,?,?,?,1,?)").run(pluginId, tenant.orgId ?? "", tenant.region ?? "", releaseId, now);
      return { releaseId, version: 1, manifestDigest: manifestDigest2 };
    }
    const result = this.db.prepare(
      "UPDATE knowledge_release_pointers SET release_id=?, version=version+1, updated_at=? WHERE plugin_id=? AND org_id=? AND region=? AND version=?"
    ).run(releaseId, now, pluginId, tenant.orgId ?? "", tenant.region ?? "", expectedVersion);
    if (Number(result.changes) !== 1) throw new Error("RELEASE_VERSION_STALE");
    return { releaseId, version: expectedVersion + 1, manifestDigest: manifestDigest2 };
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

// src/corpus.ts
import { createHash as createHash5 } from "node:crypto";
var HEADING = /^(#{1,6})\s+(.*)$/;
function detectLocale(text3) {
  const cjk = text3.match(/[　-鿿豈-﫿＀-￯]/g)?.length ?? 0;
  const letters = text3.match(new RegExp("\\p{L}", "gu"))?.length ?? 0;
  return letters > 0 && cjk / letters >= 0.3 ? "zh" : "en";
}
function chunkMarkdown(text3) {
  const lines = text3.split(/\r\n|\r|\n/);
  const chunks = [];
  const stack = [];
  let current = null;
  let bodyLines = [];
  const flush = (lineEnd) => {
    if (current) {
      const body = bodyLines.join("\n");
      if (body.trim())
        chunks.push({
          heading: current.heading,
          headingPath: current.path,
          level: current.level,
          lineStart: current.lineStart,
          lineEnd,
          body
        });
    }
    current = null;
    bodyLines = [];
  };
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const match = HEADING.exec(line);
    if (match) {
      flush(index);
      const level = match[1].length;
      while (stack.length && stack[stack.length - 1].level >= level) stack.pop();
      stack.push({ level, heading: match[2].trim() });
      current = { heading: match[2].trim(), path: stack.map((entry) => entry.heading), level, lineStart: index + 1 };
      bodyLines = [line];
    } else if (current) {
      bodyLines.push(line);
    } else {
    }
  }
  flush(lines.length);
  return chunks;
}
function documentEntry(docPath, text3) {
  return {
    docPath,
    docDigest: createHash5("sha256").update(text3, "utf8").digest("hex"),
    chunks: chunkMarkdown(text3).map((chunk) => ({ ...chunk, locale: detectLocale(chunk.body) }))
  };
}

// src/snapshot-readonly.ts
import { DatabaseSync as DatabaseSync2 } from "node:sqlite";
import { existsSync as existsSync2 } from "node:fs";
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
  if (!existsSync2(path)) return void 0;
  let db;
  try {
    db = new DatabaseSync2(path, { readOnly: true, allowExtension: false });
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
  if (!existsSync2(path)) return void 0;
  let db;
  try {
    db = new DatabaseSync2(path, { readOnly: true, allowExtension: false });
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
  if (!existsSync2(path)) return [];
  let db;
  try {
    db = new DatabaseSync2(path, { readOnly: true, allowExtension: false });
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

// src/retrieval.ts
import { createHash as createHash6 } from "node:crypto";

// src/applicability/edc-families.ts
var EDC_WILDCARD = "any";
var EDC_FAMILIES_V1 = [
  { id: "rave", names: { zh: "Rave", en: "Medidata Rave" }, aliases: ["rave", "medidata rave"] },
  // id 'taimei' / 'baiaozhi' / 'shanglvda' 分别为「太美」「百奥知」「商略达」的拉丁转写（文档只给中文名）。
  { id: "taimei", names: { zh: "\u592A\u7F8E", en: "Taimei" }, aliases: ["taimei", "\u592A\u7F8E"] },
  { id: "zelta", names: { zh: "Zelta", en: "Zelta" }, aliases: ["zelta"] },
  { id: "cims", names: { zh: "CIMS", en: "CIMS" }, aliases: ["cims"] },
  { id: "clinflash", names: { zh: "Clinflash", en: "Clinflash" }, aliases: ["clinflash"] },
  { id: "trialmaster", names: { zh: "TrialMaster", en: "TrialMaster" }, aliases: ["trialmaster"] },
  { id: "baiaozhi", names: { zh: "\u767E\u5965\u77E5", en: "Baiaozhi" }, aliases: ["baiaozhi", "\u767E\u5965\u77E5"] },
  { id: "shanglvda", names: { zh: "\u5546\u7565\u8FBE", en: "Shanglvda" }, aliases: ["shanglvda", "\u5546\u7565\u8FBE"] },
  { id: "openclinica", names: { zh: "OpenClinica", en: "OpenClinica" }, aliases: ["openclinica"] }
];
function edcFamilyError(code, message) {
  return Object.assign(new Error(message), { code });
}
function registryKey(value) {
  return value.normalize("NFKC").trim().toLowerCase();
}
function createEdcFamilyRegistry(initial = []) {
  const idByKey = /* @__PURE__ */ new Map();
  function register(entry) {
    const idKey = registryKey(entry.id);
    if (idKey === "" || idKey === EDC_WILDCARD || idByKey.has(idKey)) {
      throw edcFamilyError("EDC_FAMILY_ALIAS_CONFLICT", `EDC \u65CF id \u51B2\u7A81\u6216\u975E\u6CD5: ${entry.id}`);
    }
    const keys = [idKey];
    for (const alias of entry.aliases) {
      const aliasKey = registryKey(alias);
      if (aliasKey === idKey) continue;
      if (aliasKey === "" || aliasKey === EDC_WILDCARD || idByKey.has(aliasKey) || keys.includes(aliasKey)) {
        throw edcFamilyError("EDC_FAMILY_ALIAS_CONFLICT", `EDC \u65CF\u522B\u540D\u51B2\u7A81: ${alias}\uFF08\u65CF ${entry.id}\uFF09`);
      }
      keys.push(aliasKey);
    }
    for (const key of keys) idByKey.set(key, idKey);
  }
  function normalize(value) {
    const key = registryKey(value);
    if (key === EDC_WILDCARD) return EDC_WILDCARD;
    const id = idByKey.get(key);
    if (id === void 0) throw edcFamilyError("EDC_FAMILY_UNKNOWN", `\u672A\u77E5\u7684 EDC \u65CF: ${value}`);
    return id;
  }
  function isWildcard(value) {
    return registryKey(value) === EDC_WILDCARD;
  }
  for (const definition of initial) register(definition);
  return { register, normalize, isWildcard };
}

// src/applicability/edc-narrowing.ts
function narrowingKey(value) {
  return value.normalize("NFKC").trim().toLowerCase();
}
function narrowByEdc(card, project) {
  const declared = card.appliesTo?.edcFamilies;
  const projectKey = project.edcFamily === null ? null : narrowingKey(project.edcFamily);
  const legacyRaw = typeof card.legacyEdc === "string" && card.legacyEdc.trim() !== "" ? card.legacyEdc : null;
  const legacyKey = legacyRaw === null ? null : narrowingKey(legacyRaw);
  if (declared !== void 0) {
    const declaredKeys = declared.map(narrowingKey);
    if (legacyRaw !== null && !declaredKeys.includes(narrowingKey(legacyRaw))) {
      return {
        applicable: false,
        reason: "EDC_DECLARATION_CONFLICT",
        conflict: { declared: [...declared], legacy: legacyRaw }
      };
    }
    if (projectKey === null) {
      return declaredKeys.includes(EDC_WILDCARD) ? { applicable: true, reason: "WILDCARD_ANY" } : { applicable: false, reason: "PROJECT_EDC_UNKNOWN_NON_WILDCARD" };
    }
    if (declaredKeys.includes(projectKey)) return { applicable: true, reason: "FAMILY_MATCH" };
    if (declaredKeys.includes(EDC_WILDCARD)) return { applicable: true, reason: "WILDCARD_ANY" };
    return { applicable: false, reason: "EDC_NOT_APPLICABLE" };
  }
  if (legacyKey === null || legacyKey === EDC_WILDCARD) {
    return { applicable: false, reason: "LEGACY_EMPTY_UNKNOWN" };
  }
  if (projectKey === null) return { applicable: false, reason: "PROJECT_EDC_UNKNOWN_NON_WILDCARD" };
  if (legacyKey === projectKey) return { applicable: true, reason: "FAMILY_MATCH" };
  return { applicable: false, reason: "EDC_NOT_APPLICABLE" };
}
function filterKnowledgeByEdc(records, project) {
  const kept = [];
  const excluded = [];
  for (const record of records) {
    const result = narrowByEdc(record, project);
    if (result.applicable) kept.push(record);
    else excluded.push({ record, reason: result.reason });
  }
  return { kept, excluded };
}

// src/retrieval.ts
var RUN_INPUT_MANIFEST_INVALID = "RUN_INPUT_MANIFEST_INVALID";
var MANIFEST_KEYS = ["artifacts", "digest"];
var ARTIFACT_TOKEN = /^[a-z][a-z0-9._:-]{0,63}$/;
var MANIFEST_MAX_ARTIFACTS = 64;
function filterDeclaredEdc(records, project) {
  if (project === null) return { kept: [...records], excluded: [] };
  const declared = records.filter((record) => record.cardMeta?.appliesTo !== void 0).map((record) => ({ record, appliesTo: record.cardMeta.appliesTo }));
  const result = filterKnowledgeByEdc(declared, project);
  const kept = new Set(result.kept.map((entry) => entry.record));
  return {
    kept: records.filter((record) => record.cardMeta?.appliesTo === void 0 || kept.has(record)),
    excluded: result.excluded.map((entry) => ({ record: entry.record.record, reason: entry.reason }))
  };
}
var canonicalJson = (value) => JSON.stringify(value, (_key, item) => {
  if (item && typeof item === "object" && !Array.isArray(item)) {
    return Object.fromEntries(
      Object.keys(item).sort().map((key) => [key, item[key]])
    );
  }
  return item;
});
var sha256 = (value) => createHash6("sha256").update(canonicalJson(value)).digest("hex");
var normalizeArtifacts = (value) => {
  if (!Array.isArray(value) || value.length < 1 || value.length > MANIFEST_MAX_ARTIFACTS) {
    throw new Error(RUN_INPUT_MANIFEST_INVALID);
  }
  const seen = /* @__PURE__ */ new Set();
  for (const item of value) {
    if (typeof item !== "string" || !ARTIFACT_TOKEN.test(item)) throw new Error(RUN_INPUT_MANIFEST_INVALID);
    seen.add(item);
  }
  return [...seen].sort();
};
function runInputManifestDigest(artifacts) {
  return sha256([...artifacts]);
}
function buildRunInputManifest(value) {
  if (value === void 0 || value === null) throw new Error(RUN_INPUT_MANIFEST_INVALID);
  const artifacts = normalizeArtifacts(value);
  return { artifacts, digest: sha256(artifacts) };
}
function parseRunInputManifest(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error(RUN_INPUT_MANIFEST_INVALID);
  const raw = value;
  const keys = Object.keys(raw).sort();
  if (keys.length !== MANIFEST_KEYS.length || keys.some((key) => !MANIFEST_KEYS.includes(key))) {
    throw new Error(RUN_INPUT_MANIFEST_INVALID);
  }
  const artifacts = normalizeArtifacts(raw.artifacts);
  if (typeof raw.digest !== "string" || !/^[a-f0-9]{64}$/.test(raw.digest)) throw new Error(RUN_INPUT_MANIFEST_INVALID);
  if (raw.digest !== sha256(artifacts)) throw new Error(RUN_INPUT_MANIFEST_INVALID);
  return { artifacts, digest: raw.digest };
}
var RETRIEVAL_RANKINGS = ["slots-scenario-topics", "scenario-topics", "topics-only"];
function withSourceDisclosure(record, discloseSources) {
  if (discloseSources || record.sources.length === 0) return record;
  return { ...record, sources: [], sourceCount: 0, redacted: true };
}
var cardOf = (record) => record.cardMeta ?? null;
function rankPinnedRecords(records, input = {}) {
  const manifest = input.manifest;
  const artifactSet = manifest ? new Set(manifest.artifacts) : void 0;
  const scenarios = input.scenarios;
  const topics = input.topics ?? [];
  const hasCards = records.some((record) => cardOf(record) !== null);
  const missingOf = (record) => {
    const meta = cardOf(record);
    if (!meta) return { slots: [], satisfied: false };
    const slots = [];
    for (const slot of meta.evidenceSlots) {
      const usable = artifactSet ? slot.sourcePriority.some((type) => artifactSet.has(type)) : false;
      if (usable) continue;
      slots.push({
        knowledgeId: record.knowledgeId,
        revision: record.revision,
        scenarioFamily: meta.scenarioFamily,
        slot: slot.slot,
        sourcePriority: [...slot.sourcePriority],
        requiredWhen: slot.requiredWhen,
        ...slot.onMissing !== void 0 ? { onMissing: slot.onMissing } : {},
        reason: artifactSet ? "ARTIFACT_TYPE_ABSENT" : "MANIFEST_ABSENT"
      });
    }
    return { slots, satisfied: slots.length === 0 };
  };
  const missingByRecord = /* @__PURE__ */ new Map();
  for (const record of records) missingByRecord.set(`${record.knowledgeId}@${record.revision}`, missingOf(record));
  const familyMatch = (record) => {
    const meta = cardOf(record);
    return Boolean(meta && scenarios && scenarios.has(meta.scenarioFamily));
  };
  const topicHits = (record) => topics.length === 0 ? 0 : topics.filter((topic) => record.topics.includes(topic)).length;
  const ranking = hasCards ? manifest ? "slots-scenario-topics" : "scenario-topics" : "topics-only";
  const ordered = [...records];
  if (!hasCards) {
    ordered.sort((a, b) => {
      const rank = (r) => r.scope === "project" ? 0 : r.scope === "plugin" ? 1 : 2;
      return rank(a) - rank(b) || a.knowledgeId.localeCompare(b.knowledgeId);
    });
  } else {
    ordered.sort((a, b) => {
      if (manifest) {
        const sa = missingByRecord.get(`${a.knowledgeId}@${a.revision}`)?.satisfied ? 1 : 0;
        const sb = missingByRecord.get(`${b.knowledgeId}@${b.revision}`)?.satisfied ? 1 : 0;
        if (sa !== sb) return sb - sa;
      }
      const fa = familyMatch(a) ? 1 : 0;
      const fb = familyMatch(b) ? 1 : 0;
      if (fa !== fb) return fb - fa;
      const ta = topicHits(a);
      const tb = topicHits(b);
      if (ta !== tb) return tb - ta;
      if (a.revision !== b.revision) return b.revision - a.revision;
      return a.knowledgeId.localeCompare(b.knowledgeId);
    });
  }
  const missingSlots = ordered.flatMap((record) => missingByRecord.get(`${record.knowledgeId}@${record.revision}`)?.slots ?? []);
  const visible = /* @__PURE__ */ new Map();
  for (const record of records) visible.set(record.knowledgeId, record);
  const exclusionOf = /* @__PURE__ */ new Map();
  for (const entry of input.excluded ?? []) exclusionOf.set(entry.knowledgeId, entry.reason);
  const conflicts = [];
  const seenPairs = /* @__PURE__ */ new Set();
  for (const record of ordered) {
    const meta = cardOf(record);
    if (!meta) continue;
    for (const ref of meta.conflictsWith) {
      const pair = [record.knowledgeId, ref.knowledgeId].sort().join("|");
      const key = `${pair}|${ref.relation}`;
      if (seenPairs.has(key)) continue;
      seenPairs.add(key);
      const target = visible.get(ref.knowledgeId);
      const exclusionReason = exclusionOf.get(ref.knowledgeId);
      conflicts.push({
        knowledgeId: record.knowledgeId,
        revision: record.revision,
        scenarioFamily: meta.scenarioFamily,
        with: ref.knowledgeId,
        relation: ref.relation,
        status: target ? "PRESENT_IN_SNAPSHOT" : exclusionReason ? "TARGET_NOT_VISIBLE" : "TARGET_NOT_IN_SNAPSHOT",
        ...target ? {} : exclusionReason ? { exclusionReason } : {}
      });
    }
  }
  return { items: ordered, ranking, missingSlots, conflicts };
}
function zeroMatchReason(total, excluded) {
  if (total === 0) return "SNAPSHOT_EMPTY";
  if (excluded >= total) return "ALL_EXCLUDED";
  return "FILTERS_EXCLUDED_ALL";
}

// src/triage/learning-triage.ts
function isBlank4(value) {
  return value.trim() === "";
}
function validateTriageDecision(input) {
  if (isBlank4(input.decision.caseId)) return "TRIAGE_CASE_ID_INVALID";
  if (!input.authorizedSubjects.includes(input.decision.decidedBy.subject)) return "TRIAGE_NOT_AUTHORIZED";
  if (input.decision.decidedBy.independent !== true) return "TRIAGE_NOT_INDEPENDENT";
  if (!input.approvedPlanIds.includes(input.decision.planId)) return "TRIAGE_PLAN_NOT_APPROVED";
  return null;
}
function adoptionGate(eligibility) {
  if (eligibility.category !== "transferable-experience") return "TRIAGE_NOT_TRANSFERABLE";
  if (eligibility.deprojected !== true) return "TRIAGE_NOT_DEPROJECTED";
  if (eligibility.deduplicated !== true) return "TRIAGE_NOT_DEDUPLICATED";
  if (eligibility.independentlyVerified !== true) return "TRIAGE_NOT_INDEPENDENTLY_VERIFIED";
  if (eligibility.audiencePublished !== true) return "TRIAGE_AUDIENCE_UNPUBLISHED";
  return null;
}

// src/context-assembly.ts
var KNOWLEDGE_CONTEXT_BUDGET_INVALID = "KNOWLEDGE_CONTEXT_BUDGET_INVALID";
function limitOf(value) {
  if (value === void 0) return null;
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(KNOWLEDGE_CONTEXT_BUDGET_INVALID);
  return value;
}
function assembleContext(ranked, budget = {}) {
  const maxItems = limitOf(budget.maxItems);
  const maxChars = limitOf(budget.maxChars);
  const measure = budget.measure ?? ((record) => canonical(record).length);
  const loaded = [];
  const dropped = [];
  let usedChars = 0;
  let full = false;
  for (const record of ranked.items) {
    if (full) {
      dropped.push({ knowledgeId: record.knowledgeId, revision: record.revision, reason: "BUDGET_EXCEEDED" });
      continue;
    }
    const chars = measure(record);
    if (!Number.isSafeInteger(chars) || chars < 0) throw new Error(KNOWLEDGE_CONTEXT_BUDGET_INVALID);
    const overItems = maxItems !== null && loaded.length >= maxItems;
    const overChars = maxChars !== null && usedChars + chars > maxChars;
    if (overItems || overChars) {
      full = true;
      dropped.push({ knowledgeId: record.knowledgeId, revision: record.revision, reason: "BUDGET_EXCEEDED" });
      continue;
    }
    usedChars += chars;
    loaded.push({ knowledgeId: record.knowledgeId, revision: record.revision, chars });
  }
  return {
    loaded,
    dropped,
    budget: { maxItems, maxChars, usedItems: loaded.length, usedChars, truncated: dropped.length > 0 },
    missingSlots: [...ranked.missingSlots],
    conflicts: [...ranked.conflicts]
  };
}

// src/binding/authoritative-binding-schema.ts
var KNOWLEDGE_BINDINGS_DDL = `CREATE TABLE IF NOT EXISTS knowledge_bindings (
  bind_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  plugin_id TEXT NOT NULL,
  org_id TEXT NOT NULL,
  region TEXT NOT NULL,
  digest TEXT NOT NULL,
  registered_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'superseded', 'revoked'))
)`;
var KNOWLEDGE_BINDINGS_ACTIVE_RUN_INDEX = `CREATE UNIQUE INDEX IF NOT EXISTS knowledge_bindings_active_run
  ON knowledge_bindings (run_id) WHERE status = 'active'`;
var isText = (value) => typeof value === "string" && value !== "";
function validateRegisterInput(input) {
  for (const field of ["bindId", "runId", "pluginId", "orgId", "region", "digest", "registeredAt"]) {
    if (!isText(input[field])) throw new Error(`KNOWLEDGE_BINDING_FIELD_INVALID:${field}`);
  }
  if (!Number.isFinite(Date.parse(input.registeredAt))) {
    throw new Error("KNOWLEDGE_BINDING_FIELD_INVALID:registeredAt");
  }
  return input;
}

// src/binding/authoritative-binding.ts
var KNOWLEDGE_RUN_BINDING_UNAVAILABLE = "KNOWLEDGE_RUN_BINDING_UNAVAILABLE";
var KNOWLEDGE_BINDING_RUN_ALREADY_ACTIVE = "KNOWLEDGE_BINDING_RUN_ALREADY_ACTIVE";
var KNOWLEDGE_BINDING_DUPLICATE = "KNOWLEDGE_BINDING_DUPLICATE";
var KNOWLEDGE_BINDING_NOT_ACTIVE = "KNOWLEDGE_BINDING_NOT_ACTIVE";

// src/binding/authoritative-binding-store.ts
var decode2 = (row) => ({
  bindId: String(row.bind_id),
  runId: String(row.run_id),
  pluginId: String(row.plugin_id),
  orgId: String(row.org_id),
  region: String(row.region),
  digest: String(row.digest),
  registeredAt: String(row.registered_at),
  status: String(row.status)
});
var copy = (record) => ({ ...record });
var SqliteAuthoritativeBindingRegistry = class {
  constructor(db) {
    this.db = db;
    this.db.exec(KNOWLEDGE_BINDINGS_DDL);
    this.db.exec(KNOWLEDGE_BINDINGS_ACTIVE_RUN_INDEX);
  }
  db;
  /** 登记绑定（固定 active）。重复 bindId、同 runId 双 active、字段非法一律拒绝，零写入。 */
  registerBinding(input) {
    validateRegisterInput(input);
    if (this.getBinding(input.bindId) !== void 0) {
      throw new Error(`${KNOWLEDGE_BINDING_DUPLICATE}:${input.bindId}`);
    }
    const existing = this.findActiveByRun(input.runId);
    if (existing !== void 0) {
      throw new Error(`${KNOWLEDGE_BINDING_RUN_ALREADY_ACTIVE}:${input.runId}/${existing.bindId}`);
    }
    this.db.prepare(
      `INSERT INTO knowledge_bindings(bind_id,run_id,plugin_id,org_id,region,digest,registered_at,status)
       VALUES(?,?,?,?,?,?,?,'active')`
    ).run(input.bindId, input.runId, input.pluginId, input.orgId, input.region, input.digest, input.registeredAt);
    return copy({ ...input, status: "active" });
  }
  /** 派发前取绑定：只认 active；取不到即抛 KNOWLEDGE_RUN_BINDING_UNAVAILABLE，绝不返回空。 */
  resolveBindingForRun(runId) {
    const record = this.findActiveByRun(runId);
    if (record === void 0) throw new Error(`${KNOWLEDGE_RUN_BINDING_UNAVAILABLE}:${runId}`);
    return copy(record);
  }
  /** 用新绑定取代旧绑定：旧绑定置 superseded（此后不可被 resolve 命中），新绑定须另一次登记。 */
  supersedeBinding(bindId, supersededAt) {
    const record = this.getBinding(bindId);
    if (record === void 0) throw new Error(`${KNOWLEDGE_BINDING_NOT_ACTIVE}:${bindId}`);
    if (record.status !== "active") throw new Error(`${KNOWLEDGE_BINDING_NOT_ACTIVE}:${bindId}`);
    if (!Number.isFinite(Date.parse(supersededAt))) {
      throw new Error("KNOWLEDGE_BINDING_FIELD_INVALID:supersededAt");
    }
    this.db.prepare("UPDATE knowledge_bindings SET status='superseded' WHERE bind_id=?").run(bindId);
    return copy({ ...record, status: "superseded" });
  }
  /** 按 bindId 读一条（含非 active）：审计/排障用；取不到返回 undefined。 */
  getBinding(bindId) {
    const row = this.db.prepare("SELECT * FROM knowledge_bindings WHERE bind_id=?").get(bindId);
    return row === void 0 ? void 0 : decode2(row);
  }
  /** 当前 active 绑定条数（测试与运维读数）。 */
  activeCount() {
    const row = this.db.prepare("SELECT COUNT(*) AS count FROM knowledge_bindings WHERE status='active'").get();
    return Number(row?.count ?? 0);
  }
  findActiveByRun(runId) {
    const row = this.db.prepare(
      "SELECT * FROM knowledge_bindings WHERE run_id=? AND status='active' LIMIT 1"
    ).get(runId);
    return row === void 0 ? void 0 : decode2(row);
  }
};
var createSqliteAuthoritativeBindingRegistry = (db) => new SqliteAuthoritativeBindingRegistry(db);

// src/baseline/work-baseline-schema.ts
var WORK_BASELINE_SCHEMA_DDL = `
    -- Work \u6743\u5A01\u57FA\u7EBF\uFF1A\u6765\u6E90 Run\u3001\u9AD8\u7F6E\u4FE1 EDC \u58F0\u660E\uFF08\u672A\u77E5/\u672A\u58F0\u660E\u4E3A NULL\uFF09\u3001\u6295\u5F71\u6458\u8981\u3002
    -- PLT-01\uFF1Abaseline_extra \u4EE5 JSON \u5217\u627F\u8F7D\u5E94\u7528\u53D1\u5E03\u3001\u8FD0\u884C\u5305\u6458\u8981\u3001\u77E5\u8BC6\u5FEB\u7167\u6458\u8981\u3001\u6863\u6848\u4FEE\u8BA2\u4E0E\u8DEF\u7531\u7248\u672C\uFF0C
    -- \u4E0D\u5347 schema \u7248\u672C\uFF1B\u65E7\u884C\u8BE5\u5217\u4E3A NULL\u3002
    CREATE TABLE IF NOT EXISTS work_baselines(
      work_id TEXT NOT NULL,
      baseline_version INTEGER NOT NULL,
      source_run_id TEXT NOT NULL,
      edc_declaration TEXT,
      projection_digest TEXT NOT NULL,
      created_at TEXT NOT NULL,
      baseline_extra TEXT,
      PRIMARY KEY(work_id, baseline_version)
    ) STRICT;
    -- \u5404\u89D2\u8272\u4E0A\u4E0B\u6587\u767B\u8BB0\uFF1A\u53EA\u5B58\u7ED1\u5B9A\u5F15\u7528\u4E0E\u4E0A\u4E0B\u6587\u6458\u8981\uFF0C\u4E0D\u5B58\u77E5\u8BC6\u6B63\u6587\u3002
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
      ON work_baselines(work_id, baseline_version);
`;
function applyWorkBaselineSchema(db) {
  db.exec(WORK_BASELINE_SCHEMA_DDL);
  const columns = db.prepare("PRAGMA table_info(work_baselines)").all().map((row) => String(row.name));
  if (!columns.includes("baseline_extra")) {
    db.exec("ALTER TABLE work_baselines ADD COLUMN baseline_extra TEXT");
  }
}

// src/baseline/work-baseline.ts
var WorkBaselineError = class extends Error {
  code;
  constructor(code, detail) {
    super(detail === void 0 ? code : `${code}:${detail}`);
    this.name = "WorkBaselineError";
    this.code = code;
  }
};
var projectionText = (projection) => canonical({
  workId: projection.workId,
  baselineVersion: projection.baselineVersion,
  sourceRunId: projection.sourceRunId,
  edcDeclaration: projection.edcDeclaration,
  bindings: [...projection.bindings].map((binding) => ({ roleId: binding.roleId, bindingRef: binding.bindingRef, contextDigest: binding.contextDigest })).sort((a, b) => a.roleId.localeCompare(b.roleId)),
  // PLT-01 增补段：缺省不写键，保证旧投影（无这些键）与新投影的摘要口径一致。
  ...projection.release != null ? { release: projection.release } : {},
  ...projection.runPackageDigest != null ? { runPackageDigest: projection.runPackageDigest } : {},
  ...projection.knowledgeSnapshotDigest != null ? { knowledgeSnapshotDigest: projection.knowledgeSnapshotDigest } : {},
  ...projection.profileRevision != null ? { profileRevision: projection.profileRevision } : {},
  ...projection.routing != null ? { routing: projection.routing } : {}
});
var projectionOf = (baseline, bindings) => ({
  workId: baseline.workId,
  baselineVersion: baseline.baselineVersion,
  sourceRunId: baseline.sourceRunId,
  edcDeclaration: baseline.edcDeclaration,
  bindings: [...bindings].sort((a, b) => a.roleId.localeCompare(b.roleId)).map((binding) => ({ roleId: binding.roleId, bindingRef: binding.bindingRef, contextDigest: binding.contextDigest })),
  ...baseline.release != null ? { release: baseline.release } : {},
  ...baseline.runPackageDigest != null ? { runPackageDigest: baseline.runPackageDigest } : {},
  ...baseline.knowledgeSnapshotDigest != null ? { knowledgeSnapshotDigest: baseline.knowledgeSnapshotDigest } : {},
  ...baseline.profileRevision != null ? { profileRevision: baseline.profileRevision } : {},
  ...baseline.routing != null ? { routing: baseline.routing } : {}
});
var DIGEST_PATTERN = /^[a-f0-9]{64}$/;
function decodeExtra(raw) {
  if (raw === null || raw === void 0 || raw === "") return {};
  let parsed;
  try {
    parsed = JSON.parse(String(raw));
  } catch {
    throw new WorkBaselineError("WORK_BASELINE_INVALID", "baseline_extra: not JSON");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new WorkBaselineError("WORK_BASELINE_INVALID", "baseline_extra: not an object");
  }
  const extra = parsed;
  const result = {};
  if (extra.release !== void 0 && extra.release !== null) {
    const release = extra.release;
    if (typeof release.releaseId !== "string" || typeof release.version !== "number" || typeof release.manifestDigest !== "string" || !DIGEST_PATTERN.test(release.manifestDigest)) {
      throw new WorkBaselineError("WORK_BASELINE_INVALID", "baseline_extra.release");
    }
    result.release = { releaseId: release.releaseId, version: release.version, manifestDigest: release.manifestDigest };
  } else if (extra.release === null) result.release = null;
  if (extra.runPackageDigest !== void 0) {
    if (extra.runPackageDigest !== null && (typeof extra.runPackageDigest !== "string" || !DIGEST_PATTERN.test(extra.runPackageDigest))) {
      throw new WorkBaselineError("WORK_BASELINE_INVALID", "baseline_extra.runPackageDigest");
    }
    result.runPackageDigest = extra.runPackageDigest;
  }
  if (extra.knowledgeSnapshotDigest !== void 0) {
    if (extra.knowledgeSnapshotDigest !== null && (typeof extra.knowledgeSnapshotDigest !== "string" || !DIGEST_PATTERN.test(extra.knowledgeSnapshotDigest))) {
      throw new WorkBaselineError("WORK_BASELINE_INVALID", "baseline_extra.knowledgeSnapshotDigest");
    }
    result.knowledgeSnapshotDigest = extra.knowledgeSnapshotDigest;
  }
  if (extra.profileRevision !== void 0) {
    if (extra.profileRevision !== null && (!Number.isSafeInteger(extra.profileRevision) || Number(extra.profileRevision) < 1)) {
      throw new WorkBaselineError("WORK_BASELINE_INVALID", "baseline_extra.profileRevision");
    }
    result.profileRevision = extra.profileRevision;
  }
  if (extra.routing !== void 0) {
    if (extra.routing !== null && (typeof extra.routing !== "object" || Array.isArray(extra.routing))) {
      throw new WorkBaselineError("WORK_BASELINE_INVALID", "baseline_extra.routing");
    }
    result.routing = extra.routing;
  }
  return result;
}
var decodeBaseline = (row) => ({
  workId: String(row.work_id),
  baselineVersion: Number(row.baseline_version),
  sourceRunId: String(row.source_run_id),
  edcDeclaration: row.edc_declaration === null || row.edc_declaration === void 0 ? null : String(row.edc_declaration),
  projectionDigest: String(row.projection_digest),
  createdAt: String(row.created_at),
  ...decodeExtra(row.baseline_extra)
});
var decodeBinding = (row) => ({
  workId: String(row.work_id),
  baselineVersion: Number(row.baseline_version),
  roleId: String(row.role_id),
  bindingRef: String(row.binding_ref),
  contextDigest: String(row.context_digest),
  createdAt: String(row.created_at)
});
function assertInput(record) {
  const fail7 = (detail) => {
    throw new WorkBaselineError("WORK_BASELINE_INVALID", detail);
  };
  try {
    identifier(record.workId);
    identifier(record.sourceRunId);
    if (record.edcDeclaration !== void 0) identifier(record.edcDeclaration);
    if (record.release !== void 0) {
      identifier(record.release.releaseId);
      if (!Number.isSafeInteger(record.release.version) || record.release.version < 1) fail7("release.version");
      if (!DIGEST_PATTERN.test(record.release.manifestDigest)) fail7("release.manifestDigest");
    }
    for (const [field, value] of [
      ["runPackageDigest", record.runPackageDigest],
      ["knowledgeSnapshotDigest", record.knowledgeSnapshotDigest]
    ]) {
      if (value !== void 0 && !DIGEST_PATTERN.test(value)) fail7(field);
    }
    if (record.profileRevision !== void 0 && (!Number.isSafeInteger(record.profileRevision) || record.profileRevision < 1)) {
      fail7("profileRevision");
    }
    if (record.routing !== void 0 && (record.routing === null || typeof record.routing !== "object" || Array.isArray(record.routing))) {
      fail7("routing");
    }
    if (typeof record.createdAt !== "string" || Number.isNaN(Date.parse(record.createdAt))) fail7(`createdAt: ${String(record.createdAt)}`);
    const seen = /* @__PURE__ */ new Set();
    for (const binding of record.bindings) {
      identifier(binding.roleId);
      identifier(binding.bindingRef);
      if (seen.has(binding.roleId)) fail7(`duplicate roleId: ${binding.roleId}`);
      seen.add(binding.roleId);
    }
  } catch (error) {
    if (error instanceof WorkBaselineError) throw error;
    throw new WorkBaselineError("WORK_BASELINE_INVALID", error.message);
  }
}
function recordWorkBaseline(db, record) {
  assertInput(record);
  applyWorkBaselineSchema(db);
  const current = db.prepare("SELECT MAX(baseline_version) AS version FROM work_baselines WHERE work_id=?").get(record.workId);
  const baselineVersion = Number(current?.version ?? 0) + 1;
  const edcDeclaration = record.edcDeclaration ?? null;
  const bindings = record.bindings.map((binding) => ({
    workId: record.workId,
    baselineVersion,
    roleId: binding.roleId,
    bindingRef: binding.bindingRef,
    contextDigest: digest(binding.context),
    createdAt: record.createdAt
  })).sort((a, b) => a.roleId.localeCompare(b.roleId));
  const extra = {
    ...record.release !== void 0 ? { release: record.release } : {},
    ...record.runPackageDigest !== void 0 ? { runPackageDigest: record.runPackageDigest } : {},
    ...record.knowledgeSnapshotDigest !== void 0 ? { knowledgeSnapshotDigest: record.knowledgeSnapshotDigest } : {},
    ...record.profileRevision !== void 0 ? { profileRevision: record.profileRevision } : {},
    ...record.routing !== void 0 ? { routing: record.routing } : {}
  };
  const extraJson = Object.keys(extra).length === 0 ? null : canonical(extra);
  const projection = {
    workId: record.workId,
    baselineVersion,
    sourceRunId: record.sourceRunId,
    edcDeclaration,
    bindings: bindings.map((binding) => ({
      roleId: binding.roleId,
      bindingRef: binding.bindingRef,
      contextDigest: binding.contextDigest
    })),
    ...extra
  };
  const projectionDigest = digest(projectionText(projection));
  db.prepare(
    `INSERT INTO work_baselines(work_id,baseline_version,source_run_id,edc_declaration,projection_digest,created_at,baseline_extra)
     VALUES(?,?,?,?,?,?,?)`
  ).run(record.workId, baselineVersion, record.sourceRunId, edcDeclaration, projectionDigest, record.createdAt, extraJson);
  const insertBinding = db.prepare(
    `INSERT INTO work_baseline_bindings(work_id,baseline_version,role_id,binding_ref,context_digest,created_at)
     VALUES(?,?,?,?,?,?)`
  );
  for (const binding of bindings) {
    insertBinding.run(
      binding.workId,
      binding.baselineVersion,
      binding.roleId,
      binding.bindingRef,
      binding.contextDigest,
      binding.createdAt
    );
  }
  return {
    workId: record.workId,
    baselineVersion,
    sourceRunId: record.sourceRunId,
    edcDeclaration,
    projectionDigest,
    createdAt: record.createdAt,
    ...extra
  };
}
function getWorkBaseline(db, workId, version) {
  applyWorkBaselineSchema(db);
  const row = version === void 0 ? db.prepare("SELECT * FROM work_baselines WHERE work_id=? ORDER BY baseline_version DESC LIMIT 1").get(workId) : db.prepare("SELECT * FROM work_baselines WHERE work_id=? AND baseline_version=?").get(workId, version);
  return row === void 0 ? void 0 : decodeBaseline(row);
}
function listWorkBaselineBindings(db, workId, version) {
  const baseline = getWorkBaseline(db, workId, version);
  if (baseline === void 0) return [];
  const rows = db.prepare(
    "SELECT * FROM work_baseline_bindings WHERE work_id=? AND baseline_version=? ORDER BY role_id"
  ).all(workId, baseline.baselineVersion);
  return rows.map((row) => decodeBinding(row));
}
function resolveRoleBinding(db, workId, roleId, version) {
  const baseline = getWorkBaseline(db, workId, version);
  if (baseline === void 0) return void 0;
  const row = db.prepare(
    "SELECT * FROM work_baseline_bindings WHERE work_id=? AND baseline_version=? AND role_id=?"
  ).get(workId, baseline.baselineVersion, roleId);
  return row === void 0 ? void 0 : decodeBinding(row);
}
function verifyProjectionIntegrity(db, projection) {
  const baseline = getWorkBaseline(db, projection.workId, projection.baselineVersion);
  if (baseline === void 0) {
    return { ok: false, code: "PROJECTION_MISMATCH", detail: `baseline missing: ${projection.workId}#${projection.baselineVersion}` };
  }
  if (digest(projectionText(projection)) !== baseline.projectionDigest) {
    return { ok: false, code: "PROJECTION_MISMATCH", detail: "projection digest differs" };
  }
  const stored = projectionOf(baseline, listWorkBaselineBindings(db, projection.workId, projection.baselineVersion));
  if (canonical(stored) !== canonical(projection)) {
    return { ok: false, code: "PROJECTION_MISMATCH", detail: "projection content differs" };
  }
  return { ok: true };
}
function projectionOfWorkBaseline(db, workId, version) {
  const baseline = getWorkBaseline(db, workId, version);
  if (baseline === void 0) return void 0;
  return projectionOf(baseline, listWorkBaselineBindings(db, workId, baseline.baselineVersion));
}
var projectionDigestOf = (projection) => digest(projectionText(projection));
function resolveEdcAuthority(db, workId, requestedEdc, version) {
  const baseline = getWorkBaseline(db, workId, version);
  if (baseline === void 0) throw new WorkBaselineError("WORK_BASELINE_NOT_FOUND", workId);
  const requested = requestedEdc ?? null;
  const wildcard = baseline.edcDeclaration === null || requested !== null && requested !== baseline.edcDeclaration;
  return {
    workId,
    baselineVersion: baseline.baselineVersion,
    edc: baseline.edcDeclaration,
    requestedEdc: requested,
    wildcard,
    source: "BASELINE"
  };
}

// src/binding.ts
var EPOCH_STRIDE = 1e5;
function bindingEpochFor(releaseVersion, seq) {
  if (!Number.isSafeInteger(seq) || seq < 1) throw new Error("KNOWLEDGE_BIND_REQUEST_INVALID");
  const version = releaseVersion ?? 0;
  if (!Number.isSafeInteger(version) || version < 0) throw new Error("KNOWLEDGE_BIND_REQUEST_INVALID");
  return version * EPOCH_STRIDE + seq;
}
function validateBindScope(scope) {
  identifier(scope.orgId);
  identifier(scope.region);
  identifier(scope.projectId);
  identifier(scope.pluginId);
  if (scope.scenario !== void 0) identifier(scope.scenario);
}
function scopeToContext(scope) {
  const context = {
    pluginId: scope.pluginId,
    projectId: scope.projectId,
    orgId: scope.orgId,
    region: scope.region
  };
  if (scope.scenario !== void 0) context.scenario = scope.scenario;
  if (scope.edc !== void 0) context.edc = scope.edc;
  if (scope.locale !== void 0) context.locale = scope.locale;
  return context;
}
function bindScopeOf(orgId, region, projectId, pluginId, scenario) {
  const scope = { orgId, region, projectId, pluginId };
  if (scenario !== void 0) scope.scenario = scenario;
  return scope;
}
function buildBind(input) {
  validateBindScope(input.scope);
  identifier(input.app.appId);
  identifier(input.app.appVersion);
  if (typeof input.app.releaseDigest !== "string" || !input.app.releaseDigest) {
    throw new Error("KNOWLEDGE_BIND_REQUEST_INVALID");
  }
  const excluded = input.excluded ?? [];
  const policy = {
    declaration: input.declaration ?? "consumes",
    mode: input.snapshot.records.length ? "PINNED" : "EMPTY_PINNED"
  };
  const bindDigest = digest({
    bindId: input.bindId,
    bindingEpoch: input.bindingEpoch,
    scope: input.scope,
    snapshot: {
      context: input.snapshot.context,
      records: input.snapshot.records,
      snapshotDigest: input.snapshot.snapshotDigest,
      total: input.snapshot.total
    },
    ...input.release !== void 0 ? { release: input.release } : {},
    excluded,
    policy
  });
  const bind = {
    bindId: input.bindId,
    bindingEpoch: input.bindingEpoch,
    bindDigest,
    issuedAt: input.issuedAt,
    validUntil: input.validUntil,
    scope: input.scope,
    app: input.app,
    snapshot: input.snapshot,
    excluded,
    policy
  };
  if (input.release !== void 0) bind.release = input.release;
  return bind;
}
function idempotencyContentDigest(input) {
  return digest({
    orgId: input.orgId,
    region: input.region,
    pluginId: input.pluginId,
    projectId: input.projectId,
    scenario: input.scenario ?? null,
    appId: input.appId,
    appVersion: input.appVersion,
    releaseDigest: input.releaseDigest,
    expectedReleaseVersion: input.expectedReleaseVersion ?? null,
    requestedTtlSeconds: input.requestedTtlSeconds ?? 900,
    declaration: input.declaration ?? "consumes",
    edc: input.edc ?? null,
    locale: input.locale ?? null
  });
}
function isExpired(bind, nowMs = Date.now()) {
  const until = Date.parse(bind.validUntil);
  return Number.isFinite(until) && nowMs >= until;
}
var BindingRegistry = class {
  binds = /* @__PURE__ */ new Map();
  idempotency = /* @__PURE__ */ new Map();
  get(bindId) {
    return this.binds.get(bindId);
  }
  put(bind) {
    this.binds.set(bind.bindId, bind);
  }
  lookupKey(key) {
    return this.idempotency.get(key);
  }
  rememberKey(key, contentDigest2, bindId) {
    this.idempotency.set(key, { contentDigest: contentDigest2, bindId });
  }
};

// src/manifest.ts
import { readFileSync as readFileSync2 } from "node:fs";

// src/clinicalRoles.ts
import { createHash as createHash8 } from "node:crypto";

// src/role-cards/snapshot-v2.ts
import { createHash as createHash7 } from "node:crypto";

// src/role-cards/card-v2.ts
var ROLE_CARD_EXPERIENCE_LEVELS = ["junior", "senior", "expert"];
function fail2(detail) {
  throw new Error(`ROLE_CARD_INVALID:${detail}`);
}
var isPlainObject2 = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
var closedKeys = (record, keys, detail) => {
  for (const key of Object.keys(record)) if (!keys.includes(key)) fail2(`${detail}:${key}`);
};
var text2 = (value, detail, max) => {
  if (typeof value !== "string" || !value.trim() || value.length > max) fail2(detail);
  return value;
};
var optionalText = (value, detail, max) => {
  if (value === void 0) return void 0;
  return text2(value, detail, max);
};
var strings = (value, detail) => {
  if (!Array.isArray(value) || value.length > 128) fail2(detail);
  return Object.freeze(value.map((item) => text2(item, detail, 4096)));
};
var roleIdentifier = (value, detail) => {
  if (typeof value !== "string") fail2(detail);
  try {
    identifier(value);
  } catch {
    fail2(detail);
  }
  return value;
};
var priorityOf = (value) => {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) fail2("priority");
  return value;
};
var CARD_KEYS = [
  "id",
  "version",
  "names",
  "mission",
  "responsibilities",
  "deliverables",
  "definitionOfDone",
  "checklists",
  "knowledgeLens",
  "capabilities",
  "dataVisibility",
  "handoff",
  "decisionRights",
  "independence",
  "guidance",
  "priority",
  "provider",
  "verification",
  "experienceLevels"
];
var namesOf = (value) => {
  if (!isPlainObject2(value)) fail2("names");
  closedKeys(value, ["zh", "en"], "names");
  return Object.freeze({ zh: text2(value.zh, "names", 160), en: text2(value.en, "names", 160) });
};
var knowledgeLensOf = (value) => {
  if (!isPlainObject2(value)) fail2("knowledge-lens");
  closedKeys(value, ["topics", "scenarioFamilies", "pageSets", "edcFamilies"], "knowledge-lens");
  return Object.freeze({
    topics: strings(value.topics, "knowledge-lens"),
    scenarioFamilies: strings(value.scenarioFamilies, "knowledge-lens"),
    pageSets: strings(value.pageSets, "knowledge-lens"),
    edcFamilies: strings(value.edcFamilies, "knowledge-lens")
  });
};
var checklistsOf = (value) => {
  if (!Array.isArray(value) || value.length > 64) fail2("checklists");
  return Object.freeze(value.map((entry) => {
    if (!isPlainObject2(entry)) fail2("checklists");
    closedKeys(entry, ["scenarioFamily", "items"], "checklists");
    return Object.freeze({
      scenarioFamily: text2(entry.scenarioFamily, "checklists", 64),
      items: strings(entry.items, "checklists")
    });
  }));
};
var handoffOf = (value) => {
  if (!isPlainObject2(value)) fail2("handoff");
  closedKeys(value, ["accepts", "produces"], "handoff");
  return Object.freeze({ accepts: strings(value.accepts, "handoff"), produces: strings(value.produces, "handoff") });
};
var decisionRightsOf = (value) => {
  if (!isPlainObject2(value)) fail2("decision-rights");
  closedKeys(value, ["A3", "A2", "A1"], "decision-rights");
  return Object.freeze({
    A3: strings(value.A3, "decision-rights"),
    A2: strings(value.A2, "decision-rights"),
    A1: strings(value.A1, "decision-rights")
  });
};
var independenceOf = (value) => {
  if (!isPlainObject2(value)) fail2("independence");
  closedKeys(value, ["mustDifferFrom", "executionDomainLevel"], "independence");
  if (typeof value.executionDomainLevel !== "string" || value.executionDomainLevel.length > 64) fail2("independence");
  return Object.freeze({ mustDifferFrom: strings(value.mustDifferFrom, "independence"), executionDomainLevel: value.executionDomainLevel });
};
var verificationOf = (value) => {
  if (!isPlainObject2(value)) fail2("verification");
  closedKeys(value, ["status", "businessRole", "qaRole", "verifiedAt"], "verification");
  if (value.status !== "pending" && value.status !== "verified") fail2("verification");
  return Object.freeze({
    status: value.status,
    businessRole: optionalText(value.businessRole, "verification", 160),
    qaRole: optionalText(value.qaRole, "verification", 160),
    verifiedAt: optionalText(value.verifiedAt, "verification", 64)
  });
};
var experienceLevelsOf = (value) => {
  if (!Array.isArray(value) || value.length === 0) fail2("experience-levels");
  return Object.freeze(value.map((level) => {
    if (typeof level !== "string" || !ROLE_CARD_EXPERIENCE_LEVELS.includes(level)) fail2("experience-levels");
    return level;
  }));
};
var providerOf = (value) => {
  if (!isPlainObject2(value)) fail2("provider");
  closedKeys(value, ["pluginId", "pluginVersion", "agentVersion"], "provider");
  return Object.freeze({
    pluginId: roleIdentifier(value.pluginId, "provider"),
    pluginVersion: text2(value.pluginVersion, "provider", 32),
    agentVersion: text2(value.agentVersion, "provider", 32)
  });
};
function normalizeCardV2(value) {
  if (!isPlainObject2(value)) fail2("card");
  closedKeys(value, CARD_KEYS, "unknown-field");
  if (!Array.isArray(value.responsibilities) || !Array.isArray(value.deliverables) || !Array.isArray(value.definitionOfDone) || !Array.isArray(value.capabilities) || !Array.isArray(value.dataVisibility)) fail2("card");
  if (typeof value.version !== "string" || !/^\d+\.\d+\.\d+$/.test(value.version)) fail2("version");
  return Object.freeze({
    id: roleIdentifier(value.id, "id"),
    version: value.version,
    names: namesOf(value.names),
    mission: text2(value.mission, "mission", 512),
    responsibilities: strings(value.responsibilities, "responsibilities"),
    deliverables: strings(value.deliverables, "deliverables"),
    definitionOfDone: strings(value.definitionOfDone, "definition-of-done"),
    checklists: checklistsOf(value.checklists),
    knowledgeLens: knowledgeLensOf(value.knowledgeLens),
    capabilities: strings(value.capabilities, "capabilities"),
    dataVisibility: strings(value.dataVisibility, "data-visibility"),
    handoff: handoffOf(value.handoff),
    decisionRights: decisionRightsOf(value.decisionRights),
    independence: independenceOf(value.independence),
    guidance: text2(value.guidance, "guidance", 4096),
    priority: priorityOf(value.priority),
    provider: providerOf(value.provider),
    verification: verificationOf(value.verification),
    ...value.experienceLevels === void 0 ? {} : { experienceLevels: experienceLevelsOf(value.experienceLevels) }
  });
}

// src/role-cards/snapshot-v2.ts
var canonical4 = (value) => JSON.stringify(value);
var digest2 = (value) => createHash7("sha256").update(canonical4(value)).digest("hex");
var ROLE_DIGEST_HEX = /^[a-f0-9]{64}$/;
function fail3(code) {
  throw new Error(code);
}
var isPlainObject3 = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
var snapshotIdentifier = (value, code) => {
  if (typeof value !== "string") fail3(code);
  try {
    identifier(value);
  } catch {
    fail3(code);
  }
  return value;
};
var requirementOf = (entry) => {
  if (!isPlainObject3(entry)) fail3("CLINICAL_ROLE_SNAPSHOT_REQUIREMENT_INVALID");
  for (const key of Object.keys(entry)) {
    if (key !== "pluginId" && key !== "id" && key !== "version") fail3("CLINICAL_ROLE_SNAPSHOT_REQUIREMENT_INVALID");
  }
  return Object.freeze({
    pluginId: snapshotIdentifier(entry.pluginId, "CLINICAL_ROLE_SNAPSHOT_REQUIREMENT_INVALID"),
    id: snapshotIdentifier(entry.id, "CLINICAL_ROLE_SNAPSHOT_REQUIREMENT_INVALID"),
    version: snapshotIdentifier(entry.version, "CLINICAL_ROLE_SNAPSHOT_REQUIREMENT_INVALID")
  });
};
var requirementAt = (value, key) => {
  const raw = value[key];
  if (!Array.isArray(raw) || raw.length > 1024) fail3("CLINICAL_ROLE_SNAPSHOT_REQUIREMENTS_INVALID");
  return Object.freeze(raw.map((entry) => requirementOf(entry)));
};
function parseClinicalRoleSnapshotV2(value) {
  if (!isPlainObject3(value)) fail3("CLINICAL_ROLE_SNAPSHOT_INVALID");
  for (const key of Object.keys(value)) {
    if (key !== "version" && key !== "digest" && key !== "roles" && key !== "requirements") {
      fail3(`CLINICAL_ROLE_SNAPSHOT_UNKNOWN_FIELD:${key}`);
    }
  }
  if (value.version !== "2") fail3("CLINICAL_ROLE_SNAPSHOT_VERSION_INVALID");
  if (typeof value.digest !== "string" || !ROLE_DIGEST_HEX.test(value.digest)) {
    fail3("CLINICAL_ROLE_SNAPSHOT_DIGEST_INVALID");
  }
  if (!Array.isArray(value.roles) || value.roles.length > 1024) fail3("CLINICAL_ROLE_SNAPSHOT_ROLES_INVALID");
  const roles = Object.freeze(value.roles.map((entry) => normalizeCardV2(entry)));
  const requirements = requirementAt(value, "requirements");
  const recomputed = digest2({ version: "2", roles, requirements });
  if (recomputed !== value.digest) fail3("CLINICAL_ROLE_SNAPSHOT_DIGEST_MISMATCH");
  return Object.freeze({ version: "2", digest: value.digest, roles, requirements });
}

// src/clinicalRoles.ts
var canonical5 = (value) => JSON.stringify(value);
var digest3 = (value) => createHash8("sha256").update(canonical5(value)).digest("hex");
function createClinicalRoleSnapshot(manifests) {
  const sources = manifests.map(({ manifest, pluginVersion }) => ({
    manifest,
    pluginVersion,
    manifestDigest: manifestDigest(manifest)
  })).sort((a, b) => a.manifest.pluginId.localeCompare(b.manifest.pluginId) || a.pluginVersion.localeCompare(b.pluginVersion) || a.manifest.agent.version.localeCompare(b.manifest.agent.version) || a.manifestDigest.localeCompare(b.manifestDigest));
  const roles = [];
  const requirements = [];
  for (const source of sources) {
    for (const role of source.manifest.clinicalRoles ?? []) {
      roles.push({
        ...role,
        topics: [...role.topics],
        capabilities: [...role.capabilities],
        provider: {
          pluginId: source.manifest.pluginId,
          pluginVersion: source.pluginVersion,
          agentVersion: source.manifest.agent.version,
          manifestDigest: source.manifestDigest
        }
      });
    }
    for (const requirement of source.manifest.clinicalRoleRequirements ?? []) {
      requirements.push({ pluginId: source.manifest.pluginId, ...requirement });
    }
  }
  roles.sort((a, b) => a.id.localeCompare(b.id) || a.version.localeCompare(b.version) || b.priority - a.priority || a.provider.pluginId.localeCompare(b.provider.pluginId));
  requirements.sort((a, b) => a.pluginId.localeCompare(b.pluginId) || a.id.localeCompare(b.id) || a.version.localeCompare(b.version));
  const frozenRoles = Object.freeze(roles.map((role) => Object.freeze({
    ...role,
    topics: Object.freeze([...role.topics]),
    capabilities: Object.freeze([...role.capabilities]),
    provider: Object.freeze({ ...role.provider })
  })));
  const frozenRequirements = Object.freeze(requirements.map((item) => Object.freeze({ ...item })));
  const content = { version: "1", roles: frozenRoles, requirements: frozenRequirements };
  return Object.freeze({ ...content, digest: digest3(content) });
}
function selectClinicalRoles(snapshot, input) {
  const diagnostics = [];
  const explicit = input.roles ?? [];
  const requested = new Set(explicit.map((role) => `${role.id}@${role.version}`));
  for (const role of explicit) {
    if (!snapshot.roles.some((candidate) => candidate.id === role.id && candidate.version === role.version)) {
      diagnostics.push({ code: "ROLE_VERSION_NOT_FOUND", ...role, message: `No provider for ${role.id}@${role.version}.` });
    }
  }
  for (const requirement of snapshot.requirements) {
    if (!snapshot.roles.some((candidate) => candidate.id === requirement.id && candidate.version === requirement.version)) {
      diagnostics.push({
        code: "ROLE_REQUIREMENT_UNMET",
        ...requirement,
        message: `${requirement.pluginId} requires ${requirement.id}@${requirement.version}.`
      });
    }
  }
  const topics = new Set(input.topics ?? []);
  const capabilities = new Set(input.capabilities ?? []);
  const extend = input.extend === true;
  const matches = snapshot.roles.filter((role) => {
    if (requested.size && requested.has(`${role.id}@${role.version}`)) return true;
    if (requested.size && !extend) return false;
    if (topics.size && !role.topics.some((topic) => topics.has(topic))) return false;
    if (capabilities.size && !role.capabilities.some((capability) => capabilities.has(capability))) return false;
    return true;
  }).sort((a, b) => b.priority - a.priority);
  if (!matches.length && (requested.size || topics.size || capabilities.size) && !diagnostics.some((item) => item.code === "ROLE_VERSION_NOT_FOUND")) {
    diagnostics.push({ code: "ROLE_NO_MATCH", message: "No clinical role matches the task criteria." });
  }
  return Object.freeze({ diagnostics: Object.freeze(diagnostics), matches: Object.freeze(matches) });
}
var ROLE_DIGEST_HEX2 = /^[a-f0-9]{64}$/;
var snapshotFail = (code) => {
  throw new Error(code);
};
var snapshotIdentifier2 = (value, code) => {
  if (typeof value !== "string") snapshotFail(code);
  try {
    identifier(value);
  } catch {
    snapshotFail(code);
  }
  return value;
};
var snapshotText = (value, code, max) => {
  if (typeof value !== "string" || !value.trim() || value.length > max) snapshotFail(code);
  return value;
};
var snapshotIdentifiers = (value, code) => {
  if (!Array.isArray(value) || value.length > 128) snapshotFail(code);
  return Object.freeze(value.map((item) => snapshotIdentifier2(item, code)));
};
var isSnapshotRecord = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
function parseClinicalRoleSnapshot(value) {
  if (isSnapshotRecord(value) && value.version === "2") {
    return parseClinicalRoleSnapshotV2(value);
  }
  return parseClinicalRoleSnapshotV1(value);
}
function parseClinicalRoleSnapshotV1(value) {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) {
    snapshotFail("CLINICAL_ROLE_SNAPSHOT_INVALID");
  }
  const record = value;
  for (const key of Object.keys(record)) {
    if (key !== "version" && key !== "digest" && key !== "roles" && key !== "requirements") {
      snapshotFail(`CLINICAL_ROLE_SNAPSHOT_UNKNOWN_FIELD:${key}`);
    }
  }
  if (record.version !== "1") snapshotFail("CLINICAL_ROLE_SNAPSHOT_VERSION_INVALID");
  const rawDigest = typeof record.digest === "string" && ROLE_DIGEST_HEX2.test(record.digest) ? record.digest : snapshotFail("CLINICAL_ROLE_SNAPSHOT_DIGEST_INVALID");
  const rawRoles = Array.isArray(record.roles) && record.roles.length <= 1024 ? record.roles : snapshotFail("CLINICAL_ROLE_SNAPSHOT_ROLES_INVALID");
  const roles = Object.freeze(rawRoles.map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry) || Object.getPrototypeOf(entry) !== Object.prototype) {
      snapshotFail("CLINICAL_ROLE_SNAPSHOT_ROLE_INVALID");
    }
    const role = entry;
    for (const key of Object.keys(role)) {
      if (key !== "id" && key !== "version" && key !== "topics" && key !== "capabilities" && key !== "priority" && key !== "guidance" && key !== "provider") {
        snapshotFail("CLINICAL_ROLE_SNAPSHOT_ROLE_INVALID");
      }
    }
    if (!Number.isSafeInteger(role.priority)) snapshotFail("CLINICAL_ROLE_SNAPSHOT_ROLE_INVALID");
    if (!role.provider || typeof role.provider !== "object" || Array.isArray(role.provider) || Object.getPrototypeOf(role.provider) !== Object.prototype) {
      snapshotFail("CLINICAL_ROLE_SNAPSHOT_ROLE_INVALID");
    }
    const provider = role.provider;
    for (const key of Object.keys(provider)) {
      if (key !== "pluginId" && key !== "pluginVersion" && key !== "agentVersion" && key !== "manifestDigest") {
        snapshotFail("CLINICAL_ROLE_SNAPSHOT_ROLE_INVALID");
      }
    }
    if (typeof provider.manifestDigest !== "string" || !ROLE_DIGEST_HEX2.test(provider.manifestDigest)) {
      snapshotFail("CLINICAL_ROLE_SNAPSHOT_ROLE_INVALID");
    }
    return Object.freeze({
      id: snapshotIdentifier2(role.id, "CLINICAL_ROLE_SNAPSHOT_ROLE_INVALID"),
      version: snapshotIdentifier2(role.version, "CLINICAL_ROLE_SNAPSHOT_ROLE_INVALID"),
      topics: snapshotIdentifiers(role.topics, "CLINICAL_ROLE_SNAPSHOT_ROLE_INVALID"),
      capabilities: snapshotIdentifiers(role.capabilities, "CLINICAL_ROLE_SNAPSHOT_ROLE_INVALID"),
      priority: role.priority,
      guidance: snapshotText(role.guidance, "CLINICAL_ROLE_SNAPSHOT_ROLE_INVALID", 4096),
      provider: Object.freeze({
        pluginId: snapshotIdentifier2(provider.pluginId, "CLINICAL_ROLE_SNAPSHOT_ROLE_INVALID"),
        pluginVersion: snapshotIdentifier2(provider.pluginVersion, "CLINICAL_ROLE_SNAPSHOT_ROLE_INVALID"),
        agentVersion: snapshotIdentifier2(provider.agentVersion, "CLINICAL_ROLE_SNAPSHOT_ROLE_INVALID"),
        manifestDigest: provider.manifestDigest
      })
    });
  }));
  const rawRequirements = Array.isArray(record.requirements) && record.requirements.length <= 1024 ? record.requirements : snapshotFail("CLINICAL_ROLE_SNAPSHOT_REQUIREMENTS_INVALID");
  const requirements = Object.freeze(rawRequirements.map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry) || Object.getPrototypeOf(entry) !== Object.prototype) {
      snapshotFail("CLINICAL_ROLE_SNAPSHOT_REQUIREMENT_INVALID");
    }
    const requirement = entry;
    for (const key of Object.keys(requirement)) {
      if (key !== "pluginId" && key !== "id" && key !== "version") snapshotFail("CLINICAL_ROLE_SNAPSHOT_REQUIREMENT_INVALID");
    }
    return Object.freeze({
      pluginId: snapshotIdentifier2(requirement.pluginId, "CLINICAL_ROLE_SNAPSHOT_REQUIREMENT_INVALID"),
      id: snapshotIdentifier2(requirement.id, "CLINICAL_ROLE_SNAPSHOT_REQUIREMENT_INVALID"),
      version: snapshotIdentifier2(requirement.version, "CLINICAL_ROLE_SNAPSHOT_REQUIREMENT_INVALID")
    });
  }));
  const recomputed = digest3({ version: "1", roles, requirements });
  if (recomputed !== rawDigest) snapshotFail("CLINICAL_ROLE_SNAPSHOT_DIGEST_MISMATCH");
  return Object.freeze({ version: "1", digest: rawDigest, roles, requirements });
}

// src/manifest.ts
var KNOWLEDGE_MANIFEST_SCHEMA_VERSION = 2;
var FEEDBACK_EVENTS = [
  "run.failed",
  "run.succeeded",
  "qc.completed",
  "program.revised",
  "business.clarified"
];
var TOP_LEVEL = /* @__PURE__ */ new Set([
  "schemaVersion",
  "pluginId",
  "owner",
  "source",
  "taxonomy",
  "seeds",
  "validators",
  "capabilities",
  "noMethodKnowledge",
  "agent",
  "feedback",
  "goldenSet",
  "corpus",
  "scope",
  "clinicalRoles",
  "clinicalRoleRequirements",
  "pluginVersion"
]);
function fail4(code) {
  throw new Error(code);
}
var object = (value, code) => {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype)
    fail4(code);
  return value;
};
var unknownKeys = (value, allowed, code) => {
  for (const key of Object.keys(value)) if (!allowed.has(key)) fail4(`${code}:${key}`);
};
var nonEmpty = (value, max = 4096) => {
  if (typeof value !== "string" || !value.trim() || value.length > max) fail4("KNOWLEDGE_MANIFEST_TEXT_INVALID");
  return value.trim();
};
var identifierList = (value, code, max = 128) => {
  if (!Array.isArray(value) || value.length > max) fail4(code);
  for (const item of value) identifier(item);
  return [...new Set(value)];
};
var identifierValue = (value) => {
  identifier(value);
  return value;
};
var deepFreeze2 = (value) => {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) deepFreeze2(child);
    Object.freeze(value);
  }
  return value;
};
function parseKnowledgeManifest(value) {
  const raw = object(value, "KNOWLEDGE_MANIFEST_INVALID");
  unknownKeys(raw, TOP_LEVEL, "KNOWLEDGE_MANIFEST_UNKNOWN_FIELD");
  if (raw.schemaVersion !== KNOWLEDGE_MANIFEST_SCHEMA_VERSION) fail4("KNOWLEDGE_MANIFEST_SCHEMA_UNSUPPORTED");
  const pluginId = identifierValue(raw.pluginId);
  const owner = nonEmpty(raw.owner, 200);
  const source = nonEmpty(raw.source, 512);
  const taxonomyRaw = object(raw.taxonomy, "KNOWLEDGE_MANIFEST_TAXONOMY_INVALID");
  unknownKeys(taxonomyRaw, /* @__PURE__ */ new Set(["topics", "scenarioAliases"]), "KNOWLEDGE_MANIFEST_UNKNOWN_FIELD");
  const topics = identifierList(taxonomyRaw.topics, "KNOWLEDGE_MANIFEST_TOPICS_INVALID");
  if (!topics.length) fail4("KNOWLEDGE_MANIFEST_TOPICS_INVALID");
  const scenarioAliases = {};
  if (taxonomyRaw.scenarioAliases !== void 0) {
    const aliases = object(taxonomyRaw.scenarioAliases, "KNOWLEDGE_MANIFEST_ALIAS_INVALID");
    for (const [key, values] of Object.entries(aliases)) {
      identifier(key);
      scenarioAliases[key] = identifierList(values, "KNOWLEDGE_MANIFEST_ALIAS_INVALID");
    }
  }
  const seedsRaw = raw.seeds;
  if (!Array.isArray(seedsRaw) || seedsRaw.length > 512) fail4("KNOWLEDGE_MANIFEST_SEEDS_INVALID");
  const seeds = [];
  for (const entry of seedsRaw) {
    const seed2 = object(entry, "KNOWLEDGE_MANIFEST_SEEDS_INVALID");
    unknownKeys(seed2, /* @__PURE__ */ new Set(["knowledgeId", "topics", "claims", "validator"]), "KNOWLEDGE_MANIFEST_UNKNOWN_FIELD");
    const knowledgeId = identifierValue(seed2.knowledgeId);
    const seedTopics = identifierList(seed2.topics, "KNOWLEDGE_MANIFEST_SEEDS_INVALID");
    if (seed2.claims !== void 0 && (!Number.isSafeInteger(seed2.claims) || seed2.claims < 0))
      fail4("KNOWLEDGE_MANIFEST_SEEDS_INVALID");
    if (seed2.validator !== void 0) identifier(seed2.validator);
    seeds.push({
      knowledgeId,
      topics: seedTopics,
      ...seed2.claims !== void 0 ? { claims: seed2.claims } : {},
      ...seed2.validator !== void 0 ? { validator: seed2.validator } : {}
    });
  }
  if (new Set(seeds.map((seed2) => seed2.knowledgeId)).size !== seeds.length) fail4("KNOWLEDGE_MANIFEST_SEEDS_DUPLICATE");
  const validatorsRaw = raw.validators;
  if (!Array.isArray(validatorsRaw) || validatorsRaw.length > 64) fail4("KNOWLEDGE_MANIFEST_VALIDATORS_INVALID");
  const validators = [];
  for (const entry of validatorsRaw) {
    const validator = object(entry, "KNOWLEDGE_MANIFEST_VALIDATORS_INVALID");
    unknownKeys(validator, /* @__PURE__ */ new Set(["id", "version", "covers"]), "KNOWLEDGE_MANIFEST_UNKNOWN_FIELD");
    const covers = identifierList(validator.covers, "KNOWLEDGE_MANIFEST_VALIDATORS_INVALID");
    if (!covers.length) fail4("KNOWLEDGE_MANIFEST_VALIDATORS_INVALID");
    validators.push({
      id: identifierValue(validator.id),
      version: identifierValue(validator.version),
      covers
    });
  }
  if (new Set(validators.map((validator) => validator.id)).size !== validators.length)
    fail4("KNOWLEDGE_MANIFEST_VALIDATORS_DUPLICATE");
  for (const seed2 of seeds) {
    if (!seed2.validator) continue;
    const validator = validators.find((entry) => entry.id === seed2.validator);
    if (!validator || !validator.covers.includes(seed2.knowledgeId)) fail4("KNOWLEDGE_MANIFEST_VALIDATOR_UNBOUND");
  }
  const capabilitiesRaw = raw.capabilities;
  if (!Array.isArray(capabilitiesRaw) || capabilitiesRaw.length > 128) fail4("KNOWLEDGE_MANIFEST_CAPABILITIES_INVALID");
  const capabilities = capabilitiesRaw.map((entry) => {
    const capability = object(entry, "KNOWLEDGE_MANIFEST_CAPABILITIES_INVALID");
    unknownKeys(capability, /* @__PURE__ */ new Set(["tool", "topics"]), "KNOWLEDGE_MANIFEST_UNKNOWN_FIELD");
    return { tool: identifierValue(capability.tool), topics: identifierList(capability.topics, "KNOWLEDGE_MANIFEST_CAPABILITIES_INVALID") };
  });
  const noMethodRaw = raw.noMethodKnowledge ?? [];
  if (!Array.isArray(noMethodRaw) || noMethodRaw.length > 128) fail4("KNOWLEDGE_MANIFEST_CAPABILITIES_INVALID");
  const noMethodKnowledge = noMethodRaw.map((entry) => {
    const capability = object(entry, "KNOWLEDGE_MANIFEST_CAPABILITIES_INVALID");
    unknownKeys(capability, /* @__PURE__ */ new Set(["tool", "reason"]), "KNOWLEDGE_MANIFEST_UNKNOWN_FIELD");
    return { tool: identifierValue(capability.tool), reason: nonEmpty(capability.reason, 512) };
  });
  if (!seeds.length && !capabilities.length) fail4("KNOWLEDGE_MANIFEST_EMPTY");
  const agentRaw = object(raw.agent, "KNOWLEDGE_MANIFEST_AGENT_INVALID");
  unknownKeys(agentRaw, /* @__PURE__ */ new Set(["id", "version", "owner", "topics", "tools", "noMethodTools"]), "KNOWLEDGE_MANIFEST_UNKNOWN_FIELD");
  const agentTopics = identifierList(agentRaw.topics, "KNOWLEDGE_MANIFEST_AGENT_INVALID");
  if (!agentTopics.length) fail4("KNOWLEDGE_MANIFEST_AGENT_INVALID");
  const agentTools = Array.isArray(agentRaw.tools) ? agentRaw.tools.map((entry) => {
    const tool = object(entry, "KNOWLEDGE_MANIFEST_AGENT_INVALID");
    unknownKeys(tool, /* @__PURE__ */ new Set(["tool", "topics"]), "KNOWLEDGE_MANIFEST_UNKNOWN_FIELD");
    return { tool: identifierValue(tool.tool), topics: identifierList(tool.topics, "KNOWLEDGE_MANIFEST_AGENT_INVALID") };
  }) : fail4("KNOWLEDGE_MANIFEST_AGENT_INVALID");
  const agentNoMethod = Array.isArray(agentRaw.noMethodTools) ? agentRaw.noMethodTools.map((entry) => {
    const tool = object(entry, "KNOWLEDGE_MANIFEST_AGENT_INVALID");
    unknownKeys(tool, /* @__PURE__ */ new Set(["tool", "reason"]), "KNOWLEDGE_MANIFEST_UNKNOWN_FIELD");
    return { tool: identifierValue(tool.tool), reason: nonEmpty(tool.reason, 512) };
  }) : fail4("KNOWLEDGE_MANIFEST_AGENT_INVALID");
  const agent = {
    id: identifierValue(agentRaw.id),
    version: identifierValue(agentRaw.version),
    owner: nonEmpty(agentRaw.owner, 200),
    topics: agentTopics,
    tools: agentTools,
    noMethodTools: agentNoMethod
  };
  const feedbackRaw = object(raw.feedback, "KNOWLEDGE_MANIFEST_FEEDBACK_INVALID");
  unknownKeys(feedbackRaw, /* @__PURE__ */ new Set(["events", "projectionVersion"]), "KNOWLEDGE_MANIFEST_UNKNOWN_FIELD");
  if (!Array.isArray(feedbackRaw.events) || !feedbackRaw.events.length) fail4("KNOWLEDGE_MANIFEST_FEEDBACK_INVALID");
  for (const event of feedbackRaw.events) {
    if (!FEEDBACK_EVENTS.includes(event)) fail4("KNOWLEDGE_MANIFEST_FEEDBACK_INVALID");
  }
  const feedback2 = {
    events: [...new Set(feedbackRaw.events)],
    projectionVersion: identifierValue(feedbackRaw.projectionVersion)
  };
  const goldenRaw = object(raw.goldenSet, "KNOWLEDGE_MANIFEST_GOLDEN_INVALID");
  unknownKeys(goldenRaw, /* @__PURE__ */ new Set(["id", "version", "cases"]), "KNOWLEDGE_MANIFEST_UNKNOWN_FIELD");
  if (!Array.isArray(goldenRaw.cases) || !goldenRaw.cases.length || goldenRaw.cases.length > 256)
    fail4("KNOWLEDGE_MANIFEST_GOLDEN_INVALID");
  const cases = goldenRaw.cases.map((entry) => {
    const item = object(entry, "KNOWLEDGE_MANIFEST_GOLDEN_INVALID");
    unknownKeys(item, /* @__PURE__ */ new Set(["query", "expect", "expectEmpty"]), "KNOWLEDGE_MANIFEST_UNKNOWN_FIELD");
    const query = nonEmpty(item.query, 512);
    const expect = item.expect === void 0 ? [] : identifierList(item.expect, "KNOWLEDGE_MANIFEST_GOLDEN_INVALID");
    const expectEmpty = item.expectEmpty === true;
    if (!expect.length && !expectEmpty) fail4("KNOWLEDGE_MANIFEST_GOLDEN_INVALID");
    if (expect.length && expectEmpty) fail4("KNOWLEDGE_MANIFEST_GOLDEN_INVALID");
    return { query, expect, ...expectEmpty ? { expectEmpty } : {} };
  });
  let corpus;
  if (raw.corpus !== void 0) {
    const corpusRaw = object(raw.corpus, "KNOWLEDGE_MANIFEST_CORPUS_INVALID");
    unknownKeys(corpusRaw, /* @__PURE__ */ new Set(["source", "docPrefixes"]), "KNOWLEDGE_MANIFEST_UNKNOWN_FIELD");
    const docPrefixes = nonEmptyList(corpusRaw.docPrefixes, "KNOWLEDGE_MANIFEST_CORPUS_INVALID");
    corpus = { source: nonEmpty(corpusRaw.source, 512), docPrefixes };
  }
  const scopeRaw = object(raw.scope, "KNOWLEDGE_MANIFEST_SCOPE_INVALID");
  unknownKeys(scopeRaw, /* @__PURE__ */ new Set(["orgId", "region", "projects"]), "KNOWLEDGE_MANIFEST_UNKNOWN_FIELD");
  const scope = {};
  if (scopeRaw.orgId !== void 0) scope.orgId = identifierValue(scopeRaw.orgId);
  if (scopeRaw.region !== void 0) scope.region = identifierValue(scopeRaw.region);
  if (scopeRaw.projects !== void 0) {
    if (scopeRaw.projects === "all") scope.projects = "all";
    else {
      const projects = identifierList(scopeRaw.projects, "KNOWLEDGE_MANIFEST_SCOPE_INVALID");
      if (!projects.length) fail4("KNOWLEDGE_MANIFEST_SCOPE_INVALID");
      scope.projects = projects;
    }
  }
  if (!scope.orgId && !scope.region && scope.projects === void 0) fail4("KNOWLEDGE_MANIFEST_SCOPE_INVALID");
  const clinicalRoles = raw.clinicalRoles === void 0 ? void 0 : (() => {
    if (!Array.isArray(raw.clinicalRoles) || raw.clinicalRoles.length > 128)
      fail4("KNOWLEDGE_MANIFEST_CLINICAL_ROLES_INVALID");
    const roles = raw.clinicalRoles.map((entry) => {
      const role = object(entry, "KNOWLEDGE_MANIFEST_CLINICAL_ROLES_INVALID");
      unknownKeys(role, /* @__PURE__ */ new Set(["id", "version", "topics", "capabilities", "priority", "guidance"]), "KNOWLEDGE_MANIFEST_UNKNOWN_FIELD");
      if (!Number.isSafeInteger(role.priority)) fail4("KNOWLEDGE_MANIFEST_CLINICAL_ROLES_INVALID");
      return {
        id: identifierValue(role.id),
        version: identifierValue(role.version),
        topics: identifierList(role.topics, "KNOWLEDGE_MANIFEST_CLINICAL_ROLES_INVALID"),
        capabilities: identifierList(role.capabilities, "KNOWLEDGE_MANIFEST_CLINICAL_ROLES_INVALID"),
        priority: role.priority,
        guidance: nonEmpty(role.guidance, 4096)
      };
    });
    if (new Set(roles.map((role) => `${role.id}@${role.version}`)).size !== roles.length)
      fail4("KNOWLEDGE_MANIFEST_CLINICAL_ROLE_DUPLICATE");
    return roles;
  })();
  const clinicalRoleRequirements = raw.clinicalRoleRequirements === void 0 ? void 0 : (() => {
    if (!Array.isArray(raw.clinicalRoleRequirements) || raw.clinicalRoleRequirements.length > 128)
      fail4("KNOWLEDGE_MANIFEST_CLINICAL_ROLE_REQUIREMENTS_INVALID");
    const requirements = raw.clinicalRoleRequirements.map((entry) => {
      const requirement = object(entry, "KNOWLEDGE_MANIFEST_CLINICAL_ROLE_REQUIREMENTS_INVALID");
      unknownKeys(requirement, /* @__PURE__ */ new Set(["id", "version"]), "KNOWLEDGE_MANIFEST_UNKNOWN_FIELD");
      return { id: identifierValue(requirement.id), version: identifierValue(requirement.version) };
    });
    if (new Set(requirements.map((item) => `${item.id}@${item.version}`)).size !== requirements.length)
      fail4("KNOWLEDGE_MANIFEST_CLINICAL_ROLE_REQUIREMENTS_INVALID");
    return requirements;
  })();
  return deepFreeze2({
    schemaVersion: KNOWLEDGE_MANIFEST_SCHEMA_VERSION,
    pluginId,
    owner,
    source,
    taxonomy: { topics, ...Object.keys(scenarioAliases).length ? { scenarioAliases } : {} },
    seeds,
    validators,
    capabilities,
    noMethodKnowledge,
    agent,
    feedback: feedback2,
    goldenSet: {
      id: identifierValue(goldenRaw.id),
      version: identifierValue(goldenRaw.version),
      cases
    },
    ...corpus ? { corpus } : {},
    scope,
    ...clinicalRoles !== void 0 ? { clinicalRoles } : {},
    ...clinicalRoleRequirements !== void 0 ? { clinicalRoleRequirements } : {},
    ...raw.pluginVersion !== void 0 ? { pluginVersion: identifierValue(raw.pluginVersion) } : {}
  });
}
function nonEmptyList(value, code) {
  if (!Array.isArray(value) || !value.length || value.length > 64) fail4(code);
  const list2 = value.map((item) => nonEmpty(item, 512));
  return [...new Set(list2)];
}
function manifestDigest(manifest) {
  return digest(manifest);
}
function readKnowledgeManifest(path) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync2(path, "utf8"));
  } catch {
    throw new Error("KNOWLEDGE_MANIFEST_UNREADABLE");
  }
  return parseKnowledgeManifest(parsed);
}
var KnowledgeAgentRegistry = class {
  versions = /* @__PURE__ */ new Map();
  active = /* @__PURE__ */ new Map();
  log = [];
  register(value, options = {}) {
    const checked = parseKnowledgeManifest(value);
    const pluginId = checked.pluginId;
    const version = checked.agent.version;
    const hash = manifestDigest(checked);
    const byVersion = this.versions.get(pluginId) ?? /* @__PURE__ */ new Map();
    const existing = byVersion.get(version);
    const at = (/* @__PURE__ */ new Date()).toISOString();
    if (existing) {
      if (existing.digest !== hash) throw new Error("KNOWLEDGE_AGENT_VERSION_CONFLICT");
      this.log.push({ operation: "DUPLICATE_IGNORED", pluginId, version, digest: hash, at });
      return { pluginId, version, digest: hash, status: "EXISTING" };
    }
    byVersion.set(version, { manifest: checked, digest: hash, registeredAt: at });
    this.versions.set(pluginId, byVersion);
    this.log.push({ operation: "REGISTERED", pluginId, version, digest: hash, at });
    if (options.activate !== false && !this.active.has(pluginId)) {
      this.active.set(pluginId, version);
      this.log.push({ operation: "ACTIVATED", pluginId, version, at });
    }
    return { pluginId, version, digest: hash, status: "REGISTERED" };
  }
  /** 显式激活某版本（蓝绿切换）；Run 创建时必须按发布版本显式解析，不能依赖“最新”。 */
  activate(pluginId, version) {
    identifier(pluginId);
    identifier(version);
    if (!this.versions.get(pluginId)?.has(version)) throw new Error("KNOWLEDGE_AGENT_NOT_REGISTERED");
    this.active.set(pluginId, version);
    this.log.push({ operation: "ACTIVATED", pluginId, version, at: (/* @__PURE__ */ new Date()).toISOString() });
  }
  unregister(pluginId, version) {
    identifier(pluginId);
    const byVersion = this.versions.get(pluginId);
    if (!byVersion) return 0;
    const targets = version === void 0 ? [...byVersion.keys()] : (identifier(version), [version]);
    let removed = 0;
    for (const target of targets) {
      if (byVersion.delete(target)) {
        removed++;
        this.log.push({ operation: "UNREGISTERED", pluginId, version: target, at: (/* @__PURE__ */ new Date()).toISOString() });
      }
      if (this.active.get(pluginId) === target) this.active.delete(pluginId);
    }
    if (!byVersion.size) this.versions.delete(pluginId);
    return removed;
  }
  clinicalRoleSnapshot() {
    const manifests = [];
    for (const byVersion of this.versions.values()) {
      for (const entry of byVersion.values()) manifests.push({ manifest: entry.manifest, pluginVersion: entry.manifest.pluginVersion ?? entry.manifest.agent.version });
    }
    return createClinicalRoleSnapshot(manifests);
  }
  selectClinicalRoles(input) {
    return selectClinicalRoles(this.clinicalRoleSnapshot(), input);
  }
  /** 不传版本时只解析“当前激活版本”；没有激活版本就不猜最新。 */
  resolve(pluginId, version) {
    const byVersion = this.versions.get(pluginId);
    if (!byVersion) return void 0;
    if (version !== void 0) return byVersion.get(version)?.manifest;
    const active = this.active.get(pluginId);
    return active === void 0 ? void 0 : byVersion.get(active)?.manifest;
  }
  activeVersion(pluginId) {
    return this.active.get(pluginId);
  }
  list() {
    const rows = [];
    for (const [pluginId, byVersion] of this.versions) {
      for (const [version, entry] of byVersion) {
        rows.push({
          pluginId,
          version,
          digest: entry.digest,
          active: this.active.get(pluginId) === version,
          owner: entry.manifest.agent.owner,
          registeredAt: entry.registeredAt
        });
      }
    }
    return rows.sort((a, b) => a.pluginId.localeCompare(b.pluginId) || a.version.localeCompare(b.version));
  }
  history() {
    return this.log.map((entry) => ({ ...entry }));
  }
};

// src/learning/edc-tagging.ts
var TAG_LIMIT = 64;
function pushTag(target, seen, value, prefix = "") {
  if (typeof value !== "string") throw new Error("KNOWLEDGE_EDC_TAG_INVALID");
  const tag = value.trim().toLowerCase();
  if (!tag) return;
  const key = prefix + tag;
  if (seen.has(key)) return;
  if (target.length >= TAG_LIMIT) throw new Error("KNOWLEDGE_EDC_TAG_INVALID");
  seen.add(key);
  target.push(key);
}
function pushMany(target, seen, value, prefix = "") {
  if (value === void 0) return;
  if (!Array.isArray(value)) throw new Error("KNOWLEDGE_EDC_TAG_INVALID");
  for (const item of value) pushTag(target, seen, item, prefix);
}
function edcTagsFromBinding(binding) {
  const edc = [];
  const appliesTo = [];
  const edcSeen = /* @__PURE__ */ new Set();
  const appliesSeen = /* @__PURE__ */ new Set();
  if (!binding || typeof binding !== "object") return { edc, appliesTo };
  if (typeof binding.edc === "string") pushTag(edc, edcSeen, binding.edc);
  else pushMany(edc, edcSeen, binding.edc);
  pushMany(edc, edcSeen, binding.edcFamilies);
  const declared = binding.appliesTo;
  if (declared !== void 0) {
    if (!declared || typeof declared !== "object" || Array.isArray(declared)) throw new Error("KNOWLEDGE_EDC_TAG_INVALID");
    pushMany(edc, edcSeen, declared.edcFamilies);
    pushMany(appliesTo, appliesSeen, declared.edcFamilies, "edc:");
    pushMany(appliesTo, appliesSeen, declared.pageSet, "page:");
  }
  return {
    edc,
    appliesTo,
    ...edc.length > 0 || appliesTo.length > 0 ? { kind: "edc_method" } : {}
  };
}

// src/applicability/profile-guard.ts
var FORBIDDEN_KEYS = ["similarProject", "projectCluster", "projectSimilarity"];
function forbiddenError(key) {
  return Object.assign(new Error(`PROJECT_SIMILARITY_FORBIDDEN: \u68C0\u7D22\u9009\u9879\u643A\u5E26\u7981\u7528\u7684\u9879\u76EE\u76F8\u4F3C\u5EA6\u952E: ${key}`), {
    code: "PROJECT_SIMILARITY_FORBIDDEN"
  });
}
function assertNoProjectSimilarity(options) {
  if (!options || typeof options !== "object" || Array.isArray(options)) return;
  for (const key of Object.keys(options)) {
    if (FORBIDDEN_KEYS.includes(key)) throw forbiddenError(key);
  }
}
function resolveNarrowingContext(profile, context) {
  if (profile) return toEdcProjectContext(profile);
  if (context.edc) return { edcFamily: context.edc };
  return null;
}
function narrowRecordByLegacyEdc(edcValues, project) {
  let first;
  for (const value of edcValues) {
    const result = narrowByEdc({ legacyEdc: value }, project);
    if (result.applicable) return { applicable: true, reason: result.reason };
    first ??= result;
  }
  return first ? { applicable: first.applicable, reason: first.reason } : { applicable: false, reason: "LEGACY_EMPTY_UNKNOWN" };
}

// src/authority/evaluate.ts
function conditionValueOf(context, field) {
  if (field === "jurisdiction") return { value: context.jurisdiction ?? null, confidenceUnknown: false };
  if (field === "projectId") return { value: context.projectId ?? null, confidenceUnknown: false };
  const profileField = context.profile?.[field];
  return { value: profileField?.value ?? null, confidenceUnknown: profileField?.confidence === "unknown" };
}
function matchAuthorityCondition(condition, context) {
  const actual = conditionValueOf(context, condition.field);
  if (actual.value === null || actual.confidenceUnknown) return "MISSING";
  if (condition.op === "eq") return condition.value === actual.value ? "MATCH" : "MISMATCH";
  return condition.value.includes(actual.value) ? "MATCH" : "MISMATCH";
}
function evaluateAuthority(authority, context) {
  if (!authority) return { applicable: true };
  const today = context.now.slice(0, 10);
  if (authority.expiresAt !== void 0 && authority.expiresAt < today) return { applicable: false, reason: "AUTHORITY_EXPIRED" };
  if (authority.effectiveFrom !== void 0 && authority.effectiveFrom > today)
    return { applicable: false, reason: "AUTHORITY_NOT_YET_EFFECTIVE" };
  const missingFields = [];
  if (authority.jurisdiction?.length) {
    if (context.jurisdiction === void 0) missingFields.push("jurisdiction");
    else if (!authority.jurisdiction.includes(context.jurisdiction)) return { applicable: false, reason: "JURISDICTION_MISMATCH" };
  }
  for (const condition of authority.conditions ?? []) {
    const outcome = matchAuthorityCondition(condition, context);
    if (outcome === "MISMATCH") return { applicable: false, reason: "CONDITION_MISMATCH" };
    if (outcome === "MISSING" && !missingFields.includes(condition.field)) missingFields.push(condition.field);
  }
  if (missingFields.length) return { pending: true, missingFields };
  return authority.currency === "unknown" && authority.category === "regulation" ? { applicable: true, currencyUnknown: true } : { applicable: true };
}

// src/applicability/profile-narrowing.ts
function narrowCandidateByProfile(candidate, narrowing) {
  if (!narrowing) return { applicable: true };
  const verdict = narrowRecordByLegacyEdc(candidate.edc, narrowing);
  if (verdict.applicable) return { applicable: true };
  return {
    applicable: false,
    exclusion: { knowledgeId: candidate.knowledgeId, revision: candidate.revision, reason: verdict.reason }
  };
}
function authoritySummaryOf(authority) {
  if (!authority) return {};
  return {
    authoritySummary: {
      category: authority.category,
      authority: authority.authority,
      ...authority.effectiveFrom !== void 0 ? { effectiveFrom: authority.effectiveFrom } : {},
      ...authority.expiresAt !== void 0 ? { expiresAt: authority.expiresAt } : {}
    }
  };
}
function narrowCandidate(candidate, context) {
  const profileVerdict = narrowCandidateByProfile(candidate, context.narrowing);
  if (!profileVerdict.applicable) return profileVerdict;
  const authorityVerdict = evaluateAuthority(candidate.authority, context.authority);
  if ("pending" in authorityVerdict) return { applicable: true, pendingFields: [...authorityVerdict.missingFields] };
  if (authorityVerdict.applicable)
    return authorityVerdict.currencyUnknown ? { applicable: true, currencyUnknown: true } : { applicable: true };
  return {
    applicable: false,
    exclusion: {
      knowledgeId: candidate.knowledgeId,
      revision: candidate.revision,
      reason: authorityVerdict.reason,
      ...authoritySummaryOf(candidate.authority)
    }
  };
}
function scanNarrowingPage(page, narrowing, authority, candidateOffset, limit, items, exclusions, refs, pending, currencyUnknown) {
  for (let index = 0; index < page.items.length && items.length < limit; index += 1) {
    const record = page.items[index];
    const verdict = authority ? narrowCandidate(record, { narrowing, authority }) : narrowCandidateByProfile(record, narrowing);
    if (!verdict.applicable) {
      exclusions.push(verdict.exclusion);
      continue;
    }
    if ("pendingFields" in verdict && verdict.pendingFields?.length) {
      pending.push({ knowledgeId: record.knowledgeId, revision: record.revision, fields: [...verdict.pendingFields] });
    }
    if (verdict.currencyUnknown) currencyUnknown.push({ knowledgeId: record.knowledgeId, revision: record.revision });
    items.push(record);
    const ref = page.refs?.[candidateOffset + index];
    if (ref) refs.push(ref);
  }
  return candidateOffset + page.items.length;
}
function collectNarrowedPage(fetchPage, narrowing, offset, limit, maxPages = 10, authority) {
  const first = fetchPage(offset, limit);
  if (!narrowing && !authority) {
    return {
      items: [...first.items],
      exclusions: [],
      refs: [...first.refs ?? []],
      nextOffset: offset + limit,
      total: first.total,
      scanned: first.items.length,
      truncated: false
    };
  }
  const items = [];
  const exclusions = [];
  const refs = [];
  const pending = [];
  const currencyUnknown = [];
  let page = first;
  let candidateOffset = offset;
  let pages = 0;
  while (items.length < limit && candidateOffset < first.total && pages < maxPages) {
    pages += 1;
    candidateOffset = scanNarrowingPage(
      page,
      narrowing,
      authority,
      candidateOffset,
      limit,
      items,
      exclusions,
      refs,
      pending,
      currencyUnknown
    );
    if (items.length < limit && candidateOffset < first.total && pages < maxPages) page = fetchPage(candidateOffset, limit);
  }
  return {
    items,
    exclusions,
    refs,
    nextOffset: candidateOffset,
    total: first.total,
    scanned: items.length + exclusions.length,
    truncated: items.length < limit && candidateOffset < first.total,
    ...authority ? { pending, currencyUnknown } : {}
  };
}

// src/applicability/edc-adapter.ts
function createEdcAdapterRegistry(families = EDC_FAMILIES_V1) {
  const registry = createEdcFamilyRegistry(families);
  const definitionById = new Map(families.map((family) => [registry.normalize(family.id), family]));
  function adapterFor(familyId) {
    const id = registry.normalize(familyId);
    const definition = definitionById.get(id);
    return {
      familyId: id,
      names: { zh: definition?.names.zh ?? id, en: definition?.names.en ?? id },
      normalizeFamily: (value) => registry.normalize(value),
      narrow: (records, project) => filterKnowledgeByEdc(records, project)
    };
  }
  function adapterForProfile(profile, context) {
    const project = resolveNarrowingContext(profile, context);
    if (project === null || project.edcFamily === null) return null;
    return adapterFor(project.edcFamily);
  }
  return { families: () => [...definitionById.keys()], adapterFor, adapterForProfile };
}

// src/authority/escalation.ts
function deriveAuthorityEscalations(conflicts, lookup) {
  const escalations = [];
  const seenPairs = /* @__PURE__ */ new Set();
  for (const conflict of conflicts) {
    const firstAuthority = lookup(conflict.knowledgeId)?.authority;
    const secondAuthority = lookup(conflict.with)?.authority;
    if (!firstAuthority || !secondAuthority) continue;
    if (firstAuthority.authority === secondAuthority.authority) continue;
    const orderedIds = [conflict.knowledgeId, conflict.with].sort();
    const pair = [orderedIds[0], orderedIds[1]];
    const pairKey = pair.join("|");
    if (seenPairs.has(pairKey)) continue;
    seenPairs.add(pairKey);
    const firstIsFirst = pair[0] === conflict.knowledgeId;
    const leadAuthority = firstIsFirst ? firstAuthority : secondAuthority;
    const otherAuthority = firstIsFirst ? secondAuthority : firstAuthority;
    escalations.push({
      knowledgeIds: pair,
      reason: "AUTHORITY_CONFLICT",
      categories: [leadAuthority.category, otherAuthority.category],
      authorities: [leadAuthority.authority, otherAuthority.authority]
    });
  }
  return escalations;
}

// src/feedback.ts
var FEEDBACK_KINDS = ["RETRIEVED", "USED", "VALIDATED", "CORRECTED"];
var CORRECTION_CODES = ["INCORRECT", "MISAPPLIED", "OUTDATED", "SCOPE_MISMATCH", "OTHER"];
var REVOCATION_CODES = ["INCORRECT", "SUPERSEDED", "SAFETY", "SCOPE_CHANGED", "OPERATOR_REQUEST", "OTHER"];
var LEARNING_FLAG_CODES = ["OPERATOR_REQUEST", "INCIDENT", "EVALUATION", "OTHER"];
var FEEDBACK_KEYS = /* @__PURE__ */ new Set(["knowledgeId", "revision", "kind", "runId", "correctionCode"]);
function validateFeedbackInput(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("FEEDBACK_SHAPE_INVALID");
  const input = value;
  for (const key of Object.keys(input)) {
    if (!FEEDBACK_KEYS.has(key)) throw new Error("FEEDBACK_SHAPE_INVALID");
  }
  identifier(input.knowledgeId);
  if (!Number.isSafeInteger(input.revision) || input.revision < 1) throw new Error("FEEDBACK_REVISION_INVALID");
  if (!FEEDBACK_KINDS.includes(input.kind)) throw new Error("FEEDBACK_KIND_INVALID");
  const kind = input.kind;
  if (input.runId !== void 0) {
    if (typeof input.runId !== "string") throw new Error("FEEDBACK_RUN_INVALID");
    identifier(input.runId);
  }
  if ((kind === "RETRIEVED" || kind === "USED") && input.runId === void 0) throw new Error("FEEDBACK_RUN_REQUIRED");
  if (input.correctionCode !== void 0) {
    if (kind !== "CORRECTED") throw new Error("FEEDBACK_CORRECTION_CODE_UNEXPECTED");
    if (!CORRECTION_CODES.includes(input.correctionCode)) throw new Error("FEEDBACK_CORRECTION_CODE_INVALID");
  }
  if (kind === "CORRECTED" && input.correctionCode === void 0) throw new Error("FEEDBACK_CORRECTION_CODE_REQUIRED");
  return {
    knowledgeId: input.knowledgeId,
    revision: input.revision,
    kind,
    ...input.runId !== void 0 ? { runId: input.runId } : {},
    ...input.correctionCode !== void 0 ? { correctionCode: input.correctionCode } : {}
  };
}
function validateRevocationCode(value) {
  if (typeof value !== "string" || !REVOCATION_CODES.includes(value))
    throw new Error("REVOCATION_CODE_INVALID");
  return value;
}
function validateLearningFlagCode(value) {
  if (typeof value !== "string" || !LEARNING_FLAG_CODES.includes(value))
    throw new Error("LEARNING_FLAG_CODE_INVALID");
  return value;
}

// src/validation-protocol.ts
var sha = (value) => digest(value);
function createValidationRequest(args) {
  const request = { ...args };
  const idempotencyKey = sha({
    pluginId: request.pluginId,
    knowledgeId: request.knowledgeId,
    revision: request.revision,
    candidateDigest: request.candidateDigest,
    validatorId: request.validatorId,
    validatorVersion: request.validatorVersion,
    validatorDigest: request.validatorDigest,
    caseSetDigest: request.caseSetDigest,
    executionEpoch: request.executionEpoch
  });
  request.idempotencyKey = idempotencyKey;
  return request;
}
function requestDigest(request) {
  const body = { ...request };
  delete body.idempotencyKey;
  delete body.duplicate;
  return sha(body);
}
function caseSetDigest(suite) {
  return sha({ cases: suite.cases, id: suite.id, version: suite.version });
}
function validatorDigest(suite) {
  return sha({ id: suite.id, version: suite.version, knowledgeIds: suite.knowledgeIds, cases: suite.cases });
}
function createValidationReceipt(request, executorId, results, recordedAtOrFacts = {}) {
  const recordedAt = typeof recordedAtOrFacts === "string" ? recordedAtOrFacts : (/* @__PURE__ */ new Date()).toISOString();
  const { startedAt, finishedAt, exit } = typeof recordedAtOrFacts === "string" ? {} : recordedAtOrFacts;
  return {
    requestId: request.requestId,
    requestDigest: requestDigest(request),
    executorId,
    results,
    recordedAt,
    ...startedAt !== void 0 ? { startedAt } : {},
    ...finishedAt !== void 0 ? { finishedAt } : {},
    ...exit !== void 0 ? { exit } : {}
  };
}
var RESULT_GROUPS = ["positive", "negative", "boundary"];
function resultsContractInvalid(results) {
  if (!Array.isArray(results) || results.length === 0) return { ok: false, reason: "RESULTS_EMPTY" };
  for (const r of results) {
    if (!r || typeof r !== "object" || Array.isArray(r)) return { ok: false, reason: "RESULTS_INVALID" };
    const item = r;
    if (typeof item.id !== "string" || typeof item.passed !== "boolean" || typeof item.actualDigest !== "string" || typeof item.expectedDigest !== "string" || !RESULT_GROUPS.includes(item.group)) return { ok: false, reason: "RESULTS_INVALID" };
    if (item.passed === true && item.actualDigest !== item.expectedDigest) return { ok: false, reason: "FAKE_PASSED" };
  }
  return void 0;
}
function exitEvidenceInvalid(receipt) {
  const exit = receipt.exit;
  if (exit === void 0) return false;
  if (!exit || typeof exit !== "object" || Array.isArray(exit)) return true;
  return !["COMPLETED", "CRASHED", "TIMEOUT", "UNKNOWN"].includes(exit.outcome);
}
function verifyValidationReceipt(request, receipt, allowedExecutors) {
  if (!allowedExecutors.includes(receipt.executorId)) return { ok: false, reason: "EXECUTOR_NOT_APPROVED" };
  if (receipt.requestId !== request.requestId || receipt.requestDigest !== requestDigest(request))
    return { ok: false, reason: "REQUEST_BINDING_MISMATCH" };
  const invalid = resultsContractInvalid(receipt.results);
  if (invalid) return invalid;
  if (exitEvidenceInvalid(receipt)) return { ok: false, reason: "EXIT_EVIDENCE_INVALID" };
  return { ok: true };
}
function receiptDigest(receipt) {
  return sha(canonical(receipt));
}
function bindRequestCandidate(request, record) {
  return request.knowledgeId === record.knowledgeId && request.revision === record.revision && request.candidateDigest === record.contentDigest;
}
function executionPlanDigest(binding) {
  return sha({ plan: binding });
}
function runtimeBundleDigest(binding) {
  return sha({
    bundle: {
      validatorId: binding.validatorId,
      validatorVersion: binding.validatorVersion,
      validatorDigest: binding.validatorDigest,
      caseSetDigest: binding.caseSetDigest
    }
  });
}
function isPermissionExpired(permission, nowMs = Date.now()) {
  const expires = Date.parse(permission.expiresAt);
  return Number.isFinite(expires) && nowMs >= expires;
}
function verifyValidationReceiptV2(request, receipt, nowMs = Date.now()) {
  const permission = request.receiptPermission;
  if (!permission || permission.requestId !== request.requestId) return { ok: false, reason: "PERMISSION_BINDING_MISMATCH" };
  if (isPermissionExpired(permission, nowMs)) return { ok: false, reason: "PERMISSION_EXPIRED" };
  if (receipt.executionEpoch !== request.executionEpoch || permission.executionEpoch !== request.executionEpoch)
    return { ok: false, reason: "EPOCH_MISMATCH" };
  if (receipt.executorId !== permission.issuedTo || receipt.permissionId !== permission.permissionId || receipt.nonce !== permission.nonce)
    return { ok: false, reason: "EXECUTOR_MISMATCH" };
  if (receipt.requestId !== request.requestId || receipt.requestDigest !== requestDigest(request))
    return { ok: false, reason: "REQUEST_BINDING_MISMATCH" };
  const invalid = resultsContractInvalid(receipt.results);
  if (invalid) return invalid;
  if (exitEvidenceInvalid(receipt)) return { ok: false, reason: "EXIT_EVIDENCE_INVALID" };
  return { ok: true };
}
function createValidationReceiptV2(request, executorId, results, facts = {}) {
  const { recordedAt = (/* @__PURE__ */ new Date()).toISOString(), ...rest } = facts;
  const receipt = {
    requestId: request.requestId,
    requestDigest: requestDigest(request),
    executorId,
    results,
    recordedAt,
    executionEpoch: request.executionEpoch,
    permissionId: request.receiptPermission?.permissionId ?? "",
    nonce: request.receiptPermission?.nonce ?? "",
    ...rest
  };
  return receipt;
}

// src/validation/suite-catalogue.ts
var SUITE_NOT_APPROVED = "KNOWLEDGE_SUITE_NOT_APPROVED";
var SUITE_DIGEST_MISMATCH = "KNOWLEDGE_SUITE_DIGEST_MISMATCH";
var SUITE_SIGNATURE_INVALID = "KNOWLEDGE_SUITE_SIGNATURE_INVALID";
var SUITE_APPROVAL_NOT_INDEPENDENT = "KNOWLEDGE_SUITE_APPROVAL_NOT_INDEPENDENT";
var SUITE_APPROVAL_INVALID = "KNOWLEDGE_SUITE_APPROVAL_INVALID";
var HEX64 = /^[a-f0-9]{64}$/;
function suiteAdmissionSignatureOf(record) {
  return digest({
    pluginId: record.pluginId,
    suiteId: record.suiteId,
    version: record.version,
    validatorDigest: record.validatorDigest,
    approverId: record.approverId,
    approvedAt: record.approvedAt
  });
}
function approveSuiteVersion(input) {
  for (const key of ["pluginId", "suiteId", "version", "authorId", "approverId"]) {
    const value = input[key];
    if (typeof value !== "string" || !value.trim()) throw new Error(`${SUITE_APPROVAL_INVALID}:${key}`);
  }
  if (!HEX64.test(input.validatorDigest)) throw new Error(`${SUITE_APPROVAL_INVALID}:validatorDigest`);
  if (input.approverId === input.authorId) throw new Error(SUITE_APPROVAL_NOT_INDEPENDENT);
  const base = {
    pluginId: input.pluginId,
    suiteId: input.suiteId,
    version: input.version,
    validatorDigest: input.validatorDigest,
    approverId: input.approverId,
    approvedAt: input.approvedAt
  };
  return { ...base, signature: suiteAdmissionSignatureOf(base) };
}
var SuiteCatalogue = class _SuiteCatalogue {
  entries = /* @__PURE__ */ new Map();
  static keyOf(pluginId, suiteId, version) {
    return `${pluginId}:${suiteId}@${version}`;
  }
  /** 入目录：签名必须自洽；同键重复登记拒绝（换版走新 version）。 */
  admit(record) {
    const expected = suiteAdmissionSignatureOf(record);
    if (record.signature !== expected) throw new Error(SUITE_SIGNATURE_INVALID);
    const key = _SuiteCatalogue.keyOf(record.pluginId, record.suiteId, record.version);
    if (this.entries.has(key)) throw new Error(`${SUITE_APPROVAL_INVALID}:duplicate`);
    this.entries.set(key, record);
  }
  get(pluginId, suiteId, version) {
    return this.entries.get(_SuiteCatalogue.keyOf(pluginId, suiteId, version));
  }
  list() {
    return [...this.entries.values()].sort((left, right) => `${left.pluginId}:${left.suiteId}@${left.version}`.localeCompare(`${right.pluginId}:${right.suiteId}@${right.version}`));
  }
  /** 注册准入：未入目录即拒；已入目录但登记摘要不符（换用例/换目标）同样拒。 */
  assertRegistered(pluginId, suite) {
    const entry = this.get(pluginId, suite.id, suite.version);
    if (entry === void 0) throw new Error(`${SUITE_NOT_APPROVED}:${pluginId}:${suite.id}@${suite.version}`);
    if (entry.validatorDigest !== validatorDigest(suite)) throw new Error(SUITE_DIGEST_MISMATCH);
  }
  /** 只读判定（工厂产出的套件用）：返回是否已按当前摘要入目录，不抛错。 */
  isRegistered(pluginId, suite) {
    const entry = this.get(pluginId, suite.id, suite.version);
    return entry !== void 0 && entry.validatorDigest === validatorDigest(suite);
  }
};

// src/validation/suite-drafting.ts
function computeSuiteDigest(suite) {
  const { suiteDigest: _ignored, approval: _approval, ...rest } = suite;
  return digest(rest);
}
function admitToCatalogue(suite, admittedAt = (/* @__PURE__ */ new Date()).toISOString()) {
  if (!suite || typeof suite !== "object") throw new Error("SUITE_ADMISSION_INVALID");
  const approval = suite.approval;
  if (!approval) throw new Error("SUITE_NOT_APPROVED");
  if (approval.approverId === suite.authorId) throw new Error("SUITE_APPROVAL_NOT_INDEPENDENT");
  if (approval.version !== suite.version) throw new Error("SUITE_VERSION_SIGNATURE_MISMATCH");
  if (approval.suiteDigest !== suite.suiteDigest) throw new Error("SUITE_VERSION_SIGNATURE_MISMATCH");
  const expectedSignature = digest({
    suiteDigest: suite.suiteDigest,
    approverId: approval.approverId,
    approvedAt: approval.approvedAt,
    version: suite.version
  });
  if (approval.signature !== expectedSignature) throw new Error("SUITE_VERSION_SIGNATURE_MISMATCH");
  if (computeSuiteDigest(suite) !== suite.suiteDigest) throw new Error("SUITE_DIGEST_MISMATCH");
  if (!suite.cases.some((c) => c.perturbed)) throw new Error("SUITE_PERTURBATION_CASE_MISSING");
  return {
    suiteId: suite.suiteId,
    version: suite.version,
    knowledgeId: suite.knowledgeId,
    contentDigest: suite.contentDigest,
    claimSetDigest: suite.claimSetDigest,
    suiteDigest: suite.suiteDigest,
    approverId: approval.approverId,
    approvedAt: approval.approvedAt,
    signature: approval.signature,
    admittedAt
  };
}

// src/release.ts
import { randomUUID as randomUUID4 } from "node:crypto";

// src/feedback-ledger.ts
import { randomUUID as randomUUID3 } from "node:crypto";
function recordFeedback(store, deps, context, principal, input) {
  validateContext(context);
  const parsed = validateFeedbackInput(input);
  deps.ensureLearningEnabled(context);
  identifier(principal.actorId);
  deps.get(context, parsed.knowledgeId);
  const target = store.get(parsed.knowledgeId, parsed.revision);
  if (!target || !deps.visible(context, target)) throw new Error("KNOWLEDGE_NOT_FOUND");
  if (parsed.kind === "VALIDATED") {
    const activated = store.receiptsFor(parsed.knowledgeId, parsed.revision).some((receipt) => receipt.pluginId === context.pluginId && receipt.outcome === "ACTIVATED");
    if (!activated) throw new Error("FEEDBACK_VALIDATION_EVIDENCE_REQUIRED");
  }
  if (parsed.kind === "CORRECTED" && principal.kind !== "operator")
    throw new Error("FEEDBACK_CORRECTION_PRINCIPAL_INVALID");
  const feedback2 = {
    feedbackId: randomUUID3(),
    orgId: context.orgId ?? "",
    region: context.region ?? "",
    pluginId: context.pluginId,
    knowledgeId: parsed.knowledgeId,
    revision: parsed.revision,
    kind: parsed.kind,
    ...parsed.runId !== void 0 ? { runId: parsed.runId } : {},
    ...parsed.correctionCode !== void 0 ? { correctionCode: parsed.correctionCode } : {},
    recordedBy: principal.actorId,
    recordedAt: (/* @__PURE__ */ new Date()).toISOString()
  };
  const outcome = store.transaction(() => {
    const written = store.feedbackInsert(feedback2);
    if (!written.duplicate) {
      store.event(parsed.knowledgeId, parsed.revision, `FEEDBACK_${parsed.kind}`, {
        kind: parsed.kind,
        ...parsed.runId !== void 0 ? { runId: parsed.runId } : {},
        ...parsed.correctionCode !== void 0 ? { correctionCode: parsed.correctionCode } : {},
        recordedBy: principal.actorId
      });
    }
    if (parsed.kind === "CORRECTED" && deps.autoRecallThreshold !== void 0 && target.state === "ACTIVE") {
      const corrections = store.feedbackCounts(parsed.knowledgeId, parsed.revision).CORRECTED;
      if (corrections >= deps.autoRecallThreshold) {
        store.setState(parsed.knowledgeId, parsed.revision, "REVOKED", {
          reason: "AUTO_RECALLED_BY_CORRECTIONS",
          code: "SAFETY",
          corrections,
          threshold: deps.autoRecallThreshold
        });
        store.event(parsed.knowledgeId, parsed.revision, "AUTO_RECALLED", {
          corrections,
          threshold: deps.autoRecallThreshold,
          recordedBy: principal.actorId
        });
      }
    }
    return written;
  });
  return { feedback: outcome.record, duplicate: outcome.duplicate };
}
function feedback(store, deps, context, knowledgeId, options = {}) {
  validateContext(context);
  identifier(knowledgeId);
  deps.get(context, knowledgeId);
  const { offset = 0, limit = 50 } = options;
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100)
    throw new Error("KNOWLEDGE_PAGE_INVALID");
  if (options.revision !== void 0 && (!Number.isSafeInteger(options.revision) || options.revision < 1))
    throw new Error("KNOWLEDGE_REVISION_INVALID");
  const page = store.feedbackList(knowledgeId, {
    ...options.revision !== void 0 ? { revision: options.revision } : {},
    offset,
    limit
  });
  return { items: page.items, total: page.total, offset };
}
function requestRevalidation(store, deps, context, principal, input) {
  validateContext(context);
  if (principal.kind !== "operator") throw new Error("KNOWLEDGE_REVALIDATION_NOT_ALLOWED");
  identifier(principal.actorId);
  identifier(input.knowledgeId);
  if (!CORRECTION_CODES.includes(input.reasonCode)) throw new Error("KNOWLEDGE_REVALIDATION_REASON_INVALID");
  if (input.note !== void 0 && (typeof input.note !== "string" || input.note.length > 500))
    throw new Error("KNOWLEDGE_REVALIDATION_NOTE_INVALID");
  if (input.note !== void 0 && /\d{12,}/.test(input.note)) throw new Error("KNOWLEDGE_REVALIDATION_NOTE_INVALID");
  const target = deps.get(context, input.knowledgeId);
  const revision = input.revision ?? target.revision;
  const stored = store.get(input.knowledgeId, revision);
  if (!stored || !deps.visible(context, stored)) throw new Error("KNOWLEDGE_NOT_FOUND");
  const request = {
    requestId: randomUUID3(),
    orgId: context.orgId ?? "",
    region: context.region ?? "",
    pluginId: context.pluginId,
    knowledgeId: input.knowledgeId,
    revision,
    reasonCode: input.reasonCode,
    ...input.note !== void 0 ? { note: input.note } : {},
    requestedBy: principal.actorId,
    state: "OPEN",
    createdAt: (/* @__PURE__ */ new Date()).toISOString()
  };
  const outcome = store.transaction(() => {
    const written = store.revalidationInsert(request);
    if (!written.duplicate) {
      store.event(input.knowledgeId, revision, "REVALIDATION_REQUESTED", {
        requestId: written.record.requestId,
        reasonCode: input.reasonCode,
        requestedBy: principal.actorId
      });
    }
    return written;
  });
  return { request: outcome.record, duplicate: outcome.duplicate };
}
function revalidationRequests(store, deps, context, options = {}) {
  validateContext(context);
  if (options.knowledgeId !== void 0) {
    identifier(options.knowledgeId);
    deps.get(context, options.knowledgeId);
  }
  const rows = store.revalidationList(options.knowledgeId, options.state);
  const orgId = context.orgId ?? "";
  const region = context.region ?? "";
  return rows.filter((row) => row.pluginId === context.pluginId && row.orgId === orgId && row.region === region);
}
function resolveRevalidation(store, deps, context, requestId, principal) {
  validateContext(context);
  identifier(requestId);
  if (principal.kind !== "operator") throw new Error("KNOWLEDGE_REVALIDATION_NOT_ALLOWED");
  const rows = store.revalidationList(void 0, "OPEN");
  const row = rows.find((item) => item.requestId === requestId) ?? store.revalidationList(void 0, "DONE").find((item) => item.requestId === requestId);
  if (!row) throw new Error("KNOWLEDGE_REVALIDATION_NOT_FOUND");
  deps.get(context, row.knowledgeId);
  const receipts = store.receiptsFor(row.knowledgeId, row.revision);
  const crossProcess = receipts.filter((receipt) => receipt.outcome === "ACTIVATED" && receipt.pluginId === context.pluginId);
  const inProcess = store.validationsFor(row.knowledgeId, row.revision).filter((record) => record.passed && record.scope === "CONTENT_CLAIMS");
  const qualifying = [...crossProcess.map((r) => r.receiptDigest), ...inProcess.map((r) => r.id)];
  if (qualifying.length === 0) {
    throw new Error("REVALIDATION_REQUIRED");
  }
  store.revalidationClose(requestId, (/* @__PURE__ */ new Date()).toISOString());
  store.event(row.knowledgeId, row.revision, "REVALIDATION_RESOLVED", {
    requestId,
    resolvedBy: principal.actorId,
    receiptDigest: qualifying[qualifying.length - 1]
  });
}

// src/consumption/form-promotion.ts
var FORM_RANK = Object.freeze({
  card: 0,
  "decision-card": 1,
  checklist: 1,
  skill: 2
});
var KNOWLEDGE_FORMS = Object.freeze(["card", "decision-card", "checklist", "skill"]);
function isKnowledgeForm(value) {
  return typeof value === "string" && KNOWLEDGE_FORMS.includes(value);
}
function isFormUpgrade(from, to) {
  return FORM_RANK[to] > FORM_RANK[from];
}
function formOfRecord(record) {
  if (record.kind === "project_decision") return "decision-card";
  const meta = record.cardMeta;
  if (meta && Array.isArray(meta.evidenceSlots) && meta.evidenceSlots.length > 0) return "decision-card";
  if (meta && Array.isArray(meta.triage) && meta.triage.length > 0) return "checklist";
  return "card";
}
function decideFormPromotion(request) {
  if (request.knowledgeId.trim() === "" || !(Number.isInteger(request.revision) && request.revision >= 1) || !isKnowledgeForm(request.from) || !isKnowledgeForm(request.to)) {
    return { ok: false, code: "KNOWLEDGE_FORM_PROMOTION_INPUT_INVALID" };
  }
  if (request.requester === "model") return { ok: false, code: "KNOWLEDGE_FORM_PROMOTION_MODEL_DRIVEN" };
  if (!isFormUpgrade(request.from, request.to)) return { ok: false, code: "KNOWLEDGE_FORM_PROMOTION_NOT_AN_UPGRADE" };
  if (request.releaseId === void 0 || request.releaseId.trim() === "") {
    return { ok: false, code: "KNOWLEDGE_FORM_PROMOTION_RELEASE_REQUIRED" };
  }
  if (request.changeRef === void 0 || request.changeRef.trim() === "") {
    return { ok: false, code: "KNOWLEDGE_FORM_PROMOTION_CHANGE_REQUIRED" };
  }
  return {
    ok: true,
    via: "software-release",
    knowledgeId: request.knowledgeId,
    revision: request.revision,
    from: request.from,
    to: request.to,
    releaseId: request.releaseId,
    changeRef: request.changeRef
  };
}

// src/release.ts
var TRUSTED_EVAL_REFERENCE = /^(?:sha256[:/-])?[a-f0-9]{64}$/i;
function principalTenant(principal) {
  identifier(principal.actorId);
  if (principal.orgId !== void 0) identifier(principal.orgId);
  if (principal.region !== void 0) identifier(principal.region);
  return {
    ...principal.orgId !== void 0 ? { orgId: principal.orgId } : {},
    ...principal.region !== void 0 ? { region: principal.region } : {}
  };
}
function releasePolicyUsable(policy, need, nowMs = Date.now()) {
  if (!policy) return { ok: false, reason: "RELEASE_POLICY_MISSING" };
  if (typeof policy.policyVersion !== "string" || !policy.policyVersion.trim()) return { ok: false, reason: "RELEASE_POLICY_INVALID" };
  if (typeof policy.approvedBy !== "string" || !policy.approvedBy.trim()) return { ok: false, reason: "RELEASE_POLICY_UNAPPROVED" };
  if (policy.expiresAt !== void 0) {
    const expires = Date.parse(policy.expiresAt);
    if (!Number.isFinite(expires) || nowMs >= expires) return { ok: false, reason: "RELEASE_POLICY_EXPIRED" };
  }
  if (need === "audience" && policy.allowAudienceRelease !== true) return { ok: false, reason: "RELEASE_POLICY_DENIED" };
  if (need === "default" && policy.allowDefaultPromote !== true) return { ok: false, reason: "RELEASE_POLICY_DENIED" };
  return { ok: true };
}
function releaseShrinkAllowed(policy, currentCount, nextCount) {
  if (currentCount === 0) return { ok: true, removed: 0 };
  const removed = Math.max(currentCount - nextCount, 0);
  if (removed === 0) return { ok: true, removed: 0 };
  const maxEntries = policy?.maxShrinkEntries;
  if (maxEntries !== void 0 && removed > maxEntries) return { ok: false, reason: "RELEASE_SHRINK_BLOCKED", removed };
  const maxRatio = policy?.maxShrinkRatio;
  if (maxRatio !== void 0 && removed / currentCount > maxRatio) return { ok: false, reason: "RELEASE_SHRINK_BLOCKED", removed };
  if (maxEntries === void 0 && maxRatio === void 0) return { ok: false, reason: "RELEASE_SHRINK_BLOCKED", removed };
  return { ok: true, removed };
}
function advanceReleaseStage(release, from, input, policy) {
  const order = ["STAGED", "SHADOW", "CANARY", "ACTIVE"];
  const persisted = release.stage ?? "STAGED";
  if (persisted !== from) throw new Error(`RELEASE_STAGE_STALE:persisted=${persisted},declared=${from}`);
  const fromIndex = order.indexOf(from);
  const toIndex = order.indexOf(input.stage);
  if (fromIndex < 0) throw new Error("RELEASE_STAGE_INVALID");
  if (toIndex !== fromIndex + 1) throw new Error("RELEASE_STAGE_ORDER_INVALID");
  const usable = releasePolicyUsable(policy, input.stage === "ACTIVE" ? "default" : "audience");
  if (!usable.ok) throw new Error(usable.reason);
  if (input.regression === true) throw new Error("RELEASE_METRICS_REGRESSED");
  if (input.stage === "CANARY") {
    const minSamples = policy?.minCanarySamples;
    if (minSamples !== void 0 && (input.samples ?? 0) < minSamples) throw new Error("RELEASE_CANARY_SAMPLES_INSUFFICIENT");
    const minWindow = policy?.minObservationMs;
    if (minWindow !== void 0 && (input.observedMs ?? 0) < minWindow) throw new Error("RELEASE_OBSERVATION_WINDOW_SHORT");
  }
  return { release, stage: input.stage };
}
function assertReleaseAuthority(principal, action) {
  if (!principal || typeof principal !== "object") throw new Error("RELEASE_POLICY_DENIED");
  identifier(principal.actorId);
  if (principal.kind !== "operator") throw new Error(`RELEASE_AUTHORITY_REQUIRED:${action}`);
}
function publishRelease(store, principal, input, policy, enforcePolicy = false) {
  assertReleaseAuthority(principal, "publish");
  const tenant = principalTenant(principal);
  identifier(input.pluginId);
  if (typeof input.audience !== "string" || !input.audience.trim() || input.audience.length > 160)
    throw new Error("RELEASE_AUDIENCE_INVALID");
  identifier(input.audience);
  if (input.evalReportRef !== void 0) {
    if (typeof input.evalReportRef !== "string" || !input.evalReportRef.trim() || input.evalReportRef.length > 512)
      throw new Error("RELEASE_EVAL_REF_INVALID");
    if (!TRUSTED_EVAL_REFERENCE.test(input.evalReportRef.trim())) throw new Error("RELEASE_EVAL_REF_UNTRUSTED");
  }
  if (!Array.isArray(input.entries) || !input.entries.length || input.entries.length > 256)
    throw new Error("RELEASE_ENTRIES_INVALID");
  if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 0)
    throw new Error("RELEASE_VERSION_INVALID");
  const entries = [];
  const seen = /* @__PURE__ */ new Set();
  const releaseId = randomUUID4();
  for (const raw of input.entries) {
    if (typeof raw?.knowledgeId !== "string" || !Number.isSafeInteger(raw?.revision) || raw.revision < 1)
      throw new Error("RELEASE_ENTRIES_INVALID");
    if (seen.has(raw.knowledgeId)) throw new Error("RELEASE_ENTRY_DUPLICATE");
    seen.add(raw.knowledgeId);
    const record = store.get(raw.knowledgeId, raw.revision);
    if (!record || record.state !== "ACTIVE") throw new Error("RELEASE_ENTRY_NOT_ACTIVE");
    if (record.scope !== "plugin" || record.pluginId !== input.pluginId) throw new Error("RELEASE_ENTRY_PLUGIN_MISMATCH");
    if ((record.orgId ?? "") !== (principal.orgId ?? "") || (record.region ?? "") !== (principal.region ?? ""))
      throw new Error("RELEASE_ENTRY_TENANT_MISMATCH");
    const recordedForm = formOfRecord(record);
    let form = recordedForm;
    if (raw.form !== void 0) {
      if (raw.form !== recordedForm) {
        const promotion = decideFormPromotion({
          knowledgeId: record.knowledgeId,
          revision: record.revision,
          from: recordedForm,
          to: raw.form,
          requester: principal.kind === "operator" ? "operator" : "model",
          releaseId,
          ...input.changeRef !== void 0 ? { changeRef: input.changeRef } : {}
        });
        if (!promotion.ok) throw new Error(`RELEASE_FORM_PROMOTION_DENIED:${promotion.code}`);
      }
      form = raw.form;
    }
    entries.push({ knowledgeId: record.knowledgeId, revision: record.revision, contentDigest: record.contentDigest, form });
  }
  if (input.evalReportRef !== void 0) {
    const normalized = input.evalReportRef.trim().replace(/^sha256[:/-]/i, "").toLowerCase();
    const receipt = store.receiptByDigest(normalized);
    if (!receipt || receipt.pluginId !== input.pluginId || receipt.outcome !== "ACTIVATED")
      throw new Error("RELEASE_EVAL_REF_UNKNOWN");
    if (!entries.some((entry) => entry.knowledgeId === receipt.knowledgeId && entry.revision === receipt.revision))
      throw new Error("RELEASE_EVAL_REF_TARGET_MISMATCH");
  }
  const currentPointer = store.releasePointer(input.pluginId, tenant);
  const prevReleaseId = currentPointer?.releaseId;
  if (enforcePolicy) {
    const need = input.audience === "default" ? "default" : "audience";
    const policyCheck = releasePolicyUsable(policy, need);
    if (!policyCheck.ok) throw new Error(policyCheck.reason);
    if (currentPointer) {
      const current = store.releaseGet(currentPointer.releaseId);
      const shrink = releaseShrinkAllowed(policy, current?.entries.length ?? 0, entries.length);
      if (!shrink.ok) throw new Error(shrink.reason);
    }
  }
  const manifestBody = {
    schemaVersion: 1,
    pluginId: input.pluginId,
    orgId: principal.orgId ?? "",
    region: principal.region ?? "",
    audience: input.audience,
    entries,
    ...prevReleaseId !== void 0 ? { prevReleaseId } : {}
  };
  const manifestDigest2 = digest(manifestBody);
  const release = {
    releaseId,
    pluginId: input.pluginId,
    orgId: principal.orgId ?? "",
    region: principal.region ?? "",
    audience: input.audience,
    entries,
    manifestDigest: manifestDigest2,
    ...input.evalReportRef !== void 0 ? { evalReportRef: input.evalReportRef } : {},
    approver: principal.actorId,
    ...prevReleaseId !== void 0 ? { prevReleaseId } : {},
    state: "CURRENT",
    // QA P0-4：阶段持久化从发布即开始（内存对象与库一致，否则调用方拿到的 release.stage 为 undefined）。
    stage: "STAGED",
    createdAt: (/* @__PURE__ */ new Date()).toISOString()
  };
  return store.transaction(() => {
    store.releaseInsert(release);
    const pointer = store.releasePointerSwitch(input.pluginId, tenant, release.releaseId, manifestDigest2, input.expectedVersion);
    return { release, pointer };
  });
}
function recordWithdrawalImpact(store, principal, release) {
  const context = {
    pluginId: release.pluginId,
    orgId: release.orgId,
    region: release.region
  };
  const deps = {
    get: (_context, id, revision) => {
      const record = revision === void 0 ? store.get(id) : store.get(id, revision);
      if (!record) throw new Error("KNOWLEDGE_NOT_FOUND");
      return record;
    },
    visible: () => true,
    ensureLearningEnabled: () => {
    },
    autoRecallThreshold: void 0
  };
  const createdAt = (/* @__PURE__ */ new Date()).toISOString();
  const tenant = { orgId: principal.orgId, region: principal.region };
  store.transaction(() => {
    for (const entry of release.entries) {
      const record = store.get(entry.knowledgeId, entry.revision);
      const affectedReleaseIds = store.releasesList(tenant, release.pluginId, { state: "CURRENT" }).filter((other) => other.releaseId !== release.releaseId && other.entries.some((item) => item.knowledgeId === entry.knowledgeId && item.revision === entry.revision)).map((other) => other.releaseId);
      const scope = {
        audiences: [release.audience],
        regions: [release.region],
        projects: record?.projectId !== void 0 && record.projectId !== "" ? [record.projectId] : []
      };
      store.impactIndexInsert({
        impactId: randomUUID4(),
        knowledgeId: entry.knowledgeId,
        revision: entry.revision,
        changeKind: "RELEASE_WITHDRAWN",
        scope,
        affectedReleaseIds,
        status: "PENDING_VALIDATION",
        createdAt
      });
      requestRevalidation(store, deps, context, principal, {
        knowledgeId: entry.knowledgeId,
        revision: entry.revision,
        reasonCode: "OUTDATED",
        note: "RELEASE_WITHDRAWN"
      });
    }
  });
}
function withdrawRelease(store, principal, releaseId, reason, code = "OTHER") {
  assertReleaseAuthority(principal, "withdraw");
  if (typeof reason !== "string" || !reason.trim() || reason.length > 2e3) throw new Error("RELEASE_REASON_INVALID");
  if (/\d{12,}/.test(reason)) throw new Error("RELEASE_REASON_INVALID");
  const parsedCode = validateRevocationCode(code);
  const release = store.releaseGet(releaseId);
  if (!release || release.orgId !== (principal.orgId ?? "") || release.region !== (principal.region ?? ""))
    throw new Error("RELEASE_NOT_FOUND");
  if (release.state !== "CURRENT") throw new Error("RELEASE_ALREADY_WITHDRAWN");
  store.releaseWithdraw(releaseId, release.entries, reason, parsedCode);
  const withdrawnKeys = new Set(release.entries.map((entry) => `${entry.knowledgeId}@${entry.revision}`));
  const affectedReleases = store.releasesList({ orgId: principal.orgId, region: principal.region }, release.pluginId, { state: "CURRENT" }).filter((other) => other.releaseId !== releaseId && other.entries.some((entry) => withdrawnKeys.has(`${entry.knowledgeId}@${entry.revision}`))).map((other) => other.releaseId);
  recordWithdrawalImpact(store, principal, release);
  return { releaseId, entries: release.entries, affectedReleases, code: parsedCode };
}
function rollbackRelease(store, principal, input) {
  principalTenant(principal);
  identifier(input.pluginId);
  assertReleaseAuthority(principal, "rollback");
  if (typeof input.reason !== "string" || !input.reason.trim()) throw new Error("RELEASE_REASON_INVALID");
  if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 0) throw new Error("RELEASE_VERSION_INVALID");
  const tenant = { orgId: principal.orgId, region: principal.region };
  const current = store.releasePointer(input.pluginId, tenant);
  if (!current) throw new Error("RELEASE_POINTER_MISSING");
  if (current.version !== input.expectedVersion) throw new Error("RELEASE_VERSION_STALE");
  let target;
  if (input.toReleaseId !== void 0) {
    identifier(input.toReleaseId);
    target = store.releaseGet(input.toReleaseId);
    if (!target || target.pluginId !== input.pluginId || target.orgId !== (principal.orgId ?? "") || target.region !== (principal.region ?? ""))
      throw new Error("RELEASE_NOT_FOUND");
  } else {
    const currentRelease = store.releaseGet(current.releaseId);
    target = currentRelease?.prevReleaseId !== void 0 ? store.releaseGet(currentRelease.prevReleaseId) : void 0;
  }
  if (!target) throw new Error("RELEASE_ROLLBACK_TARGET_MISSING");
  if (target.state !== "CURRENT") throw new Error("RELEASE_ROLLBACK_TARGET_WITHDRAWN");
  const pointer = store.releasePointerSwitch(input.pluginId, tenant, target.releaseId, target.manifestDigest, input.expectedVersion);
  return { pointer, release: target };
}
function releasesList(store, principal, input) {
  identifier(input.pluginId);
  if (input.state !== void 0 && !["CURRENT", "WITHDRAWN"].includes(input.state)) throw new Error("RELEASE_STATE_INVALID");
  return store.releasesList({ orgId: principal.orgId, region: principal.region }, input.pluginId, {
    ...input.state !== void 0 ? { state: input.state } : {},
    ...input.limit !== void 0 ? { limit: input.limit } : {}
  });
}
function releasePointerInfo(store, principal, pluginId) {
  identifier(pluginId);
  return store.releasePointer(pluginId, { orgId: principal.orgId, region: principal.region });
}
function getRelease(store, principal, releaseId) {
  identifier(principal.actorId);
  const release = store.releaseGet(releaseId);
  if (!release || release.orgId !== (principal.orgId ?? "") || release.region !== (principal.region ?? "")) return void 0;
  return release;
}

// src/claims/activation-evidence.ts
function activationEvidence(input) {
  const emptyContent = input.content === void 0 || input.content === null || typeof input.content === "string" && input.content.trim() === "";
  if (emptyContent || !input.coverage || input.coverage.caseIds.length === 0)
    throw new Error("KNOWLEDGE_ACTIVATION_EVIDENCE_INCOMPLETE");
  const content = contentDigest(input.content);
  const claims = input.claims.map((claim) => ({ claimId: claim, claim, checkType: "declared-text" }));
  const claimSet = claimSetDigest(claims);
  const coverage = coverageDigest({
    knowledgeId: input.knowledgeId,
    candidateRevision: input.candidateRevision,
    contentDigest: content,
    claimSetDigest: claimSet,
    suiteId: input.coverage.suiteId,
    suiteVersion: input.coverage.suiteVersion,
    caseIds: input.coverage.caseIds,
    expectedDigests: input.coverage.expectedDigests ?? []
  });
  return { contentDigest: content, claimSetDigest: claimSet, coverageDigest: coverage };
}

// src/review.ts
var REVIEW_STATES = ["CANDIDATE", "ACTIVE"];
function tenantVisible(context, record) {
  if (record.orgId !== void 0 && record.orgId !== context.orgId) return false;
  if (record.region !== void 0 && record.region !== context.region) return false;
  return true;
}
function validationOf(store, record) {
  const receipts = store.receiptsFor(record.knowledgeId, record.revision);
  const latestReceipt = receipts[receipts.length - 1];
  const inProcess = store.validationsFor(record.knowledgeId, record.revision);
  const latestInProcess = inProcess[inProcess.length - 1];
  const openRevalidation = store.revalidationList(record.knowledgeId, "OPEN").some((row) => row.revision === record.revision);
  const requestId = latestReceipt?.requestId ?? latestInProcess?.id;
  const receiptDigest3 = latestReceipt?.receiptDigest ?? latestInProcess?.digest;
  if (openRevalidation) return { outcome: "STALE", ...requestId ? { requestId } : {}, ...receiptDigest3 ? { receiptDigest: receiptDigest3 } : {} };
  if (latestReceipt) {
    const outcome = latestReceipt.outcome === "ACTIVATED" ? "PASSED" : "FAILED";
    return { outcome, requestId: latestReceipt.requestId, receiptDigest: latestReceipt.receiptDigest };
  }
  if (latestInProcess) {
    const outcome = latestInProcess.passed ? "PASSED" : "FAILED";
    return { outcome, requestId: latestInProcess.id, receiptDigest: latestInProcess.digest };
  }
  return { outcome: "UNKNOWN" };
}
function releaseOf(store, context, record) {
  const pluginId = record.pluginId;
  if (!pluginId) return void 0;
  const tenant = { orgId: context.orgId, region: context.region };
  const containing = store.releasesList(tenant, pluginId, { limit: 200 }).find((release) => release.entries.some((entry) => entry.knowledgeId === record.knowledgeId && entry.revision === record.revision));
  if (!containing) return void 0;
  const pointer = store.releasePointer(pluginId, tenant);
  const withdrawal = store.releaseWithdrawal(record.knowledgeId, record.revision);
  const withdrawn = containing.state === "WITHDRAWN" || withdrawal !== void 0;
  return {
    releaseId: containing.releaseId,
    pointerVersion: pointer?.version ?? 0,
    state: withdrawn ? "WITHDRAWN" : "CURRENT",
    ...withdrawal ? { withdrawnReason: withdrawal.reason } : {}
  };
}
function receiptsOf(store, record) {
  const receipts = store.receiptsFor(record.knowledgeId).map((receipt) => ({
    receiptDigest: receipt.receiptDigest,
    requestId: receipt.requestId,
    pluginId: receipt.pluginId,
    revision: receipt.revision,
    outcome: receipt.outcome,
    appliedAt: receipt.appliedAt
  }));
  const acceptedEvents = store.recentEvents(record.knowledgeId, 0, 200).filter((event) => event.operation === "KNOWLEDGE_REVIEW_ACCEPTED").map((event) => {
    const details = event.details ?? {};
    return {
      acceptedBy: typeof details.acceptedBy === "string" ? details.acceptedBy : "",
      receiptDigests: Array.isArray(details.receiptDigests) ? details.receiptDigests.filter((value) => typeof value === "string") : [],
      at: event.createdAt
    };
  });
  return { receipts, acceptedEvents };
}
function viewOf(store, record, context) {
  const validation = validationOf(store, record);
  const source = store.learningCaseByKnowledgeId(record.knowledgeId);
  const proposal = source?.proposal;
  const release = releaseOf(store, context, record);
  const { receipts, acceptedEvents } = receiptsOf(store, record);
  return {
    candidateId: record.knowledgeId,
    revision: record.revision,
    lifecycle: record.state === "ACTIVE" ? "ACTIVE" : validation?.outcome === "PASSED" ? "VALIDATED" : "CANDIDATE",
    form: formOfRecord(record),
    ...record.createdAt ? { createdAt: record.createdAt } : {},
    ...record.pluginId ? { pluginId: record.pluginId } : {},
    ...record.projectId ? { projectId: record.projectId } : {},
    ...record.eventRef?.runId ? { runId: record.eventRef.runId } : {},
    ...validation ? { validation } : {},
    ...source ? { sourceCaseId: source.caseId } : {},
    ...proposal?.syntheticCases?.length ? { syntheticCases: proposal.syntheticCases } : {},
    ...proposal?.hygiene ? { hygiene: proposal.hygiene } : {},
    ...release ? { release } : {},
    ...receipts.length ? { receipts } : {},
    ...acceptedEvents.length ? { acceptedEvents } : {}
  };
}
function reviewCandidates(store, context, options = {}) {
  if (context.orgId !== void 0) identifier(context.orgId);
  if (context.region !== void 0) identifier(context.region);
  const limit = Number.isSafeInteger(options.limit) && (options.limit ?? 0) > 0 ? Math.min(options.limit, 500) : 200;
  const views = store.listByStates(REVIEW_STATES, { orgId: context.orgId, region: context.region }, limit * 2).filter((record) => tenantVisible(context, record)).filter((record) => options.pluginId === void 0 || record.pluginId === options.pluginId).filter((record) => options.projectId === void 0 || record.projectId === options.projectId).map((record) => viewOf(store, record, context));
  views.sort((a, b) => a.candidateId === b.candidateId ? b.revision - a.revision : a.candidateId < b.candidateId ? -1 : 1);
  return views.slice(0, limit);
}
function acceptReviewCandidate(store, context, principal, candidateId, expectedRevision) {
  identifier(candidateId);
  identifier(principal.actorId);
  if (context.orgId !== void 0) identifier(context.orgId);
  if (context.region !== void 0) identifier(context.region);
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) throw new Error("KNOWLEDGE_REVIEW_REVISION_INVALID");
  const target = store.get(candidateId);
  if (!target || !tenantVisible(context, target)) throw new Error("KNOWLEDGE_NOT_FOUND");
  if (target.revision !== expectedRevision) throw new Error("KNOWLEDGE_REVIEW_REVISION_CONFLICT");
  if (target.state === "ACTIVE") return viewOf(store, target, context);
  if (target.state !== "CANDIDATE") throw new Error("KNOWLEDGE_REVIEW_STATE_INVALID");
  if (target.kind === "project_decision") throw new Error("KNOWLEDGE_NOT_TECHNICAL_CANDIDATE");
  const crossProcess = store.receiptsFor(candidateId, expectedRevision).filter((receipt) => receipt.pluginId === target.pluginId && receipt.outcome === "ACTIVATED");
  const inProcess = store.validationsFor(candidateId, expectedRevision).filter((record) => record.passed && record.scope === "CONTENT_CLAIMS");
  const receiptDigests = [...crossProcess.map((receipt) => receipt.receiptDigest), ...inProcess.map((record) => record.digest)];
  if (receiptDigests.length === 0) throw new Error("KNOWLEDGE_REVIEW_EVIDENCE_REQUIRED");
  store.transaction(() => {
    const evidence = activationEvidence({
      knowledgeId: candidateId,
      candidateRevision: expectedRevision,
      content: target,
      claims: target.claims ?? [],
      coverage: { suiteId: "operator-review", suiteVersion: "1", caseIds: receiptDigests }
    });
    store.supersedeActive(candidateId, expectedRevision);
    store.setState(candidateId, expectedRevision, "ACTIVE", {
      source: "operator-review",
      acceptedBy: principal.actorId,
      receiptDigests,
      form: formOfRecord(target),
      activationEvidence: evidence
    });
    store.event(candidateId, expectedRevision, "KNOWLEDGE_REVIEW_ACCEPTED", {
      acceptedBy: principal.actorId,
      acceptedByKind: principal.kind,
      receiptDigests,
      form: formOfRecord(target)
    });
  });
  return viewOf(store, store.get(candidateId, expectedRevision), context);
}

// src/personal.ts
import { randomUUID as randomUUID5 } from "node:crypto";

// src/preferences.ts
var PREFERENCE_KEYS = [
  {
    key: "output.locale",
    valueType: "enum",
    allowed: ["zh-CN", "en-US"],
    pluginScopeAllowed: true,
    description: "\u8F93\u51FA\u8BED\u8A00\u504F\u597D"
  },
  {
    key: "review.summaryOrder",
    valueType: "enum",
    allowed: ["exceptionsFirst", "chronological", "asIs"],
    pluginScopeAllowed: true,
    description: "\u590D\u6838\u89C6\u56FE\u6458\u8981\u6392\u5E8F"
  },
  {
    key: "layout.density",
    valueType: "enum",
    allowed: ["compact", "comfortable"],
    pluginScopeAllowed: false,
    description: "\u754C\u9762\u663E\u793A\u5BC6\u5EA6\uFF08\u4EC5\u5168\u5C40\uFF09"
  }
];
var LOCALE_PATTERN = /^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})?$/;
function preferenceSchema(key) {
  if (typeof key !== "string" || !key || key.length > 160) throw new Error("PREFERENCE_KEY_UNKNOWN");
  const schema = PREFERENCE_KEYS.find((entry) => entry.key === key);
  if (!schema) throw new Error("PREFERENCE_KEY_UNKNOWN");
  return schema;
}
function validatePreferenceValue(schema, value) {
  if (schema.valueType === "boolean") {
    if (typeof value !== "boolean") throw new Error("PREFERENCE_VALUE_INVALID");
    return value;
  }
  if (typeof value !== "string") throw new Error("PREFERENCE_VALUE_INVALID");
  const text3 = value.normalize("NFKC");
  if (schema.valueType === "enum") {
    if (!schema.allowed?.includes(text3)) throw new Error("PREFERENCE_VALUE_INVALID");
    return text3;
  }
  if (!LOCALE_PATTERN.test(text3) || text3.length > 16) throw new Error("PREFERENCE_VALUE_INVALID");
  return text3;
}
function validPreferenceOwner(owner) {
  identifier(owner);
  return owner;
}

// src/personal.ts
function rejectLegacyExperienceWrite() {
  throw new Error("KNOWLEDGE_SAFE_ABSTRACT_REQUIRED");
}
function preferencesGetMine(store, principal, options = {}) {
  const items = store.personalSettingsForOwner(principalTenant(principal), principal.actorId);
  if (!options.pluginId) return items;
  identifier(options.pluginId);
  return items.filter((item) => item.pluginKey === "" || item.pluginKey === options.pluginId);
}
function preferencesSetMine(store, principal, input) {
  const schema = preferenceSchema(input.key);
  const value = validatePreferenceValue(schema, input.value);
  let pluginKey = "";
  if (input.pluginId !== void 0) {
    identifier(input.pluginId);
    if (!schema.pluginScopeAllowed) throw new Error("PREFERENCE_PLUGIN_SCOPE_INVALID");
    pluginKey = input.pluginId;
  }
  if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0)
    throw new Error("PREFERENCE_REVISION_INVALID");
  const tenant = principalTenant(principal);
  return store.personalSettingUpsert(
    { ...tenant, owner: principal.actorId, pluginKey, key: schema.key, value },
    input.expectedRevision
  );
}
function preferencesPauseMine(store, principal, key, pluginId) {
  return preferenceTransition(store, principal, key, pluginId, "PAUSED");
}
function preferencesDeleteMine(store, principal, key, pluginId) {
  return preferenceTransition(store, principal, key, pluginId, "DELETED");
}
function preferenceTransition(store, principal, key, pluginId, state) {
  const schema = preferenceSchema(key);
  let pluginKey = "";
  if (pluginId !== void 0) {
    identifier(pluginId);
    if (!schema.pluginScopeAllowed) throw new Error("PREFERENCE_PLUGIN_SCOPE_INVALID");
    pluginKey = pluginId;
  }
  return store.personalSettingSetState(principalTenant(principal), principal.actorId, pluginKey, schema.key, state);
}
function preferencesForRunBinding(store, principal, pluginId) {
  identifier(pluginId);
  return store.personalSettingsForOwner(principalTenant(principal), principal.actorId).filter((item) => item.state === "ACTIVE" && (item.pluginKey === "" || item.pluginKey === pluginId)).map((item) => ({ key: item.key, pluginKey: item.pluginKey, revision: item.revision }));
}
function personalDraftCreate(store, principal, input) {
  rejectLegacyExperienceWrite();
  const tenant = principalTenant(principal);
  if (typeof input.title !== "string" || !input.title.trim() || input.title.length > 200)
    throw new Error("PERSONAL_DRAFT_INVALID");
  if (typeof input.body !== "string" || !input.body.trim() || input.body.length > 5e4)
    throw new Error("PERSONAL_DRAFT_INVALID");
  if (input.pluginId !== void 0) identifier(input.pluginId);
  const body = {
    title: input.title,
    body: input.body,
    ...input.pluginId !== void 0 ? { pluginId: input.pluginId } : {}
  };
  return store.personalDraftInsert({
    draftId: randomUUID5(),
    ...tenant,
    owner: principal.actorId,
    ...input.pluginId !== void 0 ? { pluginId: input.pluginId } : {},
    title: input.title,
    body: input.body,
    digest: digest(body)
  });
}
function personalDraftsListMine(store, principal) {
  return store.personalDraftsForOwner(principalTenant(principal), principal.actorId);
}
function personalDraftUpdateMine(store, principal, draftId, expectedRevision, patch) {
  rejectLegacyExperienceWrite();
  identifier(draftId);
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) throw new Error("PERSONAL_DRAFT_REVISION_INVALID");
  const existing = store.personalDraftGet(draftId);
  const tenant = principalTenant(principal);
  if (!existing || existing.owner !== principal.actorId || existing.state !== "ACTIVE" || existing.orgId !== (tenant.orgId ?? "") || existing.region !== (tenant.region ?? ""))
    throw new Error("PERSONAL_DRAFT_NOT_FOUND");
  const title = patch.title ?? existing.title;
  const body = patch.body ?? existing.body;
  if (typeof title !== "string" || !title.trim() || title.length > 200) throw new Error("PERSONAL_DRAFT_INVALID");
  if (typeof body !== "string" || !body.trim() || body.length > 5e4) throw new Error("PERSONAL_DRAFT_INVALID");
  return store.personalDraftUpdate(tenant, draftId, principal.actorId, expectedRevision, {
    title,
    body,
    digest: digest({
      title,
      body,
      ...existing.pluginId !== void 0 ? { pluginId: existing.pluginId } : {}
    })
  });
}
function personalDraftDeleteMine(store, principal, draftId) {
  identifier(draftId);
  return store.personalDraftDelete(principalTenant(principal), draftId, principal.actorId);
}

// src/learning-cases.ts
import { randomUUID as randomUUID6 } from "node:crypto";

// src/learning.ts
function parseLearningCaseSourceEvent(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("LEARNING_CASE_SOURCE_INVALID");
  const event = value;
  if (typeof event.eventId !== "string" || typeof event.contributor !== "string" || typeof event.projectionVersion !== "string" || typeof event.runId !== "string" || ![
    "run.failed",
    "run.unknown",
    "program.revised",
    "qc.completed",
    "business.clarified",
    "run.succeeded",
    "decision.approved",
    "revision.manual_edited",
    "review.commented"
  ].includes(String(event.kind)))
    throw new Error("LEARNING_CASE_SOURCE_INVALID");
  identifier(event.eventId);
  identifier(event.contributor);
  identifier(event.projectionVersion);
  if (event.runId.length > 160) throw new Error("LEARNING_CASE_SOURCE_INVALID");
  if (event.inputDigest !== void 0 && !/^[a-f0-9]{64}$/.test(String(event.inputDigest)))
    throw new Error("LEARNING_CASE_SOURCE_INVALID");
  return {
    eventId: event.eventId,
    contributor: event.contributor,
    projectionVersion: event.projectionVersion,
    kind: event.kind,
    runId: event.runId,
    ...event.inputDigest !== void 0 ? { inputDigest: String(event.inputDigest) } : {}
  };
}

// src/learning-cases.ts
function learningCaseVisible(store, context, caseId) {
  const record = store.learningCaseGet(caseId);
  if (!record || record.orgId !== (context.orgId ?? "") || record.region !== (context.region ?? "") || record.pluginId !== context.pluginId || record.projectId !== context.projectId)
    throw new Error("LEARNING_CASE_NOT_FOUND");
  return record;
}
function learningCaseOpen(store, context, input) {
  validateContext(context);
  const sourceEvent = parseLearningCaseSourceEvent(input.sourceEvent);
  identifier(input.hypothesisKey);
  if (input.category !== void 0 && (typeof input.category !== "string" || !input.category.trim() || input.category.length > 160))
    throw new Error("LEARNING_CASE_INVALID");
  const existing = store.learningCaseByEventKey(context, context.pluginId, sourceEvent.eventId, input.hypothesisKey);
  if (existing) return { case: learningCaseVisible(store, context, existing.caseId), duplicate: true };
  const now = (/* @__PURE__ */ new Date()).toISOString();
  const record = {
    caseId: randomUUID6(),
    orgId: context.orgId ?? "",
    region: context.region ?? "",
    pluginId: context.pluginId,
    ...context.projectId !== void 0 ? { projectId: context.projectId } : {},
    sourceEvent,
    hypothesisKey: input.hypothesisKey,
    ...input.category !== void 0 ? { category: input.category } : {},
    status: "PENDING",
    createdAt: now,
    updatedAt: now
  };
  try {
    store.learningCaseInsert(record);
  } catch (error) {
    const raced = store.learningCaseByEventKey(context, context.pluginId, sourceEvent.eventId, input.hypothesisKey);
    if (raced) return { case: learningCaseVisible(store, context, raced.caseId), duplicate: true };
    throw error;
  }
  return { case: record, duplicate: false };
}
function learningCases(store, context, options = {}) {
  validateContext(context);
  return store.learningCasesList(context, context.pluginId, options);
}
function learningCaseDispose(store, context, caseId, disposition, reason) {
  validateContext(context);
  identifier(caseId);
  const record = learningCaseVisible(store, context, caseId);
  if (record.status === "PROPOSED") throw new Error("LEARNING_CASE_ALREADY_PROPOSED");
  if (!["NO_REUSABLE", "PENDING", "CONFLICT"].includes(disposition)) throw new Error("LEARNING_DISPOSITION_INVALID");
  if (disposition === "CONFLICT" && (typeof reason !== "string" || !reason.trim()))
    throw new Error("LEARNING_DISPOSITION_INVALID");
  return store.learningCaseUpdateStatus(caseId, disposition, record.proposal);
}
function proposeFromCase(store, capture, context, principal, input) {
  validateContext(context);
  identifier(principal.actorId);
  identifier(input.idempotencyKey);
  if (input.contributionConfirmed !== true) throw new Error("LEARNING_CONTRIBUTION_NOT_CONFIRMED");
  const source = learningCaseVisible(store, context, input.caseId);
  const raw = input.draft;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("KNOWLEDGE_DRAFT_INVALID");
  if (raw.state !== void 0) throw new Error("LEARNING_STATE_OVERRIDE_NOT_ALLOWED");
  if (raw.projectId !== void 0) throw new Error("LEARNING_PROPOSAL_PROJECT_LEAK");
  if (raw.scope !== void 0 && raw.scope !== "plugin") throw new Error("LEARNING_SCOPE_ESCALATION_NOT_ALLOWED");
  const normalized = normalizeDraft({
    ...raw,
    scope: "plugin",
    pluginId: context.pluginId
  });
  const draftDigest = digest(normalized);
  const tenant = { orgId: context.orgId, region: context.region };
  const existing = store.learningProposalGet(tenant, input.idempotencyKey);
  if (existing) {
    if (existing.draftDigest !== draftDigest) throw new Error("LEARNING_PROPOSAL_CONFLICT");
    return {
      knowledgeId: existing.knowledgeId,
      revision: existing.revision,
      contentDigest: existing.contentDigest,
      duplicate: true,
      caseId: existing.caseId
    };
  }
  if (source.status !== "PENDING") throw new Error(source.status === "PROPOSED" ? "LEARNING_CASE_ALREADY_PROPOSED" : "LEARNING_CASE_NOT_OPEN");
  const candidate = capture(context, {
    ...normalized,
    eventRef: {
      kind: source.sourceEvent.kind,
      runId: source.sourceEvent.runId,
      ...source.sourceEvent.inputDigest !== void 0 ? { inputDigest: source.sourceEvent.inputDigest } : {},
      at: (/* @__PURE__ */ new Date()).toISOString()
    }
  });
  store.learningProposalInsert({
    orgId: context.orgId,
    region: context.region,
    idempotencyKey: input.idempotencyKey,
    caseId: source.caseId,
    knowledgeId: candidate.knowledgeId,
    revision: candidate.revision,
    contentDigest: candidate.contentDigest,
    draftDigest
  });
  store.learningCaseUpdateStatus(source.caseId, "PROPOSED", {
    knowledgeId: candidate.knowledgeId,
    revision: candidate.revision,
    proposedAt: (/* @__PURE__ */ new Date()).toISOString(),
    proposedBy: principal.actorId
  });
  return {
    knowledgeId: candidate.knowledgeId,
    revision: candidate.revision,
    contentDigest: candidate.contentDigest,
    duplicate: false,
    caseId: source.caseId
  };
}

// src/learning/learning-signal-dispatch.ts
import { randomUUID as randomUUID7 } from "node:crypto";
var LEARNING_SIGNAL_HYPOTHESIS = Object.freeze({
  "run.failed": "FAILED",
  "run.unknown": "UNKNOWN",
  "qc.completed": "QC",
  "business.clarified": "CORRECTION",
  "run.succeeded": "SUCCEEDED"
});
function knowledgeStoreLearningCasePort(store) {
  return {
    findByKey: (tenant, pluginId, eventId, hypothesisKey) => store.learningCaseByEventKey(tenant, pluginId, eventId, hypothesisKey),
    insertCase: (record) => store.learningCaseInsert(record)
  };
}
var IDENTIFIER = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/;
function checkIdentifier(value, code) {
  if (typeof value !== "string" || !value || value.length > 160 || !IDENTIFIER.test(value)) throw new Error(code);
}
function dispatchLearningSignal(input) {
  const { kind, payload, context, port } = input;
  const hypothesisKey = LEARNING_SIGNAL_HYPOTHESIS[kind];
  if (!hypothesisKey) throw new Error("LEARNING_SIGNAL_KIND_INVALID");
  checkIdentifier(context.pluginId, "LEARNING_SIGNAL_INVALID");
  checkIdentifier(payload.eventId, "LEARNING_SIGNAL_INVALID");
  checkIdentifier(payload.contributor, "LEARNING_SIGNAL_INVALID");
  checkIdentifier(payload.projectionVersion, "LEARNING_SIGNAL_INVALID");
  checkIdentifier(payload.runId, "LEARNING_SIGNAL_INVALID");
  if (payload.inputDigest !== void 0 && !/^[a-f0-9]{64}$/.test(payload.inputDigest))
    throw new Error("LEARNING_SIGNAL_INVALID");
  const tenant = { orgId: context.orgId, region: context.region };
  const existing = port.findByKey(tenant, context.pluginId, payload.eventId, hypothesisKey);
  if (existing) return { opened: false, duplicate: true, caseId: existing.caseId, reason: "DUPLICATE" };
  const isSucceeded = kind === "run.succeeded";
  if (isSucceeded && input.budget && !input.budget.tryReserveSucceeded())
    return { opened: false, duplicate: false, reason: "BUDGET_EXCEEDED" };
  const now = input.now ?? (() => (/* @__PURE__ */ new Date()).toISOString());
  const at = now();
  const sourceEventKind = kind === "run.unknown" ? "run.failed" : kind;
  const sourceEvent = {
    eventId: payload.eventId,
    contributor: payload.contributor,
    projectionVersion: payload.projectionVersion,
    kind: sourceEventKind,
    runId: payload.runId,
    ...payload.inputDigest !== void 0 ? { inputDigest: payload.inputDigest } : {}
  };
  const record = {
    caseId: randomUUID7(),
    orgId: context.orgId ?? "",
    region: context.region ?? "",
    pluginId: context.pluginId,
    ...context.projectId !== void 0 ? { projectId: context.projectId } : {},
    sourceEvent,
    hypothesisKey,
    status: "PENDING",
    createdAt: at,
    updatedAt: at
  };
  try {
    port.insertCase(record);
  } catch (error) {
    const raced = port.findByKey(tenant, context.pluginId, payload.eventId, hypothesisKey);
    if (raced) {
      if (isSucceeded) input.budget?.releaseSucceeded();
      return { opened: false, duplicate: true, caseId: raced.caseId, reason: "DUPLICATE" };
    }
    if (isSucceeded) input.budget?.releaseSucceeded();
    throw error;
  }
  return { opened: true, caseId: record.caseId, duplicate: false, outcome: hypothesisKey };
}

// src/i18n/translation-freshness.ts
function translationFreshness(record) {
  const translation = record.i18n?.translation;
  if (translation === void 0) return { state: "NOT_TRANSLATED", conclusion: { status: "USABLE" } };
  const original = {
    locale: translation.fromLocale,
    revision: translation.fromRevision,
    ...translation.sourceDigest !== void 0 ? { digest: translation.sourceDigest } : {}
  };
  if (translation.state === "stale") {
    return {
      state: "STALE",
      reason: "TRANSLATION_MARKED_STALE",
      conclusion: { status: "STOPPED", action: "PENDING_CONFIRMATION", original }
    };
  }
  if (translation.fromRevision !== record.revision) {
    return {
      state: "STALE",
      reason: "SOURCE_REVISION_DRIFT",
      conclusion: { status: "STOPPED", action: "ORIGINAL_LOCATOR", original }
    };
  }
  if (translation.sourceDigest === void 0) {
    return {
      state: "STALE",
      reason: "SOURCE_DIGEST_MISSING",
      conclusion: { status: "STOPPED", action: "PENDING_CONFIRMATION", original }
    };
  }
  return {
    state: "FRESH",
    source: { locale: translation.fromLocale, revision: translation.fromRevision, digest: translation.sourceDigest },
    conclusion: { status: "USABLE" }
  };
}

// src/validation.ts
import { randomUUID as randomUUID8 } from "node:crypto";
function suiteFor(deps, pluginId, validatorId, record) {
  return deps.suites.get(`${pluginId}:${validatorId}`) ?? deps.resolveSuite?.(pluginId, validatorId, record);
}
function claimChecksValid(binding, declaredClaims, suiteCaseIds, passedCaseIds) {
  const checks = binding?.claimChecks;
  if (!checks || checks.length === 0) return { valid: true };
  const claimIds = /* @__PURE__ */ new Set();
  const covered = /* @__PURE__ */ new Set();
  for (const check of checks) {
    if (typeof check.claimId !== "string" || !check.claimId.trim()) return { valid: false, reason: "CLAIM_ID_INVALID" };
    if (claimIds.has(check.claimId)) return { valid: false, reason: "CLAIM_ID_DUPLICATE" };
    claimIds.add(check.claimId);
    if (typeof check.claim !== "string" || !declaredClaims.includes(check.claim)) return { valid: false, reason: "CLAIM_NOT_DECLARED" };
    if (covered.has(check.claim)) return { valid: false, reason: "CLAIM_WITH_MULTIPLE_CHECKS" };
    covered.add(check.claim);
    if (typeof check.checkType !== "string" || !check.checkType.trim()) return { valid: false, reason: "CLAIM_CHECK_TYPE_INVALID" };
    if (!Array.isArray(check.caseIds) || check.caseIds.length === 0) return { valid: false, reason: "CLAIM_CHECK_CASES_EMPTY" };
    if (check.caseIds.some((caseId) => !suiteCaseIds.has(caseId))) return { valid: false, reason: "CLAIM_CHECK_CASE_UNKNOWN" };
    if (check.caseIds.some((caseId) => !passedCaseIds.has(caseId))) return { valid: false, reason: "CLAIM_CHECK_CASE_NOT_PASSED" };
  }
  const uncovered = declaredClaims.filter((claim) => !covered.has(claim));
  if (uncovered.length > 0) return { valid: false, reason: "CLAIM_WITHOUT_CHECK" };
  return { valid: true };
}
function receiptRejectionCode(reason) {
  switch (reason) {
    case "PERMISSION_BINDING_MISMATCH":
      return "KNOWLEDGE_RECEIPT_PERMISSION_ABSENT";
    case "PERMISSION_EXPIRED":
      return "KNOWLEDGE_RECEIPT_PERMISSION_EXPIRED";
    case "EPOCH_MISMATCH":
      return "KNOWLEDGE_RECEIPT_EPOCH_MISMATCH";
    case "EXECUTOR_MISMATCH":
      return "KNOWLEDGE_RECEIPT_EXECUTOR_MISMATCH";
    case "REQUEST_BINDING_MISMATCH":
      return "KNOWLEDGE_REQUEST_DIGEST_MISMATCH";
    case "RESULTS_EMPTY":
      return "KNOWLEDGE_RECEIPT_COVERAGE_EMPTY";
    // 结构合同层新增的两类拒绝（两条回执路径共用，见 validation-protocol.ts）。
    case "FAKE_PASSED":
      return "KNOWLEDGE_RECEIPT_FAKE_PASSED";
    case "EXIT_EVIDENCE_INVALID":
      return "KNOWLEDGE_RECEIPT_EXIT_INVALID";
    default:
      return `KNOWLEDGE_RECEIPT_REJECTED:${reason}`;
  }
}
function exitProvesCompletion(receipt) {
  const exit = receipt.exit;
  return Boolean(
    exit && typeof exit === "object" && exit.outcome === "COMPLETED" && (exit.code === void 0 || exit.code === 0)
  );
}
async function validate(store, deps, context, id, revision, validatorId, principal) {
  if (principal === void 0) throw new Error("KNOWLEDGE_ACTIVATION_NOT_ALLOWED");
  identifier(principal.actorId);
  if ((principal.kind ?? "agent") !== "validator") throw new Error("KNOWLEDGE_ACTIVATION_NOT_ALLOWED");
  const record = deps.get(context, id, revision);
  if (record.state !== "CANDIDATE" || record.kind === "project_decision")
    throw new Error("KNOWLEDGE_NOT_TECHNICAL_CANDIDATE");
  if (!record.preconditions.length || !record.counterexamples.length || !record.sources.length)
    throw new Error("KNOWLEDGE_EVIDENCE_INCOMPLETE");
  const suite = suiteFor(deps, context.pluginId, validatorId, record);
  if (!suite) throw new Error("KNOWLEDGE_VALIDATOR_NOT_REGISTERED");
  if (!suite.knowledgeIds.includes(id)) throw new Error("KNOWLEDGE_VALIDATOR_TARGET_MISMATCH");
  if (!["positive", "negative", "boundary"].every((g) => suite.cases.some((c) => c.group === g)))
    throw new Error("KNOWLEDGE_CASE_GROUPS_INCOMPLETE");
  const results = [];
  for (const testCase of suite.cases) {
    try {
      const actual = await suite.execute(structuredClone(record), structuredClone(testCase));
      results.push({
        id: testCase.id,
        group: testCase.group,
        passed: canonical(actual) === canonical(testCase.expected),
        actualDigest: digest(actual),
        expectedDigest: digest(testCase.expected)
      });
    } catch {
      results.push({ id: testCase.id, group: testCase.group, passed: false, error: "VALIDATION_EXECUTION_FAILED" });
    }
  }
  const declaredClaims = [...record.claims ?? []];
  const binding = suite.coverage?.find((entry) => entry.knowledgeId === id);
  const contentBindingMatches = binding?.candidateDigest === record.contentDigest;
  const coveredClaims = contentBindingMatches ? [...binding?.claims ?? []] : [];
  const uncoveredClaims = declaredClaims.filter((claim) => !coveredClaims.includes(claim));
  const testsPassed = results.every((r) => r.passed);
  const evidenceEntries = binding?.evidence ?? [];
  const passedCaseIds = new Set(results.filter((r) => r.passed).map((r) => r.id));
  const evidenceValid = evidenceEntries.length === 0 || evidenceEntries.every((entry) => entry.suiteId === suite.id && entry.suiteVersion === suite.version && entry.caseIds.length > 0 && entry.caseIds.every((caseId) => passedCaseIds.has(caseId)));
  const claimCheck = claimChecksValid(
    binding,
    declaredClaims,
    new Set(suite.cases.map((testCase) => testCase.id)),
    passedCaseIds
  );
  const contentActivation = testsPassed && contentBindingMatches === true && declaredClaims.length > 0 && uncoveredClaims.length === 0 && evidenceValid && claimCheck.valid;
  const validationScope = contentActivation ? "CONTENT_CLAIMS" : "TOOL_REGRESSION_ONLY";
  const receipt = {
    id: randomUUID8(),
    candidateId: id,
    revision,
    candidateDigest: record.contentDigest,
    validatorId: suite.id,
    validatorVersion: suite.version,
    caseDigest: digest(suite.cases),
    passed: testsPassed,
    contentBinding: { matched: contentBindingMatches, candidateDigest: record.contentDigest, boundDigest: binding?.candidateDigest ?? null },
    claimEvidence: { valid: evidenceValid, entries: evidenceEntries },
    validationScope,
    claims: { declared: declaredClaims, covered: coveredClaims, uncovered: uncoveredClaims },
    results,
    recordedAt: (/* @__PURE__ */ new Date()).toISOString()
  };
  store.transaction(() => {
    store.validation(receipt.id, record, receipt);
    const latest = deps.get(context, id);
    if (latest.revision !== revision || latest.contentDigest !== record.contentDigest || latest.state !== "CANDIDATE") {
      store.event(id, revision, "VALIDATION_STALE_NOT_ACTIVATED", { receiptId: receipt.id });
      return;
    }
    const installed = suiteFor(deps, context.pluginId, validatorId, latest);
    if (!installed || validatorDigest(installed) !== validatorDigest(suite)) {
      store.event(id, revision, "VALIDATOR_CHANGED_NOT_ACTIVATED", { receiptId: receipt.id });
      return;
    }
    if (!testsPassed) {
      store.event(id, revision, "VALIDATION_FAILED", { receiptId: receipt.id });
      return;
    }
    if (!contentActivation) {
      store.event(id, revision, "VALIDATION_SCOPE_INSUFFICIENT", {
        receiptId: receipt.id,
        reason: declaredClaims.length === 0 ? "NO_DECLARED_CLAIMS" : contentBindingMatches !== true ? "CONTENT_BINDING_MISMATCH" : uncoveredClaims.length > 0 ? "UNCOVERED_CLAIMS" : "CLAIM_EVIDENCE_INVALID",
        declaredClaims,
        coveredClaims,
        uncoveredClaims
      });
      return;
    }
    store.supersedeActive(id, revision);
    const evidence = activationEvidence({
      knowledgeId: id,
      candidateRevision: revision,
      content: record,
      claims: declaredClaims,
      coverage: {
        suiteId: suite.id,
        suiteVersion: suite.version,
        caseIds: [...passedCaseIds],
        expectedDigests: results.filter((r) => r.passed).map((r) => r.expectedDigest)
      }
    });
    store.setState(id, revision, "ACTIVE", {
      receiptId: receipt.id,
      validationScope,
      validatedClaims: declaredClaims,
      activationEvidence: evidence
    });
  });
  return { ...receipt, state: deps.get(context, id, revision).state };
}
function createValidationRequestFor(store, deps, context, id, revision, validatorId, actor, executionEpoch = 1) {
  validateContext(context);
  identifier(id);
  identifier(actor);
  const record = deps.get(context, id, revision);
  if (record.state !== "CANDIDATE" || record.kind === "project_decision") {
    throw new Error("KNOWLEDGE_NOT_TECHNICAL_CANDIDATE");
  }
  if (!record.preconditions.length || !record.counterexamples.length || !record.sources.length) {
    throw new Error("KNOWLEDGE_EVIDENCE_INCOMPLETE");
  }
  const suite = suiteFor(deps, context.pluginId, validatorId, record);
  if (!suite) throw new Error("KNOWLEDGE_VALIDATOR_NOT_REGISTERED");
  if (!suite.knowledgeIds.includes(id)) throw new Error("KNOWLEDGE_VALIDATOR_TARGET_MISMATCH");
  if (!["positive", "negative", "boundary"].every((group) => suite.cases.some((c) => c.group === group))) {
    throw new Error("KNOWLEDGE_CASE_GROUPS_INCOMPLETE");
  }
  if (!Number.isSafeInteger(executionEpoch) || executionEpoch < 1) throw new Error("KNOWLEDGE_EPOCH_INVALID");
  return createValidationRequest({
    requestId: randomUUID8(),
    actor,
    pluginId: context.pluginId,
    knowledgeId: id,
    revision,
    candidateDigest: record.contentDigest,
    validatorId: suite.id,
    validatorVersion: suite.version,
    validatorDigest: validatorDigest(suite),
    caseSetDigest: caseSetDigest(suite),
    executionEpoch,
    issuedAt: (/* @__PURE__ */ new Date()).toISOString()
  });
}
function validateWithReceipt(store, deps, context, id, revision, request, receipt, allowedExecutors) {
  validateContext(context);
  identifier(id);
  const record = deps.get(context, id, revision);
  const suite = suiteFor(deps, context.pluginId, request.validatorId, record);
  if (!suite) throw new Error("KNOWLEDGE_VALIDATOR_NOT_REGISTERED");
  if (request.pluginId !== context.pluginId || request.knowledgeId !== id || request.revision !== revision) {
    throw new Error("KNOWLEDGE_REQUEST_TARGET_MISMATCH");
  }
  if (!bindRequestCandidate(request, record)) throw new Error("KNOWLEDGE_REQUEST_DIGEST_MISMATCH");
  if (request.validatorVersion !== suite.version || request.validatorDigest !== validatorDigest(suite)) {
    throw new Error("KNOWLEDGE_VALIDATOR_CHANGED");
  }
  if (request.caseSetDigest !== caseSetDigest(suite)) throw new Error("KNOWLEDGE_CASE_SET_CHANGED");
  const verified = verifyValidationReceipt(request, receipt, [...allowedExecutors]);
  if (!verified.ok) throw new Error(receiptRejectionCode(verified.reason));
  const expectedCases = new Map(suite.cases.map((testCase) => [testCase.id, testCase]));
  if (receipt.results.length !== suite.cases.length) throw new Error("KNOWLEDGE_RECEIPT_CASE_COUNT_MISMATCH");
  const seen = /* @__PURE__ */ new Set();
  const results = receipt.results.map((result) => {
    const expected = expectedCases.get(result.id);
    if (!expected || seen.has(result.id)) throw new Error("KNOWLEDGE_RECEIPT_CASE_MISMATCH");
    seen.add(result.id);
    if (result.group !== expected.group) throw new Error("KNOWLEDGE_RECEIPT_GROUP_MISMATCH");
    if (result.expectedDigest !== digest(expected.expected)) throw new Error("KNOWLEDGE_RECEIPT_EXPECTATION_MISMATCH");
    return { ...result };
  });
  const declaredClaims = [...record.claims ?? []];
  const binding = suite.coverage?.find((entry) => entry.knowledgeId === id);
  const contentBindingMatches = binding?.candidateDigest === record.contentDigest;
  const coveredClaims = contentBindingMatches ? [...binding?.claims ?? []] : [];
  const uncoveredClaims = declaredClaims.filter((claim) => !coveredClaims.includes(claim));
  const testsPassed = results.every((result) => result.passed);
  const passedCaseIds = new Set(results.filter((result) => result.passed).map((result) => result.id));
  const evidenceEntries = binding?.evidence ?? [];
  const evidenceValid = evidenceEntries.length === 0 || evidenceEntries.every((entry) => entry.suiteId === suite.id && entry.suiteVersion === suite.version && entry.caseIds.length > 0 && entry.caseIds.every((caseId) => passedCaseIds.has(caseId)));
  const exitProven = exitProvesCompletion(receipt);
  const contentActivation = testsPassed && contentBindingMatches === true && declaredClaims.length > 0 && uncoveredClaims.length === 0 && evidenceValid && exitProven;
  const validationScope = contentActivation ? "CONTENT_CLAIMS" : "TOOL_REGRESSION_ONLY";
  const receiptId = receiptDigest(receipt);
  const already = store.receiptByDigest(receiptId);
  if (already) {
    const current = deps.get(context, id);
    return {
      receiptDigest: receiptId,
      state: current.state,
      ...already.outcome === "ACTIVATED" ? {} : { reason: already.outcome },
      validationScope: already.validationScope,
      duplicate: true
    };
  }
  if (store.receiptByRequest(request.requestId)) throw new Error("KNOWLEDGE_RECEIPT_ALREADY_APPLIED");
  let state = record.state;
  let reason;
  let outcome = "NOT_APPLIED";
  store.transaction(() => {
    store.validation(receiptId, record, {
      source: "cross-process",
      requestDigest: receipt.requestDigest,
      executorId: receipt.executorId,
      results,
      validationScope,
      passed: testsPassed,
      ...receipt.exit !== void 0 ? { exit: receipt.exit } : {}
    });
    const latest = deps.get(context, id);
    if (latest.revision !== revision || latest.contentDigest !== record.contentDigest || latest.state !== "CANDIDATE") {
      store.event(id, revision, "VALIDATION_RECEIPT_STALE", { receiptId });
      state = latest.state;
      reason = "VALIDATION_STALE_NOT_ACTIVATED";
      outcome = reason;
      return;
    }
    if (!testsPassed) {
      store.event(id, revision, "VALIDATION_FAILED", { receiptId, source: "cross-process" });
      state = latest.state;
      reason = "VALIDATION_FAILED";
      outcome = reason;
      return;
    }
    if (!contentActivation) {
      store.event(id, revision, "VALIDATION_SCOPE_INSUFFICIENT", {
        receiptId,
        source: "cross-process",
        reason: declaredClaims.length === 0 ? "NO_DECLARED_CLAIMS" : contentBindingMatches !== true ? "CONTENT_BINDING_MISMATCH" : uncoveredClaims.length > 0 ? "UNCOVERED_CLAIMS" : !exitProven ? "EXIT_PROOF_MISSING" : "CLAIM_EVIDENCE_INVALID",
        declaredClaims,
        coveredClaims,
        uncoveredClaims
      });
      state = latest.state;
      reason = "VALIDATION_SCOPE_INSUFFICIENT";
      outcome = reason;
      return;
    }
    store.supersedeActive(id, revision);
    const evidence = activationEvidence({
      knowledgeId: id,
      candidateRevision: revision,
      content: record,
      claims: declaredClaims,
      coverage: {
        suiteId: suite.id,
        suiteVersion: suite.version,
        caseIds: [...passedCaseIds],
        expectedDigests: results.filter((result) => result.passed).map((result) => result.expectedDigest)
      }
    });
    store.setState(id, revision, "ACTIVE", {
      receiptId,
      source: "cross-process",
      executorId: receipt.executorId,
      validationScope,
      validatedClaims: declaredClaims,
      activationEvidence: evidence
    });
    state = "ACTIVE";
    outcome = "ACTIVATED";
  });
  store.recordReceipt({
    receiptDigest: receiptId,
    requestId: request.requestId,
    pluginId: context.pluginId,
    knowledgeId: id,
    revision,
    executorId: receipt.executorId,
    outcome,
    validationScope,
    detail: reason ? { reason } : {},
    appliedAt: (/* @__PURE__ */ new Date()).toISOString()
  });
  return { receiptDigest: receiptId, state, ...reason ? { reason } : {}, validationScope, duplicate: false };
}
var RECEIPT_PERMISSION_TTL_MS = 9e5;
function technicalValidationTarget(deps, context, id, revision, validatorId) {
  const record = deps.get(context, id, revision);
  if (record.state !== "CANDIDATE" || record.kind === "project_decision") {
    throw new Error("KNOWLEDGE_NOT_TECHNICAL_CANDIDATE");
  }
  if (!record.preconditions.length || !record.counterexamples.length || !record.sources.length) {
    throw new Error("KNOWLEDGE_EVIDENCE_INCOMPLETE");
  }
  const suite = suiteFor(deps, context.pluginId, validatorId, record);
  if (!suite) throw new Error("KNOWLEDGE_VALIDATOR_NOT_REGISTERED");
  if (!suite.knowledgeIds.includes(id)) throw new Error("KNOWLEDGE_VALIDATOR_TARGET_MISMATCH");
  if (!["positive", "negative", "boundary"].every((group) => suite.cases.some((testCase) => testCase.group === group))) {
    throw new Error("KNOWLEDGE_CASE_GROUPS_INCOMPLETE");
  }
  return { record, suite };
}
function issueValidationRequest(store, deps, principal, input) {
  identifier(principal.actorId);
  const kind = principal.kind ?? "agent";
  if (kind !== "operator" && kind !== "service") throw new Error("KNOWLEDGE_RECEIPT_ISSUE_NOT_ALLOWED");
  if (!input || typeof input !== "object") throw new Error("KNOWLEDGE_RECEIPT_ISSUE_NOT_ALLOWED");
  identifier(input.pluginId);
  identifier(input.knowledgeId);
  identifier(input.validatorId);
  identifier(input.executorId);
  if (!Number.isSafeInteger(input.revision) || input.revision < 1) throw new Error("KNOWLEDGE_NOT_FOUND");
  if (!Number.isSafeInteger(input.executionEpoch) || input.executionEpoch < 1) throw new Error("KNOWLEDGE_EPOCH_INVALID");
  const orgId = principal.orgId ?? "";
  const region = principal.region ?? "";
  const context = {
    pluginId: input.pluginId,
    ...input.projectId !== void 0 ? { projectId: input.projectId } : {},
    ...principal.orgId !== void 0 ? { orgId: principal.orgId } : {},
    ...principal.region !== void 0 ? { region: principal.region } : {}
  };
  const { record, suite } = technicalValidationTarget(deps, context, input.knowledgeId, input.revision, input.validatorId);
  const suiteDigest = validatorDigest(suite);
  const caseDigest = caseSetDigest(suite);
  const idempotencyKey = digest({
    pluginId: input.pluginId,
    orgId,
    region,
    projectId: input.projectId ?? null,
    knowledgeId: input.knowledgeId,
    revision: input.revision,
    candidateDigest: record.contentDigest,
    validatorDigest: suiteDigest,
    caseSetDigest: caseDigest,
    executionEpoch: input.executionEpoch,
    executorId: input.executorId
  });
  const prior = store.validationRequestByKey(idempotencyKey);
  if (prior) return { ...prior.body, duplicate: true };
  const requestId = randomUUID8();
  const issuedAt = (/* @__PURE__ */ new Date()).toISOString();
  const permission = {
    permissionId: randomUUID8(),
    issuedTo: input.executorId,
    requestId,
    executionEpoch: input.executionEpoch,
    issuedAt,
    expiresAt: new Date(Date.parse(issuedAt) + RECEIPT_PERMISSION_TTL_MS).toISOString(),
    nonce: randomUUID8()
  };
  const plan = {
    pluginId: input.pluginId,
    knowledgeId: input.knowledgeId,
    revision: input.revision,
    candidateDigest: record.contentDigest,
    validatorId: suite.id,
    validatorVersion: suite.version,
    validatorDigest: suiteDigest,
    caseSetDigest: caseDigest,
    executionEpoch: input.executionEpoch,
    executorId: input.executorId
  };
  const request = {
    ...createValidationRequest({
      requestId,
      actor: principal.actorId,
      pluginId: input.pluginId,
      knowledgeId: input.knowledgeId,
      revision: input.revision,
      candidateDigest: record.contentDigest,
      validatorId: suite.id,
      validatorVersion: suite.version,
      validatorDigest: suiteDigest,
      caseSetDigest: caseDigest,
      executionEpoch: input.executionEpoch,
      issuedAt
    }),
    executionPlanDigest: executionPlanDigest(plan),
    runtimeBundleDigest: runtimeBundleDigest(plan),
    receiptPermission: permission
  };
  store.transaction(() => {
    store.validationRequestInsert({
      requestId,
      idempotencyKey,
      pluginId: input.pluginId,
      orgId,
      region,
      ...input.projectId !== void 0 ? { projectId: input.projectId } : {},
      knowledgeId: input.knowledgeId,
      revision: input.revision,
      candidateDigest: record.contentDigest,
      validatorId: suite.id,
      validatorVersion: suite.version,
      validatorDigest: suiteDigest,
      caseSetDigest: caseDigest,
      executionEpoch: input.executionEpoch,
      issuedAt,
      body: request
    });
    store.receiptPermissionInsert({
      permissionId: permission.permissionId,
      requestId,
      issuedTo: permission.issuedTo,
      executionEpoch: permission.executionEpoch,
      nonce: permission.nonce,
      issuedAt: permission.issuedAt,
      expiresAt: permission.expiresAt
    });
  });
  return { ...request, duplicate: false };
}
function applyValidationReceipt(store, deps, principal, input) {
  identifier(principal.actorId);
  if ((principal.kind ?? "agent") !== "validator") throw new Error("KNOWLEDGE_RECEIPT_EXECUTOR_MISMATCH");
  if (!input || typeof input !== "object" || typeof input.requestId !== "string" || !input.requestId) {
    throw new Error("KNOWLEDGE_RECEIPT_PERMISSION_ABSENT");
  }
  identifier(input.requestId);
  if (typeof input.permissionId !== "string" || !input.permissionId) throw new Error("KNOWLEDGE_RECEIPT_PERMISSION_ABSENT");
  identifier(input.permissionId);
  if (!Number.isSafeInteger(input.executionEpoch) || input.executionEpoch < 1) throw new Error("KNOWLEDGE_EPOCH_INVALID");
  const receipt = input.receipt;
  if (!receipt || typeof receipt !== "object") throw new Error("KNOWLEDGE_RECEIPT_REJECTED:RECEIPT_INVALID");
  const stored = store.validationRequest(input.requestId);
  if (!stored || stored.orgId !== (principal.orgId ?? "") || stored.region !== (principal.region ?? "")) {
    throw new Error("KNOWLEDGE_RECEIPT_PERMISSION_ABSENT");
  }
  const request = stored.body;
  const permission = store.receiptPermission(input.permissionId);
  if (!permission || permission.requestId !== request.requestId || request.receiptPermission?.permissionId !== permission.permissionId) {
    throw new Error("KNOWLEDGE_RECEIPT_PERMISSION_ABSENT");
  }
  if (isPermissionExpired(permission)) throw new Error("KNOWLEDGE_RECEIPT_PERMISSION_EXPIRED");
  if (input.executionEpoch !== request.executionEpoch || permission.executionEpoch !== request.executionEpoch) {
    throw new Error("KNOWLEDGE_RECEIPT_EPOCH_MISMATCH");
  }
  if (permission.issuedTo !== principal.actorId || receipt.executorId !== principal.actorId) {
    throw new Error("KNOWLEDGE_RECEIPT_EXECUTOR_MISMATCH");
  }
  const receiptId = receiptDigest(receipt);
  const context = {
    pluginId: stored.pluginId,
    ...stored.projectId !== void 0 ? { projectId: stored.projectId } : {},
    ...stored.orgId ? { orgId: stored.orgId } : {},
    ...stored.region ? { region: stored.region } : {}
  };
  const already = store.receiptByDigest(receiptId);
  if (already) {
    const current = deps.get(context, stored.knowledgeId, stored.revision);
    return {
      receiptDigest: receiptId,
      state: current.state,
      ...already.outcome === "ACTIVATED" ? {} : { reason: already.outcome },
      validationScope: already.validationScope,
      duplicate: true,
      supersededReceipts: []
    };
  }
  if (store.receiptByRequest(request.requestId)) throw new Error("KNOWLEDGE_RECEIPT_ALREADY_APPLIED");
  const verified = verifyValidationReceiptV2(request, receipt);
  const emptyResults = !verified.ok && verified.reason === "RESULTS_EMPTY";
  if (!verified.ok && !emptyResults) throw new Error(receiptRejectionCode(verified.reason));
  const target = deps.get(context, stored.knowledgeId, stored.revision);
  const suite = suiteFor(deps, stored.pluginId, request.validatorId, target);
  if (!suite) throw new Error("KNOWLEDGE_VALIDATOR_NOT_REGISTERED");
  if (request.validatorVersion !== suite.version || request.validatorDigest !== validatorDigest(suite)) {
    throw new Error("KNOWLEDGE_VALIDATOR_CHANGED");
  }
  if (request.caseSetDigest !== caseSetDigest(suite)) throw new Error("KNOWLEDGE_CASE_SET_CHANGED");
  const results = [];
  if (!emptyResults) {
    const expectedCases = new Map(suite.cases.map((testCase) => [testCase.id, testCase]));
    if (receipt.results.length !== suite.cases.length) throw new Error("KNOWLEDGE_RECEIPT_CASE_COUNT_MISMATCH");
    const seen = /* @__PURE__ */ new Set();
    for (const result of receipt.results) {
      const expected = expectedCases.get(result.id);
      if (!expected || seen.has(result.id)) throw new Error("KNOWLEDGE_RECEIPT_CASE_MISMATCH");
      seen.add(result.id);
      if (result.group !== expected.group) throw new Error("KNOWLEDGE_RECEIPT_GROUP_MISMATCH");
      if (result.expectedDigest !== digest(expected.expected)) throw new Error("KNOWLEDGE_RECEIPT_EXPECTATION_MISMATCH");
      if (result.passed && result.actualDigest !== result.expectedDigest) throw new Error("KNOWLEDGE_RECEIPT_FAKE_PASSED");
      results.push({ ...result });
    }
  }
  let state = "CANDIDATE";
  let reason;
  let validationScope = "TOOL_REGRESSION_ONLY";
  let driftReason;
  let coverageEmpty = emptyResults;
  const appliedAt = (/* @__PURE__ */ new Date()).toISOString();
  store.transaction(() => {
    const validated = store.get(stored.knowledgeId, stored.revision);
    const current = store.get(stored.knowledgeId);
    if (!validated || !current) throw new Error("KNOWLEDGE_NOT_FOUND");
    if (!store.consumeReceiptPermission(permission.permissionId, receiptId, appliedAt)) {
      throw new Error("KNOWLEDGE_RECEIPT_ALREADY_APPLIED");
    }
    const withdrawal = store.releaseWithdrawal(stored.knowledgeId, stored.revision);
    const drift = current.revision !== stored.revision || validated.contentDigest !== request.candidateDigest || validated.state !== "CANDIDATE" || current.kind === "project_decision" || validated.kind === "project_decision" || withdrawal !== void 0;
    const writeEvidence = (scope, passed) => store.validation(receiptId, validated, {
      source: "cross-process",
      requestId: request.requestId,
      permissionId: permission.permissionId,
      requestDigest: receipt.requestDigest,
      executorId: receipt.executorId,
      executionEpoch: request.executionEpoch,
      executionPlanDigest: request.executionPlanDigest,
      runtimeBundleDigest: request.runtimeBundleDigest,
      results,
      passed,
      validationScope: scope,
      ...receipt.startedAt !== void 0 ? { startedAt: receipt.startedAt } : {},
      ...receipt.finishedAt !== void 0 ? { finishedAt: receipt.finishedAt } : {},
      ...receipt.exit !== void 0 ? { exit: receipt.exit } : {}
    });
    const finish = (outcome, scope, projection, why) => {
      store.recordReceipt({
        receiptDigest: receiptId,
        requestId: request.requestId,
        pluginId: stored.pluginId,
        knowledgeId: stored.knowledgeId,
        revision: stored.revision,
        executorId: receipt.executorId,
        outcome,
        validationScope: scope,
        detail: {
          ...why !== void 0 ? { reason: why } : {},
          executionEpoch: request.executionEpoch,
          permissionId: permission.permissionId
        },
        appliedAt
      });
      store.validationOutcomeAppend({
        idempotencyKey: `validation:${receiptId}:${projection}`,
        pluginId: stored.pluginId,
        knowledgeId: stored.knowledgeId,
        revision: stored.revision,
        candidateDigest: request.candidateDigest,
        kind: projection,
        receiptDigest: receiptId,
        ...why !== void 0 ? { reason: why } : {},
        detail: { executionEpoch: request.executionEpoch, permissionId: permission.permissionId, validationScope: scope },
        recordedAt: appliedAt
      });
      state = outcome === "ACTIVATED" ? "ACTIVE" : validated.state;
      reason = why;
      validationScope = scope;
    };
    if (drift) {
      driftReason = withdrawal !== void 0 ? "WITHDRAWN" : "REVISION_DRIFT";
      writeEvidence("TOOL_REGRESSION_ONLY", false);
      store.event(stored.knowledgeId, stored.revision, "VALIDATION_RECEIPT_STALE", {
        receiptId,
        reason: driftReason,
        executorId: receipt.executorId
      });
      finish(driftReason, "TOOL_REGRESSION_ONLY", "RETRY", "VALIDATION_STALE_NOT_ACTIVATED");
      return;
    }
    const declaredClaims = [...validated.claims ?? []];
    const binding = suite.coverage?.find((entry) => entry.knowledgeId === validated.knowledgeId);
    const contentBindingMatches = binding?.candidateDigest === validated.contentDigest;
    const coveredClaims = contentBindingMatches ? [...binding?.claims ?? []] : [];
    const uncoveredClaims = declaredClaims.filter((claim) => !coveredClaims.includes(claim));
    const testsPassed = results.length > 0 && results.every((result) => result.passed);
    const passedCaseIds = new Set(results.filter((result) => result.passed).map((result) => result.id));
    const evidenceEntries = binding?.evidence ?? [];
    const evidenceValid = evidenceEntries.length === 0 || evidenceEntries.every((entry) => entry.suiteId === suite.id && entry.suiteVersion === suite.version && entry.caseIds.length > 0 && entry.caseIds.every((caseId) => passedCaseIds.has(caseId)));
    if (results.length === 0 || declaredClaims.length === 0) {
      writeEvidence("TOOL_REGRESSION_ONLY", false);
      store.event(stored.knowledgeId, stored.revision, "VALIDATION_SCOPE_INSUFFICIENT", {
        receiptId,
        source: "cross-process",
        reason: results.length === 0 ? "NO_CASE_RESULTS" : "NO_DECLARED_CLAIMS",
        declaredClaims,
        coveredClaims
      });
      coverageEmpty = true;
      finish("COVERAGE_EMPTY", "TOOL_REGRESSION_ONLY", "RETRY", "COVERAGE_EMPTY");
      return;
    }
    if (!testsPassed) {
      writeEvidence("TOOL_REGRESSION_ONLY", false);
      store.event(stored.knowledgeId, stored.revision, "VALIDATION_FAILED", { receiptId, source: "cross-process" });
      finish("VALIDATION_FAILED", "TOOL_REGRESSION_ONLY", "RETRY", "VALIDATION_FAILED");
      return;
    }
    const claimCheck = claimChecksValid(
      binding,
      declaredClaims,
      new Set(suite.cases.map((testCase) => testCase.id)),
      passedCaseIds
    );
    const exitProven = exitProvesCompletion(receipt);
    const contentActivation = contentBindingMatches === true && uncoveredClaims.length === 0 && evidenceValid && claimCheck.valid && exitProven;
    if (!contentActivation) {
      writeEvidence("TOOL_REGRESSION_ONLY", true);
      store.event(stored.knowledgeId, stored.revision, "VALIDATION_SCOPE_INSUFFICIENT", {
        receiptId,
        source: "cross-process",
        reason: contentBindingMatches !== true ? "CONTENT_BINDING_MISMATCH" : uncoveredClaims.length > 0 ? "UNCOVERED_CLAIMS" : !claimCheck.valid ? `CLAIM_CHECK_INVALID:${claimCheck.reason}` : !exitProven ? "EXIT_PROOF_MISSING" : "CLAIM_EVIDENCE_INVALID",
        declaredClaims,
        coveredClaims,
        uncoveredClaims
      });
      finish("VALIDATION_SCOPE_INSUFFICIENT", "TOOL_REGRESSION_ONLY", "NO_OUTPUT", "VALIDATION_SCOPE_INSUFFICIENT");
      return;
    }
    const evidence = activationEvidence({
      knowledgeId: validated.knowledgeId,
      candidateRevision: validated.revision,
      content: validated,
      claims: declaredClaims,
      coverage: {
        suiteId: suite.id,
        suiteVersion: suite.version,
        caseIds: [...passedCaseIds],
        expectedDigests: results.filter((result) => result.passed).map((result) => result.expectedDigest)
      }
    });
    writeEvidence("CONTENT_CLAIMS", true);
    store.supersedeActive(stored.knowledgeId, stored.revision);
    store.setState(stored.knowledgeId, stored.revision, "ACTIVE", {
      receiptId,
      source: "cross-process",
      executorId: receipt.executorId,
      permissionId: permission.permissionId,
      validationScope: "CONTENT_CLAIMS",
      validatedClaims: declaredClaims,
      activationEvidence: evidence
    });
    state = "ACTIVE";
    finish("ACTIVATED", "CONTENT_CLAIMS", "ANALYSED");
  });
  if (driftReason !== void 0) throw new Error("KNOWLEDGE_RECEIPT_REVISION_DRIFT");
  if (coverageEmpty) throw new Error("KNOWLEDGE_RECEIPT_COVERAGE_EMPTY");
  return {
    receiptDigest: receiptId,
    state,
    ...reason !== void 0 ? { reason } : {},
    validationScope,
    duplicate: false,
    supersededReceipts: []
  };
}
function queryValidationOutcome(store, deps, principal, input) {
  identifier(principal.actorId);
  identifier(input.pluginId);
  identifier(input.knowledgeId);
  if (input.revision !== void 0 && (!Number.isSafeInteger(input.revision) || input.revision < 1)) {
    throw new Error("KNOWLEDGE_NOT_FOUND");
  }
  const context = {
    pluginId: input.pluginId,
    ...principal.orgId !== void 0 ? { orgId: principal.orgId } : {},
    ...principal.region !== void 0 ? { region: principal.region } : {}
  };
  const record = input.revision === void 0 ? deps.get(context, input.knowledgeId) : deps.get(context, input.knowledgeId, input.revision);
  const rows = store.validationOutcomes(input.knowledgeId, input.revision);
  const outcomes = rows.map((row) => ({
    kind: row.kind,
    revision: row.revision,
    at: row.recordedAt,
    ...row.reason !== void 0 ? { reason: row.reason } : {},
    ...row.receiptDigest !== void 0 ? { receiptDigest: row.receiptDigest } : {}
  }));
  const activation = [...rows].reverse().find((row) => row.kind === "ANALYSED" && row.receiptDigest !== void 0);
  const activationEpoch = activation?.detail?.executionEpoch;
  return {
    knowledgeId: input.knowledgeId,
    revision: record.revision,
    candidateDigest: record.contentDigest,
    outcomes,
    ...activation !== void 0 && activation.receiptDigest !== void 0 ? {
      lastActivation: {
        receiptDigest: activation.receiptDigest,
        at: activation.recordedAt,
        ...activationEpoch !== void 0 ? { executionEpoch: activationEpoch } : {}
      }
    } : {}
  };
}

// src/validation-task.ts
import { randomUUID as randomUUID9 } from "node:crypto";
var FATAL_CODES = /* @__PURE__ */ new Set([
  "KNOWLEDGE_NOT_FOUND",
  "KNOWLEDGE_NOT_TECHNICAL_CANDIDATE",
  "KNOWLEDGE_EVIDENCE_INCOMPLETE",
  "KNOWLEDGE_VALIDATOR_NOT_REGISTERED",
  "KNOWLEDGE_VALIDATOR_TARGET_MISMATCH",
  "KNOWLEDGE_CASE_GROUPS_INCOMPLETE"
]);
function contextOf(task) {
  return {
    pluginId: task.pluginId,
    ...task.projectId !== void 0 ? { projectId: task.projectId } : {},
    ...task.orgId ? { orgId: task.orgId } : {},
    ...task.region ? { region: task.region } : {}
  };
}
function validationTaskKey(input) {
  return "auto-validation:" + digest({ ...input });
}
function enqueueValidationTask(store, input) {
  const now = (input.now ?? /* @__PURE__ */ new Date()).toISOString();
  if (input.approvedValidatorIds !== void 0 && !input.approvedValidatorIds.includes(input.validatorId)) {
    store.triageDecisionUpsert({
      caseId: `validation:${input.record.knowledgeId}@${input.record.revision}`,
      category: "tool-template-defect",
      decidedBy: { subject: "system:knowledge-auto-validation", independent: true },
      planId: "auto-validation-approved-catalogue",
      reasons: [`validator:${input.validatorId || "none"}`, "NOT_IN_APPROVED_CATALOGUE"],
      deprojected: false,
      deduplicated: false,
      independentlyVerified: false,
      audiencePublished: false,
      at: now,
      createdAt: now
    });
    return false;
  }
  return store.validationTaskInsert({
    taskId: randomUUID9(),
    idempotencyKey: validationTaskKey({
      pluginId: input.context.pluginId,
      knowledgeId: input.record.knowledgeId,
      revision: input.record.revision,
      candidateDigest: input.record.contentDigest,
      validatorId: input.validatorId
    }),
    pluginId: input.context.pluginId,
    orgId: input.context.orgId ?? "",
    region: input.context.region ?? "",
    ...input.context.projectId !== void 0 ? { projectId: input.context.projectId } : {},
    knowledgeId: input.record.knowledgeId,
    revision: input.record.revision,
    candidateDigest: input.record.contentDigest,
    validatorId: input.validatorId,
    state: "QUEUED",
    attempt: 0,
    executionEpoch: 1,
    nextAttemptAt: now,
    createdAt: now,
    updatedAt: now
  });
}
async function runValidationTask(store, deps, task, executorId, nowIso) {
  const context = contextOf(task);
  const record = deps.get(context, task.knowledgeId, task.revision);
  if (record.state !== "CANDIDATE" || record.kind === "project_decision") {
    throw new Error("KNOWLEDGE_NOT_TECHNICAL_CANDIDATE");
  }
  if (!record.preconditions.length || !record.counterexamples.length || !record.sources.length) {
    throw new Error("KNOWLEDGE_EVIDENCE_INCOMPLETE");
  }
  const suite = suiteFor(deps, task.pluginId, task.validatorId, record);
  if (!suite) throw new Error("KNOWLEDGE_VALIDATOR_NOT_REGISTERED");
  const service = {
    actorId: "service:knowledge-auto-validation",
    kind: "service",
    ...task.orgId ? { orgId: task.orgId } : {},
    ...task.region ? { region: task.region } : {}
  };
  const request = issueValidationRequest(store, deps, service, {
    pluginId: task.pluginId,
    ...task.projectId !== void 0 ? { projectId: task.projectId } : {},
    knowledgeId: task.knowledgeId,
    revision: task.revision,
    validatorId: task.validatorId,
    executionEpoch: task.executionEpoch,
    executorId
  });
  const startedAt = (/* @__PURE__ */ new Date()).toISOString();
  const results = [];
  for (const testCase of suite.cases) {
    const actual = await suite.execute(structuredClone(record), structuredClone(testCase));
    results.push({
      id: testCase.id,
      group: testCase.group,
      passed: canonical(actual) === canonical(testCase.expected),
      actualDigest: digest(actual),
      expectedDigest: digest(testCase.expected)
    });
  }
  const receipt = createValidationReceiptV2(request, executorId, results, {
    startedAt,
    finishedAt: (/* @__PURE__ */ new Date()).toISOString(),
    exit: { outcome: "COMPLETED", code: 0 }
  });
  const validator = {
    actorId: executorId,
    kind: "validator",
    ...task.orgId ? { orgId: task.orgId } : {},
    ...task.region ? { region: task.region } : {}
  };
  const applied = applyValidationReceipt(store, deps, validator, {
    requestId: request.requestId,
    executionEpoch: task.executionEpoch,
    permissionId: request.receiptPermission.permissionId,
    receipt
  });
  if (applied.state === "ACTIVE") {
    return { requestId: request.requestId, state: "ACTIVATED", detail: { receiptDigest: applied.receiptDigest } };
  }
  return {
    requestId: request.requestId,
    state: "NOT_ACTIVATED",
    detail: { receiptDigest: applied.receiptDigest, validationScope: applied.validationScope, ...applied.reason ? { reason: applied.reason } : {} }
  };
}
async function drainValidationTasks(store, deps, options = {}) {
  const limit = options.limit ?? 5;
  const executorId = options.executorId ?? "validator:platform-auto";
  const now = options.now ?? /* @__PURE__ */ new Date();
  const leaseTtlMs = options.leaseTtlMs ?? 6e4;
  const maxAttempts = options.maxAttempts ?? 5;
  const counts = { claimed: 0, activated: 0, notActivated: 0, retried: 0, dead: 0 };
  const nowIso = now.toISOString();
  const leaseUntil = new Date(now.getTime() + leaseTtlMs).toISOString();
  for (let index = 0; index < limit; index += 1) {
    const task = store.validationTaskClaim(executorId, nowIso, leaseUntil);
    if (!task) break;
    counts.claimed += 1;
    try {
      const outcome = await runValidationTask(store, deps, task, executorId, nowIso);
      const completed = store.validationTaskComplete(
        task.taskId,
        executorId,
        task.executionEpoch,
        outcome.requestId,
        outcome.state,
        outcome.detail,
        nowIso
      );
      if (!completed) continue;
      if (outcome.state === "ACTIVATED") counts.activated += 1;
      else counts.notActivated += 1;
    } catch (error) {
      const code = error instanceof Error ? error.message : "UNKNOWN";
      const reason = (code.split(":")[0] ?? "UNKNOWN").slice(0, 120);
      const dead = FATAL_CODES.has(reason) || task.attempt + 1 >= maxAttempts;
      const backoffMs = Math.min(6e4 * 2 ** Math.max(task.attempt - 1, 0), 36e5);
      const nextAttemptAt = new Date(now.getTime() + backoffMs).toISOString();
      const moved = store.validationTaskRetry(task.taskId, executorId, task.executionEpoch, nextAttemptAt, reason, dead, nowIso);
      if (!moved) continue;
      if (dead) counts.dead += 1;
      else counts.retried += 1;
    }
  }
  return counts;
}

// src/scope-promotion/promote.ts
import { createHash as createHash9 } from "node:crypto";
function parseRequest(input) {
  const raw = input;
  const target = raw?.target;
  const authorization = raw?.authorization;
  const approvedBy = typeof authorization?.approvedBy === "string" ? authorization.approvedBy.trim() : "";
  const note = typeof authorization?.note === "string" ? authorization.note.trim() : "";
  const idempotencyKey = typeof raw?.idempotencyKey === "string" ? raw.idempotencyKey.trim() : "";
  const scope = target?.scope;
  const shared = scope === "shared";
  const projectId = target?.projectId;
  if (!raw || typeof raw !== "object" || typeof raw.knowledgeId !== "string" || !raw.knowledgeId.trim() || !Number.isSafeInteger(raw.revision) || raw.revision < 1 || !target || typeof target !== "object" || scope !== "shared" && scope !== "project" || shared && projectId !== void 0 || scope === "project" && (typeof projectId !== "string" || !projectId.trim()) || !approvedBy || !note || !idempotencyKey)
    throw new Error("KNOWLEDGE_PROMOTION_REQUEST_INVALID");
  identifier(raw.knowledgeId);
  if (scope === "project") identifier(projectId);
  return {
    knowledgeId: raw.knowledgeId,
    revision: raw.revision,
    target: shared ? { scope: "shared" } : { scope: "project", projectId },
    idempotencyKey,
    approvedBy,
    note
  };
}
function visibleSource(ports, principal, knowledgeId, revision) {
  const source = ports.get(knowledgeId, revision);
  if (!source || source.orgId !== void 0 && source.orgId !== principal.orgId || source.region !== void 0 && source.region !== principal.region)
    throw new Error("KNOWLEDGE_NOT_FOUND");
  return source;
}
function audienceOf(ports, source) {
  if (source.pluginId === void 0) return void 0;
  const pointer = ports.releasePointer(source.pluginId, { orgId: source.orgId, region: source.region });
  const release = pointer ? ports.releaseGet(pointer.releaseId) : void 0;
  if (!release) return void 0;
  const listed = release.entries.some((entry) => entry.knowledgeId === source.knowledgeId && entry.revision === source.revision);
  return listed ? release.audience : void 0;
}
function promotedId(source, target, idempotencyKey) {
  const hash = createHash9("sha256").update(canonical({ knowledgeId: source.knowledgeId, revision: source.revision, target, idempotencyKey })).digest("hex");
  return (target.scope === "shared" ? "shared-" : "project-") + hash.slice(0, 32);
}
function promotedDraft(source, target, knowledgeId) {
  const shared = target.scope === "shared";
  return normalizeDraft({
    knowledgeId,
    scope: target.scope,
    ...shared ? {} : { pluginId: source.pluginId, projectId: target.projectId },
    ...source.orgId !== void 0 ? { orgId: source.orgId } : {},
    ...source.region !== void 0 ? { region: source.region } : {},
    ...source.i18n !== void 0 ? { i18n: source.i18n } : {},
    ...source.eventRef !== void 0 ? { eventRef: source.eventRef } : {},
    kind: source.kind,
    title: source.title,
    problemSignal: source.problemSignal,
    cause: source.cause,
    method: source.method,
    scenarios: [...source.scenarios],
    edc: [...source.edc],
    topics: [...source.topics],
    preconditions: [...source.preconditions],
    notApplicable: [...source.notApplicable],
    counterexamples: [...source.counterexamples],
    sources: [...source.sources],
    ...source.claims !== void 0 ? { claims: [...source.claims] } : {},
    ...source.cardMeta !== void 0 ? { cardMeta: source.cardMeta } : {},
    ...source.authority !== void 0 ? { authority: source.authority } : {},
    // derivedFrom 分隔符用 ':'：schema 的 identifier() 不放行 '@'（<id>:<revision> 即来源修订）。
    derivedFrom: `${source.knowledgeId}:${source.revision}`
  });
}
function assertDeprojected(draft, source) {
  if (source.projectId === void 0) return;
  const body = { ...draft };
  delete body.derivedFrom;
  if (canonical(body).includes(source.projectId)) throw new Error("KNOWLEDGE_PROMOTION_PROJECT_REFERENCE");
}
function promoteScope(ports, principal, input) {
  if ((principal.kind ?? "") !== "operator") throw new Error("KNOWLEDGE_SCOPE_WRITE_FORBIDDEN");
  const request = parseRequest(input);
  const fingerprint = digest({ knowledgeId: request.knowledgeId, revision: request.revision, target: request.target });
  const ledgerKey = "scope-promotion:" + digest({ idempotencyKey: request.idempotencyKey, orgId: principal.orgId ?? "", region: principal.region ?? "" });
  const replay = () => {
    const existing = ports.optionalSnapshot(ledgerKey);
    if (!existing) return void 0;
    if (existing.fingerprint !== fingerprint) throw new Error("KNOWLEDGE_PROMOTION_IDEMPOTENCY_CONFLICT");
    return existing.result;
  };
  const hit = replay();
  if (hit) return hit;
  const source = visibleSource(ports, principal, request.knowledgeId, request.revision);
  if (source.scope === request.target.scope) throw new Error("KNOWLEDGE_SCOPE_IN_PLACE_CHANGE_REFUSED");
  const audience = audienceOf(ports, source);
  if (audience !== void 0 && audience !== "default") throw new Error("KNOWLEDGE_PROMOTION_AUDIENCE_RESTRICTED");
  const draft = promotedDraft(source, request.target, promotedId(source, request.target, request.idempotencyKey));
  assertDeprojected(draft, source);
  return ports.transaction(() => {
    const again = replay();
    if (again) return again;
    const created = ports.insert(draft, 0);
    ports.event(created.knowledgeId, created.revision, "SCOPE_PROMOTED", {
      source: { knowledgeId: source.knowledgeId, revision: source.revision, scope: source.scope },
      target: {
        knowledgeId: created.knowledgeId,
        revision: created.revision,
        scope: created.scope,
        ...created.projectId !== void 0 ? { projectId: created.projectId } : {}
      },
      approvedBy: request.approvedBy,
      note: request.note,
      idempotencyKey: request.idempotencyKey
    });
    const result = { created, source };
    ports.saveSnapshot(ledgerKey, { fingerprint, result });
    return result;
  });
}

// src/consumption/activation.ts
function isBlank5(value) {
  return value.trim() === "";
}
function decideActivation(request) {
  if (request.tier !== "PROJECT_DECISION" && request.tier !== "BUSINESS_REVIEW") {
    return { ok: false, code: "ACTIVATION_TIER_INVALID" };
  }
  const decidedBy = request.decidedBy.trim();
  if (decidedBy === "") return { ok: false, code: "ACTIVATION_OWNER_MISSING" };
  if (request.autonomyLevel !== "A1") return { ok: false, code: "ACTIVATION_REQUIRES_A1" };
  if (isBlank5(request.purpose) || request.objectScope.length === 0 || request.basis.length === 0 || isBlank5(request.reevaluateWhen)) {
    return { ok: false, code: "ACTIVATION_SCOPE_INCOMPLETE" };
  }
  if (request.audience.length === 0) return { ok: false, code: "ACTIVATION_AUDIENCE_MISSING" };
  if (request.validUntil !== void 0 && Number.isNaN(Date.parse(request.validUntil))) {
    return { ok: false, code: "ACTIVATION_VALIDITY_INVALID" };
  }
  return {
    ok: true,
    activation: {
      tier: request.tier,
      decidedBy,
      purpose: request.purpose,
      objectScope: request.objectScope,
      basis: request.basis,
      reevaluateWhen: request.reevaluateWhen,
      validUntil: request.validUntil
    }
  };
}
function isActivationExpired(activation, at) {
  if (activation.validUntil === void 0) return false;
  return Date.parse(at) > Date.parse(activation.validUntil);
}
function nextLifecycle(current, input) {
  if (current === "WITHDRAWN") return "WITHDRAWN";
  if (current === "ACTIVE") return "ACTIVE";
  if (input.activation.ok) return "ACTIVE";
  return "CANDIDATE";
}

// src/consumption/business-decision.ts
function blank(value) {
  return value.trim() === "";
}
function applyBusinessDecision(ports, principal, input) {
  if ((principal.kind ?? "agent") !== "operator") throw new Error("KNOWLEDGE_BUSINESS_DECISION_FORBIDDEN");
  const record = ports.recordOf(input.knowledgeId, input.revision);
  if (!record) throw new Error("KNOWLEDGE_NOT_FOUND");
  if (record.kind !== "project_decision" || record.projectId === void 0 || record.projectId === "") {
    throw new Error("KNOWLEDGE_BUSINESS_DECISION_NOT_APPLICABLE");
  }
  if (blank(input.decisionRef)) throw new Error("KNOWLEDGE_DECISION_REF_REQUIRED");
  if (input.audience.length === 0) throw new Error("KNOWLEDGE_BUSINESS_AUDIENCE_REQUIRED");
  if (blank(input.validUntil) || blank(input.purpose) || blank(input.region) || blank(input.consumerRole)) {
    throw new Error("KNOWLEDGE_BUSINESS_DECISION_INVALID");
  }
  const owners = ports.projectOwnersOf(record.projectId, input.purpose);
  if (owners === void 0 || owners.length === 0) {
    if (ports.notePending) {
      ports.notePending(input.knowledgeId, input.revision, {
        pending: "KNOWLEDGE_BUSINESS_OWNER_MISSING",
        decisionRef: input.decisionRef,
        projectId: record.projectId
      });
    }
    throw new Error("KNOWLEDGE_BUSINESS_OWNER_MISSING");
  }
  if (!owners.includes(principal.actorId)) throw new Error("KNOWLEDGE_BUSINESS_DECISION_FORBIDDEN");
  const decision = decideActivation({
    tier: "PROJECT_DECISION",
    decidedBy: principal.actorId,
    autonomyLevel: "A1",
    purpose: input.purpose,
    objectScope: input.objectScope,
    basis: [...input.basis, `decision:${input.decisionRef}`],
    reevaluateWhen: input.reevaluateWhen,
    audience: input.audience,
    validUntil: input.validUntil
  });
  if (!decision.ok) {
    const rejected = new Error("KNOWLEDGE_BUSINESS_DECISION_REJECTED");
    rejected.detail = decision.code;
    throw rejected;
  }
  const existing = ports.lifecycleOf(input.knowledgeId, input.revision);
  const current = existing?.lifecycle ?? (record.state === "REVOKED" || record.state === "SUPERSEDED" ? "WITHDRAWN" : "CANDIDATE");
  const lifecycle = nextLifecycle(current, { activation: decision });
  if (lifecycle === "WITHDRAWN") throw new Error("KNOWLEDGE_BUSINESS_DECISION_NOT_APPLICABLE");
  const evidence = activationEvidence({
    knowledgeId: input.knowledgeId,
    candidateRevision: input.revision,
    content: record,
    claims: record.claims ?? [],
    coverage: { suiteId: "business-decision", suiteVersion: "1", caseIds: input.audience }
  });
  const at = ports.now();
  ports.lifecyclePut({
    knowledgeId: input.knowledgeId,
    revision: input.revision,
    lifecycle,
    activation: decision.activation,
    decidedBy: principal.actorId,
    decisionRef: input.decisionRef,
    decidedAt: at
  });
  const licenseIds = [];
  for (const subject of input.audience) {
    const { licenseId } = ports.licenseInsert(
      input.knowledgeId,
      {
        subject,
        role: input.consumerRole,
        purpose: input.purpose,
        revision: input.revision,
        notBefore: at,
        notAfter: input.validUntil,
        region: input.region,
        projectId: record.projectId
      },
      at
    );
    licenseIds.push(licenseId);
  }
  if (record.state !== "ACTIVE") {
    ports.activate(input.knowledgeId, input.revision, {
      source: "business-decision",
      activationEvidence: evidence,
      businessDecision: {
        decidedBy: principal.actorId,
        decisionRef: input.decisionRef,
        purpose: input.purpose,
        audience: [...input.audience],
        licenseIds
      }
    });
  }
  return { knowledgeId: input.knowledgeId, revision: input.revision, lifecycle, licenseIds, decidedBy: principal.actorId, decisionRef: input.decisionRef };
}

// src/lens/validation-lens.ts
var LENS_ROLES = ["knowledge-engineer", "independent-validator", "qc"];
function isLensRole(role) {
  return LENS_ROLES.some((candidate) => candidate === role);
}
function deepFreeze3(value) {
  if (value !== null && typeof value === "object") {
    for (const item of Object.values(value)) deepFreeze3(item);
    Object.freeze(value);
  }
  return value;
}
function decideLensVisibility(input) {
  const { viewer, record, channel } = input;
  if (record.lifecycle === "WITHDRAWN") return { visible: false, code: "KNOWLEDGE_WITHDRAWN" };
  if (record.lifecycle === "CANDIDATE" && channel !== "validation-lens") {
    return { visible: false, code: "KNOWLEDGE_CANDIDATE_CHANNEL_CLOSED" };
  }
  if (channel !== "validation-lens") return { visible: true };
  if (viewer.subject !== record.ownerSubject) return { visible: false, code: "KNOWLEDGE_LENS_TENANT_MISMATCH" };
  if (!isLensRole(viewer.role)) return { visible: false, code: "KNOWLEDGE_LENS_ROLE_DENIED" };
  if (!viewer.caseAuthorizations.includes(record.knowledgeId)) {
    return { visible: false, code: "KNOWLEDGE_LENS_CASE_NOT_AUTHORIZED" };
  }
  return { visible: true };
}
function projectLensFinding(record, decision) {
  if (!decision.visible) return null;
  const finding = {
    knowledgeId: record.knowledgeId,
    revision: record.revision,
    locator: record.locator,
    description: record.description
  };
  return deepFreeze3(finding);
}

// src/lens/lens-read.ts
var LENS_CHANNEL = "validation-lens";
var STATE_TO_LIFECYCLE = {
  CANDIDATE: "CANDIDATE",
  ACTIVE: "ACTIVE",
  CONFLICT: "WITHDRAWN",
  SUPERSEDED: "WITHDRAWN",
  REVOKED: "WITHDRAWN"
};
function lensRecordOf(record) {
  const lensRecord = {
    knowledgeId: record.knowledgeId,
    revision: record.revision,
    lifecycle: STATE_TO_LIFECYCLE[record.state],
    ownerSubject: record.orgId ?? "",
    locator: `knowledge:${record.knowledgeId}@${record.revision}`,
    description: record.title,
    restrictedDetail: record.method
  };
  return lensRecord;
}
function readThroughLens(input) {
  const { record, viewer, at } = input;
  const lensRecord = lensRecordOf(record);
  const lensViewer = {
    subject: viewer.subject,
    role: viewer.role,
    caseAuthorizations: viewer.caseAuthorizations ?? []
  };
  const buildEvidence = (allowed, code) => ({
    knowledgeId: record.knowledgeId,
    revision: record.revision,
    viewerSubject: viewer.subject,
    viewerRole: viewer.role,
    channel: LENS_CHANNEL,
    allowed,
    ...code === void 0 ? {} : { code },
    at
  });
  if (record.state !== "CANDIDATE") {
    return { allowed: false, code: "KNOWLEDGE_LENS_NOT_CANDIDATE", evidence: buildEvidence(false, "KNOWLEDGE_LENS_NOT_CANDIDATE") };
  }
  const decision = decideLensVisibility({ viewer: lensViewer, record: lensRecord, channel: LENS_CHANNEL });
  if (!decision.visible) {
    return { allowed: false, code: decision.code, evidence: buildEvidence(false, decision.code) };
  }
  const finding = projectLensFinding(lensRecord, decision);
  return { allowed: true, finding, evidence: buildEvidence(true) };
}

// src/lens/lens-read-service.ts
var LENS_READ_OPERATION = "VALIDATION_LENS_READ";
function resolveViewer(deps, principal) {
  const entry = deps.viewerResolver?.(principal);
  if (!entry) throw new Error("KNOWLEDGE_LENS_VIEWER_UNRESOLVED");
  return entry;
}
function requireSameTenant(principal, record) {
  if (!record) throw new Error("KNOWLEDGE_NOT_FOUND");
  if (record.orgId !== void 0 && record.orgId !== principal.orgId) throw new Error("KNOWLEDGE_NOT_FOUND");
  if (record.region !== void 0 && record.region !== principal.region) throw new Error("KNOWLEDGE_NOT_FOUND");
  return record;
}
function auditDetails(principal, evidence) {
  return { ...evidence, actorId: principal.actorId, kind: principal.kind };
}
function readCandidate(deps, principal, input) {
  const viewer = resolveViewer(deps, principal);
  const record = requireSameTenant(principal, deps.get(input.knowledgeId, input.revision));
  const outcome = readThroughLens({
    record,
    viewer: { subject: principal.orgId ?? "", role: viewer.role, caseAuthorizations: viewer.caseAuthorizations },
    at: deps.now()
  });
  deps.event(record.knowledgeId, record.revision, LENS_READ_OPERATION, auditDetails(principal, outcome.evidence));
  if (!outcome.allowed) throw new Error(outcome.code);
  return { finding: outcome.finding, evidence: outcome.evidence };
}

// src/read-facts/citation-facts.ts
function runCitationFactsOf(citations, recordOf) {
  return citations.map((citation) => {
    const source = recordOf(citation.knowledgeId, citation.revision);
    const meta = source?.cardMeta;
    return {
      runId: citation.runId,
      knowledgeId: citation.knowledgeId,
      revision: citation.revision,
      contentDigest: citation.contentDigest,
      citedBy: citation.citedBy,
      citedAt: citation.citedAt,
      locator: `knowledge:${citation.knowledgeId}@${citation.revision}`,
      ...meta?.scenarioFamily !== void 0 ? { scenarioFamily: meta.scenarioFamily } : {},
      ...meta?.appliesTo !== void 0 ? { pageSet: [...meta.appliesTo.pageSet] } : {},
      edcFamilies: meta?.appliesTo ? [...meta.appliesTo.edcFamilies] : [],
      conflictsWith: (meta?.conflictsWith ?? []).map((ref) => ref.knowledgeId),
      ...source?.validationScope !== void 0 ? { validationScope: source.validationScope } : {}
    };
  });
}

// src/read-facts/coverage-facts.ts
function coverageFactsOf(records, validatorsOf) {
  const facts = [];
  let skipped = 0;
  for (const record of records) {
    const appliesTo = record.cardMeta?.appliesTo;
    if (!record.cardMeta || !appliesTo || appliesTo.pageSet.length === 0 || appliesTo.edcFamilies.length === 0) {
      skipped += 1;
      continue;
    }
    const validators = validatorsOf(record);
    for (const page of appliesTo.pageSet) {
      for (const edcFamily of appliesTo.edcFamilies) {
        facts.push({
          pluginId: record.pluginId,
          scenarioFamily: record.cardMeta.scenarioFamily,
          pageSet: page,
          edcFamily,
          state: record.state,
          knowledgeId: record.knowledgeId,
          validators
        });
      }
    }
  }
  return { facts, skipped };
}

// src/consumption/license.ts
function deny(code) {
  return { allowed: false, code };
}
function decideConsumption(request) {
  const { consumer, at, license, state } = request;
  const activation = state.activation;
  if (state.lifecycle !== "ACTIVE") return deny("KNOWLEDGE_REVISION_NOT_ACTIVE");
  if (state.audiencePublished !== true) return deny("KNOWLEDGE_AUDIENCE_UNPUBLISHED");
  if (activation === null || activation === void 0) return deny("KNOWLEDGE_ACTIVATION_MISSING");
  if (activation.validUntil !== void 0 && Date.parse(at) > Date.parse(activation.validUntil)) {
    return deny("KNOWLEDGE_ACTIVATION_EXPIRED");
  }
  if (consumer.purpose !== activation.purpose) return deny("KNOWLEDGE_PURPOSE_NOT_LICENSED");
  if (license.subject !== consumer.subject) return deny("KNOWLEDGE_LICENSE_SUBJECT_MISMATCH");
  if (license.role !== consumer.role) return deny("KNOWLEDGE_LICENSE_ROLE_MISMATCH");
  if (license.purpose !== consumer.purpose) return deny("KNOWLEDGE_LICENSE_PURPOSE_MISMATCH");
  if (license.region !== consumer.region) return deny("KNOWLEDGE_LICENSE_REGION_MISMATCH");
  if (license.projectId !== void 0 && license.projectId !== consumer.projectId) {
    return deny("KNOWLEDGE_LICENSE_PROJECT_MISMATCH");
  }
  if (license.revision !== state.revision) return deny("KNOWLEDGE_LICENSE_REVISION_MISMATCH");
  const atMillis = Date.parse(at);
  const notBeforeMillis = Date.parse(license.notBefore);
  const notAfterMillis = Date.parse(license.notAfter);
  if (Number.isNaN(atMillis) || Number.isNaN(notBeforeMillis) || Number.isNaN(notAfterMillis)) {
    return deny("KNOWLEDGE_LICENSE_TIME_INVALID");
  }
  if (atMillis < notBeforeMillis || atMillis > notAfterMillis) return deny("KNOWLEDGE_LICENSE_TIME_INVALID");
  return { allowed: true, knowledgeId: state.knowledgeId, revision: state.revision, purpose: consumer.purpose };
}

// src/residency/cross-region-barrier.ts
function deepFreeze4(value) {
  if (value !== null && typeof value === "object") {
    for (const item of Object.values(value)) deepFreeze4(item);
    Object.freeze(value);
  }
  return value;
}
function logIsValid(log) {
  let previousMs = Number.NEGATIVE_INFINITY;
  for (let index = 0; index < log.length; index += 1) {
    const event = log[index];
    if (event.seq !== index + 1) return false;
    const atMs = Date.parse(event.at);
    if (Number.isNaN(atMs) || atMs < previousMs) return false;
    previousMs = atMs;
  }
  return true;
}
function maxSeqOf(log) {
  let max = 0;
  for (const event of log) if (event.seq > max) max = event.seq;
  return max;
}
function latestAuthChange(log) {
  for (let index = log.length - 1; index >= 0; index -= 1) {
    if (log[index].type === "TARGET_AUTH_CHANGED") return log[index];
  }
  return null;
}
function deny2(entry, code, headSeq) {
  return deepFreeze4({
    ok: false,
    code,
    bodyAllowed: false,
    outboundAllowed: false,
    decisionDomain: entry.decisionDomain,
    policyVersion: entry.policyVersion,
    headSeq
  });
}
function decideCrossRegionConsumption(input) {
  const { entry, log, policyVersion, authorityHeadSeq } = input;
  if (!logIsValid(log)) return deny2(entry, "LOG_INVALID", null);
  const headSeq = maxSeqOf(log);
  if (!entry.approved) return deny2(entry, "NOT_APPROVED", headSeq);
  if (!entry.targetJoinedDecisionOrder) return deny2(entry, "PATH_CLOSED", headSeq);
  const latestAuth = latestAuthChange(log);
  if (!entry.targetHoldsRight || latestAuth?.holdsRight === false) {
    return deny2(entry, "TARGET_NO_RIGHT", headSeq);
  }
  if (policyVersion !== entry.policyVersion) return deny2(entry, "POLICY_VERSION_MISMATCH", headSeq);
  if (authorityHeadSeq === null) return deny2(entry, "CHECK_UNAVAILABLE", headSeq);
  if (authorityHeadSeq > headSeq) return deny2(entry, "SYNC_WATERMARK_UNTRUSTED", headSeq);
  if (log.some((event) => event.type === "REVOCATION_COMMITTED")) {
    return deny2(entry, "REVOCATION_COMMITTED_FIRST", headSeq);
  }
  return deepFreeze4({
    ok: true,
    code: "SERVE",
    bodyAllowed: true,
    outboundAllowed: entry.outboundApproved === true,
    decisionDomain: entry.decisionDomain,
    policyVersion: entry.policyVersion,
    headSeq
  });
}

// src/consumption/read-guard.ts
function stateToLifecycle(state) {
  if (state === "ACTIVE") return "ACTIVE";
  if (state === "REVOKED") return "WITHDRAWN";
  return "CANDIDATE";
}
function consumableRecords(input) {
  const allowed = [];
  const denied = [];
  for (const entry of input.records) {
    const barrier = input.barrierOf?.(entry.knowledgeId, entry.revision);
    if (barrier) {
      const verdict = decideCrossRegionConsumption({ ...barrier, at: input.at });
      if (!verdict.ok) {
        denied.push({ knowledgeId: entry.knowledgeId, revision: entry.revision, code: "KNOWLEDGE_CROSS_REGION_DENIED", reason: verdict.code });
        continue;
      }
    }
    const licenses = input.licensesOf(entry.knowledgeId, entry.revision);
    if (licenses.length === 0) {
      allowed.push(entry);
      continue;
    }
    if (input.consumer === void 0) {
      denied.push({ knowledgeId: entry.knowledgeId, revision: entry.revision, code: "KNOWLEDGE_CONSUMER_REQUIRED" });
      continue;
    }
    const lifecycleRow = input.lifecycleOf(entry.knowledgeId, entry.revision);
    const state = {
      knowledgeId: entry.knowledgeId,
      revision: entry.revision,
      lifecycle: lifecycleRow?.lifecycle ?? stateToLifecycle(entry.record.state),
      validationScope: "TOOL_REGRESSION",
      audiencePublished: input.audiencePublishedOf(entry.knowledgeId, entry.revision),
      activation: lifecycleRow?.activation ?? null
    };
    const consumer = {
      ...input.consumer,
      ...input.region !== void 0 ? { region: input.region } : { region: "" },
      projectId: input.projectId
    };
    let firstCode;
    let permitted = false;
    for (const license of licenses) {
      const decision = decideConsumption({ consumer, at: input.at, license, state });
      if (decision.allowed) {
        permitted = true;
        break;
      }
      if (firstCode === void 0) firstCode = decision.code;
    }
    if (permitted) allowed.push(entry);
    else denied.push({ knowledgeId: entry.knowledgeId, revision: entry.revision, code: firstCode ?? "KNOWLEDGE_CONSUMER_REQUIRED" });
  }
  return { allowed, denied };
}

// src/residency/admission-port.ts
function createDefaultAdmissionPort() {
  return () => ({ admitted: false, refusal: "CROSS_REGION_ADMISSION_NOT_CONFIGURED" });
}

// src/service.ts
var TEMPLATE_MAX_ASSET_BYTES = 32e6;
var TEMPLATE_MAX_BASE64_CHARS = 43e6;
function freezeMetadata(value) {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) freezeMetadata(child);
    Object.freeze(value);
  }
  return value;
}
function profileBasisOf(profile) {
  return {
    revision: profile.revision,
    status: profile.status,
    ...profile.pendingRevision !== void 0 ? { pendingRevision: profile.pendingRevision } : {}
  };
}
function minimalExclusions(exclusions) {
  return exclusions.map(({ knowledgeId, revision, reason }) => ({ knowledgeId, revision, reason }));
}
var PROJECTION_LEARNING_SIGNAL = Object.freeze({
  "run.failed": "run.failed",
  "run.succeeded": "run.succeeded",
  "qc.completed": "qc.completed",
  "business.clarified": "business.clarified"
});
function viewerSeesAuthorityDetail(options) {
  return (options.viewerKind ?? "agent") !== "agent";
}
function authorityContextOf(options, profile, projectId) {
  return {
    now: (/* @__PURE__ */ new Date()).toISOString(),
    ...options.jurisdiction !== void 0 ? { jurisdiction: options.jurisdiction } : {},
    ...projectId !== void 0 ? { projectId } : {},
    profile
  };
}
function assertDisclosureOptions(options) {
  if (options.viewerKind !== void 0 && !["operator", "agent", "validator", "service"].includes(options.viewerKind))
    throw new Error("KNOWLEDGE_VIEWER_KIND_INVALID");
  if (options.jurisdiction !== void 0 && (typeof options.jurisdiction !== "string" || !options.jurisdiction.trim()))
    throw new Error("KNOWLEDGE_JURISDICTION_INVALID");
}
var KnowledgeService = class {
  store;
  contributions = /* @__PURE__ */ new Map();
  suites = /* @__PURE__ */ new Map();
  /** KNW-26：套件换版检测——记住每个 pluginId:suiteId 曾注册过的版本（dispose 后仍保留），
   *  仅在同 id 版本变化时把受影响知识置待验证，避免启动期重复注册产生噪声。 */
  suiteVersions = /* @__PURE__ */ new Map();
  /** 动态套件工厂（按 pluginId:validatorId 注册）：只有已安装插件代码可注册，用于让新候选
   *  在提交后自动获得验证覆盖。工厂返回的套件必须绑定该候选的内容摘要，否则只能记为工具回归。 */
  validatorFactories = /* @__PURE__ */ new Map();
  /** KNW-08：套件批准目录与强制准入开关。开启后未经具名独立批准并签版本的套件既不进注册表，
   *  工厂按候选生成的套件也不参与验证（失败关闭）；缺省关闭以兼容既有部署与夹具。 */
  suiteCatalogue = new SuiteCatalogue();
  requireApprovedValidators;
  /** M2-01：已注册的插件知识智能体定义（按插件与版本解析）。 */
  agentRegistry = new KnowledgeAgentRegistry();
  safetyChecker;
  /** 受控 topic 词表（部署批准目录的主题并集）。候选抽象是新的，不可能命中精确摘要白名单；
   *  topics 走词表校验，抽象正文仍由 hygieneChecker 把关。 */
  topicVocabulary;
  /** ADR-0005 D4：学习候选走独立卫生检查（默认平台实现；显式传 null 表示部署未装配 → 候选写入失败关闭）。
   *  种子导入（importSeeds）仍走精确目录 safetyChecker，不受本检查器影响。 */
  hygieneChecker;
  /** L01-C：纠正阈值自动召回是**显式 opt-in** 的部署策略；未配置时纠正只记账，绝不自动撤回。 */
  autoRecallThreshold;
  /** H04-01：组织发布策略与强制模式（未强制时保留旧兼容调用）。 */
  releasePolicy;
  enforceReleasePolicy;
  /** KNW-05：学习预算容量（成功轮个案上限 = floor(容量 × 20%)）；缺省 100。 */
  learningBudgetTotalCases;
  /** TRN-04：EDC 适配器注册表（缺省即 KNW-02 九族）；族归一与按族收窄都经此。 */
  edcAdapters;
  constructor(path, options = {}) {
    this.store = new KnowledgeStore(path);
    this.requireApprovedValidators = options.requireApprovedValidators === true;
    if (options.auditAnchorSink) this.store.setExternalAuditAnchorSink(options.auditAnchorSink);
    this.safetyChecker = options.safetyChecker;
    this.topicVocabulary = options.topicVocabulary;
    this.releasePolicy = options.releasePolicy;
    this.enforceReleasePolicy = options.enforceReleasePolicy === true;
    const learningBudgetTotalCases = options.learningBudgetTotalCases ?? 100;
    if (!Number.isSafeInteger(learningBudgetTotalCases) || learningBudgetTotalCases < 1)
      throw new Error("LEARNING_BUDGET_INVALID");
    this.learningBudgetTotalCases = learningBudgetTotalCases;
    this.edcAdapters = options.edcAdapters ?? createEdcAdapterRegistry();
    this.hygieneChecker = options.hygieneChecker === void 0 ? createSensitiveContentHygieneChecker() : options.hygieneChecker;
    const autoRecall = options.feedbackPolicy?.autoRecall;
    if (autoRecall !== void 0) {
      const threshold = autoRecall.correctionsThreshold;
      if (!Number.isSafeInteger(threshold) || threshold < 2 || threshold > 64)
        throw new Error("KNOWLEDGE_FEEDBACK_POLICY_INVALID");
      this.autoRecallThreshold = threshold;
    }
  }
  /** TRN-04：按族取 EDC 适配器；族名先经注册表归一，未知族抛 EDC_FAMILY_UNKNOWN。 */
  edcAdapterFor(familyId) {
    return this.edcAdapters.adapterFor(familyId);
  }
  /** TRN-04：按项目档案（优先）或调用方上下文收窄知识；两者都解析不出族时原样返回，本次不做 EDC 收窄。 */
  narrowKnowledgeForProject(records, profile, context) {
    const project = resolveNarrowingContext(profile, context);
    if (project === null) return records;
    const adapter = this.edcAdapters.adapterForProfile(profile, context);
    if (adapter === null) return records;
    return adapter.narrow(records, project).kept;
  }
  /** Only restricted, independently checked abstractions may enter experience storage.
   * The checker is trusted installed code, never a request/model-supplied approval.
   * ADR-0005 D3/D4：学习候选必须带 PENDING 来源个案（sourceCaseId），经平台卫生检查器放行后
   * 止于 CANDIDATE，并把个案推进到 PROPOSED（回写提案人/修订）；种子导入不受本方法影响。 */
  captureSafeAbstract(context, input, proposedBy) {
    const invalid = { status: "NO_OUTPUT", code: "KNOWLEDGE_SAFE_SHAPE_INVALID" };
    let parsed;
    try {
      if (!context || Object.keys(context).some((key2) => !["pluginId", "orgId", "region", "projectId"].includes(key2))) return invalid;
      validateContext(context);
      parsed = parseSafeCapture(input);
    } catch (error) {
      if (error instanceof Error && error.message === KNOWLEDGE_CARD_META_INVALID) throw error;
      return invalid;
    }
    if (!parsed) return invalid;
    this.ensureLearningEnabled(context);
    if (!parsed.sourceCaseId) throw new Error("KNOWLEDGE_SOURCE_CASE_REQUIRED");
    if (!context.projectId) throw new Error("KNOWLEDGE_EVENT_CONTEXT_REQUIRED");
    const source = learningCaseVisible(this.store, context, parsed.sourceCaseId);
    const actor = proposedBy ?? "tool:platform_knowledge_capture_safe";
    identifier(actor);
    const a = parsed.abstraction;
    const fingerprint = digest(a);
    const key = "safe-capture:" + digest({ pluginId: context.pluginId, orgId: context.orgId ?? "", region: context.region ?? "", key: parsed.idempotencyKey });
    if (source.status !== "PENDING") {
      const existing = this.store.optionalSnapshot(key);
      if (existing && existing.fingerprint === fingerprint) {
        return { status: "DELIVERED", knowledgeId: existing.knowledgeId, revision: existing.revision, duplicate: true };
      }
      throw new Error("LEARNING_CASE_ALREADY_PROPOSED");
    }
    if (!this.hygieneChecker) return { status: "UNAVAILABLE", code: "KNOWLEDGE_SAFETY_UNAVAILABLE" };
    const knowledgeId = randomUUID10();
    let hygiene;
    try {
      hygiene = this.hygieneChecker({ knowledgeId, text: abstractionText(a), scope: "plugin" });
      if (hygiene instanceof Promise) {
        void hygiene.catch(() => void 0);
        return { status: "UNAVAILABLE", code: "KNOWLEDGE_SAFETY_UNAVAILABLE" };
      }
    } catch {
      return { status: "UNAVAILABLE", code: "KNOWLEDGE_SAFETY_UNAVAILABLE" };
    }
    if (hygiene.decision === "REJECT") {
      return { status: "NO_OUTPUT", code: "HYGIENE_REJECTED", ...Object.keys(hygiene.hits).length ? { hits: hygiene.hits } : {} };
    }
    if (hygiene.decision !== "ALLOW") return { status: "UNAVAILABLE", code: "KNOWLEDGE_SAFETY_UNAVAILABLE" };
    let topics = [];
    if (parsed.topics?.length) {
      if (this.topicVocabulary && this.topicVocabulary.size > 0) {
        if (parsed.topics.some((topic) => !this.topicVocabulary.has(topic)))
          return { status: "NO_OUTPUT", code: "KNOWLEDGE_SAFETY_REJECTED" };
      } else {
        const decision = checkSafeAbstraction(a, this.safetyChecker, parsed.topics);
        if (decision !== "ALLOW") return { status: "NO_OUTPUT", code: "KNOWLEDGE_SAFETY_REJECTED" };
      }
      topics = parsed.topics;
    }
    try {
      return this.store.transaction(() => {
        const existing = this.store.optionalSnapshot(key);
        if (existing) {
          if (existing.fingerprint !== fingerprint) return invalid;
          return { status: "DELIVERED", knowledgeId: existing.knowledgeId, revision: existing.revision, duplicate: true };
        }
        const current = this.store.learningCaseGet(source.caseId);
        if (!current || current.status !== "PENDING") throw new Error("LEARNING_CASE_ALREADY_PROPOSED");
        const body = this.safeDraft(context, knowledgeId, a, topics, parsed.cardMeta, parsed.title);
        this.assertCardConflictTargets(body);
        const record = this.store.insert(body, 0);
        this.store.saveSnapshot(key, { fingerprint, knowledgeId: record.knowledgeId, revision: record.revision });
        this.store.learningCaseUpdateStatus(source.caseId, "PROPOSED", {
          knowledgeId: record.knowledgeId,
          revision: record.revision,
          proposedAt: (/* @__PURE__ */ new Date()).toISOString(),
          proposedBy: actor,
          sourceCaseId: source.caseId,
          ...a.syntheticCases.length ? { syntheticCases: a.syntheticCases.map((item) => ({ ...item })) } : {},
          hygiene: { ...hygiene.hits }
        });
        const approvedValidators = this.autoValidatorIds(context.pluginId);
        enqueueValidationTask(this.store, {
          context,
          record,
          validatorId: approvedValidators[0] ?? "",
          approvedValidatorIds: approvedValidators
        });
        return { status: "DELIVERED", knowledgeId: record.knowledgeId, revision: record.revision, duplicate: false };
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      if (message === "LEARNING_CASE_ALREADY_PROPOSED" || message === "LEARNING_CASE_NOT_FOUND") throw error;
      return { status: "RETRY", code: "KNOWLEDGE_CAPTURE_RETRY" };
    }
  }
  safeDraft(context, knowledgeId, a, topics = [], cardMeta, title) {
    const { pluginId, orgId, region } = context;
    const edcTags = edcTagsFromBinding(context);
    return normalizeDraft({
      knowledgeId,
      scope: "plugin",
      pluginId,
      ...orgId !== void 0 ? { orgId } : {},
      ...region !== void 0 ? { region } : {},
      kind: edcTags.kind ?? "technical_method",
      title: title ?? `Safe abstraction ${a.version}`,
      problemSignal: a.applicability.join("\n"),
      cause: "Checked reusable abstraction; not a source incident record.",
      method: a.method,
      scenarios: [],
      edc: edcTags.edc,
      topics: [...topics],
      // appliesTo（`edc:<族>` / `page:<页>`）作为适用前提落库：正文/检索口径不变，只是可读的适用面声明。
      preconditions: [.../* @__PURE__ */ new Set([...a.applicability, ...edcTags.appliesTo])],
      notApplicable: a.limitations,
      counterexamples: a.syntheticCases.map((c) => JSON.stringify(c)),
      // Source category only: never copy incident identifiers or source fragments.
      // Independent content-bound validation is still required for activation.
      sources: ["safe-abstraction/synthetic-cases"],
      claims: [a.validationStrategy],
      // KT-1：卡元数据随草稿落盘（封闭键已在 parseCardMeta/normalizeDraft 校验）；null = 非卡，不写入。
      ...cardMeta ? { cardMeta } : {}
    });
  }
  /** KT-1/D-GAP2：卡声明的冲突目标必须真实存在且对卡的 scope 可达，否则拒绝写入。
   *  可达性：shared 只引用 shared；plugin 引用 shared 或同插件 plugin；project 只引用 shared 或同项目记录；
   *  租户/区域必须一致（借道 store 的 latest 修订与既有 visible() 语义，不让卡声明成为越权读取通道）。 */
  assertCardConflictTargets(card) {
    const meta = card.cardMeta;
    if (!meta) return;
    for (const ref of meta.conflictsWith) {
      if (ref.knowledgeId === card.knowledgeId) throw new Error("KNOWLEDGE_CARD_CONFLICT_TARGET_INVALID");
      const target = this.store.get(ref.knowledgeId);
      if (!target || !this.cardTargetReachable(card, target)) throw new Error("KNOWLEDGE_CARD_CONFLICT_TARGET_INVALID");
    }
  }
  cardTargetReachable(card, target) {
    if (target.orgId !== void 0 && target.orgId !== card.orgId) return false;
    if (target.region !== void 0 && target.region !== card.region) return false;
    if (card.scope === "shared") return target.scope === "shared";
    if (card.scope === "plugin")
      return target.scope === "shared" || target.scope === "plugin" && target.pluginId === card.pluginId;
    return target.scope === "shared" || target.scope === "project" && target.projectId === card.projectId && target.pluginId === card.pluginId;
  }
  get agents() {
    return this.agentRegistry;
  }
  /** 由插件 bundle 在装配时注册自己的 manifest；卸载时只撤销本次注册的版本。 */
  registerAgentManifest(value) {
    const result = this.agentRegistry.register(value);
    return () => {
      if (result.status === "REGISTERED") this.agentRegistry.unregister(result.pluginId, result.version);
    };
  }
  close() {
    this.store.close();
  }
  /** 库文件路径（快照公式与只读绑定口共用；HTTP /snapshot/resolve 用它读库）。 */
  get storePath() {
    return this.store.path;
  }
  registerContribution(value) {
    identifier(value.pluginId);
    if (this.contributions.has(value.pluginId)) throw new Error("KNOWLEDGE_PLUGIN_ALREADY_REGISTERED");
    const contribution = structuredClone(value);
    for (const [key, values] of Object.entries(contribution.scenarioAliases)) {
      identifier(key);
      if (!Array.isArray(values)) throw new Error("KNOWLEDGE_ALIAS_INVALID");
      values.forEach(identifier);
    }
    this.contributions.set(value.pluginId, contribution);
    return () => {
      if (this.contributions.get(value.pluginId) === contribution) this.contributions.delete(value.pluginId);
    };
  }
  /** Only installed plugin code supplies executable validation. Never accept a validator from capture JSON.
   *  KNW-08：配置 requireApprovedValidators 后，套件必须已按同一登记摘要入批准目录，否则拒绝登记。 */
  registerValidator(pluginId, suite) {
    identifier(pluginId);
    identifier(suite.id);
    identifier(suite.version);
    if (this.requireApprovedValidators) this.suiteCatalogue.assertRegistered(pluginId, suite);
    const key = `${pluginId}:${suite.id}`;
    if (this.suites.has(key)) throw new Error("KNOWLEDGE_VALIDATOR_ALREADY_REGISTERED");
    const cases = structuredClone(suite.cases), knowledgeIds = [...suite.knowledgeIds];
    if (!knowledgeIds.length) throw new Error("KNOWLEDGE_VALIDATOR_TARGET_REQUIRED");
    knowledgeIds.forEach(identifier);
    if (!cases.length || new Set(cases.map((c) => c.id)).size !== cases.length || cases.some((c) => !["positive", "negative", "boundary"].includes(c.group)))
      throw new Error("KNOWLEDGE_CASES_INVALID");
    for (const c of cases) {
      identifier(c.id);
      canonical(c.input);
      canonical(c.expected);
    }
    const coverage = (suite.coverage ?? []).map((entry) => {
      identifier(entry.knowledgeId);
      if (!knowledgeIds.includes(entry.knowledgeId)) throw new Error("KNOWLEDGE_COVERAGE_TARGET_MISMATCH");
      if (typeof entry.candidateDigest !== "string" || !/^[a-f0-9]{64}$/.test(entry.candidateDigest))
        throw new Error("KNOWLEDGE_COVERAGE_DIGEST_INVALID");
      const claims = [...new Set(entry.claims.map((claim) => typeof claim === "string" ? claim.trim() : claim))];
      if (claims.some((claim) => typeof claim !== "string" || !claim.trim() || claim.length > 512))
        throw new Error("KNOWLEDGE_COVERAGE_INVALID");
      const suiteCaseIds = new Set(suite.cases.map((c) => c.id));
      const evidence = (entry.evidence ?? []).map((item) => {
        identifier(item.suiteId);
        if (typeof item.suiteVersion !== "string" || !item.suiteVersion.trim() || item.suiteVersion.length > 64)
          throw new Error("KNOWLEDGE_CLAIM_EVIDENCE_INVALID");
        if (!Array.isArray(item.caseIds) || !item.caseIds.length || item.caseIds.length > 128 || item.caseIds.some((caseId) => typeof caseId !== "string" || !suiteCaseIds.has(caseId)))
          throw new Error("KNOWLEDGE_CLAIM_EVIDENCE_CASE_INVALID");
        return Object.freeze({ suiteId: item.suiteId, suiteVersion: item.suiteVersion, caseIds: Object.freeze([...new Set(item.caseIds)]) });
      });
      if (new Set(evidence.map((item) => item.suiteId)).size !== evidence.length)
        throw new Error("KNOWLEDGE_CLAIM_EVIDENCE_DUPLICATE");
      const claimChecks = (entry.claimChecks ?? []).map((check) => {
        if (typeof check.claimId !== "string" || !check.claimId.trim() || check.claimId.length > 160)
          throw new Error("KNOWLEDGE_CLAIM_CHECK_INVALID");
        if (typeof check.claim !== "string" || !check.claim.trim() || check.claim.length > 512)
          throw new Error("KNOWLEDGE_CLAIM_CHECK_INVALID");
        if (!claims.includes(check.claim)) throw new Error("KNOWLEDGE_CLAIM_CHECK_NOT_A_CLAIM");
        if (typeof check.checkType !== "string" || !check.checkType.trim() || check.checkType.length > 64)
          throw new Error("KNOWLEDGE_CLAIM_CHECK_INVALID");
        if (check.checkArgs !== void 0) canonical(check.checkArgs);
        if (!Array.isArray(check.caseIds) || !check.caseIds.length || check.caseIds.some((caseId) => typeof caseId !== "string" || !suiteCaseIds.has(caseId)))
          throw new Error("KNOWLEDGE_CLAIM_CHECK_CASE_INVALID");
        return Object.freeze({
          claimId: check.claimId,
          claim: check.claim,
          checkType: check.checkType,
          ...check.checkArgs !== void 0 ? { checkArgs: Object.freeze({ ...check.checkArgs }) } : {},
          caseIds: Object.freeze([...new Set(check.caseIds)])
        });
      });
      if (new Set(claimChecks.map((check) => check.claimId)).size !== claimChecks.length)
        throw new Error("KNOWLEDGE_CLAIM_CHECK_DUPLICATE");
      if (new Set(claimChecks.map((check) => check.claim)).size !== claimChecks.length)
        throw new Error("KNOWLEDGE_CLAIM_CHECK_DUPLICATE");
      return Object.freeze({
        knowledgeId: entry.knowledgeId,
        candidateDigest: entry.candidateDigest,
        claims: Object.freeze(claims),
        evidence: Object.freeze(evidence),
        claimChecks: Object.freeze(claimChecks)
      });
    });
    if (new Set(coverage.map((entry) => entry.knowledgeId)).size !== coverage.length)
      throw new Error("KNOWLEDGE_COVERAGE_DUPLICATE");
    const registered = freezeMetadata({ ...suite, knowledgeIds, cases, coverage });
    this.suites.set(key, registered);
    const priorVersion = this.suiteVersions.get(key);
    this.suiteVersions.set(key, suite.version);
    if (priorVersion !== void 0 && priorVersion !== suite.version) {
      for (const knowledgeId of knowledgeIds) {
        const target = this.store.get(knowledgeId);
        if (target) this.store.recordChangeImpact({
          knowledgeId,
          revision: target.revision,
          changeKind: "SUITE_CHANGED",
          actor: "system:suite-registry"
        });
      }
    }
    return () => {
      if (this.suites.get(key) === registered) this.suites.delete(key);
    };
  }
  /** KNW-26：权利/权威到期是变更事件——评估路径首次发现过期即落影响索引；同一 knowledge+revision
   *  由影响索引幂等键去重，重复检索不产生噪声。 */
  recordRightsExpiredImpact(record) {
    const expiresAt = record.authority?.expiresAt;
    if (expiresAt === void 0 || expiresAt >= (/* @__PURE__ */ new Date()).toISOString().slice(0, 10)) return;
    this.store.recordChangeImpact({
      knowledgeId: record.knowledgeId,
      revision: record.revision,
      changeKind: "RIGHTS_EXPIRED",
      actor: "system:authority-evaluation"
    });
  }
  /** KNW-26：路由变更（控制面 MODEL_ROUTE_CHANGED）的知识侧 API——按调用方给出的受影响知识逐条
   *  落影响索引并复用重评队列；routeId 只做留痕，不影响判定。控制面调用点不在本包，本次只提供入口。 */
  recordRouteChangeImpact(routeId, scope) {
    identifier(routeId);
    if (!Array.isArray(scope.knowledgeIds) || scope.knowledgeIds.length === 0 || scope.knowledgeIds.length > 1e3)
      throw new Error("KNOWLEDGE_ROUTE_SCOPE_INVALID");
    if (scope.projectId !== void 0) identifier(scope.projectId);
    if (scope.actor !== void 0) identifier(scope.actor);
    const knowledgeIds = [...new Set(scope.knowledgeIds)];
    knowledgeIds.forEach(identifier);
    let recorded = 0;
    for (const knowledgeId of knowledgeIds) {
      const target = this.store.get(knowledgeId);
      if (!target || scope.projectId !== void 0 && target.projectId !== scope.projectId) continue;
      if (this.store.recordChangeImpact({
        knowledgeId,
        revision: target.revision,
        changeKind: "ROUTE_CHANGED",
        actor: scope.actor ?? `system:model-route:${routeId}`
      })) recorded += 1;
    }
    return { routeId, recorded };
  }
  /** KNW-26：文控源↔知识记录链接（导入/发布路径调用）——登记该知识修订引用哪个来源修订；
   *  来源换版时 registry.registerSource 据此反查并落 SOURCE_CHANGED 影响。控制面接线点不在本包，
   *  本次只提供公开入口。目标 knowledge@revision 必须已存在，避免映射指向不存在的修订。 */
  linkKnowledgeToSource(knowledgeId, revision, sourceId, sourceRevision) {
    identifier(knowledgeId);
    identifier(sourceId);
    if (!Number.isInteger(revision) || revision < 1) throw new Error("KNOWLEDGE_SOURCE_LINK_INVALID");
    if (!Number.isInteger(sourceRevision) || sourceRevision < 1) throw new Error("KNOWLEDGE_SOURCE_LINK_INVALID");
    if (!this.store.get(knowledgeId, revision)) throw new Error("KNOWLEDGE_SOURCE_LINK_TARGET_UNKNOWN");
    this.store.linkKnowledgeSource({ knowledgeId, revision, sourceId, sourceRevision });
  }
  /** KNW-26：文控源登记入口——首次登记只落来源行；显式修订且来源已有历史修订时，
   *  经 SourceChangeImpactSink 对引用该来源的知识逐条落 SOURCE_CHANGED 影响。
   *  登记委托给 store 自身的连接（SQLite 用库连接、PG 用 PG 连接），不另开第二个连接。 */
  registerKnowledgeSource(input) {
    identifier(input.actor);
    if (input.source === null || typeof input.source !== "object" || Array.isArray(input.source))
      throw new Error("KNOWLEDGE_SOURCE_INPUT_INVALID");
    const store = this.store;
    if (typeof store.registerSource !== "function") throw new Error("KNOWLEDGE_SOURCE_STORE_UNSUPPORTED");
    const impact = {
      knowledgeLinkedToSource: (sourceId) => this.store.knowledgeLinkedToSource(sourceId),
      recordChangeImpact: (entry) => this.store.recordChangeImpact(entry)
    };
    return store.registerSource(input.source, input.actor, impact);
  }
  /** 动态验证套件工厂：候选提交后才存在，所以套件必须按候选运行时构造。
   *  只有已安装插件代码能注册；工厂输出在解析时按最小不变量复核（id 对应、目标包含、三组用例齐全），
   *  更严格的摘要/覆盖校验仍由 V-01/V-02 执行。 */
  registerValidatorFactory(pluginId, validatorId, factory) {
    identifier(pluginId);
    identifier(validatorId);
    const key = `${pluginId}:${validatorId}`;
    if (this.validatorFactories.has(key)) throw new Error("KNOWLEDGE_VALIDATOR_ALREADY_REGISTERED");
    this.validatorFactories.set(key, factory);
    return () => {
      if (this.validatorFactories.get(key) === factory) this.validatorFactories.delete(key);
    };
  }
  /** 插件可自动验证的验证器 id（已安装工厂优先）。空数组表示该插件没有自动验证覆盖。 */
  validatorIds(pluginId) {
    identifier(pluginId);
    const ids = /* @__PURE__ */ new Set();
    for (const key of this.validatorFactories.keys()) {
      if (key.startsWith(`${pluginId}:`)) ids.add(key.slice(pluginId.length + 1));
    }
    for (const key of this.suites.keys()) {
      if (key.startsWith(`${pluginId}:`)) ids.add(key.slice(pluginId.length + 1));
    }
    return [...ids].sort();
  }
  /** 仅为**动态候选**入队选择验证器：只认已安装工厂。静态套件绑定的是已知知识 id，
   *  对新捕获的候选天然不覆盖——把它们排进任务只会产生必然失败的 DEAD 噪音。 */
  autoValidatorIds(pluginId) {
    const ids = [];
    for (const key of this.validatorFactories.keys()) {
      if (key.startsWith(`${pluginId}:`)) ids.push(key.slice(pluginId.length + 1));
    }
    return ids.sort();
  }
  resolveSuite(pluginId, validatorId, record) {
    const factory = this.validatorFactories.get(`${pluginId}:${validatorId}`);
    if (!factory) return void 0;
    let suite;
    try {
      suite = factory(record);
    } catch {
      return void 0;
    }
    if (!suite || suite.id !== validatorId) return void 0;
    if (!suite.knowledgeIds.includes(record.knowledgeId)) return void 0;
    if (!["positive", "negative", "boundary"].every((group) => suite.cases.some((testCase) => testCase.group === group))) return void 0;
    if (this.requireApprovedValidators && !this.suiteCatalogue.isRegistered(pluginId, suite)) return void 0;
    return suite;
  }
  /** KNW-08：具名独立批准一套已安装套件并写入批准目录。批准人必须与作者不同；登记摘要由服务
   *  自己按 validatorDigest 复算，调用方不能自报摘要。 */
  admitValidationSuite(pluginId, suite, input) {
    identifier(pluginId);
    identifier(suite.id);
    identifier(suite.version);
    const record = approveSuiteVersion({
      pluginId,
      suiteId: suite.id,
      version: suite.version,
      validatorDigest: validatorDigest(suite),
      authorId: input.authorId,
      approverId: input.approverId,
      approvedAt: input.approvedAt ?? (/* @__PURE__ */ new Date()).toISOString()
    });
    this.suiteCatalogue.admit(record);
    return record;
  }
  /** KNW-08：把「起草 → 具名独立批准」的结论接到批准目录。起草口径的批准与套件摘要先由
   *  admitToCatalogue 逐项复核，再绑定安装套件的登记摘要；两者 id/版本不符即拒。 */
  admitDraftedSuite(pluginId, drafted, installed, admittedAt) {
    identifier(pluginId);
    const admission = admitToCatalogue(drafted, admittedAt);
    if (admission.suiteId !== installed.id || admission.version !== installed.version) {
      throw new Error("KNOWLEDGE_SUITE_APPROVAL_INVALID:installed-mismatch");
    }
    const base = {
      pluginId,
      suiteId: installed.id,
      version: installed.version,
      validatorDigest: validatorDigest(installed),
      approverId: admission.approverId,
      approvedAt: admission.approvedAt
    };
    const record = { ...base, signature: suiteAdmissionSignatureOf(base) };
    this.suiteCatalogue.admit(record);
    return record;
  }
  /** KNW-08 读口：当前批准目录条目（按插件:套件@版本排序）。 */
  approvedValidationSuites() {
    return this.suiteCatalogue.list();
  }
  visible(context, record) {
    if (record.orgId !== void 0 && record.orgId !== context.orgId) return false;
    if (record.region !== void 0 && record.region !== context.region) return false;
    return record.scope === "shared" || record.pluginId === context.pluginId && (record.scope === "plugin" || record.projectId === context.projectId);
  }
  get(context, id, revision) {
    validateContext(context);
    identifier(id);
    if (revision !== void 0 && (!Number.isSafeInteger(revision) || revision < 1))
      throw new Error("KNOWLEDGE_REVISION_INVALID");
    const record = this.store.get(id, revision, { orgId: context.orgId, region: context.region });
    if (!record || !this.visible(context, record)) throw new Error("KNOWLEDGE_NOT_FOUND");
    return record;
  }
  rejectLegacyExperienceWrite() {
    throw new Error("KNOWLEDGE_SAFE_ABSTRACT_REQUIRED");
  }
  /** FAL-10：登记区域可信撤回水位（operator/service 治理动作）。只升不降；
   *  区域有撤回台账而水位缺失或落后时，相关读取一律关闭。 */
  recordRevocationWatermark(principal, input) {
    if (principal.kind !== "operator" && principal.kind !== "service") {
      throw new Error("KNOWLEDGE_VALIDATION_FORBIDDEN");
    }
    if (typeof input?.orgId !== "string" || !input.orgId.trim()) throw new Error("KNOWLEDGE_WATERMARK_INVALID");
    if (typeof input?.region !== "string" || !input.region.trim()) throw new Error("KNOWLEDGE_WATERMARK_INVALID");
    if (!Number.isSafeInteger(input.watermark) || input.watermark < 0) throw new Error("KNOWLEDGE_WATERMARK_INVALID");
    if (principal.orgId !== void 0 && principal.orgId !== input.orgId) throw new Error("KNOWLEDGE_SCOPE_ESCALATION");
    if (principal.region !== void 0 && principal.region !== input.region) throw new Error("KNOWLEDGE_SCOPE_ESCALATION");
    const recorded = this.store.regionWatermarkRecord(input.orgId, input.region, input.watermark, (/* @__PURE__ */ new Date()).toISOString());
    return { orgId: input.orgId, region: input.region, ...recorded };
  }
  /** FAL-10：读侧守卫——区域撤回台账存在而可信水位缺失/落后即关闭读取（fail-closed）。 */
  assertRegionWatermarkOpen(context) {
    const verdict = regionWatermarkVerdict(
      this.store.regionRevocationState(context.orgId ?? "", context.region ?? "")
    );
    if (verdict.status === "CLOSED") throw new Error(REGION_WATERMARK_UNTRUSTED);
  }
  /** KNW-24：可读版本（译文/可读摘要）判定——可读文本的来源修订或摘要版本对不上时，
   *  该可读版本生成的结论必须停止（回获准原文定位或等人确认）。不存在/无权仍按不存在掩蔽。 */
  readableFreshness(context, id, revision) {
    const record = this.get(context, id, revision);
    return { knowledgeId: record.knowledgeId, revision: record.revision, readable: translationFreshness(record) };
  }
  capture(context, value, expectedRevision = 0) {
    this.ensureLearningEnabled(context);
    const seed2 = parseSafeSeed(value);
    if (!seed2) throw new Error("KNOWLEDGE_SAFE_ABSTRACT_REQUIRED");
    if (Object.keys(context).some((key) => !["pluginId", "orgId", "region", "edc", "appliesTo", "edcFamilies"].includes(key)))
      throw new Error("KNOWLEDGE_SAFE_SHAPE_INVALID");
    validateContext(context);
    const decision = checkSafeAbstraction(seed2.abstraction, this.safetyChecker, seed2.topics);
    if (decision === "UNAVAILABLE") throw new Error("KNOWLEDGE_SAFETY_UNAVAILABLE");
    if (decision !== "ALLOW") throw new Error("KNOWLEDGE_SAFETY_REJECTED");
    const body = this.safeDraft(context, seed2.knowledgeId, seed2.abstraction, seed2.topics, seed2.cardMeta);
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) throw new Error("KNOWLEDGE_REVISION_INVALID");
    if (body.orgId === void 0 && context.orgId !== void 0) body.orgId = context.orgId;
    else if (body.orgId !== void 0 && body.orgId !== context.orgId) throw new Error("KNOWLEDGE_CONTEXT_MISMATCH");
    if (body.region === void 0 && context.region !== void 0) body.region = context.region;
    else if (body.region !== void 0 && body.region !== context.region) throw new Error("KNOWLEDGE_CONTEXT_MISMATCH");
    if (!this.visible(context, { ...body, revision: 0, contentDigest: "", state: "CANDIDATE", createdAt: "" }))
      throw new Error("KNOWLEDGE_CONTEXT_MISMATCH");
    return this.store.transaction(() => {
      this.assertCardConflictTargets(body);
      return this.store.insert(body, expectedRevision);
    });
  }
  /** KA12：从可信运行事件自动提炼候选。事件由平台/Worker 提供，模型只可补充方法语义；
   *  runId 与摘要不可由模型自报为“已验证”。候选仍为 CANDIDATE，激活仍走 claims/coverage。 */
  captureFromRunEvent(context, event, draft) {
    if (!context.orgId || !context.projectId) throw new Error("KNOWLEDGE_EVENT_CONTEXT_REQUIRED");
    return this.capture(context, {
      ...draft,
      eventRef: {
        kind: event.kind,
        runId: event.runId,
        ...event.inputDigest !== void 0 ? { inputDigest: event.inputDigest } : {},
        ...event.artifactDigest !== void 0 ? { artifactDigest: event.artifactDigest } : {},
        at: (/* @__PURE__ */ new Date()).toISOString()
      }
    });
  }
  /** 运行事件投影（M2-02 / ADR-0005 D2）：同一 (eventId, contributor, projectionVersion) 只产生一个结局。
   *  重复投递返回原结局；无证据时显式记录待处理/无法提炼；失败只记台账，不改写业务 Run 状态。
   *  L-B 收窄：投影只接受无 draft 的个案结局（draft 路径保持关闭）；PENDING_ANALYSIS 同时打开
   *  学习个案（幂等键自带），个案永远不是知识——不进修订表、不进索引、不进快照。 */
  captureFromProjection(context, input) {
    this.ensureLearningEnabled(context);
    validateContext(context);
    identifier(input.event.eventId);
    identifier(input.event.contributor);
    identifier(input.event.projectionVersion);
    identifier(input.event.runId);
    if (input.draft) throw new Error("KNOWLEDGE_SAFE_ABSTRACT_REQUIRED");
    if (!context.projectId) throw new Error("KNOWLEDGE_EVENT_CONTEXT_REQUIRED");
    const projectionKey = digest({
      eventId: input.event.eventId,
      contributor: input.event.contributor,
      projectionVersion: input.event.projectionVersion
    });
    const existing = this.store.projection(projectionKey);
    if (existing) {
      return {
        projectionKey,
        outcome: existing.outcome,
        duplicate: true,
        ...existing.knowledgeId !== void 0 ? { knowledgeId: existing.knowledgeId } : {}
      };
    }
    const createdAt = (/* @__PURE__ */ new Date()).toISOString();
    const record = (outcome2, detail, knowledgeId) => this.store.recordProjection({
      projectionKey,
      pluginId: context.pluginId,
      eventId: input.event.eventId,
      contributor: input.event.contributor,
      projectionVersion: input.event.projectionVersion,
      outcome: outcome2,
      ...knowledgeId !== void 0 ? { knowledgeId } : {},
      detail,
      createdAt
    });
    const outcome = input.disposition ?? "NO_REUSABLE_CONCLUSION";
    record(outcome, { reason: "NO_DRAFT_SUPPLIED", runId: input.event.runId });
    if (input.disposition === "PENDING_ANALYSIS") {
      const signalKind = PROJECTION_LEARNING_SIGNAL[input.event.kind];
      if (signalKind) {
        const adoption = input.adoption ?? this.triageAdoption(input.event.caseId ?? input.event.sourceCaseId);
        if (adoption) {
          const gate = adoptionGate(adoption);
          if (gate !== null) return { projectionKey, outcome, duplicate: false, reason: gate };
        }
        dispatchLearningSignal({
          kind: signalKind,
          payload: {
            eventId: input.event.eventId,
            contributor: input.event.contributor,
            projectionVersion: input.event.projectionVersion,
            runId: input.event.runId,
            ...input.event.inputDigest !== void 0 ? { inputDigest: input.event.inputDigest } : {}
          },
          context,
          port: knowledgeStoreLearningCasePort(this.store),
          ...signalKind === "run.succeeded" ? { budget: this.learningBudgetGate(context) } : {}
        });
      } else {
        learningCaseOpen(this.store, context, {
          sourceEvent: {
            eventId: input.event.eventId,
            contributor: input.event.contributor,
            projectionVersion: input.event.projectionVersion,
            kind: input.event.kind,
            runId: input.event.runId,
            ...input.event.inputDigest !== void 0 ? { inputDigest: input.event.inputDigest } : {}
          },
          hypothesisKey: "PENDING_ANALYSIS"
        });
      }
    }
    return { projectionKey, outcome, duplicate: false };
  }
  /** KNW-30：登记分诊决定——先过闸门（个案/授权/独立/计划），过则 UPSERT 持久化。
   *  拒绝时抛 KNOWLEDGE_TRIAGE_REJECTED:<门码>，不落库；adoption 只收采用四项前提，
   *  个案与类别取自决定本身，避免两处口径漂移。 */
  recordTriageDecision(input) {
    const gate = validateTriageDecision({
      decision: input.decision,
      authorizedSubjects: input.authorizedSubjects,
      approvedPlanIds: input.approvedPlanIds
    });
    if (gate !== null) throw new Error(`KNOWLEDGE_TRIAGE_REJECTED:${gate}`);
    const record = {
      caseId: input.decision.caseId,
      category: input.decision.category,
      decidedBy: { subject: input.decision.decidedBy.subject, independent: input.decision.decidedBy.independent === true },
      planId: input.decision.planId,
      reasons: Array.isArray(input.decision.reasons) ? [...input.decision.reasons] : [],
      deprojected: input.adoption?.deprojected === true,
      deduplicated: input.adoption?.deduplicated === true,
      independentlyVerified: input.adoption?.independentlyVerified === true,
      audiencePublished: input.adoption?.audiencePublished === true,
      at: input.decision.at,
      createdAt: (/* @__PURE__ */ new Date()).toISOString()
    };
    this.store.triageDecisionUpsert(record);
    return record;
  }
  /** KNW-19：通用 taxonomy 登记（operator/service 治理动作；actor 取连接身份）。 */
  registerTaxonomyTerm(principal, term) {
    if (!["operator", "service"].includes(principal.kind ?? "")) throw new Error("KNOWLEDGE_TAXONOMY_NOT_ALLOWED");
    this.store.registerTaxonomyTerm(term, principal.actorId);
    const [view] = this.store.listTaxonomyTerms({ taxonomyVersion: term.taxonomyVersion, namespace: term.namespace }).filter((row) => row.termId === term.termId);
    if (!view) throw new Error("KNOWLEDGE_TAXONOMY_TERM_MISSING");
    return view;
  }
  /** KNW-19：按版本/命名空间读取术语（检索与装配按命名空间过滤的读口）。 */
  listTaxonomyTerms(principal, query) {
    void principal;
    return this.store.listTaxonomyTerms(query);
  }
  /** KNW-19：按别名解析规范 term_id（命名空间参与消歧）。 */
  resolveTaxonomyTerm(principal, query) {
    void principal;
    return this.store.resolveTaxonomyTerm(query);
  }
  /** PRJ-05：项目档案人工更正——operator 治理动作；actor 取连接身份，留痕与学习信号由更正事务写入。 */
  correctProjectProfile(principal, input) {
    if (principal.kind !== "operator") throw new Error("KNOWLEDGE_PROFILE_CORRECTION_NOT_ALLOWED");
    return this.store.applyProfileCorrection({ ...input, actor: principal.actorId });
  }
  /** KNW-30：按事件个案读持久化分诊记录并重建采用资格；无个案或未登记时 undefined。 */
  triageAdoption(caseId) {
    if (!caseId) return void 0;
    const record = this.store.triageDecisionGet(caseId);
    if (!record) return void 0;
    return {
      caseId: record.caseId,
      category: record.category,
      deprojected: record.deprojected,
      deduplicated: record.deduplicated,
      independentlyVerified: record.independentlyVerified,
      audiencePublished: record.audiencePublished
    };
  }
  /** M2-02 智能体侧链路：按插件读取最近的投影台账，供智能体把 PENDING_ANALYSIS 事故
   *  提炼为候选（候选仍走 capture/validate，不可由模型自报通过）。只读，按上下文插件过滤。 */
  listProjections(context, options = {}) {
    validateContext(context);
    const limit = Math.min(Math.max(Math.trunc(options.limit ?? 50), 1), 200);
    return this.store.projectionsFor(context.pluginId, limit, options.outcome);
  }
  /** R5：分析主体认领一条待分析投影（经认证的 principal 派生 claimant，不接受请求体自报）。
   *  认领后仍需产出候选或显式 NO_REUSABLE_CONCLUSION；outbox delivered 不等于学习完成。 */
  claimProjection(context, projectionKey, principal) {
    validateContext(context);
    identifier(projectionKey);
    identifier(principal.actorId);
    const existing = this.store.projection(projectionKey);
    if (!existing || existing.pluginId !== context.pluginId) return void 0;
    this.store.claimProjection(projectionKey, principal.actorId, (/* @__PURE__ */ new Date()).toISOString());
    return this.store.projection(projectionKey);
  }
  /** R5 指标：投递数、待分析（未认领）、已认领、候选产出、明确不产出。不把 delivered 当完成。 */
  projectionMetrics(context) {
    validateContext(context);
    return this.store.projectionMetrics(context.pluginId);
  }
  importSeeds(pluginId, packageVersion, records) {
    identifier(pluginId);
    identifier(packageVersion);
    if (!Array.isArray(records) || records.length > 1e3) throw new Error("KNOWLEDGE_SAFE_SHAPE_INVALID");
    const normalized = records.map((value) => {
      const seed2 = parseSafeSeed(value);
      if (!seed2) throw new Error("KNOWLEDGE_SAFE_ABSTRACT_REQUIRED");
      const decision = checkSafeAbstraction(seed2.abstraction, this.safetyChecker, seed2.topics);
      if (decision === "UNAVAILABLE") throw new Error("KNOWLEDGE_SAFETY_UNAVAILABLE");
      if (decision !== "ALLOW") throw new Error("KNOWLEDGE_SAFETY_REJECTED");
      return this.safeDraft({ pluginId }, seed2.knowledgeId, seed2.abstraction, seed2.topics, seed2.cardMeta);
    });
    if (!this.safetyChecker) throw new Error("KNOWLEDGE_SAFETY_UNAVAILABLE");
    if (normalized.some((r) => r.scope !== "plugin" || r.pluginId !== pluginId) || new Set(normalized.map((r) => r.knowledgeId)).size !== normalized.length)
      throw new Error("KNOWLEDGE_SEED_SCOPE_INVALID");
    const hash = digest(normalized);
    return this.store.transaction(() => {
      if (this.store.seedImport(pluginId, packageVersion, hash) === "existing")
        return { imported: 0, revised: 0, conflicts: [], digest: hash };
      let imported = 0, revised = 0;
      const conflicts = [];
      const conflictsRef = conflicts;
      for (const record of normalized) {
        const recordDigest = digest(record);
        const previous = this.store.get(record.knowledgeId);
        if (previous?.contentDigest === recordDigest) {
          this.store.setSeedState(pluginId, record.knowledgeId, recordDigest, packageVersion);
          continue;
        }
        const lastImport = this.store.seedState(pluginId, record.knowledgeId);
        if (previous && (!lastImport || lastImport.digest !== previous.contentDigest)) {
          this.store.event(record.knowledgeId, previous.revision, "SEED_CONFLICT_DYNAMIC_REVISION", {
            packageVersion,
            seedDigest: recordDigest,
            currentDigest: previous.contentDigest,
            seedLastImported: lastImport?.digest ?? null
          });
          conflictsRef.push({ knowledgeId: record.knowledgeId, reason: "DYNAMICALLY_REVISED" });
          continue;
        }
        this.assertCardConflictTargets(record);
        this.store.insert(record, previous ? previous.revision : 0);
        if (previous) revised++;
        else imported++;
        this.store.setSeedState(pluginId, record.knowledgeId, recordDigest, packageVersion);
      }
      return { imported, revised, conflicts, digest: hash };
    });
  }
  /** 检索能力标识：FTS5/trigram 可用时为全文召回；否则为作用域子串降级扫描。 */
  get searchMode() {
    return this.store.ftsEnabled ? "FTS5_TRIGRAM" : "SCOPED_UNICODE_SUBSTRING";
  }
  /** 检索附注：命中修订存在 OPEN 再验证请求时如实标记（调用方可提示“待复核”）。 */
  withRevalidationFlags(items) {
    if (items.length === 0) return [...items];
    const open = this.store.revalidationOpenTargets(items.map((item) => ({ knowledgeId: item.knowledgeId, revision: item.revision })));
    if (open.size === 0) return [...items];
    return items.map(
      (item) => open.has(`${item.knowledgeId}@${item.revision}`) ? { ...item, revalidationPending: true } : item
    );
  }
  /** 现行性未知附注（KNW-21）：regulation 类别现行性未知的命中条目如实标注——它是适用性标注而非
   *  权威摘要，agent 视角同样可见；只贴标记，不改排序、不排除。 */
  withCurrencyUnknownFlags(items, unknown) {
    if (items.length === 0 || unknown.size === 0) return [...items];
    return items.map(
      (item) => unknown.has(`${item.knowledgeId}@${item.revision}`) ? { ...item, currencyUnknown: true } : item
    );
  }
  /** KNW-24：来源披露按调用方权限收窄——无权视角把来源标题/ID/计数置空并标 redacted，授权视角原样。 */
  withSourceRedaction(items, discloseSources) {
    return items.map((item) => withSourceDisclosure(item, discloseSources));
  }
  search(context, options = {}) {
    validateContext(context);
    assertNoProjectSimilarity(options);
    const { offset = 0, limit = 20 } = options;
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      throw new Error("KNOWLEDGE_PAGE_INVALID");
    const states = options.states ?? ["ACTIVE"];
    if (!states.length || states.some((s) => !["CANDIDATE", "ACTIVE", "CONFLICT", "SUPERSEDED", "REVOKED"].includes(s)))
      throw new Error("KNOWLEDGE_STATE_INVALID");
    const aliases = this.contributions.get(context.pluginId)?.scenarioAliases ?? {};
    const scenarios = context.scenario ? /* @__PURE__ */ new Set([context.scenario, ...aliases[context.scenario] ?? []]) : void 0;
    const terms = (options.query ?? "").normalize("NFKC").toLocaleLowerCase().split(/\s+/).filter(Boolean);
    const retrievalProfile = options.profile === void 0 && context.projectId !== void 0 ? this.store.profileForRetrieval(context.projectId) : void 0;
    const narrowing = resolveNarrowingContext(options.profile ?? retrievalProfile?.profile ?? null, context);
    assertDisclosureOptions(options);
    const authority = authorityContextOf(options, options.profile ?? retrievalProfile?.profile ?? null, context.projectId);
    const ftsEligible = this.store.ftsEnabled && terms.length > 0 && terms.every((term) => [...term].length >= 3 && !term.includes('"'));
    if (ftsEligible) {
      const match = terms.map((term) => `"${term}"`).join(" ");
      const facets = {};
      if (scenarios) facets.scenarios = [...scenarios];
      if (context.edc) facets.edc = [context.edc];
      if (options.topics?.length) facets.topics = [...new Set(options.topics)];
      const page = collectNarrowedPage(
        (pageOffset, pageLimit) => {
          const fetched = this.store.ftsPage(match, states, context.pluginId, context.projectId, facets, pageOffset, pageLimit, {
            orgId: context.orgId,
            region: context.region
          });
          for (const item of fetched.items) this.recordRightsExpiredImpact(item);
          return fetched;
        },
        narrowing,
        offset,
        limit,
        10,
        authority
      );
      const declaredFilter = filterDeclaredEdc(page.items, narrowing);
      if (declaredFilter.excluded.length > 0) {
        const excludedKeys = new Set(
          declaredFilter.excluded.map((entry) => `${entry.record.knowledgeId}@${entry.record.revision}`)
        );
        page.items = declaredFilter.kept;
        page.refs = page.refs.filter((ref) => !excludedKeys.has(`${ref.id}@${ref.revision}`));
        page.exclusions.push(
          ...declaredFilter.excluded.map((entry) => ({
            knowledgeId: entry.record.knowledgeId,
            revision: entry.record.revision,
            reason: entry.reason
          }))
        );
      }
      const applicabilityActive = narrowing !== null || page.exclusions.length > 0 || (page.pending?.length ?? 0) > 0;
      const discloseDetail2 = viewerSeesAuthorityDetail(options);
      const currencyUnknownIds2 = new Set((page.currencyUnknown ?? []).map((e) => `${e.knowledgeId}@${e.revision}`));
      return {
        items: this.withSourceRedaction(this.withCurrencyUnknownFlags(this.withRevalidationFlags(page.items), currencyUnknownIds2), discloseDetail2),
        total: page.total,
        offset,
        nextOffset: page.nextOffset < page.total ? page.nextOffset : null,
        resultDigest: digest(
          page.refs.map((r) => ({ id: r.id, revision: r.revision, digest: r.digest, state: r.state }))
        ),
        searchMode: "FTS5_TRIGRAM",
        ...applicabilityActive ? {
          excludedReasons: discloseDetail2 ? page.exclusions : minimalExclusions(page.exclusions),
          narrowedOut: page.exclusions.length,
          truncated: page.truncated
        } : {},
        ...discloseDetail2 && page.pending?.length ? { pendingEvidence: page.pending } : {},
        // 活库检索没有 Run 输入工件清单，排序只能按作用域/主题：如实标注，不假称场景排序。
        matched: page.total,
        ranking: "topics-only",
        ...retrievalProfile ? { profileBasis: profileBasisOf(retrievalProfile) } : {},
        ...page.items.length === 0 && (applicabilityActive ? !page.truncated && (page.total === 0 || page.exclusions.length > 0) : page.total === 0) ? { reason: "FILTERS_EXCLUDED_ALL" } : {}
      };
    }
    const rows = this.store.scoped(context.pluginId, context.projectId, {
      orgId: context.orgId,
      region: context.region
    });
    const applicabilityExcluded = [];
    const pendingEvidenceRows = [];
    const currencyUnknownIds = /* @__PURE__ */ new Set();
    const seen = /* @__PURE__ */ new Set(), matching = [];
    for (const row of rows) {
      if (!states.includes(row.state) || seen.has(row.knowledgeId)) continue;
      if (scenarios && row.scenarios.length && !row.scenarios.some((s) => scenarios.has(s))) continue;
      const verdict = narrowCandidate(row, { narrowing, authority });
      if (!verdict.applicable) {
        if (verdict.exclusion.reason === "AUTHORITY_EXPIRED") this.recordRightsExpiredImpact(row);
        applicabilityExcluded.push(verdict.exclusion);
        continue;
      }
      if (narrowing && row.cardMeta?.appliesTo !== void 0) {
        const declaredFilter = filterDeclaredEdc([row], narrowing);
        if (declaredFilter.kept.length === 0) {
          applicabilityExcluded.push({
            knowledgeId: row.knowledgeId,
            revision: row.revision,
            reason: declaredFilter.excluded[0]?.reason ?? "EDC_NOT_APPLICABLE"
          });
          continue;
        }
      }
      if (options.topics?.length && !options.topics.some((t) => row.topics.includes(t))) continue;
      const text3 = canonical(row).normalize("NFKC").toLocaleLowerCase();
      if (!terms.every((term) => text3.includes(term))) continue;
      seen.add(row.knowledgeId);
      if (verdict.pendingFields?.length)
        pendingEvidenceRows.push({ knowledgeId: row.knowledgeId, revision: row.revision, fields: verdict.pendingFields });
      if (verdict.currencyUnknown) currencyUnknownIds.add(`${row.knowledgeId}@${row.revision}`);
      matching.push(row);
    }
    matching.sort((a, b) => {
      const rank = (r) => r.scope === "project" ? 0 : r.scope === "plugin" ? 1 : 2;
      return rank(a) - rank(b) || a.knowledgeId.localeCompare(b.knowledgeId);
    });
    const discloseDetail = viewerSeesAuthorityDetail(options);
    return {
      items: this.withSourceRedaction(this.withCurrencyUnknownFlags(this.withRevalidationFlags(matching.slice(offset, offset + limit)), currencyUnknownIds), discloseDetail),
      total: matching.length,
      offset,
      nextOffset: offset + limit < matching.length ? offset + limit : null,
      resultDigest: digest(
        matching.map((r) => ({ id: r.knowledgeId, revision: r.revision, digest: r.contentDigest, state: r.state }))
      ),
      searchMode: "SCOPED_UNICODE_SUBSTRING",
      // PRJ-06/KNW-21：被统一适用判定排除的条目逐条给原因，不静默丢弃。
      excludedReasons: discloseDetail ? applicabilityExcluded : minimalExclusions(applicabilityExcluded),
      ...discloseDetail && pendingEvidenceRows.length ? { pendingEvidence: pendingEvidenceRows } : {},
      ...retrievalProfile ? { profileBasis: profileBasisOf(retrievalProfile) } : {},
      // 活库检索无 Run 输入工件清单：排序只按作用域/主题，如实标注。
      matched: matching.length,
      ranking: "topics-only",
      ...matching.length === 0 ? { reason: rows.length === 0 ? "NO_RECORD_IN_SCOPE" : "FILTERS_EXCLUDED_ALL" } : {}
    };
  }
  /** 绑定快照必须来自同一可信上下文，且摘要可由实际修订集合重新计算。 */
  boundSnapshot(context, snapshot) {
    if (!snapshot || typeof snapshot !== "object" || !Array.isArray(snapshot.records))
      throw new Error("KNOWLEDGE_SNAPSHOT_INVALID");
    if (!verifySnapshotDigest(snapshot)) throw new Error("KNOWLEDGE_SNAPSHOT_INVALID");
    const bound = snapshot.context;
    if (!bound || bound.pluginId !== context.pluginId || (bound.orgId ?? void 0) !== (context.orgId ?? void 0) || (bound.region ?? void 0) !== (context.region ?? void 0) || (bound.projectId ?? void 0) !== (context.projectId ?? void 0))
      throw new Error("KNOWLEDGE_SNAPSHOT_CONTEXT_MISMATCH");
  }
  /** M1-02：在 Run 创建时绑定的固定修订集合内检索。
   *  新修订/升级不改变原 Run（原修订照常读取）；撤权（不可见）与撤回（REVOKED/CONFLICT）失败关闭，
   *  逐条进入 evidence.excluded，绝不改读活库或暗换新版。
   *  KT-2：槽位可满足性只按 Run 输入工件清单评估（`retrieval.inputManifest`）；未声明时降级排序并
   *  如实标注 ranking，缺证/冲突只披露、不丢卡、不回落。 */
  searchPinned(context, snapshot, options = {}, retrieval = {}) {
    validateContext(context);
    this.boundSnapshot(context, snapshot);
    this.assertRegionWatermarkOpen(context);
    assertNoProjectSimilarity(options);
    const { offset = 0, limit = 20 } = options;
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      throw new Error("KNOWLEDGE_PAGE_INVALID");
    const states = options.states ?? ["ACTIVE", "SUPERSEDED", "CONFLICT"];
    if (!states.length || states.some((s) => !["CANDIDATE", "ACTIVE", "CONFLICT", "SUPERSEDED", "REVOKED"].includes(s)))
      throw new Error("KNOWLEDGE_STATE_INVALID");
    const aliases = this.contributions.get(context.pluginId)?.scenarioAliases ?? {};
    const scenarios = context.scenario ? /* @__PURE__ */ new Set([context.scenario, ...aliases[context.scenario] ?? []]) : void 0;
    const terms = (options.query ?? "").normalize("NFKC").toLocaleLowerCase().split(/\s+/).filter(Boolean);
    const retrievalProfile = options.profile === void 0 && context.projectId !== void 0 ? this.store.profileForRetrieval(context.projectId) : void 0;
    const narrowing = resolveNarrowingContext(options.profile ?? retrievalProfile?.profile ?? null, context);
    assertDisclosureOptions(options);
    const authority = authorityContextOf(options, options.profile ?? retrievalProfile?.profile ?? null, context.projectId);
    const applicabilityExcluded = [];
    const pendingEvidenceRows = [];
    const currencyUnknownIds = /* @__PURE__ */ new Set();
    const matching = [];
    const excluded = [];
    for (const ref of snapshot.records) {
      const record = this.store.get(ref.knowledgeId, ref.revision);
      if (!record) {
        excluded.push({ ...ref, reason: "UNAVAILABLE" });
        continue;
      }
      if (record.contentDigest !== ref.contentDigest) {
        excluded.push({ ...ref, reason: "TAMPERED" });
        continue;
      }
      if (!this.visible(context, record)) {
        excluded.push({ ...ref, reason: "NOT_VISIBLE" });
        continue;
      }
      const latest = this.store.get(ref.knowledgeId);
      if (latest && (latest.state === "REVOKED" || latest.state === "CONFLICT")) {
        excluded.push({ ...ref, reason: latest.state });
        continue;
      }
      const withdrawal = this.store.releaseWithdrawal(ref.knowledgeId, ref.revision);
      if (withdrawal) {
        excluded.push({ ...ref, reason: "WITHDRAWN" });
        continue;
      }
      if (!states.includes(record.state)) continue;
      if (scenarios && record.scenarios.length && !record.scenarios.some((s) => scenarios.has(s))) continue;
      const verdict = narrowCandidate(record, { narrowing, authority });
      if (!verdict.applicable) {
        applicabilityExcluded.push(verdict.exclusion);
        continue;
      }
      if (narrowing && record.cardMeta?.appliesTo !== void 0) {
        const declaredFilter = filterDeclaredEdc([record], narrowing);
        if (declaredFilter.kept.length === 0) {
          applicabilityExcluded.push({
            knowledgeId: record.knowledgeId,
            revision: record.revision,
            reason: declaredFilter.excluded[0]?.reason ?? "EDC_NOT_APPLICABLE"
          });
          continue;
        }
      }
      if (options.topics?.length && !options.topics.some((t) => record.topics.includes(t))) continue;
      if (options.scenarioFamilies?.length && (!record.cardMeta || !options.scenarioFamilies.includes(record.cardMeta.scenarioFamily))) continue;
      if (terms.length) {
        const text3 = canonical(record).normalize("NFKC").toLocaleLowerCase();
        if (!terms.every((term) => text3.includes(term))) continue;
      }
      if (verdict.pendingFields?.length)
        pendingEvidenceRows.push({ knowledgeId: record.knowledgeId, revision: record.revision, fields: verdict.pendingFields });
      if (verdict.currencyUnknown) currencyUnknownIds.add(`${record.knowledgeId}@${record.revision}`);
      matching.push(record);
    }
    const ranked = rankPinnedRecords(matching, {
      ...retrieval.inputManifest ? { manifest: parseRunInputManifest(retrieval.inputManifest) } : {},
      ...options.scenarioFamilies?.length || scenarios ? { scenarios: /* @__PURE__ */ new Set([...options.scenarioFamilies ?? [], ...scenarios ?? []]) } : {},
      ...options.topics?.length ? { topics: options.topics } : {},
      excluded
    });
    const ordered = ranked.items;
    const returned = ordered.map((record) => ({
      knowledgeId: record.knowledgeId,
      revision: record.revision,
      contentDigest: record.contentDigest,
      state: record.state
    }));
    const evidence = {
      status: excluded.length ? "DEGRADED" : ordered.length ? "BOUND" : "EMPTY",
      snapshot: { digest: snapshot.snapshotDigest, total: snapshot.records.length },
      returned,
      excluded
    };
    const applicableById = new Map(matching.map((record) => [record.knowledgeId, record]));
    const escalations = deriveAuthorityEscalations(ranked.conflicts, (knowledgeId) => applicableById.get(knowledgeId));
    const discloseDetail = viewerSeesAuthorityDetail(options);
    return {
      items: this.withSourceRedaction(this.withCurrencyUnknownFlags(ordered.slice(offset, offset + limit), currencyUnknownIds), discloseDetail),
      total: ordered.length,
      offset,
      nextOffset: offset + limit < ordered.length ? offset + limit : null,
      resultDigest: digest(returned.map((ref) => ({ id: ref.knowledgeId, revision: ref.revision, digest: ref.contentDigest, state: ref.state }))),
      searchMode: "PINNED_SNAPSHOT",
      // PRJ-06/KNW-21：被统一适用判定排除的条目逐条给原因，不静默丢弃。
      excludedReasons: discloseDetail ? applicabilityExcluded : minimalExclusions(applicabilityExcluded),
      ...discloseDetail && pendingEvidenceRows.length ? { pendingEvidence: pendingEvidenceRows } : {},
      ...retrievalProfile ? { profileBasis: profileBasisOf(retrievalProfile) } : {},
      evidence,
      // 五级过滤链第 4/5 级：零命中给结构化原因，不回落活库、不读候选。
      matched: ordered.length,
      ranking: ranked.ranking,
      inputManifest: retrieval.inputManifest ? { digest: retrieval.inputManifest.digest, artifacts: [...retrieval.inputManifest.artifacts] } : null,
      missingSlots: ranked.missingSlots,
      conflicts: ranked.conflicts,
      // KNW-23：显式给预算时才产出装入清单；预算不足在 contextAssembly.budget.truncated 如实报告。
      ...options.budget !== void 0 ? { contextAssembly: assembleContext(ranked, options.budget) } : {},
      ...discloseDetail && escalations.length ? { escalations } : {},
      ...ordered.length === 0 ? { reason: zeroMatchReason(snapshot.records.length, excluded.length) } : {}
    };
  }
  /** 服务端按 runRef 解析关联的接缝（§5：不信任客户端自带快照）。由控制面装配注入。
   *  既支持旧式内嵌快照（{snapshot,context}），也支持引用中心绑定（{bindId,context,...}）。
   *  未注入或 Run 无关联 → 调用失败，绝不回落到客户端快照或本地文件。 */
  runBindingResolver;
  setRunSnapshotResolver(resolver) {
    this.runBindingResolver = resolver;
  }
  /** D11 更明确的别名：注入的是按 runId 返回 Run→绑定关联的解析器（readPinned 使用）。 */
  setRunBindingResolver(resolver) {
    this.runBindingResolver = resolver;
  }
  /** I18-02 / PLT-12：跨区准入端口（控制面按 region 表注入）。未注入时用默认拒绝端口，
   *  不把「没接线」伪装成放行；显式放行必须由装配方注入 allow-all 端口。 */
  crossRegionAdmission = createDefaultAdmissionPort();
  setCrossRegionAdmission(port) {
    this.crossRegionAdmission = port ?? createDefaultAdmissionPort();
  }
  /** KNW-25：跨区屏障判定端口（控制面按副本登记/决定域台账注入）；未注入 = 不改变现有消费行为。 */
  crossRegionBarrier;
  setCrossRegionBarrier(port) {
    this.crossRegionBarrier = port ?? void 0;
  }
  /** 调用方上下文与绑定上下文必须逐字段一致（只准收窄，不得跨插件/租户/项目）。 */
  assertContextMatches(caller, bound, scopeCode, pluginCode) {
    if (caller.pluginId !== bound.pluginId) throw new Error(pluginCode);
    if ((caller.orgId ?? void 0) !== (bound.orgId ?? void 0)) throw new Error(scopeCode);
    if ((caller.region ?? void 0) !== (bound.region ?? void 0)) throw new Error(scopeCode);
    if ((caller.projectId ?? void 0) !== (bound.projectId ?? void 0)) throw new Error(scopeCode);
  }
  /** No cache: only committed bindings can be returned; storage failures propagate. */
  resolveBinding(bindId) {
    const raw = this.store.optionalSnapshot(`binding:${bindId}`);
    if (raw === void 0) return void 0;
    if (!raw || typeof raw !== "object" || !("bindId" in raw) || raw.bindId !== bindId) {
      throw new Error("KNOWLEDGE_BIND_STALE");
    }
    return raw;
  }
  /** 发布感知快照中被剔除的条目（逐条给理由）：与 snapshot-readonly 的过滤规则保持一致。 */
  computeBindExcluded(context, releaseId) {
    const release = this.store.releaseGet(releaseId);
    if (!release) return [];
    const out = [];
    for (const entry of release.entries) {
      if (this.store.releaseWithdrawal(entry.knowledgeId, entry.revision)) {
        out.push({ knowledgeId: entry.knowledgeId, revision: entry.revision, reason: "WITHDRAWN" });
        continue;
      }
      const record = this.store.get(entry.knowledgeId, entry.revision);
      if (!record) {
        out.push({ knowledgeId: entry.knowledgeId, revision: entry.revision, reason: "UNAVAILABLE" });
        continue;
      }
      if (record.contentDigest !== entry.contentDigest) {
        out.push({ knowledgeId: entry.knowledgeId, revision: entry.revision, reason: "TAMPERED" });
        continue;
      }
      if (record.state !== "ACTIVE") {
        out.push({ knowledgeId: entry.knowledgeId, revision: entry.revision, reason: "NON_ACTIVE" });
        continue;
      }
      if (!this.visible(context, record)) {
        out.push({ knowledgeId: entry.knowledgeId, revision: entry.revision, reason: "NOT_VISIBLE" });
      }
    }
    return out;
  }
  /** 在服务端还原的 Run 绑定内检索。调用方上下文只能收窄。 */
  searchPinnedForRun(context, runId, options = {}) {
    validateContext(context);
    identifier(runId);
    const resolved = this.runBindingResolver?.(runId);
    if (!resolved) throw new Error("KNOWLEDGE_RUN_BINDING_UNAVAILABLE");
    if (!("snapshot" in resolved)) return this.readResolvedPinned(context, { runId, pluginId: context.pluginId }, resolved, options);
    const bound = resolved.context;
    if (bound.pluginId !== context.pluginId || context.orgId !== void 0 && bound.orgId !== context.orgId || context.region !== void 0 && bound.region !== context.region || (bound.projectId ?? void 0) !== (context.projectId ?? void 0))
      throw new Error("KNOWLEDGE_SNAPSHOT_CONTEXT_MISMATCH");
    const result = this.searchPinned(
      bound,
      resolved.snapshot,
      options,
      resolved.inputManifest ? { inputManifest: resolved.inputManifest } : {}
    );
    this.recordRetrievalUsageFacts(runId, result, options);
    this.recordRetrievalCall(runId, options, result, { snapshotDigest: resolved.snapshot.snapshotDigest });
    return result;
  }
  frameReadPinned(meta, result) {
    return { bind: meta, ...result };
  }
  /** R-01 readPinned：按 runId 服务端解析绑定，绝不信客户端自带集合；缺失/过期/跨 scope/版本漂移按 D05 拒绝。 */
  readPinned(context, input, options = {}) {
    validateContext(context);
    identifier(input.runId);
    if (input.pluginId !== void 0 && input.pluginId !== context.pluginId) {
      throw new Error("KNOWLEDGE_BIND_PLUGIN_MISMATCH");
    }
    const resolved = this.runBindingResolver?.(input.runId);
    if (!resolved) throw new Error("KNOWLEDGE_BIND_RUN_NOT_ASSOCIATED");
    return this.readResolvedPinned(context, input, resolved, options);
  }
  readResolvedPinned(context, input, resolved, options) {
    const merged = {
      ...options.states !== void 0 ? { states: options.states } : {},
      ...options.scenarioFamilies !== void 0 ? { scenarioFamilies: options.scenarioFamilies } : {},
      ...options.query !== void 0 ? { query: options.query } : input.query !== void 0 ? { query: input.query } : {},
      ...options.topics !== void 0 ? { topics: options.topics } : input.topics !== void 0 ? { topics: input.topics } : {},
      ...options.offset !== void 0 ? { offset: options.offset } : input.offset !== void 0 ? { offset: input.offset } : {},
      ...options.limit !== void 0 ? { limit: options.limit } : input.limit !== void 0 ? { limit: input.limit } : {},
      ...options.budget !== void 0 ? { budget: options.budget } : {}
    };
    if (!("snapshot" in resolved)) {
      const bind = this.resolveBinding(resolved.bindId);
      if (!bind) throw new Error("KNOWLEDGE_BIND_RUN_NOT_ASSOCIATED");
      const boundContext = scopeToContext(bind.scope);
      this.assertContextMatches(resolved.context, boundContext, "KNOWLEDGE_BIND_RUN_SCOPE_MISMATCH", "KNOWLEDGE_BIND_PLUGIN_MISMATCH");
      this.assertContextMatches(context, boundContext, "KNOWLEDGE_BIND_RUN_SCOPE_MISMATCH", "KNOWLEDGE_BIND_PLUGIN_MISMATCH");
      if (isExpired(bind)) throw new Error("KNOWLEDGE_BIND_EXPIRED");
      if (resolved.snapshotDigest !== void 0 && resolved.snapshotDigest !== bind.snapshot.snapshotDigest) {
        throw new Error("KNOWLEDGE_BIND_STALE");
      }
      if (resolved.bindDigest !== void 0 && resolved.bindDigest !== bind.bindDigest) {
        throw new Error("KNOWLEDGE_BIND_STALE");
      }
      const snapshot = {
        context: boundContext,
        records: bind.snapshot.records,
        snapshotDigest: bind.snapshot.snapshotDigest
      };
      const result2 = this.searchPinned(
        boundContext,
        snapshot,
        merged,
        resolved.inputManifest ? { inputManifest: resolved.inputManifest } : {}
      );
      const guarded2 = this.applyConsumptionGuard(boundContext, input, result2, context);
      this.recordRetrievalUsageFacts(input.runId, guarded2, options);
      this.recordRetrievalCall(input.runId, merged, guarded2, {
        bindId: bind.bindId,
        snapshotDigest: bind.snapshot.snapshotDigest
      });
      return this.frameReadPinned(
        {
          bindId: bind.bindId,
          bindingEpoch: bind.bindingEpoch,
          bindDigest: bind.bindDigest,
          snapshotDigest: bind.snapshot.snapshotDigest,
          total: bind.snapshot.total
        },
        guarded2
      );
    }
    const bound = resolved.context;
    this.assertContextMatches(context, bound, "KNOWLEDGE_BIND_RUN_SCOPE_MISMATCH", "KNOWLEDGE_BIND_PLUGIN_MISMATCH");
    const result = this.searchPinned(
      bound,
      resolved.snapshot,
      merged,
      resolved.inputManifest ? { inputManifest: resolved.inputManifest } : {}
    );
    const guarded = this.applyConsumptionGuard(bound, input, result, context);
    this.recordRetrievalUsageFacts(input.runId, guarded, options);
    this.recordRetrievalCall(input.runId, merged, guarded, { snapshotDigest: resolved.snapshot.snapshotDigest });
    return this.frameReadPinned(
      { bindId: null, bindingEpoch: 0, bindDigest: null, snapshotDigest: resolved.snapshot.snapshotDigest, total: resolved.snapshot.records.length },
      guarded
    );
  }
  /** KNW-22：读取面消费许可校验——已登记消费许可的修订必须带消费身份并通过判定才返回；
   *  被拒绝的记录不进结果，拒绝明细随 consumptionDenials 返回（无拒绝为空数组）。
   *  PLT-12：只有跨区请求真实发生才过跨区准入端口——调用方区域已知且与消费区域不同，或调用方
   *  上下文整体缺失（无法证明同区，交端口按装配裁定；未注入端口时默认拒绝）。无区域上下文或
   *  同区域一律放行，不让默认拒绝误伤同区绑定/消费链。 */
  applyConsumptionGuard(boundContext, input, result, callerContext) {
    const admission = this.crossRegionAdmission;
    const callerRegion = callerContext?.region;
    const crossRegion = boundContext.region !== void 0 && (callerContext === void 0 || callerRegion !== void 0 && callerRegion !== boundContext.region);
    if (crossRegion) {
      const verdict = admission({
        ...boundContext.orgId !== void 0 ? { orgId: boundContext.orgId } : {},
        region: boundContext.region
      });
      if (!verdict.admitted) {
        return {
          ...result,
          items: [],
          consumptionDenials: [],
          ...verdict.refusal !== void 0 ? { crossRegionRefusal: verdict.refusal } : {}
        };
      }
    }
    const guarded = consumableRecords({
      records: result.items.map((record) => ({ knowledgeId: record.knowledgeId, revision: record.revision, record })),
      consumer: input.consumer,
      at: (/* @__PURE__ */ new Date()).toISOString(),
      region: boundContext.region,
      projectId: boundContext.projectId,
      lifecycleOf: (knowledgeId, revision) => this.store.consumption.lifecycleGet(knowledgeId, revision),
      licensesOf: (knowledgeId, revision) => this.store.consumption.licenseList(knowledgeId, revision).map((row) => row.license),
      audiencePublishedOf: (knowledgeId, revision) => this.revisionAudiencePublished(boundContext, knowledgeId, revision),
      ...this.crossRegionBarrier !== void 0 ? { barrierOf: this.crossRegionBarrier } : {}
    });
    const denied = new Set(guarded.denied.map((entry) => `${entry.knowledgeId}@${entry.revision}`));
    return {
      ...result,
      items: result.items.filter((record) => !denied.has(`${record.knowledgeId}@${record.revision}`)),
      consumptionDenials: guarded.denied
    };
  }
  /** KNW-22：受众发布状态——修订是否在现行发布清单里。
   *  现成读口：store.releasePointer（现行发布指针）→ store.releaseGet（发布条目比对）；
   *  无现行指针按未发布处理。 */
  revisionAudiencePublished(boundContext, knowledgeId, revision) {
    const record = this.store.get(knowledgeId, revision);
    if (!record || record.pluginId === void 0) return false;
    const pointer = this.store.releasePointer(record.pluginId, { orgId: boundContext.orgId, region: boundContext.region });
    if (!pointer) return false;
    const release = this.store.releaseGet(pointer.releaseId);
    return release?.entries.some((entry) => entry.knowledgeId === knowledgeId && entry.revision === revision) ?? false;
  }
  /** B-01 bindKnowledge：受信身份+项目+场景+发布 → 不可变绑定引用（内容寻址、含版本与时效）。 */
  bindKnowledge(principal, input) {
    identifier(principal.actorId);
    const raw = input;
    const allowed = /* @__PURE__ */ new Set([
      "pluginId",
      "projectId",
      "scenario",
      "edc",
      "locale",
      "appId",
      "appVersion",
      "releaseDigest",
      "idempotencyKey",
      "requestedTtlSeconds",
      "expectedReleaseVersion",
      "declaration"
    ]);
    for (const key of Object.keys(raw)) {
      if (key === "orgId" || key === "region" || key === "actorId") throw new Error("KNOWLEDGE_SCOPE_ESCALATION");
      if (!allowed.has(key)) throw new Error("KNOWLEDGE_BIND_REQUEST_INVALID");
    }
    const orgId = principal.orgId;
    const region = principal.region;
    if (!orgId || !region) throw new Error("KNOWLEDGE_SCOPE_UNAVAILABLE");
    identifier(orgId);
    identifier(region);
    identifier(input.pluginId);
    identifier(input.projectId);
    if (input.scenario !== void 0) identifier(input.scenario);
    if (typeof input.appId !== "string" || !input.appId) throw new Error("KNOWLEDGE_BIND_REQUEST_INVALID");
    if (typeof input.appVersion !== "string" || !input.appVersion) throw new Error("KNOWLEDGE_BIND_REQUEST_INVALID");
    if (typeof input.releaseDigest !== "string" || !input.releaseDigest) throw new Error("KNOWLEDGE_BIND_REQUEST_INVALID");
    const ttl = input.requestedTtlSeconds ?? 900;
    if (!Number.isSafeInteger(ttl) || ttl < 1 || ttl > 86400) throw new Error("KNOWLEDGE_BIND_REQUEST_INVALID");
    if (input.expectedReleaseVersion !== void 0 && (!Number.isSafeInteger(input.expectedReleaseVersion) || input.expectedReleaseVersion < 0)) {
      throw new Error("KNOWLEDGE_BIND_REQUEST_INVALID");
    }
    if (input.idempotencyKey !== void 0 && (typeof input.idempotencyKey !== "string" || !input.idempotencyKey || input.idempotencyKey.length > 200)) {
      throw new Error("KNOWLEDGE_BIND_REQUEST_INVALID");
    }
    if (input.declaration !== void 0 && !["consumes", "declared-none"].includes(input.declaration)) {
      throw new Error("KNOWLEDGE_BIND_REQUEST_INVALID");
    }
    validateContext({ pluginId: input.pluginId, edc: input.edc, locale: input.locale });
    const scenario = input.scenario;
    const contentDigest2 = idempotencyContentDigest({
      orgId,
      region,
      projectId: input.projectId,
      pluginId: input.pluginId,
      ...scenario !== void 0 ? { scenario } : {},
      appId: input.appId,
      appVersion: input.appVersion,
      releaseDigest: input.releaseDigest,
      requestedTtlSeconds: ttl,
      declaration: input.declaration ?? "consumes",
      ...input.edc !== void 0 ? { edc: input.edc } : {},
      ...input.locale !== void 0 ? { locale: input.locale } : {},
      ...input.expectedReleaseVersion !== void 0 ? { expectedReleaseVersion: input.expectedReleaseVersion } : {}
    });
    const requestKey = input.idempotencyKey === void 0 ? void 0 : `binding-request:${digest({
      orgId,
      region,
      actorId: principal.actorId,
      key: input.idempotencyKey
    })}`;
    return this.store.transaction(() => {
      if (requestKey !== void 0) {
        const prior = this.store.optionalSnapshot(requestKey);
        if (prior !== void 0) {
          if (!prior || typeof prior !== "object" || !("contentDigest" in prior) || !("bindId" in prior) || typeof prior.bindId !== "string") throw new Error("KNOWLEDGE_BIND_STALE");
          if (prior.contentDigest !== contentDigest2) throw new Error("KNOWLEDGE_BIND_IDEMPOTENCY_CONFLICT");
          const existing = this.resolveBinding(prior.bindId);
          if (!existing) throw new Error("KNOWLEDGE_BIND_STALE");
          return { ...existing, duplicate: true };
        }
      }
      const pointer = this.store.releasePointer(input.pluginId, { orgId, region });
      if (input.expectedReleaseVersion !== void 0 && (pointer?.version ?? 0) !== input.expectedReleaseVersion) {
        throw new Error("KNOWLEDGE_BIND_STALE");
      }
      const context = {
        pluginId: input.pluginId,
        projectId: input.projectId,
        orgId,
        region,
        ...scenario !== void 0 ? { scenario } : {},
        ...input.edc !== void 0 ? { edc: input.edc } : {},
        ...input.locale !== void 0 ? { locale: input.locale } : {}
      };
      const resolvedSnapshot = input.declaration === "declared-none" ? { context, records: [], total: 0, snapshotDigest: digest({ context, records: [] }) } : readSnapshot(this.store.path, context);
      if (!resolvedSnapshot) throw new Error("KNOWLEDGE_BIND_SERVICE_UNAVAILABLE");
      let release;
      let excluded = [];
      if (pointer) {
        const record = this.store.releaseGet(pointer.releaseId);
        if (record) {
          release = {
            releaseId: record.releaseId,
            version: pointer.version,
            manifestDigest: record.manifestDigest,
            audience: record.audience
          };
          excluded = this.computeBindExcluded(context, pointer.releaseId);
        }
      }
      const bindingEpoch = this.store.nextBindingEpoch(pointer?.version ?? 0);
      const issuedAt = (/* @__PURE__ */ new Date()).toISOString();
      const validUntil = new Date(Date.parse(issuedAt) + ttl * 1e3).toISOString();
      const scope = bindScopeOf(orgId, region, input.projectId, input.pluginId, scenario);
      if (input.edc !== void 0) scope.edc = input.edc;
      if (input.locale !== void 0) scope.locale = input.locale;
      const declaration = input.declaration ?? "consumes";
      const bind = buildBind({
        bindId: randomUUID10(),
        bindingEpoch,
        issuedAt,
        validUntil,
        scope,
        app: { appId: input.appId, appVersion: input.appVersion, releaseDigest: input.releaseDigest },
        snapshot: {
          context: resolvedSnapshot.context,
          records: resolvedSnapshot.records,
          snapshotDigest: resolvedSnapshot.snapshotDigest,
          total: resolvedSnapshot.total
        },
        ...release !== void 0 ? { release } : {},
        excluded,
        declaration
      });
      this.store.saveSnapshot(`binding:${bind.bindId}`, bind);
      if (requestKey !== void 0) this.store.saveSnapshot(requestKey, { contentDigest: contentDigest2, bindId: bind.bindId });
      return { ...bind, duplicate: false };
    });
  }
  /** B-02 getBinding：只读复核，不延长有效期；跨租户与不存在对无权限方不可区分（404 掩蔽）。 */
  getBinding(principal, input) {
    identifier(principal.actorId);
    if (!input || typeof input.bindId !== "string" || !input.bindId) throw new Error("KNOWLEDGE_BIND_NOT_FOUND");
    const bind = this.resolveBinding(input.bindId);
    if (!bind) throw new Error("KNOWLEDGE_BIND_NOT_FOUND");
    if (bind.scope.orgId !== (principal.orgId ?? "") || bind.scope.region !== (principal.region ?? "")) {
      throw new Error("KNOWLEDGE_BIND_NOT_FOUND");
    }
    if (input.bindDigest !== void 0 && input.bindDigest !== bind.bindDigest) {
      throw new Error("KNOWLEDGE_BIND_SCOPE_MISMATCH");
    }
    return bind;
  }
  /** B-03 revalidateBinding：派发前复核“这个绑定现在还能不能按原引用消费”；不改写已绑定 Run 的引用。 */
  revalidateBinding(principal, input) {
    const bind = this.getBinding(principal, { bindId: input.bindId, bindDigest: input.bindDigest });
    if (isExpired(bind)) return { valid: false, reason: "EXPIRED" };
    const affected = [];
    for (const ref of bind.snapshot.records) {
      if (this.store.releaseWithdrawal(ref.knowledgeId, ref.revision)) {
        affected.push({ knowledgeId: ref.knowledgeId, revision: ref.revision });
      }
    }
    if (affected.length) return { valid: false, reason: "WITHDRAWN_ENTRIES", affected };
    const current = this.store.releasePointer(bind.scope.pluginId, { orgId: bind.scope.orgId, region: bind.scope.region });
    return { valid: true, bindingEpoch: bind.bindingEpoch, currentReleaseVersion: current?.version ?? 0 };
  }
  /** M1-03：记录答案最终引用了哪些实际返回的修订。引用必须来自同一快照，未引用不冒称采纳。 */
  cite(context, runId, snapshot, refs, citedBy) {
    validateContext(context);
    identifier(runId);
    this.boundSnapshot(context, snapshot);
    const actor = citedBy ?? `plugin:${context.pluginId}`;
    identifier(actor);
    if (!Array.isArray(refs) || refs.length > 256) throw new Error("KNOWLEDGE_CITATION_INVALID");
    const byKey = new Map(snapshot.records.map((ref) => [`${ref.knowledgeId}@${ref.revision}`, ref]));
    const recorded = [];
    const existing = [];
    const rejected = [];
    for (const ref of refs) {
      if (!ref || typeof ref.knowledgeId !== "string" || !Number.isSafeInteger(ref.revision))
        throw new Error("KNOWLEDGE_CITATION_INVALID");
      identifier(ref.knowledgeId);
      const bound = byKey.get(`${ref.knowledgeId}@${ref.revision}`);
      if (!bound) {
        rejected.push({ knowledgeId: ref.knowledgeId, revision: ref.revision, reason: "NOT_IN_SNAPSHOT" });
        continue;
      }
      if (ref.contentDigest !== void 0 && ref.contentDigest !== bound.contentDigest) {
        rejected.push({ knowledgeId: ref.knowledgeId, revision: ref.revision, reason: "DIGEST_MISMATCH" });
        continue;
      }
      const key = this.store.recordCitation({
        runId,
        snapshotDigest: snapshot.snapshotDigest,
        knowledgeId: bound.knowledgeId,
        revision: bound.revision,
        contentDigest: bound.contentDigest,
        citedBy: actor,
        citedAt: (/* @__PURE__ */ new Date()).toISOString()
      }, { orgId: context.orgId ?? "default", region: context.region ?? "default" });
      if (key === "new") recorded.push(bound);
      else existing.push(bound);
    }
    const citedAt = (/* @__PURE__ */ new Date()).toISOString();
    for (const ref of recorded) {
      this.recordUsageFact({
        kind: "CITED",
        runId,
        roleId: actor,
        knowledge: { knowledgeId: ref.knowledgeId, revision: ref.revision },
        observedAt: citedAt,
        evidenceRef: `citation:${runId}:${ref.knowledgeId}@${ref.revision}`
      });
    }
    return { recorded, existing, rejected };
  }
  citations(context, runId) {
    validateContext(context);
    identifier(runId);
    return this.store.citationsForRun(runId, { orgId: context.orgId ?? "default", region: context.region ?? "default" });
  }
  /** 控制面只读供数：运行知识引用事实——一条引用对应一条；卡元数据切片与验证范围只在来源
   *  确有时给出（验证范围取该修订最新验证证据 validationsFor——in-process 与 cross-process
   *  两条激活路径都落在那里；证据缺失即缺省，不猜）。 */
  runCitationFacts(runId) {
    identifier(runId);
    return runCitationFactsOf(this.store.citationsForRun(runId), (knowledgeId, revision) => {
      const record = this.store.get(knowledgeId, revision);
      const evidence = this.store.validationsFor(knowledgeId, revision);
      return {
        cardMeta: record?.cardMeta ?? null,
        ...evidence.length > 0 ? { validationScope: evidence[evidence.length - 1].scope } : {}
      };
    });
  }
  /** 控制面只读供数：覆盖矩阵事实——全部 ACTIVE/CANDIDATE 记录（精简行查询，不受 500 条上限
   *  截断）按卡元数据展开；租户两行规则按可信主体收窄（带归属的记录必须一致，NULL 旧行保持可见）。 */
  coverageFacts(principal, filter = {}) {
    const tenant = this.principalTenant(principal);
    const wanted = filter.pluginIds !== void 0 && filter.pluginIds.length > 0 ? new Set(filter.pluginIds) : void 0;
    const rows = this.store.listStatesLean(["ACTIVE", "CANDIDATE"], tenant).filter((row) => wanted === void 0 || wanted.has(row.pluginId)).map((row) => ({
      ...row,
      state: row.state,
      cardMeta: row.cardMeta ?? null
    }));
    return coverageFactsOf(rows, (record) => {
      const validators = /* @__PURE__ */ new Set();
      for (const receipt of this.store.receiptsFor(record.knowledgeId, record.revision)) {
        const validatorId = this.store.validationRequest(receipt.requestId)?.validatorId;
        if (validatorId !== void 0) validators.add(validatorId);
      }
      return [...validators];
    });
  }
  /** 控制面只读供数：项目档案（检索口径：最新 confirmed 优先，无则最新 draft 并如实记状态）。 */
  projectProfile(projectId) {
    identifier(projectId);
    return this.store.profileForRetrieval(projectId);
  }
  // ================= L2 个人记忆（§5 preferences.* 操作合同） =================
  /** owner 永远从可信身份派生；租户来自身份断言（orgId/region），不从参数取。 */
  principalTenant(principal) {
    identifier(principal.actorId);
    if (principal.orgId !== void 0) identifier(principal.orgId);
    if (principal.region !== void 0) identifier(principal.region);
    return {
      ...principal.orgId !== void 0 ? { orgId: principal.orgId } : {},
      ...principal.region !== void 0 ? { region: principal.region } : {}
    };
  }
  /** 本人偏好清单：乙永远查不到甲的条目——查询键里的 owner 来自身份，API 没有 owner 参数可传。 */
  preferencesGetMine(principal, options = {}) {
    return preferencesGetMine(this.store, principal, options);
  }
  /** 保存偏好：值按封闭注册表 schema 校验；版本比较更新（同键过期修订拒绝，不用最后写入覆盖）。
   *  暂停中的键再次保存即恢复 ACTIVE（本人明确选择）。 */
  preferencesSetMine(principal, input) {
    return preferencesSetMine(this.store, principal, input);
  }
  preferencesPauseMine(principal, key, pluginId) {
    return preferencesPauseMine(this.store, principal, key, pluginId);
  }
  /** 删除=墓碑（值清理、备份恢复先重放墓碑）；重复删除幂等返回原墓碑。 */
  preferencesDeleteMine(principal, key, pluginId) {
    return preferencesDeleteMine(this.store, principal, key, pluginId);
  }
  /** 注入 Run 的受限引用：只含 key/pluginKey/revision，永不携带值（LearningBinding §4）。
   *  仅 ACTIVE 参与（PAUSED/DELETED 不注入）；全局键与插件覆盖都适用。 */
  preferencesForRunBinding(principal, pluginId) {
    return preferencesForRunBinding(this.store, principal, pluginId);
  }
  // ================= L2 私人方法草稿：私有记录，不当作事实或组织标准 =================
  personalDraftCreate(principal, input) {
    return personalDraftCreate(this.store, principal, input);
  }
  personalDraftsListMine(principal) {
    return personalDraftsListMine(this.store, principal);
  }
  personalDraftUpdateMine(principal, draftId, expectedRevision, patch) {
    return personalDraftUpdateMine(this.store, principal, draftId, expectedRevision, patch);
  }
  personalDraftDeleteMine(principal, draftId) {
    return personalDraftDeleteMine(this.store, principal, draftId);
  }
  // ================= L3 学习个案与提案（§5 learning.proposeFromCase 行为合同） =================
  /** 打开个案：幂等键 (tenant, pluginId, eventId, hypothesisKey)；重复打开返回原个案（duplicate=true）。 */
  learningCaseOpen(context, input) {
    return learningCaseOpen(this.store, context, input);
  }
  /** 个案清单：按上下文插件与租户过滤；PENDING/NO_REUSABLE 都是有效结局，不隐瞒。 */
  learningCases(context, options = {}) {
    return learningCases(this.store, context, options);
  }
  /** 个案处置：无需复用（NO_REUSABLE）与暂挂（PENDING）都是有效结局；已提案个案不可改判。 */
  learningCaseDispose(context, caseId, disposition, reason) {
    return learningCaseDispose(this.store, context, caseId, disposition, reason);
  }
  learningCaseVisible(context, caseId) {
    return learningCaseVisible(this.store, context, caseId);
  }
  /** 从个案提出公共候选：去项目化**新建**记录，不原地改可见性；拒绝直接 ACTIVE、拒绝携带项目身份。
   *  幂等：同幂等键同内容返回原 candidateRef；同键不同内容返回冲突（不用最后写入覆盖）。
   *  eventRef 用个案来源事件的真实 runId 与摘要（KA12），候选仍是 CANDIDATE，激活仍走 claims/coverage。 */
  proposeFromCase(context, principal, input) {
    return proposeFromCase(this.store, (context2, draft) => this.capture(context2, draft), context, principal, input);
  }
  /** KNW-16：shared/project 范围受控写入口——只委托 scope-promotion 模块（校验、去项目化、
   *  落候选、事件留据与幂等台账都在模块内；端口式，KnowledgeStore 结构兼容）。 */
  promoteScope(principal, input) {
    return promoteScope(this.store, principal, input);
  }
  /** 个案项目枚举（缺陷 b）：capture 报 LEARNING_CASE_NOT_FOUND 时给调用方可用的 projectId 值域。
   *  与个案清单不同——本方法**不做 projectId 掩蔽**（传错 projectId 的调用方恰恰需要看到正确值域）；
   *  只回项目标识与个案计数（标识级披露），不回个案正文/假设键。 */
  learningCaseProjects(context, options = {}) {
    validateContext(context);
    return this.store.learningCaseProjectStats(
      { orgId: context.orgId, region: context.region },
      context.pluginId,
      options.status,
      context.projectId
    );
  }
  // ================= v11 DVP 母本模板注册表（缺陷 c：跨轮资产，版本化托管） =================
  /** 部署级模板租户：模板是插件资产（计划 §6），仅在调用方未显式给租户时兜底；
   *  显式租户的隔离语义不变（跨租户读取仍互不可见）。 */
  templateTenant;
  setTemplateTenant(scope) {
    this.templateTenant = scope ? { orgId: scope.orgId ?? "", region: scope.region ?? "" } : void 0;
  }
  /** H01-02/REG-03②：租户一致性闸——部署声明模板租户后，注册/固定必须落在同一租户键。
   *  否则控制面按主体租户写（如 acme/eu）、生成端按部署租户读（''/''），注册成功却永远 EMPTY。 */
  assertTemplateTenant(principal) {
    const configured = this.templateTenant;
    if (!configured) return;
    const orgId = principal.orgId ?? "";
    const region = principal.region ?? "";
    if (orgId !== configured.orgId || region !== configured.region) {
      throw new Error(
        `TEMPLATE_TENANT_MISMATCH: \u4E3B\u4F53\u79DF\u6237 ${orgId}/${region} \u4E0E\u90E8\u7F72\u6A21\u677F\u79DF\u6237 ${configured.orgId}/${configured.region} \u4E0D\u4E00\u81F4`
      );
    }
  }
  /** 注册（晋升）新模板版本：同指纹去重返回既有版本；版本按租户+插件单调递增，逐版本不可变。
   *  操作者/控制面动作（生成端模型无注册入口）：principal 记入 registered_by 留账。 */
  templateRegister(principal, input) {
    if (principal.kind !== "operator") throw new Error("TEMPLATE_FORBIDDEN: \u6A21\u677F\u6CE8\u518C\u4EC5\u9650\u64CD\u4F5C\u8005\u4E3B\u4F53");
    identifier(principal.actorId);
    this.assertTemplateTenant(principal);
    if (!input || typeof input.pluginId !== "string" || !input.pluginId.trim()) throw new Error("TEMPLATE_PLUGIN_ID_REQUIRED");
    if (typeof input.assetBase64 !== "string" || !input.assetBase64) throw new Error("TEMPLATE_ASSET_REQUIRED");
    if (input.assetBase64.length > TEMPLATE_MAX_BASE64_CHARS) throw new Error("TEMPLATE_ASSET_TOO_LARGE");
    if (!/^[A-Za-z0-9+/=\r\n]+$/.test(input.assetBase64)) throw new Error("TEMPLATE_ASSET_INVALID_BASE64");
    let asset;
    try {
      asset = Buffer.from(input.assetBase64, "base64");
    } catch {
      throw new Error("TEMPLATE_ASSET_INVALID_BASE64");
    }
    if (!asset.length) throw new Error("TEMPLATE_ASSET_REQUIRED");
    if (asset.length > TEMPLATE_MAX_ASSET_BYTES) throw new Error("TEMPLATE_ASSET_TOO_LARGE");
    const sha2562 = createHash10("sha256").update(asset).digest("hex");
    if (input.sha256 !== void 0 && input.sha256 !== sha2562) throw new Error("TEMPLATE_DIGEST_MISMATCH");
    for (const field of ["sourceProject", "note"]) {
      const value = input[field];
      if (value !== void 0 && (typeof value !== "string" || value.length > 200)) throw new Error("TEMPLATE_META_INVALID");
    }
    const tenant = { orgId: principal.orgId, region: principal.region };
    const result = this.store.templateInsert({
      pluginId: input.pluginId,
      orgId: tenant.orgId ?? "",
      region: tenant.region ?? "",
      sha256: sha2562,
      asset,
      ...input.sourceProject !== void 0 ? { sourceProject: input.sourceProject } : {},
      ...input.note !== void 0 ? { note: input.note } : {},
      registeredBy: principal.actorId,
      registeredAt: (/* @__PURE__ */ new Date()).toISOString()
    });
    const resolved = this.store.templateResolveLatest(tenant, input.pluginId);
    return {
      version: result.version,
      sha256: sha2562,
      duplicate: result.duplicate,
      pinnedVersion: resolved?.pinnedVersion ?? null
    };
  }
  /** 解析生效模板：pin 优先，否则最新版；空注册表返回 undefined（插件端显式报错，不静默降级）。 */
  templateLatest(context) {
    const resolved = this.store.templateResolveLatest(
      { orgId: context.orgId ?? this.templateTenant?.orgId ?? "", region: context.region ?? this.templateTenant?.region ?? "" },
      context.pluginId
    );
    if (!resolved) return void 0;
    const { record, pinnedVersion } = resolved;
    return {
      version: record.version,
      sha256: record.sha256,
      assetBase64: record.asset.toString("base64"),
      ...record.sourceProject !== void 0 ? { sourceProject: record.sourceProject } : {},
      registeredAt: record.registeredAt,
      pinnedVersion
    };
  }
  templateList(context) {
    return this.store.templateList(
      { orgId: context.orgId ?? this.templateTenant?.orgId ?? "", region: context.region ?? this.templateTenant?.region ?? "" },
      context.pluginId
    );
  }
  /** pin/unpin：把生效版本固定到指定版本（回退/防坏晋升），null 解除固定恢复跟随最新。操作者动作。 */
  templatePin(principal, input) {
    if (principal.kind !== "operator") throw new Error("TEMPLATE_FORBIDDEN: \u6A21\u677F\u56FA\u5B9A\u4EC5\u9650\u64CD\u4F5C\u8005\u4E3B\u4F53");
    identifier(principal.actorId);
    this.assertTemplateTenant(principal);
    if (!input || typeof input.pluginId !== "string" || !input.pluginId.trim()) throw new Error("TEMPLATE_PLUGIN_ID_REQUIRED");
    if (input.version !== null && (!Number.isInteger(input.version) || input.version < 1)) throw new Error("TEMPLATE_VERSION_INVALID");
    this.store.templateSetPin({ orgId: principal.orgId, region: principal.region }, input.pluginId, input.version);
    return { pinnedVersion: input.version };
  }
  // ================= L3 发布清单（§4 KnowledgeRelease / §5 release.* 行为合同） =================
  /** 发布：entries 必须是本插件、本租户、当前 ACTIVE 的修订；清单不可变（内容寻址），
   *  当前指针按 expectedVersion 原子切换。发布角色（授权在控制面）决定目标受众，不凭模型评分放行。
   *  H04-01：组织发布策略；缺省时未签署 → 自动晋级与缩减一律失败关闭。 */
  publishRelease(principal, input, policy) {
    if (policy !== void 0 && this.releasePolicy !== void 0) {
      throw new Error("RELEASE_POLICY_OVERRIDE_NOT_ALLOWED");
    }
    const effective = policy ?? this.releasePolicy;
    if (this.enforceReleasePolicy && !effective) throw new Error("RELEASE_POLICY_MISSING");
    return publishRelease(this.store, principal, input, effective, this.enforceReleasePolicy);
  }
  /** H04-01：发布阶段推进（STAGED→SHADOW→CANARY→ACTIVE）；未签策略/指标退化/样本不足一律失败关闭。
   *  REG-02：阶段推进是治理动作——必须带 operator 主体（此前无主体参数，任何进程内调用方都可推进）；
   *  策略缺省取部署声明的组织策略，强制模式下无策略拒绝，逐调用策略的口子同 publishRelease 封死。 */
  advanceReleaseStage(principal, releaseId, from, input, policy) {
    assertReleaseAuthority(principal, "advance");
    if (policy !== void 0 && this.releasePolicy !== void 0) {
      throw new Error("RELEASE_POLICY_OVERRIDE_NOT_ALLOWED");
    }
    const effective = policy ?? this.releasePolicy;
    if (this.enforceReleasePolicy && !effective) throw new Error("RELEASE_POLICY_MISSING");
    const release = this.store.releaseGet(releaseId);
    if (!release) throw new Error("RELEASE_NOT_FOUND");
    const result = advanceReleaseStage(release, from, input, effective);
    const advanced = this.store.releaseSetStage(releaseId, from, result.stage);
    if (!advanced) throw new Error("RELEASE_STAGE_STALE");
    return result;
  }
  /** 撤回：先阻止新取用（台账逐条失效），返回影响范围供控制面列出待复核 Run；不改写历史事实。 */
  withdrawRelease(principal, releaseId, reason, code = "OTHER") {
    return withdrawRelease(this.store, principal, releaseId, reason, code);
  }
  /** 回滚：只切换到仍获准（CURRENT）的清单；撤回条目不因回滚复活（台账继续生效）。 */
  rollbackRelease(principal, input) {
    return rollbackRelease(this.store, principal, input);
  }
  releasesList(principal, input) {
    return releasesList(this.store, principal, input);
  }
  releasePointerInfo(principal, pluginId) {
    return releasePointerInfo(this.store, principal, pluginId);
  }
  /** 读取单个发布（租户掩蔽：跨租户与不存在对无权限方不可区分）。 */
  getRelease(principal, releaseId) {
    return getRelease(this.store, principal, releaseId);
  }
  /** H03-04 审核面：候选只读清单（CANDIDATE/ACTIVE，租户可见范围内）。 */
  reviewCandidates(principal, context, options = {}) {
    return reviewCandidates(this.store, context, options);
  }
  /** H03-04 审核面：操作者验收命令（证据闸 + 单事务激活；模型无 Principal 可传，不能自批）。 */
  acceptReviewCandidate(principal, context, candidateId, expectedRevision) {
    return acceptReviewCandidate(this.store, context, principal, candidateId, expectedRevision);
  }
  /** Runs installed actual tests, binds their results to the exact candidate, and activates only when
   *  every claim the knowledge declares is covered by the installed suite. A suite without coverage is a
   *  tool-regression check: its receipt is recorded, but the knowledge stays CANDIDATE.
   *
   *  D29 legacy 收口：这是 D23 回执链路之外的进程内激活入口。调用方带 Principal 时按 kind 收口
   *  （只有独立验证执行域 kind='validator' 可以激活；operator/agent/service 一律
   *  KNOWLEDGE_ACTIVATION_NOT_ALLOWED，不写任何激活状态）。不带 Principal 的四参调用只保留给
   *  部署装配的可信进程内代码（唯一写者进程/验收入口脚本）；模型与员工面没有 Principal 可传，
   *  工具面 platform_knowledge_validate 固定以 agent 主体调用（见 cordis.ts），因此不可能自激活。 */
  validationDeps() {
    return {
      get: (context, id, revision) => this.get(context, id, revision),
      suites: this.suites,
      resolveSuite: (pluginId, validatorId, record) => this.resolveSuite(pluginId, validatorId, record)
    };
  }
  /** 有界执行待验证候选：V-01 → 已安装套件 → V-02 → V-03。激活由 V-02 事务完成，不触发发布。 */
  async drainValidationTasks(options = {}) {
    return drainValidationTasks(this.store, this.validationDeps(), options);
  }
  /** 验证任务台账（operator/service 可见；按租户过滤，不返回候选正文）。 */
  validationTasks(principal, options = {}) {
    const kind = principal.kind ?? "agent";
    if (kind !== "operator" && kind !== "service") throw new Error("KNOWLEDGE_VALIDATION_FORBIDDEN");
    const limit = Number.isSafeInteger(options.limit) && options.limit > 0 ? Math.min(options.limit, 500) : 50;
    return this.store.validationTasks(limit).filter((task) => (principal.orgId === void 0 || principal.orgId === task.orgId) && (principal.region === void 0 || principal.region === task.region));
  }
  /** KNW-11：项目业务负责人映射端口（部署装配方注入；置 undefined = 未配置，一律待裁定）。 */
  businessOwnerResolver;
  setBusinessOwnerResolver(resolver) {
    this.businessOwnerResolver = resolver;
  }
  /** KNW-10：验证镜头查看者名册端口（部署装配方注入；置 undefined = 未配置，一律拒绝）。 */
  lensViewerResolver;
  setLensViewerResolver(resolver) {
    this.lensViewerResolver = resolver;
  }
  /** KNW-10：验证镜头读取——获本案授权的验证角色经专门镜头读取候选修订并留据；生产检索不受影响。 */
  readCandidate(principal, input) {
    const store = this.store;
    return readCandidate(
      {
        get: (id, revision) => store.get(id, revision),
        event: (id, revision, operation, details) => store.event(id, revision, operation, details),
        viewerResolver: this.lensViewerResolver,
        now: () => (/* @__PURE__ */ new Date()).toISOString()
      },
      principal,
      input
    );
  }
  /** KNW-11：登记具名业务负责人绑定（项目 × 用途）；只有 operator 可写，boundBy 取发起主体。 */
  bindBusinessOwner(principal, input) {
    if ((principal.kind ?? "agent") !== "operator") throw new Error("KNOWLEDGE_BUSINESS_OWNER_FORBIDDEN");
    return this.store.businessOwners.bind({ ...input, boundBy: principal.actorId }, (/* @__PURE__ */ new Date()).toISOString());
  }
  /** KNW-11：按项目/用途查询负责人绑定；operator/service 可读，agent 一律拒绝。 */
  businessOwnerBindings(principal, filter = {}) {
    const kind = principal.kind ?? "agent";
    if (kind !== "operator" && kind !== "service") throw new Error("KNOWLEDGE_BUSINESS_OWNER_FORBIDDEN");
    return this.store.businessOwners.list(filter);
  }
  /** KNW-11：业务裁定通道——具名业务负责人以 A1 决定包把 project_decision 修订裁为 ACTIVE 并登记消费许可。 */
  decideBusinessActivation(principal, input) {
    const store = this.store;
    return applyBusinessDecision(
      {
        recordOf: (knowledgeId, revision) => store.get(knowledgeId, revision),
        // 部署装配的 resolver 优先；未装配时读具名负责人绑定表（按裁定用途匹配）。
        projectOwnersOf: (projectId, purpose) => this.businessOwnerResolver?.(projectId) ?? store.businessOwners.ownersFor(projectId, purpose),
        lifecycleOf: (knowledgeId, revision) => store.consumption.lifecycleGet(knowledgeId, revision),
        lifecyclePut: (record) => store.consumption.lifecyclePut(record),
        licenseInsert: (knowledgeId, license, createdAt) => {
          const existing = store.consumption.licenseList(knowledgeId, license.revision).find((row) => row.license.subject === license.subject && row.license.purpose === license.purpose);
          return store.consumption.licenseInsert(knowledgeId, existing ? { ...license, notBefore: existing.license.notBefore } : license, createdAt);
        },
        activate: (id, revision, details) => store.setState(id, revision, "ACTIVE", details),
        notePending: (id, revision, details) => store.event(id, revision, "BUSINESS_DECISION_PENDING", details),
        now: () => (/* @__PURE__ */ new Date()).toISOString()
      },
      principal,
      input
    );
  }
  async validate(context, id, revision, validatorId, principal) {
    return validate(this.store, this.validationDeps(), context, id, revision, validatorId, principal);
  }
  /** KA13：为已安装套件签发跨进程验证请求；候选与套件摘要都从 store 读取，不接受模型自报。 */
  createValidationRequestFor(context, id, revision, validatorId, actor, executionEpoch = 1) {
    return createValidationRequestFor(this.store, this.validationDeps(), context, id, revision, validatorId, actor, executionEpoch);
  }
  validateWithReceipt(context, id, revision, request, receipt, allowedExecutors) {
    return validateWithReceipt(this.store, this.validationDeps(), context, id, revision, request, receipt, allowedExecutors);
  }
  /** V-01 issueValidationRequest：中心签发请求并附一次性回执权限。 */
  issueValidationRequest(principal, input) {
    return issueValidationRequest(this.store, this.validationDeps(), principal, input);
  }
  /** V-02 applyValidationReceipt：一次性回执核验 + 事务内 CAS 激活。 */
  applyValidationReceipt(principal, input) {
    return applyValidationReceipt(this.store, this.validationDeps(), principal, input);
  }
  /** V-03 queryValidationOutcome：只增不改的结局投影（ANALYSED/NO_OUTPUT/CANDIDATE/RETRY）。 */
  queryValidationOutcome(principal, input) {
    return queryValidationOutcome(this.store, this.validationDeps(), principal, input);
  }
  /** Learning/validation event feed for one knowledge id; visibility is enforced before any row loads. */
  events(context, knowledgeId, offset = 0, limit = 50) {
    validateContext(context);
    identifier(knowledgeId);
    this.get(context, knowledgeId);
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      throw new Error("KNOWLEDGE_PAGE_INVALID");
    const items = this.store.recentEvents(knowledgeId, offset, limit);
    return { items, total: this.store.countEvents(knowledgeId), offset };
  }
  /** KA14：检查运行快照所绑定的知识引用是否已被撤回/冲突/替代，便于工作台如实提示重新评估。
   *  不修改快照、不改写历史；运行事实仍由控制面拥有。 */
  checkSnapshotImpact(context, snapshot) {
    validateContext(context);
    const affected = [];
    let unchanged = 0;
    for (const ref of snapshot.records ?? []) {
      if (typeof ref?.knowledgeId !== "string" || !Number.isSafeInteger(ref.revision)) continue;
      let current;
      try {
        current = this.get(context, ref.knowledgeId);
      } catch {
        unchanged++;
        continue;
      }
      if (current.state === "REVOKED" || current.state === "CONFLICT" || current.revision > ref.revision)
        affected.push({
          knowledgeId: ref.knowledgeId,
          boundRevision: ref.revision,
          currentState: current.state,
          currentRevision: current.revision
        });
      else unchanged++;
    }
    return { affected, unchanged };
  }
  // ================= L01-B/C 经验反馈 / 评估 / 学习运行时开关 =================
  /** 学习闭环状态：无标志行 = ENABLED（既有部署行为不变）。 */
  learningState() {
    const flag = this.store.flags("learning");
    return {
      enabled: flag?.value !== "DISABLED",
      ...flag?.code !== void 0 ? { code: flag.code } : {},
      ...flag ? { updatedBy: flag.updatedBy, updatedAt: flag.updatedAt } : {},
      events: this.store.flagEvents("learning", 20)
    };
  }
  /** 停用/恢复学习闭环：仅 operator 主体；停用期间 capture/反馈失败关闭（LEARNING_DISABLED），
   *  检索、验证、消费、快照与发布继续工作——停用学习不得阻断普通任务。 */
  setLearningEnabled(principal, enabled, code = "OPERATOR_REQUEST") {
    if (principal.kind !== "operator") throw new Error("LEARNING_FLAG_PRINCIPAL_INVALID");
    if (typeof enabled !== "boolean") throw new Error("LEARNING_FLAG_VALUE_INVALID");
    const parsed = validateLearningFlagCode(code);
    this.store.transaction(
      () => this.store.flagSet("learning", enabled ? "ENABLED" : "DISABLED", principal.actorId, (/* @__PURE__ */ new Date()).toISOString(), parsed)
    );
  }
  tenantFlagKey(tenant) {
    if (tenant.orgId !== void 0) identifier(tenant.orgId);
    if (tenant.region !== void 0) identifier(tenant.region);
    if (tenant.orgId === void 0 && tenant.region === void 0) throw new Error("LEARNING_FLAG_TENANT_REQUIRED");
    return `learning@${tenant.orgId ?? ""}@${tenant.region ?? ""}`;
  }
  /** 组织级学习开关：租户键优先于全局键；未设置租户键时回落全局。 */
  setTenantLearningEnabled(principal, tenant, enabled, code = "OPERATOR_REQUEST") {
    if (principal.kind !== "operator") throw new Error("LEARNING_FLAG_PRINCIPAL_INVALID");
    if (typeof enabled !== "boolean") throw new Error("LEARNING_FLAG_VALUE_INVALID");
    const parsed = validateLearningFlagCode(code);
    const key = this.tenantFlagKey(tenant);
    this.store.transaction(
      () => this.store.flagSet(key, enabled ? "ENABLED" : "DISABLED", principal.actorId, (/* @__PURE__ */ new Date()).toISOString(), parsed)
    );
  }
  tenantLearningState(tenant) {
    const key = this.tenantFlagKey(tenant);
    const tenantFlag = this.store.flags(key);
    if (tenantFlag) {
      return {
        enabled: tenantFlag.value !== "DISABLED",
        scope: "tenant",
        ...tenantFlag.code !== void 0 ? { code: tenantFlag.code } : {},
        ...tenantFlag.updatedAt !== void 0 ? { updatedAt: tenantFlag.updatedAt } : {}
      };
    }
    const global = this.store.flags("learning");
    return {
      enabled: global?.value !== "DISABLED",
      scope: "global",
      ...global?.code !== void 0 ? { code: global.code } : {},
      ...global?.updatedAt !== void 0 ? { updatedAt: global.updatedAt } : {}
    };
  }
  ensureLearningEnabled(context) {
    if (context.orgId !== void 0 || context.region !== void 0) {
      const tenantFlag = this.store.flags(`learning@${context.orgId ?? ""}@${context.region ?? ""}`);
      if (tenantFlag) {
        if (tenantFlag.value === "DISABLED") throw new Error("LEARNING_DISABLED");
        return;
      }
    }
    if (this.store.flags("learning")?.value === "DISABLED") throw new Error("LEARNING_DISABLED");
  }
  /** 反馈账本：RETRIEVED/USED 是调用方陈述（必须带 runId 审计引用）；VALIDATED 必须命中该修订
   *  已应用的独立验证回执（ACTIVATED），工具成功或模型自评无法产生；CORRECTED 仅 operator 可记。
   *  账本无自由文本通道，敏感失败样本不能借反馈回灌经验库。 */
  /** KNW-05：成功轮个案预算闸；作用域 = 租户|区域|插件，容量取构造选项。 */
  learningBudgetGate(context) {
    const scopeId = `${context.orgId ?? ""}|${context.region ?? ""}|${context.pluginId}`;
    return this.store.learningBudgetGate(scopeId, this.learningBudgetTotalCases);
  }
  /** KNW-13：一条知识使用事实入账。给出时间与回执引用才算可观测，否则按未知落库。 */
  recordUsageFact(input) {
    const observation = input.observedAt !== void 0 && input.evidenceRef !== void 0 ? { observed: true, at: input.observedAt, evidenceRef: input.evidenceRef } : { observed: false };
    const fact = buildUsageFact({
      factId: randomUUID10(),
      kind: input.kind,
      runId: input.runId,
      roleId: input.roleId,
      ...input.knowledge !== void 0 ? { knowledge: input.knowledge } : {},
      ...input.artifact !== void 0 ? { artifact: input.artifact } : {},
      ...input.scope !== void 0 ? { scope: input.scope } : {},
      observation
    });
    if (!fact) throw new Error("USAGE_FACT_INVALID");
    this.store.usageFactRecord(fact);
  }
  /** KNW-23：一次检索调用的账（query/filters、绑定、命中与装入清单）。
   *  只记标识与选项：知识正文不落账；未声明的维度留空，不按默认值补齐。 */
  recordRetrievalCall(runId, options, result, meta) {
    this.store.retrievalCallRecord(
      buildRetrievalCall({
        callId: randomUUID10(),
        runId,
        roleId: options.viewerKind ?? "agent",
        ...meta.bindId !== void 0 ? { bindId: meta.bindId } : {},
        snapshotDigest: meta.snapshotDigest,
        ...options.query !== void 0 ? { query: options.query } : {},
        filters: {
          ...options.topics !== void 0 ? { topics: [...options.topics] } : {},
          ...options.states !== void 0 ? { states: [...options.states] } : {},
          ...options.scenarioFamilies !== void 0 ? { scenarioFamilies: [...options.scenarioFamilies] } : {},
          ...options.viewerKind !== void 0 ? { viewerKind: options.viewerKind } : {},
          ...options.jurisdiction !== void 0 ? { jurisdiction: options.jurisdiction } : {},
          ...options.offset !== void 0 ? { offset: options.offset } : {},
          ...options.limit !== void 0 ? { limit: options.limit } : {},
          ...options.budget !== void 0 ? { budget: options.budget } : {},
          ...options.scope !== void 0 ? { scope: options.scope } : {}
        },
        resultDigest: result.resultDigest,
        hits: result.items.map((item) => ({ knowledgeId: item.knowledgeId, revision: item.revision })),
        loaded: (result.contextAssembly?.loaded ?? []).map((item) => ({
          knowledgeId: item.knowledgeId,
          revision: item.revision
        })),
        at: (/* @__PURE__ */ new Date()).toISOString()
      })
    );
  }
  /** KNW-23：按 Run 读回检索调用账（只读）。 */
  retrievalCalls(runId) {
    identifier(runId);
    return this.store.retrievalCallsFor(runId);
  }
  /** KNW-13：固定读命中/装入事实——被检索与装入上下文分开记，命中未使用可从账本拆分。 */
  recordRetrievalUsageFacts(runId, result, options) {
    const roleId = options.viewerKind ?? "agent";
    const at = (/* @__PURE__ */ new Date()).toISOString();
    for (const item of result.items) {
      this.recordUsageFact({
        kind: "RECALLED",
        runId,
        roleId,
        knowledge: { knowledgeId: item.knowledgeId, revision: item.revision },
        ...options.scope !== void 0 ? { scope: options.scope } : {},
        observedAt: at,
        evidenceRef: `retrieval:${result.resultDigest}`
      });
    }
    for (const entry of result.contextAssembly?.loaded ?? []) {
      this.recordUsageFact({
        kind: "CONTEXT_LOADED",
        runId,
        roleId,
        knowledge: { knowledgeId: entry.knowledgeId, revision: entry.revision },
        ...options.scope !== void 0 ? { scope: options.scope } : {},
        observedAt: at,
        evidenceRef: `context-assembly:${result.resultDigest}`
      });
    }
  }
  feedbackDeps() {
    return {
      get: (context, id, revision) => this.get(context, id, revision),
      visible: (context, record) => this.visible(context, record),
      ensureLearningEnabled: (context) => this.ensureLearningEnabled(context),
      autoRecallThreshold: this.autoRecallThreshold
    };
  }
  recordFeedback(context, principal, input) {
    const result = recordFeedback(this.store, this.feedbackDeps(), context, principal, input);
    const usageKind = input.kind === "RETRIEVED" ? "RECALLED" : input.kind === "CORRECTED" ? "HUMAN_CORRECTED" : input.kind === "VALIDATED" ? "FINAL_OUTCOME" : void 0;
    if (!result.duplicate && usageKind !== void 0 && input.runId !== void 0) {
      this.recordUsageFact({
        kind: usageKind,
        runId: input.runId,
        roleId: principal.kind ?? "agent",
        knowledge: { knowledgeId: input.knowledgeId, revision: input.revision },
        observedAt: result.feedback.recordedAt,
        evidenceRef: `feedback:${result.feedback.feedbackId}`
      });
    }
    return result;
  }
  /** 账本分页：先做可见性判定，再加载任何反馈行。 */
  feedback(context, knowledgeId, options = {}) {
    return feedback(this.store, this.feedbackDeps(), context, knowledgeId, options);
  }
  // ── L01-B/C 收口：再验证请求（治理动作） + 运行使用聚合（跨服务读取的显式通道） ─────────
  /** 提出再验证请求：附着到具体修订；同一目标的 OPEN 请求幂等。操作者治理动作，agent 不可发起。 */
  requestRevalidation(context, principal, input) {
    return requestRevalidation(this.store, this.feedbackDeps(), context, principal, input);
  }
  /** 再验证请求列表：可见性先于加载；行按租户/插件过滤。 */
  revalidationRequests(context, options = {}) {
    return revalidationRequests(this.store, this.feedbackDeps(), context, options);
  }
  /** 人工关闭（已人工复核）：仅 operator；目标必须可见。 */
  resolveRevalidation(context, requestId, principal) {
    resolveRevalidation(this.store, this.feedbackDeps(), context, requestId, principal);
  }
  /** 控制面在 Run 终态推送的聚合使用账：只有 runId/目标/结局枚举，绝无业务内容或项目标识。
   *  这是评估“失败率/纠后使用”所需的跨服务读取通道（L01-C §7.3），以 L01 允许的审计关系形式存在。 */
  recordRunKnowledgeUsage(principal, input) {
    identifier(principal.actorId);
    if (principal.kind !== "service") throw new Error("KNOWLEDGE_RUN_USAGE_NOT_ALLOWED");
    identifier(input.runId);
    if (!Array.isArray(input.usages) || input.usages.length === 0 || input.usages.length > 256)
      throw new Error("KNOWLEDGE_RUN_USAGE_INVALID");
    const rows = [];
    for (const usage of input.usages) {
      identifier(usage.knowledgeId);
      if (!Number.isSafeInteger(usage.revision) || usage.revision < 1) throw new Error("KNOWLEDGE_RUN_USAGE_INVALID");
      if (!["SUCCEEDED", "FAILED", "CANCELLED", "UNKNOWN"].includes(usage.outcome))
        throw new Error("KNOWLEDGE_RUN_USAGE_INVALID");
      const record = this.store.get(usage.knowledgeId, usage.revision);
      if (!record) throw new Error("KNOWLEDGE_NOT_FOUND");
      rows.push({
        runId: input.runId,
        knowledgeId: usage.knowledgeId,
        revision: usage.revision,
        outcome: usage.outcome,
        recordedAt: (/* @__PURE__ */ new Date()).toISOString()
      });
    }
    this.store.runUsageUpsert(rows);
    for (const row of rows) {
      this.recordUsageFact({
        kind: "FINAL_OUTCOME",
        runId: row.runId,
        roleId: "service",
        knowledge: { knowledgeId: row.knowledgeId, revision: row.revision },
        ...input.scope !== void 0 ? { scope: input.scope } : {},
        observedAt: row.recordedAt,
        evidenceRef: `run-usage:${row.runId}:${row.outcome}`
      });
    }
    return { recorded: rows.length };
  }
  /** KT-3：规则级采用账的受控写入面。只接受服务身份（控制面/评分端），只收标识与摘要：
   *  规则 id、知识目标 + 内容摘要、产物 locator（sha256/page/rowKey）与矩阵摘要；
   *  不接受规则正文、产物内容或模型自报的 used/validated 结论。
   *  引用校验：`knowledgeId@revision` 必须存在且 `contentDigest` 与当前记录一致——越快照/过期修订
   *  一律拒绝（`KNOWLEDGE_REF_NOT_IN_SNAPSHOT` / `KNOWLEDGE_REF_DIGEST_MISMATCH`）。 */
  recordRunRuleUsage(principal, input) {
    identifier(principal.actorId);
    if (principal.kind !== "service") throw new Error("KNOWLEDGE_RUN_USAGE_NOT_ALLOWED");
    identifier(input.runId);
    if (typeof input.matrixDigest !== "string" || !/^[a-f0-9]{64}$/.test(input.matrixDigest))
      throw new Error("KNOWLEDGE_RUN_RULE_USAGE_INVALID");
    if (!Array.isArray(input.rules) || input.rules.length === 0 || input.rules.length > 512)
      throw new Error("KNOWLEDGE_RUN_RULE_USAGE_INVALID");
    const at = (/* @__PURE__ */ new Date()).toISOString();
    const rows = [];
    const seenRules = /* @__PURE__ */ new Set();
    for (const rule of input.rules) {
      identifier(rule.ruleId);
      if (seenRules.has(rule.ruleId)) throw new Error("KNOWLEDGE_RUN_RULE_USAGE_INVALID");
      seenRules.add(rule.ruleId);
      const artifact = rule.artifactRef ?? null;
      if (artifact !== null) {
        if (typeof artifact.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(artifact.sha256) || typeof artifact.page !== "string" || !artifact.page || typeof artifact.rowKey !== "string" || !artifact.rowKey) throw new Error("KNOWLEDGE_RUN_RULE_USAGE_INVALID");
      }
      if (!Array.isArray(rule.knowledgeRefs) || rule.knowledgeRefs.length > 64)
        throw new Error("KNOWLEDGE_RUN_RULE_USAGE_INVALID");
      for (const ref of rule.knowledgeRefs) {
        identifier(ref.knowledgeId);
        if (!Number.isSafeInteger(ref.revision) || ref.revision < 1) throw new Error("KNOWLEDGE_RUN_RULE_USAGE_INVALID");
        if (typeof ref.contentDigest !== "string" || !/^[a-f0-9]{64}$/.test(ref.contentDigest))
          throw new Error("KNOWLEDGE_RUN_RULE_USAGE_INVALID");
        const record = this.store.get(ref.knowledgeId, ref.revision);
        if (!record) throw new Error("KNOWLEDGE_REF_NOT_IN_SNAPSHOT");
        if (record.contentDigest !== ref.contentDigest) throw new Error("KNOWLEDGE_REF_DIGEST_MISMATCH");
        rows.push({
          runId: input.runId,
          ruleId: rule.ruleId,
          matrixDigest: input.matrixDigest,
          artifactSha256: artifact?.sha256 ?? null,
          page: artifact?.page ?? null,
          rowKey: artifact?.rowKey ?? null,
          knowledgeId: ref.knowledgeId,
          revision: ref.revision,
          contentDigest: ref.contentDigest,
          recordedAt: at
        });
      }
    }
    this.store.runRuleUsageUpsert(rows);
    for (const row of rows) {
      if (!row.artifactSha256) continue;
      this.recordUsageFact({
        kind: "ARTIFACT_ADOPTED",
        runId: row.runId,
        roleId: "service",
        knowledge: { knowledgeId: row.knowledgeId, revision: row.revision },
        artifact: { artifactId: `sha256:${row.artifactSha256}`, revision: 0 },
        observedAt: row.recordedAt,
        evidenceRef: `rule-usage:${row.runId}:${row.ruleId}`
      });
    }
    return { recorded: rows.length, rules: seenRules.size };
  }
  /** KT-3：规则级采用账读取（评审/评分端）。只读，不改运行事实。 */
  runRuleUsage(principal, input) {
    identifier(principal.actorId);
    identifier(input.runId);
    const rows = this.store.runRuleUsageFor(input.runId);
    const byRule = /* @__PURE__ */ new Map();
    let recordedAt = null;
    for (const row of rows) {
      const entry = byRule.get(row.ruleId) ?? {
        ruleId: row.ruleId,
        matrixDigest: row.matrixDigest,
        artifactRef: row.artifactSha256 && row.page && row.rowKey ? { sha256: row.artifactSha256, page: row.page, rowKey: row.rowKey } : null,
        knowledgeRefs: []
      };
      entry.knowledgeRefs.push({ knowledgeId: row.knowledgeId, revision: row.revision, contentDigest: row.contentDigest });
      byRule.set(row.ruleId, entry);
      if (recordedAt === null || row.recordedAt < recordedAt) recordedAt = row.recordedAt;
    }
    return { runId: input.runId, rules: [...byRule.values()], recordedAt };
  }
  /** 评估报告：只报告账本与回执可度量的事实（采用率、纠正率、验证通过率）。
   *  同类失败复发率/回归需要控制面 Run 历史与独立评测，本方法不伪造这些指标。 */
  evaluationReport(principal, input) {
    const tenant = this.principalTenant(principal);
    identifier(input.pluginId);
    const records = this.store.scoped(input.pluginId, void 0, tenant);
    const latest = /* @__PURE__ */ new Map();
    for (const record of records) if (!latest.has(record.knowledgeId)) latest.set(record.knowledgeId, record);
    const totalsFeedback = { RETRIEVED: 0, USED: 0, VALIDATED: 0, CORRECTED: 0 };
    const totalsUsage = { runs: 0, succeeded: 0, failed: 0, cancelled: 0, unknown: 0 };
    let receipts = 0;
    let activated = 0;
    const items = [...latest.values()].map((record) => {
      const feedback2 = this.store.feedbackCounts(record.knowledgeId, record.revision);
      const applied = this.store.receiptsFor(record.knowledgeId, record.revision);
      const targetActivated = applied.filter((receipt) => receipt.outcome === "ACTIVATED").length;
      for (const kind of ["RETRIEVED", "USED", "VALIDATED", "CORRECTED"]) totalsFeedback[kind] += feedback2[kind];
      receipts += applied.length;
      activated += targetActivated;
      const usage = this.store.runUsageFor(record.knowledgeId, record.revision);
      totalsUsage.runs += usage.runs;
      totalsUsage.succeeded += usage.succeeded;
      totalsUsage.failed += usage.failed;
      totalsUsage.cancelled += usage.cancelled;
      totalsUsage.unknown += usage.unknown;
      const revalidationOpen = this.store.revalidationOpenTargets([
        { knowledgeId: record.knowledgeId, revision: record.revision }
      ]).size > 0;
      return {
        knowledgeId: record.knowledgeId,
        revision: record.revision,
        state: record.state,
        feedback: feedback2,
        adoptionRate: feedback2.RETRIEVED > 0 ? feedback2.USED / feedback2.RETRIEVED : null,
        correctionRate: feedback2.USED > 0 ? feedback2.CORRECTED / feedback2.USED : null,
        validation: {
          receipts: applied.length,
          activated: targetActivated,
          passRate: applied.length > 0 ? targetActivated / applied.length : null
        },
        ...revalidationOpen ? { revalidationPending: true } : {},
        runUsage: usage
      };
    });
    const learning = this.store.flags("learning");
    return {
      generatedAt: (/* @__PURE__ */ new Date()).toISOString(),
      pluginId: input.pluginId,
      orgId: tenant.orgId ?? "",
      region: tenant.region ?? "",
      learning: {
        enabled: learning?.value !== "DISABLED",
        ...learning?.code !== void 0 ? { code: learning.code } : {},
        ...learning?.updatedAt !== void 0 ? { updatedAt: learning.updatedAt } : {}
      },
      items,
      totals: {
        entries: items.length,
        feedback: totalsFeedback,
        adoptionRate: totalsFeedback.RETRIEVED > 0 ? totalsFeedback.USED / totalsFeedback.RETRIEVED : null,
        correctionRate: totalsFeedback.USED > 0 ? totalsFeedback.CORRECTED / totalsFeedback.USED : null,
        validation: {
          receipts,
          activated,
          passRate: receipts > 0 ? activated / receipts : null
        },
        usage: {
          ...totalsUsage,
          failureRate: totalsUsage.runs > 0 ? totalsUsage.failed / totalsUsage.runs : null
        }
      },
      requiresRunHistory: ["recurrenceRate", "regressionRate"]
    };
  }
  /** 替代关系：旧修订置 SUPERSEDED 并记录替代目标；新目标必须可见且 ACTIVE。 */
  supersede(context, id, expectedRevision, replacementKnowledgeId) {
    validateContext(context);
    identifier(id);
    identifier(replacementKnowledgeId);
    if (id === replacementKnowledgeId) throw new Error("KNOWLEDGE_SUPERSEDE_INVALID");
    this.store.transaction(() => {
      const record = this.get(context, id);
      if (record.revision !== expectedRevision) throw new Error("KNOWLEDGE_REVISION_STALE");
      const replacement = this.get(context, replacementKnowledgeId);
      if (replacement.state !== "ACTIVE") throw new Error("KNOWLEDGE_SUPERSEDE_TARGET_NOT_ACTIVE");
      this.store.setState(id, expectedRevision, "SUPERSEDED", {
        replacementKnowledgeId,
        replacementRevision: replacement.revision
      });
    });
  }
  setState(context, id, expectedRevision, state, reason, code) {
    if (!["CONFLICT", "REVOKED", "SUPERSEDED"].includes(state) || !reason.trim())
      throw new Error("KNOWLEDGE_TRANSITION_INVALID");
    const parsedCode = code === void 0 ? void 0 : validateRevocationCode(code);
    this.store.transaction(() => {
      const record = this.get(context, id);
      if (record.revision !== expectedRevision) throw new Error("KNOWLEDGE_REVISION_STALE");
      for (const row of this.store.scoped(context.pluginId, context.projectId, { orgId: context.orgId, region: context.region }).filter((r) => r.knowledgeId === id && (r.state === "ACTIVE" || r.revision === expectedRevision))) {
        this.store.setState(id, row.revision, state, { reason, ...parsedCode !== void 0 ? { code: parsedCode } : {} });
      }
    });
  }
  snapshot(context, runId) {
    validateContext(context);
    identifier(runId);
    return this.store.transaction(() => this.createSnapshot(context, runId));
  }
  /** 文档语料摄入（KA10）：按文档整体幂等重导；digest 与分片数不变时跳过写入。 */
  ingestDocument(docPath, text3) {
    this.rejectLegacyExperienceWrite();
    if (typeof docPath !== "string" || !docPath || docPath.length > 512 || docPath.startsWith("/") || /^[A-Za-z]:[\\/]/.test(docPath) || docPath.split(/[\\/]/).some((segment) => segment === ".." || segment === ""))
      throw new Error("KNOWLEDGE_DOC_PATH_INVALID");
    if (typeof text3 !== "string" || !text3.trim()) throw new Error("KNOWLEDGE_DOC_BODY_INVALID");
    if (text3.length > 2e6) throw new Error("KNOWLEDGE_DOC_BODY_TOO_LARGE");
    const entry = documentEntry(docPath, text3);
    const state = this.store.corpusDocState(docPath);
    if (state && state.docDigest === entry.docDigest && state.chunks === entry.chunks.length)
      return { docPath, docDigest: entry.docDigest, chunks: entry.chunks.length, skipped: true };
    const result = this.store.replaceDocChunks(docPath, entry.docDigest, entry.chunks);
    return { ...result, skipped: false };
  }
  /** 文档语料检索：返回可点击引用（doc_path + 行号 + 标题路径），引用不替代原文。 */
  searchCorpus(options) {
    const { offset = 0, limit = 20 } = options;
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      throw new Error("KNOWLEDGE_PAGE_INVALID");
    const terms = (options.query ?? "").normalize("NFKC").toLocaleLowerCase().split(/\s+/).filter(Boolean);
    if (!terms.length) throw new Error("KNOWLEDGE_QUERY_REQUIRED");
    const mapRow = (row) => {
      const body = String(row.body ?? "");
      return {
        docPath: String(row.doc_path),
        docDigest: String(row.doc_digest),
        lineStart: Number(row.line_start),
        lineEnd: Number(row.line_end),
        heading: String(row.heading),
        headingPath: String(row.heading_path ?? "").split(" / "),
        locale: String(row.locale),
        bodyChars: body.length,
        excerpt: body.length > 240 ? body.slice(0, 240) + "\u2026" : body,
        citation: `${String(row.doc_path)}#L${Number(row.line_start)}-L${Number(row.line_end)}`
      };
    };
    const ftsEligible = this.store.chunksFtsEnabled && terms.length > 0 && terms.every((term) => [...term].length >= 3 && !term.includes('"'));
    if (ftsEligible) {
      const match = terms.map((term) => `"${term}"`).join(" ");
      const page2 = this.store.searchChunksFts(match, offset, limit, options.docPrefixes);
      return {
        items: page2.items.map(mapRow),
        total: page2.total,
        offset,
        nextOffset: offset + limit < page2.total ? offset + limit : null,
        searchMode: "FTS5_TRIGRAM"
      };
    }
    const page = this.store.searchChunksLike(terms, offset, limit, options.docPrefixes);
    return {
      items: page.items.map(mapRow),
      total: page.total,
      offset,
      nextOffset: offset + limit < page.total ? offset + limit : null,
      searchMode: "SQL_LIKE"
    };
  }
  createSnapshot(context, runId) {
    const resolved = readSnapshot(this.store.path, context);
    if (!resolved) throw new Error("KNOWLEDGE_SNAPSHOT_UNAVAILABLE");
    const snapshot = { context: resolved.context, records: resolved.records, snapshotDigest: resolved.snapshotDigest };
    this.store.saveSnapshot(this.snapshotKey(context, runId), snapshot);
    return snapshot;
  }
  snapshotKey(context, runId) {
    return JSON.stringify([context.pluginId, context.projectId ?? null, context.orgId ?? "", context.region ?? "", runId]);
  }
  /** KA16：一致备份（由部署/运维调用；知识服务仍是唯一写者，备份只读源库）。 */
  backup(targetPath) {
    if (typeof targetPath !== "string" || !targetPath.trim()) throw new Error("KNOWLEDGE_BACKUP_PATH_INVALID");
    this.store.backup(targetPath);
  }
  readSnapshot(context, runId) {
    validateContext(context);
    identifier(runId);
    return this.store.snapshot(this.snapshotKey(context, runId));
  }
  /** H02-01：审计写时链——链头（最大 sequence 的 prev_hash；空库 null）。 */
  auditChainHead() {
    return this.store.auditChainHead();
  }
  /** REG-07：锚点面状态（装配期核对结果）。`problem` 非空 = 本进程内审计写入失败关闭。 */
  auditWitnessState() {
    return this.store.auditWitnessState();
  }
  /** H02-01：审计链校验（只验不造）。从锚点重算，插删改重排/截断 → chainValid=false + breaks；
   *  REG-07：装配了库外锚点面时同时比对库外锚点（`external`），整库替换/回滚到旧副本可检测。 */
  verifyAuditChain() {
    return this.store.verifyAuditChain();
  }
  /** H02-01/REG-07：显式落一个审计锚点（库内一行 + 库外一条）。运维/操作者动作。 */
  recordAuditAnchor(reason) {
    if (typeof reason !== "string" || !reason.trim() || reason.length > 500) throw new Error("KNOWLEDGE_AUDIT_ANCHOR_REASON_INVALID");
    return this.store.recordAuditAnchor(reason);
  }
  /** REG-07：经批准的恢复/回退之后重设锚点基线。必须带批准凭据引用；截断事实保留在锚点文件里。 */
  auditAnchorRebaseline(reason, ticket) {
    return this.store.auditAnchorRebaseline(reason, ticket);
  }
  /** H02-01：审计导出（只验不造）。逐条 prevHash/computedHash/ok；旧链外历史 legacy 明示。
   *  REG-07：HTTP 入口按 sequence 分页（afterSequence/limit 只做切片，不改校验口径）。 */
  auditExport(options = {}) {
    const afterSequence = options.afterSequence;
    const limit = options.limit;
    if (afterSequence !== void 0 && (!Number.isSafeInteger(afterSequence) || afterSequence < 0))
      throw new Error("KNOWLEDGE_AUDIT_EXPORT_RANGE_INVALID");
    if (limit !== void 0 && (!Number.isSafeInteger(limit) || limit < 1 || limit > 1e5))
      throw new Error("KNOWLEDGE_AUDIT_EXPORT_RANGE_INVALID");
    const rows = this.store.auditExport();
    const start = afterSequence === void 0 ? 0 : rows.findIndex((row) => row.sequence > afterSequence);
    const sliced = start < 0 ? [] : rows.slice(start);
    return limit === void 0 ? sliced : sliced.slice(0, limit);
  }
};

// src/clinicalRoleJudgment.ts
var JUDGMENT_IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/;
var fail5 = (field) => {
  throw new Error(`CLINICAL_ROLE_JUDGMENT_INVALID:${field}`);
};
var identifierField = (value, field) => {
  if (typeof value !== "string" || !JUDGMENT_IDENTIFIER.test(value)) fail5(field);
  return value;
};
var textField = (value, field, max) => {
  if (typeof value !== "string" || !value.trim() || value.length > max) fail5(field);
  return value;
};
var stringList = (value, field, maxItems, maxLen) => {
  if (value === void 0) return Object.freeze([]);
  if (!Array.isArray(value) || value.length > maxItems) fail5(field);
  return Object.freeze(value.map((item) => textField(item, field, maxLen)));
};
function parseClinicalRoleJudgments(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail5("document");
  const record = value;
  for (const key of Object.keys(record)) {
    if (key !== "protocol" && key !== "roles") fail5(key);
  }
  if (record.protocol !== "clinical-role-judgment/1") fail5("protocol");
  const rawRoles = record.roles;
  if (!Array.isArray(rawRoles) || rawRoles.length > 16) fail5("roles");
  const roles = Object.freeze(rawRoles.map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) fail5("role");
    const role = entry;
    for (const key of Object.keys(role)) {
      if (key !== "id" && key !== "version" && key !== "verdict" && key !== "claims") fail5(`role.${key}`);
    }
    if (role.verdict !== "endorse" && role.verdict !== "concern" && role.verdict !== "object") fail5("verdict");
    const rawClaims = role.claims;
    if (!Array.isArray(rawClaims) || rawClaims.length > 16) fail5("claims");
    const claims = Object.freeze(rawClaims.map((raw) => {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail5("claim");
      const claim = raw;
      for (const key of Object.keys(claim)) {
        if (key !== "claim" && key !== "evidence" && key !== "conflicts" && key !== "openQuestions" && key !== "suggestedActions") {
          fail5(`claim.${key}`);
        }
      }
      return Object.freeze({
        claim: textField(claim.claim, "claim", 2e3),
        evidence: stringList(claim.evidence, "evidence", 16, 160),
        conflicts: stringList(claim.conflicts, "conflicts", 16, 500),
        openQuestions: stringList(claim.openQuestions, "openQuestions", 16, 500),
        suggestedActions: stringList(claim.suggestedActions, "suggestedActions", 16, 500)
      });
    }));
    return Object.freeze({
      id: identifierField(role.id, "id"),
      version: identifierField(role.version, "version"),
      verdict: role.verdict,
      claims
    });
  }));
  const seen = /* @__PURE__ */ new Set();
  for (const role of roles) {
    const key = `${role.id}@${role.version}`;
    if (seen.has(key)) fail5(`duplicate role ${key}`);
    seen.add(key);
  }
  return Object.freeze({ protocol: "clinical-role-judgment/1", roles });
}
function extractClinicalRoleJudgments(text3) {
  if (!text3 || text3.length > 4e4) return void 0;
  const normalized = text3.trimEnd().endsWith("```") ? text3 : `${text3}
\`\`\``;
  let last;
  for (const match of normalized.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)) {
    if (match[1]?.includes("clinical-role-judgment/1")) last = match[1];
  }
  if (last === void 0) return void 0;
  try {
    return parseClinicalRoleJudgments(JSON.parse(last.trim()));
  } catch {
    return last.trim();
  }
}

// src/scope.ts
var KnowledgeScopeError = class extends Error {
  code;
  constructor(code) {
    super(code);
    this.name = "KnowledgeScopeError";
    this.code = code;
  }
};
var deny3 = (code) => {
  throw new KnowledgeScopeError(code);
};
function validateScopeDeclaration(declaration) {
  if (!declaration || typeof declaration !== "object" || Array.isArray(declaration)) deny3("KNOWLEDGE_SCOPE_DECLARATION_INVALID");
  const allowed = /* @__PURE__ */ new Set(["pluginId", "orgId", "region", "projectIds", "allProjects", "locale", "corpusDocPrefixes"]);
  for (const key of Object.keys(declaration)) if (!allowed.has(key)) deny3(`KNOWLEDGE_SCOPE_DECLARATION_INVALID:${key}`);
  identifier(declaration.pluginId);
  if (declaration.orgId !== void 0) identifier(declaration.orgId);
  if (declaration.region !== void 0) identifier(declaration.region);
  if (declaration.locale !== void 0 && !/^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})?$/.test(declaration.locale))
    deny3("KNOWLEDGE_SCOPE_DECLARATION_INVALID");
  if (declaration.projectIds !== void 0) {
    if (!Array.isArray(declaration.projectIds)) deny3("KNOWLEDGE_SCOPE_DECLARATION_INVALID");
    for (const project of declaration.projectIds) identifier(project);
  }
  if (declaration.projectIds !== void 0 && declaration.allProjects === true)
    deny3("KNOWLEDGE_SCOPE_DECLARATION_INVALID");
  if (declaration.corpusDocPrefixes !== void 0) {
    if (!Array.isArray(declaration.corpusDocPrefixes)) deny3("KNOWLEDGE_SCOPE_DECLARATION_INVALID");
    for (const prefix of declaration.corpusDocPrefixes) {
      if (typeof prefix !== "string" || !prefix.trim() || prefix.length > 256) deny3("KNOWLEDGE_SCOPE_DECLARATION_INVALID");
      if (prefix.startsWith("/") || /^[A-Za-z]:[\\/]/.test(prefix)) deny3("KNOWLEDGE_SCOPE_DECLARATION_INVALID");
      if (prefix.split(/[\\/]/).filter((segment) => segment !== "").some((segment) => segment === ".." || segment === "."))
        deny3("KNOWLEDGE_SCOPE_DECLARATION_INVALID");
    }
  }
}
function deriveContext(declaration, request = {}) {
  validateScopeDeclaration(declaration);
  if (request.pluginId !== void 0 && request.pluginId !== declaration.pluginId) deny3("KNOWLEDGE_SCOPE_ESCALATION");
  if (request.orgId !== void 0 && request.orgId !== declaration.orgId) deny3("KNOWLEDGE_SCOPE_ESCALATION");
  if (request.region !== void 0 && request.region !== declaration.region) deny3("KNOWLEDGE_SCOPE_ESCALATION");
  if (request.projectId !== void 0) {
    identifier(request.projectId);
    if (declaration.allProjects !== true && !(declaration.projectIds ?? []).includes(request.projectId))
      deny3("KNOWLEDGE_PROJECT_OUT_OF_SCOPE");
  }
  const context = { pluginId: declaration.pluginId };
  if (declaration.orgId !== void 0) context.orgId = declaration.orgId;
  if (declaration.region !== void 0) context.region = declaration.region;
  if (request.projectId !== void 0) context.projectId = request.projectId;
  if (request.scenario !== void 0) context.scenario = request.scenario;
  if (request.edc !== void 0) context.edc = request.edc;
  const locale = request.locale ?? declaration.locale;
  if (locale !== void 0) context.locale = locale;
  validateContext(context);
  return context;
}
function assertSnapshotInScope(declaration, snapshot) {
  validateScopeDeclaration(declaration);
  if (!snapshot || typeof snapshot !== "object" || !Array.isArray(snapshot.records)) deny3("KNOWLEDGE_SNAPSHOT_INVALID");
  const bound = snapshot.context;
  if (!bound || bound.pluginId !== declaration.pluginId) deny3("KNOWLEDGE_SCOPE_ESCALATION");
  if ((bound.orgId ?? void 0) !== (declaration.orgId ?? void 0)) deny3("KNOWLEDGE_SCOPE_ESCALATION");
  if ((bound.region ?? void 0) !== (declaration.region ?? void 0)) deny3("KNOWLEDGE_SCOPE_ESCALATION");
  if (bound.projectId !== void 0 && declaration.allProjects !== true && !(declaration.projectIds ?? []).includes(bound.projectId))
    deny3("KNOWLEDGE_PROJECT_OUT_OF_SCOPE");
}
var KnowledgeScopeBoundary = class {
  service;
  declaration;
  constructor(service, declaration) {
    validateScopeDeclaration(declaration);
    this.service = service;
    this.declaration = Object.freeze({
      ...declaration,
      ...declaration.projectIds !== void 0 ? { projectIds: Object.freeze([...declaration.projectIds]) } : {},
      ...declaration.corpusDocPrefixes !== void 0 ? { corpusDocPrefixes: Object.freeze([...declaration.corpusDocPrefixes]) } : {}
    });
  }
  context(request = {}) {
    return deriveContext(this.declaration, request);
  }
  search(request, options) {
    return this.service.search(this.context(request), options);
  }
  searchPinned(request, snapshot, options) {
    assertSnapshotInScope(this.declaration, snapshot);
    return this.service.searchPinned(this.context(request), snapshot, options);
  }
  /** 服务端按 runRef 还原绑定快照（解析器由控制面装配注入，§5：不信任客户端自带快照）。 */
  searchPinnedForRun(request, runId, options) {
    return this.service.searchPinnedForRun(this.context(request), runId, options);
  }
  get(request, knowledgeId, revision) {
    return this.service.get(this.context(request), knowledgeId, revision);
  }
  events(request, knowledgeId, offset = 0, limit = 50) {
    return this.service.events(this.context(request), knowledgeId, offset, limit);
  }
  capture(request, draft, expectedRevision = 0) {
    if (draft && draft.scope === "shared") deny3("KNOWLEDGE_SCOPE_ESCALATION");
    return this.service.capture(this.context(request), draft, expectedRevision);
  }
  captureSafeAbstract(request, input) {
    if (Object.keys(request).some((key) => !["pluginId", "orgId", "region", "projectId"].includes(key)))
      deny3("KNOWLEDGE_SAFE_SHAPE_INVALID");
    const context = this.context(request);
    return this.service.captureSafeAbstract({
      pluginId: context.pluginId,
      ...context.orgId !== void 0 ? { orgId: context.orgId } : {},
      ...context.region !== void 0 ? { region: context.region } : {},
      ...context.projectId !== void 0 ? { projectId: context.projectId } : {}
    }, input);
  }
  /** D29 legacy 收口：门面不提供"无主体即激活"的通道。激活必须由带 Principal 的调用方发起，
   *  服务层再按 kind 收口（仅 validator 可激活）；工具面固定以 agent 主体调用并因此被拒。 */
  validate(request, knowledgeId, revision, validatorId, principal) {
    return this.service.validate(this.context(request), knowledgeId, revision, validatorId, principal);
  }
  createValidationRequestFor(request, knowledgeId, revision, validatorId, actor, executionEpoch = 1) {
    return this.service.createValidationRequestFor(this.context(request), knowledgeId, revision, validatorId, actor, executionEpoch);
  }
  checkSnapshotImpact(request, snapshot) {
    return this.service.checkSnapshotImpact(this.context(request), snapshot);
  }
  snapshot(request, runId) {
    return this.service.snapshot(this.context(request), runId);
  }
  readSnapshot(request, runId) {
    return this.service.readSnapshot(this.context(request), runId);
  }
  cite(request, runId, snapshot, refs) {
    assertSnapshotInScope(this.declaration, snapshot);
    return this.service.cite(this.context(request), runId, snapshot, refs);
  }
  /** 语料入口同样受约束：未声明前缀即拒绝，不做全库检索。 */
  searchCorpus(options) {
    const prefixes = this.declaration.corpusDocPrefixes;
    if (!prefixes || !prefixes.length) deny3("KNOWLEDGE_CORPUS_SCOPE_REQUIRED");
    return this.service.searchCorpus({ ...options, docPrefixes: prefixes });
  }
};

// src/identity-scope.ts
function fail6(code) {
  throw new Error(code);
}
function isObject(value) {
  return !!value && typeof value === "object" && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
}
function parseIdentityScopeConfig(value) {
  if (!isObject(value)) fail6("KNOWLEDGE_IDENTITY_CONFIG_INVALID");
  for (const key of Object.keys(value)) {
    if (key !== "schemaVersion" && key !== "bindings") fail6(`KNOWLEDGE_IDENTITY_CONFIG_INVALID:${key}`);
  }
  if (value.schemaVersion !== 1) fail6("KNOWLEDGE_IDENTITY_CONFIG_UNSUPPORTED");
  const bindingsRaw = value.bindings;
  if (!Array.isArray(bindingsRaw) || !bindingsRaw.length || bindingsRaw.length > 256)
    fail6("KNOWLEDGE_IDENTITY_CONFIG_BINDINGS_INVALID");
  const seen = /* @__PURE__ */ new Set();
  const bindings = [];
  for (const raw of bindingsRaw) {
    if (!isObject(raw)) fail6("KNOWLEDGE_IDENTITY_CONFIG_BINDINGS_INVALID");
    for (const key of Object.keys(raw)) {
      if (!["pluginId", "projectIds", "allProjects", "orgId", "region", "locale", "corpusDocPrefixes"].includes(key))
        fail6(`KNOWLEDGE_IDENTITY_CONFIG_INVALID:${key}`);
    }
    identifier(raw.pluginId);
    if (seen.has(raw.pluginId)) fail6("KNOWLEDGE_IDENTITY_CONFIG_DUPLICATE_PLUGIN");
    seen.add(raw.pluginId);
    if (raw.projectIds !== void 0 && raw.allProjects !== void 0) fail6("KNOWLEDGE_IDENTITY_CONFIG_BINDINGS_INVALID");
    if (raw.projectIds !== void 0 && (!Array.isArray(raw.projectIds) || !raw.projectIds.length))
      fail6("KNOWLEDGE_IDENTITY_CONFIG_BINDINGS_INVALID");
    if (raw.projectIds !== void 0) for (const project of raw.projectIds) identifier(project);
    if (raw.allProjects !== void 0 && raw.allProjects !== true) fail6("KNOWLEDGE_IDENTITY_CONFIG_BINDINGS_INVALID");
    if (raw.orgId !== void 0) identifier(raw.orgId);
    if (raw.region !== void 0) identifier(raw.region);
    if (raw.locale !== void 0 && !/^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})?$/.test(raw.locale))
      fail6("KNOWLEDGE_IDENTITY_CONFIG_INVALID");
    if (raw.corpusDocPrefixes !== void 0 && (!Array.isArray(raw.corpusDocPrefixes) || raw.corpusDocPrefixes.some((p) => typeof p !== "string")))
      fail6("KNOWLEDGE_IDENTITY_CONFIG_INVALID");
    const binding = { pluginId: raw.pluginId };
    if (raw.projectIds !== void 0) binding.projectIds = [...raw.projectIds];
    if (raw.allProjects === true) binding.allProjects = true;
    if (raw.orgId !== void 0) binding.orgId = raw.orgId;
    if (raw.region !== void 0) binding.region = raw.region;
    if (raw.locale !== void 0) binding.locale = raw.locale;
    if (raw.corpusDocPrefixes !== void 0) binding.corpusDocPrefixes = [...raw.corpusDocPrefixes];
    bindings.push(binding);
  }
  return Object.freeze({ schemaVersion: 1, bindings: Object.freeze(bindings.map((b) => Object.freeze(b))) });
}
function deriveScope(config, principal, pluginId) {
  identifier(principal.actorId);
  identifier(pluginId);
  const binding = config.bindings.find((entry) => entry.pluginId === pluginId);
  if (binding === void 0) fail6("KNOWLEDGE_PLUGIN_NOT_BOUND");
  if (principal.pluginIds && !principal.pluginIds.includes(pluginId)) fail6("KNOWLEDGE_PLUGIN_NOT_AUTHORIZED");
  const scope = { pluginId };
  const orgId = binding.orgId ?? principal.orgId;
  const region = binding.region ?? principal.region;
  if (orgId !== void 0) scope.orgId = orgId;
  if (region !== void 0) scope.region = region;
  if (binding.allProjects === true) scope.allProjects = true;
  else if (binding.projectIds !== void 0) scope.projectIds = binding.projectIds;
  if (binding.locale !== void 0) scope.locale = binding.locale;
  if (binding.corpusDocPrefixes !== void 0) scope.corpusDocPrefixes = binding.corpusDocPrefixes;
  validateScopeDeclaration(scope);
  return scope;
}

// src/evidence.ts
var refKey = (ref) => `${ref.knowledgeId}@${ref.revision}#${ref.contentDigest}`;
function reconcileCitations(returned, cited) {
  const available = new Map(returned.map((ref) => [refKey(ref), ref]));
  const knownCited = [];
  const unknown = [];
  const seen = /* @__PURE__ */ new Set();
  for (const ref of cited) {
    const key = refKey(ref);
    if (seen.has(key)) continue;
    seen.add(key);
    if (available.has(key)) knownCited.push(available.get(key));
    else unknown.push({ knowledgeId: ref.knowledgeId, revision: ref.revision, contentDigest: ref.contentDigest });
  }
  const citedKeys = new Set(knownCited.map(refKey));
  const uncited = [...available.values()].filter((ref) => !citedKeys.has(refKey(ref)));
  return { cited: knownCited, uncited, unknown };
}

// src/audit-anchor-file.ts
import { appendFileSync, mkdirSync as mkdirSync2, readFileSync as readFileSync3 } from "node:fs";
import { dirname as dirname2 } from "node:path";
import { createHash as createHash11 } from "node:crypto";
var ANCHOR_FILE_GENESIS = createHash11("sha256").update("knowledge-audit-anchor-file-v1").digest("hex");
var canonicalEntry = (entry) => JSON.stringify(entry);
var lineHash = (prev, entry) => createHash11("sha256").update(`${prev}|${canonicalEntry(entry)}`).digest("hex");
var FileAuditAnchorSink = class {
  file;
  /** 已读到的最后一行哈希（首次访问时读文件）；追加后原地推进，避免每次追加都重读全文件。 */
  tailHash;
  constructor(file) {
    if (typeof file !== "string" || !file.trim()) throw new Error("KNOWLEDGE_AUDIT_ANCHOR_FILE_INVALID");
    this.file = file;
    try {
      mkdirSync2(dirname2(file), { recursive: true });
    } catch {
      throw new Error("KNOWLEDGE_AUDIT_ANCHOR_UNWRITABLE");
    }
  }
  path() {
    return this.file;
  }
  readLines() {
    let text3;
    try {
      text3 = readFileSync3(this.file, "utf8");
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
      throw new Error("KNOWLEDGE_AUDIT_ANCHOR_FILE_UNREADABLE");
    }
    const lines = text3.split("\n").filter((line) => line.length > 0);
    const parsed = [];
    let prev = ANCHOR_FILE_GENESIS;
    for (const line of lines) {
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        throw new Error("KNOWLEDGE_AUDIT_ANCHOR_FILE_BROKEN");
      }
      if (!record || typeof record.hash !== "string" || !record.entry || typeof record.entry.kind !== "string") {
        throw new Error("KNOWLEDGE_AUDIT_ANCHOR_FILE_BROKEN");
      }
      if (record.prev !== prev || lineHash(prev, record.entry) !== record.hash) {
        throw new Error("KNOWLEDGE_AUDIT_ANCHOR_FILE_BROKEN");
      }
      prev = record.hash;
      parsed.push(record);
    }
    this.tailHash = lines.length ? prev : void 0;
    return parsed;
  }
  append(entry) {
    if (this.tailHash === void 0) this.readLines();
    const prev = this.tailHash ?? ANCHOR_FILE_GENESIS;
    const line = { prev, hash: lineHash(prev, entry), entry };
    appendFileSync(this.file, `${JSON.stringify(line)}
`, { mode: 384, encoding: "utf8", flag: "a" });
    this.tailHash = line.hash;
  }
  list() {
    return this.readLines().map((line) => line.entry);
  }
};

// src/knowledge-seeds.ts
var KNOWLEDGE_PLUGIN_ID = "ec-platform-knowledge";
var KNOWLEDGE_SEED_VERSION = "2026.11.20.1";
var TOPICS = ["retrieval", "governance", "validate", "degrade"];
function seed(id, title, method, topics, preconditions, notApplicable, counterexamples, source) {
  return {
    knowledgeId: id,
    scope: "plugin",
    pluginId: KNOWLEDGE_PLUGIN_ID,
    kind: "scenario_method",
    title,
    problemSignal: '\u77E5\u8BC6\u68C0\u7D22"\u770B\u8D77\u6765\u6709\u7ED3\u679C"\uFF0C\u4F46\u8303\u56F4\u3001\u7248\u672C\u6216\u8BC1\u636E\u65E0\u6CD5\u4E0E\u8FD0\u884C\u5BF9\u4E0A\u65F6\uFF0C\u5BB9\u6613\u628A\u53C2\u8003\u5F53\u7ED3\u8BBA',
    cause: "\u628A\u68C0\u7D22\u8FD4\u56DE\u6761\u6570\u5F53\u6388\u6743\u4E0E\u8BC1\u636E\uFF0C\u6216\u8BA9\u6A21\u578B\u81EA\u62A5\u8EAB\u4EFD\u4EE3\u66FF\u90E8\u7F72\u58F0\u660E\u7684\u53EF\u4FE1\u8303\u56F4",
    method,
    scenarios: ["platform"],
    edc: [],
    topics,
    preconditions,
    notApplicable,
    counterexamples,
    sources: [source, "\u4EE3\u7801\u5408\u540C\u5DF2\u5B9E\u73B0\uFF1B\u771F\u5B9E\u5BBF\u4E3B\u4E0E\u9886\u57DF\u8D28\u91CF\u987B\u53E6\u884C\u9A8C\u6536\u53D6\u8BC1\u3002"]
  };
}
var knowledgeSeeds = [
  seed(
    "platform-knowledge.scope.trusted",
    "\u53EF\u4FE1\u8303\u56F4\u7531\u90E8\u7F72\u58F0\u660E\u800C\u4E0D\u662F\u6A21\u578B\u53C2\u6570",
    '\u8303\u56F4\u6765\u81EA\u90E8\u7F72\u88C5\u914D\u7684 Config.scopes\uFF08pluginId/orgId/region/projectIds/allProjects/locale/corpusDocPrefixes\uFF09\uFF0C\u5DE5\u5177\u53C2\u6570\u53EA\u80FD\u6536\u7A84\uFF1AprojectId \u5FC5\u987B\u5728\u5141\u8BB8\u96C6\u5408\u5185\uFF0C\u63D2\u4EF6\u8EAB\u4EFD\u3001\u7EC4\u7EC7\u4E0E\u533A\u57DF\u4E0D\u5F97\u7531\u6A21\u578B\u6539\u5199\u3002\u672A\u58F0\u660E\u8303\u56F4\u7684\u63D2\u4EF6\u8C03\u7528\u5931\u8D25\u5173\u95ED\uFF08KNOWLEDGE_SCOPE_UNAVAILABLE\uFF09\uFF0C\u8D8A\u754C\u629B KNOWLEDGE_SCOPE_ESCALATION / KNOWLEDGE_PROJECT_OUT_OF_SCOPE\uFF1B\u8BED\u6599\u68C0\u7D22\u672A\u58F0\u660E\u524D\u7F00\u65F6\u6574\u4F53\u62D2\u7EDD\uFF08KNOWLEDGE_CORPUS_SCOPE_REQUIRED\uFF09\u3002\u4EFB\u4F55"\u5148\u67E5\u5168\u5E93\u518D\u8FC7\u6EE4"\u7684\u5B9E\u73B0\u90FD\u8FDD\u53CD\u8BE5\u5408\u540C\u3002',
    ["retrieval", "governance"],
    ["\u90E8\u7F72\u65B9\u5DF2\u6309\u63D2\u4EF6\u58F0\u660E\u8303\u56F4"],
    ["\u5355\u63D2\u4EF6\u5355\u79DF\u6237\u7684\u5F00\u53D1\u5939\u5177\u53EF\u4E0D\u5E26 region\uFF0C\u4F46\u4ECD\u5FC5\u987B\u663E\u5F0F\u58F0\u660E allProjects \u6216 projectIds"],
    ["\u7528\u6A21\u578B\u4F20\u5165\u7684 orgId \u515C\u5E95", "\u672A\u58F0\u660E\u8303\u56F4\u65F6\u56DE\u843D\u5230\u5168\u91CF\u53EF\u89C1"],
    "docs/KNOWLEDGE-AGENT-CONTRACT.md \xA72"
  ),
  seed(
    "platform-knowledge.snapshot.pinned",
    "\u5FEB\u7167\u56FA\u5B9A\u96C6\u5408\u4E0E\u91CD\u653E",
    "Run \u521B\u5EFA\u65F6\u53EA\u8BFB\u8BA1\u7B97 {context, records:[{knowledgeId,revision,contentDigest}], snapshotDigest} \u5B58\u5230 Run \u7684 knowledge \u5B57\u6BB5\uFF1BsearchPinned(context, snapshot, options) \u53EA\u8BFB\u7ED1\u5B9A\u4FEE\u8BA2\uFF0C\u540E\u7EED\u5347\u7EA7\u4E0D\u6539\u53D8\u539F Run\uFF0C\u6458\u8981\u88AB\u7BE1\u6539\u629B KNOWLEDGE_SNAPSHOT_INVALID\u3002\u64A4\u56DE\uFF08REVOKED/CONFLICT\uFF09\u4E0E\u64A4\u6743\uFF08\u4E0D\u53EF\u89C1\uFF09\u9010\u6761\u8FDB\u5165 evidence.excluded\uFF0C\u4E0D\u8BFB\u6D3B\u5E93\u3001\u4E0D\u6697\u6362\u65B0\u7248\u3002\u6458\u8981\u53EA\u4F5C\u5B8C\u6574\u6027\u8BC1\u636E\uFF0Crecords \u624D\u662F\u53EF\u91CD\u653E\u7684\u56FA\u5B9A\u96C6\u5408\u3002",
    ["retrieval", "governance", "degrade"],
    ["Run \u521B\u5EFA\u65F6\u5DF2\u5199\u5165 knowledge \u5FEB\u7167"],
    ["\u68C0\u7D22\u5F0F\u63A2\u7D22\uFF08\u6CA1\u6709\u7ED1\u5B9A Run\uFF09\u65F6\u4F7F\u7528\u5728\u7EBF\u68C0\u7D22\uFF0C\u4E0D\u5192\u5145\u56FA\u5B9A\u96C6\u5408"],
    ["\u91CD\u542F\u540E\u6539\u7528\u6700\u65B0\u4FEE\u8BA2\u91CD\u653E", "\u628A digest \u76F8\u540C\u5F53\u4F5C\u5185\u5BB9\u5DF2\u6838\u9A8C"],
    "docs/KNOWLEDGE-AGENT-CONTRACT.md \xA73"
  ),
  seed(
    "platform-knowledge.evidence.status",
    "\u8BC1\u636E\u72B6\u6001\u4E0E\u5F15\u7528\u5BF9\u8D26",
    '\u68C0\u7D22\u7ED3\u679C\u5FC5\u987B\u5E26 evidence.status\uFF1ABOUND\uFF08\u56FA\u5B9A\u96C6\u5408\u6709\u7ED1\u5B9A\u547D\u4E2D\uFF09\u3001EMPTY\uFF08\u8303\u56F4\u5185\u786E\u5B9E\u6CA1\u6709\uFF09\u3001DEGRADED\uFF08\u7D22\u5F15\u6216\u670D\u52A1\u964D\u7EA7\uFF09\u3001UNBOUND\uFF08\u6CA1\u6709\u7ED1\u5B9A\u5FEB\u7167\uFF09\u3002cite(context, runId, snapshot, refs) \u8BB0\u5F55\u7B54\u6848\u6700\u7EC8\u5F15\u7528\uFF0C\u5F15\u7528\u5FC5\u987B\u6765\u81EA\u540C\u4E00\u5FEB\u7167\u4E14\u91CD\u590D\u5E42\u7B49\uFF1BreconcileCitations \u533A\u5206\u5DF2\u5F15\u7528\u3001\u672A\u5F15\u7528\u4E0E\u672A\u77E5\u5F15\u7528\uFF0C\u672A\u5F15\u7528\u4E0D\u5F97\u5192\u79F0\u91C7\u7EB3\u3002\u7A7A\u7ED3\u679C\u8981\u5982\u5B9E\u62A5 EMPTY\uFF0C\u4E0D\u80FD\u56DE\u843D\u5230"\u6700\u65B0 N \u6761"\u3002',
    ["retrieval", "degrade", "governance"],
    ["\u8C03\u7528\u65B9\u4F20\u5165 Run \u7684\u5FEB\u7167\u6216\u663E\u5F0F\u5728\u7EBF\u68C0\u7D22"],
    ["\u7EAF\u5217\u8868\u6D4F\u89C8\u4E0D\u9700\u8981\u5F15\u7528\u53F0\u8D26\uFF0C\u4F46\u4E5F\u4E0D\u80FD\u5BA3\u79F0\u7B54\u6848\u6709\u4F9D\u636E"],
    ["\u628A\u68C0\u7D22\u6761\u6570\u5F53\u5F15\u7528\u6570", "\u7528 DEGRADED \u7684\u7ED3\u679C\u751F\u6210\u786E\u5B9A\u6027\u7ED3\u8BBA"],
    "docs/KNOWLEDGE-AGENT-CONTRACT.md \xA73"
  ),
  seed(
    "platform-knowledge.validation.receipt",
    "\u9A8C\u8BC1\u56DE\u6267\u7684\u5E42\u7B49\u4E0E\u6FC0\u6D3B\u6761\u4EF6",
    "validateWithReceipt \u7ED1\u5B9A\u8BF7\u6C42\u3001\u5019\u9009\u4E0E\u5957\u4EF6\u6458\u8981\uFF1A\u91CD\u590D\u56DE\u6267\u5E42\u7B49\u8FD4\u56DE\u539F\u7ED3\u5C40\uFF1B\u540C\u4E00\u8BF7\u6C42\u7684\u7B2C\u4E8C\u4EFD\u4E0D\u540C\u56DE\u6267\u88AB\u62D2\u7EDD\uFF08KNOWLEDGE_RECEIPT_ALREADY_APPLIED\uFF09\u3002\u65E0 claims\u3001\u8986\u76D6\u4E0D\u8DB3\u3001\u8FC7\u671F\u4FEE\u8BA2\u3001\u672A\u6279\u51C6\u6267\u884C\u5668\u90FD\u4E0D\u6FC0\u6D3B\u3002\u6FC0\u6D3B\u72B6\u6001\u53EA\u80FD\u7531\u6743\u5A01\u5199\u8005\u6309\u8986\u76D6\u4E0E\u4FEE\u8BA2\u4E00\u81F4\u6027\u63D0\u4EA4\uFF0C\u5019\u9009\u4E0D\u662F\u6279\u51C6\u3002",
    ["validate", "governance"],
    ["\u5DF2\u5B89\u88C5\u9A8C\u8BC1\u5957\u4EF6\u5E76\u58F0\u660E\u8986\u76D6\u6761\u76EE"],
    ["\u6CA1\u6709\u53EF\u673A\u5668\u590D\u73B0\u65AD\u8A00\u7684\u65B9\u6CD5\u53EA\u80FD\u4FDD\u7559\u4E3A\u5019\u9009\u5E76\u4EBA\u5DE5\u590D\u6838"],
    ['\u7528\u540C\u4E00\u8BF7\u6C42\u6362\u5957\u4EF6\u91CD\u53D1\u4EE5"\u5237"\u51FA\u901A\u8FC7', "\u628A\u6A21\u578B\u81EA\u8FF0\u7684\u901A\u8FC7\u5F53\u9A8C\u8BC1\u8BC1\u636E"],
    "docs/KNOWLEDGE-AGENT-CONTRACT.md \xA74"
  ),
  seed(
    "platform-knowledge.activation.policy",
    "\u5019\u9009\u4E0E\u6FC0\u6D3B\u7684\u5206\u754C",
    "\u77E5\u8BC6\u6761\u76EE\u72B6\u6001\u5206\u5019\u9009\u4E0E\u5B9E\u9645\u53EF\u7528\uFF1Akind/state \u5206\u79BB\uFF0C\u53EA\u6709\u5E26 claims \u4E14\u8BC1\u636E\u5230\u4F4D\u7684\u6761\u76EE\u624D\u80FD\u8FDB\u5165 ACTIVE\uFF1BACTIVE \u9ED8\u8BA4\u7ED3\u679C\u4E0E\u5019\u9009\u5206\u5F00\u5C55\u793A\uFF0C\u5DE5\u4F5C\u53F0\u5FC5\u987B\u80FD\u533A\u5206\u64A4\u56DE\u3001\u4E0D\u53EF\u7528\u4E0E\u672A\u7ED1\u5B9A\u3002\u5165\u5E93\u6761\u6570\u4E0D\u662F\u6536\u76CA\uFF0C\u62A5\u544A\u8981\u540C\u65F6\u7ED9\u51FA\u901A\u8FC7/\u5931\u8D25/\u672A\u51B3\u8BA1\u6570\u3002",
    ["governance", "validate"],
    ["\u5B58\u5728\u5019\u9009\u6761\u76EE\u4E0E\u9A8C\u8BC1\u5957\u4EF6"],
    ["\u4E00\u6B21\u6027\u811A\u672C\u7ECF\u9A8C\u5728\u5EFA\u7ACB\u53EF\u590D\u73B0\u7A84\u58F0\u660E\u524D\u4FDD\u6301\u5019\u9009"],
    ['\u7528"\u5DF2\u5165\u5E93"\u5BA3\u79F0"\u5DF2\u88AB\u91C7\u7528"', "\u628A\u5019\u9009\u6DF7\u8FDB\u9ED8\u8BA4\u68C0\u7D22\u7ED3\u679C\u800C\u4E0D\u6807\u6CE8"],
    "docs/KNOWLEDGE-AGENT-CONTRACT.md \xA71\u3001\xA75"
  ),
  seed(
    "platform-knowledge.projection.idempotent",
    "\u4E8B\u4EF6\u6295\u5F71\u7684\u53BB\u91CD\u4E0E\u5931\u8D25\u9694\u79BB",
    "captureFromProjection \u4EE5 (eventId, contributor, projectionVersion) \u4E3A\u53BB\u91CD\u952E\uFF1A\u91CD\u590D\u6295\u9012\u8FD4\u56DE\u539F\u7ED3\u5C40\u4E14\u4E0D\u4EA7\u751F\u65B0\u4FEE\u8BA2\uFF1B\u65E0\u8BC1\u636E\u65F6\u663E\u5F0F\u8BB0 NO_REUSABLE_CONCLUSION / PENDING_ANALYSIS\uFF0C\u4FEE\u8BA2\u51B2\u7A81\u8BB0 CONFLICT\uFF0C\u5176\u4F59\u6682\u6001\u5931\u8D25\u8BB0 RETRY_REQUIRED\u3002\u6295\u5F71\u5931\u8D25\u4E0D\u6539\u5199\u4E1A\u52A1 Run \u72B6\u6001\uFF0C\u77E5\u8BC6\u6C89\u6DC0\u6545\u969C\u4E0D\u5F97\u5F71\u54CD\u4E1A\u52A1\u8FD0\u884C\u7ED3\u8BBA\u3002",
    ["governance", "degrade"],
    ["\u4E8B\u4EF6\u6765\u81EA Run/QC/\u590D\u6838\u7684\u53EF\u4FE1\u6295\u5F71"],
    ["\u4EBA\u5DE5\u76F4\u63A5\u5F55\u5165\u4E0D\u7ECF\u8FC7\u4E8B\u4EF6\u6295\u5F71\uFF0C\u4F46\u4ECD\u9700\u7559\u75D5"],
    ["\u91CD\u6295\u4E8B\u4EF6\u751F\u6210\u7B2C\u4E8C\u6761\u5019\u9009", "\u6295\u5F71\u5931\u8D25\u65F6\u628A Run \u6807\u6210\u5931\u8D25"],
    "docs/KNOWLEDGE-AGENT-CONTRACT.md \xA74"
  )
];
var knowledgeKnowledgeContribution = {
  pluginId: KNOWLEDGE_PLUGIN_ID,
  scenarioAliases: {}
};
var KNOWLEDGE_TOPICS = TOPICS;

// src/http.ts
import { createServer } from "node:http";
import { createHash as createHash12 } from "node:crypto";
function headerIdentityAuthenticator(options = {}) {
  const expected = options.token === void 0 ? void 0 : `Bearer ${options.token}`;
  const headerValue = (request, name) => {
    const value = request.headers[name];
    return typeof value === "string" && value ? value : void 0;
  };
  return (request) => {
    if (expected !== void 0 && request.headers.authorization !== expected) {
      throw new Error("KNOWLEDGE_AUTH_REQUIRED");
    }
    const subject = headerValue(request, "x-dsh-subject");
    if (!subject || subject.length > 160) throw new Error("KNOWLEDGE_AUTH_SUBJECT_REQUIRED");
    const orgId = headerValue(request, "x-dsh-org");
    const region = headerValue(request, "x-dsh-region");
    const kindHeader = headerValue(request, "x-dsh-kind");
    const kind = kindHeader !== void 0 && KNOWLEDGE_PRINCIPAL_KINDS.has(kindHeader) ? kindHeader : void 0;
    return {
      actorId: subject,
      ...kind !== void 0 ? { kind } : {},
      ...orgId !== void 0 ? { orgId } : {},
      ...region !== void 0 ? { region } : {}
    };
  };
}
var KNOWLEDGE_PRINCIPAL_KINDS = /* @__PURE__ */ new Set(["operator", "service", "agent", "validator", "employee"]);
function credentialAuthenticator(credentials) {
  const byToken = /* @__PURE__ */ new Map();
  for (const credential of credentials) {
    if (!credential || typeof credential.token !== "string" || !credential.token || !credential.principal) {
      throw new Error("KNOWLEDGE_CONFIG_INVALID:credential");
    }
    if (byToken.has(credential.token)) throw new Error("KNOWLEDGE_CONFIG_INVALID:credential-duplicate");
    byToken.set(credential.token, credential.principal);
  }
  return (request) => {
    const header = request.headers.authorization;
    const token = typeof header === "string" && header.startsWith("Bearer ") ? header.slice("Bearer ".length) : void 0;
    const principal = token !== void 0 ? byToken.get(token) : void 0;
    if (!principal) throw new Error("KNOWLEDGE_AUTH_REQUIRED");
    return principal;
  };
}
var NOT_FOUND_CODES = /* @__PURE__ */ new Set([
  "KNOWLEDGE_NOT_FOUND",
  "PREFERENCE_NOT_FOUND",
  "PERSONAL_DRAFT_NOT_FOUND",
  "LEARNING_CASE_NOT_FOUND",
  "RELEASE_NOT_FOUND",
  "RELEASE_POINTER_MISSING",
  "RELEASE_ROLLBACK_TARGET_MISSING",
  // D05 B/R：不存在或跨租户掩蔽
  "KNOWLEDGE_BIND_NOT_FOUND",
  "KNOWLEDGE_BIND_RUN_NOT_FOUND",
  // v11 模板注册表 / 缺陷 b 项目枚举
  "TEMPLATE_VERSION_NOT_FOUND",
  // 控制面只读供数：项目没有可用档案（confirmed/draft 皆无）按不存在掩蔽
  "KNOWLEDGE_PROJECT_PROFILE_NOT_FOUND"
]);
var CONFLICT_CODES = /* @__PURE__ */ new Set([
  "PREFERENCE_REVISION_STALE",
  "PERSONAL_DRAFT_REVISION_STALE",
  "LEARNING_PROPOSAL_CONFLICT",
  "LEARNING_CASE_ALREADY_PROPOSED",
  "RELEASE_ALREADY_WITHDRAWN",
  "RELEASE_WITHDRAW_CONFLICT",
  "RELEASE_ROLLBACK_TARGET_WITHDRAWN",
  "RELEASE_VERSION_STALE",
  "KNOWLEDGE_SNAPSHOT_CONTEXT_MISMATCH",
  // D05 B/R：幂等冲突/版本漂移/未关联/插件不符；P-01 声明缺失
  "KNOWLEDGE_BIND_IDEMPOTENCY_CONFLICT",
  "KNOWLEDGE_BIND_STALE",
  "KNOWLEDGE_BIND_RUN_NOT_ASSOCIATED",
  "KNOWLEDGE_BIND_PLUGIN_MISMATCH",
  "KNOWLEDGE_BIND_DECLARATION_REQUIRED",
  // D05 V（D23 实现；此处先按合同登记状态，避免被 knowledgeErrorStatus 静默降级为 400）
  "KNOWLEDGE_RECEIPT_EPOCH_MISMATCH",
  "KNOWLEDGE_RECEIPT_COVERAGE_EMPTY",
  "KNOWLEDGE_RECEIPT_REVISION_DRIFT",
  // FAL-10：区域无可信撤回水位/水位落后——读取已关闭，调用方必须按失败处理。
  "KNOWLEDGE_REGION_WATERMARK_UNTRUSTED"
]);
var FORBIDDEN_CODES = /* @__PURE__ */ new Set([
  // H04-01：发布/撤回/回滚/阶段推进是 operator 治理动作（无权限 = 403）。
  "RELEASE_AUTHORITY_REQUIRED",
  "RELEASE_POLICY_DENIED",
  "RELEASE_POLICY_MISSING",
  "RELEASE_POLICY_UNAPPROVED",
  "RELEASE_POLICY_EXPIRED",
  "KNOWLEDGE_BIND_SCOPE_MISMATCH",
  "KNOWLEDGE_BIND_RUN_SCOPE_MISMATCH",
  "KNOWLEDGE_RECEIPT_PERMISSION_ABSENT",
  "KNOWLEDGE_RECEIPT_EXECUTOR_MISMATCH",
  "KNOWLEDGE_RECEIPT_ISSUE_NOT_ALLOWED",
  // H01-02：模板注册/固定无操作者角色 → 403。
  "TEMPLATE_FORBIDDEN",
  // REG-07：审计链治理面——主体种类不足以校验/落锚点/重设基线。
  "KNOWLEDGE_AUDIT_FORBIDDEN",
  // KNW-10：验证镜头——名册未登记/租户不符/角色不符/未获本案授权/非候选修订，一律 403。
  "KNOWLEDGE_LENS_VIEWER_UNRESOLVED",
  "KNOWLEDGE_LENS_TENANT_MISMATCH",
  "KNOWLEDGE_LENS_ROLE_DENIED",
  "KNOWLEDGE_LENS_CASE_NOT_AUTHORIZED",
  "KNOWLEDGE_LENS_NOT_CANDIDATE"
]);
var TOO_LARGE_CODES = /* @__PURE__ */ new Set(["TEMPLATE_ASSET_TOO_LARGE", "KNOWLEDGE_HTTP_BODY_TOO_LARGE"]);
var GONE_CODES = /* @__PURE__ */ new Set(["KNOWLEDGE_BIND_EXPIRED", "KNOWLEDGE_RECEIPT_PERMISSION_EXPIRED"]);
var UNAVAILABLE_CODES = /* @__PURE__ */ new Set([
  "KNOWLEDGE_BIND_SERVICE_UNAVAILABLE",
  "KNOWLEDGE_AUDIT_ANCHOR_UNWRITABLE",
  "KNOWLEDGE_AUDIT_ANCHOR_FILE_UNREADABLE",
  "KNOWLEDGE_AUDIT_ANCHOR_FILE_BROKEN",
  "KNOWLEDGE_AUDIT_ANCHOR_STORE_MISMATCH",
  "KNOWLEDGE_AUDIT_ANCHOR_REPLAY",
  "KNOWLEDGE_AUDIT_ANCHOR_FILE_TRUNCATED",
  "KNOWLEDGE_AUDIT_ANCHOR_FILE_REWRITTEN"
]);
function knowledgeErrorStatus(code) {
  if (NOT_FOUND_CODES.has(code)) return 404;
  if (CONFLICT_CODES.has(code)) return 409;
  if (FORBIDDEN_CODES.has(code)) return 403;
  if (TOO_LARGE_CODES.has(code)) return 413;
  if (GONE_CODES.has(code)) return 410;
  if (UNAVAILABLE_CODES.has(code)) return 503;
  if (code === "KNOWLEDGE_AUTH_REQUIRED" || code === "KNOWLEDGE_AUTH_SUBJECT_REQUIRED") return 401;
  return 400;
}
var ROUTE_FORBIDDEN_CODES = /* @__PURE__ */ new Map([
  ["/lens/read", /* @__PURE__ */ new Set(["KNOWLEDGE_VALIDATION_FORBIDDEN"])],
  // KNW-16：作用域提升是 operator 治理动作——主体种类不足按治理面语义回 403。
  ["/scope/promote", /* @__PURE__ */ new Set(["KNOWLEDGE_VALIDATION_FORBIDDEN"])],
  // KNW-26：文控源登记是 operator/service 治理动作——主体种类不足按治理面语义回 403。
  ["/sources/register", /* @__PURE__ */ new Set(["KNOWLEDGE_SOURCE_NOT_ALLOWED"])],
  // KNW-30：分诊决定登记是 operator/service 治理动作——主体种类不足按治理面语义回 403。
  ["/triage/decisions", /* @__PURE__ */ new Set(["KNOWLEDGE_TRIAGE_NOT_ALLOWED"])],
  // KNW-19：taxonomy 登记是 operator/service 治理动作——主体种类不足按治理面语义回 403。
  ["/taxonomy/terms", /* @__PURE__ */ new Set(["KNOWLEDGE_TAXONOMY_NOT_ALLOWED"])],
  // PRJ-05：项目档案更正是 operator 治理动作——主体种类不足按治理面语义回 403。
  ["/project-profile/corrections", /* @__PURE__ */ new Set(["KNOWLEDGE_PROFILE_CORRECTION_NOT_ALLOWED"])],
  // FAL-10：区域可信撤回水位是 operator/service 治理动作——主体种类不足按治理面语义回 403。
  ["/revocation/watermark", /* @__PURE__ */ new Set(["KNOWLEDGE_VALIDATION_FORBIDDEN"])]
]);
var ROUTE_CREATED_CODES = /* @__PURE__ */ new Set(["/scope/promote"]);
function contextFrom(principal, body) {
  const raw = body.context ?? {};
  const context = {
    pluginId: String(raw.pluginId ?? ""),
    ...typeof raw.projectId === "string" ? { projectId: raw.projectId } : {},
    ...typeof raw.scenario === "string" ? { scenario: raw.scenario } : {},
    ...typeof raw.edc === "string" ? { edc: raw.edc } : {},
    ...typeof raw.locale === "string" ? { locale: raw.locale } : {},
    ...principal.orgId !== void 0 ? { orgId: principal.orgId } : {},
    ...principal.region !== void 0 ? { region: principal.region } : {}
  };
  if (raw.orgId !== void 0 && raw.orgId !== principal.orgId) throw new Error("KNOWLEDGE_SCOPE_ESCALATION");
  if (raw.region !== void 0 && raw.region !== principal.region) throw new Error("KNOWLEDGE_SCOPE_ESCALATION");
  return context;
}
function readPinnedConsumer(value) {
  const raw = value;
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || typeof raw.subject !== "string" || !raw.subject.trim() || typeof raw.role !== "string" || !raw.role.trim() || typeof raw.purpose !== "string" || !raw.purpose.trim())
    throw new Error("KNOWLEDGE_CONSUMER_INVALID");
  return { subject: raw.subject, role: raw.role, purpose: raw.purpose };
}
function usageScopeFrom(value) {
  if (value === void 0 || value === null || typeof value !== "object" || Array.isArray(value)) return void 0;
  const raw = value;
  const text3 = (key) => typeof raw[key] === "string" && raw[key].trim() !== "" ? raw[key] : void 0;
  const scenarioId = text3("scenarioId");
  const edcFamily = text3("edcFamily");
  const purpose = text3("purpose");
  if (scenarioId === void 0 && edcFamily === void 0 && purpose === void 0) return void 0;
  return {
    ...scenarioId !== void 0 ? { scenarioId } : {},
    ...edcFamily !== void 0 ? { edcFamily } : {},
    ...purpose !== void 0 ? { purpose } : {}
  };
}
var ROUTES = {
  "/learning/capture-safe": (service, principal, body) => {
    if (!["operator", "service"].includes(principal.kind ?? "")) throw new Error("KNOWLEDGE_SAFE_CAPTURE_NOT_ALLOWED");
    const raw = body.context;
    if (Object.keys(body).some((key) => !["context", "input"].includes(key)) || !raw || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).some((key) => !["pluginId", "orgId", "region", "projectId"].includes(key)))
      return { status: "NO_OUTPUT", code: "KNOWLEDGE_SAFE_SHAPE_INVALID" };
    return service.captureSafeAbstract(contextFrom(principal, body), body.input, principal.actorId);
  },
  "/preferences/get": (service, principal, body) => service.preferencesGetMine(principal, typeof body.pluginId === "string" ? { pluginId: body.pluginId } : {}),
  "/preferences/set": (service, principal, body) => service.preferencesSetMine(principal, {
    key: String(body.key ?? ""),
    value: body.value,
    ...typeof body.pluginId === "string" ? { pluginId: body.pluginId } : {},
    expectedRevision: Number(body.expectedRevision ?? 0)
  }),
  "/preferences/pause": (service, principal, body) => service.preferencesPauseMine(principal, String(body.key ?? ""), typeof body.pluginId === "string" ? body.pluginId : void 0),
  "/preferences/delete": (service, principal, body) => service.preferencesDeleteMine(principal, String(body.key ?? ""), typeof body.pluginId === "string" ? body.pluginId : void 0),
  "/preferences/for-run": (service, principal, body) => service.preferencesForRunBinding(principal, String(body.pluginId ?? "")),
  "/drafts/create": (service, principal, body) => service.personalDraftCreate(principal, {
    ...typeof body.pluginId === "string" ? { pluginId: body.pluginId } : {},
    title: String(body.title ?? ""),
    body: String(body.body ?? "")
  }),
  "/drafts/list": (service, principal) => service.personalDraftsListMine(principal),
  "/drafts/update": (service, principal, body) => service.personalDraftUpdateMine(principal, String(body.draftId ?? ""), Number(body.expectedRevision ?? 0), {
    ...typeof body.title === "string" ? { title: body.title } : {},
    ...typeof body.body === "string" ? { body: body.body } : {}
  }),
  "/drafts/delete": (service, principal, body) => service.personalDraftDeleteMine(principal, String(body.draftId ?? "")),
  "/learning/cases/open": (service, principal, body) => service.learningCaseOpen(contextFrom(principal, body), {
    sourceEvent: body.sourceEvent,
    hypothesisKey: String(body.hypothesisKey ?? ""),
    ...typeof body.category === "string" ? { category: body.category } : {}
  }),
  "/learning/cases/list": (service, principal, body) => service.learningCases(contextFrom(principal, body), {
    ...typeof body.status === "string" ? { status: body.status } : {},
    ...typeof body.limit === "number" ? { limit: body.limit } : {}
  }),
  "/learning/cases/dispose": (service, principal, body) => service.learningCaseDispose(
    contextFrom(principal, body),
    String(body.caseId ?? ""),
    body.disposition,
    typeof body.reason === "string" ? body.reason : void 0
  ),
  "/learning/cases/propose": (service, principal, body) => service.proposeFromCase(contextFrom(principal, body), principal, {
    caseId: String(body.caseId ?? ""),
    contributionConfirmed: body.contributionConfirmed === true,
    idempotencyKey: String(body.idempotencyKey ?? ""),
    draft: body.draft ?? {}
  }),
  "/usage/run": (service, principal, body) => {
    const scope = usageScopeFrom(body.scope);
    return service.recordRunKnowledgeUsage(principal, {
      runId: String(body.runId ?? ""),
      usages: Array.isArray(body.usages) ? body.usages : [],
      ...scope !== void 0 ? { scope } : {}
    });
  },
  // v11 DVP 母本模板注册表（缺陷 c）。register/pin=操作者/控制面动作（员工通道，走普通 authenticator）；
  // latest/list=生成端只读取值。租户一律来自连接身份，请求体不参与。
  "/templates/register": (service, principal, body) => service.templateRegister(principal, {
    pluginId: String(body.pluginId ?? ""),
    assetBase64: String(body.assetBase64 ?? ""),
    ...typeof body.sha256 === "string" ? { sha256: body.sha256 } : {},
    ...typeof body.sourceProject === "string" ? { sourceProject: body.sourceProject } : {},
    ...typeof body.note === "string" ? { note: body.note } : {}
  }),
  "/templates/latest": (service, principal, body) => service.templateLatest({ pluginId: String(body.pluginId ?? ""), orgId: principal.orgId, region: principal.region }),
  "/templates/list": (service, principal, body) => service.templateList({ pluginId: String(body.pluginId ?? ""), orgId: principal.orgId, region: principal.region }),
  "/templates/pin": (service, principal, body) => service.templatePin(principal, {
    pluginId: String(body.pluginId ?? ""),
    version: body.version === null ? null : Number(body.version)
  }),
  "/learning/cases/projects": (service, principal, body) => service.learningCaseProjects(contextFrom(principal, body), {
    ...typeof body.status === "string" ? { status: body.status } : {}
  }),
  // KT-3：规则级采用账（对账四元组）。只传标识与摘要，服务端另做引用校验。
  "/usage/rules": (service, principal, body) => service.recordRunRuleUsage(principal, {
    runId: String(body.runId ?? ""),
    matrixDigest: String(body.matrixDigest ?? ""),
    rules: Array.isArray(body.rules) ? body.rules : []
  }),
  "/revalidation/request": (service, principal, body) => service.requestRevalidation(contextFrom(principal, body), principal, {
    knowledgeId: String(body.knowledgeId ?? ""),
    ...typeof body.revision === "number" ? { revision: body.revision } : {},
    reasonCode: body.reasonCode,
    ...typeof body.note === "string" ? { note: body.note } : {}
  }),
  "/revalidation/list": (service, principal, body) => service.revalidationRequests(contextFrom(principal, body), {
    ...typeof body.knowledgeId === "string" ? { knowledgeId: body.knowledgeId } : {},
    ...typeof body.state === "string" ? { state: body.state } : {}
  }),
  "/revalidation/resolve": (service, principal, body) => {
    service.resolveRevalidation(contextFrom(principal, body), String(body.requestId ?? ""), principal);
    return { ok: true };
  },
  "/releases/list": (service, principal, body) => service.releasesList(principal, {
    pluginId: String(body.pluginId ?? ""),
    ...typeof body.state === "string" ? { state: body.state } : {},
    ...typeof body.limit === "number" ? { limit: body.limit } : {}
  }),
  "/releases/publish": (service, principal, body) => service.publishRelease(principal, {
    pluginId: String(body.pluginId ?? ""),
    audience: String(body.audience ?? ""),
    entries: (Array.isArray(body.entries) ? body.entries : []).map((entry) => {
      const raw = entry;
      return {
        knowledgeId: String(raw?.knowledgeId ?? ""),
        revision: Number(raw?.revision ?? 0),
        ...typeof raw?.form === "string" ? { form: raw.form } : {}
      };
    }),
    ...typeof body.evalReportRef === "string" ? { evalReportRef: body.evalReportRef } : {},
    ...typeof body.changeRef === "string" ? { changeRef: body.changeRef } : {},
    expectedVersion: Number(body.expectedVersion ?? 0)
  }),
  "/releases/withdraw": (service, principal, body) => service.withdrawRelease(principal, String(body.releaseId ?? ""), String(body.reason ?? "")),
  "/releases/rollback": (service, principal, body) => service.rollbackRelease(principal, {
    pluginId: String(body.pluginId ?? ""),
    expectedVersion: Number(body.expectedVersion ?? 0),
    ...typeof body.toReleaseId === "string" ? { toReleaseId: body.toReleaseId } : {},
    reason: String(body.reason ?? "")
  }),
  "/releases/pointer": (service, principal, body) => service.releasePointerInfo(principal, String(body.pluginId ?? "")),
  // H03-04 审核面：候选清单与操作者验收（服务凭据通道；员工 token 不可达）。
  "/review/candidates": (service, principal, body) => service.reviewCandidates(principal, contextFrom(principal, body), {
    ...typeof body.pluginId === "string" ? { pluginId: body.pluginId } : {},
    ...typeof body.projectId === "string" ? { projectId: body.projectId } : {},
    ...typeof body.limit === "number" ? { limit: body.limit } : {}
  }),
  "/review/candidates/accept": (service, principal, body) => service.acceptReviewCandidate(
    principal,
    contextFrom(principal, body),
    String(body.candidateId ?? ""),
    Number(body.expectedRevision ?? 0)
  ),
  "/snapshot/resolve": (service, principal, body) => {
    const raw = body;
    const context = {
      pluginId: String(raw.pluginId ?? ""),
      ...typeof raw.projectId === "string" ? { projectId: raw.projectId } : {},
      ...principal.orgId !== void 0 ? { orgId: principal.orgId } : {},
      ...principal.region !== void 0 ? { region: principal.region } : {}
    };
    if (raw.orgId !== void 0 && raw.orgId !== principal.orgId) throw new Error("KNOWLEDGE_SCOPE_ESCALATION");
    if (raw.region !== void 0 && raw.region !== principal.region) throw new Error("KNOWLEDGE_SCOPE_ESCALATION");
    return readSnapshot(service.storePath, context);
  },
  // D11 中心知识固定绑定（服务间路由，走服务凭据；不挂员工入口）。
  "/binding/bind": (service, principal, body) => {
    for (const key of ["orgId", "region", "actorId"]) {
      if (body[key] !== void 0) throw new Error("KNOWLEDGE_SCOPE_ESCALATION");
    }
    return service.bindKnowledge(principal, {
      pluginId: String(body.pluginId ?? ""),
      projectId: String(body.projectId ?? ""),
      ...typeof body.scenario === "string" ? { scenario: body.scenario } : {},
      ...typeof body.edc === "string" ? { edc: body.edc } : {},
      ...typeof body.locale === "string" ? { locale: body.locale } : {},
      appId: String(body.appId ?? ""),
      appVersion: String(body.appVersion ?? ""),
      releaseDigest: String(body.releaseDigest ?? ""),
      ...typeof body.idempotencyKey === "string" ? { idempotencyKey: body.idempotencyKey } : {},
      ...typeof body.requestedTtlSeconds === "number" ? { requestedTtlSeconds: body.requestedTtlSeconds } : {},
      ...typeof body.expectedReleaseVersion === "number" ? { expectedReleaseVersion: body.expectedReleaseVersion } : {},
      ...body.declaration === "consumes" || body.declaration === "declared-none" ? { declaration: body.declaration } : {}
    });
  },
  "/binding/get": (service, principal, body) => service.getBinding(principal, {
    bindId: String(body.bindId ?? ""),
    ...typeof body.bindDigest === "string" ? { bindDigest: body.bindDigest } : {}
  }),
  "/binding/revalidate": (service, principal, body) => service.revalidateBinding(principal, {
    bindId: String(body.bindId ?? ""),
    bindDigest: String(body.bindDigest ?? ""),
    ...body.need === "records" || body.need === "digest-only" ? { need: body.need } : {}
  }),
  "/binding/read": (service, principal, body) => {
    const raw = body;
    if (raw.orgId !== void 0 && raw.orgId !== principal.orgId) throw new Error("KNOWLEDGE_SCOPE_ESCALATION");
    if (raw.region !== void 0 && raw.region !== principal.region) throw new Error("KNOWLEDGE_SCOPE_ESCALATION");
    const context = {
      pluginId: String(raw.pluginId ?? ""),
      ...typeof raw.projectId === "string" ? { projectId: raw.projectId } : {},
      ...typeof raw.scenario === "string" ? { scenario: raw.scenario } : {},
      ...typeof raw.edc === "string" ? { edc: raw.edc } : {},
      ...typeof raw.locale === "string" ? { locale: raw.locale } : {},
      ...principal.orgId !== void 0 ? { orgId: principal.orgId } : {},
      ...principal.region !== void 0 ? { region: principal.region } : {}
    };
    return service.readPinned(context, {
      runId: String(raw.runId ?? ""),
      pluginId: String(raw.pluginId ?? ""),
      ...typeof raw.projectId === "string" ? { projectId: raw.projectId } : {},
      ...typeof raw.scenario === "string" ? { scenario: raw.scenario } : {},
      ...typeof raw.query === "string" ? { query: raw.query } : {},
      ...raw.consumer !== void 0 ? { consumer: readPinnedConsumer(raw.consumer) } : {},
      ...Array.isArray(raw.topics) ? { topics: raw.topics } : {},
      ...typeof raw.offset === "number" ? { offset: raw.offset } : {},
      ...typeof raw.limit === "number" ? { limit: raw.limit } : {}
    }, {
      ...typeof raw.query === "string" ? { query: raw.query } : {},
      ...Array.isArray(raw.topics) ? { topics: raw.topics } : {},
      ...typeof raw.offset === "number" ? { offset: raw.offset } : {},
      ...typeof raw.limit === "number" ? { limit: raw.limit } : {}
    });
  },
  // D23 独立验证（V 族，服务间通道）：主体种类与身份来自身份连接，请求体不得自报 kind/org/region。
  "/receipt/issue": (service, principal, body) => {
    for (const key of ["orgId", "region", "actorId", "kind"]) {
      if (body[key] !== void 0) throw new Error("KNOWLEDGE_SCOPE_ESCALATION");
    }
    return service.issueValidationRequest(principal, {
      pluginId: String(body.pluginId ?? ""),
      ...typeof body.projectId === "string" ? { projectId: body.projectId } : {},
      knowledgeId: String(body.knowledgeId ?? ""),
      revision: Number(body.revision ?? 0),
      validatorId: String(body.validatorId ?? ""),
      executionEpoch: Number(body.executionEpoch ?? 0),
      executorId: String(body.executorId ?? "")
    });
  },
  "/receipt/apply": (service, principal, body) => {
    for (const key of ["orgId", "region", "actorId", "kind"]) {
      if (body[key] !== void 0) throw new Error("KNOWLEDGE_SCOPE_ESCALATION");
    }
    return service.applyValidationReceipt(principal, {
      requestId: String(body.requestId ?? ""),
      executionEpoch: Number(body.executionEpoch ?? 0),
      permissionId: String(body.permissionId ?? ""),
      receipt: body.receipt
    });
  },
  "/receipt/outcome": (service, principal, body) => service.queryValidationOutcome(principal, {
    pluginId: String(body.pluginId ?? ""),
    knowledgeId: String(body.knowledgeId ?? ""),
    ...typeof body.revision === "number" ? { revision: body.revision } : {}
  }),
  // 候选自动验证：台账查询与有界泵（仅 operator/service，员工面不可达）。
  "/validation/tasks": (service, principal, body) => service.validationTasks(principal, {
    ...typeof body.limit === "number" ? { limit: body.limit } : {}
  }),
  "/validation/tasks/drain": (service, principal, body) => {
    if (!["operator", "service"].includes(principal.kind ?? "")) throw new Error("KNOWLEDGE_VALIDATION_FORBIDDEN");
    return service.drainValidationTasks({
      ...typeof body.limit === "number" ? { limit: body.limit } : {},
      ...typeof body.executorId === "string" ? { executorId: body.executorId } : {},
      ...typeof body.leaseTtlMs === "number" ? { leaseTtlMs: body.leaseTtlMs } : {},
      ...typeof body.maxAttempts === "number" ? { maxAttempts: body.maxAttempts } : {}
    });
  },
  // KNW-11：业务裁定通道——只有 operator 可发起；具名负责人本人由服务内负责人名单再核。
  "/business-decision": (service, principal, body) => {
    if ((principal.kind ?? "") !== "operator") throw new Error("KNOWLEDGE_VALIDATION_FORBIDDEN");
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("KNOWLEDGE_BUSINESS_DECISION_INVALID");
    return service.decideBusinessActivation(principal, body);
  },
  // KNW-10：验证镜头读取——只有 operator 可发起；查看者角色与本案授权由注入的名册端口再核。
  "/lens/read": (service, principal, body) => {
    if ((principal.kind ?? "") !== "operator") throw new Error("KNOWLEDGE_VALIDATION_FORBIDDEN");
    if (!body || typeof body !== "object" || Array.isArray(body) || typeof body.knowledgeId !== "string" || !body.knowledgeId.trim())
      throw new Error("KNOWLEDGE_LENS_REQUEST_INVALID");
    return service.readCandidate(principal, {
      knowledgeId: body.knowledgeId,
      ...typeof body.revision === "number" ? { revision: body.revision } : {}
    });
  },
  // KNW-16：shared/project 范围受控写入口——operator 治理动作；主体与租户来自连接身份，
  // 请求体不得自报；另建新 ID 落候选，原记录一字不改。
  "/scope/promote": (service, principal, body) => {
    if ((principal.kind ?? "") !== "operator") throw new Error("KNOWLEDGE_VALIDATION_FORBIDDEN");
    if (!body || typeof body !== "object" || Array.isArray(body) || typeof body.knowledgeId !== "string" || !body.knowledgeId.trim() || !Number.isSafeInteger(body.revision) || body.revision < 1 || !body.target || typeof body.target !== "object" || Array.isArray(body.target) || typeof body.idempotencyKey !== "string" || !body.idempotencyKey.trim() || !body.authorization || typeof body.authorization !== "object" || Array.isArray(body.authorization))
      throw new Error("KNOWLEDGE_PROMOTION_REQUEST_INVALID");
    return service.promoteScope(principal, body);
  },
  // KNW-26：文控源登记入口——operator/service 治理动作（员工通道）；actor 取连接身份，
  // 请求体不得自报。显式给 sourceId+revision 且来源已有历史修订时，registry 触发 SOURCE_CHANGED 影响。
  "/sources/register": (service, principal, body) => {
    if (!["operator", "service"].includes(principal.kind ?? "")) throw new Error("KNOWLEDGE_SOURCE_NOT_ALLOWED");
    if (!body || typeof body !== "object" || Array.isArray(body) || typeof body.sourceId !== "string" || !body.sourceId.trim() || !Number.isSafeInteger(body.revision) || body.revision < 1 || typeof body.category !== "string" || !body.category.trim() || typeof body.authority !== "string" || !body.authority.trim() || typeof body.owner !== "string" || !body.owner.trim() || !body.locator || typeof body.locator !== "object" || Array.isArray(body.locator) || !body.rights || typeof body.rights !== "object" || Array.isArray(body.rights) || body.bodyClass !== "generic" && body.bodyClass !== "project" || typeof body.shared !== "boolean")
      throw new Error("KNOWLEDGE_SOURCE_INPUT_INVALID");
    return service.registerKnowledgeSource({
      source: body,
      actor: principal.actorId
    });
  },
  // KNW-30：分诊决定登记——operator/service 治理动作；决定形状与授权/计划清单在服务端校验，
  // 闸门拒绝按 KNOWLEDGE_TRIAGE_REJECTED:<门码> 稳定返回，不落库。
  "/triage/decisions": (service, principal, body) => {
    if (!["operator", "service"].includes(principal.kind ?? "")) throw new Error("KNOWLEDGE_TRIAGE_NOT_ALLOWED");
    const decision = body.decision;
    const decidedBy = decision?.decidedBy;
    const isStringList = (value) => Array.isArray(value) && value.every((item) => typeof item === "string");
    if (!decision || typeof decision !== "object" || Array.isArray(decision) || typeof decision.caseId !== "string" || !decision.caseId.trim() || typeof decision.category !== "string" || !decision.category.trim() || typeof decision.planId !== "string" || !decision.planId.trim() || typeof decision.at !== "string" || !decision.at.trim() || !isStringList(decision.reasons) || !decidedBy || typeof decidedBy !== "object" || Array.isArray(decidedBy) || typeof decidedBy.subject !== "string" || !decidedBy.subject.trim() || typeof decidedBy.independent !== "boolean" || !isStringList(body.authorizedSubjects) || !isStringList(body.approvedPlanIds) || body.adoption !== void 0 && (typeof body.adoption !== "object" || Array.isArray(body.adoption)))
      throw new Error("KNOWLEDGE_TRIAGE_INPUT_INVALID");
    return service.recordTriageDecision({
      decision,
      authorizedSubjects: body.authorizedSubjects,
      approvedPlanIds: body.approvedPlanIds,
      ...body.adoption !== void 0 ? { adoption: body.adoption } : {}
    });
  },
  // REG-07：审计链校验/锚点/重设基线/导出——治理面，此前四个服务方法没有任何生产调用入口。
  //  校验、落锚点、导出：operator 或 service；重设基线：仅 operator（人工治理动作，服务身份不得自我批准
  //  把「库被回滚」的截断事实追认为无问题）。
  "/audit/verify": (service, principal) => {
    if (!["operator", "service"].includes(principal.kind ?? "")) throw new Error("KNOWLEDGE_AUDIT_FORBIDDEN");
    return service.verifyAuditChain();
  },
  "/audit/anchor": (service, principal, body) => {
    if (!["operator", "service"].includes(principal.kind ?? "")) throw new Error("KNOWLEDGE_AUDIT_FORBIDDEN");
    return service.recordAuditAnchor(String(body.reason ?? ""));
  },
  "/audit/anchor/rebaseline": (service, principal, body) => {
    if (principal.kind !== "operator") throw new Error("KNOWLEDGE_AUDIT_FORBIDDEN");
    return service.auditAnchorRebaseline(String(body.reason ?? ""), String(body.ticket ?? ""));
  },
  "/audit/export": (service, principal, body) => {
    if (!["operator", "service"].includes(principal.kind ?? "")) throw new Error("KNOWLEDGE_AUDIT_FORBIDDEN");
    return service.auditExport({
      ...typeof body.afterSequence === "number" ? { afterSequence: body.afterSequence } : {},
      ...typeof body.limit === "number" ? { limit: body.limit } : {}
    });
  },
  // 控制面只读供数：运行知识引用 / 覆盖矩阵 / 项目档案。只读路由，不挂服务间凭据——
  // 覆盖矩阵按转发头主体做租户收窄；体不合法一律 400，档案缺失按不存在掩蔽（404）。
  "/citations": (service, principal, body) => {
    void principal;
    if (!body || typeof body !== "object" || Array.isArray(body) || typeof body.runId !== "string" || !body.runId.trim())
      throw new Error("KNOWLEDGE_CITATIONS_REQUEST_INVALID");
    return { items: service.runCitationFacts(body.runId) };
  },
  "/coverage-facts": (service, principal, body) => {
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("KNOWLEDGE_COVERAGE_FACTS_REQUEST_INVALID");
    if (body.pluginIds !== void 0 && (!Array.isArray(body.pluginIds) || body.pluginIds.some((id) => typeof id !== "string")))
      throw new Error("KNOWLEDGE_COVERAGE_FACTS_REQUEST_INVALID");
    const filter = Array.isArray(body.pluginIds) ? { pluginIds: body.pluginIds } : {};
    return service.coverageFacts(principal, filter);
  },
  "/project-profile": (service, principal, body) => {
    void principal;
    if (!body || typeof body !== "object" || Array.isArray(body) || typeof body.projectId !== "string" || !body.projectId.trim())
      throw new Error("KNOWLEDGE_PROJECT_PROFILE_REQUEST_INVALID");
    const profile = service.projectProfile(body.projectId);
    if (profile === void 0) throw new Error("KNOWLEDGE_PROJECT_PROFILE_NOT_FOUND");
    return profile;
  },
  // KNW-19：taxonomy 术语登记——operator/service 治理动作；术语形状与别名归一冲突由 terms.ts 校验。
  "/taxonomy/terms": (service, principal, body) => {
    if (!["operator", "service"].includes(principal.kind ?? "")) throw new Error("KNOWLEDGE_TAXONOMY_NOT_ALLOWED");
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("KNOWLEDGE_TAXONOMY_TERM_INVALID");
    return service.registerTaxonomyTerm(principal, body);
  },
  // PRJ-05：项目档案人工更正——operator 治理动作；actor 取连接身份，请求体不得自报。
  "/project-profile/corrections": (service, principal, body) => {
    if (principal.kind !== "operator") throw new Error("KNOWLEDGE_PROFILE_CORRECTION_NOT_ALLOWED");
    if (!body || typeof body !== "object" || Array.isArray(body) || typeof body.projectId !== "string" || !body.projectId.trim() || !Number.isSafeInteger(body.baseRevision) || body.baseRevision < 1 || typeof body.field !== "string" || !body.field.trim() || typeof body.value !== "string" || !body.value.trim() || typeof body.reason !== "string" || !body.reason.trim() || !Array.isArray(body.evidence) || body.evidence.length === 0 || body.evidence.some((item) => !item || typeof item !== "object" || Array.isArray(item)) || body.actor !== void 0)
      throw new Error("KNOWLEDGE_PROFILE_CORRECTION_INVALID");
    return service.correctProjectProfile(principal, {
      projectId: body.projectId,
      baseRevision: body.baseRevision,
      field: body.field,
      value: body.value,
      evidence: body.evidence,
      reason: body.reason
    });
  },
  // FAL-10：区域可信撤回水位登记——operator/service 治理动作；主体来自连接身份，不入请求体。
  "/revocation/watermark": (service, principal, body) => service.recordRevocationWatermark(principal, {
    orgId: String(body.orgId ?? ""),
    region: String(body.region ?? ""),
    watermark: Number(body.watermark)
  })
};
function parseServicePresentation(request) {
  const raw = request.headers["x-dsh-service-presentation"];
  const purpose = request.headers["x-dsh-purpose"];
  const signature = request.headers["x-dsh-service-signature"];
  if (typeof raw !== "string" || typeof purpose !== "string" || purpose.trim() === "") return null;
  if (typeof signature !== "string" || signature.trim() === "") return null;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const candidate = parsed;
  const delegation = candidate.delegation;
  const delegationValid = delegation === null || typeof delegation === "object" && delegation !== null && typeof delegation.subject === "string" && (delegation.kind === "operator" || delegation.kind === "service");
  if (typeof candidate.subjectService !== "string" || typeof candidate.audience !== "string" || typeof candidate.keyId !== "string" || !Array.isArray(candidate.purposes) || candidate.purposes.some((item) => typeof item !== "string") || typeof candidate.notBefore !== "string" || typeof candidate.notAfter !== "string" || !delegationValid) {
    return null;
  }
  return { presentation: candidate, purpose };
}
function knowledgeServiceDecisionIdOf(input) {
  const lines = [
    `subject:${input.presentation.subjectService}`,
    `audience:${input.presentation.audience}`,
    `purpose:${input.request.purpose}`,
    `at:${input.request.at}`,
    `delegation:${input.presentation.delegation?.subject ?? ""}`,
    `delegationKind:${input.presentation.delegation?.kind ?? ""}`,
    `project:${input.presentation.delegation?.projectId ?? ""}`
  ].sort();
  return createHash12("sha256").update(lines.join("\n")).digest("hex");
}
function servicePresentationDenial(options, request, at) {
  const parsed = parseServicePresentation(request);
  if (parsed === null) return { denial: "SERVICE_PRESENTATION_MISSING" };
  const verifier = options.servicePresentationVerifier ?? verifyKnowledgeServicePresentation;
  const verdict = verifier({
    presentation: parsed.presentation,
    trust: options.serviceTrust,
    request: { purpose: parsed.purpose, at }
  });
  const decisionId = knowledgeServiceDecisionIdOf({
    presentation: parsed.presentation,
    request: { purpose: parsed.purpose, at }
  });
  options.serviceDecisionSink?.({
    decisionId,
    accepted: verdict.accepted,
    subjectService: parsed.presentation.subjectService,
    purpose: parsed.purpose,
    at,
    ...verdict.accepted ? {} : { code: verdict.code ?? "SERVICE_PRESENTATION_DENIED" }
  });
  return verdict.accepted ? { decisionId } : { denial: verdict.code ?? "SERVICE_PRESENTATION_DENIED", decisionId };
}
function verifyKnowledgeServicePresentation(input) {
  const { presentation, trust, request } = input;
  if (!trust.trustedUpstreams.includes(presentation.subjectService)) return { accepted: false, code: "SERVICE_SUBJECT_UNTRUSTED" };
  if (presentation.audience !== trust.audience) return { accepted: false, code: "SERVICE_AUDIENCE_MISMATCH" };
  if (!presentation.purposes.includes(request.purpose)) return { accepted: false, code: "SERVICE_PURPOSE_NOT_GRANTED" };
  if (!trust.acceptedPurposes.includes(request.purpose)) return { accepted: false, code: "SERVICE_PURPOSE_NOT_ACCEPTED" };
  const at = Date.parse(request.at);
  const notBefore = Date.parse(presentation.notBefore);
  const notAfter = Date.parse(presentation.notAfter);
  if (!Number.isFinite(at) || !Number.isFinite(notBefore) || !Number.isFinite(notAfter) || at < notBefore || at > notAfter) {
    return { accepted: false, code: "SERVICE_TIME_INVALID" };
  }
  if (presentation.delegation === null || presentation.delegation.subject.trim().length === 0) {
    return { accepted: false, code: "SERVICE_DELEGATION_SUBJECT_MISSING" };
  }
  return { accepted: true };
}
var SERVICE_ROUTES = /* @__PURE__ */ new Set([
  "/learning/capture-safe",
  "/usage/run",
  "/usage/rules",
  "/binding/bind",
  "/binding/get",
  "/binding/revalidate",
  "/binding/read",
  "/snapshot/resolve",
  "/releases/publish",
  "/releases/withdraw",
  "/releases/rollback",
  // H03-04 审核面：验收是操作者命令，走服务凭据（控制面代操作者调用）。
  "/review/candidates",
  "/review/candidates/accept",
  "/receipt/issue",
  "/receipt/apply",
  "/receipt/outcome",
  // REG-07：审计链治理面（校验/锚点/重设基线/导出）走服务凭据通道。
  "/audit/verify",
  "/audit/anchor",
  "/audit/anchor/rebaseline",
  "/audit/export",
  // H01-02：模板注册/固定=操作者/控制面动作，走服务凭据通道（员工 token 不得访问）。
  "/templates/register",
  "/templates/pin"
]);
function createKnowledgeServiceServer(options) {
  const maxBodyBytes = options.maxBodyBytes ?? 1e6;
  const server = createServer((request, response) => {
    void handleRequest(options, request, response);
  });
  return server;
}
async function handleRequest(options, request, response) {
  const maxBodyBytes = options.maxBodyBytes ?? 1e6;
  const rawCorrelation = request.headers["x-correlation-id"];
  const inboundCorrelation = typeof rawCorrelation === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(rawCorrelation) ? rawCorrelation : void 0;
  const respond = (status, payload) => {
    response.statusCode = status;
    response.setHeader("content-type", "application/json");
    if (inboundCorrelation !== void 0) response.setHeader("x-correlation-id", inboundCorrelation);
    response.end(JSON.stringify(payload));
  };
  let routePath = "/";
  try {
    const url = new URL(request.url ?? "/", "http://localhost");
    const path = url.pathname.replace(/\/+$/, "") || "/";
    routePath = path;
    if (request.method === "GET" && path === "/health") {
      respond(200, { ok: true });
      return;
    }
    if (request.method === "GET" && path === "/taxonomy/terms") {
      let reader;
      try {
        reader = await options.authenticator(request);
      } catch {
        respond(401, { ok: false, error: "KNOWLEDGE_AUTH_REQUIRED" });
        return;
      }
      const taxonomyVersion = url.searchParams.get("taxonomyVersion") ?? "";
      const namespace = url.searchParams.get("namespace");
      const result2 = options.service.listTaxonomyTerms(reader, {
        taxonomyVersion,
        ...namespace !== null ? { namespace } : {}
      });
      respond(200, { ok: true, result: result2 });
      return;
    }
    if (request.method !== "POST") {
      respond(405, { ok: false, error: "KNOWLEDGE_HTTP_METHOD_NOT_ALLOWED" });
      return;
    }
    const route = ROUTES[path];
    if (!route) {
      respond(404, { ok: false, error: "KNOWLEDGE_HTTP_ROUTE_NOT_FOUND" });
      return;
    }
    const allowLocalSnapshot = options.allowLocalSnapshot ?? options.serviceAuthenticator === void 0;
    const authenticator = SERVICE_ROUTES.has(path) ? options.serviceAuthenticator ?? options.authenticator : options.authenticator;
    let principal;
    try {
      principal = await authenticator(request);
    } catch {
      respond(401, { ok: false, error: "KNOWLEDGE_AUTH_REQUIRED" });
      return;
    }
    if (SERVICE_ROUTES.has(path) && options.serviceTrust !== void 0) {
      const decision = servicePresentationDenial(options, request, (/* @__PURE__ */ new Date()).toISOString());
      if (decision.denial !== void 0) {
        respond(403, {
          ok: false,
          error: "KNOWLEDGE_SERVICE_PRESENTATION_DENIED",
          detail: decision.denial,
          ...decision.decisionId !== void 0 ? { authorizationDecisionId: decision.decisionId } : {}
        });
        return;
      }
    }
    if (path === "/snapshot/resolve" && !allowLocalSnapshot) {
      respond(404, { ok: false, error: "KNOWLEDGE_HTTP_ROUTE_NOT_FOUND" });
      return;
    }
    const chunks = [];
    let bytes = 0;
    let aborted = false;
    const bodyLimit = path === "/templates/register" ? options.templateMaxBodyBytes ?? TEMPLATE_MAX_BASE64_CHARS + 2e6 : maxBodyBytes;
    for await (const chunk of request) {
      bytes += chunk.length;
      if (bytes > bodyLimit) {
        aborted = true;
        break;
      }
      chunks.push(chunk);
    }
    if (aborted) {
      respond(413, { ok: false, error: "KNOWLEDGE_HTTP_BODY_TOO_LARGE" });
      return;
    }
    const bodyText = Buffer.concat(chunks).toString("utf8");
    const body = bodyText ? JSON.parse(bodyText) : {};
    const result = await route(options.service, principal, body);
    respond(ROUTE_CREATED_CODES.has(routePath) ? 201 : 200, { ok: true, result });
  } catch (error) {
    const code = error instanceof Error ? error.message : "KNOWLEDGE_HTTP_INTERNAL";
    const base = code.split(":")[0] ?? code;
    respond(ROUTE_FORBIDDEN_CODES.get(routePath)?.has(base) === true ? 403 : knowledgeErrorStatus(base), { ok: false, error: base });
  }
}

// src/access.ts
function safeContext(principal, context) {
  if (!["operator", "service"].includes(principal.kind ?? "")) throw new Error("KNOWLEDGE_SAFE_CAPTURE_NOT_ALLOWED");
  if (context.orgId !== void 0 && context.orgId !== principal.orgId || context.region !== void 0 && context.region !== principal.region) throw new Error("KNOWLEDGE_SCOPE_ESCALATION");
  return {
    ...context,
    ...principal.orgId !== void 0 ? { orgId: principal.orgId } : {},
    ...principal.region !== void 0 ? { region: principal.region } : {}
  };
}
var InProcessKnowledgeAccess = class {
  constructor(service) {
    this.service = service;
  }
  service;
  async captureSafeAbstract(principal, context, input) {
    return this.service.captureSafeAbstract(safeContext(principal, context), input, principal.actorId);
  }
  preferencesGetMine(principal, options) {
    return Promise.resolve(this.service.preferencesGetMine(principal, options));
  }
  preferencesSetMine(principal, input) {
    return Promise.resolve(this.service.preferencesSetMine(principal, input));
  }
  preferencesPauseMine(principal, key, pluginId) {
    return Promise.resolve(this.service.preferencesPauseMine(principal, key, pluginId));
  }
  preferencesDeleteMine(principal, key, pluginId) {
    return Promise.resolve(this.service.preferencesDeleteMine(principal, key, pluginId));
  }
  personalDraftCreate(principal, input) {
    return Promise.resolve(this.service.personalDraftCreate(principal, input));
  }
  personalDraftListMine(principal) {
    return Promise.resolve(this.service.personalDraftsListMine(principal));
  }
  personalDraftUpdateMine(principal, draftId, expectedRevision, patch) {
    return Promise.resolve(this.service.personalDraftUpdateMine(principal, draftId, expectedRevision, patch));
  }
  personalDraftDeleteMine(principal, draftId) {
    return Promise.resolve(this.service.personalDraftDeleteMine(principal, draftId));
  }
  learningCaseOpen(principal, context, input) {
    return Promise.resolve(this.service.learningCaseOpen(context, input));
  }
  learningCases(principal, context, options) {
    return Promise.resolve(this.service.learningCases(context, options));
  }
  learningCaseDispose(principal, context, caseId, disposition, reason) {
    return Promise.resolve(this.service.learningCaseDispose(context, caseId, disposition, reason));
  }
  proposeFromCase(context, principal, input) {
    return Promise.resolve(
      this.service.proposeFromCase(context, principal, input)
    );
  }
  releasesList(principal, input) {
    return Promise.resolve(this.service.releasesList(principal, input));
  }
  publishRelease(principal, input) {
    return Promise.resolve(this.service.publishRelease(principal, input));
  }
  withdrawRelease(principal, releaseId, reason) {
    return Promise.resolve(this.service.withdrawRelease(principal, releaseId, reason));
  }
  rollbackRelease(principal, input) {
    return Promise.resolve(this.service.rollbackRelease(principal, input));
  }
  releasePointerInfo(principal, pluginId) {
    return Promise.resolve(this.service.releasePointerInfo(principal, pluginId));
  }
  reviewCandidates(principal, context, options = {}) {
    return Promise.resolve(this.service.reviewCandidates(principal, context, options));
  }
  acceptReviewCandidate(principal, context, input) {
    return Promise.resolve(this.service.acceptReviewCandidate(principal, context, input.candidateId, input.expectedRevision));
  }
  bindKnowledge(principal, input) {
    return Promise.resolve(this.service.bindKnowledge(principal, input));
  }
  getBinding(principal, input) {
    return Promise.resolve(this.service.getBinding(principal, input));
  }
  revalidateBinding(principal, input) {
    return Promise.resolve(this.service.revalidateBinding(principal, input));
  }
  readPinned(principal, input) {
    const context = {
      pluginId: input.pluginId,
      ...input.projectId !== void 0 ? { projectId: input.projectId } : {},
      ...input.scenario !== void 0 ? { scenario: input.scenario } : {},
      ...input.edc !== void 0 ? { edc: input.edc } : {},
      ...input.locale !== void 0 ? { locale: input.locale } : {},
      ...principal.orgId !== void 0 ? { orgId: principal.orgId } : {},
      ...principal.region !== void 0 ? { region: principal.region } : {}
    };
    return Promise.resolve(
      this.service.readPinned(context, input, {
        ...input.query !== void 0 ? { query: input.query } : {},
        ...input.topics !== void 0 ? { topics: input.topics } : {},
        ...input.offset !== void 0 ? { offset: input.offset } : {},
        ...input.limit !== void 0 ? { limit: input.limit } : {}
      })
    );
  }
  issueValidationRequest(principal, input) {
    return Promise.resolve(this.service.issueValidationRequest(principal, input));
  }
  applyValidationReceipt(principal, input) {
    return Promise.resolve(this.service.applyValidationReceipt(principal, input));
  }
  queryValidationOutcome(principal, input) {
    return Promise.resolve(this.service.queryValidationOutcome(principal, input));
  }
  drainValidationTasks(_principal, options) {
    return this.service.drainValidationTasks(options);
  }
  /** L01-C：同进程部署同样要落运行使用账——此前本实现缺该方法，控制面 `pushKnowledgeUsage`
   *  直接跳过，等于同进程部署永不记账（评估报告恒为 0）。服务身份由本适配器固定，
   *  不接受调用方自报 principal。 */
  recordRunUsage(input) {
    return Promise.resolve(
      this.service.recordRunKnowledgeUsage(
        { actorId: "service:platform-control", kind: "service" },
        {
          runId: input.runId,
          usages: input.usages,
          ...input.scope !== void 0 ? { scope: input.scope } : {}
        }
      )
    );
  }
  /** KT-3：同进程部署的规则级采用账（对账四元组），同样只落标识与摘要。 */
  recordRunRuleUsage(input) {
    return Promise.resolve(
      this.service.recordRunRuleUsage(
        { actorId: "service:platform-control", kind: "service" },
        { runId: input.runId, matrixDigest: input.matrixDigest, rules: input.rules }
      )
    );
  }
  /** 控制面只读供数：同进程直接转发 service 只读方法（租户按调用方主体收窄）。 */
  runCitationFacts(runId) {
    return Promise.resolve(this.service.runCitationFacts(runId));
  }
  coverageFacts(principal, filter = {}) {
    return Promise.resolve(this.service.coverageFacts(principal, filter));
  }
  projectProfile(projectId) {
    return Promise.resolve(this.service.projectProfile(projectId));
  }
  /** 验证镜头读取转发：同进程直接转发 service（KNW-10；查看者名册由服务端装配裁决）。 */
  readCandidate(principal, input) {
    return Promise.resolve(this.service.readCandidate(principal, input));
  }
  templateRegister(principal, input) {
    return Promise.resolve(this.service.templateRegister(principal, input));
  }
  templateLatest(principal, input) {
    void principal;
    return Promise.resolve(this.service.templateLatest(input));
  }
  templateList(principal, input) {
    void principal;
    return Promise.resolve(this.service.templateList(input));
  }
  templatePin(principal, input) {
    return Promise.resolve(this.service.templatePin(principal, input));
  }
};
var HttpKnowledgeAccess = class {
  captureSafeAbstract(principal, context, input) {
    return this.call("/learning/capture-safe", { principal, body: { context, input } });
  }
  recordRunUsage(input) {
    return this.call("/usage/run", { body: input });
  }
  recordRunRuleUsage(input) {
    return this.call("/usage/rules", { body: input });
  }
  /** 控制面只读供数：只读路由，不挂服务间凭据——覆盖矩阵按转发头主体的租户收窄；
   *  引用/档案两个方法不携带调用方主体，服务身份由本适配器固定转发（同 recordRunUsage 先例）。 */
  runCitationFacts(runId) {
    return this.call("/citations", {
      principal: { actorId: "service:platform-control", kind: "service" },
      body: { runId }
    }).then((page) => page.items);
  }
  coverageFacts(principal, filter = {}) {
    return this.call("/coverage-facts", { principal, body: filter });
  }
  projectProfile(projectId) {
    return this.call("/project-profile", {
      principal: { actorId: "service:platform-control", kind: "service" },
      body: { projectId }
    });
  }
  /** 验证镜头读取转发：POST /lens/read——operator 主体放转发头，请求体只带 knowledgeId
   *  与可选 revision；路由闸与查看者名册由服务端裁决，非 2xx 错误码原样带出。 */
  readCandidate(principal, input) {
    return this.call("/lens/read", {
      principal,
      body: { knowledgeId: input.knowledgeId, ...input.revision !== void 0 ? { revision: input.revision } : {} }
    });
  }
  baseUrl;
  credentials;
  constructor(baseUrl, credentials = {}) {
    this.baseUrl = baseUrl;
    this.credentials = typeof credentials === "string" ? { token: credentials } : credentials;
  }
  async call(path, init = {}) {
    let principal = init.principal;
    let authorization;
    if (SERVICE_ROUTES.has(path)) {
      const credential = path === "/receipt/apply" ? this.credentials.validatorToken ?? this.credentials.serviceToken : this.credentials.serviceToken ?? this.credentials.validatorToken;
      if (credential !== void 0) {
        authorization = `Bearer ${credential}`;
        principal = void 0;
      } else if (this.credentials.token !== void 0) {
        authorization = `Bearer ${this.credentials.token}`;
      }
    } else if (this.credentials.token !== void 0) {
      authorization = `Bearer ${this.credentials.token}`;
    }
    const headers = { "content-type": "application/json" };
    const correlationId = this.credentials.correlationId?.();
    if (correlationId !== void 0) headers["x-correlation-id"] = correlationId;
    if (authorization !== void 0) headers.authorization = authorization;
    if (principal) {
      headers["x-dsh-subject"] = principal.actorId;
      if (principal.kind !== void 0) headers["x-dsh-kind"] = principal.kind;
      if (principal.orgId !== void 0) headers["x-dsh-org"] = principal.orgId;
      if (principal.region !== void 0) headers["x-dsh-region"] = principal.region;
    }
    const response = await fetch(new URL(path, this.baseUrl), {
      method: "POST",
      headers,
      body: JSON.stringify(init.body ?? {})
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok || !payload.ok) throw new Error(payload.error ?? `KNOWLEDGE_HTTP_STATUS_${response.status}`);
    return payload.result;
  }
  preferencesGetMine(principal, options) {
    return this.call("/preferences/get", { principal, body: options ?? {} });
  }
  preferencesSetMine(principal, input) {
    return this.call("/preferences/set", { principal, body: input });
  }
  preferencesPauseMine(principal, key, pluginId) {
    return this.call("/preferences/pause", {
      principal,
      body: { key, ...pluginId !== void 0 ? { pluginId } : {} }
    });
  }
  preferencesDeleteMine(principal, key, pluginId) {
    return this.call("/preferences/delete", {
      principal,
      body: { key, ...pluginId !== void 0 ? { pluginId } : {} }
    });
  }
  personalDraftCreate(principal, input) {
    return this.call("/drafts/create", { principal, body: input });
  }
  personalDraftListMine(principal) {
    return this.call("/drafts/list", { principal });
  }
  personalDraftUpdateMine(principal, draftId, expectedRevision, patch) {
    return this.call("/drafts/update", { principal, body: { draftId, expectedRevision, ...patch } });
  }
  personalDraftDeleteMine(principal, draftId) {
    return this.call("/drafts/delete", { principal, body: { draftId } });
  }
  learningCaseOpen(principal, context, input) {
    return this.call("/learning/cases/open", {
      principal,
      body: { context, ...input }
    });
  }
  learningCases(principal, context, options) {
    return this.call("/learning/cases/list", { principal, body: { context, ...options } });
  }
  learningCaseDispose(principal, context, caseId, disposition, reason) {
    return this.call("/learning/cases/dispose", {
      principal,
      body: { context, caseId, disposition, ...reason !== void 0 ? { reason } : {} }
    });
  }
  proposeFromCase(context, principal, input) {
    return this.call(
      "/learning/cases/propose",
      { principal, body: { context, ...input } }
    );
  }
  releasesList(principal, input) {
    return this.call("/releases/list", { principal, body: input });
  }
  publishRelease(principal, input) {
    return this.call("/releases/publish", {
      principal,
      body: input
    });
  }
  withdrawRelease(principal, releaseId, reason) {
    return this.call("/releases/withdraw", { principal, body: { releaseId, reason } });
  }
  rollbackRelease(principal, input) {
    return this.call("/releases/rollback", {
      principal,
      body: input
    });
  }
  releasePointerInfo(principal, pluginId) {
    return this.call("/releases/pointer", { principal, body: { pluginId } });
  }
  reviewCandidates(principal, context, options = {}) {
    return this.call("/review/candidates", {
      principal,
      body: { context, ...options }
    });
  }
  acceptReviewCandidate(principal, context, input) {
    return this.call("/review/candidates/accept", {
      principal,
      body: { context, ...input }
    });
  }
  templateRegister(principal, input) {
    return this.call(
      "/templates/register",
      { principal, body: input }
    );
  }
  templateLatest(principal, input) {
    return this.call("/templates/latest", {
      principal,
      body: input
    });
  }
  templateList(principal, input) {
    return this.call("/templates/list", { principal, body: input });
  }
  templatePin(principal, input) {
    return this.call("/templates/pin", { principal, body: input });
  }
  bindKnowledge(principal, input) {
    return this.call("/binding/bind", { principal, body: input });
  }
  getBinding(principal, input) {
    return this.call("/binding/get", { principal, body: input });
  }
  revalidateBinding(principal, input) {
    return this.call("/binding/revalidate", { principal, body: input });
  }
  readPinned(principal, input) {
    return this.call("/binding/read", { principal, body: input });
  }
  issueValidationRequest(principal, input) {
    return this.call("/receipt/issue", { principal, body: input });
  }
  applyValidationReceipt(principal, input) {
    return this.call("/receipt/apply", { principal, body: input });
  }
  queryValidationOutcome(principal, input) {
    return this.call("/receipt/outcome", { principal, body: input });
  }
  drainValidationTasks(principal, options) {
    return this.call(
      "/validation/tasks/drain",
      { principal, body: options ?? {} }
    );
  }
};

// src/consume.ts
var CONSUME_MODE = "PINNED_SERVICE";
var CONFIG_KEYS = /* @__PURE__ */ new Set(["baseUrl", "token", "knowledgePluginId", "principal"]);
function validateConsumeConfig(config) {
  if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("KNOWLEDGE_CONFIG_INVALID:consume");
  for (const key of Object.keys(config)) {
    if (!CONFIG_KEYS.has(key)) throw new Error(`KNOWLEDGE_CONFIG_INVALID:consume.${key}`);
  }
  if (typeof config.baseUrl !== "string" || !config.baseUrl.trim()) throw new Error("KNOWLEDGE_CONFIG_INVALID:consume.baseUrl");
  let parsed;
  try {
    parsed = new URL(config.baseUrl);
  } catch {
    throw new Error("KNOWLEDGE_CONFIG_INVALID:consume.baseUrl");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("KNOWLEDGE_CONFIG_INVALID:consume.baseUrl");
  if (config.token !== void 0 && (typeof config.token !== "string" || !config.token)) {
    throw new Error("KNOWLEDGE_CONFIG_INVALID:consume.token");
  }
  if (config.knowledgePluginId !== void 0) {
    try {
      identifier(config.knowledgePluginId);
    } catch {
      throw new Error("KNOWLEDGE_CONFIG_INVALID:consume.knowledgePluginId");
    }
  }
  const principal = config.principal;
  if (!principal || typeof principal !== "object" || Array.isArray(principal)) {
    throw new Error("KNOWLEDGE_CONFIG_INVALID:consume.principal");
  }
  for (const key of Object.keys(principal)) {
    if (key !== "actorId" && key !== "orgId" && key !== "region") {
      throw new Error(`KNOWLEDGE_CONFIG_INVALID:consume.principal.${key}`);
    }
  }
  for (const key of ["actorId", "orgId", "region"]) {
    const value = principal[key];
    if (typeof value !== "string" || !value) throw new Error(`KNOWLEDGE_CONFIG_INVALID:consume.principal.${key}`);
    try {
      identifier(value);
    } catch {
      throw new Error(`KNOWLEDGE_CONFIG_INVALID:consume.principal.${key}`);
    }
  }
}
var MESSAGES = {
  KNOWLEDGE_BIND_RUN_NOT_ASSOCIATED: "\u8BE5 Run \u5728\u4E2D\u5FC3\u6CA1\u6709\u77E5\u8BC6\u7ED1\u5B9A\u5173\u8054\uFF08\u672A\u7ED1\u5B9A\u6216\u5C1A\u672A\u5173\u8054\uFF09\uFF1A\u4E0D\u80FD\u8BFB\u53D6\u56FA\u5B9A\u4FEE\u8BA2\uFF1B\u4E0D\u56DE\u843D\u672C\u673A\u6D3B\u5E93\u3001\u5BA2\u6237\u7AEF\u5FEB\u7167\u6216\u672C\u5730\u6587\u4EF6\u3002",
  KNOWLEDGE_BIND_RUN_NOT_FOUND: "\u4E2D\u5FC3\u670D\u52A1\u6CA1\u6709\u8BE5 Run \u7684\u7ED1\u5B9A\u8BB0\u5F55\uFF1B\u4E0D\u56DE\u843D\u672C\u673A\u6D3B\u5E93\u6216\u672C\u5730\u6587\u4EF6\u3002",
  KNOWLEDGE_BIND_RUN_SCOPE_MISMATCH: "\u8BE5 Run \u7684\u7ED1\u5B9A scope \u4E0E\u8C03\u7528\u65B9 scope \u4E0D\u4E00\u81F4\uFF08\u8DE8\u9879\u76EE/\u79DF\u6237\uFF09\uFF1A\u62D2\u7EDD\u8BFB\u53D6\u3002",
  KNOWLEDGE_BIND_PLUGIN_MISMATCH: "\u7ED1\u5B9A\u6240\u5C5E\u63D2\u4EF6\u4E0E\u672C\u5E94\u7528\u58F0\u660E\u7684\u77E5\u8BC6\u63D2\u4EF6\u8EAB\u4EFD\u4E0D\u4E00\u81F4\uFF1A\u62D2\u7EDD\u8BFB\u53D6\u3002",
  KNOWLEDGE_BIND_EXPIRED: "\u4E2D\u5FC3\u7ED1\u5B9A\u5DF2\u8FC7\u671F\uFF1A\u9700\u7531\u63A7\u5236\u9762\u6309\u53EF\u4FE1 Run \u91CD\u65B0\u7ED1\u5B9A\uFF1B\u4E0D\u56DE\u843D\u6D3B\u5E93\u3002",
  KNOWLEDGE_BIND_STALE: "\u7ED1\u5B9A\u6458\u8981\u4E0E\u5173\u8054\u8BB0\u5F55/\u670D\u52A1\u8FD4\u56DE\u4E0D\u4E00\u81F4\uFF08\u7248\u672C\u6F02\u79FB\u6216\u54CD\u5E94\u88AB\u6539\u52A8\uFF09\uFF1A\u62D2\u7EDD\u4F7F\u7528\u3002",
  KNOWLEDGE_BIND_NOT_FOUND: "\u4E2D\u5FC3\u670D\u52A1\u67E5\u65E0\u8BE5\u7ED1\u5B9A\uFF1A\u4E0D\u80FD\u6309\u539F\u5F15\u7528\u6D88\u8D39\uFF1B\u4E0D\u56DE\u843D\u6D3B\u5E93\u3002",
  KNOWLEDGE_BIND_SERVICE_UNAVAILABLE: "\u4E2D\u5FC3\u77E5\u8BC6\u670D\u52A1\u4E0D\u53EF\u8FBE\uFF1A\u5931\u8D25\u5173\u95ED\uFF0C\u4E0D\u56DE\u843D\u672C\u673A\u6D3B\u5E93\u6216\u672C\u5730\u6587\u4EF6\u3002",
  KNOWLEDGE_BIND_DECLARATION_REQUIRED: "\u5E94\u7528\u58F0\u660E\u6D88\u8D39\u77E5\u8BC6\u4F46 Run \u6CA1\u6709\u7ED1\u5B9A\uFF1A\u62D2\u7EDD\u6D3E\u53D1/\u8BFB\u53D6\uFF1B\u4E0D\u56DE\u843D\u6D3B\u5E93\u3002",
  KNOWLEDGE_AUTH_REQUIRED: "\u4E2D\u5FC3\u670D\u52A1\u62D2\u7EDD\u4E86\u670D\u52A1\u51ED\u636E\uFF08token/\u4E3B\u4F53\u65AD\u8A00\uFF09\uFF1A\u68C0\u67E5\u90E8\u7F72\u914D\u7F6E\u7684 consume.token \u4E0E principal\u3002",
  KNOWLEDGE_AUTH_SUBJECT_REQUIRED: "\u4E2D\u5FC3\u670D\u52A1\u8981\u6C42\u53D7\u4FE1\u4E3B\u4F53\u65AD\u8A00\uFF1A\u68C0\u67E5\u90E8\u7F72\u914D\u7F6E\u7684 consume.principal\u3002",
  KNOWLEDGE_SCOPE_ESCALATION: "\u63D2\u4EF6\u8EAB\u4EFD\u7531\u90E8\u7F72\u58F0\u660E\uFF0C\u5DE5\u5177\u53C2\u6570\u4E0D\u80FD\u6539\u5199\uFF1A\u62D2\u7EDD\u672C\u6B21\u8C03\u7528\u3002"
};
var RETRYABLE = /* @__PURE__ */ new Set(["KNOWLEDGE_BIND_SERVICE_UNAVAILABLE"]);
var retryableOf = (code) => RETRYABLE.has(code) || /^KNOWLEDGE_HTTP_STATUS_5\d\d$/.test(code);
function familyOf(code) {
  if (code === "KNOWLEDGE_BIND_SERVICE_UNAVAILABLE") return "SERVICE";
  if (code.startsWith("KNOWLEDGE_BIND_")) return "BINDING";
  if (code.startsWith("KNOWLEDGE_AUTH_")) return "AUTH";
  if (code === "KNOWLEDGE_SCOPE_ESCALATION" || code.startsWith("KNOWLEDGE_SCOPE_") || code.startsWith("KNOWLEDGE_PROJECT_")) return "SCOPE";
  if (code.startsWith("KNOWLEDGE_CONSUME_")) return "CONSUME";
  if (code.startsWith("KNOWLEDGE_HTTP_STATUS_")) return "SERVICE";
  return "OTHER";
}
function consumeFailure(code, message) {
  return {
    ok: false,
    error: code,
    errorDetail: {
      code,
      family: familyOf(code),
      retryable: retryableOf(code),
      fallback: "NONE",
      message: message ?? MESSAGES[code] ?? `\u56FA\u5B9A\u6D88\u8D39\u5931\u8D25\uFF1A${code}`
    }
  };
}
function errorCode(error) {
  const raw = error instanceof Error ? error.message : String(error);
  const code = raw.split(":")[0] ?? raw;
  return /^[A-Z0-9_]+$/.test(code) ? code : "KNOWLEDGE_BIND_SERVICE_UNAVAILABLE";
}
var PinnedKnowledgeConsumer = class {
  mode = CONSUME_MODE;
  knowledgePluginId;
  access;
  principal;
  constructor(config, access) {
    validateConsumeConfig(config);
    this.knowledgePluginId = config.knowledgePluginId;
    this.principal = {
      actorId: config.principal.actorId,
      orgId: config.principal.orgId,
      region: config.principal.region
    };
    this.access = access ?? new HttpKnowledgeAccess(config.baseUrl, config.token);
  }
  get applicable() {
    return this.knowledgePluginId !== void 0;
  }
  notApplicable() {
    return {
      ok: true,
      applicable: false,
      mode: CONSUME_MODE,
      message: "\u672C\u5E94\u7528\u4E0D\u9002\u7528\u77E5\u8BC6\uFF1A\u90E8\u7F72\u914D\u7F6E\u672A\u58F0\u660E knowledgePluginId\uFF08declared-none\uFF09\uFF0C\u672C\u5E94\u7528\u4E0D\u6D88\u8D39\u5E73\u53F0\u77E5\u8BC6\uFF1B\u4E0D\u8BFB\u53D6\u672C\u673A\u6D3B\u5E93\uFF0C\u4E5F\u4E0D\u4EE5\u7A7A\u7ED3\u679C\u5192\u5145\u201C\u67E5\u8FC7\u4E86\u201D\u3002"
    };
  }
  status() {
    if (!this.applicable) {
      const message = this.notApplicable().message;
      return { ok: true, applicable: false, mode: CONSUME_MODE, localStore: "none", bindingSource: "center:readPinned", message };
    }
    return {
      ok: true,
      applicable: true,
      mode: CONSUME_MODE,
      knowledgePluginId: this.knowledgePluginId,
      localStore: "none",
      bindingSource: "center:readPinned"
    };
  }
  /** 活库检索在固定消费模式下不存在：显式拒绝，指向按 Run 读取。 */
  liveSearchRefused() {
    if (!this.applicable) return this.notApplicable();
    return consumeFailure(
      "KNOWLEDGE_CONSUME_LIVE_LIBRARY_DISABLED",
      "\u56FA\u5B9A\u6D88\u8D39\u6A21\u5F0F\u4E0D\u63D0\u4F9B\u6D3B\u5E93\u68C0\u7D22\uFF08\u672C\u673A\u65E0\u77E5\u8BC6\u5E93\u3001\u4E5F\u4E0D\u56DE\u843D FTS\uFF09\uFF1A\u8BF7\u7528 platform_knowledge_search_run \u6309 Run \u8BFB\u53D6\u56FA\u5B9A\u4FEE\u8BA2\u3002"
    );
  }
  /** 客户端自带快照在固定消费模式下不可信：显式拒绝，只接受服务端按 Run 解析。 */
  localSnapshotRefused() {
    if (!this.applicable) return this.notApplicable();
    return consumeFailure(
      "KNOWLEDGE_CONSUME_LOCAL_SNAPSHOT_DISABLED",
      "\u56FA\u5B9A\u6D88\u8D39\u6A21\u5F0F\u4E0D\u4FE1\u4EFB\u5BA2\u6237\u7AEF\u81EA\u5E26\u5FEB\u7167\uFF1A\u8BF7\u7528 platform_knowledge_search_run\uFF08\u670D\u52A1\u7AEF\u6309 Run \u89E3\u6790\u56FA\u5B9A\u96C6\u5408\uFF09\u3002"
    );
  }
  input(params) {
    const pluginId = params.pluginId ?? this.knowledgePluginId;
    const input = { runId: params.runId, pluginId };
    if (params.projectId !== void 0) input.projectId = params.projectId;
    if (params.scenario !== void 0) input.scenario = params.scenario;
    if (params.edc !== void 0) input.edc = params.edc;
    if (params.locale !== void 0) input.locale = params.locale;
    if (params.query !== void 0) input.query = params.query;
    if (params.topic !== void 0) input.topics = [params.topic];
    if (params.offset !== void 0) input.offset = params.offset;
    if (params.limit !== void 0) input.limit = params.limit;
    return input;
  }
  /** R-01：按受信 Run 引用读取固定修订集合；失败一律结构化，绝不回落。 */
  async searchRun(params) {
    if (!this.applicable) return this.notApplicable();
    try {
      identifier(params.runId);
    } catch {
      return consumeFailure("KNOWLEDGE_CONSUME_RUN_REF_INVALID", "runId \u5FC5\u987B\u662F\u53EF\u4FE1 Run \u5F15\u7528\uFF08\u975E\u7A7A\u6807\u8BC6\u7B26\uFF09\u3002");
    }
    if (params.pluginId !== void 0 && params.pluginId !== this.knowledgePluginId) {
      return consumeFailure("KNOWLEDGE_SCOPE_ESCALATION");
    }
    let result;
    try {
      result = await this.access.readPinned(this.principal, this.input(params));
    } catch (error) {
      return consumeFailure(errorCode(error));
    }
    if (!result || typeof result !== "object") {
      return consumeFailure("KNOWLEDGE_CONSUME_RESPONSE_INVALID", "\u4E2D\u5FC3\u670D\u52A1\u672A\u8FD4\u56DE\u53EF\u7528\u7684\u56FA\u5B9A\u4FEE\u8BA2\u96C6\u5408\u3002");
    }
    const body = result;
    const meta = body.bind;
    const evidence = body.evidence;
    const evidenceDigest = evidence?.snapshot?.digest;
    if (meta && typeof meta.snapshotDigest === "string" && evidenceDigest !== void 0 && evidenceDigest !== meta.snapshotDigest) {
      return consumeFailure("KNOWLEDGE_BIND_STALE");
    }
    return { ok: true, applicable: true, mode: CONSUME_MODE, ...body };
  }
};

// src/acceptance.ts
import { createHash as createHash13 } from "node:crypto";
import { readFileSync as readFileSync4 } from "node:fs";
import { resolve } from "node:path";
var ACCEPTANCE_OPS = ["eq", "ne", "gt", "gte", "lt", "lte", "contains", "exists", "type"];
var AcceptanceError = class extends Error {
  code;
  constructor(code, detail) {
    super(detail ? `${code}:${detail}` : code);
    this.name = "AcceptanceError";
    this.code = code;
  }
};
var IDENTITY = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/;
function jsonPointer(document, pointer) {
  if (pointer === "") return document;
  if (typeof pointer !== "string" || !pointer.startsWith("/")) throw new AcceptanceError("ACCEPTANCE_POINTER_INVALID");
  let node = document;
  for (const raw of pointer.slice(1).split("/")) {
    const token = raw.replaceAll("~1", "/").replaceAll("~0", "~");
    if (node === null || typeof node !== "object") return void 0;
    if (Array.isArray(node)) {
      if (!/^(0|[1-9]\d*)$/.test(token)) return void 0;
      node = node[Number(token)];
    } else {
      node = node[token];
    }
  }
  return node;
}
var sameJson = (left, right) => {
  try {
    return canonical(left) === canonical(right);
  } catch {
    return false;
  }
};
function evaluateAcceptance(actual, op, value) {
  switch (op) {
    case "eq":
      return sameJson(actual, value);
    case "ne":
      return !sameJson(actual, value);
    case "exists":
      return actual !== void 0;
    case "type": {
      const kind = actual === null ? "null" : Array.isArray(actual) ? "array" : typeof actual;
      return kind === value;
    }
    case "contains":
      return Array.isArray(actual) ? actual.some((item) => sameJson(item, value)) : typeof actual === "string" && typeof value === "string" && actual.includes(value);
    default: {
      if (typeof actual !== "number" || typeof value !== "number" || !Number.isFinite(actual) || !Number.isFinite(value)) return false;
      if (op === "gt") return actual > value;
      if (op === "gte") return actual >= value;
      if (op === "lt") return actual < value;
      return actual <= value;
    }
  }
}
function buildAcceptanceSuite(input) {
  const { record, spec, evidence } = input;
  const claims = [...record.claims ?? []];
  if (!claims.length) throw new AcceptanceError("ACCEPTANCE_NO_CLAIMS", record.knowledgeId);
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) throw new AcceptanceError("ACCEPTANCE_SPEC_INVALID");
  if (typeof spec.suiteId !== "string" || !IDENTITY.test(spec.suiteId) || spec.suiteId.length > 160)
    throw new AcceptanceError("ACCEPTANCE_SUITE_ID_INVALID");
  const suiteVersion = spec.suiteVersion ?? "1.0.0";
  if (typeof suiteVersion !== "string" || !suiteVersion.trim() || suiteVersion.length > 64)
    throw new AcceptanceError("ACCEPTANCE_SUITE_VERSION_INVALID");
  if (!Array.isArray(spec.checks) || !spec.checks.length) throw new AcceptanceError("ACCEPTANCE_CHECKS_REQUIRED");
  const guards = Array.isArray(spec.guards) ? spec.guards : [];
  const bound = /* @__PURE__ */ new Set();
  for (const check of spec.checks) {
    if (!claims.includes(check.claim)) throw new AcceptanceError("ACCEPTANCE_CHECK_NOT_A_CLAIM");
    if (bound.has(check.claim)) throw new AcceptanceError("ACCEPTANCE_CLAIM_WITH_MULTIPLE_CHECKS", String(check.claim).slice(0, 80));
    bound.add(check.claim);
  }
  const unbound = claims.filter((claim) => !bound.has(claim)).length;
  if (unbound) throw new AcceptanceError("ACCEPTANCE_CLAIM_WITHOUT_CHECK", `${unbound} claim(s)`);
  const groups = /* @__PURE__ */ new Set();
  const guardIds = /* @__PURE__ */ new Set();
  for (const guard of guards) {
    if (typeof guard.id !== "string" || !IDENTITY.test(guard.id) || guard.id.length > 160) throw new AcceptanceError("ACCEPTANCE_GUARD_ID_INVALID");
    if (guardIds.has(guard.id)) throw new AcceptanceError("ACCEPTANCE_GUARD_DUPLICATE", guard.id);
    if (guard.group !== "negative" && guard.group !== "boundary") throw new AcceptanceError("ACCEPTANCE_GUARD_GROUP_INVALID", guard.id);
    guardIds.add(guard.id);
    groups.add(guard.group);
  }
  if (!groups.has("negative") || !groups.has("boundary")) throw new AcceptanceError("ACCEPTANCE_GUARDS_INCOMPLETE");
  const toBound = (check, label) => {
    if (typeof check.evidence !== "string" || !(check.evidence in evidence.documents)) throw new AcceptanceError("ACCEPTANCE_EVIDENCE_MISSING", label);
    const digest4 = evidence.sha256[check.evidence];
    if (typeof digest4 !== "string" || !/^[a-f0-9]{64}$/.test(digest4)) throw new AcceptanceError("ACCEPTANCE_EVIDENCE_DIGEST_MISSING", check.evidence);
    if (!ACCEPTANCE_OPS.includes(check.op)) throw new AcceptanceError("ACCEPTANCE_OP_INVALID", `${label}:${String(check.op)}`);
    if (check.op !== "exists" && check.value === void 0) throw new AcceptanceError("ACCEPTANCE_VALUE_REQUIRED", label);
    jsonPointer(evidence.documents[check.evidence], check.pointer);
    return { evidence: check.evidence, evidenceSha256: digest4, pointer: check.pointer, op: check.op, ...check.value !== void 0 ? { value: check.value } : {} };
  };
  const claimCases = spec.checks.map((check, index) => ({
    id: `claim-${index + 1}`,
    group: "positive",
    input: toBound(check, `claim-${index + 1}`),
    expected: true
  }));
  const guardCases = guards.map((guard) => ({ id: guard.id, group: guard.group, input: toBound(guard, guard.id), expected: true }));
  return {
    id: spec.suiteId,
    version: suiteVersion,
    knowledgeIds: [record.knowledgeId],
    cases: [...claimCases, ...guardCases],
    coverage: [
      {
        knowledgeId: record.knowledgeId,
        candidateDigest: record.contentDigest,
        claims,
        evidence: [{ suiteId: spec.suiteId, suiteVersion, caseIds: claimCases.map((testCase) => testCase.id) }]
      }
    ],
    async execute(candidate, testCase) {
      if (candidate.contentDigest !== record.contentDigest) return false;
      const boundCheck = testCase.input;
      return evaluateAcceptance(jsonPointer(evidence.documents[boundCheck.evidence], boundCheck.pointer), boundCheck.op, boundCheck.value);
    }
  };
}
function loadAcceptanceEvidence(paths, baseDir) {
  const result = { documents: {}, sha256: {} };
  for (const key of new Set(paths)) {
    if (typeof key !== "string" || !key.trim()) throw new AcceptanceError("ACCEPTANCE_EVIDENCE_MISSING", String(key).slice(0, 80));
    const bytes = readFileSync4(resolve(baseDir, key));
    result.sha256[key] = createHash13("sha256").update(bytes).digest("hex");
    try {
      result.documents[key] = JSON.parse(bytes.toString("utf8"));
    } catch {
      throw new AcceptanceError("ACCEPTANCE_EVIDENCE_NOT_JSON", key);
    }
  }
  return result;
}
export {
  ACCEPTANCE_OPS,
  AUDIT_ANCHOR_INTERVAL,
  AUDIT_GENESIS,
  AcceptanceError,
  BindingRegistry,
  CARD_CONFLICT_RELATIONS,
  CARD_PAGES,
  CARD_SCENARIO_FAMILIES,
  CARD_SLOT_MISSING_BEHAVIORS,
  CONSUME_MODE,
  CORRECTION_CODES,
  ClaimDigestError,
  FEEDBACK_KINDS,
  FileAuditAnchorSink,
  HttpKnowledgeAccess,
  InProcessKnowledgeAccess,
  KNOWLEDGE_CARD_META_INVALID,
  KNOWLEDGE_CONTEXT_BUDGET_INVALID,
  KNOWLEDGE_MANIFEST_SCHEMA_VERSION,
  KNOWLEDGE_PLUGIN_ID,
  KNOWLEDGE_SEED_VERSION,
  KNOWLEDGE_TOPICS,
  KnowledgeAgentRegistry,
  KnowledgeScopeBoundary,
  KnowledgeScopeError,
  KnowledgeService,
  KnowledgeStore,
  LEARNING_FLAG_CODES,
  LEARNING_SIGNAL_HYPOTHESIS,
  PREFERENCE_KEYS,
  PinnedKnowledgeConsumer,
  REGION_WATERMARK_UNTRUSTED,
  RETRIEVAL_DICTIONARY_VERSION,
  RETRIEVAL_PIPELINE_VERSION,
  RETRIEVAL_RANKINGS,
  REVOCATION_CODES,
  RUN_INPUT_MANIFEST_INVALID,
  SAFE_SEED_TOPIC_LIMIT,
  SERVICE_ROUTES,
  SqliteAuthoritativeBindingRegistry,
  TEMPLATE_MAX_ASSET_BYTES,
  TEMPLATE_MAX_BASE64_CHARS,
  WorkBaselineError,
  abstractionText,
  activationEvidence,
  adoptionGate,
  applyRegionWatermarkSchema,
  applyRetrievalCallSchema,
  assembleContext,
  assertSnapshotInScope,
  auditEventHash,
  bindRequestCandidate,
  bindScopeOf,
  bindingEpochFor,
  buildAcceptanceSuite,
  buildBind,
  buildRetrievalCall,
  buildRunInputManifest,
  buildUsageFact,
  canonical,
  canonical as canonicalJson,
  caseSetDigest,
  checkSafeAbstraction,
  chunkMarkdown,
  claimDigest,
  claimSetDigest,
  computeSnapshotDigest,
  consumeFailure,
  contentDigest,
  coverageDigest,
  createApprovedAbstractionChecker,
  createClinicalRoleSnapshot,
  createKnowledgeServiceServer,
  createRetrievalCallLedger,
  createSensitiveContentHygieneChecker,
  createSqliteAuthoritativeBindingRegistry,
  createValidationReceipt,
  createValidationReceiptV2,
  createValidationRequest,
  credentialAuthenticator,
  decideActivation,
  decideConsumption,
  decideLensVisibility,
  deriveContext,
  deriveScope,
  detectLocale,
  digest,
  dispatchLearningSignal,
  documentEntry,
  draftFromRecord,
  evaluateAcceptance,
  executionPlanDigest,
  extractClinicalRoleJudgments,
  filterDeclaredEdc,
  getWorkBaseline,
  headerIdentityAuthenticator,
  idempotencyContentDigest,
  identifier,
  isActivationExpired,
  isExpired,
  isPermissionExpired,
  jsonPointer,
  knowledgeErrorStatus,
  knowledgeKnowledgeContribution,
  knowledgeSeeds,
  knowledgeServiceDecisionIdOf,
  knowledgeStoreLearningCasePort,
  listWorkBaselineBindings,
  loadAcceptanceEvidence,
  manifestDigest,
  nextLifecycle,
  normalizeDraft,
  parseCardMeta,
  parseClinicalRoleJudgments,
  parseClinicalRoleSnapshot,
  parseIdentityScopeConfig,
  parseKnowledgeManifest,
  parseLearningCaseSourceEvent,
  parseRunInputManifest,
  parseSafeCapture,
  parseSafeSeed,
  preferenceSchema,
  projectLensFinding,
  projectionDigestOf,
  projectionOfWorkBaseline,
  rankPinnedRecords,
  readActivePreferenceRefs,
  readKnowledgeManifest,
  readReleasePointer,
  readSnapshot,
  receiptDigest,
  reconcileCitations,
  recordWorkBaseline,
  regionWatermarkRecord,
  regionWatermarkState,
  regionWatermarkVerdict,
  requestDigest,
  resolveEdcAuthority,
  resolveRoleBinding,
  runInputManifestDigest,
  runtimeBundleDigest,
  scopeToContext,
  searchText,
  selectClinicalRoles,
  servicePresentationDenial,
  translationFreshness,
  unknownFacts,
  usageRatio,
  validPreferenceOwner,
  validateBindScope,
  validateConsumeConfig,
  validateContext,
  validateFeedbackInput,
  validateLearningFlagCode,
  validatePreferenceValue,
  validateRevocationCode,
  validateScopeDeclaration,
  validateTriageDecision,
  validatorDigest,
  verifyClaimSetDigest,
  verifyProjectionIntegrity,
  verifySnapshotDigest,
  verifyValidationReceipt,
  verifyValidationReceiptV2,
  withSourceDisclosure,
  zeroMatchReason
};
//# sourceMappingURL=index.js.map
